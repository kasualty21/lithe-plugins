// Intensity tiers: one scene made into a set of clips (slow, fast, peak, a one-shot finish...)
// that a game switches between live. The scene is a motion script whose beats may use "$name"
// values; each tier fills them in (tempo, strength) and is compiled to the clip <scene>@<tier>.
// A looping tier's length is a whole number of strokes at its tempo, so it loops cleanly.
// runtime/scene-player.js crossfades between tiers at the same point in the stroke.
//
// Reactive detail: each looping tier also gets the small things that make it read as alive at its
// level, unless the scene turns them off or already does them itself: breathing locked to the
// stroke tempo (pant), the face (react: lids, lips, brows, slower blinks, gaze drift) and a slight
// head sway. All of it spans the whole loop and starts and ends on the same pose.

import { resolve } from 'node:path';
import type { EditOp } from '@lithe/core/edit/types';
import { compileMotionScript } from '@lithe/core/motion/index';
import type { Beat, MotionScript } from '@lithe/core/motion/types';
import { setPluginVerbs } from '@lithe/core/motion/verbs';
import type { PluginHost } from '@lithe/plugins/api';
import { readConfig, writeConfig, type SceneTier } from './config';
import { sceneVerbs } from './verbs';

export interface TierInput {
  name: string;
  /** Values for the scene's "$name" placeholders. */
  vars?: Record<string, unknown>;
  /** Beats for this tier only (default: the scene's). */
  beats?: Beat[];
  /** Default true. */
  loop?: boolean;
  /** Seconds. A looping tier defaults to `strokes` strokes at vars.bpm. */
  duration?: number;
  /** Strokes per loop when the duration comes from vars.bpm (default 4). */
  strokes?: number;
  /** One-shot tiers: the tier to return to when it ends. */
  then?: string;
  /** Heat level 0..1 for the reactive detail (default: spread over the looping tiers, 0.2 to 1). */
  level?: number;
  /** false: no reactive detail for this tier. */
  detail?: boolean;
}

/** Reactive detail switches; each defaults to on. */
export interface DetailSwitches { breath?: boolean; face?: boolean; blink?: boolean; gaze?: boolean; sway?: boolean }

export interface SceneInput {
  scene: string;
  beats?: Beat[];
  tiers: TierInput[];
  /** Reactive detail for the looping tiers: true (default), false, or switches. */
  detail?: boolean | DetailSwitches;
}

/** Verbs that already do a detail; a scene that uses one keeps its own and the detail skips it. */
// Face beats add to the held face, so a flinch on top of lowered lids would close them past shut.
const COVERS: Record<string, (keyof DetailSwitches | 'lids' | 'mouth' | 'brows')[]> = {
  pant: ['breath', 'mouth'], breathe: ['breath'], react: ['face'], expression: ['face'],
  blink: ['blink'], eyes: ['lids', 'blink'], impact: ['lids', 'brows', 'blink'],
  dazed: ['lids', 'gaze'], eyes_roll: ['lids', 'gaze', 'mouth'], slump: ['lids'],
  mouth: ['mouth'], talk: ['mouth'], brows: ['brows'], gaze: ['gaze'], look: ['gaze', 'sway'], sway: ['sway'], arch: ['sway', 'mouth'],
};

const round = (v: number, d = 3) => Math.round(v * 10 ** d) / 10 ** d;

