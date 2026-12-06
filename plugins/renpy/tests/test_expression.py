"""
Expression stacking, layer state, deforms, warps, events and expression playback: the Python
port against Lithe's own TypeScript (tests/expression.reference.ts, run with npx tsx).

    python3 plugins/renpy/tests/test_expression.py        (from the lithe-plugins checkout)
"""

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
sys.path.insert(0, HERE)
import fixtures  # noqa: E402

from lithe.events import collect_events  # noqa: E402
from lithe.expression import AnimationLayer, ExpressionStack, masked_bones, parameter_time  # noqa: E402
from lithe.expression_playback import ExpressionPlayback, checked_fade, fade_weight  # noqa: E402
from lithe.layer_state import LayerState, layers_for_skin, sample_draw_order, sample_layer_state  # noqa: E402
from lithe.deform import sample_layer_deform  # noqa: E402
from lithe.skeleton import Skeleton, skin_mesh  # noqa: E402
from lithe.warp import WarpEvaluator, eval_warp_at_local, ordered_warps  # noqa: E402

TOL = 1e-4
LITHE = os.path.join(REPO, 'lithe')
SINK = fixtures.sink_rig()
AKANE = os.path.join(LITHE, 'public/projects/akane/rig.json')
TWO_B = os.path.join(LITHE, 'public/projects/2b_layers/rig.json')


def _load(path):
    with open(path) as f:
        return json.load(f)


def _anim(rig, name):
    for a in rig['animations']:
        if a['name'] == name:
            return a
    raise KeyError(name)


# ---------------------------------------------------------------- scenario

