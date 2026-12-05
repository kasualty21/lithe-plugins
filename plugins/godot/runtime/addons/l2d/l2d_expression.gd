extends RefCounted
## Layered animation and parameter evaluation matching src/core/expression.ts.
## Evaluation order: base, optional outgoing crossfade, explicit layers in order,
## then parameters in rig order.

const Skeleton = preload("l2d_skeleton.gd")
const AnimationSampler = preload("l2d_animation.gd")
const LayerState = preload("l2d_layer_state.gd")

const POSE_PROPERTIES := ["x", "y", "rotation", "shearX", "shearY", "scaleX", "scaleY"]
const FOLLOW_MIX_PROPERTIES := ["rotate", "x", "y", "scaleX", "scaleY", "shearY"]

var _rig: Dictionary = {}
var _clips: Array[Dictionary] = []
var _ik: Dictionary = {}
var _follows: Dictionary = {}
var _non_looping_anims: Dictionary = {}
var _layer_names: Array = []
var _has_constraint_clips := false
var _has_draw_order_clips := false
var _has_complete_clip := false


func initialize(rig: Dictionary) -> void:
	_rig = rig
	_ik.clear()
	for c in rig.get("ik", []):
		_ik[c.name] = c
	_follows.clear()
	for c in rig.get("follows", []):
		_follows[c.name] = c
	_non_looping_anims.clear()
	for a in rig.get("animations", []):
		if not bool(a.get("loop", false)) and not _non_looping_anims.has(a.name):
			_non_looping_anims[a.name] = a
	_layer_names.clear()
	for l in rig.get("layers", []):
		_layer_names.append(l.name)


static func masked_bones(bones: Array, mask: Dictionary) -> Dictionary:
	var allowed := {}
	for b in mask.get("bones", []):
		allowed[b] = true
	for bone in bones:
		var parent_name = bone.get("parent")
		if parent_name != null and allowed.has(parent_name):
			allowed[bone.name] = true
	return allowed


static func parameter_time(min_val: float, max_val: float, value: float, duration: float) -> float:
	return clampf((value - min_val) / (max_val - min_val), 0.0, 1.0) * duration


static func _mix(from: float, to: float, weight: float) -> float:
	return to if weight == 1.0 else from + (to - from) * weight


func configure(base: Dictionary, options: Dictionary = {}) -> void:
	_clips.clear()
	_has_constraint_clips = false
	_has_draw_order_clips = false
	_has_complete_clip = false

	if not base.is_empty():
		_push_clip(base, null, 0.0, 1.0, "add", false, false, null)

	var outgoing = options.get("outgoing")
	if outgoing is Dictionary and not outgoing.is_empty():
		_push_clip(
			outgoing.animation,
			outgoing.get("time", null),
			float(outgoing.get("clock_offset", 0.0)),
			float(outgoing.get("weight", 0.0)),
			"replace",
			true,
			false,
			options.get("outgoing_pose", null)
		)

	var layers: Array = options.get("layers", [])
	for layer in layers:
		_push_clip(
			layer.animation,
			layer.get("time", null),
			float(layer.get("clock_offset", 0.0)),
			float(layer.get("weight", 0.0)),
			str(layer.get("mode", "add")),
			false,
			false,
			null
		)

	var include_params := bool(options.get("include_parameters", true))
	var params: Array = _rig.get("parameters", [])
	if include_params and not params.is_empty():
		var input_params: Dictionary = options.get("params", {})
		for p in params:
			var p_min := float(p.min)
			var p_max := float(p.max)
			if not (p_max > p_min):
				continue
			var anim: Variant = _non_looping_anims.get(p.animation)
			if not (anim is Dictionary):
				continue
			var p_default := float(p.default)
			var raw = input_params.get(p.name, null)
			var value := float(raw) if (raw is float or raw is int) and is_finite(float(raw)) else p_default
			var at_default := absf(value - p_default) <= absf(p_max - p_min) * 1e-6
			var t := parameter_time(p_min, p_max, value, float(anim.get("duration", 0.0)))
			_push_clip(anim, t, 0.0, 1.0, "add", false, at_default, null)


