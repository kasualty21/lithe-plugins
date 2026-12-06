/**
 * Pure helpers for the Spine 4.2 importer (see spine-mapping.ts for the coordinate contract).
 * Written from the public Spine JSON / atlas documentation only.
 */
import type { Curve, Mat2D } from '@lithe/core/types';
import { transformPoint } from '@lithe/core/skeleton';
import type { PixelImage } from '@lithe/core/interop/conversion';
import type { SpineAtlasRegion } from './spine-atlas';

/** One bone's contribution to a vertex: bind position in that bone's SPINE-local space, and its weight. */
export interface Influence {
  bone: number;
  x: number;
  y: number;
  weight: number;
}

/**
 * Decode a mesh's `vertices`. Weighted (documented rule: more vertex numbers than uv numbers):
 * per vertex `boneCount, then (boneIndex, bindX, bindY, weight) * boneCount`. Otherwise x,y pairs
 * local to the slot bone.
 */
export function decodeVertices(vertices: number[], uvNumbers: number, slotBone: number, where: string): Influence[][] {
  const count = uvNumbers / 2;
  if (!Number.isInteger(count)) throw new Error(`${where}: uvs has an odd length`);
  if (vertices.some((v) => typeof v !== 'number' || !Number.isFinite(v))) throw new Error(`${where}: vertices must be finite numbers`);
  const out: Influence[][] = [];
  if (vertices.length === uvNumbers) {
    for (let v = 0; v < count; v++) out.push([{ bone: slotBone, x: vertices[v * 2], y: vertices[v * 2 + 1], weight: 1 }]);
    return out;
  }
  if (vertices.length < uvNumbers) throw new Error(`${where}: vertices (${vertices.length} numbers) is shorter than uvs (${uvNumbers})`);
  let i = 0;
  for (let v = 0; v < count; v++) {
    const n = vertices[i++];
    if (!Number.isInteger(n) || n < 1) throw new Error(`${where}: weighted vertex ${v} has bone count ${n}`);
    const list: Influence[] = [];
    for (let k = 0; k < n; k++) {
      if (i + 4 > vertices.length) throw new Error(`${where}: weighted vertices end early at vertex ${v}`);
      list.push({ bone: vertices[i], x: vertices[i + 1], y: vertices[i + 2], weight: vertices[i + 3] });
      i += 4;
    }
    out.push(list);
  }
  if (i !== vertices.length) throw new Error(`${where}: weighted vertices have ${vertices.length - i} unused numbers`);
  return out;
}

/** Rig-space setup position of one vertex: weighted sum of each bone's setup world applied to its bind point (y flipped into L2D bone space). */
export function influencePosition(list: Influence[], world: (bone: number) => Mat2D): [number, number] {
  let x = 0, y = 0, total = 0;
  for (const inf of list) {
    const [px, py] = transformPoint(world(inf.bone), inf.x, -inf.y);
    x += inf.weight * px;
    y += inf.weight * py;
    total += inf.weight;
  }
  if (total > 0 && Math.abs(total - 1) > 1e-9) return [x / total, y / total];
  return [x, y];
}

/** L2D weights for a vertex: merge duplicate bones, drop < 1e-4, renormalise. */
export function l2dWeights(list: Influence[]): number[] {
  const merged = new Map<number, number>();
  for (const inf of list) merged.set(inf.bone, (merged.get(inf.bone) ?? 0) + Math.max(0, inf.weight));
  let entries = [...merged.entries()].filter(([, w]) => w >= 1e-4);
  if (entries.length === 0) {
    const best = [...merged.entries()].sort((a, b) => b[1] - a[1])[0] ?? [list[0].bone, 1];
    entries = [[best[0], 1]];
  }
  const sum = entries.reduce((s, [, w]) => s + w, 0);
  const out: number[] = [];
  for (const [b, w] of entries) out.push(b, w / sum);
  return out;
}

