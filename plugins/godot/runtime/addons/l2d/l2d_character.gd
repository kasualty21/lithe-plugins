@tool
extends Node2D
## Runtime character exported by the L2D CLI. Coordinates are pixels, with +Y down.

signal animation_finished(animation_name: String)
signal layer_changed(slot: Variant, animation_name: String)
signal param_changed(param_name: String, value: float)

const AnimationSampler = preload("l2d_animation.gd")
const ExpressionStack = preload("l2d_expression.gd")
const ExpressionPlayback = preload("l2d_expression_playback.gd")
const LayerState = preload("l2d_layer_state.gd")
const Poser = preload("l2d_poser.gd")
const BackdropBlend = preload("l2d_backdrop_blend.gdshader")
const ClipNormalShader = preload("l2d_clip_normal.gdshader")
const ClipAdditiveShader = preload("l2d_clip_additive.gdshader")

const MAX_CLIP_POINTS := 64
const AUTO_BLINK_SLOT := "__l2d_auto_blink__"

@export_file("*.json") var data_path: String
@export var animation: String = ""
@export var skin: String = ""
@export var speed: float = 1.0
@export var playing: bool = true
@export var physics_enabled: bool = true
@export var auto_blink: bool = false:
	set = set_auto_blink,
	get = is_auto_blink

var _data: Dictionary = {}
var _animations: Dictionary = {}
var _skins: Dictionary = {}
var _parameters: Dictionary = {}
var _parameter_list: Array = []
var _param_values: Dictionary = {}
var _active_animation: Dictionary = {}
var _active_skin: Dictionary = {}
var _pages: Array[Texture2D] = []
var _layers: Dictionary = {}
var _draw_order: Array = []
var _layer_tracks: Dictionary = {}
var _deforms: Dictionary = {}
var _clip_entries: Array[Dictionary] = []
var _layer_clips: Dictionary = {}
var _clip_warned := false
var _poser: Poser
var _expression_playback := ExpressionPlayback.new()
var _transition: Dictionary = {}
var _capture_stack: ExpressionStack
var _time := 0.0
var _physics_was_enabled := false
var _auto_blink := false


func _ready() -> void:
	set_process(false)
	if not Engine.is_editor_hint() and not data_path.is_empty():
		load_character(data_path)


## Load an L2D runtime v1 or v2 JSON file. Set load_graphics to false for headless pose queries.
func load_character(path: String, load_graphics: bool = true) -> bool:
	var file := FileAccess.open(path, FileAccess.READ)
	if file == null:
		return _load_error(path, "could not open file (%s)" % error_string(FileAccess.get_open_error()))
	var source: Variant = JSON.parse_string(file.get_as_text())
	if not source is Dictionary:
		return _load_error(path, "expected a JSON object")
	var version = source.get("version")
	var valid_version := (version is int or version is float) and (float(version) == 1.0 or float(version) == 2.0)
	if source.get("format") != "l2d-runtime" or not valid_version:
		return _load_error(path, "unsupported format/version %s/%s (expected l2d-runtime/1 or 2)"
			% [str(source.get("format")), str(version)])
	if not (source.get("bones") is Array and source.get("layers") is Array
			and source.get("animations") is Array and source.get("atlas") is Dictionary
			and source.atlas.get("pages") is Array):
		return _load_error(path, "missing runtime bones, layers, animations or atlas pages")
	var textures: Array[Texture2D] = []
	if load_graphics:
		for page in source.atlas.pages:
			var image_path := path.get_base_dir().path_join(page.image)
			var texture: Texture2D
			if ResourceLoader.exists(image_path, "Texture2D"):
				texture = ResourceLoader.load(image_path, "Texture2D") as Texture2D
			else:
				var image := Image.load_from_file(image_path)
				if image != null and not image.is_empty():
					texture = ImageTexture.create_from_image(image)
			if texture == null:
				return _load_error(path, "could not load atlas page %s" % image_path)
			textures.append(texture)
	var poser := Poser.new()
	if not poser.initialize(source):
		return false

	for layer in _layers.values():
		if layer.backdrop != null:
			remove_child(layer.backdrop)
			layer.backdrop.queue_free()
		remove_child(layer.node)
		layer.node.queue_free()
	_layers.clear()
	_draw_order.clear()
	_clip_entries.clear()
	_layer_clips.clear()
	_clip_warned = false
	_expression_playback.clear_all()
	_param_values.clear()
	_transition.clear()
	_capture_stack = null

	_data = source
	_poser = poser
	_pages = textures
	data_path = path
	_time = 0.0
	_animations = _index_by_name(source.animations)
	_skins = _index_by_name(source.get("skins", []))
	_parameter_list = source.get("parameters", []).duplicate(true)
	_parameters = _index_by_name(_parameter_list)

	if not animation.is_empty() and not _animations.has(animation):
		push_warning("L2D: unknown animation %s" % animation)
		animation = ""
	if not skin.is_empty() and not _skins.has(skin):
		push_warning("L2D: unknown skin %s" % skin)
		skin = ""
	_active_skin = _skins.get(skin, {}).get("layers", {})
	_select_animation(animation)
	if load_graphics:
		_build_layers()
	if _auto_blink and _animations.has("blink"):
		_expression_playback.set_slot(AUTO_BLINK_SLOT, _animations["blink"], {"loop": true})
	seek(0.0)
	set_process(true)
	return true


