// What the media commands, MCP tool and export format share: render a clip through Lithe's host and
// write it as video, GIF, APNG or sprites.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, extname, resolve } from 'node:path';
import type { PluginHost, PluginRender, PluginRenderOptions, PluginRenderedFrame } from '@lithe/plugins/api';
import { encodeApng } from './apng';
import { eventAudio, writeWithFfmpeg } from './ffmpeg';
import { encodeGif } from './gif';
import { writeSprites, type SpriteResult } from './sprites';

export const VIDEO_EXTENSIONS = ['.mp4', '.webm', '.gif', '.apng'] as const;
/** Frames kept in memory between passes up to this many bytes; past it they are rendered again. */
const KEEP_LIMIT = 512 * 1024 * 1024;
/** What `video` draws behind the character unless --bg says otherwise (Studio's backdrop). */
export const VIDEO_BACKGROUND: [number, number, number, number] = [30, 31, 34, 255];

export interface VideoOptions {
  /** GIF: error-diffusion dithering (default true). */
  dither?: boolean;
  /** GIF: most colours (default 256). */
  colors?: number;
  /** GIF / APNG: play once instead of forever. */
  playOnce?: boolean;
  /** MP4 / WebM: leave out event sounds. */
  noAudio?: boolean;
}

export interface MediaReport {
  out: string;
  format: string;
  animation: string;
  width: number;
  height: number;
  frames: number;
  fps: number;
  bytes?: number;
  warnings: string[];
  [key: string]: unknown;
}

export function renderOf(host: PluginHost, rigPath: string, options: PluginRenderOptions): PluginRender {
  if (!host.renderFrames) throw new Error('the media plugin needs a newer Lithe (one whose plugin host can render frames); update Lithe');
  return host.renderFrames(rigPath, options);
}

/**
 * A frame source that can be read more than once: kept in memory when small enough, rendered again
 * otherwise (physics makes frames depend on the ones before, so a pass always starts at frame 0).
 */
export function reusable(host: PluginHost, rigPath: string, options: PluginRenderOptions): { render: PluginRender; open: () => Iterable<PluginRenderedFrame> } {
  const render = renderOf(host, rigPath, options);
  const { plan } = render;
  if (plan.width * plan.height * 4 * plan.total <= KEEP_LIMIT) {
    let kept: PluginRenderedFrame[] | undefined;
    return { render, open: () => (kept ??= [...render.frames]) };
  }
  let first = true;
  return {
    render,
    open: () => {
      if (first) { first = false; return render.frames; }
      return renderOf(host, rigPath, options).frames;
    },
  };
}

export async function writeVideo(host: PluginHost, rigPath: string, out: string, render: PluginRenderOptions, options: VideoOptions = {}): Promise<MediaReport> {
  const ext = extname(out).toLowerCase();
  if (!(VIDEO_EXTENSIONS as readonly string[]).includes(ext)) throw new Error(`video writes ${VIDEO_EXTENSIONS.join(', ')} (got "${ext || out}")`);
  const warnings: string[] = [];
  const file = resolve(out);
  if (ext === '.mp4' || ext === '.webm') {
    const r = renderOf(host, rigPath, render);
    const audio = options.noAudio ? [] : eventAudio(host.readRig(rigPath), rigPath, r.plan.animation, r.plan.loops, warnings);
    const written = await writeWithFfmpeg(file, r.frames, r.plan.fps, audio);
    return { out: file, format: ext.slice(1), animation: r.plan.animation, width: written.width, height: written.height, frames: written.frames, fps: r.plan.fps, audio: audio.length, warnings };
  }
  if (ext === '.gif') {
    const { render: r, open } = reusable(host, rigPath, render);
    const gif = encodeGif(open, { fps: r.plan.fps, loop: !options.playOnce, dither: options.dither, maxColors: options.colors });
    warnings.push(...gif.warnings);
    if (gif.transparent) warnings.push('GIF transparency is on or off per pixel, so soft edges turn hard; use --bg <colour> or .apng for smooth edges');
    save(file, gif.bytes);
    return { out: file, format: 'gif', animation: r.plan.animation, width: r.plan.width, height: r.plan.height, frames: r.plan.total, fps: r.plan.fps, bytes: gif.bytes.length, colors: gif.colors, warnings };
  }
  const r = renderOf(host, rigPath, render);
  const apng = encodeApng(r.frames, { fps: r.plan.fps, loop: !options.playOnce });
  save(file, apng.bytes);
  return { out: file, format: 'apng', animation: r.plan.animation, width: r.plan.width, height: r.plan.height, frames: apng.frames, fps: r.plan.fps, bytes: apng.bytes.length, warnings };
}

export interface SpritesOptions {
  sequence?: boolean;
  trim?: boolean;
  padding?: number;
  maxSize?: number;
  cols?: number;
}

export interface SpritesReport {
  outDir: string;
  clips: (SpriteResult & { animation: string })[];
  files: string[];
  warnings: string[];
}

/** The clips worth a sheet: every clip but those that only drive a parameter. */
export function sheetClips(host: PluginHost, rigPath: string): string[] {
  const rig = host.readRig(rigPath);
  const driving = new Set((rig.parameters ?? []).map((p) => p.animation));
  return rig.animations.map((a) => a.name).filter((n) => !driving.has(n));
}

export function writeSpriteSheets(host: PluginHost, rigPath: string, outDir: string, clips: readonly string[], render: PluginRenderOptions, options: SpritesOptions = {}): SpritesReport {
  if (!clips.length) throw new Error('the rig has no clips to write');
  const rigName = host.readRig(rigPath).name || 'character';
  const results: SpritesReport['clips'] = [];
  const warnings: string[] = [];
  for (const clip of clips) {
    const { render: r, open } = reusable(host, rigPath, { ...render, anim: clip });
    const result = writeSprites(open, {
      outDir: resolve(outDir),
      base: clips.length === 1 && render.anim ? safeName(rigName) : `${safeName(rigName)}_${safeName(clip)}`,
      animation: clip,
      fps: r.plan.fps,
      loop: r.plan.loop,
      ...options,
    });
    results.push({ ...result, animation: clip });
    warnings.push(...result.warnings.map((w) => `${clip}: ${w}`));
  }
  return { outDir: resolve(outDir), clips: results, files: results.flatMap((c) => c.files), warnings };
}

export function spritesSummary(report: SpritesReport, sequence: boolean): string {
  const lines = report.clips.map((c) => sequence
    ? `  ${c.animation}: ${c.frames} frames of ${c.cell.width}x${c.cell.height} as PNGs`
    : `  ${c.animation}: ${c.frames} frames of ${c.cell.width}x${c.cell.height} on ${c.pages} page${c.pages === 1 ? '' : 's'}`);
  return [`wrote ${report.files.length} files to ${report.outDir}`, ...lines, ...report.warnings.map((w) => `  warning: ${w}`)].join('\n');
}

function safeName(name: string): string {
  return name.replace(/[^\w.-]+/g, '_') || 'clip';
}

function save(file: string, bytes: Uint8Array): void {
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, bytes);
}
