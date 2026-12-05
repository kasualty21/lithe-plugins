# Lithe Runtime for Unity

Plays Lithe characters in Unity 6 with the Universal Render Pipeline (URP). A character is one
`<name>.l2d.json` file (runtime schema v1 or v2) plus its atlas PNG pages, as written by
`lithe export`.

The package has two assemblies:

- `Lithe.Runtime.Core` (`Runtime/Core`): the whole runtime with no Unity references: format
  loader, skeleton, skinning, animation, constraints, physics, expressions, clips, events, taps.
  It is a direct port of Lithe's TypeScript runtime and works in rig space (pixels, `+x`
  right, `+y` down, degrees, clockwise positive) with doubles for bone maths. It also compiles as plain
  `netstandard2.1` / C# 9, which is how it is tested without Unity.
- `Lithe.Runtime` (`Runtime/Unity`): the `LitheCharacter` component, the mesh builder, atlas
  loading and the shader. Conversion to Unity space (`pixelsPerUnit`, `+y` up) happens only here.

The binary `.l2db` bundle is not supported. Export `.l2d.json` (the default of `lithe export`).

## Install

Requires Unity 6 (6000.0 or newer) with URP as the active render pipeline.

Either let the Lithe CLI put the character and the package into your project:

```sh
node bin/lithe.mjs export rig.json --format unity --out path/to/UnityProject --with-runtime
```

or add the package yourself. In `Packages/manifest.json`:

```json
{
  "dependencies": {
    "com.lithe.runtime": "file:../../L2D/runtimes/unity/com.lithe.runtime"
  }
}
```

(or copy the `com.lithe.runtime` folder into your project's `Packages` folder), then export a
character:

```sh
node bin/lithe.mjs export rig.json --out Assets/StreamingAssets/Lithe/akane
```

## Use

Add **Lithe > Lithe Character** to a GameObject and give it one source:

- **Streaming Assets Path**: the JSON's path relative to `StreamingAssets`, for example
  `Lithe/akane/akane.l2d.json`. The atlas PNGs are read from the same folder. This is the
  recommended route: files are loaded with `UnityWebRequest`, premultiplied on load exactly as
  the web runtime does, and nothing depends on import settings.
- **Json** + **Atlas Pages**: the `.l2d.json` as a `TextAsset` (Unity imports it as text) and one
  `Texture2D` per atlas page, in the order of `atlas.pages`. Import the textures as sRGB with
  alpha transparency, wrap mode Clamp, **Non-Power of 2: None** and a **Max Size** at least the
  page's size (atlas pages are not powers of two and can be larger than Unity's default 2048
  limit; a rescaled page still maps correctly but loses detail). The shader premultiplies these
  at draw time; semi-transparent edges are slightly less exact than the StreamingAssets route.
  This route has not been run in Unity yet.

There is no `ScriptedImporter`: Unity picks importers by the last extension, and `.json` already
belongs to `TextAsset`.

```csharp
using Lithe;
using UnityEngine;

public class Example : MonoBehaviour
{
    void Start()
    {
        var ch = gameObject.AddComponent<LitheCharacter>();
        ch.streamingAssetsPath = "Lithe/akane/akane.l2d.json";
        ch.Loaded += () =>
        {
            ch.Play("idle");                               // base clip
            ch.SetLayer("face", "happy", 1f, 0.25f);       // expression overlay, 0.25 s fade in
            ch.SetParam("eye_x", 0.6f);                    // parameter, clamped to its range
            ch.AutoBlink = true;
        };
        ch.Tapped += (box, anim) => Debug.Log(box + " -> " + anim);
    }
}
```

