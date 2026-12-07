# Adult scenes

A Lithe plugin for adult games and visual novels. It brings a character's scenes to life and
packages them for a game:

- **Scene motion verbs** for motion scripts: `rhythm` (repeated strokes on the hip or chest with a
  tempo ramp), `impact`, `jiggle`, `pant`, `arch`, `slump`, `squirm`, `dazed`, `eyes_roll`,
  `react` (the face at a heat level, held over a loop) and `phase` (build, peak and release the
  strength of everything else). They work everywhere Lithe's
  own verbs do: `animate`, MCP `animate`, prompt-to-motion and the Studio's Animate tab.
- **Intensity tiers**: one scene compiled into several loops (slow, fast, peak) plus one-shot
  clips, each loop a whole number of strokes so it loops cleanly. A game switches tiers live and
  the new loop starts at the same point of the stroke.
- **Reactive detail**: every looping tier gets the small things for its level without being asked:
  breathing locked to the stroke tempo, lowered lids, parted lips, lifted brows, slower blinks,
  a drifting gaze at the top, a slight head sway. Each starts and ends on the same pose.
- **Heat**: one parameter that fades in blush, sweat, steam and tears, each over its own part of
  the range, and warms the skin. It carries across tier switches; the runtime eases it.
- **Censor layers**: a mosaic or black-bar copy of a layer inside an area, on the layer's own mesh
  so it stays on the art in every pose, switched by one parameter. Builds can fix it on or off.
- **Outfit stages**: named looks (dressed, jacket open...), each hiding or showing layers, picked by
  one parameter.
- **Nipple sculpting**: finds the areola painted into a skin layer, rings it with mesh vertices and
  gives it one bone blend, so it stays round instead of smearing when the breast moves; optional
  small spring per nipple. The `nipple-sculpt` agent skill walks through it with review in Studio.
- **Game builds** (`export --format scene | scene-censored | scene-uncensored`) and
  `runtime/scene-player.js`, a small helper that drives Lithe's web player from the build's
  `<name>.scene.json`.

Everything the plugin makes is ordinary Lithe data (layers, clips, parameters), so Studio, the web
player and the other runtimes play it without the plugin. `adult-scenes.json` beside `rig.json`
records what the plugin made, so it can update or remove it.

See [docs/adult-scenes.md](docs/adult-scenes.md) for the commands, file formats and the runtime.

## Limits

Lithe does not judge or filter what you make, and this plugin is for adult work. As with every
Lithe project: it will not carry sexual content involving minors, or intimate imagery of real
people made without their consent, and it will not add features aimed at either. The plugin ships
code only, never art.
