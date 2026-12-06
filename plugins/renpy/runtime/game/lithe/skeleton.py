# Bones, world matrices and linear-blend skinning. Port of Lithe's src/core/skeleton.ts.
#
# A matrix (Mat2D) is a list [a, b, c, d, tx, ty]: x' = a*x + c*y + tx, y' = b*x + d*y + ty.
# Rig space is pixels, +y down, rotations in degrees clockwise on screen.

import math

DEG_TO_RAD = math.pi / 180.0


def identity():
    return [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]


def multiply(m1, m2):
    """m1 * m2 (apply m2 first, then m1)."""
    a1, b1, c1, d1, tx1, ty1 = m1
    a2, b2, c2, d2, tx2, ty2 = m2
    return [
        a1 * a2 + c1 * b2,
        b1 * a2 + d1 * b2,
        a1 * c2 + c1 * d2,
        b1 * c2 + d1 * d2,
        a1 * tx2 + c1 * ty2 + tx1,
        b1 * tx2 + d1 * ty2 + ty1,
    ]


def invert(m):
    a, b, c, d, tx, ty = m
    det = a * d - b * c
    if det == 0:
        return identity()
    inv = 1.0 / det
    ia = d * inv
    ib = -b * inv
    ic = -c * inv
    idd = a * inv
    return [ia, ib, ic, idd, -(ia * tx + ic * ty), -(ib * tx + idd * ty)]


def from_trs(x, y, rotation_deg, scale_x, scale_y):
    r = rotation_deg * DEG_TO_RAD
    cos = math.cos(r)
    sin = math.sin(r)
    return [cos * scale_x, sin * scale_x, -sin * scale_y, cos * scale_y, x, y]


def from_trss(x, y, rotation_deg, scale_x, scale_y, shear_x_deg, shear_y_deg):
    if shear_x_deg == 0 and shear_y_deg == 0:
        return from_trs(x, y, rotation_deg, scale_x, scale_y)
    rx = (rotation_deg + shear_x_deg) * DEG_TO_RAD
    ry = (rotation_deg + 90 + shear_y_deg) * DEG_TO_RAD
    return [math.cos(rx) * scale_x, math.sin(rx) * scale_x, math.cos(ry) * scale_y, math.sin(ry) * scale_y, x, y]


def inherit_linear(parent, inherit):
    """The linear part a bone's own local linear part is multiplied by, given its parent and inherit mode."""
    if inherit is None or inherit == 'normal':
        return [parent[0], parent[1], parent[2], parent[3], 0.0, 0.0]
    if inherit == 'onlyTranslation':
        return [1.0, 0.0, 0.0, 1.0, 0.0, 0.0]
    if inherit == 'noRotationOrReflection':
        return [math.hypot(parent[0], parent[1]), 0.0, 0.0, math.hypot(parent[2], parent[3]), 0.0, 0.0]
    th = math.atan2(parent[1], parent[0])
    c = math.cos(th)
    s = math.sin(th)
    mirrored = inherit == 'noScale' and parent[0] * parent[3] - parent[1] * parent[2] < 0
    return [c, s, s, -c, 0.0, 0.0] if mirrored else [c, s, -s, c, 0.0, 0.0]


def compose_world(parent, inherit, local):
    if inherit is None or inherit == 'normal':
        return multiply(parent, local)
    a, b, c, d = inherit_linear(parent, inherit)[:4]
    return [
        a * local[0] + c * local[1],
        b * local[0] + d * local[1],
        a * local[2] + c * local[3],
        b * local[2] + d * local[3],
        parent[0] * local[4] + parent[2] * local[5] + parent[4],
        parent[1] * local[4] + parent[3] * local[5] + parent[5],
    ]


def transform_point(m, x, y):
    return (m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5])


class BonePose(object):
    """Mutable local transform of a bone in the current pose."""

    __slots__ = ('x', 'y', 'rotation', 'scaleX', 'scaleY', 'shearX', 'shearY')

    def __init__(self, x=0.0, y=0.0, rotation=0.0, scaleX=1.0, scaleY=1.0, shearX=0.0, shearY=0.0):
        self.x = x
        self.y = y
        self.rotation = rotation
        self.scaleX = scaleX
        self.scaleY = scaleY
        self.shearX = shearX
        self.shearY = shearY

    def copy(self):
        return BonePose(self.x, self.y, self.rotation, self.scaleX, self.scaleY, self.shearX, self.shearY)

    def set_from(self, other):
        self.x = other.x
        self.y = other.y
        self.rotation = other.rotation
        self.scaleX = other.scaleX
        self.scaleY = other.scaleY
        self.shearX = other.shearX
        self.shearY = other.shearY

    def __repr__(self):
        return 'BonePose(x=%r, y=%r, rotation=%r, scaleX=%r, scaleY=%r, shearX=%r, shearY=%r)' % (
            self.x, self.y, self.rotation, self.scaleX, self.scaleY, self.shearX, self.shearY)


