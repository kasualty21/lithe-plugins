"""
Parity tests for the constraint / clip / attach modules of the Python runtime (ik, transform_constraint,
follow, paths, constraint_tracks, clip, attach) against Lithe's own TypeScript (constraints.reference.ts).

    python3 -m unittest plugins.renpy.tests.test_constraints     (from the lithe-plugins root)
    python3 plugins/renpy/tests/test_constraints.py
"""

import copy
import json
import math
import os
import random
import shutil
import subprocess
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
PLUGINS_ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
sys.path.insert(0, os.path.join(HERE, '..', 'runtime', 'game'))
sys.path.insert(0, HERE)
import fixtures  # noqa: E402

from lithe.skeleton import Skeleton  # noqa: E402
from lithe.animation import apply_animation  # noqa: E402
from lithe.ik import IkSolver, setup_bend  # noqa: E402
from lithe.transform_constraint import TransformSolver  # noqa: E402
from lithe.follow import FollowSolver, FOLLOW_MIX_PROPERTIES  # noqa: E402
from lithe.paths import PathSolver, sample_path  # noqa: E402
from lithe.clip import clip_polygon, clip_for_layer  # noqa: E402
from lithe.attach import point_world, hit_test, choose_tap_reaction, bounding_box_world  # noqa: E402
from lithe.constraint_tracks import sample_mix, sample_ik_flag, mix_in_range  # noqa: E402

LITHE = os.environ.get('LITHE_ROOT', '/home/user/lithe')
RIGS = {
    '2b': os.path.join(LITHE, 'public', 'projects', '2b_layers', 'rig.json'),
    'akane': os.path.join(LITHE, 'public', 'projects', 'akane', 'rig.json'),
    'sink': fixtures.sink_rig(),
}
TOL = 1e-4


def _extra_rig(sink):
    """The feature-rich rig plus constraints the sample rigs lack: bend / stretch / compress /
    uniform IK (one and two bones), translate + scale transforms, follows with every mix component
    (and a skipped local one), a 'length' path, more boxes and points."""
    r = copy.deepcopy(sink)
    r['ik'] = list(r.get('ik') or []) + [
        {'name': 'arm_r', 'bones': ['upperarm_r', 'forearm_r'], 'target': 'reveal', 'mix': 0.8, 'bend': -1,
         'stretch': True, 'uniform': True},
        {'name': 'arm_l', 'bones': ['upperarm_l'], 'target': 'eye_look_r', 'mix': 1, 'stretch': True,
         'compress': True, 'uniform': True},
        {'name': 'hand', 'bones': ['hand_r'], 'target': 'mouth_ctrl', 'mix': 0.6, 'compress': True},
    ]
    r['transforms'] = list(r.get('transforms') or []) + [
        {'name': 'tr_skirt', 'bone': 'skirt', 'target': 'head', 'rotate': 0.6, 'translate': 0.7, 'scale': 0.4},
    ]
    zero = {'rotation': 0, 'x': 0, 'y': 0, 'scaleX': 0, 'scaleY': 0, 'shearY': 0}
    r['follows'] = [
        {'name': 'f_all', 'bones': ['hair_b', 'brow_r'], 'target': 'cheek_ctrl',
         'offset': {'rotation': 10, 'x': 5, 'y': -3, 'scaleX': 0.1, 'scaleY': -0.05, 'shearY': 4},
         'mix': {'rotate': 0.5, 'x': 0.7, 'y': 0.3, 'scaleX': 0.4, 'scaleY': 0.6, 'shearY': 0.5}},
        {'name': 'f_root', 'bones': ['reveal'], 'target': 'hip', 'offset': dict(zero, x=20),
         'mix': {'rotate': 0.3, 'x': 1, 'y': 1, 'scaleX': 0, 'scaleY': 0, 'shearY': 0}},
        {'name': 'f_local', 'local': True, 'bones': ['brow_l'], 'target': 'face_turn', 'offset': zero,
         'mix': {'rotate': 1, 'x': 1, 'y': 1, 'scaleX': 1, 'scaleY': 1, 'shearY': 1}},
        {'name': 'f_eye', 'bones': ['eye_r'], 'target': 'eye_look_l', 'offset': dict(zero, rotation=-20),
         'mix': {'rotate': 1, 'x': 0.5, 'y': 0, 'scaleX': 0, 'scaleY': 0.2, 'shearY': 0.5}},
    ]
    r['paths'] = list(r.get('paths') or []) + [
        {'name': 'p2', 'points': [{'bone': 'chest', 'x': 0, 'y': 0}, {'bone': 'head', 'x': 100, 'y': 50},
                                  {'bone': 'head', 'x': 200, 'y': -30}, {'bone': 'upperarm_l', 'x': 100, 'y': 0}]},
    ]
    r['pathConstraints'] = list(r.get('pathConstraints') or []) + [
        {'name': 'pc2', 'path': 'p2', 'bones': ['hair_f'], 'position': 0.2, 'spacing': 'length', 'mix': 0.6},
    ]
    r['boundingBoxes'] = list(r.get('boundingBoxes') or []) + [
        {'name': 'hit_multi', 'points': [{'bone': 'chest', 'x': 0, 'y': -150}, {'bone': 'chest', 'x': 250, 'y': -120},
                                         {'bone': 'chest', 'x': 300, 'y': 100}, {'bone': 'hip', 'x': 0, 'y': 200},
                                         {'bone': 'hip', 'x': -50, 'y': -100}],
         'tap': {'anims': ['idle', 'bounce', 'look']}},
        {'name': 'hit_empty', 'points': [{'bone': 'hip', 'x': -200, 'y': -200}, {'bone': 'hip', 'x': 200, 'y': -200},
                                         {'bone': 'hip', 'x': 0, 'y': 200}], 'tap': {'anims': []}},
        {'name': 'hit_none', 'points': [{'bone': 'root', 'x': 0, 'y': 0}, {'bone': 'root', 'x': 5000, 'y': 0},
                                        {'bone': 'root', 'x': 0, 'y': 5000}]},
    ]
    r['points'] = list(r.get('points') or []) + [
        {'name': 'p_hair', 'bone': 'hair_f', 'x': 10, 'y': 5, 'rotation': 30},
        {'name': 'p_brow', 'bone': 'brow_l', 'x': -4, 'y': 2, 'rotation': -150},
    ]
    return r


