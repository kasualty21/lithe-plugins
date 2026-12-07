// Pixel work for stickers: cut one out of a picture, and get it ready to drop onto a layer (scale,
// turn, flip, feather the edge, shift its colours toward the skin it lands on). All images here are
// straight (not premultiplied) RGBA, row by row from the top.

import { PNG } from 'pngjs';

export interface Img { width: number; height: number; data: Uint8Array }

export const blank = (width: number, height: number): Img => ({ width, height, data: new Uint8Array(width * height * 4) });

export function decodePng(bytes: Buffer): Img {
  const png = PNG.sync.read(bytes);
  return { width: png.width, height: png.height, data: new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.length) };
}

export function encodePng(img: Img): Buffer {
  const png = new PNG({ width: img.width, height: img.height });
  png.data = Buffer.from(img.data.buffer, img.data.byteOffset, img.data.length);
  return PNG.sync.write(png);
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

/** Pixels inside [x, y, w, h] (rounded out to whole pixels); what lies past the picture is transparent. */
export function crop(img: Img, [x, y, w, h]: [number, number, number, number]): Img {
  const x0 = Math.floor(x), y0 = Math.floor(y), x1 = Math.ceil(x + w), y1 = Math.ceil(y + h);
  const out = blank(Math.max(1, x1 - x0), Math.max(1, y1 - y0));
  for (let j = 0; j < out.height; j++) for (let i = 0; i < out.width; i++) {
    const sx = x0 + i, sy = y0 + j;
    if (sx < 0 || sy < 0 || sx >= img.width || sy >= img.height) continue;
    out.data.set(img.data.subarray((sy * img.width + sx) * 4, (sy * img.width + sx) * 4 + 4), (j * out.width + i) * 4);
  }
  return out;
}

/** Keep only the inside of an ellipse (centre, semi-axes, angle in degrees), with a soft edge `feather` pixels wide. */
export function ellipseMask(img: Img, cx: number, cy: number, rx: number, ry: number, angle = 0, feather = 0): void {
  const c = Math.cos(-angle * Math.PI / 180), s = Math.sin(-angle * Math.PI / 180);
  const r = Math.min(rx, ry);
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
    const u = (dx * c - dy * s) / rx, v = (dx * s + dy * c) / ry;
    // Distance inside the edge, in pixels (close enough for a feather).
    const inside = (1 - Math.hypot(u, v)) * r;
    const k = feather > 0 ? clamp(inside / feather, 0, 1) : inside >= 0 ? 1 : 0;
    const i = (y * img.width + x) * 4 + 3;
    img.data[i] = Math.round(img.data[i] * k);
  }
}

/**
 * Take a flat backdrop out: pixels near `color` that connect to the picture's border become
 * transparent, with a soft ramp, and the backdrop is taken out of the colour of edge pixels.
 * Near-backdrop pixels enclosed by the subject (a white highlight) stay.
 */
export function keyBackdrop(img: Img, color: [number, number, number], tolerance = 24, softness = 32): void {
  const { width: w, height: h, data } = img;
  const dist = new Float32Array(w * h);
  for (let p = 0; p < w * h; p++) {
    dist[p] = Math.max(Math.abs(data[4 * p] - color[0]), Math.abs(data[4 * p + 1] - color[1]), Math.abs(data[4 * p + 2] - color[2]));
  }
  // Flood from the border through pixels that are still partly backdrop.
  const reach = new Uint8Array(w * h);
  const stack: number[] = [];
  const push = (p: number) => { if (!reach[p] && dist[p] < tolerance + softness && data[4 * p + 3] > 0) { reach[p] = 1; stack.push(p); } };
  for (let x = 0; x < w; x++) { push(x); push((h - 1) * w + x); }
  for (let y = 0; y < h; y++) { push(y * w); push(y * w + w - 1); }
  while (stack.length) {
    const p = stack.pop()!, x = p % w, y = (p - x) / w;
    if (x > 0) push(p - 1); if (x < w - 1) push(p + 1); if (y > 0) push(p - w); if (y < h - 1) push(p + w);
  }
  for (let p = 0; p < w * h; p++) {
    if (!reach[p]) continue;
    const a = clamp((dist[p] - tolerance) / softness, 0, 1);
    const o = 4 * p;
    if (a > 0) for (let c = 0; c < 3; c++) data[o + c] = Math.round(clamp((data[o + c] - color[c] * (1 - a)) / a, 0, 255));
    data[o + 3] = Math.round(data[o + 3] * a);
  }
}

