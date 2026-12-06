"""
The Ren'Py displayable against a stand-in for Ren'Py's API (Ren'Py itself is not installed here):
it builds the render tree a frame needs, with the meshes, shaders, uniforms and blend functions
Ren'Py's model renderer gets, handles image attributes, and survives pickling as save games do.
What the pixels look like is checked in Ren'Py itself.

    python3 plugins/renpy/tests/test_displayable.py   (from the lithe-plugins folder)

Set LITHE_RENPY_CHARACTER to a .l2db exported from Lithe (with its PNG beside it) to choose the
character; by default it exports Lithe's 2b_layers sample.
"""

import os
import pickle
import shutil
import subprocess
import sys
import tempfile
import types
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
sys.path.insert(0, os.path.join(HERE, '..', 'runtime', 'game'))


# A minimal stand-in for the parts of Ren'Py the displayable uses.

class Matrix(object):
    def __init__(self, sx, sy):
        self.sx, self.sy = sx, sy

    @staticmethod
    def scale(x, y, z):
        return Matrix(x, y)


class Layout(object):
    def __init__(self, stride):
        self.stride = stride


class Mesh2(object):
    def __init__(self, layout, points, triangles):
        self.layout, self.allocated_points, self.allocated_triangles = layout, points, triangles
        self.points = self.triangles = 0
        self.geometry = self.attributes = self.triangle = None

    def set_geometry_data(self, data):
        assert len(data) <= self.allocated_points * 2, 'too much geometry'
        assert len(data) % 2 == 0
        self.points = len(data) // 2
        self.geometry = [float(v) for v in data]

    def set_attribute_data(self, data):
        assert len(data) <= self.allocated_points * self.layout.stride
        self.attributes = [float(v) for v in data]

    def set_triangle_data(self, data):
        assert len(data) <= self.allocated_triangles * 3 and len(data) % 3 == 0
        assert all(0 <= int(i) < self.allocated_points for i in data)
        self.triangles = len(data) // 3
        self.triangle = list(data)


class Render(object):
    def __init__(self, w, h):
        self.width, self.height = w, h
        self.children = []
        self.shaders = ()
        self.uniforms = {}
        self.properties = {}
        self.mesh = None
        self.reverse = self.forward = None

    def blit(self, child, pos):
        self.children.append((child, pos))

    def add_shader(self, s):
        self.shaders += (s,)

    def add_uniform(self, k, v):
        self.uniforms[k] = v

    def add_property(self, k, v):
        self.properties[k] = v


class Displayable(object):
    def __init__(self, **properties):
        self.style_properties = properties


class IgnoreEvent(Exception):
    pass


shaders = {}
redraws = []
sounds = []
files = {}


def _open_file(name):
    return open(files.get(name, name), 'rb')


def _install_stub():
    renpy = types.ModuleType('renpy')
    renpy.register_shader = lambda name, **kw: shaders.__setitem__(name, kw)
    renpy.displayable = lambda name: ('image', name)
    renpy.render = lambda d, w, h, st, at: ('texture', d)
    renpy.Render = Render
    renpy.exports = types.SimpleNamespace(open_file=_open_file)
    renpy.sound = types.SimpleNamespace(play=lambda f, channel=None, relative_volume=1.0: sounds.append(f))
    renpy.display = types.ModuleType('renpy.display')
    renpy.display.core = types.SimpleNamespace(Displayable=Displayable, IgnoreEvent=IgnoreEvent)
    renpy.display.render = types.SimpleNamespace(redraw=lambda d, t: redraws.append(t))
    matrix = types.ModuleType('renpy.display.matrix')
    matrix.Matrix = Matrix
    gl2 = types.ModuleType('renpy.gl2')
    mesh = types.ModuleType('renpy.gl2.gl2mesh')
    mesh.SOLID_LAYOUT = Layout(0)
    mesh.TEXTURE_LAYOUT = Layout(2)
    mesh2 = types.ModuleType('renpy.gl2.gl2mesh2')
    mesh2.Mesh2 = Mesh2
    pygame = types.ModuleType('pygame_sdl2')
    pygame.MOUSEBUTTONUP = 1026
    sys.modules['pygame_sdl2'] = pygame
    for name, mod in (('renpy', renpy), ('renpy.display', renpy.display), ('renpy.display.matrix', matrix),
                      ('renpy.gl2', gl2), ('renpy.gl2.gl2mesh', mesh), ('renpy.gl2.gl2mesh2', mesh2)):
        sys.modules[name] = mod


