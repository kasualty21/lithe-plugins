// Media plugin: a clip as video (MP4, WebM through ffmpeg), GIF or APNG (no ffmpeg), and sprite
// sheets or PNG sequences for engines without a Lithe runtime.

import type { LithePlugin, PluginCommandContext, PluginHost, PluginRenderOptions } from '@lithe/plugins/api';
import {
  sheetClips,
  spritesSummary,
  VIDEO_BACKGROUND,
  VIDEO_EXTENSIONS,
  writeSpriteSheets,
  writeVideo,
  type MediaReport,
} from './media';

const VIDEO_HELP = `l2d video - render a clip to .mp4, .webm, .gif or .apng

Usage:
  l2d video <rig.json> --out <clip.mp4|.webm|.gif|.apng> [--anim <name>] [--fps <n>] [--loops <n>]
            [--crop <x,y,w,h>] [--scale <s>] [--bg <#rrggbb|transparent>] [--skin <name>]
            [--layer <spec>] [--param <name=value>] [--no-physics]
            [--no-audio] [--no-dither] [--colors <2..256>] [--play-once] [--json]

.mp4 and .webm need ffmpeg on PATH and carry the clip's event sounds (--no-audio leaves them out).
.gif and .apng need nothing else. GIF has 256 colours and on/off transparency; APNG keeps every
colour and soft alpha. The background is #1e1f22 unless --bg says otherwise; --bg transparent
gives .webm, .gif and .apng a see-through background.`;

const SPRITES_HELP = `l2d sprites - render clips as sprite sheets (PNG + TexturePacker JSON) or PNG sequences

Usage:
  l2d sprites <rig.json> --out <folder> [--anim <name> | --all-anims] [--fps <n>] [--sequence]
              [--no-trim] [--padding <px>] [--max-size <px>] [--cols <n>]
              [--crop <x,y,w,h>] [--scale <s>] [--bg <#rrggbb|transparent>] [--skin <name>]
              [--layer <spec>] [--param <name=value>] [--no-physics] [--json]

Without --anim, every clip except those that only drive a parameter (as --all-anims). Each clip
becomes <rig>_<clip>.png and .json in --out (just <rig>.png/.json with --anim): a grid of equal
cells, cut to the area any frame draws in, plus 2 px padding. Phaser, PixiJS and most engines read
the JSON ("animations" lists the clip's frames; each frame has its duration in ms). --sequence
writes <rig>_<clip>_0000.png ... instead. Default 12 fps, transparent background.`;

function int(v: unknown, name: string): number | undefined {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isInteger(n)) throw new Error(`--${name} must be a whole number (got "${v}")`);
  return n;
}

function renderFlags(ctx: PluginCommandContext, rigPath: string, background?: [number, number, number, number]): PluginRenderOptions {
  if (!ctx.frameOptions) throw new Error('the media plugin needs a newer Lithe (one that hands plugin commands the render flags); update Lithe');
  return ctx.frameOptions(rigPath, { background });
}

function videoText(r: MediaReport): string {
  const size = r.bytes !== undefined ? `, ${(r.bytes / 1024).toFixed(0)} KB` : '';
  return [`wrote ${r.out} (${r.width}x${r.height}, ${r.frames} frames at ${r.fps} fps${size}) "${r.animation}"`, ...r.warnings.map((w) => `  warning: ${w}`)].join('\n');
}

