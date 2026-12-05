/**
 * Pure helpers for the Spine exporter (see spine-mapping.ts). Written from the public Spine 4.2
 * format documentation only.
 */
import type { Curve, Keyframe, Mat2D, Track } from '@lithe/core/types';

/** Round without producing -0. */
export function round(n: number, dp: number): number {
  const f = 10 ** dp;
  const r = Math.round(n * f) / f;
  return r === 0 ? 0 : r;
}

// ---------------------------------------------------------------------------------------------
// Hull ordering
// ---------------------------------------------------------------------------------------------

export interface HullOrder {
  /** order[newIndex] = oldIndex. Hull vertices come first, in loop order. */
  order: number[];
  /** Number of hull vertices. */
  hull: number;
  /** How many separate boundary loops the mesh has (1 for a plain disc-like mesh). */
  loops: number;
  /** True when the largest loop touched the same vertex twice (pinch point); it was de-duplicated. */
  nonSimple: boolean;
}

/** Boundary loops of a triangle mesh (edges used by exactly one triangle), each as a vertex list. */
export function boundaryLoops(vertexCount: number, triangles: number[]): number[][] {
  const count = new Map<number, number>();
  const edges: [number, number][] = [];
  const key = (a: number, b: number) => (a < b ? a * vertexCount + b : b * vertexCount + a);
  for (let i = 0; i + 2 < triangles.length; i += 3) {
    for (let e = 0; e < 3; e++) {
      const a = triangles[i + e];
      const b = triangles[i + ((e + 1) % 3)];
      const k = key(a, b);
      const c = count.get(k) ?? 0;
      count.set(k, c + 1);
      if (c === 0) edges.push([a, b]);
    }
  }
  const boundary = edges.filter(([a, b]) => count.get(key(a, b)) === 1);
  const adj = new Map<number, number[]>();
  for (const [a, b] of boundary) {
    (adj.get(a) ?? adj.set(a, []).get(a)!).push(b);
    (adj.get(b) ?? adj.set(b, []).get(b)!).push(a);
  }
  const used = new Set<number>();
  const loops: number[][] = [];
  for (const [a0, b0] of boundary) {
    if (used.has(key(a0, b0))) continue;
    used.add(key(a0, b0));
    const loop = [a0];
    let cur = b0;
    while (cur !== a0) {
      loop.push(cur);
      const next = (adj.get(cur) ?? []).find((n) => !used.has(key(cur, n)));
      if (next === undefined) break;
      used.add(key(cur, next));
      cur = next;
    }
    loops.push(loop);
  }
  return loops;
}

/** Reorder so the largest boundary loop's vertices come first (Spine's `hull`). */
export function orderHull(vertexCount: number, triangles: number[]): HullOrder {
  const loops = boundaryLoops(vertexCount, triangles);
  let best: number[] = [];
  for (const l of loops) if (l.length > best.length) best = l;
  const seen = new Set<number>();
  const hullList: number[] = [];
  for (const v of best) {
    if (seen.has(v)) continue;
    seen.add(v);
    hullList.push(v);
  }
  const order = hullList.slice();
  for (let v = 0; v < vertexCount; v++) if (!seen.has(v)) order.push(v);
  return { order, hull: hullList.length, loops: loops.length, nonSimple: hullList.length !== best.length };
}

/** inverse[oldIndex] = newIndex */
export function invertOrder(order: number[]): number[] {
  const inv = new Array<number>(order.length);
  order.forEach((old, nu) => (inv[old] = nu));
  return inv;
}

// ---------------------------------------------------------------------------------------------
// Weighted vertices
// ---------------------------------------------------------------------------------------------

export interface Influence {
  bone: number;
  /** Bind position in the bone's LOCAL space, already in Spine convention (y negated). */
  x: number;
  y: number;
  weight: number;
}

/** Round weights to 4 dp and fix the largest so they sum to exactly 1. */
export function roundWeights(weights: number[]): number[] {
  const total = weights.reduce((s, w) => s + w, 0) || 1;
  const r = weights.map((w) => round(w / total, 4));
  const sum = r.reduce((s, w) => s + w, 0);
  if (r.length > 0 && Math.abs(sum - 1) > 1e-9) {
    let big = 0;
    for (let i = 1; i < r.length; i++) if (r[i] > r[big]) big = i;
    r[big] = round(r[big] + (1 - sum), 4);
  }
  return r;
}

/** Documented weighted layout: per vertex `boneCount, (boneIndex, bindX, bindY, weight) * boneCount`. */
export function encodeWeighted(perVertex: Influence[][]): number[] {
  const out: number[] = [];
  for (const list of perVertex) {
    out.push(list.length);
    for (const i of list) out.push(i.bone, round(i.x, 2), round(i.y, 2), i.weight);
  }
  return out;
}

