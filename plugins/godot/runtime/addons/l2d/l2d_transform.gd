extends RefCounted

const Skeleton = preload("l2d_skeleton.gd")


static func bind_offset(sk: Skeleton, constraint: Dictionary) -> Transform2D:
	var source := int(sk.indices[constraint.bone])
	var target := int(sk.indices[constraint.target])
	# At initialization the current matrices are the setup matrices.
	return sk.bind_inverse[target] * sk.world[source]


static func solve(sk: Skeleton, constraint: Dictionary, offset: Transform2D) -> void:
	var bone := int(sk.indices[constraint.bone])
	var goal := sk.world[sk.indices[constraint.target]] * offset
	var current := sk.world[bone]
	var local := sk.pose[bone]
	var scale_weight := float(constraint.scale)
	if scale_weight > 0.0:
		if current.x.length() >= 1e-12:
			local.scaleX *= lerpf(1.0, goal.x.length() / current.x.length(), scale_weight)
		if current.y.length() >= 1e-12:
			local.scaleY *= lerpf(1.0, goal.y.length() / current.y.length(), scale_weight)
		sk.update_from(bone)
	if float(constraint.rotate) > 0.0:
		var delta := rad_to_deg(goal.x.angle() - sk.world[bone].x.angle())
		sk.rotate_world(bone, Skeleton.wrap_angle(delta) * float(constraint.rotate))
	if float(constraint.translate) > 0.0:
		var origin := sk.world[bone].origin.lerp(goal.origin, float(constraint.translate))
		sk.move_world(bone, origin)