class Skeleton(object):
    """
    The current pose of a character's bones. `bones` are the rig's bone dicts (name, parent, x, y,
    rotation, scaleX, scaleY, shearX?, shearY?, length, inherit?). World matrix of a bone =
    parentWorld * local for inherit 'normal'; see inherit_linear for the other modes.
    """

    def __init__(self, rig):
        bones = rig['bones']
        self.bones = bones
        n = len(bones)
        self.parent_index = [-1] * n
        self.pose = []
        self.world = []
        self.setup_world = []
        self.bind_inverse = []
        self.skin = []
        self.index_by_name = {}
        self._inherit = []
        children = [[] for _ in range(n)]
        for i, b in enumerate(bones):
            p = -1
            parent = b.get('parent')
            if parent is not None:
                pi = self.index_by_name.get(parent)
                if pi is None:
                    exists = any(o['name'] == parent for o in bones)
                    if exists:
                        raise ValueError('Bone "%s" appears before its parent "%s"' % (b['name'], parent))
                    raise ValueError('Bone "%s" has missing parent "%s"' % (b['name'], parent))
                p = pi
                children[p].append(i)
            self.parent_index[i] = p
            self.index_by_name[b['name']] = i
            inherit = b.get('inherit')
            self._inherit.append(None if inherit == 'normal' else inherit)
            sx = b.get('shearX', 0) or 0
            sy = b.get('shearY', 0) or 0
            local = from_trss(b['x'], b['y'], b['rotation'], b['scaleX'], b['scaleY'], sx, sy)
            w = local if p < 0 else compose_world(self.setup_world[p], inherit, local)
            self.setup_world.append(w)
            self.bind_inverse.append(invert(w))
            self.pose.append(BonePose(b['x'], b['y'], b['rotation'], b['scaleX'], b['scaleY'], sx, sy))
            self.world.append(list(w))
            self.skin.append(identity())
        sub_lists = [None] * n
        for i in range(n - 1, -1, -1):
            lst = [i]
            ch = children[i]
            for c in ch:
                lst.extend(sub_lists[c])
            if len(ch) > 1:
                lst.sort()
            sub_lists[i] = lst
        self.subtree = sub_lists
        self.set_to_setup_pose()
        self.update_world_transforms()

    def bone_index(self, name):
        idx = self.find_bone_index(name)
        if idx >= 0:
            return idx
        raise KeyError('Bone not found: "%s"' % name)

    def find_bone_index(self, name):
        idx = self.index_by_name.get(name)
        return -1 if idx is None else idx

    def set_to_setup_pose(self):
        for b, p in zip(self.bones, self.pose):
            p.x = b['x']
            p.y = b['y']
            p.rotation = b['rotation']
            p.scaleX = b['scaleX']
            p.scaleY = b['scaleY']
            p.shearX = b.get('shearX', 0) or 0
            p.shearY = b.get('shearY', 0) or 0

    def update_bone_world(self, i):
        p = self.pose[i]
        if p.shearX == 0 and p.shearY == 0:
            r = p.rotation * DEG_TO_RAD
            cos = math.cos(r)
            sin = math.sin(r)
            la = cos * p.scaleX
            lb = sin * p.scaleX
            lc = -sin * p.scaleY
            ld = cos * p.scaleY
        else:
            rx = (p.rotation + p.shearX) * DEG_TO_RAD
            ry = (p.rotation + 90 + p.shearY) * DEG_TO_RAD
            la = math.cos(rx) * p.scaleX
            lb = math.sin(rx) * p.scaleX
            lc = math.cos(ry) * p.scaleY
            ld = math.sin(ry) * p.scaleY
        ltx = p.x
        lty = p.y
        pi = self.parent_index[i]
        if pi < 0:
            wa, wb, wc, wd, wtx, wty = la, lb, lc, ld, ltx, lty
        else:
            pw = self.world[pi]
            p0, p1, p2, p3 = pw[0], pw[1], pw[2], pw[3]
            inherit = self._inherit[i]
            if inherit is None:
                wa = p0 * la + p2 * lb
                wb = p1 * la + p3 * lb
                wc = p0 * lc + p2 * ld
                wd = p1 * lc + p3 * ld
            elif inherit == 'onlyTranslation':
                wa, wb, wc, wd = la, lb, lc, ld
            elif inherit == 'noRotationOrReflection':
                sx = math.hypot(p0, p1)
                sy = math.hypot(p2, p3)
                wa = sx * la
                wb = sy * lb
                wc = sx * lc
                wd = sy * ld
            else:
                th = math.atan2(p1, p0)
                c = math.cos(th)
                s = math.sin(th)
                mirrored = inherit == 'noScale' and p0 * p3 - p1 * p2 < 0
                ia, ib = c, s
                ic = s if mirrored else -s
                idd = -c if mirrored else c
                wa = ia * la + ic * lb
                wb = ib * la + idd * lb
                wc = ia * lc + ic * ld
                wd = ib * lc + idd * ld
            wtx = p0 * ltx + p2 * lty + pw[4]
            wty = p1 * ltx + p3 * lty + pw[5]
        dst = self.world[i]
        dst[0] = wa
        dst[1] = wb
        dst[2] = wc
        dst[3] = wd
        dst[4] = wtx
        dst[5] = wty
        bi = self.bind_inverse[i]
        b0, b1, b2, b3, b4, b5 = bi
        sd = self.skin[i]
        sd[0] = wa * b0 + wc * b1
        sd[1] = wb * b0 + wd * b1
        sd[2] = wa * b2 + wc * b3
        sd[3] = wb * b2 + wd * b3
        sd[4] = wa * b4 + wc * b5 + wtx
        sd[5] = wb * b4 + wd * b5 + wty

    def update_world_transforms(self):
        update = self.update_bone_world
        for i in range(len(self.bones)):
            update(i)

    def update_world_from(self, index):
        """Recompute world and skin matrices for bone `index` and its descendants (all bones if index <= 0)."""
        if index <= 0:
            self.update_world_transforms()
            return
        if index >= len(self.bones):
            return
        update = self.update_bone_world
        for k in self.subtree[index]:
            update(k)

    def bone_segment(self, index):
        """World-space (x0, y0, x1, y1) of a bone's origin and tip."""
        w = self.world[index]
        length = self.bones[index].get('length', 0)
        return (w[4], w[5], w[0] * length + w[4], w[1] * length + w[5])


