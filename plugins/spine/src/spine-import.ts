/**
 * Import a Spine 4.2 project (skeleton JSON + .atlas + PNG pages) into an L2D project folder
 * (rig.json + one PNG per layer image). Coordinates and structure follow
 * src/modules/spine/spine-mapping.ts. Written from the public Spine JSON / atlas documentation.
 */
import { binaryVersion, readSpine40Binary } from './spine-40-binary';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { Skeleton, transformPoint } from '@lithe/core/skeleton';
import { BLEND_MODES, FOLLOW_MIX_PROPERTIES } from '@lithe/core/types';
import type {
  AnimationData, BlendMode, BoneData, BoneInherit, BoundingBoxData, ConstraintTrack, DeformTrack, DrawOrderKey, EventData, EventKey, FollowConstraintData, IkData, Keyframe, LayerData, LayerTrack, Rgba, RigData,
  ClipData, PathConstraintData, PathData, PathPoint, PointData, SkinData, SkinLayerOverride, Track,
} from '@lithe/core/types';
import { imagePathProblem, MAX_MAGNITUDE, nameProblem, validateRig } from '@lithe/core/validate';
import { MAX_FOLLOW_MIX } from '@lithe/core/constraintTracks';
import { parseSpineAtlas, type SpineAtlasPage, type SpineAtlasRegion } from './spine-atlas';
import {
  convertCurve, decodeVertices, deformToRig, extractRegion, influencePosition, l2dWeights,
  mergeColourChannels, parseChannelCurve, parseColour, parseCurve, regionQuad, resolveDrawOrder, type ChannelKey, type Influence, type PixelImage,
} from './spine-import-math';
import { flip, type ConversionReport, type SpineOrigin } from './spine-mapping';

// Studio's Vite server loads this module too; load pngjs as CommonJS directly (like import-layers.ts).
const { PNG } = createRequire(import.meta.url)('pngjs') as typeof import('pngjs');

export interface SpineImportOptions {
  /** Path to the .atlas file. Default: the JSON path with its extension replaced by .atlas. */
  atlas?: string;
  /** Name for the L2D rig. Default: the JSON file's base name. */
  name?: string;
  /** Import bones that use shear or non-normal inheritance approximately (with warnings) instead of failing. */
  lenient?: boolean;
  /** Override the canvas size (otherwise taken from the skeleton header bounds, or computed). */
  canvas?: { width: number; height: number };
  /**
   * Called once the project is written, with where each layer and image came from in the Spine
   * files. Mod projects (spine-mod.ts) keep this to write edits back into the original skeleton.
   */
  onProvenance?: (p: SpineProvenance) => void;
}