## Play a base animation. `options` may be a Dictionary ({loop, from, fade}) or a bool loop override.
func play(animation_name: String, options: Variant = null) -> bool:
	if not _animations.has(animation_name):
		push_warning("L2D: unknown animation %s" % animation_name)
		return false
	var loop_override: Variant = null
	var from_time := 0.0
	var fade := 0.0
	if options is Dictionary:
		loop_override = options.get("loop", null)
		from_time = float(options.get("from", 0.0))
		fade = float(options.get("fade", 0.0))
	elif options is bool:
		loop_override = options
	if not is_finite(from_time):
		push_error("L2D: start time must be finite")
		return false
	if ExpressionPlayback.checked_fade(fade) < 0.0:
		return false

	if fade > 0.0 and not _active_animation.is_empty():
		var snapshot: Variant = null
		if not _transition.is_empty():
			var prev_weight := ExpressionPlayback.fade_weight(
				1.0, 0.0, float(_transition.elapsed), float(_transition.duration)
			)
			if prev_weight > 0.0:
				snapshot = _capture_base_pose(_active_animation, _time, _transition, prev_weight)
		_transition = {
			"animation": _active_animation,
			"time": _time,
			"elapsed": 0.0,
			"duration": fade,
			"snapshot": snapshot,
		}
	else:
		_transition.clear()

	_select_animation(animation_name)
	if loop_override != null:
		_active_animation.loop = bool(loop_override)
	playing = true
	if _transition.is_empty():
		seek(from_time)
	else:
		_time = from_time
		var stack := _poser.advance(_active_animation, _time, 0.0, physics_enabled, _pose_options(_time))
		_physics_was_enabled = physics_enabled
		_update_layers(stack)
	return true


func set_layer(slot: Variant, animation_name: String, options: Dictionary = {}) -> bool:
	if not _animations.has(animation_name):
		push_warning("L2D: unknown animation %s" % animation_name)
		return false
	if not _expression_playback.set_slot(slot, _animations[animation_name], options):
		return false
	layer_changed.emit(slot, animation_name)
	if _poser != null and not playing:
		_refresh_pose()
	return true


func clear_layer(slot: Variant, options: Dictionary = {}) -> void:
	_expression_playback.clear_slot(slot, options)
	layer_changed.emit(slot, "")
	if _poser != null and not playing:
		_refresh_pose()


func set_param(param_name: String, value: float) -> bool:
	if not _parameters.has(param_name):
		push_warning("L2D: unknown parameter %s" % param_name)
		return false
	if not is_finite(value):
		push_error("L2D: parameter value must be finite")
		return false
	var p: Dictionary = _parameters[param_name]
	var clamped := clampf(value, float(p.min), float(p.max))
	_param_values[param_name] = clamped
	param_changed.emit(param_name, clamped)
	if _poser != null and not playing:
		_refresh_pose()
	return true


func get_param(param_name: String) -> float:
	if not _parameters.has(param_name):
		return NAN
	if _param_values.has(param_name):
		return float(_param_values[param_name])
	return float(_parameters[param_name].default)


