// Unity plugin: the Unity 6 (URP) runtime package (runtime/com.lithe.runtime) and an export laid out for a Unity project.

import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { exportForEngine, type EngineTarget } from '../../../shared/engine-target';

const target: EngineTarget = {
  engine: 'Unity',
  characterDir: (name) => `Assets/StreamingAssets/Lithe/${name}`,
  runtimeSource: 'runtime/com.lithe.runtime',
  runtimeDest: 'Packages/com.lithe.runtime',
  howToLoad: (file) => `Add a LitheCharacter component and set its data path to ${file.replace(/^Assets\/StreamingAssets\//, '')} (relative to StreamingAssets)`,
  limits: [
    'Unity matches the renders Lithe makes itself only in a Gamma colour-space project. In a Linear project (what new Unity 6 URP projects use) soft edges and additive / multiply / screen layers blend differently; see Packages/com.lithe.runtime/README.md',
  ],
};

export function activate(host: PluginHost): LithePlugin {
  return {
    exports: [
      {
        format: 'unity',
        title: 'Unity 6 (URP) project',
        summary: '--out is the Unity project folder: writes Assets/StreamingAssets/Lithe/<name>/<name>.l2d.json + atlas PNGs; --with-runtime also copies Packages/com.lithe.runtime.',
        hasRuntime: true,
        run: (rigPath, outDir, options) => exportForEngine(host, target, rigPath, outDir, options),
      },
    ],
  };
}
