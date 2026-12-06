/**
 * Mod projects: edit an existing game's Spine character in Lithe and write it back as the game's
 * own files, changing only what was edited.
 *
 * A Lithe rig cannot hold everything a Spine skeleton can (slot/attachment structure, physics,
 * sequences, the original curves, the atlas layout), so a mod is NOT exported through the general
 * exporter. Instead `openMod` keeps an untouched copy of the original files plus a manifest saying
 * where every layer, image, bone, skin and animation came from (and a hash of how it looked), and
 * `buildMod` starts from the original skeleton and atlas and applies only the differences:
 *
 *  - textures: an edited image is written back into its atlas page at the same place (same region,
 *    rotation and trim); art that no longer fits its trim box, or has a new size, moves to an added
 *    page under the same region name. A layer pointed at a new image gets a new region.
 *  - attachments: a layer whose mesh / bones changed is rebuilt as a mesh in its original slot and
 *    skin, under its original name. A new layer named `<slot>~<name>` becomes attachment <name> in that
 *    existing slot; any other new layer becomes a new slot. Setup visibility sets slot attachments.
 *  - skins: image overrides become linked meshes (or region copies) in the Spine skin.
 *  - bones: edited setup poses are written back; new bones are appended.
 *  - animations: only added or changed clips (and clips deforming a rebuilt mesh) are converted, with
 *    slot and attachment names mapped back to the originals. Untouched clips stay as they were, and a
 *    changed clip keeps the original's physics and path timelines.
 *
 * With no edits, the build copies the original files byte for byte. Written from the public Spine
 * format documentation only (AGENTS.md clean-room rule).
 */
import { createHash } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, extname, join, resolve } from 'node:path';
import { createRequire } from 'node:module';
import { alphaFromRGBA, buildLayerMesh } from '@lithe/core/buildMesh';
import { packRects } from '@lithe/core/pack';
import { Skeleton } from '@lithe/core/skeleton';
import { nameProblem, validateRig } from '@lithe/core/validate';
import type { AnimationData, BoneData, LayerData, MeshData, RigData, SkinData, Track } from '@lithe/core/types';
import { readRig } from '@lithe/cli/project';
import { binaryVersion, readSpine40Binary } from './spine-40-binary';
import { writeSpineBinary } from './spine-40-binary-writer';
import { parseSpineAtlas, type SpineAtlasPage, type SpineAtlasRegion } from './spine-atlas';
import { colourCurve, combineTimeline, hexColour, keyed, longestIncreasing, meshAttachment, type BuiltAttachment } from './spine-export';
import { encodeWeighted, round, type Influence as ExportInfluence } from './spine-export-math';
import { constraintTimelines } from './spine-constraint-export';
import { decodeVertices, extractRegion, resolveDrawOrder, type PixelImage } from './spine-import-math';
import { importSpineProject, type SpineImportOptions, type SpineProvenance } from './spine-import';
import { flip, toSpinePoint, type SpineOrigin } from './spine-mapping';
import { isUnityBundle, patchBundle, readBundleSpine, type BundleRecord } from './spine-bundle';

const { PNG } = createRequire(import.meta.url)('pngjs') as typeof import('pngjs');

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = Record<string, any>;
const isObj = (v: unknown): v is J => v !== null && typeof v === 'object' && !Array.isArray(v);

/** Folder (inside the project) that holds the manifest and the untouched originals. */
export const MOD_FOLDER = 'mod';
export const MOD_MANIFEST = 'mod/mod.json';

export interface ModManifest {
  format: 'lithe-mod';
  version: 1;
  source: {
    /** Paths relative to mod/base. */
    skeleton: string;
    atlas: string;
    pages: string[];
    binary: boolean;
    spine: string;
    /** JSON indentation of the original (null: compact, or binary). */
    indent: string | null;
  };
  origin: SpineOrigin;
  baseSkin: string;
  layers: Record<string, {
    slot: string; attachment: string; skin: string; region: string; linked: boolean;
    image: string; visible: boolean; geometry: string; look: string;
  }>;
  /** Image file (relative to rig.json) -> its region and a hash of its pixels. */
  images: Record<string, { region: string; pixels: string }>;
  bones: Record<string, string>;
  /** L2D animation name -> Spine animation name and hash. */
  animations: Record<string, { spine: string; hash: string; parts: Record<string, string> }>;
  /** L2D skin name -> Spine skin name and the skin as imported. */
  skins: Record<string, { spine: string; layers: SkinData['layers'] }>;
  /** Set when the character came out of a Unity asset bundle: the build writes the bundle back. */
  bundle?: BundleRecord;
}

