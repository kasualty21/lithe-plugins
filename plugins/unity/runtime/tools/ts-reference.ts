/**
 * Reference dump from the canonical TypeScript runtime, in the same JSON shape as PoseDump.
 *
 * It runs Lithe's REAL web runtime (src/runtime/character.ts: L2DCharacter, the part of L2DPlayer
 * that is not the canvas) on an exported `.l2d.json`,
 * with a WebGL context that accepts every call and draws nothing, then reads the posed skeleton,
 * the draw list (order, tint, skinned positions) and the clip polygons back out of the player.
 * Nothing here re-implements runtime logic, so a PoseDump mismatch is a porting bug.
 *
 *   node --import tsx runtimes/unity/tools/ts-reference.ts <file.l2d.json> <anim|-> <time>
 *        [--physics|--no-physics] [--layer name[:weight[:time]][:add|:replace]]... [--param name=value]...
 *        [--skin name] [--full]
 *   node --import tsx runtimes/unity/tools/ts-reference.ts <file.l2d.json> --script <steps.json> [--physics|--no-physics]
 *
 * This file only reads from src/; it is a test tool, not part of the Unity package.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import type { RuntimeData } from '@lithe/runtime/format';

// The Lithe checkout to compare against: compare.mjs sets LITHE_ROOT (default: the repo's ./lithe link).
const litheRoot = process.env.LITHE_ROOT;
if (!litheRoot) throw new Error('LITHE_ROOT is not set; run this through compare.mjs');
const { L2DCharacter } = await import(pathToFileURL(join(litheRoot, 'src', 'runtime', 'character.ts')).href);

/* eslint-disable @typescript-eslint/no-explicit-any */

function fakeCanvas(width: number, height: number): HTMLCanvasElement {
  // Every GL constant reads as 1 and every GL call returns a truthy object, so shader compile
  // and link checks pass and nothing is drawn.
  const gl: any = new Proxy({}, {
    get: (_t, prop) => (typeof prop === 'string' && /^[A-Z][A-Z0-9_]*$/.test(prop) ? 1 : () => ({})),
  });
  return { getContext: () => gl, width, height, clientWidth: width, clientHeight: height } as unknown as HTMLCanvasElement;
}

const g = globalThis as any;
g.requestAnimationFrame = () => 0;
g.cancelAnimationFrame = () => {};
// Tap reactions pick with Math.random(); PoseDump's script mode uses 0 as well.
Math.random = () => 0;

interface LayerSpec { name: string; weight: number; time?: number; mode: 'add' | 'replace' }

function parseLayer(spec: string): LayerSpec {
  const parts = spec.split(':');
  let mode: 'add' | 'replace' = 'add';
  if (parts.length > 1 && (parts[parts.length - 1] === 'add' || parts[parts.length - 1] === 'replace')) mode = parts.pop() as 'add' | 'replace';
  if (parts.length < 1 || parts.length > 3 || !parts[0]) throw new Error(`invalid --layer "${spec}"`);
  return { name: parts[0], weight: parts.length >= 2 ? Number(parts[1]) : 1, time: parts.length === 3 ? Number(parts[2]) : undefined, mode };
}

function bones(player: any, full: boolean): unknown[] {
  const sk = player.skeleton;
  return sk.bones.map((b: any, i: number) => {
    const w = sk.world[i];
    return full ? { name: b.name, worldOrigin: [w[4], w[5]], world: Array.from(w) } : { name: b.name, worldOrigin: [w[4], w[5]] };
  });
}

function draw(player: any): { layers: unknown[]; clips: unknown[] } {
  const clipName = new Map<unknown, string>();
  for (const [clip, d] of player.clips) clipName.set(d, clip.name);
  const layers = player.frameItems.map((item: any) => ({
    name: item.name,
    tint: Array.from(item.tint ?? [1, 1, 1, 1]),
    blend: item.blend ?? 'normal',
    clip: item.clip ? clipName.get(item.clip) : null,
    page: item.mesh.page,
    positions: Array.from(item.positions as Float32Array),
  }));
  const clips = [...player.clips].map(([clip, d]: [any, any]) => ({ name: clip.name, invert: !!clip.invert, polygon: Array.from(d.polygon as Float32Array) }));
  return { layers, clips };
}

