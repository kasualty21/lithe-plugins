# Transform constraints (see TransformConstraintData in Lithe's types.ts). Port of
# src/core/transformConstraint.ts.

import math

from .skeleton import invert, multiply

RAD_TO_DEG = 180.0 / math.pi
_fmod = math.fmod
_hypot = math.hypot
_atan2 = math.atan2


def _wrap(a):
    """Wrap an angle in degrees into (-180, 180]."""
    r = _fmod(a, 360)
    if r > 180:
        r -= 360
    elif r <= -180:
        r += 360
    return r


class TransformSolver(object):
    """
    Bone B follows target T as if rigidly attached since setup. Raises ValueError (naming the
    constraint) if the bone or target is unknown, bone == target, the target is under the bone,
    or two constraints share a bone.
    """

    def __init__(self, skeleton, constraints):
        self.skeleton = skeleton
        index_by_name = {}
        parent_of = []
        for i, b in enumerate(skeleton.bones):
            index_by_name[b['name']] = i
            p = b.get('parent')
            parent_of.append(-1 if p is None else index_by_name.get(p, -1))
        self._parent_of = parent_of
        n = len(constraints)
        self.count = n
        self._bone = [0] * n
        self._target = [0] * n
        self._rotate = [0.0] * n
        self._translate = [0.0] * n
        self._scale = [0.0] * n
        # Per constraint, 6 numbers: inverse(S(T)) * S(B).
        self._offset = [None] * n
        # Scratch: goal matrix G.
        self._g = [0.0] * 6
        used = {}
        for k in range(n):
            c = constraints[k]
            name = c.get('name')
            b = index_by_name.get(c.get('bone'))
            if b is None:
                raise ValueError('Transform constraint "%s": unknown bone "%s"' % (name, c.get('bone')))
            t = index_by_name.get(c.get('target'))
            if t is None:
                raise ValueError('Transform constraint "%s": unknown target bone "%s"' % (name, c.get('target')))
            if b == t:
                raise ValueError('Transform constraint "%s": bone and target are both "%s"' % (name, c.get('bone')))
            cur = t
            while cur >= 0:
                if cur == b:
                    raise ValueError('Transform constraint "%s": target "%s" must not be a descendant of bone "%s"' % (
                        name, c.get('target'), c.get('bone')))
                cur = parent_of[cur]
            other = used.get(b)
            if other is not None:
                raise ValueError('Transform constraint "%s": bone "%s" is already constrained by transform constraint "%s"' % (
                    name, c.get('bone'), other))
            used[b] = name
            self._bone[k] = b
            self._target[k] = t
            self._rotate[k] = c['rotate']
            self._translate[k] = c['translate']
            self._scale[k] = c['scale']
            self._offset[k] = tuple(multiply(invert(skeleton.setup_world[t]), skeleton.setup_world[b]))

    def solve(self):
        """
        Apply every constraint in array order. Pre/postcondition: world transforms up to date.
        Goal G = W(T) * inverse(S(T)) * S(B). In order: scale (axis lengths towards G's by mix),
        rotate (shortest delta of the x axis direction, negated under a mirrored parent), translate
        (world origin towards G's, written back in parent space). Each step refreshes world
        transforms. All-zero mixes skip the constraint.
        """
        solve_one = self.solve_one
        for k in range(self.count):
            solve_one(k)

    def solve_one(self, k):
        """Apply constraint k alone (same maths as solve())."""
        ms = self._scale[k]
        mr = self._rotate[k]
        mt = self._translate[k]
        if ms == 0 and mr == 0 and mt == 0:
            return
        sk = self.skeleton
        world = sk.world
        g = self._g
        b = self._bone[k]
        tw = world[self._target[k]]
        m0, m1, m2, m3, m4, m5 = self._offset[k]
        t0, t1, t2, t3 = tw[0], tw[1], tw[2], tw[3]
        # G = W(T) * offset
        g[0] = t0 * m0 + t2 * m1
        g[1] = t1 * m0 + t3 * m1
        g[2] = t0 * m2 + t2 * m3
        g[3] = t1 * m2 + t3 * m3
        g[4] = t0 * m4 + t2 * m5 + tw[4]
        g[5] = t1 * m4 + t3 * m5 + tw[5]
        pose = sk.pose[b]
        w = world[b]
        parent = self._parent_of[b]

        if ms > 0:
            gx = _hypot(g[0], g[1])
            gy = _hypot(g[2], g[3])
            cx = _hypot(w[0], w[1])
            cy = _hypot(w[2], w[3])
            if cx >= 1e-12:
                pose.scaleX *= 1 + (gx / cx - 1) * ms
            if cy >= 1e-12:
                pose.scaleY *= 1 + (gy / cy - 1) * ms
            sk.update_world_from(b)
        if mr > 0:
            delta = _wrap((_atan2(g[1], g[0]) - _atan2(w[1], w[0])) * RAD_TO_DEG)
            if parent >= 0:
                pw = world[parent]
                if pw[0] * pw[3] - pw[1] * pw[2] < 0:
                    delta = -delta
            pose.rotation += delta * mr
            sk.update_world_from(b)
        if mt > 0:
            nx = w[4] + (g[4] - w[4]) * mt
            ny = w[5] + (g[5] - w[5]) * mt
            if parent < 0:
                pose.x = nx
                pose.y = ny
            else:
                pw = world[parent]
                det = pw[0] * pw[3] - pw[1] * pw[2]
                if det != 0:
                    inv = 1 / det
                    dx = nx - pw[4]
                    dy = ny - pw[5]
                    pose.x = (pw[3] * dx - pw[2] * dy) * inv
                    pose.y = (-pw[1] * dx + pw[0] * dy) * inv
            sk.update_world_from(b)
