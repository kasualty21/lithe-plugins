#!/usr/bin/env node
/**
 * Unity runtime core vs Lithe CLI / TypeScript runtime comparison runner.
 *
 * Usage (from the repository root):
 *   node plugins/unity/runtime/tools/compare.mjs [--skip-export] [--skip-build] [--only <substring>] [--verbose]
 *
 * What is compared (see compare.md):
 *   pose/cli   `lithe inspect --json` bone world origins  vs  PoseDump --via poser  and  --via player
 *   full/ts    the web runtime's L2DPlayer (ts-reference.ts)  vs  PoseDump --via player --full:
 *              bone world matrices, draw order, tint, blend, clip assignment, skinned vertices, clip polygons
 *   script/ts  the same step list (crossfades, overlay fades, auto-blink, taps, skins, events)
 *              through L2DPlayer and through the C# LithePlayer, frame by frame
 *
 * Tolerances: bone world origins and skinned vertices <= 0.05 px without physics, <= 0.10 px with
 * physics (Euclidean). Draw order, visibility, blend, clip assignment and the event log must be
 * identical; tints and event payload numbers within 1e-6.
 *
 * Unity itself is not involved: PoseDump compiles the package's Runtime/Core sources with dotnet.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { buildSynthetic } from './synthetic-fixture.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The plugin repository, and the Lithe checkout it builds against (LITHE_ROOT, or the ./lithe link).
const pluginRepo = path.resolve(__dirname, '../../../..');
const repoRoot = realpathSync(process.env.LITHE_ROOT || path.join(pluginRepo, 'lithe'));
process.env.LITHE_ROOT = repoRoot;
const outRoot = path.join(pluginRepo, 'out', 'unity_compare');
const poseDumpProject = path.join(__dirname, 'PoseDump', 'PoseDump.csproj');
const coreProject = path.join(__dirname, 'CoreNetStandard', 'Lithe.Runtime.Core.csproj');
const poseDumpDll = path.join(__dirname, 'PoseDump', 'bin', 'Release', 'net10.0', 'PoseDump.dll');
const tsReference = path.join(__dirname, 'ts-reference.ts');
const TOL_STATIC = 0.05;
const TOL_PHYSICS = 0.1;
const TOL_EXACT = 1e-6;

function parseArgs(argv) {
  const opts = { skipExport: false, skipBuild: false, only: null, verbose: false, dotnet: process.env.DOTNET || 'dotnet' };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--skip-export') opts.skipExport = true;
    else if (a === '--skip-build') opts.skipBuild = true;
    else if (a === '--verbose') opts.verbose = true;
    else if (a === '--only' && argv[i + 1]) opts.only = argv[++i];
    else if (a === '--dotnet' && argv[i + 1]) opts.dotnet = argv[++i];
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node plugins/unity/runtime/tools/compare.mjs [--skip-export] [--skip-build] [--only <substring>] [--verbose] [--dotnet <path>]');
      process.exit(0);
    } else {
      console.error(`unknown option ${a}`);
      process.exit(2);
    }
  }
  return opts;
}

function run(cmd, args, label) {
  const res = spawnSync(cmd, args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 30 });
  if (res.error) throw new Error(`${label} failed to launch (${cmd}): ${res.error.message}`);
  if (res.status !== 0) {
    const details = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`${label} exited with code ${res.status}:\n${details.slice(-4000)}`);
  }
  return res.stdout;
}

/** The Lithe CLI, through the repository's own launcher (not `npx lithe`). */
const runCli = (args, label) => run(process.execPath, [path.join(repoRoot, 'bin', 'lithe.mjs'), ...args], label);
const runReference = (args, label) => JSON.parse(run(process.execPath, ['--import', 'tsx', tsReference, ...args], label));
let dotnetCmd = 'dotnet';
const runPoseDump = (args, label) => JSON.parse(run(dotnetCmd, [poseDumpDll, ...args], label));

function poseArgs(c, withPhysicsFlag = true) {
  const args = [];
  if (withPhysicsFlag) args.push(c.physics ? '--physics' : '--no-physics');
  for (const l of c.layers ?? []) args.push('--layer', l);
  for (const p of c.params ?? []) args.push('--param', p);
  return args;
}

