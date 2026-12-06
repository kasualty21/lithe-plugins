// Reactive detail: the heat parameter, the per-tier detail pass and the player's stroke matching.

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPluginVerbs } from '@lithe/core/motion/verbs';
import type { AnimationData, RigData } from '@lithe/core/types';
import { AKANE, testHost } from '../../../test/host';
// @ts-expect-error plain JS runtime module
import { ScenePlayer, strokeMatch } from '../runtime/scene-player.js';
import { validateRig } from '@lithe/core/validate';
import { decodeRuntime } from '@lithe/runtime/binary';
import { addCensor, removeCensor } from './censor';
import { exportScene } from './exports';
import { readConfig, sceneFile } from './config';
import { clearHeat, setHeat } from './heat';
import { buildTiers, detailBeats } from './tiers';

const host = testHost('adult-scenes');
let dir: string;
let rigPath: string;
const rig = (): RigData => JSON.parse(readFileSync(rigPath, 'utf8'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adult-detail-'));
  cpSync(dirname(AKANE), dir, { recursive: true, filter: (f) => !/[\\/]\.l2d_/.test(f) });
  rigPath = join(dir, 'rig.json');
  // Test effect art: Akane has only a blush, shown at setup. Hide it and add hidden sweat and
  // tear layers drawn with the blush's own image.
  const r = rig();
  const blush = r.layers.find((l) => l.name === 'blush')!;
  blush.visible = false;
  const at = r.layers.indexOf(blush);
  r.layers.splice(at + 1, 0, { ...structuredClone(blush), name: 'sweat' }, { ...structuredClone(blush), name: 'tear' });
  writeFileSync(rigPath, JSON.stringify(r));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setPluginVerbs([]);
});

const colorAt = (track: { color?: { t: number; v: number[] }[] }, t: number): number[] => {
  const k = track.color!;
  if (t <= k[0].t) return k[0].v;
  for (let i = 1; i < k.length; i++) if (t <= k[i].t) {
    const u = (t - k[i - 1].t) / (k[i].t - k[i - 1].t);
    return k[i].v.map((v, j) => k[i - 1].v[j] + (v - k[i - 1].v[j]) * u);
  }
  return k[k.length - 1].v;
};