func set_auto_blink(enabled: bool) -> void:
	_auto_blink = enabled
	if _animations.is_empty():
		return
	if not enabled:
		_expression_playback.clear_slot(AUTO_BLINK_SLOT)
	else:
		if not _animations.has("blink"):
			push_warning('L2D: auto_blink needs a "blink" animation')
			_auto_blink = false
			return
		_expression_playback.set_slot(AUTO_BLINK_SLOT, _animations["blink"], {"loop": true})
	if _poser != null and not playing:
		_refresh_pose()


func is_auto_blink() -> bool:
	return _auto_blink


func pause() -> void:
	playing = false


func resume() -> void:
	if not _active_animation.is_empty():
		playing = true


func seek(time: float) -> void:
	if _poser == null or not is_finite(time):
		return
	_time = time
	_transition.clear()
	_expression_playback.seek(time)
	var stack := _poser.pose_at(_active_animation, _time, physics_enabled, _pose_options(_time))
	_physics_was_enabled = physics_enabled
	_update_layers(stack)


func set_skin(skin_name: String) -> bool:
	if not skin_name.is_empty() and not _skins.has(skin_name):
		push_warning("L2D: unknown skin %s" % skin_name)
		return false
	skin = skin_name
	_active_skin = _skins.get(skin, {}).get("layers", {})
	for layer in _layers.values():
		_set_mesh(layer)
	if _poser != null:
		_refresh_pose()
	return true


func animation_names() -> Array:
	return _animations.keys()


func base_animation_names() -> Array:
	var param_anims := {}
	for p in _parameter_list:
		param_anims[p.animation] = true
	var result := []
	for a in _data.get("animations", []):
		if param_anims.has(a.name):
			continue
		if not (a.get("mask") is Dictionary):
			result.append(a.name)
	return result


func expression_names() -> Array:
	var param_anims := {}
	for p in _parameter_list:
		param_anims[p.animation] = true
	var result := []
	for a in _data.get("animations", []):
		if param_anims.has(a.name):
			continue
		if a.get("mask") is Dictionary:
			result.append(a.name)
	return result


func parameters() -> Array:
	return _parameter_list.duplicate(true)


func skin_names() -> Array:
	return _skins.keys()


## Map of bone names to world origins within the character's rig.
func bone_origins() -> Dictionary:
	var result := {}
	if _poser == null:
		return result
	var skeleton := _poser.skeleton
	for i in skeleton.bones.size():
		var origin := skeleton.world[i].origin
		result[skeleton.bones[i].name] = [origin.x, origin.y]
	return result


func _process(delta: float) -> void:
	if _poser == null:
		return
	var has_base := not _active_animation.is_empty()
	var step := delta * speed if playing and speed != 0.0 else 0.0
	if playing and speed != 0.0 and (has_base or not _expression_playback.is_empty() or not _transition.is_empty()):
		var next := _time
		var finished := false
		if has_base:
			next = _time + step
			var duration := float(_active_animation.duration)
			var looping := bool(_active_animation.get("loop", false)) and duration > 0.0
			finished = not looping and (next >= duration if step > 0.0 else next <= 0.0)
			if not looping:
				next = clampf(next, 0.0, duration)
		var step_dt := maxf(0.0, next - _time) if has_base else maxf(0.0, step)
		if step < 0.0 or _physics_was_enabled != physics_enabled:
			seek(next)
		else:
			_expression_playback.advance(step_dt)
			if not _transition.is_empty() and step_dt > 0.0:
				var t_step := minf(step_dt, float(_transition.duration) - float(_transition.elapsed))
				_transition.time = float(_transition.time) + t_step
				_transition.elapsed = float(_transition.elapsed) + t_step
				if float(_transition.elapsed) >= float(_transition.duration):
					_transition.clear()
			_time = next
			var stack := _poser.advance(_active_animation, _time, step_dt, physics_enabled, _pose_options(_time))
			_update_layers(stack)
		if finished:
			playing = false
			animation_finished.emit(animation)
	elif _physics_was_enabled != physics_enabled:
		seek(_time)


func _refresh_pose() -> void:
	var stack := _poser.advance(_active_animation, _time, 0.0, physics_enabled, _pose_options(_time))
	_update_layers(stack)