/** Decode the weighted layout back into influences. */
export function decodeWeighted(vertices: number[]): Influence[][] {
  const out: Influence[][] = [];
  let i = 0;
  while (i < vertices.length) {
    const n = vertices[i++];
    const list: Influence[] = [];
    for (let k = 0; k < n; k++) {
      list.push({ bone: vertices[i], x: vertices[i + 1], y: vertices[i + 2], weight: vertices[i + 3] });
      i += 4;
    }
    out.push(list);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Matrices (same 6-tuple layout as the rest of the project; kept local so this file stays pure)
// ---------------------------------------------------------------------------------------------

export function trs(x: number, y: number, rotationDeg: number, sx: number, sy: number): Mat2D {
  const r = (rotationDeg * Math.PI) / 180;
  const c = Math.cos(r);
  const s = Math.sin(r);
  return [c * sx, s * sx, -s * sy, c * sy, x, y];
}

export function mul(m1: Mat2D, m2: Mat2D): Mat2D {
  return [
    m1[0] * m2[0] + m1[2] * m2[1],
    m1[1] * m2[0] + m1[3] * m2[1],
    m1[0] * m2[2] + m1[2] * m2[3],
    m1[1] * m2[2] + m1[3] * m2[3],
    m1[0] * m2[4] + m1[2] * m2[5] + m1[4],
    m1[1] * m2[4] + m1[3] * m2[5] + m1[5],
  ];
}

export interface SpineBoneLike {
  name: string;
  parent?: string;
  x?: number;
  y?: number;
  rotation?: number;
  scaleX?: number;
  scaleY?: number;
}

/** Setup-pose world matrices of exported Spine bones (y-up, counter-clockwise rotation). */
export function spineSetupWorld(bones: SpineBoneLike[]): Mat2D[] {
  const out: Mat2D[] = [];
  const idx = new Map<string, number>();
  bones.forEach((b, i) => {
    const local = trs(b.x ?? 0, b.y ?? 0, b.rotation ?? 0, b.scaleX ?? 1, b.scaleY ?? 1);
    out.push(b.parent === undefined ? local : mul(out[idx.get(b.parent)!], local));
    idx.set(b.name, i);
  });
  return out;
}

// ---------------------------------------------------------------------------------------------
// Rotation, key reduction
// ---------------------------------------------------------------------------------------------

export const wrap180 = (a: number): number => a - 360 * Math.round(a / 360);

/** Make consecutive angles differ by at most 180 degrees (the first is wrapped into [-180, 180]). */
export function unwrapAngles(values: number[]): number[] {
  const out: number[] = [];
  for (let i = 0; i < values.length; i++) out.push(i === 0 ? wrap180(values[0]) : out[i - 1] + wrap180(values[i] - out[i - 1]));
  return out;
}

/**
 * Indices of keys to keep so every dropped key lies within `tol` (per component) of the straight
 * line between the kept keys around it. First and last are always kept. `values[i]` is the
 * component list of key i.
 */
export function reduceKeys(times: number[], values: number[][], tol: number): number[] {
  const n = times.length;
  if (n <= 2) return times.map((_, i) => i);
  const keep = [0];
  let a = 0;
  const fits = (lo: number, hi: number): boolean => {
    const span = times[hi] - times[lo];
    for (let i = lo + 1; i < hi; i++) {
      const f = span > 0 ? (times[i] - times[lo]) / span : 0;
      for (let c = 0; c < values[i].length; c++) {
        const interp = values[lo][c] + (values[hi][c] - values[lo][c]) * f;
        if (Math.abs(interp - values[i][c]) > tol) return false;
      }
    }
    return true;
  };
  while (a < n - 1) {
    let best = a + 1;
    for (let c = a + 2; c < n; c++) {
      if (fits(a, c)) best = c;
      else break;
    }
    keep.push(best);
    a = best;
  }
  return keep;
}

// ---------------------------------------------------------------------------------------------
// Curves
// ---------------------------------------------------------------------------------------------

/** Eased fraction (0..1) for a normalised curve at normalised time u (0..1). */
export function easeFraction(curve: Curve | undefined, u: number): number {
  if (curve === undefined || curve === 'linear') return u;
  if (curve === 'stepped') return 0;
  const [x1, y1, x2, y2] = curve;
  const bx = (s: number) => 3 * (1 - s) * (1 - s) * s * x1 + 3 * (1 - s) * s * s * x2 + s * s * s;
  const by = (s: number) => 3 * (1 - s) * (1 - s) * s * y1 + 3 * (1 - s) * s * s * y2 + s * s * s;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (bx(mid) < u) lo = mid;
    else hi = mid;
  }
  return by((lo + hi) / 2);
}

/** Value of a keyframe list at time t (holds before the first and after the last key). */
export function evalKeys(keys: Keyframe[], t: number): number {
  if (keys.length === 0) return 0;
  if (t <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (t >= last.t) return last.v;
  let i = 0;
  while (i + 1 < keys.length && keys[i + 1].t <= t) i++;
  const a = keys[i];
  const b = keys[i + 1];
  const u = (t - a.t) / (b.t - a.t);
  return a.v + (b.v - a.v) * easeFraction(a.curve, u);
}

export const evalTrack = (track: Track, t: number): number => evalKeys(track.keys, t);

/**
 * Bezier control points in the 4.x form: absolute time and absolute value units
 * [cx1, cy1, cx2, cy2] between key (t0, v0) and key (t1, v1).
 */
export function bezierToAbsolute(c: [number, number, number, number], t0: number, v0: number, t1: number, v1: number): [number, number, number, number] {
  const dt = t1 - t0;
  const dv = v1 - v0;
  return [t0 + c[0] * dt, v0 + c[1] * dv, t0 + c[2] * dt, v0 + c[3] * dv];
}

/** Evaluate an absolute-form curve at time t between (t0, v0) and (t1, v1). */
export function evalAbsoluteCurve(c: number[], t0: number, v0: number, t1: number, v1: number, t: number): number {
  const bx = (s: number) => 3 * (1 - s) * (1 - s) * s * c[0] + 3 * (1 - s) * s * s * c[2] + s * s * s * t1 + (1 - s) ** 3 * t0;
  const by = (s: number) => 3 * (1 - s) * (1 - s) * s * c[1] + 3 * (1 - s) * s * s * c[3] + s * s * s * v1 + (1 - s) ** 3 * v0;
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (bx(mid) < t) lo = mid;
    else hi = mid;
  }
  return by((lo + hi) / 2);
}

/** Triangle winding sign in a coordinate system: > 0 counter-clockwise when y points up. */
export const signedArea2 = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number =>
  (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