/** Distance in pixels from each pixel to the nearest mostly transparent one (two-pass chamfer). */
export function edgeDistance(img: Img, threshold = 128): Float32Array {
  const { width: w, height: h } = img;
  const d = new Float32Array(w * h);
  const big = w + h;
  for (let p = 0; p < w * h; p++) d[p] = img.data[4 * p + 3] >= threshold ? big : 0;
  const D = Math.SQRT2;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    const p = y * w + x;
    if (!d[p]) continue;
    // Past the picture's edge counts as transparent.
    let v = Math.min(d[p], x + 1, y + 1, w - x, h - y);
    if (x > 0) v = Math.min(v, d[p - 1] + 1);
    if (y > 0) v = Math.min(v, d[p - w] + 1, x > 0 ? d[p - w - 1] + D : big, x < w - 1 ? d[p - w + 1] + D : big);
    d[p] = v;
  }
  for (let y = h - 1; y >= 0; y--) for (let x = w - 1; x >= 0; x--) {
    const p = y * w + x;
    if (!d[p]) continue;
    let v = d[p];
    if (x < w - 1) v = Math.min(v, d[p + 1] + 1);
    if (y < h - 1) v = Math.min(v, d[p + w] + 1, x < w - 1 ? d[p + w + 1] + D : big, x > 0 ? d[p + w - 1] + D : big);
    d[p] = v;
  }
  return d;
}

/** Fade the outer `px` pixels of the opaque shape to transparent. */
export function featherEdge(img: Img, px: number): void {
  if (!(px > 0)) return;
  const d = edgeDistance(img);
  for (let p = 0; p < img.width * img.height; p++) {
    const k = clamp((d[p] - 0.5) / px, 0, 1);
    img.data[4 * p + 3] = Math.round(img.data[4 * p + 3] * (k * k * (3 - 2 * k)));
  }
}

/** Mean colour of the opaque pixels within `band` pixels of the edge: the skin or surface around the feature. */
export function edgeColor(img: Img, band = 4): [number, number, number] | undefined {
  const d = edgeDistance(img);
  let r = 0, g = 0, b = 0, n = 0;
  for (let p = 0; p < img.width * img.height; p++) {
    if (img.data[4 * p + 3] < 230 || d[p] > band) continue;
    r += img.data[4 * p]; g += img.data[4 * p + 1]; b += img.data[4 * p + 2]; n++;
  }
  return n ? [Math.round(r / n), Math.round(g / n), Math.round(b / n)] : undefined;
}

export interface Transform { scale?: number; rotate?: number; flip?: boolean }

/**
 * Scale (about the anchor), turn by `rotate` degrees clockwise and mirror left-right, with bilinear
 * sampling on premultiplied colour. Returns the new image and where the anchor ended up in it.
 */
export function transform(img: Img, anchor: [number, number], t: Transform): { img: Img; anchor: [number, number] } {
  const scale = t.scale ?? 1, rad = (t.rotate ?? 0) * Math.PI / 180, flip = t.flip ? -1 : 1;
  if (!(scale > 0)) throw new Error('scale must be above 0');
  const c = Math.cos(rad), s = Math.sin(rad);
  // Forward map of a source point relative to the anchor.
  const fwd = (x: number, y: number): [number, number] => {
    const fx = (x - anchor[0]) * scale * flip, fy = (y - anchor[1]) * scale;
    return [fx * c - fy * s, fx * s + fy * c];
  };
  const corners = [fwd(0, 0), fwd(img.width, 0), fwd(0, img.height), fwd(img.width, img.height)];
  // Snap away float noise (cos 90° is not exactly 0) so a right angle does not grow the box.
  const lo = (v: number) => Math.floor(v + 1e-6), hi = (v: number) => Math.ceil(v - 1e-6);
  const minX = lo(Math.min(...corners.map((p) => p[0]))), minY = lo(Math.min(...corners.map((p) => p[1])));
  const maxX = hi(Math.max(...corners.map((p) => p[0]))), maxY = hi(Math.max(...corners.map((p) => p[1])));
  const out = blank(Math.max(1, maxX - minX), Math.max(1, maxY - minY));
  const at = (x: number, y: number, k: number) => (x < 0 || y < 0 || x >= img.width || y >= img.height) ? 0 : img.data[(y * img.width + x) * 4 + k];
  for (let j = 0; j < out.height; j++) for (let i = 0; i < out.width; i++) {
    // Inverse map of the output pixel centre.
    const ox = minX + i + 0.5, oy = minY + j + 0.5;
    const rx = ox * c + oy * s, ry = -ox * s + oy * c;
    const sx = rx / (scale * flip) + anchor[0] - 0.5, sy = ry / scale + anchor[1] - 0.5;
    const x0 = Math.floor(sx), y0 = Math.floor(sy), fx = sx - x0, fy = sy - y0;
    let a = 0; const rgb = [0, 0, 0];
    for (const [dx, dy, wgt] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]] as const) {
      const pa = at(x0 + dx, y0 + dy, 3) * wgt;
      a += pa;
      for (let k = 0; k < 3; k++) rgb[k] += at(x0 + dx, y0 + dy, k) * pa;
    }
    if (a <= 0) continue;
    const o = (j * out.width + i) * 4;
    for (let k = 0; k < 3; k++) out.data[o + k] = Math.round(rgb[k] / a);
    out.data[o + 3] = Math.round(a);
  }
  return { img: out, anchor: [-minX, -minY] };
}

