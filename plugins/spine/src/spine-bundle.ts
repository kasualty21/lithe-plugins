// Spine characters packed in Unity asset bundles (how Unity games such as NIKKE ship them, and
// how their mods are shared): find the skeleton, atlas and page textures in the bundle, hand them
// to the mod tools as files, and put the built files back into a copy of the bundle.

import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { readBundle, writeBundle, type UnityBundle } from './unity-bundle';
import { ClassId, readObject, readSerialized, text, writeObject, writeSerialized, type SerializedFile } from './unity-serialized';
import { decodeTexture, encodeTexture, type Rgba } from './unity-texture';
import { parseSpineAtlas } from './spine-atlas';

const { PNG } = createRequire(import.meta.url)('pngjs') as typeof import('pngjs');

export { isUnityBundle } from './unity-bundle';

export interface BundleRecord {
  /** The bundle's file name (as the game or mod manager expects it). */
  file: string;
  /** Path ids (decimal) of the objects the build replaces. */
  skeleton: string;
  atlas: string;
  /** Atlas page file name -> Texture2D path id. */
  pages: Record<string, string>;
  /** Bytes some mod tools append after a bundle; not written back. */
  trailer: number;
}

export interface BundleSpine {
  skeleton: { name: string; bytes: Uint8Array };
  atlas: { name: string; text: string };
  pages: { name: string; png: Buffer }[];
  record: Omit<BundleRecord, 'file'>;
  warnings: string[];
}

interface Located { bundle: UnityBundle; node: number; file: SerializedFile }

function locate(bytes: Uint8Array): Located[] {
  const bundle = readBundle(bytes);
  return bundle.files.map((f, node) => ({ f, node })).filter(({ f }) => f.flags & 4).map(({ node }) => ({ bundle, node, file: readSerialized(bundle.files[node].data) }));
}

const SKELETON = /\.(skel|json)(\.bytes)?$/i;

/** The Spine files inside a bundle. */
export function readBundleSpine(bytes: Uint8Array): BundleSpine {
  const warnings: string[] = [];
  const found = locate(bytes);
  const bundle = found[0]?.bundle;
  if (!bundle) throw new Error('the bundle holds no Unity serialized file');
  const assets: { id: string; name: string; data: Uint8Array }[] = [];
  const textures: { id: string; name: string; values: Record<string, import('./unity-serialized').UValue>; at: Located }[] = [];
  for (const at of found) {
    for (const o of at.file.objects) {
      const tree = at.file.types[o.typeIndex].tree;
      if (!tree) throw new Error('the bundle was built without type trees, which Lithe needs to read it');
      if (o.classId === ClassId.TextAsset) {
        const v = readObject(tree, o.data, at.file.little);
        assets.push({ id: o.pathId.toString(), name: text(v.m_Name), data: v.m_Script as Uint8Array });
      } else if (o.classId === ClassId.Texture2D) {
        const v = readObject(tree, o.data, at.file.little);
        textures.push({ id: o.pathId.toString(), name: text(v.m_Name), values: v, at });
      }
    }
  }
  const skeletons = assets.filter((a) => SKELETON.test(a.name) && !/\.atlas/i.test(a.name));
  const atlases = assets.filter((a) => /\.atlas(\.txt)?$/i.test(a.name));
  if (skeletons.length !== 1 || atlases.length !== 1) {
    throw new Error(`expected one Spine skeleton and one atlas in the bundle, found ${skeletons.length} skeleton(s) and ${atlases.length} atlas(es) among its text assets (${assets.map((a) => a.name).join(', ') || 'none'})`);
  }
  const atlasText = new TextDecoder().decode(atlases[0].data);
  const pages: BundleSpine['pages'] = [];
  const pageIds: Record<string, string> = {};
  const stream = (b: UnityBundle) => (path: string, offset: number, size: number) => {
    const f = b.files.find((x) => path.replace(/\\/g, '/').endsWith(x.name));
    if (!f) throw new Error(`texture data is in "${path}", which is not in the bundle`);
    return f.data.subarray(offset, offset + size);
  };
  const atlasPages = parseSpineAtlas(atlasText);
  for (const page of atlasPages) {
    const stem = page.image.replace(/\.[^.]+$/, '');
    const hits = textures.filter((t) => t.name === stem || t.name === page.image);
    const tex = hits.length === 1 ? hits[0] : atlasPages.length === 1 && textures.length === 1 ? textures[0] : undefined;
    if (!tex) throw new Error(`no texture named "${stem}" for atlas page "${page.image}" (the bundle has ${textures.map((t) => t.name).join(', ') || 'none'})`);
    if (tex.name !== stem) warnings.push(`atlas page "${page.image}" is drawn from texture "${tex.name}"`);
    const img = decodeTexture(tex.values, stream(tex.at.bundle));
    const png = new PNG({ width: img.width, height: img.height });
    png.data = Buffer.from(img.data);
    pages.push({ name: page.image, png: PNG.sync.write(png) });
    pageIds[page.image] = tex.id;
  }
  const name = skeletons[0].name.replace(/\.bytes$/i, '');
  return {
    skeleton: { name, bytes: skeletons[0].data },
    atlas: { name: atlases[0].name.replace(/\.txt$/i, ''), text: atlasText },
    pages,
    record: { skeleton: skeletons[0].id, atlas: atlases[0].id, pages: pageIds, trailer: bundle.trailer.length },
    warnings,
  };
}

