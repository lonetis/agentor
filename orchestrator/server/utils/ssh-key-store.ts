import { randomUUID } from 'node:crypto';
import { createError } from 'h3';
import { UserScopedJsonStore } from './user-scoped-store';
import { generateEd25519Key, importPrivateKey, MAX_PRIVATE_KEY_LENGTH, SshKeyFormatError, type SshKeyMaterial } from './ssh-key-format';
import type { CreateSshKeyRequest, SshKeyInfo, SshKeyRecord } from '../../shared/types';

/** Key names become file names inside workers (`/run/agentor/ssh/<name>` and
 * `<name>.pub`), so they are restricted to a portable file-name alphabet. */
export const SSH_KEY_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;

/** Comment written into generated keys and every stored public key line, so a
 * key found on a server (authorized_keys, GitHub) can be traced back to Agentor. */
function keyComment(name: string): string {
  return `agentor:${name}`;
}

function badRequest(message: string): never {
  throw createError({ statusCode: 400, statusMessage: message });
}

/** Validates a key name; returns it trimmed. */
export function validateSshKeyName(raw: unknown): string {
  if (typeof raw !== 'string') badRequest('name is required and must be a string');
  const name = raw.trim();
  if (!SSH_KEY_NAME_RE.test(name)) {
    badRequest('name must be 1-64 characters of A-Z, a-z, 0-9, ".", "_" or "-" (it becomes the key file name in the worker)');
  }
  // A leading dot would hide the file (and "."/".." name the directory itself);
  // a ".pub" suffix would collide with another key's public key file.
  if (name.startsWith('.')) badRequest('name must not start with "."');
  if (name.toLowerCase().endsWith('.pub')) badRequest('name must not end with ".pub" (reserved for the public key file)');
  return name;
}

/**
 * Per-user SSH key pairs at `<DATA_DIR>/users/<userId>/ssh-keys.json` (keyed by
 * UUID `id`). Keys are strictly private to their owner — there is no admin
 * view of other users' keys. Every mutation is validated and rolled back in
 * memory when persisting fails, so the in-memory view never diverges from disk
 * (a key that only existed in memory could be attached to a worker and then
 * vanish on restart).
 *
 * Validation errors are thrown as h3 errors (400 / 404 / 409) so the account
 * routes stay thin.
 */
export class SshKeyStore extends UserScopedJsonStore<string, SshKeyRecord> {
  constructor(dataDir: string) {
    // 0o600: the file holds private keys and, unlike the credential files, is
    // never bind-mounted into a worker (keys reach workers over the API).
    super(dataDir, 'ssh-keys.json', (k) => k.id, { fileMode: 0o600 });
  }

