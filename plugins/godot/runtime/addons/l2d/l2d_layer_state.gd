extends RefCounted

const AnimationSampler = preload("l2d_animation.gd")


static func layer_state_from_base(base_visible: bool, base_color: Color, track: Dictionary, time: float) -> Dictionary:
	var visible := base_visible
	var color := base_color
	var visibility: Array = track.get("visible", [])
	var active := AnimationSampler.latest(visibility, time)
	if active >= 0:
		visible = bool(visibility[active].v)
	var colors: Array = track.get("color", [])
	if not colors.is_empty():
		var interval := AnimationSampler.segment(colors, time)
		var index := int(interval.x)
		color = _color(colors[index].v)
		if interval.y != 0.0:
			color = color.lerp(_color(colors[index + 1].v), interval.y)
	return {"visible": visible, "color": color}


static func layer_state(layer: Dictionary, override: Dictionary, track: Dictionary, time: float) -> Dictionary:
	var visible := bool(override.get("visible", layer.get("visible", true)))
	var color := _color(layer.get("color", [1.0, 1.0, 1.0, 1.0]))
	return layer_state_from_base(visible, color, track, time)


static func deform(keys: Array, time: float, count: int) -> PackedVector2Array:
	var result := PackedVector2Array()
	if keys.is_empty():
		return result
	var interval := AnimationSampler.segment(keys, time)
	var index := int(interval.x)
	var start: Array = keys[index].offsets
	if start.size() != 2 * count:
		return result
	var end: Array = start if interval.y == 0.0 else keys[index + 1].offsets
	result.resize(count)
	for i in count:
		var first := Vector2(start[i * 2], start[i * 2 + 1])
		var second := Vector2(end[i * 2], end[i * 2 + 1])
		result[i] = first.lerp(second, interval.y)
	return result


static func _color(rgba: Array) -> Color:
	return Color(rgba[0], rgba[1], rgba[2], rgba[3])
