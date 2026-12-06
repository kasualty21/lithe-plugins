// Censor layers. Each one is a copy of a layer, mosaic (or a solid bar) inside an area, drawn just
// above it with the same mesh, bones, deform keys, warps and clip masks, so it stays on the art in
// every pose. The layers are hidden at setup; one parameter (default "censor", 0 = off, 1 = on)
// shows them, so a game switches the censor with setParam. A build can also fix it on or off
// (censorVariant), which removes the switch: an uncensored build carries no mosaic art and a
// censored one cannot be switched off.

import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { PNG } from 'pngjs';
import { applyOps } from '@lithe/core/edit/index';
import type { EditOp } from '@lithe/core/edit/types';
import type { AnimationData, LayerData, RigData } from '@lithe/core/types';
import type { PluginHost } from '@lithe/plugins/api';
import { readConfig, writeConfig, type CensorLayer, type SceneConfig } from './config';

export const CENSOR_PARAMETER = 'censor';
const CENSOR_FOLDER = 'censor';

export interface CensorOptions {
  /** The layer to cover. */
  layer: string;
  /** Area in rig pixels [x, y, width, height] (default: the whole layer). */
  rect?: [number, number, number, number];
  style?: 'mosaic' | 'bar';
  /** Mosaic cell size in rig pixels (default 12). */
  block?: number;
  /** Name of the new layer (default censor_<layer>, numbered when taken). */
  name?: string;
}

export interface CensorResult {
  layer: string;
  image: string;
  /** Pixels of the source that the censor covers. */
  covered: number;
  changes: string[];
  warnings: string[];
  backupId: string;
}

interface Image { width: number; height: number; data: Uint8Array }

/** Mosaic (or bar) pixels of `src` inside the pixel box, transparent elsewhere; the source's alpha is kept. */
export function censorPixels(src: Image, box: { x0: number; y0: number; x1: number; y1: number }, style: 'mosaic' | 'bar', cell: number): { image: Image; covered: number } {
  const { width: w, height: h } = src;
  const out = new Uint8Array(w * h * 4);
  let covered = 0;
  const size = Math.max(2, Math.round(cell));
  for (let cy = Math.floor(box.y0 / size) * size; cy < box.y1; cy += size) {
    for (let cx = Math.floor(box.x0 / size) * size; cx < box.x1; cx += size) {
      const xa = Math.max(cx, box.x0), xb = Math.min(cx + size, box.x1);
      const ya = Math.max(cy, box.y0), yb = Math.min(cy + size, box.y1);
      // Alpha-weighted mean colour of the cell, so transparent edge pixels do not darken it.
      let r = 0, g = 0, b = 0, a = 0;
      for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) {
        const i = (y * w + x) * 4, al = src.data[i + 3];
        r += src.data[i] * al; g += src.data[i + 1] * al; b += src.data[i + 2] * al; a += al;
      }
      if (a === 0) continue;
      const fill = style === 'bar' ? [0, 0, 0] : [Math.round(r / a), Math.round(g / a), Math.round(b / a)];
      for (let y = ya; y < yb; y++) for (let x = xa; x < xb; x++) {
        const i = (y * w + x) * 4, al = src.data[i + 3];
        if (al === 0) continue;
        out[i] = fill[0]; out[i + 1] = fill[1]; out[i + 2] = fill[2]; out[i + 3] = al;
        covered++;
      }
    }
  }
  return { image: { width: w, height: h, data: out }, covered };
}

/** The pixel box of a rig-space area on a layer's image (whole image without an area). */
function pixelBox(layer: LayerData, img: Image, rect?: [number, number, number, number]) {
  if (!rect) return { x0: 0, y0: 0, x1: img.width, y1: img.height };
  const sx = img.width / layer.width, sy = img.height / layer.height;
  const clamp = (v: number, max: number) => Math.min(max, Math.max(0, v));
  const box = {
    x0: clamp(Math.floor((rect[0] - layer.x) * sx), img.width), y0: clamp(Math.floor((rect[1] - layer.y) * sy), img.height),
    x1: clamp(Math.ceil((rect[0] + rect[2] - layer.x) * sx), img.width), y1: clamp(Math.ceil((rect[1] + rect[3] - layer.y) * sy), img.height),
  };
  if (box.x1 <= box.x0 || box.y1 <= box.y0) throw new Error(`the area ${rect.join(',')} does not overlap layer "${layer.name}" (${layer.x},${layer.y} ${layer.width}x${layer.height})`);
  return box;
}

function freeName(rig: RigData, base: string): string {
  const taken = new Set(rig.layers.map((l) => l.name));
  if (!taken.has(base)) return base;
  for (let i = 2; ; i++) if (!taken.has(`${base}_${i}`)) return `${base}_${i}`;
}

