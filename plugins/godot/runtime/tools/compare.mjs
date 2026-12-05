#!/usr/bin/env node
/**
 * Portable Godot 4 runtime vs L2D CLI pose and render comparison runner.
 *
 * Usage:
 *   node runtimes/godot/tools/compare.mjs [--godot <path>] [--pose-only] [--skip-export] [--mara <rig.json>]
 *
 * Tolerances (Brief 53):
 *   - Non-physics pose: <= 0.05 px Euclidean distance on every bone worldOrigin
 *   - Physics pose:     <= 0.10 px Euclidean distance on every bone worldOrigin
 *   - Render diff:      <= 0.01% of pixels differing above threshold 12
 */

import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '../../..');
const demoDir = path.join(repoRoot, 'runtimes', 'godot', 'demo');
const addonSrc = path.join(repoRoot, 'runtimes', 'godot', 'addons', 'l2d');
const toolsSrc = path.join(repoRoot, 'runtimes', 'godot', 'tools');
const outRoot = path.join(repoRoot, 'out', 'godot_compare');

function parseArgs(argv) {
  const opts = {
    godot: process.env.GODOT || 'godot',
    poseOnly: false,
    skipExport: false,
    maraRig: null,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--godot' && argv[i + 1]) opts.godot = argv[++i];
    else if (a === '--pose-only') opts.poseOnly = true;
    else if (a === '--skip-export') opts.skipExport = true;
    else if (a === '--mara' && argv[i + 1]) opts.maraRig = path.resolve(argv[++i]);
    else if (a === '--help' || a === '-h') {
      console.log('Usage: node runtimes/godot/tools/compare.mjs [--godot <path>] [--pose-only] [--skip-export] [--mara <rig.json>]');
      process.exit(0);
    }
  }
  return opts;
}

function run(cmd, args, label) {
  const res = spawnSync(cmd, args, { cwd: repoRoot, encoding: 'utf8' });
  if (res.error) {
    throw new Error(`${label} failed to launch (${cmd}): ${res.error.message}`);
  }
  if (res.status !== 0) {
    const details = [res.stdout, res.stderr].filter(Boolean).join('\n').trim();
    throw new Error(`${label} exited with code ${res.status}:\n${details}`);
  }
  return res.stdout;
}

function runL2d(args, label) {
  const tsxBin = path.join(repoRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'tsx.cmd' : 'tsx');
  if (existsSync(tsxBin)) {
    return run(tsxBin, [path.join(repoRoot, 'src', 'cli', 'main.ts'), ...args], label);
  }
  return run(process.execPath, ['--import', 'tsx', path.join(repoRoot, 'src', 'cli', 'main.ts'), ...args], label);
}

function syncDemoAddon() {
  const demoAddon = path.join(demoDir, 'addons', 'l2d');
  const demoTools = path.join(demoDir, 'tools');
  mkdirSync(demoAddon, { recursive: true });
  mkdirSync(demoTools, { recursive: true });
  cpSync(addonSrc, demoAddon, { recursive: true, force: true });
  cpSync(path.join(toolsSrc, 'dump_pose.gd'), path.join(demoTools, 'dump_pose.gd'), { force: true });
  cpSync(path.join(toolsSrc, 'render_frame.gd'), path.join(demoTools, 'render_frame.gd'), { force: true });
}

function findMaraRig(explicitPath) {
  if (explicitPath) return existsSync(explicitPath) ? explicitPath : null;
  const candidates = [
    path.join(repoRoot, 'out', 'projects', 'mara_venn', 'rig.json'),
    path.join(repoRoot, 'public', 'projects', 'mara_venn_animated', 'rig.json'),
    path.join(repoRoot, 'out', 'projects', 'mara_venn_animated', 'rig.json'),
  ];
  return candidates.find((p) => existsSync(p)) ?? null;
}

