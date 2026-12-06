// Ren'Py plugin: the LitheCharacter displayable (runtime/game: a pure-Python port of Lithe's runtime
// plus lithe_character.rpy) and an export laid out for a Ren'Py project.

import { basename, dirname, resolve } from 'node:path';
import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { exportForEngine, type EngineTarget } from '../../../shared/engine-target';

export const RENPY_TARGET: EngineTarget = {
  engine: "Ren'Py",
  characterDir: (name) => `game/characters/${name}`,
  runtimeSource: 'runtime/game',
  runtimeDest: 'game',
  binary: true,
  howToLoad: (file) => {
    const inGame = file.replace(/^game\//, '');
    const tag = inGame.split('/').pop()!.replace(/\.l2db$/, '');
    return `In your script: image ${tag} = LitheCharacter("${inGame}"), then show ${tag} (or show ${tag} <clip> <expression>). Needs Ren'Py 8.1+.`;
  },
};

/** The Ren'Py project folder: the one given, or its parent when the game/ folder itself was given. */
export function renpyProject(outDir: string): string {
  const dir = resolve(outDir);
  return basename(dir) === 'game' ? dirname(dir) : dir;
}

export function activate(host: PluginHost): LithePlugin {
  return {
    exports: [
      {
        format: 'renpy',
        title: "Ren'Py project",
        summary: "--out is the Ren'Py project folder (or its game/): writes game/characters/<name>/<name>.l2db + atlas PNGs; --with-runtime also copies game/lithe/ and game/lithe_character.rpy.",
        hasRuntime: true,
        run: (rigPath, outDir, options) => exportForEngine(host, RENPY_TARGET, rigPath, renpyProject(outDir), options),
      },
    ],
  };
}
