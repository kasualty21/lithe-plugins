import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { setPluginVerbs } from '@lithe/core/motion/verbs';
import type { RigData } from '@lithe/core/types';
import { decodeRuntime } from '@lithe/runtime/binary';
import { AKANE, testHost } from '../../../test/host';
// @ts-expect-error plain JS runtime module
import { ScenePlayer } from '../runtime/scene-player.js';
import { addCensor, censorPixels, censorVariant, removeCensor } from './censor';
import { readConfig } from './config';
import { exportScene } from './exports';
import { setOutfits } from './outfits';
import { buildTiers, fillBeats } from './tiers';

const host = testHost('adult-scenes');
let dir: string;
let rigPath: string;
const rig = (): RigData => JSON.parse(readFileSync(rigPath, 'utf8'));

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'adult-scenes-'));
  cpSync(dirname(AKANE), dir, { recursive: true, filter: (f) => !/[\\/]\.l2d_/.test(f) });
  rigPath = join(dir, 'rig.json');
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  setPluginVerbs([]);
});

describe('censor layers', () => {
  it('mosaics only inside the box and keeps the source alpha', () => {
    const w = 8, h = 4, data = new Uint8Array(w * h * 4);
    for (let i = 0; i < w * h; i++) { data[i * 4] = (i % w) * 30; data[i * 4 + 3] = i % 5 === 0 ? 0 : 200; }
    const { image, covered } = censorPixels({ width: w, height: h, data }, { x0: 0, y0: 0, x1: 4, y1: 4 }, 'mosaic', 4);
    expect(covered).toBeGreaterThan(0);
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      expect(image.data[i + 3]).toBe(x < 4 ? data[i + 3] : 0);
      if (x < 4 && data[i + 3]) expect(image.data[i]).toBe(image.data[(0 * w + 1) * 4]); // one colour per cell
    }
  });

  it('adds a hidden copy on the same mesh and deform keys, switched by the censor parameter', () => {
    const r = addCensor(host, rigPath, { layer: 'topwear', rect: [0, 0, 100000, 100000], block: 16 });
    const next = rig();
    const src = next.layers.find((l) => l.name === 'topwear')!;
    const copy = next.layers.find((l) => l.name === r.layer)!;
    expect(copy.visible).toBe(false);
    expect(copy.mesh).toEqual(src.mesh);
    expect(next.layers.indexOf(copy)).toBe(next.layers.indexOf(src) + 1);
    const idle = next.animations.find((a) => a.name === 'idle')!;
    expect(idle.deforms!.find((d) => d.layer === r.layer)!.keys).toEqual(idle.deforms!.find((d) => d.layer === 'topwear')!.keys);
    expect(next.parameters!.find((p) => p.name === 'censor')).toMatchObject({ min: 0, max: 1, default: 0, animation: 'censor' });
    const track = next.animations.find((a) => a.name === 'censor')!.layerTracks!.find((t) => t.layer === r.layer)!;
    expect(track.visible).toEqual([{ t: 0, v: false }, { t: 0.5, v: true }]);
    expect(existsSync(join(dir, r.image))).toBe(true);
    expect(existsSync(join(dir, '.l2d_rig_backups', `${r.backupId}.json`))).toBe(true);
  });

  it('refuses an area with nothing to cover, and leaves no file behind', () => {
    expect(() => addCensor(host, rigPath, { layer: 'topwear', rect: [-5000, -5000, 10, 10] })).toThrow(/does not overlap/);
    expect(existsSync(join(dir, 'censor'))).toBe(false);
  });

  it('fixes the censor on or off for a build, and removing the last one removes the switch', () => {
    const r = addCensor(host, rigPath, { layer: 'topwear', style: 'bar' });
    const config = readConfig(rigPath);
    expect(() => censorVariant(rig(), config, 'on')).toThrow(/no baked image/);
    const on = censorVariant(rig(), config, 'on', { topwear: 'baked/topwear.png' });
    expect(on.layers.some((l) => l.name === r.layer)).toBe(false);
    expect(on.layers.find((l) => l.name === 'topwear')!.image).toBe('baked/topwear.png');
    expect(on.parameters!.some((p) => p.name === 'censor')).toBe(false);
    const off = censorVariant(rig(), config, 'off');
    expect(off.layers.some((l) => l.name === r.layer)).toBe(false);
    removeCensor(host, rigPath, r.layer);
    expect(rig().parameters!.some((p) => p.name === 'censor')).toBe(false);
    expect(readConfig(rigPath).censor).toBeUndefined();
  });
});

