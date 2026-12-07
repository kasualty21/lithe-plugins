// Reshape: a grid of control points over a sticker, moved to bend it (a curve, a squash, a lean).
// Pure: no Node or DOM imports, so the server bake and Studio's preview run this same code and what
// the canvas shows is what merges.

export type Point = [number, number];

/** Control points in the sticker's own pixels, row by row: `rows` rows of `cols` points over its box. */
export interface Warp { cols: number; rows: number; points: Point[] }

export interface Pixels { width: number; height: number; data: Uint8Array | Uint8ClampedArray }

/** The unbent grid over a w × h sticker. */
export function identityWarp(width: number, height: number, cols = 3, rows = 3): Warp {
  const points: Point[] = [];
  for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) points.push([width * c / (cols - 1), height * r / (rows - 1)]);
  return { cols, rows, points };
}

export function checkWarp(warp: Warp): void {
  if (!Number.isInteger(warp.cols) || !Number.isInteger(warp.rows) || warp.cols < 2 || warp.rows < 2 || warp.cols > 16 || warp.rows > 16) {
    throw new Error('warp needs cols and rows, 2..16');
  }
  if (!Array.isArray(warp.points) || warp.points.length !== warp.cols * warp.rows
    || warp.points.some((p) => !Array.isArray(p) || p.length !== 2 || !p.every(Number.isFinite))) {
    throw new Error(`warp needs cols × rows = ${warp.cols * warp.rows} points [x, y] in sticker pixels`);
  }
}

export function isIdentity(warp: Warp, width: number, height: number): boolean {
  const flat = identityWarp(width, height, warp.cols, warp.rows).points;
  return warp.points.every((p, i) => Math.abs(p[0] - flat[i][0]) < 1e-6 && Math.abs(p[1] - flat[i][1]) < 1e-6);
}

/** Each grid cell as two triangles: [source corners, bent corners]. */
function triangles(warp: Warp, width: number, height: number): [Point[], Point[]][] {
  const flat = identityWarp(width, height, warp.cols, warp.rows).points;
  const out: [Point[], Point[]][] = [];
  const at = (r: number, c: number) => r * warp.cols + c;
  for (let r = 0; r < warp.rows - 1; r++) for (let c = 0; c < warp.cols - 1; c++) {
    for (const tri of [[at(r, c), at(r, c + 1), at(r + 1, c)], [at(r, c + 1), at(r + 1, c + 1), at(r + 1, c)]]) {
      out.push([tri.map((i) => flat[i]), tri.map((i) => warp.points[i])]);
    }
  }
  return out;
}

/** Barycentric weights of p in triangle t, or undefined for a flat triangle. */
function bary(p: Point, t: Point[]): [number, number, number] | undefined {
  const [a, b, c] = t;
  const d = (b[1] - c[1]) * (a[0] - c[0]) + (c[0] - b[0]) * (a[1] - c[1]);
  if (Math.abs(d) < 1e-9) return undefined;
  const u = ((b[1] - c[1]) * (p[0] - c[0]) + (c[0] - b[0]) * (p[1] - c[1])) / d;
  const v = ((c[1] - a[1]) * (p[0] - c[0]) + (a[0] - c[0]) * (p[1] - c[1])) / d;
  return [u, v, 1 - u - v];
}

const EPS = 1e-6;
const inside = (w: [number, number, number]) => w[0] >= -EPS && w[1] >= -EPS && w[2] >= -EPS;
const mix = (w: [number, number, number], t: Point[]): Point => [
  w[0] * t[0][0] + w[1] * t[1][0] + w[2] * t[2][0], w[0] * t[0][1] + w[1] * t[1][1] + w[2] * t[2][1]];

/** Where a point of the unbent sticker goes (a point outside the box moves with the nearest cell). */
export function warpPoint(warp: Warp, width: number, height: number, p: Point): Point {
  let best: { w: [number, number, number]; to: Point[]; miss: number } | undefined;
  for (const [from, to] of triangles(warp, width, height)) {
    const w = bary(p, from);
    if (!w) continue;
    const miss = -Math.min(0, w[0], w[1], w[2]);
    if (!best || miss < best.miss) best = { w, to, miss };
    if (miss === 0) break;
  }
  return best ? mix(best.w, best.to) : [...p] as Point;
}