/** The censor clip and parameter, made when missing. The clip shows every censor layer from value 0.5. */
function censorSwitch(rig: RigData, config: SceneConfig, layers: string[]): void {
  const parameter = config.censor?.parameter ?? CENSOR_PARAMETER;
  const animation = config.censor?.animation ?? CENSOR_PARAMETER;
  let anim = rig.animations.find((a) => a.name === animation);
  if (!anim) {
    if (rig.parameters?.some((p) => p.name === parameter)) throw new Error(`the rig already has a parameter "${parameter}" that this plugin did not make`);
    anim = { name: animation, duration: 1, loop: false, tracks: [] } as AnimationData;
    rig.animations.push(anim);
    rig.parameters = [...(rig.parameters ?? []), { name: parameter, min: 0, max: 1, default: 0, animation }];
  }
  anim.layerTracks = [
    ...(anim.layerTracks ?? []).filter((t) => !layers.includes(t.layer)),
    ...layers.map((layer) => ({ layer, visible: [{ t: 0, v: false }, { t: 0.5, v: true }] })),
  ];
  config.censor = { parameter, animation, layers: config.censor?.layers ?? [] };
}

/** Give `copy` everything that makes `source` move: its mesh, deform keys, warps and clip mask. */
function followSource(rig: RigData, source: LayerData, copy: LayerData): void {
  if (source.mesh) copy.mesh = structuredClone(source.mesh);
  if (source.color) copy.color = [...source.color];
  if (source.blend) copy.blend = source.blend;
  for (const anim of rig.animations) {
    const track = anim.deforms?.find((d) => d.layer === source.name);
    if (track && !anim.deforms!.some((d) => d.layer === copy.name)) anim.deforms!.push({ ...structuredClone(track), layer: copy.name });
    // Colour fades (a blush, the heat tint) reach the copy too, or it would show the cold source.
    const lt = anim.layerTracks?.find((t) => t.layer === source.name);
    if (lt?.color?.length && !anim.layerTracks!.some((t) => t.layer === copy.name)) anim.layerTracks!.push({ layer: copy.name, color: structuredClone(lt.color) });
  }
  for (const warp of rig.warps ?? []) if (warp.layers.includes(source.name) && !warp.layers.includes(copy.name)) warp.layers.push(copy.name);
  for (const clip of rig.clips ?? []) if (clip.layers.includes(source.name) && !clip.layers.includes(copy.name)) clip.layers.push(copy.name);
}

export function addCensor(host: PluginHost, rigPath: string, options: CensorOptions): CensorResult {
  const abs = resolve(rigPath);
  const dir = dirname(abs);
  const rig = host.readRig(abs);
  const source = rig.layers.find((l) => l.name === options.layer);
  if (!source) throw new Error(`no layer "${options.layer}"`);
  const config = readConfig(abs);
  if (config.censor?.layers.some((c) => c.layer === source.name)) throw new Error(`"${source.name}" is a censor layer; cover the layer under it`);
  const style = options.style ?? 'mosaic';
  if (style !== 'mosaic' && style !== 'bar') throw new Error(`style must be mosaic or bar, not "${String(style)}"`);
  const block = options.block ?? 12;
  if (!(block > 0 && block <= 512)) throw new Error('block must be a size in rig pixels between 1 and 512');

  const src = PNG.sync.read(readFileSync(join(dir, source.image)));
  const box = pixelBox(source, src, options.rect);
  const { image, covered } = censorPixels(src, box, style, block * (src.width / source.width));
  if (!covered) throw new Error(`layer "${source.name}" has no visible pixels in that area, so there is nothing to cover`);

  const name = options.name ?? freeName(rig, `censor_${source.name}`);
  const file = `${CENSOR_FOLDER}/${name}.png`;
  const png = new PNG({ width: image.width, height: image.height });
  png.data = Buffer.from(image.data);

  const ops: EditOp[] = [
    ...(source.mesh ? [] : [{ op: 'bake-mesh', layer: source.name } as EditOp]),
    {
      op: 'add-layer', name, image: file, x: source.x, y: source.y, width: source.width, height: source.height,
      bones: [...source.bones], above: source.name, visible: false, ...(source.meshSpacing ? { meshSpacing: source.meshSpacing } : {}),
    },
  ];
  // The image must exist for the ops' checks; remove it again if anything fails.
  mkdirSync(join(dir, CENSOR_FOLDER), { recursive: true });
  writeFileSync(join(dir, file), PNG.sync.write(png));
  try {
    const { rig: next, changes } = host.applyOps(abs, ops, { dryRun: true });
    followSource(next, next.layers.find((l) => l.name === source.name)!, next.layers.find((l) => l.name === name)!);
    const entry: CensorLayer = { layer: name, source: source.name, style, block, ...(options.rect ? { rect: options.rect } : {}) };
    censorSwitch(next, config, [...(config.censor?.layers ?? []).map((c) => c.layer), name]);
    config.censor!.layers.push(entry);
    if (config.heat?.tint.layers.includes(source.name)) config.heat.tint.layers.push(name);
    const fade = config.heat?.layers.find((l) => l.layer === source.name);
    if (fade) config.heat!.layers.push({ ...fade, layer: name });
    const warnings: string[] = [];
    if ((rig.skins ?? []).some((s) => s.layers[source.name]?.image)) warnings.push(`a skin swaps the image of "${source.name}"; the censor copies the base image, so check it in that skin`);
    if (rig.animations.some((a) => a.layerTracks?.some((t) => t.layer === source.name && t.visible?.length)) || source.visible === false) {
      warnings.push(`"${source.name}" is hidden at setup or by a clip; the censor follows only the censor switch, so check those clips`);
    }
    const written = host.writeRig(abs, next);
    writeConfig(abs, config);
    return { layer: name, image: file, covered, changes: [...changes, `censor: "${name}" covers ${covered} px of "${source.name}"`], warnings: [...warnings, ...written.warnings], backupId: written.backupId };
  } catch (e) {
    try { unlinkSync(join(dir, file)); } catch { /* ignore */ }
    throw e;
  }
}

