// Capture stickers into the library, and place them on a rig: baked into a layer's texture (one
// paint batch, reviewed like any paint) or as a layer of their own that moves with the layer under
// it (toggled, tinted or animated on its own: tattoos, fluids, marks that come and go).

import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path';
import type { EditOp } from '@lithe/core/edit/types';
import { setupToTexel, type PaintOp, type PaintTarget } from '@lithe/core/paint';
import { proposeBatch, publicBatchView } from '@lithe/core/review';
import type { BlendMode, LayerData, MeshData, RigData } from '@lithe/core/types';
import { editContextFor } from '@lithe/cli/editContext';
import { runTexturePaint } from '@lithe/cli/paint';
import { loadProject, renderFrame } from '@lithe/cli/project';
import { Poser } from '@lithe/core/poser';
import { toStraightAlpha } from '@lithe/core/raster';
import { Skeleton, skinMesh } from '@lithe/core/skeleton';
import { loadReviewStore, saveReviewStore } from '@lithe/cli/reviewStore';
import type { PluginHost } from '@lithe/plugins/api';
import {
  alphaBounds, blank, crop, decodePng, drawOver, edgeColor, edgeDistance, ellipseMask, encodePng, featherEdge,
  keyBackdrop, matchTone, transform, type Img,
} from './image';
import { readSticker, saveSticker, type Sticker, type StickerMeta } from './library';
import { checkWarp, isIdentity, warpAreaScale, warpPixels, type Warp } from './warp';

type Rect = [number, number, number, number];
type Vec = [number, number];

// ---- capture ---------------------------------------------------------------------------------

export interface CaptureInput {
  /** A PNG, or a rig.json (then `rect` is in rig pixels: a render of that region, or `layer`'s own pixels). */
  from: string;
  /** Region to cut: [x, y, w, h] (PNG or rig pixels). Default: the ellipse's box, else the whole PNG. */
  rect?: Rect;
  /** Keep only this ellipse: [cx, cy, rx, ry, angle?] in the same pixels as `rect`. */
  ellipse?: number[];
  /** From a rig: cut from this layer's texture instead of a render (only its pixels, none from layers over it). */
  layer?: string;
  /** Take a flat white or black backdrop out (only what connects to the crop's border). */
  key?: 'white' | 'black';
  /** Soft edge, pixels (default 2 with an ellipse, else 0). */
  feather?: number;
  /** Anchor in source pixels (default: the ellipse centre, else the crop's centre). */
  anchor?: Vec;
  /** The surface colour around the feature, [r, g, b], when the cut is tighter than the feature's surroundings
   *  (a mask already in the PNG): placing matches this to the skin it lands on. Default: read from the cut. */
  edge?: [number, number, number];
  /** Nipple size in source pixels, kept for mesh rings: { nippleRadius, areola: { rx, ry, angle } }. */
  ring?: StickerMeta['ring'];
  tags?: string[];
  note?: string;
  id: string;
  replace?: boolean;
}

function readLayerTexture(rigPath: string, layer: LayerData): Img {
  return decodePng(readFileSync(resolve(dirname(rigPath), layer.image)));
}