const readPngFile = (path: string): Rgba => {
  const p = PNG.sync.read(readFileSync(path));
  return { width: p.width, height: p.height, data: new Uint8Array(p.data.buffer, p.data.byteOffset, p.data.length) };
};

export interface BundleChange { skeleton?: Uint8Array; atlas?: string; pages: Record<string, string> }

/** A copy of the bundle with the skeleton, atlas and the given page PNGs replaced. */
export function patchBundle(bytes: Uint8Array, record: BundleRecord, change: BundleChange): { bytes: Uint8Array; changes: string[] } {
  const found = locate(bytes);
  const bundle = found[0].bundle;
  const changes: string[] = [];
  const byId = new Map<string, { at: Located; index: number }>();
  for (const at of found) at.file.objects.forEach((o, index) => byId.set(o.pathId.toString(), { at, index }));
  const edit = (id: string, what: string, fn: (v: Record<string, import('./unity-serialized').UValue>) => Record<string, import('./unity-serialized').UValue>) => {
    const hit = byId.get(id);
    if (!hit) throw new Error(`the bundle no longer has the ${what} object (${id})`);
    const o = hit.at.file.objects[hit.index];
    const tree = hit.at.file.types[o.typeIndex].tree!;
    o.data = writeObject(tree, fn(readObject(tree, o.data, hit.at.file.little)), hit.at.file.little);
  };
  if (change.skeleton) { edit(record.skeleton, 'skeleton', (v) => ({ ...v, m_Script: change.skeleton! })); changes.push('bundle: skeleton replaced'); }
  if (change.atlas !== undefined) { edit(record.atlas, 'atlas', (v) => ({ ...v, m_Script: new TextEncoder().encode(change.atlas) })); changes.push('bundle: atlas replaced'); }
  for (const [page, file] of Object.entries(change.pages)) {
    const id = record.pages[page];
    if (!id) throw new Error(`atlas page "${page}" has no texture in the bundle`);
    edit(id, `texture for "${page}"`, (v) => encodeTexture(v, readPngFile(file)));
    changes.push(`bundle: texture for "${page}" replaced (stored as RGBA32)`);
  }
  const touched = new Set(found.map((at) => at.node));
  const files = bundle.files.map((f, i) => (touched.has(i) ? { ...f, data: writeSerialized(found.find((at) => at.node === i)!.file) } : f));
  return { bytes: writeBundle({ ...bundle, files }), changes };
}
