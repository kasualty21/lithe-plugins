// Spine plugin: Spine 4.2 JSON export, Spine 4.1 / 4.2 JSON and 4.0-4.1 .skel import, 4.1 <-> 4.2
// conversion, and game mods. Written from the public Spine format documentation only (see AGENTS.md,
// clean-room rule).

import { closeSync, openSync, readSync } from 'node:fs';
import { dirname, extname, isAbsolute, join, resolve } from 'node:path';
import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { exportSpineProject } from './spine-export';
import { importSpineProject } from './spine-import';
import { convertSpinePaths } from './spine-convert';
import { buildMod, openMod, readModManifest } from './spine-mod';
import { isUnityBundle } from './unity-bundle';

/** Does the file start like a Unity asset bundle? */
function isBundleFile(path: string): boolean {
  const fd = openSync(path, 'r');
  try {
    const head = new Uint8Array(16);
    return isUnityBundle(head.subarray(0, readSync(fd, head, 0, 16, 0)));
  } finally { closeSync(fd); }
}

const num = (v: unknown, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n)) throw new Error(`--${name} must be a number, got "${String(v)}"`);
  return n;
};
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

function summaryLine(command: string, r: { bones: number; slots: number; skins: number; animations: number; files: string[]; warnings: string[] }): string {
  return [
    `${command}: ${r.bones} bones, ${r.slots} slots, ${r.skins} skins, ${r.animations} animations`,
    ...r.files.map((f) => `  wrote ${f}`),
    ...r.warnings.map((w) => `  warning: ${w}`),
  ].join('\n');
}

export function activate(_host: PluginHost): LithePlugin {
  return plugin;
}

