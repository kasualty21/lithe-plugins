// Cast plugin: several characters in one scene. Compose their rigs into one project, merge their
// clips so they all move at once, compile paired motion scripts, and pin one character's hand
// onto another. Everything it makes is ordinary Lithe data, so any player plays the scene.

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import type { RigData } from '@lithe/core/types';
import { compilePaired, mergeClips, writeSceneClip, type ClipPart, type PairedScript } from './clips';
import { composeScene, type ComposeManifest } from './compose';
import { readCast } from './config';
import { addContact, removeContact, type ContactInput } from './contact';

const fail = (msg: string): never => { throw new Error(msg); };
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);
const readJson = (file: string): unknown => {
  try { return JSON.parse(readFileSync(resolve(file), 'utf8')); } catch (e) { return fail(`could not read ${file}: ${e instanceof Error ? e.message : String(e)}`); }
};

export interface ClipSpec { name: string; parts: ClipPart[]; duration?: number; loop?: boolean }

/** Compose, then the scene clips every character can share: idle, and blink staggered so they do not blink together. */
export function compose(host: PluginHost, manifest: ComposeManifest, outDir: string, options: { replace?: boolean } = {}) {
  const r = composeScene(host, manifest, outDir, options);
  const made: string[] = [];
  for (const [clip, stagger] of [['idle', 1], ['blink', 0.74]] as const) {
    const scene = host.readRig(r.rigPath);
    const cast = r.cast.map((c) => c.who);
    const own = cast.map((w) => scene.animations.find((a) => a.name === `${w}.${clip}`));
    if (own.some((a) => !a)) continue;
    const longest = Math.max(...own.map((a) => a!.duration));
    // Stagger only clips that loop; repeat shorter loops to fill the longest when they fit.
    const parts = cast.map((who, i) => ({ who, clip, ...(own[i]!.loop && i ? { offset: Math.round(((own[i]!.duration * stagger * i) / cast.length % own[i]!.duration) * 1000) / 1000 } : {}) }));
    const merged = mergeClips(scene, cast, clip, parts, { duration: longest });
    writeSceneClip(host, r.rigPath, merged.anim, { parts });
    made.push(clip);
    r.notes.push(...merged.notes);
  }
  return { ...r, sceneClips: made };
}

function clip(host: PluginHost, rigPath: string, spec: ClipSpec) {
  const config = readCast(rigPath);
  const scene = host.readRig(rigPath);
  if (!spec || typeof spec.name !== 'string' || !/^[A-Za-z0-9_@-]+$/.test(spec.name)) fail('"name" must be letters, digits, _, @ or -');
  const { anim, notes } = mergeClips(scene, config.cast.map((c) => c.who), spec.name, spec.parts, { duration: spec.duration, loop: spec.loop });
  const w = writeSceneClip(host, rigPath, anim, { parts: spec.parts });
  return { clip: anim.name, duration: anim.duration, loop: anim.loop, notes, warnings: w.warnings, backupId: w.backupId };
}

function animate(host: PluginHost, rigPath: string, script: PairedScript) {
  const config = readCast(rigPath);
  const scene = host.readRig(rigPath);
  const compile = host.compileMotion ? (rig: RigData, s: Parameters<NonNullable<PluginHost['compileMotion']>>[1]) => host.compileMotion!(rig, s) : undefined;
  const { anim, notes } = compilePaired(scene, config.cast.map((c) => c.who), script, compile as never);
  if (!host.compileMotion) notes.push('this Lithe cannot lend its plugins\' motion verbs to another plugin, so only built-in verbs work here; update Lithe');
  const parts = [...new Set(script.beats.map((b) => b.who))].map((who) => ({ who, clip: '(script)' }));
  const w = writeSceneClip(host, rigPath, anim, { parts });
  return { clip: anim.name, duration: anim.duration, loop: anim.loop, notes, warnings: w.warnings, backupId: w.backupId };
}

function status(rigPath: string) {
  const c = readCast(rigPath);
  return { cast: c.cast, clips: c.clips ?? {}, contacts: c.contacts ?? {} };
}

