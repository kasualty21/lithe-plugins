# Unity runtime verification

Three scripts, all run from the repository root. Scratch output goes to the git-ignored
`out/unity_compare/`.

| Script | Needs | What it proves |
|---|---|---|
| `node runtimes/unity/tools/compare.mjs` | `dotnet` (SDK 8 or newer; the harness targets net10.0 with roll-forward) | The engine-free core (`com.lithe.runtime/Runtime/Core`) computes the same poses as the Lithe CLI and the TypeScript web runtime. |
| `node runtimes/unity/tools/unity-check.mjs` | Unity 6: `--unity <editor executable>`, else the `UNITY` environment variable, else the newest 6000.x under Unity Hub's default install folder | The package compiles in Unity, `LitheCharacter` poses the same bones, a camera render matches `lithe render`, and playback works in play mode. |
| `node runtimes/unity/tools/check-metas.mjs` | nothing | Every imported file and folder has a `.meta` with a unique GUID. |

## `compare.mjs`: core against the CLI and the TypeScript runtime

It builds `tools/CoreNetStandard` (the core as `netstandard2.1`, C# 9, warnings as errors: the
profile Unity compiles it with) and `tools/PoseDump` (a console harness that links the same
source files), exports `public/projects/akane` and `public/projects/2b_layers` with
`node bin/lithe.mjs export`, and runs three kinds of comparison:

- **pose/cli**: `lithe inspect --json` bone world origins against `PoseDump --via poser` (the
  `Poser` called directly, as `inspect` does) and `PoseDump --via player` (through `LithePlayer`,
  which is what `LitheCharacter` drives). Setup pose, three or more clips per rig at several
  times (including past the end of a one-shot and past the duration of a loop), physics on and
  off, expression layers in add and replace mode, held layer times, parameters.
- **full/ts**: `tools/ts-reference.ts` runs the real web `L2DPlayer` (`src/runtime/player.ts`)
  with a WebGL context that draws nothing and dumps its state; `PoseDump --via player --full`
  dumps the same from C#. Compared: every bone's world matrix, the draw list (order, visibility,
  blend, clip, atlas page, tint), every skinned vertex and every clip polygon. Rigs: both
  samples, 2b's skins, 2b rewritten as a schema v1 file, and a synthetic rig
  (`tools/synthetic-fixture.mjs`) that has what the samples lack: shear, every inherit mode,
  one-bone IK with stretch / compress / uniform, keyed constraint mixes and IK flags, follow and
  transform constraints, two path constraints, gust wind, warp deformers, draw-order keys,
  colour keys, events, tap boxes, inverted and shared clips.
- **script/ts**: the same step list (crossfades, an interrupted crossfade, overlay fades in add
  and replace mode, auto-blink, parameters, taps and their return to idle, hit tests, attachment
  points, skin switches, pause / seek / resume, oversized time steps, physics switched off)
  through both players; every dumped frame, fired event, completion and tap must agree.
  `Math.random` and the C# random source are pinned to 0.

Limits: bone origins, vertices and clip points `<= 0.05 px` without physics and `<= 0.10 px`
with physics; draw order, visibility, blend, clip assignment and the event log identical; tints
and event numbers within `1e-6`.

Options: `--skip-export`, `--skip-build`, `--only <substring>`, `--verbose`, `--dotnet <path>`.

### Result (2026-12-05, .NET SDK with net10.0, Node 26)

155 cases, all passing.

| Category | Cases | Bone origin (px) | Skinned vertex (px) | Clip polygon (px) |
|---|---|---|---|---|
| CLI inspect vs Poser, no physics | 24 | 0.0068 | n/a | n/a |
| CLI inspect vs Poser, physics | 22 | 0.0069 | n/a | n/a |
| CLI inspect vs LithePlayer, no physics | 24 | 0.0068 | n/a | n/a |
| CLI inspect vs LithePlayer, physics | 22 | 0.0069 | n/a | n/a |
| L2DPlayer vs LithePlayer, single frame, no physics | 32 | 6.4e-7 | 3.1e-5 | 0 |
| L2DPlayer vs LithePlayer, single frame, physics | 27 | < 1e-12 | 0 | 0 |
| L2DPlayer vs LithePlayer, scripted playback | 4 | 2.0e-7 | 0 | 0 |

