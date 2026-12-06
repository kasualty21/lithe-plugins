import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import type { PluginCommandContext, PluginRenderOptions, PluginToolHelpers } from '@lithe/plugins/api';
import type { ToolContext } from '@lithe/mcp/tools';
import { AKANE, testHost } from '../../../test/host';
import { activate } from './index';

const host = testHost('media');
const plugin = activate(host);
const dir = mkdtempSync(join(tmpdir(), 'lithe-media-e2e-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const ffmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;

// The face, small, so each clip renders quickly.
const CROP: [number, number, number, number] = [362, 160, 300, 240];

function command(name: string) {
  return plugin.commands!.find((c) => c.name === name)!;
}

/** A command context the way Lithe's CLI builds it, with the render flags already read. */
function ctx(args: string[], values: Record<string, string | boolean | undefined>, render: PluginRenderOptions): PluginCommandContext {
  return {
    args,
    values,
    expression: () => undefined,
    frameOptions: (_rig, defaults = {}) => ({ background: defaults.background, crop: CROP, scale: 0.25, ...render }),
  };
}

function probe(file: string): { frames: number; width: number; height: number; audio: boolean } {
  const r = spawnSync('ffprobe', ['-v', 'error', '-count_frames', '-show_entries', 'stream=codec_type,width,height,nb_read_frames', '-of', 'json', file], { encoding: 'utf8' });
  const streams = (JSON.parse(r.stdout) as { streams: { codec_type: string; width?: number; height?: number; nb_read_frames?: string }[] }).streams;
  const v = streams.find((s) => s.codec_type === 'video')!;
  return { frames: Number(v.nb_read_frames), width: v.width!, height: v.height!, audio: streams.some((s) => s.codec_type === 'audio') };
}

describe('video', () => {
  it('writes GIF and APNG with no ffmpeg involved', async () => {
    const gif = join(dir, 'talk.gif');
    const r = await command('video').run(ctx([AKANE], { out: gif }, { anim: 'talk', fps: 10 }));
    expect(r.report).toMatchObject({ format: 'gif', animation: 'talk', width: 75, height: 60, frames: 12, fps: 10 });
    expect(r.text).toMatch(/^wrote .*talk\.gif \(75x60, 12 frames at 10 fps, \d+ KB\) "talk"$/);
    expect(readFileSync(gif).subarray(0, 6).toString()).toBe('GIF89a');

    const apng = join(dir, 'talk.apng');
    const a = await command('video').run(ctx([AKANE], { out: apng, 'play-once': true }, { anim: 'talk', fps: 10, background: undefined }));
    expect(a.report).toMatchObject({ format: 'apng', frames: 12 });
    if (ffmpeg) {
      expect(probe(gif)).toMatchObject({ frames: 12, width: 75, height: 60 });
      expect(probe(apng)).toMatchObject({ frames: 12, width: 75, height: 60 });
    }
  });

  it.skipIf(!ffmpeg)('writes MP4 and WebM through ffmpeg', async () => {
    const mp4 = join(dir, 'blink.mp4');
    const r = await command('video').run(ctx([AKANE], { out: mp4 }, { anim: 'talk', fps: 10, loops: 2 }));
    expect(r.report).toMatchObject({ format: 'mp4', frames: 24, audio: 0 });
    // H.264 pads odd sides to even.
    expect(probe(mp4)).toMatchObject({ frames: 24, width: 76, height: 60, audio: false });
    const webm = join(dir, 'talk.webm');
    await command('video').run(ctx([AKANE], { out: webm }, { anim: 'talk', fps: 10 }));
    expect(probe(webm)).toMatchObject({ frames: 12, width: 75, height: 60 });
  });

  it('says what it needs', async () => {
    await expect(command('video').run(ctx([AKANE], {}, {}))).rejects.toThrow(/--out/);
    await expect(command('video').run(ctx([AKANE], { out: join(dir, 'x.avi') }, {}))).rejects.toThrow(/\.mp4, \.webm, \.gif, \.apng/);
    const old = activate({ ...host, renderFrames: undefined });
    await expect(old.commands![0].run(ctx([AKANE], { out: join(dir, 'x.gif') }, {}))).rejects.toThrow(/needs a newer Lithe/);
  });
});

describe('sprites', () => {
  it('writes one sheet per clip, leaving out clips that only drive a parameter', () => {
    const out = join(dir, 'sheets');
    const r = command('sprites').run(ctx([AKANE], { out }, { fps: 4 })) as { report: { clips: { animation: string; frames: number }[] }; text: string };
    const names = r.report.clips.map((c) => c.animation);
    const rig = host.readRig(AKANE);
    expect(names.length).toBeGreaterThan(0);
    expect(names.some((n) => rig.parameters!.some((p) => p.animation === n))).toBe(false);
    expect(names).toContain('idle');
    expect(existsSync(join(out, 'akane_idle.png'))).toBe(true);
    const idle = JSON.parse(readFileSync(join(out, 'akane_idle.json'), 'utf8'));
    // idle is 5.4 s: 22 frames at 4 fps.
    expect(idle.animations.idle.length).toBe(22);
    expect(idle.meta).toMatchObject({ fps: 4, loop: true, image: 'akane_idle.png' });
    expect(r.text).toMatch(/idle: 22 frames of \d+x\d+ on 1 page/);
  });

  it('writes one clip as a PNG sequence, and through the export format', () => {
    const seq = join(dir, 'seq');
    command('sprites').run(ctx([AKANE], { out: seq, anim: 'talk', sequence: true }, { fps: 5, anim: 'talk' }));
    expect(readdirSync(seq).sort()).toEqual(['akane.json', ...Array.from({ length: 6 }, (_, i) => `akane_000${i}.png`)]);

    const out = join(dir, 'export');
    const report = plugin.exports![0].run(AKANE, out, { fps: 2, atlasScale: 0.1 });
    expect(report.summary).toMatch(/^wrote \d+ files to /);
    expect(report.warnings).toEqual([]);
    expect(report.files.every((f) => existsSync(f))).toBe(true);
  });
});

describe('render_media MCP tool', () => {
  const helpers: PluginToolHelpers = {
    safePath: (_c, p) => resolve(String(p)),
    optPath: (_c, p) => (p === undefined ? undefined : resolve(String(p))),
    asString: (v) => (v === undefined ? undefined : String(v)),
    asNumber: (v) => (v === undefined ? undefined : Number(v)),
    asBoolean: (v) => (v === undefined ? undefined : Boolean(v)),
    jsonResult: (data, isError) => ({ content: [{ type: 'text', text: JSON.stringify(data) }], ...(isError ? { isError } : {}) }),
  };
  const tool = plugin.mcpTools!(helpers)[0];
  const call = async (args: Record<string, unknown>) => JSON.parse(((await tool.handler(args, {} as ToolContext)).content[0] as { text: string }).text);

  it('renders video and sprites', async () => {
    expect(tool.definition.name).toBe('render_media');
    const gif = await call({ rigPath: AKANE, format: 'video', out: join(dir, 'mcp.gif'), anim: 'talk', fps: 5, crop: CROP, scale: 0.2 });
    expect(gif).toMatchObject({ format: 'gif', frames: 6, width: 60, height: 48 });
    const sprites = await call({ rigPath: AKANE, format: 'sprites', out: join(dir, 'mcp-sprites'), anim: 'talk', fps: 5, scale: 0.1, background: '#ffffff' });
    expect(sprites.clips[0]).toMatchObject({ animation: 'talk', frames: 6 });
    await expect(call({ rigPath: AKANE, format: 'video', out: join(dir, 'x.gif'), background: 'red' })).rejects.toThrow(/#rrggbb/);
  });
});