describe('after a revert', () => {
  it('forgets what the rig no longer has, and keeps working', () => {
    const r = addCensor(host, rigPath, { layer: 'topwear' });
    buildTiers(host, rigPath, { scene: 'ride', beats: [{ t: 0, do: 'rhythm', bpm: '$bpm', for: 'all' }], tiers: [{ name: 'slow', vars: { bpm: 60 } }] } as never);
    // What MCP revert_rig does: put the backup taken before the censor back.
    cpSync(join(dir, '.l2d_rig_backups', `${r.backupId}.json`), rigPath);
    const config = readConfig(rigPath);
    expect(config.censor).toBeUndefined();
    expect(config.scenes).toBeUndefined();
    const again = addCensor(host, rigPath, { layer: 'topwear' });
    expect(again.layer).toBe('censor_topwear');
    expect(exportScene(host, rigPath, join(dir, 'out'), 'on').warnings).toEqual([]);
  });
});

describe('outfit stages', () => {
  it('keys each stage at its index and brings companion layers along', () => {
    const r = setOutfits(host, rigPath, [{ name: 'dressed' }, { name: 'bare_head', hide: ['headwear'] }, { name: 'no_face', hide: ['headwear', 'face'] }]);
    expect(r.notes.join(' ')).toMatch(/patch_face/);
    const next = rig();
    const clip = next.animations.find((a) => a.name === 'outfit')!;
    expect(clip.duration).toBe(2);
    expect(clip.layerTracks!.find((t) => t.layer === 'headwear')!.visible).toEqual([{ t: 0, v: true }, { t: 1, v: false }, { t: 2, v: false }]);
    expect(clip.layerTracks!.find((t) => t.layer === 'patch_face')!.visible).toEqual([{ t: 0, v: true }, { t: 1, v: true }, { t: 2, v: false }]);
    expect(next.parameters!.find((p) => p.name === 'outfit')).toMatchObject({ min: 0, max: 2, default: 0 });
  });

  it('refuses a first stage that changes anything, and replaces its own stages on a rerun', () => {
    expect(() => setOutfits(host, rigPath, [{ name: 'a', hide: ['headwear'] }, { name: 'b' }])).toThrow(/setup look/);
    setOutfits(host, rigPath, [{ name: 'a' }, { name: 'b', hide: ['headwear'] }]);
    setOutfits(host, rigPath, [{ name: 'a' }, { name: 'c', hide: ['legwear'] }]);
    expect(rig().animations.filter((a) => a.name === 'outfit')).toHaveLength(1);
    expect(readConfig(rigPath).outfits!.stages.map((s) => s.name)).toEqual(['a', 'c']);
  });
});

describe('intensity tiers', () => {
  const scene = {
    scene: 'ride',
    beats: [{ t: 0, do: 'rhythm', bpm: '$bpm', amount: '$amount', for: 'all' }],
    tiers: [
      { name: 'slow', vars: { bpm: 60, amount: 'small' } },
      { name: 'fast', vars: { bpm: 120, amount: 'medium' }, strokes: 6 },
      { name: 'finish', loop: false, duration: 2, then: 'slow', beats: [{ t: 0, do: 'impact', amount: 'large' }] },
    ],
  };

  it('fills "$name" values and names a missing one', () => {
    expect(fillBeats([{ t: 0, do: 'x', a: '$bpm', b: ['$bpm'] }], { bpm: 5 }, 'w')).toEqual([{ t: 0, do: 'x', a: 5, b: [5] }]);
    expect(() => fillBeats([{ t: 0, do: 'x', a: '$nope' }], {}, 'tier "a"')).toThrow(/"\$nope"/);
  });

  it('makes one clip per tier, whole strokes long, and rebuilds them on a rerun', () => {
    buildTiers(host, rigPath, scene as never);
    buildTiers(host, rigPath, scene as never);
    const anims = rig().animations;
    expect(anims.find((a) => a.name === 'ride@slow')).toMatchObject({ duration: 4, loop: true });
    expect(anims.find((a) => a.name === 'ride@fast')).toMatchObject({ duration: 3, loop: true });
    expect(anims.find((a) => a.name === 'ride@finish')).toMatchObject({ duration: 2, loop: false });
    expect(anims.filter((a) => a.name.startsWith('ride@'))).toHaveLength(3);
    expect(readConfig(rigPath).scenes!.ride.tiers.find((t) => t.name === 'finish')!.then).toBe('slow');
  });
});