const plugin: LithePlugin = {
  commands: [
    {
      name: 'spine-export',
      summary: 'Write Spine 4.2 files (<out>/<name>.json, .atlas, .png); baked by default (--no-bake for keys).',
      help: `l2d spine-export - export rig and animations to Spine 4.2 (.json, .atlas, .png)

Usage:
  l2d spine-export <rig.json> --out <folder> [--no-bake] [--fps <n>] [--pretty]
                   [--layer <spec> ...] [--param <k=v> ...] [--json]`,
      flags: { 'no-bake': 'boolean' },
      run({ args, values, expression }) {
        const rigPath = args[0] ?? fail('spine-export needs a rig.json path');
        const out = str(values.out) ?? fail('spine-export needs --out <folder>');
        const report = exportSpineProject(rigPath, out, {
          bake: !values['no-bake'],
          fps: num(values.fps, 'fps'),
          pretty: values.pretty === true,
          ...(expression(rigPath) ? { expression: expression(rigPath) } : {}),
        });
        return { report, text: summaryLine('spine-export', report) };
      },
    },
    {
      name: 'spine-convert',
      summary: 'Convert Spine skeletons between 4.1 and 4.2 (files or whole folders; --out <folder> or --in-place).',
      help: `l2d spine-convert - convert Spine skeletons to another Spine version, keeping everything in them

Usage:
  l2d spine-convert <file|folder ...> --out <folder> [--to 4.2|4.1|4.x.y] [--pretty] [--json]
  l2d spine-convert <file|folder ...> --in-place [--no-backup] [--to 4.2|4.1|4.x.y] [--json]

  4.1 JSON -> 4.2 JSON (default --to 4.2, written as 4.2.43) changes only the version and each bone's
  "transform" key to "inherit"; the rest of the file stays byte for byte, so game mods made for 4.1
  load in 4.2 games. --to 4.1 (4.1.24) undoes it and refuses files that use physics or keyed inheritance.
  Binary 4.0 / 4.1 .skel files are written as <name>.json (needs --out).
  Folders are searched for skeletons recursively. --out mirrors the folder, copying atlases and pages;
  --in-place rewrites the files, copying each original to <folder>_backup_<date>_<time> first.`,
      flags: { to: 'string', 'in-place': 'boolean', 'no-backup': 'boolean' },
      run({ args, values }) {
        if (!args.length) fail('spine-convert needs a Spine .json / .skel file or a folder');
        const report = convertSpinePaths(args, {
          to: str(values.to),
          out: str(values.out),
          inPlace: values['in-place'] === true,
          backup: values['no-backup'] !== true,
          pretty: values.pretty === true,
        });
        const lines = [
          `spine-convert -> ${report.to}: ${report.converted} converted, ${report.unchanged} unchanged, ${report.skipped} skipped, ${report.failed} failed` +
            (report.copied ? `, ${report.copied} other file(s) copied` : ''),
          ...(report.backup ? [`  originals backed up to ${report.backup}`] : []),
          ...report.files.filter((f) => f.status !== 'converted').map((f) => `  ${f.status}: ${f.input}${f.reason ? ` (${f.reason})` : ''}`),
        ];
        return { report, text: lines.join('\n') };
      },
    },
    {
      name: 'mod',
      summary: 'Mod a game\'s Spine character: open it as a project, edit, then build the game\'s own files back with only your edits.',
      help: `l2d mod - edit an existing Spine character and write it back as the game's own files

Usage:
  l2d mod open <file.skel|file.json|unity bundle> --out <folder> [--atlas <file.atlas>] [--lenient] [--json]
  l2d mod status <folder> [--json]
  l2d mod build <folder> --out <folder> [--json]

  open    imports the skeleton as a Lithe project and keeps the untouched originals in <folder>/mod/base.
          Edit the project with any Lithe tool: paint or replace layer images, add layers, skins and bones,
          edit or add animations.
  status  lists what build would change (nothing is written).
  build   writes the original skeleton, atlas and pages with only the edits applied, under their own
          names and in their own format, ready to drop into the game's files:
            - edited images go back into their atlas page at the same place (art that outgrew its
              trimmed area, or changed size, moves to an added page under the same region name);
            - a new layer named <slot>~<name> becomes attachment <name> of that slot; other new layers
              become new slots; edited meshes are rebuilt under their original names;
            - skins with image overrides become linked meshes in a Spine skin;
            - only added or changed animations are rewritten; the others stay exactly as they were.
          With no edits the output is a byte-for-byte copy of the originals.

  A Unity asset bundle (how Unity games such as NIKKE and their mod managers ship a character) opens
  the same way; build then writes a copy of the bundle under its own name with the edited skeleton,
  atlas and pages replaced. Edited images must keep their original size (a bundle takes no new pages).`,
      flags: { atlas: 'string' },
      run({ args, values }) {
        const [sub, target] = args;
        if (sub === 'open') {
          const file = target ?? fail('mod open needs a Spine .skel or .json path');
          const out = str(values.out) ?? fail('mod open needs --out <folder>');
          const report = openMod(file, out, { atlas: str(values.atlas), lenient: values.lenient === true });
          return {
            report,
            text: [
              summaryLine('mod open', report),
              `  project: ${report.rigPath}`,
              '  next: edit the project, run "l2d mod status <folder>", then "l2d mod build <folder> --out <game files folder>"',
            ].join('\n'),
          };
        }
        if (sub === 'status' || sub === 'build') {
          const dir = target ?? fail(`mod ${sub} needs the mod project folder`);
          const out = sub === 'build' ? str(values.out) ?? fail('mod build needs --out <folder>') : undefined;
          const report = buildMod(dir, out, { dryRun: sub === 'status' });
          const lines = [
            report.unchanged ? `mod ${sub}: no edits; the build is a byte-for-byte copy of the originals` : `mod ${sub}: ${report.changes.length} change(s)`,
            ...report.changes.map((c) => `  ${c}`),
            ...report.files.map((f) => `  wrote ${f}`),
            ...report.warnings.map((w) => `  warning: ${w}`),
          ];
          return { report, text: lines.join('\n') };
        }
        return fail('usage: l2d mod open|status|build ... (see "l2d help mod")');
      },
    },
    {
      name: 'spine-import',
      summary: 'Import Spine 4.1/4.2 JSON or 4.0/4.1 .skel into a new L2D project folder (--out folder).',
      help: `l2d spine-import - import Spine 4.1.x / 4.2.x JSON or 4.0.x / 4.1.x binary .skel into a new L2D project (same as import)

Usage:
  l2d spine-import <file.json|file.skel> --out <folder> [--atlas <file.atlas>] [--name <rigName>] [--lenient] [--json]`,
      flags: { atlas: 'string' },
      run({ args, values }) {
        const file = args[0] ?? fail('spine-import needs a Spine .json or .skel path');
        const out = str(values.out) ?? fail('spine-import needs --out <folder>');
        const report = importSpineProject(file, out, { atlas: str(values.atlas), name: str(values.name), lenient: values.lenient === true });
        return { report, text: summaryLine('spine-import', report) };
      },
    },
  ],

  exports: [
    {
      format: 'spine',
      title: 'Spine 4.2 (.json + .atlas + .png)',
      summary: 'Spine 4.2 JSON + .atlas + page PNGs in --out; constraints and physics are baked into keys unless bake is off.',
      run(rigPath, outDir, options) {
        const report = exportSpineProject(rigPath, outDir, {
          bake: options.bake ?? true,
          fps: options.fps ?? 30,
          maxAtlasSize: options.maxAtlasSize,
          pretty: options.pretty,
          expression: options.expression,
        });
        return { ...report, summary: `Exported Spine 4.2 (${report.files.length} file(s), ${report.warnings.length} warning(s))` };
      },
    },
  ],

  importers: [
    {
      kind: 'spine',
      label: 'Spine skeleton',
      accepts: 'a Spine skeleton (.skel / .json with its .atlas, or a Unity asset bundle holding one)',
      extensions: ['skel', 'json'],
      companionExtensions: ['atlas'],
      // Unity asset bundles (how NIKKE and its mod managers ship a character) usually have no extension.
      magic: ['UnityFS'],
      companionFlag: 'atlas',
      lenientLabel: 'Import shear and bone inheritance Lithe cannot reproduce approximately',
      modLabel: "Open as a mod: keep the game's files and write back only my edits (Mod tab)",
      help: `  l2d import <skeleton.skel|skeleton.json> --out <folder> [--atlas <file.atlas>] [--name <rigName>] [--lenient] [--mod] [--json]

4.1 / 4.2 JSON or 4.0.x / 4.1.x binary, with its .atlas (default: same base name) and page PNGs. See
spine-import for what maps and what is warned about. --mod opens it as a mod project (same as
"mod open"): the originals are kept so "mod build" writes the game's files back with only your edits.`,
      // Spine binaries have no magic number, so `.skel` goes by its extension; JSON by content.
      sniff(name, bytes) {
        if (isUnityBundle(bytes)) return 'main';
        const ext = extname(name).toLowerCase();
        if (ext === '.skel') return 'main';
        if (ext === '.atlas') return 'companion';
        if (ext !== '.json') return undefined;
        const text = new TextDecoder().decode(bytes.subarray(0, 512)).replace(/^﻿/, '');
        return /^\s*\{\s*"skeleton"\s*:/.test(text) || /"spine"\s*:\s*"\d+\.\d+/.test(text) ? 'main' : undefined;
      },
      companionHint: 'is a Spine atlas; import its skeleton (.skel or .json) instead',
      // A bundle can only be written back through "mod build", so it always opens as a mod project.
      run: (file, outDir, { companion, ...options }) => (isBundleFile(file)
        ? openMod(file, outDir, { ...options, atlas: companion })
        : importSpineProject(file, outDir, { ...options, atlas: companion })),
      runMod: (file, outDir, { companion, ...options }) => openMod(file, outDir, { ...options, atlas: companion }),
    },
  ],

  // Studio's Mod panel: /__l2d/studio/module/mod/status and .../mod/build.
  studioRoutes: [
    {
      name: 'mod/status',
      handle({ rigPath }) {
        const dir = dirname(rigPath);
        const manifest = readModManifest(dir);
        if (!manifest) return { mod: false };
        const layers = Object.fromEntries(Object.entries(manifest.layers)
          .map(([name, l]) => [name, { slot: l.slot, attachment: l.attachment, skin: l.skin }]));
        const source = { skeleton: manifest.source.skeleton, atlas: manifest.source.atlas, spine: manifest.source.spine, binary: manifest.source.binary, ...(manifest.bundle ? { bundle: manifest.bundle.file } : {}) };
        try {
          const report = buildMod(dir, undefined, { dryRun: true });
          return { mod: true, source, layers, changes: report.changes, warnings: report.warnings, unchanged: report.unchanged, defaultOut: join(dir, 'mod', 'out') };
        } catch (e) {
          return { mod: true, source, layers, changes: [], warnings: [], unchanged: false, defaultOut: join(dir, 'mod', 'out'), error: e instanceof Error ? e.message : String(e) };
        }
      },
    },
    {
      name: 'mod/build',
      writes: true,
      handle({ rigPath, body, loopback }) {
        const dir = dirname(rigPath);
        const asked = typeof body.outDir === 'string' && body.outDir.trim() ? body.outDir.trim() : undefined;
        // Another machine on the LAN may only build into the project's own mod/out folder.
        if (asked && !loopback) throw new Error('Building into another folder is only allowed from this computer');
        if (asked && !isAbsolute(asked)) throw new Error('The output folder must be an absolute path');
        const outDir = asked ? resolve(asked) : join(dir, 'mod', 'out');
        if (resolve(outDir) === resolve(dir) || resolve(outDir) === resolve(dir, 'mod', 'base')) {
          throw new Error('Build into a separate folder, not the project or its mod/base originals');
        }
        const report = buildMod(dir, outDir);
        return { ok: true, outDir, ...report };
      },
    },
  ],

  mcpTools: ({ safePath, optPath, asString, asBoolean, jsonResult }) => [
    {
      definition: {
        name: 'mod',
        description:
          'Mod an existing game character (Spine .skel 4.0/4.1 or .json 4.1/4.2 + atlas, or a Unity asset bundle holding them, as NIKKE and its mod managers use; ' +
          'a bundle builds back into a copy of itself). action "open": import it as a Lithe project ' +
          '(projectDir) that keeps the untouched originals; then edit it with the usual tools (paint_layer or new PNGs for outfits/hair ' +
          'recolours, apply_ops add-layer "<slot>~<name>" for a new attachment in an existing slot, add-skin / set-skin-layer for outfit ' +
          'skins, animate / set-key for clips). action "status": list what a build would change. action "build": write the game\'s own ' +
          'files (same names and format) to outDir with only the edits applied; untouched animations, physics, slots and atlas regions ' +
          'stay exactly as they were.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['open', 'status', 'build'] },
            skeleton: { type: 'string', description: 'open: the Spine .skel or .json file, or a Unity asset bundle.' },
            atlas: { type: 'string', description: 'open: the .atlas (default: next to the skeleton, same name).' },
            projectDir: { type: 'string', description: 'The mod project folder (open: created; must not contain rig.json).' },
            outDir: { type: 'string', description: 'build: folder for the game files.' },
            lenient: { type: 'boolean', description: 'open: import unsupported shear / inheritance approximately.' },
          },
          required: ['action', 'projectDir'],
          additionalProperties: false,
        },
      },
      handler: (args, ctx) => {
        const project = safePath(ctx, args.projectDir, 'projectDir');
        if (args.action === 'open') {
          const report = openMod(safePath(ctx, args.skeleton, 'skeleton'), project, {
            atlas: optPath(ctx, args.atlas, 'atlas'), lenient: asBoolean(args.lenient, 'lenient'),
          });
          const { files: _files, ...rest } = report;
          return jsonResult({ ok: true, ...rest, rigPath: report.rigPath.replace(/\\/g, '/') });
        }
        if (args.action === 'status' || args.action === 'build') {
          const out = args.action === 'build' ? safePath(ctx, args.outDir, 'outDir') : undefined;
          const report = buildMod(project, out, { dryRun: args.action === 'status' });
          return jsonResult({ ok: true, ...report });
        }
        throw new Error('action must be "open", "status" or "build"');
      },
    },
    {
      definition: {
        name: 'spine_import',
        description: 'Import a Spine 4.1.x / 4.2.x JSON or Spine 4.0.x / 4.1.x binary .skel (+ .atlas and PNG pages) into a new L2D project folder. import_layers takes the same files.',
        inputSchema: {
          type: 'object',
          properties: {
            spinePath: { type: 'string', description: 'Path to Spine .json or .skel file.' },
            outDir: { type: 'string', description: 'Destination folder for the new L2D project (must not already contain rig.json).' },
            atlas: { type: 'string', description: 'Optional path to .atlas file (defaults to spinePath with .atlas extension).' },
            name: { type: 'string', description: 'Optional rig name override.' },
            lenient: { type: 'boolean', description: 'Import unsupported shear / bone inheritance approximately with warnings.' },
          },
          required: ['spinePath', 'outDir'],
          additionalProperties: false,
        },
      },
      handler: (args, ctx) => {
        const absSpine = safePath(ctx, args.spinePath, 'spinePath');
        const absOut = safePath(ctx, args.outDir, 'outDir');
        const report = importSpineProject(absSpine, absOut, {
          atlas: optPath(ctx, args.atlas, 'atlas'),
          name: asString(args.name, 'name'),
          lenient: asBoolean(args.lenient, 'lenient'),
        });
        return jsonResult({ ok: true, rigPath: join(absOut, 'rig.json').replace(/\\/g, '/'), report });
      },
    },
    {
      definition: {
        name: 'spine_convert',
        description: 'Convert Spine skeletons (files or folders searched recursively) between Spine 4.1 and 4.2 without going through a Lithe rig. 4.1 JSON -> 4.2 changes only the version and bone "transform" -> "inherit", byte for byte otherwise (what 4.2 games need from 4.1 mods); "4.1" reverses it. Binary 4.0/4.1 .skel are written as JSON (needs outDir). Give outDir, or inPlace (originals are backed up unless backup is false).',
        inputSchema: {
          type: 'object',
          properties: {
            paths: { type: 'array', items: { type: 'string' }, description: 'Spine .json / .skel files or folders.' },
            to: { type: 'string', description: 'Target: "4.2" (default, writes 4.2.43), "4.1" (4.1.24) or an exact 4.1.x / 4.2.x.' },
            outDir: { type: 'string', description: 'Write converted skeletons here, mirroring folders and copying atlases and pages.' },
            inPlace: { type: 'boolean', description: 'Rewrite the files where they are instead of outDir.' },
            backup: { type: 'boolean', description: 'With inPlace: copy originals to <folder>_backup_<date>_<time> first (default true).' },
            pretty: { type: 'boolean', description: 'Indent JSON written from binary .skel files.' },
          },
          required: ['paths'],
          additionalProperties: false,
        },
      },
      handler: (args, ctx) => {
        if (!Array.isArray(args.paths) || args.paths.length === 0) throw new Error('paths must be a non-empty array');
        const paths = args.paths.map((p, i) => safePath(ctx, p, `paths[${i}]`));
        const report = convertSpinePaths(paths, {
          to: asString(args.to, 'to'),
          out: optPath(ctx, args.outDir, 'outDir'),
          inPlace: asBoolean(args.inPlace, 'inPlace'),
          backup: asBoolean(args.backup, 'backup'),
          pretty: asBoolean(args.pretty, 'pretty'),
        });
        // Keep the reply small for big folders: list only what did not convert.
        const { files, ...totals } = report;
        return jsonResult({ ok: report.failed === 0, ...totals, notConverted: files.filter((f) => f.status !== 'converted').slice(0, 200) }, report.failed > 0 && report.converted === 0);
      },
    },
  ],
};

function fail(message: string): never {
  throw new Error(message);
}
