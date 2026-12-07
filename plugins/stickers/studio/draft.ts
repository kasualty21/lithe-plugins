// A sticker being placed on Studio's canvas: where it is, its size, turn, mirror and reshape, and
// the handle maths. Pure (no DOM), so it is unit-tested; the rig mapping is warp.ts's, the same the
// bake uses.

import { identityWarp, isIdentity, placeMatrix, unplaceMatrix, warpPoint, type Point, type Warp } from '../src/warp';

export interface Draft {
  /** The sticker's own size and anchor, in its pixels. */
  width: number;
  height: number;
  anchor: Point;
  /** Setup rig point the (bent) anchor lands on. */
  at: Point;
  scale: number;
  /** Degrees clockwise. */
  rotate: number;
  flip: boolean;
  warp?: Warp;
}

export const grid = (d: Draft): Warp => d.warp ?? identityWarp(d.width, d.height);

/** Where the anchor sits in the bent sticker. */
export const bentAnchor = (d: Draft): Point => (d.warp ? warpPoint(d.warp, d.width, d.height, d.anchor) : d.anchor);

/** Bent-sticker pixel → rig pixel. */
export const toRig = (d: Draft): ((p: Point) => Point) => placeMatrix(bentAnchor(d), d.at, d.scale, d.rotate, d.flip);

/** Rig pixel → bent-sticker pixel. */
export const toSticker = (d: Draft): ((p: Point) => Point) => unplaceMatrix(bentAnchor(d), d.at, d.scale, d.rotate, d.flip);

/** The grid's nodes in rig pixels, row by row. */
export const nodes = (d: Draft): Point[] => grid(d).points.map(toRig(d));

/** The outline (the grid's border, clockwise from the top left) in rig pixels. */
export function outline(d: Draft): Point[] {
  const { cols, rows } = grid(d);
  const n = nodes(d);
  const at = (r: number, c: number) => n[r * cols + c];
  const ring: Point[] = [];
  for (let c = 0; c < cols; c++) ring.push(at(0, c));
  for (let r = 1; r < rows; r++) ring.push(at(r, cols - 1));
  for (let c = cols - 2; c >= 0; c--) ring.push(at(rows - 1, c));
  for (let r = rows - 2; r > 0; r--) ring.push(at(r, 0));
  return ring;
}

/** The four corners in rig pixels: top left, top right, bottom right, bottom left. */
export function corners(d: Draft): Point[] {
  const { cols, rows } = grid(d);
  const n = nodes(d);
  return [n[0], n[cols - 1], n[rows * cols - 1], n[(rows - 1) * cols]];
}

const centreOf = (pts: Point[]): Point => [pts.reduce((s, p) => s + p[0], 0) / pts.length, pts.reduce((s, p) => s + p[1], 0) / pts.length];

/** The turn handle: off the middle of the top edge, `gap` rig pixels out. */
export function turnHandle(d: Draft, gap: number): Point {
  const { cols } = grid(d);
  const n = nodes(d);
  const top = cols % 2 ? n[(cols - 1) / 2] : centreOf([n[cols / 2 - 1], n[cols / 2]]);
  const c = centreOf(corners(d));
  const len = Math.hypot(top[0] - c[0], top[1] - c[1]) || 1;
  return [top[0] + (top[0] - c[0]) / len * gap, top[1] + (top[1] - c[1]) / len * gap];
}

export function inside(poly: Point[], p: Point): boolean {
  let hit = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const [xi, yi] = poly[i], [xj, yj] = poly[j];
    if ((yi > p[1]) !== (yj > p[1]) && p[0] < (xj - xi) * (p[1] - yi) / (yj - yi) + xi) hit = !hit;
  }
  return hit;
}

export const moveBy = (d: Draft, start: Point, now: Point, from: Point): Draft =>
  ({ ...d, at: [from[0] + now[0] - start[0], from[1] + now[1] - start[1]] });

/** Scale about the anchor by how far the pointer moved from it. */
export function scaleBy(d0: Draft, start: Point, now: Point): Draft {
  const r0 = Math.hypot(start[0] - d0.at[0], start[1] - d0.at[1]);
  const r1 = Math.hypot(now[0] - d0.at[0], now[1] - d0.at[1]);
  return { ...d0, scale: Math.max(0.02, d0.scale * (r0 > 1e-6 ? r1 / r0 : 1)) };
}

/** Turn about the anchor by the angle the pointer swept; `snap` rounds to 15°. */
export function rotateBy(d0: Draft, start: Point, now: Point, snap = false): Draft {
  const a0 = Math.atan2(start[1] - d0.at[1], start[0] - d0.at[0]);
  const a1 = Math.atan2(now[1] - d0.at[1], now[0] - d0.at[0]);
  let deg = d0.rotate + (a1 - a0) * 180 / Math.PI;
  if (snap) deg = Math.round(deg / 15) * 15;
  deg = ((deg + 180) % 360 + 360) % 360 - 180;
  return { ...d0, rotate: +deg.toFixed(2) };
}

/**
 * Move one grid node to a rig point. Moving a node can move the bent anchor; `at` follows so the
 * rest of the sticker stays where it is on screen.
 */
export function moveNode(d0: Draft, index: number, rigPoint: Point): Draft {
  const g = grid(d0);
  const points = g.points.map((p) => [...p] as Point);
  points[index] = toSticker(d0)(rigPoint);
  const warp = { cols: g.cols, rows: g.rows, points };
  const at = toRig(d0)(warpPoint(warp, d0.width, d0.height, d0.anchor));
  return { ...d0, warp, at };
}

/** Drop the reshape (the anchor stays put on screen). */
export const resetShape = (d: Draft): Draft => ({ ...d, warp: undefined });

/** The reshape to send, or none when the grid is even. */
export const warpToSend = (d: Draft): Warp | undefined => (d.warp && !isIdentity(d.warp, d.width, d.height) ? d.warp : undefined);
