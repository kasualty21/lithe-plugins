# Adult scenes: guide

Commands are `lithe adult ...` (also `l2d adult ...`); agents use the MCP tool `adult_scenes` with
the same actions. Every change is backed up like any Lithe edit, so MCP `revert_rig` undoes it.

## Scene verbs

Listed under "Intimate scenes" in `animate --verbs`, MCP `animate` with `describe: true`, and the
Studio's Animate reference.

| Verb | What it does |
| --- | --- |
| `rhythm` | Repeated strokes on the hip or chest: a quick push and a slower return (`push` sets the fraction). `bpm` sets the tempo and `to` ramps it; the chest and head trail behind (`follow`). With `"for": "all"` the strokes fit the loop. |
| `impact` | One hit: the hip jolts and the chest rings a beat later, shaking the soft parts through their physics; the face flinches. |
| `jiggle` | A quick small shake of the chest or hip so the soft parts wobble and settle. |
| `pant` | Fast, shallow breathing for a while, the mouth a little open (`mouth`). |
| `arch` / `slump` | Arch the back (chest up, face tipped up), or go limp (body sinks, head droops, lids lower). |
| `squirm` | Slow, restless twisting of the hips and chest; seeded, so it compiles the same every time. |
| `dazed` / `eyes_roll` | An unfocused drifting look; the eyes up with the lids half down. |
| `react` | The face at a heat `level` (0..1), held for `for` seconds or the whole loop: lids lower, lips part, brows lift, blinks get slower and lazier, and from 0.6 the gaze drifts. A whole loop starts and ends on the same face. `lids`, `blink`, `mouth`, `brows`, `gaze` turn parts off; `seed` picks the blink times. |
| `phase` | Scales every other beat inside a window: `build` 0.4 -> 1, `peak` 1 -> 1.35, `release` 1 -> 0.4, or `from` / `to`. |

The soft parts (`chest_l/r`, `hip_l/r`) are physics bones, so the verbs move their parents and the
physics reacts; tune the feel with `tune-physics`. Rigs whose closed eyes are an art swap with no lid
travel cannot show half-closed eyes; the verbs say so in their notes.

## Intensity tiers

```
lithe adult tiers <rig.json> --script scene.json [--dry-run]
```

```json
{ "scene": "ride",
  "beats": [ { "t": 0, "do": "rhythm", "bpm": "$bpm", "amount": "$amount", "for": "all" },
             { "t": 0, "do": "pant", "amount": "$breath", "for": "all" } ],
  "tiers": [
    { "name": "slow", "vars": { "bpm": 60, "amount": "small", "breath": "tiny" } },
    { "name": "fast", "vars": { "bpm": 120, "amount": "medium", "breath": "small" }, "strokes": 6 },
    { "name": "finish", "loop": false, "duration": 4, "then": "slow",
      "beats": [ { "t": 0, "do": "impact", "amount": "large" }, { "t": 0.4, "do": "slump" } ] } ] }
```

- Each tier becomes the clip `<scene>@<tier>`. A `"$name"` value in the beats is filled in from the
  tier's `vars`; a tier may also bring its own `beats`.
- A looping tier lasts `strokes` strokes (default 4) at its `bpm`, or `duration` seconds.
- A one-shot tier (`"loop": false`) can name the tier to return to (`then`).
- Running it again replaces that scene's clips. The same scene file always makes the same clips.

### Reactive detail

Each looping tier also gets detail at its `level`, from 0 to 1. By default the levels are spread
over the looping tiers from 0.2 to 1. A tier can set its own `level`.

| Detail | What it adds |
| --- | --- |
| `breath` | `pant` over the whole loop: one breath per two strokes below level 0.5, one per stroke above it. The mouth is left to `face`. |
| `face` | `react` at the tier's level: lids, lips, brows, blinks and, from 0.6, gaze drift. |
| `blink` | The tier's own blinks, part of `face`. The scene file marks such tiers (`"blinks": true`), and `ScenePlayer` turns the web player's `autoBlink` off while they play. |
| `gaze` | The drift, part of `face`. |
| `sway` | A slight head sway that fits the loop. |