function describe(c) {
  const bits = [c.anim === '-' ? 'setup' : `${c.anim} ${c.time}`];
  for (const l of c.layers ?? []) bits.push(`+${l}`);
  for (const p of c.params ?? []) bits.push(p);
  if (c.skin) bits.push(`skin=${c.skin}`);
  bits.push(c.physics ? 'phys' : 'no-phys');
  return bits.join(' ');
}

function worstOrigin(expected, actual, label) {
  const byName = new Map(actual.map((b) => [b.name, b.worldOrigin]));
  if (expected.length !== actual.length || actual.length !== byName.size) {
    throw new Error(`Bone count mismatch on ${label}: expected ${expected.length}, got ${actual.length}`);
  }
  let worst = 0, bone = '';
  for (const b of expected) {
    const pt = byName.get(b.name);
    if (!pt) throw new Error(`Missing bone ${b.name} (${label})`);
    const d = Math.hypot(pt[0] - b.worldOrigin[0], pt[1] - b.worldOrigin[1]);
    if (!(d <= worst)) {
      worst = d;
      bone = b.name;
    }
  }
  return { worst, bone };
}

/** pose/cli: `lithe inspect` (rounded to 0.01 px by the CLI) against both C# entry points. */
function comparePoseCli(rig, c) {
  const cliArgs = ['inspect', rig.rigPath, '--json'];
  // `inspect` poses the first animation whenever --time or --anim is given, so the setup pose passes neither.
  if (c.anim !== '-') cliArgs.push('--anim', c.anim, '--time', String(c.time));
  if (!c.physics) cliArgs.push('--no-physics');
  cliArgs.push(...poseArgs(c, false));
  const expected = JSON.parse(runCli(cliArgs, `CLI inspect (${c.label})`)).bones;
  const results = [];
  for (const via of ['poser', 'player']) {
    const actual = runPoseDump([rig.json, c.anim, String(c.time), ...poseArgs(c), '--via', via], `PoseDump ${via} (${c.label})`).bones;
    const { worst, bone } = worstOrigin(expected, actual, c.label);
    const tol = c.physics ? TOL_PHYSICS : TOL_STATIC;
    results.push({ kind: `pose/cli ${via}`, label: c.label, physics: c.physics, value: worst, metric: `${worst.toFixed(4)} px (${bone})`, limit: `<= ${tol} px`, pass: worst <= tol });
  }
  return results;
}

/** Everything a frame carries, reference vs C#. Returns { origin, matrix, vertex, clip, tint, problems }. */
function diffFrame(ref, cs) {
  const out = { origin: 0, matrix: 0, vertex: 0, clip: 0, tint: 0, problems: [] };
  if (ref.bones.length !== cs.bones.length) out.problems.push(`bone count ${ref.bones.length} vs ${cs.bones.length}`);
  else {
    ref.bones.forEach((b, i) => {
      const o = cs.bones[i];
      if (o.name !== b.name) out.problems.push(`bone ${i} is ${o.name}, expected ${b.name}`);
      out.origin = Math.max(out.origin, Math.hypot(b.worldOrigin[0] - o.worldOrigin[0], b.worldOrigin[1] - o.worldOrigin[1]));
      for (let k = 0; k < 4; k++) out.matrix = Math.max(out.matrix, Math.abs(b.world[k] - o.world[k]));
    });
  }
  const names = (f) => f.layers.map((l) => l.name).join(',');
  if (names(ref) !== names(cs)) out.problems.push(`draw order / visibility differs:\n    ts: ${names(ref)}\n    cs: ${names(cs)}`);
  else {
    ref.layers.forEach((l, i) => {
      const o = cs.layers[i];
      if (l.blend !== o.blend) out.problems.push(`layer ${l.name} blend ${o.blend}, expected ${l.blend}`);
      if (l.clip !== o.clip) out.problems.push(`layer ${l.name} clip ${o.clip}, expected ${l.clip}`);
      if (l.page !== o.page) out.problems.push(`layer ${l.name} page ${o.page}, expected ${l.page}`);
      for (let k = 0; k < 4; k++) out.tint = Math.max(out.tint, Math.abs(l.tint[k] - o.tint[k]));
      if (l.positions.length !== o.positions.length) out.problems.push(`layer ${l.name} has ${o.positions.length / 2} vertices, expected ${l.positions.length / 2}`);
      else {
        for (let k = 0; k < l.positions.length; k += 2) {
          const d = Math.hypot(l.positions[k] - o.positions[k], l.positions[k + 1] - o.positions[k + 1]);
          if (!(d <= out.vertex)) out.vertex = d;
        }
      }
    });
  }
  if (ref.clips.length !== cs.clips.length) out.problems.push(`clip count ${ref.clips.length} vs ${cs.clips.length}`);
  else {
    ref.clips.forEach((c, i) => {
      const o = cs.clips[i];
      if (c.name !== o.name || c.invert !== o.invert || c.polygon.length !== o.polygon.length) out.problems.push(`clip ${c.name} differs in name / invert / size`);
      else for (let k = 0; k < c.polygon.length; k += 2) out.clip = Math.max(out.clip, Math.hypot(c.polygon[k] - o.polygon[k], c.polygon[k + 1] - o.polygon[k + 1]));
    });
  }
  if (out.tint > TOL_EXACT) out.problems.push(`tint differs by ${out.tint}`);
  return out;
}

