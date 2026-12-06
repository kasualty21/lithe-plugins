// Outfit stages: named sets of layers to hide or show (dressed, jacket open, underwear...). They
// become one parameter (default "outfit") over a clip with stepped visibility keys, so a game
// switches stage with setParam(outfit, index) and the stage holds under any clip it plays.
// Stage 0 is the setup pose: Lithe does not switch layers while a parameter is at its default, so
// it must hide and show nothing.

import { resolve } from 'node:path';
import type { AnimationData, LayerTrack, RigData } from '@lithe/core/types';
import type { PluginHost } from '@lithe/plugins/api';
import { readConfig, writeConfig, type OutfitStage } from './config';

export const OUTFIT_PARAMETER = 'outfit';

export interface OutfitStageInput { name: string; hide?: string[]; show?: string[] }

/** Companion layers that must follow a layer's visibility (repo naming conventions). */
function companions(rig: RigData, layer: string): string[] {
  const names = new Set(rig.layers.map((l) => l.name));
  return [`patch_${layer}`, `under_${layer}`].filter((n) => names.has(n));
}

/** Check the stages and expand each layer list with its companions. */
export function normaliseStages(rig: RigData, input: OutfitStageInput[]): { stages: OutfitStage[]; notes: string[] } {
  if (!Array.isArray(input) || input.length < 2) throw new Error('give at least two stages; the first is the setup look');
  const names = new Set(rig.layers.map((l) => l.name));
  const seen = new Set<string>();
  const notes: string[] = [];
  const stages = input.map((s, i) => {
    if (!s || typeof s.name !== 'string' || !/^[A-Za-z0-9_-]+$/.test(s.name)) throw new Error(`stage ${i}: "name" must be letters, digits, _ or -`);
    if (seen.has(s.name)) throw new Error(`stage "${s.name}" is listed twice`);
    seen.add(s.name);
    const list = (key: 'hide' | 'show') => {
      const v = s[key] ?? [];
      if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) throw new Error(`stage "${s.name}": "${key}" must be a list of layer names`);
      for (const n of v) if (!names.has(n)) throw new Error(`stage "${s.name}": no layer "${n}"`);
      const out = new Set(v);
      for (const n of v) for (const c of companions(rig, n)) if (!out.has(c)) { out.add(c); notes.push(`stage "${s.name}": ${key} "${c}" with "${n}"`); }
      return [...out];
    };
    const stage = { name: s.name, hide: list('hide'), show: list('show') };
    const both = stage.hide.filter((n) => stage.show.includes(n));
    if (both.length) throw new Error(`stage "${s.name}" both hides and shows ${both.join(', ')}`);
    if (i === 0 && (stage.hide.length || stage.show.length)) {
      throw new Error(`stage "${s.name}" is the setup look, so it cannot hide or show layers; set the layers' setup visibility instead`);
    }
    return stage;
  });
  return { stages, notes };
}

/** The outfit clip: one stepped key per stage at t = stage index, for every layer any stage touches. */
export function outfitClip(rig: RigData, name: string, stages: OutfitStage[]): AnimationData {
  const touched = [...new Set(stages.flatMap((s) => [...s.hide, ...s.show]))];
  const layerTracks: LayerTrack[] = touched.map((layer) => {
    const setup = rig.layers.find((l) => l.name === layer)!.visible !== false;
    return {
      layer,
      visible: stages.map((s, t) => ({ t, v: s.hide.includes(layer) ? false : s.show.includes(layer) ? true : setup })),
    };
  });
  return { name, duration: stages.length - 1, loop: false, tracks: [], layerTracks } as AnimationData;
}

export function setOutfits(host: PluginHost, rigPath: string, input: OutfitStageInput[], parameter = OUTFIT_PARAMETER): { stages: OutfitStage[]; notes: string[]; warnings: string[]; backupId: string } {
  const abs = resolve(rigPath);
  const rig = structuredClone(host.readRig(abs));
  const config = readConfig(abs);
  const { stages, notes } = normaliseStages(rig, input);
  const animation = config.outfits?.animation ?? parameter;
  const old = config.outfits;
  const ours = (n: string) => old && (n === old.animation || n === old.parameter);
  if (rig.animations.some((a) => a.name === animation && !ours(a.name))) throw new Error(`the rig already has a clip "${animation}" that this plugin did not make`);
  if (rig.parameters?.some((p) => p.name === parameter && !ours(p.name))) throw new Error(`the rig already has a parameter "${parameter}" that this plugin did not make`);
  rig.animations = rig.animations.filter((a) => a.name !== animation && !(old && a.name === old.animation));
  rig.parameters = (rig.parameters ?? []).filter((p) => p.name !== parameter && !(old && p.name === old.parameter));
  rig.animations.push(outfitClip(rig, animation, stages));
  rig.parameters.push({ name: parameter, min: 0, max: stages.length - 1, default: 0, animation });
  const written = host.writeRig(abs, rig);
  config.outfits = { parameter, animation, stages };
  writeConfig(abs, config);
  return { stages, notes, warnings: written.warnings, backupId: written.backupId };
}

export function clearOutfits(host: PluginHost, rigPath: string): { changes: string[] } {
  const abs = resolve(rigPath);
  const config = readConfig(abs);
  if (!config.outfits) throw new Error('this project has no outfit stages');
  const r = host.applyOps(abs, [{ op: 'remove-parameter', name: config.outfits.parameter }, { op: 'remove-animation', name: config.outfits.animation }]);
  config.outfits = undefined;
  writeConfig(abs, config);
  return { changes: r.changes };
}
