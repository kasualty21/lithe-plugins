# PixiJS runtime plugin

Play Lithe characters in [PixiJS](https://pixijs.com) v8 games with `LitheCharacter`, a Pixi `Container`.

```sh
lithe plugins install pixi
lithe export <rig.json> --format pixi --out path/to/game [--with-runtime]
```

This writes `characters/<name>/<name>.l2db` and its atlas pages into the game's folder. `--with-runtime` also copies `lithe/lithe-pixi.js` and its types (`lithe-pixi.d.ts`). In MCP, call `export_rig` with `format: "pixi"` (`withRuntime: true` copies the runtime).

```js
import { Application } from 'pixi.js';
import { LitheCharacter } from './lithe/lithe-pixi.js';

const app = new Application();
await app.init({ resizeTo: window });
document.body.appendChild(app.canvas);

const hero = await LitheCharacter.from('characters/hero/hero.l2db', { taps: true });
hero.scale.set(0.5);
app.stage.addChild(hero);
hero.play('idle');
hero.setLayer('face', 'smile', { fade: 0.2 });
hero.setParam('eye_x', 0.6);
hero.onEvent = (e) => console.log(e.name);
```

`lithe-pixi.js` imports `pixi.js` by name, so a bundler (Vite, webpack, esbuild) or an import map has to supply it. Everything else (Lithe's runtime) is inside the file.

## What it does

The posing is Lithe's own `L2DCharacter`, the same code as Lithe's web player, so clips, crossfades, expression layers, parameters, skins, physics, wind, events and tap reactions behave as they do there. `LitheCharacter` draws each layer as a Pixi `Mesh`, with tint, alpha, the four blend modes and clipping masks (inverted ones too).

- The container's local space is the character's rig space: pixels, (0, 0) at the canvas's top-left, `rigWidth` x `rigHeight`. Position, scale and rotate it like any other display object.
- It advances on Pixi's shared ticker. Pass `autoUpdate: false` and call `update(dt)` (seconds) to drive it yourself. `speed` scales playback.
- `taps: true` makes it interactive: a click or tap on a hit box plays that box's tap reaction (`onTap` fires).
- `character` is the whole `L2DCharacter` API (`getPoint`, `hitTest`, `skins`, `time`, ...). The common calls are on `LitheCharacter` too.
- Atlas pages are mipmapped by default (`mipmaps: false` turns it off).
- Event sounds are not played. Use `onEvent` (each event carries `audio`, `volume` and `balance`) and your own audio library.

## Checked

A test draws Lithe's Akane sample with this plugin and with Lithe's WebGL player in headless Chromium, across clips, a parameter and an expression layer. The two match apart from edge antialiasing: 0.1-0.2% of drawn pixels differ by more than 32 levels, and at most 0.05% in the face, where the clipped eyes are.