describe('game builds', () => {
  it('exports switchable, censored and uncensored builds with a scene file', () => {
    addCensor(host, rigPath, { layer: 'topwear' });
    setOutfits(host, rigPath, [{ name: 'dressed' }, { name: 'bare', hide: ['headwear'] }]);
    for (const mode of ['toggle', 'on', 'off'] as const) {
      const out = join(dir, `out_${mode}`);
      const report = exportScene(host, rigPath, out, mode);
      const data = decodeRuntime(new Uint8Array(readFileSync(report.files[0])));
      const scene = JSON.parse(readFileSync(join(out, 'akane.scene.json'), 'utf8'));
      expect(scene.outfits.stages).toEqual(['dressed', 'bare']);
      if (mode === 'toggle') expect(scene.censor).toEqual({ parameter: 'censor' });
      else expect(scene.censored).toBe(mode === 'on');
      expect(data.parameters?.some((p) => p.name === 'censor')).toBe(mode === 'toggle');
      expect(data.layers.some((l: { name: string }) => l.name.startsWith('censor_'))).toBe(mode === 'toggle');
    }
    expect(readdirLeft(dir)).toEqual([]);
  });
});

/** Temporary export rigs left in the project folder. */
function readdirLeft(d: string): string[] {
  return readdirSync(d).filter((n) => n.startsWith('.adult-scenes-export'));
}

describe('scene player', () => {
  const fakePlayer = () => {
    const calls: unknown[][] = [];
    return {
      calls, time: 1, duration: 4, onComplete: undefined as undefined | ((n: string) => void),
      data: { animations: [{ name: 'ride@slow', duration: 4 }, { name: 'ride@fast', duration: 2 }, { name: 'ride@finish', duration: 2 }] },
      play: (...a: unknown[]) => calls.push(['play', ...a]),
      setParam: (...a: unknown[]) => calls.push(['setParam', ...a]),
    };
  };
  const file = {
    scenefile: 1, censor: { parameter: 'censor' }, outfits: { parameter: 'outfit', stages: ['dressed', 'bare'] },
    scenes: { ride: { tiers: [
      { name: 'slow', clip: 'ride@slow', loop: true }, { name: 'fast', clip: 'ride@fast', loop: true },
      { name: 'finish', clip: 'ride@finish', loop: false, then: 'slow' },
    ] } },
  };

  it('switches tiers at the same point of the stroke, and returns from a one-shot', () => {
    const p = fakePlayer();
    const s = new ScenePlayer(p, file);
    s.play('ride', 'slow');
    p.time = 1; // a quarter into the 4 s loop
    expect(s.setIntensity('ride', 1)).toBe('fast');
    expect(p.calls.at(-1)).toEqual(['play', 'ride@fast', { loop: true, fade: 0.3, from: 0.5 }]);
    s.finish('ride');
    p.onComplete!('ride@finish');
    expect(p.calls.at(-1)).toEqual(['play', 'ride@slow', { loop: true, fade: 0.3, from: 0 }]);
  });

  it('sets outfit and censor parameters, and refuses a fixed build', () => {
    const p = fakePlayer();
    const s = new ScenePlayer(p, file);
    s.setOutfit('bare');
    s.setCensor(true);
    expect(p.calls).toEqual([['setParam', 'outfit', 1], ['setParam', 'censor', 1]]);
    expect(() => new ScenePlayer(fakePlayer(), { ...file, censor: undefined, censored: true }).setCensor(false)).toThrow(/fixed censored/);
  });
});