const HELP = `l2d cast - several characters in one scene

Usage:
  l2d cast compose <scene.json> --out <folder> [--replace] [--json]
  l2d cast status <rig.json> [--json]
  l2d cast clip <rig.json> --spec <clip.json> [--json]
  l2d cast animate <rig.json> --script <paired.json> [--json]
  l2d cast contact add <rig.json> --spec <contact.json> [--json]
  l2d cast contact remove <rig.json> --name <contact> [--json]

  compose  builds a scene project from characters' projects (back to front):
             { "name": "duo", "cast": [ { "who": "a", "rig": "akane/rig.json", "x": 0, "y": 0 },
                                         { "who": "b", "rig": "ren/rig.json", "x": 640, "y": 40 } ],
               "raise": [ { "layer": "a.arm_r", "above": "b.topwear" } ] }
           Each character's names become "<who>.<name>" (bones, layers, clips, parameters...) and
           its files move to <who>/. Its own root bone "<who>" moves it as a whole. When every
           character has an "idle" (or "blink") clip, the scene gets one that plays them all.
  clip     one scene clip from each character's own clips, played together:
             { "name": "talk", "parts": [ { "who": "a", "clip": "talk" }, { "who": "b", "clip": "idle", "offset": 0.8 } ] }
           "offset" starts a looping part later in its cycle; a short loop repeats to fill a
           longer one ("duration", "loop" set the scene clip's).
  animate  a paired motion script: a motion script whose beats each name their character:
             { "name": "greet", "duration": 3, "beats": [ { "who": "a", "t": 0, "do": "wave" },
                                                          { "who": "b", "t": 0.4, "do": "nod" } ] }
  contact  holds one character's hand on another's bone (IK on the arm):
             { "who": "a", "side": "r", "on": "b.chest", "at": [880, 620], "check": "idle" }
           Without "at" the hand stays where it is at setup. "check" samples a scene clip and
           warns where the arm cannot reach.`;

