// Unity bundles: LZ4, BC7, texture storage, and (with L2D_UNITY_BUNDLES set to a folder of real
// bundles, kept outside this repo) read/write round trips and mod open/build on game files.

import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { decodeBc7Block } from './unity-bc7';
import { readBundle, writeBundle } from './unity-bundle';
import { lz4Compress, lz4Decompress } from './unity-lz4';
import { readObject, readSerialized, writeObject, writeSerialized } from './unity-serialized';
import { decodeTexture, encodeTexture } from './unity-texture';
import { buildMod, openMod, readModManifest } from './spine-mod';
import { readBundleSpine } from './spine-bundle';

const { PNG } = createRequire(import.meta.url)('pngjs') as typeof import('pngjs');

describe('LZ4', () => {
  it('round-trips short, repetitive and random data', () => {
    let seed = 7;
    const rnd = () => (seed = (seed * 1103515245 + 12345) >>> 0) & 255;
    const cases = [
      new Uint8Array(0), new Uint8Array([1, 2, 3]), new Uint8Array(5000).fill(9),
      Uint8Array.from({ length: 70000 }, (_, i) => (i % 17) * 3), Uint8Array.from({ length: 40000 }, rnd),
    ];
    for (const c of cases) {
      const z = lz4Compress(c);
      expect(lz4Decompress(z, c.length)).toEqual(c);
    }
    expect(lz4Compress(new Uint8Array(70000).fill(1)).length).toBeLessThan(400);
  });
});

describe('BC7', () => {
  it('decodes a mode 6 block (one subset, 7-bit colour and alpha, p-bits)', () => {
    const bits: number[] = [];
    const put = (v: number, n: number) => { for (let i = 0; i < n; i++) bits.push((v >> i) & 1); };
    put(0b1000000, 7); // mode 6
    const [r0, r1, g0, g1, b0, b1, a0, a1] = [100, 20, 50, 127, 0, 64, 127, 10];
    for (const v of [r0, r1, g0, g1, b0, b1, a0, a1]) put(v, 7);
    put(1, 1); put(0, 1); // p-bits
    put(0, 3); // anchor pixel: index 0
    for (let i = 1; i < 16; i++) put(i === 15 ? 15 : 0, 4);
    const block = new Uint8Array(16);
    bits.forEach((b, i) => { block[i >> 3] |= b << (i & 7); });
    const out = new Uint8Array(64);
    decodeBc7Block(block, 0, out);
    const e0 = [r0, g0, b0, a0].map((v) => (v << 1) | 1), e1 = [r1, g1, b1, a1].map((v) => v << 1);
    expect([...out.subarray(0, 4)]).toEqual(e0);
    expect([...out.subarray(60, 64)]).toEqual(e1);
  });
});

describe('Texture2D storage', () => {
  it('stores pixels as RGBA32 rows bottom-up and reads them back top-down', () => {
    const img = { width: 3, height: 2, data: Uint8Array.from({ length: 24 }, (_, i) => i * 10) };
    const tex = encodeTexture({ m_Name: new Uint8Array(0), m_Width: 1, m_Height: 1, m_TextureFormat: 25, m_MipCount: 9, 'image data': new Uint8Array(0), m_StreamData: { offset: 5n, size: 9, path: new Uint8Array([65]) } }, img);
    expect(tex).toMatchObject({ m_TextureFormat: 4, m_MipCount: 1, m_Width: 3, m_Height: 2, m_StreamData: { size: 0 } });
    expect([...(tex['image data'] as Uint8Array).subarray(0, 4)]).toEqual([120, 130, 140, 150]);
    expect(decodeTexture(tex, () => new Uint8Array(0)).data).toEqual(img.data);
  });
});

const DIR = process.env.L2D_UNITY_BUNDLES;
const bundles = (): string[] => {
  const out: string[] = [];
  const walk = (d: string) => { for (const n of readdirSync(d)) { const p = join(d, n); if (statSync(p).isDirectory()) walk(p); else out.push(p); } };
  walk(DIR!);
  return out.filter((f) => readFileSync(f).subarray(0, 7).toString() === 'UnityFS');
};

describe.skipIf(!DIR)('real bundles (L2D_UNITY_BUNDLES)', () => {
  it('reads every bundle and rebuilds its serialized files and objects byte for byte', () => {
    for (const f of bundles()) {
      const b = readBundle(new Uint8Array(readFileSync(f)));
      for (const node of b.files.filter((x) => x.flags & 4)) {
        const sf = readSerialized(node.data);
        for (const o of sf.objects.filter((o) => o.classId === 28 || o.classId === 49)) {
          const tree = sf.types[o.typeIndex].tree!;
          expect(Buffer.from(writeObject(tree, readObject(tree, o.data, sf.little), sf.little)).equals(Buffer.from(o.data)), f).toBe(true);
        }
        expect(Buffer.from(writeSerialized(sf)).equals(Buffer.from(node.data)), f).toBe(true);
      }
      const again = readBundle(writeBundle(b));
      expect(again.files.map((x) => x.data.length)).toEqual(b.files.map((x) => x.data.length));
    }
  }, 600_000);

  it('opens a Spine bundle as a mod; an unedited build is the same file; a repaint lands in the bundle', () => {
    const f = bundles().find((x) => { try { readBundleSpine(new Uint8Array(readFileSync(x))); return true; } catch { return false; } });
    if (!f) return;
    const t = mkdtempSync(join(tmpdir(), 'bundle-mod-'));
    try {
      const project = join(t, 'p');
      openMod(f, project);
      const m = readModManifest(project)!;
      expect(m.bundle?.file).toBeTruthy();
      const same = buildMod(project, join(t, 'o0'));
      expect(readFileSync(same.files[0]).equals(readFileSync(f))).toBe(true);
      // Repaint one layer's image: every opaque pixel red.
      const layer = Object.entries(m.images)[0][0];
      const file = join(project, layer);
      const png = PNG.sync.read(readFileSync(file));
      for (let i = 0; i < png.data.length; i += 4) if (png.data[i + 3] > 200) { png.data[i] = 255; png.data[i + 1] = 0; png.data[i + 2] = 0; }
      writeFileSync(file, PNG.sync.write(png));
      const built = buildMod(project, join(t, 'o1'));
      expect(built.changes.some((c) => /texture for .* replaced/.test(c))).toBe(true);
      const again = join(t, 'again');
      openMod(built.files[0], again);
      const back = PNG.sync.read(readFileSync(join(again, layer)));
      let red = 0, opaque = 0;
      for (let i = 0; i < back.data.length; i += 4) if (back.data[i + 3] > 200) { opaque++; if (back.data[i] > 240 && back.data[i + 1] < 15) red++; }
      expect(red / opaque).toBeGreaterThan(0.95);
    } finally { rmSync(t, { recursive: true, force: true }); }
  }, 600_000);
});
