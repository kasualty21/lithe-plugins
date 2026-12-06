// Build every plugin into dist/<id>/ (plugin.json, index.cjs, studio.js, files), pack each into
// dist/release/<id>-<version>.tgz and write dist/release/catalog.json (what Lithe's Plugins browser
// and `lithe plugins available` read). Upload the contents of dist/release to a GitHub release.
//
//   npm run build                 build and pack
//   npm run build -- --install    also install the built plugins into this computer's Lithe
//   npm run build -- spine        only some plugins

import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { build, type Plugin } from 'esbuild';
import { writeTgz, type ArchiveFile } from '../lithe/src/plugins/archive';
import { installArchive } from '../lithe/src/plugins/install';
import type { PluginManifest } from '../lithe/src/plugins/api';
import { bundleRuntimeSources } from '../shared/runtime-build';

const root = resolve(import.meta.dirname, '..');
const lithe = join(root, 'lithe');
if (!existsSync(join(lithe, 'src/plugins/api.ts'))) {
  console.error('No Lithe checkout at ./lithe; run "npm run link-lithe" first');
  process.exit(1);
}

const args = process.argv.slice(2);
const install = args.includes('--install');
const only = args.filter((a) => !a.startsWith('--'));
const ids = readdirSync(join(root, 'plugins')).filter((id) => existsSync(join(root, 'plugins', id, 'plugin.json')) && (!only.length || only.includes(id)));

/** Lithe's Node code loads pngjs with createRequire(import.meta.url); in a bundle it must be a plain require so it is bundled too. */
const bundlePngjs: Plugin = {
  name: 'bundle-pngjs',
  setup(b) {
    b.onLoad({ filter: /\.ts$/ }, (args) => {
      const source = readFileSync(args.path, 'utf8');
      if (!source.includes("createRequire(import.meta.url)('pngjs')")) return undefined;
      return { contents: source.replaceAll("createRequire(import.meta.url)('pngjs')", "require('pngjs')"), loader: 'ts' };
    });
  },
};

function filesUnder(dir: string): string[] {
  return readdirSync(dir).flatMap((n) => {
    const f = join(dir, n);
    return statSync(f).isDirectory() ? filesUnder(f) : [f];
  });
}

const release = join(root, 'dist', 'release');
rmSync(release, { recursive: true, force: true });
mkdirSync(release, { recursive: true });
const catalog: { catalog: 1; plugins: unknown[] } = { catalog: 1, plugins: [] };

for (const id of ids) {
  const src = join(root, 'plugins', id);
  const manifest = JSON.parse(readFileSync(join(src, 'plugin.json'), 'utf8')) as PluginManifest;
  const out = join(root, 'dist', id);
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });

  await build({
    entryPoints: [join(src, 'src', 'index.ts')],
    outfile: join(out, manifest.main ?? 'index.cjs'),
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    alias: { '@lithe': join(lithe, 'src') },
    plugins: [bundlePngjs],
    define: { 'import.meta.url': '__litheImportMetaUrl' },
    banner: { js: 'const __litheImportMetaUrl = require("node:url").pathToFileURL(__filename).href;' },
    legalComments: 'none',
    logLevel: 'warning',
  });
  if (manifest.studio) {
    await build({
      entryPoints: [join(src, 'studio', 'index.ts')],
      outfile: join(out, manifest.studio),
      bundle: true,
      platform: 'browser',
      format: 'esm',
      target: 'es2022',
      alias: { '@lithe': join(lithe, 'src') },
      legalComments: 'none',
      logLevel: 'warning',
    });
  }
  writeFileSync(join(out, 'plugin.json'), JSON.stringify(manifest, null, 2) + '\n');
  // Files that travel with the plugin: docs, agent skills, engine runtimes (without their dev tools).
  for (const folder of ['docs', 'skills']) if (existsSync(join(src, folder))) cpSync(join(src, folder), join(out, folder), { recursive: true });
  if (existsSync(join(src, 'runtime'))) {
    for (const name of readdirSync(join(src, 'runtime'))) {
      if (['tools', 'demo', '.gitignore'].includes(name)) continue;
      cpSync(join(src, 'runtime', name), join(out, 'runtime', name), {
        recursive: true,
        filter: (f) => !/[\\/](bin|obj|\.vs|__pycache__)([\\/]|$)/.test(relative(src, f)),
      });
    }
  }
  await bundleRuntimeSources(src, join(out, 'runtime'), join(lithe, 'src'), (manifest as { runtimeExternal?: string[] }).runtimeExternal ?? []);
  if (existsSync(join(src, 'README.md'))) cpSync(join(src, 'README.md'), join(out, 'README.md'));

  const files: ArchiveFile[] = filesUnder(out).map((f) => ({ path: relative(out, f).replace(/\\/g, '/'), data: new Uint8Array(readFileSync(f)) }));
  const tgz = writeTgz(files);
  const archive = `${id}-${manifest.version}.tgz`;
  writeFileSync(join(release, archive), tgz);
  const sha256 = createHash('sha256').update(tgz).digest('hex');
  catalog.plugins.push({
    id, title: manifest.title, version: manifest.version, api: manifest.api, kind: manifest.kind, description: manifest.description,
    archive, sha256, size: tgz.length,
  });
  console.log(`${id} ${manifest.version}: ${files.length} files, ${(tgz.length / 1024).toFixed(0)} KB -> dist/release/${archive}`);
  if (install) {
    const r = installArchive(tgz, { sha256, size: tgz.length, id });
    console.log(`  installed in ${r.dir}`);
  }
}

writeFileSync(join(release, 'catalog.json'), JSON.stringify(catalog, null, 2) + '\n');
console.log(`dist/release/catalog.json: ${catalog.plugins.length} plugin(s)`);