/** Where an imported layer / image came from in the original Spine skeleton and atlas. */
export interface SpineProvenance {
  /** L2D point that is Spine's world origin. */
  origin: SpineOrigin;
  /** The Spine skin imported as the base layers ("default", or "base" under the base convention). */
  baseSkin: string;
  /** Layer name -> the slot and attachment key it was made from, and the skin holding it. */
  layers: Record<string, { slot: string; attachment: string; skin: string; region: string; linked: boolean }>;
  /** Image file (relative to rig.json) -> atlas region it was cut from. */
  images: Record<string, string>;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = Record<string, any>;

const isObj = (v: unknown): v is J => v !== null && typeof v === 'object' && !Array.isArray(v);
const numOr = (v: unknown, d: number): number => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const MARGIN = 8;

interface Decoded {
  type: 'region' | 'mesh';
  /** Atlas lookup name. */
  regionName: string;
  vertices: number[];
  uvs: number[];
  triangles: number[];
  weights: number[][];
  /** Distinct L2D bone indices used, in order of first use. */
  bones: number[];
  /** Spine influences per vertex (meshes only), for deform conversion. */
  infl: Influence[][] | null;
}

interface LayerInfo {
  slotIndex: number;
  /** Final (sanitised, unique) L2D layer name. */
  name: string;
  attName: string;
  decoded: Decoded;
  visible: boolean;
  /** True when the attachment exists only in a non-base skin. */
  skinOnly: boolean;
  /** When created from a linkedmesh with shared deform, identifies the root parent mesh. */
  linkedParent?: { skin: string; slot: string; att: string; sharedDeform: boolean };
  /** When created as an alternate-geometry layer for a named skin, records skin and replaced base layer. */
  altSkin?: string;
  replacesLayer?: string;
  /** For a layer made from an attachment only a named skin has: that skin. */
  fromSkin?: string;
}

interface SpineSkin { name: string; attachments: J }

const SUPPORTED = new Set(['region', 'mesh', 'linkedmesh']);
const SLOT_TIMELINES = new Set(['attachment', 'rgba', 'rgb', 'alpha', 'rgba2', 'rgb2']);
const INHERIT_MODES = new Set<unknown>(['normal', 'onlyTranslation', 'noRotationOrReflection', 'noScale', 'noScaleOrReflection']);

function sanitiseName(name: string): string {
  return nameProblem(name) ? `${name}_` : name;
}

function fileSafe(name: string): string {
  const s = name.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').replace(/^\.+/, '_');
  return s === '' ? '_' : s;
}

/**
 * The atlas region an attachment draws. An image-sequence attachment (`sequence: { count, start,
 * digits, setup }`) names its frames `<path><start + frame>`, the number zero-padded to `digits`; L2D
 * has no image sequences, so the setup-pose frame is used (with a warning when `warn` is given).
 */
function regionOf(att: J, key: string, warn?: (m: string) => void): string {
  const base = String(att.path ?? att.name ?? key);
  const seq = att.sequence;
  if (!isObj(seq)) return base;
  const int = (v: unknown, d: number) => (typeof v === 'number' && Number.isInteger(v) && v >= 0 ? v : d);
  const frame = int(seq.start, 1) + int(seq.setup ?? seq.setupIndex, 0);
  const name = base + String(frame).padStart(int(seq.digits, 0), '0');
  warn?.(`attachment "${key}" is an image sequence (${int(seq.count, 1)} frames); only its setup frame "${name}" is imported`);
  return name;
}

/**
 * An animation's deform timelines as skin -> slot -> attachment -> keys, from either layout: Spine 4.0
 * keeps them under `deform`; 4.1 and 4.2 under `attachments` (skin -> slot -> attachment ->
 * { deform, sequence }). The 4.1 binary reader fills both with the same keys; each timeline is taken once.
 */
function deformTimelines(anim: J, animName: string, warn: (m: string) => void): Record<string, Record<string, Record<string, unknown>>> {
  const out: Record<string, Record<string, Record<string, unknown>>> = {};
  const put = (skin: string, slot: string, att: string, keys: unknown) => {
    const bySlot = (out[skin] ??= {});
    const byAtt = (bySlot[slot] ??= {});
    if (!(att in byAtt)) byAtt[att] = keys;
  };
  for (const [skin, bySlot] of Object.entries(isObj(anim.deform) ? anim.deform : {})) {
    for (const [slot, byAtt] of Object.entries(isObj(bySlot) ? bySlot : {})) {
      for (const [att, keys] of Object.entries(isObj(byAtt) ? byAtt : {})) put(skin, slot, att, keys);
    }
  }
  for (const [skin, bySlot] of Object.entries(isObj(anim.attachments) ? anim.attachments : {})) {
    for (const [slot, byAtt] of Object.entries(isObj(bySlot) ? bySlot : {})) {
      for (const [att, timelines] of Object.entries(isObj(byAtt) ? byAtt : {})) {
        if (!isObj(timelines)) continue;
        if (timelines.deform !== undefined) put(skin, slot, att, timelines.deform);
        if (timelines.sequence !== undefined) warn(`animation "${animName}": sequence timeline on slot "${slot}" attachment "${att}" skipped (L2D has no image sequences)`);
      }
    }
  }
  return out;
}

function pageRegions(pages: SpineAtlasPage[]): Map<string, { page: SpineAtlasPage; region: SpineAtlasRegion }> {
  const map = new Map<string, { page: SpineAtlasPage; region: SpineAtlasRegion }>();
  for (const page of pages) for (const region of page.regions) if (!map.has(region.name)) map.set(region.name, { page, region });
  return map;
}

export function importSpineProject(jsonPath: string, outDir: string, options: SpineImportOptions = {}): ConversionReport {
  const warnings: string[] = [];
  const warn = (m: string) => { if (!warnings.includes(m)) warnings.push(m); };

  const rigPath = join(resolve(outDir), 'rig.json');
  if (existsSync(rigPath)) throw new Error(`${rigPath} already exists; refusing to overwrite it`);

  // A 4.0 / 4.1 binary skeleton is read into the same document shape as Spine's JSON.
  const isBinary = extname(jsonPath).toLowerCase() === '.skel';
  const unsupported = (version: unknown) =>
    new Error(`Only Spine 4.1.x / 4.2.x JSON or 4.0.x / 4.1.x binary files can be imported; skeleton.spine is ${JSON.stringify(version)}`);
  let bytes: Uint8Array | undefined;
  if (isBinary) {
    // Check the header version before parsing: other binary layouts would fail mid-read with a less useful error.
    bytes = new Uint8Array(readFileSync(jsonPath));
    const headerVersion = binaryVersion(bytes);
    if (!headerVersion || !/^4\.[01]\./.test(headerVersion)) throw unsupported(headerVersion);
  }
  const doc = (bytes ? readSpine40Binary(bytes) : JSON.parse(readFileSync(jsonPath, 'utf8').replace(/^﻿/, ''))) as J;
  if (!isObj(doc)) throw new Error('Spine JSON: expected an object');
  const header: J = isObj(doc.skeleton) ? doc.skeleton : {};
  const version = header.spine ?? header.version;
  // JSON: 4.1.x (bone inheritance under `transform`) and 4.2.x (`inherit`); both are read below.
  // Binary: 4.0.x / 4.1.x, whose document uses the same field names for what we read.
  const versionOk = typeof version === 'string' && (isBinary ? /^4\.[01]\./.test(version) : /^4\.[12](\.|$)/.test(version));
  if (!versionOk) throw unsupported(version);
  if (!Array.isArray(doc.bones) || doc.bones.length === 0) throw new Error('Spine JSON: "bones" must be a non-empty array');

  // ---- atlas ----
  const atlasPath = options.atlas ?? jsonPath.slice(0, jsonPath.length - extname(jsonPath).length) + '.atlas';
  if (!existsSync(atlasPath)) throw new Error(`Atlas file not found: ${atlasPath}`);
  const pages = parseSpineAtlas(readFileSync(atlasPath, 'utf8'));
  const regions = pageRegions(pages);
  const regionSize = (name: string): [number, number] => {
    const r = regions.get(name);
    if (!r) throw new Error(`Atlas has no region named "${name}"`);
    return [r.region.offsets[2], r.region.offsets[3]];
  };

  // ---- bones ----
  const spineBones = doc.bones as J[];
  const boneIndex = new Map<string, number>();
  spineBones.forEach((b, i) => {
    const p = `bones[${i}]`;
    if (!isObj(b) || typeof b.name !== 'string') throw new Error(`${p}: expected an object with a name`);
    const problem = nameProblem(b.name);
    if (problem) throw new Error(`${p}.name: ${problem}`);
    if (boneIndex.has(b.name)) throw new Error(`${p}: duplicate bone name "${b.name}"`);
    if (b.parent !== undefined && !boneIndex.has(b.parent)) throw new Error(`${p}: parent "${String(b.parent)}" is missing or listed after it`);
    const mode = b.inherit ?? b.transform ?? 'normal';
    if (!INHERIT_MODES.has(mode)) throw new Error(`${p} ("${b.name}"): unknown inheritance mode "${String(mode)}"`);
    if (b.skin === true) warn(`bone "${b.name}" is skin-required in Spine; it is imported as an always-active bone`);
    boneIndex.set(b.name, i);
  });
  const makeBones = (origin: SpineOrigin): BoneData[] => spineBones.map((b) => {
    const x = numOr(b.x, 0), y = numOr(b.y, 0);
    const root = b.parent === undefined;
    return {
      name: b.name, parent: root ? null : (b.parent as string),
      x: root ? x + origin.x : x, y: root ? origin.y - y : flip(y),
      rotation: flip(numOr(b.rotation, 0)), scaleX: numOr(b.scaleX, 1), scaleY: numOr(b.scaleY, 1), length: numOr(b.length, 0),
      // Shear angles reflect like rotation under the y flip.
      ...(numOr(b.shearX, 0) !== 0 ? { shearX: flip(numOr(b.shearX, 0)) } : {}),
      ...(numOr(b.shearY, 0) !== 0 ? { shearY: flip(numOr(b.shearY, 0)) } : {}),
      ...((b.inherit ?? b.transform ?? 'normal') !== 'normal' ? { inherit: (b.inherit ?? b.transform) as BoneInherit } : {}),
    };
  });

  // ---- skins ----
  const skinList: SpineSkin[] = [];
  if (Array.isArray(doc.skins)) {
    for (const s of doc.skins) if (isObj(s) && typeof s.name === 'string') skinList.push({ name: s.name, attachments: isObj(s.attachments) ? s.attachments : {} });
  } else if (isObj(doc.skins)) {
    for (const [name, s] of Object.entries(doc.skins)) skinList.push({ name, attachments: isObj(s) ? (isObj((s as J).attachments) ? (s as J).attachments : s) : {} });
  }
  const skinByName = new Map(skinList.map((s) => [s.name, s]));
  const defaultSkin = skinByName.get('default');
  const defaultEmpty = !defaultSkin || Object.values(defaultSkin.attachments).every((slot) => !isObj(slot) || Object.keys(slot).length === 0);
  const baseConvention = skinByName.has('base') && defaultEmpty;
  const baseSkin = baseConvention ? skinByName.get('base') : defaultSkin;
  const baseSkinName = baseConvention ? 'base' : 'default';
  if (!baseSkin) warn('the file has no "default" skin, so no layers have a base image; every layer is created hidden from the other skins');

  const getAtt = (skin: SpineSkin | undefined, slot: string, key: string): J | undefined => {
    const att = skin?.attachments?.[slot]?.[key];
    if (!isObj(att)) return undefined;
    return SUPPORTED.has(att.type ?? 'region') ? att : undefined;
  };
  const firstKey = (skin: SpineSkin | undefined, slot: string): string | undefined => {
    const m = skin?.attachments?.[slot];
    if (!isObj(m)) return undefined;
    return Object.keys(m).find((k) => getAtt(skin, slot, k));
  };

  const resolveLinkedMesh = (
    skin: SpineSkin | undefined,
    slot: string,
    key: string,
    att: J,
  ): { parentAtt: J; parentSkin: string; parentKey: string; sharedDeform: boolean } | null => {
    let curSkin = skin;
    let curAtt = att;
    let curKey = key;
    let sharedDeform = true;
    const visited = new Set<string>([`${skin?.name ?? ''}/${slot}/${key}`]);
    while ((curAtt.type ?? 'region') === 'linkedmesh') {
      const flag = curAtt.timelines ?? curAtt.deform;
      if (flag === false) sharedDeform = false;
      const targetSkinName = typeof curAtt.skin === 'string' && curAtt.skin !== '' ? curAtt.skin : (baseConvention ? baseSkinName : 'default');
      const targetSkin = skinByName.get(targetSkinName) ?? (targetSkinName === 'default' ? baseSkin : undefined);
      const parentKey = typeof curAtt.parent === 'string' ? curAtt.parent : '';
      if (!targetSkin || !parentKey) return null;
      const visitId = `${targetSkin.name}/${slot}/${parentKey}`;
      if (visited.has(visitId)) return null;
      visited.add(visitId);
      const nextAtt = targetSkin.attachments?.[slot]?.[parentKey];
      if (!isObj(nextAtt)) return null;
      curSkin = targetSkin;
      curAtt = nextAtt;
      curKey = parentKey;
    }
    if ((curAtt.type ?? 'region') !== 'mesh') return null;
    return { parentAtt: curAtt, parentSkin: curSkin?.name ?? baseSkinName, parentKey: curKey, sharedDeform };
  };

  let attachmentColourIgnored = false;
  const darkSlots = new Set<string>();
  const isDefaultColour = (c: unknown) => c === undefined || (typeof c === 'string' && /^f{6}(f{2})?$/i.test(c));
  for (const skin of skinList) {
    for (const [slot, atts] of Object.entries(skin.attachments)) {
      if (!isObj(atts)) continue;
      for (const [key, att] of Object.entries(atts)) {
        if (!isObj(att)) continue;
        const type = att.type ?? 'region';
        if (type === 'point' || type === 'boundingbox' || type === 'clipping' || type === 'path') {
          if (skin !== baseSkin) warn(`skin "${skin.name}" slot "${slot}" attachment "${key}": ${type} skipped (only the base skin is imported)`);
        } else if (type === 'linkedmesh') {
          if (!resolveLinkedMesh(skin, slot, key, att)) {
            warn(`skin "${skin.name}" slot "${slot}" attachment "${key}": linkedmesh parent "${String(att.parent)}" could not be resolved; skipped`);
          } else if (!isDefaultColour(att.color)) attachmentColourIgnored = true;
        } else if (!SUPPORTED.has(type)) {
          warn(`skin "${skin.name}" slot "${slot}" attachment "${key}": ${String(type)} attachments are not supported; skipped`);
        } else if (!isDefaultColour(att.color)) attachmentColourIgnored = true;
      }
    }
  }

  // ---- slots ----
  const slots = (Array.isArray(doc.slots) ? doc.slots : []) as J[];
  /** Slot setup colour (all of a slot's layers share it). */
  const slotColour: Rgba[] = [];
  const slotBlend: (BlendMode | undefined)[] = [];
  const slotBone: number[] = slots.map((s, i) => {
    if (!isObj(s) || typeof s.name !== 'string') throw new Error(`slots[${i}]: expected an object with a name`);
    const bi = boneIndex.get(s.bone);
    if (bi === undefined) throw new Error(`slots[${i}] ("${s.name}"): unknown bone "${String(s.bone)}"`);
    if (s.dark !== undefined) darkSlots.add(s.name);
    const blend = BLEND_MODES.find((mode) => mode === s.blend);
    if (blend === undefined && s.blend !== undefined) warn(`slot "${s.name}": unknown blend mode ${String(s.blend)}, using normal`);
    slotBlend.push(blend);
    slotColour.push(parseColour(s.color, true) ?? [1, 1, 1, 1]);
    return bi;
  });
  const slotIndexByName = new Map(slots.map((s, i) => [s.name as string, i]));

  // ---- decode helper (needs a skeleton) ----
  const decode = (
    att: J, key: string, bone: number, world: (b: number) => import('@lithe/core/types').Mat2D, where: string,
    skin?: SpineSkin, slotName?: string,
  ): Decoded => {
    const regionName = regionOf(att, key, warn);
    let meshAtt = att;
    if (att.type === 'linkedmesh') {
      const resolved = resolveLinkedMesh(skin ?? baseSkin, slotName ?? '', key, att);
      if (!resolved) throw new Error(`${where}: linkedmesh parent "${String(att.parent)}" could not be resolved`);
      meshAtt = resolved.parentAtt;
    }
    if (meshAtt.type === 'mesh') {
      if (!Array.isArray(meshAtt.uvs) || !Array.isArray(meshAtt.triangles) || !Array.isArray(meshAtt.vertices)) throw new Error(`${where}: mesh needs uvs, triangles and vertices`);
      const infl = decodeVertices(meshAtt.vertices, meshAtt.uvs.length, bone, where);
      const n = infl.length;
      if ((meshAtt.triangles as number[]).some((t) => !Number.isInteger(t) || t < 0 || t >= n)) throw new Error(`${where}: triangle index out of range`);
      const vertices: number[] = [];
      for (const list of infl) vertices.push(...influencePosition(list, world));
      const weights = infl.map(l2dWeights);
      const bones: number[] = [];
      for (const w of weights) for (let k = 0; k < w.length; k += 2) if (!bones.includes(w[k])) bones.push(w[k]);
      return { type: 'mesh', regionName, vertices, uvs: meshAtt.uvs.slice(), triangles: meshAtt.triangles.slice(), weights, bones, infl };
    }
    const [ow, oh] = regionSize(regionName);
    const q = regionQuad({
      x: numOr(att.x, 0), y: numOr(att.y, 0), rotation: numOr(att.rotation, 0), scaleX: numOr(att.scaleX, 1), scaleY: numOr(att.scaleY, 1),
      width: numOr(att.width, ow), height: numOr(att.height, oh),
    }, world(bone));
    return { type: 'region', regionName, ...q, weights: [[bone, 1], [bone, 1], [bone, 1], [bone, 1]], bones: [bone], infl: null };
  };

  // ---- origin and canvas ----
  let bx: number, by: number, bw: number, bh: number;
  if (numOr(header.width, 0) > 0 && numOr(header.height, 0) > 0) {
    bx = numOr(header.x, 0); by = numOr(header.y, 0); bw = header.width; bh = header.height;
  } else {
    // No usable header bounds: compute from setup attachments and bone origins, in a provisional frame.
    const sk = new Skeleton({ version: 1, name: 'tmp', width: 1, height: 1, bones: makeBones({ x: 0, y: 0 }), layers: [], animations: [] });
    const xs: number[] = [], ys: number[] = [];
    for (const m of sk.setupWorld) { xs.push(m[4]); ys.push(m[5]); }
    slots.forEach((slot, i) => {
      if (slot.attachment === undefined) return;
      const att = getAtt(baseSkin, slot.name, slot.attachment);
      if (!att) return;
      if (att.type === 'linkedmesh' && !resolveLinkedMesh(baseSkin, slot.name, slot.attachment, att)) return;
      const d = decode(att, slot.attachment, slotBone[i], (b) => sk.setupWorld[b], `slot "${slot.name}"`, baseSkin, slot.name);
      for (let k = 0; k < d.vertices.length; k += 2) { xs.push(d.vertices[k]); ys.push(d.vertices[k + 1]); }
    });
    const minX = Math.min(...xs) - MARGIN, maxX = Math.max(...xs) + MARGIN, minY = Math.min(...ys) - MARGIN, maxY = Math.max(...ys) + MARGIN;
    // Provisional L2D (x, y) = Spine (x, -y).
    bx = minX; by = -maxY; bw = maxX - minX; bh = maxY - minY;
    warn('the skeleton header has no bounds; the canvas was computed from the setup pose with a margin');
  }
  if (options.canvas) { bw = options.canvas.width; bh = options.canvas.height; }
  const origin: SpineOrigin = { x: -bx, y: by + bh };
  const width = bw, height = bh;

  const rigBones = makeBones(origin);
  const skeleton = new Skeleton({ version: 1, name: 'tmp', width, height, bones: rigBones, layers: [], animations: [] });
  const world = (b: number) => skeleton.setupWorld[b];

  const points: PointData[] = [];
  const boundingBoxes: BoundingBoxData[] = [];
  const attachmentName = (items: { name: string }[], key: string) => {
    const base = sanitiseName(key);
    let name = base;
    for (let suffix = 2; items.some((item) => item.name === name); suffix++) name = `${base}_${suffix}`;
    return name;
  };
  for (const [slot, entries] of Object.entries(baseSkin?.attachments ?? {})) {
    if (!isObj(entries)) continue;
    const si = slotIndexByName.get(slot);
    for (const [key, att] of Object.entries(entries)) {
      if (!isObj(att) || (att.type !== 'point' && att.type !== 'boundingbox')) continue;
      const where = `skin "${baseSkinName}" slot "${slot}" attachment "${key}"`;
      if (si === undefined) { warn(`${where}: ${att.type} skipped (unknown slot)`); continue; }
      const bi = slotBone[si];
      const bone = rigBones[bi].name;
      if (att.type === 'point') {
        points.push({ name: attachmentName(points, key), bone, x: numOr(att.x, 0),
          y: flip(numOr(att.y, 0)), rotation: flip(numOr(att.rotation, 0)) });
        continue;
      }
      try {
        const count = att.vertexCount;
        if (!Number.isInteger(count) || count < 3 || !Array.isArray(att.vertices)) throw new Error('expected at least three vertices');
        const weighted = att.vertices.length !== 2 * count;
        const influences = decodeVertices(att.vertices, 2 * count, bi, where);
        const corners = influences.map((list) => {
          if (!weighted) return { bone, x: list[0].x, y: flip(list[0].y) };
          const [x, y] = transformPoint(skeleton.bindInverse[bi], ...influencePosition(list, world));
          return { bone, x, y };
        });
        if (weighted) warn(`${where}: weighted bounding box flattened to the slot bone in the setup pose`);
        boundingBoxes.push({ name: attachmentName(boundingBoxes, key), points: corners });
      } catch (error) {
        warn(`${where}: boundingbox skipped (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }

  // ---- layers from the base skin ----
  // One layer per (slot, base-skin attachment). The slot's setup attachment is called like the slot and
  // is visible; the others are `<slot>~<attachment>` and hidden. With no setup attachment every layer
  // is hidden and the one named like the slot (else the first) takes the slot's name.
  const usedNames = new Set<string>();
  const uniqueName = (want: string): string => {
    const base = sanitiseName(want);
    let name = base;
    for (let n = 2; usedNames.has(name); n++) name = `${base}_${n}`;
    usedNames.add(name);
    return name;
  };
  const slotLayers = new Map<number, LayerInfo[]>();
  const plans: { slot: number; keys: string[]; setupKey: string | undefined }[] = [];
  slots.forEach((slot, i) => {
    const m = baseSkin?.attachments?.[slot.name];
    const keys = isObj(m) ? Object.keys(m).filter((k) => {
      const att = getAtt(baseSkin, slot.name, k);
      if (!att) return false;
      if (att.type === 'linkedmesh' && !resolveLinkedMesh(baseSkin, slot.name, k, att)) return false;
      if (k === slot.attachment || regions.has(regionOf(att, k))) return true;
      warn(`slot "${slot.name}" attachment "${k}": the atlas has no region "${regionOf(att, k)}"; no layer was made for it`);
      return false;
    }) : [];
    if (keys.length === 0) return;
    const setupKey = slot.attachment !== undefined && keys.includes(slot.attachment) ? slot.attachment : undefined;
    const primary = setupKey ?? (keys.includes(slot.name) ? slot.name : keys[0]);
    plans.push({ slot: i, keys: [primary, ...keys.filter((k) => k !== primary)], setupKey });
  });
  for (const plan of plans) {
    const slot = slots[plan.slot];
    const name = uniqueName(slot.name);
    if (name !== slot.name) warn(`slot name "${slot.name}" is not allowed as an L2D name; the layer is called "${name}"`);
    const att = getAtt(baseSkin, slot.name, plan.keys[0])!;
    const linked0 = att.type === 'linkedmesh' ? resolveLinkedMesh(baseSkin, slot.name, plan.keys[0], att) : null;
    slotLayers.set(plan.slot, [{
      slotIndex: plan.slot, name, attName: plan.keys[0], skinOnly: false, visible: plan.keys[0] === plan.setupKey,
      decoded: decode(att, plan.keys[0], slotBone[plan.slot], world, `slot "${slot.name}"`, baseSkin, slot.name),
      ...(linked0 ? { linkedParent: { skin: linked0.parentSkin, slot: slot.name, att: linked0.parentKey, sharedDeform: linked0.sharedDeform } } : {}),
    }]);
  }
  for (const plan of plans) {
    const slot = slots[plan.slot];
    for (const key of plan.keys.slice(1)) {
      const att = getAtt(baseSkin, slot.name, key)!;
      const linked = att.type === 'linkedmesh' ? resolveLinkedMesh(baseSkin, slot.name, key, att) : null;
      slotLayers.get(plan.slot)!.push({
        slotIndex: plan.slot, name: uniqueName(`${slot.name}~${key}`), attName: key, skinOnly: false, visible: key === plan.setupKey,
        decoded: decode(att, key, slotBone[plan.slot], world, `slot "${slot.name}" attachment "${key}"`, baseSkin, slot.name),
        ...(linked ? { linkedParent: { skin: linked.parentSkin, slot: slot.name, att: linked.parentKey, sharedDeform: linked.sharedDeform } } : {}),
      });
    }
  }

  // ---- image file names ----
  const files = new Map<string, string>();
  const used = new Map<string, string>();
  const fileFor = (regionName: string): string => {
    const have = files.get(regionName);
    if (have) return have;
    regionSize(regionName); // throws when missing
    const stem = fileSafe(regionName);
    let candidate = `${stem}.png`;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${stem}_${n}.png`;
    used.set(candidate.toLowerCase(), regionName);
    files.set(regionName, candidate);
    return candidate;
  };

  const sameGeometry = (a: Decoded, b: Decoded): boolean =>
    a.vertices.length === b.vertices.length && a.vertices.every((v, i) => Math.abs(v - b.vertices[i]) < 1e-3) &&
    a.uvs.length === b.uvs.length && a.uvs.every((v, i) => Math.abs(v - b.uvs[i]) < 1e-6) &&
    a.triangles.length === b.triangles.length && a.triangles.every((v, i) => v === b.triangles[i]);

  // ---- skins ----
  const outSkins: SkinData[] = [];
  const skinOverrides: Record<string, SkinLayerOverride>[] = [];
  const skipped = new Set([baseSkinName]);
  if (baseConvention) skipped.add('default');
  for (const skin of skinList) {
    if (skipped.has(skin.name)) continue;
    const overrides: Record<string, SkinLayerOverride> = {};
    slots.forEach((slot, i) => {
      let group = slotLayers.get(i);
      let layer = group?.[0];
      const ownKey = layer && getAtt(skin, slot.name, layer.attName) ? layer.attName : undefined;
      const key = ownKey ?? slot.attachment ?? firstKey(skin, slot.name);
      const att = key !== undefined ? getAtt(skin, slot.name, key) : undefined;
      if (!att || key === undefined) {
        // Missing in this skin: Spine falls back to the default skin, except under the base convention where default is empty.
        if (layer && layer.visible && baseConvention) overrides[layer.name] = { visible: false };
        return;
      }
      if (att.type === 'linkedmesh' && !resolveLinkedMesh(skin, slot.name, key, att)) return;
      const d = decode(att, key, slotBone[i], world, `skin "${skin.name}" slot "${slot.name}"`, skin, slot.name);
      const linked = att.type === 'linkedmesh' ? resolveLinkedMesh(skin, slot.name, key, att) : null;
      const linkedInfo = linked ? { linkedParent: { skin: linked.parentSkin, slot: slot.name, att: linked.parentKey, sharedDeform: linked.sharedDeform } } : {};
      if (!layer) {
        layer = { slotIndex: i, name: uniqueName(slot.name), attName: key, decoded: d, visible: false, skinOnly: true, fromSkin: skin.name, ...linkedInfo };
        group = [layer];
        slotLayers.set(i, group);
        overrides[layer.name] = { visible: true };
        return;
      }
      if (!sameGeometry(d, layer.decoded)) {
        const altLayer: LayerInfo = {
          slotIndex: i,
          name: uniqueName(`${slot.name}~${skin.name}~${key}`),
          attName: key,
          decoded: d,
          visible: false,
          skinOnly: true,
          altSkin: skin.name,
          replacesLayer: layer.name,
          ...linkedInfo,
        };
        group!.push(altLayer);
        if (layer.visible) overrides[layer.name] = { visible: false };
        overrides[altLayer.name] = { visible: true };
      } else {
        const o: SkinLayerOverride = {};
        if (!layer.visible && layer.skinOnly) o.visible = true;
        if (d.regionName !== layer.decoded.regionName) o.image = fileFor(d.regionName);
        if (o.image !== undefined || o.visible !== undefined) overrides[layer.name] = o;
      }
      for (const other of group!.slice(1)) {
        if (other.skinOnly) continue;
        const oa = getAtt(skin, slot.name, other.attName);
        if (!oa) continue;
        if (oa.type === 'linkedmesh' && !resolveLinkedMesh(skin, slot.name, other.attName, oa)) continue;
        const region = regionOf(oa, other.attName);
        if (!regions.has(region)) continue;
        const od = decode(oa, other.attName, slotBone[i], world, `skin "${skin.name}" slot "${slot.name}" attachment "${other.attName}"`, skin, slot.name);
        if (!sameGeometry(od, other.decoded)) {
          const ol = oa.type === 'linkedmesh' ? resolveLinkedMesh(skin, slot.name, other.attName, oa) : null;
          const altOther: LayerInfo = {
            slotIndex: i,
            name: uniqueName(`${slot.name}~${skin.name}~${other.attName}`),
            attName: other.attName,
            decoded: od,
            visible: false,
            skinOnly: true,
            altSkin: skin.name,
            replacesLayer: other.name,
            ...(ol ? { linkedParent: { skin: ol.parentSkin, slot: slot.name, att: ol.parentKey, sharedDeform: ol.sharedDeform } } : {}),
          };
          group!.push(altOther);
          if (other.visible) overrides[other.name] = { visible: false };
          overrides[altOther.name] = { visible: true };
        } else if (region !== other.decoded.regionName) {
          overrides[other.name] = { image: fileFor(region) };
        }
      }
    });
    skinOverrides.push(overrides);
    outSkins.push({ name: sanitiseName(skin.name), layers: overrides });
  }
  const layerInfos: LayerInfo[] = [];
  slots.forEach((_, i) => layerInfos.push(...(slotLayers.get(i) ?? [])));

  const outLayers: LayerData[] = layerInfos.map((l) => {
    const d = l.decoded;
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let k = 0; k < d.vertices.length; k += 2) {
      minX = Math.min(minX, d.vertices[k]); maxX = Math.max(maxX, d.vertices[k]);
      minY = Math.min(minY, d.vertices[k + 1]); maxY = Math.max(maxY, d.vertices[k + 1]);
    }
    const layer: LayerData = {
      name: l.name, image: fileFor(d.regionName), x: minX, y: minY, width: maxX - minX, height: maxY - minY,
      bones: d.bones.map((b) => rigBones[b].name),
      mesh: { vertices: d.vertices, uvs: d.uvs, triangles: d.triangles, weights: d.weights },
    };
    if (!l.visible) layer.visible = false;
    const c = slotColour[l.slotIndex];
    if (c.some((v) => v !== 1)) layer.color = [c[0], c[1], c[2], c[3]];
    const blend = slotBlend[l.slotIndex];
    if (blend !== undefined && blend !== 'normal') layer.blend = blend;
    return layer;
  });
  if (attachmentColourIgnored) warn('attachment colours are ignored');

  // ---- clipping attachments (base skin) ----
  const clips: ClipData[] = [];
  const clippedLayers = new Set<string>();
  const heaviestBonePoint = (list: Influence[], fallbackBone: number): PathPoint => {
    let best = list[0];
    for (const inf of list) if (inf.weight > best.weight) best = inf;
    const [wx, wy] = influencePosition(list, world);
    const [lx, ly] = transformPoint(skeleton.bindInverse[best.bone], wx, wy);
    return { bone: rigBones[best.bone ?? fallbackBone].name, x: lx, y: ly };
  };
  for (let si = 0; si < slots.length; si++) {
    const slot = slots[si];
    const entries = baseSkin?.attachments?.[slot.name];
    if (!isObj(entries)) continue;
    for (const [key, att] of Object.entries(entries)) {
      if (!isObj(att) || att.type !== 'clipping') continue;
      const where = `skin "${baseSkinName}" slot "${slot.name}" attachment "${key}"`;
      const endName = typeof att.end === 'string' && att.end !== '' ? att.end : undefined;
      const ei = endName !== undefined ? slotIndexByName.get(endName) : slots.length - 1;
      if (ei === undefined) { warn(`${where}: clipping end slot "${String(att.end)}" not found; skipped`); continue; }
      if (ei <= si) { warn(`${where}: clipping end slot "${slots[ei].name}" is not after "${slot.name}"; skipped`); continue; }
      const count = att.vertexCount;
      if (!Number.isInteger(count) || count < 3 || !Array.isArray(att.vertices)) {
        warn(`${where}: clipping skipped (expected at least three vertices)`);
        continue;
      }
      const bi = slotBone[si];
      const bone = rigBones[bi].name;
      const weighted = att.vertices.length !== 2 * count;
      let corners: PathPoint[];
      try {
        const influences = decodeVertices(att.vertices, 2 * count, bi, where);
        corners = influences.map((list) =>
          weighted ? heaviestBonePoint(list, bi) : { bone, x: list[0].x, y: flip(list[0].y) },
        );
      } catch (error) {
        warn(`${where}: clipping skipped (${error instanceof Error ? error.message : String(error)})`);
        continue;
      }
      if (weighted) warn(`${where}: weighted clipping polygon attached each corner to its heaviest bone`);
      const targetLayers: string[] = [];
      let overlapCount = 0;
      for (let j = si + 1; j <= ei; j++) {
        for (const l of slotLayers.get(j) ?? []) {
          if (clippedLayers.has(l.name)) overlapCount++;
          else targetLayers.push(l.name);
        }
      }
      if (overlapCount > 0) warn(`${where}: clipping range overlaps an earlier clip (${overlapCount} layer(s) kept on the first clip)`);
      if (targetLayers.length === 0) { warn(`${where}: clipping range contains no unclipped layers; skipped`); continue; }
      for (const ln of targetLayers) clippedLayers.add(ln);
      clips.push({ name: attachmentName(clips, key), points: corners, layers: targetLayers });
    }
  }

  // ---- path attachments (base skin) ----
  interface ImportedPath {
    name: string;
    closed: boolean;
    points: PathPoint[];
    totalLength: number;
    weighted: boolean;
    where: string;
  }
  const cubicBezierArcLength = (influences: Influence[][], closed: boolean): number => {
    const anchors = Math.floor(influences.length / 3);
    if (anchors < 2) return 0;
    const pos = (idx: number) => influencePosition(influences[idx], world);
    const segCount = closed ? anchors : anchors - 1;
    const steps = 16;
    let total = 0;
    for (let s = 0; s < segCount; s++) {
      const next = (s + 1) % anchors;
      const [x0, y0] = pos(s * 3 + 1);
      const [x1, y1] = pos(s * 3 + 2);
      const [x2, y2] = pos(next * 3);
      const [x3, y3] = pos(next * 3 + 1);
      let px = x0, py = y0;
      for (let i = 1; i <= steps; i++) {
        const u = i / steps;
        const m = 1 - u;
        const x = m * m * m * x0 + 3 * m * m * u * x1 + 3 * m * u * u * x2 + u * u * u * x3;
        const y = m * m * m * y0 + 3 * m * m * u * y1 + 3 * m * u * u * y2 + u * u * u * y3;
        total += Math.hypot(x - px, y - py);
        px = x; py = y;
      }
    }
    return total;
  };
  const slotPathMap = new Map<string, ImportedPath>();
  for (let si = 0; si < slots.length; si++) {
    const slot = slots[si];
    const entries = baseSkin?.attachments?.[slot.name];
    if (!isObj(entries)) continue;
    const pref = typeof slot.attachment === 'string' && isObj(entries[slot.attachment]) && entries[slot.attachment].type === 'path'
      ? [slot.attachment, ...Object.keys(entries).filter((k) => k !== slot.attachment)]
      : Object.keys(entries);
    for (const key of pref) {
      const att = entries[key];
      if (!isObj(att) || att.type !== 'path') continue;
      const where = `skin "${baseSkinName}" slot "${slot.name}" attachment "${key}"`;
      if (slotPathMap.has(slot.name)) {
        warn(`${where}: path attachment has no path constraint targeting it (slot "${slot.name}" already uses another path); skipped`);
        continue;
      }
      const count = att.vertexCount;
      if (!Number.isInteger(count) || count < 6 || count % 3 !== 0 || !Array.isArray(att.vertices)) {
        warn(`${where}: path skipped (expected vertexCount to be a multiple of 3 and >= 6)`);
        continue;
      }
      const bi = slotBone[si];
      const bone = rigBones[bi].name;
      const weighted = att.vertices.length !== 2 * count;
      try {
        const influences = decodeVertices(att.vertices, 2 * count, bi, where);
        // Spine cubic Bezier path vertices are [inHandle, anchor, outHandle] triples; sample anchor points (indices 1, 4, 7, ...).
        const pts: PathPoint[] = [];
        for (let k = 1; k < influences.length; k += 3) {
          const list = influences[k];
          pts.push(weighted ? heaviestBonePoint(list, bi) : { bone, x: list[0].x, y: flip(list[0].y) });
        }
        // Per Spine JSON format docs, `lengths` entries are cumulative from path start to each curve end.
        const lengths: number[] = Array.isArray(att.lengths) ? att.lengths.filter((v: unknown) => typeof v === 'number' && Number.isFinite(v)) : [];
        const lastLen = lengths.length > 0 ? lengths[lengths.length - 1] : 0;
        const totalLength = lastLen > 0 ? lastLen : cubicBezierArcLength(influences, att.closed === true);
        slotPathMap.set(slot.name, { name: key, closed: att.closed === true, points: pts, totalLength, weighted, where });
      } catch (error) {
        warn(`${where}: path skipped (${error instanceof Error ? error.message : String(error)})`);
      }
    }
  }

  // ---- events ----
  const events: EventData[] = [];
  const eventNameMap = new Map<string, string>();
  if (isObj(doc.events)) {
    const usedEventNames = new Set<string>();
    for (const [rawName, rawDef] of Object.entries(doc.events)) {
      if (!isObj(rawDef)) continue;
      let evName = sanitiseName(rawName);
      while (usedEventNames.has(evName)) evName += '_';
      usedEventNames.add(evName);
      eventNameMap.set(rawName, evName);
      const ev: EventData = { name: evName };
      if (typeof rawDef.int === 'number' && Number.isInteger(rawDef.int) && rawDef.int !== 0) ev.int = rawDef.int;
      if (typeof rawDef.float === 'number' && Number.isFinite(rawDef.float) && rawDef.float !== 0) ev.float = rawDef.float;
      if (typeof rawDef.string === 'string' && rawDef.string !== '') ev.string = rawDef.string;
      if (typeof rawDef.audio === 'string' && rawDef.audio !== '') {
        const prob = imagePathProblem(rawDef.audio);
        if (prob) warn(`event "${rawName}": audio path ${prob}; omitted`);
        else ev.audio = rawDef.audio;
      }
      if (typeof rawDef.volume === 'number' && Number.isFinite(rawDef.volume)) {
        const vol = Math.max(0, Math.min(1, rawDef.volume));
        if (vol !== 1) ev.volume = vol;
      }
      if (typeof rawDef.balance === 'number' && Number.isFinite(rawDef.balance)) {
        const bal = Math.max(-1, Math.min(1, rawDef.balance));
        if (bal !== 0) ev.balance = bal;
      }
      events.push(ev);
    }
  }

  // ---- animations ----
  const animations: AnimationData[] = [];
  const anims = Object.entries(isObj(doc.animations) ? doc.animations : {});
  const maxTime = (v: unknown): number => {
    let m = 0;
    const walk = (x: unknown) => {
      if (Array.isArray(x)) { for (const e of x) walk(e); return; }
      if (!isObj(x)) return;
      if (typeof x.time === 'number' && Number.isFinite(x.time)) m = Math.max(m, x.time);
      for (const val of Object.values(x)) if (val !== null && typeof val === 'object') walk(val);
    };
    walk(v);
    return m;
  };
  type Comp = { prop: Track['prop']; value: (k: J) => number; out: (v: number) => number; comp: 0 | 1 };
  const timelines: Record<string, Comp[]> = {
    rotate: [{ prop: 'rotation', value: (k) => numOr(k.value ?? k.angle, 0), out: flip, comp: 0 }],
    translate: [
      { prop: 'x', value: (k) => numOr(k.x, 0), out: (v) => v, comp: 0 },
      { prop: 'y', value: (k) => numOr(k.y, 0), out: flip, comp: 1 },
    ],
    scale: [
      { prop: 'scaleX', value: (k) => numOr(k.x, 1), out: (v) => v, comp: 0 },
      { prop: 'scaleY', value: (k) => numOr(k.y, 1), out: (v) => v, comp: 1 },
    ],
    shear: [
      { prop: 'shearX', value: (k) => numOr(k.x, 0), out: flip, comp: 0 },
      { prop: 'shearY', value: (k) => numOr(k.y, 0), out: flip, comp: 1 },
    ],
    // Per-axis timelines carry a single `value`.
    translatex: [{ prop: 'x', value: (k) => numOr(k.value, 0), out: (v) => v, comp: 0 }],
    translatey: [{ prop: 'y', value: (k) => numOr(k.value, 0), out: flip, comp: 0 }],
    scalex: [{ prop: 'scaleX', value: (k) => numOr(k.value, 1), out: (v) => v, comp: 0 }],
    scaley: [{ prop: 'scaleY', value: (k) => numOr(k.value, 1), out: (v) => v, comp: 0 }],
    shearx: [{ prop: 'shearX', value: (k) => numOr(k.value, 0), out: flip, comp: 0 }],
    sheary: [{ prop: 'shearY', value: (k) => numOr(k.value, 0), out: flip, comp: 0 }],
  };
  /** The value that means "same as setup" for a property (tracks that never leave it are dropped). */
  const neutral = (prop: Track['prop']): number => (prop === 'scaleX' || prop === 'scaleY' ? 1 : 0);
  const sortKeys = (arr: unknown): J[] => (Array.isArray(arr) ? (arr.filter(isObj) as J[]) : [])
    .map((k, i) => ({ k, i })).sort((a, b) => numOr(a.k.time, 0) - numOr(b.k.time, 0) || a.i - b.i).map((e) => e.k)
    .filter((k, i, all) => i === 0 || numOr(k.time, 0) > numOr(all[i - 1].time, 0));

  for (const [animName, animRaw] of anims) {
    const anim: J = isObj(animRaw) ? animRaw : {};
    const name = sanitiseName(animName);
    if (name !== animName) warn(`animation name "${animName}" is not allowed as an L2D name; imported as "${name}"`);
    const tracks: Track[] = [];
    for (const [boneName, tl] of Object.entries(isObj(anim.bones) ? anim.bones : {})) {
      if (!boneIndex.has(boneName)) { warn(`animation "${animName}": timelines for unknown bone "${boneName}" skipped`); continue; }
      for (const [type, arr] of Object.entries(isObj(tl) ? tl : {})) {
        const comps = timelines[type];
        if (!comps) {
          warn(`animation "${animName}": ${type} timeline on bone "${boneName}" is not supported and was skipped`);
          continue;
        }
        const keys = sortKeys(arr);
        if (keys.length === 0) continue;
        for (const c of comps) {
          let clamped = 0;
          const out: Keyframe[] = keys.map((k, i) => {
            const t = numOr(k.time, 0);
            // Spine allows any value; animators park bones absurdly far away to hide them. Keep them far, but inside L2D's limit.
            const raw = c.out(c.value(k));
            const v = Math.max(-MAX_MAGNITUDE, Math.min(MAX_MAGNITUDE, raw));
            if (v !== raw) clamped++;
            const key: Keyframe = { t, v };
            if (i < keys.length - 1) {
              const n = keys[i + 1];
              const curve = convertCurve(parseCurve(k, c.comp), t, c.value(k), numOr(n.time, 0), c.value(n));
              if (curve !== 'linear') key.curve = curve;
            }
            return key;
          });
          if (clamped) warn(`animation "${animName}": ${clamped} ${c.prop} key(s) on bone "${boneName}" were beyond +-${MAX_MAGNITUDE} and were clamped to it`);
          // Spine files often key every property on every bone; keep only tracks that do something.
          if (out.every((k) => Math.abs(k.v - neutral(c.prop)) < 1e-6)) continue;
          if (tracks.some((x) => x.bone === boneName && x.prop === c.prop)) {
            warn(`animation "${animName}": bone "${boneName}" has two timelines for ${c.prop}; the later one was skipped`);
            continue;
          }
          tracks.push({ bone: boneName, prop: c.prop, keys: out });
        }
      }
    }

    const deforms: DeformTrack[] = [];
    for (const [skinName, bySlot] of Object.entries(deformTimelines(anim, animName, warn))) {
      if (skinName !== baseSkinName) {
        warn(`animation "${animName}": deform timelines of skin "${skinName}" skipped (only the base skin's meshes are deformable)`);
        continue;
      }
      for (const [slotName, byAtt] of Object.entries(isObj(bySlot) ? bySlot : {})) {
        for (const [attName, rawKeys] of Object.entries(isObj(byAtt) ? byAtt : {})) {
          const si = slotIndexByName.get(slotName);
          const layer = si === undefined ? undefined : slotLayers.get(si)?.find((l) => l.attName === attName);
          if (!layer) {
            warn(`animation "${animName}": deform on slot "${slotName}" attachment "${attName}" skipped (no mesh layer for that attachment)`);
            continue;
          }
          if (!layer.decoded.infl) {
            warn(`animation "${animName}": deform on region attachment "${attName}" skipped`);
            continue;
          }
          const keys = sortKeys(rawKeys);
          if (keys.length === 0) continue;
          const infl = layer.decoded.infl;
          const dk = keys.map((k, i) => {
            const flat: number[] = Array.isArray(k.vertices) ? k.vertices : [];
            const t = numOr(k.time, 0);
            const key: DeformTrack['keys'][number] = {
              t,
              // Spine JSON & binary deform `offset` is already a float index into the flattened
              // influence array (may be odd when only dx of the first affected influence is 0).
              offsets: deformToRig(infl, flat, Math.max(0, Math.floor(numOr(k.offset, 0))), world).map((v) => (Math.abs(v) < 1e-9 ? 0 : v)),
            };
            if (i < keys.length - 1) {
              // Spine 4.0+ deform bezier curves store absolute time [t0, t1] on x and mix [0, 1] on y.
              const curve = convertCurve(parseCurve(k), t, 0, numOr(keys[i + 1].time, 0), 1);
              if (curve !== 'linear') key.curve = curve;
            }
            return key;
          });
          const existing = deforms.find((d) => d.layer === layer.name);
          if (existing) warn(`animation "${animName}": more than one deform timeline for layer "${layer.name}"; the first is kept`);
          else deforms.push({ layer: layer.name, keys: dk });
          for (const other of slotLayers.get(si!) ?? []) {
            if (other === layer) continue;
            if (other.linkedParent?.sharedDeform && other.linkedParent.skin === skinName && other.linkedParent.slot === slotName && other.linkedParent.att === attName) {
              if (!deforms.some((d) => d.layer === other.name)) {
                deforms.push({ layer: other.name, keys: structuredClone(dk) });
              }
            } else if (other.altSkin !== undefined && other.replacesLayer === layer.name) {
              warn(`animation "${animName}": alternate-geometry layer "${other.name}" (skin "${other.altSkin}") gets no deform track (deform timeline on base attachment "${attName}" only applies to matching geometry)`);
            }
          }
        }
      }
    }

    // ---- slot timelines: attachment switches -> visibility keys, colour -> colour keys ----
    const layerTracks = new Map<string, LayerTrack>();
    const trackOf = (layerName: string): LayerTrack => {
      let t = layerTracks.get(layerName);
      if (!t) { t = { layer: layerName }; layerTracks.set(layerName, t); }
      return t;
    };
    let curvesApproximated = false;
    for (const [slotName, tlRaw] of Object.entries(isObj(anim.slots) ? anim.slots : {})) {
      const si = slotIndexByName.get(slotName);
      if (si === undefined) { warn(`animation "${animName}": timelines for unknown slot "${slotName}" skipped`); continue; }
      const group = slotLayers.get(si);
      if (!group) { warn(`animation "${animName}": timelines for slot "${slotName}" skipped (the slot has no region or mesh attachment)`); continue; }
      const tl: J = isObj(tlRaw) ? tlRaw : {};
      for (const type of Object.keys(tl)) {
        if (!SLOT_TIMELINES.has(type)) warn(`animation "${animName}": ${type} timeline on slot "${slotName}" is not supported and was skipped`);
      }

      // Attachment switches. Every layer of the slot gets its state at the first key; after that only changes.
      const switches = sortKeys(tl.attachment);
      if (switches.length > 0) {
        const state = new Map(group.map((l) => [l, l.visible]));
        const keysOf = new Map<LayerInfo, { t: number; v: boolean }[]>(group.map((l) => [l, []]));
        switches.forEach((k, i) => {
          const named = typeof k.name === 'string' ? k.name : undefined;
          const target = named === undefined ? undefined : group.find((l) => l.attName === named);
          if (named !== undefined && !target) warn(`animation "${animName}": slot "${slotName}" switches to attachment "${named}", which has no layer; the slot is hidden at that key`);
          for (const l of group) {
            const v = l === target;
            if (i === 0 || v !== state.get(l)) keysOf.get(l)!.push({ t: numOr(k.time, 0), v });
            state.set(l, v);
          }
        });
        for (const l of group) trackOf(l.name).visible = keysOf.get(l)!;
      }

      // Colour. rgba2 / rgb2 are used as plain rgba / rgb (the dark colour is dropped).
      const rgbaKeys = sortKeys(tl.rgba ?? tl.rgba2);
      const rgbKeys = sortKeys(tl.rgba ? undefined : tl.rgb ?? tl.rgb2);
      const alphaKeys = sortKeys(tl.rgba ? undefined : tl.alpha);
      if (tl.rgba2 !== undefined || tl.rgb2 !== undefined) darkSlots.add(slotName);
      const setup = slotColour[si];
      const channels: (ChannelKey[] | undefined)[] = [undefined, undefined, undefined, undefined];
      const fromColour = (keys: J[], field: string, count: number, withAlpha: boolean) => {
        const cols = keys.map((k) => parseColour(k[field], withAlpha) ?? setup);
        for (let c = 0; c < count; c++) {
          channels[c] = keys.map((k, i) => ({ t: numOr(k.time, 0), v: cols[i][c], curve: parseChannelCurve(k, c) }));
        }
      };
      if (rgbaKeys.length > 0) fromColour(rgbaKeys, tl.rgba ? 'color' : 'light', 4, true);
      else {
        if (rgbKeys.length > 0) fromColour(rgbKeys, tl.rgb ? 'color' : 'light', 3, false);
        if (alphaKeys.length > 0) {
          channels[3] = alphaKeys.map((k) => ({ t: numOr(k.time, 0), v: numOr(k.value ?? k.alpha, setup[3]), curve: parseChannelCurve(k, 0) }));
        }
      }
      if (channels.some((c) => c !== undefined)) {
        const merged = mergeColourChannels(channels, setup);
        if (merged.approximated) curvesApproximated = true;
        for (const l of group) {
          trackOf(l.name).color = merged.keys.map((k) => ({ t: k.t, v: [...k.v] as Rgba, ...(k.curve !== undefined ? { curve: k.curve } : {}) }));
        }
      }
    }
    if (curvesApproximated) warn(`animation "${animName}": colour curves that differ per channel were approximated with linear sub-keys (L2D has one curve per colour key)`);
    // Two-colour tint warnings are consolidated into one summary warning per file below.

    // ---- draw order: per-slot offsets -> a full layer order ----
    const orderKeys: DrawOrderKey[] = [];
    const rawOrder = anim.drawOrder ?? anim.draworder;
    const setupOrder = layerInfos.map((l) => l.name);
    for (const k of sortKeys(rawOrder)) {
      const slotOrder = resolveDrawOrder(slots.length, (Array.isArray(k.offsets) ? k.offsets : []).filter(isObj).flatMap((o: J) => {
        const idx = slotIndexByName.get(o.slot);
        if (idx === undefined) { warn(`animation "${animName}": draw order offset for unknown slot "${String(o.slot)}" skipped`); return []; }
        return [{ slot: idx, offset: numOr(o.offset, 0) }];
      }));
      if (!slotOrder) { warn(`animation "${animName}": a draw order key at ${numOr(k.time, 0)}s has offsets that do not describe a valid order; the setup order was used`); }
      const order = slotOrder ? slotOrder.flatMap((si) => (slotLayers.get(si) ?? []).map((l) => l.name)) : setupOrder;
      orderKeys.push({ t: numOr(k.time, 0), order });
    }

    // ---- events ----
    const eventKeys: EventKey[] = [];
    if (Array.isArray(anim.events)) {
      const sortedEvents = anim.events.filter(isObj).slice().sort((x: J, y: J) => numOr(x.time, 0) - numOr(y.time, 0));
      for (const ek of sortedEvents) {
        const mapped = eventNameMap.get(String(ek.name));
        if (mapped === undefined) {
          warn(`animation "${animName}": event key for unknown event "${String(ek.name)}" skipped`);
          continue;
        }
        const entry: EventKey = { t: numOr(ek.time, 0), event: mapped };
        if (typeof ek.int === 'number' && Number.isInteger(ek.int)) entry.int = ek.int;
        if (typeof ek.float === 'number' && Number.isFinite(ek.float)) entry.float = ek.float;
        if (typeof ek.string === 'string') entry.string = ek.string;
        if (typeof ek.volume === 'number' && Number.isFinite(ek.volume)) entry.volume = Math.max(0, Math.min(1, ek.volume));
        if (typeof ek.balance === 'number' && Number.isFinite(ek.balance)) entry.balance = Math.max(-1, Math.min(1, ek.balance));
        eventKeys.push(entry);
      }
    }

    const kinds: [string, string][] = [
      ['path', 'path constraint'], ['physics', 'physics constraint'],
    ];
    for (const [key, label] of kinds) {
      const v = anim[key];
      if (v !== undefined && (Array.isArray(v) ? v.length > 0 : isObj(v) && Object.keys(v).length > 0)) {
        warn(`animation "${animName}": ${label} timelines are not supported and were skipped`);
      }
    }
    const a: AnimationData = { name, duration: Math.max(1 / 30, maxTime(anim)), loop: true, tracks };
    if (deforms.length) a.deforms = deforms;
    if (layerTracks.size) a.layerTracks = [...layerTracks.values()];
    if (orderKeys.length) a.drawOrder = orderKeys;
    if (eventKeys.length) a.events = eventKeys;
    animations.push(a);
  }
  if (animations.length) warn('Spine does not store loop flags; every animation was imported with loop = true');

  // ---- constraints ----
  const ik: IkData[] = [];
  const importedIk = new Map<string, string>();
  const ikBones = new Set<string>();
  const isDescendant = (bone: string, ancestor: string): boolean => {
    for (let cur: string | undefined = bone; cur !== undefined; cur = spineBones[boneIndex.get(cur)!].parent) if (cur === ancestor) return true;
    return false;
  };
  const ikList = (Array.isArray(doc.ik) ? doc.ik : []).filter(isObj) as J[];
  ikList.map((c, i) => ({ c, i })).sort((a, b) => numOr(a.c.order, a.i) - numOr(b.c.order, b.i)).forEach(({ c }) => {
    const cname = String(c.name);
    const names: string[] = Array.isArray(c.bones) ? c.bones : [];
    const skip = (why: string) => warn(`IK constraint "${cname}" skipped: ${why}`);
    if (names.length < 1 || names.length > 2) return skip('L2D supports one or two bones');
    if (![...names, c.target].every((n) => boneIndex.has(n))) return skip('it references an unknown bone');
    if (names.some((n) => !(numOr(spineBones[boneIndex.get(n)!].length, 0) > 0))) return skip('L2D IK needs every chain bone to have a length > 0');
    if (names.length === 2 && spineBones[boneIndex.get(names[1])!].parent !== names[0]) return skip('the second bone is not a direct child of the first');
    if (names.some((n) => isDescendant(c.target, n))) return skip('the target is a chain bone or a descendant of one');
    if (names.some((n) => ikBones.has(n))) return skip('a chain bone is already in another IK constraint');
    names.forEach((n) => ikBones.add(n));
    if (numOr(c.softness, 0) !== 0) warn(`IK constraint "${cname}": softness is not supported and was ignored`);
    if (c.compress === true && names.length === 2) warn(`IK constraint "${cname}": compress only applies to one-bone IK and was ignored`);
    // Spine bendPositive = child rotates in Spine's positive direction (counter-clockwise on screen, y up).
    // The y flip negates rotations, so that is clockwise-negative in L2D: bendPositive true -> bend -1.
    importedIk.set(cname, sanitiseName(cname));
    ik.push({
      name: sanitiseName(cname), bones: names, target: c.target, mix: Math.min(1, Math.max(0, numOr(c.mix, 1))),
      bend: (c.bendPositive ?? true) === false ? 1 : -1,
      ...(c.stretch === true ? { stretch: true } : {}),
      ...(c.compress === true && names.length === 1 ? { compress: true } : {}),
      ...(c.uniform === true && (c.stretch === true || c.compress === true) ? { uniform: true } : {}),
      ...(typeof c.order === 'number' ? { order: c.order } : {}),
    });
  });
  // Spine transform constraints are absolute (target + offsets, one mix per component): L2D "follow".
  const follows: FollowConstraintData[] = [];
  const importedFollows = new Map<string, string>();
  const followBones = new Set<string>();
  for (const c of (Array.isArray(doc.transform) ? doc.transform : []).filter(isObj) as J[]) {
    const cname = String(c.name);
    const names: string[] = Array.isArray(c.bones) ? c.bones : [];
    const skip = (why: string) => warn(`transform constraint "${cname}" skipped: ${why}`);
    if (names.length < 1 || ![...names, c.target].every((n) => boneIndex.has(n))) { skip('it references an unknown bone'); continue; }
    if (names.some((n) => isDescendant(c.target, n))) { skip('its target is one of its bones or under one'); continue; }
    if (names.some((n) => followBones.has(n))) { skip('one of its bones is already driven by another transform constraint (L2D allows one per bone)'); continue; }
    if (c.local === true || c.relative === true) warn(`transform constraint "${cname}" is ${c.local === true ? 'local' : 'relative'}; L2D stores it but does not solve that form`);
    names.forEach((n) => followBones.add(n));
    const mixX = numOr(c.mixX, 1), mixScaleX = numOr(c.mixScaleX, 1);
    const mix = {
      rotate: numOr(c.mixRotate, 1), x: mixX, y: numOr(c.mixY, mixX),
      scaleX: mixScaleX, scaleY: numOr(c.mixScaleY, mixScaleX), shearY: numOr(c.mixShearY, 1),
    };
    for (const [k, v] of Object.entries(mix) as [keyof typeof mix, number][]) {
      if (Math.abs(v) <= MAX_FOLLOW_MIX) continue;
      mix[k] = Math.sign(v) * MAX_FOLLOW_MIX;
      warn(`transform constraint "${cname}": ${k} mix ${v} is beyond L2D's limit of +-${MAX_FOLLOW_MIX} and was clamped to ${mix[k]}`);
    }
    importedFollows.set(cname, sanitiseName(cname));
    follows.push({
      name: sanitiseName(cname), bones: names, target: c.target,
      // Offsets live in the target's local frame: x keeps, y and angles flip.
      offset: {
        rotation: flip(numOr(c.rotation, 0)), x: numOr(c.x, 0), y: flip(numOr(c.y, 0)),
        scaleX: numOr(c.scaleX, 0), scaleY: numOr(c.scaleY, 0), shearY: flip(numOr(c.shearY, 0)),
      },
      mix,
      ...(c.local === true ? { local: true } : {}),
      ...(c.relative === true ? { relative: true } : {}),
      ...(typeof c.order === 'number' ? { order: c.order } : {}),
    });
  }
  const paths: PathData[] = [];
  const pathConstraints: PathConstraintData[] = [];
  const pathBonesUsed = new Set<string>();
  const pathBySlot = new Map<string, string>();
  const ikBoneSet = new Set(ik.flatMap((c) => c.bones));
  const targetedPathSlots = new Set<string>();
  for (const c of (Array.isArray(doc.path) ? doc.path : []).filter(isObj) as J[]) {
    const cname = String(c.name);
    const skip = (why: string) => warn(`path constraint "${cname}" skipped: ${why}`);
    const targetSlot = typeof c.target === 'string' ? c.target : '';
    if (targetSlot) targetedPathSlots.add(targetSlot);
    const pInfo = slotPathMap.get(targetSlot);
    if (!pInfo) { skip(`target slot "${targetSlot}" has no imported base-skin path attachment`); continue; }
    if (pInfo.closed) { skip('closed paths are not supported'); continue; }
    if (pInfo.points.length < 2) { skip('path needs at least 2 anchor points'); continue; }
    const mixX = numOr(c.mixX ?? c.translateMix, 1);
    if (Math.abs(mixX - 1) > 1e-4) { skip(`translate mix ${mixX} != 1 is not supported`); continue; }
    const names: string[] = Array.isArray(c.bones) ? c.bones : [];
    if (names.length === 0 || !names.every((n) => boneIndex.has(n))) { skip('it references an unknown bone'); continue; }
    if (names.some((n) => !(numOr(spineBones[boneIndex.get(n)!].length, 0) > 0))) { skip('L2D path constraints need every chain bone to have length > 0'); continue; }
    let isChain = true;
    for (let j = 1; j < names.length; j++) {
      if (spineBones[boneIndex.get(names[j])!].parent !== names[j - 1]) { isChain = false; break; }
    }
    if (!isChain) { skip('bones do not form a direct parent-to-child chain'); continue; }
    if (names.some((n) => pathBonesUsed.has(n))) { skip('a chain bone is already used by another path constraint'); continue; }
    const chainSet = new Set(names);
    const underChain = (bn: string): boolean => {
      for (let cur: string | undefined = bn; cur !== undefined; cur = spineBones[boneIndex.get(cur)!].parent) {
        if (chainSet.has(cur)) return true;
      }
      return false;
    };
    if (pInfo.points.some((pt) => underChain(pt.bone))) { skip('a path control point rides on or under the constrained chain'); continue; }
    if ([...ikBoneSet].some((bn) => underChain(bn))) { skip('a chain bone or descendant has an IK constraint'); continue; }

    let pathName = pathBySlot.get(targetSlot);
    if (!pathName) {
      pathName = attachmentName(paths, pInfo.name);
      if (pInfo.weighted) warn(`${pInfo.where}: weighted path vertices attached each anchor to its heaviest bone`);
      paths.push({ name: pathName, points: pInfo.points });
      pathBySlot.set(targetSlot, pathName);
    }
    const spacingMode = typeof c.spacingMode === 'string' ? c.spacingMode : 'length';
    let spacing: 'length' | 'fit' = 'length';
    if (spacingMode !== 'length') {
      spacing = 'fit';
      warn(`path constraint "${cname}": spacingMode "${spacingMode}" approximated as "fit" (Catmull-Rom curve is also approximate)`);
    } else {
      warn(`path constraint "${cname}": Spine Bezier path approximated as a Catmull-Rom spline through anchor points`);
    }
    const posMode = typeof c.positionMode === 'string' ? c.positionMode : 'percent';
    const rawPos = numOr(c.position, 0);
    const position = posMode === 'fixed' && pInfo.totalLength > 0
      ? Math.max(0, Math.min(1, rawPos / pInfo.totalLength))
      : Math.max(0, Math.min(1, rawPos));
    if (typeof c.rotateMode === 'string' && c.rotateMode !== 'tangent') {
      warn(`path constraint "${cname}": rotateMode "${c.rotateMode}" is not supported; treated as "tangent"`);
    }
    const offsetRotation = numOr(c.rotation ?? c.offsetRotation, 0);
    if (offsetRotation !== 0) {
      warn(`path constraint "${cname}": offsetRotation (${offsetRotation}) is not supported and was ignored`);
    }
    const rawSpacing = numOr(c.spacing, 0);
    if (rawSpacing !== 0) {
      warn(`path constraint "${cname}": numeric spacing (${rawSpacing}) is not supported and was ignored`);
    }
    if (typeof c.mixY === 'number' && Number.isFinite(c.mixY)) {
      if (c.mixRotate !== undefined || c.rotateMix !== undefined) {
        warn(`path constraint "${cname}": mixRotate together with mixY (${c.mixY}) is not supported; mixY was ignored`);
      } else if (Math.abs(c.mixY - 1) > 1e-4) {
        warn(`path constraint "${cname}": mixY (${c.mixY}) != 1 is not supported and was ignored`);
      }
    }
    const mix = Math.max(0, Math.min(1, numOr(c.mixRotate ?? c.rotateMix, 1)));
    names.forEach((n) => pathBonesUsed.add(n));
    pathConstraints.push({ name: attachmentName(pathConstraints, cname), path: pathName, bones: names, position, spacing, mix });
  }
  for (const [slotName, pInfo] of slotPathMap) {
    if (!targetedPathSlots.has(slotName)) {
      warn(`${pInfo.where}: path attachment has no path constraint targeting slot "${slotName}"; skipped`);
    }
  }
  if (Array.isArray(doc.physics) && doc.physics.length > 0) {
    warn(`physics constraints are not supported and were skipped: ${doc.physics.map((c: J) => String(c?.name)).join(', ')}`);
  }
  if (darkSlots.size > 0) {
    warn(`two-colour tint (dark colour / rgba2 / rgb2) is not supported; light colour was used for ${darkSlots.size} slot(s)`);
  }

  // Resolve against constraints that survived import, keeping the original Spine names for lookup.
  animations.forEach((animation, index) => {
    const [animName, raw] = anims[index];
    if (!isObj(raw)) return;
    const tracks: ConstraintTrack[] = [];
    const timeline = (keys: J[], value: (key: J) => number, channel: (key: J) => number): Keyframe[] =>
      keys.map((key, i) => {
        const t = numOr(key.time, 0), v = value(key);
        const next = keys[i + 1];
        const curve = next ? convertCurve(parseChannelCurve(key, channel(key)), t, v, numOr(next.time, 0), value(next)) : 'linear';
        return { t, v, ...(curve === 'linear' ? {} : { curve }) };
      });
    for (const [name, frames] of Object.entries(isObj(raw.ik) ? raw.ik : {})) {
      const keys = sortKeys(frames);
      if (!keys.length) continue;
      const constraint = importedIk.get(name);
      if (constraint === undefined) { warn(`animation "${animName}": IK timeline for "${name}" skipped (constraint was not imported)`); continue; }
      if (keys.some((k) => numOr(k.softness, 0) !== 0)) warn(`animation "${animName}": IK softness keys for "${name}" were ignored`);
      tracks.push({
        constraint, prop: 'mix', keys: timeline(keys, (k) => Math.max(0, Math.min(1, numOr(k.mix, 1))), () => 0),
        flags: keys.map((k) => ({
          t: numOr(k.time, 0), bend: k.bendPositive === true ? -1 : 1, compress: k.compress === true, stretch: k.stretch === true,
        })),
      });
    }
    const fields = ['mixRotate', 'mixX', 'mixY', 'mixScaleX', 'mixScaleY', 'mixShearY'];
    const legacy = ['rotateMix', 'translateMix', 'translateMix', 'scaleMix', 'scaleMix', 'shearMix'];
    const legacyChannels = [0, 1, 1, 2, 2, 3];
    for (const [name, frames] of Object.entries(isObj(raw.transform) ? raw.transform : {})) {
      const keys = sortKeys(frames);
      if (!keys.length) continue;
      const constraint = importedFollows.get(name);
      if (constraint === undefined) { warn(`animation "${animName}": transform timeline for "${name}" skipped (constraint was not imported)`); continue; }
      const legacyTimeline = !keys.some((k) => fields.some((f) => k[f] !== undefined)) &&
        keys.some((k) => legacy.some((f) => k[f] !== undefined));
      FOLLOW_MIX_PROPERTIES.forEach((prop, c) => {
        const value = (k: J) => {
          const v = numOr(k[fields[c]] ?? (c === 2 ? k.mixX : c === 4 ? k.mixScaleX : undefined) ?? k[legacy[c]], 1);
          if (Math.abs(v) <= MAX_FOLLOW_MIX) return v;
          warn(`animation "${animName}": transform timeline for "${name}" has ${prop} mix keys beyond +-${MAX_FOLLOW_MIX}; they were clamped`);
          return Math.sign(v) * MAX_FOLLOW_MIX;
        };
        tracks.push({ constraint, prop, keys: timeline(keys, value, () => legacyTimeline ? legacyChannels[c] : c) });
      });
    }
    if (tracks.length) animation.constraintTracks = tracks;
  });

  // ---- assemble ----
  const rig: RigData = {
    version: 1,
    name: sanitiseName(options.name ?? basename(jsonPath, extname(jsonPath))),
    width, height, bones: rigBones, layers: outLayers, animations,
  };
  if (outSkins.length) rig.skins = outSkins;
  if (ik.length) rig.ik = ik;
  if (follows.length) rig.follows = follows;
  if (points.length) rig.points = points;
  if (boundingBoxes.length) rig.boundingBoxes = boundingBoxes;
  if (events.length) rig.events = events;
  if (clips.length) rig.clips = clips;
  if (paths.length) rig.paths = paths;
  if (pathConstraints.length) rig.pathConstraints = pathConstraints;
  const errors = validateRig(rig).filter((i) => i.level === 'error');
  if (errors.length) throw new Error(`Imported rig is invalid:\n${errors.map((e) => `  ${e.path}: ${e.message}`).join('\n')}`);

  // ---- images ----
  const pageCache = new Map<string, InstanceType<typeof PNG>>();
  const pngs: [string, Buffer][] = [];
  for (const [regionName, file] of files) {
    const { page, region } = regions.get(regionName)!;
    let png = pageCache.get(page.image);
    if (!png) {
      const pagePath = join(dirname(atlasPath), page.image);
      if (!existsSync(pagePath)) throw new Error(`Atlas page image not found: ${pagePath}`);
      png = PNG.sync.read(readFileSync(pagePath));
      pageCache.set(page.image, png);
    }
    const img = extractRegion({ width: png.width, height: png.height, data: png.data } as PixelImage, region, page.premultipliedAlpha);
    const out = new PNG({ width: img.width, height: img.height });
    out.data.set(img.data);
    pngs.push([file, PNG.sync.write(out)]);
  }

  const dir = resolve(outDir);
  mkdirSync(dir, { recursive: true });
  const written: string[] = [];
  for (const [file, buf] of pngs) {
    const p = join(dir, file);
    writeFileSync(p, buf);
    written.push(p);
  }
  writeFileSync(rigPath, JSON.stringify(rig, null, 2) + '\n');
  written.push(rigPath);

  if (options.onProvenance) {
    const layers: SpineProvenance['layers'] = {};
    for (const l of layerInfos) {
      layers[l.name] = {
        slot: slots[l.slotIndex].name, attachment: l.attName, skin: l.altSkin ?? l.fromSkin ?? baseSkinName,
        region: l.decoded.regionName, linked: l.linkedParent !== undefined,
      };
    }
    const images: Record<string, string> = {};
    for (const [region, file] of files) images[file] = region;
    options.onProvenance({ origin, baseSkin: baseSkinName, layers, images });
  }

  return { files: written, warnings, bones: rigBones.length, slots: outLayers.length, skins: outSkins.length, animations: animations.length };
}
