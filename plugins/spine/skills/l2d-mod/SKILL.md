---
name: l2d-mod
description: Mod an existing game character (Spine .skel 4.0/4.1 or .json 4.1/4.2 + atlas): recolour or replace clothes and hair, add expressions, accessories or costume skins, edit or add animations, and write the game's own files back with only those edits. Use when the user brings a game's Spine files and wants them changed, not a new rig.
---

# L2D mod

A mod keeps the game's files and changes only what you edit. Never ship a mod through
`spine-export` / `export_rig`: they rebuild the skeleton (new slots, skins and atlas), which breaks
the game's references by name. The full reference is `docs/modding.md`.

## 1. Open

```sh
lithe mod open <game>/char.skel --out <mods>/char      # MCP: mod {action:"open", skeleton, projectDir}
```

Keep the project out of the repo; game assets are third-party (AGENTS.md). Then look at what you
have:

- `inspect_rig` with `sections: ["layers"]`: layer names. Slot attachments are `<slot>~<attachment>`.
- `render_crop` at 2-4x on the parts the user named.

## 2. Edit with the normal tools

- **Recolour / repaint**: `paint_layer`, or write a new PNG over the layer's image file. Keep the size
  if you can; art that outgrows the original trim moves to an added atlas page by itself.
- **Replace a part** (hair, top, weapon): draw the new art at the layer's image size, transparent
  outside it, and save over the file. Check it at 4x with `render_crop`.
- **New attachment in an existing slot** (expression, alternative hand): use `add-layer` named
  `<slot>~<name>` with `visible: false`, then show it with visibility keys. A different name
  creates a new slot.
- **Costume**: use `add-skin` plus `set-skin-layer` image overrides. Spine skins cannot hide base
  layers.
- **Animation**: use `animate` (motion scripts), `set-key` or `copy-animation`. Untouched clips, and
  untouched timelines in an edited clip, are never rewritten. Edit only what the user asked for.
- **Never rename** an imported layer, slot attachment, skin, clip or bone. The game looks them up by
  name, and a rename becomes a remove plus an add.
- **No new Lithe physics / transform constraints** for the game: they are not written, and the
  original Spine physics stays live.

## 3. Check, then build

```sh
lithe mod status <mods>/char           # MCP: mod {action:"status"}: one line per change + warnings
lithe mod build <mods>/char --out <mods>/char_out
```

- Read every `status` line. An animation listed that the user did not ask to change means an edit
  touched it; revert that edit.
- Each warning names something Spine cannot express. Tell the user.
- After building, re-open the output in a scratch folder (`import`), then `render_crop` the edited
  parts and compare them with the original.
- Report to the user:
  - the output folder and the files that changed;
  - that it replaces the game's files under the same names;
  - that the preview skips Spine physics, and nothing has been checked in a real Spine runtime, so the
    final check is in the game.
