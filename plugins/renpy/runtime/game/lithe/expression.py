# Expression stacking: a base clip, masked overlay layers, an outgoing crossfade clip and
# parameter clips combined into one pose. Port of Lithe's src/core/expression.ts.
#
# Evaluate the base first, then explicit layers in order, then parameters in rig order.
# Add uses setup-relative offsets (scales multiply by a factor interpolated from one).
# Replace interpolates only keyed properties toward their setup-relative values.
# Deform is additive or replace; colour and constraint mixes always interpolate.
# Visibility, draw order and IK flags step at weight >= 0.5 when a key is in effect.
# A parameter at its default value switches no layers and no draw order: its clip encodes
# the rest state and must not undo an expression's swap.
# An omitted mask permits all tracks. In a present mask, omitted lists select nothing.
# Bone selection includes descendants. A constraint track requires every driven bone
# in the mask; its target may be outside the mask. Events are consumed by playback.

import math

from .animation import animation_time, sample_keys
from .constraint_tracks import sample_ik_flag, sample_mix
from .deform import sample_layer_deform, deform_track_map
from .follow import FOLLOW_MIX_PROPERTIES
from .layer_state import LayerState, layer_track_map, sample_draw_order, sample_layer_state
from .warp import sample_animation_warp


class AnimationLayer(object):
    """
    One overlay clip. `time` holds the layer at that local time (None follows the pose clock);
    `clock_offset` is the offset from the pose clock for a running layer. `mode` is 'add'
    (default when None) or 'replace'.
    """

    __slots__ = ('animation', 'time', 'clock_offset', 'weight', 'mode')

    def __init__(self, animation, weight=1.0, time=None, clock_offset=None, mode=None):
        self.animation = animation
        self.time = time
        self.clock_offset = clock_offset
        self.weight = weight
        self.mode = mode

    def __repr__(self):
        return 'AnimationLayer(%r, weight=%r, time=%r, clock_offset=%r, mode=%r)' % (
            self.animation.get('name'), self.weight, self.time, self.clock_offset, self.mode)


class ConstraintSample(object):
    """Sampled constraint state: `mixes` (prop -> mix) and `flags` ('bend'/'stretch'/'compress' -> value)."""

    __slots__ = ('mixes', 'flags')

    def __init__(self):
        self.mixes = {}
        self.flags = {}

    def __repr__(self):
        return 'ConstraintSample(mixes=%r, flags=%r)' % (self.mixes, self.flags)


class _Clip(object):
    __slots__ = ('animation', 'time', 'clock_offset', 'weight', 'mode', 'bones', 'layers',
                 'complete', 'at_rest', 'poses')


POSE_PROPERTIES = ('x', 'y', 'rotation', 'shearX', 'shearY', 'scaleX', 'scaleY')
_PROP_INDEX = dict((p, i) for i, p in enumerate(POSE_PROPERTIES))


def masked_bones(bones, mask):
    """The mask's bones plus all their descendants (a set of names)."""
    allowed = set(mask.get('bones') or ())
    for bone in bones:
        parent = bone.get('parent')
        if parent is not None and parent in allowed:
            allowed.add(bone['name'])
    return allowed


def parameter_time(min_, max_, value, duration):
    return min(1, max(0, (value - min_) / (max_ - min_))) * duration


def _mix(a, b, weight):
    return b if weight == 1 else a + (b - a) * weight