function frameResults(kind, label, physics, d, extra = '') {
  const tol = physics ? TOL_PHYSICS : TOL_STATIC;
  const worstPx = Math.max(d.origin, d.vertex, d.clip);
  const pass = d.problems.length === 0 && worstPx <= tol && [d.origin, d.vertex, d.clip, d.matrix].every(Number.isFinite);
  return {
    kind, label, physics, value: d.origin, vertex: d.vertex, clipPx: d.clip, matrix: d.matrix, tint: d.tint,
    metric: `bones ${d.origin.toExponential(2)} px, verts ${d.vertex.toExponential(2)} px, clips ${d.clip.toExponential(2)} px${extra}`,
    limit: `<= ${tol} px, same order`, pass, problems: d.problems,
  };
}

/** full/ts: one posed frame, L2DPlayer vs LithePlayer. */
function compareFull(rig, c) {
  const args = [rig.json, c.anim, String(c.time), ...poseArgs(c), '--full'];
  if (c.skin) args.push('--skin', c.skin);
  const ref = runReference(args, `ts-reference (${c.label})`);
  const cs = runPoseDump([...args, '--via', 'player'], `PoseDump full (${c.label})`);
  return frameResults('full/ts', c.label, c.physics, diffFrame(ref, cs), `, ${ref.layers.length} layers`);
}

/** script/ts: a step list through both players; every log entry must agree. */
function compareScript(rig, s) {
  const file = path.join(outRoot, 'scripts', `${s.slug}.json`);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify({ init: s.init ?? {}, steps: s.steps }));
  const flags = [rig.json, '--script', file, s.physics ? '--physics' : '--no-physics'];
  const ref = runReference(flags, `ts-reference script (${s.label})`).log;
  const cs = runPoseDump(flags, `PoseDump script (${s.label})`).log;
  const total = { origin: 0, matrix: 0, vertex: 0, clip: 0, tint: 0, problems: [] };
  let frames = 0, events = 0;
  if (ref.length !== cs.length) {
    total.problems.push(`log has ${cs.length} entries, expected ${ref.length}:\n    ts: ${ref.map((e) => e.type + (e.name ? ':' + e.name : '')).join(' ')}\n    cs: ${cs.map((e) => e.type + (e.name ? ':' + e.name : '')).join(' ')}`);
  } else {
    ref.forEach((e, i) => {
      const o = cs[i];
      if (e.type !== o.type) {
        total.problems.push(`log[${i}] is ${o.type}, expected ${e.type}`);
        return;
      }
      if (e.type === 'frame') {
        frames++;
        if (e.animation !== o.animation || e.playing !== o.playing || Math.abs(e.time - o.time) > TOL_EXACT) {
          total.problems.push(`frame ${frames}: state ${o.animation}@${o.time} playing=${o.playing}, expected ${e.animation}@${e.time} playing=${e.playing}`);
        }
        const d = diffFrame(e, o);
        for (const k of ['origin', 'matrix', 'vertex', 'clip', 'tint']) total[k] = Math.max(total[k], d[k]);
        total.problems.push(...d.problems.map((p) => `frame ${frames}: ${p}`));
      } else {
        if (e.type === 'event') events++;
        for (const k of Object.keys(e)) {
          const a = e[k], b = o[k];
          const same = typeof a === 'number' && typeof b === 'number' ? Math.abs(a - b) <= TOL_EXACT
            : Array.isArray(a) && Array.isArray(b) ? a.length === b.length && a.every((v, n) => (typeof v === 'number' ? Math.abs(v - b[n]) <= 1e-3 : v === b[n]))
              : a === b;
          if (!same) total.problems.push(`log[${i}] ${e.type}.${k} is ${JSON.stringify(b)}, expected ${JSON.stringify(a)}`);
        }
      }
    });
  }
  return frameResults('script/ts', s.label, s.physics, total, `, ${frames} frames, ${events} events`);
}