export function captureSticker(host: PluginHost, library: string, input: CaptureInput): Sticker {
  const from = resolve(input.from);
  if (!existsSync(from)) throw new Error(`no file ${input.from}`);
  const e = input.ellipse;
  if (e && (e.length < 4 || e.slice(0, 4).some((n) => !Number.isFinite(n)) || e[2] <= 0 || e[3] <= 0)) throw new Error('ellipse must be cx,cy,rx,ry[,angle]');
  const pad = input.feather ?? 2;
  const rect: Rect | undefined = input.rect ?? (e ? (() => {
    const r = Math.max(e[2], e[3]) + 1;
    return [e[0] - r, e[1] - r, 2 * r, 2 * r] as Rect;
  })() : undefined);
  let img: Img;
  let origin: Vec = [0, 0];
  let source = basename(from);
  if (extname(from).toLowerCase() === '.json') {
    if (!rect) throw new Error('capture from a rig needs rect or ellipse (rig pixels)');
    const rig = host.readRig(from);
    if (input.layer) {
      const layer = rig.layers.find((l) => l.name === input.layer) ?? (() => { throw new Error(`no layer "${input.layer}"`); })();
      const tex = readLayerTexture(from, layer);
      const sx = tex.width / layer.width, sy = tex.height / layer.height;
      img = crop(tex, [(rect[0] - layer.x) * sx, (rect[1] - layer.y) * sy, rect[2] * sx, rect[3] * sy]);
      if (Math.abs(sx - 1) > 1e-6 || Math.abs(sy - 1) > 1e-6) img = transform(img, [0, 0], { scale: 1 / sx }).img;
      source = `${basename(dirname(from))}:${layer.name}`;
    } else {
      // What the canvas shows there at setup pose (every layer, as drawn).
      const crop = [Math.floor(rect[0]), Math.floor(rect[1]), Math.ceil(rect[0] + rect[2]) - Math.floor(rect[0]), Math.ceil(rect[1] + rect[3]) - Math.floor(rect[1])] as Rect;
      const surface = renderFrame(loadProject(from), { crop, scale: 1, noPhysics: true });
      img = { width: surface.width, height: surface.height, data: toStraightAlpha(surface) };
      source = `${basename(dirname(from))} render`;
    }
    origin = [Math.floor(rect[0]), Math.floor(rect[1])];
  } else {
    const whole = decodePng(readFileSync(from));
    img = rect ? crop(whole, rect) : whole;
    if (rect) origin = [Math.floor(rect[0]), Math.floor(rect[1])];
  }
  if (input.key) keyBackdrop(img, input.key === 'white' ? [255, 255, 255] : [0, 0, 0]);
  // The surface colour around the feature: the outer ring of the ellipse, read before the soft
  // edge fades it (inside a feathered rim the feature's own colour already shows).
  const ring = e ? ringColor(img, e[0] - origin[0], e[1] - origin[1], e[2], e[3], e[4] ?? 0) : undefined;
  if (e) ellipseMask(img, e[0] - origin[0], e[1] - origin[1], e[2], e[3], e[4] ?? 0, pad);
  else if (input.feather) featherEdge(img, input.feather);
  // Trim to what is left, keeping the anchor in place.
  const bounds = alphaBounds(img) ?? (() => { throw new Error('nothing left to keep: check the rect, ellipse and key'); })();
  const anchorSrc: Vec = input.anchor ?? (e ? [e[0], e[1]] : rect ? [rect[0] + rect[2] / 2, rect[1] + rect[3] / 2] : [img.width / 2, img.height / 2]);
  const trimmed = crop(img, bounds);
  const anchor: Vec = [+(anchorSrc[0] - origin[0] - bounds[0]).toFixed(2), +(anchorSrc[1] - origin[1] - bounds[1]).toFixed(2)];
  const meta: StickerMeta = {
    anchor, source, edge: input.edge ?? ring ?? edgeColor(trimmed),
    ...(input.tags?.length ? { tags: input.tags } : {}),
    ...(input.note ? { note: input.note } : {}),
    ...(input.ring ? { ring: input.ring } : {}),
  };
  return saveSticker(library, input.id, trimmed, meta, input.replace);
}

/** Median colour of the opaque pixels between 85% and 100% of an ellipse's radius. */
function ringColor(img: Img, cx: number, cy: number, rx: number, ry: number, angle: number): [number, number, number] | undefined {
  const c = Math.cos(-angle * Math.PI / 180), s = Math.sin(-angle * Math.PI / 180);
  const rgb: [number[], number[], number[]] = [[], [], []];
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    const dx = x + 0.5 - cx, dy = y + 0.5 - cy;
    const r = Math.hypot((dx * c - dy * s) / rx, (dx * s + dy * c) / ry);
    const o = (y * img.width + x) * 4;
    if (r < 0.85 || r > 1 || img.data[o + 3] < 230) continue;
    for (let k = 0; k < 3; k++) rgb[k].push(img.data[o + k]);
  }
  return rgb[0].length >= 12 ? rgb.map(median) as [number, number, number] : undefined;
}

