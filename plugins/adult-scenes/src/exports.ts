// Builds for games: the usual Lithe runtime file plus <name>.scene.json (tiers, outfit stages,
// censor switch) for runtime/scene-player.js, with the censor switchable, fixed on or fixed off.

import { rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { PluginExport, PluginExportOptions, PluginExportReport, PluginHost } from '@lithe/plugins/api';
import { bakeCensoredImages, censorVariant } from './censor';
import { readConfig, sceneFile } from './config';

export function exportScene(host: PluginHost, rigPath: string, outDir: string, mode: 'toggle' | 'on' | 'off', options: PluginExportOptions = {}): PluginExportReport {
  const abs = resolve(rigPath);
  const rig = host.readRig(abs);
  const config = readConfig(abs);
  const warnings: string[] = [];
  if (mode !== 'toggle' && !config.censor?.layers.length) warnings.push('this project has no censor layers, so the build is the same either way');
  // Export reads images relative to the rig file, so the variant (and a censored build's baked
  // images) are written in the project folder for the export only.
  const tmp = join(dirname(abs), `.adult-scenes-export-${process.pid}.json`);
  const tmpImages = `.adult-scenes-export-${process.pid}`;
  let file: string;
  let pages: string[];
  try {
    let baked: Record<string, string> = {};
    if (mode === 'on') {
      const b = bakeCensoredImages(rig, config, dirname(abs), tmpImages);
      baked = b.baked;
      warnings.push(...b.warnings);
    }
    const variant = mode === 'toggle' ? rig : censorVariant(rig, config, mode, baked);
    writeFileSync(tmp, JSON.stringify(variant));
    const r = host.exportProject(tmp, outDir, { binary: !options.pretty, pretty: options.pretty, maxAtlasSize: options.maxAtlasSize, atlasScale: options.atlasScale });
    file = r.file;
    pages = r.pages;
  } finally {
    rmSync(tmp, { force: true });
    rmSync(join(dirname(abs), tmpImages), { recursive: true, force: true });
  }
  const scenePath = join(resolve(outDir), `${rig.name}.scene.json`);
  writeFileSync(scenePath, JSON.stringify(sceneFile(config, mode), null, 2) + '\n');
  const label = mode === 'toggle' ? 'censor switchable' : mode === 'on' ? 'censored' : 'uncensored';
  return { files: [file, ...pages, scenePath], warnings, summary: `wrote ${file} (${label}) and ${scenePath}` };
}

export function sceneExports(host: PluginHost): PluginExport[] {
  return [
    {
      format: 'scene', title: 'Scene build (censor switchable)',
      summary: '--out folder: <name>.l2db + atlas + <name>.scene.json; the game switches censor, outfit and intensity tiers live.',
      run: (rigPath, outDir, options) => exportScene(host, rigPath, outDir, 'toggle', options),
    },
    {
      format: 'scene-censored', title: 'Scene build (censored)',
      summary: '--out folder: as "scene", with the cover painted into the art: no switch, and no uncovered pixels in the atlas.',
      run: (rigPath, outDir, options) => exportScene(host, rigPath, outDir, 'on', options),
    },
    {
      format: 'scene-uncensored', title: 'Scene build (uncensored)',
      summary: '--out folder: as "scene", without the censor layers or their art.',
      run: (rigPath, outDir, options) => exportScene(host, rigPath, outDir, 'off', options),
    },
  ];
}
