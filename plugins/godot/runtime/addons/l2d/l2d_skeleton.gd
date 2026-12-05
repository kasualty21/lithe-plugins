extends RefCounted
## Bones and matrices in rig space, with parents stored before their children.

var bones: Array
var indices: Dictionary = {}
var parents: Array[int] = []
var pose: Array[Dictionary] = []
var world: Array[Transform2D] = []
var bind_inverse: Array[Transform2D] = []
var skin: Array[Transform2D] = []


func initialize(source: Array) -> bool:
	bones = source
	for bone in bones:
		var parent_name = bone.get("parent")
		var parent := int(indices.get(parent_name, -1))
		if parent_name != null and parent < 0:
			push_error("L2D: missing or out-of-order parent for %s" % bone.name)
			return false
		indices[bone.name] = parents.size()
		parents.append(parent)
		pose.append({})
		world.append(Transform2D.IDENTITY)
		bind_inverse.append(Transform2D.IDENTITY)
		skin.append(Transform2D.IDENTITY)
	reset_pose()
	update_from()
	for i in bones.size():
		bind_inverse[i] = inverse(world[i])
	update_from()
	return true


func reset_pose() -> void:
	for i in bones.size():
		var bone: Dictionary = bones[i]
		var local := pose[i]
		for prop in ["x", "y", "rotation", "scaleX", "scaleY"]:
			local[prop] = bone[prop]
		local.shearX = bone.get("shearX", 0.0)
		local.shearY = bone.get("shearY", 0.0)


func update_from(start: int = 0) -> void:
	for i in range(start, bones.size()):
		var p := pose[i]
		var rx := deg_to_rad(p.rotation + p.shearX)
		var ry := deg_to_rad(p.rotation + p.shearY + 90.0)
		var local := Transform2D(
			Vector2(cos(rx), sin(rx)) * p.scaleX,
			Vector2(cos(ry), sin(ry)) * p.scaleY,
			Vector2(p.x, p.y)
		)
		var parent := parents[i]
		if parent >= 0:
			local = compose(world[parent], bones[i].get("inherit", "normal"), local)
		world[i] = local
		skin[i] = local * bind_inverse[i]


static func compose(parent: Transform2D, mode: String, local: Transform2D) -> Transform2D:
	if mode == "normal":
		return parent * local
	var basis := Transform2D.IDENTITY
	match mode:
		"noRotationOrReflection":
			basis.x.x = parent.x.length()
			basis.y.y = parent.y.length()
		"noScale", "noScaleOrReflection":
			basis = Transform2D(parent.x.angle(), Vector2.ZERO)
			if mode == "noScale" and parent.determinant() < 0.0:
				basis.y = -basis.y
	var result := basis * local
	result.origin = parent * local.origin
	return result


static func inverse(matrix: Transform2D) -> Transform2D:
	return Transform2D.IDENTITY if matrix.determinant() == 0.0 else matrix.affine_inverse()


static func wrap_angle(degrees: float) -> float:
	var angle := fmod(degrees, 360.0)
	if angle > 180.0:
		return angle - 360.0
	if angle <= -180.0:
		return angle + 360.0
	return angle


func handedness(bone: int) -> float:
	var parent := parents[bone]
	return -1.0 if parent >= 0 and world[parent].determinant() < 0.0 else 1.0


func rotate_world(bone: int, delta: float) -> void:
	pose[bone].rotation += delta * handedness(bone)
	update_from(bone)


func move_world(bone: int, goal: Vector2, singular_fallback: bool = false) -> void:
	var parent := parents[bone]
	if parent >= 0:
		var matrix := world[parent]
		if matrix.determinant() == 0.0 and not singular_fallback:
			return
		goal = inverse(matrix) * goal
	pose[bone].x = goal.x
	pose[bone].y = goal.y
	update_from(bone)


func skin_vertices(vertices: PackedVector2Array, weights: Array, offsets: PackedVector2Array) -> PackedVector2Array:
	var result := PackedVector2Array()
	result.resize(vertices.size())
	for i in vertices.size():
		var vertex := vertices[i]
		if not offsets.is_empty():
			vertex += offsets[i]
		var influences: Array = weights[i]
		var point := Vector2.ZERO
		for j in range(0, influences.size(), 2):
			point += (skin[int(influences[j])] * vertex) * float(influences[j + 1])
		result[i] = point
	return result
