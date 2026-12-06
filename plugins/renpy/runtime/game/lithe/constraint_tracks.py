# Sampling constraint mix tracks and IK flag keys. Port of Lithe's src/core/constraintTracks.ts.

from .animation import sample_keys

MAX_FOLLOW_MIX = 10

# types.ts FOLLOW_MIX_PROPERTIES (also in follow.py).
_FOLLOW_MIX_PROPERTIES = ('rotate', 'x', 'y', 'scaleX', 'scaleY', 'shearY')


def constraint_property(value):
    """True for 'mix' or a follow mix component name."""
    return value == 'mix' or (isinstance(value, str) and value in _FOLLOW_MIX_PROPERTIES)


def mix_in_range(prop, value):
    return 0 <= value <= 1 if prop == 'mix' else abs(value) <= MAX_FOLLOW_MIX


def sample_mix(keys, t, fallback=None):
    """The track's mix at t; `fallback` (None = TS undefined) with no keys or before the first key."""
    if keys and t >= keys[0]['t']:
        return sample_keys(keys, t, 0)
    return fallback


def sample_ik_flag(flags, t, name):
    """Latest value of flag `name` ('bend', 'stretch' or 'compress') keyed at or before t, else None."""
    if not flags:
        return None
    lo = 0
    hi = len(flags)
    while lo < hi:
        mid = (lo + hi) >> 1
        if flags[mid]['t'] <= t:
            lo = mid + 1
        else:
            hi = mid
    for i in range(lo - 1, -1, -1):
        v = flags[i].get(name)
        if v is not None:
            return v
    return None
