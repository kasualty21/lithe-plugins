// Adult scenes plugin: scene motion verbs, intensity tiers, censor layers, outfit stages and game
// builds that carry them. Lithe core names none of this; it only asks the plugin what it adds.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { addCensor, removeCensor } from './censor';
import { readConfig, sceneFile } from './config';
import { sceneExports } from './exports';
import { clearHeat, setHeat, type HeatInput } from './heat';
import { clearOutfits, setOutfits, type OutfitStageInput } from './outfits';
import { buildTiers, type SceneInput } from './tiers';
import { sceneVerbs } from './verbs';

const fail = (msg: string): never => { throw new Error(msg); };
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const readJson = (file: string, what: string): unknown => {
  try { return JSON.parse(readFileSync(resolve(file), 'utf8')); } catch (e) { return fail(`${what} ${file}: ${e instanceof Error ? e.message : String(e)}`); }
};

function parseRect(v: unknown): [number, number, number, number] | undefined {
  if (v === undefined) return undefined;
  const parts = (Array.isArray(v) ? v : String(v).split(',')).map(Number);
  if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n)) || parts[2] <= 0 || parts[3] <= 0) return fail('rect must be x,y,width,height in rig pixels');
  return parts as [number, number, number, number];
}

function status(rigPath: string) {
  const config = readConfig(rigPath);
  return {
    censor: config.censor ?? null,
    outfits: config.outfits ?? null,
    heat: config.heat ?? null,
    scenes: config.scenes ?? {},
    sceneFile: sceneFile(config),
  };
}

const HELP = `l2d adult - scenes for adult games and visual novels

Usage:
  l2d adult status <rig.json> [--json]
  l2d adult tiers <rig.json> --script <scene.json> [--dry-run] [--json]
  l2d adult censor add <rig.json> --cover <layer> [--rect x,y,w,h] [--style mosaic|bar] [--block 12] [--name <layer>] [--json]
  l2d adult censor remove <rig.json> --name <censor layer> [--json]
  l2d adult outfits <rig.json> --stages <stages.json> [--parameter outfit] [--json]
  l2d adult outfits <rig.json> --clear [--json]
  l2d adult heat <rig.json> [--spec <heat.json>] [--parameter heat] [--json]
  l2d adult heat <rig.json> --clear [--json]

  tiers    compiles a scene into intensity tiers, one clip per tier named <scene>@<tier>. The scene
           file is a motion script whose beats may use "$name" values that each tier fills in:
             { "scene": "ride", "beats": [ { "t": 0, "do": "rhythm", "bpm": "$bpm", "amount": "$amount", "for": "all" } ],
               "tiers": [ { "name": "slow", "vars": { "bpm": 70, "amount": "small" } },
                          { "name": "fast", "vars": { "bpm": 120, "amount": "medium" }, "strokes": 6 },
                          { "name": "finish", "loop": false, "duration": 3, "then": "slow", "beats": [ ... ] } ] }
           A looping tier lasts "strokes" strokes (default 4) at its bpm, or "duration" seconds.
           Looping tiers also get reactive detail at their "level" (default spread 0.2..1 over
           the looping tiers): breathing locked to the tempo, lids, lips, brows, slower blinks,
           gaze drift and head sway. "detail": false (scene or tier) turns it off, or give
           { "breath", "face", "blink", "gaze", "sway" } switches. What the scene's own beats
           already do (pant, eyes, mouth, sway...) is left to them.
  censor   add: a mosaic (or black bar) copy of a layer inside --rect (rig pixels; default the whole
           layer), drawn above it on the same mesh, hidden until the "censor" parameter is 1.
           remove: take one away (the switch goes with the last one).
  outfits  named stages, each hiding or showing layers: [ { "name": "dressed" },
           { "name": "open", "hide": ["jacket"] }, { "name": "under", "hide": ["jacket", "shirt"] } ].
           The first is the setup look. A game picks one with setParam("outfit", index).
           patch_<layer> and under_<layer> companions follow their layer.
  heat     a "heat" parameter (0..1) fading in effect layers (blush, sweat, steam, tear, drool;
           found by name) each over its own part of the range, and warming the skin layers.
           --spec: { "layers": [ { "layer": "sweat", "from": 0.3, "to": 0.9, "alpha": 1 } ],
                     "tint": { "layers": ["face", "arm_l"], "color": [1, 0.86, 0.84, 1] } }

Game builds: l2d export <rig.json> --format scene|scene-censored|scene-uncensored --out <folder>
writes <name>.l2db, the atlas and <name>.scene.json for the plugin's runtime/scene-player.js.`;

