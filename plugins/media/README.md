# Media

A Lithe plugin that turns clips into files people can watch and games can load without a Lithe
runtime.

- **`video`**: a clip as `.mp4` or `.webm` (through ffmpeg, with the clip's event sounds mixed in),
  or as `.gif` or `.apng` (written by the plugin, no ffmpeg needed).
- **`sprites`**: each clip as a sprite sheet (PNG + JSON in TexturePacker's "JSON hash" layout, which
  Phaser, PixiJS and most 2D engines read) or as a numbered PNG sequence.
- **`export --format sprites`**: every clip as a sheet, from the command line or Studio's export dialog.
- **MCP `render_media`**: both, for agents.

Frames come from Lithe's own renderer (`host.renderFrames`), so they match `lithe render`
exactly, physics included. The plugin needs a Lithe whose plugin host has `renderFrames`.

```powershell
lithe plugins install media
lithe video projects/akane/rig.json --anim idle --out idle.mp4
lithe video projects/akane/rig.json --anim idle --scale 0.5 --bg transparent --out idle.apng
lithe sprites projects/akane/rig.json --scale 0.4 --fps 12 --out sprites/
```

## Choosing a format

| Format | Needs | Colours | Background | Notes |
|---|---|---|---|---|
| `.mp4` | ffmpeg | full | opaque | H.264; odd sizes are padded to even. Smallest, plays everywhere. |
| `.webm` | ffmpeg | full | opaque or see-through | VP9 with alpha. |
| `.gif` | nothing | 256 for the whole clip | opaque or on/off | One palette for every frame, so colours do not flicker. Dithered unless `--no-dither`. Delays are whole hundredths of a second: keep `--fps` at 50 or less. |
| `.apng` | nothing | full | soft alpha | Lossless, so larger; each frame stores only what changed. |

The background is `#1e1f22` unless `--bg` says otherwise (`--bg transparent` or `#rrggbb`). A
transparent GIF turns soft edges hard; use `--bg <colour>` or `.apng` for smooth edges.

## `video`

```
lithe video <rig.json> --out <clip.mp4|.webm|.gif|.apng> [--anim <name>] [--fps <n>] [--loops <n>]
            [--crop <x,y,w,h>] [--scale <s>] [--bg <#rrggbb|transparent>] [--skin <name>]
            [--layer <spec>] [--param <name=value>] [--no-physics]
            [--no-audio] [--no-dither] [--colors <2..256>] [--play-once]
```

`--loops` repeats the clip in the file; a looping clip runs on through the repeats, physics
included. `--play-once` makes a GIF or APNG stop at its last frame instead of repeating forever.

## `sprites`

```
lithe sprites <rig.json> --out <folder> [--anim <name> | --all-anims] [--fps <n>] [--sequence]
              [--no-trim] [--padding <px>] [--max-size <px>] [--cols <n>]
              [--crop <x,y,w,h>] [--scale <s>] [--bg <#rrggbb|transparent>] [--skin <name>]
```

Without `--anim`, every clip except those that only drive a parameter. Defaults: 12 fps,
transparent background, 2 px padding, pages up to 4096 px.

Each frame is cut to the same box: the area any frame of the clip draws in. All cells are the same
size, so the sheet also works as a plain grid (Godot's `SpriteFrames`, GameMaker strips). In the
JSON:

- `frames.<clip>_0000.frame` is the cell on the sheet, and `spriteSourceSize` is where it sits in the
  full render (`sourceSize`), so a character placed by its full render size stays put;
- `frames.*.duration` is in milliseconds, spread so the clip keeps its length;
- `animations.<clip>` lists the clip's frames in order (PixiJS `AnimatedSprite`);
- `meta.fps` and `meta.loop` are the clip's.

A clip too big for one page is split across `<name>.png`, `<name>-2.png` ..., each with its own JSON,
which lists the others in `meta.related_multi_packs`. Lower `--scale` or `--fps` to keep a clip on
one page if your engine does not read that.
