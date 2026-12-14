import { randomBytes } from 'node:crypto';
import { chown, constants, lstat, mkdir, open, rename, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { StorageManager } from './storage';
import type { CredentialInfo } from '../../shared/types';
import { AGENT_CREDENTIAL_MAPPINGS, WORKER_CREDENTIALS_DIR, type AgentCredentialMapping } from './agent-config';

// The per-agent credential files (file name on the host, path in the worker,
// how it is shared) are part of the agent registry in `agent-config.ts`. Not
// re-exported here: Nitro auto-imports every export of server/utils, and a
// second export of the same name only produces "Duplicated imports" build
// warnings.
//
// `bind` files are bind-mounted at the CLI's path inside the agent-data volume,
// so the orchestrator pre-creates the mountpoint files on the host (see
// `StorageManager.ensureWorkerDirs`) to keep Docker Desktop's virtiofs happy
// with the nested bind; the CLI rewrites them in place. `link` files live in a
// directory of their own that is bind-mounted writable into the workers, which
// keep a symlink to the file. Workers can therefore put anything into such a
// directory — a symlink to a host or orchestrator file included — so the
// orchestrator never follows one there: reads refuse anything but a regular
// file, writes replace the entry (temp file + rename) instead of writing
// through it. Such a directory never holds the source of a bind mount either
// (Docker would resolve a planted symlink on the host).

const AGENT_UID = 1000;
const AGENT_GID = 1000;
/** Larger "credential files" are not ours — refuse to read them. */
const MAX_CREDENTIAL_BYTES = 1024 * 1024;

/** A `link` credential inside a worker: `path` (where the CLI looks) is kept a
 * symlink to `target` (the file in the mounted credential directory). Baked
 * into the `WORKER` JSON as `credentialLinks`. */
export interface WorkerCredentialLink {
  path: string;
  target: string;
}

/** True when a credential file holds a login (`bind` files are seeded and
 * reset as `{}`). */
function hasLogin(content: string | null): content is string {
  return content !== null && content.trim().length > 2;
}

/** Read a file only if it is a regular file — never through a symlink, never
 * blocking on a FIFO. Null when missing or anything else. */
async function readRegularFile(path: string): Promise<string | null> {
  let fh;
  try {
    fh = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = await fh.stat();
    if (!st.isFile() || st.size > MAX_CREDENTIAL_BYTES) return null;
    return await fh.readFile('utf-8');
  } finally {
    await fh.close();
  }
}

/** Rewrite a `bind` credential file in place (a running worker's bind mount
 * holds the inode, so it must not be replaced). The containing directory is
 * never writable by a worker; O_NOFOLLOW is defence in depth. */
async function writeInPlace(path: string, content: string): Promise<void> {
  const fh = await open(
    path,
    constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | constants.O_NOFOLLOW,
    0o600,
  );
  try {
    await fh.writeFile(content);
    // Ownership only matters in directory mode; best effort.
    await fh.chown(AGENT_UID, AGENT_GID).catch(() => {});
  } finally {
    await fh.close();
  }
}

/** Replace a `link` credential file atomically: a temp file created exclusively
 * in the same directory, renamed over whatever the entry is (a rename never
 * follows a symlink a worker planted there). */
async function replaceFile(path: string, content: string): Promise<void> {
  const tmp = join(dirname(path), `.agentor-${randomBytes(6).toString('hex')}`);
  const fh = await open(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    await fh.writeFile(content);
    await fh.chown(AGENT_UID, AGENT_GID).catch(() => {});
  } finally {
    await fh.close();
  }
  try {
    // rename(2) cannot replace a directory with a file.
    if ((await lstat(path).catch(() => null))?.isDirectory()) await rm(path, { recursive: true, force: true });
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
}

/** Manages per-user OAuth credential files stored under
 * `<DATA_DIR>/users/<userId>/credentials/` (`claude.json`, `codex/auth.json`,
 * `antigravity.json`) and shared with that user's workers. */
export class UserCredentialManager {
  private storage: StorageManager;
  /** Per-process cache of user IDs whose credential directory + files have
   * already been ensured this run. Skips the mkdir/stat/writeFile/chown
   * syscalls on every subsequent worker create for the same user. */
  private seededUsers = new Set<string>();

  constructor(storage: StorageManager) {
    this.storage = storage;
  }

  /** Create the user's credentials directory and seed each `bind` file as `{}`
   * when missing (a `link` credential: its own directory, owned by the agent
   * user, which the CLI writes its temp files into; no file = logged out).
   * Cached per-userId after first success. */
  async ensureUserDir(userId: string): Promise<void> {
    if (this.seededUsers.has(userId)) return;
    await this.storage.ensureUserDir(userId);
    await Promise.all(
      AGENT_CREDENTIAL_MAPPINGS.map((m) => (m.share === 'link' ? this.ensureLinkDir(userId, m) : this.ensureBindFile(userId, m))),
    );
    this.seededUsers.add(userId);
  }

  private async ensureBindFile(userId: string, m: AgentCredentialMapping): Promise<void> {
    const filePath = this.filePath(userId, m.fileName);
    try {
      await stat(filePath);
    } catch {
      await writeFile(filePath, '{}', { mode: 0o600 });
      try {
        await chown(filePath, AGENT_UID, AGENT_GID);
      } catch {
        // Best effort — ownership only matters in directory mode. In volume
        // mode the entrypoint's chown handles it.
      }
    }
  }

  private async ensureLinkDir(userId: string, m: AgentCredentialMapping): Promise<void> {
    const filePath = this.filePath(userId, m.fileName);
    const dir = dirname(filePath);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    await chown(dir, AGENT_UID, AGENT_GID).catch(() => {});
    if (await lstat(filePath).then(() => true, () => false)) return;
    // First use since the switch from a bind-mounted file: take over its login.
    const legacy = m.legacyFileName ? await readRegularFile(this.filePath(userId, m.legacyFileName)) : null;
    if (hasLogin(legacy)) await replaceFile(filePath, legacy);
  }

  /** Build the bind strings that share this user's credentials with a worker:
   * each `bind` file at the CLI's path, each `link` credential's directory
   * below `WORKER_CREDENTIALS_DIR`. Returns an empty array when the
   * StorageManager cannot resolve `dataHostPath` — callers should treat this as
   * "no creds shared". */
  getBindMountsForUser(userId: string): string[] {
    if (!this.storage.dataHostPath) return [];
    const hostDir = join(this.storage.getUserHostDir(userId), 'credentials');
    const binds = new Set<string>();
    for (const m of AGENT_CREDENTIAL_MAPPINGS) {
      if (m.share === 'link') {
        const dir = dirname(m.fileName);
        binds.add(`${join(hostDir, dir)}:${WORKER_CREDENTIALS_DIR}/${dir}`);
      } else {
        binds.add(`${join(hostDir, m.fileName)}:${m.containerPath}`);
      }
    }
    return [...binds];
  }

  /** The symlinks a worker keeps for this user's `link` credentials (empty
   * whenever `getBindMountsForUser` mounts nothing). */
  getLinksForUser(userId: string): WorkerCredentialLink[] {
    if (!this.storage.dataHostPath || !userId) return [];
    return AGENT_CREDENTIAL_MAPPINGS.filter((m) => m.share === 'link').map((m) => ({
      path: m.containerPath,
      target: `${WORKER_CREDENTIALS_DIR}/${m.fileName}`,
    }));
  }

  /** An agent's credential file content, or null when it is missing or not a
   * regular file (a symlink is never followed). */
  async read(userId: string, agentId: string): Promise<string | null> {
    const m = this.mapping(agentId);
    return readRegularFile(this.filePath(userId, m.fileName));
  }

  /** Overwrite an agent's credential file — in place for `bind` files (running
   * workers hold their inode), replaced atomically for `link` files. */
  async write(userId: string, agentId: string, content: string): Promise<void> {
    const m = this.mapping(agentId);
    await this.ensureUserDir(userId);
    const path = this.filePath(userId, m.fileName);
    await (m.share === 'link' ? replaceFile(path, content) : writeInPlace(path, content));
  }

  /** Returns true when the user's credential file holds a login (more than `{}`). */
  async getStatusForUser(userId: string, agentId: string): Promise<boolean> {
    return hasLogin(await this.read(userId, agentId));
  }

  /** Log an agent out in every worker of the user: a `bind` file becomes `{}`,
   * a `link` file is deleted (rm never follows a symlink). */
  async reset(userId: string, agentId: string): Promise<void> {
    const m = this.mapping(agentId);
    if (m.share === 'link') {
      await this.ensureUserDir(userId);
      await rm(this.filePath(userId, m.fileName), { recursive: true, force: true });
    } else {
      await this.write(userId, agentId, '{}');
    }
    useLogger().info(`[user-credentials] reset the ${agentId} login for user ${userId}`);
  }

  /** Return the per-user status for every known agent credential mapping. */
  async statusList(userId: string): Promise<CredentialInfo[]> {
    return Promise.all(
      AGENT_CREDENTIAL_MAPPINGS.map(async (m) => ({
        agentId: m.agentId,
        fileName: m.fileName,
        configured: await this.getStatusForUser(userId, m.agentId),
      })),
    );
  }

  /** Remove the user's entire data directory (credentials + anything else).
   * Also forgets the user from the ensureUserDir cache. */
  async removeUserData(userId: string): Promise<void> {
    this.seededUsers.delete(userId);
    await this.storage.removeUserDir(userId);
    useLogger().info(`[user-credentials] removed data directory for user ${userId}`);
  }

  /** Absolute path to the user's credentials directory, inside the container. */
  credentialsDir(userId: string): string {
    return join(this.storage.getUserDir(userId), 'credentials');
  }

  /** Absolute path to a specific credential file, inside the container. */
  filePath(userId: string, fileName: string): string {
    return join(this.credentialsDir(userId), fileName);
  }

  private mapping(agentId: string): AgentCredentialMapping {
    const m = AGENT_CREDENTIAL_MAPPINGS.find((c) => c.agentId === agentId);
    if (!m) throw new Error(`Unknown agent credential: ${agentId}`);
    return m;
  }
}
