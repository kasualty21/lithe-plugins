extends RefCounted

const Skeleton = preload("l2d_skeleton.gd")
const AnimationSampler = preload("l2d_animation.gd")
const ExpressionStack = preload("l2d_expression.gd")
const IK = preload("l2d_ik.gd")
const Follow = preload("l2d_follow.gd")
const Transform = preload("l2d_transform.gd")
const Physics = preload("l2d_physics.gd")
const PathSolver = preload("l2d_path.gd")

var skeleton := Skeleton.new()
var _rig: Dictionary = {}
var _physics := Physics.new()
var _expression_stack := ExpressionStack.new()
var _has_physics := false
var _steps: Array[Dictionary] = []
var _paths: Dictionary = {}
var _path_constraints: Array = []


func initialize(data: Dictionary) -> bool:
	if not skeleton.initialize(data.bones):
		return false
	_rig = data
	_expression_stack.initialize(data)
	var groups := [data.get("ik", []), data.get("transforms", []), data.get("follows", [])]
	for kind in groups.size():
		for i in groups[kind].size():
			var constraint: Dictionary = groups[kind][i]
			var order = constraint.get("order")
			var step := {
				"kind": kind, "index": i, "constraint": constraint,
				"order": float(order) if (order is float or order is int) and is_finite(order) else INF,
			}
			if kind == 1:
				step.offset = Transform.bind_offset(skeleton, constraint)
			_steps.append(step)
	_steps.sort_custom(func(a, b):
		if a.order != b.order:
			return a.order < b.order
		if a.kind != b.kind:
			return a.kind < b.kind
		return a.index < b.index
	)
	var physics: Array = data.get("physics", [])
	_has_physics = not physics.is_empty()
	_physics.initialize(skeleton, physics)
	for path in data.get("paths", []):
		_paths[path.name] = path
	_path_constraints = data.get("pathConstraints", [])
	return true


func expression_stack(anim: Dictionary, options: Dictionary = {}) -> ExpressionStack:
	var has_active_layer := false
	for layer in options.get("layers", []):
		if float(layer.get("weight", 0.0)) > 0.0:
			has_active_layer = true
			break
	var outgoing: Variant = options.get("outgoing", null)
	var has_outgoing: bool = outgoing is Dictionary and float(outgoing.get("weight", 0.0)) > 0.0
	var has_mask: bool = anim.get("mask") is Dictionary
	var has_params: bool = not _rig.get("parameters", []).is_empty() and bool(options.get("include_parameters", true))
	if not has_mask and not has_active_layer and not has_outgoing and not has_params:
		return null
	_expression_stack.configure(anim, options)
	return _expression_stack


func _before_physics(anim: Dictionary, time: float, stack: ExpressionStack = null) -> void:
	var values: Dictionary
	if stack != null:
		stack.apply_bones(skeleton, time)
		values = stack.constraint_samples(time)
	else:
		AnimationSampler.apply(skeleton, anim, time)
		values = AnimationSampler.constraint_values(anim, time)
	for step in _steps:
		var constraint: Dictionary = step.constraint
		var animated: Dictionary = values.get(constraint.name, {})
		match step.kind:
			0:
				IK.solve(skeleton, constraint, animated)
			1:
				Transform.solve(skeleton, constraint, step.offset)
			2:
				Follow.solve(skeleton, constraint, animated)


func pose_at(anim: Dictionary, time: float, physics_enabled: bool, options: Dictionary = {}) -> ExpressionStack:
	var stack := expression_stack(anim, options)
	if physics_enabled and _has_physics:
		if anim.is_empty() and stack == null:
			_before_physics(anim, time, null)
			_physics.reset()
			_physics.update(skeleton, 0.0)
		else:
			_physics.reset()
			var duration := float(anim.get("duration", 0.0)) if not anim.is_empty() else maxf(0.0, time)
			var looping := bool(anim.get("loop", false)) if not anim.is_empty() else false
			var loop_duration := duration if looping else 0.0
			var preroll := minf(duration * 2.0, 30.0) if looping and duration > 0.0 else time
			preroll = clampf(preroll, 0.0, 3600.0)
			var start := time - preroll
			_before_physics(anim, start, stack)
			_physics.update(skeleton, 0.0, start, loop_duration)
			var previous := start
			var tick := 1
			while previous < time:
				var next := start + tick * Physics.STEP
				var delta := Physics.STEP
				if next >= time - Physics.EPSILON:
					next = time
					delta = maxf(0.0, time - previous)
				_before_physics(anim, next, stack)
				_physics.update(skeleton, delta, next, loop_duration)
				previous = next
				tick += 1
	else:
		_before_physics(anim, time, stack)
	PathSolver.solve(skeleton, _paths, _path_constraints)
	return stack


func advance(anim: Dictionary, time: float, delta: float, physics_enabled: bool, options: Dictionary = {}) -> ExpressionStack:
	var stack := expression_stack(anim, options)
	_before_physics(anim, time, stack)
	if physics_enabled and _has_physics:
		var loop_duration := float(anim.get("duration", 0.0)) if bool(anim.get("loop", false)) else 0.0
		_physics.update(skeleton, delta, time, loop_duration)
	PathSolver.solve(skeleton, _paths, _path_constraints)
	return stack