// ---------------------------------------------------------------------------------------------
// Hashing
// ---------------------------------------------------------------------------------------------

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isObj(v)) return `{${Object.keys(v).filter((k) => v[k] !== undefined).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v ?? null);
}
const hash = (v: unknown): string => createHash('sha256').update(canonical(v)).digest('hex').slice(0, 24);

function readPng(path: string): PixelImage {
  const png = PNG.sync.read(readFileSync(path));
  return { width: png.width, height: png.height, data: new Uint8Array(png.data.buffer, png.data.byteOffset, png.data.length) };
}
function writePng(img: PixelImage): Buffer {
  const png = new PNG({ width: img.width, height: img.height });
  png.data.set(img.data);
  return PNG.sync.write(png);
}
const pixelHash = (img: PixelImage): string =>
  createHash('sha256').update(`${img.width}x${img.height}:`).update(img.data).digest('hex').slice(0, 24);

const geometryOf = (l: LayerData) => ({ x: l.x, y: l.y, width: l.width, height: l.height, bones: l.bones, mesh: l.mesh ?? null, meshSpacing: l.meshSpacing ?? null });
const lookOf = (l: LayerData) => ({ color: l.color ?? null, blend: l.blend ?? null });
const boneHash = (b: BoneData) => hash(b);
const l2dName = (spine: string) => (nameProblem(spine) ? `${spine}_` : spine);

function detectIndent(text: string): string | null {
  const m = /\n([ \t]+)"/.exec(text.slice(0, 4000));
  return m ? m[1] : null;
}

// ---------------------------------------------------------------------------------------------
// Open
// ---------------------------------------------------------------------------------------------

export interface ModOpenReport {
  rigPath: string;
  manifest: string;
  files: string[];
  warnings: string[];
  bones: number;
  slots: number;
  skins: number;
  animations: number;
}

/** Spine skeleton (.json / .skel) + atlas -> a Lithe project in `outDir` that remembers its originals. */
export function openMod(skeletonPath: string, outDir: string, options: Omit<SpineImportOptions, 'onProvenance'> = {}): ModOpenReport {
  const head = new Uint8Array(readFileSync(resolve(skeletonPath)).subarray(0, 16));
  if (isUnityBundle(head)) return openBundleMod(resolve(skeletonPath), outDir, options);
  const skel = resolve(skeletonPath);
  const atlas = resolve(options.atlas ?? skel.slice(0, skel.length - extname(skel).length) + '.atlas');
  if (!existsSync(atlas)) {
    if (!/\.(skel|json)(\.bytes)?$/i.test(skel)) {
      throw new Error(`${skel} is neither a Spine skeleton (.skel / .json) nor a Unity asset bundle (no UnityFS header). If it is a game bundle, it may be encrypted: decrypt it with the game's or the mod manager's own tools first.`);
    }
    throw new Error(`Atlas file not found: ${atlas}`);
  }
  let prov: SpineProvenance | undefined;
  const report = importSpineProject(skel, outDir, { ...options, atlas, onProvenance: (p) => { prov = p; } });
  if (!prov) throw new Error('the importer gave no provenance');
  const dir = resolve(outDir);
  const rigPath = join(dir, 'rig.json');
  const rig = readRig(rigPath);

  // Untouched originals.
  const base = join(dir, MOD_FOLDER, 'base');
  mkdirSync(base, { recursive: true });
  const pages = parseSpineAtlas(readFileSync(atlas, 'utf8'));
  const copy = (from: string, rel: string) => {
    const to = join(base, rel);
    mkdirSync(dirname(to), { recursive: true });
    copyFileSync(from, to);
    report.files.push(to);
  };
  copy(skel, basename(skel));
  copy(atlas, basename(atlas));
  for (const p of pages) copy(join(dirname(atlas), p.image), p.image);

  const binary = extname(skel).toLowerCase() === '.skel';
  const bytes = readFileSync(skel);
  const text = binary ? '' : bytes.toString('utf8').replace(/^﻿/, '');
  const doc = (binary ? readSpine40Binary(new Uint8Array(bytes)) : JSON.parse(text)) as J;
  const spine = String(doc.skeleton?.spine ?? (binary ? binaryVersion(new Uint8Array(bytes)) : '') ?? '');

  const layers: ModManifest['layers'] = {};
  for (const l of rig.layers) {
    const p = prov.layers[l.name];
    if (!p) continue;
    layers[l.name] = { ...p, image: l.image, visible: l.visible !== false, geometry: hash(geometryOf(l)), look: hash(lookOf(l)) };
  }
  const images: ModManifest['images'] = {};
  for (const [file, region] of Object.entries(prov.images)) images[file] = { region, pixels: pixelHash(readPng(join(dir, file))) };
  const animations: ModManifest['animations'] = {};
  const spineAnims = Object.keys(isObj(doc.animations) ? doc.animations : {});
  for (const a of rig.animations) {
    const spineName = spineAnims.find((n) => l2dName(n) === a.name) ?? a.name;
    animations[a.name] = { spine: spineName, hash: hash(a), parts: animationParts(a, (n) => prov!.layers[n]?.slot, () => true) };
  }
  const spineSkins = skinList(doc).map((s) => s.name);
  const skins: ModManifest['skins'] = {};
  for (const s of rig.skins ?? []) skins[s.name] = { spine: spineSkins.find((n) => l2dName(n) === s.name) ?? s.name, layers: s.layers };

  const manifest: ModManifest = {
    format: 'lithe-mod', version: 1,
    source: { skeleton: basename(skel), atlas: basename(atlas), pages: pages.map((p) => p.image), binary, spine, indent: binary ? null : detectIndent(text) },
    origin: prov.origin, baseSkin: prov.baseSkin, layers, images,
    bones: Object.fromEntries(rig.bones.map((b) => [b.name, boneHash(b)])),
    animations, skins,
  };
  const manifestPath = join(dir, MOD_MANIFEST);
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 1) + '\n');
  report.files.push(manifestPath);
  return { rigPath, manifest: manifestPath, ...report };
}

/** A Unity asset bundle holding a Spine character -> a mod project whose build writes the bundle back. */
function openBundleMod(bundlePath: string, outDir: string, options: Omit<SpineImportOptions, 'onProvenance'>): ModOpenReport {
  const bytes = new Uint8Array(readFileSync(bundlePath));
  const found = readBundleSpine(bytes);
  const tmp = mkdtempSync(join(tmpdir(), 'lithe-bundle-'));
  try {
    const skel = join(tmp, basename(found.skeleton.name));
    writeFileSync(skel, found.skeleton.bytes);
    const atlas = join(tmp, basename(found.atlas.name));
    writeFileSync(atlas, found.atlas.text);
    for (const p of found.pages) { mkdirSync(dirname(join(tmp, p.name)), { recursive: true }); writeFileSync(join(tmp, p.name), p.png); }
    const report = openMod(skel, outDir, { ...options, atlas });
    const dir = resolve(outDir);
    const kept = join(dir, MOD_FOLDER, 'base', 'bundle', basename(bundlePath));
    mkdirSync(dirname(kept), { recursive: true });
    copyFileSync(bundlePath, kept);
    report.files.push(kept);
    const m = JSON.parse(readFileSync(report.manifest, 'utf8')) as ModManifest;
    m.bundle = { file: basename(bundlePath), ...found.record };
    writeFileSync(report.manifest, JSON.stringify(m, null, 1) + '\n');
    report.warnings.push(...found.warnings);
    if (found.record.trailer) report.warnings.push(`the bundle has ${found.record.trailer} extra byte(s) after its end (some mod tools add them); a build that changes the bundle does not write them back`);
    return report;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** The mod manifest next to a rig, or undefined when the project is not a mod. */
export function readModManifest(projectDir: string): ModManifest | undefined {
  const p = join(resolve(projectDir), MOD_MANIFEST);
  if (!existsSync(p)) return undefined;
  const m = JSON.parse(readFileSync(p, 'utf8')) as ModManifest;
  if (m.format !== 'lithe-mod' || m.version !== 1) throw new Error(`${p}: not a Lithe mod manifest (version 1)`);
  return m;
}

// ---------------------------------------------------------------------------------------------
// Spine document helpers
// ---------------------------------------------------------------------------------------------

/** Skins as a list of { name, attachments } objects, whichever layout the document uses. */
function skinList(doc: J): { name: string; attachments: J }[] {
  if (Array.isArray(doc.skins)) return doc.skins.filter((s: unknown) => isObj(s) && typeof (s as J).name === 'string') as { name: string; attachments: J }[];
  if (isObj(doc.skins)) {
    return Object.entries(doc.skins).map(([name, s]) => {
      if (isObj(s) && !isObj(s.attachments)) return { name, attachments: s };
      return { name, attachments: (s as J).attachments };
    });
  }
  return [];
}

function getSkin(doc: J, name: string, create: boolean): J | undefined {
  if (!Array.isArray(doc.skins)) {
    if (doc.skins === undefined && create) doc.skins = [];
    else if (isObj(doc.skins)) {
      doc.skins[name] ??= create ? {} : undefined;
      return doc.skins[name];
    } else return undefined;
  }
  let s = (doc.skins as J[]).find((k) => k.name === name);
  if (!s && create) { s = { name, attachments: {} }; doc.skins.push(s); }
  if (s && !isObj(s.attachments)) s.attachments = {};
  return s?.attachments;
}

const attachmentIn = (doc: J, skin: string, slot: string, att: string): J | undefined => {
  const a = getSkin(doc, skin, false)?.[slot]?.[att];
  return isObj(a) ? a : undefined;
};

function putAttachment(doc: J, skin: string, slot: string, att: string, value: J): void {
  const s = getSkin(doc, skin, true)!;
  (s[slot] ??= {})[att] = value;
}

function deleteAttachment(doc: J, skin: string, slot: string, att: string): boolean {
  const s = getSkin(doc, skin, false);
  if (!s?.[slot]?.[att]) return false;
  delete s[slot][att];
  if (Object.keys(s[slot]).length === 0) delete s[slot];
  return true;
}

// ---------------------------------------------------------------------------------------------
// Atlas editing
// ---------------------------------------------------------------------------------------------

/** Remove whole region entries from atlas text, leaving every other line as it was. */
export function removeAtlasRegions(text: string, names: Set<string>): string {
  if (names.size === 0) return text;
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const lines = text.split(/\r?\n/);
  const out: string[] = [];
  let atPageStart = true;
  let skipping = false;
  for (const line of lines) {
    const t = line.trim();
    if (t === '') { atPageStart = true; skipping = false; out.push(line); continue; }
    if (atPageStart) { atPageStart = false; skipping = false; out.push(line); continue; }
    if (!t.includes(':')) skipping = names.has(t);
    if (!skipping) out.push(line);
  }
  return out.join(eol);
}

/**
 * Header lines for an added atlas page: the first original page's own fields (format, filter, pma,
 * scale, ...) in its own spelling, with the size replaced.
 */
export function pageHeader(atlasText: string, width: number, height: number): string[] {
  const lines = atlasText.replace(/^﻿/, '').split(/\r?\n/);
  let i = 0;
  while (i < lines.length && lines[i].trim() === '') i++;
  const out: string[] = [];
  let sawSize = false;
  for (i++; i < lines.length; i++) {
    const t = lines[i].trim();
    if (t === '' || !t.includes(':')) break;
    const key = t.slice(0, t.indexOf(':')).trim();
    if (key === 'size') {
      sawSize = true;
      out.push(/^size:\S/.test(t) ? `size:${width},${height}` : `size: ${width}, ${height}`);
    } else out.push(t);
  }
  if (!sawSize) out.unshift(`size: ${width}, ${height}`);
  return out;
}

// ---------------------------------------------------------------------------------------------
// Build
// ---------------------------------------------------------------------------------------------

export interface ModBuildOptions {
  /** Compute and report the changes without writing anything. */
  dryRun?: boolean;
  /** For a mod opened from a Unity bundle: write the Spine files instead of the bundle. */
  spineFiles?: boolean;
  /** Largest side of an added atlas page. Default: the largest original page side, at least 1024. */
  maxPageSize?: number;
}

export interface ModBuildReport {
  /** One line per change written into the game files. */
  changes: string[];
  warnings: string[];
  files: string[];
  /** True when nothing differs from the originals (the build is a byte-for-byte copy). */
  unchanged: boolean;
}

interface Placed { slot: string; attachment: string; skin: string; region: string; linked: boolean; isNew: boolean }

/**
 * Write the mod project in `projectDir` as Spine files in `outDir`: the original skeleton, atlas
 * and pages with only the edits applied. Same names and format as the originals.
 */
export function buildMod(projectDir: string, outDir: string | undefined, options: ModBuildOptions = {}): ModBuildReport {
  const dir = resolve(projectDir);
  const m = readModManifest(dir);
  if (!m) throw new Error(`${dir} is not a mod project (no ${MOD_MANIFEST}); start one with "lithe mod open <skeleton> --out <folder>"`);
  if (!options.dryRun && !outDir) throw new Error('buildMod needs an output folder');
  if (m.bundle && !options.dryRun && !options.spineFiles) return buildBundleMod(dir, m, m.bundle, outDir!, options);
  const rig = readRig(join(dir, 'rig.json'));
  const errors = validateRig(rig).filter((i) => i.level === 'error');
  if (errors.length) throw new Error(`the rig has ${errors.length} error(s):\n${errors.map((e) => `  ${e.path}: ${e.message}`).join('\n')}`);

  const base = join(dir, MOD_FOLDER, 'base');
  const skelPath = join(base, m.source.skeleton);
  const atlasPath = join(base, m.source.atlas);
  const skelBytes = readFileSync(skelPath);
  const doc = (m.source.binary ? readSpine40Binary(new Uint8Array(skelBytes)) : JSON.parse(skelBytes.toString('utf8').replace(/^﻿/, ''))) as J;
  const atlasText = readFileSync(atlasPath, 'utf8');
  const pages = parseSpineAtlas(atlasText);
  const regionInfo = new Map<string, { page: SpineAtlasPage; region: SpineAtlasRegion }>();
  for (const page of pages) for (const region of page.regions) if (!regionInfo.has(region.name)) regionInfo.set(region.name, { page, region });
  const pma = pages.some((p) => p.premultipliedAlpha);
  const version = m.source.spine;
  const v40 = /^4\.0\./.test(version);
  const v42 = /^4\.2/.test(version);

  const changes: string[] = [];
  const warnings: string[] = [];
  const warn = (msg: string) => { if (!warnings.includes(msg)) warnings.push(msg); };
  let docChanged = false;

  // ---- pages and regions ----
  const pageImages = new Map<string, PixelImage>();
  const pageImage = (page: SpineAtlasPage): PixelImage => {
    let img = pageImages.get(page.image);
    if (!img) { img = readPng(join(base, page.image)); pageImages.set(page.image, img); }
    return img;
  };
  const patchedPages = new Set<string>();
  /** Regions to remove from their page and place on an added page, with their new pixels. */
  const moved = new Map<string, PixelImage>();
  /** Brand-new regions (for images layers were pointed at). */
  const added = new Map<string, PixelImage>();
  const usedRegionNames = new Set(regionInfo.keys());
  const imageRegion = new Map<string, string>(Object.entries(m.images).map(([file, i]) => [file, i.region]));
  const imageSize = new Map<string, { width: number; height: number }>();
  const sizeOf = (file: string) => {
    let s = imageSize.get(file);
    if (!s) { const img = readPng(join(dir, file)); s = { width: img.width, height: img.height }; imageSize.set(file, s); }
    return s;
  };

  const writeBack = (regionName: string, img: PixelImage): string => {
    const { page, region } = regionInfo.get(regionName)!;
    const [left, bottom, ow, oh] = region.offsets;
    const [px, py, w, h] = region.bounds;
    if (img.width !== ow || img.height !== oh) {
      const aspect = Math.abs(img.width / img.height - ow / oh) / (ow / oh);
      if (aspect > 0.01) warn(`image for region "${regionName}" changed shape (${ow}x${oh} -> ${img.width}x${img.height}); attachments drawing it will stretch it`);
      moved.set(regionName, img);
      return `moved to an added page (new size ${img.width}x${img.height})`;
    }
    const top = oh - bottom - h;
    for (let y = 0; y < oh; y++) {
      for (let x = 0; x < ow; x++) {
        const inside = x >= left && x < left + w && y >= top && y < top + h;
        if (!inside && img.data[(y * ow + x) * 4 + 3] !== 0) {
          moved.set(regionName, img);
          return 'moved to an added page (the new art reaches outside the original trimmed area)';
        }
      }
    }
    const pageImg = pageImage(page);
    const original = extractRegion(pageImg, region, page.premultipliedAlpha);
    const rot = region.rotation;
    let changedPixels = 0;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const d = ((top + y) * ow + left + x) * 4;
        if (img.data[d] === original.data[d] && img.data[d + 1] === original.data[d + 1] && img.data[d + 2] === original.data[d + 2] && img.data[d + 3] === original.data[d + 3]) continue;
        let sx: number, sy: number;
        if (rot === 0) { sx = px + x; sy = py + y; }
        else if (rot === 90) { sx = px + y; sy = py + (w - 1 - x); }
        else if (rot === 180) { sx = px + (w - 1 - x); sy = py + (h - 1 - y); }
        else { sx = px + (h - 1 - y); sy = py + x; }
        const s = (sy * pageImg.width + sx) * 4;
        const a = img.data[d + 3];
        for (let c = 0; c < 3; c++) pageImg.data[s + c] = page.premultipliedAlpha ? Math.round((img.data[d + c] * a) / 255) : img.data[d + c];
        pageImg.data[s + 3] = a;
        changedPixels++;
      }
    }
    patchedPages.add(page.image);
    return `${changedPixels} pixel(s) repainted in place on ${page.image}`;
  };

  for (const [file, info] of Object.entries(m.images)) {
    const path = join(dir, file);
    if (!existsSync(path)) { warn(`image ${file} (region "${info.region}") is missing from the project; the original is kept`); continue; }
    const img = readPng(path);
    if (pixelHash(img) === info.pixels) continue;
    if (!regionInfo.has(info.region)) { warn(`region "${info.region}" is not in the original atlas; ${file} was not written`); continue; }
    changes.push(`texture "${info.region}": ${writeBack(info.region, img)}`);
  }

  const fileSafe = (s: string) => s.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_') || '_';
  /** The region that draws `file`, creating a new region for a file the original atlas does not have. */
  const regionFor = (file: string): string => {
    const have = imageRegion.get(file);
    if (have) return have;
    const stem = fileSafe(basename(file, extname(file)));
    let name = stem;
    for (let n = 2; usedRegionNames.has(name); n++) name = `${stem}_${n}`;
    usedRegionNames.add(name);
    imageRegion.set(file, name);
    added.set(name, readPng(join(dir, file)));
    changes.push(`texture "${name}": new region from ${file}`);
    return name;
  };

  // ---- bones ----
  const docBones = (Array.isArray(doc.bones) ? doc.bones : []) as J[];
  const rigBoneIndex = new Map(rig.bones.map((b, i) => [b.name, i]));
  const inheritKey = v42 ? 'inherit' : 'transform';
  const setBone = (out: J, b: BoneData) => {
    const [x, y] = b.parent === null ? toSpinePoint(m.origin, b.x, b.y) : [b.x, flip(b.y)];
    const fields: [string, number, number][] = [
      ['x', round(x, 4), 0], ['y', round(y, 4), 0], ['rotation', round(flip(b.rotation), 4), 0],
      ['scaleX', round(b.scaleX, 5), 1], ['scaleY', round(b.scaleY, 5), 1],
      ['shearX', round(flip(b.shearX ?? 0), 4), 0], ['shearY', round(flip(b.shearY ?? 0), 4), 0], ['length', round(b.length, 4), 0],
    ];
    for (const [k, v, d] of fields) {
      const old = typeof out[k] === 'number' ? out[k] : d;
      if (Math.abs(old - v) < 1e-3) continue; // unchanged up to rounding: keep the original number
      if (v === d) delete out[k]; else out[k] = v;
    }
    const inherit = b.inherit ?? 'normal';
    if ((out.inherit ?? out.transform ?? 'normal') !== inherit) {
      delete out.inherit; delete out.transform;
      if (inherit !== 'normal') out[inheritKey] = inherit;
    }
  };
  for (const b of rig.bones) {
    const was = m.bones[b.name];
    if (was === boneHash(b)) continue;
    let out = docBones.find((d) => d.name === b.name);
    if (!out) {
      if (b.parent !== null && !docBones.some((d) => d.name === b.parent)) throw new Error(`new bone "${b.name}": parent "${b.parent}" is not in the skeleton`);
      out = { name: b.name, ...(b.parent !== null ? { parent: b.parent } : {}) };
      docBones.push(out);
      changes.push(`bone "${b.name}": added`);
    } else changes.push(`bone "${b.name}": setup pose changed`);
    setBone(out, b);
    docChanged = true;
  }
  for (const name of Object.keys(m.bones)) if (!rigBoneIndex.has(name)) warn(`bone "${name}" was removed in the project; Spine bones are kept (removing them would break the game's references)`);
  const docBoneIndex = new Map(docBones.map((b, i) => [String(b.name), i]));
  const rigIndexOfDoc = docBones.map((b) => rigBoneIndex.get(String(b.name)) ?? -1);

  const skeleton = new Skeleton(rig);
  const toDocBones = (built: BuiltAttachment): J => {
    const mapped = built.influences.map((list) => list.map((inf) => ({ ...inf, bone: docBoneIndex.get(rig.bones[inf.bone].name)! })));
    return { ...built.attachment, vertices: encodeWeighted(mapped as ExportInfluence[][]) };
  };

  // ---- layers / attachments ----
  const docSlots = (Array.isArray(doc.slots) ? doc.slots : (doc.slots = [])) as J[];
  const setupBefore = docSlots.map((sl) => String(sl.name));
  const slotByName = new Map(docSlots.map((s) => [String(s.name), s]));
  const placed = new Map<string, Placed>();
  const rebuilt = new Map<string, BuiltAttachment>();
  const meshOf = (l: LayerData): MeshData => {
    if (l.mesh) return l.mesh;
    const img = readPng(join(dir, l.image));
    return buildLayerMesh(l, alphaFromRGBA(img.width, img.height, img.data), skeleton);
  };
  const build = (l: LayerData, region: string): BuiltAttachment =>
    meshAttachment(rig, skeleton, l, meshOf(l), m.origin, region, sizeOf(l.image), warnings);

  let previousSlot: string | undefined;
  for (const l of rig.layers) {
    const p = m.layers[l.name];
    if (p) {
      placed.set(l.name, { slot: p.slot, attachment: p.attachment, skin: p.skin, region: p.region, linked: p.linked, isNew: false });
      previousSlot = p.slot;
      const original = attachmentIn(doc, p.skin, p.slot, p.attachment);
      if (!original) { warn(`layer "${l.name}": attachment "${p.attachment}" is missing from skin "${p.skin}" slot "${p.slot}"`); continue; }
      let region = p.region;
      if (l.image !== p.image) {
        region = regionFor(l.image);
        placed.get(l.name)!.region = region;
      }
      if (hash(geometryOf(l)) !== p.geometry) {
        const built = build(l, region);
        const next = toDocBones(built);
        next.path = region;
        if (original.color !== undefined) next.color = original.color;
        if (original.name !== undefined) next.name = original.name;
        if (original.sequence !== undefined) warn(`layer "${l.name}": attachment "${p.attachment}" is an image sequence; its rebuilt mesh keeps only the sequence's settings`);
        if (original.sequence !== undefined) next.sequence = original.sequence;
        if (next.path === (original.name ?? p.attachment)) delete next.path;
        putAttachment(doc, p.skin, p.slot, p.attachment, next);
        rebuilt.set(l.name, built);
        placed.get(l.name)!.linked = false;
        changes.push(`attachment "${p.slot}/${p.attachment}" (skin "${p.skin}"): mesh rebuilt from layer "${l.name}"`);
        docChanged = true;
      } else if (region !== p.region) {
        if (original.type === 'linkedmesh' || original.type === 'mesh' || original.type === undefined || original.type === 'region') {
          original.path = region;
          changes.push(`attachment "${p.slot}/${p.attachment}" (skin "${p.skin}"): now draws region "${region}"`);
          docChanged = true;
        }
      }
      if (hash(lookOf(l)) !== p.look) {
        const slot = slotByName.get(p.slot);
        if (slot) {
          const c = l.color ?? [1, 1, 1, 1];
          if (c.every((v) => v === 1)) delete slot.color; else slot.color = hexColour(c);
          if (!l.blend || l.blend === 'normal') delete slot.blend; else slot.blend = l.blend;
          changes.push(`slot "${p.slot}": colour / blend changed`);
          docChanged = true;
        }
      }
      continue;
    }
    // A new layer: `<slot>~<attachment>` joins an existing slot, anything else gets a slot of its own.
    const tilde = l.name.indexOf('~');
    const intoSlot = tilde > 0 && slotByName.has(l.name.slice(0, tilde)) ? l.name.slice(0, tilde) : undefined;
    const slotName = intoSlot ?? l.name;
    const attName = intoSlot ? l.name.slice(tilde + 1) : l.name;
    if (!intoSlot) {
      if (slotByName.has(slotName)) throw new Error(`new layer "${l.name}": a slot with that name already exists; name it "${slotName}~<attachment>" to add an attachment to that slot`);
      const bone = l.bones[0] ?? rig.bones[0].name;
      const slot: J = { name: slotName, bone };
      if (l.color && l.color.some((v) => v !== 1)) slot.color = hexColour(l.color);
      if (l.blend && l.blend !== 'normal') slot.blend = l.blend;
      const at = previousSlot !== undefined ? docSlots.findIndex((s) => s.name === previousSlot) + 1 : 0;
      docSlots.splice(at, 0, slot);
      slotByName.set(slotName, slot);
      changes.push(`slot "${slotName}": added (bone "${bone}")`);
    }
    previousSlot = slotName;
    const region = regionFor(l.image);
    const built = build(l, region);
    const att = toDocBones(built);
    if (region === attName) delete att.path; else att.path = region;
    putAttachment(doc, m.baseSkin, slotName, attName, att);
    rebuilt.set(l.name, built);
    placed.set(l.name, { slot: slotName, attachment: attName, skin: m.baseSkin, region, linked: false, isNew: true });
    changes.push(`attachment "${slotName}/${attName}": added from layer "${l.name}"`);
    docChanged = true;
  }
  for (const [name, p] of Object.entries(m.layers)) {
    if (placed.has(name)) continue;
    if (deleteAttachment(doc, p.skin, p.slot, p.attachment)) {
      changes.push(`attachment "${p.slot}/${p.attachment}" (skin "${p.skin}"): removed (layer "${name}" was deleted)`);
      docChanged = true;
    }
    const slot = slotByName.get(p.slot);
    if (slot && slot.attachment === p.attachment && p.skin === m.baseSkin) delete slot.attachment;
  }

  // Setup attachments from setup visibility, for slots whose layers changed visibility or gained layers.
  const bySlot = new Map<string, LayerData[]>();
  for (const l of rig.layers) {
    const p = placed.get(l.name)!;
    if (p.skin !== m.baseSkin) continue;
    (bySlot.get(p.slot) ?? bySlot.set(p.slot, []).get(p.slot)!).push(l);
  }
  for (const [slotName, group] of bySlot) {
    const touched = group.some((l) => placed.get(l.name)!.isNew || m.layers[l.name].visible !== (l.visible !== false));
    if (!touched) continue;
    const shown = group.filter((l) => l.visible !== false);
    if (shown.length > 1) warn(`slot "${slotName}" shows ${shown.length} layers in the setup pose (${shown.map((l) => l.name).join(', ')}); a Spine slot shows one attachment, so "${shown[0].name}" is used`);
    const slot = slotByName.get(slotName)!;
    const want = shown[0] ? placed.get(shown[0].name)!.attachment : undefined;
    if (slot.attachment === want) continue;
    if (want === undefined) delete slot.attachment; else slot.attachment = want;
    changes.push(`slot "${slotName}": setup attachment ${want === undefined ? 'cleared' : `"${want}"`}`);
    docChanged = true;
  }

  // ---- skins ----
  for (const s of rig.skins ?? []) {
    const was = m.skins[s.name];
    if (was && canonical(was.layers) === canonical(s.layers)) continue;
    const spineName = was?.spine ?? s.name;
    const before = was?.layers ?? {};
    const layerNames = new Set([...Object.keys(before), ...Object.keys(s.layers)]);
    getSkin(doc, spineName, true);
    if (!was) changes.push(`skin "${spineName}": added`);
    for (const ln of layerNames) {
      const o = s.layers[ln];
      if (canonical(o) === canonical(before[ln])) continue;
      const p = placed.get(ln);
      if (!p) { warn(`skin "${s.name}": layer "${ln}" is not in the rig; skipped`); continue; }
      if (p.skin === spineName) continue; // this skin's own attachment: written with the layer above
      if (o?.visible === false) warn(`skin "${s.name}" hides layer "${ln}"; a Spine skin cannot hide what the base skin shows, so it stays visible`);
      if (o?.image !== undefined) {
        const region = regionFor(o.image);
        const baseAtt = attachmentIn(doc, p.skin, p.slot, p.attachment);
        if (!baseAtt) { warn(`skin "${s.name}": layer "${ln}" has no base attachment to swap; skipped`); continue; }
        const type = baseAtt.type ?? 'region';
        let entry: J;
        if (type === 'mesh') {
          entry = { type: 'linkedmesh', parent: p.attachment, path: region, ...(p.skin !== 'default' ? { skin: p.skin } : {}) };
          if (baseAtt.width !== undefined) { entry.width = baseAtt.width; entry.height = baseAtt.height; }
        } else entry = { ...structuredClone(baseAtt), path: region };
        putAttachment(doc, spineName, p.slot, p.attachment, entry);
        changes.push(`skin "${spineName}": "${p.slot}/${p.attachment}" draws region "${region}"`);
        docChanged = true;
      } else if (before[ln]?.image !== undefined) {
        deleteAttachment(doc, spineName, p.slot, p.attachment);
        changes.push(`skin "${spineName}": "${p.slot}/${p.attachment}" image swap removed`);
        docChanged = true;
      }
    }
    docChanged = true;
  }
  for (const [name, s] of Object.entries(m.skins)) {
    if ((rig.skins ?? []).some((k) => k.name === name)) continue;
    if (Array.isArray(doc.skins)) doc.skins = doc.skins.filter((k: J) => k.name !== s.spine);
    else if (isObj(doc.skins)) delete doc.skins[s.spine];
    changes.push(`skin "${s.spine}": removed`);
    docChanged = true;
  }

  // ---- animations ----
  const anims: J = isObj(doc.animations) ? doc.animations : (doc.animations = {});
  // New slots shift slot indices, and Spine draw-order keys are index offsets: re-express every
  // kept key against the new slot list (a new slot follows the slot before it in the setup order).
  const setupAfter = docSlots.map((sl) => String(sl.name));
  if (setupAfter.length !== setupBefore.length) {
    for (const [name, anim] of Object.entries(anims)) {
      if (isObj(anim) && remapDrawOrder(anim, setupBefore, setupAfter) === false) warn(`animation "${name}": a draw order key could not be re-expressed for the added slots; it was left as it was`);
    }
  }
  // A changed clip keeps the original's timelines and replaces only those whose L2D tracks changed,
  // so what Lithe cannot represent (dark tint, clipping slots, physics, sequences, inherit timelines,
  // unimported constraints, other skins' deforms) and the untouched curves stay exactly as they were.
  for (const a of rig.animations) {
    const was = m.animations[a.name];
    const parts = animationParts(a, (n) => placed.get(n)?.slot, (n) => m.layers[n] !== undefined);
    const changed = new Set<string>();
    if (was?.parts) {
      for (const k of new Set([...Object.keys(parts), ...Object.keys(was.parts)])) if (parts[k] !== was.parts[k]) changed.add(k);
    } else if (was && was.hash !== hash(a)) {
      // A manifest without per-part hashes: rewrite every part of the changed clip.
      for (const k of Object.keys(parts)) changed.add(k);
    }
    const rebuiltDeforms = (a.deforms ?? []).filter((d) => rebuilt.has(d.layer) && !placed.get(d.layer)?.isNew).map((d) => `deform:${d.layer}`);
    for (const k of rebuiltDeforms) changed.add(k);
    const spineName = was?.spine ?? a.name;
    const original = isObj(anims[spineName]) ? anims[spineName] : undefined;
    if (was && original && changed.size === 0) continue;
    const next = animationToSpine(a, { rig, doc, m, placed, rebuilt, docBoneIndex, rigIndexOfDoc, skeleton, slotByName, docSlots, v40, binary: m.source.binary, warn });
    if (!original) {
      anims[spineName] = next;
      changes.push(`animation "${spineName}": added`);
      docChanged = true;
      continue;
    }
    const replaced = mergeTimelines(original, next, changed, (layer) => placed.get(layer) ?? m.layers[layer], warn, spineName);
    changes.push(`animation "${spineName}": ${replaced.join(', ')} rewritten`);
    docChanged = true;
  }
  for (const [name, a] of Object.entries(m.animations)) {
    if (rig.animations.some((k) => k.name === name)) continue;
    if (anims[a.spine] !== undefined) {
      delete anims[a.spine];
      changes.push(`animation "${a.spine}": removed`);
      docChanged = true;
    }
  }
  if ((rig.physics?.length ?? 0) > 0 || (rig.transforms?.length ?? 0) > 0) {
    warn('Lithe physics and transform constraints are not written into the mod; the original skeleton\'s own constraints (including Spine physics) are kept as they were');
  }

  const texturesChanged = patchedPages.size > 0 || moved.size > 0 || added.size > 0;
  const unchanged = !docChanged && !texturesChanged;
  if (m.bundle && !options.spineFiles && (moved.size || added.size)) {
    const why = `${[...moved.keys(), ...added.keys()].map((r) => `"${r}"`).join(', ')} no longer fit${moved.size + added.size === 1 ? 's' : ''} in the original atlas pages, and a Unity bundle can only take the pages it already has; keep edited images within their original size and trim, or build Spine files with spineFiles`;
    if (!options.dryRun) throw new Error(why);
    warn(why);
  }
  const report: ModBuildReport = { changes, warnings, files: [], unchanged };
  if (options.dryRun) return report;

  // ---- write ----
  const out = resolve(outDir!);
  if (out === base || out === dir) throw new Error('the output folder must not be the project or its originals folder');
  mkdirSync(out, { recursive: true });
  const put = (rel: string, data: Buffer | string) => {
    const p = join(out, rel);
    mkdirSync(dirname(p), { recursive: true });
    writeFileSync(p, data);
    report.files.push(p);
  };
  const copyOver = (rel: string) => {
    const p = join(out, rel);
    mkdirSync(dirname(p), { recursive: true });
    copyFileSync(join(base, rel), p);
    report.files.push(p);
  };

  if (!docChanged) copyOver(m.source.skeleton);
  else if (m.source.binary) put(m.source.skeleton, Buffer.from(writeBinary(doc, version)));
  else put(m.source.skeleton, m.source.indent === null ? JSON.stringify(doc) : JSON.stringify(doc, null, m.source.indent));

  let atlasOut = removeAtlasRegions(atlasText, new Set(moved.keys()));
  const extra = new Map<string, PixelImage>([...moved, ...added]);
  if (extra.size > 0) {
    const maxSide = options.maxPageSize ?? Math.max(1024, ...pages.map((p) => Math.max(...(p.size ?? [0, 0]))));
    const packed = packRects([...extra].map(([id, img]) => ({ id, width: img.width, height: img.height })), { maxSize: maxSide, padding: 2 });
    const stem = basename(m.source.atlas, extname(m.source.atlas));
    const taken = new Set(m.source.pages.map((p) => p.toLowerCase()));
    const names: string[] = [];
    for (let i = 0, n = 1; i < packed.pages.length; n++) {
      const name = `${stem}_mod${n === 1 ? '' : n}.png`;
      if (taken.has(name.toLowerCase())) continue;
      names.push(name);
      i++;
    }
    const eol = atlasText.includes('\r\n') ? '\r\n' : '\n';
    const blocks: string[] = [];
    packed.pages.forEach((pg, pi) => {
      const img: PixelImage = { width: pg.width, height: pg.height, data: new Uint8Array(pg.width * pg.height * 4) };
      const lines = [names[pi], ...pageHeader(atlasText, pg.width, pg.height)];
      for (const r of packed.rects.filter((r) => r.page === pi)) {
        const src = extra.get(r.id)!;
        for (let y = 0; y < src.height; y++) {
          for (let x = 0; x < src.width; x++) {
            const s = (y * src.width + x) * 4, d = ((r.y + y) * pg.width + r.x + x) * 4;
            const a = src.data[s + 3];
            for (let c = 0; c < 3; c++) img.data[d + c] = pma ? Math.round((src.data[s + c] * a) / 255) : src.data[s + c];
            img.data[d + 3] = a;
          }
        }
        const compact = /\nbounds:\S/.test(atlasText);
        lines.push(r.id, compact ? `bounds:${r.x},${r.y},${src.width},${src.height}` : `bounds: ${r.x}, ${r.y}, ${src.width}, ${src.height}`);
      }
      blocks.push(lines.join(eol));
      put(names[pi], writePng(img));
    });
    atlasOut = atlasOut.replace(/(\r?\n)*$/, '') + eol + eol + blocks.join(eol + eol) + eol;
  }
  if (atlasOut === atlasText) copyOver(m.source.atlas); else put(m.source.atlas, atlasOut);
  for (const page of m.source.pages) {
    if (patchedPages.has(page)) put(page, writePng(pageImages.get(page)!));
    else copyOver(page);
  }
  return report;
}