- `"detail": false` on the scene or on a tier turns it off. `"detail": { "sway": false }` turns off
  one part.
- What the scene's own beats already do is left to them. A scene that uses `pant` or `breathe`
  gets no extra breathing, `eyes` or `slump` keeps its lids, `mouth` keeps its mouth, and so on.
  The notes say what each tier got and what it skipped.
- One-shot tiers get no detail: they are reactions you write yourself.
- On rigs whose closed eyes are an art swap with no lid travel, the lids stay open and only the
  blinks show; the notes say so.

## Heat

```
lithe adult heat <rig.json> [--spec heat.json] [--parameter heat]
lithe adult heat <rig.json> --clear
```

- A `heat` parameter from 0 to 1. Each effect layer fades in over its own part of the range:

  | Layer name contains | Range |
  | --- | --- |
  | blush, flush | 0 to 0.6 |
  | sweat | 0.35 to 0.9 |
  | steam | 0.5 to 1 |
  | tear | 0.7 to 1 |
  | drool, saliva | 0.8 to 1 |

- Skin layers (face, neck, body, arms, legs and their `patch_`/`under_` companions) warm towards the
  tint colour. Clothing and hair are never tinted.
- Hide the effect layers at setup. A layer that is already fully shown at setup has nothing to fade
  in, and the command warns. At 0 the parameter changes nothing.
- `--spec` picks the layers yourself:
  `{ "layers": [ { "layer": "sweat", "from": 0.3, "to": 0.9, "alpha": 1 } ], "tint": { "layers": ["face"], "color": [1, 0.86, 0.84, 1] } }`.
  `"tint": { "layers": [] }` turns the tint off.
- While heat is above 0 it owns these layers' colour. A clip that fades the same blush (an
  expression, the `flush` verb) is overridden, and the command lists those clips.
- Censor layers take their source's colour, whether the censor or the heat came first.

Heat is a parameter rather than part of the tier clips. That way it holds steady through a
loop's seam and carries across tier switches. A game raises it over a scene.

## Censor layers

```
lithe adult censor add <rig.json> --cover <layer> [--rect x,y,w,h] [--style mosaic|bar] [--block 12] [--name <layer>]
lithe adult censor remove <rig.json> --name <censor layer>
```

- `--rect` is in rig pixels; read it from `render --grid`. Without it the whole layer is covered.
- The new layer (`censor_<layer>`) is drawn just above its source. It shares the source's mesh,
  bones, deform keys, warps and clip mask, so it stays on the art in every clip.
- A source that had no stored mesh gets its automatic mesh stored first; it renders the same.
- The censor layers are hidden at setup. The `censor` parameter (0 to 1) shows them from 0.5, so
  Studio previews it with the parameter slider and a game calls `setParam('censor', 1)`.
- A censor covers one layer's pixels. Other layers inside the same area, above or below it, are not
  covered, so give each one its own censor.
- The plugin warns when a skin swaps the source's image, or when a clip hides the source. The censor
  follows only its switch, so check those cases.
- `scene-censored` paints the cover into the covered layers' images for that build only. Its atlas
  never holds the uncovered pixels. A skin that swaps a covered layer's image is not covered: the
  build warns.

## Outfit stages

```
lithe adult outfits <rig.json> --stages stages.json [--parameter outfit]
lithe adult outfits <rig.json> --clear
```

```json
[ { "name": "dressed" }, { "name": "open", "hide": ["jacket"] }, { "name": "under", "hide": ["jacket", "shirt"], "show": ["bra"] } ]
```

- The first stage is the setup look and changes nothing. Lithe does not switch layers while a
  parameter sits at its default, so set the layers' setup visibility to match it.
- `patch_<layer>` and `under_<layer>` follow their layer.
- A game picks a stage with `setParam('outfit', index)`. The stage holds under every clip.
- Hiding clothing shows what is painted under it. Split or paint the body under each garment first
  (the `l2d-part-split` and `l2d-texture-paint` skills).

