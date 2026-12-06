# Points, bounding boxes, hit testing and tap reactions. Port of Lithe's src/core/attach.ts.

import math
import random as _random

from .clip import bone_polygon

_isfinite = math.isfinite


def transform_direction(matrix, rotation):
    """Transform the facing vector (degrees) through the linear part, including reflections and shear."""
    r = rotation * math.pi / 180
    x = math.cos(r)
    y = math.sin(r)
    return math.atan2(matrix[1] * x + matrix[3] * y, matrix[0] * x + matrix[2] * y) * 180 / math.pi


def point_world(skeleton, point):
    """{'x', 'y', 'rotation'} of a point attachment in rig space. Raises KeyError on an unknown bone."""
    matrix = skeleton.world[skeleton.bone_index(point['bone'])]
    px = point['x']
    py = point['y']
    return {
        'x': matrix[0] * px + matrix[2] * py + matrix[4],
        'y': matrix[1] * px + matrix[3] * py + matrix[5],
        'rotation': transform_direction(matrix, point['rotation']),
    }


def bounding_box_world(skeleton, box, out=None):
    """Flat x/y pairs in rig space. Only the first len(points) * 2 entries of out are used."""
    return bone_polygon(skeleton, box['points'], 'Bounding box "%s"' % box.get('name'), out)


def hit_test(skeleton, boxes, x, y):
    """Names of all boxes containing (x, y), in list order. Points on an edge count as inside."""
    hits = []
    if not _isfinite(x) or not _isfinite(y):
        return hits
    poly = None
    for box in boxes:
        poly = bounding_box_world(skeleton, box, poly)
        n = len(box['points']) * 2
        inside = False
        j = n - 2
        for i in range(0, n, 2):
            ax = poly[j]
            ay = poly[j + 1]
            bx = poly[i]
            by = poly[i + 1]
            j = i
            dx = bx - ax
            dy = by - ay
            edge_length = math.hypot(dx, dy)
            if (edge_length > 0 and abs((x - ax) * dy - (y - ay) * dx) <= 1e-7 * edge_length and
                    min(ax, bx) - 1e-7 <= x <= max(ax, bx) + 1e-7 and
                    min(ay, by) - 1e-7 <= y <= max(ay, by) + 1e-7):
                inside = True
                break
            if (ay > y) != (by > y) and x < (y - ay) * dx / dy + ax:
                inside = not inside
        if inside:
            hits.append(box['name'])
    return hits


# Default crossfade, in seconds, into and out of a tap reaction.
DEFAULT_TAP_FADE = 0.15


def choose_tap_reaction(boxes, hits, current=None, pending_return=None, random=_random.random):
    """
    The reaction for a tap: the first hit box (in `hits` order) with a `tap`, one of its animations
    picked with `random()` (0..1). Returns {'box', 'animation', 'fade'} plus 'returnTo' (the box's
    `next`, else `pending_return`, else `current`; omitted when that is the reaction itself or
    None), or None when no hit box reacts.
    """
    for name in hits:
        tap = None
        for box in boxes:
            if box['name'] == name:
                tap = box.get('tap')
                break
        if not tap or not tap.get('anims'):
            continue
        anims = tap['anims']
        i = min(len(anims) - 1, max(0, int(math.floor(random() * len(anims)))))
        animation = anims[i]
        back = tap.get('next')
        if back is None:
            back = pending_return if pending_return is not None else current
        fade = tap.get('fade')
        choice = {'box': name, 'animation': animation, 'fade': DEFAULT_TAP_FADE if fade is None else fade}
        if back != animation and back is not None:
            choice['returnTo'] = back
        return choice
    return None
