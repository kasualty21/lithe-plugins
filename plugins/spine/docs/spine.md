# Spine plugin: interchange (`spine-export`, `spine-import` & `spine-convert`)

Install with `lithe plugins install spine`. Game modding is in [modding.md](modding.md); Studio parts are in [studio-mod.md](studio-mod.md).

> **Clean-room rule**: All Spine interchange code (this plugin's `src/`) is written strictly from Esoteric Software's public Spine format documentation. **Never consult, copy, or port code from the `spine-runtimes` repository, and never add it as a dependency.**

```sh
lithe spine-export <rig.json> --out <folder>            # <name>.json + .atlas + .png (Spine 4.2)
lithe spine-import <file.json|file.skel> --out <folder> # new L2D project (rig.json + layer PNGs)
```
*(In MCP, call `export_rig` with `format: "spine"` or `spine_import`. To change a skeleton's Spine version, see `spine-convert` below.)*

Coordinate, skin, and timeline mappings are documented in [`src/spine-mapping.ts`](../src/spine-mapping.ts).

- **Export (`spine-export`)**:
  - **Baked by default**: Samples the real L2D poser (`--fps`, default `30`) and writes plain bone/slot/deform keys so damped-spring physics, wind, IK, paths, and transform constraints play back identically in any Spine 4.2 runtime.
  - **`--no-bake`**: Writes authored keys plus bend-IK and emits warnings for each dropped constraint.
  - Contiguous non-inverted L2D clips export as Spine clipping attachments (others warn). L2D's base "no skin" becomes the Spine skin `base`; Spine's `default` skin is left empty.
  - Verified by round-trip import (`L2D → Spine → L2D` renders match) and checked in Spine Essentials (2026-12-01: bones, inheritance, slots, skin, and baked animations load and play; Spine Pro is needed to view meshes, weights, and extra skins in the Spine editor).
- **Import (`spine-import`)**:
  - Reads **Spine 4.1.x / 4.2.x JSON** and **Spine 4.0.x / 4.1.x binary `.skel`** files ([`src/spine-40-binary.ts`](../src/spine-40-binary.ts)) alongside their `.atlas` and page PNGs (or `--atlas <file>`; pass `--lenient` for approximate shear/inheritance fallback when needed).
  - Maps bones, shear, bone inheritance modes, region and mesh attachments (weighted or unweighted), linked meshes (copying shared deform tracks), skins (`<slot>~<attachment>` for setup/base, hidden unless setup; `<slot>~<skin>~<attachment>` for named skins with distinct geometry), rotate/translate/scale/per-axis timelines with curves, deform timelines, slot attachment/colour/draw-order timelines, 1- and 2-bone IK (`stretch`, `compress`, `uniform`), Spine transform constraints (imported as L2D `follows` sharing solve `order`), events, base-skin points and bounding boxes (warning when a weighted box is flattened onto its slot bone), clipping attachments, and open chain path attachments/constraints (approximated as Catmull-Rom splines). Two-colour tint uses the light colour with one summary warning per file; unsupported 4.2-only blocks (such as Spine physics or sequence attachments) advance the binary cursor cleanly with a warning. Deform timelines are read from both the 4.0 `deform` layout and the 4.1 / 4.2 `attachments` layout. Image-sequence attachments import their setup frame (`<path><start + setup>`, padded to `digits`) and their sequence timelines are skipped, with warnings. Values beyond L2D's limits are clamped with a warning instead of failing the import: bone keys past ±1,000,000 (animators often park bones far away to hide them) and transform-constraint mixes past ±10.
- **Convert between Spine versions (`spine-convert`)**: Upgrades Spine skeletons without going through an L2D rig, so physics, extra transform constraints and sequences are kept.

  ```sh
  lithe spine-convert <file|folder ...> --out <folder>        # converted copy; folders mirrored with atlases and pages
  lithe spine-convert <folder> --in-place [--no-backup]        # rewrite where they are; originals copied to <folder>_backup_<date>_<time>
  lithe spine-convert hero.json --out fixed --to 4.1           # back to 4.1 (refused if the file uses physics or keyed inheritance)
  ```
  *(MCP: `spine_convert`.)*
  - **4.1 JSON → 4.2 JSON** (`--to 4.2`, the default, writes `4.2.43`) changes the `skeleton.spine` version and renames each bone's inheritance key from `transform` to `inherit`. Nothing else changes, byte for byte, formatting included. This is what game mod tools do to make 4.1 mods load in games that moved to 4.2. It was checked against 211 Brown Dust 2 mods upgraded by BrownDustX: every output is identical, and `--to 4.1` gives back the originals exactly. Files already at the target are left alone.
  - **4.2 JSON → 4.1 JSON** reverses the rename and drops `skeleton.referenceScale`. It refuses files with physics constraints, physics timelines or keyed bone inheritance.
  - **Binary 4.0 / 4.1 `.skel` → JSON** (needs `--out`): the skeleton is read and written as `<name>.json` in 4.x JSON layout (deform under `attachments`, `drawOrder`, curves as arrays). Writing binary `.skel` files is not supported yet, so `--in-place` skips `.skel` files.
- **Third-party Spine fixture rule (`L2D_SPINE_FIXTURES`)**: Third-party game Spine files used for local testing **must stay outside the repository**. Tests read `L2D_SPINE_FIXTURES` (`L2D_SPINE_FIXTURES_41` and `L2D_SPINE_CONVERT_PAIRS="<4.1 folder>;<same folder upgraded>"` for the converter) and skip cleanly when absent. Never commit third-party `.skel`, `.atlas`, `.png` assets, or renders of them (`out/` is git-ignored).
- *Legacy note*: [spine-interop.md](spine-interop.md) and `src/spine-interop.ts` describe an older helper that invokes a local Spine editor binary for CLI conversion; the native importer/exporter above does not need it.
