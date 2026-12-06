# IK constraints (see IkData in Lithe's types.ts). Port of src/core/ik.ts: our own analytic
# solver, one-bone aim and two-bone law-of-cosines.

import math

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


def _parent_of(skeleton):
    index_by_name = {}
    parent_of = []
    for i, b in enumerate(skeleton.bones):
        index_by_name[b['name']] = i
        p = b.get('parent')
        parent_of.append(-1 if p is None else index_by_name.get(p, -1))
    return index_by_name, parent_of


def _bone_length(bone):
    length = bone.get('length')
    return 0 if length is None else length


class IkSolver(object):
    """
    IK constraints in array order. Raises ValueError (naming the constraint) if: a bone or the
    target is unknown; `bones` does not have 1 or 2 entries; a chain bone has length <= 0; with two
    bones the second is not a direct child of the first; the target is a chain bone or under one;
    two constraints share a chain bone.
    """

    def __init__(self, skeleton, ik_list):
        self.skeleton = skeleton
        index_by_name, parent_of = _parent_of(skeleton)
        self._parent_of = parent_of
        n = len(ik_list)
        self.count = n
        self._first = [0] * n
        self._second = [0] * n
        self._target = [0] * n
        self._mix = [0.0] * n
        self._bend = [1] * n
        self._scale_fit = [False] * n
        self._stretch = [False] * n
        self._compress = [False] * n
        self._uniform = [False] * n
        self._setup = [(c.get('mix'), c.get('bend'), c.get('stretch'), c.get('compress')) for c in ik_list]

        used = {}

        def find(c, name, what):
            idx = index_by_name.get(name)
            if idx is None:
                raise ValueError('IK constraint "%s": unknown %s "%s"' % (c.get('name'), what, name))
            return idx

        bones = skeleton.bones
        for k in range(n):
            c = ik_list[k]
            cb = c.get('bones')
            if not isinstance(cb, list) or len(cb) < 1 or len(cb) > 2:
                raise ValueError('IK constraint "%s": "bones" must list 1 or 2 bones, got %s' % (
                    c.get('name'), len(cb) if isinstance(cb, list) else cb))
            chain = [find(c, b, 'bone') for b in cb]
            target = find(c, c.get('target'), 'target bone')
            for idx in chain:
                if not (_bone_length(bones[idx]) > 0):
                    raise ValueError('IK constraint "%s": bone "%s" must have length > 0' % (c.get('name'), bones[idx]['name']))
                other = used.get(idx)
                if other is not None:
                    raise ValueError('IK constraint "%s": bone "%s" is already used by IK constraint "%s"' % (
                        c.get('name'), bones[idx]['name'], other))
            if len(chain) == 2 and parent_of[chain[1]] != chain[0]:
                actual = bones[chain[1]].get('parent')
                raise ValueError('IK constraint "%s": second bone "%s" must be a direct child of the first "%s" (its parent is %s)' % (
                    c.get('name'), cb[1], cb[0], 'none' if actual is None else '"%s"' % actual))
            cur = target
            while cur >= 0:
                if cur in chain:
                    raise ValueError('IK constraint "%s": target "%s" must not be a chain bone or a descendant of one (it is %s)' % (
                        c.get('name'), c.get('target'), 'in the chain' if cur == target else 'under "%s"' % bones[cur]['name']))
                cur = parent_of[cur]
            for idx in chain:
                used[idx] = c.get('name')
            self._first[k] = chain[0]
            self._second[k] = chain[1] if len(chain) == 2 else -1
            self._target[k] = target
            mix = c.get('mix')
            self._mix[k] = float('nan') if mix is None else mix
            self._bend[k] = -1 if c.get('bend') == -1 else 1
            self._scale_fit[k] = c.get('fit') == 'scale'
            self._stretch[k] = bool(c.get('stretch'))
            self._compress[k] = bool(c.get('compress'))
            self._uniform[k] = bool(c.get('uniform'))

    def set_mix(self, k, mix, bend=None, stretch=None, compress=None):
        """Override constraint k's mix / flags; None means the rig's setup value."""
        s_mix, s_bend, s_stretch, s_compress = self._setup[k]
        m = s_mix if mix is None else mix
        self._mix[k] = float('nan') if m is None else m
        self._bend[k] = -1 if (s_bend if bend is None else bend) == -1 else 1
        self._stretch[k] = bool(s_stretch if stretch is None else stretch)
        self._compress[k] = bool(s_compress if compress is None else compress)

    def reset_mixes(self):
        for k in range(self.count):
            self.set_mix(k, None)

    def solve(self):
        """
        Solve every constraint in array order and write the result into the skeleton.
        Precondition: world transforms are up to date (e.g. after apply_animation). Postcondition:
        world transforms are up to date. Geometry is in world space (bones assumed unsheared, scale
        uniform apart from sign). One bone: aim at the target's world origin G. Two bones:
        law of cosines; bend 1 = joint at base - alpha (child clockwise of parent), -1 = base + alpha.
        A world delta is applied as pose.rotation += delta * mix (negated under a mirrored parent).
        """
        solve_one = self.solve_one
        for k in range(self.count):
            solve_one(k)

    def solve_one(self, k):
        """
        Solve constraint k alone. One-bone chains with stretch / compress then scale the bone along
        its length (and across with uniform) so its tip lands on the target; two-bone chains with
        stretch scale the parent when the target is out of reach. Factor 1 + (ratio - 1) * mix.
        """
        sk = self.skeleton
        world = sk.world
        mix = self._mix[k]
        if mix == 0:
            return
        tw = world[self._target[k]]
        gx = tw[4]
        gy = tw[5]
        p = self._first[k]
        c = self._second[k]
        pw = world[p]
        ox = pw[4]
        oy = pw[5]

        if c < 0:
            length = _bone_length(sk.bones[p])
            dx = gx - ox
            dy = gy - oy
            if _hypot(dx, dy) < 1e-6:
                return
            cur = _atan2(pw[1] * length, pw[0] * length)
            desired = _atan2(dy, dx)
            self._rotate(p, _wrap((desired - cur) * RAD_TO_DEG), mix)
            stretch = self._stretch[k]
            compress = self._compress[k]
            if stretch or compress:
                w2 = world[p]
                wl = _hypot(w2[0], w2[1]) * length
                dist = _hypot(gx - w2[4], gy - w2[5])
                if wl >= 1e-9 and ((stretch and dist > wl) or (compress and dist < wl)):
                    f = 1 + (dist / wl - 1) * mix
                    pose = sk.pose[p]
                    pose.scaleX *= f
                    if self._uniform[k]:
                        pose.scaleY *= f
                    sk.update_world_from(p)
            return

        cw = world[c]
        clen = _bone_length(sk.bones[c])
        ex = cw[4]
        ey = cw[5]
        tpx = cw[0] * clen + ex
        tpy = cw[1] * clen + ey
        a = _hypot(ex - ox, ey - oy)
        b = _hypot(tpx - ex, tpy - ey)
        if a < 1e-9 or b < 1e-9:
            return
        gdx = gx - ox
        gdy = gy - oy
        gd = _hypot(gdx, gdy)
        if gd < 1e-6:
            return
        if self._scale_fit[k]:
            # Keep the chain's shape: rotate and uniformly scale it about O so its tip lands on G.
            tdx = tpx - ox
            tdy = tpy - oy
            td = _hypot(tdx, tdy)
            if td < 1e-9:
                return
            self._rotate(p, _wrap((_atan2(gdy, gdx) - _atan2(tdy, tdx)) * RAD_TO_DEG), mix)
            f = 1 + (gd / td - 1) * mix
            pose = sk.pose[p]
            pose.scaleX *= f
            pose.scaleY *= f
            sk.update_world_from(p)
            return
        # Preserve an already seated chain, including straight arms at the reach limit.
        # The tolerance accounts for four-decimal setup-bone placement.
        if _hypot(gx - tpx, gy - tpy) <= 1e-3 and setup_bend(sk, p, c) == self._bend[k]:
            return
        lo = abs(a - b) + 1e-4
        hi = a + b - 1e-4
        d = gd
        if d < lo:
            d = lo
        if d > hi:
            d = hi
        stretch = self._stretch[k]
        # Stretching straightens the chain exactly; the scale below then makes up the distance.
        if stretch and gd > a + b:
            d = a + b
        cos_a = (a * a + d * d - b * b) / (2 * a * d)
        if cos_a > 1:
            cos_a = 1.0
        elif cos_a < -1:
            cos_a = -1.0
        alpha = math.acos(cos_a)
        base = _atan2(gdy, gdx)
        joint_angle = base - alpha if self._bend[k] == 1 else base + alpha
        jx = a * math.cos(joint_angle)
        jy = a * math.sin(joint_angle)
        cgx = d * math.cos(base)
        cgy = d * math.sin(base)
        child_desired = _atan2(cgy - jy, cgx - jx)
        parent_cur = _atan2(ey - oy, ex - ox)

        self._rotate(p, _wrap((joint_angle - parent_cur) * RAD_TO_DEG), mix)
        cw2 = world[c]
        child_cur = _atan2(cw2[1] * clen, cw2[0] * clen)
        self._rotate(c, _wrap((child_desired - child_cur) * RAD_TO_DEG), mix)
        if stretch and gd > a + b:
            f = 1 + (gd / (a + b) - 1) * mix
            pose = sk.pose[p]
            pose.scaleX *= f
            if self._uniform[k]:
                pose.scaleY *= f
            sk.update_world_from(p)

    def _rotate(self, bone, delta, mix):
        """Add a world-space rotation delta (degrees, scaled by mix) to a bone and refresh world transforms."""
        sk = self.skeleton
        pi = self._parent_of[bone]
        d = delta * mix
        if pi >= 0:
            pw = sk.world[pi]
            if pw[0] * pw[3] - pw[1] * pw[2] < 0:
                d = -d
        sk.pose[bone].rotation += d
        sk.update_world_from(bone)


def setup_bend(skeleton, parent, child):
    """
    Which bend (1 or -1) reproduces the rig's SETUP pose for a parent/child pair: the side of the
    line (parent origin -> child tip) the middle joint lies on. 1 when the limb is straight
    (joint within 1e-6 of the line). Reads skeleton.world, so the skeleton must be in setup pose.
    """
    pw = skeleton.world[parent]
    cw = skeleton.world[child]
    length = _bone_length(skeleton.bones[child])
    ox = pw[4]
    oy = pw[5]
    gx = cw[0] * length + cw[4] - ox
    gy = cw[1] * length + cw[5] - oy
    ex = cw[4] - ox
    ey = cw[5] - oy
    gl = _hypot(gx, gy)
    if gl < 1e-12:
        return 1
    cross = gx * ey - gy * ex
    if abs(cross) / gl < 1e-6:
        return 1
    # bend 1 puts the joint at (base - alpha): cross(G - O, E - O) = |G||E| sin(-alpha) < 0.
    return 1 if cross < 0 else -1
