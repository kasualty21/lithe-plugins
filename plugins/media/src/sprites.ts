// Sprite sheets: a clip's frames laid out in a grid on one PNG (or a few, when they do not fit),
// with a JSON in TexturePacker's "JSON hash" layout, which Phaser, PixiJS and most 2D engines read.
// Every frame is cut to the same box (the area any frame draws in, plus padding), so all cells are
// the same size; `spriteSourceSize` says where the box sits in the full render. Or, with `sequence`,
// one PNG per frame.

import { mkdirSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { encodePng } from './apng';

export interface SpriteFrame {
  width: number;
  height: number;
  /** Straight RGBA. */
  rgba: Uint8Array;
}

export interface SpriteOptions {
  /** Output folder. */
  outDir: string;
  /** File name stem: <base>.png / <base>.json, <base>-2.png ... for later pages, <base>_0000.png for a sequence. */
  base: string;
  /** Clip name, for frame names and `animations`. */
  animation: string;
  fps: number;
  loop: boolean;
  /** Cut frames to the area any of them draws in (default true). */
  trim?: boolean;
  /** Transparent pixels around each cell (default 2). */
  padding?: number;
  /** Largest page side in pixels (default 4096). */
  maxSize?: number;
  /** Columns in the grid (default: what makes a page closest to square). */
  cols?: number;
  /** One PNG per frame instead of a sheet. */
  sequence?: boolean;
}

export interface SpriteResult {
  files: string[];
  frames: number;
  cell: { width: number; height: number };
  pages: number;
  /** Where the cell sits in the full render. */
  box: { x: number; y: number; width: number; height: number };
  warnings: string[];
}

interface Box { x: number; y: number; w: number; h: number }

/**
 * Write a clip's frames as a sheet or a sequence. `open` is called twice when trimming (once to
 * find the box, once to place the frames), so it may re-render or hand back frames kept in memory.
 */
export function writeSprites(open: () => Iterable<SpriteFrame>, options: SpriteOptions): SpriteResult {
  const padding = Math.max(0, Math.round(options.padding ?? 2));
  const maxSize = Math.max(16, Math.round(options.maxSize ?? 4096));
  const warnings: string[] = [];

  let full: { width: number; height: number } | undefined;
  let union: Box | undefined;
  let count = 0;
  for (const f of open()) {
    if (!full) full = { width: f.width, height: f.height };
    else if (f.width !== full.width || f.height !== full.height) throw new Error('every frame must be the same size');
    count++;
    if (options.trim === false) continue;
    const b = opaqueBox(f);
    if (b) union = union ? merge(union, b) : b;
  }
  if (!full || !count) throw new Error('no frames to write');
  const box: Box = options.trim === false || !union ? { x: 0, y: 0, w: full.width, h: full.height } : union;
  if (options.trim !== false && !union) warnings.push('every frame is fully transparent');
  const trimmed = box.w !== full.width || box.h !== full.height;

  mkdirSync(options.outDir, { recursive: true });
  const durations = Array.from({ length: count }, (_, i) => Math.round(((i + 1) * 1000) / options.fps) - Math.round((i * 1000) / options.fps));
  const names = Array.from({ length: count }, (_, i) => `${options.animation}_${String(i).padStart(4, '0')}`);
  const files: string[] = [];

  if (options.sequence) {
    let i = 0;
    for (const f of open()) {
      if (i >= count) break;
      const file = join(options.outDir, `${options.base}_${String(i).padStart(4, '0')}.png`);
      writeFileSync(file, encodePng(box.w, box.h, cut(f, box)));
      files.push(file);
      i++;
    }
    const json = join(options.outDir, `${options.base}.json`);
    writeFileSync(json, JSON.stringify({
      frames: Object.fromEntries(names.map((n, k) => [n, {
        file: basename(files[k]),
        sourceSize: { w: full.width, h: full.height },
        spriteSourceSize: { x: box.x, y: box.y, w: box.w, h: box.h },
        duration: durations[k],
      }])),
      animations: { [options.animation]: names },
      meta: meta(options, undefined, { w: box.w, h: box.h }),
    }, null, 1));
    files.push(json);
    return { files, frames: count, cell: { width: box.w, height: box.h }, pages: 0, box: { x: box.x, y: box.y, width: box.w, height: box.h }, warnings };
  }

  const cellW = box.w + padding * 2, cellH = box.h + padding * 2;
  if (cellW > maxSize || cellH > maxSize) throw new Error(`one frame (${cellW}x${cellH} with padding) is bigger than the largest page (${maxSize}); lower --scale or raise --max-size`);
  const fitCols = Math.floor(maxSize / cellW), fitRows = Math.floor(maxSize / cellH);
  const perPage = fitCols * fitRows;
  const pages = Math.ceil(count / perPage);
  if (pages > 1) warnings.push(`the clip needs ${pages} pages at this size; engines load them as one sheet only if they read "related_multi_packs" (lower --scale or --fps to fit one page)`);
  const layout = (k: number) => {
    // A page close to square; the last page only as big as its frames need.
    const cols = Math.max(1, Math.min(fitCols, options.cols ?? Math.ceil(Math.sqrt((k * cellH) / cellW))));
    const rows = Math.ceil(k / cols);
    if (rows > fitRows) throw new Error(`--cols ${cols} makes a page ${rows * cellH} pixels tall, more than --max-size ${maxSize}`);
    return { cols, rows };
  };

  const pageFile = (p: number) => `${options.base}${p ? `-${p + 1}` : ''}`;
  const allJson = Array.from({ length: pages }, (_, p) => `${pageFile(p)}.json`);
  let page: { cols: number; rows: number; rgba: Uint8Array; width: number; height: number; first: number; n: number } | undefined;
  const flush = () => {
    if (!page) return;
    const p = Math.floor(page.first / perPage);
    const png = join(options.outDir, `${pageFile(p)}.png`);
    writeFileSync(png, encodePng(page.width, page.height, page.rgba));
    const frames: Record<string, unknown> = {};
    for (let k = 0; k < page.n; k++) {
      const i = page.first + k;
      frames[names[i]] = {
        frame: { x: (k % page.cols) * cellW + padding, y: Math.floor(k / page.cols) * cellH + padding, w: box.w, h: box.h },
        rotated: false,
        trimmed,
        spriteSourceSize: { x: box.x, y: box.y, w: box.w, h: box.h },
        sourceSize: { w: full!.width, h: full!.height },
        duration: durations[i],
      };
    }
    const pageNames = names.slice(page.first, page.first + page.n);
    const json = join(options.outDir, allJson[p]);
    writeFileSync(json, JSON.stringify({
      frames,
      animations: { [options.animation]: pageNames },
      meta: {
        ...meta(options, `${pageFile(p)}.png`, { w: page.width, h: page.height }),
        ...(pages > 1 ? { related_multi_packs: allJson.filter((_, q) => q !== p) } : {}),
      },
    }, null, 1));
    files.push(png, json);
    page = undefined;
  };

  let i = 0;
  for (const f of open()) {
    if (i >= count) break;
    if (!page) {
      const n = Math.min(perPage, count - i);
      const { cols, rows } = layout(n);
      const width = cols * cellW, height = rows * cellH;
      page = { cols, rows, width, height, rgba: new Uint8Array(width * height * 4), first: i, n };
    }
    const k = i - page.first;
    blit(page.rgba, page.width, cut(f, box), box.w, box.h, (k % page.cols) * cellW + padding, Math.floor(k / page.cols) * cellH + padding);
    i++;
    if (i - page.first === page.n) flush();
  }
  flush();
  return { files, frames: count, cell: { width: box.w, height: box.h }, pages, box: { x: box.x, y: box.y, width: box.w, height: box.h }, warnings };
}

function meta(options: SpriteOptions, image: string | undefined, size: { w: number; h: number }): Record<string, unknown> {
  return {
    app: 'Lithe media plugin',
    version: '1.0',
    ...(image ? { image } : {}),
    format: 'RGBA8888',
    size,
    scale: '1',
    fps: options.fps,
    loop: options.loop,
  };
}

/** The rectangle holding every pixel with any alpha, or undefined when the frame is empty. */
export function opaqueBox(f: SpriteFrame): Box | undefined {
  const { width: w, height: h, rgba } = f;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      if (rgba[(y * w + x) * 4 + 3] !== 0) {
        if (x < x0) x0 = x;
        if (x > x1) x1 = x;
        if (y < y0) y0 = y;
        y1 = y;
      }
    }
  }
  return x1 < 0 ? undefined : { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1 };
}

function merge(a: Box, b: Box): Box {
  const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
  return { x, y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y };
}

function cut(f: SpriteFrame, b: Box): Uint8Array {
  if (b.x === 0 && b.y === 0 && b.w === f.width && b.h === f.height) return f.rgba;
  const out = new Uint8Array(b.w * b.h * 4);
  for (let y = 0; y < b.h; y++) {
    const from = ((b.y + y) * f.width + b.x) * 4;
    out.set(f.rgba.subarray(from, from + b.w * 4), y * b.w * 4);
  }
  return out;
}

function blit(dst: Uint8Array, dstW: number, src: Uint8Array, w: number, h: number, x: number, y: number): void {
  for (let row = 0; row < h; row++) dst.set(src.subarray(row * w * 4, (row + 1) * w * 4), ((y + row) * dstW + x) * 4);
}