// ---- place -----------------------------------------------------------------------------------

export interface Placement {
  sticker: string;
  /** The layer it lands on (baked into its texture, or the layer a sticker layer follows). */
  layer: string;
  /** Setup rig point the sticker's anchor lands on. */
  at: Vec;
  scale?: number;
  /** Degrees clockwise. */
  rotate?: number;
  /** Mirror left-right. */
  flip?: boolean;
  /**
   * Reshape: control points over the sticker's own box, in its own pixels before scale, turn and
   * mirror (see warp.ts). `at` is where the bent anchor lands.
   */
  warp?: Warp;
  opacity?: number;
  /** Extra soft edge, pixels (after scaling). */
  feather?: number;
  /** 0..1: shift the sticker's colours toward the surface it lands on (needs the sticker's edge colour). Default 0.7. */
  tone?: number;
  /** Baked only: stay inside the layer's opaque pixels (default true). False lets it reach past the outline. */
  clip?: boolean;
}

export interface PlaceOptions {
  mode?: 'bake' | 'layer';
  /** Queue for Studio review instead of applying. */
  propose?: boolean;
  dryRun?: boolean;
  title?: string;
  /** Layer mode: the new layer's name (default sticker_<name>). */
  name?: string;
  blend?: BlendMode;
  /** Layer mode: start hidden (shown by a clip, parameter or the game). */
  hidden?: boolean;
  /** Bake: a before/after preview PNG in the result. */
  preview?: boolean;
}

export interface RingTarget { layer: string; center: Vec; nippleRadius: number; areola?: { rx: number; ry: number; angle: number } }

export interface PlaceResult {
  mode: 'bake' | 'layer';
  /** The PNG written into the project (the paint source, or the new layer's image). */
  file: string;
  rect: Rect;
  ops: unknown[];
  batch?: ReturnType<typeof publicBatchView>;
  applied: boolean;
  backupId?: string;
  changedPixels?: number;
  warnings: string[];
  /** Nipple stickers: where the mesh rings go (adult-scenes nipples plan --targets). */
  rings: RingTarget[];
  preview?: Buffer;
  layerName?: string;
}

interface Prepared { p: Placement; sticker: Sticker; img: Img; rect: Rect; /** Area change at the anchor from the reshape. */ bend: number }

function hostTarget(rigPath: string, layer: LayerData): PaintTarget {
  const tex = readLayerTexture(rigPath, layer);
  return { x: layer.x, y: layer.y, width: layer.width, height: layer.height, image: tex, mesh: layer.mesh };
}

const median = (values: number[]) => { const s = [...values].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]; };

/** The surface colour around where a prepared sticker lands, from the host texture just outside its edge. */
function surfaceColor(target: PaintTarget, img: Img, rect: Rect): [number, number, number] | undefined {
  const inside = edgeDistance(img, 24);
  const near = new Uint8Array(img.width * img.height);
  // Transparent pixels within 3 px of the sticker: grow the opaque shape.
  for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
    if (!inside[y * img.width + x]) continue;
    for (let dy = -3; dy <= 3; dy++) for (let dx = -3; dx <= 3; dx++) {
      const nx = x + dx, ny = y + dy;
      if (nx >= 0 && ny >= 0 && nx < img.width && ny < img.height && !inside[ny * img.width + nx]) near[ny * img.width + nx] = 1;
    }
  }
  const sample = (useNear: boolean) => {
    const rgb: [number[], number[], number[]] = [[], [], []];
    for (let p = 0; p < img.width * img.height; p++) {
      if (useNear ? !near[p] : !inside[p]) continue;
      const t = setupToTexel(target, rect[0] + (p % img.width) + 0.5, rect[1] + Math.floor(p / img.width) + 0.5);
      if (!t) continue;
      const o = (t[1] * target.image.width + t[0]) * 4;
      if (target.image.data[o + 3] < 200) continue;
      for (let k = 0; k < 3; k++) rgb[k].push(target.image.data[o + k]);
    }
    return rgb[0].length >= 12 ? rgb.map(median) as [number, number, number] : undefined;
  };
  return sample(true) ?? sample(false);
}

