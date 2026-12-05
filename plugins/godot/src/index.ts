// Godot plugin: the Godot 4 runtime addon (runtime/addons/l2d) and an export laid out for a Godot project.

import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { exportForEngine, type EngineTarget } from '../../../shared/engine-target';

const target: EngineTarget = {
  engine: 'Godot',
  characterDir: (name) => `characters/${name}`,
  runtimeSource: 'runtime/addons/l2d',
  runtimeDest: 'addons/l2d',
  howToLoad: (file) => `Enable the L2D Runtime plugin, add an L2DCharacter node and set data_path to res://${file}`,
};

export function activate(host: PluginHost): LithePlugin {
  return {
    exports: [
      {
        format: 'godot',
        title: 'Godot 4 project',
        summary: '--out is the Godot project folder: writes characters/<name>/<name>.l2d.json + atlas PNGs; --with-runtime also copies addons/l2d.',
        hasRuntime: true,
        run: (rigPath, outDir, options) => exportForEngine(host, target, rigPath, outDir, options),
      },
    ],
  };
}
