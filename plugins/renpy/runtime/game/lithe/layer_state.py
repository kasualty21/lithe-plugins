# Per-layer animated state: visibility, colour and draw order, plus skins. Port of Lithe's
# src/core/layerState.ts and src/core/skin.ts. Per-frame functions allocate nothing beyond what
# the caller passes in.

from .animation import eval_curve, js_mod


class LayerState(object):
    """A layer's state at one moment. `color` is a list of 4 floats written in place."""

    __slots__ = ('visible', 'color')

    def __init__(self, visible=True, color=None):
        self.visible = visible
        self.color = [1.0, 1.0, 1.0, 1.0] if color is None else color

    def __repr__(self):
        return 'LayerState(visible=%r, color=%r)' % (self.visible, self.color)


# ---- skins (skin.ts) ----

def skin_names(rig):
    """Names of the rig's skins, in order."""
    return [s['name'] for s in (rig.get('skins') or [])]


def _skin_overrides(rig, skin):
    if skin is None:
        return {}
    found = None
    for s in rig.get('skins') or []:
        if s['name'] == skin:
            found = s
            break
    if found is None:
        names = skin_names(rig)
        raise ValueError('unknown skin "%s". Skins: %s' % (skin, ', '.join(names) if names else '(none)'))
    return found.get('layers') or {}


def _first(a, b, default):
    if a is not None:
        return a
    if b is not None:
        return b
    return default


def resolve_skin(rig, skin=None):
    """
    The layers to draw for a skin, in draw order, with the skin's overrides applied (shallow
    copies without 'visible'). skin None: the rig's own layers minus those with visible False.
    Unknown skin names raise ValueError listing the skins.
    """
    overrides = _skin_overrides(rig, skin)
    out = []
    for layer in rig['layers']:
        o = overrides.get(layer['name'])
        visible = _first(o.get('visible') if o is not None else None, layer.get('visible'), True)
        if not visible:
            continue
        copy = dict(layer)
        copy.pop('visible', None)
        if o is not None and o.get('image') is not None:
            copy['image'] = o['image']
        out.append(copy)
    return out


def layers_for_skin(rig, skin=None, include_hidden=False):
    """
    The layers a loader must prepare for a skin: every layer visible in the skin plus every layer
    some animation's visibility track can turn on, in rig order, with the skin's image override
    applied. Returns a list of dicts {'data': layer copy without 'visible', 'baseVisible': bool}.
    """
    overrides = _skin_overrides(rig, skin)
    activated = set()
    for anim in rig.get('animations') or []:
        for track in anim.get('layerTracks') or []:
            vis = track.get('visible')
            if vis and any(k['v'] for k in vis):
                activated.add(track['layer'])
    out = []
    for layer in rig['layers']:
        o = overrides.get(layer['name'])
        base_visible = _first(o.get('visible') if o is not None else None, layer.get('visible'), True)
        if not include_hidden and not base_visible and layer['name'] not in activated:
            continue
        data = dict(layer)
        data.pop('visible', None)
        if o is not None and o.get('image') is not None:
            data['image'] = o['image']
        out.append({'data': data, 'baseVisible': base_visible})
    return out


# ---- per-frame sampling ----

def layer_track_map(anim):
    """Layer name -> first layer track for it, cached on the animation dict."""
    lst = anim['layerTracks']
    cached = anim.get('_layer_track_map')
    if cached is not None and cached[0] is lst and cached[1] == len(lst):
        return cached[2]
    m = {}
    for tr in lst:
        layer = tr['layer']
        if layer not in m:
            m[layer] = tr
    anim['_layer_track_map'] = (lst, len(lst), m)
    return m


def _anim_time(anim, time):
    duration = anim['duration']
    if duration <= 0:
        return 0
    if anim.get('loop'):
        return js_mod(js_mod(time, duration) + duration, duration)
    return min(max(time, 0), duration)


def sample_layer_state(anim, layer_name, time, base_visible, base_color, out):
    """
    State of one layer at `time` of `anim` (loop wraps, otherwise clamps; no animation = base
    state). Visibility: the latest key at or before the time, else `base_visible`. Colour:
    interpolated colour keys when the track has some, else `base_color` (default [1, 1, 1, 1]).
    Writes into `out` (a LayerState) and returns it.
    """
    visible = base_visible
    c = out.color
    if base_color is not None:
        c[0] = base_color[0]
        c[1] = base_color[1]
        c[2] = base_color[2]
        c[3] = base_color[3]
    else:
        c[0] = 1
        c[1] = 1
        c[2] = 1
        c[3] = 1
    track = None
    if anim and anim.get('layerTracks'):
        track = layer_track_map(anim).get(layer_name)
    if track is not None:
        t = _anim_time(anim, time)
        vk = track.get('visible')
        if vk and t >= vk[0]['t']:
            lo = 0
            hi = len(vk) - 1
            while lo < hi:
                mid = (lo + hi + 1) >> 1
                if vk[mid]['t'] <= t:
                    lo = mid
                else:
                    hi = mid - 1
            visible = vk[lo]['v']
        ck = track.get('color')
        n = len(ck) if ck else 0
        if n > 0:
            if t <= ck[0]['t']:
                _copy4(c, ck[0]['v'])
            elif t >= ck[n - 1]['t']:
                _copy4(c, ck[n - 1]['v'])
            else:
                lo = 0
                hi = n - 1
                while hi - lo > 1:
                    mid = (lo + hi) >> 1
                    if ck[mid]['t'] <= t:
                        lo = mid
                    else:
                        hi = mid
                k0 = ck[lo]
                k1 = ck[lo + 1]
                span = k1['t'] - k0['t']
                if span <= 0:
                    _copy4(c, k1['v'])
                else:
                    e = eval_curve(k0.get('curve'), (t - k0['t']) / span)
                    a = k0['v']
                    b = k1['v']
                    for i in range(4):
                        c[i] = a[i] + (b[i] - a[i]) * e
    out.visible = visible
    return out


def _copy4(dst, src):
    dst[0] = src[0]
    dst[1] = src[1]
    dst[2] = src[2]
    dst[3] = src[3]


def sample_draw_order(anim, time):
    """
    The draw order at `time`: the 'order' list of the latest draw-order key at or before the
    time, or None when the animation has none in effect (use the rig's own order). Returns the
    key's list itself (do not mutate it).
    """
    if not anim:
        return None
    keys = anim.get('drawOrder')
    if not keys:
        return None
    t = _anim_time(anim, time)
    if t < keys[0]['t']:
        return None
    lo = 0
    hi = len(keys) - 1
    while lo < hi:
        mid = (lo + hi + 1) >> 1
        if keys[mid]['t'] <= t:
            lo = mid
        else:
            hi = mid - 1
    return keys[lo]['order']