/** Local area change at a point (1: unchanged), for sizes carried through the bend. */
export function warpAreaScale(warp: Warp, width: number, height: number, p: Point): number {
  for (const [from, to] of triangles(warp, width, height)) {
    const w = bary(p, from);
    if (!w || !inside(w)) continue;
    const area = (t: Point[]) => Math.abs((t[1][0] - t[0][0]) * (t[2][1] - t[0][1]) - (t[2][0] - t[0][0]) * (t[1][1] - t[0][1]));
    return area(to) / Math.max(EPS, area(from));
  }
  return 1;
}

/**
 * Bend a sticker. The result's box covers the bent grid; `anchor` comes back in the result's pixels
 * (where the sticker's own anchor went). Sampling is bilinear on premultiplied colour, like turning.
 */
export function warpPixels(img: Pixels, anchor: Point, warp: Warp, make: (width: number, height: number) => Pixels): { img: Pixels; anchor: Point } {
  checkWarp(warp);
  const xs = warp.points.map((p) => p[0]), ys = warp.points.map((p) => p[1]);
  const minX = Math.floor(Math.min(...xs) + 1e-6), minY = Math.floor(Math.min(...ys) + 1e-6);
  const maxX = Math.ceil(Math.max(...xs) - 1e-6), maxY = Math.ceil(Math.max(...ys) - 1e-6);
  const out = make(Math.max(1, maxX - minX), Math.max(1, maxY - minY));
  const src = (x: number, y: number, k: number) => (x < 0 || y < 0 || x >= img.width || y >= img.height) ? 0 : img.data[(y * img.width + x) * 4 + k];
  for (const [from, to] of triangles(warp, img.width, img.height)) {
    const tx = to.map((p) => p[0]), ty = to.map((p) => p[1]);
    const i0 = Math.max(0, Math.floor(Math.min(...tx) - minX)), i1 = Math.min(out.width - 1, Math.ceil(Math.max(...tx) - minX));
    const j0 = Math.max(0, Math.floor(Math.min(...ty) - minY)), j1 = Math.min(out.height - 1, Math.ceil(Math.max(...ty) - minY));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const o = (j * out.width + i) * 4;
      if (out.data[o + 3] > 0) continue; // a shared edge: the first triangle drew it
      const w = bary([minX + i + 0.5, minY + j + 0.5], to);
      if (!w || !inside(w)) continue;
      const [sx, sy] = mix(w, from);
      const x0 = Math.floor(sx - 0.5), y0 = Math.floor(sy - 0.5), fx = sx - 0.5 - x0, fy = sy - 0.5 - y0;
      let a = 0; const rgb = [0, 0, 0];
      for (const [dx, dy, wgt] of [[0, 0, (1 - fx) * (1 - fy)], [1, 0, fx * (1 - fy)], [0, 1, (1 - fx) * fy], [1, 1, fx * fy]] as const) {
        const pa = src(x0 + dx, y0 + dy, 3) * wgt;
        a += pa;
        for (let k = 0; k < 3; k++) rgb[k] += src(x0 + dx, y0 + dy, k) * pa;
      }
      if (a <= 0) continue;
      for (let k = 0; k < 3; k++) out.data[o + k] = Math.round(rgb[k] / a);
      out.data[o + 3] = Math.round(a);
    }
  }
  const moved = warpPoint(warp, img.width, img.height, anchor);
  return { img: out, anchor: [moved[0] - minX, moved[1] - minY] };
}

/** Sticker pixel → rig pixel for a placement (no bend): about the anchor, mirror, scale, then turn. */
export function placeMatrix(anchor: Point, at: Point, scale = 1, rotateDeg = 0, flip = false): (p: Point) => Point {
  const r = rotateDeg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r), f = flip ? -1 : 1;
  return ([x, y]) => {
    const fx = (x - anchor[0]) * scale * f, fy = (y - anchor[1]) * scale;
    return [at[0] + fx * c - fy * s, at[1] + fx * s + fy * c];
  };
}

/** The inverse of placeMatrix: rig pixel → sticker pixel. */
export function unplaceMatrix(anchor: Point, at: Point, scale = 1, rotateDeg = 0, flip = false): (p: Point) => Point {
  const r = rotateDeg * Math.PI / 180, c = Math.cos(r), s = Math.sin(r), f = flip ? -1 : 1;
  return ([x, y]) => {
    const dx = x - at[0], dy = y - at[1];
    const rx = dx * c + dy * s, ry = -dx * s + dy * c;
    return [anchor[0] + rx / (scale * f), anchor[1] + ry / scale];
  };
}
