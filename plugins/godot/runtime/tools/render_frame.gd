extends SceneTree
## Renders one frame of an L2D export at rig size, on black, to a PNG.
## godot --path <project> --rendering-driver opengl3 --script res://tools/render_frame.gd -- \
##     <runtime.json> <animation or -> <seconds> <out.png> [skin] [--no-physics] [--layer spec ...] [--param k=v ...]
## Needs a window (not --headless). Physics is on by default, as in `l2d render`.

const Character = preload("res://addons/l2d/l2d_character.gd")

var _frames := 0
var _viewport: SubViewport
var _character
var _positional: Array[String] = []
var _layer_specs: Array[String] = []
var _param_specs: Array[String] = []
var _skin := ""
var _physics_enabled := true


func _parse_layer(spec: String) -> Dictionary:
	var parts := spec.split(":")
	var mode := "add"
	if parts.size() > 1 and (parts[-1] == "add" or parts[-1] == "replace"):
		mode = parts[-1]
		parts.resize(parts.size() - 1)
	if parts.is_empty() or parts.size() > 3 or parts[0].is_empty():
		return {"error": 'invalid --layer "%s"' % spec}
	var weight := 1.0
	if parts.size() >= 2:
		if parts[1].is_empty() or not parts[1].is_valid_float():
			return {"error": 'invalid --layer weight in "%s"' % spec}
		weight = float(parts[1])
		if weight < 0.0 or weight > 1.0:
			return {"error": "--layer weight must be in 0..1"}
	var opts := {"weight": weight, "mode": mode}
	if parts.size() == 3:
		if parts[2].is_empty() or not parts[2].is_valid_float():
			return {"error": 'invalid --layer time in "%s"' % spec}
		opts["time"] = float(parts[2])
	return {"name": parts[0], "options": opts}


func _parse_param(spec: String) -> Dictionary:
	var parts := spec.split("=")
	if parts.size() != 2 or parts[0].is_empty() or parts[1].strip_edges().is_empty() or not parts[1].is_valid_float():
		return {"error": 'invalid --param "%s"' % spec}
	return {"name": parts[0], "value": float(parts[1])}


func _initialize() -> void:
	var raw_args := OS.get_cmdline_user_args()
	var i := 0
	while i < raw_args.size():
		var arg := raw_args[i]
		if arg == "--physics":
			_physics_enabled = true
			i += 1
		elif arg == "--no-physics":
			_physics_enabled = false
			i += 1
		elif arg == "--skin":
			if i + 1 >= raw_args.size():
				printerr("Missing value after --skin")
				quit(2)
				return
			_skin = raw_args[i + 1]
			i += 2
		elif arg == "--layer":
			if i + 1 >= raw_args.size():
				printerr("Missing value after --layer")
				quit(2)
				return
			_layer_specs.append(raw_args[i + 1])
			i += 2
		elif arg == "--param":
			if i + 1 >= raw_args.size():
				printerr("Missing value after --param")
				quit(2)
				return
			_param_specs.append(raw_args[i + 1])
			i += 2
		elif arg.begins_with("--layer="):
			_layer_specs.append(arg.substr(8))
			i += 1
		elif arg.begins_with("--param="):
			_param_specs.append(arg.substr(8))
			i += 1
		else:
			_positional.append(arg)
			i += 1

	if _positional.size() < 4:
		printerr("Usage: --script res://tools/render_frame.gd -- <runtime.json> <animation|-> <seconds> <out.png> [skin] [--no-physics] [--layer spec ...] [--param k=v ...]")
		quit(2)
		return
	if _positional.size() > 4 and _skin.is_empty():
		_skin = _positional[4]

	var data = JSON.parse_string(FileAccess.get_file_as_string(_positional[0]))
	if not data is Dictionary:
		printerr("Could not read ", _positional[0])
		quit(1)
		return
	_viewport = SubViewport.new()
	_viewport.size = Vector2i(int(data.width), int(data.height))
	_viewport.render_target_update_mode = SubViewport.UPDATE_ALWAYS
	root.add_child(_viewport)
	var background := ColorRect.new()
	background.color = Color.BLACK
	background.size = Vector2(_viewport.size)
	_viewport.add_child(background)
	_character = Character.new()
	_character.physics_enabled = _physics_enabled
	_character.playing = false
	# The node loads data_path in _ready, so pose it only after it is in the tree.
	_character.data_path = _positional[0]
	_viewport.add_child(_character)


func _process(_delta: float) -> bool:
	_frames += 1
	if _frames == 2:
		if not _skin.is_empty():
			_character.set_skin(_skin)
		if _positional[1] != "-":
			_character.play(_positional[1])
			_character.pause()
		for idx in _layer_specs.size():
			var parsed := _parse_layer(_layer_specs[idx])
			if parsed.has("error"):
				printerr(parsed.error)
				quit(2)
				return false
			_character.set_layer("cli_%d" % idx, parsed.name, parsed.options)
		for spec in _param_specs:
			var parsed := _parse_param(spec)
			if parsed.has("error"):
				printerr(parsed.error)
				quit(2)
				return false
			_character.set_param(parsed.name, parsed.value)
		_character.seek(float(_positional[2]))
	elif _frames == 6:
		var error := _viewport.get_texture().get_image().save_png(_positional[3])
		if error != OK:
			printerr("Could not write ", _positional[3])
		quit(0 if error == OK else 1)
	return false
