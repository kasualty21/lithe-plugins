extends RefCounted

const Skeleton = preload("l2d_skeleton.gd")


static func solve(sk: Skeleton, constraint: Dictionary, values: Dictionary) -> void:
	var weight := float(values.get("mix", constraint.mix))
	if weight == 0.0:
		return
	var first := int(sk.indices[constraint.bones[0]])
	var target: Vector2 = sk.world[sk.indices[constraint.target]].origin
	var base := sk.world[first]
	var goal := target - base.origin
	var distance := goal.length()
	if distance < 1e-6:
		return
	var stretch := bool(values.get("stretch", constraint.get("stretch", false)))
	var compress := bool(values.get("compress", constraint.get("compress", false)))
	var uniform := bool(constraint.get("uniform", false))
	if constraint.bones.size() == 1:
		var length := float(sk.bones[first].length)
		sk.rotate_world(first, Skeleton.wrap_angle(rad_to_deg(goal.angle() - base.x.angle())) * weight)
		var reach := sk.world[first].x.length() * length
		if reach >= 1e-9 and ((stretch and distance > reach) or (compress and distance < reach)):
			_scale(sk, first, lerpf(1.0, distance / reach, weight), uniform)
		return

	var second := int(sk.indices[constraint.bones[1]])
	var child := sk.world[second]
	var joint := child.origin - base.origin
	var tip_delta := child.x * float(sk.bones[second].length)
	var a := joint.length()
	var b := tip_delta.length()
	if a < 1e-9 or b < 1e-9:
		return
	if constraint.get("fit", "bend") == "scale":
		var end := joint + tip_delta
		if end.length() >= 1e-9:
			sk.rotate_world(first, Skeleton.wrap_angle(rad_to_deg(goal.angle() - end.angle())) * weight)
			_scale(sk, first, lerpf(1.0, distance / end.length(), weight), true)
		return

	var reach := minf(maxf(distance, absf(a - b) + 1e-4), a + b - 1e-4)
	var extending := stretch and distance > a + b
	if extending:
		reach = a + b
	var angle := acos(clampf((a * a + reach * reach - b * b) / (2.0 * a * reach), -1.0, 1.0))
	var bend := int(values.get("bend", constraint.bend))
	var joint_angle := goal.angle() + (-angle if bend == 1 else angle)
	var child_heading := (Vector2.from_angle(goal.angle()) * reach - Vector2.from_angle(joint_angle) * a).angle()
	sk.rotate_world(first, Skeleton.wrap_angle(rad_to_deg(joint_angle - joint.angle())) * weight)
	sk.rotate_world(second, Skeleton.wrap_angle(rad_to_deg(child_heading - sk.world[second].x.angle())) * weight)
	if extending:
		_scale(sk, first, lerpf(1.0, distance / (a + b), weight), uniform)


static func _scale(sk: Skeleton, bone: int, factor: float, uniform: bool) -> void:
	sk.pose[bone].scaleX *= factor
	if uniform:
		sk.pose[bone].scaleY *= factor
	sk.update_from(bone)