function comparePose(godotBin, rigPath, exportJsonPath, c) {
  const cliArgs = ['inspect', rigPath, '--time', String(c.time), '--json'];
  if (c.anim !== '-') cliArgs.push('--anim', c.anim);
  if (!c.physics) cliArgs.push('--no-physics');
  for (const l of c.layers ?? []) cliArgs.push('--layer', l);
  for (const p of c.params ?? []) cliArgs.push('--param', p);

  const refOut = runL2d(cliArgs, `CLI inspect (${c.label})`);
  const expected = JSON.parse(refOut).bones;

  const gdArgs = [
    '--headless', '--path', demoDir, '--script', 'res://tools/dump_pose.gd', '--',
    exportJsonPath, c.anim, String(c.time),
    c.physics ? '--physics' : '--no-physics',
  ];
  for (const l of c.layers ?? []) gdArgs.push('--layer', l);
  for (const p of c.params ?? []) gdArgs.push('--param', p);

  const gdOut = run(godotBin, gdArgs, `Godot dump_pose (${c.label})`);
  const jsonLines = gdOut.split(/\r?\n/).filter((line) => line.trim().startsWith('{'));
  if (jsonLines.length !== 1) {
    throw new Error(`Expected 1 JSON line from Godot for ${c.label}, got ${jsonLines.length}`);
  }
  const actual = JSON.parse(jsonLines[0]).bones;
  const byName = new Map(actual.map((b) => [b.name, b.worldOrigin]));
  if (expected.length !== actual.length || actual.length !== byName.size) {
    throw new Error(`Bone count mismatch on ${c.label}: CLI=${expected.length}, Godot=${actual.length}`);
  }

  let worstPx = 0;
  let worstBone = '';
  for (const b of expected) {
    const pt = byName.get(b.name);
    if (!pt) throw new Error(`Missing bone ${b.name} in Godot output (${c.label})`);
    const dist = Math.hypot(pt[0] - b.worldOrigin[0], pt[1] - b.worldOrigin[1]);
    if (dist > worstPx) {
      worstPx = dist;
      worstBone = b.name;
    }
  }
  const tol = c.physics ? 0.1 : 0.05;
  return { kind: 'pose', label: c.label, metric: `${worstPx.toFixed(4)} px (${worstBone})`, limit: `<= ${tol} px`, pass: worstPx <= tol };
}

function compareRender(godotBin, rigPath, exportJsonPath, c, slug) {
  const cliPng = path.join(outRoot, 'renders', `${slug}_cli.png`);
  const gdPng = path.join(outRoot, 'renders', `${slug}_godot.png`);
  const heatPng = path.join(outRoot, 'renders', `${slug}_heat.png`);
  mkdirSync(path.dirname(cliPng), { recursive: true });

  const cliArgs = ['render', rigPath, '--time', String(c.time), '--bg', '#000000', '--out', cliPng];
  if (c.anim !== '-') cliArgs.push('--anim', c.anim);
  if (c.skin) cliArgs.push('--skin', c.skin);
  if (c.physics === false) cliArgs.push('--no-physics');
  for (const l of c.layers ?? []) cliArgs.push('--layer', l);
  for (const p of c.params ?? []) cliArgs.push('--param', p);
  runL2d(cliArgs, `CLI render (${c.label})`);

  const gdArgs = [
    '--path', demoDir, '--rendering-driver', 'opengl3', '--script', 'res://tools/render_frame.gd', '--',
    exportJsonPath, c.anim, String(c.time), gdPng,
  ];
  if (c.skin) gdArgs.push('--skin', c.skin);
  if (c.physics === false) gdArgs.push('--no-physics');
  for (const l of c.layers ?? []) gdArgs.push('--layer', l);
  for (const p of c.params ?? []) gdArgs.push('--param', p);
  run(godotBin, gdArgs, `Godot render_frame (${c.label})`);

  const diffOut = runL2d(['diff', cliPng, gdPng, '--threshold', '12', '--out', heatPng], `CLI diff (${c.label})`);
  // Match percentage e.g. "(0.0012%)" or "0.00%" in l2d diff output.
  const pctMatch = diffOut.match(/(\d+(?:\.\d+)?)%/);
  const pct = pctMatch ? Number(pctMatch[1]) : 0;
  const pass = pct <= 0.01;
  return { kind: 'render', label: c.label, metric: `${pct.toFixed(4)}%`, limit: '<= 0.01%', pass };
}

