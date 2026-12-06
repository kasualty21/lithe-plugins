# Cast: several characters in one scene

`cast` composes characters into one scene project, then moves them together. CLI: `lithe cast <sub>`. MCP: the tool `cast`, with `action`.

## Compose

```json
{
  "name": "duo",
  "cast": [
    { "who": "a", "rig": "projects/akane/rig.json", "x": 0,   "y": 40 },
    { "who": "b", "rig": "projects/ren/rig.json",   "x": 640, "y": 0 }
  ],
  "raise": [ { "layer": "a.forearm_r", "above": "b.topwear" } ]
}
```

```powershell
lithe cast compose duo.json --out projects/duo
```

- **Order and ids**: `cast` lists the characters back to front. Each `who` (1 to 16 letters and digits, starting with a letter) becomes the prefix of all that character's names: `a.head`, `a.idle`, `a.eye_open_l`. Clips, parameters, skins, physics, constraints and events are prefixed too.
- **Placement**: `x` and `y` put the top-left of the character's canvas in the scene. Lithe skins relative to the setup pose, so moving a parent bone would not move the art. The offset is therefore baked into the layers, meshes, warp cages and the new root bone `<who>`. Placement is a move only: no scale or flip.
- **Moving a character in a clip**: key its root bone `<who>`. The whole character follows, art and all.
- **Layer order**: `raise` draws one layer above another, for example the back character's arm in front of the front character's body.
- **Files**: copied to `<who>/` in the scene. The source projects are not changed.
- **Shared clips**: when every character has `idle` (or `blink`), the scene gets one that plays them all, each one after the first a step later in its loop.
- **Rebuilding**: compose works one way. To change the cast or the placement, compose again with `--replace`. That rebuilds the scene from the sources and loses edits made in the scene.
- **Not carried over**: a plugin's own files beside a source rig, such as `adult-scenes.json`. Set those features up again on the scene. A source that is itself a cast scene is refused.
- **Skins**: these are exclusive across the whole rig. Wearing one character's skin shows the other characters' own layers.

## Scene clips

```json
{ "name": "chat", "parts": [ { "who": "a", "clip": "talk" }, { "who": "b", "clip": "idle", "offset": 0.8 } ] }
```

```powershell
lithe cast clip projects/duo/rig.json --spec chat.json
```

- **Parts**: one part per character. A character without a part holds its setup pose.
- **`offset`**: starts a looping part that many seconds into its cycle. The seam moves, and eased segments are split exactly, so the shifted loop plays exactly as the original did.
- **Length**: the scene clip lasts as long as the longest part, or `duration` if you give one.
- **Shorter loops**: a shorter loop repeats when a whole number of repeats fits. Otherwise it holds its last pose, and you get a note.
- **`loop`**: defaults to true when every part loops.
- **Clip masks**: a masked part keeps only the tracks its mask lets through. When every part is masked (as `blink` clips are), the scene clip is masked to all of them, so as an overlay it leaves the rest of each character alone.
- **Re-running**: running it again with the same name replaces a scene clip this plugin made. It refuses to replace one it did not make.

## Paired motion scripts

```json
{ "name": "greet", "duration": 3, "beats": [
  { "who": "a", "t": 0,   "do": "wave", "side": "r" },
  { "who": "b", "t": 0.4, "do": "nod" }
] }
```

```powershell
lithe cast animate projects/duo/rig.json --script greet.json
```

- **Beats**: each beat is an ordinary motion-script beat plus `who`. To list a character's parts and verbs, run `lithe animate <source rig> --describe`.
- **How it compiles**: every character's beats compile against that character on its own, under its own names. That is why verbs and part names work exactly as they do on the character alone.
- **Other plugins' verbs**: they work too. Lithe lends its compiler to the plugin (`host.compileMotion`).
- **Length**: everyone shares one length, the script's `duration`, or else the longest a character needs.
- **What a script may make**: only motion. A script that would add bones or layers is refused.

## Contact

```json
{ "who": "a", "side": "r", "on": "b.chest", "at": [880, 620], "check": "idle" }
```

```powershell
lithe cast contact add projects/duo/rig.json --spec hand.json
lithe cast contact remove projects/duo/rig.json --name a_r_on_b_chest
```

- **How it works**: a target bone, `<owner>.contact_<name>`, rides on the bone named by `on`. An IK constraint on `who`'s arm, `<who>.contact_<name>`, reaches for it.
- **`at`**: places the target, in scene pixels. Without `at`, the hand stays where it hangs at setup. A hanging arm is straight, so that leaves no slack, and when the other character sways the hand falls short. Aim inside the arm's reach.
- **Reach check**: always at setup. With `check`, also through that scene clip. Warnings give the time and how far the arm gets.
- **Always on**: the IK holds the hand in every clip, the character's own clips included (`a.action` too). Remove the contact to free the arm.
- **Physics**: a bone that physics moves is refused, because the hand would shake with it. Hold its parent instead.
- **Arm bones**: found by name, `upper_arm_r` / `upperarm_r` / `arm_r`, `forearm_r` / `lower_arm_r`, `hand_r` / `wrist_r` (or `_l`).

## Status

```powershell
lithe cast status projects/duo/rig.json
```

It lists the cast and where each character was placed, the scene clips and what each is made of, and the contacts.

## Limits

- **Placement**: translation only.
- **Playback**: the player plays one base clip, so characters move together only through scene clips.
- **Parameters**: they stay per character (`a.eye_open_l`). Set each character's own.
- **Backups**: compose writes a new rig with no backup. Later edits (clips, contacts) are backed up like any other edit.
