# Brief 53: Bring the Godot runtime up to current exports

## Goal

The Godot 4 runtime (`runtimes/godot/`, brief 11) ran for the first time on 2026-12-01, on
Godot 4.7.2. After one fix (a curve comparison Godot 4 rejects), schema-v1 data poses and renders
like the CLI: bones within 0.007 px of `inspect`, renders within a few dozen pixels of
`l2d render`. The full record is in `runtimes/godot/tools/compare.md`. But it cannot play what
`export` writes today:

1. **Schema v2 is refused.** `export` writes v2 whenever a rig has parameters or masked
   animations, so every face-rigged character (2B's `2b_layers`, every pipeline character) fails
   with "unsupported format/version". The run had to rewrite the files to v1 by hand.
2. **No clipping.** Layers in a clip draw unclipped with a warning. That breaks wipes (`appear`)
   and, worse, the eye clips (`clip_eye_l` / `clip_eye_r`): when the gaze moves, irises are not held
   inside the eyes.
3. **Physics is missing the newer channels.** No ambient wind (`windGust`, `windFreq`,
   `windPhase`, brief 31) and no soft-body channels (`translate`, `limitTranslate`, `scale`,
   `limitScale`, `volume`, brief 13). On `mara_venn` cloth bones drift up to 6.6 px from the CLI
   and the soft chest does not move like it does in the web runtime.
4. **No parameters or expression layering.** The web runtime has `setParam`, `setLayer` /
   `clearLayer` with masks, weights, fades and add/replace modes, crossfading `play`, and
   `autoBlink`. Godot has `play` only, so an expression replaces the idle.

## Context you need

- Read before editing: all of `runtimes/godot/` (README, `addons/l2d/*.gd`, `demo/`,
  `tools/dump_pose.gd`, `tools/render_frame.gd`, `tools/compare.md`).
- The reference behaviour, which the Godot code must reproduce: `src/runtime/format.ts` (schema,
  `RUNTIME_VERSION`), `src/cli/export.ts` (when v2 is written), `src/runtime/player.ts`,
  `src/runtime/expression-playback.ts`, `src/core/expression.ts` (masks, parameter time, layer
  order and blending), `src/core/poser.ts`, `src/core/physics.ts` (all channels and wind; the
  comment block at the top documents them), `src/core/clip.ts`, `src/render/renderer.ts`
  (stencil clipping, including `invert`), `src/core/layerState.ts`.
- `AGENTS.md` sections "Expressions and layered animations" and "Shipping a character".

## Rules

- Do not run `npm install` or `pip install`.
- Do not run `git checkout`, `git restore`, `git stash` or `git reset`. Work on branch
  `brief/53-godot-runtime-current-exports`; commit there.
- Do not copy or port code from spine-runtimes. Port from this repository's own TypeScript.
- Download Godot only from the official godotengine GitHub releases, check it against the
  release's `SHA512-SUMS.txt`, and keep it outside the repository. Support Godot 4.2+ (the
  README's promise) and test on the latest stable.
- Never commit third-party assets or exported characters other than the ones the demo already
  uses; keep scratch exports under `out/`.

## What to build

1. **Read schema v1 and v2.** Accept both; keep refusing other formats and versions with a
   clear message. Parse `parameters` and animation `mask`.
2. **Parameters and layering.** Port the web runtime's model: `play(name, { loop, fade })` with
   a crossfade; `set_layer(slot, name, { weight, loop, fade, mode })` and `clear_layer(slot,
   { fade })` with masks (bones with descendants, layers, masked draw-order keys permuting only
   selected layers), add and replace modes, and the documented stepping of visibility, draw order
   and IK flags at weight 0.5; `set_param(name, value)` with parameters sampled at their
   declared default when unset; `auto_blink`. Evaluation order as in `AGENTS.md`: base, explicit
   layers in order, then parameters in rig order. Expose them as GDScript methods and signals
   with the same names in snake_case; document them in the README.
3. **Clipping.** Implement clip polygons riding on bones, `invert`, and layers that share a clip,
   in a way that works with the GL Compatibility renderer (for example a `CanvasGroup` per clip
   with a mask, or a clip-children parent node with a polygon). Draw order within and around a
   clip must match the CLI. Remove the "clipping is unsupported" warning.
4. **Physics channels and wind.** Port every field of `PhysicsData` that `src/core/physics.ts`
   uses, with the same substep and the same looping rule for wind (whole cycles per clip).
   Deterministic seek with pre-roll as today.
5. **Demo.** The demo loads a v2 export directly, shows animations, expression toggles (layered
   over the base) and parameter sliders, like the web demo after brief 51.
6. **Checks.** Extend `tools/dump_pose.gd` to take `--layer name[:weight[:time]][:add|:replace]`
   and `--param name=value` like the CLI, and to run with physics on. Turn the comparisons in
   `compare.md` into one script that runs a fixed list of cases (pose and render) and fails above
   the tolerances, with no PowerShell-only syntax if you can avoid it.

## Tests

The Godot code has no unit test runner in this repo. Use the comparison script as the test,
and run it as part of your check. Cases at minimum:

- `2b_layers` exported fresh (v2): `idle`, `bounce`, `appear` (clip wipe), `look` at several
  times, physics off and on; skin `crimson`; an expression layered over `idle`
  (`--layer smile:1`); a parameter (`--param eye_x=1`, irises clipped inside the eyes).
- `mara_venn` (copy the main checkout's `dist/characters/mara_venn`, or re-export
  `out/projects/mara_venn` into `out/`): `idle` with physics at several times (cloth with wind,
  soft chest); `happy` over `idle`; `mouth_open=1`.
- Tolerances: bone origins within 0.05 px (physics cases within 0.1 px), renders within 0.01 % of
  pixels over threshold 12.

## How to check your work

- `npx tsc --noEmit` and `npm run test:quick` still pass (no TypeScript should change; if a
  reference behaviour turns out to be wrong, stop and report it instead of changing it).
- The comparison script passes on Godot 4.7.2 and on 4.2.x.
- Open the demo with a window, click through the expressions and sliders on `mara_venn`, and
  take a screenshot for the report.

## Report back

Under 250 words: branch and commit, files, Godot versions run, the comparison table (worst bone
error and worst render difference per case), and anything left unsupported.
