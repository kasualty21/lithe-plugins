# Mesh deformation ("deform keys"): per-vertex offsets animated over time. Port of the runtime
# part of Lithe's src/core/deform.ts (the editor-side applyDeformEdits is not ported).
#
# A deform track is {'layer': name, 'keys': [{'t', 'offsets': [dx0, dy0, ...], 'curve'?}, ...]}.

from .animation import eval_curve, js_mod

_NAN = float('nan')


def _copy_into(out, src, length):
    # out[i] = src[i] without ever changing len(out) (a short src reads as NaN, like a TS typed array).
    if len(src) == length:
        out[:] = src
    else:
        n = len(src)
        for i in range(length):
            out[i] = src[i] if i < n else _NAN


def sample_deform(track, time, out):
    """
    Interpolated offsets of a track at `time` (already wrapped/clamped by the caller), written
    into `out`. A track with no keys writes zeros. len(out) must equal the keys' offsets length.
    """
    keys = track['keys']
    n = len(keys)
    length = len(out)
    if n == 0:
        for i in range(length):
            out[i] = 0.0
        return
    if n == 1 or time <= keys[0]['t']:
        _copy_into(out, keys[0]['offsets'], length)
        return
    if time >= keys[n - 1]['t']:
        _copy_into(out, keys[n - 1]['offsets'], length)
        return
    lo = 0
    hi = n - 1
    while hi - lo > 1:
        mid = (lo + hi) >> 1
        if keys[mid]['t'] <= time:
            lo = mid
        else:
            hi = mid
    k0 = keys[lo]
    k1 = keys[lo + 1]
    span = k1['t'] - k0['t']
    a = k0['offsets']
    b = k1['offsets']
    if span <= 0:
        _copy_into(out, b, length)
        return
    e = eval_curve(k0.get('curve'), (time - k0['t']) / span)
    for i in range(length):
        ai = a[i]
        out[i] = ai + (b[i] - ai) * e


def deform_track_map(anim):
    """Layer name -> first deform track for it, cached on the animation dict."""
    lst = anim['deforms']
    cached = anim.get('_deform_map')
    if cached is not None and cached[0] is lst and cached[1] == len(lst):
        return cached[2]
    m = {}
    for tr in lst:
        layer = tr['layer']
        if layer not in m:
            m[layer] = tr
    anim['_deform_map'] = (lst, len(lst), m)
    return m


def sample_layer_deform(anim, layer_name, time, out):
    """
    Offsets for one layer at `time` of an animation (loop wraps into [0, duration), otherwise
    clamps to [0, duration]). Returns False and leaves `out` untouched when there is no animation
    or no deform track for the layer; otherwise fills `out` and returns True.
    """
    if not anim or not anim.get('deforms'):
        return False
    track = deform_track_map(anim).get(layer_name)
    if track is None:
        return False
    t = time
    duration = anim['duration']
    if duration <= 0:
        t = 0
    elif anim.get('loop'):
        t = js_mod(js_mod(t, duration) + duration, duration)
    else:
        t = min(max(t, 0), duration)
    sample_deform(track, t, out)
    return True
