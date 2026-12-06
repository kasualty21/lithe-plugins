# Ren'Py runtime plugin

Play Lithe characters live in [Ren'Py](https://www.renpy.org) 8.1 or later: skinned meshes drawn by Ren'Py's model-based renderer, with Lithe's clips, crossfades, expressions, parameters, skins, physics, wind, events and tap reactions. Experimental.

```sh
lithe plugins install renpy
lithe export <rig.json> --format renpy --out path/to/MyNovel [--with-runtime]
```

`--out` is the Ren'Py project folder (its `game/` folder works too). This writes `game/characters/<name>/<name>.l2db` and its atlas pages. `--with-runtime` also copies `game/lithe/` (the runtime, pure Python) and `game/lithe_character.rpy`. In MCP, call `export_rig` with `format: "renpy"` (`withRuntime: true` copies the runtime).

## In a script

```renpy
image hero = LitheCharacter("characters/hero/hero.l2db", zoom=0.5, auto_blink=True)

label start:
    show hero                      # its first base clip (usually idle)
    hero "Hello."
    show hero wave happy           # play the clip "wave", put the expression "happy" on
    show hero idle                 # back to idle; happy stays until another expression replaces it
    show hero -happy               # take the expression off
    show hero crimson              # switch to the skin "crimson"
```

Attributes are the character's clip, expression and skin names (`lithe inspect` lists them). A show changes only what its attributes name, and the character keeps moving: a new clip crossfades in over `fade` seconds (default 0.3), and physics carries on. Each image tag has one playing character.

`LitheCharacter(file, animation=None, skin=None, zoom=1.0, speed=1.0, physics=True, auto_blink=False, taps=False, loop=None, expressions=None, params=None, fade=0.3)`:

- `zoom` scales the character (1.0 is the rig's own pixels). Position it with the usual transforms (`at left`, `xalign`, ...).
- `expressions` is `{slot: clip}` and `params` is `{name: value}` (face controls such as `eye_x`, `mouth_open`), set when the character first appears.
- `taps=True` makes hit boxes with tap reactions respond to clicks.
- Event sounds play on the `sound` channel; `on_event` on the displayable sees every event.

For direct control, `lithe_character("hero")` returns the tag's playing `L2DCharacter` (None until it is shown): `play(name, loop=None, start=0, fade=0)`, `set_layer(slot, clip, weight=None, loop=None, fade=None, mode=None)`, `clear_layer(slot, fade=None)`, `set_param(name, value)`, `set_skin(name)`, `seek(seconds)`, `pause()`, `resume()`, `tap(x, y)`, `get_point(name)`, `hit_test(x, y)`. For example, mouth flaps while a line is spoken:

```renpy
init python:
    def hero_talk(event, interact=True, **kwargs):
        c = lithe_character("hero")
        if c is None:
            return
        if event == "show":
            c.set_layer("talk", "talk")
        elif event in ("slow_done", "end"):
            c.clear_layer("talk", fade=0.2)

define h = Character("Hero", image="hero", callback=hero_talk)
```

## How it works

`game/lithe/` is a pure-Python port of Lithe's own runtime (`L2DCharacter`: posing, constraints, physics, expressions, warps, events). It does not import Ren'Py; `renpy_display.py` is the displayable that draws its frames: one Ren'Py mesh per layer, updated each frame, with shaders for tint and clip masks and blend functions matching Lithe's web player. Save games and rollback keep how the character was set up and restart its motion when loaded.

## Checked

- The Python runtime plays Lithe's samples frame by frame against Lithe's TypeScript `L2DCharacter`, through clips, crossfades, expressions, parameters, skins, taps and events, on a test rig that uses every runtime feature: positions agree to 0.0001 px. Each module is also checked against its TypeScript counterpart (`tests/`).
- The displayable is tested against a stand-in for Ren'Py's API (meshes, shaders, attributes, pickling). It has not yet been run in Ren'Py itself here: please report what you see.
- Speed: one update of Akane (87 bones, 6,800 vertices) takes about 7 ms in CPython; simpler characters 1-2 ms.

## Limits

- Ren'Py 8.1 or later, with model-based rendering (the default; `config.gl2 = True`).
- Every vertex is posed in Python each frame, so many large characters on screen at once cost CPU time.
- Event audio volume is applied; balance (pan) is not.
