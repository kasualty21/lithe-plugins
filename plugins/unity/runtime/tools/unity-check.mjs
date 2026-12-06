#!/usr/bin/env node
/**
 * Runs the package inside a real Unity editor and compares it with the Lithe CLI.
 *
 * Usage (from the repository root):
 *   node plugins/unity/runtime/tools/unity-check.mjs [--unity <editor executable>] [--color-space gamma|linear]
 *        [--msaa 1|2|4|8] [--mipmaps] [--skip-setup] [--skip-export] [--skip-play] [--pose-only]
 *
 * The editor is taken from --unity, else the UNITY (or UNITY_EDITOR) environment variable, else the newest
 * Unity 6 found in Unity Hub's default install folder.
 *
 * It creates a throwaway URP project under the git-ignored out/unity_compare/UnityProject that
 * references the package by path, then:
 *   1. compiles the package (both assemblies and the shader) in batch mode,
 *   2. poses characters through the LitheCharacter component and compares bone world origins with
 *      `lithe inspect` (<= 0.05 px without physics, <= 0.10 px with physics),
 *   3. renders frames with a camera and compares them with `lithe render` through
 *      `lithe diff --threshold 12` (<= 0.01 % of pixels above the threshold).
 *   4. enters play mode in a scene with two characters loaded from StreamingAssets and checks loading,
 *      LateUpdate playback, physics, crossfades, overlay fades, taps, skin switching and a render.
 * Steps 3 and 4 need a graphics device, so those runs are started without -nographics.
 *
 * Unity writes the package's .meta files itself (the package is referenced in place); nothing else
 * is written outside out/unity_compare.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
// The plugin repository, and the Lithe checkout it builds against (LITHE_ROOT, or the ./lithe link).
const pluginRepo = path.resolve(__dirname, '../../../..');
const repoRoot = realpathSync(process.env.LITHE_ROOT || path.join(pluginRepo, 'lithe'));
process.env.LITHE_ROOT = repoRoot;
const outRoot = path.join(pluginRepo, 'out', 'unity_compare');
const project = path.join(outRoot, 'UnityProject');
const packageDir = path.resolve(__dirname, '..', 'com.lithe.runtime');
const resultDir = path.join(outRoot, 'unity_out');
const TOL_STATIC = 0.05;
const TOL_PHYSICS = 0.1;
const RENDER_LIMIT_PERCENT = 0.01;

const opts = { unity: process.env.UNITY || process.env.UNITY_EDITOR || null, colorSpace: 'gamma', msaa: '1', skipSetup: false, skipExport: false, poseOnly: false, mipmaps: false, skipPlay: false };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--unity') opts.unity = process.argv[++i];
  else if (a === '--color-space') opts.colorSpace = process.argv[++i];
  else if (a === '--msaa') opts.msaa = process.argv[++i];
  else if (a === '--skip-setup') opts.skipSetup = true;
  else if (a === '--skip-export') opts.skipExport = true;
  else if (a === '--pose-only') opts.poseOnly = true;
  else if (a === '--mipmaps') opts.mipmaps = true;
  else if (a === '--skip-play') opts.skipPlay = true;
  else if (a === '--help' || a === '-h') {
    console.log('Usage: node plugins/unity/runtime/tools/unity-check.mjs [--unity <editor executable>] [--color-space gamma|linear] [--msaa <n>] [--mipmaps] [--skip-setup] [--skip-export] [--skip-play] [--pose-only]');
    process.exit(0);
  } else {
    console.error(`unknown option ${a}`);
    process.exit(2);
  }
}

/** Unity Hub's default install folders, newest Unity 6 editor first. */
function findUnity() {
  const home = process.env.HOME || process.env.USERPROFILE || '';
  const roots = process.platform === 'win32'
    ? [process.env.ProgramFiles, process.env['ProgramW6432'], process.env['ProgramFiles(x86)']].filter(Boolean).map((p) => ({ dir: path.join(p, 'Unity', 'Hub', 'Editor'), exe: ['Editor', 'Unity.exe'] }))
    : process.platform === 'darwin'
      ? [{ dir: '/Applications/Unity/Hub/Editor', exe: ['Unity.app', 'Contents', 'MacOS', 'Unity'] }]
      : [{ dir: path.join(home, 'Unity', 'Hub', 'Editor'), exe: ['Editor', 'Unity'] }];
  const found = [];
  for (const { dir, exe } of roots) {
    if (!existsSync(dir)) continue;
    for (const version of readdirSync(dir)) {
      const file = path.join(dir, version, ...exe);
      if (/^6\d{3}\./.test(version) && existsSync(file)) found.push({ version, file });
    }
  }
  found.sort((a, b) => b.version.localeCompare(a.version, undefined, { numeric: true }));
  return { found, searched: roots.map((r) => r.dir) };
}
if (!opts.unity) {
  const { found, searched } = findUnity();
  if (!found.length) {
    console.error(`No Unity 6 editor found. Pass --unity <path to the Unity editor executable> or set the UNITY environment variable.\nLooked for Unity Hub installs (6000.x) in: ${searched.join(', ') || '(no known location on this platform)'}`);
    process.exit(2);
  }
  opts.unity = found[0].file;
  console.log(`Using Unity ${found[0].version} (${opts.unity}); override with --unity or UNITY.`);
} else if (!existsSync(opts.unity)) {
  console.error(`Unity editor not found at ${opts.unity} (from --unity or the UNITY environment variable).`);
  process.exit(2);
}

