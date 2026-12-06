// Animated GIF writer (GIF89a), no external programs.
//
// One palette is built for the whole clip (median cut over a sample of every frame), so colours do
// not flicker from frame to frame. GIF has one-bit transparency: a pixel is transparent below
// alpha 128, otherwise opaque in its own colour, so soft edges on a transparent background turn
// hard (render on a --bg colour for smooth edges). Delays are whole hundredths of a second; they
// are spread so the clip keeps its length (30 fps alternates 3 and 4).

export interface GifFrame {
  width: number;
  height: number;
  /** Straight RGBA. */
  rgba: Uint8Array;
}

export interface GifOptions {
  fps: number;
  /** Play forever (default) or once. */
  loop?: boolean;
  /** Error-diffusion dithering (default true). Off gives flat areas without noise but bands gradients. */
  dither?: boolean;
  /** Most colours in the palette, 2..256 (default 256, one of them transparent when needed). */
  maxColors?: number;
}

export interface GifResult {
  bytes: Uint8Array;
  colors: number;
  transparent: boolean;
  warnings: string[];
}

const ALPHA_CUT = 128;

/**
 * Encode a clip. `open` is called twice: once to build the palette and once to write the frames, so
 * it may hand back frames kept in memory or render them again (for clips too big to keep).
 */
export function encodeGif(open: () => Iterable<GifFrame>, options: GifOptions): GifResult {
  const warnings: string[] = [];
  if (options.fps > 50) warnings.push(`GIF delays are whole hundredths of a second and browsers slow delays under 0.02 s down to 0.1 s; at ${options.fps} fps the clip will play too slowly. Use --fps 50 or less.`);

  const histogram = new Histogram();
  let width = -1, height = -1, count = 0;
  for (const f of open()) {
    if (width < 0) {
      ({ width, height } = f);
      if (width > 65535 || height > 65535) throw new Error(`GIF frames are at most 65535 pixels a side (got ${width}x${height})`);
    } else if (f.width !== width || f.height !== height) throw new Error('every frame must be the same size');
    histogram.add(f);
    count++;
  }
  if (!count) throw new Error('no frames to write');

  const transparent = histogram.transparent;
  const maxColors = Math.max(2, Math.min(256, Math.round(options.maxColors ?? 256)));
  const palette = histogram.palette(transparent ? maxColors - 1 : maxColors);
  const colors = palette.length / 3;
  const tIndex = transparent ? colors : -1;
  const used = colors + (transparent ? 1 : 0);
  let bits = 1;
  while (1 << bits < used) bits++;
  const tableSize = 1 << bits;

  const out = new ByteWriter();
  out.ascii('GIF89a');
  out.u16(width);
  out.u16(height);
  out.byte(0x80 | ((bits - 1) << 4) | (bits - 1)); // global table, colour resolution, table size
  out.byte(transparent ? tIndex : 0); // background colour index
  out.byte(0); // pixel aspect ratio
  for (let i = 0; i < tableSize; i++) {
    if (i < colors) out.bytes(palette.subarray(i * 3, i * 3 + 3));
    else out.bytes([0, 0, 0]);
  }
  if (options.loop !== false) {
    // NETSCAPE2.0 application extension: loop forever.
    out.bytes([0x21, 0xff, 0x0b]);
    out.ascii('NETSCAPE2.0');
    out.bytes([0x03, 0x01, 0x00, 0x00, 0x00]);
  }

  const mapper = new Mapper(palette);
  const dither = options.dither !== false;
  const minCode = Math.max(2, bits);
  let i = 0;
  for (const frame of open()) {
    if (i >= count) break;
    if (frame.width !== width || frame.height !== height) throw new Error('every frame must be the same size');
    const delay = Math.round(((i + 1) * 100) / options.fps) - Math.round((i * 100) / options.fps);
    i++;
    // Graphic control extension: dispose to background (so transparent pixels clear), delay, transparency.
    out.bytes([0x21, 0xf9, 0x04, (2 << 2) | (transparent ? 1 : 0)]);
    out.u16(Math.max(1, delay));
    out.byte(transparent ? tIndex : 0);
    out.byte(0);
    // Image descriptor: the whole canvas, no local table.
    out.byte(0x2c);
    out.u16(0);
    out.u16(0);
    out.u16(width);
    out.u16(height);
    out.byte(0);
    const indices = dither ? mapper.mapDithered(frame, tIndex) : mapper.map(frame, tIndex);
    out.byte(minCode);
    const data = lzwEncode(indices, minCode);
    for (let p = 0; p < data.length; p += 255) {
      const n = Math.min(255, data.length - p);
      out.byte(n);
      out.bytes(data.subarray(p, p + n));
    }
    out.byte(0);
  }
  if (i !== count) throw new Error(`the second pass gave ${i} frames, the first ${count}`);
  out.byte(0x3b);
  return { bytes: out.finish(), colors, transparent, warnings };
}

