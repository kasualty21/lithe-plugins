// Browser runtimes written in TypeScript (plugins/<id>/runtime-src/*.ts) are bundled into the plugin's
// runtime/ folder at build time, with Lithe's runtime code inlined and the engine's own package left
// as an import (each plugin lists those in plugin.json "runtimeExternal").

import { copyFileSync, existsSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { build } from 'esbuild';

export async function bundleRuntimeSources(pluginSrc: string, outRuntimeDir: string, litheSrc: string, external: string[] = []): Promise<string[]> {
  const dir = join(pluginSrc, 'runtime-src');
  if (!existsSync(dir)) return [];
  const entries = readdirSync(dir).filter((n) => n.endsWith('.ts') && !n.endsWith('.d.ts') && !n.endsWith('.test.ts'));
  const written: string[] = [];
  for (const name of entries) {
    const outfile = join(outRuntimeDir, name.replace(/\.ts$/, '.js'));
    await build({
      entryPoints: [join(dir, name)],
      outfile,
      bundle: true,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      external,
      alias: { '@lithe': litheSrc },
      legalComments: 'none',
      logLevel: 'warning',
    });
    written.push(outfile);
  }
  // Hand-written type declarations ship next to the bundles.
  for (const name of readdirSync(dir).filter((n) => n.endsWith('.d.ts'))) {
    mkdirSync(outRuntimeDir, { recursive: true });
    copyFileSync(join(dir, name), join(outRuntimeDir, name));
    written.push(join(outRuntimeDir, name));
  }
  return written;
}
