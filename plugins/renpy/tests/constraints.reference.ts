// Reference outputs from Lithe's own constraint / clip / attach modules, for the Python port's
// test (tests/test_constraints.py runs this and compares).
//
//   npx tsx plugins/renpy/tests/constraints.reference.ts <scenario.json>  > out.json
//
// A scenario is { rig: path, frames: [...], hitPoints: [[x, y], ...], taps: [...], tracks: {...} }.
// Each frame: optional reset (resetMixes on IK and follows), ik [[k, mix, bend, stretch, compress]]
// (null = undefined), follow [[k, component, value]], anim (name or null for setup) at time,
// perturb [[bone, prop, value]] (added; multiplied for scaleX / scaleY); then the skeleton is
// solved IK -> transforms -> follows -> paths, recording world matrices after each stage.

import { readFileSync } from 'node:fs';
import { Skeleton } from '@lithe/core/skeleton';
import { applyAnimation } from '@lithe/core/animation';
import { IkSolver } from '@lithe/core/ik';
import { TransformSolver } from '@lithe/core/transformConstraint';
import { FollowSolver } from '@lithe/core/follow';
import { PathSolver, samplePath } from '@lithe/core/path';
import { clipPolygon, clipForLayer } from '@lithe/core/clip';
import { pointWorld, hitTest, chooseTapReaction, boundingBoxWorld } from '@lithe/core/attach';
import { sampleMix, sampleIkFlag, mixInRange } from '@lithe/core/constraintTracks';
import type { RigData } from '@lithe/core/types';

const scenario = JSON.parse(readFileSync(process.argv[2], 'utf8'));
const rig: RigData = JSON.parse(readFileSync(scenario.rig, 'utf8'));
const sk = new Skeleton(rig);
const ik = new IkSolver(sk, rig.ik ?? []);
const tr = new TransformSolver(sk, rig.transforms ?? []);
const fo = new FollowSolver(sk, rig.follows ?? []);
const pa = new PathSolver(sk, rig.paths ?? [], rig.pathConstraints ?? []);
const u = (v: unknown) => (v === null ? undefined : v);
const snap = () => sk.world.map((m) => Array.from(m));

const frames: unknown[] = [];
for (const f of scenario.frames) {
  if (f.reset) {
    ik.resetMixes();
    fo.resetMixes();
  }
  for (const [k, mix, bend, stretch, compress] of f.ik ?? []) ik.setMix(k, u(mix) as any, u(bend) as any, u(stretch) as any, u(compress) as any);
  for (const [k, comp, v] of f.follow ?? []) fo.setMix(k, comp, v);
  if (f.anim) applyAnimation(sk, rig.animations!.find((a) => a.name === f.anim)!, f.time);
  else {
    sk.setToSetupPose();
    sk.updateWorldTransforms();
  }
  for (const [bone, prop, v] of f.perturb ?? []) {
    const p = sk.pose[sk.boneIndex(bone)] as any;
    if (prop === 'scaleX' || prop === 'scaleY') p[prop] *= v;
    else p[prop] += v;
  }
  sk.updateWorldTransforms();
  const out: any = { posed: snap() };
  ik.solve();
  out.ik = snap();
  tr.solve();
  out.transform = snap();
  fo.solve();
  out.follow = snap();
  pa.solve();
  out.path = snap();
  out.pose = sk.pose.map((p) => [p.x, p.y, p.rotation, p.scaleX, p.scaleY, p.shearX, p.shearY]);
  out.clips = (rig.clips ?? []).map((c) => Array.from(clipPolygon(sk, c)));
  out.boxes = (rig.boundingBoxes ?? []).map((b) => Array.from(boundingBoxWorld(sk, b)));
  out.points = (rig.points ?? []).map((p) => pointWorld(sk, p));
  out.samplePaths = (rig.paths ?? []).map((p) => samplePath(sk, p, 7));
  out.hits = (scenario.hitPoints ?? []).map(([x, y]: number[]) => hitTest(sk, rig.boundingBoxes ?? [], x, y));
  frames.push(out);
}

const taps = (scenario.taps ?? []).map((t: any) => chooseTapReaction(rig.boundingBoxes ?? [], t.hits, u(t.current) as any, u(t.pending) as any, () => t.r) ?? null);
const tk = scenario.tracks ?? { keys: [], times: [], flags: [] };
const tracks = {
  mix: tk.times.map((t: number) => [sampleMix(tk.keys, t) ?? null, sampleMix(tk.keys, t, 0.25), sampleMix(undefined, t) ?? null]),
  flags: tk.times.map((t: number) => ['bend', 'stretch', 'compress'].map((p) => sampleIkFlag(tk.flags, t, p as any) ?? null)),
  inRange: tk.ranges.map(([p, v]: [any, number]) => mixInRange(p, v)),
  clipForLayer: (tk.layers ?? []).map((l: string) => clipForLayer(rig, l)?.name ?? null),
};
process.stdout.write(JSON.stringify({ frames, taps, tracks }));
