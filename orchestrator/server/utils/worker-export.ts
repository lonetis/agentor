import { createGzip } from 'node:zlib';
import { createReadStream, createWriteStream } from 'node:fs';
import { stat, mkdir, writeFile, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import * as tar from 'tar-stream';
import type { Environment } from './environments';
import type { PortMapping } from './port-mapping-store';
import type { DomainMapping } from './domain-mapping-store';
import type { RepoConfig, MountConfig } from '../../shared/types';
import { AGENT_CREDENTIAL_MAPPINGS, WORKER_CREDENTIALS_DIR } from './agent-config';

/** Bumped when the bundle layout changes incompatibly. */
export const WORKER_EXPORT_VERSION = 1;

/** Container paths whose contents are exported as separate volume tars (their
 * data lives in volumes, which `docker export` deliberately omits). */
export const EXPORT_WORKSPACE_PATH = '/workspace';
export const EXPORT_AGENTS_PATH = '/home/agent/.agent-data';
/** Parent dirs the volume tars are restored under (tar entries are prefixed
 * with the basename of the source path). */
export const RESTORE_WORKSPACE_PARENT = '/';
export const RESTORE_AGENTS_PARENT = '/home/agent';

/**
 * Secrets that must never leave the machine in an export bundle — the owner's
 * tokens and keys, which are not portable (another user imports the bundle, or
 * the importer has their own logins). One registry for both payloads, next to
 * the agent registry it extends.
 *
 * `agents` — paths relative to the agent-data volume (`EXPORT_AGENTS_PATH`);
 * an entry excludes that file or everything below that directory:
 *   - every agent's OAuth credential file (derived from `AGENT_CREDENTIAL_MAPPINGS`,
 *     so a new agent is covered automatically) — per-user files (or symlinks to
 *     them) shared with every worker of the owner;
 *   - `.vscode/cli` — the VS Code tunnel CLI's login token and tunnel
 *     registration (bound to the owner's GitHub / Microsoft account);
 *   - `.agentor/ssh-host-keys` — the SSH app's host keys (a restored worker
 *     must not impersonate the source machine).
 *
 * `rootfs` — paths relative to `/` in the `docker export`:
 *   - `run/agentor` — the worker's runtime secrets (SSH private keys, the
 *     environment snapshot). A tmpfs normally keeps them out of the container
 *     layer, but a worker without the tmpfs creates the directory on disk;
 *   - `opt/agentor` — Agentor's own scripts. An imported worker always runs the
 *     scripts of the CURRENT worker image (copied in when its image is derived,
 *     see `ContainerManager`), so the exported copy would only be stale;
 *   - `tmp` — scratch space: temporary copies (older worker versions staged
 *     SSH key material there) and nothing a restored worker needs;
 *   - `home/agent/.agent-credentials` — the mountpoint of the owner's shared
 *     agent logins (`WORKER_CREDENTIALS_DIR`; a bind mount, normally not part
 *     of the export, excluded in case a worker wrote there unmounted);
 *   - the git hosting CLIs' and Docker's credential stores, which the boot
 *     fills with the owner's provider tokens (`glab config set … token`,
 *     `docker login` to each provider registry) in the container layer.
 */
export const EXPORT_SECRET_PATHS = {
  agents: [
    ...AGENT_CREDENTIAL_MAPPINGS.map((m) =>
      m.containerPath.startsWith(`${EXPORT_AGENTS_PATH}/`)
        ? m.containerPath.slice(EXPORT_AGENTS_PATH.length + 1)
        : m.containerPath.replace(/^\/+/, ''),
    ),
    '.vscode/cli',
    '.agentor/ssh-host-keys',
  ],
  rootfs: [
    'run/agentor',
    'opt/agentor',
    'tmp',
    WORKER_CREDENTIALS_DIR.replace(/^\/+/, ''),
    'home/agent/.config/gh',
    'home/agent/.config/glab-cli',
    'home/agent/.docker/config.json',
    'root/.docker/config.json',
    'root/.config/gh',
    'root/.config/glab-cli',
  ],
} as const;

/** The agents tar is made from `/home/agent/.agent-data`, so its entries carry
 * the volume's basename (`.agent-data/…`) — what `EXPORT_SECRET_PATHS.agents`
 * is matched under. */
export const AGENTS_TAR_ROOT = EXPORT_AGENTS_PATH.slice(EXPORT_AGENTS_PATH.lastIndexOf('/') + 1);

/** File names inside the outer bundle tar. */
export const BUNDLE_FILES = {
  manifest: 'manifest.json',
  rootfs: 'rootfs.tar.gz',
  workspace: 'workspace.tar.gz',
  agents: 'agents.tar.gz',
} as const;

/** What a port mapping looks like once stripped of identity for re-creation. */
export type ExportedPortMapping = Pick<
  PortMapping,
  'externalPort' | 'type' | 'internalPort' | 'appType' | 'instanceId'
>;

export type ExportedDomainMapping = Pick<
  DomainMapping,
  'subdomain' | 'baseDomain' | 'path' | 'protocol' | 'wildcard' | 'internalPort' | 'basicAuth'
>;

export interface WorkerExportManifest {
  version: number;
  exportedAt: string;
  /** Identity of the source worker (informational; not reused on import). */
  source: { id: string; displayName: string; containerName: string; imageName: string };
  /** The worker's own portable config, restored onto the new worker. SSH key
   * attachments and the list position are per-user/per-install and therefore
   * not exported. `setupScript` is absent in bundles written before it existed. */
  worker: { displayName: string; repos: RepoConfig[]; mounts: MountConfig[]; setupScript?: string; initScript: string };
  /** Full environment definition, embedded so the worker restores on a machine
   * that does not have the same environment. Matched/created on import, after
   * `normalizeEnvironmentFields` (older bundles carry removed fields such as
   * `enabledCapabilityIds` and lack newer ones such as `initScript`). */
  environment: Environment;
  portMappings: ExportedPortMapping[];
  domainMappings: ExportedDomainMapping[];
  /** Which payloads the bundle contains. */
  contents: { rootfs: boolean; workspace: boolean; agents: boolean };
}

/** Pipe a readable through gzip into a file; return the written size in bytes.
 * `signal` aborts the copy (and destroys `src`, e.g. a Docker archive stream). */
export async function writeGzipFile(src: NodeJS.ReadableStream, dest: string, signal?: AbortSignal): Promise<number> {
  await pipeline(src, createGzip(), createWriteStream(dest), { signal });
  return (await stat(dest)).size;
}

/** Entry name without a leading `./` or `/`, so prefix checks work on any tar. */
function entryPath(name: string): string {
  return name.replace(/^(\.\/|\/)+/, '');
}

/** Whether `name` is `prefix` itself or lies below it. */
function isUnder(name: string, prefix: string): boolean {
  const path = entryPath(name).replace(/\/+$/, '');
  return path === prefix || path.startsWith(`${prefix}/`);
}

const TAR_BLOCK = 512;

/** Buffered reads of exact byte counts from a chunked byte stream. */
class TarByteReader {
  private chunks: Buffer[] = [];
  private length = 0;
  private done = false;

  constructor(private readonly source: AsyncIterator<Buffer | Uint8Array>) {}

  private async fill(n: number): Promise<boolean> {
    while (this.length < n && !this.done) {
      const next = await this.source.next();
      if (next.done) {
        this.done = true;
        break;
      }
      const chunk = Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
      this.chunks.push(chunk);
      this.length += chunk.length;
    }
    return this.length >= n;
  }

  /** Exactly `n` bytes (small reads: headers, pax records), or null at the end. */
  async read(n: number): Promise<Buffer | null> {
    if (!(await this.fill(n))) return null;
    const all = this.chunks.length === 1 ? this.chunks[0]! : Buffer.concat(this.chunks);
    const out = all.subarray(0, n);
    const rest = all.subarray(n);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.length = rest.length;
    return out;
  }

  /** The next `n` bytes as they arrive (entry data, possibly gigabytes). */
  async *stream(n: number): AsyncGenerator<Buffer> {
    while (n > 0) {
      if (this.length === 0 && !(await this.fill(1))) throw new Error('Truncated tar archive');
      const chunk = this.chunks[0]!;
      if (chunk.length <= n) {
        this.chunks.shift();
        this.length -= chunk.length;
        n -= chunk.length;
        yield chunk;
      } else {
        this.chunks[0] = chunk.subarray(n);
        this.length -= n;
        yield chunk.subarray(0, n);
        n = 0;
      }
    }
  }

  /** Everything left, unchanged. */
  async *rest(): AsyncGenerator<Buffer> {
    yield* this.chunks;
    this.chunks = [];
    this.length = 0;
    for (;;) {
      const next = await this.source.next();
      if (next.done) return;
      yield Buffer.isBuffer(next.value) ? next.value : Buffer.from(next.value);
    }
  }
}

/** A tar numeric field: octal text, or GNU base-256 (high bit set) for values
 * beyond the octal range (files over 8 GiB). */
function tarNumber(field: Buffer): number {
  if (field[0]! & 0x80) {
    let value = field[0]! & 0x7f;
    for (let i = 1; i < field.length; i++) value = value * 256 + field[i]!;
    return value;
  }
  const text = field.toString('latin1').split('\0')[0]!.trim();
  return text ? parseInt(text, 8) : 0;
}

function tarString(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

/** The `path` / `linkpath` / `size` records of a pax extended header. */
function paxRecords(data: Buffer): Map<string, string> {
  const records = new Map<string, string>();
  let pos = 0;
  while (pos < data.length) {
    const space = data.indexOf(0x20, pos);
    if (space === -1) break;
    const length = parseInt(data.subarray(pos, space).toString('latin1'), 10);
    if (!(length > 0)) break;
    const record = data.subarray(space + 1, pos + length - 1); // minus the trailing newline
    const eq = record.indexOf(0x3d);
    if (eq !== -1) {
      const key = record.subarray(0, eq).toString('latin1');
      if (key === 'path' || key === 'linkpath' || key === 'size') records.set(key, record.subarray(eq + 1).toString('utf8'));
    }
    pos += length;
  }
  return records;
}

const paddedSize = (size: number) => Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;

/**
 * `chunks` with every occurrence of each of `secrets` overwritten with as many
 * `*` bytes. The length never changes, so a tar entry's size, padding and
 * header checksum stay valid. A match that straddles two chunks is found too:
 * the last `longest secret - 1` bytes are held back until the next chunk.
 */
async function* redactSecrets(chunks: AsyncIterable<Buffer>, secrets: readonly Buffer[]): AsyncGenerator<Buffer> {
  const keep = Math.max(...secrets.map((s) => s.length)) - 1;
  let carry: Buffer = Buffer.alloc(0);
  for await (const chunk of chunks) {
    let buf = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
    let copied = carry.length > 0; // concat already made a private copy
    for (const secret of secrets) {
      for (let i = buf.indexOf(secret); i !== -1; i = buf.indexOf(secret, i + secret.length)) {
        if (!copied) {
          // Never write into the source buffer (the reader may still hold it).
          buf = Buffer.from(buf);
          copied = true;
        }
        buf.fill(0x2a, i, i + secret.length);
      }
    }
    const emit = Math.max(0, buf.length - keep);
    if (emit > 0) yield buf.subarray(0, emit);
    carry = buf.subarray(emit);
  }
  if (carry.length > 0) yield carry;
}

/**
 * A tar stream without the entries `exclude` matches. Works on the raw 512-byte
 * blocks and passes every kept entry through byte for byte: re-packing with a
 * tar library would decode and re-encode pax records, and tar-stream reads
 * their values as UTF-8 — which corrupts binary extended attributes such as the
 * file capabilities of `/usr/bin/ping` in a `docker export`. Understands ustar
 * (with prefix), pax and GNU long-name headers, i.e. what Docker writes.
 */
async function* filterTarEntries(
  src: AsyncIterable<Buffer | Uint8Array>,
  exclude: (name: string, linkname: string, type: string) => boolean,
  /** Secret values overwritten in the kept entries' data (`redactSecrets`). */
  redact: readonly Buffer[] = [],
): AsyncGenerator<Buffer> {
  const reader = new TarByteReader(src[Symbol.asyncIterator]());
  // Meta headers (pax / GNU long name) wait for the entry they describe.
  let pending: Buffer[] = [];
  let pax: Map<string, string> | undefined;
  let longName: string | undefined;
  let longLink: string | undefined;

  for (;;) {
    const header = await reader.read(TAR_BLOCK);
    if (!header) {
      yield* pending; // truncated archive — pass on what there is
      return;
    }
    if (header.every((b) => b === 0)) {
      // End-of-archive marker: the rest is padding.
      yield header;
      yield* reader.rest();
      return;
    }
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    let size = tarNumber(header.subarray(124, 136));

    if (type === 'x' || type === 'L' || type === 'K' || type === 'g') {
      const data = await reader.read(paddedSize(size));
      if (!data) throw new Error('Truncated tar archive');
      const body = data.subarray(0, size);
      if (type === 'g') {
        yield header;
        yield data;
        continue;
      }
      pending.push(header, data);
      if (type === 'x') pax = paxRecords(body);
      else if (type === 'L') longName = tarString(body);
      else longLink = tarString(body);
      continue;
    }

    if (pax?.has('size')) size = Number(pax.get('size'));
    const ustar = header.subarray(257, 262).toString('latin1') === 'ustar';
    const prefix = ustar ? tarString(header.subarray(345, 500)) : '';
    const shortName = tarString(header.subarray(0, 100));
    const name = pax?.get('path') ?? longName ?? (prefix ? `${prefix}/${shortName}` : shortName);
    const linkname = pax?.get('linkpath') ?? longLink ?? tarString(header.subarray(157, 257));
    // Like tar-stream: directories carry no data, every other type `size` bytes.
    const dataLength = type === '5' ? 0 : paddedSize(size);

    if (exclude(name, linkname, type)) {
      for await (const _ of reader.stream(dataLength)) { /* skip */ }
    } else {
      yield* pending;
      yield header;
      yield* redact.length > 0 ? redactSecrets(reader.stream(dataLength), redact) : reader.stream(dataLength);
    }
    pending = [];
    pax = undefined;
    longName = undefined;
    longLink = undefined;
  }
}

/** A tar without the entries `exclude` matches, gzipped into a file. Returns
 * the written size. A hard link whose target is excluded is dropped too —
 * kept alone it would point at nothing and break the extraction. */
async function writeFilteredTarGz(
  src: NodeJS.ReadableStream,
  dest: string,
  exclude: (name: string) => boolean,
  signal?: AbortSignal,
  redact: readonly string[] = [],
): Promise<number> {
  const filtered = filterTarEntries(
    src as AsyncIterable<Buffer>,
    (name, linkname, type) => exclude(name) || (type === '1' && linkname !== '' && exclude(linkname)),
    redact.filter((v) => v.length > 0).map((v) => Buffer.from(v, 'utf8')),
  );
  try {
    await pipeline(Readable.from(filtered, { objectMode: false }), createGzip(), createWriteStream(dest), { signal });
  } finally {
    // The filter reads `src` through an async iterator; after an abort or a
    // failure nothing reads on, so close the source (the Docker HTTP stream).
    (src as NodeJS.ReadableStream & { destroy?: () => void }).destroy?.();
  }
  return (await stat(dest)).size;
}

/** Re-pack an agents tar (entries under `<root>/`, see `AGENTS_TAR_ROOT`)
 * without the `exclude` paths (relative to the volume: a file, or a directory
 * and everything below it), then gzip to a file. Every value in `redact` is
 * overwritten in the remaining files' contents — the worker token, which the
 * agents' MCP server configs carry in the worker MCP URL. Returns the written
 * size. */
export function writeFilteredAgentsGz(
  src: NodeJS.ReadableStream,
  dest: string,
  exclude: readonly string[],
  signal?: AbortSignal,
  redact: readonly string[] = [],
): Promise<number> {
  const prefixes = exclude.map((p) => `${AGENTS_TAR_ROOT}/${p.replace(/\/+$/, '')}`);
  return writeFilteredTarGz(src, dest, (name) => prefixes.some((p) => isUnder(name, p)), signal, redact);
}

/** Gzip a `docker export` stream into a file without the `exclude` paths
 * (relative to `/`, see `EXPORT_SECRET_PATHS.rootfs`), with every value in
 * `redact` overwritten in the file contents. Returns the written size. */
export function writeFilteredRootfsGz(
  src: NodeJS.ReadableStream,
  dest: string,
  exclude: readonly string[],
  signal?: AbortSignal,
  redact: readonly string[] = [],
): Promise<number> {
  return writeFilteredTarGz(src, dest, (name) => exclude.some((p) => isUnder(name, p)), signal, redact);
}

/** A tar stream with every entry below `from` (e.g. `agentor`) moved below `to`
 * (e.g. `opt/.agentor-incoming`); other entries are dropped. Hard-link targets
 * are moved along. Used to place a directory read with `getArchive` at another
 * path of a container with `putArchive`, which can only extract into an
 * existing directory. */
export function relocateTar(src: NodeJS.ReadableStream, from: string, to: string): Readable {
  const extract = tar.extract();
  const pack = tar.pack();
  const move = (name: string) => `${to}${entryPath(name).slice(from.length)}`;

  extract.on('entry', (header, stream, next) => {
    if (!isUnder(header.name, from)) {
      stream.on('end', next);
      stream.resume();
      return;
    }
    const moved = { ...header, name: move(header.name) };
    if (header.type === 'link' && header.linkname && isUnder(header.linkname, from)) moved.linkname = move(header.linkname);
    // tar-stream re-emits pax records after the name it writes, so a decoded
    // `path` / `linkpath` would win over the new name.
    if (header.pax) {
      const { path: _path, linkpath: _linkpath, ...rest } = header.pax as Record<string, string>;
      moved.pax = Object.keys(rest).length > 0 ? rest : undefined;
    }
    stream.pipe(pack.entry(moved, next));
  });
  extract.on('finish', () => pack.finalize());
  extract.on('error', (err) => pack.destroy(err));
  pipeline(src, extract).catch((err) => pack.destroy(err instanceof Error ? err : new Error(String(err))));
  // streamx stream; interoperates with Node streams at runtime (see packBundle).
  return pack as unknown as Readable;
}

/** Build the outer bundle tar as a readable stream, sourcing each entry from a
 * temp file (sizes are known via stat, so no buffering). */
export function packBundle(files: { name: string; path: string }[]): Readable {
  const pack = tar.pack();
  (async () => {
    for (const f of files) {
      const size = (await stat(f.path)).size;
      await new Promise<void>((resolve, reject) => {
        const entry = pack.entry({ name: f.name, size }, (err) => (err ? reject(err) : resolve()));
        createReadStream(f.path).pipe(entry);
      });
    }
    pack.finalize();
  })().catch((err) => pack.destroy(err instanceof Error ? err : new Error(String(err))));
  // tar-stream ships its own types since 3.3, typing the pack as a streamx
  // Readable. streamx streams interoperate with Node streams at runtime
  // (pipe / pipeline / h3 sendStream), but the two types are unrelated.
  return pack as unknown as Readable;
}

/** Write the manifest JSON to a file. */
export async function writeManifest(manifest: WorkerExportManifest, dest: string): Promise<void> {
  await writeFile(dest, JSON.stringify(manifest, null, 2));
}

export interface ExtractedBundle {
  manifest: WorkerExportManifest;
  /** Absolute paths to the extracted part files that were present. */
  rootfsPath?: string;
  workspacePath?: string;
  agentsPath?: string;
}

/** Extract the outer bundle tar into `destDir`, returning the parsed manifest
 * and the paths of any extracted payloads. */
export async function extractBundle(bundlePath: string, destDir: string): Promise<ExtractedBundle> {
  await mkdir(destDir, { recursive: true });
  const known = new Set<string>(Object.values(BUNDLE_FILES));
  const present = new Set<string>();
  const extract = tar.extract();

  await new Promise<void>((resolve, reject) => {
    extract.on('entry', (header, stream, next) => {
      const name = header.name.replace(/^\.?\//, '');
      if (!known.has(name)) {
        stream.on('end', next);
        stream.resume();
        return;
      }
      present.add(name);
      pipeline(stream, createWriteStream(join(destDir, name)))
        .then(() => next())
        .catch((err) => reject(err));
    });
    extract.on('finish', resolve);
    extract.on('error', reject);
    createReadStream(bundlePath).pipe(extract);
  });

  if (!present.has(BUNDLE_FILES.manifest)) {
    throw new Error('Invalid worker export: manifest.json missing');
  }
  const manifestRaw = await readFile(join(destDir, BUNDLE_FILES.manifest), 'utf8');
  const manifest = JSON.parse(manifestRaw) as WorkerExportManifest;

  // Enforce the version gate the constant promises: reject a bundle produced by
  // a newer, incompatible exporter rather than silently restoring it with
  // mismatched semantics. Older versions (<= current) are still accepted.
  if (typeof manifest.version !== 'number') {
    throw new Error('Invalid worker export: manifest.version is missing or not a number');
  }
  if (manifest.version > WORKER_EXPORT_VERSION) {
    throw new Error(
      `Unsupported worker export: bundle version ${manifest.version} is newer than supported version ${WORKER_EXPORT_VERSION}`,
    );
  }

  return {
    manifest,
    rootfsPath: present.has(BUNDLE_FILES.rootfs) ? join(destDir, BUNDLE_FILES.rootfs) : undefined,
    workspacePath: present.has(BUNDLE_FILES.workspace) ? join(destDir, BUNDLE_FILES.workspace) : undefined,
    agentsPath: present.has(BUNDLE_FILES.agents) ? join(destDir, BUNDLE_FILES.agents) : undefined,
  };
}
