import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, describe, expect, it } from 'vitest';
import { changedBox, encodeApng, encodePng, frameDelay } from './apng';
import { buildPalette, encodeGif, lzwEncode } from './gif';
import { writeSprites } from './sprites';

const dir = mkdtempSync(join(tmpdir(), 'lithe-media-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

interface Frame { width: number; height: number; rgba: Uint8Array }

/** A few flat-coloured frames with a moving square, some pixels transparent. */
function frames(n: number, w = 23, h = 17, opaque = false): Frame[] {
  const colours = [[200, 30, 40], [20, 160, 70], [40, 60, 220], [250, 240, 230], [10, 10, 10]];
  return Array.from({ length: n }, (_, i) => {
    const rgba = new Uint8Array(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const p = (y * w + x) * 4;
        const inSquare = x >= i * 2 && x < i * 2 + 6 && y >= 3 && y < 9;
        const c = inSquare ? colours[i % colours.length] : colours[(x >> 3) % 2 === 0 ? 3 : 4];
        rgba.set([...c, !opaque && !inSquare && y > h - 4 ? 0 : 255], p);
      }
    }
    return { width: w, height: h, rgba };
  });
}

/** Decode an animation with ffmpeg to straight RGBA frames. */
function decode(file: string, w: number, h: number): Uint8Array[] {
  const r = spawnSync('ffmpeg', ['-v', 'error', '-i', file, '-f', 'rawvideo', '-pix_fmt', 'rgba', '-fps_mode', 'passthrough', '-'], { maxBuffer: 1 << 28 });
  expect(r.stderr.toString()).toBe('');
  const out = r.stdout as Buffer;
  const size = w * h * 4;
  return Array.from({ length: out.length / size }, (_, i) => new Uint8Array(out.subarray(i * size, (i + 1) * size)));
}

/** Pixels compared with fully transparent ones counted equal whatever their colour. */
function samePixels(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let p = 0; p < a.length; p += 4) {
    if (a[p + 3] === 0 && b[p + 3] === 0) continue;
    for (let c = 0; c < 4; c++) if (a[p + c] !== b[p + c]) return false;
  }
  return true;
}

/** GIF LZW decoder, the reference the encoder is checked against. */
function lzwDecode(data: Uint8Array, minCode: number): number[] {
  const clear = 1 << minCode, eoi = clear + 1;
  let size = minCode + 1, dict: number[][] = [], prev: number[] | undefined;
  const reset = () => { dict = Array.from({ length: clear }, (_, i) => [i]); dict.push([], []); size = minCode + 1; prev = undefined; };
  reset();
  const out: number[] = [];
  let acc = 0, bits = 0;
  for (const byte of data) {
    acc |= byte << bits;
    bits += 8;
    while (bits >= size) {
      const code = acc & ((1 << size) - 1);
      acc >>>= size;
      bits -= size;
      if (code === clear) { reset(); continue; }
      if (code === eoi) return out;
      let entry: number[];
      if (code < dict.length) entry = dict[code];
      else if (prev) entry = [...prev, prev[0]];
      else throw new Error('bad code');
      out.push(...entry);
      if (prev && dict.length < 4096) dict.push([...prev, entry[0]]);
      prev = entry;
      if (dict.length === 1 << size && size < 12) size++;
    }
  }
  throw new Error('no end code');
}

describe('GIF', () => {
  it('LZW round-trips, through table resets', () => {
    let seed = 7;
    const rand = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
    for (const [n, k] of [[0, 4], [1, 2], [300, 2], [50_000, 16], [120_000, 256]] as const) {
      const indices = Uint8Array.from({ length: n }, (_, i) => (i % 97 < 60 ? i % 3 : Math.floor(rand() * k)) % k);
      const min = Math.max(2, Math.ceil(Math.log2(k)));
      expect(lzwDecode(lzwEncode(indices, min), min)).toEqual([...indices]);
    }
  });

  it('keeps every colour of a clip with few colours, and its transparency', () => {
    const clip = frames(6);
    const pal = buildPalette(clip, 255);
    expect(pal.length / 3).toBe(5);
    const gif = encodeGif(() => clip, { fps: 30, dither: false });
    expect(gif.transparent).toBe(true);
    expect(gif.colors).toBe(5);
    const bytes = Buffer.from(gif.bytes);
    expect(bytes.subarray(0, 6).toString()).toBe('GIF89a');
    expect(bytes.includes(Buffer.from('NETSCAPE2.0'))).toBe(true);
    if (!ffmpeg) return;
    const file = join(dir, 'clip.gif');
    writeFileSync(file, gif.bytes);
    const got = decode(file, 23, 17);
    expect(got.length).toBe(6);
    got.forEach((f, i) => expect(samePixels(f, clip[i].rgba)).toBe(true));
  });

  it('spreads delays so the clip keeps its length, and warns above 50 fps', () => {
    const gif = encodeGif(() => frames(3, 8, 8, true), { fps: 30, loop: false });
    const delays: number[] = [];
    const b = gif.bytes;
    for (let i = 0; i < b.length - 5; i++) if (b[i] === 0x21 && b[i + 1] === 0xf9) delays.push(b[i + 4] | (b[i + 5] << 8));
    expect(delays).toEqual([3, 4, 3]);
    expect(Buffer.from(b).includes(Buffer.from('NETSCAPE2.0'))).toBe(false);
    expect(encodeGif(() => frames(1, 4, 4), { fps: 60 }).warnings[0]).toMatch(/fps 50 or less/);
  });

  it('builds the palette in one pass and writes in a second, refusing mismatched frames', () => {
    let opened = 0;
    encodeGif(() => { opened++; return frames(2); }, { fps: 10 });
    expect(opened).toBe(2);
    const odd = [...frames(1), ...frames(1, 5, 5)];
    expect(() => encodeGif(() => odd, { fps: 10 })).toThrow(/same size/);
    expect(() => encodeGif(() => [], { fps: 10 })).toThrow(/no frames/);
  });
});

