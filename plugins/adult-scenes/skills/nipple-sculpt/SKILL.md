---
name: nipple-sculpt
description: Make the nipples on a nude or topless adult character hold their shape when the breasts move. The skill finds the areola painted into the skin layer, rings it with mesh vertices, and gives it one bone blend so it moves as one piece instead of smearing. It can also add an optional spring for a small lag, and propose texture fixes. Use when the user asks to fix, sculpt, rig or improve nipples, or when renders show a nipple stretching, sliding or going oval in motion.
---

# Nipple sculpt

Only for characters that are clearly adults. If the character looks like a minor, stop and say so.

The study behind this skill compared four rigs. All of them paint the nipple into the breast or skin layer. The best one keeps it round in motion with three things:
- a ring of vertices hugging the nipple base, plus one vertex at the centre;
- a second ring at the areola edge;
- one uniform bone blend over the triangles that cover the nipple.

Weak rigs run a triangle edge through the nipple, or blend it across bones, so it stretches and slides. Auto-meshed Lithe layers are in that group.

Every change goes to the user for review with `propose_ops` or `paint_layer {propose: true}`. Do not apply changes yourself unless the user asks you to.

## 1. Find each nipple

The finder is reliable only when you give it a point near each nipple. Without points it often picks props or pink clothing.

1. Render the chest with `render_crop` and `grid: 25` at 2–3×. Read one rig point per nipple off the grid.
2. Call `hit_test` at each point to see which layer paints there. If a nipple is covered by clothing, the skin layer underneath still paints it; you may need `hide` to see it.
3. Call `adult_scenes {action: "nipples_locate", rigPath, at: [[x, y], ...], layers: [<skin layer>]}`. Each spot returns its layer, centre, nipple radius, areola ellipse, `front`/`profile`, a confidence, and `alternatives` (other layers that paint there).
4. Check every pick with `render_crop` at 5–6×, with `only: [layer]`, `mesh: true` and `checker: true`, centred on the spot. Discard the spot in any of these cases:
   - it is not on the nipple;
   - its confidence is below about 0.5;
   - the layer is a censor copy, a `patch_*` or `under_*` companion, or clothing.
   In that case, re-read the point and run locate again.
5. The same crop shows how bad the mesh is now: an edge crossing the nipple, no vertex inside it, or long thin triangles. Keep this crop to compare with after the change.

If locate finds nothing at a correct point, the areola is too faint to detect. Build the target yourself and pass it to the plan instead of `at`: `{layer, center: [x, y], nippleRadius, areola: {rx, ry}}`, measured off the 6× crop. Studied rigs have a nipple-to-areola radius ratio of 0.28–0.47.

## 2. Plan and propose

```
adult_scenes {action: "nipples_plan", rigPath, at: [[x, y], ...], layers: [...]}   # or targets: [...]
lithe adult nipples plan <rig.json> --at x,y;x,y --layers body --out out/nipples.json
```

The plan dry-runs every step and returns `ops`, plus a list of nipples. Each nipple is either `rigged` or `left`.
- **rigged:** the nipple got a vertex ring and an areola ring. Long edges near it were split, and every vertex of the triangles over it was given the blend found at its centre.
- **left:** the nipple was not changed, and a note says why. Its triangles reach the layer outline, or reach far across the breast. This happens on coarse imported meshes that are warped at setup, where edges cannot be flipped. Making such a nipple rigid would notch the silhouette or crack the texture. Measure it in step 3 before doing anything. If it does smear, the fix is a small `patch_` layer just for the nipple, or a remesh followed by another run of the plan. Neither is automatic.

Read the warnings. A `patch_`/`under_` companion or a censor copy of the layer needs the same change by hand, or it will drift from the layer.

Decide on the spring before you propose. Add `secondary: true` (`--secondary`) when the user wants the nipple to trail the breast. This adds:
- a short bone per nipple (`nipple_l` / `nipple_r`) under the breast's main bone;
- a stiff positional spring on that bone (strength 400, damping 24, rotate 0);
- `secondaryWeight` (default 0.6) of the nipple's weight given to that bone.

The spring chases the breast's simulated pose and is clamped to 0.25 × the nipple radius. The nipple therefore never leaves its areola: the visible shift is about `secondaryWeight` × that clamp. Do not run the plan a second time on a nipple that has already been rigged.

If the ops start with `bake-mesh`, the review queue cannot run it, because it cannot read layer images. Baking stores the auto mesh the layer already draws with, so the image does not change. Apply that op alone with `apply_ops`, using `verify.diffBeforeAfter` to confirm zero changed pixels, and say that you did. Then propose the rest.

Send the remaining ops as one batch: `propose_ops {rigPath, ops, title: "Nipple mesh and weights"}`. In the review, describe what each nipple got, and name any nipple that was left and why.

## 3. Check (after the user approves)

- Render the setup frame and compare it with `diff_renders` against a render made before the change. It must not change: new vertices carry their UVs, and edge flips only happen where they keep the image.
- Render `render_crop` at 5–6× with `mesh: true` on each nipple. You should see a fan to the centre, a ring at the base, and a ring at the areola. Thin slivers instead of a fan mean the Lithe that applied the batch has no edge flips in `add-vertices` (an older Studio); tell the user, and redo the batch from the CLI.
- Run `render_stress_sheet`, or a `render_sheet` of a clip with breast motion, cropped to the chest. The nipple should stay round and stay on its areola at the extreme poses. With the spring, it should trail slightly and settle.
- Run `diagnose_rig`. It should report no new mesh or weight findings.

## 4. Texture

All four studied rigs paint the same parts:
- a raised button;
- a 1–2 px darker rim at the base;
- a dimple or slit on the tip;
- a small specular dot;
- a shadow under the tip;
- an areola drawn as a soft radial gradient (feather 3–10 px), never a hard disc.

The areola sits 10–35 R−G units redder than the skin around it. Red stays near the skin's own
value while green and blue fall. The tip is lighter than the rim and darker than the areola centre.

Fix single missing parts with `paint_layer {propose: true}`, in small strokes at 6× zoom. Painting
a whole nipple where the art has none is not covered yet: procedural paint did not reach the
art's quality.

## 5. Variants

Erect or soft, pressed, and covered states are layer swaps. Use a hidden companion layer on the same mesh and bones, shown by visibility or colour keys in a clip or parameter, with deform keys for pressed shapes. Never draw a variant into the base layer.
