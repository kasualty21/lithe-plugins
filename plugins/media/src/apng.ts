// Animated PNG writer, no external programs. Full alpha and exact colours (unlike GIF); every
// browser plays it, and a viewer without APNG support shows the first frame as a still PNG.
//
// Each frame after the first is stored as the smallest rectangle that changed since the previous
// frame, drawn over it with "source" blending (pixels copied, alpha included), so still parts of a
// clip cost nothing.

import { deflateSync } from 'node:zlib';
import { ByteWriter } from './gif';

export interface ApngFrame {
  width: number;
  height: number;
  /** Straight RGBA. */
  rgba: Uint8Array;
}

export interface ApngOptions {
  fps: number;
  /** Play forever (default) or once. */
  loop?: boolean;
  /** zlib level 0..9 (default 6). */
  level?: number;
}

export interface ApngResult {
  bytes: Uint8Array;
  frames: number;
}

const SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

export function encodeApng(frames: Iterable<ApngFrame>, options: ApngOptions): ApngResult {
  const level = options.level ?? 6;
  const { num, den } = frameDelay(options.fps);
  // acTL needs the frame count before any frame, so frames are written to a body and the head after.
  const body = new ByteWriter();
  let seq = 0;
  let width = -1, height = -1, count = 0;
  let prev: Uint8Array | undefined;
  let ihdr: Uint8Array | undefined;
  for (const f of frames) {
    if (width < 0) {
      ({ width, height } = f);
      ihdr = new Uint8Array(13);
      const v = new DataView(ihdr.buffer);
      v.setUint32(0, width);
      v.setUint32(4, height);
      ihdr.set([8, 6, 0, 0, 0], 8); // 8 bits, RGBA, deflate, adaptive filtering, no interlace
    } else if (f.width !== width || f.height !== height) throw new Error('every frame must be the same size');

    const box = prev ? changedBox(prev, f.rgba, width, height) : { x: 0, y: 0, w: width, h: height };
    // A frame identical to the one before still needs a frame (and its delay): one unchanged pixel.
    const r = box ?? { x: 0, y: 0, w: 1, h: 1 };
    const fctl = new Uint8Array(26);
    const v = new DataView(fctl.buffer);
    v.setUint32(0, seq++);
    v.setUint32(4, r.w);
    v.setUint32(8, r.h);
    v.setUint32(12, r.x);
    v.setUint32(16, r.y);
    v.setUint16(20, num);
    v.setUint16(22, den);
    fctl[24] = 0; // dispose: none (the next frame draws over this one)
    fctl[25] = 0; // blend: source
    chunk(body, 'fcTL', fctl);
    const data = deflateSync(filterRows(f.rgba, width, r), { level });
    if (count === 0) chunk(body, 'IDAT', data);
    else {
      const fd = new Uint8Array(4 + data.length);
      new DataView(fd.buffer).setUint32(0, seq++);
      fd.set(data, 4);
      chunk(body, 'fdAT', fd);
    }
    prev = f.rgba;
    count++;
  }
  if (!count) throw new Error('no frames to write');

  const out = new ByteWriter();
  out.bytes(SIGNATURE);
  chunk(out, 'IHDR', ihdr!);
  const actl = new Uint8Array(8);
  new DataView(actl.buffer).setUint32(0, count);
  new DataView(actl.buffer).setUint32(4, options.loop === false ? 1 : 0);
  chunk(out, 'acTL', actl);
  out.bytes(body.finish());
  chunk(out, 'IEND', new Uint8Array(0));
  return { bytes: out.finish(), frames: count };
}

/** A plain (still) PNG. */
export function encodePng(width: number, height: number, rgba: Uint8Array, level = 6): Uint8Array {
  const ihdr = new Uint8Array(13);
  const v = new DataView(ihdr.buffer);
  v.setUint32(0, width);
  v.setUint32(4, height);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const out = new ByteWriter();
  out.bytes(SIGNATURE);
  chunk(out, 'IHDR', ihdr);
  chunk(out, 'IDAT', deflateSync(filterRows(rgba, width, { x: 0, y: 0, w: width, h: height }), { level }));
  chunk(out, 'IEND', new Uint8Array(0));
  return out.finish();
}

/** Frame delay as a fraction of a second that fits APNG's two 16-bit fields. */
export function frameDelay(fps: number): { num: number; den: number } {
  if (!(fps > 0) || !Number.isFinite(fps)) throw new Error(`fps must be a positive number (got ${fps})`);
  if (Number.isInteger(fps) && fps <= 65535) return { num: 1, den: fps };
  const den = 1000;
  return { num: Math.max(1, Math.min(65535, Math.round(den / fps))), den };
}

/** The smallest rectangle holding every pixel that differs, or undefined when none does. */
export function changedBox(a: Uint8Array, b: Uint8Array, w: number, h: number): { x: number; y: number; w: number; h: number } | undefined {
  const a32 = words(a, w * h);
  const b32 = words(b, w * h);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (a32[row + x] !== b32[row + x]) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? undefined : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function words(bytes: Uint8Array, n: number): Uint32Array {
  return bytes.byteOffset % 4 === 0 ? new Uint32Array(bytes.buffer, bytes.byteOffset, n) : new Uint32Array(bytes.slice().buffer, 0, n);
}

/** PNG scanlines of a rectangle, each with the filter that leaves the smallest sum. */
function filterRows(rgba: Uint8Array, width: number, r: { x: number; y: number; w: number; h: number }): Uint8Array {
  const stride = r.w * 4;
  const out = new Uint8Array((stride + 1) * r.h);
  const trial = new Uint8Array(stride);
  let prior = new Uint8Array(stride);
  for (let y = 0; y < r.h; y++) {
    const start = ((r.y + y) * width + r.x) * 4;
    const line = rgba.subarray(start, start + stride);
    let bestSum = Infinity;
    for (let type = 0; type < 5; type++) {
      let sum = 0;
      for (let i = 0; i < stride; i++) {
        const left = i >= 4 ? line[i - 4] : 0;
        const up = prior[i];
        const ul = i >= 4 ? prior[i - 4] : 0;
        const pred = type === 0 ? 0 : type === 1 ? left : type === 2 ? up : type === 3 ? (left + up) >> 1 : paeth(left, up, ul);
        const v = (line[i] - pred) & 0xff;
        trial[i] = v;
        sum += v < 128 ? v : 256 - v;
        if (sum >= bestSum) break;
      }
      if (sum < bestSum) {
        bestSum = sum;
        out[y * (stride + 1)] = type;
        out.set(trial, y * (stride + 1) + 1);
      }
    }
    prior = line.slice();
  }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
  return pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
}

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(bytes: Uint8Array, crc = 0xffffffff): number {
  for (let i = 0; i < bytes.length; i++) crc = CRC_TABLE[(crc ^ bytes[i]) & 0xff] ^ (crc >>> 8);
  return crc;
}

function chunk(out: ByteWriter, type: string, data: Uint8Array): void {
  const head = new Uint8Array(8);
  const v = new DataView(head.buffer);
  v.setUint32(0, data.length);
  for (let i = 0; i < 4; i++) head[4 + i] = type.charCodeAt(i);
  out.bytes(head);
  out.bytes(data);
  const crc = (crc32(data, crc32(head.subarray(4))) ^ 0xffffffff) >>> 0;
  const tail = new Uint8Array(4);
  new DataView(tail.buffer).setUint32(0, crc);
  out.bytes(tail);
}
