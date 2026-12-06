// Reference output from Lithe's own expression stack, layer state, deforms, warps, events and
// expression playback, for the Python port's test (tests/test_expression.py writes the scenario).
//
//   npx tsx plugins/renpy/tests/expression.reference.ts <scenario.json>  > reference.json
//
// The Python test interprets the same scenario with the same steps and compares the results.

import { readFileSync } from 'node:fs';
import { collectEvents, type FiredEvent } from '@lithe/core/events';
import { ExpressionStack, type AnimationLayer, type ExpressionOptions } from '@lithe/core/expression';
import { layersForSkin, type LayerState } from '@lithe/core/layerState';
import { Skeleton, skinMesh, type BonePose } from '@lithe/core/skeleton';
import { evalWarpAtLocal, orderedWarps, WarpEvaluator } from '@lithe/core/warp';
import { ExpressionPlayback } from '@lithe/runtime/expression-playback';
import type { AnimationData, MeshData, RigData } from '@lithe/core/types';

/* eslint-disable @typescript-eslint/no-explicit-any */

const scenario = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const rigs = new Map<string, RigData>();
function rig(path: string): RigData {
  let r = rigs.get(path);
  if (!r) {
    r = JSON.parse(readFileSync(path, 'utf8')) as RigData;
    rigs.set(path, r);
  }
  return r;
}
function anim(r: RigData, name: string | null | undefined): AnimationData | undefined {
  if (name === null || name === undefined) return undefined;
  const a = r.animations.find((x) => x.name === name);
  if (!a) throw new Error(`no animation ${name}`);
  return a;
}
function layerOf(r: RigData, spec: any): AnimationLayer {
  const l: AnimationLayer = { animation: anim(r, spec.anim)!, weight: spec.weight };
  if (spec.time !== undefined) l.time = spec.time;
  if (spec.clockOffset !== undefined) l.clockOffset = spec.clockOffset;
  if (spec.mode !== undefined) l.mode = spec.mode;
  return l;
}
function poseRow(p: BonePose): number[] {
  return [p.x, p.y, p.rotation, p.scaleX, p.scaleY, p.shearX, p.shearY];
}
function warpMesh(r: RigData, skeleton: Skeleton, spec: any): MeshData {
  // Grid of points over a box, weighted to two bones.
  const vertices: number[] = [];
  const weights: number[][] = [];
  const [x, y, w, h, n] = spec.box;
  const b0 = skeleton.findBoneIndex(spec.bones[0]);
  const b1 = skeleton.findBoneIndex(spec.bones[1]);
  let k = 0;
  for (let j = 0; j < n; j++) {
    for (let i = 0; i < n; i++) {
      vertices.push(x + (w * i) / (n - 1), y + (h * j) / (n - 1));
      weights.push(k % 2 === 0 ? [b0, 1] : [b0, 0.6, b1, 0.4]);
      k++;
    }
  }
  return { vertices, uvs: [], triangles: [], weights };
}