def _scenario(rig, rig_path, seed):
    rng = random.Random(seed)
    names = [a['name'] for a in rig.get('animations') or []]
    anims = [n for n in ('idle', 'tilt', 'bounce', 'look', 'talk', 'gaze_life') if n in names][:3] or names[:2]
    bones = [b['name'] for b in rig['bones']]
    targets = set(c['target'] for c in rig.get('ik') or []) | set(c['target'] for c in rig.get('follows') or [])
    n_ik = len(rig.get('ik') or [])
    n_fo = len(rig.get('follows') or [])

    def perturb(strength, mirror=False):
        out = []
        for i, b in enumerate(bones):
            if i % 3 == 1:
                out.append([b, 'rotation', rng.uniform(-25, 25) * strength])
            if b in targets:
                out.append([b, 'x', rng.uniform(-120, 120) * strength])
                out.append([b, 'y', rng.uniform(-200, 200) * strength])
        if mirror:
            if 'chest' in bones:
                out.append(['chest', 'scaleX', -1])
            if 'hip' in bones:
                out.append(['hip', 'scaleY', -1])
        return out

    frames = [{'anim': None, 'time': 0}]
    for ai, a in enumerate(anims):
        for t in (0, 0.37, 1.1):
            frames.append({'anim': a, 'time': t, 'perturb': perturb(1.0 if t else 0.0)})
    # Far targets (stretch / out of reach), then mirrored parents.
    frames.append({'anim': anims[0] if anims else None, 'time': 0.5, 'perturb': perturb(4.0)})
    frames.append({'anim': anims[0] if anims else None, 'time': 0.8, 'perturb': perturb(1.0, mirror=True)})
    # IK mixes and flags, follow mixes on every component.
    ikm = []
    for k in range(n_ik):
        ikm.append([k, round(rng.uniform(0.1, 0.9), 3), -1 if k % 2 == 0 else 1, k % 2 == 0, k % 3 == 0])
    fom = [[k, c, round(rng.uniform(0, 1), 3)] for k in range(n_fo) for c in range(len(FOLLOW_MIX_PROPERTIES))]
    frames.append({'anim': anims[-1] if anims else None, 'time': 0.6, 'perturb': perturb(1.5), 'ik': ikm, 'follow': fom})
    frames.append({'anim': anims[0] if anims else None, 'time': 1.3, 'perturb': perturb(1.0, mirror=True),
                   'ik': [[k, None, None, None, None] for k in range(n_ik)][:1] + [[k, 0.5, None, True, None] for k in range(1, n_ik)]})
    frames.append({'anim': anims[0] if anims else None, 'time': 1.3, 'perturb': perturb(3.0), 'ik': [[k, 0, None, None, None] for k in range(n_ik)],
                   'follow': [[k, 0, 0] for k in range(n_fo)]})
    frames.append({'anim': anims[0] if anims else None, 'time': 1.9, 'perturb': perturb(1.0), 'reset': True})

    # Hit points: a grid over the canvas, plus the setup-pose box corners and edge midpoints.
    sk = Skeleton(rig)
    pts = []
    w = rig.get('width', 2000)
    h = rig.get('height', 2000)
    for gx in range(13):
        for gy in range(13):
            pts.append([w * gx / 12.0, h * gy / 12.0])
    for box in rig.get('boundingBoxes') or []:
        poly = bounding_box_world(sk, box)
        n = len(poly) // 2
        for i in range(n):
            j = (i + 1) % n
            pts.append([poly[i * 2], poly[i * 2 + 1]])
            pts.append([(poly[i * 2] + poly[j * 2]) / 2, (poly[i * 2 + 1] + poly[j * 2 + 1]) / 2])
            pts.append([(poly[i * 2] * 3 + poly[j * 2]) / 4 + 0.5, (poly[i * 2 + 1] * 3 + poly[j * 2 + 1]) / 4])

    box_names = [b['name'] for b in rig.get('boundingBoxes') or []]
    taps = []
    for hits in ([], box_names, list(reversed(box_names)), box_names[:1], ['nope'] + box_names[-1:]):
        for current, pending in ((None, None), ('idle', None), ('idle', 'look'), ('tilt', 'tilt'), ('bounce', None)):
            for r in (0.0, 0.5, 0.999999, 1.0):
                taps.append({'hits': hits, 'current': current, 'pending': pending, 'r': r})

    layers = [l['name'] for l in rig.get('layers') or []][:40] + ['no_such_layer']
    tracks = {
        'keys': [{'t': 0.2, 'v': 0.1}, {'t': 1, 'v': 0.9, 'curve': [0.3, 0, 0.6, 1]}, {'t': 1.5, 'v': 0.4, 'curve': 'stepped'},
                 {'t': 2, 'v': 1}],
        'flags': [{'t': 0, 'bend': -1}, {'t': 0.5, 'stretch': True}, {'t': 1, 'compress': True, 'bend': 1},
                  {'t': 1, 'stretch': False}, {'t': 1.8, 'bend': -1}],
        'times': [-1, 0, 0.1, 0.2, 0.5, 0.99, 1, 1.2, 1.5, 1.7, 1.8, 2, 3],
        'ranges': [['mix', -0.01], ['mix', 0], ['mix', 0.5], ['mix', 1], ['mix', 1.01], ['rotate', -10], ['x', 10.5],
                   ['shearY', -11], ['scaleX', 3]],
        'layers': layers,
    }
    return {'rig': rig_path, 'frames': frames, 'hitPoints': pts, 'taps': taps, 'tracks': tracks}


