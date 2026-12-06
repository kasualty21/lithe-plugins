// Heat: one parameter (default "heat", 0..1) that fades in the effect layers (blush, sweat, steam,
// tears...) each over its own range, and warms the skin a little. A game sets it live, or
// ScenePlayer.setHeat / setIntensity ramp it. Held states like these live on a parameter, not in
// the looping tier clips, so they never jump at a loop's seam and they carry across tier switches.
//
// Lithe applies parameters after the playing clip, so while heat is above 0 its layers' colour is
// the parameter's: a tier clip that fades the same blush is overridden. At 0 (the default) the
// parameter is at rest and changes nothing.

import { resolve } from 'node:path';
import type { AnimationData, LayerTrack, RigData, Rgba } from '@lithe/core/types';
import type { PluginHost } from '@lithe/plugins/api';
import { readConfig, writeConfig, type HeatLayer, type HeatTint } from './config';

export const HEAT_PARAMETER = 'heat';

/** Effect layers found by name, and the part of the heat range each one fades in over. */
const EFFECTS: { match: RegExp; from: number; to: number }[] = [
  { match: /blush|flush/i, from: 0, to: 0.6 },
  { match: /sweat/i, from: 0.35, to: 0.9 },
  { match: /steam|breath_?fog|heat_?haze/i, from: 0.5, to: 1 },
  { match: /tear|teary/i, from: 0.7, to: 1 },
  { match: /drool|saliva/i, from: 0.8, to: 1 },
];

/** Skin layers that get the warm tint, found by name (clothing, hair and the face parts never). */
const SKIN = /^(?:(?:patch|under)_)?(face|skin|body|neck|torso|chest|breasts?|belly|stomach|arms?|upper_?arm|forearm|legs?|thighs?|shins?|hands?)(?:_[lr])?$/i;

export const DEFAULT_TINT: Rgba = [1, 0.86, 0.84, 1];

export interface HeatInput {
  parameter?: string;
  /** Effect layers and their ranges (default: found by name). */
  layers?: { layer: string; from?: number; to?: number; alpha?: number }[];
  /** Skin layers to warm and the colour at full heat (default: found by name; [] for none). */
  tint?: { layers?: string[]; color?: Rgba };
}

export interface HeatResult { parameter: string; layers: HeatLayer[]; tint: HeatTint; notes: string[]; warnings: string[]; backupId: string }

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
const r4 = (v: number) => Math.round(v * 1e4) / 1e4;

/** Pick the effect layers and the tint from the rig (or the input), checked. */
export function planHeat(rig: RigData, input: HeatInput = {}, censorCopies: Record<string, string[]> = {}): { layers: HeatLayer[]; tint: HeatTint; notes: string[] } {
  const names = new Set(rig.layers.map((l) => l.name));
  const censors = new Set(Object.values(censorCopies).flat());
  const notes: string[] = [];
  let layers: HeatLayer[];
  if (input.layers) {
    if (!Array.isArray(input.layers)) throw new Error('"layers" must be a list of { layer, from?, to?, alpha? }');
    layers = input.layers.map((x) => {
      if (!x || typeof x.layer !== 'string' || !names.has(x.layer)) throw new Error(`no layer "${String(x?.layer)}"`);
      const guess = EFFECTS.find((e) => e.match.test(x.layer));
      const from = x.from ?? guess?.from ?? 0, to = x.to ?? guess?.to ?? 1, alpha = x.alpha ?? 1;
      for (const [k, v] of [['from', from], ['to', to], ['alpha', alpha]] as const) if (typeof v !== 'number' || !(v >= 0 && v <= 1)) throw new Error(`layer "${x.layer}": "${k}" must be 0..1`);
      if (!(to > from)) throw new Error(`layer "${x.layer}": "to" must be above "from"`);
      return { layer: x.layer, from, to, alpha };
    });
  } else {
    layers = [];
    for (const l of rig.layers) {
      if (censors.has(l.name) || SKIN.test(l.name)) continue;
      const e = EFFECTS.find((x) => x.match.test(l.name));
      if (e) layers.push({ layer: l.name, from: e.from, to: e.to, alpha: 1 });
    }
    if (!layers.length) notes.push('no effect layers found by name (blush, sweat, steam, tear, drool); give "layers", or paint them first');
  }
  const color = input.tint?.color ?? DEFAULT_TINT;
  if (!Array.isArray(color) || color.length !== 4 || color.some((c) => typeof c !== 'number' || !(c >= 0 && c <= 1))) throw new Error('tint "color" must be [r, g, b, a] in 0..1');
  let tinted: string[];
  if (input.tint?.layers) {
    for (const n of input.tint.layers) if (!names.has(n)) throw new Error(`tint: no layer "${n}"`);
    tinted = [...input.tint.layers];
  } else tinted = rig.layers.filter((l) => SKIN.test(l.name)).map((l) => l.name);
  const effect = new Set(layers.map((l) => l.layer));
  const both = tinted.filter((n) => effect.has(n));
  if (both.length) throw new Error(`${both.join(', ')}: a layer is either an effect or tinted, not both`);
  if (!input.tint?.layers && tinted.length) notes.push(`skin tint on ${tinted.join(', ')} (found by name)`);
  // A censor copy draws its source's pixels, so it takes the source's colour too.
  const copyOf = (n: string) => (censorCopies[n] ?? []).filter((c) => names.has(c));
  for (const n of [...tinted]) for (const c of copyOf(n)) if (!tinted.includes(c)) { tinted.push(c); notes.push(`tint "${c}" with "${n}"`); }
  for (const l of [...layers]) for (const c of copyOf(l.layer)) if (!effect.has(c)) { layers.push({ ...l, layer: c }); notes.push(`fade "${c}" with "${l.layer}"`); }
  // patch_/under_ companions follow their layer.
  for (const l of [...layers]) for (const c of [`patch_${l.layer}`, `under_${l.layer}`]) if (names.has(c) && !layers.some((x) => x.layer === c)) layers.push({ ...l, layer: c });
  return { layers, tint: { layers: tinted, color }, notes };
}

