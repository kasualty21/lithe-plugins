// The sticker library: a folder of PNGs, each with an optional <name>.json beside it, grouped in
// sub-folders ("sets"). A sticker's id is its path without .png, with "/" between folders
// ("nipples/soft_pink"). The library is the user's own: Lithe and this plugin ship no art.

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { decodePng, encodePng, type Img } from './image';

export interface StickerMeta {
  /** The point (sticker pixels) that lands on `at` when placed. Default: the centre. */
  anchor?: [number, number];
  tags?: string[];
  note?: string;
  /** Mean colour just inside the sticker's edge: the surface it was cut from, for tone matching. */
  edge?: [number, number, number];
  /** Where it was cut from. */
  source?: string;
  /** For a nipple: the nipple radius and areola ellipse in sticker pixels, about the anchor (mesh rings use them). */
  ring?: { nippleRadius: number; areola?: { rx: number; ry: number; angle?: number } };
  /** Stickers cut together that should be placed together (a matched pair). */
  set?: string[];
}

export interface Sticker {
  id: string;
  path: string;
  width: number;
  height: number;
  meta: StickerMeta;
}

/** Where the library is: `dir`, else LITHE_STICKERS_DIR, else ~/Documents/L2D Projects/stickers. */
export function libraryDir(dir?: string): string {
  return resolve(dir ?? process.env.LITHE_STICKERS_DIR ?? join(homedir(), 'Documents', 'L2D Projects', 'stickers'));
}

/** The PNG for an id, refusing ids that leave the library. */
export function stickerPath(library: string, id: string): string {
  const clean = id.replace(/\\/g, '/').replace(/\.png$/i, '');
  if (!clean || clean.split('/').some((part) => !part || part === '.' || part === '..' || !/^[\w .-]+$/.test(part))) {
    throw new Error(`sticker id "${id}" must be folder/name using letters, digits, space, _ . -`);
  }
  const path = resolve(library, `${clean}.png`);
  if (relative(library, path).startsWith('..')) throw new Error(`sticker id "${id}" leaves the library`);
  return path;
}

const idOf = (library: string, path: string) => relative(library, path).split(sep).join('/').replace(/\.png$/i, '');

function pngSize(path: string): [number, number] {
  const head = readFileSync(path).subarray(0, 24);
  if (head.toString('latin1', 1, 4) !== 'PNG') throw new Error('not a PNG');
  return [head.readUInt32BE(16), head.readUInt32BE(20)];
}

function readMeta(path: string): StickerMeta {
  const file = path.replace(/\.png$/i, '.json');
  if (!existsSync(file)) return {};
  try { return JSON.parse(readFileSync(file, 'utf8')) as StickerMeta; } catch (e) { throw new Error(`${file}: ${(e as Error).message}`); }
}

/** Every sticker in the library (optionally only those with one of `tags`, or under a set folder `prefix`). */
export function listStickers(library: string, filter: { tags?: string[]; prefix?: string } = {}): Sticker[] {
  if (!existsSync(library)) return [];
  const out: Sticker[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) { if (!entry.name.startsWith('.')) walk(path); continue; }
      if (!/\.png$/i.test(entry.name)) continue;
      let size: [number, number];
      try { size = pngSize(path); } catch { continue; }
      const meta = readMeta(path);
      const id = idOf(library, path);
      if (filter.prefix && !id.startsWith(filter.prefix.replace(/\/?$/, '/'))) continue;
      if (filter.tags?.length && !filter.tags.some((t) => meta.tags?.includes(t) || id.split('/').includes(t))) continue;
      out.push({ id, path, width: size[0], height: size[1], meta });
    }
  };
  walk(library);
  return out.sort((a, b) => a.id.localeCompare(b.id));
}

export function readSticker(library: string, id: string): { sticker: Sticker; img: Img } {
  const path = stickerPath(library, id);
  if (!existsSync(path)) throw new Error(`no sticker "${id}" in ${library} (list them with "sticker list")`);
  const img = decodePng(readFileSync(path));
  return { sticker: { id: idOf(library, path), path, width: img.width, height: img.height, meta: readMeta(path) }, img };
}

export function saveSticker(library: string, id: string, img: Img, meta: StickerMeta, replace = false): Sticker {
  const path = stickerPath(library, id);
  if (existsSync(path) && !replace) throw new Error(`sticker "${id}" exists (pass replace to overwrite it)`);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, encodePng(img));
  writeFileSync(path.replace(/\.png$/i, '.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return { id: idOf(library, path), path, width: img.width, height: img.height, meta };
}

export function modifiedAt(path: string): number {
  try { return statSync(path).mtimeMs; } catch { return 0; }
}
