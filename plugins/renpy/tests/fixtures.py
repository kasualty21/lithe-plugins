"""
Test rigs built from Lithe's samples. The "sink" rig is 2b_layers plus fixtures/sink-ops.json:
warps, events, draw-order keys, constraint keys, colour and visibility keys, blend modes, inherit
modes, shear, a hit box with a tap reaction and a point, so every runtime feature runs.

LITHE_SINK_RIG names an already built sink rig.json; otherwise it is built once per run in a
temporary folder (needs node and the ./lithe link).
"""

import atexit
import os
import shutil
import subprocess
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
LITHE = os.path.join(ROOT, 'lithe')
TSX = os.path.join(ROOT, 'node_modules', '.bin', 'tsx.cmd' if os.name == 'nt' else 'tsx')
PROJECTS = os.path.join(LITHE, 'public', 'projects')

_built = {}


def lithe_cli(*args):
    subprocess.check_call([TSX, os.path.join(LITHE, 'src', 'cli', 'main.ts')] + list(args), cwd=LITHE,
                          stdout=subprocess.DEVNULL)


def _tmp():
    if 'tmp' not in _built:
        _built['tmp'] = tempfile.mkdtemp(prefix='lithe-renpy-')
        atexit.register(shutil.rmtree, _built['tmp'], True)
    return _built['tmp']


def sink_rig():
    """Path of the sink rig.json."""
    env = os.environ.get('LITHE_SINK_RIG')
    if env:
        return env
    if 'sink' not in _built:
        dest = os.path.join(_tmp(), 'sink')
        shutil.copytree(os.path.join(PROJECTS, '2b_layers'), dest)
        lithe_cli('apply', os.path.join(dest, 'rig.json'), '--ops', os.path.join(HERE, 'fixtures', 'sink-ops.json'))
        _built['sink'] = os.path.join(dest, 'rig.json')
    return _built['sink']


def exported(rig_path, name):
    """A .l2db export of a rig (with its atlas PNG beside it), made once per run."""
    key = ('export', rig_path)
    if key not in _built:
        out = os.path.join(_tmp(), 'export-' + name)
        lithe_cli('export', rig_path, '--out', out, '--binary')
        files = [f for f in os.listdir(out) if f.endswith('.l2db')]
        _built[key] = os.path.join(out, files[0])
    return _built[key]
