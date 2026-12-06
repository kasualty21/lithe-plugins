# Cast

A Lithe plugin for scenes with more than one character: a conversation, a pair walking together, one character's hand on another's shoulder.

- **Compose**: build one scene project from several characters' projects. Each character keeps all it had (bones, layers, clips, parameters, physics, constraints). Its names move into a namespace, `<who>.<name>`, and its files move to `<who>/`. It gets its own root bone `<who>` for moving it as a whole.
- **Scene clips**: Lithe plays one clip at a time, so to move every character at once their clips are merged into one scene clip. A looping part can start later in its cycle, so two idles don't breathe in step. A short loop repeats to fill a longer one. Compose already makes `idle` and `blink` scene clips when every character has them.
- **Paired motion scripts**: a motion script where each beat names its character. Every character's beats compile against that character alone, using all its verbs, including other plugins' verbs. The results are merged into one scene clip.
- **Contact**: holds one character's hand on another character's bone, using IK on the arm, so the hand stays on while the other character moves. It warns when the arm can't reach, at setup or anywhere in a clip.

Everything it makes is ordinary Lithe data, so Studio, the web player and the other runtimes play a scene without the plugin. `cast.json` beside the scene's `rig.json` records the cast, the scene clips and the contacts.

Full guide: [`docs/cast.md`](docs/cast.md).

```powershell
lithe plugins install cast
lithe cast compose duo.json --out projects/duo
lithe cast clip projects/duo/rig.json --spec chat.json
lithe cast contact add projects/duo/rig.json --spec hand.json
```
