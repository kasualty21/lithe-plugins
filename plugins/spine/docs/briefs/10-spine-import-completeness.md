# Brief 10: Finish the Spine importer

## Goal

Close the remaining gaps in Spine import so that a typical production skeleton comes in with no
"skipped" warnings other than genuinely unsupported exotica: linked meshes, named skins with
their own meshes, clipping attachments, path attachments and path constraints, and two-colour
tint.

**Run this brief only after briefs 4 and 5 have landed** (events, points and bounding boxes):
all three edit `src/cli/spine-import.ts` and `spine-export.ts`.

## Context you need

- Repository: a TypeScript (Vite + Vitest, ESM, strict, Node 26) 2D skeletal animation tool.
  Read `AGENTS.md` first, section "Spine interchange".
- Mapping contract: `src/core/interop/spine-mapping.ts`. Importer: `src/cli/spine-import.ts`.
  Exporter: `src/cli/spine-export.ts`. Binary reader (4.0.x and 4.1.x, emits Spine-JSON-shaped
  documents): `src/core/interop/spine-40-binary.ts` — check exactly what it emits for each
  structure below.
- L2D features these map onto, all in `src/core/types.ts`: skins (`SkinData`: per-layer `image`
  and `visible` overrides only), clips (`ClipData`: a polygon with bone-attached corners masking
  a list of layers), paths and path constraints (`PathData`, `PathConstraintData`), layer
  `color` (a single multiply tint).
- The importer turns each (slot, attachment) of the base skin into its own layer and writes
  warnings for everything it drops. Run it on any available Spine file with `--json` to see the
  current warnings.

## Rules

- Do not run `npm install`. Do not run `git checkout`, `git restore`, `git stash` or
  `git reset`. Commit nothing; leave the changes in the working tree.
- Do not open, search for, or copy from the `spine-runtimes` repository or any Spine runtime
  source. Use https://esotericsoftware.com/spine-json-format and the Spine user guide pages on
  esotericsoftware.com for meaning. Where they are ambiguous, take the most literal reading and
  list it as unverified.
- Third-party game assets may exist on this machine for local testing (their folders are
  referenced by the env vars `L2D_SPINE_FIXTURES` and `L2D_SPINE_FIXTURES_41` and in existing
  tests). Read them in place; never copy them, or renders of them, into the repository. Tests
  that use them must skip when the folder is absent.
- Keep every existing test passing.

## What to build

1. **Linked meshes.** A `linkedmesh` attachment reuses another mesh's geometry (its `parent`,
   optionally in another `skin`) with a different image, optionally sharing its deform
   (`timelines` / `deform` flag). Import: resolve the parent chain, build the layer's mesh from
   the parent's vertices / uvs / triangles / weights with this attachment's region, and when the
   flag says deform is shared, copy the parent's deform tracks to this layer.
2. **Named skins with their own geometry.** Today a non-base skin can only override an image or
   visibility on a base layer. When a named skin's attachment for a slot has different geometry
   from the base one, import it as its OWN layer (`<slot>~<skin>~<attachment>`, hidden by
   default) placed with that slot's layers, and make the L2D skin hide the base layer and show
   this one. Same-geometry cases keep using an image override.
3. **Clipping attachments.** A clipping attachment in slot S with end slot E masks the slots
   drawn after S up to and including E. Import as an L2D `ClipData`: polygon corners attached to
   the slot's bone (unweighted) — for weighted clipping polygons attach each corner to its
   heaviest bone and warn — and `layers` = every layer of every slot in that range. L2D allows a
   layer in only one clip: if ranges overlap, keep the first and warn. Export: when an L2D
   clip's layers are contiguous in draw order, write a clipping attachment; otherwise warn.
4. **Path attachments and path constraints.** A Spine path is a chain of cubic Bezier segments;
   L2D paths are Catmull-Rom splines through points. Import: sample the Bezier path's anchor
   points (every third vertex) as L2D path points on the slot's bone (weighted: heaviest bone,
   with a warning), and map a path constraint whose bones form a parent-to-child chain to an L2D
   path constraint (`spacing` mode `length` -> `'length'`, `percent`/`fixed`/`proportional` ->
   `'fit'` with a warning; `position` normalised to 0..1; rotate mix as `mix`). Anything that
   does not fit (non-chain bone lists, closed paths, translate mixes other than 1) is skipped
   with a precise warning. Be explicit in the mapping doc that the curve shape is approximated.
5. **Two-colour tint.** Slots with a dark colour, and `rgba2` / `rgb2` timelines: L2D has only a
   multiply tint. Import the light colour as now, drop the dark colour, and keep ONE summary
   warning per file stating how many slots are affected. (Do not add a second tint to L2D.)
6. **Mapping doc**: update `spine-mapping.ts` for all of the above.
7. **Tests**: hand-written Spine JSON fixtures for each structure (a linked mesh with and without
   shared deform, across skins; a named skin with different geometry; a clipping range incl. an
   overlap; a path constraint that maps and one that does not; a two-colour slot). Round-trip
   tests for clips. If the local fixture folders exist, add a test per file that imports it and
   prints the warning kinds and counts; assert only that import succeeds and validates.

## How to check your work

- `npx tsc --noEmit` clean; `npm run test:quick` passes.
- Regression: `npm run l2d -- sheet public/projects/2b_layers/rig.json --anim idle --frames 4
  --scale 0.4 --out out/before.png` before and after; pixel-identical.
- If local Spine fixtures exist: import each into `out/` before and after your change and
  report the warning counts by kind, before and after. Render one frame of each and LOOK at it;
  say whether anything changed visibly.

## Report back

In under 300 words: what you did per numbered item; test counts; the before/after warning table
for any real files; every documentation ambiguity and your assumption; anything left undone.