The CLI rows are dominated by `inspect` rounding origins to 0.01 px (up to 0.0071 px). The
`6.4e-7` and `2.0e-7` figures come from the synthetic rig (single frames at `idle 0.75` and the
scripted playback); their cause was not tracked down. They are five orders of magnitude under
the limit and every other frame agrees to 1e-12.

Notes:

- A held layer time (`--layer name:weight:time`) is fixed during the physics pre-roll in the
  CLI. `LithePlayer` has `SetLayerOptions.HoldTime` for this and matches the CLI; the web
  `L2DPlayer` has no such option (its overlay clocks run with the pre-roll), so held times are
  compared with `L2DPlayer` only without physics.
- The setup pose is requested from `inspect` by passing neither `--anim` nor `--time`.

## `unity-check.mjs`: the package in a real editor

It creates a throwaway project at `out/unity_compare/UnityProject` whose manifest references
the package by path and adds URP, copies `tools/UnityCheck/LitheBatchCheck.cs` into
`Assets/Editor` and the sample script into `Assets/LitheSample` (Unity does not compile
`Samples~`) and `tools/UnityCheck/LithePlayCheck.cs` into `Assets/LitheCheck`, then starts Unity
three times in batch mode:

1. `-nographics -executeMethod LitheBatchCheck.Setup`: compiles everything, creates a URP asset
   and makes it the active pipeline, sets the colour space. Any `error CS`, shader error or
   exception in the log fails the run.
2. `-executeMethod LitheBatchCheck.Run` (with a graphics device): for each case, adds a
   `LitheCharacter`, loads the exported character with `LoadFromFile`, applies the clip, layers,
   parameters and skin, seeks, and writes the bone world origins; cases marked `render` are
   drawn by an orthographic camera into a rig-sized render texture and saved as PNG.

3. `-executeMethod LitheBatchCheck.PlayMode` (with a graphics device, without `-quit`): builds
   a scene with a camera and two `LitheCharacter` components whose only setting is their
   StreamingAssets path (akane and 2b_layers), enters play mode, and lets `LithePlayCheck` run
   for a few hundred fixed 1/60 s frames. It checks that both characters load in `Start`, that
   bones move between frames, that the physics pose differs from the no-physics pose of the
   same frame, a crossfaded `Play`, `SetLayer` / `ClearLayer` with fades, `SetParam`, a
   world-space hit test and tap, `SetSkin` and back on 2b_layers, pause / resume, that a camera
   render taken mid-playback is not empty, and that nothing logged an error or exception. One
   exception from the editor's own search indexer (`UnityEditor.Search.SearchInit`), thrown
   while a brand-new project starts up, is reported but not counted.

