"""
Parity test: lithe/physics.py against Lithe's own TypeScript PhysicsSolver / poseAt.

    python3 plugins/renpy/tests/test_physics.py      (from the lithe-plugins repo root)

Runs tests/physics.reference.ts with `npx tsx` on the same rigs and operation sequences and
compares every recorded world matrix within 1e-4.
"""

import copy
import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
REPO = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
sys.path.insert(0, os.path.join(HERE, '..', 'runtime', 'game'))

from lithe.animation import apply_animation  # noqa: E402
from lithe.physics import PHYSICS_MAX_DT, PhysicsSolver, pose_at  # noqa: E402
from lithe.skeleton import Skeleton  # noqa: E402

PROJECTS = os.path.join(REPO, 'lithe', 'public', 'projects')
TOL = 1e-4
DTS = [1 / 60, 1 / 30, 0.1, 0.25, 0.0, 1 / 60, 1 / 60, 0.05, 1 / 120, 1 / 60]


def load(name):
    with open(os.path.join(PROJECTS, name, 'rig.json')) as f:
        return json.load(f)


def anim_by_name(rig, name):
    for a in rig['animations']:
        if a['name'] == name:
            return a
    raise KeyError(name)


def step_ops(rig, name, count, start=0.0, timed=True, dt_offset=0):
    """`count` steps of applyAnimation + update with varied dt, recording every 7th and the last."""
    anim = None if name is None else anim_by_name(rig, name)
    loop_duration = anim['duration'] if anim is not None and anim.get('loop') else 0
    ops = []
    t = start
    for i in range(count):
        dt = DTS[(i + dt_offset) % len(DTS)]
        t += dt
        ops.append(['step', name, dt, t if timed else None, loop_duration, i % 7 == 0 or i == count - 1])
    return ops


def pose_ops(rig, name, times, preroll=None):
    return [['poseAt', name, t, preroll] for t in times]


def run_python(rig, ops):
    sk = Skeleton(rig)
    solver = PhysicsSolver(sk, rig.get('physics') or [])
    anims = {a['name']: a for a in rig.get('animations') or []}
    snaps = []
    for op in ops:
        anim = None if len(op) < 2 or op[1] is None else anims[op[1]]
        if op[0] == 'poseAt':
            pose_at(sk, anim, solver, op[2], preroll=op[3])
            snaps.append([list(m) for m in sk.world])
        elif op[0] == 'step':
            if anim is not None:
                apply_animation(sk, anim, op[3] if op[3] is not None else 0)
            else:
                sk.set_to_setup_pose()
                sk.update_world_transforms()
            solver.update(op[2], op[3], op[4])
            if op[5]:
                snaps.append([list(m) for m in sk.world])
        elif op[0] == 'reset':
            solver.reset()
    return snaps


def strip_private(rig):
    """Animation dicts get a cached '_plan' in Python; keep the JSON written for TS clean."""
    r = copy.deepcopy({k: v for k, v in rig.items()})
    for a in r.get('animations') or []:
        a.pop('_plan', None)
    return r


class PhysicsParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix='lithe_physics_')
        cls.cases = cls.build_cases()
        spec = []
        for i, (label, rig, ops) in enumerate(cls.cases):
            path = os.path.join(cls.tmp, 'rig%d.json' % i)
            with open(path, 'w') as f:
                json.dump(strip_private(rig), f)
            spec.append({'rig': path, 'ops': ops})
        spec_path = os.path.join(cls.tmp, 'cases.json')
        with open(spec_path, 'w') as f:
            json.dump(spec, f)
        proc = subprocess.run(
            ['npx.cmd' if os.name == 'nt' else 'npx', 'tsx', 'plugins/renpy/tests/physics.reference.ts', spec_path],
            cwd=REPO, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        if proc.returncode != 0:
            raise RuntimeError('reference failed:\n' + proc.stderr)
        cls.reference = json.loads(proc.stdout)

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    @classmethod
    def build_cases(cls):
        cases = []
        akane = load('akane')
        b2 = load('2b_layers')
        lumi = load('lumi_finished')

        # akane: 45 constraints, wind gusts on 38, translate/scale/volume on 2.
        cases.append(('akane idle steps', akane,
                      step_ops(akane, 'idle', 400) + [['reset']] + step_ops(akane, 'idle', 60, start=3.0)))
        cases.append(('akane action one-shot steps', akane, step_ops(akane, 'action', 300, dt_offset=3)))
        cases.append(('akane untimed (wind clock accumulates)', akane,
                      step_ops(akane, 'idle', 200, timed=False)))
        cases.append(('akane poseAt', akane,
                      pose_ops(akane, 'idle', [0, 0.5, 2.7, 5.4, 11.3]) +
                      pose_ops(akane, 'action', [0, 1.234, 4.8, 6.0]) +
                      pose_ops(akane, 'idle', [-1.5, 3.0], preroll=0.7) +
                      pose_ops(akane, 'idle', [2.0], preroll=0) +
                      pose_ops(akane, None, [1.0])))

        # 2b_layers: 5 constraints, one breezy.
        cases.append(('2b idle steps', b2, step_ops(b2, 'idle', 400, dt_offset=1)))
        cases.append(('2b tilt one-shot + poseAt', b2,
                      step_ops(b2, 'tilt', 150) + pose_ops(b2, 'idle', [0.3, 4.0, 7.77]) +
                      pose_ops(b2, 'tilt', [0.1, 2.5, 3.5])))

        # lumi_finished: translate / scale / volume / limits on 4 constraints.
        cases.append(('lumi idle steps', lumi, step_ops(lumi, 'idle', 400, dt_offset=2)))
        cases.append(('lumi hello + poseAt', lumi,
                      step_ops(lumi, 'hello', 200) + pose_ops(lumi, 'idle', [1.0, 3.9]) +
                      pose_ops(lumi, 'hello', [0.5, 2.9])))

        # Modified lumi: mirrored root (negative parent determinant flips the swing and the
        # translate conversion), every channel on every constraint, wind gusts with negative and
        # >1 phases, a limit-free constraint, setup-pose (no animation) stepping.
        mod = copy.deepcopy(lumi)
        mod['bones'][0]['scaleX'] = -1.0
        mod['bones'][0]['rotation'] = mod['bones'][0].get('rotation', 0) + 17
        for i, p in enumerate(mod['physics']):
            p['translate'] = 0.6
            p['scale'] = 0.5
            p['volume'] = i % 2 == 0
            p['limitTranslate'] = 0 if i % 3 == 0 else 3.5
            p['limitScale'] = 0 if i % 3 == 1 else 0.08
            p['rotate'] = [1, 0.7, 0][i % 3]
            p['limit'] = 0 if i % 2 else p['limit']
            p['wind'] = 40.0 * (1 if i % 2 else -1)
            p['windGust'] = 120.0 + 10 * i
            p['windFreq'] = 0.37 + 0.41 * i
            p['windPhase'] = [-1.25, 2.3, 0.5, -0.1][i % 4]
            p['gravity'] = 30.0
        cases.append(('mirrored all-channel windy steps', mod,
                      step_ops(mod, 'idle', 400) + step_ops(mod, None, 50) + step_ops(mod, 'hello', 120)))
        cases.append(('mirrored all-channel windy poseAt', mod,
                      pose_ops(mod, 'idle', [0, 0.77, 3.9, 8.01]) + pose_ops(mod, 'hello', [1.3])))
        return cases

    def compare(self, index):
        label, rig, ops = self.cases[index]
        got = run_python(rig, ops)
        ref = self.reference[index]
        self.assertEqual(len(got), len(ref), label)
        worst = 0.0
        for s, (gs, rs) in enumerate(zip(got, ref)):
            for b, (gm, rm) in enumerate(zip(gs, rs)):
                for j in range(6):
                    d = abs(gm[j] - rm[j])
                    worst = max(worst, d)
                    if not d <= TOL:
                        self.fail('%s: snapshot %d bone %s [%d]: python %r vs ts %r'
                                  % (label, s, rig['bones'][b]['name'], j, gm[j], rm[j]))
        return worst

    def test_parity(self):
        for i, (label, _, _) in enumerate(self.cases):
            with self.subTest(case=label):
                worst = self.compare(i)
                print('  %-42s max |diff| %.3g' % (label, worst))

    def test_physics_moves_bones(self):
        # Guard against a vacuous pass: physics must change the pose versus no-physics.
        rig = load('akane')
        anim = anim_by_name(rig, 'idle')
        sk = Skeleton(rig)
        solver = PhysicsSolver(sk, rig['physics'])
        pose_at(sk, anim, solver, 2.0)
        with_physics = [list(m) for m in sk.world]
        pose_at(sk, anim, None, 2.0)
        self.assertGreater(max(abs(a - b) for ma, mb in zip(with_physics, sk.world) for a, b in zip(ma, mb)), 0.01)

    def test_constructor_errors_and_clamp(self):
        rig = load('2b_layers')
        sk = Skeleton(rig)
        p = rig['physics'][0]
        with self.assertRaises(ValueError):
            PhysicsSolver(sk, [p, dict(p, name='dup')])
        with self.assertRaises(KeyError):
            PhysicsSolver(sk, [dict(p, bone='no_such_bone')])
        self.assertEqual(PHYSICS_MAX_DT, 0.1)

    def test_after_animation_callback(self):
        rig = load('2b_layers')
        anim = anim_by_name(rig, 'idle')
        sk = Skeleton(rig)
        solver = PhysicsSolver(sk, rig['physics'])
        calls = []
        pose_at(sk, anim, solver, 1.0, preroll=0.1, after_animation=lambda t, a: calls.append(t))
        self.assertAlmostEqual(calls[0], 0.9)
        self.assertEqual(calls[-1], 1.0)
        self.assertEqual(len(calls), 7)  # t0 + 6 steps of 1/60


if __name__ == '__main__':
    unittest.main(verbosity=2)