export interface RegionAttachmentGeometry {
  x: number;
  y: number;
  rotation: number;
  scaleX: number;
  scaleY: number;
  width: number;
  height: number;
}

/**
 * The 4-vertex quad of a region attachment in rig space. Corner order: top-left, top-right,
 * bottom-right, bottom-left of the image (so uvs are (0,0) (1,0) (1,1) (0,1)). The Spine local
 * rectangle is centred on (x, y), scaled, rotated counter-clockwise (y up), then y is negated into
 * L2D bone space and the bone's setup world is applied.
 */
export function regionQuad(g: RegionAttachmentGeometry, boneWorld: Mat2D): { vertices: number[]; uvs: number[]; triangles: number[] } {
  const hw = (g.width * g.scaleX) / 2;
  const hh = (g.height * g.scaleY) / 2;
  const r = (g.rotation * Math.PI) / 180;
  const cos = Math.cos(r), sin = Math.sin(r);
  const corners: [number, number][] = [[-hw, hh], [hw, hh], [hw, -hh], [-hw, -hh]];
  const vertices: number[] = [];
  for (const [cx, cy] of corners) {
    const lx = g.x + cx * cos - cy * sin;
    const ly = g.y + cx * sin + cy * cos;
    const [wx, wy] = transformPoint(boneWorld, lx, -ly);
    vertices.push(wx, wy);
  }
  return { vertices, uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3] };
}

/** A Spine curve as parsed from a key: linear, stepped, or 4 control values. */
export type SpineCurve = 'linear' | 'stepped' | [number, number, number, number];

/**
 * Parse a key's curve. Accepts `curve: "stepped"`, `curve: [cx1, cy1, cx2, cy2]` (8 numbers for a
 * two-value key such as translate: x's curve, then y's), or the split form
 * `curve: cx1, c2: cy1, c3: cx2, c4: cy2`. `component` 1 reads the second curve (`c5..c8`, or array
 * entries 4..7) when present, else reuses the first.
 */
