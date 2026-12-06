// MP4 and WebM through ffmpeg (which must be on PATH), with the clip's event sounds mixed in.

import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { RigData } from '@lithe/core/types';

export interface FfmpegFrame {
  width: number;
  height: number;
  rgba: Uint8Array;
}

export interface AudioClip {
  file: string;
  delayMs: number;
  volume: number;
  balance: number;
}

export function hasFfmpeg(): boolean {
  try {
    return spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
}

/** Event sounds of a clip across its repeats, as ffmpeg inputs. Missing files are warned about once each. */
export function eventAudio(rig: RigData, rigPath: string, animation: string, loops: number, warnings: string[]): AudioClip[] {
  const anim = rig.animations.find((a) => a.name === animation);
  if (!anim?.events?.length || !rig.events?.length) return [];
  const rigDir = dirname(resolve(rigPath));
  const defs = new Map(rig.events.map((e) => [e.name, e]));
  const missing = new Set<string>();
  const clips: AudioClip[] = [];
  for (let loop = 0; loop < loops; loop++) {
    for (const k of anim.events) {
      const def = defs.get(k.event);
      if (!def?.audio) continue;
      const file = resolve(rigDir, def.audio);
      if (!existsSync(file)) {
        if (!missing.has(def.audio)) warnings.push(`event "${k.event}" audio file not found: ${def.audio}`);
        missing.add(def.audio);
        continue;
      }
      clips.push({
        file,
        delayMs: Math.max(0, Math.round((loop * anim.duration + k.t) * 1000)),
        volume: k.volume ?? def.volume ?? 1,
        balance: k.balance ?? def.balance ?? 0,
      });
    }
  }
  return clips;
}

/** The ffmpeg arguments for raw RGBA frames on stdin, written to `out` (.mp4 or .webm). */
export function ffmpegArgs(out: string, width: number, height: number, fps: number, audio: readonly AudioClip[]): string[] {
  const mp4 = out.toLowerCase().endsWith('.mp4');
  const args = ['-y', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'rgba', '-s', `${width}x${height}`, '-r', String(fps), '-i', '-'];
  for (const clip of audio) args.push('-i', clip.file);
  // H.264 in 4:2:0 needs even sides.
  const pad = 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
  const video = mp4
    ? ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-crf', '18', '-movflags', '+faststart']
    : ['-c:v', 'libvpx-vp9', '-pix_fmt', 'yuva420p', '-b:v', '0', '-crf', '30'];
  if (!audio.length) {
    if (mp4) args.push('-vf', pad);
    args.push(...video, out);
    return args;
  }
  const filters: string[] = [];
  if (mp4) filters.push(`[0:v]${pad}[vout]`);
  const labels = audio.map((clip, i) => {
    const left = clip.volume * (clip.balance > 0 ? 1 - clip.balance : 1);
    const right = clip.volume * (clip.balance < 0 ? 1 + clip.balance : 1);
    filters.push(`[${i + 1}:a]aformat=channel_layouts=stereo,pan=stereo|c0=${left.toFixed(4)}*c0|c1=${right.toFixed(4)}*c1,adelay=${clip.delayMs}|${clip.delayMs}[a${i}]`);
    return `[a${i}]`;
  });
  filters.push(labels.length === 1 ? `${labels[0]}anull[aout]` : `${labels.join('')}amix=inputs=${labels.length}:duration=longest:normalize=0[aout]`);
  args.push('-filter_complex', filters.join(';'), '-map', mp4 ? '[vout]' : '0:v', '-map', '[aout]', ...video);
  args.push('-c:a', mp4 ? 'aac' : 'libopus', '-shortest');
  args.push(out);
  return args;
}

/** Stream frames into ffmpeg. Resolves when ffmpeg has written the file. */
export async function writeWithFfmpeg(out: string, frames: Iterable<FfmpegFrame>, fps: number, audio: readonly AudioClip[]): Promise<{ frames: number; width: number; height: number }> {
  const iterator = frames[Symbol.iterator]();
  const first = iterator.next();
  if (first.done) throw new Error('no frames to write');
  const { width, height } = first.value;
  mkdirSync(dirname(resolve(out)), { recursive: true });
  const stderr: Buffer[] = [];
  const ff = spawn('ffmpeg', ffmpegArgs(out, width, height, fps, audio), { stdio: ['pipe', 'ignore', 'pipe'] });
  ff.stderr.on('data', (d: Buffer) => stderr.push(d));
  const done = new Promise<void>((res, rej) => {
    ff.on('error', (e) => rej(new Error(`could not run ffmpeg (${e.message}); install it and put it on PATH, or write .gif / .apng, which need no ffmpeg`)));
    ff.on('close', (code) => (code === 0 ? res() : rej(new Error(`ffmpeg exited with code ${code}${stderr.length ? `: ${Buffer.concat(stderr).toString().trim()}` : ''}`))));
  });
  // ffmpeg closing early (bad arguments) breaks the pipe; report its own error instead.
  ff.stdin.on('error', () => {});
  let count = 0;
  const write = async (rgba: Uint8Array) => {
    count++;
    if (ff.stdin.write(rgba)) return;
    // Wait for ffmpeg to take more, or to stop (then `done` says why).
    await new Promise<void>((r) => {
      const go = () => { ff.stdin.off('drain', go); ff.off('close', go); r(); };
      ff.stdin.on('drain', go);
      ff.on('close', go);
    });
  };
  try {
    await write(first.value.rgba);
    for (let r = iterator.next(); !r.done; r = iterator.next()) {
      if (r.value.width !== width || r.value.height !== height) throw new Error('every frame must be the same size');
      await write(r.value.rgba);
    }
  } finally {
    ff.stdin.end();
  }
  await done;
  return { frames: count, width, height };
}
