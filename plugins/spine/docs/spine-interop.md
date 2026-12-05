# Experimental Spine interchange

The standalone bridge uses the installed Spine editor to convert binary skeleton data. It lives outside the existing L2D CLI and runtime. Its first native mapping transfers a single setup-bone hierarchy between Spine JSON and L2D, including local position, rotation, scale, and length. It flips local Y and rotation to match L2D's coordinate system. The L2D canvas starts at its own origin, so Spine's bounds origin is not used.

## Run from the repository root

For binary conversion, use the exact installed Spine patch that matches the source export. The L2D setup-rig mapping currently requires 4.2.x. On Windows, pass the console launcher `Spine.com`. Replace the example paths and version below. Create the output directories first.

```powershell
$spine = 'C:\Program Files\Spine\Spine.com'
$version = '4.2.43'
npx tsx src/modules/spine/spine-interop.ts transcode character.skel character.spine.json --spine $spine --version $version
npx tsx src/modules/spine/spine-interop.ts transcode character.spine character.skel --spine $spine --version $version
npx tsx src/modules/spine/spine-interop.ts import-rig bones.skel rig.json --spine $spine --version $version --width 1024 --height 1024
npx tsx src/modules/spine/spine-interop.ts export-rig rig.json bones-roundtrip.skel --spine $spine --version $version
npx tsx src/modules/spine/spine-interop.ts inspect-atlas character.atlas
npx tsx src/modules/spine/spine-interop.ts inspect-skel character.skel
```

| Command | Behavior |
| --- | --- |
| `transcode` | Converts `.skel` to Spine JSON or Spine JSON/`.spine` to `.skel` using the matching editor's default export settings. Accepts 4.0.47 and 4.2.x. Input projects must produce exactly one skeleton. |
| `import-rig` | Maps a setup-only Spine skeleton to an L2D rig JSON. Use `--width` and `--height` when the skeleton's export bounds are empty or when you want a different L2D canvas. |
| `export-rig` | Maps a setup-only L2D rig to Spine 4.2 JSON and delegates the `.skel` export to the editor. Spine derives its export bounds, so use an explicit canvas when importing back if needed. |
| `inspect-atlas` | Reports modern `bounds`/`offsets` atlases as JSON, including page dimensions, premultiplied alpha, scale, and validated region bounds. It runs without Spine or the texture image. |
| `inspect-skel` | Reads 4.0.47 bounds, setup bones, slots, and the IK constraint count directly from the binary. Attachment geometry, constraint bodies, skins, and animations are outside this probe. It runs without the Spine editor. |

The native mapping rejects populated slot, attachment, animation, skin, constraint, physics, and other unsupported sections. Bone shear, skin-required bones, and special inheritance also stop the conversion. The transcode path leaves mapping to Spine and is subject to Spine's export defaults. Keep texture atlases and PNGs alongside the source assets for the later image-mapping work. Outputs use a new filename and existing files are preserved.

The editor-free mapping API is in `src/modules/spine/spine-setup.ts`. The process and file adapter is in `src/modules/spine/spine-files.ts`, with a replaceable command runner for checks. A live round trip requires a licensed Spine 4.2 installation and a real fixture. The first visual mapping to add is slots with rigid region attachments, using a separate image resolver so loose PNGs and atlas regions can share the same conversion path.

Run the isolated check without invoking the repository's test suite.

```powershell
npx tsx scripts/verify-spine-interop.ts
```

[Spine CLI documentation](https://esotericsoftware.com/spine-command-line-interface) · [Spine JSON format](https://esotericsoftware.com/spine-json-format) · [Spine atlas format](https://esotericsoftware.com/spine-atlas-format)
