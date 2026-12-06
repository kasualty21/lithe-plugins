# Named overlay slots (expressions) with fades, their clocks and their events. Port of Lithe's
# src/runtime/expression-playback.ts.
#
# Slots are any hashable: strings and numbers tag the events their clip fires with 'slot'; any
# other key (like the auto-blink sentinel, a Symbol in TS) leaves events untagged.

import math

from .events import collect_events
from .expression import AnimationLayer


def _finite(v):
    return isinstance(v, (int, float)) and not isinstance(v, bool) and math.isfinite(v)


def checked_fade(fade=0):
    if fade is None:
        fade = 0
    if not _finite(fade) or fade < 0:
        raise ValueError('L2D: fade must be finite and non-negative')
    return fade


def fade_weight(from_, to, elapsed, duration):
    if elapsed >= duration:
        return to
    if elapsed <= 0:
        return from_
    return from_ + (to - from_) * (elapsed / duration)


def _tags_events(slot):
    return isinstance(slot, (str, int, float)) and not isinstance(slot, bool)


class Voice(AnimationLayer):
    """A playing overlay clip in a slot: an AnimationLayer (time = its own clock) plus its fade."""

    __slots__ = ('from_', 'to', 'elapsed', 'duration', 'retiring')

    def __init__(self, animation, mode, weight, from_, to, duration):
        AnimationLayer.__init__(self, animation, weight=weight, time=0, mode=mode)
        self.from_ = from_
        self.to = to
        self.elapsed = 0
        self.duration = duration
        self.retiring = False


class ExpressionPlayback(object):
    def __init__(self):
        self.slots = {}
        self._scratch_pose_layers = []
        self._pose_layer_pool = []

    def set(self, slot, animation, weight=None, loop=None, fade=None, mode=None):
        if weight is None:
            weight = 1
        if not _finite(weight) or weight < 0 or weight > 1:
            raise ValueError('L2D: layer weight must be in 0..1')
        duration = checked_fade(fade)
        if mode is None:
            mode = 'add'
        if mode != 'add' and mode != 'replace':
            raise ValueError('L2D: unknown layer mode')
        if loop is None:
            loop = animation.get('loop')
        voices = self.slots.get(slot) or []
        active = None
        for v in voices:
            if not v.retiring:
                active = v
                break
        if (active is not None and active.animation.get('name') == animation.get('name') and active.mode == mode
                and active.animation.get('loop') == loop):
            self._fade(active, weight, duration)
            return
        if duration > 0:
            self.clear(slot, fade=duration)
        from_ = 0 if duration > 0 else weight
        current = (self.slots.get(slot) or []) if duration > 0 else []
        if loop == animation.get('loop'):
            anim = animation
        else:
            anim = dict(animation)
            anim['loop'] = loop
        current.append(Voice(anim, mode, from_, from_, weight, duration))
        self.slots[slot] = current

    def clear(self, slot, fade=None):
        duration = checked_fade(fade)
        if duration == 0:
            self.slots.pop(slot, None)
            return
        for voice in self.slots.get(slot) or ():
            # A voice already fading out keeps its own fade: restarting it on every call would
            # stop it ever reaching zero when a slot is switched faster than the fade.
            if voice.retiring:
                continue
            voice.retiring = True
            self._fade(voice, 0, duration)

    @staticmethod
    def _fade(voice, to, duration):
        voice.from_ = voice.weight
        voice.to = to
        voice.duration = duration
        voice.elapsed = 0
        if duration == 0:
            voice.weight = to

    def seek(self, time):
        for voices in self.slots.values():
            for voice in voices:
                voice.time = time

    def advance(self, dt, definitions, out):
        """Advance every voice's clock and fade by `dt`, appending the events passed to `out`."""
        if not (dt > 0):
            return
        for slot, voices in list(self.slots.items()):
            tag = _tags_events(slot)
            for voice in voices:
                if voice.retiring:
                    step = min(dt, max(0, voice.duration - voice.elapsed))
                else:
                    step = dt
                nxt = voice.time + step
                if voice.weight > 0 or voice.to > 0:
                    start = len(out)
                    collect_events(voice.animation, voice.time, nxt, voice.animation.get('loop'), definitions, out)
                    if tag:
                        for i in range(start, len(out)):
                            out[i]['slot'] = slot
                voice.time = nxt
                voice.elapsed += dt
                voice.weight = fade_weight(voice.from_, voice.to, voice.elapsed, voice.duration)
            kept = [v for v in voices if not v.retiring or v.weight > 0]
            if not kept:
                del self.slots[slot]
            elif len(kept) != len(voices):
                voices[:] = kept

    @property
    def layers(self):
        """Every voice (AnimationLayer with `time` set) in slot order."""
        return [v for voices in self.slots.values() for v in voices]

    def pose_layers(self, time):
        """
        The voices as running AnimationLayers (clock_offset = voice time - `time`) for an
        ExpressionStack, or None with no slots. The list and its layers are reused across calls.
        """
        if not self.slots:
            return None
        out = self._scratch_pose_layers
        pool = self._pose_layer_pool
        count = 0
        for voices in self.slots.values():
            for layer in voices:
                if count < len(pool):
                    entry = pool[count]
                    entry.animation = layer.animation
                    entry.weight = layer.weight
                    entry.mode = layer.mode
                    entry.clock_offset = layer.time - time
                else:
                    entry = AnimationLayer(layer.animation, weight=layer.weight, mode=layer.mode,
                                           clock_offset=layer.time - time)
                    pool.append(entry)
                if count < len(out):
                    out[count] = entry
                else:
                    out.append(entry)
                count += 1
        del out[count:]
        return out if count > 0 else None