/** Build the Spine files, then put the ones that changed into a copy of the original bundle. */
function buildBundleMod(dir: string, m: ModManifest, record: BundleRecord, outDir: string, options: ModBuildOptions): ModBuildReport {
  const out = resolve(outDir);
  const base = join(dir, MOD_FOLDER, 'base');
  if (out === dir || out === base) throw new Error('the output folder must not be the project or its originals folder');
  const original = join(base, 'bundle', record.file);
  if (!existsSync(original)) throw new Error(`the original bundle is missing (${original})`);
  const tmp = mkdtempSync(join(tmpdir(), 'lithe-bundle-build-'));
  try {
    const inner = buildMod(dir, tmp, { ...options, spineFiles: true });
    const same = (rel: string) => readFileSync(join(tmp, rel)).equals(readFileSync(join(base, rel)));
    const pages: Record<string, string> = {};
    for (const p of m.source.pages) if (!same(p)) pages[p] = join(tmp, p);
    const skeleton = same(m.source.skeleton) ? undefined : new Uint8Array(readFileSync(join(tmp, m.source.skeleton)));
    const atlas = same(m.source.atlas) ? undefined : readFileSync(join(tmp, m.source.atlas), 'utf8');
    mkdirSync(out, { recursive: true });
    const target = join(out, record.file);
    const report: ModBuildReport = { changes: [...inner.changes], warnings: [...inner.warnings], files: [target], unchanged: inner.unchanged };
    if (!skeleton && atlas === undefined && !Object.keys(pages).length) {
      copyFileSync(original, target);
      return report;
    }
    const patched = patchBundle(new Uint8Array(readFileSync(original)), record, { skeleton, atlas, pages });
    writeFileSync(target, patched.bytes);
    report.changes.push(...patched.changes);
    if (record.trailer) report.warnings.push(`the original bundle's ${record.trailer} extra trailing byte(s) were not written back`);
    return report;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------------------------
// Animation conversion (mapped onto the original slots and attachments)
// ---------------------------------------------------------------------------------------------

interface AnimContext {
  rig: RigData;
  doc: J;
  m: ModManifest;
  placed: Map<string, Placed>;
  rebuilt: Map<string, BuiltAttachment>;
  docBoneIndex: Map<string, number>;
  rigIndexOfDoc: number[];
  skeleton: Skeleton;
  slotByName: Map<string, J>;
  docSlots: J[];
  v40: boolean;
  binary: boolean;
  warn: (m: string) => void;
}

function animationToSpine(a: AnimationData, ctx: AnimContext): J {
  const { rig, doc, placed, rebuilt, skeleton, warn } = ctx;
  const warnings: string[] = [];
  const out: J = {};

  // One timeline per channel (Spine 4.0+ has per-axis timelines), so each L2D track keeps its own
  // curves instead of being merged onto shared x / y key times.
  const bones: J = {};
  const channels: [Track['prop'], string, number, number][] = [
    ['rotation', 'rotate', -1, 0], ['x', 'translatex', 1, 0], ['y', 'translatey', -1, 0],
    ['scaleX', 'scalex', 1, 1], ['scaleY', 'scaley', 1, 1], ['shearX', 'shearx', -1, 0], ['shearY', 'sheary', -1, 0],
  ];
  for (const b of rig.bones) {
    const tl: J = {};
    for (const [prop, name, sign, d] of channels) {
      const track = a.tracks.find((t) => t.bone === b.name && t.prop === prop);
      const keys = track && combineTimeline([track], [sign], [d], ['value'], (msg) => warnings.push(msg), `bone "${b.name}" ${name}`);
      if (keys) tl[name] = keys;
    }
    if (Object.keys(tl).length) bones[b.name] = tl;
  }
  if (Object.keys(bones).length) out.bones = bones;
  Object.assign(out, constraintTimelines(rig, a, warnings));
  for (const k of ['ik', 'transform']) if (isObj(out[k]) && Object.keys(out[k]).length === 0) delete out[k];

  // Slots: every layer of one slot shares one attachment timeline and one colour timeline.
  const groups = new Map<string, LayerData[]>();
  for (const l of rig.layers) {
    const p = placed.get(l.name)!;
    (groups.get(p.slot) ?? groups.set(p.slot, []).get(p.slot)!).push(l);
  }
  const tracks = new Map((a.layerTracks ?? []).map((t) => [t.layer, t]));
  const slots: J = {};
  for (const [slotName, group] of groups) {
    const tl: J = {};
    const switching = group.filter((l) => (tracks.get(l.name)?.visible?.length ?? 0) > 0);
    if (switching.length > 0) {
      const times = [...new Set(group.flatMap((l) => (tracks.get(l.name)?.visible ?? []).map((k) => k.t)))].sort((x, y) => x - y);
      const visibleAt = (l: LayerData, t: number) => {
        let v = l.visible !== false;
        for (const k of tracks.get(l.name)?.visible ?? []) if (k.t <= t + 1e-9) v = k.v;
        return v;
      };
      const keys: J[] = [];
      let last: string | null | undefined;
      for (const t of times) {
        const shown = group.filter((l) => visibleAt(l, t));
        if (shown.length > 1) warn(`animation "${a.name}": slot "${slotName}" shows ${shown.length} layers at ${t}s; Spine shows one attachment per slot, so "${shown[0].name}" is used`);
        const name = shown[0] ? placed.get(shown[0].name)!.attachment : null;
        if (keys.length === 0 || name !== last) keys.push(keyed(t, { name }));
        last = name;
      }
      tl.attachment = keys;
    }
    const coloured = group.find((l) => (tracks.get(l.name)?.color?.length ?? 0) > 0);
    if (coloured) {
      const keys = tracks.get(coloured.name)!.color!;
      tl.rgba = keys.map((k, i) => {
        const fields: J = { color: hexColour(k.v) };
        const nextKey = keys[i + 1];
        if (nextKey) Object.assign(fields, colourCurve(k.curve, round(k.t, 3), k.v, round(nextKey.t, 3), nextKey.v));
        return keyed(k.t, fields);
      });
    }
    if (Object.keys(tl).length) slots[slotName] = tl;
  }
  if (Object.keys(slots).length) out.slots = slots;

  // Deform, in each attachment's own vertex layout.
  const bindInverse = skeleton.bindInverse;
  for (const d of a.deforms ?? []) {
    const p = placed.get(d.layer);
    if (!p || p.linked) continue; // a linked mesh plays its parent's deform timeline
    const built = rebuilt.get(d.layer);
    let infl: { bone: number; weight: number }[][]; // bone = rig index
    let order: number[];
    if (built) {
      infl = built.influences.map((list) => list.map((i) => ({ bone: i.bone, weight: i.weight })));
      order = built.order;
    } else {
      const att = attachmentIn(doc, p.skin, p.slot, p.attachment);
      if (!att || (att.type ?? 'region') !== 'mesh' || !Array.isArray(att.uvs)) { warn(`animation "${a.name}": deform on layer "${d.layer}" skipped (its attachment is not a mesh)`); continue; }
      const slotBone = ctx.docBoneIndex.get(String(ctx.slotByName.get(p.slot)?.bone)) ?? 0;
      const decoded = decodeVertices(att.vertices, att.uvs.length, slotBone, `attachment "${p.attachment}"`);
      infl = decoded.map((list) => list.map((i) => ({ bone: ctx.rigIndexOfDoc[i.bone], weight: i.weight })));
      order = decoded.map((_, i) => i);
    }
    if (d.keys.some((k) => k.offsets.length !== order.length * 2)) { warn(`animation "${a.name}": deform on layer "${d.layer}" skipped (vertex count differs from its attachment)`); continue; }
    const keys = d.keys.map((k) => {
      const vertices: number[] = [];
      order.forEach((old, j) => {
        const ox = k.offsets[old * 2], oy = k.offsets[old * 2 + 1];
        for (const inf of infl[j]) {
          const mm = bindInverse[inf.bone];
          vertices.push(round(mm[0] * ox + mm[2] * oy, 3), round(flip(mm[1] * ox + mm[3] * oy), 3));
        }
      });
      // Spine's own form: leading zeros become `offset`, trailing zeros are left out, all-zero keys have neither.
      const first = vertices.findIndex((v) => v !== 0);
      let last = vertices.length - 1;
      while (last >= 0 && vertices[last] === 0) last--;
      const key: J = keyed(k.t, first < 0 ? {} : { ...(first > 0 ? { offset: first } : {}), vertices: vertices.slice(first, last + 1) });
      if (k.curve === 'stepped') key.curve = 'stepped';
      else if (Array.isArray(k.curve)) {
        const nextKey = d.keys[d.keys.indexOf(k) + 1];
        // Deform curves are normalised 0..1 in Spine: x over time, y over the blend.
        if (nextKey) key.curve = [k.t + k.curve[0] * (nextKey.t - k.t), k.curve[1], k.t + k.curve[2] * (nextKey.t - k.t), k.curve[3]].map((v) => round(v, 5));
      }
      return key;
    });
    // JSON 4.1 / 4.2 keep deform under `attachments`; the binary writer reads `deform` (4.0 and 4.1
    // binary documents carry it there, 4.1 ones in both places).
    if (ctx.binary || ctx.v40) (((out.deform ??= {})[p.skin] ??= {})[p.slot] ??= {})[p.attachment] = keys;
    if (!ctx.v40) ((((out.attachments ??= {})[p.skin] ??= {})[p.slot] ??= {})[p.attachment] ??= {}).deform = keys;
  }

  // Draw order: layer order -> slot order (slots without layers keep their place before the next slot).
  if (a.drawOrder?.length) {
    const setup = ctx.docSlots.map((s) => String(s.name));
    const setupIndex = new Map(setup.map((n, i) => [n, i]));
    const layered = new Set(groups.keys());
    const keys: J[] = [];
    for (const k of a.drawOrder) {
      const seq: string[] = [];
      for (const ln of k.order) {
        const s = placed.get(ln)?.slot;
        if (s !== undefined && !seq.includes(s)) seq.push(s);
      }
      // Re-insert slots that have no layers right before the setup slot that follows them.
      const target: string[] = [];
      const pending = new Map<string, string[]>();
      let carry: string[] = [];
      for (const s of setup) {
        if (layered.has(s)) { if (carry.length) pending.set(s, carry); carry = []; } else carry.push(s);
      }
      for (const s of seq) { target.push(...(pending.get(s) ?? []), s); }
      target.push(...carry);
      if (target.length !== setup.length) { warn(`animation "${a.name}": draw order key at ${k.t}s could not be mapped onto the slots; skipped`); continue; }
      const idx = target.map((s) => setupIndex.get(s)!);
      const keep = longestIncreasing(idx);
      const offsets: J[] = [];
      idx.forEach((si, pos) => { if (!keep.has(pos)) offsets.push({ slot: target[pos], offset: pos - si }); });
      keys.push(keyed(k.t, offsets.length ? { offsets } : {}));
    }
    if (keys.length) out.drawOrder = keys;
  }

  if (a.events?.length) {
    out.events = a.events.map((k) => {
      const fields: J = { name: k.event };
      for (const f of ['int', 'float', 'string', 'volume', 'balance'] as const) if (k[f] !== undefined) fields[f] = k[f];
      return keyed(k.t, fields);
    });
  }
  for (const w of warnings) warn(w);
  snapTimes(out, animationTimes(a));
  return out;
}

/** Every key time an L2D animation uses. */
function animationTimes(a: AnimationData): number[] {
  const t: number[] = [0, a.duration];
  for (const tr of a.tracks) for (const k of tr.keys) t.push(k.t);
  for (const lt of a.layerTracks ?? []) { for (const k of lt.visible ?? []) t.push(k.t); for (const k of lt.color ?? []) t.push(k.t); }
  for (const d of a.deforms ?? []) for (const k of d.keys) t.push(k.t);
  for (const k of a.drawOrder ?? []) t.push(k.t);
  for (const k of a.events ?? []) t.push(k.t);
  for (const c of a.constraintTracks ?? []) for (const k of c.keys) t.push(k.t);
  return [...new Set(t)].sort((x, y) => x - y);
}

/**
 * The shared timeline writers round key times to 1 ms; a mod keeps the exact times (Spine stores
 * float32 seconds, and untouched clips use them), so every written `time` snaps back to the L2D key
 * time it was rounded from.
 */
function snapTimes(node: unknown, times: number[]): void {
  if (Array.isArray(node)) { for (const v of node) snapTimes(v, times); return; }
  if (!isObj(node)) return;
  if (typeof node.time === 'number') {
    let best = node.time, bestD = 6e-4;
    for (const t of times) { const d = Math.abs(t - node.time); if (d < bestD) { best = t; bestD = d; } }
    node.time = best;
  }
  for (const v of Object.values(node)) if (typeof v === 'object') snapTimes(v, times);
}

// ---------------------------------------------------------------------------------------------
// Per-timeline change tracking
// ---------------------------------------------------------------------------------------------

const BONE_GROUP: Record<string, string> = { rotation: 'rotate', x: 'translate', y: 'translate', scaleX: 'scale', scaleY: 'scale', shearX: 'shear', shearY: 'shear' };
const SPINE_BONE_TIMELINES: Record<string, string[]> = {
  rotate: ['rotate'], translate: ['translate', 'translatex', 'translatey'], scale: ['scale', 'scalex', 'scaley'], shear: ['shear', 'shearx', 'sheary'],
};

/**
 * Hashes of an L2D clip's parts, one per Spine timeline group they become: a bone's rotate /
 * translate / scale / shear, a slot's attachment / colour, a layer's deform, the draw order, the
 * events and each constraint. Draw-order keys only count layers `keep` accepts.
 */
export function animationParts(a: AnimationData, slotOf: (layer: string) => string | undefined, keep: (layer: string) => boolean): Record<string, string> {
  const groups = new Map<string, unknown[]>();
  const add = (key: string, v: unknown) => (groups.get(key) ?? groups.set(key, []).get(key)!).push(v);
  for (const t of a.tracks) add(`bone:${t.bone}:${BONE_GROUP[t.prop] ?? t.prop}`, t);
  for (const lt of a.layerTracks ?? []) {
    const slot = slotOf(lt.layer) ?? lt.layer;
    if (lt.visible?.length) add(`slot:${slot}:attachment`, { layer: lt.layer, keys: lt.visible });
    if (lt.color?.length) add(`slot:${slot}:color`, { layer: lt.layer, keys: lt.color });
  }
  for (const d of a.deforms ?? []) add(`deform:${d.layer}`, d);
  if (a.drawOrder?.length) add('drawOrder', a.drawOrder.map((k) => ({ t: k.t, order: k.order.filter(keep) })));
  if (a.events?.length) add('events', a.events);
  for (const c of a.constraintTracks ?? []) add(`constraint:${c.constraint}`, c);
  const out: Record<string, string> = {};
  for (const [k, v] of groups) out[k] = hash(v);
  return out;
}

/** Delete `obj[path...]`, then every object on the path that became empty. */
function prune(obj: J, path: string[]): void {
  const stack: J[] = [obj];
  for (const k of path.slice(0, -1)) {
    const next = stack[stack.length - 1][k];
    if (!isObj(next)) return;
    stack.push(next);
  }
  delete stack[stack.length - 1][path[path.length - 1]];
  for (let i = stack.length - 1; i > 0; i--) {
    if (Object.keys(stack[i]).length > 0) break;
    delete stack[i - 1][path[i - 1]];
  }
}
function getPath(obj: J, path: string[]): unknown {
  let cur: unknown = obj;
  for (const k of path) { if (!isObj(cur)) return undefined; cur = cur[k]; }
  return cur;
}
function setPath(obj: J, path: string[], v: unknown): void {
  let cur = obj;
  for (const k of path.slice(0, -1)) cur = isObj(cur[k]) ? cur[k] : (cur[k] = {});
  cur[path[path.length - 1]] = v;
}

/**
 * Replace, in the original Spine clip, the timelines of the `changed` parts with the freshly
 * converted ones from `next`. Returns a short description of each replaced part.
 */
function mergeTimelines(
  original: J, next: J, changed: Set<string>,
  where: (layer: string) => { slot: string; attachment: string; skin: string; linked: boolean } | undefined,
  warn: (m: string) => void, animName: string,
): string[] {
  const done: string[] = [];
  const move = (path: string[]) => {
    const v = getPath(next, path);
    prune(original, path);
    if (v !== undefined) setPath(original, path, v);
  };
  for (const part of [...changed].sort()) {
    const [kind, name, sub] = part.split(':');
    if (kind === 'bone') {
      for (const tl of SPINE_BONE_TIMELINES[sub] ?? []) move(['bones', name, tl]);
      done.push(`bone "${name}" ${sub}`);
    } else if (kind === 'slot') {
      if (sub === 'attachment') move(['slots', name, 'attachment']);
      else {
        const tl = getPath(original, ['slots', name]);
        if (isObj(tl) && (tl.rgba2 !== undefined || tl.rgb2 !== undefined)) warn(`animation "${animName}": slot "${name}" had a two-colour (dark) tint timeline; the edited colour replaces it with a plain tint`);
        for (const k of ['rgba', 'rgb', 'alpha', 'rgba2', 'rgb2']) move(['slots', name, k]);
      }
      done.push(`slot "${name}" ${sub}`);
    } else if (kind === 'deform') {
      const p = where(name);
      if (!p || p.linked) continue;
      move(['deform', p.skin, p.slot, p.attachment]);
      move(['attachments', p.skin, p.slot, p.attachment, 'deform']);
      done.push(`deform of "${p.slot}/${p.attachment}"`);
    } else if (kind === 'drawOrder' || kind === 'events') {
      if (kind === 'drawOrder') delete original.draworder;
      move([kind]);
      done.push(kind === 'drawOrder' ? 'draw order' : 'events');
    } else if (kind === 'constraint') {
      move(['ik', name]);
      move(['transform', name]);
      done.push(`constraint "${name}"`);
    }
  }
  return done;
}

/**
 * Re-express a clip's draw-order keys (slot index offsets) against a slot list that gained slots.
 * Each new slot follows, in every key, the slot it follows in the setup order. Returns false when a
 * key could not be resolved (it is then left as it was).
 */
export function remapDrawOrder(anim: J, before: string[], after: string[]): boolean {
  const field = anim.drawOrder !== undefined ? 'drawOrder' : anim.draworder !== undefined ? 'draworder' : undefined;
  if (!field || !Array.isArray(anim[field])) return true;
  const oldIndex = new Map(before.map((n, i) => [n, i]));
  const newIndex = new Map(after.map((n, i) => [n, i]));
  const known = new Set(before);
  let ok = true;
  for (const key of anim[field] as J[]) {
    if (!isObj(key) || !Array.isArray(key.offsets)) continue;
    const moves = (key.offsets as J[]).map((o) => ({ slot: oldIndex.get(String(o.slot)) ?? -1, offset: Number(o.offset) || 0 }));
    const order = moves.some((mv) => mv.slot < 0) ? null : resolveDrawOrder(before.length, moves);
    if (!order) { ok = false; continue; }
    const names = order.map((i) => before[i]);
    after.forEach((n, i) => {
      if (known.has(n)) return;
      const prev = i > 0 ? names.indexOf(after[i - 1]) : -1;
      names.splice(prev + 1, 0, n);
    });
    const idx = names.map((n) => newIndex.get(n)!);
    const keep = longestIncreasing(idx);
    const offsets: J[] = [];
    idx.forEach((si, pos) => { if (!keep.has(pos)) offsets.push({ slot: names[pos], offset: pos - si }); });
    key.offsets = offsets;
  }
  return ok;
}

// ---------------------------------------------------------------------------------------------
// Binary output
// ---------------------------------------------------------------------------------------------

function writeBinary(doc: J, version: string): Uint8Array {
  return writeSpineBinary(doc as Parameters<typeof writeSpineBinary>[0], { version });
}