def _finite(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def _track_plan(skeleton, anim):
    """(bone name, bone index, prop, prop index, is scale, keys) per bone track, cached per skeleton."""
    tracks = anim['tracks']
    cached = anim.get('_xplan')
    if cached is not None and cached[0] is skeleton and cached[1] is tracks and cached[2] == len(tracks):
        return cached[3]
    plan = []
    for tr in tracks:
        prop = tr['prop']
        plan.append((tr['bone'], skeleton.find_bone_index(tr['bone']), prop, _PROP_INDEX[prop],
                     prop == 'scaleX' or prop == 'scaleY', tr['keys']))
    anim['_xplan'] = (skeleton, tracks, len(tracks), plan)
    return plan


def _deform_track(animation, name):
    deforms = animation.get('deforms')
    if not deforms:
        return None
    return deform_track_map(animation).get(name)


def _deform_matches_length(track, length):
    keys = track['keys']
    if not keys:
        return False
    for k in keys:
        if len(k['offsets']) != length:
            return False
    return True


def _has_layer_track(animation, name):
    if not animation:
        return False
    tracks = animation.get('layerTracks')
    if not tracks:
        return False
    return name in layer_track_map(animation)


_EMPTY_CONSTRAINTS = {}


class ExpressionStack(object):
    def __init__(self, rig, base=None, **options):
        self.rig = rig
        self._clips = []
        self._clip_count = 0
        self._has_constraint_clips = False
        self._has_draw_order_clips = False
        self._has_complete_clip = False
        self._ik = {}
        self._follows = {}
        self._warps = {}
        for c in rig.get('ik') or ():
            self._ik[c['name']] = c
        for c in rig.get('follows') or ():
            self._follows[c['name']] = c
        for w in rig.get('warps') or ():
            self._warps[w['name']] = w
        self._mask_cache = {}
        self._anim_by_name = {}
        self._cached_anim_list = None
        self._cached_anim_len = -1
        self._scratch_layer_state = LayerState(True, [1.0, 1.0, 1.0, 1.0])
        self._scratch_deforms = {}
        self._scratch_warps = {}
        self._scratch_complete_vals = []
        self._scratch_complete_set = []
        self._scratch_constraints = {}
        self._scratch_outgoing_constraints = {}
        self.configure(base, **options)

    # ---- configuration ----

    def _resolve_mask(self, mask):
        key = id(mask)
        cached = self._mask_cache.get(key)
        if cached is None or cached[0] is not mask:
            cached = (mask, masked_bones(self.rig['bones'], mask), set(mask.get('layers') or ()))
            self._mask_cache[key] = cached
        return cached

    def _find_non_looping_animation(self, name):
        animations = self.rig['animations']
        if self._cached_anim_list is not animations or self._cached_anim_len != len(animations):
            by_name = self._anim_by_name
            by_name.clear()
            for a in animations:
                if not a.get('loop') and a['name'] not in by_name:
                    by_name[a['name']] = a
            self._cached_anim_list = animations
            self._cached_anim_len = len(animations)
        found = self._anim_by_name.get(name)
        if found is not None and found['name'] == name and not found.get('loop'):
            return found
        for a in animations:
            if a['name'] == name and not a.get('loop'):
                return a
        return None

    def _push_clip(self, animation, time, clock_offset, weight, mode, complete, at_rest, poses):
        if not (weight > 0):
            return
        mask = animation.get('mask')
        if mask is not None:
            resolved = self._resolve_mask(mask)
            bones = resolved[1]
            layers = resolved[2]
        else:
            bones = None
            layers = None
        idx = self._clip_count
        self._clip_count = idx + 1
        if idx < len(self._clips):
            entry = self._clips[idx]
        else:
            entry = _Clip()
            self._clips.append(entry)
        entry.animation = animation
        entry.time = time
        entry.clock_offset = clock_offset
        entry.weight = weight
        entry.mode = mode
        entry.bones = bones
        entry.layers = layers
        entry.complete = complete
        entry.at_rest = at_rest
        entry.poses = poses
        if complete:
            self._has_complete_clip = True
        if animation.get('constraintTracks'):
            self._has_constraint_clips = True
        if animation.get('drawOrder'):
            self._has_draw_order_clips = True

    def configure(self, base, layers=None, params=None, outgoing=None, outgoing_pose=None,
                  include_parameters=True):
        """Reconfigure this stack in place for reuse across frames. Returns self."""
        self._clip_count = 0
        self._has_constraint_clips = False
        self._has_draw_order_clips = False
        self._has_complete_clip = False
        if base is not None:
            self._push_clip(base, None, 0, 1, 'add', False, False, None)
        if outgoing is not None:
            off = outgoing.clock_offset
            self._push_clip(outgoing.animation, outgoing.time, 0 if off is None else off, outgoing.weight,
                            'replace', True, False, outgoing_pose)
        if layers:
            for layer in layers:
                off = layer.clock_offset
                mode = layer.mode
                self._push_clip(layer.animation, layer.time, 0 if off is None else off, layer.weight,
                                'add' if mode is None else mode, False, False, None)
        rig_params = self.rig.get('parameters')
        if rig_params and include_parameters is not False:
            for p in rig_params:
                pmin = p['min']
                pmax = p['max']
                if not (pmax > pmin):
                    continue
                animation = self._find_non_looping_animation(p['animation'])
                if animation is None:
                    continue
                inp = params.get(p['name']) if params else None
                value = inp if inp is not None and _finite(inp) else p['default']
                # "At its default" within a millionth of the range.
                at_default = abs(value - p['default']) <= abs(pmax - pmin) * 1e-6
                self._push_clip(animation, parameter_time(pmin, pmax, value, animation['duration']), 0, 1,
                                'add', False, at_default, None)
        return self

    # ---- bones ----

    def _apply_bones_to(self, skeleton, pose, time):
        bones = skeleton.bones
        bone_count = len(bones)
        for i in range(bone_count):
            b = bones[i]
            p = pose[i]
            p.x = b['x']
            p.y = b['y']
            p.rotation = b['rotation']
            p.scaleX = b['scaleX']
            p.scaleY = b['scaleY']
            sx = b.get('shearX')
            sy = b.get('shearY')
            p.shearX = 0 if sx is None else sx
            p.shearY = 0 if sy is None else sy
        clips = self._clips
        for ci in range(self._clip_count):
            s = clips[ci]
            weight = 1 if s.weight > 1 else s.weight
            sample_time = s.time if s.time is not None else time + s.clock_offset
            if s.complete:
                poses = s.poses
                if poses is not None and len(poses) == bone_count:
                    for i in range(bone_count):
                        dst = pose[i]
                        src = poses[i]
                        if weight == 1:
                            dst.x = src.x
                            dst.y = src.y
                            dst.rotation = src.rotation
                            dst.shearX = src.shearX
                            dst.shearY = src.shearY
                            dst.scaleX = src.scaleX
                            dst.scaleY = src.scaleY
                        else:
                            dst.x = dst.x + (src.x - dst.x) * weight
                            dst.y = dst.y + (src.y - dst.y) * weight
                            dst.rotation = dst.rotation + (src.rotation - dst.rotation) * weight
                            dst.shearX = dst.shearX + (src.shearX - dst.shearX) * weight
                            dst.shearY = dst.shearY + (src.shearY - dst.shearY) * weight
                            dst.scaleX = dst.scaleX + (src.scaleX - dst.scaleX) * weight
                            dst.scaleY = dst.scaleY + (src.scaleY - dst.scaleY) * weight
                    continue
                t = animation_time(s.animation, sample_time)
                slots = bone_count * 7
                if len(self._scratch_complete_vals) < slots:
                    self._scratch_complete_vals = [0.0] * slots
                    self._scratch_complete_set = [False] * slots
                vals = self._scratch_complete_vals
                is_set = self._scratch_complete_set
                for k in range(slots):
                    is_set[k] = False
                mask_bones = s.bones
                for bone_name, bi, prop, pi, scale, keys in _track_plan(skeleton, s.animation):
                    if not keys or (mask_bones is not None and bone_name not in mask_bones):
                        continue
                    if bi < 0:
                        continue
                    vals[bi * 7 + pi] = sample_keys(keys, t, 0)
                    is_set[bi * 7 + pi] = True
                for i in range(bone_count):
                    bone = bones[i]
                    p = pose[i]
                    base = i * 7
                    for pi in range(7):
                        prop = POSE_PROPERTIES[pi]
                        scale = pi >= 5
                        setup = bone.get(prop)
                        if setup is None:
                            setup = 0
                        v = vals[base + pi] if is_set[base + pi] else (1 if scale else 0)
                        to = setup * v if scale else setup + v
                        setattr(p, prop, _mix(getattr(p, prop), to, weight))
                continue
            t = animation_time(s.animation, sample_time)
            mask_bones = s.bones
            replace = s.mode == 'replace'
            for bone_name, i, prop, pi, scale, keys in _track_plan(skeleton, s.animation):
                if not keys or (mask_bones is not None and bone_name not in mask_bones):
                    continue
                if i < 0:
                    continue
                value = sample_keys(keys, t, 1 if scale else 0)
                p = pose[i]
                if replace:
                    setup = bones[i].get(prop)
                    if setup is None:
                        setup = 0
                    setattr(p, prop, _mix(getattr(p, prop), setup * value if scale else setup + value, weight))
                elif scale:
                    setattr(p, prop, getattr(p, prop) * _mix(1, value, weight))
                else:
                    setattr(p, prop, getattr(p, prop) + value * weight)

    def apply_bones(self, skeleton, time):
        self._apply_bones_to(skeleton, skeleton.pose, time)
        skeleton.update_world_transforms()

    def sample_bone_pose(self, skeleton, time, out):
        """Sample this stack's local bone poses into `out` (list of BonePose) without mutating `skeleton`."""
        self._apply_bones_to(skeleton, out, time)

    # ---- constraints ----

    def _sample_animation_constraints(self, animation, sample_time, mask_bones, weight, result):
        tracks = animation.get('constraintTracks')
        if not tracks:
            return
        t = animation_time(animation, sample_time)
        for track in tracks:
            prop = track['prop']
            name = track['constraint']
            ik = self._ik.get(name) if prop == 'mix' else None
            follow = self._follows.get(name) if prop != 'mix' else None
            owner = ik if ik is not None else follow
            if owner is None:
                continue
            bones = owner.get('bones')
            if bones is None:
                continue
            if mask_bones is not None:
                masked_out = False
                for b in bones:
                    if b not in mask_bones:
                        masked_out = True
                        break
                if masked_out:
                    continue
            state = result.get(name)
            if state is None:
                state = ConstraintSample()
                result[name] = state
            value = sample_mix(track.get('keys'), t)
            if value is not None:
                setup = ik.get('mix') if prop == 'mix' else follow['mix'].get(prop)
                cur = state.mixes.get(prop)
                state.mixes[prop] = _mix(setup if cur is None else cur, value, weight)
            if ik is not None and weight >= 0.5:
                flags = track.get('flags')
                bend = sample_ik_flag(flags, t, 'bend')
                stretch = sample_ik_flag(flags, t, 'stretch')
                compress = sample_ik_flag(flags, t, 'compress')
                if bend is not None:
                    state.flags['bend'] = bend
                if stretch is not None:
                    state.flags['stretch'] = stretch
                if compress is not None:
                    state.flags['compress'] = compress

    def constraint_samples(self, time):
        """
        Constraint name -> ConstraintSample (mixes, flags) at `time`. The returned dict is reused
        across calls (do not keep or mutate it).
        """
        if ((not self._has_constraint_clips and not self._has_complete_clip)
                or (not self._ik and not self._follows)):
            return _EMPTY_CONSTRAINTS
        result = self._scratch_constraints
        result.clear()
        clips = self._clips
        for ci in range(self._clip_count):
            s = clips[ci]
            weight = 1 if s.weight > 1 else s.weight
            sample_time = s.time if s.time is not None else time + s.clock_offset
            if s.complete:
                outgoing = self._scratch_outgoing_constraints
                outgoing.clear()
                self._sample_animation_constraints(s.animation, sample_time, s.bones, 1, outgoing)
                if not result and not outgoing:
                    continue
                names = list(result.keys())
                for name in outgoing:
                    if name not in result:
                        names.append(name)
                for name in names:
                    ik = self._ik.get(name)
                    follow = self._follows.get(name)
                    frm = result.get(name)
                    if frm is None:
                        frm = ConstraintSample()
                    to = outgoing.get(name)
                    if ik is not None:
                        a = frm.mixes.get('mix')
                        b = to.mixes.get('mix') if to is not None else None
                        setup = ik.get('mix')
                        frm.mixes['mix'] = _mix(setup if a is None else a, setup if b is None else b, weight)
                        if weight >= 0.5:
                            flags = {}
                            for flag in ('bend', 'stretch', 'compress'):
                                v = to.flags.get(flag) if to is not None else None
                                if v is None:
                                    v = ik.get(flag)
                                if v is not None:
                                    flags[flag] = v
                            frm.flags = flags
                    elif follow is not None:
                        fmix = follow['mix']
                        for prop in FOLLOW_MIX_PROPERTIES:
                            a = frm.mixes.get(prop)
                            b = to.mixes.get(prop) if to is not None else None
                            setup = fmix.get(prop)
                            frm.mixes[prop] = _mix(setup if a is None else a, setup if b is None else b, weight)
                    result[name] = frm
                continue
            self._sample_animation_constraints(s.animation, sample_time, s.bones, weight, result)
        return result

    # ---- layers ----

    def layer_state(self, name, time, visible, color, out):
        """Visibility and colour of layer `name` (base `visible`, base `color` or None) into `out` (LayerState)."""
        sample_layer_state(None, name, time, visible, color, out)
        nxt = self._scratch_layer_state
        out_color = out.color
        nc = nxt.color
        clips = self._clips
        for ci in range(self._clip_count):
            s = clips[ci]
            if s.at_rest:
                continue
            animation = s.animation if (s.layers is None or name in s.layers) else None
            if not s.complete and not _has_layer_track(animation, name):
                continue
            weight = 1 if s.weight > 1 else s.weight
            sample_time = s.time if s.time is not None else time + s.clock_offset
            if s.complete:
                sample_layer_state(animation, name, sample_time, visible, color, nxt)
            else:
                sample_layer_state(animation, name, sample_time, out.visible, out_color, nxt)
            if weight >= 0.5:
                out.visible = nxt.visible
            for i in range(4):
                out_color[i] = _mix(out_color[i], nc[i], weight)

    def deform(self, name, time, out):
        """Blended deform offsets of layer `name` into `out` (list); False when no clip deforms it."""
        found = False
        nxt = None
        length = len(out)
        clips = self._clips
        for ci in range(self._clip_count):
            s = clips[ci]
            track = _deform_track(s.animation, name) if (s.layers is None or name in s.layers) else None
            weight = 1 if s.weight > 1 else s.weight
            if track is None or not _deform_matches_length(track, length):
                if not s.complete or not found:
                    continue
                for i in range(length):
                    out[i] = _mix(out[i], 0, weight)
                continue
            if nxt is None:
                nxt = self._scratch_deforms.get(length)
                if nxt is None:
                    nxt = [0.0] * length
                    self._scratch_deforms[length] = nxt
            sample_time = s.time if s.time is not None else time + s.clock_offset
            if not sample_layer_deform(s.animation, name, sample_time, nxt):
                continue
            if not found:
                for i in range(length):
                    out[i] = 0.0
            found = True
            if s.mode == 'add':
                for i in range(length):
                    out[i] += nxt[i] * weight
            elif weight == 1:
                out[:] = nxt
            else:
                for i in range(length):
                    o = out[i]
                    out[i] = o + (nxt[i] - o) * weight
        return found

    def warp(self, name, time, out):
        """Blended warp deltas of warp `name` into `out` (list); False when no clip animates it."""
        found = False
        nxt = None
        length = len(out)
        definition = self._warps.get(name)
        clips = self._clips
        for ci in range(self._clip_count):
            s = clips[ci]
            masked_out = False
            if s.layers is not None and definition is not None:
                for layer in definition['layers']:
                    if layer not in s.layers:
                        masked_out = True
                        break
            track = None
            if not masked_out:
                warps = s.animation.get('warps')
                if warps:
                    track = warps.get(name)
            weight = 1 if s.weight > 1 else s.weight
            valid = False
            if track and track['keys']:
                valid = True
                for k in track['keys']:
                    if len(k['deltas']) != length:
                        valid = False
                        break
            if not valid:
                if not s.complete or not found:
                    continue
                for i in range(length):
                    out[i] = _mix(out[i], 0, weight)
                continue
            if nxt is None:
                nxt = self._scratch_warps.get(length)
                if nxt is None:
                    nxt = [0.0] * length
                    self._scratch_warps[length] = nxt
            sample_time = s.time if s.time is not None else time + s.clock_offset
            if not sample_animation_warp(s.animation, name, sample_time, nxt):
                continue
            if not found:
                for i in range(length):
                    out[i] = 0.0
            found = True
            if s.mode == 'add':
                for i in range(length):
                    out[i] += nxt[i] * weight
            elif weight == 1:
                out[:] = nxt
            else:
                for i in range(length):
                    o = out[i]
                    out[i] = o + (nxt[i] - o) * weight
        return found

    def draw_order(self, time):
        """The layer draw order at `time` (list of names), or None for the rig's own order."""
        if not self._has_draw_order_clips and not self._has_complete_clip:
            return None
        order = None
        clips = self._clips
        for ci in range(self._clip_count):
            s = clips[ci]
            weight = 1 if s.weight > 1 else s.weight
            if weight < 0.5 or s.at_rest:
                continue
            sample_time = s.time if s.time is not None else time + s.clock_offset
            keyed = sample_draw_order(s.animation, sample_time)
            if s.complete:
                order = None
            if keyed is None:
                continue
            layers = s.layers
            if layers is None:
                order = keyed
            else:
                # Keep all unmasked positions fixed; only permute the selected entries.
                selected = [n for n in keyed if n in layers]
                base = order if order is not None else [l['name'] for l in self.rig['layers']]
                result = []
                i = 0
                n_sel = len(selected)
                for n in base:
                    if n in layers:
                        result.append(selected[i] if i < n_sel else n)
                        i += 1
                    else:
                        result.append(n)
                order = result
        return order