export function parseCurve(key: Record<string, unknown>, component: 0 | 1 = 0): SpineCurve {
  const c = key.curve;
  if (c === 'stepped') return 'stepped';
  const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
  const fourAt = (arr: unknown[], at: number) => arr.length >= at + 4 && arr.slice(at, at + 4).every((x) => typeof x === 'number' && Number.isFinite(x));
  if (Array.isArray(c) && fourAt(c, 0)) {
    const at = component === 1 && fourAt(c, 4) ? 4 : 0;
    return [c[at], c[at + 1], c[at + 2], c[at + 3]];
  }
  if (typeof c === 'number' && Number.isFinite(c)) {
    if (component === 1 && typeof key.c5 === 'number') return [num(key.c5, 0), num(key.c6, 0), num(key.c7, 1), num(key.c8, 1)];
    return [c, num(key.c2, 0), num(key.c3, 1), num(key.c4, 1)];
  }
  return 'linear';
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

/**
 * Parse a colour field: a hex string ("rrggbbaa", "rrggbb", optional leading "#") or a number
 * (0xRRGGBBAA when `withAlpha`, else 0xRRGGBB). Returns [r, g, b, a] in 0..1 (a = 1 without alpha),
 * or null when the value is not a colour.
 */
export function parseColour(v: unknown, withAlpha: boolean): [number, number, number, number] | null {
  let n: number, hasA: boolean;
  if (typeof v === 'string') {
    const s = v.startsWith('#') ? v.slice(1) : v;
    if (!/^[0-9a-f]{6}([0-9a-f]{2})?$/i.test(s)) return null;
    hasA = s.length === 8;
    n = parseInt(s, 16);
  } else if (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 0xffffffff) {
    hasA = withAlpha;
    n = v;
  } else return null;
  const byte = (shift: number) => Math.round(((Math.floor(n / 2 ** shift) & 255) / 255) * 1e6) / 1e6;
  return hasA ? [byte(24), byte(16), byte(8), byte(0)] : [byte(16), byte(8), byte(0), 1];
}

/**
 * Curve of one channel of a multi-channel key (a colour key has 3 or 4). `curve: "stepped"` is shared;
 * the bezier split form is `curve, c2, c3, c4` for channel 0, `c5..c8` for channel 1, and so on;
 * `curve` may also be an array holding 4 numbers per channel. A channel whose control values are
 * missing reuses channel 0's.
 */
export function parseChannelCurve(key: Record<string, unknown>, channel: number): SpineCurve {
  const finite = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
  const c = key.curve;
  if (c === 'stepped') return 'stepped';
  if (Array.isArray(c)) {
    const at = (n: number): SpineCurve | null => (c.length >= n * 4 + 4 && c.slice(n * 4, n * 4 + 4).every(finite) ? (c.slice(n * 4, n * 4 + 4) as [number, number, number, number]) : null);
    return at(channel) ?? at(0) ?? 'linear';
  }
  if (!finite(c)) return 'linear';
  const at = (n: number): SpineCurve | null => {
    const g = (i: number) => (n * 4 + i === 0 ? key.curve : key[`c${n * 4 + i + 1}`]);
    return [0, 1, 2, 3].every((i) => finite(g(i))) ? [g(0) as number, g(1) as number, g(2) as number, g(3) as number] : null;
  };
  return at(channel) ?? at(0) ?? 'linear';
}

/**
 * Resolve a draw order key into a full slot order (back to front, slot indices). Each listed slot
 * moves by `offset` positions from its setup index (new index = setup index + offset); the unlisted
 * slots fill the remaining positions in setup order. Null when the offsets are out of range or two
 * slots would share a position.
 */
export function resolveDrawOrder(slotCount: number, offsets: { slot: number; offset: number }[]): number[] | null {
  const order = new Array<number>(slotCount).fill(-1);
  const moved = new Set<number>();
  for (const { slot, offset } of offsets) {
    const to = slot + Math.trunc(offset);
    if (moved.has(slot) || to < 0 || to >= slotCount || order[to] !== -1) return null;
    order[to] = slot;
    moved.add(slot);
  }
  let next = 0;
  for (let s = 0; s < slotCount; s++) {
    if (moved.has(s)) continue;
    while (order[next] !== -1) next++;
    order[next] = s;
  }
  return order;
}

/** One key of a single colour channel. `curve` leads from this key to the next, in absolute (time, value) form. */
export interface ChannelKey { t: number; v: number; curve: SpineCurve }

/** Value of a channel at time t: holds outside its keys; stepped holds the earlier key's value. */
export function evalChannel(keys: ChannelKey[], t: number): number {
  if (t <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (t >= last.t) return last.v;
  let i = 0;
  while (i + 2 < keys.length && keys[i + 1].t <= t) i++;
  const a = keys[i], b = keys[i + 1];
  if (a.curve === 'stepped' || b.v === a.v) return a.v;
  if (a.curve === 'linear') return a.v + ((b.v - a.v) * (t - a.t)) / (b.t - a.t);
  return evalAbsoluteBezier(a.curve, a.t, a.v, b.t, b.v, t);
}

export interface ColourKey { t: number; v: [number, number, number, number]; curve?: Curve }

const sameCurve = (a: Curve, b: Curve): boolean =>
  typeof a === 'string' || typeof b === 'string' ? a === b : a.every((x, i) => Math.abs(x - b[i]) < 1e-4);

/**
 * Merge up to four per-channel timelines (r, g, b, a; an undefined channel stays at `setup[c]`) into
 * L2D colour keys. L2D has ONE curve per colour key, so a segment keeps its curve only when every
 * channel that moves over it has the same normalised curve; otherwise the segment is sampled into
 * `subKeys` linear keys and `approximated` is set.
 */
export function mergeColourChannels(
  channels: (ChannelKey[] | undefined)[], setup: number[], subKeys = 6,
): { keys: ColourKey[]; approximated: boolean } {
  const eps = 1e-9;
  const times: number[] = [];
  for (const ch of channels) for (const k of ch ?? []) times.push(k.t);
  times.sort((a, b) => a - b);
  const union = times.filter((t, i) => i === 0 || t - times[i - 1] > eps);
  const valueAt = (c: number, t: number): number => {
    const ch = channels[c];
    return clamp01(ch && ch.length > 0 ? evalChannel(ch, t) : setup[c]);
  };
  const at = (t: number): [number, number, number, number] => [valueAt(0, t), valueAt(1, t), valueAt(2, t), valueAt(3, t)];
  const keys: ColourKey[] = [];
  let approximated = false;
  for (let i = 0; i < union.length; i++) {
    const ta = union[i];
    if (i === union.length - 1) { keys.push({ t: ta, v: at(ta) }); break; }
    const tb = union[i + 1];
    const kinds: (Curve | 'inexact')[] = [];
    channels.forEach((ch, c) => {
      if (!ch || ch.length < 2 || Math.abs(valueAt(c, tb) - valueAt(c, ta)) < 1e-9) return;
      const j = ch.findIndex((k, n) => n + 1 < ch.length && k.t <= ta + eps && ch[n + 1].t >= tb - eps);
      if (j < 0) return;
      const a = ch[j], b = ch[j + 1];
      if (Math.abs(a.t - ta) < eps && Math.abs(b.t - tb) < eps) kinds.push(convertCurve(a.curve, a.t, a.v, b.t, b.v));
      else kinds.push(a.curve === 'linear' || a.curve === 'stepped' ? a.curve : 'inexact');
    });
    let curve: Curve | undefined;
    if (kinds.length === 0) curve = 'linear';
    else if (!kinds.includes('inexact') && kinds.every((k) => sameCurve(k as Curve, kinds[0] as Curve))) curve = kinds[0] as Curve;
    if (curve !== undefined) {
      keys.push({ t: ta, v: at(ta), ...(curve === 'linear' ? {} : { curve }) });
    } else {
      approximated = true;
      for (let s = 0; s < subKeys; s++) { const t = ta + ((tb - ta) * s) / subKeys; keys.push({ t, v: at(t) }); }
    }
  }
  return { keys, approximated };
}

/**
 * Convert one segment's curve from absolute (time, value) control points to L2D's normalised
 * bezier. (t0,v0) and (t1,v1) are the segment's end keys in the SAME value space as the control
 * values (do the sign flips on key values afterwards: the normalisation is sign invariant).
 */
export function convertCurve(curve: SpineCurve, t0: number, v0: number, t1: number, v1: number): Curve {
  if (curve === 'stepped') return 'stepped';
  if (curve === 'linear') return 'linear';
  const dt = t1 - t0;
  if (!(dt > 0)) return 'linear';
  const dv = v1 - v0;
  const cx1 = clamp01((curve[0] - t0) / dt);
  const cx2 = clamp01((curve[2] - t0) / dt);
  if (Math.abs(dv) < 1e-12) return [cx1, 0, cx2, 1];
  // A nearly flat segment whose handles leave its value range normalises to huge numbers; its
  // bulge is a tiny fraction of a unit either way, so cap the handles.
  const y = (c: number) => { const v = (c - v0) / dv; return Number.isFinite(v) ? Math.max(-1000, Math.min(1000, v)) : 0; };
  return [cx1, y(curve[1]), cx2, y(curve[3])];
}

/** Deform curves are already normalised (time and value as 0..1 fractions of the segment): pass through, clamping x. */
export function convertNormalisedCurve(curve: SpineCurve): Curve {
  if (curve === 'stepped' || curve === 'linear') return curve;
  return [clamp01(curve[0]), curve[1], clamp01(curve[2]), curve[3]];
}

/** Evaluate an ABSOLUTE bezier (P0=(t0,v0), P1, P2, P3=(t1,v1)) at time t, by bisection on x. */
export function evalAbsoluteBezier(c: [number, number, number, number], t0: number, v0: number, t1: number, v1: number, t: number): number {
  const bez = (a: number, b: number, c2: number, d: number, s: number) => {
    const u = 1 - s;
    return u * u * u * a + 3 * u * u * s * b + 3 * u * s * s * c2 + s * s * s * d;
  };
  let lo = 0, hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (bez(t0, c[0], c[2], t1, mid) < t) lo = mid; else hi = mid;
  }
  return bez(v0, c[1], c[3], v1, (lo + hi) / 2);
}

/**
 * Per-vertex rig-space deform offsets from Spine's per-influence local offsets.
 * `flat` holds one (dx, dy) pair per influence in vertex order; the first `skipFloats` numbers are
 * implicitly 0 and numbers past the end are 0. Each influence's offset is Spine-bone-local; y is
 * negated into L2D bone space and the bone's setup world LINEAR part is applied, weighted.
 */
export function deformToRig(influences: Influence[][], flat: number[], skipFloats: number, world: (bone: number) => Mat2D): number[] {
  const out: number[] = [];
  let k = 0;
  for (const list of influences) {
    let ox = 0, oy = 0;
    for (const inf of list) {
      const dx = flat[k - skipFloats] ?? 0;
      const dy = flat[k + 1 - skipFloats] ?? 0;
      k += 2;
      const m = world(inf.bone);
      const lx = dx, ly = dy === 0 ? 0 : -dy;
      ox += inf.weight * (m[0] * lx + m[2] * ly);
      oy += inf.weight * (m[1] * lx + m[3] * ly);
    }
    out.push(ox === 0 ? 0 : ox, oy === 0 ? 0 : oy);
  }
  return out;
}

export type { PixelImage };

/**
 * Rebuild a region's ORIGINAL (untrimmed, unrotated) image from its atlas page.
 *  - bounds [x, y, w, h]: page position and the trimmed size BEFORE packing rotation (the page
 *    footprint is h x w when rotated 90 / 270, as in parseSpineAtlas).
 *  - rotation 90: stored turned 90 degrees counter-clockwise, so original (x, y) lives at page
 *    (px + y, py + w - 1 - x). 180 and 270 analogously.
 *  - offsets [left, bottom, originalWidth, originalHeight]: the trimmed image sits `left` from the
 *    left edge and `bottom` from the BOTTOM edge of the original.
 * `premultiplied` pages are converted to straight alpha.
 */
export function extractRegion(page: PixelImage, region: Pick<SpineAtlasRegion, 'bounds' | 'offsets' | 'rotation' | 'name'>, premultiplied: boolean): PixelImage {
  const [px, py, w, h] = region.bounds;
  const [left, bottom, ow, oh] = region.offsets;
  const rot = region.rotation;
  const fw = rot === 90 || rot === 270 ? h : w;
  const fh = rot === 90 || rot === 270 ? w : h;
  if (px < 0 || py < 0 || px + fw > page.width || py + fh > page.height) {
    throw new Error(`atlas region "${region.name}" lies outside its ${page.width}x${page.height} page image`);
  }
  const out = new Uint8Array(ow * oh * 4);
  const top = oh - bottom - h;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      let sx: number, sy: number;
      if (rot === 0) { sx = px + x; sy = py + y; }
      else if (rot === 90) { sx = px + y; sy = py + (w - 1 - x); }
      else if (rot === 180) { sx = px + (w - 1 - x); sy = py + (h - 1 - y); }
      else { sx = px + (h - 1 - y); sy = py + x; }
      const s = (sy * page.width + sx) * 4;
      const d = ((top + y) * ow + left + x) * 4;
      const a = page.data[s + 3];
      if (premultiplied && a > 0 && a < 255) {
        for (let c = 0; c < 3; c++) out[d + c] = Math.min(255, Math.round((page.data[s + c] * 255) / a));
      } else {
        for (let c = 0; c < 3; c++) out[d + c] = page.data[s + c];
      }
      out[d + 3] = a;
    }
  }
  return { width: ow, height: oh, data: out };
}