function run(cmd, args, label, allowFail = false) {
  const res = spawnSync(cmd, args, { cwd: repoRoot, encoding: 'utf8', maxBuffer: 1 << 28 });
  if (res.error) throw new Error(`${label} failed to launch (${cmd}): ${res.error.message}`);
  if (res.status !== 0 && !allowFail) throw new Error(`${label} exited with code ${res.status}:\n${[res.stdout, res.stderr].filter(Boolean).join('\n').slice(-3000)}`);
  return res;
}
const cli = (args, label, allowFail) => run(process.execPath, [path.join(repoRoot, 'bin', 'lithe.mjs'), ...args], label, allowFail);

function unity(args, logName, label, { quit = true, okCodes = [0], scanExceptions = true } = {}) {
  const log = path.join(outRoot, logName);
  rmSync(log, { force: true });
  const res = spawnSync(opts.unity, ['-batchmode', ...(quit ? ['-quit'] : []), '-projectPath', project, '-logFile', log, ...args], { cwd: repoRoot, encoding: 'utf8', timeout: 15 * 60 * 1000 });
  const text = existsSync(log) ? readFileSync(log, 'utf8') : '';
  const lines = text.split(/\r?\n/);
  // In play mode the driver collects errors and exceptions itself (and tells the editor's own apart).
  const pattern = scanExceptions ? /error CS\d+|Shader error in|LitheBatchCheck\.\w+ failed|No valid Unity Editor license|Exception:/ : /error CS\d+|Shader error in|LitheBatchCheck\.\w+ failed|No valid Unity Editor license/;
  const problems = lines.filter((l) => pattern.test(l));
  if (res.error || !okCodes.includes(res.status) || problems.length) {
    throw new Error(`${label} failed (exit ${res.status}${res.error ? ', ' + res.error.message : ''}). Log: ${log}\n${problems.slice(0, 30).join('\n')}`);
  }
  const warnings = lines.filter((l) => /warning CS\d+|Shader warning in/.test(l) && /lithe/i.test(l));
  return { log, text, lines, warnings, status: res.status };
}

// ---- project ----

mkdirSync(path.join(project, 'Assets', 'Editor'), { recursive: true });
mkdirSync(path.join(project, 'Packages'), { recursive: true });
const manifest = path.join(project, 'Packages', 'manifest.json');
if (!existsSync(manifest)) {
  writeFileSync(manifest, JSON.stringify({
    dependencies: {
      'com.lithe.runtime': `file:${path.relative(path.join(project, 'Packages'), packageDir).replace(/\\/g, '/')}`,
      'com.unity.render-pipelines.universal': '17.0.3',
    },
  }, null, 2));
}
copyFileSync(path.join(__dirname, 'UnityCheck', 'LitheBatchCheck.cs'), path.join(project, 'Assets', 'Editor', 'LitheBatchCheck.cs'));
mkdirSync(path.join(project, 'Assets', 'LitheCheck'), { recursive: true });
copyFileSync(path.join(__dirname, 'UnityCheck', 'LithePlayCheck.cs'), path.join(project, 'Assets', 'LitheCheck', 'LithePlayCheck.cs'));
// Unity does not compile `Samples~`, so the sample script is copied in to be compiled with everything else.
mkdirSync(path.join(project, 'Assets', 'LitheSample'), { recursive: true });
copyFileSync(path.join(packageDir, 'Samples~', 'BasicDemo', 'LitheDemo.cs'), path.join(project, 'Assets', 'LitheSample', 'LitheDemo.cs'));