function prepare(rig: RigData, rigPath: string, library: string, p: Placement, warnings: string[], targets: Map<string, PaintTarget>): Prepared {
  const layer = rig.layers.find((l) => l.name === p.layer);
  if (!layer) throw new Error(`no layer "${p.layer}"`);
  if (!Array.isArray(p.at) || p.at.length !== 2 || p.at.some((n) => !Number.isFinite(n))) throw new Error('at must be [x, y] in rig pixels');
  const { sticker, img: raw } = readSticker(library, p.sticker);
  const anchor = sticker.meta.anchor ?? [raw.width / 2, raw.height / 2];
  let base = raw, baseAnchor = anchor as [number, number], bend = 1;
  if (p.warp) {
    checkWarp(p.warp);
    if (!isIdentity(p.warp, raw.width, raw.height)) {
      const bent = warpPixels(raw, baseAnchor, p.warp, blank);
      base = bent.img as Img; baseAnchor = bent.anchor; bend = warpAreaScale(p.warp, raw.width, raw.height, anchor as [number, number]);
    }
  }
  const moved = transform(base, baseAnchor, { scale: p.scale, rotate: p.rotate, flip: p.flip });
  const img = moved.img;
  if (p.feather) featherEdge(img, p.feather);
  const rect: Rect = [Math.round(p.at[0] - moved.anchor[0]), Math.round(p.at[1] - moved.anchor[1]), img.width, img.height];
  const target = targets.get(layer.name) ?? hostTarget(rigPath, layer);
  targets.set(layer.name, target);
  const tone = p.tone ?? 0.7;
  if (tone > 0) {
    const to = surfaceColor(target, img, rect);
    if (!sticker.meta.edge) warnings.push(`${sticker.id}: no edge colour recorded, so its colours are not matched (capture it again to record one)`);
    else if (!to) warnings.push(`${sticker.id}: too little of ${layer.name} around it to match colours`);
    else matchTone(img, sticker.meta.edge, to, tone);
  }
  return { p, sticker, img, rect, bend };
}

function ringOf(prep: Prepared): RingTarget | undefined {
  const ring = prep.sticker.meta.ring;
  if (!ring) return undefined;
  const s = (prep.p.scale ?? 1) * Math.sqrt(prep.bend);
  return {
    layer: prep.p.layer, center: [...prep.p.at] as Vec, nippleRadius: +(ring.nippleRadius * s).toFixed(2),
    ...(ring.areola ? { areola: { rx: +(ring.areola.rx * s).toFixed(2), ry: +(ring.areola.ry * s).toFixed(2),
      angle: +(((ring.areola.angle ?? 0) * (prep.p.flip ? -1 : 1)) + (prep.p.rotate ?? 0)).toFixed(2) } } : {}),
  };
}

/** A file name in the project's stickers/ folder that is not taken yet. */
function projectFile(rigPath: string, stem: string): { abs: string; rel: string } {
  const dir = join(dirname(resolve(rigPath)), 'stickers');
  mkdirSync(dir, { recursive: true });
  const clean = stem.replace(/[^\w-]+/g, '_').replace(/^_+|_+$/g, '') || 'sticker';
  for (let n = 1; ; n++) {
    const name = n === 1 ? `${clean}.png` : `${clean}_${n}.png`;
    const abs = join(dir, name);
    if (!existsSync(abs)) return { abs, rel: relative(dirname(resolve(rigPath)), abs).split(sep).join('/') };
  }
}