/** The detail beats for one looping tier, and notes on what was added or skipped. */
export function detailBeats(scene: string, tier: string, beats: Beat[], level: number, bpm: number | undefined, switches: DetailSwitches): { beats: Beat[]; notes: string[]; blinks: boolean } {
  const used = new Set<string>();
  for (const b of beats) {
    for (const c of COVERS[String(b.do)] ?? []) {
      if (b.do === 'sway' && b.part !== undefined && b.part !== 'head') continue;
      if (b.do === 'pant' && c === 'mouth' && b.mouth === 0) continue;
      used.add(c);
    }
  }
  const on = (k: keyof DetailSwitches) => switches[k] !== false;
  const out: Beat[] = [];
  const added: string[] = [], skipped: string[] = [];
  if (on('breath')) {
    if (used.has('breath')) skipped.push('breathing (the scene breathes)');
    else {
      // One breath per two strokes when calm, one per stroke when hot.
      const rate = bpm ? (bpm / 60) * (level < 0.5 ? 0.5 : 1) : 0.6 + 1.4 * level;
      out.push({ t: 0, do: 'pant', amount: round(0.15 + 0.45 * level), rate: round(Math.min(5, Math.max(0.3, rate))), for: 'all', mouth: 0 });
      added.push(`breathing ${round(rate, 2)}/s`);
    }
  }
  let blinks = false;
  if (on('face')) {
    if (used.has('face')) skipped.push('face (the scene uses react)');
    else {
      const beat: Beat = { t: 0, do: 'react', level: round(level), for: 'all', seed: `${scene}@${tier}` };
      for (const k of ['lids', 'mouth', 'brows'] as const) if (used.has(k)) { beat[k] = false; skipped.push(`${k} (the scene sets them)`); }
      if (!on('blink') || used.has('blink')) { beat.blink = false; if (used.has('blink')) skipped.push('blinks (the scene blinks)'); } else blinks = true;
      if (!on('gaze') || used.has('gaze')) { beat.gaze = false; if (used.has('gaze')) skipped.push('gaze drift (the scene moves the eyes)'); }
      out.push(beat);
      added.push(`face at level ${round(level, 2)}`);
    }
  }
  if (on('sway')) {
    if (used.has('sway')) skipped.push('head sway (the scene moves the head)');
    else {
      out.push({ t: 0, do: 'sway', part: 'head', amount: round(0.06 + 0.1 * level), period: round(3.2 - 1.2 * level, 2), for: 'all' });
      added.push('head sway');
    }
  }
  const notes = [`${tier}: detail ${added.length ? added.join(', ') : 'none'}${skipped.length ? `; skipped ${skipped.join(', ')}` : ''}`];
  return { beats: out, notes, blinks };
}

const NAME = /^[A-Za-z0-9_-]+$/;

/** Replace every "$name" string in the beats with the tier's value. */
export function fillBeats(beats: Beat[], vars: Record<string, unknown>, where: string): Beat[] {
  const used = new Set<string>();
  const fill = (v: unknown): unknown => {
    if (typeof v === 'string' && /^\$[A-Za-z_][A-Za-z0-9_]*$/.test(v)) {
      const key = v.slice(1);
      if (!(key in vars)) throw new Error(`${where}: the beats use "${v}" but the tier sets no "${key}"`);
      used.add(key);
      return vars[key];
    }
    if (Array.isArray(v)) return v.map(fill);
    if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fill(x)]));
    return v;
  };
  return beats.map((b) => fill(b) as Beat);
}