// ---- exports ----

function exportRig(name, rigPath = path.join(repoRoot, 'public', 'projects', name, 'rig.json')) {
  const dir = path.join(outRoot, name);
  const find = () => (existsSync(dir) ? readdirSync(dir).find((f) => f.endsWith('.l2d.json')) : undefined);
  if (!opts.skipExport || !find()) {
    rmSync(dir, { recursive: true, force: true });
    cli(['export', rigPath, '--out', dir], `export ${name}`);
  }
  // The file is named after the rig's own name, not the folder.
  return { name, rigPath, json: path.join(dir, find()) };
}
const akane = exportRig('akane');
const twoB = exportRig('2b_layers');
// The same export as a StreamingAssets asset, to run the component's UnityWebRequest loader.
const streamingDir = path.join(project, 'Assets', 'StreamingAssets', 'Lithe', 'akane');
rmSync(streamingDir, { recursive: true, force: true });
cpSync(path.dirname(akane.json), streamingDir, { recursive: true });
const akaneStreaming = `Lithe/akane/${path.basename(akane.json)}`;
const twoBStreamingDir = path.join(project, 'Assets', 'StreamingAssets', 'Lithe', '2b_layers');
rmSync(twoBStreamingDir, { recursive: true, force: true });
cpSync(path.dirname(twoB.json), twoBStreamingDir, { recursive: true });
const twoBStreaming = `Lithe/2b_layers/${path.basename(twoB.json)}`;
// The sample rigs use only normal blending and non-inverted clips, so a scratch copy of akane gets
// additive / multiply / screen layers, layer tints and an inverted eye clip (UnityCheck/akane_blend_ops.json).
const blendSrc = path.join(outRoot, 'akane_blend_src');
rmSync(blendSrc, { recursive: true, force: true });
cpSync(path.join(repoRoot, 'public', 'projects', 'akane'), blendSrc, { recursive: true });
cli(['apply', path.join(blendSrc, 'rig.json'), '--ops', path.join(__dirname, 'UnityCheck', 'akane_blend_ops.json')], 'apply blend ops');
const akaneBlend = exportRig('akane_blend', path.join(blendSrc, 'rig.json'));

