import { test, expect, type APIRequestContext } from '@playwright/test';
import { createHash, generateKeyPairSync, type KeyObject } from 'node:crypto';
// `ssh2` ships as CommonJS; destructure from the default import so Playwright's
// ESM loader doesn't trip on named exports.
import ssh2 from 'ssh2';
import { createTestUser, deleteTestUser, signedInContext, type CreatedUser } from '../helpers/test-users';

const { utils: sshUtils } = ssh2 as unknown as { utils: typeof import('ssh2').utils };

/**
 * Per-user SSH key pairs (`/api/account/ssh-keys`): generated (Ed25519) or
 * imported (OpenSSH or PEM, unencrypted), named (the name is the key's file
 * name inside workers), never returned with the private key. Keys are created
 * at test time with node's crypto and ssh2's key generator; fingerprints are
 * recomputed here from the public key blob (`SHA256:` + unpadded base64, like
 * `ssh-keygen -l`).
 */

interface SshKeyInfo {
  id: string;
  userId: string;
  name: string;
  publicKey: string;
  fingerprint: string;
  keyType: string;
  createdAt: string;
  updatedAt: string;
}

function sshString(buf: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(buf.length);
  return Buffer.concat([len, buf]);
}

function sshMpint(buf: Buffer): Buffer {
  let i = 0;
  while (i < buf.length - 1 && buf[i] === 0) i++;
  let v = buf.subarray(i);
  if (v[0]! & 0x80) v = Buffer.concat([Buffer.from([0]), v]);
  return sshString(v);
}

/** The SSH wire-format public key blob of a node KeyObject. */
function publicBlobOf(key: KeyObject): Buffer {
  const jwk = key.export({ format: 'jwk' }) as { kty: string; crv?: string; x?: string; n?: string; e?: string };
  if (jwk.kty === 'OKP' && jwk.crv === 'Ed25519') {
    return Buffer.concat([sshString(Buffer.from('ssh-ed25519')), sshString(Buffer.from(jwk.x!, 'base64url'))]);
  }
  if (jwk.kty === 'RSA') {
    return Buffer.concat([
      sshString(Buffer.from('ssh-rsa')),
      sshMpint(Buffer.from(jwk.e!, 'base64url')),
      sshMpint(Buffer.from(jwk.n!, 'base64url')),
    ]);
  }
  throw new Error(`unsupported key ${jwk.kty}`);
}

function blobOfLine(line: string): Buffer {
  return Buffer.from(line.trim().split(/\s+/)[1]!, 'base64');
}