The script then compares bone origins with `lithe inspect` (same limits as above) and each PNG
with `lithe render --bg '#000000'` through `lithe diff --threshold 12`; a render passes when at
most 0.01 % of pixels are over the threshold (the Godot runtime's criterion).

`lithe render` samples the atlas bilinearly without mipmaps, and so does the component by
default. `--mipmaps` turns its opt-in trilinear mipmaps on for every case.
`--color-space linear` switches the project to Linear. A third rig, `akane_blend`, is a scratch
copy of akane with `UnityCheck/akane_blend_ops.json` applied: additive, multiply and screen
layers, layer tints and an inverted eye clip, none of which the sample rigs have.

Options: `--unity <path>`, `--color-space gamma|linear`, `--msaa <n>`, `--mipmaps`,
`--skip-setup`, `--skip-export`, `--skip-play`, `--pose-only`.

### Result (2026-12-05, Unity 6000.6.12f1, URP 17.6.0, Windows, Direct3D 12)

Compiled with no errors and no warnings from the package: `Lithe.Runtime.Core`,
`Lithe.Runtime`, the shader (Gamma and Linear variants), the editor and play-mode checks and
the sample (with the Input Manager and, in a one-off run, with the Input System package as the
active input handling).

Gamma colour space, component defaults (no mipmaps): 20 cases, all passing. One of them
(`akane_streaming_idle_1_7_phys`) loads from `Assets/StreamingAssets` through the component's
`UnityWebRequest` coroutine, stepped by hand because batch edit mode has no player loop.

| | Worst |
|---|---|
| Bone origin vs `lithe inspect`, no physics (9 cases) | 0.0068 px |
| Bone origin vs `lithe inspect`, physics (11 cases) | 0.0069 px |
| Pixels over threshold 12 vs `lithe render` (13 renders) | 0.0082 % (174 of 2 134 000, `2b_layers appear 0.6`: all 174 are one pixel row, y = 399, the horizontal edge of the animated wipe clip, where the CLI's stencil and the shader's point test round the edge differently) |
| akane renders (7) | 16 to 42 px of 1 572 864 |
| akane_blend renders (2): additive, multiply, screen, tints, inverted clip | 14 and 15 px of 1 572 864 |
| 2b_layers renders (4), incl. skin `crimson` | 0 to 174 px of 2 134 000 |

Other configurations, for information (they are expected to differ and are not gated):

| Configuration | Pixels over threshold 12 |
|---|---|
| Gamma, mipmaps on (`--mipmaps`, opt-in) | up to 0.90 % on akane, whose atlas is larger than the rig, all on silhouette edges: trilinear filtering against the CLI's unfiltered minification |
| Linear colour space, normal blending | 0.70 % to 1.82 %, on soft edges (blending in linear light) |
| Linear colour space, akane_blend | 2.5 % and 3.2 %: tinted additive / multiply / screen layers blend differently in linear light |

Zoomed crops of the face (`akane idle 0.5`, `akane idle 1.7` with `eye_open_l=0`) and of the
`appear` wipe were inspected by eye next to the CLI renders: eye clips, the closed-eye swap,
draw order across submeshes and the animated clip edge match.

Play mode (Gamma and Linear): 13 checks, all passing. akane loaded one frame after `Start`;
over 30 frames of idle the largest bone move was 26.7 px; the physics and no-physics poses of
the same frame differed by up to 47.2 px; the mid-playback render had 37.5 % non-background
pixels and was inspected by eye.

Not covered by this script: the `TextAsset` + imported texture route, `TryGetPoint`, the 2D
renderer, player builds and other graphics APIs.

## Linear colour space

Unity 6's templates create Linear projects (both templates shipped with 6000.6.12f1 have
`m_ActiveColorSpace: 1`), while Lithe blends sRGB values directly. The shader's Linear path
decodes textures and tints and lets the GPU blend in linear light, so the differences in the
table above are the blending itself, not a bug in the decode.

Could the package match exactly in a Linear project? Only partly. An opt-in mode could draw a
character's layers into its own non-sRGB render texture with the Gamma arithmetic and present
that as one premultiplied quad. That makes everything *inside* the character exact (layer over
layer, tints, additive / multiply / screen). It cannot make the character's edge against the
scene exact, because that last blend happens in the scene's linear framebuffer. Simulated from
`lithe render --bg transparent` (decode, composite over black in linear, encode):

| | Direct (today) | Render-texture mode (simulated) |
|---|---|---|
| akane `idle 0.5`, pixels over threshold 12 | 1.12 % | 0.96 % |
| akane_blend `idle 0.5` | 2.51 % | 0.92 % |

So it would repair the blend-mode and tint differences and leave about 1 % of pixels (the
anti-aliased silhouette, slightly brighter against a dark background) different. It was not
built. What it would cost:

- one render texture per character (rig-sized RGBA8 is 6 MB for akane; more if it should stay
  sharp when the camera zooms in, since the character becomes a fixed-resolution image), and
  one extra pass per character per frame;
- the character would sort and depth-test as a single quad, which is simpler, but multiply and
  screen layers would no longer affect scene objects behind the character (the web renderer's
  table already keeps destination alpha for multiply, so this matters only for scenery);
- clip edges stay hard unless the render texture is multisampled (more memory again);
- roughly 150 to 250 lines: a command buffer drawing the submeshes with an orthographic matrix
  over the rig bounds, a shader keyword forcing the Gamma arithmetic, the quad, and resizing /
  releasing the texture; plus a second set of Linear render comparisons.

Recommendation: keep the direct path as the only one for now and document Gamma as the exact
setting. Build the render-texture mode only if characters that depend on additive / multiply /
screen layers or tinted transparency have to ship in Linear projects; it is not worth it for
normal-blend characters (1.12 % to 0.96 %).