/** The heat clip: t runs 0..1 with the parameter; colour keys only, plus "show" for hidden effect layers. */
export function heatClip(rig: RigData, name: string, layers: HeatLayer[], tint: HeatTint): { clip: AnimationData; warnings: string[] } {
  const warnings: string[] = [];
  const byName = new Map(rig.layers.map((l) => [l.name, l]));
  const tracks: LayerTrack[] = [];
  for (const h of layers) {
    const l = byName.get(h.layer)!;
    const base = (l.color ?? [1, 1, 1, 1]) as Rgba;
    const hidden = l.visible === false;
    const fromA = hidden ? 0 : base[3];
    const toA = Math.max(fromA, h.alpha);
    if (!hidden && toA - fromA < 1e-3) warnings.push(`"${h.layer}" is already shown at full strength at setup, so heat cannot fade it in; hide it at setup or lower its alpha`);
    const c = (a: number): Rgba => [base[0], base[1], base[2], r4(a)];
    const keys = [{ t: 0, v: c(fromA) }];
    if (h.from > 0) keys.push({ t: h.from, v: c(fromA) });
    keys.push({ t: h.to, v: c(toA) });
    if (h.to < 1) keys.push({ t: 1, v: c(toA) });
    tracks.push({ layer: h.layer, ...(hidden ? { visible: [{ t: 0, v: true }] } : {}), color: keys } as LayerTrack);
  }
  for (const n of tint.layers) {
    const base = (byName.get(n)!.color ?? [1, 1, 1, 1]) as Rgba;
    const hot = base.map((v, i) => r4(clamp01(v * tint.color[i]))) as Rgba;
    tracks.push({ layer: n, color: [{ t: 0, v: [...base] as Rgba }, { t: 1, v: hot }] } as LayerTrack);
  }
  // Other clips that fade these layers are overridden while heat is above 0.
  const keyed = new Set(layers.map((l) => l.layer).concat(tint.layers));
  const clash = rig.animations.filter((a) => a.name !== name && a.layerTracks?.some((t) => keyed.has(t.layer) && t.color?.length)).map((a) => a.name);
  if (clash.length) warnings.push(`clips ${clash.slice(0, 6).join(', ')}${clash.length > 6 ? ', ...' : ''} also fade these layers; while heat is above 0 its colour wins`);
  return { clip: { name, duration: 1, loop: false, tracks: [], layerTracks: tracks } as AnimationData, warnings };
}

export function setHeat(host: PluginHost, rigPath: string, input: HeatInput = {}): HeatResult {
  const abs = resolve(rigPath);
  const rig = structuredClone(host.readRig(abs));
  const config = readConfig(abs);
  const old = config.heat;
  const parameter = input.parameter ?? old?.parameter ?? HEAT_PARAMETER;
  if (!/^[A-Za-z0-9_-]+$/.test(parameter)) throw new Error('"parameter" must be letters, digits, _ or -');
  const animation = parameter;
  const ours = (n: string) => !!old && (n === old.animation || n === old.parameter);
  if (rig.animations.some((a) => a.name === animation && !ours(a.name))) throw new Error(`the rig already has a clip "${animation}" that this plugin did not make`);
  if (rig.parameters?.some((p) => p.name === parameter && !ours(p.name))) throw new Error(`the rig already has a parameter "${parameter}" that this plugin did not make`);
  rig.animations = rig.animations.filter((a) => a.name !== animation && !(old && a.name === old.animation));
  rig.parameters = (rig.parameters ?? []).filter((p) => p.name !== parameter && !(old && p.name === old.parameter));
  const copies: Record<string, string[]> = {};
  for (const c of config.censor?.layers ?? []) (copies[c.source] ??= []).push(c.layer);
  const { layers, tint, notes } = planHeat(rig, input, copies);
  if (!layers.length && !tint.layers.length) throw new Error('nothing for heat to change: no effect layers and no skin layers found; give "layers" or "tint"');
  const { clip, warnings } = heatClip(rig, animation, layers, tint);
  rig.animations.push(clip);
  rig.parameters.push({ name: parameter, min: 0, max: 1, default: 0, animation });
  const written = host.writeRig(abs, rig);
  config.heat = { parameter, animation, layers, tint };
  writeConfig(abs, config);
  return { parameter, layers, tint, notes, warnings: [...warnings, ...written.warnings], backupId: written.backupId };
}

export function clearHeat(host: PluginHost, rigPath: string): { changes: string[] } {
  const abs = resolve(rigPath);
  const config = readConfig(abs);
  if (!config.heat) throw new Error('this project has no heat parameter');
  const r = host.applyOps(abs, [{ op: 'remove-parameter', name: config.heat.parameter }, { op: 'remove-animation', name: config.heat.animation }]);
  config.heat = undefined;
  writeConfig(abs, config);
  return { changes: r.changes };
}