`Samples~/BasicDemo/LitheDemo.cs` is a complete script (load, play, gaze from the pointer, taps).
Its pointer handling uses the Input System package when that is the active input handling (the
setting Unity 6's project templates ship with) and the legacy Input Manager otherwise; both
branches were compiled in Unity.

The character is one `MeshRenderer`. Order it against other renderers with the renderer's
sorting layer / order, or by distance from the camera, as for any transparent object.

## API (`LitheCharacter`)

The API mirrors the web `L2DPlayer` and the Godot `L2DCharacter`.

| Member | What it does |
|---|---|
| `Load(json, pages, premultiplied)`, `LoadFromFile(path)`, `LoadFromStreamingAssets(path)` (coroutine), `Unload()` | Load or drop a character. Inspector fields are loaded in `Start`. |
| `Play(name, fade = 0, loop = null, from = 0)` | Start a base clip; `fade` crossfades from the current pose (a second `Play` during a fade blends from a snapshot). |
| `Stop()` | No base clip: setup pose, overlays and parameters still apply. |
| `SetLayer(slot, name, weight = 1, fade = 0, replace = false, loop = null)`, `ClearLayer(slot, fade = 0)`, `GetLayer(slot)` | Expression / overlay clips in named slots, add or replace mode, with fades. |
| `SetParam(name, value)`, `GetParam(name)`, `Parameters` | Parameters (clamped to their range). |
| `AutoBlink` | Blink at natural intervals with the `blink` clip. |
| `Pause()`, `Resume()`, `Seek(seconds)`, `speed`, `physics`, `useUnscaledTime` | Transport. |
| `SetSkin(name)` | Switch skin; null or empty is the default look. |
| `CurrentAnimation`, `CurrentSkin`, `IsPlaying`, `PlaybackTime`, `Duration` | State. |
| `AnimationNames`, `BaseAnimationNames`, `ExpressionNames`, `SkinNames`, `RigSize` | Introspection. |
| `Tap(world)`, `Tap(camera, screenPoint)`, `HitTest(world)` | Bounding-box hit test and tap reactions. |
| `TryGetPoint(name, out position, out rotation)`, `TryGetBoneWorldPosition`, `TryGetBoneRigPosition`, `RigToWorld`, `RigToLocal`, `WorldToRig` | Attachment points, bones and space conversion. |
| `Evaluate()`, `Step(seconds)` | Re-pose without advancing, or advance by an exact time (offline rendering, tests). |
| Events: `Loaded`, `AnimationFinished`, `EventFired`, `Tapped`, `LayerChanged`, `ParamChanged` | Callbacks. Timeline events carry their audio path; the runtime does not play audio. |
| `Player`, `Data` | The engine-free `LithePlayer` and parsed `RuntimeData`, for anything not wrapped above. |

Display fields: `pixelsPerUnit` (default 100), `pivot` (the point of the rig canvas at the
transform origin; default bottom centre), `mipmaps` (default off).

`mipmaps` applies to pages loaded from StreamingAssets or files. Off is what Lithe's own
renderer does and what the pixel comparison is run with. Turn it on when a character is drawn
much smaller than its atlas (the shimmer of minified detail goes away): it costs a third more
texture memory, and against `lithe render` up to 0.90 % of pixels (silhouette edges) differ on
akane, whose 3092 px atlas is drawn into a 1024 x 1536 frame.

## Rendering

- Shader `Lithe/Unlit` (`Runtime/Resources/LitheUnlit.shader`): hand-written URP HLSL, one
  `SRPDefaultUnlit` pass, so it draws in both the Universal (forward) renderer and the 2D
  renderer. No lighting, no depth write, both faces.
- Premultiplied alpha with the web renderer's blend table: normal `ONE, ONE_MINUS_SRC_ALPHA`;
  additive `ONE, ONE`; multiply `DST_COLOR, ONE_MINUS_SRC_ALPHA` (alpha `ZERO, ONE`); screen
  `ONE, ONE_MINUS_SRC_COLOR` (alpha `ONE, ONE_MINUS_SRC_ALPHA`). Layer tints are vertex colours.
- Draw order: visible layers are walked back to front; consecutive layers with the same atlas
  page, blend mode and clip share a submesh. The sample characters need 1 to 6 submeshes.
- Clip masks use the Godot runtime's algorithm: the fragment's rig-space position is tested
  against the clip polygon (even-odd rule) and discarded when `inside == invert`. A clip shared
  by several layers is one polygon. As in Godot, at most 64 polygon points are used (a warning
  is logged once if a clip has more), and the cut is a hard edge.
- Because the clip polygon is an array uniform, the shader is not SRP Batcher compatible; it
  draws through the regular path.
- **Colour space**: Lithe's editor, CLI and web runtime blend sRGB values directly ("gamma
  space"). In a project set to **Gamma** (Player Settings > Other Settings > Color Space) this
  package does the same arithmetic and matches `lithe render` to within 0.01 % of pixels at
  threshold 12 (`../tools/compare.md`).

  Unity 6's own templates are **Linear**: both templates shipped with the 6000.6.12f1 editor
  ("3D URP", `com.unity.template.urp-blank` 17.2.6, and "Universal 2D",
  `com.unity.template.2d-cross-platform-2d` 7.0.0) have `m_ActiveColorSpace: 1` in their
  `ProjectSettings.asset`. In a Linear project textures and tints are decoded to linear and
  blended there, like everything else Unity draws in such a project. Measured against
  `lithe render`:
  - opaque interiors are the same;
  - soft edges and semi-transparent areas differ: 0.7 % to 1.8 % of pixels over threshold 12
    on the sample characters;
  - additive, multiply and screen layers and tinted semi-transparent layers visibly change
    (2.5 % to 3.2 % of pixels on the blend test rig; a tinted additive hair layer reads beige
    instead of pink).

  If a character relies on those blend modes, use a Gamma project. There is no in-package
  switch for this; see "Linear colour space" in `../tools/compare.md` for what one would cost
  and what it could not fix.

## Feature coverage

"dotnet" = compared against the TypeScript runtime by `tools/compare.mjs` (no Unity involved).
"Unity" = run in Unity 6000.6.12f1 by `tools/unity-check.mjs` and compared against the CLI.

| Feature | Ported | Verified |
|---|---|---|
| Runtime JSON v1 and v2, validation of indices | yes | dotnet, Unity |
| Bones, all inherit modes, shear, world transforms | yes | dotnet, Unity (bone origins) |
| Weighted skinning | yes | dotnet (vertices), Unity (pixels) |
| Animation tracks: linear, stepped, bezier; loop and one-shot | yes | dotnet, Unity |
| Solve order animation > IK > transform / follow > physics > paths, `order` | yes | dotnet |
| IK (one and two bone, bend, stretch, compress, uniform, fit scale), keyed mix / flags | yes | dotnet; Unity on the sample rigs |
| Transform and follow constraints, keyed mixes | yes | dotnet; Unity on the sample rigs |
| Physics springs, wind and gusts, soft body, pre-roll when seeking | yes | dotnet, Unity (bone origins) |
| Paths and path constraints | yes | dotnet |
| Expression layers (add / replace), masks, weights, fades, slots | yes | dotnet; Unity without fades |
| Parameters | yes | dotnet, Unity |
| Base-clip crossfade, interrupted crossfade | yes | dotnet |
| Auto-blink | yes | dotnet (with the random source pinned) |
| Layer visibility, colour and draw-order keys | yes | dotnet; Unity (pixels) on the sample rigs |
| Deform keys | yes | dotnet; Unity (pixels) |
| Warp deformers | yes | dotnet (synthetic rig only) |
| Skins | yes | dotnet, Unity (pixels) |
| Clip polygons, inverted, shared | yes | dotnet (polygons); Unity (pixels) |
| Blend modes additive / multiply / screen, tints | yes | Unity (pixels, Gamma project, opaque background) |
| Events | yes | dotnet |
| Points, bounding boxes, hit test, tap reactions | yes | dotnet (rig space) |
| `.l2db` binary bundle | no | |
| Audio playback for events | no (the path is passed to `EventFired`) | |

Verified only on Unity 6000.6.12f1 with URP 17.6.0 on Windows / Direct3D 12, in the editor in
batch mode: edit-mode posing and rendering, and a play-mode smoke test (loading in `Start` from
StreamingAssets, `LateUpdate` playback, physics, a crossfade, overlay fades, `SetParam`,
world-space hit test and tap, `SetSkin` after loading, pause / resume, a render).

Not verified in Unity: the `TextAsset` + imported texture route, `TryGetPoint`, the 2D
renderer, player builds (including Android / WebGL `StreamingAssets`), other graphics APIs,
older Unity 6 / URP 17.0 versions, MSAA, and multiply / screen over a transparent background.
See `../tools/compare.md` for the numbers.

## Tests

From the repository root:

```sh
node runtimes/unity/tools/compare.mjs        # core vs CLI and TypeScript runtime, needs dotnet
node runtimes/unity/tools/unity-check.mjs    # compile, pose, render and play in Unity 6 (--unity <path> or UNITY)
node runtimes/unity/tools/check-metas.mjs    # every imported file has a .meta with a unique GUID
```