describe('heat', () => {
  it('fades each effect layer in over its own range and warms the skin', () => {
    const r = setHeat(host, rigPath);
    expect(r.layers.map((l) => l.layer).sort()).toEqual(['blush', 'sweat', 'tear']);
    expect(r.tint.layers).toContain('face');
    expect(r.tint.layers).not.toContain('topwear');
    const next = rig();
    expect(next.parameters!.find((p) => p.name === 'heat')).toMatchObject({ min: 0, max: 1, default: 0, animation: 'heat' });
    const clip = next.animations.find((a) => a.name === 'heat')!;
    const track = (n: string) => clip.layerTracks!.find((t) => t.layer === n)!;
    expect(track('sweat').visible).toEqual([{ t: 0, v: true }]);
    expect(colorAt(track('tear'), 0.6)[3]).toBe(0);      // tears only near the top
    expect(colorAt(track('tear'), 1)[3]).toBe(1);
    expect(colorAt(track('blush'), 0.3)[3]).toBeCloseTo(0.5, 2);
    expect(colorAt(track('face'), 1)[1]).toBeLessThan(1); // warmer: less green
    expect(track('face').visible).toBeUndefined();        // the skin is never shown or hidden
    expect(sceneFile(readConfig(rigPath)).heat).toEqual({ parameter: 'heat' });
    clearHeat(host, rigPath);
    expect(rig().parameters!.some((p) => p.name === 'heat')).toBe(false);
  });

  it('reaches a censor copy, whichever comes first', () => {
    setHeat(host, rigPath);
    const c = addCensor(host, rigPath, { layer: 'face' });
    const clip = rig().animations.find((a) => a.name === 'heat')!;
    expect(clip.layerTracks!.find((t) => t.layer === c.layer)!.color).toEqual(clip.layerTracks!.find((t) => t.layer === 'face')!.color);
    setHeat(host, rigPath); // rebuilt after the censor: still there, from the config
    const again = rig().animations.find((a) => a.name === 'heat')!;
    expect(again.layerTracks!.some((t) => t.layer === c.layer)).toBe(true);
  });

  it('survives censored and uncensored builds and removing the censor', () => {
    setHeat(host, rigPath);
    const c = addCensor(host, rigPath, { layer: 'face' });
    for (const mode of ['toggle', 'on', 'off'] as const) {
      const out = join(dir, `out_${mode}`);
      const report = exportScene(host, rigPath, out, mode);
      const data = decodeRuntime(new Uint8Array(readFileSync(report.files[0])));
      expect(data.parameters?.some((p: { name: string }) => p.name === 'heat')).toBe(true);
      const heat = data.animations.find((a: { name: string }) => a.name === 'heat')!;
      const layers = new Set(data.layers.map((l: { name: string }) => l.name));
      for (const t of heat.layerTracks ?? []) expect(layers.has(t.layer), `${mode}: heat keys a missing layer ${t.layer}`).toBe(true);
      expect(JSON.parse(readFileSync(join(out, 'akane.scene.json'), 'utf8')).heat).toEqual({ parameter: 'heat' });
    }
    removeCensor(host, rigPath, c.layer);
    expect(validateRig(rig()).filter((i) => i.level === 'error')).toEqual([]);
    expect(readConfig(rigPath).heat!.tint.layers).not.toContain(c.layer);
  });

  it('warns about a layer already at full strength and refuses a layer that is both', () => {
    const r0 = rig();
    r0.layers.find((l) => l.name === 'blush')!.visible = true;
    writeFileSync(rigPath, JSON.stringify(r0));
    expect(setHeat(host, rigPath, { layers: [{ layer: 'blush' }] }).warnings.join()).toMatch(/already shown at full strength/);
    expect(() => setHeat(host, rigPath, { layers: [{ layer: 'face' }], tint: { layers: ['face'] } })).toThrow(/either an effect or tinted/);
  });
});

/** Value of a bone track at time t (linear between keys; fine for comparing ends). */
const valueAt = (keys: { t: number; v: number }[], t: number) => {
  if (t <= keys[0].t) return keys[0].v;
  const last = keys[keys.length - 1];
  if (t >= last.t) return last.v;
  for (let i = 1; i < keys.length; i++) if (t <= keys[i].t) return keys[i - 1].v + (keys[i].v - keys[i - 1].v) * (t - keys[i - 1].t) / (keys[i].t - keys[i - 1].t);
  return last.v;
};

function expectSeamless(a: AnimationData, setup: RigData): void {
  for (const tr of a.tracks) expect(valueAt(tr.keys, 0), `${a.name} ${tr.bone}.${tr.prop}`).toBeCloseTo(valueAt(tr.keys, a.duration), 4);
  for (const d of a.deforms ?? []) {
    const first = d.keys[0], last = d.keys[d.keys.length - 1];
    if (first.t <= 1e-4 && last.t >= a.duration - 1e-4) expect(last.offsets, `${a.name} deform ${d.layer}`).toEqual(first.offsets);
  }
  for (const l of a.layerTracks ?? []) {
    const vis = l.visible ?? [];
    const atSetup = setup.layers.find((x) => x.name === l.layer)?.visible !== false;
    if (vis.length) expect(vis[vis.length - 1].v, `${a.name} visible ${l.layer}`).toBe(vis.filter((k) => k.t <= 1e-4).at(-1)?.v ?? atSetup);
  }
}

