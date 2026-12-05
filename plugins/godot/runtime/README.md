# L2D runtime for Godot 4

Copy `addons/l2d` into your Godot 4.2+ project's `addons` directory and enable **L2D Runtime**
under Project Settings → Plugins. Add an **L2DCharacter** node and set `data_path` to a runtime
v1 or v2 JSON export. Keep all atlas pages beside the JSON using their exported filenames.

```sh
npx l2d export public/projects/akane/rig.json --out dist/characters/akane
```

Set the starting `animation` and `skin` in the inspector. With an empty animation the node
poses at setup. With an empty skin it displays the base art. Set `playing`, `speed`,
`physics_enabled`, and `auto_blink` to control playback. Include `*.l2d.json` in the Godot
export preset's non-resource file filter and make sure its atlas textures are exported.

## Runtime API (`L2DCharacter`)

```gdscript
func _ready() -> void:
    # Play base animation with optional crossfade and loop override.
    $L2DCharacter.play("idle", {"loop": true, "fade": 0.2})

    # Layer masked expressions over the base animation.
    $L2DCharacter.set_layer("face", "smile", {"weight": 1.0, "fade": 0.15, "mode": "add"})
    $L2DCharacter.clear_layer("face", {"fade": 0.15})

    # Drive continuous parameters (unset parameters sample at their declared default).
    $L2DCharacter.set_param("eye_x", 0.6)
    $L2DCharacter.set_param("mouth_open", 0.8)

    # Enable automatic blinking (requires a "blink" animation).
    $L2DCharacter.auto_blink = true

    # Playback & skins.
    $L2DCharacter.pause()
    $L2DCharacter.resume()
    $L2DCharacter.seek(0.5)
    $L2DCharacter.set_skin("") # Restore the base artwork.
```

### Methods
- `load_character(path: String, load_graphics: bool = true) -> bool` — Load a schema v1 or v2 `.l2d.json` export.
- `play(animation_name: String, options: Variant = null) -> bool` — Start a base animation. `options` accepts `{"loop": bool, "from": float, "fade": float}` (or a `bool` loop override for v1 compatibility).
- `set_layer(slot: Variant, animation_name: String, options: Dictionary = {}) -> bool` — Start or adjust a named overlay slot (`weight` in `0..1`, `loop`, `fade`, `mode`: `"add"` or `"replace"`, optional fixed `time`). Reweighting the same clip keeps its clock.
- `clear_layer(slot: Variant, options: Dictionary = {}) -> void` — Remove or fade out an overlay slot (`{"fade": float}`).
- `set_param(param_name: String, value: float) -> bool` — Set a continuous parameter (clamped to `[min, max]`).
- `get_param(param_name: String) -> float` — Return the current parameter value (or declared default).
- `set_auto_blink(enabled: bool)` / `is_auto_blink() -> bool` — Toggle looping `"blink"` overlay (`auto_blink` property).
- `pause()`, `resume()`, `seek(time: float)`, `set_skin(skin_name: String) -> bool`.
- Introspection: `animation_names()`, `base_animation_names()`, `expression_names()`, `parameters()`, `skin_names()`, `bone_origins()`.

### Signals
- `animation_finished(animation_name: String)` — Fires once when a one-shot base animation finishes.
- `layer_changed(slot: Variant, animation_name: String)` — Fires when an overlay slot is set or cleared (`""` on clear).
- `param_changed(param_name: String, value: float)` — Fires when a parameter is updated via `set_param`.

### Evaluation Order
Matches the L2D core poser: base animation → outgoing crossfade (if any) → explicit overlay layers in slot order → rig parameters in declared order. Masks select bones (including descendants) and layers; masked draw-order keys permute only the masked layers. Visibility, draw order, and IK flags step at weight `>= 0.5`; parameters at their default value switch no layers or draw order.

## Demo

From the L2D repository root:

```sh
npx l2d export public/projects/akane/rig.json --out runtimes/godot/demo/assets
```

Copy `runtimes/godot/addons/l2d` into `runtimes/godot/demo/addons/l2d` (or run `node runtimes/godot/tools/compare.mjs --pose-only` which syncs it automatically), then launch:

```sh
godot --path runtimes/godot/demo
```

The demo starts on `idle` and provides base animation buttons (with crossfade), expression toggles, an auto-blink checkbox, continuous parameter sliders with reset, skin selectors, and a physics toggle. See [compare.md](tools/compare.md) for the automated pose and render comparison runner.

## Feature coverage

| Feature | Implementation |
|---|---|
| Runtime JSON and atlas | Schema v1 and v2 JSON, relative atlas pages, skin-specific meshes and visibility |
| Skeleton and animation | Shear, all L2D inheritance modes, eased timelines, looping, one-shots, crossfading `play` |
| Expressions and parameters | `set_layer` / `clear_layer` (`add`/`replace`, masks, fades), `set_param`, `auto_blink` |
| Constraint order | Ordered IK, transform and follow, then physics, then paths |
| Constraint details | IK mixes and flags, follow mix tracks, world follow, Catmull–Rom path sampling |
| Physics | 1/60 s max substep, deterministic seek with pre-roll, soft-body (`translate`, `scale`, `volume`) and ambient wind (`windGust`, `windFreq`, `windPhase`) |
| Layers | CPU skinning and layered deform offsets, visibility and tint tracks, masked draw-order keys |
| Blending | Godot canvas materials for normal and additive, backdrop compositing for alpha-aware multiply and screen |
| Clipping | Fragment-shader even-odd polygon clipping riding on bones, `invert`, shared clip groups, GL Compatibility safe (up to 64 polygon points) |
| Events, audio, points, bounding boxes and compact binary | Outside this runtime's supported API |

Local and relative follow variants are skipped, matching the reference solver. CPU skinning
rebuilds visible mesh surfaces using cached UVs and indices. Profile large rigs before shipping.
