// PixiJS plugin: the LitheCharacter container (runtime-src/lithe-pixi.ts, bundled to runtime/lithe-pixi.js
// at build time) and an export laid out for a web project.

import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { exportForEngine, type EngineTarget } from '../../../shared/engine-target';

export const PIXI_TARGET: EngineTarget = {
  engine: 'PixiJS',
  characterDir: (name) => `characters/${name}`,
  runtimeSource: 'runtime',
  runtimeDest: 'lithe',
  binary: true,
  howToLoad: (file) => `In your game: import { LitheCharacter } from './lithe/lithe-pixi.js'; const c = await LitheCharacter.from('${file}'); app.stage.addChild(c); (needs pixi.js v8)`,
};

export function activate(host: PluginHost): LithePlugin {
  return {
    exports: [
      {
        format: 'pixi',
        title: 'PixiJS web project',
        summary: '--out is the web project folder: writes characters/<name>/<name>.l2db + atlas PNGs; --with-runtime also copies lithe/lithe-pixi.js.',
        hasRuntime: true,
        run: (rigPath, outDir, options) => exportForEngine(host, PIXI_TARGET, rigPath, outDir, options),
      },
    ],
  };
}