func _pose_options(time: float) -> Dictionary:
	var opts := {}
	var layers := _expression_playback.pose_layers(time)
	if not layers.is_empty():
		opts["layers"] = layers
	if not _param_values.is_empty():
		opts["params"] = _param_values
	if not _transition.is_empty():
		opts["outgoing"] = {
			"animation": _transition.animation,
			"clock_offset": float(_transition.time) - time,
			"weight": ExpressionPlayback.fade_weight(
				1.0, 0.0, float(_transition.elapsed), float(_transition.duration)
			),
		}
		if _transition.get("snapshot") != null:
			opts["outgoing_pose"] = _transition.snapshot
	return opts


func _capture_base_pose(base: Dictionary, time: float, prev: Dictionary, prev_weight: float) -> Array[Dictionary]:
	if _capture_stack == null:
		_capture_stack = ExpressionStack.new()
		_capture_stack.initialize(_data)
	var out: Array[Dictionary] = []
	for _b in _poser.skeleton.bones:
		out.append({})
	_capture_stack.configure(base, {
		"outgoing": {
			"animation": prev.animation,
			"clock_offset": float(prev.time) - time,
			"weight": prev_weight,
		},
		"outgoing_pose": prev.get("snapshot", null),
		"include_parameters": false,
	})
	_capture_stack.sample_bone_pose(_poser.skeleton, time, out)
	return out


func _select_animation(animation_name: String) -> void:
	animation = animation_name
	_active_animation = _animations.get(animation, {}).duplicate()
	_layer_tracks = _index_by_name(_active_animation.get("layerTracks", []), "layer")
	_deforms = _index_by_name(_active_animation.get("deforms", []), "layer")


func _build_layers() -> void:
	for clip in _data.get("clips", []):
		var buf := PackedVector2Array()
		buf.resize(MAX_CLIP_POINTS)
		buf.fill(Vector2.ZERO)
		var clip_entry := {"data": clip, "materials": [], "buffer": buf}
		_clip_entries.append(clip_entry)
		for lname in clip.get("layers", []):
			if not _layer_clips.has(lname):
				_layer_clips[lname] = clip_entry

	var materials := {}
	for layer in _data.layers:
		var node := MeshInstance2D.new()
		var blend: String = layer.get("blend", "normal")
		var clip_entry: Variant = _layer_clips.get(layer.name, null)
		var mat_key := "%s:%s" % [clip_entry.data.name, blend] if clip_entry != null else blend
		if not materials.has(mat_key):
			var mat := _material(blend, clip_entry)
			materials[mat_key] = mat
			if clip_entry != null:
				clip_entry.materials.append(mat)
		var backdrop: BackBufferCopy
		if blend == "screen" or blend == "multiply":
			backdrop = BackBufferCopy.new()
			backdrop.copy_mode = BackBufferCopy.COPY_MODE_VIEWPORT
			add_child(backdrop)
		node.material = materials[mat_key]
		node.texture_filter = CanvasItem.TEXTURE_FILTER_LINEAR
		var mesh := ArrayMesh.new()
		node.mesh = mesh
		add_child(node)
		var entry := {"data": layer, "node": node, "mesh": mesh, "backdrop": backdrop}
		_layers[layer.name] = entry
		_draw_order.append(layer.name)
		_set_mesh(entry)


func _set_mesh(layer: Dictionary) -> void:
	var source: Dictionary = _active_skin.get(layer.data.name, {}).get("mesh", layer.data.mesh)
	var arrays := []
	arrays.resize(Mesh.ARRAY_MAX)
	arrays[Mesh.ARRAY_TEX_UV] = _vector_pairs(source.uvs)
	var indices := PackedInt32Array()
	for index in source.triangles:
		indices.append(int(index))
	arrays[Mesh.ARRAY_INDEX] = indices
	layer.arrays = arrays
	layer.vertices = _vector_pairs(source.vertices)
	layer.weights = source.weights
	layer.node.texture = _pages[int(source.page)]


