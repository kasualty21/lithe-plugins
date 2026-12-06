// Reference output from Lithe's own PhysicsSolver / poseAt, for the Python port's parity test.
//
//   npx tsx plugins/renpy/tests/physics.reference.ts <cases.json>  > out.json
//
// cases.json is a list of { rig: <rig.json path>, ops: [...] }. Ops:
//   ["poseAt", animName|null, time, preroll|null]        -> records the world matrices
//   ["step", animName|null, dt, time|null, loopDuration, record]
//       applyAnimation(anim, time ?? 0) (setup pose when anim is null), then solver.update(dt, time, loopDuration)
//   ["reset"]
// Output: for each case, the list of recorded world-matrix snapshots.

import { readFileSync } from 'node:fs';
import { Skeleton } from '@lithe/core/skeleton';
import { applyAnimation } from '@lithe/core/animation';
import { PhysicsSolver, poseAt } from '@lithe/core/physics';
import type { RigData, AnimationData } from '@lithe/core/types';

type Op = [string, ...any[]];
const cases = JSON.parse(readFileSync(process.argv[2], 'utf8')) as { rig: string; ops: Op[] }[];
const out: number[][][][] = [];
for (const c of cases) {
  const rig = JSON.parse(readFileSync(c.rig, 'utf8')) as RigData;
  const sk = new Skeleton(rig);
  const solver = new PhysicsSolver(sk, rig.physics ?? []);
  const anims = new Map<string, AnimationData>((rig.animations ?? []).map((a) => [a.name, a]));
  const snaps: number[][][] = [];
  const snap = () => snaps.push(sk.world.map((m) => Array.from(m)));
  for (const op of c.ops) {
    const anim = op[1] == null ? undefined : anims.get(op[1]);
    if (op[1] != null && !anim) throw new Error(`no animation ${op[1]}`);
    if (op[0] === 'poseAt') {
      poseAt(sk, anim, solver, op[2], op[3] == null ? undefined : { preroll: op[3] });
      snap();
    } else if (op[0] === 'step') {
      if (anim) applyAnimation(sk, anim, op[3] ?? 0);
      else { sk.setToSetupPose(); sk.updateWorldTransforms(); }
      solver.update(op[2], op[3] == null ? undefined : op[3], op[4]);
      if (op[5]) snap();
    } else if (op[0] === 'reset') {
      solver.reset();
    } else throw new Error(`unknown op ${op[0]}`);
  }
  out.push(snaps);
}
process.stdout.write(JSON.stringify(out));
