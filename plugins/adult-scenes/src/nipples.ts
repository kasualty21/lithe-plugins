// Nipple sculpting: find the nipples painted into a rig's skin layers, then make them hold their
// shape. A study of four rigs found the same thing every time: the nipple and areola are painted
// into a breast layer, and what separates a nipple that stays round from one that smears is the
// mesh and weights under it. The best rig had a ring of vertices on the nipple base and one at the
// centre, all moving with the same bones. So the plan here is:
//   1. locate: the areola and nipple in each layer's own pixels, measured against that layer's skin;
//   2. mesh: a vertex ring on the nipple base, a ring on the areola edge and one at the centre;
//   3. weights: every nipple vertex gets the bone blend found at the centre, so the nipple moves as
//      one piece instead of shearing across bones (the surrounding weights stay as they are);
//   4. optional secondary motion: a short bone at the nipple with a stiff positional spring, which
//      gives the small lag no studied rig had.
// Texture work (feather, rim, gloss) and variants stay with paint_layer and layer swaps.

import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import type { EditOp } from '@lithe/core/edit/types';
import type { LayerData, MeshData, RigData } from '@lithe/core/types';
import type { PluginHost } from '@lithe/plugins/api';
import { readConfig } from './config';

export interface Image { width: number; height: number; data: Uint8Array }

/** One areola/nipple found in a layer image, in image pixels. */
export interface PixelSpot {
  /** Nipple centre (the most saturated core of the areola). */
  cx: number; cy: number;
  /** Nipple radius. */
  nippleR: number;
  /** Areola ellipse: centre, semi-axes and angle (radians). */
  ax: number; ay: number; ra: number; rb: number; angle: number;
  /** Pixels in the areola blob. */
  area: number;
  /** Mean redness of the core above the threshold (in R-G units). */
  contrast: number;
  /** Share of the blob's border that touches transparency: high for a nipple on the silhouette. */
  edge: number;
  /** Mean colour of the opaque pixels just outside the areola, and the opaque share of that ring. */
  surround: [number, number, number];
  surroundOpaque: number;
  /** Redness of the reddest part above the layer's skin, in R-G units. */
  peak: number;
}

export interface NippleSpot {
  layer: string;
  drawOrder: number;
  /** Nipple centre in setup rig pixels. */
  center: [number, number];
  nippleRadius: number;
  /** Areola semi-axes in rig pixels and angle in degrees. */
  areola: { center: [number, number]; rx: number; ry: number; angle: number };
  orientation: 'front' | 'profile';
  /** 0..1: how much this looks like a nipple rather than a blush or a pink garment. */
  confidence: number;
  /** With hints: the next best spots near the same hint (other layers that paint something there). */
  alternatives?: NippleSpot[];
}

const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));

function quantile(values: Float32Array | number[], q: number): number {
  if (!values.length) return 0;
  const sorted = Float32Array.from(values).sort();
  return sorted[clamp(Math.floor(q * (sorted.length - 1)), 0, sorted.length - 1)];
}

/** Box blur of a scalar field over opaque pixels only (radius in pixels). */
function blur(field: Float32Array, mask: Uint8Array, w: number, h: number, r: number): Float32Array {
  if (r < 1) return field;
  const tmp = new Float32Array(w * h), cnt = new Float32Array(w * h), out = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let s = 0, n = 0;
    for (let x = -r; x < w + r; x++) {
      const xa = x + r, xb = x - r - 1;
      if (xa < w && xa >= 0 && mask[y * w + xa]) { s += field[y * w + xa]; n++; }
      if (xb >= 0 && xb < w && mask[y * w + xb]) { s -= field[y * w + xb]; n--; }
      if (x >= 0 && x < w) { tmp[y * w + x] = s; cnt[y * w + x] = n; }
    }
  }
  for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let y = -r; y < h + r; y++) {
      const ya = y + r, yb = y - r - 1;
      if (ya < h && ya >= 0) { s += tmp[ya * w + x]; n += cnt[ya * w + x]; }
      if (yb >= 0 && yb < h) { s -= tmp[yb * w + x]; n -= cnt[yb * w + x]; }
      if (y >= 0 && y < h) out[y * w + x] = mask[y * w + x] && n > 0 ? s / n : 0;
    }
  }
  return out;
}