def run_python(rig, scenario):
    sk = Skeleton(rig)
    ik = IkSolver(sk, rig.get('ik') or [])
    tr = TransformSolver(sk, rig.get('transforms') or [])
    fo = FollowSolver(sk, rig.get('follows') or [])
    pa = PathSolver(sk, rig.get('paths') or [], rig.get('pathConstraints') or [])
    anims = dict((a['name'], a) for a in rig.get('animations') or [])
    snap = lambda: [list(m) for m in sk.world]  # noqa: E731
    frames = []
    for f in scenario['frames']:
        if f.get('reset'):
            ik.reset_mixes()
            fo.reset_mixes()
        for k, mix, bend, stretch, compress in f.get('ik') or []:
            ik.set_mix(k, mix, bend, stretch, compress)
        for k, comp, v in f.get('follow') or []:
            fo.set_mix(k, comp, v)
        if f.get('anim'):
            apply_animation(sk, anims[f['anim']], f['time'])
        else:
            sk.set_to_setup_pose()
            sk.update_world_transforms()
        for bone, prop, v in f.get('perturb') or []:
            p = sk.pose[sk.bone_index(bone)]
            if prop in ('scaleX', 'scaleY'):
                setattr(p, prop, getattr(p, prop) * v)
            else:
                setattr(p, prop, getattr(p, prop) + v)
        sk.update_world_transforms()
        out = {'posed': snap()}
        ik.solve()
        out['ik'] = snap()
        tr.solve()
        out['transform'] = snap()
        fo.solve()
        out['follow'] = snap()
        pa.solve()
        out['path'] = snap()
        out['pose'] = [[p.x, p.y, p.rotation, p.scaleX, p.scaleY, p.shearX, p.shearY] for p in sk.pose]
        out['clips'] = [clip_polygon(sk, c) for c in rig.get('clips') or []]
        out['boxes'] = [bounding_box_world(sk, b) for b in rig.get('boundingBoxes') or []]
        out['points'] = [point_world(sk, p) for p in rig.get('points') or []]
        out['samplePaths'] = [sample_path(sk, p, 7) for p in rig.get('paths') or []]
        out['hits'] = [hit_test(sk, rig.get('boundingBoxes') or [], x, y) for x, y in scenario['hitPoints']]
        frames.append(out)
    boxes = rig.get('boundingBoxes') or []
    taps = [choose_tap_reaction(boxes, t['hits'], t['current'], t['pending'], (lambda r=t['r']: r))
            for t in scenario['taps']]
    tk = scenario['tracks']
    tracks = {
        'mix': [[sample_mix(tk['keys'], t), sample_mix(tk['keys'], t, 0.25), sample_mix(None, t)] for t in tk['times']],
        'flags': [[sample_ik_flag(tk['flags'], t, p) for p in ('bend', 'stretch', 'compress')] for t in tk['times']],
        'inRange': [mix_in_range(p, v) for p, v in tk['ranges']],
        'clipForLayer': [(lambda c: c['name'] if c else None)(clip_for_layer(rig, l)) for l in tk['layers']],
    }
    return {'frames': frames, 'taps': taps, 'tracks': tracks}


