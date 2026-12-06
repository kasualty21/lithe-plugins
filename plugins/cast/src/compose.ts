// Compose: several characters' rigs into one scene project. Each character keeps everything it
// had (bones, layers, clips, parameters, physics, constraints...) under its own namespace, gets
// its own root bone "<who>" for moving it as a whole, and is placed by an offset baked into its
// setup data. Lithe skins relative to the setup pose, so moving a parent bone would not move the
// art: the offset goes into the layer rects, stored meshes, warp cages and the root bone.

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, isAbsolute, join, normalize, resolve } from 'node:path';
import type { AnimationData, BoneData, LayerData, RigData } from '@lithe/core/types';
import type { PluginHost } from '@lithe/plugins/api';
import { expandDrawOrder } from './clips';
import { CONFIG_FILE, writeCast, type CastConfig, type CastMember } from './config';
import { prefixRig, WHO } from './names';

export interface CastInput { who: string; rig: string; x?: number; y?: number }

export interface ComposeManifest {
  /** The scene rig's name (default "scene"). */
  name?: string;
  /** Scene canvas (default: big enough for every placed character). */
  width?: number;
  height?: number;
  /** Back to front. */
  cast: CastInput[];
  /** Layers to draw above another layer (e.g. the back character's arm over the front one's body). */
  raise?: { layer: string; above: string }[];
}

export interface ComposeResult { rigPath: string; cast: CastMember[]; layers: number; bones: number; clips: number; notes: string[]; warnings: string[] }

/** Shift a prefixed character by (dx, dy) and hang its roots under a new root bone "<who>". */
function place(rig: RigData, who: string, dx: number, dy: number): void {
  for (const l of rig.layers) {
    l.x += dx; l.y += dy;
    if (l.mesh) l.mesh.vertices = l.mesh.vertices.map((v, i) => v + (i % 2 ? dy : dx));
  }
  for (const w of rig.warps ?? []) { w.x += dx; w.y += dy; }
  // A root bone's setup is in rig space; under a root at (dx, dy) the same local values put it
  // dx, dy further on, together with the art above.
  for (const b of rig.bones) if (!b.parent) b.parent = who;
  const root: BoneData = { name: who, parent: null, x: dx, y: dy, rotation: 0, scaleX: 1, scaleY: 1, length: 0 };
  rig.bones.unshift(root);
}

/** Keep a path inside its folder (no absolute paths or ".."). */
function safeRel(p: string, what: string): string {
  const n = normalize(p).replace(/\\/g, '/');
  if (isAbsolute(p) || n.startsWith('../') || n === '..') throw new Error(`${what} "${p}" points outside its project`);
  return n;
}

