# Lithe plugins

Plugins for [Lithe](https://github.com/kasualty21/lithe), the 2D rigging and animation tool. Lithe's core ships none of these; each is downloaded when wanted (`lithe plugins install <id>`, or **Plugins…** in Studio). How plugins work: Lithe's `docs/plugins.md`.

| Plugin | What it adds |
|---|---|
| `spine` | Spine 4.2 export, Spine 4.0-4.2 import, 4.1 <-> 4.2 conversion, and game modding (`mod`), including characters in Unity asset bundles. Docs in [`plugins/spine/docs/`](plugins/spine/docs/). |
| `godot` | Godot 4 runtime addon and the `godot` export format. [README](plugins/godot/README.md). |
| `unity` | Unity 6 (URP) runtime package and the `unity` export format. [README](plugins/unity/README.md). |
| `adult-scenes` | Adult games and visual novels: scene motion verbs, intensity tiers, censor layers, outfit stages, `scene` game builds and a web runtime helper. [README](plugins/adult-scenes/README.md). |
| `cast` | Several characters in one scene: compose rigs, scene clips that move everyone, paired motion scripts, hand contact. [README](plugins/cast/README.md). |
| `pixi` | PixiJS v8 runtime (`LitheCharacter` container) and the `pixi` export format. [README](plugins/pixi/README.md). |
| `renpy` | Ren'Py 8.1+ runtime: live characters as a `LitheCharacter` displayable (pure-Python port of Lithe's runtime, driven by image attributes) and the `renpy` export format. [README](plugins/renpy/README.md). |
| `media` | Clips as MP4/WebM (ffmpeg), GIF and APNG (no ffmpeg), and sprite sheets or PNG sequences with TexturePacker JSON. [README](plugins/media/README.md). |
| `stickers` | A gallery of cut-outs from your own library (nipples, tattoos, marks, fluids) to drop onto layers: baked in with tone matching and a soft edge, or as a layer that follows. Ships no art. [README](plugins/stickers/README.md). |

## Clean-room rule (Spine plugin)

The Spine plugin is written strictly from Esoteric Software's public Spine format documentation. **Never consult, copy, or port code from the `spine-runtimes` repository, and never add it as a dependency.** Keep third-party test assets (game skeletons, atlases, pages, renders of them) outside this repo. Tests read them from the environment variables `L2D_SPINE_FIXTURES`, `L2D_SPINE_FIXTURES_41` and `L2D_SPINE_CONVERT_PAIRS` (and Unity bundles from `L2D_UNITY_BUNDLES`) and skip cleanly when they are not set. This project is not affiliated with Esoteric Software.

## Setup

```sh
npm install
npm run link-lithe -- <path to your Lithe checkout>   # creates the ./lithe junction
npm test
npm run typecheck
```

Plugins import Lithe's code through `@lithe/*`, which resolves to `./lithe/src`, hence the link.

## Build and install

```sh
npm run build           # dist/<id>/ per plugin, dist/release/<id>-<version>.tgz and dist/release/catalog.json
npm run install-local   # builds, then installs into ~/.lithe/plugins
```

To release, upload the files in `dist/release/` (the `.tgz` archives and `catalog.json`) to a GitHub release of this repository. Lithe's default catalog URL is `https://github.com/kasualty21/lithe-plugins/releases/latest/download/catalog.json`. Bump `version` in the plugin's `plugin.json` for every release; Lithe offers an update when the catalog's version differs.

## Plugin layout

```
plugins/<id>/
  plugin.json        id, title, version, api, kind, description, main, optional studio
  src/index.ts       exports activate(host); returns commands, exports, importers, mcpTools, studioRoutes
  studio/index.ts    optional; exports register(studio) to add Studio tabs and Inspector hooks
  runtime/           optional files shipped with the plugin (engine runtimes)
  docs/              the plugin's documentation
  skills/            optional agent skills
```
