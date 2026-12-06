// Texture2D pixels: decode Unity's stored formats to top-down RGBA, and store RGBA back.

import { decodeBc7 } from './unity-bc7';
import type { UValue } from './unity-serialized';

export interface Rgba { width: number; height: number; data: Uint8Array }

export const TEXTURE_FORMATS: Record<number, string> = {
  1: 'Alpha8', 2: 'ARGB4444', 3: 'RGB24', 4: 'RGBA32', 5: 'ARGB32', 7: 'RGB565', 10: 'DXT1', 12: 'DXT5', 13: 'RGBA4444', 14: 'BGRA32', 25: 'BC7',
};

const RGBA32 = 4;

function rgb565(c: number): [number, number, number] {
  return [((c >> 11) & 31) * 255 / 31, ((c >> 5) & 63) * 255 / 63, (c & 31) * 255 / 31].map(Math.round) as [number, number, number];
}

function decodeDxt(src: Uint8Array, w: number, h: number, alpha: boolean): Uint8Array {
  const out = new Uint8Array(w * h * 4);
  let p = 0;
  for (let by = 0; by < h; by += 4) {
    for (let bx = 0; bx < w; bx += 4) {
      const a = new Uint8Array(16).fill(255);
      if (alpha) {
        const a0 = src[p], a1 = src[p + 1];
        const pal = [a0, a1];
        if (a0 > a1) for (let i = 1; i < 7; i++) pal.push(Math.round(((7 - i) * a0 + i * a1) / 7));
        else { for (let i = 1; i < 5; i++) pal.push(Math.round(((5 - i) * a0 + i * a1) / 5)); pal.push(0, 255); }
        let bits = 0n;
        for (let i = 0; i < 6; i++) bits |= BigInt(src[p + 2 + i]) << BigInt(8 * i);
        for (let i = 0; i < 16; i++) a[i] = pal[Number((bits >> BigInt(3 * i)) & 7n)];
        p += 8;
      }
      const c0 = src[p] | (src[p + 1] << 8), c1 = src[p + 2] | (src[p + 3] << 8);
      const k0 = rgb565(c0), k1 = rgb565(c1);
      const cols: number[][] = [[...k0, 255], [...k1, 255]];
      if (c0 > c1 || alpha) {
        cols.push(k0.map((v, i) => Math.round((2 * v + k1[i]) / 3)).concat(255), k0.map((v, i) => Math.round((v + 2 * k1[i]) / 3)).concat(255));
      } else cols.push(k0.map((v, i) => Math.round((v + k1[i]) / 2)).concat(255), [0, 0, 0, 0]);
      const idx = src[p + 4] | (src[p + 5] << 8) | (src[p + 6] << 16) | (src[p + 7] << 24);
      p += 8;
      for (let i = 0; i < 16; i++) {
        const x = bx + (i & 3), y = by + (i >> 2);
        if (x >= w || y >= h) continue;
        const c = cols[(idx >>> (2 * i)) & 3];
        const o = (y * w + x) * 4;
        out[o] = c[0]; out[o + 1] = c[1]; out[o + 2] = c[2]; out[o + 3] = alpha ? a[i] : c[3];
      }
    }
  }
  return out;
}

/** Bottom-up stored rows (Unity's order) <-> top-down. */
function flipRows(data: Uint8Array, w: number, h: number): Uint8Array {
  const out = new Uint8Array(data.length), row = w * 4;
  for (let y = 0; y < h; y++) out.set(data.subarray((h - 1 - y) * row, (h - y) * row), y * row);
  return out;
}

function decodeRaw(fmt: number, src: Uint8Array, w: number, h: number): Uint8Array {
  const n = w * h, out = new Uint8Array(n * 4);
  const s16 = (i: number) => src[i * 2] | (src[i * 2 + 1] << 8);
  for (let i = 0; i < n; i++) {
    const o = i * 4;
    switch (fmt) {
      case 1: out[o] = out[o + 1] = out[o + 2] = 255; out[o + 3] = src[i]; break;
      case 3: out[o] = src[i * 3]; out[o + 1] = src[i * 3 + 1]; out[o + 2] = src[i * 3 + 2]; out[o + 3] = 255; break;
      case 4: out[o] = src[o]; out[o + 1] = src[o + 1]; out[o + 2] = src[o + 2]; out[o + 3] = src[o + 3]; break;
      case 5: out[o] = src[o + 1]; out[o + 1] = src[o + 2]; out[o + 2] = src[o + 3]; out[o + 3] = src[o]; break;
      case 14: out[o] = src[o + 2]; out[o + 1] = src[o + 1]; out[o + 2] = src[o]; out[o + 3] = src[o + 3]; break;
      case 7: { const [r, g, b] = rgb565(s16(i)); out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = 255; break; }
      case 2: case 13: {
        const c = s16(i);
        const nib = [(c >> 12) & 15, (c >> 8) & 15, (c >> 4) & 15, c & 15].map((x) => x * 17);
        const [r, g, b, a] = fmt === 13 ? nib : [nib[1], nib[2], nib[3], nib[0]];
        out[o] = r; out[o + 1] = g; out[o + 2] = b; out[o + 3] = a; break;
      }
      default: throw new Error(`texture format ${fmt}`);
    }
  }
  return out;
}

/** The pixels of a Texture2D's values (`stream` resolves m_StreamData into a .resS file's bytes). */
export function decodeTexture(tex: Record<string, UValue>, stream: (path: string, offset: number, size: number) => Uint8Array): Rgba {
  const w = tex.m_Width as number, h = tex.m_Height as number, fmt = tex.m_TextureFormat as number;
  if (!TEXTURE_FORMATS[fmt]) throw new Error(`texture "${new TextDecoder().decode(tex.m_Name as Uint8Array)}" is in Unity format ${fmt}, which Lithe does not decode yet (it reads ${Object.values(TEXTURE_FORMATS).join(', ')})`);
  let src = tex['image data'] as Uint8Array;
  const sd = tex.m_StreamData as Record<string, UValue> | undefined;
  if ((!src || !src.length) && sd && Number(sd.size)) src = stream(new TextDecoder().decode(sd.path as Uint8Array), Number(sd.offset), Number(sd.size));
  const data = fmt === 25 ? decodeBc7(src, w, h) : fmt === 10 || fmt === 12 ? decodeDxt(src, w, h, fmt === 12) : decodeRaw(fmt, src, w, h);
  return { width: w, height: h, data: flipRows(data, w, h) };
}

/** Store pixels into a Texture2D's values as RGBA32, one mip, inline (no stream). */
export function encodeTexture(tex: Record<string, UValue>, img: Rgba): Record<string, UValue> {
  const out = { ...tex };
  const bytes = flipRows(img.data, img.width, img.height);
  out.m_Width = img.width; out.m_Height = img.height;
  out.m_TextureFormat = RGBA32;
  out.m_CompleteImageSize = bytes.length;
  if ('m_MipCount' in out) out.m_MipCount = 1;
  if ('m_MipMap' in out) out.m_MipMap = false;
  if ('m_MipsStripped' in out) out.m_MipsStripped = 0;
  if ('m_ImageCount' in out) out.m_ImageCount = 1;
  if ('m_ForcedFallbackFormat' in out) out.m_ForcedFallbackFormat = RGBA32;
  out['image data'] = bytes;
  const sd = out.m_StreamData as Record<string, UValue> | undefined;
  if (sd) out.m_StreamData = { ...sd, offset: typeof sd.offset === 'bigint' ? 0n : 0, size: 0, path: new Uint8Array(0) };
  return out;
}
