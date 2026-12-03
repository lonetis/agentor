import { createECDH, createHash, createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from 'node:crypto';

/**
 * SSH key encoding helpers for the per-user SSH key store (`ssh-key-store.ts`).
 *
 * Workers receive every attached key as an OpenSSH `openssh-key-v1` file, the
 * format every OpenSSH client and `git` (SSH signing) reads. Node's crypto can
 * generate and parse keys but only speaks PEM/DER/JWK, so this module carries a
 * small implementation of the SSH wire format (RFC 4251 §5 / RFC 4253 §6.6,
 * RFC 5656 for ECDSA, RFC 8709 for Ed25519) and of OpenSSH's PROTOCOL.key
 * container. Supported:
 *
 * - generation: Ed25519
 * - import, OpenSSH format: any key type (the public key is read from the
 *   unencrypted header; RSA / ECDSA / Ed25519 private parts are additionally
 *   checked against it). The file is stored as given (re-armored only).
 * - import, PEM (PKCS#1 RSA, SEC1 EC, PKCS#8 RSA/EC/Ed25519): converted to the
 *   OpenSSH format so workers always get one format.
 *
 * Passphrase-protected keys are rejected: workers have nobody to unlock them.
 */

/** A user-facing validation error (the routes turn it into HTTP 400). */
export class SshKeyFormatError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SshKeyFormatError';
  }
}

/** The complete key material the store persists. */
export interface SshKeyMaterial {
  /** Private key in OpenSSH `openssh-key-v1` armor, LF line endings, trailing newline. */
  privateKey: string;
  /** `<keyType> <base64 blob> <comment>` — an authorized_keys / GitHub "SSH key" line. */
  publicKey: string;
  /** `SHA256:<base64 without padding>` — identical to `ssh-keygen -l`. */
  fingerprint: string;
  /** SSH algorithm name from the public key blob, e.g. `ssh-ed25519`, `ssh-rsa`, `ecdsa-sha2-nistp256`. */
  keyType: string;
}

const PASSPHRASE_MESSAGE = 'passphrase-protected keys are not supported (workers cannot unlock them); remove the passphrase first, e.g. `ssh-keygen -p -N "" -f <keyfile>`';
/** Large enough for a 16384-bit RSA key in any supported armor. */
export const MAX_PRIVATE_KEY_LENGTH = 32 * 1024;
const MAX_PUBLIC_KEY_LENGTH = 16 * 1024;
/** RSA keys below this size are refused by current OpenSSH (`RequiredRSASize`). */
const MIN_RSA_BITS = 1024;
const OPENSSH_MAGIC = Buffer.from('openssh-key-v1\0', 'latin1');
/** Block size of the `none` cipher — the private section is padded to it. */
const OPENSSH_NONE_BLOCK_SIZE = 8;

interface EcCurve {
  /** JWK `crv`. */
  jwk: 'P-256' | 'P-384' | 'P-521';
  /** SSH curve identifier (RFC 5656 §6.1). */
  ssh: 'nistp256' | 'nistp384' | 'nistp521';
  /** OpenSSL curve name for `createECDH`. */
  openssl: string;
  /** Byte length of a field element / coordinate. */
  size: number;
}

const EC_CURVES: EcCurve[] = [
  { jwk: 'P-256', ssh: 'nistp256', openssl: 'prime256v1', size: 32 },
  { jwk: 'P-384', ssh: 'nistp384', openssl: 'secp384r1', size: 48 },
  { jwk: 'P-521', ssh: 'nistp521', openssl: 'secp521r1', size: 66 },
];

// ---------------------------------------------------------------------------
// SSH wire format
// ---------------------------------------------------------------------------

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32BE(n >>> 0);
  return b;
}

function sshString(data: Buffer | string): Buffer {
  const bytes = typeof data === 'string' ? Buffer.from(data, 'utf8') : data;
  return Buffer.concat([u32(bytes.length), bytes]);
}

/** Encodes an unsigned big-endian integer as an SSH `mpint` (minimal length,
 * a leading 0x00 when the high bit is set so it stays positive). */
