# Animation events fired as playback advances. Port of Lithe's src/core/events.ts.
#
# A fired event is a dict with the keys of TS FiredEvent: name, int, float, string, volume,
# balance, time, animation, plus 'audio' when the event's definition has one (and 'slot', set by
# ExpressionPlayback for user-controlled layers).

import math


def _first(a, b, default):
    if a is not None:
        return a
    if b is not None:
        return b
    return default


def resolve_event(anim_name, key, definition):
    d = definition if definition is not None else {}
    out = {
        'name': key['event'],
        'int': _first(key.get('int'), d.get('int'), 0),
        'float': _first(key.get('float'), d.get('float'), 0),
        'string': _first(key.get('string'), d.get('string'), ''),
        'volume': _first(key.get('volume'), d.get('volume'), 1),
        'balance': _first(key.get('balance'), d.get('balance'), 0),
        'time': key['t'],
        'animation': anim_name,
    }
    audio = d.get('audio')
    if audio is not None:
        out['audio'] = audio
    return out


def _finite(x):
    return isinstance(x, (int, float)) and not isinstance(x, bool) and math.isfinite(x)


def _defs_by_name(defs):
    by_name = {}
    if defs:
        for d in defs:
            by_name[d['name']] = d
    return by_name


def collect_events(anim, from_time, to_time, loop, definitions=None, out=None):
    """
    Collect the animation events passed as playback advances from `from_time` to `to_time`
    (exclusive of `from_time`, inclusive of `to_time`), appending fired-event dicts to `out`
    (a new list when None) and returning it.

    - A key at t = 0 fires when playback starts at 0 and once on each loop wrap.
    - Across a loop wrap, events before the wrap fire before events after it; advances longer
      than the duration fire events once per pass in chronological order.
    - Accepts an unwrapped `to_time` (from + dt, possibly > duration) or, when `loop`, a wrapped
      `to_time < from_time`.
    - Key fields override the EventData definition; defaults int 0, float 0, string '',
      volume 1, balance 0.
    """
    if out is None:
        out = []
    keys = anim.get('events')
    if not keys:
        return out
    dur = anim['duration']
    if not (dur > 0) or not _finite(from_time) or not _finite(to_time):
        return out
    if to_time == from_time:
        return out

    by_name = None
    name = anim['name']

    def emit_range(lo, hi, include_lo):
        nonlocal by_name
        for k in keys:
            t = k['t']
            if t > hi:
                break
            if (t >= lo) if include_lo else (t > lo):
                if by_name is None:
                    by_name = _defs_by_name(definitions)
                out.append(resolve_event(name, k, by_name.get(k['event'])))

    if not loop:
        if to_time < from_time or from_time >= dur:
            return out
        end = min(to_time, dur)
        emit_range(from_time, end, from_time == 0)
        return out

    start = from_time
    end = to_time
    if end < start:
        # Caller passed a wrapped to_time (e.g. from 0.9 to 0.1).
        end += dur
    if start >= dur:
        wraps = math.floor(start / dur)
        start -= wraps * dur
        end -= wraps * dur
    if end <= start:
        return out

    first_end = min(end, dur)
    emit_range(start, first_end, start == 0)

    remaining = end - dur
    while remaining > 0:
        pass_end = min(remaining, dur)
        emit_range(0, pass_end, True)
        remaining -= dur

    return out
