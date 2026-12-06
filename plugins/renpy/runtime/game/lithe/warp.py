# 2D warp / cage deformers (topology-independent FFD lattices). Port of Lithe's src/core/warp.ts.
#
# A warp is {'name', 'parent'?, 'layers', 'x', 'y', 'width', 'height', 'cols', 'rows',
# 'falloff'?, 'order'?}; an animation's 'warps' maps warp name -> {'keys': [{'time', 'deltas',
# 'curve'?}, ...]} with deltas a flat [dx, dy] list per control point (cols * rows * 2).

import functools
import math

from .animation import animation_time, eval_curve

MIN_WARP_GRID = 2
MAX_WARP_GRID = 16

_NAN = float('nan')


def warp_delta_length(warp):
    """Expected flat length of a warp key's deltas: cols * rows * 2."""
    return warp['cols'] * warp['rows'] * 2


def _finite_number(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def ordered_warps(warps):
    """
    Warps in evaluation order: finite 'order' ascending (ties by array order), followed by warps
    without 'order' in declaration order.
    """
    if not warps:
        return []
    indexed = list(enumerate(warps))

    def cmp(a, b):
        ao = a[1].get('order')
        bo = b[1].get('order')
        a_has = _finite_number(ao)
        b_has = _finite_number(bo)
        if a_has and b_has:
            d = ao - bo
            return d if d != 0 else a[0] - b[0]
        if a_has:
            return -1
        if b_has:
            return 1
        return a[0] - b[0]

    def key_cmp(a, b):
        d = cmp(a, b)
        return -1 if d < 0 else (1 if d > 0 else 0)

    indexed.sort(key=functools.cmp_to_key(key_cmp))
    return [w for _, w in indexed]


def _copy_into(out, src, length):
    if len(src) == length:
        out[:] = src
    else:
        n = len(src)
        for i in range(length):
            out[i] = src[i] if i < n else _NAN


def sample_warp_track(track, time, out):
    """Sample a warp track at `time` (already wrapped/clamped) into `out`; empty tracks write zeros."""
    keys = track['keys']
    n = len(keys)
    length = len(out)
    if n == 0:
        for i in range(length):
            out[i] = 0.0
        return
    if n == 1 or time <= keys[0]['time']:
        _copy_into(out, keys[0]['deltas'], length)
        return
    if time >= keys[n - 1]['time']:
        _copy_into(out, keys[n - 1]['deltas'], length)
        return
    lo = 0
    hi = n - 1
    while hi - lo > 1:
        mid = (lo + hi) >> 1
        if keys[mid]['time'] <= time:
            lo = mid
        else:
            hi = mid
    k0 = keys[lo]
    k1 = keys[lo + 1]
    span = k1['time'] - k0['time']
    a = k0['deltas']
    b = k1['deltas']
    if span <= 0:
        _copy_into(out, b, length)
        return
    e = eval_curve(k0.get('curve'), (time - k0['time']) / span)
    for i in range(length):
        ai = a[i]
        out[i] = ai + (b[i] - ai) * e


def sample_animation_warp(anim, warp_name, time, out):
    """
    Sample one warp's track from an animation at `time` (loop wrap / non-loop clamp). Returns
    False and leaves `out` untouched when the animation has no valid track for `warp_name`.
    """
    if not anim:
        return False
    warps = anim.get('warps')
    if not warps:
        return False
    track = warps.get(warp_name)
    if not track:
        return False
    keys = track['keys']
    if not keys:
        return False
    length = len(out)
    for k in keys:
        if len(k['deltas']) != length:
            return False
    sample_warp_track(track, animation_time(anim, time), out)
    return True


def _eval_row(deltas, cols, r, ix, vx0, vx1, vx2, vx3, out):
    row_base = r * cols
    i1 = (row_base + ix) << 1
    i2 = (row_base + ix + 1) << 1
    p1x = deltas[i1]
    p1y = deltas[i1 + 1]
    p2x = deltas[i2]
    p2y = deltas[i2 + 1]
    if ix > 0:
        i0 = (row_base + ix - 1) << 1
        p0x = deltas[i0]
        p0y = deltas[i0 + 1]
    else:
        p0x = 2 * p1x - p2x
        p0y = 2 * p1y - p2y
    if ix + 2 < cols:
        i3 = (row_base + ix + 2) << 1
        p3x = deltas[i3]
        p3y = deltas[i3 + 1]
    else:
        p3x = 2 * p2x - p1x
        p3y = 2 * p2y - p1y
    out[0] = vx0 * p0x + vx1 * p1x + vx2 * p2x + vx3 * p3x
    out[1] = vx0 * p0y + vx1 * p1y + vx2 * p2y + vx3 * p3y


_H0 = [0.0, 0.0]
_H1 = [0.0, 0.0]
_H2 = [0.0, 0.0]
_H3 = [0.0, 0.0]


def eval_bicubic_displacement(deltas, cols, rows, u, v, out):
    """Bicubic Catmull-Rom displacement at normalised cage coordinates (u, v); writes [dx, dy] into `out`."""
    uc = 0 if u <= 0 else (1 if u >= 1 else u)
    vc = 0 if v <= 0 else (1 if v >= 1 else v)

    sx = uc * (cols - 1)
    sy = vc * (rows - 1)
    ix = cols - 2 if sx >= cols - 1 else int(math.floor(sx))
    iy = rows - 2 if sy >= rows - 1 else int(math.floor(sy))
    fx = sx - ix
    fy = sy - iy

    fx2 = fx * fx
    fx3 = fx2 * fx
    vx0 = 0.5 * (-fx + 2 * fx2 - fx3)
    vx1 = 0.5 * (2 - 5 * fx2 + 3 * fx3)
    vx2 = 0.5 * (fx + 4 * fx2 - 3 * fx3)
    vx3 = 0.5 * (-fx2 + fx3)

    fy2 = fy * fy
    fy3 = fy2 * fy
    vy0 = 0.5 * (-fy + 2 * fy2 - fy3)
    vy1 = 0.5 * (2 - 5 * fy2 + 3 * fy3)
    vy2 = 0.5 * (fy + 4 * fy2 - 3 * fy3)
    vy3 = 0.5 * (-fy2 + fy3)

    h0 = _H0
    h1 = _H1
    h2 = _H2
    h3 = _H3
    _eval_row(deltas, cols, iy, ix, vx0, vx1, vx2, vx3, h1)
    _eval_row(deltas, cols, iy + 1, ix, vx0, vx1, vx2, vx3, h2)
    if iy > 0:
        _eval_row(deltas, cols, iy - 1, ix, vx0, vx1, vx2, vx3, h0)
    else:
        h0[0] = 2 * h1[0] - h2[0]
        h0[1] = 2 * h1[1] - h2[1]
    if iy + 2 < rows:
        _eval_row(deltas, cols, iy + 2, ix, vx0, vx1, vx2, vx3, h3)
    else:
        h3[0] = 2 * h2[0] - h1[0]
        h3[1] = 2 * h2[1] - h1[1]

    out[0] = vy0 * h0[0] + vy1 * h1[0] + vy2 * h2[0] + vy3 * h3[0]
    out[1] = vy0 * h0[1] + vy1 * h1[1] + vy2 * h2[1] + vy3 * h3[1]


def eval_warp_at_local(warp, deltas, local_x, local_y, out=None):
    """
    Cage-local displacement [dx, dy] for a point in setup cage space, including the optional
    smooth outside-cage falloff. Writes into and returns `out` (a new list when None).
    """
    if out is None:
        out = [0.0, 0.0]
    x = warp['x']
    y = warp['y']
    width = warp['width']
    height = warp['height']
    cols = warp['cols']
    rows = warp['rows']
    if not (width > 0) or not (height > 0) or cols < MIN_WARP_GRID or rows < MIN_WARP_GRID:
        out[0] = 0
        out[1] = 0
        return out
    falloff = warp.get('falloff')
    if falloff is None:
        falloff = 0
    weight = 1
    if falloff > 0:
        ex = x - local_x if local_x < x else (local_x - (x + width) if local_x > x + width else 0)
        ey = y - local_y if local_y < y else (local_y - (y + height) if local_y > y + height else 0)
        if ex > 0 or ey > 0:
            dist = math.hypot(ex, ey)
            if dist >= falloff:
                out[0] = 0
                out[1] = 0
                return out
            s = 1 - dist / falloff
            weight = s * s * (3 - 2 * s)
    u = (local_x - x) / width
    v = (local_y - y) / height
    eval_bicubic_displacement(deltas, cols, rows, u, v, out)
    out[0] *= weight
    out[1] *= weight
    return out


_DISP = [0.0, 0.0]


def apply_warp_deform(warp, deltas, skeleton, positions):
    """
    Apply one warp cage's control-point `deltas` to already-skinned rig-space `positions` (flat
    [x0, y0, ...] list) in place. With warp 'parent' set, the cage rides on that bone's world
    delta from setup (skeleton.skin[bone]).
    """
    expected = warp['cols'] * warp['rows'] * 2
    if len(deltas) != expected or not (warp['width'] > 0) or not (warp['height'] > 0):
        return
    # Fast skip when all control-point deltas are zero.
    non_zero = False
    for d in deltas:
        if d != 0:
            non_zero = True
            break
    if not non_zero:
        return

    x = warp['x']
    y = warp['y']
    width = warp['width']
    height = warp['height']
    cols = warp['cols']
    rows = warp['rows']
    inv_w = 1 / width
    inv_h = 1 / height
    x1 = x + width
    y1 = y + height
    falloff = warp.get('falloff')
    if falloff is None:
        falloff = 0
    count = len(positions) >> 1
    hypot = math.hypot
    bicubic = eval_bicubic_displacement
    disp = _DISP

    parent = warp.get('parent')
    if parent is not None:
        bi = skeleton.find_bone_index(parent)
        if bi < 0:
            return
        m = skeleton.skin[bi]
        ma, mb, mc, md, mtx, mty = m[0], m[1], m[2], m[3], m[4], m[5]
        det = ma * md - mb * mc
        if det == 0 or not math.isfinite(det):
            return
        inv_det = 1 / det
        ia = md * inv_det
        ib = -mb * inv_det
        ic = -mc * inv_det
        idd = ma * inv_det
        itx = -(ia * mtx + ic * mty)
        ity = -(ib * mtx + idd * mty)
        for v in range(count):
            v2 = v << 1
            vx = positions[v2]
            vy = positions[v2 + 1]
            lx = ia * vx + ic * vy + itx
            ly = ib * vx + idd * vy + ity
            weight = 1
            if falloff > 0:
                ex = x - lx if lx < x else (lx - x1 if lx > x1 else 0)
                ey = y - ly if ly < y else (ly - y1 if ly > y1 else 0)
                if ex > 0 or ey > 0:
                    dist = hypot(ex, ey)
                    if dist >= falloff:
                        continue
                    s = 1 - dist / falloff
                    weight = s * s * (3 - 2 * s)
            bicubic(deltas, cols, rows, (lx - x) * inv_w, (ly - y) * inv_h, disp)
            dx = disp[0] * weight
            dy = disp[1] * weight
            positions[v2] = vx + ma * dx + mc * dy
            positions[v2 + 1] = vy + mb * dx + md * dy
        return

    for v in range(count):
        v2 = v << 1
        vx = positions[v2]
        vy = positions[v2 + 1]
        weight = 1
        if falloff > 0:
            ex = x - vx if vx < x else (vx - x1 if vx > x1 else 0)
            ey = y - vy if vy < y else (vy - y1 if vy > y1 else 0)
            if ex > 0 or ey > 0:
                dist = hypot(ex, ey)
                if dist >= falloff:
                    continue
                s = 1 - dist / falloff
                weight = s * s * (3 - 2 * s)
        bicubic(deltas, cols, rows, (vx - x) * inv_w, (vy - y) * inv_h, disp)
        positions[v2] = vx + disp[0] * weight
        positions[v2 + 1] = vy + disp[1] * weight


class WarpEvaluator(object):
    """
    Reusable warp evaluator for a rig: pre-sorts warps by 'order', caches per-layer warp lists and
    per-warp delta buffers. Call sample_frame once per frame, then apply_layer per layer.
    """

    def __init__(self, rig):
        self.ordered = ordered_warps(rig.get('warps'))
        self.buffers = [[0.0] * warp_delta_length(w) for w in self.ordered]
        self.active = [False] * len(self.ordered)
        self.by_layer = {}
        for i, w in enumerate(self.ordered):
            for name in w['layers']:
                lst = self.by_layer.get(name)
                if lst is None:
                    lst = []
                    self.by_layer[name] = lst
                lst.append(i)

    @property
    def has_warps(self):
        return len(self.ordered) > 0

    def sample_frame(self, anim, time, expression=None):
        """Sample all warps for the frame from an ExpressionStack (`expression`) or one animation."""
        ordered = self.ordered
        buffers = self.buffers
        active = self.active
        for i in range(len(ordered)):
            name = ordered[i]['name']
            buf = buffers[i]
            if expression is not None:
                hit = expression.warp(name, time, buf)
            else:
                hit = sample_animation_warp(anim, name, time, buf)
            active[i] = bool(hit)

    def apply_layer(self, layer_name, skeleton, positions):
        """Apply all active warps targeting `layer_name` (in evaluation order) to `positions` in place."""
        indices = self.by_layer.get(layer_name)
        if not indices:
            return
        for i in indices:
            if not self.active[i]:
                continue
            apply_warp_deform(self.ordered[i], self.buffers[i], skeleton, positions)