func _update_clips() -> void:
	if _clip_entries.is_empty():
		return
	var sk := _poser.skeleton
	for clip_entry in _clip_entries:
		var points: Array = clip_entry.data.get("points", [])
		var count := points.size()
		if count > MAX_CLIP_POINTS:
			if not _clip_warned:
				push_warning("L2D: clip %s has %d points; truncating to %d" % [clip_entry.data.name, count, MAX_CLIP_POINTS])
				_clip_warned = true
			count = MAX_CLIP_POINTS
		var buf: PackedVector2Array = clip_entry.buffer
		for i in count:
			var pt: Dictionary = points[i]
			var bi := int(sk.indices.get(pt.bone, -1))
			if bi >= 0:
				buf[i] = sk.world[bi] * Vector2(float(pt.x), float(pt.y))
			else:
				buf[i] = Vector2(float(pt.x), float(pt.y))
		var last_pt := buf[count - 1] if count > 0 else Vector2.ZERO
		for mat in clip_entry.materials:
			mat.set_shader_parameter("clip_count", count)
			mat.set_shader_parameter("clip_last", last_pt)
			mat.set_shader_parameter("clip_points", buf)


func _update_layers(stack: ExpressionStack = null) -> void:
	if _layers.is_empty():
		return
	_update_clips()
	var time := AnimationSampler.sample_time(_active_animation, _time)
	var order: Array
	if stack != null:
		var stacked = stack.draw_order(_time)
		order = stacked if stacked is Array else _draw_order
	else:
		var orders: Array = _active_animation.get("drawOrder", [])
		var index := AnimationSampler.latest(orders, time)
		order = _draw_order if index < 0 else orders[index].order
	var ranks := {}
	for i in order.size():
		ranks[order[i]] = i
	var rank := order.size()
	for entry in _layers.values():
		var lname: String = entry.data.name
		var skin_override: Dictionary = _active_skin.get(lname, {})
		var state: Dictionary
		if stack != null:
			state = stack.layer_state(entry.data, skin_override, _time)
		else:
			state = LayerState.layer_state(entry.data, skin_override, _layer_tracks.get(lname, {}), time)
		var node: MeshInstance2D = entry.node
		node.z_index = ranks.get(lname, rank)
		if not ranks.has(lname):
			rank += 1
		node.visible = state.visible and state.color.a > 0.0
		node.modulate = state.color
		if entry.backdrop != null:
			entry.backdrop.z_index = node.z_index
			entry.backdrop.visible = node.visible
		if not node.visible:
			continue
		var offsets: PackedVector2Array
		if stack != null:
			offsets = stack.deform(lname, _time, entry.vertices.size())
		else:
			offsets = LayerState.deform(_deforms.get(lname, {}).get("keys", []), time, entry.vertices.size())
		var vertices := _poser.skeleton.skin_vertices(entry.vertices, entry.weights, offsets)
		var mesh: ArrayMesh = entry.mesh
		mesh.clear_surfaces()
		if not vertices.is_empty():
			entry.arrays[Mesh.ARRAY_VERTEX] = vertices
			mesh.add_surface_from_arrays(Mesh.PRIMITIVE_TRIANGLES, entry.arrays)


func _material(blend: String, clip_entry: Variant = null) -> Material:
	if blend == "screen" or blend == "multiply":
		var composite := ShaderMaterial.new()
		composite.shader = BackdropBlend
		composite.set_shader_parameter("multiply_layer", blend == "multiply")
		if clip_entry != null:
			composite.set_shader_parameter("clip_enabled", true)
			composite.set_shader_parameter("clip_invert", bool(clip_entry.data.get("invert", false)))
		return composite
	if clip_entry != null:
		var clipped := ShaderMaterial.new()
		clipped.shader = ClipAdditiveShader if blend == "additive" else ClipNormalShader
		clipped.set_shader_parameter("clip_invert", bool(clip_entry.data.get("invert", false)))
		return clipped
	var material := CanvasItemMaterial.new()
	material.light_mode = CanvasItemMaterial.LIGHT_MODE_UNSHADED
	match blend:
		"additive":
			material.blend_mode = CanvasItemMaterial.BLEND_MODE_ADD
	return material


static func _load_error(path: String, message: String) -> bool:
	push_error("L2D: %s: %s" % [path, message])
	return false


static func _index_by_name(items: Array, key: String = "name") -> Dictionary:
	var result := {}
	for item in items:
		result[item[key]] = item
	return result


static func _vector_pairs(values: Array) -> PackedVector2Array:
	var vectors := PackedVector2Array()
	for i in range(0, values.size(), 2):
		vectors.append(Vector2(values[i], values[i + 1]))
	return vectors