function sshMpint(unsigned: Buffer): Buffer {
  let start = 0;
  while (start < unsigned.length && unsigned[start] === 0) start++;
  let bytes = unsigned.subarray(start);
  if (bytes.length > 0 && (bytes[0]! & 0x80) !== 0) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return sshString(bytes);
}

function toBigInt(unsigned: Buffer): bigint {
  return unsigned.length === 0 ? 0n : BigInt(`0x${unsigned.toString('hex')}`);
}

/** Bounds-checked reader over an SSH-encoded buffer. Every overrun is reported
 * as a format error naming what was being read. */
class SshReader {
  private offset = 0;
  private readonly buf: Buffer;
  private readonly what: string;

  constructor(buf: Buffer, what: string) {
    this.buf = buf;
    this.what = what;
  }

  get remaining(): number {
    return this.buf.length - this.offset;
  }

  uint32(): number {
    if (this.remaining < 4) throw new SshKeyFormatError(`${this.what} is truncated`);
    const value = this.buf.readUInt32BE(this.offset);
    this.offset += 4;
    return value;
  }

  bytes(): Buffer {
    const length = this.uint32();
    if (length > this.remaining) throw new SshKeyFormatError(`${this.what} is truncated`);
    const value = this.buf.subarray(this.offset, this.offset + length);
    this.offset += length;
    return value;
  }

  text(): string {
    return this.bytes().toString('utf8');
  }

  /** An mpint as an unsigned big-endian buffer (negative values are invalid in keys). */
  mpint(): Buffer {
    const raw = this.bytes();
    if (raw.length > 0 && (raw[0]! & 0x80) !== 0) throw new SshKeyFormatError(`${this.what} contains a negative integer`);
    let start = 0;
    while (start < raw.length && raw[start] === 0) start++;
    return raw.subarray(start);
  }

  rest(): Buffer {
    const value = this.buf.subarray(this.offset);
    this.offset = this.buf.length;
    return value;
  }
}

function leftPad(unsigned: Buffer, size: number): Buffer {
  if (unsigned.length > size) throw new SshKeyFormatError('key component is longer than the curve allows');
  return unsigned.length === size ? unsigned : Buffer.concat([Buffer.alloc(size - unsigned.length), unsigned]);
}

function fromBase64Url(value: string | undefined, what: string): Buffer {
  if (!value) throw new SshKeyFormatError(`could not read the ${what} of the key`);
  return Buffer.from(value, 'base64url');
}

// ---------------------------------------------------------------------------
// Public key helpers
// ---------------------------------------------------------------------------

/** The SSH algorithm name a public key blob starts with. */
export function keyTypeOfBlob(blob: Buffer): string {
  return new SshReader(blob, 'public key').text();
}