_install_stub()
from lithe import renpy_display  # noqa: E402
from lithe.renpy_display import LitheCharacter, register_shaders  # noqa: E402


class Args(object):
    """Ren'Py's DisplayableArguments: the image name and its attributes."""

    def __init__(self, name, args):
        self.name, self.args = name, tuple(args)


def export_sample(out):
    rig = os.path.join(ROOT, 'lithe', 'public', 'projects', '2b_layers', 'rig.json')
    tsx = os.path.join(ROOT, 'node_modules', '.bin', 'tsx.cmd' if os.name == 'nt' else 'tsx')
    subprocess.check_call([tsx, os.path.join(ROOT, 'lithe', 'src', 'cli', 'main.ts'), 'export', rig, '--out', out, '--binary'],
                          cwd=os.path.join(ROOT, 'lithe'), stdout=subprocess.DEVNULL)
    return os.path.join(out, '2b_layers.l2db')


class DisplayableTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tmp = tempfile.mkdtemp()
        cls.file = os.environ.get('LITHE_RENPY_CHARACTER') or export_sample(cls.tmp)
        register_shaders()

    @classmethod
    def tearDownClass(cls):
        shutil.rmtree(cls.tmp, ignore_errors=True)

    def setUp(self):
        renpy_display._live.clear()
        del redraws[:]

    def frame(self, d, st):
        return d.render(0, 0, st, st)

    def test_shaders(self):
        self.assertIn('lithe.tint', shaders)
        for name in ('lithe.clip', 'lithe.clip_inverted'):
            self.assertIn('tex1', shaders[name]['variables'])
            self.assertIn('vertex_210', shaders[name])
            # GLSL 100 spelling, which every Ren'Py since 8.1 compiles.
            self.assertIn('texture2D', shaders[name]['fragment_260'])

    def test_render_tree(self):
        d = LitheCharacter(self.file, zoom=0.5)
        r = self.frame(d, 0.0)
        data = renpy_display._load(self.file)[0]
        self.assertEqual((r.width, r.height), (data['width'] * 0.5, data['height'] * 0.5))
        layers = [child for child, _pos in r.children]
        self.assertTrue(layers)
        clipped = 0
        for layer in layers:
            self.assertEqual(layer.reverse.sx, 0.5)
            self.assertAlmostEqual(layer.forward.sx, 2.0)
            self.assertEqual(layer.shaders[0], 'renpy.texture')
            self.assertEqual(layer.children[0][0][0], 'texture')
            mesh = layer.mesh
            self.assertEqual(len(mesh.geometry), mesh.points * 2)
            self.assertEqual(len(mesh.attributes), mesh.points * 2)
            self.assertTrue(mesh.triangles > 0)
            if 'lithe.clip' in layer.shaders or 'lithe.clip_inverted' in layer.shaders:
                clipped += 1
                self.assertEqual(layer.uniforms['u_lithe_size'], (float(data['width']), float(data['height'])))
                mask = layer.children[1][0]
                poly = mask.children[0][0]
                self.assertEqual(poly.shaders, ('renpy.solid',))
                self.assertEqual(poly.properties['blend_func'], renpy_display.TOGGLE_BLEND)
                self.assertEqual(poly.mesh.triangles, poly.mesh.points - 2)
        self.assertTrue(clipped, '2b_layers clips some layers')
        self.assertEqual(redraws[-1], 0)

    def test_positions_follow_the_character(self):
        d = LitheCharacter(self.file)
        first = self.frame(d, 0.0)
        frames = [first] + [self.frame(d, i / 30.0) for i in range(1, 40)]
        c = d.character
        last = frames[-1]
        # The render's meshes hold this frame's posed positions.
        for (layer, _pos), item in zip(last.children, c.frame_items):
            self.assertEqual(layer.mesh.geometry[:6], [float(v) for v in item.positions[:6]])
        self.assertAlmostEqual(c.time, 39 / 30.0, places=6)

    def test_tint_and_blend(self):
        d = LitheCharacter(self.file)
        c = d.character
        self.frame(d, 0.0)
        orig = c.update

        def tinted(dt):
            f = orig(dt)
            f.items[0].tint[:] = [0.5, 0.25, 1.0, 0.5]
            f.items[0].blend = 'screen'
            return f
        c.update = tinted
        r = self.frame(d, 0.1)
        layer = r.children[0][0]
        self.assertIn('lithe.tint', layer.shaders)
        self.assertEqual(layer.uniforms['u_lithe_tint'], (0.5, 0.25, 1.0, 0.5))
        self.assertEqual(layer.properties['blend_func'], renpy_display.BLEND_FUNCS['screen'])

    def test_attributes(self):
        image = LitheCharacter(self.file)
        bases, expressions, skins = renpy_display._classify(renpy_display._load(self.file)[0])
        self.assertIn('idle', bases)
        self.assertIn('smile', expressions)
        self.assertIn('crimson', skins)
        self.assertEqual(image._choose_attributes('hero', ['look', 'smile'], ()), ('look', 'smile'))
        self.assertIsNone(image._choose_attributes('hero', ['nonsense'], ()))
        # A later show keeps the expression and skin unless it names new ones.
        self.assertEqual(image._choose_attributes('hero', ['look'], ('smile', 'crimson')), ('look', 'smile', 'crimson'))
        self.assertEqual(image._choose_attributes('hero', ['angry'], ('smile',)), ('angry',))
        self.assertEqual(image._list_attributes('hero', ()), sorted(bases) + sorted(expressions) + sorted(skins))
        with self.assertRaises(Exception):
            image._duplicate(Args(('hero',), ['smile', 'angry']))

        shown = image._duplicate(Args(('hero',), ['idle']))
        self.frame(shown, 0.0)
        self.frame(shown, 0.5)
        c = shown.character
        self.assertEqual(c.animation, 'idle')
        # `show hero look smile crimson`: the same character, crossfading into the new clip.
        again = image._duplicate(Args(('hero',), ['look', 'smile', 'crimson']))
        self.assertIs(again.character, c)
        self.assertEqual(c.animation, 'look')
        self.assertEqual(c.skin, 'crimson')
        self.assertIsNotNone(c.transition)
        slots = [l.animation['name'] for l in c.expression_playback.layers]
        self.assertIn('smile', slots)
        self.frame(again, 0.6)
        self.assertIs(renpy_display.lithe_character('hero'), c)
        # Another tag gets its own character.
        other = image._duplicate(Args(('friend',), ['idle']))
        self.assertIsNot(other.character, c)

    def test_pickle(self):
        d = LitheCharacter(self.file, zoom=0.25, expressions={'face': 'smile'})._duplicate(Args(('hero',), ['look']))
        self.frame(d, 0.0)
        d.on_event = lambda e: None
        copy = pickle.loads(pickle.dumps(d))
        self.assertIsNone(copy._character)
        self.assertEqual(copy.zoom, 0.25)
        renpy_display._live.clear()
        r = self.frame(copy, 0.0)
        self.assertTrue(r.children)
        self.assertEqual(copy.character.animation, 'look')

    def test_taps(self):
        d = LitheCharacter(self.file, taps=True)
        self.frame(d, 0.0)
        ev = types.SimpleNamespace(type=-1, button=1)
        self.assertIsNone(d.event(ev, 10, 10, 0.0))


if __name__ == '__main__':
    unittest.main()
