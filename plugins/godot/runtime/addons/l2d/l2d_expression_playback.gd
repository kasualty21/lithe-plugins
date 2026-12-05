extends RefCounted
## Overlay slot playback and fade management matching src/runtime/expression-playback.ts.

var _slots: Dictionary = {}


static func checked_fade(fade: float = 0.0) -> float:
	if not is_finite(fade) or fade < 0.0:
		push_error("L2D: fade must be finite and non-negative")
		return -1.0
	return fade


static func fade_weight(from: float, to: float, elapsed: float, duration: float) -> float:
	if elapsed >= duration:
		return to
	if elapsed <= 0.0:
		return from
	return from + (to - from) * (elapsed / duration)


func set_slot(slot: Variant, animation: Dictionary, options: Dictionary = {}) -> bool:
	var weight := float(options.get("weight", 1.0))
	if not is_finite(weight) or weight < 0.0 or weight > 1.0:
		push_error("L2D: layer weight must be in 0..1")
		return false
	var duration := checked_fade(float(options.get("fade", 0.0)))
	if duration < 0.0:
		return false
	var mode := str(options.get("mode", "add"))
	if mode != "add" and mode != "replace":
		push_error("L2D: unknown layer mode %s" % mode)
		return false
	var anim_loop := bool(animation.get("loop", false))
	var loop := bool(options.get("loop", anim_loop))
	var fixed_time: Variant = options.get("time", null)
	if fixed_time != null and not is_finite(float(fixed_time)):
		push_error("L2D: layer time must be finite")
		return false

	var voices: Array = _slots.get(slot, [])
	var active: Dictionary = {}
	for v in voices:
		if not v.retiring:
			active = v
			break
	var same_fixed: bool = typeof(active.get("fixed_time")) == typeof(fixed_time) and active.get("fixed_time") == fixed_time
	if not active.is_empty() and active.animation.name == animation.name and active.mode == mode and bool(active.animation.get("loop", false)) == loop and same_fixed:
		_fade_voice(active, weight, duration)
		return true

	if duration > 0.0:
		clear_slot(slot, {"fade": duration})
	var from := 0.0 if duration > 0.0 else weight
	var current: Array = _slots.get(slot, []) if duration > 0.0 else []
	var clip: Dictionary = animation
	if loop != anim_loop:
		clip = animation.duplicate()
		clip.loop = loop
	current.append({
		"animation": clip,
		"mode": mode,
		"time": float(fixed_time) if fixed_time != null else 0.0,
		"fixed_time": fixed_time,
		"weight": from,
		"from": from,
		"to": weight,
		"duration": duration,
		"elapsed": 0.0,
		"retiring": false,
	})
	_slots[slot] = current
	return true


func clear_slot(slot: Variant, options: Dictionary = {}) -> void:
	var duration := checked_fade(float(options.get("fade", 0.0)))
	if duration < 0.0:
		return
	if duration == 0.0:
		_slots.erase(slot)
		return
	var voices: Array = _slots.get(slot, [])
	for voice in voices:
		if voice.retiring:
			continue
		voice.retiring = true
		_fade_voice(voice, 0.0, duration)


func clear_all() -> void:
	_slots.clear()


func _fade_voice(voice: Dictionary, to: float, duration: float) -> void:
	voice.from = voice.weight
	voice.to = to
	voice.duration = duration
	voice.elapsed = 0.0
	if duration == 0.0:
		voice.weight = to


func seek(time: float) -> void:
	for voices in _slots.values():
		for voice in voices:
			if voice.fixed_time == null:
				voice.time = time


func advance(dt: float) -> void:
	if not (dt > 0.0):
		return
	var to_erase := []
	for slot in _slots.keys():
		var voices: Array = _slots[slot]
		var kept := []
		for voice in voices:
			var step := minf(dt, maxf(0.0, float(voice.duration) - float(voice.elapsed))) if voice.retiring else dt
			if voice.fixed_time == null:
				voice.time = float(voice.time) + step
			voice.elapsed = float(voice.elapsed) + dt
			voice.weight = fade_weight(float(voice.from), float(voice.to), float(voice.elapsed), float(voice.duration))
			if not voice.retiring or float(voice.weight) > 0.0:
				kept.append(voice)
		if kept.is_empty():
			to_erase.append(slot)
		else:
			_slots[slot] = kept
	for slot in to_erase:
		_slots.erase(slot)


func is_empty() -> bool:
	return _slots.is_empty()


func pose_layers(time: float) -> Array:
	if _slots.is_empty():
		return []
	var result := []
	for voices in _slots.values():
		for voice in voices:
			var entry := {
				"animation": voice.animation,
				"weight": voice.weight,
				"mode": voice.mode,
				"clock_offset": float(voice.time) - time,
			}
			if voice.fixed_time != null:
				entry["time"] = float(voice.fixed_time)
			result.append(entry)
	return result
