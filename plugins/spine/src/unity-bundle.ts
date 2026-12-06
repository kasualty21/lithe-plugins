// Unity asset bundles (UnityFS, format 6-8): read the files inside, and write them back.
// Written from the public descriptions of the UnityFS container.

import { lz4Compress, lz4Decompress } from './unity-lz4';

export interface BundleFile {
  name: string;
  /** Node flags (4: a serialized file). */
  flags: number;
  data: Uint8Array;
}

export interface UnityBundle {
  version: number;
  playerVersion: string;
  engineVersion: string;
  /** Archive flags as read (compression of the block info, where it is, padding). */
  flags: number;
  files: BundleFile[];
  /** Bytes after the end the header gives (some mod tools append data there). */
  trailer: Uint8Array;
}

const COMPRESSION = 0x3f, COMBINED = 0x40, INFO_AT_END = 0x80, INFO_PADDING = 0x200;

export const isUnityBundle = (bytes: Uint8Array) => bytes.length > 8 && String.fromCharCode(...bytes.subarray(0, 7)) === 'UnityFS' && bytes[7] === 0;

function decompress(data: Uint8Array, size: number, kind: number): Uint8Array {
  if (kind === 0) return data;
  if (kind === 2 || kind === 3) return lz4Decompress(data, size);
  throw new Error(kind === 1 ? 'this bundle uses LZMA compression, which Lithe does not read yet' : `unknown bundle compression ${kind}`);
}

export function readBundle(bytes: Uint8Array): UnityBundle {
  if (!isUnityBundle(bytes)) throw new Error('not a Unity asset bundle (no UnityFS header)');
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let p = 8;
  const cstr = () => { let e = p; while (bytes[e]) e++; const s = new TextDecoder().decode(bytes.subarray(p, e)); p = e + 1; return s; };
  const version = view.getUint32(p); p += 4;
  if (version < 6 || version > 8) throw new Error(`UnityFS format ${version} is not supported (6-8 are)`);
  const playerVersion = cstr(), engineVersion = cstr();
  const size = Number(view.getBigInt64(p)); p += 8;
  const infoC = view.getUint32(p), infoU = view.getUint32(p + 4), flags = view.getUint32(p + 8); p += 12;
  if (size > bytes.length) throw new Error(`the bundle is cut short (${bytes.length} of ${size} bytes)`);
  if (version >= 7) p = (p + 15) & ~15;
  let info: Uint8Array, start: number;
  if (flags & INFO_AT_END) { info = bytes.subarray(size - infoC, size); start = p; }
  else {
    info = bytes.subarray(p, p + infoC); start = p + infoC;
    if (flags & INFO_PADDING) start = (start + 15) & ~15;
  }
  info = decompress(info, infoU, flags & COMPRESSION);
  const iv = new DataView(info.buffer, info.byteOffset, info.byteLength);
  let q = 16; // hash of the uncompressed data
  const nBlocks = iv.getInt32(q); q += 4;
  const blocks: { u: number; c: number; f: number }[] = [];
  for (let i = 0; i < nBlocks; i++, q += 10) blocks.push({ u: iv.getUint32(q), c: iv.getUint32(q + 4), f: iv.getUint16(q + 8) });
  const nNodes = iv.getInt32(q); q += 4;
  const nodes: { off: number; size: number; flags: number; name: string }[] = [];
  for (let i = 0; i < nNodes; i++) {
    const off = Number(iv.getBigInt64(q)), sz = Number(iv.getBigInt64(q + 8)), f = iv.getUint32(q + 16); q += 20;
    let e = q; while (info[e]) e++;
    nodes.push({ off, size: sz, flags: f, name: new TextDecoder().decode(info.subarray(q, e)) }); q = e + 1;
  }
  const total = blocks.reduce((s, b) => s + b.u, 0);
  const data = new Uint8Array(total);
  let bp = start, dp = 0;
  for (const b of blocks) {
    data.set(decompress(bytes.subarray(bp, bp + b.c), b.u, b.f & COMPRESSION), dp);
    bp += b.c; dp += b.u;
  }
  return {
    version, playerVersion, engineVersion, flags,
    files: nodes.map((n) => ({ name: n.name, flags: n.flags, data: data.slice(n.off, n.off + n.size) })),
    trailer: bytes.slice(size),
  };
}

const BLOCK = 0x20000;

/** Write a bundle: LZ4 blocks, block info where the original had it. No trailer. */
export function writeBundle(b: Omit<UnityBundle, 'trailer'>): Uint8Array {
  const total = b.files.reduce((s, f) => s + f.data.length, 0);
  const data = new Uint8Array(total);
  const nodes: { off: number; size: number; flags: number; name: string }[] = [];
  let off = 0;
  for (const f of b.files) { data.set(f.data, off); nodes.push({ off, size: f.data.length, flags: f.flags, name: f.name }); off += f.data.length; }
  const blocks: { u: number; c: Uint8Array; f: number }[] = [];
  for (let i = 0; i < total; i += BLOCK) {
    const chunk = data.subarray(i, Math.min(total, i + BLOCK));
    const c = lz4Compress(chunk);
    blocks.push(c.length < chunk.length ? { u: chunk.length, c, f: 2 } : { u: chunk.length, c: chunk.slice(), f: 0 });
  }
  const enc = new TextEncoder();
  const names = nodes.map((n) => enc.encode(n.name));
  const info = new Uint8Array(16 + 4 + blocks.length * 10 + 4 + nodes.reduce((s, _, i) => s + 20 + names[i].length + 1, 0));
  const iv = new DataView(info.buffer);
  let q = 16;
  iv.setInt32(q, blocks.length); q += 4;
  for (const bl of blocks) { iv.setUint32(q, bl.u); iv.setUint32(q + 4, bl.c.length); iv.setUint16(q + 8, bl.f); q += 10; }
  iv.setInt32(q, nodes.length); q += 4;
  nodes.forEach((n, i) => {
    iv.setBigInt64(q, BigInt(n.off)); iv.setBigInt64(q + 8, BigInt(n.size)); iv.setUint32(q + 16, n.flags); q += 20;
    info.set(names[i], q); q += names[i].length + 1;
  });
  const infoC = lz4Compress(info);
  const atEnd = (b.flags & INFO_AT_END) !== 0;
  const padding = !atEnd && (b.flags & INFO_PADDING) !== 0;
  const flags = (b.flags & ~COMPRESSION & ~0x100) | 2 | COMBINED;
  const head = [...enc.encode('UnityFS'), 0, 0, 0, 0, 0, ...enc.encode(b.playerVersion), 0, ...enc.encode(b.engineVersion), 0];
  let p = head.length + 8 + 12;
  if (b.version >= 7) p = (p + 15) & ~15;
  const blockBytes = blocks.reduce((s, bl) => s + bl.c.length, 0);
  let blocksAt = atEnd ? p : p + infoC.length;
  if (padding) blocksAt = (blocksAt + 15) & ~15;
  const size = atEnd ? blocksAt + blockBytes + infoC.length : blocksAt + blockBytes;
  const out = new Uint8Array(size);
  const ov = new DataView(out.buffer);
  out.set(head, 0);
  ov.setUint32(8, b.version);
  let h = head.length;
  ov.setBigInt64(h, BigInt(size)); ov.setUint32(h + 8, infoC.length); ov.setUint32(h + 12, info.length); ov.setUint32(h + 16, flags);
  if (atEnd) out.set(infoC, size - infoC.length); else out.set(infoC, p);
  h = blocksAt;
  for (const bl of blocks) { out.set(bl.c, h); h += bl.c.length; }
  return out;
}
