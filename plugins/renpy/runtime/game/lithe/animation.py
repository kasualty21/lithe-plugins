# Curves, key sampling and applying a clip's bone tracks. Port of Lithe's src/core/animation.ts.
#
# A key list is a list of dicts {'t': seconds, 'v': value, 'curve'?: 'linear' | 'stepped' | [cx1, cy1, cx2, cy2]}.

import math


def eval_curve(curve, t):
    """Eased progress for 0..1 linear progress `t` between two keys (CSS cubic-bezier semantics)."""
    if curve is None or curve == 'linear':
        return t
    if curve == 'stepped':
        return 0.0 if t < 1 else 1.0
    if t <= 0:
        return 0.0
    if t >= 1:
        return 1.0
    x1, y1, x2, y2 = curve[0], curve[1], curve[2], curve[3]
    cx = 3 * x1
    bx = 3 * (x2 - x1) - cx
    ax = 1 - cx - bx
    cy = 3 * y1
    by = 3 * (y2 - y1) - cy
    ay = 1 - cy - by

    s = t
    solved = False
    for _ in range(8):
        err = ((ax * s + bx) * s + cx) * s - t
        if -1e-7 < err < 1e-7:
            solved = True
            break
        d = (3 * ax * s + 2 * bx) * s + cx
        if -1e-6 < d < 1e-6:
            break
        s -= err / d
        if s < 0 or s > 1:
            break
    if not solved:
        lo = 0.0
        hi = 1.0
        s = t
        for _ in range(60):
            xs = ((ax * s + bx) * s + cx) * s
            err = xs - t
            if -1e-7 < err < 1e-7:
                break
            if xs < t:
                lo = s
            else:
                hi = s
            s = (lo + hi) * 0.5
    return ((ay * s + by) * s + cy) * s


def sample_keys(keys, time, fallback):
    """Sample a sorted key list at `time`; clamps outside the keys; `fallback` for an empty list."""
    n = len(keys)
    if n == 0:
        return fallback
    if time <= keys[0]['t']:
        return keys[0]['v']
    if time >= keys[n - 1]['t']:
        return keys[n - 1]['v']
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
    if span <= 0:
        return k1['v']
    e = eval_curve(k0.get('curve'), (time - k0['t']) / span)
    return k0['v'] + (k1['v'] - k0['v']) * e


def js_mod(a, b):
    """JavaScript's % (the sign follows the dividend)."""
    return math.fmod(a, b)


def animation_time(anim, time):
    duration = anim['duration']
    if duration <= 0:
        return 0.0
    if anim.get('loop'):
        return js_mod(js_mod(time, duration) + duration, duration)
    return min(max(time, 0.0), duration)


ROTATION, X, Y, SHEAR_X, SHEAR_Y, SCALE_X, SCALE_Y = range(7)
PROP_CODES = {
    'rotation': ROTATION, 'x': X, 'y': Y, 'shearX': SHEAR_X, 'shearY': SHEAR_Y, 'scaleX': SCALE_X, 'scaleY': SCALE_Y,
}


def track_plan(skeleton, anim):
    """(bone index, prop code, keys) per track, cached on the animation dict."""
    cache = anim.get('_plan')
    if cache is not None and cache[0] is skeleton:
        return cache[1]
    plan = []
    for tr in anim['tracks']:
        plan.append((skeleton.find_bone_index(tr['bone']), PROP_CODES[tr['prop']], tr['keys']))
    anim['_plan'] = (skeleton, plan)
    return plan


def apply_tracks(skeleton, anim, t):
    """Apply the bone tracks at clip time `t` on top of the current local pose (setup-relative values)."""
    poses = skeleton.pose
    for idx, code, keys in track_plan(skeleton, anim):
        if not keys or idx < 0:
            continue
        pose = poses[idx]
        if code == ROTATION:
            pose.rotation += sample_keys(keys, t, 0.0)
        elif code == X:
            pose.x += sample_keys(keys, t, 0.0)
        elif code == Y:
            pose.y += sample_keys(keys, t, 0.0)
        elif code == SHEAR_X:
            pose.shearX += sample_keys(keys, t, 0.0)
        elif code == SHEAR_Y:
            pose.shearY += sample_keys(keys, t, 0.0)
        elif code == SCALE_X:
            pose.scaleX *= sample_keys(keys, t, 1.0)
        else:
            pose.scaleY *= sample_keys(keys, t, 1.0)


def apply_animation(skeleton, anim, time):
    """
    Pose the skeleton from an animation at `time` (seconds): reset to setup, apply each track
    (added for rotation/x/y/shear, multiplied for scale), then update world transforms.
    Tracks naming unknown bones are ignored.
    """
    t = animation_time(anim, time)
    skeleton.set_to_setup_pose()
    apply_tracks(skeleton, anim, t)
    skeleton.update_world_transforms()