export function activate(host: PluginHost): LithePlugin {
  return {
    commands: [
      {
        name: 'video',
        summary: 'Render a clip to .mp4/.webm (ffmpeg) or .gif/.apng.',
        help: VIDEO_HELP,
        flags: { 'no-audio': 'boolean', 'no-dither': 'boolean', colors: 'string', 'play-once': 'boolean' },
        run: async (ctx) => {
          const rigPath = ctx.args[0];
          if (!rigPath) throw new Error('video needs <rig.json>');
          const out = ctx.values.out;
          if (typeof out !== 'string') throw new Error(`video needs --out <file${VIDEO_EXTENSIONS.join('|')}>`);
          const report = await writeVideo(host, rigPath, out, renderFlags(ctx, rigPath, VIDEO_BACKGROUND), {
            noAudio: ctx.values['no-audio'] === true,
            dither: ctx.values['no-dither'] !== true,
            colors: int(ctx.values.colors, 'colors'),
            playOnce: ctx.values['play-once'] === true,
          });
          return { report, text: videoText(report) };
        },
      },
      {
        name: 'sprites',
        summary: 'Render clips as sprite sheets (PNG + JSON) or PNG sequences.',
        help: SPRITES_HELP,
        flags: { sequence: 'boolean', padding: 'string', 'max-size': 'string' },
        run: (ctx) => {
          const rigPath = ctx.args[0];
          if (!rigPath) throw new Error('sprites needs <rig.json>');
          const out = ctx.values.out;
          if (typeof out !== 'string') throw new Error('sprites needs --out <folder>');
          const render = renderFlags(ctx, rigPath);
          render.fps ??= 12;
          const anim = typeof ctx.values.anim === 'string' && !ctx.values['all-anims'] ? ctx.values.anim : undefined;
          const clips = anim ? [anim] : sheetClips(host, rigPath);
          const sequence = ctx.values.sequence === true;
          const report = writeSpriteSheets(host, rigPath, out, clips, { ...render, anim }, {
            sequence,
            trim: ctx.values['no-trim'] !== true,
            padding: int(ctx.values.padding, 'padding'),
            maxSize: int(ctx.values['max-size'], 'max-size'),
            cols: int(ctx.values.cols, 'cols'),
          });
          return { report, text: spritesSummary(report, sequence) };
        },
      },
    ],
    exports: [
      {
        format: 'sprites',
        title: 'Sprite sheets (PNG + JSON)',
        summary: '--out is a folder: one sheet and TexturePacker JSON per clip (parameter clips left out), at --fps (default 12) and --atlas-scale (default 1).',
        run: (rigPath, outDir, options) => {
          const report = writeSpriteSheets(host, rigPath, outDir, sheetClips(host, rigPath), {
            fps: options.fps ?? 12,
            ...(options.atlasScale !== undefined ? { scale: options.atlasScale } : {}),
            ...(options.expression ? { expression: options.expression } : {}),
          });
          return { files: report.files, warnings: report.warnings, summary: spritesSummary(report, false).split('\n')[0], clips: report.clips.map((c) => c.animation) };
        },
      },
    ],
    mcpTools: ({ safePath, optPath, asString, asNumber, asBoolean, jsonResult }) => [
      {
        definition: {
          name: 'render_media',
          description:
            'Render a clip to a file people can watch or a game can load. format "video": out ends in .mp4 or .webm (ffmpeg, with event sounds), .gif or .apng (no ffmpeg; APNG keeps soft alpha). ' +
            'format "sprites": out is a folder; each clip (or just anim) becomes a sheet PNG + TexturePacker JSON (Phaser/PixiJS), or PNG files with sequence: true. ' +
            'Background: video #1e1f22, sprites transparent, unless background is given ("transparent" or #rrggbb).',
          inputSchema: {
            type: 'object',
            properties: {
              rigPath: { type: 'string' },
              format: { type: 'string', enum: ['video', 'sprites'] },
              out: { type: 'string', description: 'video: the file; sprites: the folder.' },
              anim: { type: 'string', description: 'The clip (video: default the first; sprites: default every non-parameter clip).' },
              fps: { type: 'number', description: 'Default 30 (video), 12 (sprites).' },
              loops: { type: 'number', description: 'video: times to repeat the clip.' },
              crop: { type: 'array', items: { type: 'number' }, minItems: 4, maxItems: 4, description: '[x, y, w, h] in rig pixels.' },
              scale: { type: 'number' },
              background: { type: 'string' },
              sequence: { type: 'boolean', description: 'sprites: PNG per frame instead of a sheet.' },
              playOnce: { type: 'boolean', description: 'gif / apng: play once.' },
            },
            required: ['rigPath', 'format', 'out'],
            additionalProperties: false,
          },
        },
        handler: async (args, ctx) => {
          const rigPath = safePath(ctx, args.rigPath, 'rigPath');
          const out = optPath(ctx, args.out, 'out') ?? (() => { throw new Error('out is required'); })();
          const format = asString(args.format, 'format');
          const bg = asString(args.background, 'background');
          const background = bg === undefined ? undefined : parseColour(bg);
          const crop = args.crop;
          if (crop !== undefined && (!Array.isArray(crop) || crop.length !== 4 || crop.some((v) => typeof v !== 'number'))) throw new Error('crop must be [x, y, w, h]');
          const render: PluginRenderOptions = {
            anim: asString(args.anim, 'anim'),
            fps: asNumber(args.fps, 'fps'),
            loops: asNumber(args.loops, 'loops'),
            crop: crop as [number, number, number, number] | undefined,
            scale: asNumber(args.scale, 'scale'),
          };
          if (format === 'video') {
            const report = await writeVideo(host, rigPath, out, { ...render, background: bg === undefined ? VIDEO_BACKGROUND : background }, { playOnce: asBoolean(args.playOnce, 'playOnce') === true });
            return jsonResult(report);
          }
          if (format === 'sprites') {
            const clips = render.anim ? [render.anim] : sheetClips(host, rigPath);
            const report = writeSpriteSheets(host, rigPath, out, clips, { ...render, fps: render.fps ?? 12, background }, { sequence: asBoolean(args.sequence, 'sequence') === true });
            return jsonResult(report);
          }
          throw new Error('format must be "video" or "sprites"');
        },
      },
    ],
  };
}

function parseColour(text: string): [number, number, number, number] | undefined {
  if (text === 'transparent') return undefined;
  const m = /^#?([0-9a-f]{6})$/i.exec(text);
  if (!m) throw new Error(`background must be "transparent" or #rrggbb (got "${text}")`);
  const v = parseInt(m[1], 16);
  return [(v >> 16) & 255, (v >> 8) & 255, v & 255, 255];
}
