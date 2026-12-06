# A playing character without a renderer: clips, crossfades, expression layers, parameters, skins,
# physics, events and taps, and each frame's posed meshes in draw order. Port of Lithe's
# src/runtime/character.ts; the Ren'Py displayable (renpy_displayable.py) draws its frames.
#
#   c = L2DCharacter(load_runtime(data))
#   frame = c.update(dt)          # once per frame
#   for item in frame.items: ...  # item.mesh (page, uvs, triangles), item.positions (rig space), item.tint, item.blend, item.clip

import math
import random as _random

from .attach import choose_tap_reaction, hit_test, point_world
from .clip import clip_for_layer, clip_polygon
from .deform import sample_layer_deform
from .events import collect_events
from .expression import AnimationLayer, ExpressionStack
from .expression_playback import ExpressionPlayback, checked_fade, fade_weight
from .layer_state import LayerState, sample_draw_order, sample_layer_state
from .poser import Poser
from .skeleton import BonePose, Skeleton, skin_mesh

AUTO_BLINK_SLOT = object()


def classify_animations(data):
    """Split a character's animations into base clips, masked expression overlays and parameters."""
    parameters = [dict(p) for p in (data.get('parameters') or [])]
    param_anims = set(p['animation'] for p in parameters)
    base = []
    expressions = []
    for a in data['animations']:
        if a['name'] in param_anims:
            continue
        if a.get('mask'):
            expressions.append(a['name'])
        else:
            base.append(a['name'])
    return base, expressions, parameters


class CharacterClip(object):
    """A clipping polygon in rig space: layers that use it are drawn only inside it (outside when inverted)."""

    __slots__ = ('polygon', 'invert')

    def __init__(self, count, invert):
        self.polygon = [0.0] * (count * 2)
        self.invert = invert


class DrawItem(object):
    """One layer to draw. The same layer keeps the same object between frames (until the skin changes)."""

    __slots__ = ('name', 'mesh', 'positions', 'tint', 'blend', 'clip', 'offsets', 'deformable', 'base_visible', 'color')

    def __init__(self, name, mesh, clip, base_visible, color, blend):
        n = len(mesh['vertices'])
        self.name = name
        # The layer's mesh: 'page' (atlas page index), 'uvs' (0..1 of the page), 'triangles'.
        self.mesh = mesh
        # Posed vertex positions in rig space, flat [x0, y0, x1, y1, ...].
        self.positions = [0.0] * n
        # Colour multiplier, straight RGBA in 0..1.
        self.tint = [1.0, 1.0, 1.0, 1.0]
        # 'normal', 'additive', 'multiply' or 'screen'.
        self.blend = blend
        self.clip = clip
        self.offsets = [0.0] * n
        self.deformable = False
        self.base_visible = base_visible
        self.color = color


class Frame(object):
    __slots__ = ('items', 'events')

    def __init__(self, items, events):
        # Visible layers, back to front (the list is reused: read it before the next update).
        self.items = items
        # Events passed this frame (also sent to on_event).
        self.events = events


class _Transition(object):
    __slots__ = ('animation', 'time', 'elapsed', 'duration', 'snapshot')

    def __init__(self, animation, time, duration, snapshot):
        self.animation = animation
        self.time = time
        self.elapsed = 0.0
        self.duration = duration
        self.snapshot = snapshot


class _TapReturn(object):
    __slots__ = ('after', 'to', 'fade')

    def __init__(self, after, to, fade):
        self.after = after
        self.to = to
        self.fade = fade