describe('APNG', () => {
  it('stores only what changed, and decodes to the exact frames', () => {
    const clip = frames(5);
    // A repeated frame still counts.
    clip.push({ ...clip[4], rgba: clip[4].rgba.slice() });
    expect(changedBox(clip[0].rgba, clip[1].rgba, 23, 17)).toEqual({ x: 0, y: 3, w: 8, h: 6 });
    expect(changedBox(clip[4].rgba, clip[5].rgba, 23, 17)).toBeUndefined();
    const apng = encodeApng(clip, { fps: 24 });
    expect(apng.frames).toBe(6);
    expect(Buffer.from(apng.bytes).includes(Buffer.from('acTL'))).toBe(true);
    if (!ffmpeg) return;
    const file = join(dir, 'clip.apng');
    writeFileSync(file, apng.bytes);
    const got = decode(file, 23, 17);
    expect(got.length).toBe(6);
    got.forEach((f, i) => expect(samePixels(f, clip[i].rgba)).toBe(true));
  });

  it('writes delays APNG can hold, and plain PNGs', () => {
    expect(frameDelay(30)).toEqual({ num: 1, den: 30 });
    expect(frameDelay(29.97)).toEqual({ num: 33, den: 1000 });
    const f = frames(1)[0];
    const png = PNG.sync.read(Buffer.from(encodePng(f.width, f.height, f.rgba)));
    expect(samePixels(new Uint8Array(png.data), f.rgba)).toBe(true);
  });
});

describe('sprite sheets', () => {
  it('cuts every frame to one box and lays them out in a grid with TexturePacker JSON', () => {
    const clip = frames(5, 40, 30, true).map((f) => {
      // Clear all but the band the square moves in, so the trim has something to cut.
      const rgba = f.rgba.slice();
      for (let y = 0; y < 30; y++) for (let x = 0; x < 40; x++) if (y < 3 || y >= 9 || x >= 14) rgba[(y * 40 + x) * 4 + 3] = 0;
      return { ...f, rgba };
    });
    const out = join(dir, 'sheet');
    const r = writeSprites(() => clip, { outDir: out, base: 'akane_idle', animation: 'idle', fps: 12, loop: true });
    expect(r.box).toEqual({ x: 0, y: 3, width: 14, height: 6 });
    expect(r.pages).toBe(1);
    const json = JSON.parse(readFileSync(join(out, 'akane_idle.json'), 'utf8'));
    expect(json.animations.idle).toEqual(['idle_0000', 'idle_0001', 'idle_0002', 'idle_0003', 'idle_0004']);
    expect(json.meta).toMatchObject({ image: 'akane_idle.png', fps: 12, loop: true, format: 'RGBA8888' });
    const f2 = json.frames.idle_0002;
    expect(f2).toMatchObject({ trimmed: true, rotated: false, sourceSize: { w: 40, h: 30 }, spriteSourceSize: { x: 0, y: 3, w: 14, h: 6 } });
    expect(Object.values(json.frames).map((f) => (f as { duration: number }).duration)).toEqual([83, 84, 83, 83, 84]);
    // The cell holds exactly the frame's pixels inside the box.
    const png = PNG.sync.read(readFileSync(join(out, 'akane_idle.png')));
    expect([png.width, png.height]).toEqual([json.meta.size.w, json.meta.size.h]);
    for (let y = 0; y < 6; y++) {
      for (let x = 0; x < 14; x++) {
        const a = ((f2.frame.y + y) * png.width + f2.frame.x + x) * 4;
        const b = ((3 + y) * 40 + x) * 4;
        expect([...png.data.subarray(a, a + 4)]).toEqual([...clip[2].rgba.subarray(b, b + 4)]);
      }
    }
  });

  it('splits across pages, or writes a sequence', () => {
    const clip = frames(7, 20, 20, true);
    const out = join(dir, 'pages');
    const r = writeSprites(() => clip, { outDir: out, base: 'x', animation: 'walk', fps: 10, loop: true, maxSize: 50, padding: 1 });
    expect(r.pages).toBe(2);
    expect(r.warnings[0]).toMatch(/2 pages/);
    const first = JSON.parse(readFileSync(join(out, 'x.json'), 'utf8'));
    expect(first.meta.related_multi_packs).toEqual(['x-2.json']);
    expect(first.animations.walk.length + JSON.parse(readFileSync(join(out, 'x-2.json'), 'utf8')).animations.walk.length).toBe(7);
    const seq = writeSprites(() => clip, { outDir: join(dir, 'seq'), base: 'x', animation: 'walk', fps: 10, loop: true, sequence: true });
    expect(seq.files.filter((f) => f.endsWith('.png')).length).toBe(7);
    expect(() => writeSprites(() => clip, { outDir: out, base: 'x', animation: 'walk', fps: 10, loop: true, maxSize: 16 })).toThrow(/bigger than the largest page/);
  });
});