/**
 * Areola/nipple spots in one image. Redness is R-G, measured against the layer's own skin (a low
 * percentile of its opaque pixels), so pale, tanned and dark skin all work: the studied rigs had
 * areolae 25..50 R-G units redder than their skin, while the skin itself ranged from 2 to 50.
 * `scale` is image pixels per rig pixel (sizes below are in rig pixels).
 */
export function findSpots(img: Image, scale = 1, options: { minRadius?: number; maxRadius?: number } = {}): PixelSpot[] {
  const { width: w, height: h, data } = img;
  const n = w * h;
  const mask = new Uint8Array(n);
  const red = new Float32Array(n);
  const opaque: number[] = [];
  for (let i = 0; i < n; i++) {
    if (data[i * 4 + 3] < 200) continue;
    mask[i] = 1;
    red[i] = data[i * 4] - data[i * 4 + 1];
    opaque.push(red[i]);
  }
  if (opaque.length < 30) return [];
  const base = quantile(opaque, 0.2);
  const smooth = blur(red, mask, w, h, Math.max(1, Math.round(1.5 * scale)));
  const lift = new Float32Array(n);
  const lifts: number[] = [];
  for (let i = 0; i < n; i++) if (mask[i]) { lift[i] = smooth[i] - base; lifts.push(lift[i]); }
  const top = quantile(lifts, 0.995);
  const threshold = Math.max(12, 0.35 * top);
  if (top < 20) return [];

  // Connected blobs above the threshold (8-neighbour flood fill).
  const label = new Int32Array(n).fill(-1);
  const spots: PixelSpot[] = [];
  const minR = (options.minRadius ?? 4) * scale, maxR = (options.maxRadius ?? 160) * scale;
  const stack: number[] = [];
  for (let start = 0; start < n; start++) {
    if (label[start] !== -1 || !mask[start] || lift[start] < threshold) continue;
    const pixels: number[] = [];
    label[start] = spots.length;
    stack.push(start);
    let border = 0, borderEdge = 0;
    while (stack.length) {
      const i = stack.pop()!;
      pixels.push(i);
      const x = i % w, y = (i - x) / w;
      let isBorder = false, touchesClear = false;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        if (!dx && !dy) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || ny < 0 || nx >= w || ny >= h) { isBorder = true; touchesClear = true; continue; }
        const j = ny * w + nx;
        if (!mask[j]) { isBorder = true; if (data[j * 4 + 3] < 40) touchesClear = true; continue; }
        if (lift[j] < threshold) { isBorder = true; continue; }
        if (label[j] === -1) { label[j] = label[start]; stack.push(j); }
      }
      if (isBorder) { border++; if (touchesClear) borderEdge++; }
    }
    const area = pixels.length;
    if (area < Math.PI * minR * minR) continue;
    // Areola ellipse from second moments.
    let sx = 0, sy = 0;
    for (const i of pixels) { sx += i % w; sy += Math.floor(i / w); }
    const ax = sx / area, ay = sy / area;
    let cxx = 0, cyy = 0, cxy = 0;
    for (const i of pixels) { const dx = (i % w) - ax, dy = Math.floor(i / w) - ay; cxx += dx * dx; cyy += dy * dy; cxy += dx * dy; }
    cxx /= area; cyy /= area; cxy /= area;
    const tr = cxx + cyy, det = cxx * cyy - cxy * cxy;
    const disc = Math.sqrt(Math.max(0, tr * tr / 4 - det));
    const l1 = tr / 2 + disc, l2 = Math.max(1e-6, tr / 2 - disc);
    const ra = 2 * Math.sqrt(l1), rb = 2 * Math.sqrt(l2);
    if (ra > maxR) continue;
    // The nipple: the reddest part of the blob, well above the blob's own level.
    const values = pixels.map((i) => lift[i]);
    const p95 = quantile(values, 0.95);
    const coreCut = threshold + 0.75 * (p95 - threshold);
    let kx = 0, ky = 0, kw = 0, core = 0, coreSum = 0;
    for (const i of pixels) {
      if (lift[i] < coreCut) continue;
      const wgt = lift[i] - coreCut + 1;
      kx += (i % w) * wgt; ky += Math.floor(i / w) * wgt; kw += wgt; core++; coreSum += lift[i];
    }
    if (!core) continue;
    const nippleR = clamp(Math.sqrt(core / Math.PI), minR * 0.5, Math.max(minR, rb));
    const angle = 0.5 * Math.atan2(2 * cxy, cxx - cyy);
    // What the areola sits on: the ring 1.3..1.8x outside it.
    const ca = Math.cos(angle), sa = Math.sin(angle);
    let rs = 0, gs = 0, bs = 0, on = 0, all = 0;
    const reach = Math.ceil(1.8 * ra);
    const step = Math.max(1, Math.floor(reach / 40));
    for (let y = Math.max(0, Math.floor(ay - reach)); y <= Math.min(h - 1, ay + reach); y += step) {
      for (let x = Math.max(0, Math.floor(ax - reach)); x <= Math.min(w - 1, ax + reach); x += step) {
        const dx = x - ax, dy = y - ay;
        const u = (dx * ca + dy * sa) / ra, v = (-dx * sa + dy * ca) / rb;
        const d = Math.hypot(u, v);
        if (d < 1.3 || d > 1.8) continue;
        all++;
        const i = (y * w + x) * 4;
        if (data[i + 3] < 200) continue;
        on++; rs += data[i]; gs += data[i + 1]; bs += data[i + 2];
      }
    }
    spots.push({
      cx: kx / kw, cy: ky / kw, nippleR, ax, ay, ra, rb, angle,
      area, contrast: coreSum / core - threshold, edge: border ? borderEdge / border : 0,
      surround: on ? [rs / on, gs / on, bs / on] : [0, 0, 0], surroundOpaque: all ? on / all : 0, peak: p95,
    });
  }
  return spots;
}