def _augment_sink(rig):
    """Extra follows, constraint tracks, deforms, draw order and warps to exercise every path."""
    rig['follows'] = [{'name': 'f_brow', 'bones': ['brow_l'], 'target': 'head',
                       'mix': {'rotate': 1, 'x': 0.5, 'y': 1, 'scaleX': 0, 'scaleY': 1, 'shearY': 0}}]
    happy = _anim(rig, 'happy')
    happy['constraintTracks'] = [
        {'constraint': 'f_brow', 'prop': 'rotate', 'keys': [{'t': 0, 'v': 0.2}, {'t': 0.5, 'v': 0.9}]},
        {'constraint': 'leg_r', 'prop': 'mix', 'keys': [{'t': 0, 'v': 0.3}], 'flags': [{'t': 0, 'bend': -1}]},
    ]
    tilt = _anim(rig, 'tilt')
    tilt['constraintTracks'] = [
        {'constraint': 'f_brow', 'prop': 'x', 'keys': [{'t': 0.5, 'v': 0}, {'t': 2, 'v': 2, 'curve': [0.3, 0, 0.7, 1]}]},
        {'constraint': 'leg_l', 'prop': 'mix', 'keys': [{'t': 1, 'v': 0.5}],
         'flags': [{'t': 0, 'stretch': True}, {'t': 1.5, 'compress': True, 'bend': 1}]},
    ]
    emb = _anim(rig, 'embarrassed')
    emb['deforms'] = [{'layer': 'blush', 'keys': [
        {'t': 0, 'offsets': [0, 0, 1, 2, -3, 4, 5, -6]},
        {'t': 0.6, 'offsets': [2, -1, 3, 3, 0, 1, -2, 8], 'curve': [0.25, 0.1, 0.25, 1]}]}]
    emb['drawOrder'] = [{'t': 0.2, 'order': list(reversed([l['name'] for l in rig['layers']]))}]
    idle = _anim(rig, 'idle')
    idle['deforms'].append({'layer': 'blush', 'keys': [
        {'t': 0, 'offsets': [1, 1, 1, 1, 1, 1, 1, 1]}, {'t': 2, 'offsets': [-1, 0, 2, 0, 0, 3, 1, 1]},
        {'t': 4, 'offsets': [1, 1, 1, 1, 1, 1, 1, 1]}]})
    surprised = _anim(rig, 'surprised')
    surprised['deforms'] = [{'layer': 'blush', 'keys': [{'t': 0, 'offsets': [9, 9]}]}]  # wrong length
    smile = _anim(rig, 'smile')
    mouths = [l['name'] for l in rig['layers'] if l['name'].startswith('mouth')]
    order = [l['name'] for l in rig['layers']]
    idx = [i for i, n in enumerate(order) if n in mouths]
    perm = list(order)
    for i, j in zip(idx, reversed(idx)):
        perm[i] = order[j]
    smile['drawOrder'] = [{'t': 0.1, 'order': perm}]
    rig['animations'].append({
        'name': 'warpy', 'duration': 1, 'loop': False,
        'mask': {'bones': ['head'], 'layers': ['face', 'blush', 'nose', 'mouth']},
        'tracks': [{'bone': 'head', 'prop': 'rotation', 'keys': [{'t': 0, 'v': 0}, {'t': 1, 'v': 6}]},
                   {'bone': 'head', 'prop': 'scaleX', 'keys': [{'t': 0, 'v': 1}, {'t': 1, 'v': 1.1}]}],
        'warps': {'face_warp': {'keys': [
            {'time': 0, 'deltas': [3, -2, 0, 4, -5, 1, 2, 2, 8, -3, 0, 0, -4, 6, 1, 1, 0, -7]},
            {'time': 1, 'deltas': [-3, 2, 5, 0, 1, 1, -2, 6, 0, 3, 4, -4, 2, 2, 0, 0, 7, 1]}]}},
    })
    rig['animations'].append({
        'name': 'shout', 'duration': 0.8, 'loop': True,
        'mask': {'bones': ['mouth_ctrl'], 'layers': ['mouth', 'mouth_open_wide']},
        'tracks': [{'bone': 'mouth_ctrl', 'prop': 'y', 'keys': [{'t': 0, 'v': 0}, {'t': 0.4, 'v': 5}, {'t': 0.8, 'v': 0}]}],
        'layerTracks': [{'layer': 'mouth_open_wide', 'visible': [{'t': 0, 'v': True}, {'t': 0.6, 'v': False}]}],
        'events': [{'t': 0, 'event': 'say', 'string': 'shout'}, {'t': 0.4, 'event': 'step', 'int': 9, 'volume': 0.2}],
    })


def _augment_akane(rig, head_world):
    hx, hy = head_world
    rig['warps'] = [
        {'name': 'w_world', 'layers': ['face', 'nose'], 'x': hx - 200, 'y': hy - 260, 'width': 400, 'height': 300,
         'cols': 4, 'rows': 3, 'order': 2},
        {'name': 'w_head', 'parent': 'head', 'layers': ['face', 'mouth'], 'x': hx - 120, 'y': hy - 200,
         'width': 240, 'height': 200, 'cols': 2, 'rows': 2, 'order': 1, 'falloff': 40},
    ]
    idle = _anim(rig, 'idle')
    idle['warps'] = {
        'w_world': {'keys': [{'time': 0, 'deltas': [0] * 24},
                             {'time': 2.7, 'deltas': [(i % 5) - 2 for i in range(24)], 'curve': [0.4, 0, 0.6, 1]},
                             {'time': 5.4, 'deltas': [0] * 24}]},
        'w_head': {'keys': [{'time': 0, 'deltas': [1, 2, 3, 4, 5, 6, 7, 8]}, {'time': 5.4, 'deltas': [-4, 0, 0, 4, 2, -2, 6, 6]}]},
    }
    idle['constraintTracks'] = [
        {'constraint': 'follow_body_re', 'prop': 'x', 'keys': [{'t': 0, 'v': -1}, {'t': 2.7, 'v': 0.5}, {'t': 5.4, 'v': -1}]}]
    greeting = _anim(rig, 'greeting')
    greeting['constraintTracks'] = [
        {'constraint': 'follow_face_re', 'prop': 'rotate', 'keys': [{'t': 0.2, 'v': 0.4}, {'t': 1.5, 'v': -0.6}]},
        {'constraint': 'leg_l', 'prop': 'mix', 'keys': [{'t': 0, 'v': 0.7}, {'t': 1.8, 'v': 0.1}],
         'flags': [{'t': 0.5, 'bend': -1, 'stretch': True}]},
    ]
    smile = _anim(rig, 'smile')
    smile['warps'] = {'w_head': {'keys': [{'time': 0, 'deltas': [0, 0, 0, 0, 0, 0, 0, 0]},
                                          {'time': 0.5, 'deltas': [5, -5, 5, 5, -5, 5, 0, 9]}]}}
    smile['mask']['layers'] = ['face', 'mouth']


