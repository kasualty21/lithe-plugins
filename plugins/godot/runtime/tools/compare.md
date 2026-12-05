# Compare Godot Runtime with the L2D CLI

## Automated comparison runner

Run the portable Node.js comparison script from the repository root (works on Windows, macOS, and Linux):

```sh
node runtimes/godot/tools/compare.mjs
```

Options:
- `--godot <path>` (or `GODOT` env var): path to the Godot 4.2+ executable (defaults to `godot` on `PATH`)
- `--pose-only`: run headless pose checks only (no window required)
- `--skip-export`: reuse existing exports under `out/godot_compare/`
- `--mara <path/to/rig.json>`: include a `mara_venn` rig in the comparison suite

Tolerances:
- Non-physics poses: `<= 0.05 px` Euclidean distance on every bone `worldOrigin`
- Physics poses (springs, wind, soft-body): `<= 0.10 px`
- Renders: `<= 0.01%` pixels differing above threshold 12 (`l2d diff --threshold 12`)

## Manual commands

### Pose dump (`dump_pose.gd`)

```sh
godot --headless --path runtimes/godot/demo --script res://tools/dump_pose.gd -- \
  out/godot_compare/2b_layers/2b_layers.l2d.json idle 0.5 --physics --layer smile:1 --param eye_x=1
```

Flags:
- `--physics` / `--no-physics` (default `--no-physics`)
- `--layer <name[:weight[:time]][:add|:replace]>` (repeatable)
- `--param <name=value>` (repeatable)
- Pass `-` as the animation name for the setup pose.

### Frame render (`render_frame.gd`)

Needs a window (omit `--headless`). Physics is on by default, matching `l2d render`:

```sh
godot --path runtimes/godot/demo --rendering-driver opengl3 --script res://tools/render_frame.gd -- \
  out/godot_compare/2b_layers/2b_layers.l2d.json appear 0.6 out/godot_appear.png --param eye_x=1
npx l2d render public/projects/2b_layers/rig.json --anim appear --time 0.6 --param eye_x=1 --bg '#000000' --out out/cli_appear.png
npx l2d diff out/cli_appear.png out/godot_appear.png --threshold 12 --out out/godot_heat.png
```

## Verification record

- **2026-12-01 (v1)**, Godot 4.7.2-stable (Windows, GL Compatibility), `2b_layers` rewritten to v1:
  - Poses within 0.007 px of `inspect` (physics off & on).
  - Renders within 13–44 px of 2.1 M at threshold 12 (unclipped).
- **v2 update (Brief 53)**: Added schema v2 support, parameters & expression layering (`set_layer`, `clear_layer`, `set_param`, `auto_blink`, crossfade `play`), shader-based polygon clipping (including `invert` and shared clips), full `PhysicsData` soft-body channels (`translate`, `limitTranslate`, `scale`, `limitScale`, `volume`) and ambient wind (`windGust`, `windFreq`, `windPhase`), updated demo UI, and portable `compare.mjs` runner. Live Godot execution requires a local Godot 4.2+/4.7+ binary.