// ---- rig-space mapping -------------------------------------------------------------------

/** Setup rig position of an image pixel: through the stored mesh's UVs when there is one (imported
 *  rigs often stretch textures), else through the layer rectangle. */
export function pixelToRig(layer: LayerData, img: { width: number; height: number }, px: number, py: number): [number, number] {
  const u = (px + 0.5) / img.width, v = (py + 0.5) / img.height;
  const m = layer.mesh;
  if (m) {
    const hit = locateIn(m.uvs, m.triangles, u, v);
    if (hit) {
      const [a, b, c, wa, wb, wc] = hit;
      return [m.vertices[2 * a] * wa + m.vertices[2 * b] * wb + m.vertices[2 * c] * wc,
        m.vertices[2 * a + 1] * wa + m.vertices[2 * b + 1] * wb + m.vertices[2 * c + 1] * wc];
    }
  }
  return [layer.x + u * layer.width, layer.y + v * layer.height];
}

/** Triangle (indices and barycentric weights) of a flat point list that contains (x, y). */
function locateIn(points: number[], tris: number[], x: number, y: number): [number, number, number, number, number, number] | null {
  for (let t = 0; t < tris.length; t += 3) {
    const a = tris[t], b = tris[t + 1], c = tris[t + 2];
    const x1 = points[2 * a], y1 = points[2 * a + 1], x2 = points[2 * b], y2 = points[2 * b + 1], x3 = points[2 * c], y3 = points[2 * c + 1];
    const d = (y2 - y3) * (x1 - x3) + (x3 - x2) * (y1 - y3);
    if (Math.abs(d) < 1e-12) continue;
    const wa = ((y2 - y3) * (x - x3) + (x3 - x2) * (y - y3)) / d;
    const wb = ((y3 - y1) * (x - x3) + (x1 - x3) * (y - y3)) / d;
    const wc = 1 - wa - wb;
    if (wa >= -1e-9 && wb >= -1e-9 && wc >= -1e-9) return [a, b, c, wa, wb, wc];
  }
  return null;
}

/** Vertices on the mesh's outline (on an edge that only one triangle uses). */
export function borderVertices(mesh: MeshData): Set<number> {
  const count = new Map<string, number>();
  const t = mesh.triangles;
  for (let i = 0; i < t.length; i += 3) {
    for (let e = 0; e < 3; e++) {
      const a = t[i + e], b = t[i + ((e + 1) % 3)];
      const key = a < b ? `${a},${b}` : `${b},${a}`;
      count.set(key, (count.get(key) ?? 0) + 1);
    }
  }
  const out = new Set<number>();
  for (const [key, n] of count) if (n === 1) for (const v of key.split(',')) out.add(Number(v));
  return out;
}