def _finite(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


class L2DCharacter(object):
    """
    A character from a Lithe export (the dict load_runtime returns).

    Callbacks: on_complete(animation) when a non-looping clip ends; on_event(event) for each event
    passed in playback; on_tap(box, animation) when tap() starts a reaction.
    """

    def __init__(self, data, animation=None, skin=None, autoplay=True, physics=True, random=None):
        self.data = data
        self.physics = physics
        self.random = random or _random.random
        self.on_complete = None
        self.on_event = None
        self.on_tap = None
        self.skeleton = Skeleton(data)
        self.poser = Poser(self.skeleton, data)
        self.clips = []
        self._clip_for = {}
        for clip in data.get('clips') or []:
            c = CharacterClip(len(clip['points']), bool(clip.get('invert')))
            self.clips.append((clip, c))
            self._clip_for[id(clip)] = c
        self.layers = []
        self.layers_version = 0
        self.layer_state = LayerState()
        self.items = []
        self.fired_events = []
        self.anim = None
        self.tap_return = None
        self.expression_playback = ExpressionPlayback()
        self.parameter_values = {}
        self.transition = None
        self.snapshot_a = None
        self.snapshot_b = None
        self.capture_stack = None
        self.blink_enabled = False
        self.posed = None
        self.skin_name = None
        self.loop_override = None
        self.time_sec = 0.0
        self.is_playing = False
        self.completed = False
        self.jumped = True
        self._frame = Frame(self.items, self.fired_events)
        self._base, self._expressions, self._parameters = classify_animations(data)
        self._by_name = dict((a['name'], a) for a in data['animations'])
        self.set_skin(skin)
        first = animation
        if first is None:
            first = self._base[0] if self._base else (data['animations'][0]['name'] if data['animations'] else None)
        if first is not None:
            self.play(first)
        if autoplay is False:
            self.is_playing = False

    # What the character has.

    @property
    def animations(self):
        return [a['name'] for a in self.data['animations']]

    @property
    def base_animations(self):
        """Base clips: neither masked nor driven by a parameter."""
        return list(self._base)

    @property
    def expressions(self):
        """Masked overlay clips (expressions), excluding parameter-driven clips."""
        return list(self._expressions)

    @property
    def parameters(self):
        return [dict(p) for p in self._parameters]

    @property
    def skins(self):
        return [s['name'] for s in (self.data.get('skins') or [])]

    @property
    def animation(self):
        return self.anim['name'] if self.anim is not None else None

    @property
    def skin(self):
        return self.skin_name

    @property
    def playing(self):
        return self.is_playing

    @property
    def time(self):
        """Current time within the animation, in seconds."""
        return self.time_sec

    @property
    def duration(self):
        return self.anim['duration'] if self.anim is not None else 0

    @property
    def mesh_version(self):
        """Changes whenever the layers (and their meshes) change, as on a skin switch."""
        return self.layers_version

    @property
    def drawable_layers(self):
        """Every layer this skin can show, back to front in setup order."""
        return self.layers

    @property
    def frame_items(self):
        return self.items

    @property
    def width(self):
        return self.data['width']

    @property
    def height(self):
        return self.data['height']

    def get_point(self, name):
        """Position and facing ({'x', 'y', 'rotation'}) in rig space for the last posed frame, or None."""
        for p in self.data.get('points') or []:
            if p['name'] == name:
                return point_world(self.skeleton, p)
        return None

    def hit_test(self, x, y):
        """The names of the posed boxes under a point in rig space."""
        return hit_test(self.skeleton, self.data.get('boundingBoxes') or [], x, y)

    def tap(self, x, y):
        """
        Tap at a point in rig space: the first box under it with a tap reaction plays one of its
        animations once (crossfaded), then returns to the box's `next` animation or to what was
        playing. Returns the reaction dict, or None.
        """
        choice = choose_tap_reaction(self.data.get('boundingBoxes') or [], self.hit_test(x, y),
                                     self.animation, self.tap_return.to if self.tap_return else None, self.random)
        if not choice:
            return None
        self.play(choice['animation'], loop=False, fade=choice['fade'])
        if choice.get('returnTo'):
            self.tap_return = _TapReturn(choice['animation'], choice['returnTo'], choice['fade'])
        if self.on_tap is not None:
            self.on_tap(choice['box'], choice['animation'])
        return choice

    # Playback.

    def _animation(self, name):
        anim = self._by_name.get(name)
        if anim is None:
            raise KeyError('L2D: no animation "%s". Available: %s' % (name, ', '.join(self.animations) or '(none)'))
        return anim

    def play(self, name, loop=None, start=0, fade=0):
        """Start an animation by name: loop overrides its loop flag, start is the time to start at, fade crossfades."""
        anim = self._animation(name)
        fade = checked_fade(fade or 0)
        self.tap_return = None
        if start is None:
            start = 0
        if not _finite(start):
            raise ValueError('L2D: start time must be finite')
        if fade > 0 and self.posed is not None:
            snapshot = None
            if self.transition is not None:
                prev_weight = fade_weight(1, 0, self.transition.elapsed, self.transition.duration)
                if prev_weight > 0:
                    snapshot = self._capture_base_pose(self.posed, self.time_sec, self.transition, prev_weight)
            self.transition = _Transition(self.posed, self.time_sec, fade, snapshot)
        else:
            self.transition = None
        self.anim = anim
        self.loop_override = loop
        if loop is not None and bool(loop) != bool(anim.get('loop')):
            posed = dict(anim)
            posed['loop'] = bool(loop)
            self.posed = posed
        else:
            self.posed = anim
        self.time_sec = start
        self.is_playing = True
        self.completed = False
        self.jumped = self.transition is None or self.jumped
        self._refresh_deformable()

    def _capture_base_pose(self, base, time, prev, prev_weight):
        bones = self.skeleton.bones

        def make_buffer():
            return [BonePose(b['x'], b['y'], b['rotation'], b['scaleX'], b['scaleY'], b.get('shearX', 0) or 0, b.get('shearY', 0) or 0)
                    for b in bones]

        if prev.snapshot is self.snapshot_a and self.snapshot_a is not None:
            if self.snapshot_b is None:
                self.snapshot_b = make_buffer()
            out = self.snapshot_b
        else:
            if self.snapshot_a is None:
                self.snapshot_a = make_buffer()
            out = self.snapshot_a
        if self.capture_stack is None:
            self.capture_stack = ExpressionStack(self.data)
        outgoing = AnimationLayer(prev.animation, clock_offset=prev.time - time, weight=prev_weight)
        self.capture_stack.configure(base, outgoing=outgoing, outgoing_pose=prev.snapshot, include_parameters=False)
        self.capture_stack.sample_bone_pose(self.skeleton, time, out)
        return out

    def set_layer(self, slot, name, weight=None, loop=None, fade=None, mode=None):
        """Start or adjust a named overlay slot (an expression). Reweighting the same clip keeps its clock."""
        anim = self._by_name.get(name)
        if anim is None:
            raise KeyError('L2D: no animation "%s"' % name)
        self.expression_playback.set(slot, anim, weight=weight, loop=loop, fade=fade, mode=mode)

    def clear_layer(self, slot, fade=None):
        self.expression_playback.clear(slot, fade=fade)

    def set_param(self, name, value):
        """Set a continuous parameter. Values outside the declared range are clamped."""
        parameter = None
        for p in self.data.get('parameters') or []:
            if p['name'] == name:
                parameter = p
                break
        if parameter is None:
            raise KeyError('L2D: no parameter "%s"' % name)
        if not _finite(value):
            raise ValueError('L2D: parameter value must be finite')
        self.parameter_values[name] = min(parameter['max'], max(parameter['min'], value))

    def get_param(self, name):
        if name in self.parameter_values:
            return self.parameter_values[name]
        for p in self.data.get('parameters') or []:
            if p['name'] == name:
                return p['default']
        raise KeyError('L2D: no parameter "%s"' % name)

    @property
    def auto_blink(self):
        return self.blink_enabled

    @auto_blink.setter
    def auto_blink(self, enabled):
        if not enabled:
            self.expression_playback.clear(AUTO_BLINK_SLOT)
        else:
            blink = self._by_name.get('blink')
            if blink is None:
                raise KeyError('L2D: auto_blink needs a "blink" animation')
            self.expression_playback.set(AUTO_BLINK_SLOT, blink, loop=True)
        self.blink_enabled = bool(enabled)

    def pause(self):
        self.is_playing = False

    def resume(self):
        if self.anim is not None:
            self.is_playing = True

    def seek(self, seconds):
        """Jump to a time in the current animation (stays paused or playing as it was)."""
        if not _finite(seconds):
            raise ValueError('L2D: seek time must be finite')
        self.time_sec = seconds
        self.transition = None
        self.expression_playback.seek(seconds)
        self.completed = False
        self.jumped = True

    def set_skin(self, name):
        """Switch skin by name, or None for the character's own layers."""
        skin = None
        if name is not None:
            for s in self.data.get('skins') or []:
                if s['name'] == name:
                    skin = s
                    break
            if skin is None:
                raise KeyError('L2D: no skin "%s". Available: %s' % (name, ', '.join(self.skins) or '(none)'))
        # Layers hidden by default are still prepared when some animation can switch them on.
        activated = set()
        for a in self.data['animations']:
            for t in a.get('layerTracks') or []:
                if any(k.get('v') for k in (t.get('visible') or [])):
                    activated.add(t['layer'])
        layers = []
        for layer in self.data['layers']:
            override = skin['layers'].get(layer['name']) if skin is not None else None
            base_visible = None
            if override is not None:
                base_visible = override.get('visible')
            if base_visible is None:
                base_visible = layer.get('visible')
            if base_visible is None:
                base_visible = True
            if not base_visible and layer['name'] not in activated:
                continue
            mesh = (override.get('mesh') if override is not None else None) or layer['mesh']
            clip = clip_for_layer(self.data, layer['name'])
            layers.append(DrawItem(layer['name'], mesh, self._clip_for.get(id(clip)) if clip is not None else None,
                                   base_visible, layer.get('color'), layer.get('blend') or 'normal'))
        self.layers = layers
        del self.items[:]
        self.layers_version += 1
        self.skin_name = name
        self._refresh_deformable()

    def _refresh_deformable(self):
        deforms = (self.anim.get('deforms') or []) if self.anim is not None else []
        for l in self.layers:
            track = None
            for d in deforms:
                if d['layer'] == l.name:
                    track = d
                    break
            # A skin may give a layer a different mesh; a deform track only fits its own.
            l.deformable = track is not None and all(len(k['offsets']) == len(l.mesh['vertices']) for k in track['keys'])

    def update(self, dt):
        """
        Advance by `dt` playback seconds (0 re-poses without moving time; ignored while paused) and
        pose the frame. Calls on_event for events passed, then on_complete when a non-looping clip ends.
        """
        anim = self.anim
        step_dt = dt if self.is_playing and dt > 0 else 0
        finished = False
        events = self.fired_events
        del events[:]
        definitions = self.data.get('events')
        if anim is not None and step_dt > 0:
            prev = self.time_sec
            raw_to = prev + step_dt
            self.time_sec = raw_to
            loop = self.loop_override if self.loop_override is not None else anim.get('loop')
            collect_events(anim, prev, raw_to, loop, definitions, events)
            duration = anim['duration']
            if loop:
                if duration > 0 and self.time_sec >= duration:
                    self.time_sec = math.fmod(self.time_sec, duration)
            elif self.time_sec >= duration:
                self.time_sec = duration
                finished = not self.completed
                self.completed = True

        posed = self.posed
        self.expression_playback.advance(step_dt, definitions or [], events)
        outgoing = self.transition
        if outgoing is not None and step_dt > 0:
            step = min(step_dt, outgoing.duration - outgoing.elapsed)
            collect_events(outgoing.animation, outgoing.time, outgoing.time + step, outgoing.animation.get('loop'),
                           definitions, events)
            outgoing.time += step
            outgoing.elapsed += step
            if outgoing.elapsed >= outgoing.duration:
                self.transition = None
        layers = self.expression_playback.pose_layers(self.time_sec)
        params = dict(self.parameter_values) if self.parameter_values else None
        out_layer = None
        out_pose = None
        if self.transition is not None:
            tr = self.transition
            out_layer = AnimationLayer(tr.animation, clock_offset=tr.time - self.time_sec,
                                       weight=fade_weight(1, 0, tr.elapsed, tr.duration))
            out_pose = tr.snapshot
        if self.jumped or posed is None:
            expression = self.poser.pose_at(posed, self.time_sec, self.physics, layers, params, out_layer, out_pose)
            self.jumped = False
        else:
            expression = self.poser.advance(posed, self.time_sec, step_dt, self.physics, layers, params, out_layer, out_pose)

        # Per-frame layer state: visibility, tint and draw order.
        state = self.layer_state
        time = self.time_sec
        shown = []
        for l in self.layers:
            if expression is not None:
                expression.layer_state(l.name, time, l.base_visible, l.color, state)
            else:
                sample_layer_state(posed, l.name, time, l.base_visible, l.color, state)
            c = state.color
            if not state.visible or not c[3] > 0:
                continue
            tint = l.tint
            tint[0] = c[0]
            tint[1] = c[1]
            tint[2] = c[2]
            tint[3] = c[3]
            shown.append(l)
        ordered = shown
        names = expression.draw_order(time) if expression is not None else sample_draw_order(posed, time)
        if names and len(shown) > 1:
            rank = dict((n, k) for k, n in enumerate(names))
            ordered = [l for _key, _k, l in sorted(
                ((rank[l.name] if l.name in rank else 1e9 + k), k, l) for k, l in enumerate(shown))]
        poser = self.poser
        if poser.has_warps:
            poser.sample_warps(posed, time, expression)
        skeleton = self.skeleton
        for l in ordered:
            if expression is not None:
                deformed = expression.deform(l.name, time, l.offsets)
            else:
                deformed = l.deformable and sample_layer_deform(posed, l.name, time, l.offsets)
            skin_mesh(l.mesh, skeleton, l.positions, l.offsets if deformed else None)
            if poser.has_warps:
                poser.apply_layer_warps(l.name, l.positions)
        for clip, d in self.clips:
            clip_polygon(skeleton, clip, d.polygon)
        items = self.items
        del items[:]
        items.extend(ordered)

        if self.on_event is not None:
            for ev in events:
                self.on_event(ev)
        if finished and anim is not None:
            self._complete(anim['name'])
        return self._frame

    def _complete(self, name):
        """A non-looping clip ended: return from a tap reaction, then tell the caller."""
        self.is_playing = False
        back = self.tap_return
        if back is not None and back.after == name and back.to in self._by_name:
            self.play(back.to, fade=back.fade)
        if self.on_complete is not None:
            self.on_complete(name)