function fingerprintOf(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

function uniqueName(prefix: string): string {
  return `${prefix}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

test.describe.serial('Account SSH keys', () => {
  let user: CreatedUser | undefined;
  let ctx: APIRequestContext;
  const created: SshKeyInfo[] = [];

  async function createKey(data: Record<string, unknown>) {
    const res = await ctx.post('/api/account/ssh-keys', { data });
    const text = await res.text();
    let body: any = {};
    try {
      body = JSON.parse(text);
    } catch {
      // keep {}
    }
    if (res.status() === 201) created.push(body);
    return { status: res.status(), body, text };
  }

  test.beforeAll(async () => {
    user = await createTestUser('SSH Keys');
    ctx = await signedInContext(user.email, user.password);
  });

  test.afterAll(async () => {
    for (const k of created) await ctx.delete(`/api/account/ssh-keys/${k.id}`).catch(() => undefined);
    await ctx?.dispose().catch(() => undefined);
    if (user) await deleteTestUser(user.id);
  });

  test('generates an Ed25519 key: a valid public key line and its fingerprint, never the private key', async () => {
    const name = uniqueName('gen');
    const { status, body, text } = await createKey({ name });
    expect(status).toBe(201);
    expect(text).not.toContain('PRIVATE KEY');
    expect(body.privateKey).toBeUndefined();
    expect(body.name).toBe(name);
    expect(body.userId).toBe(user!.id);
    expect(body.keyType).toBe('ssh-ed25519');
    expect(body.publicKey).toMatch(new RegExp(`^ssh-ed25519 AAAAC3NzaC1lZDI1NTE5[A-Za-z0-9+/]+=* agentor:${name}$`));

    const blob = blobOfLine(body.publicKey);
    // string "ssh-ed25519" + string(32-byte key)
    expect(blob.length).toBe(4 + 11 + 4 + 32);
    expect(body.fingerprint).toBe(fingerprintOf(blob));
    const parsed = sshUtils.parseKey(body.publicKey);
    expect(parsed instanceof Error).toBe(false);
    if (!(parsed instanceof Error)) expect(parsed.type).toBe('ssh-ed25519');

    // Two generated keys are different keys.
    const second = await createKey({ name: uniqueName('gen2') });
    expect(second.status).toBe(201);
    expect(second.body.fingerprint).not.toBe(body.fingerprint);
  });

  test('imports an unencrypted OpenSSH Ed25519 key, with or without its public half', async () => {
    const pair = sshUtils.generateKeyPairSync('ed25519', { comment: 'laptop@example' });
    const expected = fingerprintOf(blobOfLine(pair.public));

    const plain = await createKey({ name: uniqueName('openssh-ed'), privateKey: pair.private });
    expect(plain.status, plain.text).toBe(201);
    expect(plain.body.keyType).toBe('ssh-ed25519');
    expect(plain.body.fingerprint).toBe(expected);
    // Same key, comment replaced by the Agentor name.
    expect(blobOfLine(plain.body.publicKey).equals(blobOfLine(pair.public))).toBe(true);
    expect(plain.body.publicKey.endsWith(` agentor:${plain.body.name}`)).toBe(true);

    const withPublic = await createKey({ name: uniqueName('openssh-ed-pub'), privateKey: pair.private, publicKey: pair.public });
    expect(withPublic.status, withPublic.text).toBe(201);
    expect(withPublic.body.fingerprint).toBe(expected);
  });

  test('imports an unencrypted OpenSSH RSA key', async () => {
    const pair = sshUtils.generateKeyPairSync('rsa', { bits: 2048, comment: 'rsa@example' });
    const res = await createKey({ name: uniqueName('openssh-rsa'), privateKey: pair.private });
    expect(res.status, res.text).toBe(201);
    expect(res.body.keyType).toBe('ssh-rsa');
    expect(res.body.fingerprint).toBe(fingerprintOf(blobOfLine(pair.public)));
  });

  test('imports PEM keys: PKCS#1 RSA and PKCS#8 Ed25519', async () => {
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const rsaPem = rsa.privateKey.export({ type: 'pkcs1', format: 'pem' }) as string;
    expect(rsaPem).toContain('BEGIN RSA PRIVATE KEY');
    const rsaRes = await createKey({ name: uniqueName('pem-rsa'), privateKey: rsaPem });
    expect(rsaRes.status, rsaRes.text).toBe(201);
    expect(rsaRes.body.keyType).toBe('ssh-rsa');
    expect(rsaRes.body.fingerprint).toBe(fingerprintOf(publicBlobOf(rsa.publicKey)));

    const ed = generateKeyPairSync('ed25519');
    const edPem = ed.privateKey.export({ type: 'pkcs8', format: 'pem' }) as string;
    expect(edPem).toContain('BEGIN PRIVATE KEY');
    const edRes = await createKey({ name: uniqueName('pem-ed'), privateKey: edPem });
    expect(edRes.status, edRes.text).toBe(201);
    expect(edRes.body.keyType).toBe('ssh-ed25519');
    expect(edRes.body.fingerprint).toBe(fingerprintOf(publicBlobOf(ed.publicKey)));
  });

  test('refuses passphrase-protected keys, mismatched public keys and things that are not private keys', async () => {
    const encOpenssh = sshUtils.generateKeyPairSync('ed25519', { passphrase: 'secret', cipher: 'aes256-ctr', rounds: 4 });
    const ed = generateKeyPairSync('ed25519');
    const encPkcs8 = ed.privateKey.export({ type: 'pkcs8', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret' }) as string;
    expect(encPkcs8).toContain('ENCRYPTED PRIVATE KEY');
    const rsa = generateKeyPairSync('rsa', { modulusLength: 2048 });
    const encPkcs1 = rsa.privateKey.export({ type: 'pkcs1', format: 'pem', cipher: 'aes-256-cbc', passphrase: 'secret' }) as string;
    expect(encPkcs1).toContain('Proc-Type: 4,ENCRYPTED');

    for (const [label, privateKey] of [['encrypted OpenSSH', encOpenssh.private], ['encrypted PKCS#8', encPkcs8], ['encrypted PKCS#1', encPkcs1]]) {
      const res = await createKey({ name: uniqueName('enc'), privateKey });
      expect(res.status, label).toBe(400);
      expect(res.text, label).toContain('passphrase');
    }

    const a = sshUtils.generateKeyPairSync('ed25519');
    const b = sshUtils.generateKeyPairSync('ed25519');
    const mismatch = await createKey({ name: uniqueName('mismatch'), privateKey: a.private, publicKey: b.public });
    expect(mismatch.status).toBe(400);
    expect(mismatch.text).toContain('does not match');

    expect((await createKey({ name: uniqueName('pubonly'), privateKey: a.public })).status).toBe(400);
    expect((await createKey({ name: uniqueName('garbage'), privateKey: 'definitely not a key' })).status).toBe(400);
    // A public key alone cannot be attached to workers (they need the private key).
    expect((await createKey({ name: uniqueName('nopriv'), publicKey: a.public })).status).toBe(400);
    expect((await createKey({ name: uniqueName('badtype'), privateKey: 42 })).status).toBe(400);
  });

  test('names: duplicates are 409 (ignoring case); invalid names are 400', async () => {
    const name = uniqueName('Dup');
    expect((await createKey({ name })).status).toBe(201);
    expect((await createKey({ name })).status).toBe(409);
    expect((await createKey({ name: name.toLowerCase() })).status).toBe(409);

    for (const bad of ['', '   ', '.hidden', 'key.pub', 'has space', 'slash/name', 'x'.repeat(65)]) {
      expect((await createKey({ name: bad })).status, JSON.stringify(bad)).toBe(400);
    }
    expect((await createKey({})).status).toBe(400);
  });

  test('the list holds the caller\'s keys without private keys; other users never see them', async ({ request }) => {
    const res = await ctx.get('/api/account/ssh-keys');
    expect(res.status()).toBe(200);
    const text = await res.text();
    expect(text).not.toContain('PRIVATE KEY');
    const list = JSON.parse(text) as SshKeyInfo[];
    expect(list.map((k) => k.id)).toEqual(expect.arrayContaining(created.map((k) => k.id)));
    for (const k of list) {
      expect(k).not.toHaveProperty('privateKey');
      expect(k.userId).toBe(user!.id);
    }

    // The admin (the default test identity) neither lists nor touches them.
    const adminList = (await (await request.get('/api/account/ssh-keys')).json()) as SshKeyInfo[];
    const ids = new Set(created.map((k) => k.id));
    expect(adminList.some((k) => ids.has(k.id))).toBe(false);
    const target = created[0]!;
    expect((await request.patch(`/api/account/ssh-keys/${target.id}`, { data: { name: uniqueName('steal') } })).status()).toBe(404);
    expect((await request.delete(`/api/account/ssh-keys/${target.id}`)).status()).toBe(404);
  });

  test('rename keeps the key and moves the comment; delete removes it', async () => {
    const original = (await createKey({ name: uniqueName('ren') })).body as SshKeyInfo;
    const other = (await createKey({ name: uniqueName('ren-other') })).body as SshKeyInfo;
    const newName = uniqueName('renamed');

    const res = await ctx.patch(`/api/account/ssh-keys/${original.id}`, { data: { name: newName } });
    expect(res.status()).toBe(200);
    const renamed = (await res.json()) as SshKeyInfo & { privateKey?: string };
    expect(renamed.privateKey).toBeUndefined();
    expect(renamed.id).toBe(original.id);
    expect(renamed.name).toBe(newName);
    expect(renamed.fingerprint).toBe(original.fingerprint);
    expect(blobOfLine(renamed.publicKey).equals(blobOfLine(original.publicKey))).toBe(true);
    expect(renamed.publicKey.endsWith(` agentor:${newName}`)).toBe(true);

    expect((await ctx.patch(`/api/account/ssh-keys/${original.id}`, { data: { name: other.name } })).status()).toBe(409);
    expect((await ctx.patch(`/api/account/ssh-keys/${original.id}`, { data: { name: 'bad name' } })).status()).toBe(400);
    expect((await ctx.patch('/api/account/ssh-keys/00000000-0000-4000-8000-000000000000', { data: { name: uniqueName('x') } })).status()).toBe(404);

    const del = await ctx.delete(`/api/account/ssh-keys/${original.id}`);
    expect(del.status()).toBe(200);
    expect(await del.json()).toEqual({ ok: true });
    expect((await ctx.delete(`/api/account/ssh-keys/${original.id}`)).status()).toBe(404);
    const list = (await (await ctx.get('/api/account/ssh-keys')).json()) as SshKeyInfo[];
    expect(list.map((k) => k.id)).not.toContain(original.id);
    expect(list.map((k) => k.id)).toContain(other.id);
  });

  test('the routes need a session', async ({ playwright }) => {
    const base = process.env.BASE_URL || 'http://localhost:3000';
    const anon = await playwright.request.newContext({
      baseURL: base,
      extraHTTPHeaders: { Origin: base },
      storageState: { cookies: [], origins: [] },
    });
    try {
      expect((await anon.get('/api/account/ssh-keys')).status()).toBe(401);
      expect((await anon.post('/api/account/ssh-keys', { data: { name: 'anon' } })).status()).toBe(401);
    } finally {
      await anon.dispose();
    }
  });
});
