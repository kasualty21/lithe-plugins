// Shared by engine-runtime plugins (Godot, Unity): write a character where that engine's project
// expects it and, when asked, copy the runtime itself (addon / package) into the project. The runtime
// files ship inside the plugin's folder (host.dir), so this works from the desktop app too.

import { cpSync, existsSync, readdirSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { PluginExportOptions, PluginExportReport, PluginHost } from '@lithe/plugins/api';

export interface EngineTarget {
  /** Engine name for messages: "Godot". */
  engine: string;
  /** Folder for one character's files, relative to the engine project. */
  characterDir(name: string): string;
  /** The runtime's files, relative to the plugin's folder. */
  runtimeSource: string;
  /** Where the runtime goes, relative to the engine project. */
  runtimeDest: string;
  /** How to load the character in the engine, given its path relative to the project. */
  howToLoad(characterFile: string): string;
  /** Things this runtime does not do yet, reported as warnings on every export. */
  limits?: string[];
  /** Write the binary .l2db (web runtimes) instead of .l2d.json. */
  binary?: boolean;
}

const slash = (p: string) => p.split('\\').join('/');

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    return statSync(f).isDirectory() ? filesUnder(f) : [slash(f)];
  });
}

export function exportForEngine(host: PluginHost, target: EngineTarget, rigPath: string, outDir: string, options: PluginExportOptions): PluginExportReport {
  const project = resolve(outDir);
  const name = host.readRig(rigPath).name.replace(/[^a-zA-Z0-9._-]+/g, '_').replace(/^[._-]+|[._-]+$/g, '') || 'character';
  const rel = slash(target.characterDir(name));
  // Engine runtimes read the JSON form; web runtimes read the smaller binary .l2db.
  const result = host.exportProject(rigPath, join(project, rel), {
    binary: target.binary ?? false,
    pretty: options.pretty,
    maxAtlasSize: options.maxAtlasSize,
    atlasScale: options.atlasScale,
  });
  const files = [slash(result.file), ...result.pages.map(slash)];
  const warnings = [...(target.limits ?? [])];
  let runtime = '';
  if (options.withRuntime) {
    const source = join(host.dir, target.runtimeSource);
    if (!existsSync(source)) throw new Error(`The ${target.engine} runtime files are missing from the plugin (${slash(source)}); reinstall the plugin`);
    const dest = join(project, target.runtimeDest);
    cpSync(source, dest, { recursive: true });
    files.push(...filesUnder(dest));
    runtime = `, and the ${target.engine} runtime to ${slash(target.runtimeDest)}`;
  }
  const characterFile = `${rel}/${slash(result.file).split('/').pop()}`;
  return {
    files,
    warnings,
    characterFile,
    summary: `Exported ${name} for ${target.engine} to ${characterFile} (${result.pages.length} atlas page(s))${runtime}. ${target.howToLoad(characterFile)}`,
  };
}