export function activate(host: PluginHost): LithePlugin {
  // Plugin API 1 grew motion verbs and host.applyOps / writeRig after it shipped; an older Lithe
  // would load this plugin but ignore its verbs and fail on its first edit, so refuse plainly.
  if (typeof host.applyOps !== 'function' || typeof host.writeRig !== 'function') {
    throw new Error(`needs a newer Lithe (this one is ${host.version}: it has no plugin motion verbs or host.applyOps)`);
  }
  return {
    motionVerbs: sceneVerbs,
    exports: sceneExports(host),
    commands: [
      {
        name: 'adult',
        summary: 'Scenes for adult games: intensity tiers with reactive detail, heat, censor layers, outfit stages (export --format scene for game builds).',
        help: HELP,
        flags: { cover: 'string', rect: 'string', style: 'string', block: 'string', script: 'string', stages: 'string', spec: 'string', parameter: 'string', clear: 'boolean' },
        run({ args, values }) {
          const [sub, a, b] = args;
          if (sub === 'status') {
            const rigPath = a ?? fail('adult status needs a rig.json path');
            const report = status(rigPath);
            const lines = [
              `censor: ${report.censor ? report.censor.layers.map((c) => `${c.layer} (${c.style} over ${c.source})`).join(', ') : 'none'}`,
              `outfits: ${report.outfits ? report.outfits.stages.map((s, i) => `${i} ${s.name}`).join(', ') : 'none'}`,
              `heat: ${report.heat ? `"${report.heat.parameter}" fades ${report.heat.layers.map((l) => `${l.layer} ${l.from}-${l.to}`).join(', ') || 'no layers'}; tints ${report.heat.tint.layers.join(', ') || 'nothing'}` : 'none'}`,
              ...Object.entries(report.scenes).map(([s, v]) => `scene ${s}: ${v.tiers.map((t) => (t.loop ? t.name : `${t.name} (one-shot${t.then ? ` -> ${t.then}` : ''})`)).join(', ')}`),
            ];
            return { report, text: lines.join('\n') };
          }
          if (sub === 'tiers') {
            const rigPath = a ?? fail('adult tiers needs a rig.json path');
            const script = str(values.script) ?? fail('adult tiers needs --script <scene.json>');
            const report = buildTiers(host, rigPath, readJson(script, 'could not read') as SceneInput, { dryRun: values['dry-run'] === true });
            return { report, text: [...report.notes.map((n) => `  note: ${n}`), `${values['dry-run'] ? 'dry run: would make' : 'made'} ${report.tiers.map((t) => t.clip).join(', ')}`].join('\n') };
          }
          if (sub === 'censor') {
            const rigPath = b ?? fail(`adult censor ${a ?? '<add|remove>'} needs a rig.json path`);
            if (a === 'add') {
              const block = values.block === undefined ? undefined : Number(values.block);
              const style = str(values.style) as 'mosaic' | 'bar' | undefined;
              const report = addCensor(host, rigPath, { layer: str(values.cover) ?? fail('adult censor add needs --cover <layer>'), rect: parseRect(values.rect), style, block, name: str(values.name) });
              return { report, text: [...report.changes, ...report.warnings.map((w) => `warning: ${w}`)].join('\n') };
            }
            if (a === 'remove') {
              const report = removeCensor(host, rigPath, str(values.name) ?? fail('adult censor remove needs --name <censor layer>'));
              return { report, text: report.changes.join('\n') };
            }
            return fail('adult censor: use "add" or "remove"');
          }
          if (sub === 'outfits') {
            const rigPath = a ?? fail('adult outfits needs a rig.json path');
            if (values.clear === true) {
              const report = clearOutfits(host, rigPath);
              return { report, text: report.changes.join('\n') };
            }
            const stages = readJson(str(values.stages) ?? fail('adult outfits needs --stages <stages.json> or --clear'), 'could not read') as OutfitStageInput[];
            const report = setOutfits(host, rigPath, stages, str(values.parameter));
            return { report, text: [...report.notes, ...report.warnings.map((w) => `warning: ${w}`), `outfit stages: ${report.stages.map((s, i) => `${i} ${s.name}`).join(', ')}`].join('\n') };
          }
          if (sub === 'heat') {
            const rigPath = a ?? fail('adult heat needs a rig.json path');
            if (values.clear === true) {
              const report = clearHeat(host, rigPath);
              return { report, text: report.changes.join('\n') };
            }
            const specFile = str(values.spec);
            const spec = specFile ? readJson(specFile, 'could not read') as HeatInput : {};
            const parameter = str(values.parameter);
            const report = setHeat(host, rigPath, { ...spec, ...(parameter ? { parameter } : {}) });
            return { report, text: [
              ...report.notes, ...report.warnings.map((w) => `warning: ${w}`),
              `heat "${report.parameter}": ${report.layers.map((l) => `${l.layer} ${l.from}-${l.to}`).join(', ') || 'no effect layers'}; tint ${report.tint.layers.join(', ') || 'none'}`,
            ].join('\n') };
          }
          return fail(`unknown "adult ${sub ?? ''}"; see "l2d help adult"`);
        },
      },
    ],
    mcpTools: ({ safePath, asString, asNumber, asBoolean, jsonResult }) => [
      {
        definition: {
          name: 'adult_scenes',
          description:
            'Scenes for adult games and visual novels (the plugin also adds motion verbs such as rhythm, impact, pant, phase: animate describe lists them). ' +
            'action "status": what the project has. "tiers": compile a scene (a motion script whose beats use "$name" values) into intensity tier clips <scene>@<tier>; ' +
            'looping tiers last whole strokes at their bpm and get reactive detail at their level (breathing on the tempo, lids, lips, brows, blinks, gaze, head sway; scene.detail false or switches turns it off). "heat": a 0..1 parameter fading in effect layers (blush, sweat, steam, tear) and warming the skin; "heat_clear" removes it. "censor_add": a mosaic or bar copy of a layer inside rect (rig pixels), following its mesh, shown by the "censor" parameter. ' +
            '"censor_remove". "outfits": named stages hiding/showing layers, picked with the "outfit" parameter; the first stage is the setup look. ' +
            'Game builds: export_rig format "scene", "scene-censored" or "scene-uncensored".',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['status', 'tiers', 'censor_add', 'censor_remove', 'outfits', 'outfits_clear', 'heat', 'heat_clear'] },
              rigPath: { type: 'string' },
              scene: { type: 'object', description: 'tiers: { scene, beats, detail?, tiers: [{ name, vars, strokes?, duration?, loop?, then?, beats?, level?, detail? }] }' },
              heat: { type: 'object', description: 'heat: { layers?: [{ layer, from?, to?, alpha? }], tint?: { layers?, color? } } (default: found by name).' },
              dryRun: { type: 'boolean', description: 'tiers: check and compile without writing.' },
              layer: { type: 'string', description: 'censor_add: the layer to cover. censor_remove: the censor layer.' },
              rect: { type: 'array', items: { type: 'number' }, description: 'censor_add: [x, y, width, height] in rig pixels (default the whole layer).' },
              style: { type: 'string', enum: ['mosaic', 'bar'] },
              block: { type: 'number', description: 'censor_add: mosaic cell size in rig pixels (default 12).' },
              name: { type: 'string', description: 'censor_add: name for the new layer.' },
              stages: { type: 'array', items: { type: 'object' }, description: 'outfits: [{ name, hide?: [layer], show?: [layer] }]; the first is the setup look.' },
              parameter: { type: 'string', description: 'outfits / heat: parameter name (default "outfit" / "heat").' },
            },
            required: ['action', 'rigPath'],
            additionalProperties: false,
          },
        },
        handler: (args, ctx) => {
          const rigPath = safePath(ctx, args.rigPath, 'rigPath');
          const action = asString(args.action, 'action');
          if (action === 'status') return jsonResult({ ok: true, ...status(rigPath) });
          if (action === 'tiers') return jsonResult({ ok: true, ...buildTiers(host, rigPath, args.scene as SceneInput, { dryRun: asBoolean(args.dryRun, 'dryRun') === true }) });
          if (action === 'censor_add') {
            return jsonResult({ ok: true, ...addCensor(host, rigPath, {
              layer: asString(args.layer, 'layer') ?? fail('layer is required'), rect: parseRect(args.rect),
              style: asString(args.style, 'style') as 'mosaic' | 'bar' | undefined, block: asNumber(args.block, 'block'), name: asString(args.name, 'name'),
            }) });
          }
          if (action === 'censor_remove') return jsonResult({ ok: true, ...removeCensor(host, rigPath, asString(args.layer, 'layer') ?? fail('layer is required')) });
          if (action === 'outfits') return jsonResult({ ok: true, ...setOutfits(host, rigPath, args.stages as OutfitStageInput[], asString(args.parameter, 'parameter')) });
          if (action === 'outfits_clear') return jsonResult({ ok: true, ...clearOutfits(host, rigPath) });
          if (action === 'heat') {
            const parameter = asString(args.parameter, 'parameter');
            return jsonResult({ ok: true, ...setHeat(host, rigPath, { ...((args.heat ?? {}) as HeatInput), ...(parameter ? { parameter } : {}) }) });
          }
          if (action === 'heat_clear') return jsonResult({ ok: true, ...clearHeat(host, rigPath) });
          return fail(`unknown action "${action}"`);
        },
      },
    ],
  };
}
