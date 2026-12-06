"""
Compare the Python runtime with Lithe's own (TypeScript) L2DCharacter.

    python3 plugins/renpy/tests/parity.py <character.l2db|.l2d.json> <scenario.json> <reference.json> [--tol 0.01]

reference.json is what tests/reference.ts writes for the same character and scenario. Prints the
first differences and exits 1 when any value is further apart than --tol (pixels for positions;
the same number for tints and world matrices, which are much smaller values).
"""

import json
import math
import os
import sys
import time

HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, os.path.join(HERE, '..', 'runtime', 'game'))

from lithe.binary import load_runtime  # noqa: E402
from lithe.character import L2DCharacter  # noqa: E402


def run_scenario(data, scenario):
    c = L2DCharacter(data, random=lambda: 0.0, **{_snake(k): v for k, v in (scenario.get('options') or {}).items()})
    frames = []
    log = []
    c.on_complete = lambda name: log.append(['complete', name])
    c.on_tap = lambda box, anim: log.append(['tap', box, anim])
    started = time.time()
    updates = 0
    for step in scenario['steps']:
        call, args = step[0], step[1:]
        if call == 'update':
            f = c.update(args[0])
            updates += 1
            frames.append({
                'animation': c.animation,
                'time': c.time,
                'playing': c.playing,
                'items': [_item(i) for i in f.items],
                'events': [dict(e) for e in f.events],
                'world': [list(m) for m in c.skeleton.world],
                'log': log[:],
            })
            del log[:]
        elif call == 'autoBlink':
            c.auto_blink = args[0]
        elif call == 'play':
            c.play(args[0], **_opts(args[1] if len(args) > 1 else None))
        elif call == 'setLayer':
            c.set_layer(args[0], args[1], **_opts(args[2] if len(args) > 2 else None))
        elif call == 'clearLayer':
            c.clear_layer(args[0], **_opts(args[1] if len(args) > 1 else None))
        elif call == 'setParam':
            c.set_param(args[0], args[1])
        elif call == 'seek':
            c.seek(args[0])
        elif call == 'setSkin':
            c.set_skin(args[0])
        elif call == 'tap':
            r = c.tap(args[0], args[1])
            log.append(['tapResult', r])
        elif call == 'pause':
            c.pause()
        elif call == 'resume':
            c.resume()
        else:
            raise ValueError('unknown scenario call "%s"' % call)
    elapsed = time.time() - started
    return {'frames': frames, 'animations': c.animations, 'expressions': c.expressions, 'skins': c.skins,
            'parameters': c.parameters, 'seconds_per_update': elapsed / max(1, updates)}


def _snake(name):
    out = ''.join('_' + ch.lower() if ch.isupper() else ch for ch in name)
    return 'start' if out == 'from' else out


def _opts(options):
    return {_snake(k): v for k, v in (options or {}).items()}


def _item(i):
    out = {'name': i.name, 'positions': list(i.positions), 'tint': list(i.tint), 'blend': i.blend}
    if i.clip is not None:
        out['clip'] = {'polygon': list(i.clip.polygon), 'invert': i.clip.invert}
    return out


class Diff(object):
    def __init__(self, tol, limit=25):
        self.tol = tol
        self.limit = limit
        self.problems = []
        self.worst = 0.0

    def add(self, where, msg):
        self.problems.append('%s: %s' % (where, msg))

    def number(self, where, a, b):
        if isinstance(a, bool) or isinstance(b, bool) or a is None or b is None:
            if a != b:
                self.add(where, '%r != %r' % (a, b))
            return
        d = abs(a - b)
        if math.isnan(d):
            self.add(where, '%r != %r' % (a, b))
            return
        self.worst = max(self.worst, d)
        if d > self.tol:
            self.add(where, 'expected %r, got %r (off by %.5g)' % (b, a, d))

    def numbers(self, where, a, b):
        if len(a) != len(b):
            self.add(where, 'length %d != %d' % (len(a), len(b)))
            return
        for k, (x, y) in enumerate(zip(a, b)):
            before = len(self.problems)
            self.number('%s[%d]' % (where, k), x, y)
            if len(self.problems) > before:
                return


