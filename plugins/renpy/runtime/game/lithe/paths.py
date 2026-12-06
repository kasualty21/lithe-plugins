# Paths and path constraints (see PathData / PathConstraintData in Lithe's types.ts). Port of
# src/core/path.ts.

import json
import math

# Default number of straight segments per span between two path points.
PATH_SAMPLES_PER_SPAN = 16

RAD_TO_DEG = 180.0 / math.pi
_fmod = math.fmod
_hypot = math.hypot
_atan2 = math.atan2


def _wrap(a):
    r = _fmod(a, 360)
    if r > 180:
        r -= 360
    elif r <= -180:
        r += 360
    return r


def _fill_polyline(cp, n, samples, out):
    """Fill `out` with the Catmull-Rom polyline through the control points `cp` (flat xy, n points)."""
    o = 0
    for i in range(n - 1):
        i0 = i - 1 if i > 0 else i
        i3 = i + 2 if i + 2 < n else i + 1
        x0 = cp[i0 * 2]
        y0 = cp[i0 * 2 + 1]
        x1 = cp[i * 2]
        y1 = cp[i * 2 + 1]
        x2 = cp[i * 2 + 2]
        y2 = cp[i * 2 + 3]
        x3 = cp[i3 * 2]
        y3 = cp[i3 * 2 + 1]
        # Per-span polynomial coefficients (same expressions as the TS, factored out of the loop).
        bx = x2 - x0
        cxk = 2 * x0 - 5 * x1 + 4 * x2 - x3
        dxk = 3 * x1 - x0 - 3 * x2 + x3
        by = y2 - y0
        cyk = 2 * y0 - 5 * y1 + 4 * y2 - y3
        dyk = 3 * y1 - y0 - 3 * y2 + y3
        ax = 2 * x1
        ay = 2 * y1
        start = 0 if i == 0 else 1
        for k in range(start, samples + 1):
            if k == samples:
                out[o] = x2
                out[o + 1] = y2
            elif k == 0:
                out[o] = x1
                out[o + 1] = y1
            else:
                t = k / samples
                t2 = t * t
                t3 = t2 * t
                out[o] = 0.5 * (ax + bx * t + cxk * t2 + dxk * t3)
                out[o + 1] = 0.5 * (ay + by * t + cyk * t2 + dyk * t3)
            o += 2


def sample_path(skeleton, path, samples_per_span=PATH_SAMPLES_PER_SPAN):
    """
    The path as a world-space polyline, flat [x0, y0, x1, y1, ...], from the skeleton's CURRENT
    world transforms: a uniform Catmull-Rom spline through all points (ends repeat the end point),
    (n - 1) * samples_per_span + 1 vertices, passing through every point. Raises ValueError if a
    point names an unknown bone or there are fewer than 2 points.
    """
    points = path['points']
    n = len(points)
    if n < 2:
        raise ValueError('Path "%s" needs at least 2 points, has %d' % (path.get('name'), n))
    samples = math.floor(samples_per_span)
    if not (samples >= 1):
        raise ValueError('samplesPerSpan must be >= 1, got %s' % samples_per_span)
    cp = [0.0] * (n * 2)
    for i in range(n):
        p = points[i]
        bi = skeleton.find_bone_index(p['bone'])
        if bi < 0:
            raise ValueError('Path "%s": point %d is on unknown bone "%s"' % (path.get('name'), i, p['bone']))
        w = skeleton.world[bi]
        x = p['x']
        y = p['y']
        cp[i * 2] = w[0] * x + w[2] * y + w[4]
        cp[i * 2 + 1] = w[1] * x + w[3] * y + w[5]
    out = [0.0] * (((n - 1) * samples + 1) * 2)
    _fill_polyline(cp, n, samples, out)
    return out