  /** The user's keys, oldest first (stable order for the UI and for the files
   * written into workers). */
  override listForUser(userId: string): SshKeyRecord[] {
    return super
      .listForUser(userId)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.name.localeCompare(b.name));
  }

  getForUser(userId: string, id: string): SshKeyRecord | undefined {
    return this.get(userId, id);
  }

  /** Generates (no `privateKey`) or imports a key. */
  async create(userId: string, input: CreateSshKeyRequest): Promise<SshKeyRecord> {
    if (!input || typeof input !== 'object' || Array.isArray(input)) badRequest('Request body must be a JSON object');
    const name = validateSshKeyName(input.name);
    if (input.privateKey !== undefined && typeof input.privateKey !== 'string') badRequest('privateKey must be a string');
    if (input.publicKey !== undefined && typeof input.publicKey !== 'string') badRequest('publicKey must be a string');
    const privateKey = input.privateKey?.trim() ? input.privateKey : undefined;
    const publicKey = input.publicKey?.trim() ? input.publicKey : undefined;
    if (!privateKey && publicKey) {
      badRequest('publicKey requires privateKey (workers need the private key); omit both to generate a new key');
    }
    if (privateKey && privateKey.length > MAX_PRIVATE_KEY_LENGTH) badRequest('privateKey is too long');

    let material: SshKeyMaterial;
    try {
      material = privateKey
        ? importPrivateKey(privateKey, keyComment(name), publicKey)
        : generateEd25519Key(keyComment(name));
    } catch (err) {
      if (err instanceof SshKeyFormatError) badRequest(err.message);
      throw err;
    }

    // The name check and the in-memory insert below run in the same
    // synchronous block, so two concurrent creates cannot both take a name.
    this.assertNameFree(userId, name);
    const now = new Date().toISOString();
    const record: SshKeyRecord = {
      id: randomUUID(),
      userId,
      name,
      publicKey: material.publicKey,
      privateKey: material.privateKey,
      fingerprint: material.fingerprint,
      keyType: material.keyType,
      createdAt: now,
      updatedAt: now,
    };
    try {
      await this.setItem(userId, record);
    } catch (err) {
      this.forget(userId, record.id);
      throw err;
    }
    useLogger().info(`[ssh-keys] ${privateKey ? 'imported' : 'generated'} ${record.keyType} key "${name}" (${record.fingerprint}) for user ${userId}`);
    return record;
  }

  /** Renames a key. The comment of the stored public key line follows the
   * name; the private key (and so the fingerprint) is unchanged. */
  async rename(userId: string, id: string, rawName: unknown): Promise<SshKeyRecord> {
    const existing = this.get(userId, id);
    if (!existing) throw createError({ statusCode: 404, statusMessage: 'SSH key not found' });
    const name = validateSshKeyName(rawName);
    if (name === existing.name) return existing;
    this.assertNameFree(userId, name, id);
    const [keyType, blob] = existing.publicKey.split(/\s+/);
    const updated: SshKeyRecord = {
      ...existing,
      name,
      publicKey: `${keyType} ${blob} ${keyComment(name)}`,
      updatedAt: new Date().toISOString(),
    };
    try {
      await this.setItem(userId, updated);
    } catch (err) {
      this.restore(userId, existing);
      throw err;
    }
    useLogger().info(`[ssh-keys] renamed key "${existing.name}" to "${name}" for user ${userId}`);
    return updated;
  }

  /** Deletes a key; false when the user has no such key. Detaching it from
   * workers is the caller's job (`ContainerManager.removeSshKeyReferences`). */
  async delete(userId: string, id: string): Promise<boolean> {
    const existing = this.get(userId, id);
    if (!existing) return false;
    try {
      await this.deleteItem(userId, id);
    } catch (err) {
      this.restore(userId, existing);
      throw err;
    }
    useLogger().info(`[ssh-keys] deleted key "${existing.name}" (${existing.fingerprint}) for user ${userId}`);
    return true;
  }

  /** Strips the private key — the only shape account routes may return. */
  toInfo(record: SshKeyRecord): SshKeyInfo {
    const { privateKey: _privateKey, ...info } = record;
    return info;
  }

  private assertNameFree(userId: string, name: string, exceptId?: string): void {
    const lower = name.toLowerCase();
    const clash = this.listForUser(userId).find((k) => k.id !== exceptId && k.name.toLowerCase() === lower);
    if (clash) {
      throw createError({ statusCode: 409, statusMessage: `An SSH key named "${clash.name}" already exists` });
    }
  }

  /** Drops an item from memory only (rollback of a failed insert). */
  private forget(userId: string, id: string): void {
    const map = this.items.get(userId);
    map?.delete(id);
    if (map && map.size === 0) this.items.delete(userId);
  }

  /** Puts a previous version back into memory only (rollback of a failed
   * update / delete — the file on disk still holds that version). */
  private restore(userId: string, record: SshKeyRecord): void {
    let map = this.items.get(userId);
    if (!map) {
      map = new Map();
      this.items.set(userId, map);
    }
    map.set(record.id, record);
  }
}