export function composeScene(host: PluginHost, manifest: ComposeManifest, outDir: string, options: { replace?: boolean } = {}): ComposeResult {
  if (!manifest || !Array.isArray(manifest.cast) || manifest.cast.length < 2) throw new Error('"cast" must list at least two characters: [{ "who": "a", "rig": "a/rig.json", "x": 0, "y": 0 }, ...]');
  const out = resolve(outDir);
  const rigPath = join(out, 'rig.json');
  if (existsSync(rigPath) && !options.replace) throw new Error(`${rigPath} already exists; give --replace to rebuild it (edits made in the scene are lost)`);
  const seen = new Set<string>();
  const notes: string[] = [];
  const warnings: string[] = [];
  const members: CastMember[] = [];
  const parts: RigData[] = [];
  const files: { from: string; to: string }[] = [];
  let width = 0, height = 0;
  for (const c of manifest.cast) {
    if (!c || typeof c.who !== 'string' || !WHO.test(c.who)) throw new Error('each "who" must be 1-16 letters and digits, starting with a letter');
    if (seen.has(c.who)) throw new Error(`"${c.who}" is in the cast twice`);
    seen.add(c.who);
    const x = c.x ?? 0, y = c.y ?? 0;
    if (!Number.isFinite(x) || !Number.isFinite(y)) throw new Error(`"${c.who}": x and y must be numbers`);
    const source = resolve(c.rig);
    if (existsSync(join(dirname(source), CONFIG_FILE))) throw new Error(`"${c.who}": ${c.rig} is itself a cast scene; compose the characters it was made from`);
    const rig = host.readRig(source);
    if (rig.bones.some((b) => b.name === c.who)) throw new Error(`"${c.who}": the rig already has a bone called "${c.who}"; pick another id`);
    for (const side of ['adult-scenes.json']) if (existsSync(join(dirname(source), side))) warnings.push(`"${c.who}": ${side} beside its rig is not carried into the scene; set those features up again on the scene`);
    // Every file the rig uses moves to <who>/ in the scene.
    const used = new Set<string>([...rig.layers.map((l) => l.image), ...(rig.skins ?? []).flatMap((s) => Object.values(s.layers).map((o) => o.image).filter((i): i is string => !!i)), ...(rig.events ?? []).map((e) => e.audio).filter((a): a is string => !!a)]);
    for (const f of used) files.push({ from: join(dirname(source), safeRel(f, 'file')), to: join(out, c.who, safeRel(f, 'file')) });
    const p = prefixRig(rig, c.who);
    place(p, c.who, x, y);
    parts.push(p);
    members.push({ who: c.who, source, x, y });
    width = Math.max(width, x + rig.width);
    height = Math.max(height, y + rig.height);
  }
  for (const f of files) if (!existsSync(f.from)) throw new Error(`missing file ${f.from}`);

  const scene: RigData = {
    version: 1, name: manifest.name ?? 'scene',
    width: manifest.width ?? Math.ceil(width), height: manifest.height ?? Math.ceil(height),
    bones: [], layers: [], animations: [],
  };
  const lists = ['parameters', 'skins', 'paths', 'pathConstraints', 'ik', 'clips', 'points', 'boundingBoxes', 'follows', 'transforms', 'physics', 'events', 'warps'] as const;
  for (const p of parts) {
    // Mesh weights name bones by index, so they move with the character's place in the list
    // (and past the root bone place() put in front of its own).
    const offset = scene.bones.length + 1;
    for (const l of p.layers) if (l.mesh) l.mesh.weights = l.mesh.weights.map((w) => w.map((v, i) => (i % 2 ? v : v + offset)));
    scene.bones.push(...p.bones);
    scene.layers.push(...p.layers);
    scene.animations.push(...p.animations);
    for (const k of lists) {
      const v = p[k] as unknown[] | undefined;
      if (v?.length) ((scene as unknown as Record<string, unknown[]>)[k] ??= []).push(...v);
    }
  }
  if ((scene.skins?.length ?? 0) > 0) notes.push('skins are exclusive: wearing one character\'s skin shows the other characters\' own layers');

  for (const r of manifest.raise ?? []) {
    const from = scene.layers.findIndex((l) => l.name === r.layer);
    const to = scene.layers.findIndex((l) => l.name === r.above);
    if (from < 0 || to < 0) throw new Error(`raise: no layer "${from < 0 ? r.layer : r.above}" (scene layer names are "<who>.<layer>")`);
    const [layer] = scene.layers.splice(from, 1);
    scene.layers.splice(scene.layers.findIndex((l) => l.name === r.above) + 1, 0, layer);
    notes.push(`"${r.layer}" drawn above "${r.above}"`);
  }
  // A character's draw-order keys list only its own layers; in the scene they fill its slots.
  const cast = members.map((m) => m.who);
  for (const a of scene.animations) if (a.drawOrder?.length) a.drawOrder = expandDrawOrder(scene.layers.map((l) => l.name), [a], cast);

  mkdirSync(out, { recursive: true });
  for (const f of files) { mkdirSync(dirname(f.to), { recursive: true }); copyFileSync(f.from, f.to); }
  const written = host.writeRig(rigPath, scene);
  warnings.push(...written.warnings.filter((w) => !/is hidden, no skin shows it/.test(w)));
  const config: CastConfig = { version: 1, cast: members };
  writeCast(rigPath, config);
  return { rigPath, cast: members, layers: scene.layers.length, bones: scene.bones.length, clips: scene.animations.length, notes, warnings };
}

export type { AnimationData, LayerData };