/** The motion script for each tier, checked. */
export function tierScripts(input: SceneInput): { tier: SceneTier; script: MotionScript; notes: string[] }[] {
  if (!input || typeof input.scene !== 'string' || !NAME.test(input.scene)) throw new Error('"scene" must be letters, digits, _ or -');
  if (!Array.isArray(input.tiers) || !input.tiers.length) throw new Error('"tiers" must list at least one tier');
  const names = new Set<string>();
  for (const t of input.tiers) {
    if (!t || typeof t.name !== 'string' || !NAME.test(t.name)) throw new Error('each tier needs a "name" of letters, digits, _ or -');
    if (names.has(t.name)) throw new Error(`tier "${t.name}" is listed twice`);
    names.add(t.name);
  }
  if (input.detail !== undefined && typeof input.detail !== 'boolean' && (typeof input.detail !== 'object' || input.detail === null)) throw new Error('"detail" must be true, false or { breath, face, blink, gaze, sway }');
  const switches: DetailSwitches = typeof input.detail === 'object' ? input.detail : {};
  const detailOn = input.detail !== false;
  const loops = input.tiers.filter((t) => t.loop ?? true);
  return input.tiers.map((t) => {
    const where = `tier "${t.name}"`;
    const loop = t.loop ?? true;
    if (t.then !== undefined) {
      if (loop) throw new Error(`${where}: only a one-shot tier ("loop": false) has "then"`);
      if (!names.has(t.then)) throw new Error(`${where}: "then" names no tier "${t.then}"`);
    }
    const vars = t.vars ?? {};
    const beats = t.beats ?? input.beats;
    if (!Array.isArray(beats) || !beats.length) throw new Error(`${where}: no beats (give the scene "beats" or the tier its own)`);
    let duration = t.duration;
    let strokes: number | undefined;
    const bpm = typeof vars.bpm === 'number' && vars.bpm > 0 ? vars.bpm : undefined;
    if (duration === undefined && loop) {
      if (!bpm) throw new Error(`${where}: give "duration", or a "bpm" var to fit whole strokes`);
      strokes = t.strokes ?? 4;
      if (!Number.isInteger(strokes) || strokes < 1) throw new Error(`${where}: "strokes" must be a whole number of at least 1`);
      duration = Math.round((strokes * 60 / bpm) * 1000) / 1000;
    }
    if (t.level !== undefined && !(typeof t.level === 'number' && t.level >= 0 && t.level <= 1)) throw new Error(`${where}: "level" must be 0..1`);
    const clip = `${input.scene}@${t.name}`;
    const filled = fillBeats(beats, vars, where);
    const notes: string[] = [];
    let level: number | undefined;
    let blinks = false;
    if (loop && detailOn && t.detail !== false) {
      const i = loops.indexOf(t);
      level = t.level ?? (loops.length > 1 ? 0.2 + (0.8 * i) / (loops.length - 1) : 0.6);
      const d = detailBeats(input.scene, t.name, filled, level, bpm, switches);
      filled.push(...d.beats);
      notes.push(...d.notes);
      blinks = d.blinks;
    }
    const script: MotionScript = { name: clip, loop, ...(duration !== undefined ? { duration } : {}), beats: filled };
    const tier: SceneTier = {
      name: t.name, clip, loop, ...(t.then ? { then: t.then } : {}), ...(strokes ? { strokes } : {}),
      ...(level !== undefined ? { level: round(level) } : {}), ...(blinks ? { blinks: true } : {}),
    };
    return { tier, script, notes };
  });
}

export function buildTiers(host: PluginHost, rigPath: string, input: SceneInput, options: { dryRun?: boolean } = {}): { tiers: SceneTier[]; notes: string[]; changes: string[]; backupId?: string } {
  const abs = resolve(rigPath);
  const rig = host.readRig(abs);
  const config = readConfig(abs);
  const planned = tierScripts(input);
  const before = new Set((config.scenes?.[input.scene]?.tiers ?? []).map((t) => t.clip));
  // The scene verbs live in this bundle's copy of Lithe's motion compiler.
  setPluginVerbs(sceneVerbs);
  const ops: EditOp[] = [];
  const notes: string[] = [];
  for (const old of before) if (rig.animations.some((a) => a.name === old)) ops.push({ op: 'remove-animation', name: old });
  // Compile against the rig without this scene's old clips, which the ops above remove.
  const base = { ...rig, animations: rig.animations.filter((a) => !before.has(a.name)) };
  for (const { tier, script, notes: detail } of planned) {
    notes.push(...detail);
    const clash = rig.animations.some((a) => a.name === tier.clip) && !before.has(tier.clip);
    if (clash) throw new Error(`the rig already has a clip "${tier.clip}" that this plugin did not make`);
    let compiled;
    try { compiled = compileMotionScript(base, script); } catch (e) { throw new Error(`tier "${tier.name}": ${e instanceof Error ? e.message : String(e)}`); }
    ops.push(...compiled.ops);
    notes.push(...compiled.notes.map((n) => `${tier.name}: ${n}`));
    // A rig with no eye controls gets no blinks, so the game's autoBlink stays in charge.
    // A short loop may have no room for one either; then it must not turn autoBlink off.
    if (tier.blinks && compiled.notes.some((n) => /^react: (skipped the blinks|no blink fits)/.test(n))) delete tier.blinks;
  }
  const result = host.applyOps(abs, ops, options);
  if (!options.dryRun) {
    config.scenes = { ...(config.scenes ?? {}), [input.scene]: { tiers: planned.map((p) => p.tier) } };
    writeConfig(abs, config);
  }
  return { tiers: planned.map((p) => p.tier), notes, changes: result.changes, ...(result.backupId ? { backupId: result.backupId } : {}) };
}