def build_scenario(tmp):
    sink = _load(SINK)
    _augment_sink(sink)
    akane = _load(AKANE)
    sk = Skeleton(akane)
    hw = sk.world[sk.find_bone_index('head')]
    _augment_akane(akane, (hw[4], hw[5]))
    sink_path = os.path.join(tmp, 'sink.json')
    akane_path = os.path.join(tmp, 'akane.json')
    for path, data in ((sink_path, sink), (akane_path, akane)):
        with open(path, 'w') as f:
            json.dump(data, f)

    sw = sink['warps'][0]
    sink_mesh = {'box': [sw['x'] - 30, sw['y'] - 30, sw['width'] + 60, sw['height'] + 60, 7], 'bones': ['head', 'chest']}
    ak_mesh = {'box': [hw[4] - 230, hw[5] - 290, 460, 360, 8], 'bones': ['head', 'chest']}
    times = [0, 0.13, 0.5, 1.07, 2.6, 3.99, 5.3]
    cases = [
        # Sink: base only (parameters at default), masked add layers with weights, held vs running.
        {'rig': sink_path, 'base': 'idle', 'times': times, 'warpMesh': sink_mesh},
        {'rig': sink_path, 'base': 'idle', 'times': times, 'warpMesh': sink_mesh,
         'layers': [{'anim': 'smile', 'weight': 0.7, 'time': 0.3},
                    {'anim': 'embarrassed', 'weight': 0.4, 'clockOffset': -0.2},
                    {'anim': 'blink', 'weight': 1, 'clockOffset': 1.5},
                    {'anim': 'warpy', 'weight': 0.6, 'clockOffset': 0.1}],
         'params': {'eye_x': 0.4, 'mouth_open': 0.8, 'eye_open_l': 1.0000001}},
        # Replace mode, weights above 1 and at the 0.5 step.
        {'rig': sink_path, 'base': 'look', 'times': times, 'warpMesh': sink_mesh,
         'layers': [{'anim': 'happy', 'weight': 1.5, 'mode': 'replace', 'clockOffset': 0},
                    {'anim': 'surprised', 'weight': 0.5, 'mode': 'replace', 'time': 0.2},
                    {'anim': 'embarrassed', 'weight': 0.8, 'mode': 'replace', 'time': 0.45},
                    {'anim': 'warpy', 'weight': 0.3, 'mode': 'replace', 'time': 0.7},
                    {'anim': 'shout', 'weight': 0.49, 'clockOffset': 0.3},
                    {'anim': 'talk', 'weight': 0}],
         'params': {'mouth_smile': -0.6, 'eye_open_r': 0.2}},
        # Outgoing crossfade, sampled.
        {'rig': sink_path, 'base': 'tilt', 'times': times, 'warpMesh': sink_mesh,
         'outgoing': {'anim': 'idle', 'weight': 0.65, 'clockOffset': 0.8},
         'layers': [{'anim': 'embarrassed', 'weight': 1, 'time': 0.3}, {'anim': 'happy', 'weight': 0.9}]},
        # Outgoing crossfade from a pre-blended pose, held time, no parameters.
        {'rig': sink_path, 'base': 'bounce', 'times': times, 'warpMesh': sink_mesh, 'includeParameters': False,
         'outgoing': {'anim': 'idle', 'weight': 0.3, 'time': 1.7},
         'outgoingPose': {'base': 'tilt', 'time': 1.3}},
        {'rig': sink_path, 'base': 'tilt', 'times': times, 'warpMesh': sink_mesh,
         'outgoing': {'anim': 'warpy', 'weight': 1, 'time': 0.5}},
        {'rig': sink_path, 'base': None, 'times': times, 'warpMesh': sink_mesh,
         'layers': [{'anim': 'embarrassed', 'weight': 0.9, 'clockOffset': 0}, {'anim': 'smile', 'weight': 0.6}]},
        # 2b_layers as shipped.
        {'rig': TWO_B, 'base': 'idle', 'times': times,
         'layers': [{'anim': 'talk', 'weight': 1, 'clockOffset': 0.25}, {'anim': 'sad', 'weight': 0.5, 'mode': 'replace'}],
         'params': {'eye_y': -0.7, 'brow_l': 1}},
        {'rig': TWO_B, 'base': 'appear', 'times': times, 'outgoing': {'anim': 'idle', 'weight': 0.5, 'clockOffset': 2}},
        # Akane: follows, IK flags, world and bone-parented warps with order.
        {'rig': akane_path, 'base': 'idle', 'times': times, 'warpMesh': ak_mesh,
         'layers': [{'anim': 'smile', 'weight': 0.8, 'clockOffset': 0}, {'anim': 'blink', 'weight': 1, 'clockOffset': 0.4},
                    {'anim': 'happy', 'weight': 0.55, 'mode': 'replace'}],
         'params': {'mouth_open': 0.5, 'eye_x': -1}},
        {'rig': akane_path, 'base': 'greeting', 'times': times, 'warpMesh': ak_mesh,
         'outgoing': {'anim': 'idle', 'weight': 0.7, 'clockOffset': 1.1}},
        {'rig': akane_path, 'base': 'action', 'times': times, 'warpMesh': ak_mesh,
         'outgoing': {'anim': 'greeting', 'weight': 0.4, 'time': 0.9},
         'layers': [{'anim': 'talk', 'weight': 1}]},
    ]
    events = []
    for anim, loop, calls in (
            ('idle', None, [(0, 0.6), (0, 0.5), (0.5, 2), (3.5, 4.6), (3.9, 12.1), (3.99, 0.2), (8.2, 8.6), (2, 2), (1, 0.4)]),
            ('tilt', None, [(0, 3), (2.5, 3.5), (2.95, 4), (3, 5), (1, 0.5), (0, 2.9)]),
            ('shout', None, [(0, 0.4), (0.39, 0.81), (0.7, 2.5), (0, 0)]),
            ('shout', False, [(0, 1), (0.1, 0.4)]),
            ('talk', True, [(0, 1.3), (1.1, 0.35)])):
        for a, b in calls:
            e = {'rig': sink_path, 'anim': anim, 'from': a, 'to': b}
            if loop is not None:
                e['loop'] = loop
            events.append(e)
    events.append({'rig': sink_path, 'anim': 'idle', 'from': 0, 'to': 1, 'defs': 'none'})
    events.append({'rig': sink_path, 'anim': 'idle', 'from': 0, 'to': 1, 'override': {'duration': 0}})
    playback = [{'rig': sink_path, 'steps': [
        ['set', 'mouth', 'shout', {'weight': 0.8}],
        ['advance', 0.25],
        ['set', 1, 'talk', {'fade': 0.5, 'mode': 'replace'}],
        ['advance', 0.3],
        ['set', 'mouth', 'shout', {'weight': 0.3, 'fade': 0.2}],
        ['advance', 0.1],
        ['set', 'mouth', 'shout', {'weight': 0.5, 'loop': False}],
        ['advance', 0.5],
        ['set', 'mouth', 'smile', {'fade': 0.4}],
        ['advance', 0.1],
        ['set', 'mouth', 'happy', {'fade': 0.4}],
        ['advance', 0.15],
        ['set', '@sym', 'blink', {'loop': True}],
        ['set', 'x', 'smile', {'weight': 2}],
        ['set', 'x', 'smile', {'fade': -1}],
        ['set', 'x', 'smile', {'mode': 'multiply'}],
        ['advance', 0.2],
        ['clear', 1, {'fade': 0.3}],
        ['advance', 0.1],
        ['clear', 1, {'fade': 5}],
        ['advance', 0.15],
        ['seek', 0.39],
        ['advance', 0.02],
        ['set', 'mouth', 'shout', {}],
        ['advance', 1.7],
        ['clear', 'mouth', {'fade': 0.1}],
        ['advance', 0.05],
        ['advance', 0],
        ['advance', 0.1],
        ['clear', '@sym', {}],
        ['clear', 'nothing', {'fade': 1}],
        ['advance', 0.3],
        ['clear', 1, {}],
        ['advance', 0.1],
    ]}]
    misc = {
        'warps': [
            {'name': 'a', 'layers': [], 'x': 0, 'y': 0, 'width': 100, 'height': 50, 'cols': 3, 'rows': 2},
            {'name': 'b', 'layers': [], 'x': 10, 'y': -5, 'width': 80, 'height': 60, 'cols': 2, 'rows': 3, 'order': 3, 'falloff': 25},
            {'name': 'c', 'layers': [], 'x': 0, 'y': 0, 'width': 0, 'height': 50, 'cols': 2, 'rows': 2, 'order': 1},
            {'name': 'd', 'layers': [], 'x': 0, 'y': 0, 'width': 10, 'height': 10, 'cols': 2, 'rows': 2, 'order': 3},
            {'name': 'e', 'layers': [], 'x': 0, 'y': 0, 'width': 10, 'height': 10, 'cols': 2, 'rows': 2, 'order': -2.5},
        ],
        'local': [
            [0, [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, 0, 9], 30, 20],
            [0, [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, 0, 9], -10, 70],
            [1, [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, 0, 9], 0, 0],
            [1, [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, 0, 9], 100, 80],
            [1, [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, 0, 9], 120, 80],
            [1, [1, 2, 3, 4, 5, 6, -1, -2, -3, -4, 0, 9], 50, 25],
            [2, [1, 2, 3, 4, 5, 6, 7, 8], 1, 1],
        ],
        'skins': [[sink_path, None, False], [sink_path, 'crimson', False], [sink_path, 'unmasked', False],
                  [sink_path, 'unmasked', True]],
    }
    return {'cases': cases, 'events': events, 'playback': playback, 'misc': misc}


