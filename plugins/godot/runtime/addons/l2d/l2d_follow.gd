extends RefCounted

const Skeleton = preload("l2d_skeleton.gd")


static func solve(sk: Skeleton, constraint: Dictionary, values: Dictionary) -> void:
	# The reference solver skips local/relative constraints.
	if constraint.get("local", false) or constraint.get("relative", false):
		return
	var mix: Dictionary = constraint.mix.duplicate()
	mix.merge(values, true)
	var offset: Dictionary = constraint.offset
	var goal := sk.world[sk.indices[constraint.target]]
	for name in constraint.bones:
		var bone := int(sk.indices[name])
		var local := sk.pose[bone]
		var current := sk.world[bone]
		if float(mix.rotate) != 0.0:
			var delta := Skeleton.wrap_angle(rad_to_deg(goal.x.angle() - current.x.angle()))
			sk.rotate_world(bone, (delta + float(offset.rotation)) * float(mix.rotate))
			current = sk.world[bone]
		if float(mix.x) != 0.0 or float(mix.y) != 0.0:
			var target := goal * Vector2(offset.x, offset.y)
			sk.move_world(bone, Vector2(
				lerpf(current.origin.x, target.x, mix.x),
				lerpf(current.origin.y, target.y, mix.y)
			))
			current = sk.world[bone]
		if float(mix.scaleX) != 0.0 or float(mix.scaleY) != 0.0:
			if current.x.length() >= 1e-12:
				local.scaleX *= lerpf(1.0, (goal.x.length() + float(offset.scaleX)) / current.x.length(), mix.scaleX)
			if current.y.length() >= 1e-12:
				local.scaleY *= lerpf(1.0, (goal.y.length() + float(offset.scaleY)) / current.y.length(), mix.scaleY)
			sk.update_from(bone)
			current = sk.world[bone]
		if float(mix.shearY) != 0.0:
			var delta := Skeleton.wrap_angle(rad_to_deg(
				(goal.y.angle() - goal.x.angle()) - (current.y.angle() - current.x.angle())
			))
			local.shearY += (delta + float(offset.shearY)) * float(mix.shearY) * sk.handedness(bone)
			sk.update_from(bone)