// ---- cases ----

const F = 1 / 60;
const step = (n, dt = F) => ({ op: 'step', dt, n });
const dump = { op: 'dump' };

function cases(rigs) {
  const pose = [], full = [], scripts = [];
  const add = (list, rig, c) => list.push({ rig, c: { time: 0, physics: false, ...c } });

  // -- akane: 87 bones, IK (scale fit), 7 follow constraints, 45 physics springs incl. wind and soft-body channels.
  const ak = rigs.akane;
  for (const c of [
    { anim: '-' }, { anim: '-', physics: true },
    { anim: 'idle', time: 0 }, { anim: 'idle', time: 0.5 }, { anim: 'idle', time: 1.7, physics: true }, { anim: 'idle', time: 3.3, physics: true },
    { anim: 'idle', time: 12.3 }, { anim: 'idle', time: 12.3, physics: true }, // looping clip past its 5.4 s duration
    { anim: 'action', time: 0.6 }, { anim: 'action', time: 2.4, physics: true },
    { anim: 'action', time: 6 }, { anim: 'action', time: 6, physics: true }, // past the end of a 4.8 s one-shot
    { anim: 'greeting', time: 0.9, physics: true }, { anim: 'greeting', time: 1.8 },
    { anim: 'idle', time: 0.5, layers: ['smile:1'] },
    { anim: 'idle', time: 1.7, physics: true, layers: ['happy:0.6:add'] },
    { anim: 'idle', time: 0.5, layers: ['surprised:1:0.3:replace'] },
    { anim: 'idle', time: 2.2, physics: true, layers: ['angry:0.5:replace', 'wink_l:1:0.6'] },
    { anim: 'idle', time: 0.5, params: ['eye_x=1'] },
    { anim: 'idle', time: 0.5, params: ['mouth_open=1', 'brow_l=-0.7'] },
    { anim: 'idle', time: 1.7, physics: true, params: ['eye_open_l=0', 'eye_y=-0.5', 'mouth_smile=0.8'] },
    { anim: '-', params: ['eye_x=-1', 'mouth_open=0.4'] },
    { anim: 'action', time: 3.1, physics: true, layers: ['sad:0.8'], params: ['eye_x=0.3', 'brow_r=1'] },
  ]) add(pose, ak, c);
  for (const c of [
    { anim: '-' }, { anim: 'idle', time: 0.5 }, { anim: 'idle', time: 12.3, physics: true }, { anim: 'action', time: 2.4, physics: true },
    { anim: 'action', time: 6, physics: true }, { anim: 'idle', time: 1.7, physics: true, layers: ['happy:0.6:add'] },
    { anim: 'idle', time: 0.5, layers: ['surprised:1:0.3:replace'] }, { anim: 'idle', time: 2.2, physics: true, layers: ['angry:0.5:replace', 'wink_l:1:0.6'] },
    { anim: 'idle', time: 1.7, physics: true, params: ['eye_open_l=0', 'eye_y=-0.5', 'mouth_smile=0.8'] }, { anim: 'tap_head', time: 0.7 },
  ]) add(full, ak, c);

  // -- 2b_layers: transform constraints, a path constraint, skins, two clips, deform tracks.
  const tb = rigs.twoB;
  for (const c of [
    { anim: '-' }, { anim: '-', physics: true },
    { anim: 'idle', time: 0 }, { anim: 'idle', time: 0.5 }, { anim: 'idle', time: 1.7, physics: true }, { anim: 'idle', time: 3.3, physics: true },
    { anim: 'idle', time: 9.1 }, { anim: 'idle', time: 9.1, physics: true }, // looping clip past its 4 s duration
    { anim: 'bounce', time: 0.3, physics: true }, { anim: 'bounce', time: 1.1 },
    { anim: 'bounce', time: 2.5 }, { anim: 'bounce', time: 2.5, physics: true }, // past the end of a 2 s one-shot
    { anim: 'tilt', time: 1.4, physics: true }, { anim: 'appear', time: 0.6 },
    { anim: 'look', time: 1.1 }, { anim: 'look', time: 5.5, physics: true },
    { anim: 'idle', time: 0.5, layers: ['smile:1'] },
    { anim: 'idle', time: 1.7, physics: true, layers: ['happy:0.6:add'] },
    { anim: 'idle', time: 0.5, layers: ['surprised:1:0.3:replace'] },
    { anim: 'tilt', time: 2, physics: true, layers: ['sad:0.5:replace', 'talk:1'] },
    { anim: 'idle', time: 0.5, params: ['eye_x=1'] },
    { anim: 'idle', time: 0.5, params: ['mouth_open=1', 'brow_l=-0.7'] },
    { anim: 'bounce', time: 0.9, physics: true, params: ['eye_open_r=0.2', 'eye_y=0.5', 'mouth_smile=-1'] },
  ]) add(pose, tb, c);
  for (const c of [
    { anim: '-' }, { anim: 'idle', time: 1.7, physics: true }, { anim: 'idle', time: 9.1, physics: true }, { anim: 'bounce', time: 2.5, physics: true },
    { anim: 'appear', time: 0.6 }, { anim: 'idle', time: 0.5, skin: 'crimson' }, { anim: 'idle', time: 0.5, skin: 'unmasked', physics: true },
    { anim: 'idle', time: 0.5, layers: ['smile:1'] }, { anim: 'tilt', time: 2, physics: true, layers: ['sad:0.5:replace', 'talk:1'] },
    { anim: 'bounce', time: 0.9, physics: true, params: ['eye_open_r=0.2', 'eye_y=0.5', 'mouth_smile=-1'] },
  ]) add(full, tb, c);
  // Schema v1 (no parameters, no masks): the poser's single-clip path.
  for (const c of [{ anim: '-', physics: true }, { anim: 'idle', time: 1.7, physics: true }, { anim: 'bounce', time: 2.5 }, { anim: 'look', time: 5.5, physics: true }]) add(full, rigs.twoBv1, c);

  // -- synthetic: every feature the sample rigs lack (see synthetic-fixture.mjs).
  const sy = rigs.synthetic;
  for (const c of [
    { anim: '-' }, { anim: '-', physics: true },
    { anim: 'idle', time: 0 }, { anim: 'idle', time: 0.45 }, { anim: 'idle', time: 0.75 }, { anim: 'idle', time: 1.05 }, { anim: 'idle', time: 1.45 }, { anim: 'idle', time: 1.75 },
    { anim: 'idle', time: 0.85, physics: true }, { anim: 'idle', time: 5.35, physics: true }, { anim: 'idle', time: -0.4, physics: true },
    { anim: 'wave', time: 0.6, physics: true }, { anim: 'wave', time: 3 }, { anim: 'nod', time: 0.3 },
    { anim: 'idle', time: 0.75, layers: ['expr_a:1'] }, { anim: 'idle', time: 1.45, layers: ['expr_a:0.4:0.5'] },
    // A held layer time (name:weight:time) is fixed during the physics pre-roll in the CLI and in the C# HoldTime
    // extension, but L2DPlayer has no such thing (its layer clocks move with the pre-roll), so held times are
    // compared against L2DPlayer without physics and against `lithe inspect` with physics (pose/cli above).
    { anim: 'idle', time: 1.05, layers: ['expr_a:0.7:0.3:replace', 'expr_loop:1', 'wave:0.5:0.5'] },
    { anim: 'idle', time: 1.05, physics: true, layers: ['expr_a:0.7:replace', 'expr_loop:1', 'wave:0.5'] },
    { anim: 'idle', time: 0.75, layers: ['wave:1:0.8:replace'] }, { anim: 'idle', time: 0.75, layers: ['blink:1'] },
    { anim: 'idle', time: 1.45, params: ['p=1', 'q=-0.6'] }, { anim: 'idle', time: 0.85, physics: true, params: ['p=0.4', 'q=1'] },
    { anim: 'wave', time: 0.6, params: ['p=0.5'], layers: ['expr_a:1:0.5'] },
    { anim: 'expr_a', time: 0.3 }, { anim: 'expr_loop', time: 1.1, physics: true },
  ]) add(full, sy, c);
  for (const c of [
    { anim: '-', physics: true }, { anim: 'idle', time: 0.45 }, { anim: 'idle', time: 0.75 }, { anim: 'idle', time: 1.05 }, { anim: 'idle', time: 1.45 }, { anim: 'idle', time: 1.75 },
    { anim: 'idle', time: 5.35, physics: true }, { anim: 'wave', time: 0.6, physics: true }, { anim: 'wave', time: 3 }, { anim: 'nod', time: 0.3, physics: true },
  ]) add(full, rigs.syntheticPlain, c);

  // -- scripted playback
  scripts.push({ rig: ak, s: {
    slug: 'akane_playback', label: 'akane crossfades, overlays, blink, taps', physics: true, init: { animation: 'idle' },
    steps: [
      step(30), dump,
      { op: 'play', name: 'action', fade: 0.3 }, step(9), dump,
      { op: 'play', name: 'greeting', fade: 0.25 }, step(5), dump, // interrupts the first crossfade: snapshot path
      { op: 'play', name: 'idle', fade: 0.2 }, step(4), dump, step(20), dump,
      { op: 'setLayer', slot: 'face', name: 'happy', fade: 0.2 }, step(6), dump,
      { op: 'setLayer', slot: 'face', name: 'angry', fade: 0.2, mode: 'replace' }, step(4), dump,
      { op: 'setLayer', slot: 'face', name: 'angry', weight: 0.5, fade: 0.1, mode: 'replace' }, step(3), dump,
      { op: 'setLayer', slot: 'mouth', name: 'talk', weight: 0.8 }, { op: 'autoBlink', value: true }, step(50), dump,
      { op: 'clearLayer', slot: 'face', fade: 0.15 }, step(5), dump, step(10), dump,
      { op: 'setParam', name: 'eye_x', value: 5 }, { op: 'setParam', name: 'mouth_open', value: 0.6 }, step(1), dump,
      { op: 'hit', x: 512, y: 150 }, { op: 'hit', x: 512, y: 700 }, { op: 'hit', x: 5, y: 5 },
      { op: 'tap', x: 512, y: 150 }, step(20), dump, { op: 'tap', x: 512, y: 700 }, step(30), dump,
      step(4, 0.09), dump, step(30, 0.05), dump, // the reaction ends and returns to idle
      { op: 'autoBlink', value: false }, { op: 'clearLayer', slot: 'mouth' }, { op: 'pause' }, step(5), dump,
      { op: 'seek', time: 2.5 }, dump, { op: 'resume' }, step(3), dump,
      { op: 'play', name: 'greeting', loop: true, from: 1.5 }, step(40), dump,
      { op: 'physics', value: false }, step(2), dump,
    ],
  } });
  scripts.push({ rig: tb, s: {
    slug: '2b_playback', label: '2b skins, fades, one-shot completion', physics: true, init: { animation: 'idle', skin: 'crimson' },
    steps: [
      step(20), dump, { op: 'setSkin', name: 'unmasked' }, step(2), dump, { op: 'setSkin' }, step(2), dump,
      { op: 'play', name: 'bounce', fade: 0.4 }, step(10), dump, { op: 'setLayer', slot: 1, name: 'smile', fade: 0.3 }, step(8), dump,
      { op: 'play', name: 'appear', fade: 0.2 }, step(6), dump, step(140), dump, step(5), dump,
      { op: 'play', name: 'look', loop: false }, step(250), dump,
      { op: 'setParam', name: 'eye_open_l', value: 0.1 }, { op: 'clearLayer', slot: 1, fade: 0.2 }, step(6), dump, step(12), dump,
    ],
  } });
  scripts.push({ rig: sy, s: {
    slug: 'synthetic_playback', label: 'synthetic events, constraint tracks, warps, draw order', physics: true, init: { animation: 'idle' },
    steps: [
      step(1), dump, step(29), dump, step(20), dump, step(40), dump, step(40), dump, // across the loop: wrap events
      { op: 'play', name: 'wave', fade: 0.3 }, step(8), dump, { op: 'play', name: 'nod', fade: 0.3 }, step(6), dump,
      { op: 'play', name: 'idle', fade: 0.25, from: 0.6 }, step(5), dump, step(15), dump,
      { op: 'setLayer', slot: 'a', name: 'expr_a', fade: 0.2 }, { op: 'setLayer', slot: 'b', name: 'expr_loop', weight: 0.7 }, step(7), dump, step(30), dump,
      { op: 'setLayer', slot: 'a', name: 'wave', fade: 0.2, mode: 'replace', loop: true }, step(5), dump, step(70), dump,
      { op: 'autoBlink', value: true }, { op: 'setParam', name: 'p', value: 0.8 }, { op: 'setParam', name: 'q', value: -3 }, step(30), dump,
      { op: 'point', name: 'muzzle' }, { op: 'point', name: 'tip' }, { op: 'point', name: 'nope' },
      { op: 'hit', x: 200, y: 250 }, { op: 'hit', x: 230, y: 215 }, { op: 'hit', x: 10, y: 10 },
      { op: 'tap', x: 200, y: 250 }, step(12), dump, { op: 'tap', x: 200, y: 250 }, step(6), dump, step(30, 0.05), dump, step(10, 0.05), dump,
      { op: 'clearLayer', slot: 'a', fade: 0.1 }, { op: 'clearLayer', slot: 'b' }, step(3), dump, step(10), dump,
      step(3, 0.5), dump, // steps longer than the physics clamp and several event passes
      { op: 'seek', time: 1.25 }, dump, { op: 'physics', value: false }, step(4), dump,
    ],
  } });
  scripts.push({ rig: rigs.syntheticPlain, s: {
    slug: 'synthetic_plain_playback', label: 'synthetic v1 single-clip path, constraint tracks', physics: true, init: { animation: 'idle' },
    steps: [
      step(20), dump, step(30), dump, step(30), dump, step(30), dump, step(30), dump,
      { op: 'play', name: 'wave' }, step(30), dump, step(40), dump, { op: 'play', name: 'nod' }, step(10), dump,
      { op: 'play', name: 'idle', from: 1.2 }, step(15), dump, { op: 'seek', time: 0.2 }, dump, step(10), dump,
      { op: 'play', name: 'wave', fade: 0.2 }, step(6), dump, step(60), dump,
    ],
  } });
  return { pose, full, scripts };
}