func _push_clip(
	anim: Dictionary,
	fixed_time: Variant,
	clock_offset: float,
	weight: float,
	mode: String,
	complete: bool,
	at_rest: bool,
	poses: Variant
) -> void:
	if not (weight > 0.0):
		return
	var mask = anim.get("mask")
	var mask_bones: Variant = null
	var mask_layers: Variant = null
	if mask is Dictionary:
		mask_bones = masked_bones(_rig.get("bones", []), mask)
		var lset := {}
		for lname in mask.get("layers", []):
			lset[lname] = true
		mask_layers = lset
	var entry := {
		"animation": anim,
		"time": fixed_time,
		"clock_offset": clock_offset,
		"weight": weight,
		"mode": mode,
		"bones": mask_bones,
		"layers": mask_layers,
		"complete": complete,
		"at_rest": at_rest,
		"poses": poses,
	}
	_clips.append(entry)
	if complete:
		_has_complete_clip = true
	if not anim.get("constraintTracks", []).is_empty():
		_has_constraint_clips = true
	if not anim.get("drawOrder", []).is_empty():
		_has_draw_order_clips = true


func _apply_bones_to(skeleton: Skeleton, pose_out: Array[Dictionary], time: float) -> void:
	var bones := skeleton.bones
	var bone_count := bones.size()
	for i in bone_count:
		var b: Dictionary = bones[i]
		var p: Dictionary = pose_out[i]
		p.x = float(b.x)
		p.y = float(b.y)
		p.rotation = float(b.rotation)
		p.scaleX = float(b.scaleX)
		p.scaleY = float(b.scaleY)
		p.shearX = float(b.get("shearX", 0.0))
		p.shearY = float(b.get("shearY", 0.0))

	for s in _clips:
		var weight := minf(1.0, float(s.weight))
		var sample_t := float(s.time) if s.time != null else time + float(s.clock_offset)
		if s.complete:
			var snapshot = s.poses
			if snapshot is Array and snapshot.size() == bone_count:
				for i in bone_count:
					var dst: Dictionary = pose_out[i]
					var src: Dictionary = snapshot[i]
					for prop in POSE_PROPERTIES:
						dst[prop] = _mix(float(dst[prop]), float(src[prop]), weight)
				continue
			var t := AnimationSampler.sample_time(s.animation, sample_t)
			var keyed := {}
			for track in s.animation.get("tracks", []):
				var keys: Array = track.get("keys", [])
				if keys.is_empty():
					continue
				if s.bones != null and not s.bones.has(track.bone):
					continue
				var bi := int(skeleton.indices.get(track.bone, -1))
				if bi < 0:
					continue
				if not keyed.has(bi):
					keyed[bi] = {}
				keyed[bi][track.prop] = AnimationSampler.sample_number(keys, t)
			for i in bone_count:
				var bone: Dictionary = bones[i]
				var p: Dictionary = pose_out[i]
				var bone_keys: Dictionary = keyed.get(i, {})
				for prop in POSE_PROPERTIES:
					var is_scale: bool = prop == "scaleX" or prop == "scaleY"
					var setup := float(bone.get(prop, 0.0))
					var v := float(bone_keys.get(prop, 1.0 if is_scale else 0.0))
					var to := setup * v if is_scale else setup + v
					p[prop] = _mix(float(p[prop]), to, weight)
			continue

		var t := AnimationSampler.sample_time(s.animation, sample_t)
		for track in s.animation.get("tracks", []):
			var keys: Array = track.get("keys", [])
			if keys.is_empty():
				continue
			if s.bones != null and not s.bones.has(track.bone):
				continue
			var bi := int(skeleton.indices.get(track.bone, -1))
			if bi < 0:
				continue
			var prop: String = track.prop
			var p: Dictionary = pose_out[bi]
			if not p.has(prop):
				continue
			var is_scale: bool = prop == "scaleX" or prop == "scaleY"
			var value := AnimationSampler.sample_number(keys, t)
			if s.mode == "replace":
				var setup := float(bones[bi].get(prop, 0.0))
				p[prop] = _mix(float(p[prop]), setup * value if is_scale else setup + value, weight)
			elif is_scale:
				p[prop] = float(p[prop]) * _mix(1.0, value, weight)
			else:
				p[prop] = float(p[prop]) + value * weight