/**
 * What one placement puts on the canvas, before it is merged: the sticker after reshape, size, turn,
 * mirror, feather and tone, with (baked, clipped) the parts over the layer's transparent pixels
 * taken out. `rect` is where it lands in rig pixels.
 */
export function previewPlacement(host: PluginHost, rigPath: string, library: string, p: Placement, mode: 'bake' | 'layer' = 'bake'): { img: Img; rect: Rect; warnings: string[] } {
  const abs = resolve(rigPath);
  const warnings: string[] = [];
  const targets = new Map<string, PaintTarget>();
  const q = prepare(host.readRig(abs), abs, library, p, warnings, targets);
  if (mode === 'bake' && (p.clip ?? true)) {
    const target = targets.get(p.layer)!;
    for (let i = 0; i < q.img.width * q.img.height; i++) {
      if (!q.img.data[4 * i + 3]) continue;
      const t = setupToTexel(target, q.rect[0] + (i % q.img.width) + 0.5, q.rect[1] + Math.floor(i / q.img.width) + 0.5);
      const a = t ? target.image.data[(t[1] * target.image.width + t[0]) * 4 + 3] : 0;
      q.img.data[4 * i + 3] = Math.round(q.img.data[4 * i + 3] * a / 255);
    }
  }
  if (p.opacity !== undefined && p.opacity < 1) for (let i = 3; i < q.img.data.length; i += 4) q.img.data[i] = Math.round(q.img.data[i] * Math.max(0, p.opacity));
  return { img: q.img, rect: q.rect, warnings };
}