function main() {
  const opts = parseArgs(process.argv.slice(2));
  mkdirSync(outRoot, { recursive: true });
  syncDemoAddon();

  const twoBRig = path.join(repoRoot, 'public', 'projects', '2b_layers', 'rig.json');
  const twoBOut = path.join(outRoot, '2b_layers');
  const twoBJson = path.join(twoBOut, '2b_layers.l2d.json');
  if (!opts.skipExport || !existsSync(twoBJson)) {
    rmSync(twoBOut, { recursive: true, force: true });
    runL2d(['export', twoBRig, '--out', twoBOut], 'Export 2b_layers');
  }

  const poseCases = [
    { rig: twoBRig, json: twoBJson, label: '2b idle 0.0 (no-phys)', anim: 'idle', time: 0.0, physics: false },
    { rig: twoBRig, json: twoBJson, label: '2b idle 0.5 (no-phys)', anim: 'idle', time: 0.5, physics: false },
    { rig: twoBRig, json: twoBJson, label: '2b idle 1.7 (phys)', anim: 'idle', time: 1.7, physics: true },
    { rig: twoBRig, json: twoBJson, label: '2b idle 3.3 (phys)', anim: 'idle', time: 3.3, physics: true },
    { rig: twoBRig, json: twoBJson, label: '2b bounce 0.3 (phys)', anim: 'bounce', time: 0.3, physics: true },
    { rig: twoBRig, json: twoBJson, label: '2b appear 0.6', anim: 'appear', time: 0.6, physics: false },
    { rig: twoBRig, json: twoBJson, label: '2b look 1.1', anim: 'look', time: 1.1, physics: false },
    { rig: twoBRig, json: twoBJson, label: '2b idle + smile:1', anim: 'idle', time: 0.5, physics: false, layers: ['smile:1'] },
    { rig: twoBRig, json: twoBJson, label: '2b idle + eye_x=1', anim: 'idle', time: 0.5, physics: false, params: ['eye_x=1'] },
  ];

  const renderCases = [
    { rig: twoBRig, json: twoBJson, slug: '2b_setup', label: '2b setup', anim: '-', time: 0.0, physics: true },
    { rig: twoBRig, json: twoBJson, slug: '2b_idle', label: '2b idle 1.7', anim: 'idle', time: 1.7, physics: true },
    { rig: twoBRig, json: twoBJson, slug: '2b_bounce', label: '2b bounce 0.3', anim: 'bounce', time: 0.3, physics: true },
    { rig: twoBRig, json: twoBJson, slug: '2b_appear', label: '2b appear 0.6 (clip)', anim: 'appear', time: 0.6, physics: true },
    { rig: twoBRig, json: twoBJson, slug: '2b_crimson', label: '2b crimson skin', anim: 'idle', time: 0.5, physics: true, skin: 'crimson' },
    { rig: twoBRig, json: twoBJson, slug: '2b_smile', label: '2b idle + smile:1', anim: 'idle', time: 0.5, physics: true, layers: ['smile:1'] },
    { rig: twoBRig, json: twoBJson, slug: '2b_eye_x', label: '2b idle + eye_x=1 (eye clip)', anim: 'idle', time: 0.5, physics: true, params: ['eye_x=1'] },
  ];

  const maraRig = findMaraRig(opts.maraRig);
  if (maraRig) {
    const maraOut = path.join(outRoot, 'mara_venn');
    const maraName = path.basename(path.dirname(maraRig));
    const maraJson = path.join(maraOut, `${maraName}.l2d.json`);
    if (!opts.skipExport || !existsSync(maraJson)) {
      rmSync(maraOut, { recursive: true, force: true });
      runL2d(['export', maraRig, '--out', maraOut], 'Export mara_venn');
    }
    poseCases.push(
      { rig: maraRig, json: maraJson, label: 'mara idle 0.5 (phys+wind)', anim: 'idle', time: 0.5, physics: true },
      { rig: maraRig, json: maraJson, label: 'mara idle 1.7 (phys+wind)', anim: 'idle', time: 1.7, physics: true },
      { rig: maraRig, json: maraJson, label: 'mara idle + happy:1', anim: 'idle', time: 0.5, physics: true, layers: ['happy:1'] },
      { rig: maraRig, json: maraJson, label: 'mara idle + mouth_open=1', anim: 'idle', time: 0.5, physics: true, params: ['mouth_open=1'] },
    );
    renderCases.push(
      { rig: maraRig, json: maraJson, slug: 'mara_idle', label: 'mara idle 1.7 (wind+soft)', anim: 'idle', time: 1.7, physics: true },
      { rig: maraRig, json: maraJson, slug: 'mara_happy', label: 'mara idle + happy:1', anim: 'idle', time: 0.5, physics: true, layers: ['happy:1'] },
      { rig: maraRig, json: maraJson, slug: 'mara_mouth', label: 'mara idle + mouth_open=1', anim: 'idle', time: 0.5, physics: true, params: ['mouth_open=1'] },
    );
  } else {
    console.log('Note: mara_venn rig not found; running 2b_layers cases only. Pass --mara <rig.json> to include it.');
  }

  const results = [];
  for (const c of poseCases) {
    results.push(comparePose(opts.godot, c.rig, c.json, c));
  }
  if (!opts.poseOnly) {
    for (const c of renderCases) {
      results.push(compareRender(opts.godot, c.rig, c.json, c, c.slug));
    }
  }

  console.log('\n| Type | Case | Result | Limit | Status |');
  console.log('|---|---|---|---|---|');
  for (const r of results) {
    console.log(`| ${r.kind} | ${r.label} | ${r.metric} | ${r.limit} | ${r.pass ? 'PASS' : 'FAIL'} |`);
  }

  const failed = results.filter((r) => !r.pass);
  if (failed.length > 0) {
    console.error(`\n${failed.length} comparison case(s) exceeded tolerance.`);
    process.exit(1);
  }
  console.log(`\nAll ${results.length} comparison cases passed.`);
}

main();
