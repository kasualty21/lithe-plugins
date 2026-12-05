extends SceneTree

const Character = preload("res://addons/l2d/l2d_character.gd")


func _initialize() -> void:
	_dump.call_deferred()


func _parse_layer(spec: String) -> Dictionary:
	var parts := spec.split(":")
	var mode := "add"
	if parts.size() > 1 and (parts[-1] == "add" or parts[-1] == "replace"):
		mode = parts[-1]
		parts.resize(parts.size() - 1)
	if parts.is_empty() or parts.size() > 3 or parts[0].is_empty():
		return {"error": 'invalid --layer "%s", expected name[:weight[:time]][:add|:replace]' % spec}
	var weight := 1.0
	if parts.size() >= 2:
		if parts[1].is_empty() or not parts[1].is_valid_float():
			return {"error": 'invalid --layer weight in "%s"' % spec}
		weight = float(parts[1])
		if weight < 0.0 or weight > 1.0:
			return {"error": "--layer weight must be in 0..1, got %s" % parts[1]}
	var opts := {"weight": weight, "mode": mode}
	if parts.size() == 3:
		if parts[2].is_empty() or not parts[2].is_valid_float():
			return {"error": 'invalid --layer time in "%s"' % spec}
		opts["time"] = float(parts[2])
	return {"name": parts[0], "options": opts}


func _parse_param(spec: String) -> Dictionary:
	var parts := spec.split("=")
	if parts.size() != 2 or parts[0].is_empty() or parts[1].strip_edges().is_empty() or not parts[1].is_valid_float():
		return {"error": 'invalid --param "%s", expected name=value' % spec}
	return {"name": parts[0], "value": float(parts[1])}


func _dump() -> void:
	var raw_args := OS.get_cmdline_user_args()
	var positional: Array[String] = []
	var layer_specs: Array[String] = []
	var param_specs: Array[String] = []
	var physics_enabled := false
	var i := 0
	while i < raw_args.size():
		var arg := raw_args[i]
		if arg == "--physics":
			physics_enabled = true
			i += 1
		elif arg == "--no-physics":
			physics_enabled = false
			i += 1
		elif arg == "--layer":
			if i + 1 >= raw_args.size():
				printerr("Missing value after --layer")
				quit(2)
				return
			layer_specs.append(raw_args[i + 1])
			i += 2
		elif arg == "--param":
			if i + 1 >= raw_args.size():
				printerr("Missing value after --param")
				quit(2)
				return
			param_specs.append(raw_args[i + 1])
			i += 2
		elif arg.begins_with("--layer="):
			layer_specs.append(arg.substr(8))
			i += 1
		elif arg.begins_with("--param="):
			param_specs.append(arg.substr(8))
			i += 1
		else:
			positional.append(arg)
			i += 1

	if positional.size() != 3 or not positional[2].is_valid_float() or not is_finite(float(positional[2])):
		printerr("Usage: godot --headless --script res://tools/dump_pose.gd -- <runtime.json> <animation|-> <seconds> [--physics|--no-physics] [--layer spec ...] [--param name=value ...]")
		quit(2)
		return

	var character := Character.new()
	character.physics_enabled = physics_enabled
	character.playing = false
	if not character.load_character(positional[0], false):
		character.free()
		quit(1)
		return
	if positional[1] != "-":
		if not character.play(positional[1]):
			character.free()
			quit(1)
			return
		character.pause()

	for idx in layer_specs.size():
		var parsed := _parse_layer(layer_specs[idx])
		if parsed.has("error"):
			printerr(parsed.error)
			character.free()
			quit(2)
			return
		if not character.set_layer("cli_%d" % idx, parsed.name, parsed.options):
			character.free()
			quit(1)
			return

	for spec in param_specs:
		var parsed := _parse_param(spec)
		if parsed.has("error"):
			printerr(parsed.error)
			character.free()
			quit(2)
			return
		if not character.set_param(parsed.name, parsed.value):
			character.free()
			quit(1)
			return

	character.seek(float(positional[2]))
	var origins := character.bone_origins()
	var bones := []
	for bone in origins:
		bones.append({"name": bone, "worldOrigin": origins[bone]})
	print(JSON.stringify({
		"pose": {"animation": positional[1], "time": float(positional[2]), "physics": physics_enabled},
		"bones": bones,
	}))
	character.free()
	quit(0)