/** `SHA256:<base64 without padding>` of a public key blob — the `ssh-keygen -l` format. */
export function fingerprintSha256(blob: Buffer): string {
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

/** `<keyType> <base64 blob> <comment>` (comment omitted when empty). */
export function formatPublicKeyLine(blob: Buffer, comment: string): string {
  const line = `${keyTypeOfBlob(blob)} ${blob.toString('base64')}`;
  return comment ? `${line} ${comment}` : line;
}

/** Parses an OpenSSH public key line (`<type> <base64> [comment]`). The type
 * word must agree with the type inside the blob. */
export function parsePublicKeyLine(line: string): { keyType: string; blob: Buffer; comment: string } {
  const trimmed = line.trim();
  if (trimmed.length > MAX_PUBLIC_KEY_LENGTH) throw new SshKeyFormatError('publicKey is too long');
  const match = /^(\S+)\s+([A-Za-z0-9+/]+={0,2})(?:\s+(.*))?$/.exec(trimmed);
  if (!match) throw new SshKeyFormatError('publicKey must be a single OpenSSH public key line: "<type> <base64> [comment]"');
  const blob = Buffer.from(match[2]!, 'base64');
  let keyType: string;
  try {
    keyType = keyTypeOfBlob(blob);
  } catch {
    throw new SshKeyFormatError('publicKey must be a single OpenSSH public key line: "<type> <base64> [comment]"');
  }
  if (keyType !== match[1]) {
    throw new SshKeyFormatError(`publicKey declares type "${match[1]}" but contains a "${keyType}" key`);
  }
  return { keyType, blob, comment: match[3]?.trim() ?? '' };
}

// ---------------------------------------------------------------------------
// openssh-key-v1 container
// ---------------------------------------------------------------------------

function armor(label: string, der: Buffer): string {
  // ssh-keygen wraps at 70 columns; any width works, this just matches it.
  const lines = der.toString('base64').match(/.{1,70}/g) ?? [];
  return `-----BEGIN ${label}-----\n${lines.join('\n')}\n-----END ${label}-----\n`;
}

/** Builds an unencrypted `openssh-key-v1` file for one key. `privateFields` is
 * the type-specific private part (everything between the key type and the
 * comment, see PROTOCOL.key). */
function encodeOpenSshPrivateKey(publicBlob: Buffer, privateFields: Buffer, comment: string): string {
  const keyType = keyTypeOfBlob(publicBlob);
  const checkint = randomBytes(4);
  let section = Buffer.concat([checkint, checkint, sshString(keyType), privateFields, sshString(comment)]);
  const padLength = (OPENSSH_NONE_BLOCK_SIZE - (section.length % OPENSSH_NONE_BLOCK_SIZE)) % OPENSSH_NONE_BLOCK_SIZE;
  if (padLength > 0) {
    section = Buffer.concat([section, Buffer.from(Array.from({ length: padLength }, (_, i) => i + 1))]);
  }
  const body = Buffer.concat([
    OPENSSH_MAGIC,
    sshString('none'), // cipher
    sshString('none'), // kdf
    sshString(''), // kdf options
    u32(1), // number of keys
    sshString(publicBlob),
    sshString(section),
  ]);
  return armor('OPENSSH PRIVATE KEY', body);
}

function ed25519PublicBlob(publicKey: Buffer): Buffer {
  return Buffer.concat([sshString('ssh-ed25519'), sshString(publicKey)]);
}

function ed25519PrivateFields(seed: Buffer, publicKey: Buffer): Buffer {
  // OpenSSH stores the 64-byte "secret key" as seed || public key.
  return Buffer.concat([sshString(publicKey), sshString(Buffer.concat([seed, publicKey]))]);
}

function ecdsaPublicBlob(curve: EcCurve, point: Buffer): Buffer {
  return Buffer.concat([sshString(`ecdsa-sha2-${curve.ssh}`), sshString(curve.ssh), sshString(point)]);
}

function rsaPublicBlob(e: Buffer, n: Buffer): Buffer {
  return Buffer.concat([sshString('ssh-rsa'), sshMpint(e), sshMpint(n)]);
}

/** Ed25519 public key derived from its 32-byte seed (via a PKCS#8 wrapper, the
 * one input form from which Node derives the public half itself). */
function ed25519PublicFromSeed(seed: Buffer): Buffer {
  const pkcs8 = Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]);
  const key = createPrivateKey({ key: pkcs8, format: 'der', type: 'pkcs8' });
  return fromBase64Url(key.export({ format: 'jwk' }).x, 'public key');
}

/**
 * Validates the private section of an unencrypted `openssh-key-v1` file
 * against its public key header: matching check integers, matching key type,
 * a private part that belongs to the public key (for the types we can check),
 * and the deterministic padding OpenSSH insists on.
 */
