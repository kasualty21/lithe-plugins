// The plugin's own record of what it set up in a project: adult-scenes.json next to rig.json.
// The rig itself only holds standard Lithe data (layers, clips, parameters); this file names the
// pieces so the plugin can update them and write the scene file a game reads.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import type { RigData } from '@lithe/core/types';

export interface CensorLayer {
  /** The mosaic or bar layer the plugin added. */
  layer: string;
  /** The layer it covers. */
  source: string;
  style: 'mosaic' | 'bar';
  /** Area in rig pixels [x, y, width, height]; absent means the whole layer. */
  rect?: [number, number, number, number];
  /** Mosaic cell size in rig pixels. */
  block: number;
}

export interface OutfitStage {
  name: string;
  hide: string[];
  show: string[];
}

export interface SceneTier {
  name: string;
  /** The clip: <scene>@<tier>. */
  clip: string;
  loop: boolean;
  /** For a one-shot tier: the tier to go back to when it ends. */
  then?: string;
  /** Strokes in one loop, when its length came from the tempo (the player keeps the stroke on a switch). */
  strokes?: number;
  /** Heat level 0..1 the tier's reactive detail was made for. */
  level?: number;
  /** The tier keys its own blinks, so a game turns the player's autoBlink off while it plays. */
  blinks?: boolean;
}

export interface HeatLayer {
  layer: string;
  /** Part of the heat range (0..1) over which the layer fades in. */
  from: number;
  to: number;
  /** Alpha at the top of its range. */
  alpha: number;
}

export interface HeatTint {
  layers: string[];
  /** Multiplies the layers' colour at full heat. */
  color: [number, number, number, number];
}

export interface SceneConfig {
  version: 1;
  censor?: { parameter: string; animation: string; layers: CensorLayer[] };
  outfits?: { parameter: string; animation: string; stages: OutfitStage[] };
  heat?: { parameter: string; animation: string; layers: HeatLayer[]; tint: HeatTint };
  scenes?: Record<string, { tiers: SceneTier[] }>;
}

export const CONFIG_FILE = 'adult-scenes.json';

export function configPath(rigPath: string): string {
  return join(dirname(resolve(rigPath)), CONFIG_FILE);
}

/**
 * The record, matched to the rig as it is now: anything the rig no longer has (after MCP
 * revert_rig, an undo, or a hand edit) is dropped, so the plugin never builds on clips, layers or
 * parameters that are gone.
 */
export function readConfig(rigPath: string): SceneConfig {
  const file = configPath(rigPath);
  if (!existsSync(file)) return { version: 1 };
  const data = JSON.parse(readFileSync(file, 'utf8')) as SceneConfig;
  if (data.version !== 1) throw new Error(`${file} is version ${String(data.version)}; this plugin reads version 1`);
  return reconcile(data, JSON.parse(readFileSync(resolve(rigPath), 'utf8')) as RigData);
}

export function reconcile(config: SceneConfig, rig: RigData): SceneConfig {
  const layers = new Set(rig.layers.map((l) => l.name));
  const clips = new Set(rig.animations.map((a) => a.name));
  const params = new Set((rig.parameters ?? []).map((p) => p.name));
  const out: SceneConfig = { version: 1 };
  const c = config.censor;
  if (c && params.has(c.parameter) && clips.has(c.animation)) {
    const kept = c.layers.filter((l) => layers.has(l.layer) && layers.has(l.source));
    if (kept.length) out.censor = { ...c, layers: kept };
  }
  const o = config.outfits;
  if (o && params.has(o.parameter) && clips.has(o.animation)) out.outfits = o;
  const h = config.heat;
  if (h && params.has(h.parameter) && clips.has(h.animation)) {
    out.heat = { ...h, layers: h.layers.filter((l) => layers.has(l.layer)), tint: { ...h.tint, layers: h.tint.layers.filter((n) => layers.has(n)) } };
  }
  for (const [name, scene] of Object.entries(config.scenes ?? {})) {
    const tiers = scene.tiers.filter((t) => clips.has(t.clip));
    const names = new Set(tiers.map((t) => t.name));
    if (tiers.length) (out.scenes ??= {})[name] = { tiers: tiers.map((t) => (t.then && !names.has(t.then) ? { ...t, then: undefined } : t)) };
  }
  return out;
}

export function writeConfig(rigPath: string, config: SceneConfig): void {
  writeFileSync(configPath(rigPath), JSON.stringify(config, null, 2) + '\n');
}

/** What a game needs to drive the character (see runtime/scene-player.js). */
export interface SceneFile {
  scenefile: 1;
  /** The censor parameter, when the build can switch it (absent in fixed censored/uncensored builds). */
  censor?: { parameter: string };
  /** Fixed censor state of this build, when it was exported as censored or uncensored. */
  censored?: boolean;
  outfits?: { parameter: string; stages: string[] };
  /** The heat parameter (0..1): effect layers and skin warmth. */
  heat?: { parameter: string };
  scenes: Record<string, { tiers: SceneTier[] }>;
}

export function sceneFile(config: SceneConfig, mode: 'toggle' | 'on' | 'off' = 'toggle'): SceneFile {
  const out: SceneFile = { scenefile: 1, scenes: config.scenes ?? {} };
  if (config.censor?.layers.length) {
    if (mode === 'toggle') out.censor = { parameter: config.censor.parameter };
    else out.censored = mode === 'on';
  }
  if (config.outfits) out.outfits = { parameter: config.outfits.parameter, stages: config.outfits.stages.map((s) => s.name) };
  if (config.heat) out.heat = { parameter: config.heat.parameter };
  return out;
}