/** Bake one or more stickers into layer textures, as one paint batch from one source image. */
export function bakeStickers(host: PluginHost, rigPath: string, library: string, placements: Placement[], options: PlaceOptions = {}): PlaceResult {
  if (!placements.length) throw new Error('nothing to place');
  const abs = resolve(rigPath);
  const rig = host.readRig(abs);
  const warnings: string[] = [];
  const targets = new Map<string, PaintTarget>();
  const prepared = placements.map((p) => prepare(rig, abs, library, p, warnings, targets));
  // One source image covering every placement (a batch has one paint source).
  const x0 = Math.min(...prepared.map((q) => q.rect[0])), y0 = Math.min(...prepared.map((q) => q.rect[1]));
  const x1 = Math.max(...prepared.map((q) => q.rect[0] + q.rect[2])), y1 = Math.max(...prepared.map((q) => q.rect[1] + q.rect[3]));
  const rect: Rect = [x0, y0, x1 - x0, y1 - y0];
  const source = blank(rect[2], rect[3]);
  for (const q of prepared) drawOver(source, q.img, q.rect[0] - x0, q.rect[1] - y0);
  const ops = prepared.map((q): PaintOp => {
    const centre: Vec = [q.rect[0] + q.rect[2] / 2, q.rect[1] + q.rect[3] / 2];
    // Sticker pixels that land where the layer has no texture are lost: say so.
    const target = targets.get(q.p.layer)!;
    let opaque = 0, lost = 0, bare = 0;
    for (let p = 0; p < q.img.width * q.img.height; p++) {
      if (q.img.data[4 * p + 3] < 64) continue;
      opaque++;
      const t = setupToTexel(target, q.rect[0] + (p % q.img.width) + 0.5, q.rect[1] + Math.floor(p / q.img.width) + 0.5);
      if (!t) lost++;
      else if (target.image.data[(t[1] * target.image.width + t[0]) * 4 + 3] < 64) bare++;
    }
    const clip = q.p.clip ?? true;
    if (lost > opaque * 0.02) warnings.push(`${Math.round(100 * lost / opaque)}% of ${q.sticker.id} falls outside ${q.p.layer}'s texture and will not show: widen the layer (pad its image and set-layer) or place it as a layer`);
    if (clip && bare > opaque * 0.1) warnings.push(`${Math.round(100 * bare / opaque)}% of ${q.sticker.id} is over transparent parts of ${q.p.layer} and is clipped away (clip: false keeps it)`);
    return {
      op: 'clone', layer: q.p.layer, srcLayer: '__source__', srcPoint: centre, dstPoints: [centre],
      radius: +(Math.hypot(q.rect[2], q.rect[3]) / 2 + 1).toFixed(2), hardness: 1, opacity: q.p.opacity ?? 1, alphaLock: clip,
      // Only this sticker's own box: the brush circle around it could reach a neighbour in the shared source.
      selection: { polygon: [[q.rect[0], q.rect[1]], [q.rect[0] + q.rect[2], q.rect[1]], [q.rect[0] + q.rect[2], q.rect[1] + q.rect[3]], [q.rect[0], q.rect[1] + q.rect[3]]] },
    };
  });
  const rings = prepared.map(ringOf).filter((r): r is RingTarget => !!r);
  const title = options.title ?? `Sticker${prepared.length > 1 ? 's' : ''} ${[...new Set(prepared.map((q) => q.sticker.id))].join(', ')} on ${[...new Set(prepared.map((q) => q.p.layer))].join(', ')}`;
  if (options.dryRun) {
    const tmp = join(dirname(abs), 'stickers', `.preview_${process.pid}_${Date.now()}.png`);
    mkdirSync(dirname(tmp), { recursive: true });
    writeFileSync(tmp, encodePng(source));
    let run: ReturnType<typeof runTexturePaint>;
    try { run = runTexturePaint(abs, ops, { sourcePath: tmp, sourceRect: rect, dryRun: true, preview: options.preview }); }
    finally { rmSync(tmp, { force: true }); }
    return { mode: 'bake', file: tmp, rect, ops, applied: false, changedPixels: run.changedPixels, warnings, rings, preview: run.preview };
  }
  const file = projectFile(abs, `${basename(prepared[0].sticker.id)}_${prepared[0].p.layer}`);
  writeFileSync(file.abs, encodePng(source));
  if (options.propose) {
    const run = runTexturePaint(abs, ops, { sourcePath: file.abs, sourceRect: rect, dryRun: true, preview: options.preview });
    const queued = proposeBatch(loadReviewStore(abs), rig, { title, paintOps: ops, paintSourcePath: file.rel, paintSourceRect: rect, author: 'stickers' });
    saveReviewStore(abs, queued.store);
    return { mode: 'bake', file: file.rel, rect, ops, batch: publicBatchView(queued.batch), applied: false, changedPixels: run.changedPixels, warnings, rings, preview: run.preview };
  }
  const run = runTexturePaint(abs, ops, { sourcePath: file.abs, sourceRect: rect, preview: options.preview });
  return { mode: 'bake', file: file.rel, rect, ops, applied: true, backupId: run.backupId, changedPixels: run.changedPixels, warnings, rings, preview: run.preview };
}

// ---- layer mode ------------------------------------------------------------------------------

