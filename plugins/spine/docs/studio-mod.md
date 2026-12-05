# Studio parts the Spine plugin adds

These are the Studio features of the `spine` plugin (`lithe plugins install spine`). Core Studio docs: Lithe's `docs/studio.md`.

## New from file: Spine skeletons and Open as a mod


Starts a new project from art that is already in layers: one layered `.psd`, or PNG layers
(with an optional `layers.json` / `layers.csv` listing their order and positions). It also
takes a Lithe export (`.l2db` or `.l2d.json` with its atlas page PNGs) or a Spine skeleton
(`.skel` or `.json` with its `.atlas` and page PNGs); choose or drop all of those files together.
In the desktop app a file picker opens (File > New Project from File does the same); in a
browser you choose files, which are uploaded to the Studio server. You can also drop the files
anywhere on the window. For layered art Studio asks for a project name and two choices: leave
out hidden layers, and import a PSD anyway when it uses masks or blend modes L2D cannot
reproduce. For an export it asks only for the name. For Spine it also asks whether to import
shear and bone inheritance Lithe cannot reproduce approximately, and whether to **Open as a mod**.
A mod keeps the game's files, and the **Mod** tab builds them back with only your edits (see
[Mod](#mod) and [Modding game characters](modding.md)). It

(The text above is the core **New from file…** description as it read when Spine was built in; with the plugin installed the file picker also accepts a Spine skeleton and asks the two extra questions.)

## Layer Inspector: New attachment in slot

- **New attachment in slot…** (mod projects, on a layer from the game): pick a PNG, then give the attachment a name. Studio adds a layer `<slot>~<name>` above this one, on the same bones, centred on it and scaled like its art, hidden unless you tick **Show it in the setup pose**. The game can switch the slot to it by that name, for example a new mouth for an expression. Show it in a clip with a visibility key.

## Mod tab

This tab appears only in a **mod project**: one opened from a game's Spine skeleton with **Open as a mod** (New from file…) or with `lithe mod open`. The project keeps the game's original files in `mod/`, and the tab writes them back with only your edits. [Modding game characters](modding.md) explains what each edit becomes.

- The heading names the game's skeleton file and its Spine version and format.
- **Changes (N)**: one line per change that **Build** would write: repainted or new images, new attachments, skins, bones and the clips you edited. It reads the **saved** project, so save first (Ctrl+S). It updates after each save and reload, or when you click **Refresh**. "No changes yet" means Build would write exact copies of the originals.
- **Warnings**: things a Spine file cannot express, for example a skin that hides a layer. Each one is something the game will not show as Studio does.
- A red message means the rig has an error that stops the build. Fix it (Check Rig helps) and save.
- **Build**: writes the skeleton, atlas and page PNGs, under the game's own file names, into the folder in the box. Leave the box empty for the project's `mod/out` folder. **Browse…** (desktop app) picks a folder. Another device on your network can only build into `mod/out`. Files with the same names in that folder are replaced. The built files are listed below the button.

Replace the game's files with the built ones to try the mod. Studio's preview does not run Spine physics, so check the result in the game.

## Export dialog

| Field | What it does |
|---|---|
| **Bake FPS** | Shown for Spine only. Frames per second used when Studio converts animation to Spine keys (1 to 120, default 30). |

| Format | Result |
|---|---|
| **Spine 4.2 (.json + .atlas + .png)** | Files for the Spine animation tool, version 4.2. Animation is baked at the Bake FPS. The summary reports any warnings. |