# ---------------------------------------------------------------- Python side

def _layer_of(rig, spec):
    return AnimationLayer(_anim(rig, spec['anim']), weight=spec['weight'], time=spec.get('time'),
                          clock_offset=spec.get('clockOffset'), mode=spec.get('mode'))


def _warp_mesh(skeleton, spec):
    x, y, w, h, n = spec['box']
    b0 = skeleton.find_bone_index(spec['bones'][0])
    b1 = skeleton.find_bone_index(spec['bones'][1])
    vertices = []
    weights = []
    k = 0
    for j in range(n):
        for i in range(n):
            vertices.extend([x + (w * i) / (n - 1), y + (h * j) / (n - 1)])
            weights.append([b0, 1] if k % 2 == 0 else [b0, 0.6, b1, 0.4])
            k += 1
    return {'vertices': vertices, 'uvs': [], 'triangles': [], 'weights': weights}


def run_case(rig, c):
    skeleton = Skeleton(rig)
    kw = {}
    if c.get('layers'):
        kw['layers'] = [_layer_of(rig, l) for l in c['layers']]
    if c.get('params'):
        kw['params'] = c['params']
    if c.get('outgoing'):
        kw['outgoing'] = _layer_of(rig, c['outgoing'])
    if c.get('includeParameters') is not None:
        kw['include_parameters'] = c['includeParameters']
    if c.get('outgoingPose'):
        op = c['outgoingPose']
        pre = ExpressionStack(rig, _anim(rig, op['base']), include_parameters=False)
        poses = [p.copy() for p in skeleton.pose]
        pre.sample_bone_pose(skeleton, op['time'], poses)
        kw['outgoing_pose'] = poses
    base = _anim(rig, c['base']) if c.get('base') is not None else None
    stack = ExpressionStack(rig)
    stack.configure(base, **kw)
    evaluator = WarpEvaluator(rig)
    mesh = _warp_mesh(skeleton, c['warpMesh']) if c.get('warpMesh') else None
    deform_lens = {}
    for a in rig['animations']:
        for d in a.get('deforms') or []:
            if d['layer'] not in deform_lens and d['keys']:
                deform_lens[d['layer']] = len(d['keys'][0]['offsets'])
    warp_layer_names = [n for w in (rig.get('warps') or []) for n in w['layers']]
    frames = []
    for t in c['times']:
        stack.apply_bones(skeleton, t)
        constraints = {}
        for name, s in stack.constraint_samples(t).items():
            constraints[name] = {'mixes': dict(s.mixes), 'flags': dict(s.flags)}
        state = LayerState(True, [0.0, 0.0, 0.0, 0.0])
        layers = []
        for l in rig['layers']:
            vis = l.get('visible')
            stack.layer_state(l['name'], t, True if vis is None else vis, l.get('color'), state)
            layers.append([state.visible] + list(state.color))
        deforms = {}
        for name, length in deform_lens.items():
            out = [7.0] * length
            deforms[name] = list(out) if stack.deform(name, t, out) else None
            assert len(out) == length
        warps = {}
        for w in rig.get('warps') or []:
            out = [7.0] * (w['cols'] * w['rows'] * 2)
            warps[w['name']] = list(out) if stack.warp(w['name'], t, out) else None
        warp_positions = None
        warp_positions_plain = None
        if mesh is not None:
            positions = [0.0] * len(mesh['vertices'])
            evaluator.sample_frame(base, t, stack)
            warp_positions = []
            for name in warp_layer_names:
                skin_mesh(mesh, skeleton, positions)
                evaluator.apply_layer(name, skeleton, positions)
                warp_positions.append(list(positions))
            evaluator.sample_frame(base, t)
            warp_positions_plain = []
            for name in warp_layer_names:
                skin_mesh(mesh, skeleton, positions)
                evaluator.apply_layer(name, skeleton, positions)
                warp_positions_plain.append(list(positions))
        order = stack.draw_order(t)
        frames.append({
            'pose': [[p.x, p.y, p.rotation, p.scaleX, p.scaleY, p.shearX, p.shearY] for p in skeleton.pose],
            'world': [list(m) for m in skeleton.world],
            'constraints': constraints,
            'layers': layers,
            'deforms': deforms,
            'warps': warps,
            'drawOrder': list(order) if order is not None else None,
            'warpPositions': warp_positions,
            'warpPositionsPlain': warp_positions_plain,
        })
    return frames


