import { readFileSync } from 'node:fs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sampleKeys } from '@lithe/core/animation';
import { applyOps } from '@lithe/core/edit/index';
import type { EditOp } from '@lithe/core/edit/types';
import { compileMotionScript, type MotionScript } from '@lithe/core/motion/index';
import { motionReference } from '@lithe/core/motion/reference';
import { setPluginVerbs } from '@lithe/core/motion/verbs';
import type { RigData } from '@lithe/core/types';
import { AKANE } from '../../../test/host';
import { GROUP, sceneVerbs } from './verbs';

const rig = JSON.parse(readFileSync(AKANE, 'utf8')) as RigData;
const track = (ops: EditOp[], bone: string, prop: string) =>
  ops.find((o) => o.op === 'set-track' && o.bone === bone && o.prop === prop) as Extract<EditOp, { op: 'set-track' }> | undefined;
const compileApply = (script: MotionScript) => {
  const out = compileMotionScript(rig, script);
  const next = applyOps(rig, out.ops).rig;
  return { out, anim: next.animations.find((a) => a.name === out.anim)! };
};

beforeAll(() => setPluginVerbs(sceneVerbs));
afterAll(() => setPluginVerbs([]));

describe('scene verbs', () => {
  it('are all listed under their own heading', () => {
    const names = sceneVerbs.map((v) => v.name).sort();
    expect(names).toEqual(['arch', 'dazed', 'eyes_roll', 'impact', 'jiggle', 'pant', 'phase', 'react', 'rhythm', 'slump', 'squirm']);
    const group = motionReference(rig).groups.find((g) => g.title === GROUP);
    expect(group?.verbs.map((v) => v.name).sort()).toEqual(names);
  });

  it('phase windows scale the beats inside them and nothing outside', () => {
    const plain = compileMotionScript(rig, { name: 'a', beats: [{ t: 0, do: 'rhythm', bpm: 60, for: 4 }] });
    const built = compileMotionScript(rig, { name: 'b', beats: [{ t: 0, do: 'phase', shape: 'build', for: 2 }, { t: 0, do: 'rhythm', bpm: 60, for: 4 }] });
    const at = (ops: EditOp[], t: number) => sampleKeys(track(ops, 'hip', 'y')!.keys, t, 0);
    // Stroke peaks: 0.35 s into each 1 s cycle.
    expect(Math.abs(at(built.ops, 0.35))).toBeLessThan(Math.abs(at(plain.ops, 0.35)) * 0.6);
    expect(at(built.ops, 2.35)).toBeCloseTo(at(plain.ops, 2.35), 2);
  });

  it('a whole-loop rhythm with a tempo ramp fits whole strokes and loops cleanly', () => {
    const { anim } = compileApply({ name: 'loop_r', loop: true, duration: 3, beats: [{ t: 0, do: 'rhythm', bpm: 70, to: 110, for: 'all' }] });
    const tr = anim.tracks.find((t) => t.bone === 'hip' && t.prop === 'y')!;
    expect(sampleKeys(tr.keys, 0, 0)).toBeCloseTo(sampleKeys(tr.keys, 3, 0), 2);
  });

  it('rhythm strokes speed up along a ramp', () => {
    const { ops } = compileMotionScript(rig, { name: 'ramp', beats: [{ t: 0, do: 'rhythm', bpm: 60, to: 180, for: 4, follow: false }] });
    const keys = track(ops, 'hip', 'y')!.keys;
    const peaks: number[] = [];
    for (let i = 1; i < keys.length - 1; i++) if (Math.abs(keys[i].v) > Math.abs(keys[i - 1].v) && Math.abs(keys[i].v) >= Math.abs(keys[i + 1].v) && Math.abs(keys[i].v) > 1) peaks.push(keys[i].t);
    const gaps = peaks.slice(1).map((t, i) => t - peaks[i]);
    expect(gaps.length).toBeGreaterThan(3);
    expect(gaps[gaps.length - 1]).toBeLessThan(gaps[0] * 0.7);
  });

  it('sustained verbs over a whole loop return to their start', () => {
    for (const verb of ['rhythm', 'pant', 'squirm']) {
      const { anim } = compileApply({ name: `loop_${verb}`, loop: true, duration: 2.4, beats: [{ t: 0, do: verb, for: 'all', amount: 'small' }] });
      for (const tr of anim.tracks) expect(sampleKeys(tr.keys, 0, 0), `${verb} ${tr.bone}.${tr.prop}`).toBeCloseTo(sampleKeys(tr.keys, anim.duration, 0), 2);
    }
  });

  it('compiles every verb together', () => {
    const { out } = compileApply({ name: 'all', duration: 8, beats: [
      { t: 0, do: 'phase', shape: 'build', for: 3 }, { t: 0, do: 'rhythm', bpm: 80, to: 120, for: 6 },
      { t: 1, do: 'impact' }, { t: 1.5, do: 'jiggle' }, { t: 2, do: 'pant', for: 3 }, { t: 3, do: 'arch' },
      { t: 4, do: 'slump' }, { t: 4.5, do: 'squirm', for: 2 }, { t: 5, do: 'dazed', for: 2 }, { t: 6, do: 'eyes_roll' },
    ] });
    expect(out.ops.length).toBeGreaterThan(10);
  });

  it('names a bad phase shape', () => {
    expect(() => compileMotionScript(rig, { beats: [{ t: 0, do: 'phase', shape: 'climax' }] })).toThrow(/build, peak, release/);
  });
});