// `lithe render` samples the atlas bilinearly without mipmaps, which is also the component's default.
// --mipmaps turns them on for every case (smoother on minified atlases, but no longer the CLI's sampling).
const P = (name, rig, c) => ({ id: name, rig, physics: false, time: 0, ...(opts.mipmaps ? { mipmaps: true } : {}), ...c });
const cases = [
  P('akane_setup', akane, { anim: '-' }),
  P('akane_idle_0_5', akane, { anim: 'idle', time: 0.5, render: true }),
  P('akane_idle_1_7_phys', akane, { anim: 'idle', time: 1.7, physics: true, render: true }),
  P('akane_idle_12_3_phys', akane, { anim: 'idle', time: 12.3, physics: true }),
  P('akane_action_2_4_phys', akane, { anim: 'action', time: 2.4, physics: true, render: true }),
  P('akane_action_6', akane, { anim: 'action', time: 6 }),
  P('akane_greeting_0_9_phys', akane, { anim: 'greeting', time: 0.9, physics: true }),
  P('akane_idle_happy', akane, { anim: 'idle', time: 0.5, layers: [{ name: 'happy', weight: 0.6, mode: 'add' }], render: true }),
  P('akane_idle_angry_replace_phys', akane, { anim: 'idle', time: 2.2, physics: true, layers: [{ name: 'angry', weight: 0.5, mode: 'replace' }] }),
  P('akane_idle_params', akane, { anim: 'idle', time: 0.5, params: { eye_x: 1, mouth_open: 1, brow_l: -0.7 }, render: true }),
  P('akane_idle_params_phys', akane, { anim: 'idle', time: 1.7, physics: true, params: { eye_open_l: 0, eye_y: -0.5, mouth_smile: 0.8 }, render: true }),
  P('akane_streaming_idle_1_7_phys', akane, { anim: 'idle', time: 1.7, physics: true, streaming: akaneStreaming, render: true }),
  P('akane_blend_idle_0_5', akaneBlend, { anim: 'idle', time: 0.5, render: true }),
  P('akane_blend_action_phys', akaneBlend, { anim: 'action', time: 2.4, physics: true, params: { eye_x: -1 }, render: true }),
  P('2b_setup', twoB, { anim: '-' }),
  P('2b_idle_1_7_phys', twoB, { anim: 'idle', time: 1.7, physics: true, render: true }),
  P('2b_bounce_2_5_phys', twoB, { anim: 'bounce', time: 2.5, physics: true }),
  P('2b_appear_0_6', twoB, { anim: 'appear', time: 0.6, params: { eye_x: 1 }, render: true }),
  P('2b_tilt_sad_replace_phys', twoB, { anim: 'tilt', time: 2, physics: true, layers: [{ name: 'sad', weight: 0.5, mode: 'replace' }, { name: 'talk', weight: 1, mode: 'add' }], render: true }),
  P('2b_idle_crimson', twoB, { anim: 'idle', time: 0.5, skin: 'crimson', render: true }),
].map((c) => (opts.poseOnly ? { ...c, render: false } : c));

rmSync(resultDir, { recursive: true, force: true });
mkdirSync(resultDir, { recursive: true });
const casesFile = path.join(resultDir, 'cases.json');
writeFileSync(casesFile, JSON.stringify({ cases: cases.map((c) => ({ ...c, rig: undefined, json: c.rig.json })) }, null, 2));

// ---- Unity ----

if (!opts.skipSetup) {
  const compiled = unity(['-nographics', '-executeMethod', 'LitheBatchCheck.Setup', '-litheColorSpace', opts.colorSpace, '-litheMsaa', opts.msaa], 'unity_setup.log', 'Unity compile + setup');
  console.log(`Unity compiled the project with no errors (${compiled.warnings.length} Lithe warning(s)); log ${path.relative(repoRoot, compiled.log)}`);
  for (const w of compiled.warnings) console.log(`  ${w}`);
}
const ran = unity([...(opts.poseOnly ? ['-nographics'] : []), '-executeMethod', 'LitheBatchCheck.Run', '-litheCases', casesFile, '-litheOut', resultDir], 'unity_run.log', 'Unity run');
const info = ran.text.split(/\r?\n/).find((l) => l.startsWith('LitheBatchCheck.Run: colour space'));
console.log(info ?? 'LitheBatchCheck.Run finished');
for (const w of ran.warnings) console.log(`  ${w}`);

// ---- play mode ----

let playFailed = false;
if (!opts.skipPlay && !opts.poseOnly) {
  // No -quit: the editor has to stay up to enter play mode; LithePlayCheck exits it (0 pass, 4 fail).
  const play = unity(['-executeMethod', 'LitheBatchCheck.PlayMode', '-litheOut', resultDir, '-lithePlayAkane', akaneStreaming, '-lithePlay2b', twoBStreaming], 'unity_play.log', 'Unity play mode', { quit: false, okCodes: [0, 4], scanExceptions: false });
  const resultFile = path.join(resultDir, 'playmode.json');
  if (!existsSync(resultFile)) throw new Error(`Unity play mode wrote no result (exit ${play.status}). Log: ${play.log}`);
  const result = JSON.parse(readFileSync(resultFile, 'utf8'));
  console.log(`\nPlay mode (${result.colorSpace} colour space): characters load in Start() from StreamingAssets and play in LateUpdate`);
  console.log('| Check | Result | Detail |');
  console.log('|---|---|---|');
  for (const c of result.checks) console.log(`| ${c.name} | ${c.ok ? 'PASS' : 'FAIL'} | ${c.detail} |`);
  playFailed = !result.ok || play.status !== 0;
  console.log(playFailed ? 'Play-mode smoke test FAILED.' : `All ${result.checks.length} play-mode checks passed.`);
}

