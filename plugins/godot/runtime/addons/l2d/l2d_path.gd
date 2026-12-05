extends RefCounted

const Skeleton = preload("l2d_skeleton.gd")
const SAMPLES_PER_SPAN := 16


static func solve(sk: Skeleton, paths: Dictionary, constraints: Array) -> void:
	for constraint in constraints:
		var weight := float(constraint.mix)
		if weight == 0.0:
			continue
		var control := PackedVector2Array()
		for point in paths[constraint.path].points:
			control.append(sk.world[sk.indices[point.bone]] * Vector2(point.x, point.y))
		var polyline := _sample_path(control)
		var arc := PackedFloat64Array([0.0])
		for i in range(1, polyline.size()):
			arc.append(arc[i - 1] + polyline[i].distance_to(polyline[i - 1]))
		var total := arc[-1]
		if total <= 1e-9:
			continue
		var lengths := PackedFloat64Array()
		var sum := 0.0
		for name in constraint.bones:
			var length := _world_length(sk, sk.indices[name])
			lengths.append(length)
			sum += length
		var position := float(constraint.position)
		if constraint.spacing == "fit":
			if sum <= 1e-9:
				continue
			var factor := lerpf(1.0, total * (1.0 - position) / sum, weight)
			var first := int(sk.indices[constraint.bones[0]])
			sk.pose[first].scaleX *= factor
			sk.pose[first].scaleY *= factor
			sk.update_from(first)
			for i in lengths.size():
				lengths[i] = _world_length(sk, sk.indices[constraint.bones[i]])
		var distance := position * total
		for i in constraint.bones.size():
			var bone := int(sk.indices[constraint.bones[i]])
			var a := _point_at(polyline, arc, distance)
			distance += lengths[i]
			var direction := _point_at(polyline, arc, distance) - a
			var current := sk.world[bone]
			sk.move_world(bone, current.origin.lerp(a, weight), true)
			if direction.length() >= 1e-9:
				var angle := Skeleton.wrap_angle(rad_to_deg(direction.angle() - current.x.angle()))
				sk.rotate_world(bone, angle * weight)


static func _world_length(sk: Skeleton, bone: int) -> float:
	return float(sk.bones[bone].length) * sk.world[bone].x.length()


static func _sample_path(points: PackedVector2Array) -> PackedVector2Array:
	var result := PackedVector2Array([points[0]])
	for i in range(points.size() - 1):
		var p0 := points[maxi(i - 1, 0)]
		var p1 := points[i]
		var p2 := points[i + 1]
		var p3 := points[mini(i + 2, points.size() - 1)]
		for j in range(1, SAMPLES_PER_SPAN):
			result.append(p1.cubic_interpolate(p2, p0, p3, float(j) / SAMPLES_PER_SPAN))
		result.append(p2)
	return result


static func _point_at(points: PackedVector2Array, arc: PackedFloat64Array, distance: float) -> Vector2:
	if distance <= 0.0:
		for i in range(1, points.size()):
			var span := arc[i] - arc[i - 1]
			if span > 1e-12:
				return points[0] + (points[i] - points[i - 1]) * (distance / span)
		return points[0] + Vector2(distance, 0.0)
	if distance >= arc[-1]:
		for i in range(points.size() - 1, 0, -1):
			var span := arc[i] - arc[i - 1]
			if span > 1e-12:
				return points[-1] + (points[i] - points[i - 1]) * ((distance - arc[-1]) / span)
		return points[-1]
	var low := 0
	var high := points.size() - 1
	while high - low > 1:
		var middle := (low + high) >> 1
		if arc[middle] <= distance:
			low = middle
		else:
			high = middle
	var span := arc[high] - arc[low]
	var fraction := (distance - arc[low]) / span if span > 1e-12 else 0.0
	return points[low].lerp(points[high], fraction)