/** Vertex indices of the triangles that overlap a disc (setup rig space), sorted. */
export function touchingVertices(mesh: MeshData, cx: number, cy: number, r: number): number[] {
  const v = mesh.vertices, t = mesh.triangles;
  const inDisc = (i: number) => Math.hypot(v[2 * i] - cx, v[2 * i + 1] - cy) <= r;
  const segDist = (a: number, b: number) => {
    const ax = v[2 * a], ay = v[2 * a + 1], dx = v[2 * b] - ax, dy = v[2 * b + 1] - ay;
    const len = dx * dx + dy * dy;
    const k = len ? clamp(((cx - ax) * dx + (cy - ay) * dy) / len, 0, 1) : 0;
    return Math.hypot(ax + k * dx - cx, ay + k * dy - cy);
  };
  const out = new Set<number>();
  for (let i = 0; i < t.length; i += 3) {
    const [a, b, c] = [t[i], t[i + 1], t[i + 2]];
    const hit = inDisc(a) || inDisc(b) || inDisc(c)
      || segDist(a, b) <= r || segDist(b, c) <= r || segDist(c, a) <= r
      || locateIn(v, [a, b, c], cx, cy) !== null;
    if (hit) { out.add(a); out.add(b); out.add(c); }
  }
  return [...out].sort((p, q) => p - q);
}

/** The bone blend (bone name -> weight) at a setup rig point on a meshed layer. */
export function blendAt(rig: RigData, mesh: MeshData, x: number, y: number): Record<string, number> | null {
  const hit = locateIn(mesh.vertices, mesh.triangles, x, y);
  if (!hit) return null;
  const out: Record<string, number> = {};
  for (let k = 0; k < 3; k++) {
    const list = mesh.weights[hit[k]], f = hit[k + 3];
    for (let j = 0; j < list.length; j += 2) {
      const name = rig.bones[list[j]].name;
      out[name] = (out[name] ?? 0) + list[j + 1] * f;
    }
  }
  const total = Object.values(out).reduce((a, b) => a + b, 0);
  for (const k of Object.keys(out)) { out[k] = +(out[k] / total).toFixed(4); if (out[k] < 0.005) delete out[k]; }
  const sum = Object.values(out).reduce((a, b) => a + b, 0);
  const top = Object.entries(out).sort((p, q) => q[1] - p[1])[0][0];
  out[top] = +(out[top] + 1 - sum).toFixed(4);
  return out;
}

// ---- locate --------------------------------------------------------------------------------

export interface LocateOptions {
  /** Only these layers (default: every visible layer with an image). */
  layers?: string[];
  /** Hints: keep only spots within `near` rig px of one of these points, best per point. */
  at?: [number, number][];
  near?: number;
  /** How many candidates to return without hints (default 6). */
  limit?: number;
}

/** Skin of any tone: warm or neutral (red at least green, blue not far above red), not too dark,
 *  not saturated. Hair, straps, guns and glowing props fail one of these. */
export function skinLike([r, g, b]: [number, number, number]): number {
  if (r < 90) return 0;
  const warm = r - g >= -4 && b - r <= 14;
  const sat = (Math.max(r, g, b) - Math.min(r, g, b)) / Math.max(r, 1);
  return warm ? clamp((0.62 - sat) / 0.2, 0, 1) : 0;
}

export function confidenceOf(spot: PixelSpot, rigNipple: number, rigAreola: number): number {
  const ratio = rigNipple / Math.max(rigAreola, 1e-6);
  // Studied rigs: nipple / areola 0.28..0.47, areolae round-ish (a profile one may be a band),
  // 10..35 R-G above their own skin, and sitting on skin. Props and accessories were long slivers
  // or saturated pink (85..130 above) on dark or transparent surroundings.
  const ratioScore = ratio >= 0.15 && ratio <= 0.7 ? 1 : ratio < 0.15 ? ratio / 0.15 : clamp((1 - ratio) / 0.3, 0, 1);
  const elongation = spot.ra / Math.max(spot.rb, 1e-6);
  const roundScore = clamp(((spot.edge > 0.2 ? 4 : 2.6) - elongation) / 1.2, 0, 1);
  const peakScore = spot.peak < 10 ? spot.peak / 10 : spot.peak <= 90 ? 1 : clamp((140 - spot.peak) / 50, 0, 1);
  const skinScore = skinLike(spot.surround) * clamp(spot.surroundOpaque / (spot.edge > 0.2 ? 0.35 : 0.7), 0, 1);
  const sizeScore = rigAreola >= 6 && rigAreola <= 120 ? 1 : 0.3;
  return +(0.35 * skinScore + 0.25 * roundScore + 0.15 * peakScore + 0.15 * ratioScore + 0.1 * sizeScore).toFixed(3);
}

