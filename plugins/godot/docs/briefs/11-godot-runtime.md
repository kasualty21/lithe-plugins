# Brief 11: Godot 4 runtime

## Goal

Play exported L2D characters in a game engine. Only a web player exists. Build a Godot 4 addon
that loads the exported runtime file and atlas and plays animations with skins, matching the
web player's pose for the same animation and time. This brief touches no existing source file
and can run in parallel with anything.

## Context you need

- Repository: a TypeScript (Vite + Vitest, ESM, strict, Node 26) 2D skeletal animation tool.
  Read `AGENTS.md`, sections "Shipping a character (runtime)", "Bone model extras" and
  "Conventions".
- The exported format is `src/runtime/format.ts` (`RuntimeData`): bones, layers with baked
  meshes whose UVs point into atlas pages, skins, animations, and constraint lists. Produce a
  sample with `npm run build:demo` (writes `dist/characters/2b_layers/2b_layers.l2d.json` and
  `2b_layers.png`).
- The reference implementation of posing is the TypeScript core; each file is small and
  documented, and the ORDER of evaluation is in `src/core/poser.ts`:
  `animation.ts` (tracks, curves) -> ordered pre-physics constraints (`ik.ts`,
  `transformConstraint.ts`, `follow.ts`) -> `physics.ts` -> `path.ts`; then per layer
  `deform.ts` offsets, `skeleton.ts` skinning (`skinMesh`), `layerState.ts` (visibility, colour,
  draw order) and `clip.ts`. Bone world composition with shear and inheritance modes is in
  `skeleton.ts`. Conventions: pixels, +y down (same as Godot 2D), rotations in degrees clockwise.
- Ground truth for comparison: `npm run l2d -- inspect <rig.json> --anim <name> --time <t>
  --json` prints every bone's world origin and tip at that moment (the editor rig
  `public/projects/2b_layers/rig.json` has the same bones as its export).

## Rules

- Everything goes under a new top-level folder `runtimes/godot/`. Do not modify any existing
  file except to add a pointer line to `AGENTS.md`.
- Do not run `npm install`. Do not run `git checkout`, `git restore`, `git stash` or
  `git reset`. Commit nothing; leave the changes in the working tree.
- GDScript only (no C#, no GDExtension), Godot 4.2 or later, no third-party addons.
- This is a port of THIS project's own code. Do not consult or copy any Spine runtime.
- Third-party game assets may exist on this machine. Never copy them into the repository. The
  demo scene uses only the `2b_layers` export, copied by a documented command into the demo
  project's folder, which must be git-ignored (add a `.gitignore` inside `runtimes/godot/`).
- If Godot is not installed on this machine, still write the addon, and say clearly in the
  report that it is UNTESTED in the engine. Do not claim it works.

## What to build

1. **Addon** `runtimes/godot/addons/l2d/`: `plugin.cfg`; `l2d_character.gd` (a `Node2D` with
   exported properties `data_path`, `animation`, `skin`, `speed`, `playing`, `physics_enabled`;
   methods `play(name, loop := null)`, `pause()`, `seek(t)`, `set_skin(name)`; signal
   `animation_finished(name)`); and the solvers as separate scripts mirroring the core modules
   (`l2d_skeleton.gd`, `l2d_animation.gd`, `l2d_ik.gd`, `l2d_follow.gd`, `l2d_transform.gd`,
   `l2d_physics.gd`, `l2d_path.gd`, `l2d_layer_state.gd`).
2. **Loading**: parse the JSON with `JSON.parse_string`, load atlas pages as textures relative
   to the JSON path. Refuse unknown `format` / `version` with a clear error.
3. **Rendering**: one `MeshInstance2D` (or `RenderingServer` canvas item) per layer with an
   `ArrayMesh` whose vertex positions are updated each frame from CPU skinning; UVs and indices
   static; atlas texture shared. Apply per-layer visibility, modulate colour (the format's
   tint), draw order via `z_index` or child order, and blend modes via `CanvasItemMaterial`.
   Clipping: implement with a `clip_children` parent polygon if practical; otherwise leave
   clipped layers unclipped and document it as a known gap.
4. **Posing**: port the evaluation order exactly. Physics must be advanced with the same fixed
   sub-stepping as `physics.ts` so results match; on `seek` re-simulate from the pre-roll as
   `poseAt` does.
5. **Verification tool** `runtimes/godot/tools/dump_pose.gd`: a script runnable headless
   (`godot --headless --script ...`) that loads a character, poses it at a given animation and
   time with physics disabled, and prints each bone's world origin as JSON — the same quantity
   `inspect --json` prints — so the two can be diffed. Provide `runtimes/godot/tools/compare.md`
   with the exact commands for both sides.
6. **Demo project** `runtimes/godot/demo/` (`project.godot`, one scene with an `L2DCharacter`
   and buttons for animations and skins) and `runtimes/godot/README.md`: install, usage,
   supported features table, known gaps.

## How to check your work

- If Godot is available: run the pose dump for `idle` at 0.5 s and `bounce` at 0.3 s with
  physics off and compare with `inspect --no-physics --json`; every bone origin should match
  within 0.05 px. Report the largest difference and which bone. Open the demo and describe what
  you see.
- If Godot is not available: say so; check GDScript syntax as far as you can by re-reading, and
  list the parts most likely to be wrong.
- `npx tsc --noEmit` and `npm run test:quick` still pass (you changed no TypeScript).

## Report back

In under 300 words: files created; whether it was run in Godot at all; the pose comparison
numbers if any; the supported-features table; known gaps; anything left undone.