def _skin_plan(mesh):
    """Vertices grouped for skinning: single-bone ones by bone, the rest with their weight lists."""
    plan = mesh.get('_skin')
    if plan is not None and plan[0] is mesh['weights']:
        return plan[1], plan[2]
    singles = {}
    multi = []
    v2 = 0
    for w in mesh['weights']:
        if len(w) == 2:
            singles.setdefault((w[0], w[1]), []).append(v2)
        else:
            multi.append((v2, [(w[k], w[k + 1]) for k in range(0, len(w), 2)]))
        v2 += 2
    groups = [(bone, wt, idx) for (bone, wt), idx in singles.items()]
    mesh['_skin'] = (mesh['weights'], groups, multi)
    return groups, multi


def skin_mesh(mesh, skeleton, out, offsets=None):
    """
    Linear-blend skinning: posed positions of `mesh` (dict with flat 'vertices' and per-vertex
    'weights' [bone, w, bone, w, ...]) into `out` (a list as long as vertices). With `offsets`
    each vertex is skinned from (vertex + offset).
    """
    verts = mesh['vertices']
    skin = skeleton.skin
    groups, multi = _skin_plan(mesh)
    for bone, wt, idx in groups:
        m = skin[bone]
        a = m[0] * wt
        b = m[1] * wt
        c = m[2] * wt
        d = m[3] * wt
        tx = m[4] * wt
        ty = m[5] * wt
        if offsets is None:
            for v2 in idx:
                x = verts[v2]
                y = verts[v2 + 1]
                out[v2] = a * x + c * y + tx
                out[v2 + 1] = b * x + d * y + ty
        else:
            for v2 in idx:
                x = verts[v2] + offsets[v2]
                y = verts[v2 + 1] + offsets[v2 + 1]
                out[v2] = a * x + c * y + tx
                out[v2 + 1] = b * x + d * y + ty
    for v2, pairs in multi:
        x = verts[v2]
        y = verts[v2 + 1]
        if offsets is not None:
            x += offsets[v2]
            y += offsets[v2 + 1]
        n = len(pairs)
        if n == 2:
            (b0, w0), (b1, w1) = pairs
            m = skin[b0]
            k = skin[b1]
            out[v2] = w0 * (m[0] * x + m[2] * y + m[4]) + w1 * (k[0] * x + k[2] * y + k[4])
            out[v2 + 1] = w0 * (m[1] * x + m[3] * y + m[5]) + w1 * (k[1] * x + k[3] * y + k[5])
        elif n == 3:
            (b0, w0), (b1, w1), (b2, w2) = pairs
            m = skin[b0]
            k = skin[b1]
            q = skin[b2]
            out[v2] = w0 * (m[0] * x + m[2] * y + m[4]) + w1 * (k[0] * x + k[2] * y + k[4]) + w2 * (q[0] * x + q[2] * y + q[4])
            out[v2 + 1] = w0 * (m[1] * x + m[3] * y + m[5]) + w1 * (k[1] * x + k[3] * y + k[5]) + w2 * (q[1] * x + q[3] * y + q[5])
        else:
            ox = 0.0
            oy = 0.0
            for bone, wt in pairs:
                m = skin[bone]
                ox += wt * (m[0] * x + m[2] * y + m[4])
                oy += wt * (m[1] * x + m[3] * y + m[5])
            out[v2] = ox
            out[v2 + 1] = oy
