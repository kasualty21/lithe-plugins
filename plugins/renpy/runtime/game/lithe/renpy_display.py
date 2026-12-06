# The Ren'Py displayable: draws an L2DCharacter's frames with Ren'Py's model-based renderer
# (meshes, shaders, blend functions). Needs Ren'Py 8.1 or later with model-based rendering on
# (the default). Imported by lithe.rpy; the rest of this package does not import Ren'Py.

import os

import renpy
from renpy.display.matrix import Matrix
from renpy.gl2.gl2mesh import SOLID_LAYOUT, TEXTURE_LAYOUT
from renpy.gl2.gl2mesh2 import Mesh2

from .binary import load_runtime
from .character import L2DCharacter

# OpenGL enums, for blend functions.
GL_ZERO = 0
GL_ONE = 1
GL_SRC_COLOR = 0x0300
GL_ONE_MINUS_SRC_COLOR = 0x0301
GL_ONE_MINUS_SRC_ALPHA = 0x0303
GL_ONE_MINUS_DST_ALPHA = 0x0305
GL_DST_COLOR = 0x0306
GL_ONE_MINUS_DST_COLOR = 0x0307
GL_FUNC_ADD = 0x8006

# (rgb equation, src rgb, dst rgb, alpha equation, src alpha, dst alpha), as Lithe's web player blends
# premultiplied colour.
BLEND_FUNCS = {
    'normal': None,
    'additive': (GL_FUNC_ADD, GL_ONE, GL_ONE, GL_FUNC_ADD, GL_ONE, GL_ONE),
    'multiply': (GL_FUNC_ADD, GL_DST_COLOR, GL_ONE_MINUS_SRC_ALPHA, GL_FUNC_ADD, GL_ZERO, GL_ONE),
    'screen': (GL_FUNC_ADD, GL_ONE, GL_ONE_MINUS_SRC_COLOR, GL_FUNC_ADD, GL_ONE, GL_ONE_MINUS_SRC_ALPHA),
}
# Drawing a clip polygon as a triangle fan with this blend flips coverage for every triangle a pixel
# is in, so the mask is the polygon's even-odd interior (as the web player's stencil INVERT), concave or not.
TOGGLE_BLEND = (GL_FUNC_ADD, GL_ONE_MINUS_DST_COLOR, GL_ZERO, GL_FUNC_ADD, GL_ONE_MINUS_DST_ALPHA, GL_ZERO)

_shaders_registered = False


def register_shaders():
    """Register the shader parts (lithe.rpy calls this at init)."""
    global _shaders_registered
    if _shaders_registered:
        return
    _shaders_registered = True
    # Multiply premultiplied colour by the layer's tint (straight RGBA, premultiplied here).
    renpy.register_shader("lithe.tint", variables="""
        uniform vec4 u_lithe_tint;
    """, fragment_250="""
        gl_FragColor = gl_FragColor * vec4(u_lithe_tint.rgb * u_lithe_tint.a, u_lithe_tint.a);
    """)
    # Keep only what lies inside (or outside) a clip polygon drawn into tex1, a texture covering
    # the character's whole rig space.
    for name, cover in (("lithe.clip", "m"), ("lithe.clip_inverted", "1.0 - m")):
        renpy.register_shader(name, variables="""
            uniform sampler2D tex1;
            uniform vec2 u_lithe_size;
            attribute vec4 a_position;
            varying vec2 v_lithe_clip;
        """, vertex_210="""
            v_lithe_clip = a_position.xy / u_lithe_size;
        """, fragment_260="""
            float m = texture2D(tex1, v_lithe_clip).a;
            gl_FragColor = gl_FragColor * (%s);
        """ % cover)


# Loaded characters, shared by every displayable that shows the same file.
_cache = {}
# The playing character of each shown image tag, so `show hero happy` changes the character that is
# already moving (crossfading) instead of starting a new one.
_live = {}


def _load(filename):
    entry = _cache.get(filename)
    if entry is None:
        f = renpy.exports.open_file(filename)
        try:
            raw = f.read()
        finally:
            f.close()
        data = load_runtime(raw)
        folder = os.path.dirname(filename)
        pages = [renpy.displayable((folder + '/' if folder else '') + p['image']) for p in data['atlas']['pages']]
        entry = _cache[filename] = (data, pages)
    return entry