_SYM = object()


def run_playback(rig, steps):
    pb = ExpressionPlayback()
    log = []
    clock = 0

    def row(l):
        return [l.animation['name'], bool(l.animation.get('loop')), l.weight, l.mode, l.time, l.clock_offset]

    def slot_of(s):
        return _SYM if s == '@sym' else s

    for step in steps:
        call, args = step[0], step[1:]
        entry = {'call': call}
        if call == 'set':
            opts = args[2] if len(args) > 2 else {}
            try:
                pb.set(slot_of(args[0]), _anim(rig, args[1]), weight=opts.get('weight'), loop=opts.get('loop'),
                       fade=opts.get('fade'), mode=opts.get('mode'))
            except ValueError:
                entry['error'] = True
        elif call == 'clear':
            opts = args[1] if len(args) > 1 else {}
            pb.clear(slot_of(args[0]), fade=opts.get('fade'))
        elif call == 'seek':
            pb.seek(args[0])
            clock = args[0]
        elif call == 'advance':
            out = []
            pb.advance(args[0], rig.get('events') or [], out)
            clock += args[0]
            entry['events'] = out
        entry['layers'] = [row(l) for l in pb.layers]
        pose = pb.pose_layers(clock)
        entry['pose'] = [row(l) for l in pose] if pose is not None else None
        log.append(entry)
    return log