export function locateNipples(rig: RigData, projectDir: string, options: LocateOptions = {}): NippleSpot[] {
  const wanted = options.layers ? new Set(options.layers) : null;
  if (wanted) for (const name of wanted) if (!rig.layers.some((l) => l.name === name)) throw new Error(`no layer "${name}"`);
  const found: NippleSpot[] = [];
  rig.layers.forEach((layer, drawOrder) => {
    if (wanted ? !wanted.has(layer.name) : layer.visible === false || (layer.color && layer.color[3] === 0)) return;
    let img: Image;
    try { img = PNG.sync.read(readFileSync(join(projectDir, layer.image))); } catch { return; }
    const scale = img.width / Math.max(layer.width, 1e-6);
    for (const s of findSpots(img, scale)) {
      const center = pixelToRig(layer, img, s.cx, s.cy);
      const areolaCenter = pixelToRig(layer, img, s.ax, s.ay);
      const rx = s.ra / scale, ry = s.rb / scale, nr = s.nippleR / scale;
      found.push({
        layer: layer.name, drawOrder, center: [+center[0].toFixed(1), +center[1].toFixed(1)], nippleRadius: +nr.toFixed(1),
        areola: { center: [+areolaCenter[0].toFixed(1), +areolaCenter[1].toFixed(1)], rx: +rx.toFixed(1), ry: +ry.toFixed(1), angle: +(s.angle * 180 / Math.PI).toFixed(1) },
        orientation: s.edge > 0.2 ? 'profile' : 'front',
        confidence: confidenceOf(s, nr, Math.sqrt(rx * ry)),
      });
    }
  });
  // The same spot painted in two stacked layers: keep the one drawn on top.
  found.sort((a, b) => b.drawOrder - a.drawOrder);
  const kept: NippleSpot[] = [];
  for (const s of found) {
    if (kept.some((k) => Math.hypot(k.center[0] - s.center[0], k.center[1] - s.center[1]) < Math.max(k.nippleRadius, s.nippleRadius) * 2 && k.confidence >= s.confidence * 0.8)) continue;
    kept.push(s);
  }
  if (options.at?.length) {
    // A hint is where the agent saw the nipple in a render: closeness counts as much as looks.
    const near = options.near ?? 40;
    return options.at.flatMap((p) => {
      const score = (s: NippleSpot) => s.confidence * (1 - 0.6 * Math.hypot(s.center[0] - p[0], s.center[1] - p[1]) / near);
      const ranked = found
        .filter((s) => Math.hypot(s.center[0] - p[0], s.center[1] - p[1]) <= near)
        .sort((a, b) => score(b) - score(a));
      return ranked.length ? [{ ...ranked[0], ...(ranked.length > 1 ? { alternatives: ranked.slice(1, 4).map(({ alternatives: _, ...s }) => s) } : {}) }] : [];
    });
  }
  return kept.sort((a, b) => b.confidence - a.confidence).slice(0, options.limit ?? 6);
}

// ---- plan ----------------------------------------------------------------------------------

export interface NippleTarget {
  layer: string;
  center: [number, number];
  nippleRadius: number;
  /** Areola radii (default 2.6x the nipple, the studied average). */
  areola?: { rx: number; ry: number; angle?: number };
}

export interface PlanOptions {
  /** Add a short spring bone per nipple for a small lag behind the breast (default false). */
  secondary?: boolean;
  /** Share of the nipple's weight the spring bone takes (default 0.6). */
  secondaryWeight?: number;
  /** Bone names: <prefix>_l / <prefix>_r (default "nipple"). */
  bonePrefix?: string;
}

export interface NipplePlan {
  ops: EditOp[];
  nipples: {
    layer: string; side: 'l' | 'r' | ''; center: [number, number]; blend: Record<string, number>; status: 'rigged' | 'left';
    ringVertices: number; areolaVertices: number; splitVertices: number; skipped: number; flattened: number[]; bone?: string;
  }[];
  notes: string[];
  warnings: string[];
}

const ring = (cx: number, cy: number, rx: number, ry: number, angleDeg: number, count: number): [number, number][] => {
  const a = angleDeg * Math.PI / 180, ca = Math.cos(a), sa = Math.sin(a);
  return Array.from({ length: count }, (_, k) => {
    const t = (2 * Math.PI * k) / count + Math.PI / count;
    const x = rx * Math.cos(t), y = ry * Math.sin(t);
    return [+(cx + x * ca - y * sa).toFixed(2), +(cy + x * sa + y * ca).toFixed(2)];
  });
};

