// A PluginHost for tests: Lithe's own services, the way Lithe hands them to a loaded plugin.

import { join } from 'node:path';
import { exportProject } from '@lithe/cli/export';
import { readRig } from '@lithe/cli/project';
import { PLUGIN_API_VERSION, type PluginHost } from '@lithe/plugins/api';
import { compileMotionScript } from '@lithe/core/motion/compile';
import { pluginApplyOps, pluginWriteRig } from '@lithe/plugins/registry';
import { pluginRenderFrames } from '@lithe/plugins/render';

export const ROOT = join(import.meta.dirname, '..');
/** A sample character from the Lithe checkout. */
export const AKANE = join(ROOT, 'lithe', 'public', 'projects', 'akane', 'rig.json');

export function testHost(pluginId: string): PluginHost {
  return {
    apiVersion: PLUGIN_API_VERSION,
    version: 'test',
    dir: join(ROOT, 'plugins', pluginId),
    readRig,
    exportProject: (rigPath, outDir, options) => {
      const r = exportProject(rigPath, outDir, options);
      return { file: r.file, pages: r.pages };
    },
    applyOps: (rigPath, ops, options) => pluginApplyOps(rigPath, ops, options),
    writeRig: (rigPath, rig) => pluginWriteRig(rigPath, rig),
    compileMotion: (rig, script) => compileMotionScript(rig, script),
    renderFrames: (rigPath, options) => pluginRenderFrames(rigPath, options),
  };
}
