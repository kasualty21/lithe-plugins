// Adult scenes plugin: scene motion verbs, intensity tiers, censor layers, outfit stages and game
// builds that carry them. Lithe core names none of this; it only asks the plugin what it adds.

import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { addCensor, removeCensor } from './censor';
import { locateNipples, planNipples, projectDirOf, type NippleSpot, type NippleTarget } from './nipples';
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

function parsePoints(v: unknown): [number, number][] | undefined {
  if (v === undefined) return undefined;
  const pts = Array.isArray(v) ? v : String(v).split(';').map((p) => p.split(','));
  const out = pts.map((p) => (Array.isArray(p) ? p : []).map(Number));
  if (!out.length || out.some((p) => p.length !== 2 || p.some((n) => !Number.isFinite(n)))) return fail('at must be points in rig pixels: x,y or x,y;x,y');
  return out as [number, number][];
}

const listOf = (v: unknown): string[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? v.map(String) : String(v).split(',').map((s) => s.trim()).filter(Boolean);

const toTarget = (s: NippleSpot): NippleTarget => ({ layer: s.layer, center: s.center, nippleRadius: s.nippleRadius, areola: { rx: s.areola.rx, ry: s.areola.ry, angle: s.areola.angle } });

/** Nipples to work on: given outright, or the best spot found at each hint. */
function nippleTargets(host: PluginHost, rigPath: string, input: { targets?: unknown; at?: [number, number][]; layers?: string[]; near?: number }) {
  if (input.targets !== undefined) {
    if (!Array.isArray(input.targets) || !input.targets.length) return fail('targets must be a list of { layer, center: [x, y], nippleRadius, areola?: { rx, ry, angle? } }');
    return { targets: input.targets as NippleTarget[], spots: [] as NippleSpot[] };
  }
  if (!input.at) return fail('give "at" (one rig point per nipple, read from a render) or "targets"; finding nipples without hints is unreliable');
  const spots = locateNipples(host.readRig(resolve(rigPath)), projectDirOf(rigPath), { at: input.at, layers: input.layers, near: input.near });
  if (spots.length < input.at.length) {
    const missed = input.at.filter((p) => !spots.some((s) => Math.hypot(s.center[0] - p[0], s.center[1] - p[1]) <= (input.near ?? 40)));
    return fail(`no areola found near ${missed.map((p) => p.join(',')).join('; ')}: check the point on a render, widen "near", or name the layer in "layers"`);
  }
  return { targets: spots.map(toTarget), spots };
}

const spotLine = (s: NippleSpot) => `${s.layer} at ${s.center.map((v) => v.toFixed(1)).join(',')} nipple r ${s.nippleRadius.toFixed(1)}, areola ${s.areola.rx.toFixed(1)}x${s.areola.ry.toFixed(1)}, ${s.orientation}, confidence ${s.confidence}${s.alternatives?.length ? ` (also: ${s.alternatives.map((a) => `${a.layer} ${a.confidence}`).join(', ')})` : ''}`;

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
  l2d adult nipples locate <rig.json> [--at x,y;x,y] [--layers a,b] [--near 40] [--json]
  l2d adult nipples plan|apply <rig.json> (--at x,y;x,y | --targets <targets.json>) [--layers a,b]
                    [--near 40] [--secondary] [--weight 0.6] [--out ops.json] [--json]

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
  nipples  locate: areolae painted into skin layers (redness above the layer's own skin), as
           centre, nipple radius and areola ellipse in rig pixels. With --at (points read off a
           render) the best spot near each point; without, a ranked guess that often picks props.
           plan: the ops that ring each nipple with vertices and give the triangles over it one
           bone blend, so it moves as one piece instead of smearing (--out writes them for apply
           or review). A nipple whose triangles reach the outline on a mesh that cannot be
           refined is left as it is, with a note. --secondary adds a short positional spring
           bone per nipple that trails the breast by a few pixels. apply: plan and apply.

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
        flags: { at: 'string', layers: 'string', near: 'string', targets: 'string', secondary: 'boolean', weight: 'string', out: 'string', cover: 'string', rect: 'string', style: 'string', block: 'string', script: 'string', stages: 'string', spec: 'string', parameter: 'string', clear: 'boolean' },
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
          if (sub === 'nipples') {
            const rigPath = b ?? fail(`adult nipples ${a ?? '<locate|plan|apply>'} needs a rig.json path`);
            const at = parsePoints(values.at), layers = listOf(values.layers);
            const near = values.near === undefined ? undefined : Number(values.near);
            if (a === 'locate') {
              const spots = locateNipples(host.readRig(resolve(rigPath)), projectDirOf(rigPath), { at, layers, near });
              return { report: { spots }, text: spots.length ? spots.map(spotLine).join('\n') : 'no areola found' };
            }
            if (a === 'plan' || a === 'apply') {
              const targetsFile = str(values.targets);
              const { targets, spots } = nippleTargets(host, rigPath, { targets: targetsFile ? readJson(targetsFile, 'could not read') : undefined, at, layers, near });
              const plan = planNipples(host, rigPath, targets, { secondary: values.secondary === true, secondaryWeight: values.weight === undefined ? undefined : Number(values.weight) });
              const out = str(values.out);
              if (out) writeFileSync(resolve(out), JSON.stringify(plan.ops, null, 2));
              if (a === 'apply' && plan.ops.length) host.applyOps(resolve(rigPath), plan.ops, { dryRun: values['dry-run'] === true });
              const report = { ...plan, spots };
              return { report, text: [
                ...spots.map((s) => `found ${spotLine(s)}`),
                ...plan.nipples.map((n) => `${n.layer}${n.side ? ` (${n.side})` : ''} at ${n.center.join(',')}: ${n.status}${n.status === 'rigged' ? `, ${n.ringVertices + n.areolaVertices + n.splitVertices} vertices added, ${n.flattened.length} weighted as one${n.bone ? `, spring bone ${n.bone}` : ''}` : ''}`),
                ...plan.notes.map((n) => `  note: ${n}`), ...plan.warnings.map((w) => `warning: ${w}`),
                `${plan.ops.length} ops${a === 'apply' ? (values['dry-run'] ? ' checked (dry run)' : ' applied') : ''}${out ? `, written to ${out}` : ''}`,
              ].join('\n') };
            }
            return fail('adult nipples: use "locate", "plan" or "apply"');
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
            '"nipples_locate": areolae painted into skin layers, as centre, nipple radius and areola ellipse in rig pixels; pass "at" (points read off a render_crop) for the best spot near each, since a guess without hints often picks props. ' +
            '"nipples_plan": the edit ops that ring each nipple with vertices and give the triangles over it one bone blend so it moves as one piece (give "at" or "targets"; send the ops with propose_ops for review); a nipple whose triangles reach the outline of a mesh that cannot be refined is left, with a note. "secondary": true adds a short positional spring bone per nipple. "nipples_apply": plan and apply. ' +
            'Game builds: export_rig format "scene", "scene-censored" or "scene-uncensored".',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['status', 'tiers', 'censor_add', 'censor_remove', 'outfits', 'outfits_clear', 'heat', 'heat_clear', 'nipples_locate', 'nipples_plan', 'nipples_apply'] },
              rigPath: { type: 'string' },
              scene: { type: 'object', description: 'tiers: { scene, beats, detail?, tiers: [{ name, vars, strokes?, duration?, loop?, then?, beats?, level?, detail? }] }' },
              heat: { type: 'object', description: 'heat: { layers?: [{ layer, from?, to?, alpha? }], tint?: { layers?, color? } } (default: found by name).' },
              dryRun: { type: 'boolean', description: 'tiers / nipples_apply: check without writing.' },
              layer: { type: 'string', description: 'censor_add: the layer to cover. censor_remove: the censor layer.' },
              rect: { type: 'array', items: { type: 'number' }, description: 'censor_add: [x, y, width, height] in rig pixels (default the whole layer).' },
              style: { type: 'string', enum: ['mosaic', 'bar'] },
              block: { type: 'number', description: 'censor_add: mosaic cell size in rig pixels (default 12).' },
              name: { type: 'string', description: 'censor_add: name for the new layer.' },
              stages: { type: 'array', items: { type: 'object' }, description: 'outfits: [{ name, hide?: [layer], show?: [layer] }]; the first is the setup look.' },
              parameter: { type: 'string', description: 'outfits / heat: parameter name (default "outfit" / "heat").' },
              at: { type: 'array', items: { type: 'array', items: { type: 'number' } }, description: 'nipples_*: one [x, y] setup rig point per nipple, read off a render.' },
              layers: { type: 'array', items: { type: 'string' }, description: 'nipples_*: only look in these layers (the skin layer the nipple is painted on).' },
              near: { type: 'number', description: 'nipples_*: how far from each "at" point to look, rig pixels (default 40).' },
              targets: { type: 'array', items: { type: 'object' }, description: 'nipples_plan / apply: [{ layer, center: [x, y], nippleRadius, areola?: { rx, ry, angle? } }] instead of "at".' },
              secondary: { type: 'boolean', description: 'nipples_plan / apply: add a positional spring bone per nipple (default false).' },
              secondaryWeight: { type: 'number', description: 'nipples_*: share of the nipple weight the spring bone takes (default 0.6).' },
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
          if (action?.startsWith('nipples_')) {
            const at = parsePoints(args.at), layers = listOf(args.layers), near = asNumber(args.near, 'near');
            if (action === 'nipples_locate') return jsonResult({ ok: true, spots: locateNipples(host.readRig(rigPath), projectDirOf(rigPath), { at, layers, near }) });
            if (action === 'nipples_plan' || action === 'nipples_apply') {
              const { targets, spots } = nippleTargets(host, rigPath, { targets: args.targets, at, layers, near });
              const plan = planNipples(host, rigPath, targets, { secondary: asBoolean(args.secondary, 'secondary') === true, secondaryWeight: asNumber(args.secondaryWeight, 'secondaryWeight') });
              const dryRun = asBoolean(args.dryRun, 'dryRun') === true;
              if (action === 'nipples_apply' && plan.ops.length) host.applyOps(rigPath, plan.ops, { dryRun });
              return jsonResult({ ok: true, applied: action === 'nipples_apply' && !dryRun && plan.ops.length > 0, spots, ...plan });
            }
          }
          return fail(`unknown action "${action}"`);
        },
      },
    ],
  };
}