func apply_bones(skeleton: Skeleton, time: float) -> void:
	_apply_bones_to(skeleton, skeleton.pose, time)
	skeleton.update_from()


func sample_bone_pose(skeleton: Skeleton, time: float, out: Array[Dictionary]) -> void:
	_apply_bones_to(skeleton, out, time)


func _sample_animation_constraints(
	anim: Dictionary,
	sample_t: float,
	mask_bones: Variant,
	weight: float,
	result: Dictionary
) -> void:
	var tracks: Array = anim.get("constraintTracks", [])
	if tracks.is_empty():
		return
	var t := AnimationSampler.sample_time(anim, sample_t)
	for track in tracks:
		var prop: String = track.prop
		var cname: String = track.constraint
		var ik: Variant = _ik.get(cname) if prop == "mix" else null
		var follow: Variant = _follows.get(cname) if prop != "mix" else null
		var driven = ik.bones if ik != null else (follow.bones if follow != null else null)
		if driven == null:
			continue
		if mask_bones != null:
			var masked_out := false
			for bname in driven:
				if not mask_bones.has(bname):
					masked_out = true
					break
			if masked_out:
				continue
		if not result.has(cname):
			result[cname] = {}
		var state: Dictionary = result[cname]
		var keys: Array = track.get("keys", [])
		if not keys.is_empty() and t >= float(keys[0].t):
			var value := AnimationSampler.sample_number(keys, t)
			var setup := float(ik.mix) if ik != null else float(follow.mix[prop])
			state[prop] = _mix(float(state.get(prop, setup)), value, weight)
		if ik != null and weight >= 0.5:
			var flags: Array = track.get("flags", [])
			for i in range(AnimationSampler.latest(flags, t) + 1):
				for flag in ["bend", "stretch", "compress"]:
					if flags[i].has(flag):
						state[flag] = flags[i][flag]


func constraint_samples(time: float) -> Dictionary:
	if (not _has_constraint_clips and not _has_complete_clip) or (_ik.is_empty() and _follows.is_empty()):
		return {}
	var result := {}
	for s in _clips:
		var weight := minf(1.0, float(s.weight))
		var sample_t := float(s.time) if s.time != null else time + float(s.clock_offset)
		if s.complete:
			var outgoing := {}
			_sample_animation_constraints(s.animation, sample_t, s.bones, 1.0, outgoing)
			if result.is_empty() and outgoing.is_empty():
				continue
			var names := {}
			for n in result.keys():
				names[n] = true
			for n in outgoing.keys():
				names[n] = true
			for cname in names.keys():
				var from: Dictionary = result.get(cname, {})
				var to: Dictionary = outgoing.get(cname, {})
				if _ik.has(cname):
					var ik: Dictionary = _ik[cname]
					var setup_mix := float(ik.mix)
					from["mix"] = _mix(float(from.get("mix", setup_mix)), float(to.get("mix", setup_mix)), weight)
					if weight >= 0.5:
						from["bend"] = to.get("bend", ik.get("bend", 1))
						from["stretch"] = to.get("stretch", ik.get("stretch", false))
						from["compress"] = to.get("compress", ik.get("compress", false))
				elif _follows.has(cname):
					var follow: Dictionary = _follows[cname]
					for prop in FOLLOW_MIX_PROPERTIES:
						var setup_val := float(follow.mix[prop])
						from[prop] = _mix(float(from.get(prop, setup_val)), float(to.get(prop, setup_val)), weight)
				result[cname] = from
			continue
		_sample_animation_constraints(s.animation, sample_t, s.bones, weight, result)
	return result


