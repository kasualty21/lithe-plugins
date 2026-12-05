@tool
extends EditorPlugin


func _enter_tree() -> void:
	add_custom_type("L2DCharacter", "Node2D", preload("l2d_character.gd"), null)


func _exit_tree() -> void:
	remove_custom_type("L2DCharacter")