/** Colours seen so far, on 5 bits per channel; a pixel under alpha 128 counts as transparent. */
export class Histogram {
  private readonly count = new Float64Array(32768);
  private readonly sumR = new Float64Array(32768);
  private readonly sumG = new Float64Array(32768);
  private readonly sumB = new Float64Array(32768);
  transparent = false;

  add(f: GifFrame): void {
    const d = f.rgba;
    // Every pixel of a small frame; a spread-out quarter million of a big one.
    const stride = Math.max(1, Math.floor((f.width * f.height) / 250_000));
    for (let p = 0; p < d.length; p += 4) {
      if (d[p + 3] < ALPHA_CUT) { this.transparent = true; continue; }
      if (stride > 1 && (p >> 2) % stride) continue;
      const r = d[p], g = d[p + 1], b = d[p + 2];
      const k = ((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3);
      this.count[k]++;
      this.sumR[k] += r;
      this.sumG[k] += g;
      this.sumB[k] += b;
    }
  }

  /** Median cut. Returns RGB triples, at most maxColors of them. */
  palette(maxColors: number): Uint8Array {
    const { count, sumR, sumG, sumB } = this;
    const BINS = 32768;
    const bins: number[] = [];
    for (let k = 0; k < BINS; k++) if (count[k] > 0) bins.push(k);
    if (!bins.length) return new Uint8Array([0, 0, 0]);

    const avg = (k: number, c: 0 | 1 | 2) => (c === 0 ? sumR[k] : c === 1 ? sumG[k] : sumB[k]) / count[k];
    interface Box { bins: number[]; weight: number; range: number; channel: 0 | 1 | 2 }
    const makeBox = (list: number[]): Box => {
      let weight = 0;
      const lo = [255, 255, 255], hi = [0, 0, 0];
      for (const k of list) {
        weight += count[k];
        for (const c of [0, 1, 2] as const) {
          const v = avg(k, c);
          if (v < lo[c]) lo[c] = v;
          if (v > hi[c]) hi[c] = v;
        }
      }
      // Green counts most to how different two colours look, blue least.
      const spans = [(hi[0] - lo[0]) * 1.0, (hi[1] - lo[1]) * 1.2, (hi[2] - lo[2]) * 0.8];
      const channel = (spans[0] >= spans[1] && spans[0] >= spans[2] ? 0 : spans[1] >= spans[2] ? 1 : 2) as 0 | 1 | 2;
      return { bins: list, weight, range: spans[channel], channel };
    };
    const boxes: Box[] = [makeBox(bins)];
    while (boxes.length < maxColors) {
      // Split the box whose colours spread widest, weighted by how many pixels it covers.
      let best = -1, bestScore = 0;
      for (let i = 0; i < boxes.length; i++) {
        const b = boxes[i];
        if (b.bins.length < 2) continue;
        const score = b.range * Math.sqrt(b.weight);
        if (score > bestScore) { bestScore = score; best = i; }
      }
      if (best < 0) break;
      const box = boxes[best];
      const c = box.channel;
      const sorted = [...box.bins].sort((a, b) => avg(a, c) - avg(b, c));
      let acc = 0, cut = 1;
      for (let i = 0; i < sorted.length - 1; i++) {
        acc += count[sorted[i]];
        if (acc >= box.weight / 2) { cut = i + 1; break; }
        cut = i + 1;
      }
      boxes.splice(best, 1, makeBox(sorted.slice(0, cut)), makeBox(sorted.slice(cut)));
    }
    const palette = new Uint8Array(boxes.length * 3);
    boxes.forEach((b, i) => {
      let n = 0, r = 0, g = 0, bl = 0;
      for (const k of b.bins) { n += count[k]; r += sumR[k]; g += sumG[k]; bl += sumB[k]; }
      palette[i * 3] = Math.round(r / n);
      palette[i * 3 + 1] = Math.round(g / n);
      palette[i * 3 + 2] = Math.round(bl / n);
    });
    return palette;
  }
}

/** One palette for a set of frames (median cut). Returns RGB triples. */
export function buildPalette(frames: readonly GifFrame[], maxColors: number): Uint8Array {
  const h = new Histogram();
  for (const f of frames) h.add(f);
  return h.palette(maxColors);
}

/** Nearest palette colour, cached on 6 bits per channel. */
class Mapper {
  private readonly cache = new Int16Array(1 << 18).fill(-1);
  private readonly n: number;
  constructor(private readonly palette: Uint8Array) {
    this.n = palette.length / 3;
  }

  nearest(r: number, g: number, b: number): number {
    const k = ((r >> 2) << 12) | ((g >> 2) << 6) | (b >> 2);
    const hit = this.cache[k];
    if (hit >= 0) return hit;
    // Search from the cell's centre so the cached answer suits every colour in the cell.
    const cr = (r & ~3) + 2, cg = (g & ~3) + 2, cb = (b & ~3) + 2;
    const p = this.palette;
    let best = 0, bestD = Infinity;
    for (let i = 0; i < this.n; i++) {
      const dr = p[i * 3] - cr, dg = p[i * 3 + 1] - cg, db = p[i * 3 + 2] - cb;
      const d = dr * dr * 3 + dg * dg * 4 + db * db * 2;
      if (d < bestD) { bestD = d; best = i; }
    }
    this.cache[k] = best;
    return best;
  }

