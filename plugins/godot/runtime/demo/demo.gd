extends Node2D

@onready var character = $Character
@onready var controls: VBoxContainer = $Panel/Controls

var _sliders: Dictionary = {}


func _ready() -> void:
	if character.animation_names().is_empty():
		_heading("Run the demo setup commands to copy the L2D export.")
		return

	var base_anims: Array = character.base_animation_names()
	if base_anims.is_empty():
		base_anims = character.animation_names()
	_heading("Animations")
	for animation_name in base_anims:
		_button(animation_name, func(): character.play(animation_name, {"fade": 0.2}))

	var expressions: Array = character.expression_names()
	var has_blink := character.animation_names().has("blink")
	if not expressions.is_empty() or has_blink:
		_heading("Expressions")
		if has_blink:
			var blink_box := CheckBox.new()
			blink_box.text = "Auto Blink"
			blink_box.button_pressed = character.auto_blink
			blink_box.toggled.connect(func(on: bool): character.auto_blink = on)
			controls.add_child(blink_box)
		for expr_name in expressions:
			var expr_str := str(expr_name)
			if expr_str == "blink":
				continue
			var toggle := CheckButton.new()
			toggle.text = expr_str
			var slot := "expr_" + expr_str
			toggle.toggled.connect(func(on: bool):
				if on:
					character.set_layer(slot, expr_str, {"weight": 1.0, "fade": 0.15})
				else:
					character.clear_layer(slot, {"fade": 0.15})
			)
			controls.add_child(toggle)

	var params: Array = character.parameters()
	if not params.is_empty():
		_heading("Parameters")
		for p in params:
			var row := VBoxContainer.new()
			var header := HBoxContainer.new()
			var name_label := Label.new()
			name_label.text = str(p.name)
			name_label.size_flags_horizontal = Control.SIZE_EXPAND_FILL
			var val_label := Label.new()
			val_label.text = "%.2f" % float(p.default)
			header.add_child(name_label)
			header.add_child(val_label)
			row.add_child(header)

			var slider := HSlider.new()
			slider.min_value = float(p.min)
			slider.max_value = float(p.max)
			slider.step = (float(p.max) - float(p.min)) / 100.0
			slider.value = float(p.default)
			slider.value_changed.connect(func(v: float):
				val_label.text = "%.2f" % v
				character.set_param(str(p.name), v)
			)
			row.add_child(slider)
			controls.add_child(row)
			_sliders[str(p.name)] = {"slider": slider, "default": float(p.default)}

		_button("Reset Parameters", func():
			for pname in _sliders.keys():
				var info: Dictionary = _sliders[pname]
				info.slider.value = info.default
		)

	var skins: Array = character.skin_names()
	if not skins.is_empty():
		_heading("Skins")
		_button("Base", character.set_skin.bind(""))
		for skin_name in skins:
			_button(skin_name, character.set_skin.bind(skin_name))

	_heading("Options")
	var physics_box := CheckBox.new()
	physics_box.text = "Physics"
	physics_box.button_pressed = character.physics_enabled
	physics_box.toggled.connect(func(on: bool): character.physics_enabled = on)
	controls.add_child(physics_box)


func _heading(title: String) -> void:
	var label := Label.new()
	label.text = title
	label.autowrap_mode = TextServer.AUTOWRAP_WORD_SMART
	controls.add_child(label)


func _button(title: String, action: Callable) -> void:
	var button := Button.new()
	button.text = title
	button.pressed.connect(action)
	controls.add_child(button)
