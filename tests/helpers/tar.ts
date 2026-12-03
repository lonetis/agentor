/**
 * Minimal tar reading / writing for tests that build or inspect worker export
 * bundles (an uncompressed outer tar holding `manifest.json` and gzipped volume
 * tars). Handles ustar names with a prefix and pax `path` records — what Docker
 * and the orchestrator write — which is all the specs need.
 */

const BLOCK = 512;

function octal(value: number, width: number): string {
  return value.toString(8).padStart(width - 1, '0') + '\0';
}

/** A tar archive of regular files (and directories for names ending in `/`). */
export function makeTar(entries: { name: string; content?: string | Buffer }[]): Buffer {
  const parts: Buffer[] = [];
  for (const entry of entries) {
    const isDir = entry.name.endsWith('/');
    const data = isDir ? Buffer.alloc(0) : Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content ?? '', 'utf8');
    if (Buffer.byteLength(entry.name) > 100) throw new Error(`makeTar: name too long: ${entry.name}`);
    const header = Buffer.alloc(BLOCK, 0);
    header.write(entry.name, 0, 100, 'utf8');
    header.write(octal(isDir ? 0o755 : 0o644, 8), 100, 8, 'ascii');
    header.write(octal(1000, 8), 108, 8, 'ascii');
    header.write(octal(1000, 8), 116, 8, 'ascii');
    header.write(octal(data.length, 12), 124, 12, 'ascii');
    header.write(octal(Math.floor(Date.now() / 1000), 12), 136, 12, 'ascii');
    header.fill(0x20, 148, 156); // checksum placeholder: spaces
    header.write(isDir ? '5' : '0', 156, 1, 'ascii');
    header.write('ustar\0', 257, 6, 'ascii');
    header.write('00', 263, 2, 'ascii');
    let sum = 0;
    for (const byte of header) sum += byte;
    header.write(octal(sum, 7) + ' ', 148, 8, 'ascii');
    parts.push(header, data, Buffer.alloc((BLOCK - (data.length % BLOCK)) % BLOCK, 0));
  }
  parts.push(Buffer.alloc(BLOCK * 2, 0));
  return Buffer.concat(parts);
}

function str(field: Buffer): string {
  const end = field.indexOf(0);
  return field.subarray(0, end === -1 ? field.length : end).toString('utf8');
}

/** Every entry of a tar archive: name (without a leading `./`), type flag and data. */
export function readTar(tar: Buffer): { name: string; type: string; data: Buffer }[] {
  const out: { name: string; type: string; data: Buffer }[] = [];
  let offset = 0;
  let paxPath: string | undefined;
  let longName: string | undefined;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.every((b) => b === 0)) break;
    const type = header[156] === 0 ? '0' : String.fromCharCode(header[156]!);
    const size = parseInt(str(header.subarray(124, 136)).trim() || '0', 8);
    const data = tar.subarray(offset + BLOCK, offset + BLOCK + size);
    offset += BLOCK + Math.ceil(size / BLOCK) * BLOCK;
    if (type === 'x') {
      const m = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString('utf8'));
      paxPath = m?.[1];
      continue;
    }
    if (type === 'L') {
      longName = str(data);
      continue;
    }
    if (type === 'g') continue;
    const prefix = header.subarray(257, 262).toString('latin1') === 'ustar' ? str(header.subarray(345, 500)) : '';
    const short = str(header.subarray(0, 100));
    const name = (paxPath ?? longName ?? (prefix ? `${prefix}/${short}` : short)).replace(/^\.\//, '');
    out.push({ name, type, data });
    paxPath = undefined;
    longName = undefined;
  }
  return out;
}