describe('reactive detail', () => {
  const scene = {
    scene: 'ride',
    beats: [{ t: 0, do: 'rhythm', bpm: '$bpm', amount: '$amount', for: 'all' }],
    tiers: [
      { name: 'slow', vars: { bpm: 60, amount: 'small' } },
      { name: 'mid', vars: { bpm: 90, amount: 'medium' } },
      { name: 'fast', vars: { bpm: 120, amount: 'medium' }, strokes: 6 },
      { name: 'finish', loop: false, duration: 2, then: 'slow', beats: [{ t: 0, do: 'impact', amount: 'large' }] },
    ],
  };

  it('adds breathing on the tempo, the face and a head sway to looping tiers, seamless at the loop', () => {
    const r = buildTiers(host, rigPath, scene as never);
    const tiers = readConfig(rigPath).scenes!.ride.tiers;
    expect(tiers.map((t) => t.level)).toEqual([0.2, 0.6, 1, undefined]);
    expect(tiers.map((t) => t.strokes)).toEqual([4, 4, 6, undefined]);
    expect(r.notes.filter((n) => /detail/.test(n))).toHaveLength(3);
    for (const name of ['ride@slow', 'ride@mid', 'ride@fast']) expectSeamless(rig().animations.find((a) => a.name === name)!, rig());
    // The tiers blink: the closed-eye art shows and hides again inside the loop.
    const closed = rig().animations.find((a) => a.name === 'ride@mid')!.layerTracks!.find((t) => /closed/.test(t.layer))!;
    expect(closed.visible!.map((k) => k.v)).toEqual([true, false]);
    expect(tiers.filter((t) => t.blinks)).toHaveLength(3);
    const fast = rig().animations.find((a) => a.name === 'ride@fast')!;
    const slow = rig().animations.find((a) => a.name === 'ride@slow')!;
    // The face is further from setup at the top tier.
    const spread = (a: AnimationData) => a.tracks.reduce((m, t) => Math.max(m, ...t.keys.map((k) => Math.abs(k.v))), 0);
    expect(spread(fast)).toBeGreaterThan(0);
    expect(fast.tracks.length).toBeGreaterThan(slow.tracks.length - 1);
  });

  it('compiles the same clips every time', () => {
    buildTiers(host, rigPath, scene as never);
    const first = rig().animations.filter((a) => a.name.startsWith('ride@'));
    buildTiers(host, rigPath, scene as never);
    expect(rig().animations.filter((a) => a.name.startsWith('ride@'))).toEqual(first);
  });

  it('leaves to the scene what its own beats do, and can be switched off', () => {
    const own = detailBeats('s', 't', [{ t: 0, do: 'pant', for: 'all' }, { t: 0, do: 'eyes', open: 0.3 }], 0.8, 100, {});
    expect(own.beats.map((b) => b.do)).toEqual(['react', 'sway']);
    const react = own.beats.find((b) => b.do === 'react')!;
    expect(react).toMatchObject({ lids: false, mouth: false, blink: false });
    expect(own.notes[0]).toMatch(/skipped breathing/);
    expect(detailBeats('s', 't', [], 0.5, 100, { face: false, sway: false }).beats.map((b) => b.do)).toEqual(['pant']);
    buildTiers(host, rigPath, { ...scene, detail: false } as never);
    expect(readConfig(rigPath).scenes!.ride.tiers.some((t) => t.level !== undefined)).toBe(false);
  });

  it('leaves the face to an impact in the loop, and keeps autoBlink for a loop too short to blink', () => {
    const hit = detailBeats('s', 't', [{ t: 0.2, do: 'impact' }], 1, 120, {}).beats.find((b) => b.do === 'react')!;
    expect(hit).toMatchObject({ lids: false, brows: false, blink: false });
    const r = buildTiers(host, rigPath, { scene: 'quick', beats: [{ t: 0, do: 'rhythm', bpm: '$bpm', for: 'all' }], tiers: [{ name: 'a', vars: { bpm: 200 }, strokes: 2, level: 1 }] } as never);
    expect(r.notes.join(' ')).toMatch(/no blink fits/);
    expect(readConfig(rigPath).scenes!.quick.tiers[0].blinks).toBeUndefined();
  });

  it('locks breathing to the strokes', () => {
    const calm = detailBeats('s', 't', [], 0.2, 120, {}).beats[0];
    const hot = detailBeats('s', 't', [], 0.9, 120, {}).beats[0];
    expect(calm).toMatchObject({ do: 'pant', rate: 1, mouth: 0, for: 'all' });
    expect(hot).toMatchObject({ rate: 2 });
  });
});

