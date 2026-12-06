# Modding game characters

Lithe can open a character from a game that uses Spine, let you change it with the normal Lithe
tools, and write it back as the game's own files. Typical changes:

- recolour or repaint clothes and hair;
- swap in a new outfit or hairstyle;
- add an expression or accessory;
- add a costume skin;
- edit or add animations.

The output has the same file names and format as the original, so it can replace the original in a
game's mod folder.

Supported input: Spine **binary `.skel` 4.0 / 4.1** and **JSON 4.1 / 4.2**, each with its `.atlas`
and page PNGs, or a **Unity asset bundle** that holds them (see [Unity bundles](#unity-asset-bundles)).
Need a 4.1 mod in a 4.2 game? Convert the result with `lithe spine-convert` afterwards.

## The loop

```sh
lithe mod open  game/char.skel --out mods/char      # a Lithe project + the untouched originals
#   ... edit mods/char with Studio, the CLI or an agent ...
lithe mod status mods/char                          # what the build will change (writes nothing)
lithe mod build  mods/char --out mods/char_out      # char.skel / char.atlas / pages, edits applied
```

MCP agents use the `mod` tool, with `action` set to `open`, `status` or `build`.

`mod open` imports the skeleton like `import` does. In addition it keeps:

- `mod/base/`: byte-for-byte copies of the skeleton, atlas and pages;
- `mod/mod.json`: where every layer, image, bone, skin and clip came from, and what each looked like.

`mod build` starts from those originals and changes only what differs. **With no edits, the build is
an exact copy of the originals.**

`lithe import <skeleton> --out <folder> --mod` does the same as `mod open`.

## In Studio

1. **New from file…**: choose the skeleton, its `.atlas` and the page PNGs together, and tick **Open
   as a mod**. For a Unity asset bundle, choose (or drop) the bundle alone.
2. Edit:
   - **Paint** mode repaints a layer.
   - In the Inspector, **Replace image…** swaps a layer's PNG.
   - **New attachment in slot…** adds an image to a game slot.
   - **+ Skin** beside the skin list starts a costume. With that skin shown,
     **Replace image in "skin"…** gives a layer its costume image.
   - Clips are edited as usual.
3. Save (Ctrl+S). The **Mod** tab lists what the build will change, the same lines as `mod status`.
4. Click **Build**. Leave the folder empty for the project's `mod/out` folder.

The Studio guide describes each control: [Studio: Mod](studio.md#mod).

## Unity asset bundles

Unity games (NIKKE among them) ship each character as a Unity asset bundle: one file, often with no
extension, holding the skeleton and atlas as text assets and the pages as textures. Mod managers
share mods the same way. Give `mod open` the bundle itself:

```sh
lithe mod open "mods/c016_01_cover_Rapi-RedFlavor/c016_01_cover_Rapi-RedFlavor" --out mods/rapi
#   ... edit mods/rapi ...
lithe mod build mods/rapi --out mods/rapi_out    # writes mods/rapi_out/c016_01_cover_Rapi-RedFlavor
```

- `mod open` finds the one Spine skeleton (`*.skel` / `*.json` text asset), its atlas, and the
  texture for each atlas page, then opens them as usual. The bundle itself is kept in
  `mod/base/bundle/`, and `mod/mod.json` records which objects the build replaces.
- `mod build` builds the Spine files, then writes a copy of the original bundle with only the
  skeleton, atlas and the pages that changed replaced. It has the same name, so it drops into the
  mod manager's folder in place of the original. **With no edits it is the original file, byte for
  byte.**
- Changed pages are stored as uncompressed RGBA32, whatever format the original used, so the bundle
  grows. Pages you did not touch keep their original format.
- Edited images must stay within their original size and trimmed area. A bundle cannot take an
  added atlas page, so a build that would need one stops and says which images. `mod status` warns
  about it first.
- Some mod tools append a few dozen bytes after a bundle's end. A changed bundle is written without
  them; mod managers load bundles that lack them.
- Tested on NIKKE bundles (Unity 2021.3: bundle format 8, serialized format 22, LZ4, RGBA32 and BC7
  textures). Written to also read bundle formats 6 and 7, serialized formats 17 to 21 built with type
  trees, and textures in ARGB32, BGRA32, RGB24, Alpha8, RGB565, (A)RGBA4444, DXT1 and DXT5, but
  untested there. LZMA bundles and other texture formats are refused with a message saying so.
- Encrypted bundles, which some games ship, are not read (`mod open` says the file has no UnityFS
  header). Decrypt them first with the game's own tools or your mod manager.

In Studio, drop the bundle on the window or choose it in **New from file…** (the picker shows all
files, since bundles usually have no extension). A bundle always opens as a mod project, whether or
not **Open as a mod** is ticked, and the **Mod** tab's **Build** writes the bundle back. `l2d import`
takes a bundle the same way.

## Why not just export?

`spine-export` writes a *new* Spine project from a Lithe rig, which is not what a game expects:

- each layer becomes its own slot;
- skins are rebuilt;
- clips are re-sampled;
- the atlas is repacked.

Game code looks things up by name, for example `setAttachment("face", "smile")`, `setSkin("default")`
or animation names. `mod build` keeps every one of those names. It also keeps what Lithe cannot
represent: Spine physics, image sequences, two-colour tint and path timelines. They are carried
through untouched.

## What each edit becomes

| You change in Lithe | The build writes |
|---|---|
| A layer image's pixels (Paint, `paint_layer`, or saving a new PNG over it, same size) | The pixels go back into the original atlas page at the same spot, rotation and trim. Only pixels that changed are written; the skeleton and atlas files are untouched. |
| Art that now reaches outside the original trimmed area, or a PNG of a different size | That region moves to an added page `<atlas>_mod.png` under the **same region name**. If the shape changed, a warning says the attachment will stretch it. |
| `set-layer image` to a new PNG (Studio's **Replace image…**) | A new atlas region; the attachment's `path` points at it. Paint the layer, or save over its PNG, instead when the game must keep the original region name. |
| A new layer named `<slot>~<name>` | Attachment `<name>` in that existing slot (base skin). Switch to it with a visibility key, or show it in the setup pose. |
| Any other new layer | A new slot placed after the previous layer's slot, on the layer's first bone. |
| Mesh, weights or bones of a layer | That attachment is rebuilt as a weighted mesh under its original slot, skin and name. Clips that deform it are rewritten too. |
| Setup visibility | The slot's setup `attachment`. A slot shows one attachment, so if several of its layers are visible the first is used, with a warning. |
| Layer tint / blend | The slot's `color` / `blend`. |
| A skin's image override (`add-skin`, `set-skin-layer`) | An entry in that Spine skin: a `linkedmesh` of the base mesh (so deforms are shared), or a copy of a region attachment, drawing the new region. |
| A bone's setup pose / a new bone | The bone's fields / a bone appended to the skeleton. Removed bones are kept, with a warning. |
| A new slot (any of the above) | Existing draw-order keys are re-expressed so every original slot keeps its animated place; the new slot follows the slot before it. |
| An animation's keys | Only the timelines whose keys changed are rewritten, using the original slot and attachment names. The unit is a bone's rotate / translate / scale / shear, a slot's attachment or colour, one attachment's deform, the draw order, the events, or one constraint. Key times are kept exactly, and each channel gets its own timeline. Every other timeline in the clip stays as it was, including ones Lithe cannot show (physics, two-colour tint, clipping slots, sequences, `inherit`, other skins' deforms). **Clips you did not touch are not rewritten at all.** |
| A deleted layer / skin / clip | The attachment / skin / animation is removed. |

Lithe constraints that you add (physics, transform) are **not** written. The original skeleton's own
constraints, including Spine physics, stay as they were.

## Recipes

**Recolour an outfit.** Paint the layer with `alpha-lock` strokes (or use `paint_layer`), then
`mod build`. Only that region's pixels change in the page PNG.

**New hairstyle.**

1. Draw the new hair at the same size as `hair_back.png`, transparent outside the hair.
2. Save it over `hair_back.png`.
3. If it is larger than the original, it moves to an added page automatically.

**New expression in the face slot.**

1. Save `face_smug.png`.
2. Add the layer, hidden in the setup pose:
   ```json
   { "op": "add-layer", "name": "face~smug", "image": "face_smug.png", "x": ..., "y": ..., "width": ..., "height": ..., "bones": ["head"], "above": "face", "visible": false }
   ```
3. Key it in a clip with `set-layer-key` (visibility). The game can now call `setAttachment("face", "smug")`.

**Costume skin.**

```json
[{ "op": "add-skin", "name": "swimsuit" },
 { "op": "set-skin-layer", "skin": "swimsuit", "layer": "body", "image": "body_swim.png" }]
```

**Edit a clip.** Use `animate`, `set-key`, Studio's timeline, and so on. Only that clip is rewritten.

## Limits

- **Nothing has been loaded in a real Spine runtime or game yet.** All checks so far read the built
  files back with Lithe's own reader:
  - **No edits:** all 70 corpus skeletons (4.0 / 4.1 `.skel`) build byte for byte.
  - **With edits:** the corpus was also built with a repaint, an edited key, a new attachment, a new
    slot, a new bone, a new skin and a mesh edit. Only the edited parts differed.

  - **Unity bundles:** every one of 196 Spine bundles in a NIKKE mod collection opens, and builds
    byte for byte without edits. Repaints of RGBA32 and BC7 pages and an edited key were rebuilt and
    read back with Lithe's own reader; no rebuilt bundle has been loaded in the game yet.

  Try the build in the game before sharing it.
- **Renaming** an imported layer, skin, clip or bone counts as a remove plus an add, which changes a
  name the game looks up. Keep the original names; add new things under new names instead.
- An edited timeline is written with values rounded to 1/1000 (degrees, pixels, scale). Timelines
  you did not edit are not rounded.
- The Studio and CLI preview do not run Spine physics, or deforms that belong to a single skin, so
  the preview can differ slightly from the game. The built files keep both.
- A Spine skin cannot hide what the base skin shows. A skin override that hides a layer is reported
  and has no effect.
- Writing back a `.skel` keeps the original's string table and record order. Writing a file you did
  not change gives the same bytes. One known corpus file (a bone listed twice in one clip) loses the
  duplicate group when that clip's file is rewritten.
- Respect the game's terms and the artists' rights: share mods as your own edits, not as redistributed
  game assets, where that matters.