export function activate(host: PluginHost): LithePlugin {
  if (typeof host.applyOps !== 'function' || typeof host.writeRig !== 'function') {
    throw new Error(`needs a newer Lithe (this one is ${host.version}: it has no host.applyOps)`);
  }
  return {
    commands: [
      {
        name: 'cast',
        summary: 'Several characters in one scene: compose rigs, play clips together, paired motion scripts, hand contact.',
        help: HELP,
        flags: { spec: 'string', replace: 'boolean', name: 'string' },
        run({ args, values }) {
          const [sub, a, b] = args;
          if (sub === 'compose') {
            const manifest = readJson(a ?? fail('cast compose needs a scene.json')) as ComposeManifest;
            const out = str(values.out) ?? fail('cast compose needs --out <folder>');
            const r = compose(host, manifest, out, { replace: values.replace === true });
            return { report: r, text: [
              ...r.notes.map((n) => `  note: ${n}`), ...r.warnings.map((w) => `warning: ${w}`),
              `made ${r.rigPath}: ${r.cast.map((c) => c.who).join(', ')}; ${r.bones} bones, ${r.layers} layers, ${r.clips} clips${r.sceneClips.length ? `; scene clips ${r.sceneClips.join(', ')}` : ''}`,
            ].join('\n') };
          }
          if (sub === 'status') {
            const r = status(a ?? fail('cast status needs a rig.json'));
            return { report: r, text: [
              `cast: ${r.cast.map((c) => `${c.who} (${c.source} at ${c.x}, ${c.y})`).join('; ')}`,
              `scene clips: ${Object.keys(r.clips).join(', ') || 'none'}`,
              `contacts: ${Object.entries(r.contacts).map(([n, c]) => `${n} (${c.hand} on ${c.on})`).join(', ') || 'none'}`,
            ].join('\n') };
          }
          if (sub === 'clip') {
            const rigPath = a ?? fail('cast clip needs a rig.json');
            const r = clip(host, rigPath, readJson(str(values.spec) ?? fail('cast clip needs --spec <clip.json>')) as ClipSpec);
            return { report: r, text: [...r.notes.map((n) => `  note: ${n}`), `made scene clip "${r.clip}" (${r.duration} s${r.loop ? ', loops' : ''})`].join('\n') };
          }
          if (sub === 'animate') {
            const rigPath = a ?? fail('cast animate needs a rig.json');
            const r = animate(host, rigPath, readJson(str(values.script) ?? fail('cast animate needs --script <paired.json>')) as PairedScript);
            return { report: r, text: [...r.notes.map((n) => `  note: ${n}`), `made scene clip "${r.clip}" (${r.duration} s${r.loop ? ', loops' : ''})`].join('\n') };
          }
          if (sub === 'contact') {
            const rigPath = b ?? fail(`cast contact ${a ?? '<add|remove>'} needs a rig.json`);
            if (a === 'add') {
              const r = addContact(host, rigPath, readJson(str(values.spec) ?? fail('cast contact add needs --spec <contact.json>')) as ContactInput);
              return { report: r, text: [...r.notes, ...r.warnings.map((w) => `warning: ${w}`), `contact "${r.name}": IK ${r.ik} -> ${r.bone}`].join('\n') };
            }
            if (a === 'remove') {
              const r = removeContact(host, rigPath, str(values.name) ?? fail('cast contact remove needs --name <contact>'));
              return { report: r, text: r.changes.join('\n') };
            }
            return fail('cast contact: use "add" or "remove"');
          }
          return fail(`unknown "cast ${sub ?? ''}"; see "l2d help cast"`);
        },
      },
    ],
    mcpTools: ({ safePath, asString, asBoolean, jsonResult }) => [
      {
        definition: {
          name: 'cast',
          description:
            'Several characters in one scene. action "compose": build a scene project at outDir from manifest { name?, cast: [{ who, rig, x?, y? }] (back to front), raise?: [{ layer, above }] }; ' +
            'names become "<who>.<name>", each character has a root bone "<who>", and shared idle/blink scene clips are made. ' +
            '"status". "clip": a scene clip from each character\'s clips { name, parts: [{ who, clip, offset? }], duration?, loop? } (the player plays one clip at a time, so this is how both move). ' +
            '"animate": a paired motion script { name, duration?, loop?, beats: [{ who, t, do, ... }] } (animate describe on a character lists verbs). ' +
            '"contact_add": hold a hand on another character\'s bone { who, side: l|r, on: "<who>.<bone>", at?: [x, y], mix?, check?: clip }; "contact_remove".',
          inputSchema: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['compose', 'status', 'clip', 'animate', 'contact_add', 'contact_remove'] },
              rigPath: { type: 'string', description: 'The scene rig.json (all actions but compose).' },
              manifest: { type: 'object', description: 'compose: the scene manifest; its "rig" paths are relative to the server root.' },
              outDir: { type: 'string', description: 'compose: the new scene folder.' },
              replace: { type: 'boolean', description: 'compose: rebuild an existing scene (its own edits are lost).' },
              spec: { type: 'object', description: 'clip / animate / contact_add: the JSON described above.' },
              name: { type: 'string', description: 'contact_remove: the contact.' },
            },
            required: ['action'],
            additionalProperties: false,
          },
        },
        handler: (args, ctx) => {
          const action = asString(args.action, 'action');
          if (action === 'compose') {
            const m = (args.manifest ?? fail('manifest is required')) as ComposeManifest;
            const manifest = { ...m, cast: (m.cast ?? []).map((c) => ({ ...c, rig: safePath(ctx, c.rig, 'rig') })) };
            return jsonResult({ ok: true, ...compose(host, manifest, safePath(ctx, args.outDir, 'outDir'), { replace: asBoolean(args.replace, 'replace') === true }) });
          }
          const rigPath = safePath(ctx, args.rigPath, 'rigPath');
          if (action === 'status') return jsonResult({ ok: true, ...status(rigPath) });
          if (action === 'clip') return jsonResult({ ok: true, ...clip(host, rigPath, args.spec as ClipSpec) });
          if (action === 'animate') return jsonResult({ ok: true, ...animate(host, rigPath, args.spec as PairedScript) });
          if (action === 'contact_add') return jsonResult({ ok: true, ...addContact(host, rigPath, args.spec as ContactInput) });
          if (action === 'contact_remove') return jsonResult({ ok: true, ...removeContact(host, rigPath, asString(args.name, 'name') ?? fail('name is required')) });
          return fail(`unknown action "${action}"`);
        },
      },
    ],
  };
}