function runCase(r: RigData, c: any, meshSpec: any) {
  const skeleton = new Skeleton(r);
  const options: ExpressionOptions = {};
  if (c.layers) options.layers = c.layers.map((l: any) => layerOf(r, l));
  if (c.params) options.params = c.params;
  if (c.outgoing) options.outgoing = layerOf(r, c.outgoing);
  if (c.includeParameters !== undefined && c.includeParameters !== null) options.includeParameters = c.includeParameters;
  if (c.outgoingPose) {
    const pre = new ExpressionStack(r, anim(r, c.outgoingPose.base), { includeParameters: false });
    const poses: BonePose[] = skeleton.pose.map((p) => ({ ...p }));
    pre.sampleBonePose(skeleton, c.outgoingPose.time, poses);
    options.outgoingPose = poses;
  }
  const base = anim(r, c.base);
  const stack = new ExpressionStack(r);
  stack.configure(base, options);
  const evaluator = new WarpEvaluator(r);
  const mesh = meshSpec ? warpMesh(r, skeleton, meshSpec) : undefined;
  const deformLens = new Map<string, number>();
  for (const a of r.animations) {
    for (const d of a.deforms ?? []) {
      if (!deformLens.has(d.layer) && d.keys.length) deformLens.set(d.layer, d.keys[0].offsets.length);
    }
  }
  const frames: unknown[] = [];
  for (const t of c.times) {
    stack.applyBones(skeleton, t);
    const constraints: Record<string, unknown> = {};
    for (const [name, s] of stack.constraintSamples(t)) constraints[name] = { mixes: { ...s.mixes }, flags: { ...s.flags } };
    const state: LayerState = { visible: true, color: [0, 0, 0, 0] };
    const layers = r.layers.map((l) => {
      stack.layerState(l.name, t, l.visible ?? true, l.color, state);
      return [state.visible, ...state.color];
    });
    const deforms: Record<string, unknown> = {};
    for (const [name, len] of deformLens) {
      const out = new Float32Array(len).fill(7);
      deforms[name] = stack.deform(name, t, out) ? Array.from(out) : null;
    }
    const warps: Record<string, unknown> = {};
    for (const w of r.warps ?? []) {
      const out = new Float32Array(w.cols * w.rows * 2).fill(7);
      warps[w.name] = stack.warp(w.name, t, out) ? Array.from(out) : null;
    }
    let warpPositions: unknown = null;
    let warpPositionsPlain: unknown = null;
    if (mesh) {
      const positions = new Float32Array(mesh.vertices.length);
      evaluator.sampleFrame(base, t, stack);
      warpPositions = (r.warps ?? []).flatMap((w) => w.layers).map((name) => {
        skinMesh(mesh, skeleton, positions);
        evaluator.applyLayer(name, skeleton, positions);
        return Array.from(positions);
      });
      evaluator.sampleFrame(base, t);
      warpPositionsPlain = (r.warps ?? []).flatMap((w) => w.layers).map((name) => {
        skinMesh(mesh, skeleton, positions);
        evaluator.applyLayer(name, skeleton, positions);
        return Array.from(positions);
      });
    }
    frames.push({
      pose: skeleton.pose.map(poseRow),
      world: skeleton.world.map((m) => Array.from(m)),
      constraints,
      layers,
      deforms,
      warps,
      drawOrder: stack.drawOrder(t) ?? null,
      warpPositions,
      warpPositionsPlain,
    });
  }
  return frames;
}

const SYM = Symbol('sentinel');
function slotOf(s: any): string | number | symbol {
  return s === '@sym' ? SYM : s;
}

function runPlayback(r: RigData, steps: any[]) {
  const pb = new ExpressionPlayback();
  const log: unknown[] = [];
  let clock = 0;
  const layerRow = (l: AnimationLayer) => [l.animation.name, !!l.animation.loop, l.weight, l.mode ?? null, l.time ?? null, l.clockOffset ?? null];
  for (const step of steps) {
    const [call, ...args] = step;
    let entry: Record<string, unknown> = { call };
    if (call === 'set') {
      try {
        pb.set(slotOf(args[0]), anim(r, args[1])!, args[2] ?? {});
      } catch (e) {
        entry.error = true;
      }
    } else if (call === 'clear') {
      pb.clear(slotOf(args[0]), args[1] ?? {});
    } else if (call === 'seek') {
      pb.seek(args[0]);
      clock = args[0];
    } else if (call === 'advance') {
      const out: FiredEvent[] = [];
      pb.advance(args[0], r.events ?? [], out);
      clock += args[0];
      entry.events = out;
    }
    entry.layers = pb.layers.map(layerRow);
    entry.pose = (pb.poseLayers(clock) ?? null)?.map(layerRow) ?? null;
    log.push(entry);
  }
  return log;
}

const result: Record<string, unknown> = {};
result.cases = scenario.cases.map((c: any) => runCase(rig(c.rig), c, c.warpMesh));
result.events = scenario.events.map((e: any) => {
  const r = rig(e.rig);
  let a = anim(r, e.anim)!;
  if (e.override) a = { ...a, ...e.override };
  return collectEvents(a, e.from, e.to, e.loop ?? a.loop, e.defs === 'none' ? undefined : r.events ?? []);
});
result.playback = scenario.playback.map((p: any) => runPlayback(rig(p.rig), p.steps));
result.orderedWarps = orderedWarps(scenario.misc.warps).map((w) => w.name);
result.evalWarpAtLocal = scenario.misc.local.map((l: any) => evalWarpAtLocal(scenario.misc.warps[l[0]], l[1], l[2], l[3]));
result.layersForSkin = scenario.misc.skins.map((s: any) =>
  layersForSkin(rig(s[0]), s[1], s[2]).map((e) => [e.data.name, e.data.image ?? null, e.baseVisible, 'visible' in e.data]));
process.stdout.write(JSON.stringify(result));
