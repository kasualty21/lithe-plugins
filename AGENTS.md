# Lithe plugins: agent manual

This repo holds plugins for Lithe (`spine`, `godot`, `unity`, `adult-scenes`, `cast`, `media`, `pixi`, `renpy`). Plugin mechanics: Lithe's `docs/plugins.md`.

## Clean-room rule (Spine plugin), read first

Spine code is written strictly from Esoteric Software's public Spine format documentation. **Never consult, copy, or port code from `spine-runtimes`, and never add it as a dependency.** Third-party test assets stay outside the repo; tests read `L2D_SPINE_FIXTURES`, `L2D_SPINE_FIXTURES_41` and `L2D_SPINE_CONVERT_PAIRS` and skip when absent; Unity bundle tests read a folder of bundles from `L2D_UNITY_BUNDLES`.

## Rules

- Plugins import Lithe only through `@lithe/*` (resolves to `./lithe/src`) and get host services (`readRig`, `exportProject`, `dir`, `version`) from `activate(host)`. Never reach into Lithe by relative path.
- Layout per plugin: `plugin.json`, `src/index.ts` (exports `activate(host)`), optional `studio/index.ts` (exports `register(studio)`), `runtime/`, `runtime-src/`, `docs/`, `skills/`.
- `runtime-src/*.ts` are browser runtimes: the build bundles each into `runtime/<name>.js` with Lithe's runtime inlined and the packages in `plugin.json` `runtimeExternal` left as imports; `runtime-src/*.d.ts` are copied beside them.
- `renpy/runtime/game/lithe/` is a pure-Python port of Lithe's runtime (`src/runtime/character.ts` and the `src/core` modules it uses), Python 3.9 syntax, no Ren'Py imports outside `renpy_display.py`. When Lithe's runtime changes, port the change and run `npx vitest run plugins/renpy`: it plays scenarios through both and compares every frame (`tests/parity.py`, `tests/reference.ts`).
- Lithe core must never name these plugins' subjects; keep that wording in this repo.

## Commands

```sh
npm install
npm run link-lithe -- <path to lithe checkout>   # creates ./lithe
npm test
npm run typecheck
npm run build           # dist/<id>/, dist/release/<id>-<version>.tgz, dist/release/catalog.json
npm run install-local   # build and install into ~/.lithe/plugins
```

Release: bump `version` in `plugin.json`, build, upload `dist/release/*` to a GitHub release of this repo (default catalog: `https://github.com/kasualty21/lithe-plugins/releases/latest/download/catalog.json`).

`adult-scenes` ships code only: never commit art, sample characters or renders made for it. Tests use Lithe's own Akane sample. It never carries sexual content involving minors or intimate imagery of real people made without their consent, and never adds features aimed at either.