## Nipples

```
lithe adult nipples locate <rig.json> [--at x,y;x,y] [--layers body] [--near 40]
lithe adult nipples plan <rig.json> (--at x,y;x,y | --targets targets.json) [--layers body] [--secondary] [--weight 0.6] [--out ops.json]
lithe adult nipples apply <rig.json> ... [--dry-run]
```

MCP: `adult_scenes` actions `nipples_locate`, `nipples_plan`, `nipples_apply` with `at`, `layers`,
`near`, `targets`, `secondary`, `secondaryWeight`. The agent workflow is the `nipple-sculpt` skill.

- **locate** looks for areolae painted into a layer: pixels redder (R−G) than the layer's own skin,
  grouped into blobs, with the reddest core taken as the nipple. It returns the centre, nipple
  radius and areola ellipse in setup rig pixels (through the mesh UVs, so stretched imported
  textures land where they draw), `front` or `profile`, and a 0–1 confidence (sits on skin, round,
  redness in the studied 10–90 range, nipple/areola ratio). Give `--at` points read off a render:
  without them it ranks every red blob and often picks props or pink cloth.
- **plan** returns edit ops; nothing is written unless you `apply` or send them for review
  (`propose_ops`). Per nipple:
  - `bake-mesh` when the layer is still auto-meshed;
  - `add-vertices`: a centre, a ring at 1.1× the nipple radius and a ring at the areola edge
    (points outside the mesh or on existing vertices are skipped), then splits of long edges near
    the nipple. Lithe flips edges after each insert where the image allows, so the rings link up;
  - `set-weights`: every vertex of the triangles over the nipple gets the bone blend at its centre.
  - A nipple is **left** as it is, with a note, when its triangles still reach the layer outline or
    far across the breast. Making it rigid there would notch the silhouette or crack the texture.
    This happens on coarse imported meshes that are warped at setup.
  - `--secondary`: a bone `nipple_l` / `nipple_r` under the breast's main bone with a positional
    spring (strength 400, damping 24, no rotation, clamped to 0.25× the nipple radius) taking
    `--weight` (default 0.6) of the blend. It trails the breast's simulated motion by at most
    that clamp.
- Warnings name `patch_` / `under_` companions and censor copies of the layer, which need the same
  change.
- The setup image does not change. The plan only fixes motion; texture is the skill's
  `paint_layer` step.

## Game builds

```
lithe export <rig.json> --format scene|scene-censored|scene-uncensored --out <folder> [--pretty]
```

Each writes `<name>.l2db` (or `.l2d.json` with `--pretty`), the atlas, and `<name>.scene.json`:

- `scene`: the censor stays switchable.
- `scene-censored`: the cover is painted into the art. The build has no censor switch and no uncovered pixels.
- `scene-uncensored`: the build has no censor layers and no mosaic art.

## Runtime

`runtime/scene-player.js` wraps Lithe's web player:

```js
const player = await L2DPlayer.load(canvas, 'heroine.l2db');
const scene = await ScenePlayer.load(player, 'heroine.scene.json');
scene.play('ride', 'slow');
scene.setIntensity('ride', 0.8);  // nearest looping tier, and heat eases to 0.8
scene.setHeat(1, { seconds: 2 }); // or drive heat yourself
scene.finish('ride');             // the one-shot tier, then back to its "then" tier
scene.stop();                     // leave the scene: autoBlink comes back
scene.setOutfit('open');
if (scene.canCensor) scene.setCensor(true);
```

Tier changes crossfade (`fade`, default 0.3 s) and start the new loop at the same point of the
stroke (`matchPhase`), so the rhythm does not jump. Tiers with different stroke counts (4 slow, 6
fast) keep the stroke and its phase, using the `strokes` the scene file gives each tier.
`setIntensity` also eases heat to the same value over `heatSeconds` (default 1.5); pass
`heat: false` to leave it alone. While a tier with its own blinks plays, the player's `autoBlink` is
off.

Other engines can read the same scene file: tiers are clip names, while outfits, the censor and
heat are parameters.