class PathSolver(object):
    """
    Places bone chains along paths. Raises ValueError (naming the constraint) if: the path or a
    bone is unknown; a path has < 2 points or a point on an unknown bone; `bones` is empty; a chain
    bone has length <= 0 or is not a direct child of the previous one; a path point is on a chain
    bone or under one; two constraints share a chain bone; spacing is not 'length' or 'fit'.
    """

    def __init__(self, skeleton, paths, constraints):
        self.skeleton = skeleton
        bones = skeleton.bones
        index_by_name = {}
        parent_of = []
        for i, b in enumerate(bones):
            index_by_name[b['name']] = i
            p = b.get('parent')
            parent_of.append(-1 if p is None else index_by_name.get(p, -1))
        self._parent_of = parent_of
        path_by_name = {}
        for p in paths or ():
            path_by_name[p['name']] = p
        constraints = constraints or ()
        n = len(constraints)
        self.count = n
        self._chains = []
        self._point_bones = []
        self._point_xy = []
        self._lengths = []  # setup bone lengths per chain
        self._position = [0.0] * n
        self._mix = [0.0] * n
        self._fit = [False] * n
        used = {}
        max_pts = 2
        max_chain = 1
        for k in range(n):
            c = constraints[k]
            name = c.get('name')
            path = path_by_name.get(c.get('path'))
            if not path:
                raise ValueError('Path constraint "%s": unknown path "%s"' % (name, c.get('path')))
            pts = path.get('points')
            if not isinstance(pts, list) or len(pts) < 2:
                raise ValueError('Path constraint "%s": path "%s" needs at least 2 points' % (name, path.get('name')))
            cb = c.get('bones')
            if not isinstance(cb, list) or len(cb) < 1:
                raise ValueError('Path constraint "%s": "bones" must list at least 1 bone' % name)
            spacing = c.get('spacing')
            if spacing != 'length' and spacing != 'fit':
                raise ValueError("Path constraint \"%s\": spacing must be 'length' or 'fit', got %s" % (name, json.dumps(spacing)))
            chain = []
            for i, bn in enumerate(cb):
                idx = index_by_name.get(bn)
                if idx is None:
                    raise ValueError('Path constraint "%s": unknown bone "%s"' % (name, bn))
                length = bones[idx].get('length')
                if not (length is not None and length > 0):
                    raise ValueError('Path constraint "%s": bone "%s" must have length > 0' % (name, bn))
                other = used.get(idx)
                if other is not None:
                    raise ValueError('Path constraint "%s": bone "%s" is already used by path constraint "%s"' % (name, bn, other))
                if i > 0 and parent_of[idx] != chain[i - 1]:
                    actual = bones[idx].get('parent')
                    raise ValueError('Path constraint "%s": bone "%s" must be a direct child of "%s" (its parent is %s)' % (
                        name, bn, cb[i - 1], 'none' if actual is None else '"%s"' % actual))
                chain.append(idx)
            pb = []
            pxy = []
            for i, pt in enumerate(pts):
                bi = index_by_name.get(pt['bone'])
                if bi is None:
                    raise ValueError('Path constraint "%s": path "%s" point %d is on unknown bone "%s"' % (
                        name, path.get('name'), i, pt['bone']))
                cur = bi
                while cur >= 0:
                    if cur in chain:
                        raise ValueError('Path constraint "%s": path "%s" point %d is on bone "%s", which is %s (the curve would chase itself)' % (
                            name, path.get('name'), i, pt['bone'],
                            'a chain bone' if cur == bi else 'under chain bone "%s"' % bones[cur]['name']))
                    cur = parent_of[cur]
                pb.append(bi)
                pxy.append(pt['x'])
                pxy.append(pt['y'])
            for idx in chain:
                used[idx] = name
            self._chains.append(tuple(chain))
            self._lengths.append(tuple(bones[i]['length'] for i in chain))
            self._point_bones.append(tuple(pb))
            self._point_xy.append(tuple(pxy))
            self._position[k] = c['position']
            self._mix[k] = c['mix']
            self._fit[k] = spacing == 'fit'
            if len(pts) > max_pts:
                max_pts = len(pts)
            if len(chain) > max_chain:
                max_chain = len(chain)
        nv = (max_pts - 1) * PATH_SAMPLES_PER_SPAN + 1
        # Reusable buffers, sized for the largest path / chain.
        self._cp = [0.0] * (max_pts * 2)
        self._poly = [0.0] * (nv * 2)
        self._cum = [0.0] * nv
        self._lens = [0.0] * max_chain

    def solve(self):
        """
        Place every constraint's chain on its path, in array order. Pre/postcondition: world
        transforms up to date (skeleton fully posed). Per constraint (skipped with mix 0): sample
        the path; with spacing 'fit' scale the first chain bone so the chain spans
        L * (1 - position); then walk from s = position * L moving each bone's origin towards the
        curve point and turning it towards the point one bone-length further, both by mix.
        """
        sk = self.skeleton
        world = sk.world
        poses = sk.pose
        parent_of = self._parent_of
        cp = self._cp
        poly = self._poly
        cum = self._cum
        lens = self._lens
        for k in range(self.count):
            mix = self._mix[k]
            if mix == 0:
                continue
            chain = self._chains[k]
            pb = self._point_bones[k]
            pxy = self._point_xy[k]
            np_ = len(pb)
            for i in range(np_):
                w = world[pb[i]]
                x = pxy[i * 2]
                y = pxy[i * 2 + 1]
                cp[i * 2] = w[0] * x + w[2] * y + w[4]
                cp[i * 2 + 1] = w[1] * x + w[3] * y + w[5]
            nv = (np_ - 1) * PATH_SAMPLES_PER_SPAN + 1
            _fill_polyline(cp, np_, PATH_SAMPLES_PER_SPAN, poly)
            cum[0] = 0.0
            acc = 0.0
            for i in range(1, nv):
                acc = acc + _hypot(poly[i * 2] - poly[i * 2 - 2], poly[i * 2 + 1] - poly[i * 2 - 1])
                cum[i] = acc
            total = cum[nv - 1]
            if not (total > 1e-9):
                continue
            # End directions: first / last non-degenerate segments.
            sx0 = 1.0
            sy0 = 0.0
            for i in range(1, nv):
                d = cum[i] - cum[i - 1]
                if d > 1e-12:
                    sx0 = (poly[i * 2] - poly[i * 2 - 2]) / d
                    sy0 = (poly[i * 2 + 1] - poly[i * 2 - 1]) / d
                    break
            sx1 = sx0
            sy1 = sy0
            for i in range(nv - 1, 0, -1):
                d = cum[i] - cum[i - 1]
                if d > 1e-12:
                    sx1 = (poly[i * 2] - poly[i * 2 - 2]) / d
                    sy1 = (poly[i * 2 + 1] - poly[i * 2 - 1]) / d
                    break
            ends = (sx0, sy0, sx1, sy1)

            position = self._position[k]
            setup_lengths = self._lengths[k]
            total_len = self._chain_lengths(chain, setup_lengths)
            if self._fit[k]:
                if not (total_len > 1e-9):
                    continue
                f = (total * (1 - position)) / total_len
                factor = 1 + (f - 1) * mix
                first = chain[0]
                poses[first].scaleX *= factor
                poses[first].scaleY *= factor
                sk.update_world_from(first)
                self._chain_lengths(chain, setup_lengths)

            s = position * total
            for i in range(len(chain)):
                bone = chain[i]
                length = lens[i]
                ax, ay = _point_at(poly, cum, nv, ends, s)
                qx, qy = _point_at(poly, cum, nv, ends, s + length)
                qx = qx - ax
                qy = qy - ay
                w = world[bone]
                pi = parent_of[bone]
                pose = poses[bone]
                nx = w[4] + (ax - w[4]) * mix
                ny = w[5] + (ay - w[5]) * mix
                det = 1
                if pi >= 0:
                    pw = world[pi]
                    a, b, c, dd, tx, ty = pw
                    det = a * dd - b * c
                    # transformPoint(invert(pw), nx, ny), same operations as skeleton.invert.
                    if det == 0:
                        pose.x = nx
                        pose.y = ny
                    else:
                        inv = 1 / det
                        ia = dd * inv
                        ib = -b * inv
                        ic = -c * inv
                        idd = a * inv
                        pose.x = ia * nx + ic * ny + -(ia * tx + ic * ty)
                        pose.y = ib * nx + idd * ny + -(ib * tx + idd * ty)
                else:
                    pose.x = nx
                    pose.y = ny
                if _hypot(qx, qy) >= 1e-9:
                    cur = _atan2(w[1], w[0])
                    delta = _wrap((_atan2(qy, qx) - cur) * RAD_TO_DEG)
                    if det < 0:
                        delta = -delta
                    pose.rotation += delta * mix
                sk.update_world_from(bone)
                s += length

    def _chain_lengths(self, chain, setup_lengths):
        """Fill self._lens with world lengths of the chain bones; returns their sum."""
        world = self.skeleton.world
        lens = self._lens
        total = 0
        for i in range(len(chain)):
            w = world[chain[i]]
            length = setup_lengths[i] * _hypot(w[0], w[1])
            lens[i] = length
            total += length
        return total


def _point_at(poly, cum, nv, ends, s):
    """Polyline point at arc length s (extended straight past both ends)."""
    if s <= 0:
        return poly[0] + ends[0] * s, poly[1] + ends[1] * s
    total = cum[nv - 1]
    if s >= total:
        return poly[nv * 2 - 2] + ends[2] * (s - total), poly[nv * 2 - 1] + ends[3] * (s - total)
    lo = 0
    hi = nv - 1
    while hi - lo > 1:
        mid = (lo + hi) >> 1
        if cum[mid] <= s:
            lo = mid
        else:
            hi = mid
    d = cum[hi] - cum[lo]
    t = (s - cum[lo]) / d if d > 1e-12 else 0
    return (poly[lo * 2] + (poly[hi * 2] - poly[lo * 2]) * t,
            poly[lo * 2 + 1] + (poly[hi * 2 + 1] - poly[lo * 2 + 1]) * t)