def run_python(scenario):
    rigs = {}

    def rig(path):
        if path not in rigs:
            rigs[path] = _load(path)
        return rigs[path]

    result = {'cases': [run_case(rig(c['rig']), c) for c in scenario['cases']]}
    events = []
    for e in scenario['events']:
        r = rig(e['rig'])
        a = _anim(r, e['anim'])
        if e.get('override'):
            a = dict(a)
            a.update(e['override'])
        loop = e.get('loop')
        if loop is None:
            loop = a.get('loop')
        defs = None if e.get('defs') == 'none' else (r.get('events') or [])
        events.append(collect_events(a, e['from'], e['to'], loop, defs))
    result['events'] = events
    result['playback'] = [run_playback(rig(p['rig']), p['steps']) for p in scenario['playback']]
    misc = scenario['misc']
    result['orderedWarps'] = [w['name'] for w in ordered_warps(misc['warps'])]
    result['evalWarpAtLocal'] = [eval_warp_at_local(misc['warps'][l[0]], l[1], l[2], l[3]) for l in misc['local']]
    result['layersForSkin'] = [
        [[e['data']['name'], e['data'].get('image'), e['baseVisible'], 'visible' in e['data']]
         for e in layers_for_skin(rig(s[0]), s[1], s[2])] for s in misc['skins']]
    return result