function verifyOpenSshPrivateSection(section: Buffer, publicBlob: Buffer, keyType: string): void {
  const r = new SshReader(section, 'private key');
  if (r.uint32() !== r.uint32()) {
    throw new SshKeyFormatError('private key is corrupt (check integers differ); or it is encrypted with an unknown cipher');
  }
  const innerType = r.text();
  if (innerType !== keyType) {
    throw new SshKeyFormatError(`private key is corrupt (header says "${keyType}", private part says "${innerType}")`);
  }

  const mismatch = () => new SshKeyFormatError('private key is corrupt (its private part does not belong to its public key)');
  if (keyType === 'ssh-ed25519') {
    const pub = r.bytes();
    const secret = r.bytes();
    if (pub.length !== 32 || secret.length !== 64) throw new SshKeyFormatError('private key is corrupt (bad Ed25519 key length)');
    if (!ed25519PublicBlob(pub).equals(publicBlob) || !secret.subarray(32).equals(pub)) throw mismatch();
    if (!ed25519PublicFromSeed(secret.subarray(0, 32)).equals(pub)) throw mismatch();
  } else if (keyType === 'ssh-rsa') {
    const n = r.mpint();
    const e = r.mpint();
    const d = toBigInt(r.mpint());
    r.mpint(); // iqmp — not needed for the consistency check below
    const p = toBigInt(r.mpint());
    const q = toBigInt(r.mpint());
    if (!rsaPublicBlob(e, n).equals(publicBlob)) throw mismatch();
    const eBig = toBigInt(e);
    if (p <= 1n || q <= 1n || p * q !== toBigInt(n)) throw mismatch();
    if ((eBig * d) % (p - 1n) !== 1n || (eBig * d) % (q - 1n) !== 1n) throw mismatch();
  } else if (keyType.startsWith('ecdsa-sha2-')) {
    const curveId = r.text();
    const point = r.bytes();
    const d = r.mpint();
    const curve = EC_CURVES.find((c) => c.ssh === curveId);
    if (!curve || keyType !== `ecdsa-sha2-${curve.ssh}`) throw new SshKeyFormatError(`unsupported ECDSA curve "${curveId}"`);
    if (!ecdsaPublicBlob(curve, point).equals(publicBlob)) throw mismatch();
    const ecdh = createECDH(curve.openssl);
    try {
      ecdh.setPrivateKey(leftPad(d, curve.size));
    } catch {
      throw mismatch();
    }
    if (!ecdh.getPublicKey().equals(point)) throw mismatch();
  } else {
    // Other OpenSSH key types (FIDO `sk-*`, DSA, …): their private fields are
    // not parsed here, so only the check integers and the key type were
    // verified. The header's public key is what such a key presents anyway.
    return;
  }

  r.text(); // comment
  const padding = r.rest();
  if (padding.length >= OPENSSH_NONE_BLOCK_SIZE || !padding.every((byte, i) => byte === i + 1)) {
    throw new SshKeyFormatError('private key is corrupt (invalid padding)');
  }
}

/** Parses an OpenSSH-format private key; returns its public blob and the
 * canonically re-armored file. */
function importOpenSshPrivateKey(block: string): { publicBlob: Buffer; privateKey: string } {
  const b64 = block
    .replace(/-----BEGIN OPENSSH PRIVATE KEY-----/, '')
    .replace(/-----END OPENSSH PRIVATE KEY-----/, '')
    .replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(b64) || b64.length === 0) {
    throw new SshKeyFormatError('private key is not valid base64 between its BEGIN/END lines');
  }
  const der = Buffer.from(b64, 'base64');
  if (der.length < OPENSSH_MAGIC.length || !der.subarray(0, OPENSSH_MAGIC.length).equals(OPENSSH_MAGIC)) {
    throw new SshKeyFormatError('private key is not an openssh-key-v1 file');
  }
  const r = new SshReader(der.subarray(OPENSSH_MAGIC.length), 'private key');
  const cipher = r.text();
  const kdf = r.text();
  r.bytes(); // kdf options
  if (cipher !== 'none' || kdf !== 'none') throw new SshKeyFormatError(PASSPHRASE_MESSAGE);
  const count = r.uint32();
  if (count !== 1) throw new SshKeyFormatError(`private key files with ${count} keys are not supported (expected exactly one)`);
  const publicBlob = r.bytes();
  const section = r.bytes();
  if (r.remaining !== 0) throw new SshKeyFormatError('private key has trailing data');
  if (section.length % OPENSSH_NONE_BLOCK_SIZE !== 0) throw new SshKeyFormatError('private key is corrupt (bad private section length)');
  const keyType = keyTypeOfBlob(publicBlob);
  verifyOpenSshPrivateSection(section, publicBlob, keyType);
  return { publicBlob, privateKey: armor('OPENSSH PRIVATE KEY', der) };
}