static func _find_layer_track(anim: Dictionary, layer_name: String) -> Dictionary:
	for track in anim.get("layerTracks", []):
		if track.layer == layer_name:
			return track
	return {}


static func _find_deform_track(anim: Dictionary, layer_name: String) -> Dictionary:
	for track in anim.get("deforms", []):
		if track.layer == layer_name:
			return track
	return {}


func layer_state(layer: Dictionary, skin_override: Dictionary, time: float) -> Dictionary:
	var lname: String = layer.name
	var base_visible := bool(skin_override.get("visible", layer.get("visible", true)))
	var base_color_arr: Array = layer.get("color", [1.0, 1.0, 1.0, 1.0])
	var base_color := Color(base_color_arr[0], base_color_arr[1], base_color_arr[2], base_color_arr[3])
	var out_visible := base_visible
	var out_color := base_color

	for s in _clips:
		if s.at_rest:
			continue
		var allowed: bool = s.layers == null or s.layers.has(lname)
		var track := _find_layer_track(s.animation, lname) if allowed else {}
		if not s.complete and track.is_empty():
			continue
		var weight := minf(1.0, float(s.weight))
		var sample_t := float(s.time) if s.time != null else time + float(s.clock_offset)
		var t := AnimationSampler.sample_time(s.animation, sample_t)
		var start_visible := base_visible if s.complete else out_visible
		var start_color := base_color if s.complete else out_color
		var next := LayerState.layer_state_from_base(start_visible, start_color, track, t)
		if weight >= 0.5:
			out_visible = next.visible
		if weight == 1.0:
			out_color = next.color
		else:
			out_color = out_color.lerp(next.color, weight)

	return {"visible": out_visible, "color": out_color}


func deform(layer_name: String, time: float, count: int) -> PackedVector2Array:
	var found := false
	var out := PackedVector2Array()
	for s in _clips:
		var allowed: bool = s.layers == null or s.layers.has(layer_name)
		var track := _find_deform_track(s.animation, layer_name) if allowed else {}
		var keys: Array = track.get("keys", [])
		var weight := minf(1.0, float(s.weight))
		var valid := not keys.is_empty()
		if valid:
			for k in keys:
				if k.offsets.size() != 2 * count:
					valid = false
					break
		if not valid:
			if s.complete and found:
				for i in count:
					out[i] = out[i].lerp(Vector2.ZERO, weight)
			continue
		var sample_t := float(s.time) if s.time != null else time + float(s.clock_offset)
		var t := AnimationSampler.sample_time(s.animation, sample_t)
		var next := LayerState.deform(keys, t, count)
		if next.is_empty():
			continue
		if not found:
			out.resize(count)
			out.fill(Vector2.ZERO)
			found = true
		if s.mode == "add":
			for i in count:
				out[i] += next[i] * weight
		else:
			for i in count:
				out[i] = out[i].lerp(next[i], weight)
	return out if found else PackedVector2Array()


func draw_order(time: float) -> Variant:
	if not _has_draw_order_clips and not _has_complete_clip:
		return null
	var order: Variant = null
	for s in _clips:
		var weight := minf(1.0, float(s.weight))
		if weight < 0.5 or s.at_rest:
			continue
		var sample_t := float(s.time) if s.time != null else time + float(s.clock_offset)
		var orders: Array = s.animation.get("drawOrder", [])
		var t := AnimationSampler.sample_time(s.animation, sample_t)
		var idx := AnimationSampler.latest(orders, t)
		if s.complete:
			order = null
		if idx < 0:
			continue
		var keyed: Array = orders[idx].order
		if s.layers == null:
			order = keyed
		else:
			var selected: Array = []
			for n in keyed:
				if s.layers.has(n):
					selected.append(n)
			var base_order: Array = order if order != null else _layer_names
			var next_order: Array = []
			var si := 0
			for n in base_order:
				if s.layers.has(n):
					if si < selected.size():
						next_order.append(selected[si])
						si += 1
					else:
						next_order.append(n)
				else:
					next_order.append(n)
			order = next_order
	return order