function main(): void {
  const argv = process.argv.slice(2);
  const positional: string[] = [];
  const layers: LayerSpec[] = [];
  const params: [string, number][] = [];
  let physics = false, full = false, skin: string | undefined, script: string | undefined;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--physics') physics = true;
    else if (a === '--no-physics') physics = false;
    else if (a === '--full') full = true;
    else if (a === '--layer') layers.push(parseLayer(argv[++i]));
    else if (a === '--param') { const [n, v] = argv[++i].split('='); params.push([n, Number(v)]); }
    else if (a === '--skin') skin = argv[++i];
    else if (a === '--script') script = argv[++i];
    else positional.push(a);
  }
  const data = JSON.parse(readFileSync(positional[0], 'utf8').replace(/^﻿/, '')) as RuntimeData;

  if (script !== undefined) {
    const spec = JSON.parse(readFileSync(script, 'utf8'));
    const init = spec.init ?? {};
    const player: any = new L2DCharacter(data, { physics, animation: init.animation, skin: init.skin, autoplay: init.autoplay });
    const log: unknown[] = [];
    player.onEvent = (e: any) => log.push({
      type: 'event', name: e.name, int: e.int, float: e.float, string: e.string, audio: e.audio ?? null,
      volume: e.volume, balance: e.balance, time: e.time, animation: e.animation, slot: e.slot === undefined ? null : String(e.slot),
    });
    player.onComplete = (animation: string) => log.push({ type: 'complete', animation });
    player.onTap = (box: string, animation: string) => log.push({ type: 'tap', box, animation });
    for (const step of spec.steps) {
      switch (step.op) {
        case 'play': player.play(step.name, { loop: step.loop, from: step.from, fade: step.fade }); break;
        case 'setLayer': player.setLayer(step.slot, step.name, { weight: step.weight, fade: step.fade, loop: step.loop, mode: step.mode }); break;
        case 'clearLayer': player.clearLayer(step.slot, { fade: step.fade }); break;
        case 'setParam': player.setParam(step.name, step.value); break;
        case 'autoBlink': player.autoBlink = step.value; break;
        case 'seek': player.seek(step.time); break;
        case 'pause': player.pause(); break;
        case 'resume': player.resume(); break;
        case 'setSkin': player.setSkin(step.name ?? null); break;
        case 'physics': player.physics = step.value; break;
        case 'step': for (let k = 0; k < (step.n ?? 1); k++) player.update(step.dt); break;
        case 'tap': player.tap(step.x, step.y); break;
        case 'hit': log.push({ type: 'hit', boxes: player.hitTest(step.x, step.y) }); break;
        case 'point': { const p = player.getPoint(step.name); log.push({ type: 'point', value: p ? [p.x, p.y, p.rotation] : null }); break; }
        case 'dump':
          player.update(0);
          log.push({ type: 'frame', animation: player.animation ?? null, time: player.time, playing: player.playing, bones: bones(player, true), ...draw(player) });
          break;
        default: throw new Error(`unknown script op "${step.op}"`);
      }
    }
    process.stdout.write(JSON.stringify({ log }) + '\n');
    return;
  }

  const [, animName, timeText] = positional;
  const time = Number(timeText);
  const player: any = new L2DCharacter(data, { physics, skin, autoplay: false, animation: animName === '-' ? undefined : animName });
  if (animName === '-') {
    // The web player always starts a clip; drop it to pose the setup pose like `inspect` without --anim.
    player.anim = undefined;
    player.posed = undefined;
    player.refreshDeformable();
  }
  player.pause();
  layers.forEach((l, i) => player.setLayer(`cli_${i}`, l.name, { weight: l.weight, mode: l.mode }));
  for (const [name, value] of params) player.setParam(name, value);
  player.seek(time);
  // A held layer (name:weight:time) keeps its own clock; nothing advances it before the frame is posed.
  layers.forEach((l, i) => {
    if (l.time === undefined) return;
    for (const voice of player.expressionPlayback.slots.get(`cli_${i}`)) voice.time = l.time;
  });
  player.update(0);
  const out: Record<string, unknown> = { pose: { animation: animName, time, physics, via: 'L2DPlayer' }, bones: bones(player, full) };
  if (full) Object.assign(out, draw(player));
  process.stdout.write(JSON.stringify(out) + '\n');
}

main();
