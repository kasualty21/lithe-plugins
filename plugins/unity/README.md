# Unity runtime plugin

An experimental UPM package, `com.lithe.runtime`, for Unity 6 with URP. Its core (format loader, skeleton, poser, IK, follow, physics, paths, warps, expressions) has no engine references and is checked against the CLI and the web player; `LitheCharacter` draws it with one dynamic mesh and the `Lithe/Unlit` shader.

```sh
lithe plugins install unity
lithe export <rig.json> --format unity --out path/to/UnityProject [--with-runtime]
```

This writes `Assets/StreamingAssets/Lithe/<name>/` and, with `--with-runtime`, `Packages/com.lithe.runtime/` (copied from this plugin's `runtime/com.lithe.runtime`). In MCP, call `export_rig` with `format: "unity"` (`withRuntime: true`). Add a `LitheCharacter` component and point it at `Lithe/<name>/<name>.l2d.json`. See the package [README](runtime/com.lithe.runtime/README.md) for the API and [compare.md](runtime/tools/compare.md) for how it is verified.

- Reads `.l2d.json` (schema v1 and v2). `.l2db` is not supported.
- Renders match `lithe render` within 0.01 % of pixels in a **Gamma** colour-space project. In a **Linear** project (what Unity 6's URP templates create) soft edges differ by about 1 % of pixels and additive, multiply and screen layers by up to 3 %, with a visible hue shift on tinted additive layers.
- Checked in the Unity 6 editor (edit mode and play mode, Direct3D 12). Not yet exercised: player builds, the 2D renderer, other graphics APIs.
