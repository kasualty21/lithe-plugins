# Stickers

A Lithe plugin for dropping small cut-outs onto a character: nipples, tattoos, scars, freckles, marks, fluids, decals. You keep a library of them, cut from art you have, and place one with a position, size and turn. Lithe matches it to the skin it lands on.

- **Library**: a folder of PNGs, by default `~/Documents/L2D Projects/stickers` (or `LITHE_STICKERS_DIR`, or `--library`), in sub-folders by set. A sticker's id is its path without `.png` (`nipples/soft_pink`). A `<name>.json` beside each holds its anchor, tags, edge colour and, for nipples, its ring sizes. Neither Lithe nor this plugin ships any art: the library is yours.
- **Capture**: cut a sticker from a PNG, from what a rig shows in a region, or from one layer's own texture. An ellipse with a soft edge keeps just the feature. `--key white|black` takes a flat backdrop out where it touches the crop's border, and keeps a white highlight inside the subject. The colour of the surface around the feature is recorded, so placing can match it to other skin.
- **Place, baked** (default): painted into the layer's texture through the normal paint review. Several stickers in one spec go into one batch from one source image. Put a matched pair in one spec so they are reviewed and land together. **Clip to layer** (on by default) keeps it inside the layer's opaque pixels. Turn it off to let it reach past the outline, within the layer's image.
- **Place, own layer**: a new layer drawn just above the host, on the same bones. Its mesh is weighted like the host where it lands, so it follows. Show or hide it from a clip, a parameter or the game, tint it, or blend it (`multiply` suits ink). If the host has deform keys, you're warned that the sticker layer won't follow them.
- **Tone match** (`tone`, default 0.7): shifts the sticker's colours by the ratio of the destination skin to the sticker's recorded edge colour. The shift is full at the edge and gentler in the middle.
- **Reshape** (`--warp`, or a placement's `warp`): a grid of control points over the sticker's own box, in its own pixels, row by row, applied before scale, turn and mirror. Studio's Reshape writes it for you.
- **Nipple rings**: a sticker captured with `--ring` reports mesh-ring targets when placed. Pass them to `adult nipples plan --targets` so the mesh rings land on the new nipple.

```powershell
lithe sticker capture ../other_character/rig.json --layer chest --ellipse 1116,771,40,25,-4.7 --feather 10 --ring 18,40,25,-4.7 --tags nipple --name nipples/soft_pink
lithe sticker list
lithe sticker place rig.json --sticker nipples/soft_pink --layer breast_l --at 700,440 --scale 0.6 --propose --targets-out rings.json
lithe sticker place rig.json --spec pair.json --propose
lithe sticker place rig.json --sticker nipples/soft_pink --layer breast_r --at 820,450 --flip
lithe sticker place rig.json --sticker tattoos/rose --layer arm_l --at 610,820 --rotate 20 --mode layer --blend multiply --hidden
```

**Studio**: the **Stickers** tab shows the gallery. Drag a sticker onto the canvas where it should go. Studio holds the setup pose while you place it and shows it as it will look (tone matched, clipped).

- Drag it to move it, drag a corner to scale, drag the round handle to turn (Shift snaps to 15°). Arrow keys nudge it (Shift for 10 px).
- **Mirror** flips it. **Reshape** shows a 3×3 grid whose points you drag to bend it; **Reset shape** puts it back.
- The panel sets the layer (the topmost one under the drop, by default), scale, turn, tone, feather, opacity and clip.
- **Merge into layer** (Enter) paints it into that layer's texture. **Merge to new layer** adds it as its own layer on the host's bones. Esc cancels.
- Both write at once, with a backup. **Undo last merge** takes it back: the texture is restored, or the new layer and its PNG are removed. Save any unsaved Studio edits first.

**Place at a note, for review** (under the gallery) still queues a placement in **Batches** for approval instead.

**Capture a sticker** cuts a new one from an open note's region.

**MCP**: the `sticker` tool, with actions `list`, `capture` and `place` (`propose: true` queues for review). A place result returns a before/after image for baked stickers.

Layer-mode proposals bake the new layer's mesh inside the batch. Approving one needs a Lithe whose review queue runs ops with the project's images (`proposeBatch` / `approveBatch` take an edit context); an older Lithe refuses the approval and the layer can be applied directly instead (no `propose`).

A canvas note records the pose it was made in; placing or capturing at a note carries its point back to setup pose through the layer's mesh, so notes made mid-clip land where they should (deform keys and physics are not taken into account).
