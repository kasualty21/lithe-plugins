/**
 * How L2D and Spine 4.2 JSON map onto each other. Shared by the exporter and the importer so a
 * round trip (L2D -> Spine -> L2D) lands where it started.
 *
 * Written from the public format documentation (https://esotericsoftware.com/spine-json-format
 * and https://esotericsoftware.com/spine-atlas-format). No code from the spine-runtimes
 * repository is used or consulted.
 *
 * COORDINATES
 *   L2D:   pixels, origin at the canvas top-left, +y DOWN, rotation in degrees positive
 *          clockwise on screen.
 *   Spine: pixels, +y UP, rotation in degrees positive counter-clockwise on screen.
 *   A point maps as   spineX = l2dX - originX,   spineY = originY - l2dY
 *   where (originX, originY) is the L2D point that becomes Spine's world origin.
 *     Export: origin = (rig.width / 2, rig.height), i.e. bottom centre ("at the feet").
 *     Import: origin = (-bounds.x, bounds.y + bounds.height) from the skeleton header's
 *             x / y / width / height, so the Spine bounds box becomes the L2D canvas
 *             [0..width] x [0..height]. If the header has no usable bounds, compute them from
 *             the setup-pose attachment vertices (and bone origins) with a small margin.
 *   Bones: a ROOT bone's local position maps as a point (above). Every other bone's local
 *          x is unchanged and its local y is negated. Every bone's rotation is negated.
 *          scaleX / scaleY / length are unchanged. (Reflection conjugates each local matrix.)
 *   Anything stored in a bone's LOCAL space (weighted mesh vertices, per-influence deform
 *   offsets, path / clip points): x unchanged, y negated.
 *   Unweighted mesh vertices and region attachment offsets are local to the slot's bone too.
 *   Animation values: rotate values negate; translate x unchanged, y negated; scale unchanged.
 *   UVs are identical in both (0..1 over the region image, v = 0 at the top).
 *
 * STRUCTURE
 *   L2D layer            <-> Spine slot (same name, same draw order) + one attachment named
 *                            after the layer, in a skin.
 *   L2D "no skin"        <-> Spine skin "base". The Spine "default" skin is left empty on
 *                            export; on import its attachments are the base layers.
 *   L2D skin             <-> a complete Spine skin: every layer visible in that skin, with that
 *                            skin's image. (A Spine skin cannot hide what the default skin
 *                            shows, hence complete skins and an empty default.)
 *   L2D mesh             <-> Spine mesh attachment with weighted vertices
 *                            (boneCount, then boneIndex, bindX, bindY, weight per influence,
 *                            bind position in that bone's local space).
 *   Spine region attachment -> L2D layer with a 4-vertex quad mesh weighted to the slot's bone.
 *   L2D bone tracks      <-> Spine rotate / translate / scale timelines. Both store values
 *                            relative to the setup pose (rotation and translation added, scale
 *                            multiplied), so values carry over after the sign changes above.
 *   L2D deform track     <-> Spine deform timeline for that attachment.
 *
 * SLOT-LEVEL ANIMATION (expression swaps, fades, draw order)
 *   One L2D layer is one (slot, attachment) pair.
 *   Import: every region / mesh attachment the base skin holds for a slot becomes a layer. The slot's
 *     setup attachment is the layer called like the slot (visible). Every other attachment is the
 *     hidden layer `<slot>~<attachment>` (made unique when the name is taken). With no setup
 *     attachment all of the slot's layers are hidden and the attachment named like the slot (else the
 *     first) takes the slot's name. A slot's layers sit together at the slot's draw position: setup
 *     layer first, the others in base-skin order. Attachments without an atlas region get no layer
 *     (warning). Linked meshes resolve their parent chain (possibly across skins) and reuse the
 *     parent's vertices / uvs / triangles / weights with their own atlas region; when `timelines` /
 *     `deform` is true (default), the parent's deform tracks are copied to the linked layer.
 *     Named skins whose attachment has different geometry from the base layer become their own
 *     hidden layer `<slot>~<skin>~<attachment>` placed with the slot, hidden by default and shown
 *     by that skin while hiding the base layer; same-geometry overrides stay image swaps.
 *   Export: one slot per layer. A layer with visible: false gets no setup `attachment` on its slot,
 *     but its attachment is in the "base" skin (and in any skin that shows it or whose animations
 *     switch it), so an attachment timeline can show it.
 *   Visibility: slot `attachment` timeline <-> LayerTrack.visible. At a key naming attachment X
 *     the layer for X gets true and every other layer of that slot false (a null / absent name hides
 *     them all). Import emits a layer's state at the slot's first key, afterwards only changes
 *     (relative to the previous key, the first comparing with the layer's base visibility). Export
 *     writes `name` = the layer name for true and null for false.
 *   Colour: slot `color` <-> LayerData.color on all the slot's layers (they share the slot colour);
 *     hex "rrggbbaa" / "rrggbb", 8 bits per channel, so exported colours are quantised to 1/255.
 *     Timelines `rgba`, `rgb` (alpha from the slot's setup colour), `alpha` (rgb from the setup
 *     colour) <-> LayerTrack.color on every layer of the slot; rgb + alpha timelines of one slot are
 *     merged on the union of their key times. Spine curves are per channel, L2D has ONE curve per
 *     colour key. Bezier curves use the split form: `curve, c2, c3, c4` for the first channel, then
 *     `c5..c8`, `c9..c12`, `c13..c16` for the next ones, each channel in absolute (time, value)
 *     units; a channel with no control values of its own reuses the first channel's. Import
 *     normalises each channel that actually moves over the segment; if they all agree that curve is
 *     used, otherwise the segment becomes 6 linear sub-keys and one warning per animation says so.
 *     Export writes the L2D curve into all four channels. Two-colour tint (slot `dark` colours and
 *     `rgba2` / `rgb2` timelines) is not supported: the light colour is imported as a plain tint
 *     and ONE summary warning per file reports how many slots are affected. Attachment colours are
 *     ignored with a warning. Slot blend modes apply to each layer created from the slot.
 *   Non-drawn attachments: base-skin `point` attachments use their slot's bone and reflect local
 *     Y and rotation. `boundingbox` vertices reflect local Y. Import flattens weighted boxes onto
 *     the slot bone at setup; export flattens multi-bone boxes onto the first corner's bone at
 *     setup. Either conversion warns. Export appends one slot per point or box.
 *   Constraint timelines: `ik` maps mix plus stepped bend/compress/stretch (bend sign flipped),
 *     and `transform` maps six absolute follow mixes. Missing mix fields default to 1, with omitted
 *     Y following X for translation/scale. Legacy paired fields fan out across both axes. Curves are
 *     per component as in the binary reader. Unbaked export merges channel times, approximating
 *     incompatible stepped/continuous or split-Bézier segments with linear keys and a warning.
 *   Draw order: a `drawOrder` timeline key lists slots with `offset`s. Assumed meaning (the
 *     documentation is terse): a listed slot goes to position setupIndex + offset; the unlisted
 *     slots fill the remaining positions in setup order; a key with no offsets is the setup order.
 *     Import resolves that to a slot order and expands each slot into its layers, giving
 *     DrawOrderKey.order (every layer once). Export lists only the slots outside a longest subsequence
 *     that is already in setup order (offset = new position - setup position); the rest are implied.
 *   Deform: a deform timeline on ANY attachment that has a layer maps to a DeformTrack on that layer,
 *     converted with that layer's own mesh, and copied to linked meshes whose `timelines` / `deform`
 *     flag is true (default). Deform of region attachments, of alternate-geometry layers in named
 *     skins (warning when the base attachment is deformed), of attachments that exist only in a
 *     non-base skin, and of non-base skins is skipped (warning).
 *   Animation duration covers slot and draw-order key times too.
 *   Clipping: a base-skin `clipping` attachment on slot S with `end` slot E imports as an L2D
 *     `ClipData` masking every layer of slots (S+1)..E; weighted polygons attach each corner to
 *     its heaviest bone (in setup world position) with a warning; overlapping clip ranges keep the
 *     first clip and warn. Export writes a `clipping` attachment before the first masked slot when
 *     an L2D clip is non-inverted and its layers are contiguous in draw order; otherwise warns.
 *   Paths & path constraints: a base-skin open `path` attachment's cubic Bezier anchor points
 *     (every third vertex, indices 1, 4, 7, ...) import as L2D `PathData` points (weighted anchors
 *     attach to their heaviest bone with a warning). Per the public Spine JSON format documentation
 *     (http://esotericsoftware.com/spine-json-format, "path attachment attributes"), `lengths` is
 *     "The length in the setup pose from the start of the path to the end of each curve", so
 *     entries are cumulative and `lengths[lengths.length - 1]` is the total setup-pose path length
 *     used to normalise `positionMode: "fixed"` (falling back to computed setup Bezier arc length
 *     when `lengths` is missing or empty). Spine path constraints whose bones form a direct
 *     parent-to-child chain and have translate mix 1 map to L2D `PathConstraintData` (`spacingMode`
 *     `'length'` -> `'length'`, other modes -> `'fit'` with a warning; `position` normalised to
 *     0..1; `mixRotate`/`rotateMix` as `mix`). Non-default `rotateMode`, non-zero `rotation`
 *     (offsetRotation), numeric non-zero `spacing`, and `mixY` (with `mixRotate` or != 1) are
 *     ignored with a warning naming the constraint. Unconstrained `path` attachments warn. Because
 *     Spine paths are cubic Beziers and L2D paths are Catmull-Rom splines through the anchor
 *     points, the curve shape is approximated (always noted by a warning). Closed paths, non-chain
 *     bone lists, and translate mixes != 1 are skipped with a warning.
 *   L2D IK (fit 'bend')  <-> Spine IK constraint. L2D IK with fit 'scale', transform, path and
 *                            physics constraints are not exported unbaked.
 *
 * BAKING (export)
 *   Because most L2D constraints do not translate, export defaults to BAKED animations: the
 *   rig is posed with the real L2D poser at a fixed rate and every bone's resulting local
 *   transform is written as rotate / translate / scale keys relative to setup. Constraints are
 *   then not exported at all. The result plays back in any Spine runtime exactly as L2D poses
 *   it, at the cost of dense keys and no live physics. Unbaked export writes the authored keys
 *   and bend-IK only, and reports every constraint it had to drop.
 *
 * Every conversion returns a list of human-readable warnings for anything it dropped or
 * approximated. Nothing is dropped silently.
 */

/** The Spine version written into exported files and required of imported ones (4.2.x). */
export const SPINE_VERSION = '4.2.43';

export interface SpineOrigin {
  /** L2D point that is Spine's world origin. */
  x: number;
  y: number;
}

export const toSpinePoint = (o: SpineOrigin, x: number, y: number): [number, number] => [x - o.x, o.y - y];
export const toL2dPoint = (o: SpineOrigin, x: number, y: number): [number, number] => [x + o.x, o.y - y];
/** Negate without producing -0 (which does not survive JSON). */
export const flip = (v: number): number => (v === 0 ? 0 : -v);

export type { ConversionReport } from '@lithe/core/interop/conversion';