function locate(points: readonly number[], tris: readonly number[], x: number, y: number): [number, number, number, number, number, number] | null {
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

/** The host's bone blend at a setup point (inside its mesh, else at its nearest vertex), weights summing to 1. */
export function blendAt(rig: RigData, mesh: MeshData, x: number, y: number): Record<string, number> {
  const hit = locate(mesh.vertices, mesh.triangles, x, y);
  const parts: [number, number][] = hit ? [[hit[0], hit[3]], [hit[1], hit[4]], [hit[2], hit[5]]] : (() => {
    let best = 0, dist = Infinity;
    for (let i = 0; i < mesh.vertices.length / 2; i++) {
      const d = Math.hypot(mesh.vertices[2 * i] - x, mesh.vertices[2 * i + 1] - y);
      if (d < dist) { dist = d; best = i; }
    }
    return [[best, 1]] as [number, number][];
  })();
  const out: Record<string, number> = {};
  for (const [v, f] of parts) {
    const list = mesh.weights[v];
    for (let j = 0; j < list.length; j += 2) {
      const name = rig.bones[list[j]].name;
      out[name] = (out[name] ?? 0) + list[j + 1] * f;
    }
  }
  const total = Object.values(out).reduce((a, b) => a + b, 0) || 1;
  for (const k of Object.keys(out)) { out[k] = +(out[k] / total).toFixed(4); if (out[k] < 0.005) delete out[k]; }
  const entries = Object.entries(out).sort((p, q) => q[1] - p[1]);
  const sum = entries.reduce((a, [, w]) => a + w, 0);
  out[entries[0][0]] = +(entries[0][1] + 1 - sum).toFixed(4);
  return out;
}

/** Place one sticker as a new layer drawn above its host, meshed and weighted to move as the host does there. */
export function stickerLayer(host: PluginHost, rigPath: string, library: string, p: Placement, options: PlaceOptions = {}): PlaceResult {
  const abs = resolve(rigPath);
  const rig = host.readRig(abs);
  const warnings: string[] = [];
  const prep = prepare(rig, abs, library, p, warnings, new Map());
  const bounds = alphaBounds(prep.img) ?? (() => { throw new Error('the sticker is empty'); })();
  const img = crop(prep.img, bounds);
  const rect: Rect = [prep.rect[0] + bounds[0], prep.rect[1] + bounds[1], bounds[2], bounds[3]];
  const hostLayer = rig.layers.find((l) => l.name === p.layer)!;
  const taken = new Set(rig.layers.map((l) => l.name));
  let name = options.name ?? `sticker_${basename(prep.sticker.id)}`.replace(/[^\w-]+/g, '_');
  if (options.name && taken.has(name)) throw new Error(`layer "${name}" exists`);
  for (let n = 2; taken.has(name); n++) name = `${options.name ?? `sticker_${basename(prep.sticker.id)}`.replace(/[^\w-]+/g, '_')}_${n}`;
  if (rig.animations.some((a) => a.deforms?.some((d) => d.layer === p.layer))) {
    warnings.push(`${p.layer} has deform keys in some clips; the sticker layer moves with its bones only, not with those keys`);
  }
  const file = options.dryRun ? { abs: join(dirname(abs), 'stickers', '.preview_layer.png'), rel: 'stickers/.preview_layer.png' } : projectFile(abs, name);
  mkdirSync(dirname(file.abs), { recursive: true });
  writeFileSync(file.abs, encodePng(img));
  const add: EditOp[] = [
    { op: 'add-layer', name, image: file.rel, x: rect[0], y: rect[1], width: rect[2], height: rect[3], bones: [...hostLayer.bones], above: p.layer,
      ...(options.blend && options.blend !== 'normal' ? { blend: options.blend } : {}), ...(options.hidden ? { visible: false } : {}),
      ...(p.opacity !== undefined && p.opacity < 1 ? { color: [1, 1, 1, p.opacity] } : {}) } as EditOp,
    { op: 'bake-mesh', layer: name } as EditOp,
  ];
  // The host's mesh (baked here only to read its weights) and the sticker's, to copy weights across.
  const hostMesh = hostLayer.mesh ?? host.applyOps(abs, [{ op: 'bake-mesh', layer: p.layer } as EditOp], { dryRun: true }).rig.layers.find((l) => l.name === p.layer)!.mesh!;
  const work = host.applyOps(abs, add, { dryRun: true }).rig;
  const mesh = work.layers.find((l) => l.name === name)!.mesh!;
  const vertices = Array.from({ length: mesh.vertices.length / 2 }, (_, index) => ({ index, weights: blendAt(rig, hostMesh, mesh.vertices[2 * index], mesh.vertices[2 * index + 1]) }));
  const bones = new Set(vertices.flatMap((v) => Object.keys(v.weights)));
  const missing = [...bones].filter((b) => !hostLayer.bones.includes(b));
  if (missing.length) (add[0] as { bones: string[] }).bones.push(...missing);
  const ops: EditOp[] = [...add, { op: 'set-weights', layer: name, vertices } as EditOp];
  const rings = [ringOf(prep)].filter((r): r is RingTarget => !!r).map((r) => ({ ...r, layer: name }));
  const title = options.title ?? `Sticker layer ${name} (${prep.sticker.id}) over ${p.layer}`;
  if (options.dryRun) {
    try { host.applyOps(abs, ops, { dryRun: true }); } finally { rmSync(file.abs, { force: true }); }
    return { mode: 'layer', file: file.rel, rect, ops, applied: false, warnings, rings, layerName: name };
  }
  if (options.propose) {
    const queued = proposeBatch(loadReviewStore(abs), rig, { title, ops, author: 'stickers' }, undefined, editContextFor(abs));
    saveReviewStore(abs, queued.store);
    return { mode: 'layer', file: file.rel, rect, ops, batch: publicBatchView(queued.batch), applied: false, warnings, rings, layerName: name };
  }
  const applied = host.applyOps(abs, ops);
  // Only what concerns the new layer; the rest of the rig's warnings were there before.
  warnings.push(...applied.warnings.filter((w) => w.includes(`"${name}"`)));
  return { mode: 'layer', file: file.rel, rect, ops, applied: true, backupId: applied.backupId, warnings, rings, layerName: name };
}

export function placeStickers(host: PluginHost, rigPath: string, library: string, placements: Placement[], options: PlaceOptions = {}): PlaceResult[] {
  if ((options.mode ?? 'bake') === 'bake') return [bakeStickers(host, rigPath, library, placements, options)];
  if (options.name && placements.length > 1) throw new Error('name is for one sticker layer; place them one at a time or leave name out');
  return placements.map((p) => stickerLayer(host, rigPath, library, p, options));
}

// ---- notes ---------------------------------------------------------------------------------

/**
 * A Studio note records where it was clicked in the pose on screen (its clip and time). Carry that
 * point back to setup pose through the layer's mesh, so a sticker placed at a note made mid-clip
 * lands on the same spot of the art. Deform keys and physics are left out (a small error there).
 */
/** Visible layers with paint under a setup-pose rig point, topmost first. */
export function layersAt(rigPath: string, rig: RigData, at: Vec): string[] {
  const hits: string[] = [];
  for (const layer of [...rig.layers].reverse()) {
    if (layer.visible === false) continue;
    if (at[0] < layer.x || at[1] < layer.y || at[0] >= layer.x + layer.width || at[1] >= layer.y + layer.height) continue;
    let target: PaintTarget;
    try { target = hostTarget(rigPath, layer); } catch { continue; }
    const t = setupToTexel(target, at[0], at[1]);
    if (t && target.image.data[(t[1] * target.image.width + t[0]) * 4 + 3] > 32) hits.push(layer.name);
  }
  return hits;
}

export function setupPointOf(host: PluginHost, rigPath: string, layerName: string, point: Vec, anim?: string, time?: number): Vec {
  const rig = host.readRig(resolve(rigPath));
  const clip = anim ? rig.animations.find((a) => a.name === anim) : undefined;
  if (!clip || !time) return point;
  const layer = rig.layers.find((l) => l.name === layerName);
  if (!layer) throw new Error(`no layer "${layerName}"`);
  const mesh = layer.mesh ?? host.applyOps(resolve(rigPath), [{ op: 'bake-mesh', layer: layerName } as EditOp], { dryRun: true }).rig.layers.find((l) => l.name === layerName)!.mesh!;
  const skeleton = new Skeleton(rig);
  new Poser(skeleton, rig).poseAt(clip, time);
  skeleton.updateWorldTransforms();
  const posed = new Float32Array(mesh.vertices.length);
  skinMesh(mesh, skeleton, posed);
  const hit = locate(Array.from(posed), mesh.triangles, point[0], point[1]);
  if (!hit) return point;
  const [a, b, c, wa, wb, wc] = hit;
  const v = mesh.vertices;
  return [+(v[2 * a] * wa + v[2 * b] * wb + v[2 * c] * wc).toFixed(2), +(v[2 * a + 1] * wa + v[2 * b + 1] * wb + v[2 * c + 1] * wc).toFixed(2)];
}
