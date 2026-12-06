// Cast: two copies of Akane composed into one scene. Each must render in the scene exactly as it
// does alone, every name must be in a namespace, and scene clips, paired scripts and hand contact
// must produce valid, seamless data.

import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadProject, findAnimation, renderFrame } from '@lithe/cli/project';
import type { AnimationData, RigData } from '@lithe/core/types';
import { Skeleton } from '@lithe/core/skeleton';
import { validateRig } from '@lithe/core/validate';
import { decodeRuntime } from '@lithe/runtime/binary';
import { AKANE, testHost } from '../../../test/host';
import { characterView, compilePaired, mergeClips, shiftClip } from './clips';
import { readCast } from './config';
import { addContact, removeContact } from './contact';
import { compose } from './index';
import { definedNames, ownerOf, prefixRig, stripRig } from './names';

const host = testHost('cast');
let dir: string;
let rigPath: string;
const A = { x: 0, y: 40 }, B = { x: 700, y: 0 };
const scene = (): RigData => JSON.parse(readFileSync(rigPath, 'utf8'));
const source = (): RigData => JSON.parse(readFileSync(AKANE, 'utf8'));

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'cast-'));
  for (const w of ['akane1', 'akane2']) cpSync(dirname(AKANE), join(dir, w), { recursive: true, filter: (f) => !/[\\/]\.l2d_/.test(f) });
  const r = compose(host, {
    name: 'duo',
    cast: [{ who: 'a', rig: join(dir, 'akane1', 'rig.json'), ...A }, { who: 'b', rig: join(dir, 'akane2', 'rig.json'), ...B }],
  }, join(dir, 'duo'));
  rigPath = r.rigPath;
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

describe('names', () => {
  it('prefixing then stripping gives the rig back', () => {
    const r = source();
    expect(stripRig(prefixRig(r, 'a'), 'a')).toEqual(r);
  });

  it('leaves no name outside a namespace in the scene', () => {
    const s = scene();
    const bare = [...definedNames(s).keys()].filter((n) => !ownerOf(n, ['a', 'b']) && !['a', 'b', 'idle', 'blink', 'duo'].includes(n));
    expect(bare).toEqual([]);
    expect(s.bones.slice(0, 1).map((b) => b.name)).toEqual(['a']);
    expect(s.bones.find((b) => b.name === 'b')).toMatchObject({ parent: null, x: B.x, y: B.y });
  });

  it('refuses a cast id the rig already uses, a repeat id, and an existing scene', () => {
    const mk = (cast: { who: string; rig: string }[], out = 'x') => () => compose(host, { cast }, join(dir, out));
    const one = join(dir, 'akane1', 'rig.json');
    expect(mk([{ who: 'a', rig: one }, { who: 'a', rig: one }])).toThrow(/twice/);
    expect(mk([{ who: 'head', rig: one }, { who: 'b', rig: one }])).toThrow(/already has a bone/);
    expect(mk([{ who: 'a', rig: one }, { who: 'b', rig: one }], 'duo')).toThrow(/already exists/);
    expect(mk([{ who: 'a', rig: rigPath }, { who: 'b', rig: one }])).toThrow(/itself a cast scene/);
  });
});