describe('scene player detail', () => {
  it('keeps the stroke and its phase across tiers with different stroke counts', () => {
    // 4 strokes in 4 s, at 1.25 s: stroke 1, a quarter in. 6 strokes in 3 s: stroke 1 starts at 0.5 s.
    expect(strokeMatch(1.25, 4, 4, 3, 6)).toBeCloseTo(0.625, 6);
    // From stroke 5 of 6 into a 4-stroke loop: stroke 5 mod 4 = 1.
    expect(strokeMatch(2.75, 3, 6, 4, 4)).toBeCloseTo(1.5, 6);
    expect(strokeMatch(1, 4, undefined, 2, undefined)).toBeCloseTo(0.5, 6);
  });

  it('turns autoBlink off for tiers with their own blinks, eases heat, and restores on stop', () => {
    const calls: unknown[][] = [];
    const p = {
      time: 0, duration: 4, autoBlink: true, onComplete: undefined,
      data: { animations: [{ name: 'ride@slow', duration: 4 }, { name: 'ride@fast', duration: 3 }] },
      play: (...a: unknown[]) => calls.push(['play', ...a]),
      setParam: (...a: unknown[]) => calls.push(['setParam', ...a]),
    };
    const s = new ScenePlayer(p, { scenefile: 1, heat: { parameter: 'heat' }, scenes: { ride: { tiers: [
      { name: 'slow', clip: 'ride@slow', loop: true, strokes: 4, blinks: true }, { name: 'fast', clip: 'ride@fast', loop: true, strokes: 6, blinks: true },
    ] } } });
    s.play('ride', 'slow');
    expect(p.autoBlink).toBe(false);
    p.time = 1.25;
    s.setIntensity('ride', 1, { heatSeconds: 0 });
    expect(calls.find((c) => c[1] === 'ride@fast')![2]).toMatchObject({ from: 0.625 });
    expect(calls.at(-1)).toEqual(['setParam', 'heat', 1]);
    s.stop();
    expect(p.autoBlink).toBe(true);
  });

  it('eases heat over time and a new target cancels the old ramp', () => {
    const frames: ((now: number) => void)[] = [];
    const g = globalThis as Record<string, unknown>;
    const saved = { raf: g.requestAnimationFrame, caf: g.cancelAnimationFrame, perf: g.performance };
    let now = 0;
    g.requestAnimationFrame = (f: (n: number) => void) => frames.push(f);
    g.cancelAnimationFrame = (id: number) => { frames[id - 1] = () => {}; };
    g.performance = { now: () => now };
    try {
      const values: number[] = [];
      const p = { time: 0, duration: 1, data: { animations: [] }, play() {}, setParam: (_n: string, v: number) => values.push(v) };
      const s = new ScenePlayer(p, { scenefile: 1, heat: { parameter: 'heat' }, scenes: {} });
      s.setHeat(1, { seconds: 1 });
      now = 500; frames.at(-1)!(now);
      expect(s.heat).toBeCloseTo(0.5, 6); // half way on the smoothstep
      s.setHeat(0, { seconds: 1 });       // from 0.5 back down; the first ramp's frame is cancelled
      const start = now;
      now = start + 1000; frames.at(-1)!(now);
      expect(s.heat).toBe(0);
      expect(values.every((v) => v >= 0 && v <= 1)).toBe(true);
    } finally {
      g.requestAnimationFrame = saved.raf; g.cancelAnimationFrame = saved.caf; g.performance = saved.perf;
    }
  });
});