def compare(a, b, path, errors, tol=TOL):
    if len(errors) > 20:
        return
    if isinstance(a, bool) or isinstance(b, bool) or a is None or b is None or isinstance(a, str) or isinstance(b, str):
        if a != b:
            errors.append('%s: %r != %r' % (path, a, b))
        return
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if not (abs(a - b) <= tol + 1e-9 * max(abs(a), abs(b))):
            errors.append('%s: %r != %r (diff %g)' % (path, a, b, abs(a - b)))
        return
    if isinstance(a, dict) and isinstance(b, dict):
        if set(a) != set(b):
            errors.append('%s: keys %s != %s' % (path, sorted(a), sorted(b)))
            return
        for k in a:
            compare(a[k], b[k], '%s.%s' % (path, k), errors, tol)
        return
    a = list(a)
    b = list(b)
    if len(a) != len(b):
        errors.append('%s: length %d != %d' % (path, len(a), len(b)))
        return
    for i in range(len(a)):
        compare(a[i], b[i], '%s[%d]' % (path, i), errors, tol)


def _tsx():
    local = os.path.join(PLUGINS_ROOT, 'node_modules', '.bin', 'tsx.cmd' if os.name == 'nt' else 'tsx')
    return [local] if os.path.exists(local) else ['npx.cmd' if os.name == 'nt' else 'npx', 'tsx']


class ConstraintParityTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp(prefix='lithe_constraints_')

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def _parity(self, name, rig, seed):
        rig_path = os.path.join(self.tmp, name + '.rig.json')
        with open(rig_path, 'w') as fh:
            json.dump(rig, fh)
        scenario = _scenario(rig, rig_path, seed)
        sc_path = os.path.join(self.tmp, name + '.scenario.json')
        with open(sc_path, 'w') as fh:
            json.dump(scenario, fh)
        proc = subprocess.run(_tsx() + [os.path.join(HERE, 'constraints.reference.ts'), sc_path],
                              cwd=PLUGINS_ROOT, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
        if proc.returncode != 0:
            self.fail('TS reference failed:\n' + proc.stderr)
        ref = json.loads(proc.stdout)
        got = run_python(json.loads(json.dumps(rig)), scenario)
        errors = []
        compare(got, ref, name, errors)
        self.assertEqual(errors, [], '\n'.join(errors[:20]))
        return ref, got

    def _check_constraints_did_work(self, ref, stages):
        moved = dict((s, False) for s in stages)
        prev = {'ik': 'posed', 'transform': 'ik', 'follow': 'transform', 'path': 'follow'}
        for f in ref['frames']:
            for s in stages:
                a = f[prev[s]]
                b = f[s]
                if any(abs(x - y) > 1e-3 for m, n in zip(a, b) for x, y in zip(m, n)):
                    moved[s] = True
        self.assertEqual(moved, dict((s, True) for s in stages))

    def _load(self, key):
        path = RIGS[key]
        if not os.path.exists(path):
            self.skipTest('missing rig ' + path)
        with open(path) as fh:
            return json.load(fh)

    def test_2b_layers(self):
        ref, _ = self._parity('2b', self._load('2b'), 1)
        self._check_constraints_did_work(ref, ['ik', 'transform', 'path'])

    def test_akane(self):
        ref, _ = self._parity('akane', self._load('akane'), 2)
        self._check_constraints_did_work(ref, ['ik', 'follow'])
        self.assertTrue(any(h for f in ref['frames'] for h in f['hits']))

    def test_sink(self):
        ref, _ = self._parity('sink', self._load('sink'), 3)
        self._check_constraints_did_work(ref, ['ik', 'transform', 'path'])

    def test_extra_features(self):
        ref, _ = self._parity('extra', _extra_rig(self._load('sink')), 4)
        self._check_constraints_did_work(ref, ['ik', 'transform', 'follow', 'path'])
        returns = set(t.get('returnTo') if t else 'none' for t in ref['taps'])
        self.assertTrue({None, 'none', 'idle', 'look'} <= returns, returns)
        self.assertTrue(any(len(h) >= 2 for f in ref['frames'] for h in f['hits']))


def _read(key):
    if not os.path.exists(RIGS[key]):
        return None
    with open(RIGS[key]) as fh:
        return json.load(fh)


class PythonOnlyTest(unittest.TestCase):
    def test_hit_test_non_finite(self):
        rig = _read('akane')
        if rig is None:
            self.skipTest('missing akane rig')
        sk = Skeleton(rig)
        self.assertEqual(hit_test(sk, rig['boundingBoxes'], float('nan'), 0), [])
        self.assertEqual(hit_test(sk, rig['boundingBoxes'], 0, float('inf')), [])

    def test_ik_reset_and_setup_bend(self):
        rig = _read('2b')
        if rig is None:
            self.skipTest('missing 2b rig')
        sk = Skeleton(rig)
        ik = IkSolver(sk, rig['ik'])
        ik.set_mix(0, 0.25, -1, True, True)
        ik.reset_mixes()
        self.assertEqual((ik._mix[0], ik._bend[0], ik._stretch[0], ik._compress[0]), (1, 1, False, False))
        self.assertIn(setup_bend(sk, sk.bone_index('thigh_r'), sk.bone_index('shin_r')), (1, -1))

    def test_errors(self):
        rig = _read('2b')
        if rig is None:
            self.skipTest('missing 2b rig')
        sk = Skeleton(rig)
        with self.assertRaises(ValueError):
            IkSolver(sk, [{'name': 'x', 'bones': ['thigh_r', 'foot_r'], 'target': 'root', 'mix': 1}])
        with self.assertRaises(ValueError):
            TransformSolver(sk, [{'name': 'x', 'bone': 'hip', 'target': 'head', 'rotate': 1, 'translate': 0, 'scale': 0}])
        with self.assertRaises(ValueError):
            PathSolver(sk, rig['paths'], [dict(rig['pathConstraints'][0], spacing='bad')])
        with self.assertRaises(ValueError):
            clip_polygon(sk, {'name': 'c', 'points': [{'bone': 'nope', 'x': 0, 'y': 0}]})


if __name__ == '__main__':
    unittest.main()