def compare(py, ref, tol):
    d = Diff(tol)
    for key in ('animations', 'expressions', 'skins'):
        if py[key] != ref[key]:
            d.add(key, '%r != %r' % (py[key], ref[key]))
    if len(py['frames']) != len(ref['frames']):
        d.add('frames', 'count %d != %d' % (len(py['frames']), len(ref['frames'])))
    for n, (a, b) in enumerate(zip(py['frames'], ref['frames'])):
        w = 'frame %d' % n
        if a['animation'] != b['animation'] or a['playing'] != b['playing']:
            d.add(w, 'animation/playing %r/%r != %r/%r' % (a['animation'], a['playing'], b['animation'], b['playing']))
        d.number(w + ' time', a['time'], b['time'])
        names_a = [i['name'] for i in a['items']]
        names_b = [i['name'] for i in b['items']]
        if names_a != names_b:
            d.add(w + ' items', 'drawn %r, expected %r' % (names_a, names_b))
        for ia, ib in zip(a['items'], b['items']):
            iw = '%s %s' % (w, ib['name'])
            if ia['blend'] != ib['blend']:
                d.add(iw, 'blend %s != %s' % (ia['blend'], ib['blend']))
            d.numbers(iw + ' tint', ia['tint'], ib['tint'])
            d.numbers(iw + ' positions', ia['positions'], ib['positions'])
            if ('clip' in ia) != ('clip' in ib):
                d.add(iw, 'clip presence differs')
            elif 'clip' in ib:
                if ia['clip']['invert'] != ib['clip']['invert']:
                    d.add(iw, 'clip invert differs')
                d.numbers(iw + ' clip', ia['clip']['polygon'], ib['clip']['polygon'])
        ev_a = [(e['name'], e.get('animation'), e.get('slot')) for e in a['events']]
        ev_b = [(e['name'], e.get('animation'), e.get('slot')) for e in b['events']]
        if ev_a != ev_b:
            d.add(w + ' events', '%r != %r' % (ev_a, ev_b))
        for ea, eb in zip(a['events'], b['events']):
            for k in ('int', 'float', 'volume', 'balance', 'time'):
                d.number('%s event %s.%s' % (w, eb['name'], k), ea.get(k), eb.get(k))
            for k in ('string', 'audio'):
                if ea.get(k) != eb.get(k):
                    d.add('%s event %s.%s' % (w, eb['name'], k), '%r != %r' % (ea.get(k), eb.get(k)))
        if len(a['world']) != len(b['world']):
            d.add(w + ' world', 'bone count differs')
        else:
            for k, (ma, mb) in enumerate(zip(a['world'], b['world'])):
                d.numbers('%s world[%d]' % (w, k), ma, mb)
        if json.loads(json.dumps(a['log'])) != b['log']:
            d.add(w + ' log', '%r != %r' % (a['log'], b['log']))
        if len(d.problems) >= d.limit:
            break
    return d


def main(argv):
    tol = 0.01
    if '--tol' in argv:
        i = argv.index('--tol')
        tol = float(argv[i + 1])
        argv = argv[:i] + argv[i + 2:]
    character, scenario_file, reference_file = argv[:3]
    with open(character, 'rb') as f:
        data = load_runtime(f.read())
    with open(scenario_file) as f:
        scenario = json.load(f)
    with open(reference_file) as f:
        ref = json.load(f)
    py = run_scenario(data, scenario)
    d = compare(py, ref, tol)
    report = {'ok': not d.problems, 'worst': d.worst, 'frames': len(py['frames']),
              'msPerUpdate': round(py['seconds_per_update'] * 1000, 2), 'problems': d.problems[:d.limit]}
    print(json.dumps(report, indent=1))
    return 0 if not d.problems else 1


if __name__ == '__main__':
    sys.exit(main(sys.argv[1:]))
