import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { alphaFromRGBA, buildLayerMesh } from '@lithe/core/buildMesh';
import { packRects } from '@lithe/core/pack';
import { Skeleton, transformPoint } from '@lithe/core/skeleton';
import { Poser } from '@lithe/core/poser';
import { validateRig } from '@lithe/core/validate';
import { SPINE_VERSION, flip, toSpinePoint, type ConversionReport, type SpineOrigin } from './spine-mapping';
import {
  bezierToAbsolute, encodeWeighted, evalTrack, invertOrder, orderHull, reduceKeys, round, roundWeights,
  signedArea2, unwrapAngles, type Influence,
} from './spine-export-math';
import { readRig } from '@lithe/cli/project';
import { constraintTimelines } from './spine-constraint-export';
import type { AnimationData, Curve, DeformTrack, LayerData, MeshData, Rgba, RigData, Track } from '@lithe/core/types';
import type { ExpressionOptions } from '@lithe/core/expression';

// Studio's Vite server loads this module too (through the module registry); load pngjs as CommonJS directly.
const { PNG } = createRequire(import.meta.url)('pngjs') as typeof import('pngjs');
type PNG = import('pngjs').PNG;

export interface SpineExportOptions {
  /** Bake constraints into bone keys (see spine-mapping.ts). Default true. */
  bake?: boolean;
  /** Sampling rate for baked animations. Default 30. */
  fps?: number;
  maxAtlasSize?: number;
  pretty?: boolean;
  /** Expression stack to apply while baking each base animation. */
  expression?: ExpressionOptions;
}

type Json = Record<string, unknown>;

interface VariantLayer {
  /** The layer as this skin sees it (image override applied). */
  data: LayerData;
  mesh: MeshData;
  /** Whether this skin carries an attachment for the layer. */
  include: boolean;
}

interface Variant {
  /** L2D skin name, undefined for "no skin". */
  l2d?: string;
  /** Spine skin name. */
  name: string;
  /** One entry per rig layer, in rig order. */
  layers: VariantLayer[];
}

export interface BuiltAttachment {
  attachment: Json;
  /** order[newIndex] = oldIndex */
  order: number[];
  /** Influences per (new) vertex, for deform conversion. */
  influences: Influence[][];
  vertexCount: number;
}

