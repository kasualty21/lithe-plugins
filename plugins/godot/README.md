# Godot runtime plugin

Play Lithe characters in Godot 4 with the `L2DCharacter` node. Experimental.

```sh
lithe plugins install godot
lithe export <rig.json> --format godot --out path/to/GodotProject [--with-runtime]
```

`--with-runtime` also copies the addon (`runtime/addons/l2d`) into the Godot project. In MCP, call `export_rig` with `format: "godot"` (`withRuntime: true` copies the addon). See [`runtime/README.md`](runtime/README.md) for the node's API.

The GDScript addon lives in this plugin's [`runtime/`](runtime/) folder (`addons/l2d`, `L2DCharacter` node).

- Verified on Godot 4.7.2 against CLI poses and renders for **schema v1 JSON** exports (skeletons, shear, inheritance modes, IK, transform/follow, deterministic 60 Hz physics, paths, CPU skinning + deforms, visibility/tint/draw-order tracks, and normal/additive/multiply/screen blending).
- Current limits (see [`runtime/tools/compare.md`](runtime/tools/compare.md)): reads **schema v1 JSON only** (rigs with face `parameters` or `mask`s export v2 and are refused); `.l2db` binary, polygon clipping (draws unclipped with warning), wind, soft-body physics channels, events/audio, and points/hitboxes are not yet implemented.