/**
 * Shift the sticker's colours by the ratio of the destination surface colour to the sticker's own
 * edge colour, `strength` 0..1, fully at the edge and by `inner` of it at the middle (the feature
 * itself keeps more of its colour than the skin around it).
 */
export function matchTone(img: Img, from: [number, number, number], to: [number, number, number], strength = 1, inner = 0.6): void {
  if (!(strength > 0)) return;
  const ratio = from.map((f, k) => clamp(to[k] / Math.max(1, f), 0.4, 2.5));
  const d = edgeDistance(img, 16);
  let deepest = 0;
  for (let p = 0; p < d.length; p++) if (img.data[4 * p + 3] && d[p] > deepest) deepest = d[p];
  for (let p = 0; p < img.width * img.height; p++) {
    const o = 4 * p;
    if (!img.data[o + 3]) continue;
    const depth = deepest > 0 ? clamp(d[p] / deepest, 0, 1) : 0;
    const k = strength * (1 - depth * (1 - inner));
    for (let c = 0; c < 3; c++) img.data[o + c] = Math.round(clamp(img.data[o + c] * (1 + (ratio[c] - 1) * k), 0, 255));
  }
}

/** Straight-alpha "over": draw `src` with its top-left at (x, y) onto `dst`. */
export function drawOver(dst: Img, src: Img, x: number, y: number, opacity = 1): void {
  for (let j = 0; j < src.height; j++) for (let i = 0; i < src.width; i++) {
    const dx = x + i, dy = y + j;
    if (dx < 0 || dy < 0 || dx >= dst.width || dy >= dst.height) continue;
    const s = (j * src.width + i) * 4, d = (dy * dst.width + dx) * 4;
    const sa = src.data[s + 3] / 255 * opacity;
    if (sa <= 0) continue;
    const da = dst.data[d + 3] / 255, oa = sa + da * (1 - sa);
    for (let k = 0; k < 3; k++) dst.data[d + k] = Math.round((src.data[s + k] * sa + dst.data[d + k] * da * (1 - sa)) / oa);
    dst.data[d + 3] = Math.round(oa * 255);
  }
}

/** Bounding box [x, y, w, h] of the pixels with any alpha, or undefined when there are none. */
export function alphaBounds(img: Img): [number, number, number, number] | undefined {
  let x0 = img.width, y0 = img.height, x1 = -1, y1 = -1;
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    if (!img.data[(y * img.width + x) * 4 + 3]) continue;
    x0 = Math.min(x0, x); y0 = Math.min(y0, y); x1 = Math.max(x1, x); y1 = Math.max(y1, y);
  }
  return x1 < 0 ? undefined : [x0, y0, x1 - x0 + 1, y1 - y0 + 1];
}

/** A copy scaled down to fit `size` pixels (for gallery thumbnails). */
export function thumbnail(img: Img, size = 96): Img {
  const k = Math.min(1, size / Math.max(img.width, img.height));
  if (k >= 1) return img;
  return transform(img, [0, 0], { scale: k }).img;
}
