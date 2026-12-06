# Follow constraints (see FollowConstraintData in Lithe's types.ts). Port of src/core/follow.ts.

import math

RAD_TO_DEG = 180.0 / math.pi
_fmod = math.fmod
_hypot = math.hypot
_atan2 = math.atan2

# Mix components, in the order set_mix's `component` indexes them (types.ts FOLLOW_MIX_PROPERTIES).
FOLLOW_MIX_PROPERTIES = ('rotate', 'x', 'y', 'scaleX', 'scaleY', 'shearY')


def _wrap(a):
    """Wrap an angle in degrees into (-180, 180]."""
    r = _fmod(a, 360)
    if r > 180:
        r -= 360
    elif r <= -180:
        r += 360
    return r


class FollowSolver(object):
    """
    Raises ValueError (naming the constraint) on unknown bones / target, or a target inside `bones`
    or under one of them. Constraints with `local` or `relative` set are accepted but skipped.
    """

    def __init__(self, skeleton, follows):
        self.skeleton = skeleton
        index_by_name = {}
        parent_of = []
        for i, b in enumerate(skeleton.bones):
            index_by_name[b['name']] = i
            p = b.get('parent')
            parent_of.append(-1 if p is None else index_by_name.get(p, -1))
        self._parent_of = parent_of
        n = len(follows)
        self.count = n
        self._bones = []
        self._target = [0] * n
        self._skip = [False] * n
        self._offset = [0.0] * (n * 6)  # per constraint: rotation, x, y, scaleX, scaleY, shearY
        self._mix = [0.0] * (n * 6)  # per constraint: rotate, x, y, scaleX, scaleY, shearY
        for k in range(n):
            c = follows[k]
            name = c.get('name')
            cb = c.get('bones')
            if not isinstance(cb, list) or len(cb) < 1:
                raise ValueError('Follow constraint "%s": "bones" must list at least one bone' % name)
            chain = []
            for bn in cb:
                idx = index_by_name.get(bn)
                if idx is None:
                    raise ValueError('Follow constraint "%s": unknown bone "%s"' % (name, bn))
                chain.append(idx)
            t = index_by_name.get(c.get('target'))
            if t is None:
                raise ValueError('Follow constraint "%s": unknown target bone "%s"' % (name, c.get('target')))
            cur = t
            while cur >= 0:
                if cur in chain:
                    raise ValueError('Follow constraint "%s": target "%s" must not be one of the constrained bones or under one (%s)' % (
                        name, c.get('target'), 'it is in the list' if cur == t else 'it is under "%s"' % skeleton.bones[cur]['name']))
                cur = parent_of[cur]
            self._bones.append(tuple(chain))
            self._target[k] = t
            self._skip[k] = bool(c.get('local') or c.get('relative'))
            o = c['offset']
            m = c['mix']
            oo = (o['rotation'], o['x'], o['y'], o['scaleX'], o['scaleY'], o['shearY'])
            mm = (m['rotate'], m['x'], m['y'], m['scaleX'], m['scaleY'], m['shearY'])
            for i in range(6):
                self._offset[k * 6 + i] = oo[i]
                self._mix[k * 6 + i] = mm[i]
        self._setup_mix = list(self._mix)

    def set_mix(self, k, component, value):
        """component: index into FOLLOW_MIX_PROPERTIES."""
        self._mix[k * 6 + component] = value

    def reset_mixes(self):
        self._mix[:] = self._setup_mix

    def solve(self):
        """solve_one for every constraint in array order."""
        solve_one = self.solve_one
        for k in range(self.count):
            solve_one(k)

    def solve_one(self, k):
        """
        Apply constraint k to every bone it lists, in list order. Pre/postcondition: world
        transforms current. Per bone, in order rotation, position, scale, shear; each reads the
        bone's current world matrix and the target's, converts the wanted world change to a local
        pose change and refreshes world transforms. Mirrored parents negate rotation / shear deltas.
        """
        if self._skip[k]:
            return
        o = k * 6
        mix = self._mix
        mr = mix[o]
        mx = mix[o + 1]
        my = mix[o + 2]
        msx = mix[o + 3]
        msy = mix[o + 4]
        msh = mix[o + 5]
        if mr == 0 and mx == 0 and my == 0 and msx == 0 and msy == 0 and msh == 0:
            return
        sk = self.skeleton
        world = sk.world
        poses = sk.pose
        offset = self._offset
        parent_of = self._parent_of
        update = sk.update_world_from
        tw = world[self._target[k]]
        for b in self._bones[k]:
            pose = poses[b]
            w = world[b]
            parent = parent_of[b]
            mirrored = False
            if parent >= 0:
                pw = world[parent]
                mirrored = pw[0] * pw[3] - pw[1] * pw[2] < 0

            if mr != 0:
                delta = _wrap((_atan2(tw[1], tw[0]) - _atan2(w[1], w[0])) * RAD_TO_DEG + offset[o])
                if mirrored:
                    delta = -delta
                pose.rotation += delta * mr
                update(b)
            if mx != 0 or my != 0:
                ox = offset[o + 1]
                oy = offset[o + 2]
                gx = tw[0] * ox + tw[2] * oy + tw[4]
                gy = tw[1] * ox + tw[3] * oy + tw[5]
                nx = w[4] + (gx - w[4]) * mx
                ny = w[5] + (gy - w[5]) * my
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
                update(b)
            if msx != 0 or msy != 0:
                if msx != 0:
                    cx = _hypot(w[0], w[1])
                    if cx >= 1e-12:
                        want = cx + (_hypot(tw[0], tw[1]) + offset[o + 3] - cx) * msx
                        pose.scaleX *= want / cx
                if msy != 0:
                    cy = _hypot(w[2], w[3])
                    if cy >= 1e-12:
                        want = cy + (_hypot(tw[2], tw[3]) + offset[o + 4] - cy) * msy
                        pose.scaleY *= want / cy
                update(b)
            if msh != 0:
                t_ang = _atan2(tw[3], tw[2]) - _atan2(tw[1], tw[0])
                b_ang = _atan2(w[3], w[2]) - _atan2(w[1], w[0])
                delta = _wrap((t_ang - b_ang) * RAD_TO_DEG) + offset[o + 5]
                if mirrored:
                    delta = -delta
                pose.shearY += delta * msh
                update(b)
