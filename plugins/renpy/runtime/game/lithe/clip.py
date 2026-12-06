# Clipping polygons (see ClipData in Lithe's types.ts). Port of src/core/clip.ts.
#
# Like the TS (Float32Array), polygons are array('f') buffers: coordinates are rounded to float32,
# which matters for hit testing points on an edge.

from array import array


def clip_polygon(skeleton, clip, out=None):
    """
    The clip's polygon in world (rig) space, flat [x0, y0, x1, y1, ...], from the skeleton's
    CURRENT world transforms. If `out` is given and long enough it is filled and returned;
    otherwise a new array('f') is returned. Raises ValueError if a corner names an unknown bone.
    """
    return bone_polygon(skeleton, clip['points'], 'Clip "%s"' % clip.get('name'), out)


def bone_polygon(skeleton, points, label, out=None):
    """Shared projection for polygons with bone-local corners."""
    n = len(points)
    res = out if out is not None and len(out) >= n * 2 else array('f', bytes(8 * n))
    world = skeleton.world
    find = skeleton.find_bone_index
    for i in range(n):
        p = points[i]
        bi = find(p['bone'])
        if bi < 0:
            raise ValueError('%s: point %d is on unknown bone "%s"' % (label, i, p['bone']))
        m = world[bi]
        x = p['x']
        y = p['y']
        res[i * 2] = m[0] * x + m[2] * y + m[4]
        res[i * 2 + 1] = m[1] * x + m[3] * y + m[5]
    return res


def clip_for_layer(rig, layer_name):
    """The clip that masks a layer, or None. (A layer is in at most one clip.)"""
    for c in rig.get('clips') or ():
        if layer_name in c['layers']:
            return c
    return None