def _classify(data):
    """(base clips, expressions, skins) of a character, as sets."""
    params = set(p['animation'] for p in data.get('parameters') or [])
    bases = set()
    expressions = set()
    for a in data['animations']:
        if a['name'] in params:
            continue
        (expressions if a.get('mask') else bases).add(a['name'])
    return bases, expressions, set(s['name'] for s in data.get('skins') or [])


class _LayerMesh(object):
    """A layer's Ren'Py mesh: UVs and triangles once, positions every frame."""

    __slots__ = ('mesh', 'points')

    def __init__(self, item):
        m = item.mesh
        self.points = len(m['vertices']) // 2
        self.mesh = Mesh2(TEXTURE_LAYOUT, self.points, len(m['triangles']) // 3)
        self.mesh.set_geometry_data(m['vertices'])
        self.mesh.set_attribute_data(m['uvs'])
        self.mesh.set_triangle_data(m['triangles'])


class _ClipMesh(object):
    """A clip polygon as a solid triangle fan."""

    __slots__ = ('mesh', 'points')

    def __init__(self, clip):
        self.points = len(clip.polygon) // 2
        n = self.points
        self.mesh = Mesh2(SOLID_LAYOUT, n, max(1, n - 2))
        fan = []
        for k in range(1, n - 1):
            fan.extend((0, k, k + 1))
        self.mesh.set_geometry_data(clip.polygon)
        self.mesh.set_triangle_data(fan)


class LitheCharacter(renpy.display.core.Displayable):
    """
    Shows a character exported from Lithe (.l2db or .l2d.json, with its atlas PNGs beside it).

    `animation` and `skin` pick what it starts with (default: the first base clip, no skin).
    `zoom` scales it (1.0 = the rig's pixels). `speed` scales playback. `physics` runs springs and
    wind. `auto_blink` loops the character's "blink" clip on top. `taps` makes hit boxes with tap
    reactions respond to clicks. `expressions` is {slot: clip} and `params` is {name: value}, applied
    on show. Use it as an image: `image hero = LitheCharacter("characters/hero/hero.l2db")`, then
    change what it does with hero_play(...) style calls on the object (see the README).
    """

    def __init__(self, filename, animation=None, skin=None, zoom=1.0, speed=1.0, physics=True, auto_blink=False,
                 taps=False, loop=None, expressions=None, params=None, fade=0.3, attributes=(), tag=None, **properties):
        super(LitheCharacter, self).__init__(**properties)
        self.properties = properties
        self.fade = fade
        self.attributes = tuple(attributes)
        self.tag = tag
        self.filename = filename
        self.start_animation = animation
        self.start_skin = skin
        self.start_loop = loop
        self.zoom = zoom
        self.speed = speed
        self.physics = physics
        self.start_auto_blink = auto_blink
        self.taps = taps
        self.start_expressions = dict(expressions or {})
        self.start_params = dict(params or {})
        self._reset_runtime()

    _expression = None

    def _reset_runtime(self):
        self._character = None
        self._meshes = {}
        self._clip_meshes = {}
        self._mesh_version = -1
        self._last_st = None
        self.on_event = None
        self.on_complete = None

    # Save games and rollback pickle the displayables on screen: keep only how it was set up.
    def __getstate__(self):
        state = dict(self.__dict__)
        for key in ('_character', '_meshes', '_clip_meshes', '_mesh_version', '_last_st', 'on_event', 'on_complete'):
            state.pop(key, None)
        return state

    def __setstate__(self, state):
        self.__dict__.update(state)
        self._reset_runtime()

    # Image attributes: `show hero wave happy crimson` plays the base clip "wave", puts the expression
    # "happy" on, and switches to the skin "crimson". Each kind is exclusive.

    _duplicatable = True

    def _kinds(self):
        data = _load(self.filename)[0]
        c = _classify(data)
        return c

    def _duplicate(self, args):
        if not self._duplicatable or args is None:
            return self
        base, expression, skin = self._split(args.args, (), ' '.join(args.name))
        rv = LitheCharacter(self.filename, animation=base or self.start_animation, skin=skin or self.start_skin,
                            zoom=self.zoom, speed=self.speed, physics=self.physics, auto_blink=self.start_auto_blink,
                            taps=self.taps, loop=self.start_loop, expressions=self.start_expressions, params=self.start_params,
                            fade=self.fade, attributes=args.args, tag=args.name[0] if args.name else None, **self.properties)
        rv._expression = expression
        rv._duplicatable = False
        return rv

    def _split(self, attributes, optional, name):
        bases, expressions, skins = self._kinds()
        base = expression = skin = None
        for a in attributes:
            if a in bases:
                if base is not None:
                    raise Exception('When showing %s, %s and %s are both clips.' % (name, base, a))
                base = a
            elif a in expressions:
                if expression is not None:
                    raise Exception('When showing %s, %s and %s are both expressions.' % (name, expression, a))
                expression = a
            elif a in skins:
                if skin is not None:
                    raise Exception('When showing %s, %s and %s are both skins.' % (name, skin, a))
                skin = a
            else:
                raise Exception('When showing %s, %s is not a clip, expression or skin of %s.' % (name, a, self.filename))
        return base, expression, skin

    def _choose_attributes(self, tag, attributes, optional):
        bases, expressions, skins = self._kinds()
        if any(a not in bases and a not in expressions and a not in skins for a in attributes):
            return None
        rv = list(attributes)
        # Keep the shown expression and skin unless this show replaces them.
        for kind in (expressions, skins):
            if not any(a in kind for a in rv):
                for a in optional or ():
                    if a in kind:
                        rv.append(a)
                        break
        return tuple(rv)

    def _list_attributes(self, tag, attributes):
        bases, expressions, skins = self._kinds()
        return sorted(bases) + sorted(expressions) + sorted(skins)

    @property
    def character(self):
        """The playing L2DCharacter: play, set_layer, clear_layer, set_param, set_skin, seek, tap, ..."""
        if self._character is None and self.tag is not None:
            live = _live.get((self.filename, self.tag))
            if live is not None:
                self._character = live
                self._apply_attributes(live)
                return live
        if self._character is None:
            data, _pages = _load(self.filename)
            c = L2DCharacter(data, animation=self.start_animation, skin=self.start_skin, physics=self.physics)
            if getattr(self, '_expression', None):
                c.set_layer('attribute', self._expression)
            if self.start_loop is not None and c.animation is not None:
                c.play(c.animation, loop=self.start_loop)
            for slot, clip in self.start_expressions.items():
                c.set_layer(slot, clip)
            for name, value in self.start_params.items():
                c.set_param(name, value)
            if self.start_auto_blink:
                c.auto_blink = True
            c.on_event = self._event
            c.on_complete = self._complete
            self._character = c
            if self.tag is not None:
                _live[(self.filename, self.tag)] = c
        return self._character

    def _apply_attributes(self, c):
        """A new show of a tag that is already playing: change only what the attributes change."""
        c.on_event = self._event
        c.on_complete = self._complete
        if self.start_skin != c.skin:
            c.set_skin(self.start_skin)
        if self.start_animation is not None and self.start_animation != c.animation:
            c.play(self.start_animation, loop=self.start_loop, fade=self.fade)
        expression = getattr(self, '_expression', None)
        if expression is None:
            c.clear_layer('attribute', fade=self.fade)
        else:
            c.set_layer('attribute', expression, fade=self.fade)

    def _event(self, event):
        if self.on_event is not None:
            self.on_event(event)
        audio = event.get('audio')
        if audio:
            folder = os.path.dirname(self.filename)
            renpy.sound.play((folder + '/' if folder else '') + audio, channel='sound', relative_volume=event.get('volume', 1.0))

    def _complete(self, animation):
        if self.on_complete is not None:
            self.on_complete(animation)

    # Ren'Py calls these.

    def visit(self):
        return list(_load(self.filename)[1])

    def render(self, width, height, st, at):
        c = self.character
        data, pages = _load(self.filename)
        if self._last_st is None or st < self._last_st:
            dt = 0.0
        else:
            dt = min(0.1, st - self._last_st) * self.speed
        self._last_st = st
        frame = c.update(dt)
        if self._mesh_version != c.mesh_version:
            self._meshes = {}
            self._clip_meshes = {}
            self._mesh_version = c.mesh_version
        z = self.zoom
        rw = data['width']
        rh = data['height']
        w = rw * z
        h = rh * z
        reverse = Matrix.scale(z, z, 1.0)
        forward = Matrix.scale(1.0 / z, 1.0 / z, 1.0)
        textures = [renpy.render(p, 0, 0, st, at) for p in pages]
        masks = {}
        rv = renpy.Render(w, h)
        for item in frame.items:
            lm = self._meshes.get(id(item))
            if lm is None:
                lm = self._meshes[id(item)] = _LayerMesh(item)
            lm.mesh.set_geometry_data(item.positions)
            r = renpy.Render(w, h)
            r.reverse = reverse
            r.forward = forward
            r.mesh = lm.mesh
            r.add_shader("renpy.texture")
            r.blit(textures[item.mesh['page']], (0, 0))
            tint = item.tint
            if tint[0] != 1 or tint[1] != 1 or tint[2] != 1 or tint[3] != 1:
                r.add_shader("lithe.tint")
                r.add_uniform("u_lithe_tint", (tint[0], tint[1], tint[2], tint[3]))
            blend = BLEND_FUNCS.get(item.blend)
            if blend is not None:
                r.add_property("blend_func", blend)
            if item.clip is not None:
                key = id(item.clip)
                mask = masks.get(key)
                if mask is None:
                    mask = masks[key] = self._clip_render(item.clip, w, h, reverse, forward)
                r.add_shader("lithe.clip_inverted" if item.clip.invert else "lithe.clip")
                r.add_uniform("u_lithe_size", (float(rw), float(rh)))
                r.blit(mask, (0, 0))
            rv.blit(r, (0, 0))
        renpy.display.render.redraw(self, 0)
        return rv

    def _clip_render(self, clip, w, h, reverse, forward):
        cm = self._clip_meshes.get(id(clip))
        if cm is None:
            cm = self._clip_meshes[id(clip)] = _ClipMesh(clip)
        cm.mesh.set_geometry_data(clip.polygon)
        poly = renpy.Render(w, h)
        poly.reverse = reverse
        poly.forward = forward
        poly.mesh = cm.mesh
        poly.add_shader("renpy.solid")
        poly.add_uniform("u_renpy_solid_color", (1.0, 1.0, 1.0, 1.0))
        poly.add_property("blend_func", TOGGLE_BLEND)
        mask = renpy.Render(w, h)
        mask.blit(poly, (0, 0))
        return mask

    def event(self, ev, x, y, st):
        if not self.taps or self._character is None:
            return None
        import pygame_sdl2 as pygame
        if ev.type == pygame.MOUSEBUTTONUP and ev.button == 1:
            z = self.zoom
            if self._character.tap(x / z, y / z):
                renpy.display.render.redraw(self, 0)
                raise renpy.display.core.IgnoreEvent()
        return None

    # Shortcuts, so a script can say hero.play("wave") on the image's displayable.

    def play(self, name, loop=None, start=0, fade=0):
        self.character.play(name, loop=loop, start=start, fade=fade)

    def set_layer(self, slot, name, weight=None, loop=None, fade=None, mode=None):
        self.character.set_layer(slot, name, weight=weight, loop=loop, fade=fade, mode=mode)

    def clear_layer(self, slot, fade=None):
        self.character.clear_layer(slot, fade=fade)

    def set_param(self, name, value):
        self.character.set_param(name, value)

    def set_skin(self, name):
        self.character.set_skin(name)


def lithe_character(tag):
    """The playing L2DCharacter of a shown image tag (e.g. "hero"), or None when it is not showing yet."""
    for (_filename, t), c in _live.items():
        if t == tag:
            return c
    return None


def forget_characters():
    """Drop every tag's playing character (a new game or a loaded save starts them afresh)."""
    _live.clear()