// ---- main ----

function main() {
  const opts = parseArgs(process.argv.slice(2));
  dotnetCmd = opts.dotnet;
  mkdirSync(outRoot, { recursive: true });

  if (!opts.skipBuild || !existsSync(poseDumpDll)) {
    // Proves the core compiles for Unity's profile (netstandard2.1, C# 9), then builds the harness.
    run(dotnetCmd, ['build', coreProject, '-c', 'Release', '-nologo', '-v', 'q'], 'dotnet build Lithe.Runtime.Core (netstandard2.1)');
    run(dotnetCmd, ['build', poseDumpProject, '-c', 'Release', '-nologo', '-v', 'q'], 'dotnet build PoseDump');
    console.log('Built Lithe.Runtime.Core (netstandard2.1, C# 9) and PoseDump.');
  }

  const exportRig = (name) => {
    const rigPath = path.join(repoRoot, 'public', 'projects', name, 'rig.json');
    const dir = path.join(outRoot, name);
    const json = path.join(dir, `${name}.l2d.json`);
    if (!opts.skipExport || !existsSync(json)) {
      rmSync(dir, { recursive: true, force: true });
      runCli(['export', rigPath, '--out', dir], `Export ${name}`);
    }
    return { name, rigPath, json };
  };
  const writeFixture = (name, data) => {
    const dir = path.join(outRoot, name);
    mkdirSync(dir, { recursive: true });
    const json = path.join(dir, `${name}.l2d.json`);
    writeFileSync(json, JSON.stringify(data));
    return { name, json };
  };
  const akane = exportRig('akane');
  const twoB = exportRig('2b_layers');
  // The same character as a schema v1 file: no parameters and no masked clips.
  const v1 = JSON.parse(readFileSync(twoB.json, 'utf8'));
  delete v1.parameters;
  v1.animations = v1.animations.filter((a) => !a.mask);
  v1.version = 1;
  const rigs = {
    akane, twoB,
    twoBv1: writeFixture('2b_layers_v1', v1),
    synthetic: writeFixture('synthetic', buildSynthetic()),
    syntheticPlain: writeFixture('synthetic_plain', buildSynthetic({ plain: true })),
  };

  const { pose, full, scripts } = cases(rigs);
  const results = [];
  const wanted = (label) => !opts.only || label.includes(opts.only);
  const guarded = (fn, kind, label, physics) => {
    try {
      return fn();
    } catch (e) {
      return { kind, label, physics, value: NaN, metric: 'ERROR', limit: '', pass: false, problems: [e instanceof Error ? e.message : String(e)] };
    }
  };
  for (const { rig, c } of pose) {
    c.label = `${rig.name}: ${describe(c)}`;
    if (wanted(c.label)) results.push(...[].concat(guarded(() => comparePoseCli(rig, c), 'pose/cli', c.label, c.physics)));
  }
  for (const { rig, c } of full) {
    c.label = `${rig.name}: ${describe(c)}`;
    if (wanted(c.label)) results.push(guarded(() => compareFull(rig, c), 'full/ts', c.label, c.physics));
  }
  for (const { rig, s } of scripts) {
    s.label = `${rig.name}: ${s.label}`;
    if (wanted(s.label)) results.push(guarded(() => compareScript(rig, s), 'script/ts', s.label, s.physics));
  }

  console.log('\n| Type | Case | Result | Limit | Status |');
  console.log('|---|---|---|---|---|');
  for (const r of results) console.log(`| ${r.kind} | ${r.label} | ${r.metric} | ${r.limit} | ${r.pass ? 'PASS' : 'FAIL'} |`);

  const failed = results.filter((r) => !r.pass);
  for (const r of failed) {
    console.error(`\nFAIL ${r.kind} ${r.label}`);
    for (const p of (r.problems ?? []).slice(0, opts.verbose ? 200 : 8)) console.error(`  - ${p}`);
  }

  // Maximum deviation per category.
  const max = (list, key) => list.reduce((m, r) => (Number.isFinite(r[key]) ? Math.max(m, r[key]) : m), 0);
  const group = (kind, physics) => results.filter((r) => r.kind.startsWith(kind) && r.physics === physics);
  console.log('\nMaximum deviation per category');
  console.log('| Category | Cases | Bone origin (px) | Skinned vertex (px) | Clip polygon (px) | World matrix axes | Tint |');
  console.log('|---|---|---|---|---|---|---|');
  const fmt = (v) => (v === undefined ? 'n/a' : v.toExponential(2));
  for (const [kind, title] of [['pose/cli poser', 'CLI inspect vs Poser'], ['pose/cli player', 'CLI inspect vs LithePlayer'], ['full/ts', 'L2DPlayer vs LithePlayer, single frame'], ['script/ts', 'L2DPlayer vs LithePlayer, scripted playback']]) {
    for (const physics of [false, true]) {
      const list = group(kind, physics);
      if (!list.length) continue;
      const cli = kind.startsWith('pose/cli');
      console.log(`| ${title}, ${physics ? 'physics' : 'no physics'} | ${list.length} | ${max(list, 'value').toFixed(cli ? 4 : 12)} | ${cli ? 'n/a' : fmt(max(list, 'vertex'))} | ${cli ? 'n/a' : fmt(max(list, 'clipPx'))} | ${cli ? 'n/a' : fmt(max(list, 'matrix'))} | ${cli ? 'n/a' : fmt(max(list, 'tint'))} |`);
    }
  }
  console.log('(`lithe inspect` rounds origins to 0.01 px, so up to 0.0071 px of the CLI rows is rounding.)');

  if (failed.length > 0) {
    console.error(`\n${failed.length} of ${results.length} comparison case(s) failed.`);
    process.exit(1);
  }
  console.log(`\nAll ${results.length} comparison cases passed.`);
}

main();