// ---------------------------------------------------------------------------
// PEM (PKCS#1 / SEC1 / PKCS#8) → OpenSSH
// ---------------------------------------------------------------------------

/** Converts a Node private KeyObject (RSA, EC P-256/384/521, Ed25519) into
 * OpenSSH form. */
function keyObjectToOpenSsh(key: KeyObject, comment: string): { publicBlob: Buffer; privateKey: string } {
  const type = key.asymmetricKeyType;
  const jwk = key.export({ format: 'jwk' });

  if (type === 'ed25519') {
    const seed = fromBase64Url(jwk.d, 'private key');
    const pub = fromBase64Url(jwk.x, 'public key');
    const publicBlob = ed25519PublicBlob(pub);
    return { publicBlob, privateKey: encodeOpenSshPrivateKey(publicBlob, ed25519PrivateFields(seed, pub), comment) };
  }

  if (type === 'ec') {
    const curve = EC_CURVES.find((c) => c.jwk === jwk.crv);
    if (!curve) throw new SshKeyFormatError(`unsupported EC curve "${jwk.crv}" (OpenSSH supports P-256, P-384 and P-521)`);
    const x = leftPad(fromBase64Url(jwk.x, 'public key'), curve.size);
    const y = leftPad(fromBase64Url(jwk.y, 'public key'), curve.size);
    const point = Buffer.concat([Buffer.from([0x04]), x, y]);
    const publicBlob = ecdsaPublicBlob(curve, point);
    const fields = Buffer.concat([sshString(curve.ssh), sshString(point), sshMpint(fromBase64Url(jwk.d, 'private key'))]);
    return { publicBlob, privateKey: encodeOpenSshPrivateKey(publicBlob, fields, comment) };
  }

  if (type === 'rsa') {
    const n = fromBase64Url(jwk.n, 'modulus');
    const e = fromBase64Url(jwk.e, 'public exponent');
    const bits = toBigInt(n).toString(2).length;
    if (bits < MIN_RSA_BITS) throw new SshKeyFormatError(`RSA keys must have at least ${MIN_RSA_BITS} bits (this one has ${bits})`);
    const publicBlob = rsaPublicBlob(e, n);
    // OpenSSH order: n, e, d, iqmp (= q⁻¹ mod p = JWK "qi"), p, q.
    const fields = Buffer.concat([
      sshMpint(n),
      sshMpint(e),
      sshMpint(fromBase64Url(jwk.d, 'private exponent')),
      sshMpint(fromBase64Url(jwk.qi, 'CRT coefficient')),
      sshMpint(fromBase64Url(jwk.p, 'prime p')),
      sshMpint(fromBase64Url(jwk.q, 'prime q')),
    ]);
    return { publicBlob, privateKey: encodeOpenSshPrivateKey(publicBlob, fields, comment) };
  }

  throw new SshKeyFormatError(`unsupported key type "${type}" (supported: RSA, ECDSA P-256/P-384/P-521, Ed25519)`);
}