/**
 * The ops that rebuild the mesh and weights at each nipple. `rig` must be the rig the ops will run
 * on (vertex indices in set-weights refer to its meshes plus the vertices these ops add).
 */
export function planNipples(host: PluginHost, rigPath: string, targets: NippleTarget[], options: PlanOptions = {}): NipplePlan {
  const abs = resolve(rigPath);
  if (!targets.length) throw new Error('no nipples to work on: locate them first or pass them');
  const rig = host.readRig(abs);
  const notes: string[] = [];
  const warnings: string[] = [];
  const prefix = options.bonePrefix ?? 'nipple';
  const share = clamp(options.secondaryWeight ?? 0.6, 0.1, 0.9);

  // Meshes are needed to place vertices; bake the ones that are still automatic.
  const bake: EditOp[] = [...new Set(targets.map((t) => t.layer))]
    .filter((name) => { const l = rig.layers.find((x) => x.name === name); if (!l) throw new Error(`no layer "${name}"`); return !l.mesh; })
    .map((layer) => ({ op: 'bake-mesh', layer }) as EditOp);
  let work = bake.length ? host.applyOps(abs, bake, { dryRun: true }).rig : rig;
  const ops: EditOp[] = [...bake];

  const midX = targets.length === 2 ? (targets[0].center[0] + targets[1].center[0]) / 2 : NaN;
  const config = readConfig(abs);
  const result: NipplePlan['nipples'] = [];
  for (const t of targets) {
    const opsBefore = ops.length;
    const layer = work.layers.find((l) => l.name === t.layer)!;
    const mesh = layer.mesh!;
    const blend = blendAt(work, mesh, t.center[0], t.center[1]);
    if (!blend) throw new Error(`the point ${t.center.join(',')} is outside the mesh of "${t.layer}"`);
    const nr = t.nippleRadius;
    const ar = t.areola ?? { rx: nr * 2.6, ry: nr * 2.6, angle: 0 };
    // A ring hugging the nipple base, a looser ring at the areola edge, and the centre. Vertex
    // counts grow with size; points that fall outside the mesh (a nipple on the silhouette) or on
    // top of an existing vertex are left out.
    const baseCount = clamp(Math.round((2 * Math.PI * nr) / 4), 6, 12);
    const outerCount = clamp(Math.round((2 * Math.PI * Math.sqrt(ar.rx * ar.ry)) / 10), 8, 16);
    const minGap = Math.max(1.5, nr * 0.25);
    const existing: [number, number][] = [];
    for (let k = 0; k < mesh.vertices.length; k += 2) existing.push([mesh.vertices[k], mesh.vertices[k + 1]]);
    const accept = (p: [number, number]) => {
      if (!locateIn(mesh.vertices, mesh.triangles, p[0], p[1])) return false;
      if (existing.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < minGap)) return false;
      existing.push(p);
      return true;
    };
    const candidates = {
      center: [t.center] as [number, number][],
      base: ring(t.center[0], t.center[1], nr * 1.1, nr * 1.1, 0, baseCount),
      outer: ring(t.center[0], t.center[1], ar.rx * 1.05, ar.ry * 1.05, ar.angle ?? 0, outerCount),
    };
    const center = candidates.center.filter(accept);
    const base = candidates.base.filter(accept);
    const outer = candidates.outer.filter(accept);
    const added = [...center, ...base, ...outer];
    const skipped = candidates.base.length + candidates.outer.length + 1 - added.length;
    if (added.length) ops.push({ op: 'add-vertices', layer: t.layer, at: added } as EditOp);
    work = host.applyOps(abs, ops, { dryRun: true }).rig;
    let after = work.layers.find((l) => l.name === t.layer)!.mesh!;

    // Every vertex of every triangle that touches the nipple gets the blend found at the centre,
    // so the nipple moves as one exact piece (an affine copy of itself: it may stretch with the
    // breast, never kink). add-vertices splits triangles without flipping edges, so on a coarse
    // mesh a triangle touching the nipple can still reach far out (to the breast's outline, on
    // one studied rig), and flattening that vertex would move the outline. So first cut every such
    // long edge close to the nipple, until all the vertices to flatten are near it.
    const nearLimit = nr * 2.2, cut = nr * 1.6;
    let split = 0;
    for (let round = 0; round < 10; round++) {
      const dist = (i: number) => Math.hypot(after.vertices[2 * i] - t.center[0], after.vertices[2 * i + 1] - t.center[1]);
      const touching = touchingVertices(after, t.center[0], t.center[1], nr);
      if (!touching.some((i) => dist(i) > nearLimit)) break;
      const points: [number, number][] = [];
      const tri = after.triangles;
      for (let k = 0; k < tri.length; k += 3) {
        const face = [tri[k], tri[k + 1], tri[k + 2]];
        if (!face.every((i) => touching.includes(i))) continue;
        if (!face.some((i) => dist(i) > nearLimit)) continue;
        for (let e = 0; e < 3; e++) {
          let a = face[e], b = face[(e + 1) % 3];
          if (dist(a) > dist(b)) [a, b] = [b, a];
          if (dist(b) <= nearLimit) {
            // A chord between two near vertices that dips into the nipple keeps this far triangle
            // touching it: add its midpoint, pushed out to the cut circle.
            const mx = (after.vertices[2 * a] + after.vertices[2 * b]) / 2 - t.center[0];
            const my = (after.vertices[2 * a + 1] + after.vertices[2 * b + 1]) / 2 - t.center[1];
            const m = Math.hypot(mx, my);
            if (m >= nr * 1.05 || m < 1e-6) continue;
            const p: [number, number] = [+(t.center[0] + mx / m * cut).toFixed(2), +(t.center[1] + my / m * cut).toFixed(2)];
            if (!locateIn(after.vertices, after.triangles, p[0], p[1])) continue;
            if ([...points, ...existing].some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < minGap * 0.5)) continue;
            points.push(p);
            continue;
          }
          const ax = after.vertices[2 * a], ay = after.vertices[2 * a + 1];
          const dx = after.vertices[2 * b] - ax, dy = after.vertices[2 * b + 1] - ay;
          // Where the edge leaves the cut circle, or its closest point to the centre if it starts outside.
          const fx = ax - t.center[0], fy = ay - t.center[1];
          const A = dx * dx + dy * dy, B = 2 * (fx * dx + fy * dy), C = fx * fx + fy * fy - cut * cut;
          const disc = B * B - 4 * A * C;
          let s = disc >= 0 && C <= 0 ? (-B + Math.sqrt(disc)) / (2 * A) : clamp(-B / (2 * A), 0, 1);
          s = clamp(s, 0.05, 0.95);
          // A cut on the mesh border can round to just outside it: pull it a little inward.
          const at = (q: number): [number, number] => [+(ax + q * dx).toFixed(2), +(ay + q * dy).toFixed(2)];
          let p = at(s);
          for (let tries = 0; tries < 4 && !locateIn(after.vertices, after.triangles, p[0], p[1]); tries++) {
            const cx = (after.vertices[2 * face[0]] + after.vertices[2 * face[1]] + after.vertices[2 * face[2]]) / 3;
            const cy = (after.vertices[2 * face[0] + 1] + after.vertices[2 * face[1] + 1] + after.vertices[2 * face[2] + 1]) / 3;
            p = [+(p[0] + (cx - p[0]) * 0.02 * (tries + 1)).toFixed(2), +(p[1] + (cy - p[1]) * 0.02 * (tries + 1)).toFixed(2)];
          }
          if (!locateIn(after.vertices, after.triangles, p[0], p[1])) continue;
          if (points.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < minGap)) continue;
          if (existing.some((q) => Math.hypot(q[0] - p[0], q[1] - p[1]) < minGap * 0.5)) continue;
          points.push(p);
        }
      }
      if (!points.length) break;
      for (const p of points) existing.push(p);
      ops.push({ op: 'add-vertices', layer: t.layer, at: points } as EditOp);
      work = host.applyOps(abs, ops, { dryRun: true }).rig;
      after = work.layers.find((l) => l.name === t.layer)!.mesh!;
      split += points.length;
    }
    // The outline is left alone unless it is the nipple itself (a nipple seen in profile): moving
    // outline vertices with the nipple shows as a notch in the silhouette (seen on a studied rig).
    const border = borderVertices(after);
    const distTo = (i: number) => Math.hypot(after.vertices[2 * i] - t.center[0], after.vertices[2 * i + 1] - t.center[1]);
    const touching = touchingVertices(after, t.center[0], t.center[1], nr);
    const keptOutline = touching.filter((i) => border.has(i) && distTo(i) > nr * 1.3);
    const flatten = touching.filter((i) => !keptOutline.includes(i));
    const far = flatten.filter((i) => distTo(i) > nearLimit).length;
    const side: 'l' | 'r' | '' = Number.isFinite(midX) ? (t.center[0] > midX ? 'l' : 'r') : '';
    // When the triangles over the nipple still reach the outline or far across the breast, making
    // it rigid would crack the texture in those long triangles or notch the outline (both seen on
    // a studied rig whose mesh is warped at setup, where edges cannot be flipped). Leave it as it
    // is and say why; the coarse triangles already move it nearly as one piece.
    if (keptOutline.length || far) {
      ops.length = opsBefore;
      work = opsBefore ? host.applyOps(abs, ops, { dryRun: true }).rig : rig;
      result.push({ layer: t.layer, side, center: t.center, blend, status: 'left', ringVertices: 0, areolaVertices: 0, splitVertices: 0, skipped, flattened: [] });
      notes.push(`${t.layer}: nipple at ${t.center.join(',')} left as it is: the mesh around it is too coarse (${keptOutline.length ? `${keptOutline.length} outline vertices` : ''}${keptOutline.length && far ? ' and ' : ''}${far ? `${far} vertices over ${nearLimit.toFixed(0)} px away` : ''} share its triangles: the nipple sits at the silhouette, or the mesh there is coarse and its edges cannot be flipped without changing the setup image). Measure it first; if it does smear, give the nipple its own small patch layer, or remesh the layer and run this again.`);
      continue;
    }
    let bone: string | undefined;
    let weights = blend;
    if (options.secondary) {
      const parent = Object.entries(blend).sort((a, b) => b[1] - a[1])[0][0];
      bone = side ? `${prefix}_${side}` : prefix;
      for (let i = 2; work.bones.some((b) => b.name === bone); i++) bone = `${side ? `${prefix}_${side}` : prefix}_${i}`;
      const tipLen = Math.max(4, nr * 2);
      ops.push({ op: 'add-bone', name: bone, parent, origin: t.center, tip: [t.center[0], t.center[1] + tipLen] } as EditOp);
      // A positional spring only: stiffer than a breast spring so the nipple trails by a few pixels
      // and settles fast, clamped so it never leaves its areola.
      ops.push({
        op: 'add-physics', name: `phys_${bone}`, bone, strength: 400, damping: 24, mix: 1,
        rotate: 0, translate: 1, limitTranslate: +Math.max(1, nr * 0.25).toFixed(2),
      } as EditOp);
      weights = Object.fromEntries([...Object.entries(blend).map(([k, v]) => [k, +(v * (1 - share)).toFixed(4)]), [bone, share]]);
      const current = work.layers.find((l) => l.name === t.layer)!.bones;
      ops.push({ op: 'set-layer', name: t.layer, bones: [...current, bone] } as EditOp);
    }
    if (flatten.length) ops.push({ op: 'set-weights', layer: t.layer, vertices: flatten.map((index) => ({ index, weights })) } as EditOp);
    work = host.applyOps(abs, ops, { dryRun: true }).rig;
    result.push({ layer: t.layer, side, center: t.center, blend, status: 'rigged', ringVertices: base.length + center.length, areolaVertices: outer.length, splitVertices: split, skipped, flattened: flatten, ...(bone ? { bone } : {}) });

    if (skipped > Math.max(2, (candidates.base.length + candidates.outer.length) / 3)) {
      notes.push(`${t.layer}: ${skipped} ring points fell outside the mesh or on existing vertices (expected on a nipple at the silhouette)`);
    }
    if (config.censor?.layers.some((c) => c.source === t.layer)) warnings.push(`"${t.layer}" has a censor copy with the old mesh; remove and add the censor again after this`);
    for (const companion of [`patch_${t.layer}`, `under_${t.layer}`]) {
      if (work.layers.some((l) => l.name === companion)) warnings.push(`"${companion}" keeps its own mesh; check it moves with "${t.layer}" around the nipple`);
    }
    if (Object.keys(blend).length > 3) notes.push(`${t.layer}: the nipple sits on ${Object.keys(blend).length} bones; it now moves as one piece, but check the breast still reads right`);
  }
  // A layer whose nipples were all left needs no stored mesh either.
  const touched = new Set(ops.filter((o) => o.op !== 'bake-mesh').map((o) => (o as { layer?: string }).layer));
  const kept = ops.filter((o) => o.op !== 'bake-mesh' || touched.has((o as { layer: string }).layer));
  return { ops: kept, nipples: result, notes, warnings };
}

export function projectDirOf(rigPath: string): string { return dirname(resolve(rigPath)); }
