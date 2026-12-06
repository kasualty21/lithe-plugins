# Lithe characters in Ren'Py: `image hero = LitheCharacter("characters/hero/hero.l2db")`.
# The runtime lives in game/lithe/ (pure Python); this file makes it available to scripts.

init -100 python:
    from lithe.renpy_display import LitheCharacter, lithe_character, register_shaders, forget_characters
    register_shaders()
    config.start_callbacks.append(forget_characters)
    config.after_load_callbacks.append(forget_characters)