export function removeCensor(host: PluginHost, rigPath: string, layer: string): { changes: string[]; backupId?: string } {
  const abs = resolve(rigPath);
  const config = readConfig(abs);
  const entry = config.censor?.layers.find((c) => c.layer === layer);
  if (!entry || !config.censor) throw new Error(`"${layer}" is not a censor layer (see "adult status")`);
  const rest = config.censor.layers.filter((c) => c !== entry);
  const ops: EditOp[] = [{ op: 'remove-layer', name: layer }];
  if (!rest.length) ops.push({ op: 'remove-parameter', name: config.censor.parameter }, { op: 'remove-animation', name: config.censor.animation });
  const result = host.applyOps(abs, ops);
  config.censor = rest.length ? { ...config.censor, layers: rest } : undefined;
  writeConfig(abs, config);
  return { changes: result.changes, backupId: result.backupId };
}

/**
 * The rig with the censor fixed and the switch gone. "off" removes the censor layers. "on" removes
 * them too and points each covered layer at `baked[source]`, an image with the cover painted in
 * (bakeCensoredImages), so a censored build never carries the uncovered pixels. Pure.
 */
export function censorVariant(rig: RigData, config: SceneConfig, mode: 'on' | 'off', baked: Record<string, string> = {}): RigData {
  const c = config.censor;
  if (!c?.layers.length) return rig;
  const present = new Set(rig.layers.map((l) => l.name));
  const entries = c.layers.filter((l) => present.has(l.layer));
  if (mode === 'on') for (const e of entries) if (!baked[e.source]) throw new Error(`no baked image for "${e.source}"`);
  const ops: EditOp[] = [];
  if (rig.parameters?.some((p) => p.name === c.parameter)) ops.push({ op: 'remove-parameter', name: c.parameter });
  if (rig.animations.some((a) => a.name === c.animation)) ops.push({ op: 'remove-animation', name: c.animation });
  for (const e of entries) ops.push({ op: 'remove-layer', name: e.layer });
  const next = applyOps(rig, ops).rig;
  if (mode === 'on') for (const layer of next.layers) if (baked[layer.name]) layer.image = baked[layer.name];
  return next;
}

/**
 * For a censored build: each covered layer's image with its censor layers painted over it, written
 * under `outDir` (inside the project folder, so the export finds it). Returns source -> image path
 * relative to the project, and warnings for skins that swap a covered layer's image.
 */
export function bakeCensoredImages(rig: RigData, config: SceneConfig, projectDir: string, outDir: string): { baked: Record<string, string>; warnings: string[] } {
  const baked: Record<string, string> = {};
  const warnings: string[] = [];
  const present = new Map(rig.layers.map((l) => [l.name, l]));
  const bySource = new Map<string, CensorLayer[]>();
  for (const e of config.censor?.layers ?? []) if (present.has(e.layer) && present.has(e.source)) bySource.set(e.source, [...(bySource.get(e.source) ?? []), e]);
  mkdirSync(join(projectDir, outDir), { recursive: true });
  for (const [source, entries] of bySource) {
    const layer = present.get(source)!;
    const img = PNG.sync.read(readFileSync(join(projectDir, layer.image)));
    for (const e of entries) {
      const cover = PNG.sync.read(readFileSync(join(projectDir, present.get(e.layer)!.image)));
      if (cover.width !== img.width || cover.height !== img.height) throw new Error(`censor "${e.layer}" is ${cover.width}x${cover.height} but "${source}" is ${img.width}x${img.height}; add the censor again`);
      for (let i = 0; i < cover.data.length; i += 4) {
        if (cover.data[i + 3] === 0) continue;
        img.data[i] = cover.data[i]; img.data[i + 1] = cover.data[i + 1]; img.data[i + 2] = cover.data[i + 2];
      }
    }
    const file = `${outDir}/${source}.png`;
    writeFileSync(join(projectDir, file), PNG.sync.write(img));
    baked[source] = file;
    for (const skin of rig.skins ?? []) if (skin.layers[source]?.image) warnings.push(`skin "${skin.name}" swaps the image of "${source}"; that image is not covered in the censored build`);
  }
  return { baked, warnings };
}