function importPemPrivateKey(block: string, label: string, comment: string): { publicBlob: Buffer; privateKey: string } {
  if (/^Proc-Type:\s*4,ENCRYPTED/m.test(block)) throw new SshKeyFormatError(PASSPHRASE_MESSAGE);
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: block, format: 'pem' });
  } catch (err) {
    throw new SshKeyFormatError(`could not parse the ${label}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return keyObjectToOpenSsh(key, comment);
}

// ---------------------------------------------------------------------------
// Entry points
// ---------------------------------------------------------------------------

function material(publicBlob: Buffer, privateKey: string, comment: string): SshKeyMaterial {
  return {
    privateKey,
    publicKey: formatPublicKeyLine(publicBlob, comment),
    fingerprint: fingerprintSha256(publicBlob),
    keyType: keyTypeOfBlob(publicBlob),
  };
}

/** Generates a fresh Ed25519 key pair in OpenSSH format. */
export function generateEd25519Key(comment: string): SshKeyMaterial {
  const { privateKey } = generateKeyPairSync('ed25519');
  const { publicBlob, privateKey: text } = keyObjectToOpenSsh(privateKey, comment);
  return material(publicBlob, text, comment);
}

/**
 * Imports a private key pasted by a user (OpenSSH or PEM armor). `comment` is
 * used for the public key line and — for PEM keys, which are re-encoded — for
 * the comment inside the OpenSSH file. When `publicKey` is given, it must be
 * the public half of the private key.
 */
export function importPrivateKey(input: string, comment: string, publicKey?: string): SshKeyMaterial {
  if (input.length > MAX_PRIVATE_KEY_LENGTH) throw new SshKeyFormatError('privateKey is too long');
  const text = input.replace(/\r\n?/g, '\n').trim();

  const begin = /-----BEGIN ([A-Z0-9 ]+)-----/.exec(text);
  if (!begin) {
    if (/^(ssh-|ecdsa-|sk-)\S+\s+AAAA/.test(text)) {
      throw new SshKeyFormatError('privateKey contains a public key; paste the private key file (e.g. ~/.ssh/id_ed25519, not the .pub file)');
    }
    if (/^PuTTY-User-Key-File-/.test(text)) {
      throw new SshKeyFormatError('PuTTY .ppk keys are not supported; export the key in OpenSSH format with PuTTYgen first');
    }
    throw new SshKeyFormatError('privateKey is not a recognized private key; expected an OpenSSH ("BEGIN OPENSSH PRIVATE KEY") or PEM ("BEGIN RSA/EC PRIVATE KEY", "BEGIN PRIVATE KEY") key');
  }
  const label = begin[1]!;
  // Cut out exactly the key block — PEM files may carry other blocks (e.g.
  // `openssl ecparam -genkey` prepends EC PARAMETERS).
  const endMarker = `-----END ${label}-----`;
  const endIndex = text.indexOf(endMarker, begin.index);
  if (endIndex < 0) throw new SshKeyFormatError(`privateKey is missing its "${endMarker}" line`);
  const block = text.slice(begin.index, endIndex + endMarker.length);

  let parsed: { publicBlob: Buffer; privateKey: string };
  switch (label) {
    case 'OPENSSH PRIVATE KEY':
      parsed = importOpenSshPrivateKey(block);
      break;
    case 'ENCRYPTED PRIVATE KEY':
      throw new SshKeyFormatError(PASSPHRASE_MESSAGE);
    case 'RSA PRIVATE KEY':
    case 'EC PRIVATE KEY':
    case 'PRIVATE KEY':
      parsed = importPemPrivateKey(block, label.toLowerCase(), comment);
      break;
    case 'EC PARAMETERS': {
      // `openssl ecparam -genkey` output: the key block follows the parameters.
      const rest = text.slice(endIndex + endMarker.length);
      if (!rest.includes('-----BEGIN EC PRIVATE KEY-----')) throw new SshKeyFormatError('privateKey contains only EC parameters, no private key');
      return importPrivateKey(rest, comment, publicKey);
    }
    case 'DSA PRIVATE KEY':
      throw new SshKeyFormatError('DSA keys are not supported (current OpenSSH disables them); use Ed25519, ECDSA or RSA');
    case 'PUBLIC KEY':
    case 'RSA PUBLIC KEY':
    case 'SSH2 PUBLIC KEY':
    case 'OPENSSH PUBLIC KEY':
      throw new SshKeyFormatError('privateKey contains a public key; paste the private key file instead');
    default:
      throw new SshKeyFormatError(`unsupported key block "${label}"; expected an OpenSSH or PEM private key`);
  }

  if (publicKey !== undefined && publicKey.trim() !== '') {
    const supplied = parsePublicKeyLine(publicKey);
    if (!supplied.blob.equals(parsed.publicBlob)) {
      throw new SshKeyFormatError(`publicKey does not match the private key (private key fingerprint is ${fingerprintSha256(parsed.publicBlob)}, publicKey fingerprint is ${fingerprintSha256(supplied.blob)})`);
    }
  }
  return material(parsed.publicBlob, parsed.privateKey, comment);
}