  map(f: GifFrame, tIndex: number): Uint8Array {
    const out = new Uint8Array(f.width * f.height);
    const d = f.rgba;
    for (let i = 0, p = 0; i < out.length; i++, p += 4) {
      out[i] = d[p + 3] < ALPHA_CUT ? tIndex : this.nearest(d[p], d[p + 1], d[p + 2]);
    }
    return out;
  }

  /** Floyd-Steinberg, serpentine, errors kept inside opaque pixels. */
  mapDithered(f: GifFrame, tIndex: number): Uint8Array {
    const { width: w, height: h } = f;
    const d = f.rgba;
    const out = new Uint8Array(w * h);
    let cur = new Float32Array((w + 2) * 3);
    let next = new Float32Array((w + 2) * 3);
    const p = this.palette;
    for (let y = 0; y < h; y++) {
      const ltr = (y & 1) === 0;
      const dir = ltr ? 1 : -1;
      for (let s = 0; s < w; s++) {
        const x = ltr ? s : w - 1 - s;
        const i = y * w + x;
        const q = i * 4;
        if (d[q + 3] < ALPHA_CUT) { out[i] = tIndex; continue; }
        const e = (x + 1) * 3;
        const r = clamp(d[q] + cur[e]), g = clamp(d[q + 1] + cur[e + 1]), b = clamp(d[q + 2] + cur[e + 2]);
        const idx = this.nearest(r, g, b);
        out[i] = idx;
        const er = r - p[idx * 3], eg = g - p[idx * 3 + 1], eb = b - p[idx * 3 + 2];
        const ahead = e + dir * 3, behind = e - dir * 3;
        cur[ahead] += er * 7 / 16; cur[ahead + 1] += eg * 7 / 16; cur[ahead + 2] += eb * 7 / 16;
        next[behind] += er * 3 / 16; next[behind + 1] += eg * 3 / 16; next[behind + 2] += eb * 3 / 16;
        next[e] += er * 5 / 16; next[e + 1] += eg * 5 / 16; next[e + 2] += eb * 5 / 16;
        next[ahead] += er / 16; next[ahead + 1] += eg / 16; next[ahead + 2] += eb / 16;
      }
      [cur, next] = [next, cur];
      next.fill(0);
    }
    return out;
  }
}

function clamp(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

/** GIF's variable-length LZW, codes packed least significant bit first. */
export function lzwEncode(indices: Uint8Array, minCodeSize: number): Uint8Array {
  const clear = 1 << minCodeSize;
  const eoi = clear + 1;
  const out = new ByteWriter();
  let codeSize = minCodeSize + 1;
  let next = eoi + 1;
  let table = new Map<number, number>();
  let acc = 0, accBits = 0;
  const emit = (code: number) => {
    acc |= code << accBits;
    accBits += codeSize;
    while (accBits >= 8) {
      out.byte(acc & 0xff);
      acc >>>= 8;
      accBits -= 8;
    }
  };
  emit(clear);
  if (!indices.length) {
    emit(eoi);
    if (accBits > 0) out.byte(acc & 0xff);
    return out.finish();
  }
  let prefix = indices[0];
  for (let i = 1; i < indices.length; i++) {
    const k = indices[i];
    const key = (prefix << 8) | k;
    const found = table.get(key);
    if (found !== undefined) {
      prefix = found;
      continue;
    }
    emit(prefix);
    if (next === 4096) {
      emit(clear);
      table = new Map();
      codeSize = minCodeSize + 1;
      next = eoi + 1;
    } else {
      if (next >= 1 << codeSize) codeSize++;
      table.set(key, next++);
    }
    prefix = k;
  }
  emit(prefix);
  emit(eoi);
  if (accBits > 0) out.byte(acc & 0xff);
  return out.finish();
}

export class ByteWriter {
  private buf = new Uint8Array(1 << 16);
  private len = 0;
  private room(n: number): void {
    if (this.len + n <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.len + n) size *= 2;
    const grown = new Uint8Array(size);
    grown.set(this.buf.subarray(0, this.len));
    this.buf = grown;
  }
  byte(v: number): void {
    this.room(1);
    this.buf[this.len++] = v & 0xff;
  }
  u16(v: number): void {
    this.byte(v);
    this.byte(v >> 8);
  }
  bytes(v: ArrayLike<number>): void {
    this.room(v.length);
    this.buf.set(v, this.len);
    this.len += v.length;
  }
  ascii(s: string): void {
    for (let i = 0; i < s.length; i++) this.byte(s.charCodeAt(i));
  }
  finish(): Uint8Array {
    return this.buf.slice(0, this.len);
  }
}