// ---- compare ----

const rows = [];
let failed = 0;
let worstStatic = 0, worstPhysics = 0, worstRender = 0;
for (const c of cases) {
  const flags = [];
  if (c.anim !== '-') flags.push('--anim', c.anim, '--time', String(c.time));
  for (const l of c.layers ?? []) flags.push('--layer', `${l.name}:${l.weight}:${l.mode}`);
  for (const [k, v] of Object.entries(c.params ?? {})) flags.push('--param', `${k}=${v}`);
  if (c.skin) flags.push('--skin', c.skin);
  if (!c.physics) flags.push('--no-physics');

  const expected = JSON.parse(cli(['inspect', c.rig.rigPath, '--json', ...flags], `inspect ${c.id}`).stdout).bones;
  const actual = JSON.parse(readFileSync(path.join(resultDir, `${c.id}.bones.json`), 'utf8'));
  const byName = new Map(actual.bones.map((b) => [b.name, b.worldOrigin]));
  let worst = 0, bone = '';
  if (expected.length !== actual.bones.length) worst = Infinity;
  for (const b of expected) {
    const p = byName.get(b.name);
    const d = p ? Math.hypot(p[0] - b.worldOrigin[0], p[1] - b.worldOrigin[1]) : Infinity;
    if (!(d <= worst)) {
      worst = d;
      bone = b.name;
    }
  }
  const tol = c.physics ? TOL_PHYSICS : TOL_STATIC;
  if (c.physics) worstPhysics = Math.max(worstPhysics, worst);
  else worstStatic = Math.max(worstStatic, worst);
  let ok = worst <= tol;
  let render = 'not rendered';
  if (c.render) {
    const ref = path.join(resultDir, `${c.id}.cli.png`);
    const got = path.join(resultDir, `${c.id}.png`);
    cli(['render', c.rig.rigPath, '--out', ref, '--bg', '#000000', ...flags], `render ${c.id}`);
    const res = cli(['diff', ref, got, '--threshold', '12', '--out', path.join(resultDir, `${c.id}.heat.png`), '--json'], `diff ${c.id}`, true);
    let d;
    try {
      d = JSON.parse(res.stdout);
    } catch {
      throw new Error(`diff ${c.id} gave no JSON:\n${res.stdout}\n${res.stderr}`);
    }
    if (!d.sameSize) throw new Error(`render ${c.id}: sizes differ, ${d.sizeA} vs ${d.sizeB}`);
    const total = d.total;
    const percent = (100 * d.differing) / total;
    worstRender = Math.max(worstRender, percent);
    render = `${d.differing} of ${total} px (${percent.toFixed(4)} %), max delta ${d.maxDelta}, mean ${d.meanDelta.toFixed(3)}`;
    if (!(percent <= RENDER_LIMIT_PERCENT)) ok = false;
  }
  if (!ok) failed++;
  rows.push(`| ${c.id} | ${worst.toFixed(4)} px (${bone}) | <= ${tol} | ${actual.submeshes} | ${render} | ${ok ? 'PASS' : 'FAIL'} |`);
}

console.log('\n| Case | Worst bone origin vs `lithe inspect` | Limit | Submeshes | Pixels over threshold 12 vs `lithe render` | Status |');
console.log('|---|---|---|---|---|---|');
for (const r of rows) console.log(r);
console.log(`\nWorst bone origin: ${worstStatic.toFixed(4)} px without physics, ${worstPhysics.toFixed(4)} px with physics. Worst render: ${worstRender.toFixed(4)} % of pixels (limit ${RENDER_LIMIT_PERCENT} %).`);
console.log(`Renders and heat maps: ${path.relative(repoRoot, resultDir)}`);
if (failed || playFailed) {
  console.error(`\n${failed} of ${cases.length} Unity case(s) failed${playFailed ? '; the play-mode smoke test failed' : ''}.`);
  process.exit(1);
}
console.log(`\nAll ${cases.length} Unity cases passed.`);