# ---------------------------------------------------------------- comparison

def compare(a, b, path, errors, tol=TOL):
    if len(errors) > 30:
        return
    if isinstance(a, bool) or isinstance(b, bool):
        if a is not b:
            errors.append('%s: python %r != ts %r' % (path, a, b))
        return
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        if not (abs(a - b) <= tol * max(1.0, abs(b))):
            errors.append('%s: python %r != ts %r' % (path, a, b))
        return
    if isinstance(a, dict) and isinstance(b, dict):
        if list(a.keys()) != list(b.keys()):
            errors.append('%s: keys python %r != ts %r' % (path, list(a.keys()), list(b.keys())))
            return
        for k in a:
            compare(a[k], b[k], '%s.%s' % (path, k), errors, tol)
        return
    if isinstance(a, list) and isinstance(b, list):
        if len(a) != len(b):
            errors.append('%s: length python %d != ts %d' % (path, len(a), len(b)))
            return
        for i, (x, y) in enumerate(zip(a, b)):
            compare(x, y, '%s[%d]' % (path, i), errors, tol)
        return
    if a != b:
        errors.append('%s: python %r != ts %r' % (path, a, b))


_CACHE = {}


def reference_and_python():
    if 'r' not in _CACHE:
        tmp = tempfile.mkdtemp(prefix='lithe-expr-')
        try:
            scenario = build_scenario(tmp)
            scen_path = os.path.join(tmp, 'scenario.json')
            with open(scen_path, 'w') as f:
                json.dump(scenario, f)
            proc = subprocess.run(['npx.cmd' if os.name == 'nt' else 'npx', 'tsx', os.path.join(HERE, 'expression.reference.ts'), scen_path],
                                  cwd=REPO, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True)
            if proc.returncode != 0:
                raise RuntimeError('reference driver failed:\n' + proc.stderr)
            ts = json.loads(proc.stdout)
            py = json.loads(json.dumps(run_python(scenario)))
        finally:
            shutil.rmtree(tmp, ignore_errors=True)
        _CACHE['r'] = (py, ts)
    return _CACHE['r']