describe('compose', () => {
  it('copies each character\'s files under its id and records the cast', () => {
    const s = scene();
    for (const l of s.layers) expect(existsSync(join(dirname(rigPath), l.image)), l.image).toBe(true);
    expect(s.layers.every((l) => /^(a|b)\//.test(l.image))).toBe(true);
    expect(readCast(rigPath).cast.map((c) => [c.who, c.x, c.y])).toEqual([['a', A.x, A.y], ['b', B.x, B.y]]);
  });

  it('is a valid rig that exports and loads', () => {
    const issues = validateRig(scene()).filter((i) => i.level === 'error');
    expect(issues).toEqual([]);
    const out = host.exportProject(rigPath, join(dir, 'export'), { binary: true });
    const loaded = decodeRuntime(new Uint8Array(readFileSync(out.file)));
    expect((loaded as unknown as { rig?: RigData; bones?: unknown[] }).rig?.bones.length ?? (loaded as unknown as { bones: unknown[] }).bones.length).toBe(scene().bones.length);
  });

  it('each character looks in the scene exactly as it does alone, at setup and through its clips', () => {
    const solo = loadProject(AKANE);
    const duo = loadProject(rigPath);
    const { width, height } = solo.rig;
    for (const [who, at] of [['a', A], ['b', B]] as const) {
      for (const [clip, time] of [[undefined, 0], ['idle', 1.7], ['action', 2.1], ['talk', 0.4]] as const) {
        const one = renderFrame(solo, { scale: 0.25, noPhysics: true, ...(clip ? { anim: findAnimation(solo.rig, clip), time } : {}) });
        const two = renderFrame(duo, {
          scale: 0.25, noPhysics: true, crop: [at.x, at.y, width, height], onlyLayers: [`${who}.*`],
          ...(clip ? { anim: findAnimation(duo.rig, `${who}.${clip}`), time } : {}),
        });
        let worst = 0;
        for (let i = 0; i < one.data.length; i++) worst = Math.max(worst, Math.abs(one.data[i] - two.data[i]));
        expect(worst, `${who} ${clip ?? 'setup'}`).toBeLessThanOrEqual(1);
      }
    }
  });

  it('gives the character view back the character\'s own rig', () => {
    const view = characterView(scene(), ['a', 'b'], 'b');
    const r = source();
    expect(view.bones.map((x) => x.name)).toEqual(r.bones.map((x) => x.name));
    expect(view.layers.map((l) => l.mesh?.weights)).toEqual(r.layers.map((l) => l.mesh?.weights));
  });

  it('makes shared idle and blink scene clips with the second character a step behind', () => {
    const s = scene();
    const idle = s.animations.find((a) => a.name === 'idle')!;
    expect(idle).toMatchObject({ duration: 5.4, loop: true });
    expect(readCast(rigPath).clips?.idle.parts).toEqual([{ who: 'a', clip: 'idle' }, { who: 'b', clip: 'idle', offset: 2.7 }]);
    // b's tracks, a phase step on: the scene clip at t is b's own idle at t + 2.7.
    const duo = loadProject(rigPath);
    const scene1 = renderFrame(duo, { scale: 0.25, noPhysics: true, anim: idle, time: 0.5, onlyLayers: ['b.*'] });
    const own = renderFrame(duo, { scale: 0.25, noPhysics: true, anim: findAnimation(duo.rig, 'b.idle'), time: 3.2, onlyLayers: ['b.*'] });
    let worst = 0;
    for (let i = 0; i < own.data.length; i++) worst = Math.max(worst, Math.abs(own.data[i] - scene1.data[i]));
    expect(worst).toBeLessThanOrEqual(1);
  });
});

/** Every track's first and last keys agree (the clip loops without a jump). */
function seamless(anim: AnimationData): string[] {
  const bad: string[] = [];
  const same = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
  for (const { bone, prop, keys } of anim.tracks) {
    if (keys.length > 1 && keys[0].t === 0 && keys[keys.length - 1].t === anim.duration && !same(keys[0].v, keys[keys.length - 1].v)) bad.push(`${bone}.${prop}`);
  }
  return bad;
}

describe('scene clips', () => {
  it('shifting a loop keeps it seamless and the same length', () => {
    const idle = scene().animations.find((a) => a.name === 'a.idle')!;
    const shifted = shiftClip(idle, 1.3, () => true);
    expect(shifted.duration).toBe(idle.duration);
    expect(seamless(idle)).toEqual([]);
    expect(seamless(shifted)).toEqual([]);
  });

  it('repeats a shorter loop to fill a longer one, and notes it', () => {
    const s = scene();
    const r = mergeClips(s, ['a', 'b'], 'chat', [{ who: 'a', clip: 'talk' }, { who: 'b', clip: 'idle' }]);
    expect(r.anim.duration).toBe(5.4);
    expect(r.notes.join(' ')).toMatch(/talk/);
    expect(seamless(r.anim)).toEqual([]);
  });

  it('refuses a clip a character does not have', () => {
    expect(() => mergeClips(scene(), ['a', 'b'], 'x', [{ who: 'a', clip: 'nope' }])).toThrow(/nope/);
  });
});

describe('phase-shifted parts play their own clip later in the cycle', () => {
  const worstDiff = (x: { data: Uint8ClampedArray }, y: { data: Uint8ClampedArray }) => { let w = 0; for (let i = 0; i < x.data.length; i++) w = Math.max(w, Math.abs(x.data[i] - y.data[i])); return w; };
  const sweep = (clipName: string, part: string, offset: number) => {
    const duo = loadProject(rigPath);
    const sceneClip = findAnimation(duo.rig, clipName);
    const own = findAnimation(duo.rig, `b.${part}`);
    const d = own!.duration, seam = d - offset;
    const times = [0, 0.02, seam - 0.03, seam - 0.001, seam + 0.001, seam + 0.03, d - 0.02, ...Array.from({ length: 9 }, (_, i) => ((i + 0.5) * d) / 9)];
    for (const t of times.filter((x) => x >= 0 && x < d)) {
      const x = renderFrame(duo, { scale: 0.15, noPhysics: true, anim: sceneClip, time: t, onlyLayers: ['b.*'] });
      const y = renderFrame(duo, { scale: 0.15, noPhysics: true, anim: own, time: (t + offset) % d, onlyLayers: ['b.*'] });
      expect(worstDiff(x, y), `${clipName} at ${t}`).toBeLessThanOrEqual(1);
    }
  };
  it('idle (scene clip, half a loop on)', () => sweep('idle', 'idle', 2.7));
  it('blink (stepped swaps, masked)', () => {
    const blink = scene().animations.find((a) => a.name === 'blink')!;
    expect(blink.mask?.layers).toEqual(expect.arrayContaining(['a.eye_closed_calm_l', 'b.eye_closed_calm_l']));
    sweep('blink', 'blink', readCast(rigPath).clips!.blink.parts[1].offset!);
  });
  it('an offset that falls between keys', () => {
    const r = mergeClips(scene(), ['a', 'b'], 'odd', [{ who: 'b', clip: 'idle', offset: 1.3 }]);
    const s = scene();
    s.animations.push(r.anim);
    writeFileSync(rigPath, JSON.stringify(s));
    try { sweep('odd', 'idle', 1.3); } finally { s.animations.pop(); writeFileSync(rigPath, JSON.stringify(s)); }
  });
  it('with physics on, a character still looks as it does alone', () => {
    const solo = loadProject(AKANE);
    const duo = loadProject(rigPath);
    const one = renderFrame(solo, { scale: 0.25, anim: findAnimation(solo.rig, 'idle'), time: 1.7 });
    const two = renderFrame(duo, { scale: 0.25, crop: [B.x, B.y, solo.rig.width, solo.rig.height], onlyLayers: ['b.*'], anim: findAnimation(duo.rig, 'b.idle'), time: 1.7 });
    expect(worstDiff(one, two)).toBeLessThanOrEqual(2);
  });
  it('keeps a part inside its own clip mask', () => {
    const r = mergeClips(scene(), ['a', 'b'], 'x', [{ who: 'a', clip: 'talk' }, { who: 'b', clip: 'idle' }]);
    expect(r.anim.mask).toBeUndefined();
    expect(r.anim.tracks.filter((t) => t.bone.startsWith('a.')).every((t) => t.bone === 'a.mouth_ctrl')).toBe(true);
  });
});

describe('paired motion', () => {
  it('compiles beats onto each character into one scene clip', () => {
    const r = compilePaired(scene(), ['a', 'b'], {
      name: 'greet', duration: 2,
      beats: [{ who: 'a', t: 0, do: 'nod' } as never, { who: 'b', t: 0.5, do: 'nod' } as never],
    }, (rig, s) => host.compileMotion!(rig, s));
    const tracks = r.anim.tracks.map((t) => t.bone);
    expect(r.anim.duration).toBe(2);
    expect(tracks.some((t) => t.startsWith('a.'))).toBe(true);
    expect(tracks.some((t) => t.startsWith('b.'))).toBe(true);
    expect(tracks.every((t) => ownerOf(t, ['a', 'b']))).toBe(true);
  });

  it('refuses a beat without a cast member', () => {
    expect(() => compilePaired(scene(), ['a', 'b'], { name: 'x', beats: [{ t: 0, do: 'nod' } as never] })).toThrow(/who/);
  });
});

describe('contact', () => {
  it('pins a hand on the other character, reports reach, and comes off again', () => {
    const before = scene();
    // A hanging arm is straight, so a hand pinned where it hangs has no slack; aim inside its reach.
    const sk = new Skeleton(before);
    sk.setToSetupPose(); sk.updateWorldTransforms();
    const w = (n: string) => sk.world[before.bones.findIndex((b) => b.name === n)];
    const [sh, hd] = [w('a.upperarm_r'), w('a.hand_r')];
    const at: [number, number] = [sh[4] + (hd[4] - sh[4]) * 0.75, sh[5] + (hd[5] - sh[5]) * 0.75];
    const r = addContact(host, rigPath, { who: 'a', side: 'r', on: 'b.chest', at, check: 'idle' });
    const s = scene();
    expect(s.bones.find((b) => b.name === r.bone)!.parent).toBe('b.chest');
    expect(s.ik?.find((k) => k.name === r.ik)).toMatchObject({ target: r.bone });
    expect(r.warnings).toEqual([]);
    expect(r.notes.join(' ')).toMatch(/reaches all through "idle"/);
    expect(validateRig(s).filter((i) => i.level === 'error')).toEqual([]);
    // Too far: a point well past the arm's length.
    const far = addContact(host, rigPath, { name: 'far', who: 'a', side: 'l', on: 'b.chest', at: [1600, 400] });
    expect(far.warnings.join(' ')).toMatch(/reaches only/);
    removeContact(host, rigPath, 'far');
    removeContact(host, rigPath, r.name);
    expect(scene().bones.length).toBe(before.bones.length);
    expect(scene().ik?.length ?? 0).toBe(before.ik?.length ?? 0);
  });

  it('refuses a bone that physics moves', () => {
    const s = scene();
    const shaky = s.physics![0].bone;
    expect(() => addContact(host, rigPath, { who: 'a', side: 'r', on: shaky })).toThrow(/physics/);
  });
});
