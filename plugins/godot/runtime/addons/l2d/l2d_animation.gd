extends RefCounted

const Skeleton = preload("l2d_skeleton.gd")


static func sample_time(anim: Dictionary, time: float) -> float:
	var duration := float(anim.get("duration", 0.0))
	if duration <= 0.0:
		return 0.0
	return fposmod(time, duration) if anim.get("loop", false) else clampf(time, 0.0, duration)


static func apply(skeleton: Skeleton, anim: Dictionary, time: float) -> void:
	skeleton.reset_pose()
	var t := sample_time(anim, time)
	for track in anim.get("tracks", []):
		var index := int(skeleton.indices.get(track.bone, -1))
		var keys: Array = track["keys"]
		if index < 0 or keys.is_empty():
			continue
		var local := skeleton.pose[index]
		var prop: String = track.prop
		if not local.has(prop):
			continue
		var value := sample_number(keys, t)
		if prop == "scaleX" or prop == "scaleY":
			local[prop] *= value
		else:
			local[prop] += value
	skeleton.update_from()


## Last key at or before time, or -1 before the first key.
static func latest(keys: Array, time: float) -> int:
	var low := 0
	var high := keys.size()
	while low < high:
		var middle := (low + high) >> 1
		if keys[middle].t <= time:
			low = middle + 1
		else:
			high = middle
	return low - 1


## Returns the start key and eased progress. At the endpoints the progress is zero.
static func segment(keys: Array, time: float) -> Vector2:
	if time <= float(keys[0].t):
		return Vector2.ZERO
	var start := latest(keys, time)
	if start == keys.size() - 1:
		return Vector2(start, 0.0)
	var first: Dictionary = keys[start]
	var second: Dictionary = keys[start + 1]
	var span := float(second.t) - float(first.t)
	if span <= 0.0:
		return Vector2(start + 1, 0.0)
	return Vector2(start, ease_curve(first.get("curve"), (time - float(first.t)) / span))


static func sample_number(keys: Array, time: float) -> float:
	var interval := segment(keys, time)
	var start := int(interval.x)
	var value := float(keys[start].v)
	if interval.y != 0.0:
		return lerpf(value, float(keys[start + 1].v), interval.y)
	return value


static func ease_curve(curve: Variant, progress: float) -> float:
	# Godot 4 refuses == between an Array and a String, so test the type first.
	if not curve is Array:
		if curve is String and curve == "stepped":
			return 0.0 if progress < 1.0 else 1.0
		return progress
	if progress <= 0.0 or progress >= 1.0:
		return clampf(progress, 0.0, 1.0)
	# Invert the Bezier x coordinate, then sample y at that parameter.
	var low := 0.0
	var high := 1.0
	var s := progress
	for i in 60:
		var x := _bezier(0.0, float(curve[0]), float(curve[2]), 1.0, s)
		if absf(x - progress) < 1e-7:
			break
		if x < progress:
			low = s
		else:
			high = s
		s = (low + high) * 0.5
	return _bezier(0.0, float(curve[1]), float(curve[3]), 1.0, s)


static func constraint_values(anim: Dictionary, time: float) -> Dictionary:
	var result := {}
	var t := sample_time(anim, time)
	for track in anim.get("constraintTracks", []):
		if not result.has(track.constraint):
			result[track.constraint] = {}
		var values: Dictionary = result[track.constraint]
		var keys: Array = track.get("keys", [])
		if not keys.is_empty() and t >= float(keys[0].t):
			values[track.prop] = sample_number(keys, t)
		if track.prop == "mix":
			var flags: Array = track.get("flags", [])
			for i in range(latest(flags, t) + 1):
				for flag in ["bend", "stretch", "compress"]:
					if flags[i].has(flag):
						values[flag] = flags[i][flag]
	return result


static func _bezier(a: float, b: float, c: float, d: float, t: float) -> float:
	var u := 1.0 - t
	return u * u * u * a + 3.0 * u * u * t * b + 3.0 * u * t * t * c + t * t * t * d