const safeName = (s: string): string => s.replace(/[\\/:*?"<>|]/g, '_');

/**
 * A layer's mesh as a Spine weighted `mesh` attachment drawing atlas region `region` (whose image is
 * `size`). Vertices are reordered so the hull comes first; `order` maps back to the layer's vertices.
 */
export function meshAttachment(
  rig: RigData, skeleton: Skeleton, layer: LayerData, mesh: MeshData, origin: SpineOrigin,
  region: string, size: { width: number; height: number }, warnings: string[], label = '',
): BuiltAttachment {
  const bindInverse = skeleton.bindInverse;
  const n = mesh.vertices.length / 2;
  const { order, hull, loops, nonSimple } = orderHull(n, mesh.triangles);
  if (loops > 1) warnings.push(`Layer "${layer.name}"${label}: mesh has ${loops} boundary loops; hull uses the largest (${hull} vertices).`);
  if (nonSimple) warnings.push(`Layer "${layer.name}"${label}: mesh outline touches a vertex twice; hull de-duplicated.`);
  const inv = invertOrder(order);

  const fallbackBone = Math.max(0, rig.bones.findIndex((b) => b.name === layer.bones[0]));
  const influences: Influence[][] = order.map((old) => {
    const list = mesh.weights[old] ?? [];
    const bi: number[] = [];
    const bw: number[] = [];
    for (let k = 0; k + 1 < list.length; k += 2) {
      if (list[k + 1] > 0) { bi.push(list[k]); bw.push(list[k + 1]); }
    }
    if (bi.length === 0) { bi.push(fallbackBone); bw.push(1); }
    const rw = roundWeights(bw);
    const x = mesh.vertices[old * 2];
    const y = mesh.vertices[old * 2 + 1];
    return bi.map((b, k) => {
      const m = bindInverse[b];
      return { bone: b, x: m[0] * x + m[2] * y + m[4], y: flip(m[1] * x + m[3] * y + m[5]), weight: rw[k] };
    });
  });

  const uvs: number[] = [];
  for (const old of order) uvs.push(round(mesh.uvs[old * 2], 5), round(mesh.uvs[old * 2 + 1], 5));

  // Counter-clockwise in Spine's y-up space (the format does not document a winding).
  const sp = order.map((old) => toSpinePoint(origin, mesh.vertices[old * 2], mesh.vertices[old * 2 + 1]));
  const triangles: number[] = [];
  for (let i = 0; i + 2 < mesh.triangles.length; i += 3) {
    const a = inv[mesh.triangles[i]], b = inv[mesh.triangles[i + 1]], c = inv[mesh.triangles[i + 2]];
    const area = signedArea2(sp[a][0], sp[a][1], sp[b][0], sp[b][1], sp[c][0], sp[c][1]);
    if (area < 0) triangles.push(a, c, b);
    else triangles.push(a, b, c);
  }

  const attachment: Json = { type: 'mesh' };
  if (region !== layer.name) attachment.path = region;
  attachment.uvs = uvs;
  attachment.triangles = triangles;
  attachment.vertices = encodeWeighted(influences);
  attachment.hull = hull;
  attachment.width = size.width;
  attachment.height = size.height;
  return { attachment, order, influences, vertexCount: n };
}

export function exportSpineProject(rigPath: string, outDir: string, options: SpineExportOptions = {}): ConversionReport {
  const bake = options.bake ?? true;
  const fps = options.fps ?? 30;
  const rigFile = resolve(rigPath);
  const dir = dirname(rigFile);
  const rig: RigData = readRig(rigFile);

  const errors = validateRig(rig).filter((i) => i.level === 'error');
  if (errors.length > 0) {
    throw new Error(`Cannot export ${rigPath}: the rig has ${errors.length} error(s):\n` + errors.map((e) => `  ${e.path}: ${e.message}`).join('\n'));
  }

  const warnings: string[] = [];
  const origin: SpineOrigin = { x: rig.width / 2, y: rig.height };

  // Skin variants: "base" (no skin) plus every L2D skin.
  const variants: Variant[] = [{ name: 'base', layers: [] }];
  const usedSkinNames = new Set(['default', 'base']);
  for (const s of rig.skins ?? []) {
    let name = s.name;
    if (usedSkinNames.has(name)) {
      name = `${s.name}_skin`;
      warnings.push(`Skin "${s.name}" clashes with a reserved Spine skin name; exported as "${name}".`);
    }
    usedSkinNames.add(name);
    variants.push({ l2d: s.name, name, layers: [] });
  }
  const skeleton = new Skeleton(rig);

  // ---- bones
  const bones = rig.bones.map((b) => {
    const out: Json = { name: b.name };
    if (b.parent !== null) out.parent = b.parent;
    if (b.length) out.length = round(b.length, 2);
    const [x, y] = b.parent === null ? toSpinePoint(origin, b.x, b.y) : [b.x, flip(b.y)];
    if (x) out.x = round(x, 2);
    if (y) out.y = round(y, 2);
    const rot = round(flip(b.rotation), 4);
    if (rot) out.rotation = rot;
    if (b.scaleX !== 1) out.scaleX = round(b.scaleX, 4);
    if (b.scaleY !== 1) out.scaleY = round(b.scaleY, 4);
    // Shear angles reflect like rotation under the y flip.
    const shx = round(flip(b.shearX ?? 0), 4);
    if (shx) out.shearX = shx;
    const shy = round(flip(b.shearY ?? 0), 4);
    if (shy) out.shearY = shy;
    if (b.inherit && b.inherit !== 'normal') out.inherit = b.inherit;
    return out;
  });

  // ---- images / atlas
  const images = new Map<string, { png: PNG; region: string }>();
  const regionNames = new Set<string>();
  const imageFor = (image: string) => {
    const abs = resolve(dir, image);
    let info = images.get(abs);
    if (!info) {
      const base = basename(abs, extname(abs));
      let region = base;
      for (let n = 2; regionNames.has(region); n++) region = `${base}_${n}`;
      regionNames.add(region);
      info = { png: PNG.sync.read(readFileSync(abs)), region };
      images.set(abs, info);
    }
    return info;
  };

  // Layers that an animation switches on or off must keep an attachment in every skin.
  const switched = new Set<string>();
  for (const a of rig.animations) for (const t of a.layerTracks ?? []) if (t.visible && t.visible.length > 0) switched.add(t.layer);
  for (const v of variants) {
    const overrides = v.l2d === undefined ? {} : (rig.skins ?? []).find((k) => k.name === v.l2d)?.layers ?? {};
    for (const layer of rig.layers) {
      const o = Object.prototype.hasOwnProperty.call(overrides, layer.name) ? overrides[layer.name] : undefined;
      const { visible: _visible, ...copy } = layer;
      const data: LayerData = o?.image !== undefined ? { ...copy, image: o.image } : copy;
      // The base skin carries every layer (a hidden one is switched on by a timeline); a skin carries the layers it shows.
      const include = v.l2d === undefined || (o?.visible ?? layer.visible ?? true) || switched.has(layer.name);
      if (v.l2d !== undefined && o?.visible === true && layer.visible === false) {
        warnings.push(`Skin "${v.name}" shows layer "${layer.name}", which is hidden in the base rig; Spine cannot set a slot's attachment per skin, so it only appears when an animation shows it.`);
      }
      if (!include) { v.layers.push({ data, mesh: { vertices: [], uvs: [], triangles: [], weights: [] }, include }); continue; }
      const png = imageFor(data.image).png;
      const mesh = data.mesh ?? buildLayerMesh(data, alphaFromRGBA(png.width, png.height, png.data), skeleton);
      v.layers.push({ data, mesh, include });
    }
  }

  const packed = packRects(
    [...images.entries()].map(([id, i]) => ({ id, width: i.png.width, height: i.png.height })),
    { maxSize: options.maxAtlasSize ?? 4096, padding: 2 },
  );
  const placed = new Map(packed.rects.map((r) => [r.id, r]));
  const pagePngs = packed.pages.map((p) => new PNG({ width: p.width, height: p.height }));
  for (const [id, info] of images) {
    const r = placed.get(id)!;
    const page = pagePngs[r.page];
    for (let y = 0; y < info.png.height; y++) {
      const src = y * info.png.width * 4;
      info.png.data.copy(page.data, ((r.y + y) * page.width + r.x) * 4, src, src + info.png.width * 4);
    }
  }
  const name = safeName(rig.name || basename(rigFile, extname(rigFile)));
  const pageNames = packed.pages.map((_, i) => (packed.pages.length === 1 ? `${name}.png` : `${name}_${i}.png`));
  const atlasText = packed.pages
    .map((p, pi) => {
      const lines = [pageNames[pi], `size: ${p.width}, ${p.height}`, 'filter: Linear, Linear', 'pma: false'];
      for (const [id, info] of images) {
        const r = placed.get(id)!;
        if (r.page !== pi) continue;
        lines.push(info.region, `bounds: ${r.x}, ${r.y}, ${info.png.width}, ${info.png.height}`);
      }
      return lines.join('\n');
    })
    .join('\n\n') + '\n';

  // ---- attachments
  const bindInverse = skeleton.bindInverse;
  const build = (v: Variant, li: number): BuiltAttachment => {
    const pl = v.layers[li];
    const info = imageFor(pl.data.image);
    return meshAttachment(rig, skeleton, pl.data, pl.mesh, origin, info.region, info.png, warnings, ` (${v.name})`);
  };

  const slotBone = (layerName: string): string => {
    const layer = rig.layers.find((l) => l.name === layerName)!;
    return layer.bones[0] ?? rig.bones[0].name;
  };
  // One slot per layer. A layer that is hidden in the base has no setup attachment (its attachment is
  // still in the skin, so an attachment timeline can show it).
  const slots = rig.layers.map((l) => {
    const slot: Json = { name: l.name, bone: slotBone(l.name) };
    if (l.color && l.color.some((c) => c !== 1)) slot.color = hexColour(l.color);
    if (l.blend && l.blend !== 'normal') slot.blend = l.blend;
    if (l.visible !== false) slot.attachment = l.name;
    return slot;
  });
  const usedSlots = new Set(rig.layers.map((layer) => layer.name));
  const baseAttachments: Record<string, Record<string, Json>> = Object.create(null);
  const addAttachment = (name: string, bone: string, attachment: Json): void => {
    let slot = name;
    for (let suffix = 2; usedSlots.has(slot); suffix++) slot = `${name}_${suffix}`;
    usedSlots.add(slot);
    slots.push({ name: slot, bone, attachment: name });
    baseAttachments[slot] = { [name]: attachment };
  };
  for (const point of rig.points ?? []) {
    addAttachment(point.name, point.bone, { type: 'point', x: round(point.x, 4), y: round(flip(point.y), 4), rotation: round(flip(point.rotation), 4) });
  }
  for (const box of rig.boundingBoxes ?? []) {
    const bone = box.points[0].bone;
    const inverse = bindInverse[skeleton.boneIndex(bone)];
    if (box.points.some((corner) => corner.bone !== bone)) {
      warnings.push(`Bounding box "${box.name}" spans several bones. Exported its setup polygon on "${bone}".`);
    }
    const vertices = box.points.flatMap((corner) => {
      const [x, y] = corner.bone === bone ? [corner.x, corner.y] :
        transformPoint(inverse, ...transformPoint(skeleton.setupWorld[skeleton.boneIndex(corner.bone)], corner.x, corner.y));
      return [round(x, 4), round(flip(y), 4)];
    });
    addAttachment(box.name, bone, { type: 'boundingbox', vertexCount: box.points.length, vertices });
  }

  const built = new Map<string, Map<string, BuiltAttachment>>(); // variant name -> layer name -> attachment
  const skins: Json[] = [{ name: 'default', attachments: {} }];
  for (const v of variants) {
    const attachments: Record<string, Record<string, Json>> = {};
    if (v.l2d === undefined) Object.assign(attachments, baseAttachments);
    const map = new Map<string, BuiltAttachment>();
    v.layers.forEach((pl, li) => {
      if (!pl.include) return;
      const b = build(v, li);
      map.set(pl.data.name, b);
      attachments[pl.data.name] = { [pl.data.name]: b.attachment };
    });
    built.set(v.name, map);
    skins.push({ name: v.name, attachments });
  }

  // ---- animations
  const effectiveExpression: ExpressionOptions | undefined =
    bake && (options.expression || (rig.parameters?.length ?? 0) > 0 || rig.animations.some((a) => a.mask))
      ? (options.expression ?? {})
      : undefined;
  const animations: Record<string, Json> = {};
  for (const anim of rig.animations) {
    const out: Json = {};
    const boneTimelines = bake ? bakeBones(rig, anim, fps, effectiveExpression) : authoredBones(rig, anim, warnings);
    if (Object.keys(boneTimelines).length > 0) out.bones = boneTimelines;
    const slotTl = effectiveExpression
      ? bakedSlotTimelines(rig, anim, fps, effectiveExpression)
      : slotTimelines(anim);
    if (Object.keys(slotTl).length > 0) out.slots = slotTl;
    const deformTracks = effectiveExpression
      ? bakedDeformTracks(rig, anim, fps, effectiveExpression)
      : (anim.deforms ?? []);
    const deform = deformTimelines(deformTracks, variants, built, bindInverse, rig.bones.map((b) => b.name), warnings, anim.name);
    if (Object.keys(deform).length > 0) out.deform = deform;
    // Draw order is written after the clip slots are known (they shift slot indices); see below.
    if (anim.events?.length) {
      out.events = anim.events.map((k) => {
        const fields: Json = { name: k.event };
        if (k.int !== undefined) fields.int = k.int;
        if (k.float !== undefined) fields.float = k.float;
        if (k.string !== undefined) fields.string = k.string;
        if (k.volume !== undefined) fields.volume = k.volume;
        if (k.balance !== undefined) fields.balance = k.balance;
        return keyed(k.t, fields);
      });
    }
    if (!bake && anim.constraintTracks?.length) Object.assign(out, constraintTimelines(rig, anim, warnings));
    animations[anim.name] = out;
  }

  // ---- constraints
  const root: Json = {
    skeleton: { spine: SPINE_VERSION, x: round(-rig.width / 2, 2), y: 0, width: rig.width, height: rig.height },
    bones,
    slots,
  };
  const dropped: string[] = [];
  // Solve order shared by IK and follow constraints: finite `order` first (ascending; ties IK, then
  // follows, then array order), then the rest (IK, then follows). Written as Spine's `order`.
  const orderOf = new Map<object, number>();
  {
    const all: { c: object; kind: number; i: number; order: number }[] = [];
    (rig.ik ?? []).forEach((c, i) => all.push({ c, kind: 0, i, order: c.order ?? Infinity }));
    (rig.follows ?? []).forEach((c, i) => all.push({ c, kind: 1, i, order: c.order ?? Infinity }));
    all.sort((a, b) => (a.order === b.order ? a.kind - b.kind || a.i - b.i : a.order < b.order ? -1 : 1));
    // Infinity - Infinity is NaN, hence the explicit comparison above.
    all.forEach((e, k) => orderOf.set(e.c, k));
  }
  if (!bake) {
    if ((rig.animations.some((a) => a.mask) || (rig.parameters?.length ?? 0) > 0)) {
      warnings.push('Masks and parameters are not represented in Spine no-bake export.');
    }
    if (options.expression && ((options.expression.layers?.length ?? 0) > 0 || options.expression.params && Object.keys(options.expression.params).length > 0)) {
      warnings.push('Expression layer and parameter options are ignored in Spine no-bake export.');
    }
    const ik: Json[] = [];
    for (const c of rig.ik ?? []) {
      if (c.fit === 'scale') { dropped.push(`IK constraint "${c.name}" uses fit 'scale', which Spine has no equivalent for; dropped.`); continue; }
      // L2D bend 1 = child rotated clockwise on screen. The y flip makes clockwise the NEGATIVE
      // rotation direction in Spine (y up, counter-clockwise positive), so bend 1 -> bendPositive false.
      const entry: Json = { name: c.name, order: orderOf.get(c)!, bones: c.bones, target: c.target, mix: c.mix, bendPositive: c.bend === -1 };
      if (c.stretch) entry.stretch = true;
      if (c.compress) entry.compress = true;
      if (c.uniform) entry.uniform = true;
      ik.push(entry);
    }
    if (ik.length) root.ik = ik;
    // A follow constraint is Spine's (absolute) transform constraint. Offsets live in the target's
    // local frame: x keeps, y and angles flip.
    const transform: Json[] = [];
    for (const f of rig.follows ?? []) {
      const entry: Json = { name: f.name, order: orderOf.get(f)!, bones: f.bones, target: f.target };
      if (f.local) entry.local = true;
      if (f.relative) entry.relative = true;
      const off = f.offset;
      const rotation = round(flip(off.rotation), 4), y = round(flip(off.y), 4), shearY = round(flip(off.shearY), 4);
      if (rotation) entry.rotation = rotation;
      if (off.x) entry.x = round(off.x, 4);
      if (y) entry.y = y;
      if (off.scaleX) entry.scaleX = round(off.scaleX, 4);
      if (off.scaleY) entry.scaleY = round(off.scaleY, 4);
      if (shearY) entry.shearY = shearY;
      const m = f.mix;
      if (m.rotate !== 1) entry.mixRotate = m.rotate;
      if (m.x !== 1) entry.mixX = m.x;
      if (m.y !== m.x) entry.mixY = m.y;
      if (m.scaleX !== 1) entry.mixScaleX = m.scaleX;
      if (m.scaleY !== m.scaleX) entry.mixScaleY = m.scaleY;
      if (m.shearY !== 1) entry.mixShearY = m.shearY;
      transform.push(entry);
    }
    if (transform.length) root.transform = transform;
    for (const t of rig.transforms ?? []) dropped.push(`Transform constraint "${t.name}" dropped (not exported unbaked).`);
    for (const p of rig.physics ?? []) {
      const extras: string[] = [];
      if (p.rotate !== undefined && p.rotate !== 1) extras.push(`rotate=${p.rotate}`);
      if (p.translate) extras.push(`translate=${p.translate}`);
      if (p.scale) extras.push(`scale=${p.scale}`);
      if (p.volume) extras.push('volume=true');
      if (p.limitTranslate) extras.push(`limitTranslate=${p.limitTranslate}`);
      if (p.limitScale) extras.push(`limitScale=${p.limitScale}`);
      const detail = extras.length ? ` (${extras.join(', ')})` : '';
      dropped.push(`Physics constraint "${p.name}"${detail} dropped (not exported unbaked).`);
    }
    for (const p of rig.pathConstraints ?? []) dropped.push(`Path constraint "${p.name}" dropped (not exported unbaked).`);
  } else if ((rig.ik?.length ?? 0) + (rig.follows?.length ?? 0) + (rig.transforms?.length ?? 0) + (rig.physics?.length ?? 0) + (rig.pathConstraints?.length ?? 0) > 0) {
    warnings.push('Constraints are baked into bone keys (fps ' + fps + '); no constraints are written, so they will not react live in Spine.');
  }
  warnings.push(...dropped);
  // Export contiguous, non-inverted clips as Spine clipping attachments inserted before their first masked slot.
  const layerSlotIndex = new Map(rig.layers.map((l, i) => [l.name, i]));
  const usedSlotNames = new Set(slots.map((s) => String(s.name)));
  const boneIndexMap = new Map(rig.bones.map((b, i) => [b.name, i]));
  const clipInserts: { beforeSlot: string; slot: Json; attName: string; att: Json; layers: string[]; end: string }[] = [];
  for (const c of rig.clips ?? []) {
    if (c.invert) {
      warnings.push(`Clip "${c.name}" is inverted, which Spine clipping does not support; dropped.`);
      continue;
    }
    const indices = c.layers.map((n) => layerSlotIndex.get(n)).filter((v): v is number => v !== undefined);
    if (indices.length === 0 || indices.length !== c.layers.length) {
      warnings.push(`Clip "${c.name}" references unknown layers; dropped.`);
      continue;
    }
    const minIdx = Math.min(...indices);
    const maxIdx = Math.max(...indices);
    if (maxIdx - minIdx + 1 !== indices.length) {
      warnings.push(`Clip "${c.name}" layers are not contiguous in draw order; dropped.`);
      continue;
    }
    const firstBone = c.points[0].bone;
    const allSameBone = c.points.every((pt) => pt.bone === firstBone);
    const vertices: number[] = [];
    if (allSameBone) {
      for (const pt of c.points) vertices.push(round(pt.x, 4), round(flip(pt.y), 4));
    } else {
      for (const pt of c.points) vertices.push(1, boneIndexMap.get(pt.bone) ?? 0, round(pt.x, 4), round(flip(pt.y), 4), 1);
    }
    let clipSlotName = c.name;
    for (let n = 2; usedSlotNames.has(clipSlotName); n++) clipSlotName = `${c.name}_clip_${n}`;
    usedSlotNames.add(clipSlotName);
    clipInserts.push({
      beforeSlot: rig.layers[minIdx].name,
      slot: { name: clipSlotName, bone: firstBone, attachment: c.name },
      attName: c.name,
      att: { type: 'clipping', end: rig.layers[maxIdx].name, vertexCount: c.points.length, vertices },
      layers: c.layers,
      end: rig.layers[maxIdx].name,
    });
  }
  for (const ins of clipInserts) {
    const pos = slots.findIndex((s) => s.name === ins.beforeSlot);
    if (pos >= 0) slots.splice(pos, 0, ins.slot);
    else slots.push(ins.slot);
    for (const skin of skins) {
      if (skin.name === 'default') continue;
      (skin.attachments as Record<string, Record<string, Json>>)[String(ins.slot.name)] = { [ins.attName]: ins.att };
    }
  }
  root.skins = skins;
  if (rig.events?.length) {
    const evs: Record<string, Json> = {};
    for (const ev of rig.events) {
      const def: Json = {};
      if (ev.int !== undefined) def.int = ev.int;
      if (ev.float !== undefined) def.float = ev.float;
      if (ev.string !== undefined) def.string = ev.string;
      if (ev.audio !== undefined) def.audio = ev.audio;
      if (ev.volume !== undefined && ev.volume !== 1) def.volume = ev.volume;
      if (ev.balance !== undefined && ev.balance !== 0) def.balance = ev.balance;
      evs[ev.name] = def;
    }
    root.events = evs;
  }
  // Spine draw-order offsets are differences of SLOT indices, and the clip slots above sit among
  // the layer slots, so the timelines are built against the final slot list.
  const slotNames = slots.map((sl) => String(sl.name));
  const clipSlots = clipInserts.map((ins) => ({ slot: String(ins.slot.name), layers: ins.layers, end: ins.end }));
  for (const anim of rig.animations) {
    const drawOrder = drawOrderTimeline(rig, anim, warnings, slotNames, clipSlots,
      effectiveExpression, fps);
    if (drawOrder.length > 0) (animations[anim.name] as Json).drawOrder = drawOrder;
  }
  root.animations = animations;

  // ---- write
  const out = resolve(outDir);
  mkdirSync(out, { recursive: true });
  const files: string[] = [];
  const jsonPath = join(out, `${name}.json`);
  writeFileSync(jsonPath, options.pretty ? JSON.stringify(root, null, 2) : JSON.stringify(root));
  files.push(jsonPath);
  const atlasPath = join(out, `${name}.atlas`);
  writeFileSync(atlasPath, atlasText);
  files.push(atlasPath);
  pageNames.forEach((n, i) => {
    const p = join(out, n);
    writeFileSync(p, PNG.sync.write(pagePngs[i]));
    files.push(p);
  });

  return { files, warnings, bones: bones.length, slots: slots.length, skins: skins.length, animations: Object.keys(animations).length };
}

// ---------------------------------------------------------------------------------------------
// Baked bone animation
// ---------------------------------------------------------------------------------------------

export const keyed = (time: number, fields: Json): Json => ({ time: round(time, 3), ...fields });

function bakeBones(rig: RigData, anim: AnimationData, fps: number, expression?: ExpressionOptions): Record<string, Json> {
  const skeleton = new Skeleton(rig);
  const poser = new Poser(skeleton, rig);
  const times: number[] = [];
  const n = Math.floor(anim.duration * fps + 1e-9);
  for (let k = 0; k <= n; k++) times.push(k / fps);
  if (times[times.length - 1] < anim.duration - 1e-9) times.push(anim.duration);
  else times[times.length - 1] = anim.duration;

  const samples = rig.bones.map(() => ({ rot: [] as number[], tx: [] as number[], ty: [] as number[], sx: [] as number[], sy: [] as number[], shx: [] as number[], shy: [] as number[] }));
  for (const t of times) {
    // The poser is also the canonical expression evaluator.  Passing the stack here makes
    // every sampled key represent the requested base + layers + parameter values, while the
    // legacy path remains byte-for-byte unchanged when no expression options were supplied.
    if (expression) poser.poseAt(anim, t, expression);
    else poser.poseAt(anim, t);
    rig.bones.forEach((b, i) => {
      const p = skeleton.pose[i];
      const s = samples[i];
      s.rot.push(-(p.rotation - b.rotation));
      s.tx.push(p.x - b.x);
      s.ty.push(-(p.y - b.y));
      s.sx.push(b.scaleX !== 0 ? p.scaleX / b.scaleX : p.scaleX);
      s.sy.push(b.scaleY !== 0 ? p.scaleY / b.scaleY : p.scaleY);
      s.shx.push(-(p.shearX - (b.shearX ?? 0)));
      s.shy.push(-(p.shearY - (b.shearY ?? 0)));
    });
  }

  const result: Record<string, Json> = {};
  const eps = 1e-4;
  const tol = 1e-3;
  rig.bones.forEach((b, i) => {
    const s = samples[i];
    const tl: Json = {};
    const rot = unwrapAngles(s.rot);
    if (rot.some((v) => Math.abs(v) > eps)) {
      const keep = reduceKeys(times, rot.map((v) => [v]), tol);
      tl.rotate = keep.map((k) => {
        const v = round(rot[k], 3);
        return keyed(times[k], { angle: v, value: v });
      });
    }
    if (s.tx.some((v) => Math.abs(v) > eps) || s.ty.some((v) => Math.abs(v) > eps)) {
      const keep = reduceKeys(times, times.map((_, k) => [s.tx[k], s.ty[k]]), tol);
      tl.translate = keep.map((k) => keyed(times[k], { x: round(s.tx[k], 3), y: round(s.ty[k], 3) }));
    }
    if (s.sx.some((v) => Math.abs(v - 1) > eps) || s.sy.some((v) => Math.abs(v - 1) > eps)) {
      const keep = reduceKeys(times, times.map((_, k) => [s.sx[k], s.sy[k]]), tol);
      tl.scale = keep.map((k) => keyed(times[k], { x: round(s.sx[k], 3), y: round(s.sy[k], 3) }));
    }
    if (s.shx.some((v) => Math.abs(v) > eps) || s.shy.some((v) => Math.abs(v) > eps)) {
      const keep = reduceKeys(times, times.map((_, k) => [s.shx[k], s.shy[k]]), tol);
      tl.shear = keep.map((k) => keyed(times[k], { x: round(s.shx[k], 3), y: round(s.shy[k], 3) }));
    }
    if (Object.keys(tl).length > 0) result[b.name] = tl;
  });
  return result;
}

// ---------------------------------------------------------------------------------------------
// Authored (unbaked) bone animation
// ---------------------------------------------------------------------------------------------

type SegKind = { kind: 'linear' } | { kind: 'stepped' } | { kind: 'bezier'; abs: [number, number, number, number] } | { kind: 'inexact' };

/** Curve of a component over exactly [ta, tb], in Spine (sign-applied) values. */
function segmentOf(track: Track | undefined, sign: number, ta: number, tb: number): SegKind {
  if (!track) return { kind: 'linear' };
  const keys = track.keys;
  const eq = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  for (let i = 0; i + 1 < keys.length; i++) {
    const a = keys[i];
    const b = keys[i + 1];
    if (eq(a.t, ta) && eq(b.t, tb)) return curveKind(a.curve, sign, a.t, a.v, b.t, b.v);
    if (a.t <= ta + 1e-9 && b.t >= tb - 1e-9) {
      // Sub-segment of one of the component's own segments.
      const c = a.curve ?? 'linear';
      return c === 'linear' || c === 'stepped' ? { kind: c } : { kind: 'inexact' };
    }
  }
  return { kind: 'linear' }; // before the first / after the last key: constant
}

function curveKind(curve: Curve | undefined, sign: number, t0: number, v0: number, t1: number, v1: number): SegKind {
  if (curve === undefined || curve === 'linear') return { kind: 'linear' };
  if (curve === 'stepped') return { kind: 'stepped' };
  return { kind: 'bezier', abs: bezierToAbsolute(curve, t0, sign * v0, t1, sign * v1) };
}

const SUBDIVISIONS = 12;

/** Build one Spine timeline (rotate / translate / scale) from 1 or 2 component tracks. */
export function combineTimeline(
  comps: (Track | undefined)[], signs: number[], defaults: number[], fieldNames: string[],
  warn: (msg: string) => void, label: string,
): Json[] | undefined {
  const present = comps.filter((c): c is Track => !!c);
  if (present.length === 0) return undefined;
  const eq = (a: number, b: number) => Math.abs(a - b) < 1e-6;
  const union: number[] = [];
  for (const tr of present) for (const k of tr.keys) if (!union.some((u) => eq(u, k.t))) union.push(k.t);
  union.sort((a, b) => a - b);

  const valueAt = (c: number, t: number): number => {
    const tr = comps[c];
    return tr ? signs[c] * evalTrack(tr, t) : defaults[c];
  };

  const keys: { t: number; curve: 'linear' | 'stepped' | number[] }[] = [];
  let approximated = false;
  for (let i = 0; i < union.length; i++) {
    const ta = union[i];
    if (i === union.length - 1) { keys.push({ t: ta, curve: 'linear' }); break; }
    const tb = union[i + 1];
    const segs = comps.map((tr, c) => segmentOf(tr, signs[c], ta, tb));
    const active = comps.map((_, c) => c).filter((c) => Math.abs(valueAt(c, tb) - valueAt(c, ta)) > 1e-9);
    const kinds = active.map((c) => segs[c]);
    let curve: 'linear' | 'stepped' | number[] | 'subdivide';
    if (kinds.length === 0 || kinds.every((k) => k.kind === 'linear')) curve = 'linear';
    else if (kinds.every((k) => k.kind === 'stepped')) curve = 'stepped';
    else if (kinds.length === 1 && kinds[0].kind === 'bezier') {
      curve = (kinds[0] as { abs: number[] }).abs;
    } else curve = 'subdivide';
    if (curve === 'subdivide') {
      approximated = true;
      keys.push({ t: ta, curve: 'linear' });
      for (let s = 1; s < SUBDIVISIONS; s++) keys.push({ t: ta + ((tb - ta) * s) / SUBDIVISIONS, curve: 'linear' });
    } else keys.push({ t: ta, curve });
  }
  if (approximated) warn(`${label}: curves on combined x/y keys approximated by ${SUBDIVISIONS} linear sub-keys per segment.`);

  return keys.map(({ t, curve }) => {
    const fields: Json = {};
    comps.forEach((_, c) => {
      const v = round(valueAt(c, t), 3);
      fields[fieldNames[c]] = v;
    });
    if (fieldNames[0] === 'angle') fields.value = fields.angle;
    if (curve === 'stepped') fields.curve = 'stepped';
    else if (curve !== 'linear') fields.curve = curve.map((v) => round(v, 5));
    return keyed(t, fields);
  });
}

export function authoredBones(rig: RigData, anim: AnimationData, warnings: string[]): Record<string, Json> {
  const result: Record<string, Json> = {};
  const find = (bone: string, prop: Track['prop']) => anim.tracks.find((t) => t.bone === bone && t.prop === prop);
  const warn = (m: string) => warnings.push(`Animation "${anim.name}": ${m}`);
  for (const b of rig.bones) {
    const tl: Json = {};
    const rotate = combineTimeline([find(b.name, 'rotation')], [-1], [0], ['angle'], warn, `bone "${b.name}" rotate`);
    if (rotate) tl.rotate = rotate;
    const translate = combineTimeline([find(b.name, 'x'), find(b.name, 'y')], [1, -1], [0, 0], ['x', 'y'], warn, `bone "${b.name}" translate`);
    if (translate) tl.translate = translate;
    const scale = combineTimeline([find(b.name, 'scaleX'), find(b.name, 'scaleY')], [1, 1], [1, 1], ['x', 'y'], warn, `bone "${b.name}" scale`);
    if (scale) tl.scale = scale;
    const shear = combineTimeline([find(b.name, 'shearX'), find(b.name, 'shearY')], [-1, -1], [0, 0], ['x', 'y'], warn, `bone "${b.name}" shear`);
    if (shear) tl.shear = shear;
    if (Object.keys(tl).length > 0) result[b.name] = tl;
  }
  return result;
}

// ---------------------------------------------------------------------------------------------
// Deform
// ---------------------------------------------------------------------------------------------

function deformTimelines(
  tracks: DeformTrack[], variants: Variant[], built: Map<string, Map<string, BuiltAttachment>>,
  bindInverse: Skeleton['bindInverse'], _boneNames: string[], warnings: string[], animName: string,
): Record<string, Record<string, Record<string, Json[]>>> {
  const out: Record<string, Record<string, Record<string, Json[]>>> = {};
  for (const track of tracks) {
    for (const v of variants) {
      const b = built.get(v.name)?.get(track.layer);
      if (!b) continue; // layer hidden in this skin
      if (track.keys.some((k) => k.offsets.length !== b.vertexCount * 2)) {
        warnings.push(`Animation "${animName}": deform on layer "${track.layer}" skipped for skin "${v.name}" (mesh has ${b.vertexCount} vertices, track has ${track.keys[0] ? track.keys[0].offsets.length / 2 : 0}).`);
        continue;
      }
      const keys: Json[] = track.keys.map((k, i) => {
        const vertices: number[] = [];
        b.influences.forEach((list, j) => {
          const old = b.order[j];
          const ox = k.offsets[old * 2];
          const oy = k.offsets[old * 2 + 1];
          for (const inf of list) {
            const m = bindInverse[inf.bone];
            vertices.push(round(m[0] * ox + m[2] * oy, 2), round(flip(m[1] * ox + m[3] * oy), 2));
          }
        });
        const t0 = round(k.t, 3);
        const key: Json = { time: t0, vertices };
        if (i < track.keys.length - 1) {
          if (k.curve === 'stepped') key.curve = 'stepped';
          else if (Array.isArray(k.curve)) {
            key.curve = bezierToAbsolute(k.curve, t0, 0, round(track.keys[i + 1].t, 3), 1).map((c) => round(c, 4));
          }
        }
        return key;
      });
      ((out[v.name] ??= {})[track.layer] ??= {})[track.layer] = keys;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// Slot timelines (visibility, colour) and draw order
// ---------------------------------------------------------------------------------------------

const clamp01 = (v: number): number => Math.min(1, Math.max(0, v));
const byte = (v: number): number => Math.round(clamp01(v) * 255);

/** "rrggbbaa" lower-case hex, the form Spine files use for colours. */
export function hexColour(c: Rgba): string {
  return [c[0], c[1], c[2], c[3]].map((v) => byte(v).toString(16).padStart(2, '0')).join('');
}

/**
 * Curve fields leading from colour key a to key b (times already rounded). A bezier is written in
 * the documented split form: `curve, c2, c3, c4` for red, `c5..c8` for green, `c9..c12` blue and
 * `c13..c16` alpha, each channel in absolute (time, value) units. Values are the 8-bit ones that
 * are written to the file, so the curve survives the quantisation.
 */
export function colourCurve(curve: Curve | undefined, t0: number, a: Rgba, t1: number, b: Rgba): Json {
  if (curve === undefined || curve === 'linear') return {};
  if (curve === 'stepped') return { curve: 'stepped' };
  const fields: Json = {};
  for (let ch = 0; ch < 4; ch++) {
    const abs = bezierToAbsolute(curve, t0, byte(a[ch]) / 255, t1, byte(b[ch]) / 255);
    abs.forEach((v, i) => { fields[ch * 4 + i === 0 ? 'curve' : `c${ch * 4 + i + 1}`] = round(v, 5); });
  }
  return fields;
}

/** Spine slot timelines of one animation: `attachment` from visibility keys, `rgba` from colour keys. One layer = one slot. */
function slotTimelines(anim: AnimationData): Record<string, Json> {
  const out: Record<string, Json> = {};
  for (const lt of anim.layerTracks ?? []) {
    const tl: Json = {};
    if (lt.visible && lt.visible.length > 0) tl.attachment = lt.visible.map((k) => keyed(k.t, { name: k.v ? lt.layer : null }));
    if (lt.color && lt.color.length > 0) {
      tl.rgba = lt.color.map((k, i) => {
        const fields: Json = { color: hexColour(k.v) };
        const next = lt.color![i + 1];
        if (next) Object.assign(fields, colourCurve(k.curve, round(k.t, 3), k.v, round(next.t, 3), next.v));
        return keyed(k.t, fields);
      });
    }
    if (Object.keys(tl).length > 0) out[lt.layer] = tl;
  }
  return out;
}

/** Sample visual state through the same expression stack used for baked bones. */
function expressionTimes(rig: RigData, anim: AnimationData, fps: number, expression: ExpressionOptions): number[] {
  const out: number[] = [];
  const n = Math.floor(anim.duration * fps + 1e-9);
  for (let i = 0; i <= n; i++) out.push(i / fps);
  if (out[out.length - 1] < anim.duration - 1e-9) out.push(anim.duration);
  else out[out.length - 1] = anim.duration;
  const add = (t: number) => { if (t >= 0 && t <= anim.duration && !out.some((x) => Math.abs(x - t) < 1e-9)) out.push(t); };
  const clips = [anim, ...(expression.layers ?? []).map((l) => l.animation)];
  for (const a of clips) {
    for (const t of a.layerTracks ?? []) for (const k of [...(t.visible ?? []), ...(t.color ?? [])]) add(k.t);
    for (const k of a.drawOrder ?? []) add(k.t);
    for (const d of a.deforms ?? []) for (const k of d.keys) add(k.t);
  }
  return out.sort((a, b) => a - b);
}

function bakedSlotTimelines(rig: RigData, anim: AnimationData, fps: number, expression: ExpressionOptions): Record<string, Json> {
  const stack = new Poser(new Skeleton(rig), rig).expressionStack(anim, expression);
  // No effective layers or parameters: the animation's own keys are the answer.
  if (!stack) return slotTimelines(anim);
  const times = expressionTimes(rig, anim, fps, expression);
  const out: Record<string, Json> = {};
  for (const layer of rig.layers) {
    const setupVisible = layer.visible !== false;
    const setupColor = layer.color ?? [1, 1, 1, 1] as [number, number, number, number];
    const attachment: Json[] = [], rgba: Json[] = [];
    let prevVisible = setupVisible;
    let prevColor = setupColor;
    for (const t of times) {
      const state = { visible: setupVisible, color: [...setupColor] as [number, number, number, number] };
      stack.layerState(layer.name, t, setupVisible, setupColor, state);
      if (state.visible !== prevVisible || (t === 0 && state.visible !== setupVisible)) {
        attachment.push(keyed(t, { name: state.visible ? layer.name : null }));
        prevVisible = state.visible;
      }
      if (state.color.some((v, i) => Math.abs(v - prevColor[i]) > 1e-6)) {
        rgba.push(keyed(t, { color: hexColour(state.color) }));
        prevColor = state.color;
      }
    }
    const tl: Json = {};
    if (attachment.length) tl.attachment = attachment;
    if (rgba.length) tl.rgba = rgba;
    if (Object.keys(tl).length) out[layer.name] = tl;
  }
  return out;
}

function bakedDeformTracks(rig: RigData, anim: AnimationData, fps: number, expression: ExpressionOptions): DeformTrack[] {
  const stack = new Poser(new Skeleton(rig), rig).expressionStack(anim, expression);
  if (!stack) return anim.deforms ?? [];
  const source = new Map<string, number>();
  const paramAnims = (rig.parameters ?? [])
    .map((p) => rig.animations.find((a) => a.name === p.animation))
    .filter((a): a is AnimationData => a !== undefined);
  // Layers whose deformation comes from something other than this animation's own keys.
  const mixed = new Set<string>();
  for (const a of [anim, ...(expression.layers ?? []).map((l) => l.animation), ...paramAnims]) {
    for (const d of a.deforms ?? []) {
      if (!d.keys[0]) continue;
      source.set(d.layer, d.keys[0].offsets.length);
      if (a !== anim) mixed.add(d.layer);
    }
  }
  const tracks: DeformTrack[] = [];
  for (const [layer, length] of source) {
    // Only this animation deforms the layer (and no mask of its own limits it): its authored
    // keys are already the answer. Sampling them at every frame gave the same motion in a file
    // several times larger (a rig with parameters baked every deform, every frame).
    if (!mixed.has(layer) && !anim.mask) {
      const own = anim.deforms?.find((d) => d.layer === layer);
      if (own) tracks.push(own);
      continue;
    }
    const keys: { t: number; offsets: number[] }[] = [];
    for (const t of expressionTimes(rig, anim, fps, expression)) {
      const offsets = new Float32Array(length);
      if (stack.deform(layer, t, offsets)) keys.push({ t, offsets: [...offsets] });
    }
    if (keys.length) tracks.push({ layer, keys });
  }
  return tracks;
}

/** Indices (into `seq`) of one longest strictly increasing subsequence. */
export function longestIncreasing(seq: number[]): Set<number> {
  const tails: number[] = [];
  const prev = new Array<number>(seq.length).fill(-1);
  for (let i = 0; i < seq.length; i++) {
    let lo = 0, hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (seq[tails[mid]] < seq[i]) lo = mid + 1; else hi = mid;
    }
    prev[i] = lo > 0 ? tails[lo - 1] : -1;
    tails[lo] = i;
  }
  const keep = new Set<number>();
  for (let i = tails.length > 0 ? tails[tails.length - 1] : -1; i >= 0; i = prev[i]) keep.add(i);
  return keep;
}

/**
 * Spine `drawOrder` timeline. Slots are in rig layer order in the setup pose; a key lists only the
 * slots that must move (offset = new position - setup position). The slots left out keep their
 * relative order and fill the remaining positions, so the unlisted set is a longest subsequence of
 * the target order that is already in setup order.
 */
function bakedDrawOrderKeys(rig: RigData, anim: AnimationData, fps: number, expression: ExpressionOptions): { t: number; order: string[] }[] {
  const stack = new Poser(new Skeleton(rig), rig).expressionStack(anim, expression);
  if (!stack) return (anim.drawOrder ?? []).map((k) => ({ t: k.t, order: k.order }));
  const out: { t: number; order: string[] }[] = [];
  let previous = rig.layers.map((l) => l.name).join('\0');
  for (const t of expressionTimes(rig, anim, fps, expression)) {
    const order = stack.drawOrder(t) ?? rig.layers.map((l) => l.name);
    const key = order.join('\0');
    if (key !== previous) { out.push({ t, order }); previous = key; }
  }
  return out;
}

function drawOrderTimeline(
  rig: RigData,
  anim: AnimationData,
  warnings: string[],
  slotNames: string[],
  clipSlots: { slot: string; layers: string[]; end: string }[],
  expression?: ExpressionOptions,
  fps = 30,
): Json[] {
  const layerNames = new Set(rig.layers.map((l) => l.name));
  const index = new Map(slotNames.map((n, i) => [n, i]));
  const out: Json[] = [];
  const keys = expression ? bakedDrawOrderKeys(rig, anim, fps, expression) : (anim.drawOrder ?? []);
  for (const k of keys) {
    if (k.order.length !== rig.layers.length || k.order.some((n) => !layerNames.has(n)) || new Set(k.order).size !== k.order.length) {
      warnings.push(`Animation "${anim.name}": draw order key at ${k.t}s does not list every layer once; skipped.`);
      continue;
    }
    // Each clip slot keeps its place directly before the first layer it masks.
    const where = new Map(k.order.map((n, i) => [n, i]));
    const before = new Map<number, string[]>();
    for (const c of clipSlots) {
      const at = c.layers.map((n) => where.get(n) as number).sort((x, y) => x - y);
      const contiguous = at[at.length - 1] - at[0] + 1 === at.length;
      if (!contiguous || k.order[at[at.length - 1]] !== c.end) {
        warnings.push(
          `Animation "${anim.name}": draw order key at ${k.t}s moves layers of clip "${c.slot}" apart or changes its last layer; ` +
            'Spine clips a run of slots ending at a fixed slot, so the clip will mask different layers from that key on.',
        );
      }
      const list = before.get(at[0]) ?? [];
      list.push(c.slot);
      before.set(at[0], list);
    }
    const target: string[] = [];
    k.order.forEach((n, i) => {
      for (const c of before.get(i) ?? []) target.push(c);
      target.push(n);
    });
    const seq = target.map((n) => index.get(n));
    if (seq.length !== slotNames.length || seq.some((v) => v === undefined)) {
      warnings.push(`Animation "${anim.name}": draw order key at ${k.t}s could not be mapped onto the exported slots; skipped.`);
      continue;
    }
    const keep = longestIncreasing(seq as number[]);
    const offsets: Json[] = [];
    seq.forEach((setup, pos) => { if (!keep.has(pos)) offsets.push({ slot: target[pos], offset: pos - (setup as number) }); });
    out.push(keyed(k.t, offsets.length > 0 ? { offsets } : {}));
  }
  return out;
}