class ParityTest(unittest.TestCase):
    def _check(self, key):
        py, ts = reference_and_python()
        errors = []
        compare(py[key], ts[key], key, errors)
        self.assertEqual(errors, [], '\n'.join(errors[:30]))

    def test_expression_stack(self):
        self._check('cases')

    def test_events(self):
        self._check('events')
        py, _ = reference_and_python()
        self.assertTrue(any(py['events']), 'scenario fires no events')

    def test_playback(self):
        self._check('playback')

    def test_warp_helpers(self):
        self._check('orderedWarps')
        self._check('evalWarpAtLocal')

    def test_layers_for_skin(self):
        self._check('layersForSkin')

    def test_scenario_exercises_paths(self):
        py, _ = reference_and_python()
        frames = [f for case in py['cases'] for f in case]
        self.assertTrue(any(f['constraints'] for f in frames))
        self.assertTrue(any(v is not None for f in frames for v in f['deforms'].values()))
        self.assertTrue(any(v is not None for f in frames for v in f['warps'].values()))
        self.assertTrue(any(f['drawOrder'] is not None for f in frames))
        self.assertTrue(any(f['warpPositions'] and f['warpPositions'] != f['warpPositionsPlain'] for f in frames))


class UnitTest(unittest.TestCase):
    def test_checked_fade(self):
        self.assertEqual(checked_fade(), 0)
        self.assertEqual(checked_fade(None), 0)
        self.assertEqual(checked_fade(0.5), 0.5)
        for bad in (-1, float('inf'), float('nan'), 'x'):
            with self.assertRaises(ValueError):
                checked_fade(bad)

    def test_fade_weight(self):
        self.assertEqual(fade_weight(0, 1, 0, 1), 0)
        self.assertEqual(fade_weight(0, 1, 2, 1), 1)
        self.assertAlmostEqual(fade_weight(0.2, 1, 0.5, 1), 0.6)
        self.assertEqual(fade_weight(0.2, 1, 0, 0), 1)

    def test_parameter_time_and_mask(self):
        self.assertEqual(parameter_time(-1, 1, 0, 2), 1)
        self.assertEqual(parameter_time(-1, 1, 5, 2), 2)
        rig = _load(TWO_B)
        bones = masked_bones(rig['bones'], {'bones': ['head']})
        self.assertIn('head', bones)
        self.assertIn('eyelid_l', bones)
        self.assertEqual(masked_bones(rig['bones'], {}), set())

    def test_sample_helpers(self):
        rig = _load(SINK)
        idle = _anim(rig, 'idle')
        st = sample_layer_state(idle, 'neck', 2.7, True, None, LayerState())
        self.assertFalse(st.visible)
        st = sample_layer_state(idle, 'topwear', 2, True, None, LayerState())
        self.assertEqual(st.color, [0.8, 0.9, 1, 0.7])
        self.assertIsNone(sample_draw_order(idle, 0.5))
        self.assertIsNotNone(sample_draw_order(idle, 1.5))
        out = [5.0] * 3
        self.assertFalse(sample_layer_deform(idle, 'nope', 0, out))
        self.assertEqual(out, [5.0] * 3)

    def test_untagged_sentinel_slot(self):
        rig = _load(SINK)
        _augment_sink(rig)
        pb = ExpressionPlayback()
        sentinel = object()
        pb.set(sentinel, _anim(rig, 'shout'))
        pb.set(0, _anim(rig, 'shout'))
        out = []
        pb.advance(0.5, rig['events'], out)
        self.assertEqual(len(out), 4)
        self.assertNotIn('slot', out[0])
        self.assertEqual(out[2]['slot'], 0)


if __name__ == '__main__':
    unittest.main()
