// Scene clips. Lithe plays one base clip at a time, so for every character to move at once their
// clips are merged into one: "both idle", "a talks while b nods". A looping part can start at a
// phase offset (so two idles do not breathe in step), and a short loop repeats to fill a longer
// one. Paired motion scripts compile each character's beats against that character on its own,
// then merge the results the same way.

import { applyOps } from '@lithe/core/edit/index';
import { evalCurve, sampleKeys } from '@lithe/core/animation';
import { maskedBones } from '@lithe/core/expression';
import { compileMotionScript } from '@lithe/core/motion/index';
import type { Beat, MotionScript } from '@lithe/core/motion/types';
import type {
  AnimationData, Curve, DeformKey, DrawOrderKey, Keyframe, LayerTrack, RigData, Rgba, WarpKey,
} from '@lithe/core/types';
import type { PluginHost } from '@lithe/plugins/api';
import { readCast, writeCast } from './config';
import { ownerOf, renameAll, stripRig } from './names';

const EPS = 1e-4;
const r4 = (t: number) => Math.round(t * 1e4) / 1e4;

/**
 * Draw-order keys for the scene from clips whose keys list only their own character's layers:
 * at every key time each character's layers fill that character's slots in the scene order.
 */
export function expandDrawOrder(base: string[], clips: AnimationData[], cast: readonly string[]): DrawOrderKey[] | undefined {
  const keyed = clips.filter((c) => c.drawOrder?.length);
  if (!keyed.length) return undefined;
  const times = [...new Set(keyed.flatMap((c) => c.drawOrder!.map((k) => r4(k.t))))].sort((a, b) => a - b);
  return times.map((t) => {
    const order = [...base];
    for (const c of keyed) {
      const key = [...c.drawOrder!].reverse().find((k) => k.t <= t + EPS);
      if (!key) continue;
      const who = ownerOf(key.order[0], cast);
      const own = key.order.filter((n) => ownerOf(n, cast) === who);
      const slots = order.map((n, i) => (ownerOf(n, cast) === who ? i : -1)).filter((i) => i >= 0);
      if (own.length !== slots.length) continue; // a key from before a layer was added: leave the base order
      slots.forEach((slot, i) => { order[slot] = own[i]; });
    }
    return { t, order };
  });
}

const lerp = (a: number, b: number, u: number) => a + (b - a) * u;

function sampleLinear<T extends { t: number; curve?: Curve }>(keys: T[], t: number, get: (k: T) => number[]): number[] {
  if (t <= keys[0].t) return get(keys[0]);
  const last = keys[keys.length - 1];
  if (t >= last.t) return get(last);
  const i = keys.findIndex((k) => k.t > t);
  const a = keys[i - 1], b = keys[i];
  const u = evalCurve(a.curve, (t - a.t) / (b.t - a.t || 1));
  const va = get(a), vb = get(b);
  return va.map((v, j) => lerp(v, vb[j], u));
}

/**
 * Split an easing curve at linear progress u into the curves of its two halves, each renormalised
 * to its own span (de Casteljau on the cubic). A half whose values do not change cannot carry a
 * shape and becomes linear.
 */
export function splitCurve(c: Curve | undefined, u: number): [Curve | undefined, Curve | undefined] {
  if (c === undefined || c === 'linear' || c === 'stepped') return [c, c];
  const [x1, y1, x2, y2] = c;
  const bx = (s: number) => 3 * (1 - s) * (1 - s) * s * x1 + 3 * (1 - s) * s * s * x2 + s * s * s;
  let lo = 0, hi = 1;
  for (let i = 0; i < 60; i++) { const m = (lo + hi) / 2; if (bx(m) < u) lo = m; else hi = m; }
  const s = (lo + hi) / 2;
  const L = (a: number[], b: number[]) => [a[0] + (b[0] - a[0]) * s, a[1] + (b[1] - a[1]) * s];
  const p0 = [0, 0], p1 = [x1, y1], p2 = [x2, y2], p3 = [1, 1];
  const q0 = L(p0, p1), q1 = L(p1, p2), q2 = L(p2, p3);
  const r0 = L(q0, q1), r1 = L(q1, q2);
  const m = L(r0, r1);
  const norm = (pts: number[][], o: number[], e: number[]): Curve | undefined => {
    const dx = e[0] - o[0], dy = e[1] - o[1];
    if (Math.abs(dx) < 1e-9 || Math.abs(dy) < 1e-9) return undefined;
    const n = pts.flatMap((p) => [(p[0] - o[0]) / dx, (p[1] - o[1]) / dy]);
    return n.map((v) => Math.round(v * 1e6) / 1e6) as [number, number, number, number];
  };
  return [norm([q0, r0], p0, m), norm([r1, q2], m, p3)];
}

function stepped<T extends { t: number }>(keys: T[], t: number): T | undefined {
  return [...keys].reverse().find((k) => k.t <= t + EPS);
}

/**
 * Rotate a key list by `offset` over a loop of `dur`: what happened at time s now happens at
 * (s + offset) mod dur. `boundary` gives a key for the value at the old time dur - offset, which
 * becomes the new start and end (absent for event lists and stepped lists that need none).
 */
function rotate<T extends { t: number; curve?: Curve }>(keys: T[], offset: number, dur: number, boundary?: (s: number, t: number) => T | undefined): T[] {
  const moved = keys.map((k) => {
    let t = k.t + offset;
    if (t >= dur - EPS) t -= dur;
    return { ...k, t: r4(Math.max(0, t)) };
  });
  // A loop's end key lands on the same time as its start key: keep the start's (what plays from
  // that moment on).
  const seen = new Set<number>();
  const out = moved.filter((k) => k.t > EPS && k.t < dur - EPS && !seen.has(k.t) && !!seen.add(k.t));
  if (boundary) {
    const s = dur - offset;
    const start = boundary(s, 0), end = boundary(s, dur);
    // The new seam cuts the segment it falls in: its curve splits in two, the first half ending at
    // the new end, the second starting the clip.
    const i = keys.findIndex((k, j) => k.t <= s + EPS && (j === keys.length - 1 || keys[j + 1].t > s + EPS));
    if (start && i >= 0) {
      const k0 = keys[i], k1 = keys[i + 1];
      const curved = keys.some((k) => 'curve' in k);
      if (Math.abs(k0.t - s) <= EPS) { if (k0.curve !== undefined) start.curve = k0.curve; else delete start.curve; }
      else if (k1 && curved) {
        const [left, right] = splitCurve(k0.curve, (s - k0.t) / (k1.t - k0.t));
        if (right !== undefined) start.curve = right; else delete start.curve;
        const lt = r4(Math.max(0, k0.t + offset >= dur - EPS ? k0.t + offset - dur : k0.t + offset));
        const mk = out.find((k) => k.t === lt);
        if (mk) { if (left !== undefined) mk.curve = left; else delete mk.curve; }
      } else delete start.curve;
    }
    if (end) delete end.curve;
    if (start) out.unshift(start);
    if (end) out.push(end);
  } else out.push(...moved.filter((k) => k.t <= EPS));
  return out.sort((a, b) => a.t - b.t);
}

/** A looping clip that starts `offset` seconds into its cycle (its seam moves, its loop does not). */
export function shiftClip(anim: AnimationData, offset: number, setupVisible: (layer: string) => boolean): AnimationData {
  const d = anim.duration;
  // Starting `offset` into the cycle: what played at time s now plays at s - offset, a rotation
  // of the keys by d - offset.
  const start = ((offset % d) + d) % d;
  if (start < EPS || start > d - EPS) return structuredClone(anim);
  const o = d - start;
  const a = structuredClone(anim);
  for (const tr of a.tracks) {
    tr.keys = rotate(tr.keys, o, d, (s, t): Keyframe => ({ t, v: sampleKeys(anim.tracks.find((x) => x.bone === tr.bone && x.prop === tr.prop)!.keys, s, 0) }));
  }
  for (const tr of a.constraintTracks ?? []) {
    const src = anim.constraintTracks!.find((x) => x.constraint === tr.constraint && x.prop === tr.prop)!;
    if (tr.keys.length) tr.keys = rotate(tr.keys, o, d, (s, t) => ({ t, v: sampleKeys(src.keys, s, 0) }));
    if (tr.flags?.length) tr.flags = rotate(tr.flags, o, d, (s, t) => { const k = stepped(src.flags!, s); return k ? { ...k, t } : undefined; });
  }
  for (const tr of a.deforms ?? []) {
    const src = anim.deforms!.find((x) => x.layer === tr.layer)!;
    tr.keys = rotate(tr.keys, o, d, (s, t): DeformKey => ({ t, offsets: sampleLinear(src.keys, s, (k) => k.offsets) }));
  }
  for (const tr of a.layerTracks ?? []) {
    const src = anim.layerTracks!.find((x) => x.layer === tr.layer)!;
    if (tr.visible?.length) {
      tr.visible = rotate(tr.visible, o, d, (s, t) => ({ t, v: stepped(src.visible!, s)?.v ?? setupVisible(tr.layer) }));
    }
    if (tr.color?.length) tr.color = rotate(tr.color, o, d, (s, t) => ({ t, v: sampleLinear(src.color!, s, (k) => k.v) as Rgba }));
  }
  if (a.warps) {
    for (const [name, tr] of Object.entries(a.warps)) {
      const src = anim.warps![name];
      const asT = tr.keys.map((k) => ({ ...k, t: k.time }));
      const srcT = src.keys.map((k) => ({ ...k, t: k.time }));
      tr.keys = rotate(asT, o, d, (s, t) => ({ t, time: t, deltas: sampleLinear(srcT, s, (k) => k.deltas) })).map(({ t, ...k }) => ({ ...k, time: t } as WarpKey));
    }
  }
  if (a.drawOrder?.length) a.drawOrder = rotate(a.drawOrder, o, d, (s, t) => { const k = stepped(anim.drawOrder!, s); return k ? { ...k, t } : undefined; });
  if (a.events?.length) a.events = rotate(a.events, o, d);
  return a;
}

/** A clip repeated `times` times end to end (for a short loop inside a longer one). */
export function tileClip(anim: AnimationData, times: number): AnimationData {
  if (times <= 1) return structuredClone(anim);
  const d = anim.duration;
  const tile = <T extends { t: number }>(keys: T[]): T[] => {
    const out: T[] = [];
    for (let i = 0; i < times; i++) for (const k of keys) {
      const t = r4(k.t + i * d);
      if (out.length && Math.abs(out[out.length - 1].t - t) < EPS) out[out.length - 1] = { ...k, t };
      else out.push({ ...k, t });
    }
    return out;
  };
  const a = structuredClone(anim);
  a.duration = r4(d * times);
  for (const tr of a.tracks) tr.keys = tile(tr.keys);
  for (const tr of a.constraintTracks ?? []) { tr.keys = tile(tr.keys); if (tr.flags) tr.flags = tile(tr.flags); }
  for (const tr of a.deforms ?? []) tr.keys = tile(tr.keys);
  for (const tr of a.layerTracks ?? []) { if (tr.visible) tr.visible = tile(tr.visible); if (tr.color) tr.color = tile(tr.color); }
  if (a.warps) for (const tr of Object.values(a.warps)) tr.keys = tile(tr.keys.map((k) => ({ ...k, t: k.time }))).map(({ t, ...k }) => ({ ...k, time: t } as WarpKey));
  if (a.drawOrder) a.drawOrder = tile(a.drawOrder);
  if (a.events) {
    const ev = a.events;
    a.events = [];
    for (let i = 0; i < times; i++) for (const k of ev) if (i === 0 || k.t > EPS) a.events.push({ ...k, t: r4(k.t + i * d) });
  }
  return a;
}

export interface ClipPart { who: string; clip: string; offset?: number }

/** One scene clip from each character's own clips (scene names "<who>.<clip>"). */
export function mergeClips(scene: RigData, cast: readonly string[], name: string, parts: ClipPart[], options: { duration?: number; loop?: boolean } = {}): { anim: AnimationData; notes: string[] } {
  if (!parts.length) throw new Error('give at least one part');
  const notes: string[] = [];
  const setup = new Map(scene.layers.map((l) => [l.name, l.visible !== false]));
  const sources = parts.map((p) => {
    if (!cast.includes(p.who)) throw new Error(`"${p.who}" is not in the cast (${cast.join(', ')})`);
    const full = `${p.who}.${p.clip}`;
    const a = scene.animations.find((x) => x.name === full);
    if (!a) throw new Error(`"${p.who}" has no clip "${p.clip}"`);
    return { p, a };
  });
  const whos = parts.map((p) => p.who);
  const twice = whos.find((w, i) => whos.indexOf(w) !== i);
  if (twice) throw new Error(`"${twice}" has two parts; one clip per character (merge its clips with animate first)`);
  const loop = options.loop ?? sources.every((s) => s.a.loop);
  const duration = options.duration ?? Math.max(...sources.map((s) => s.a.duration));
  if (!(duration > 0)) throw new Error('"duration" must be above 0');
  const shaped = sources.map(({ p, a }) => {
    let clip = a;
    if (p.offset) {
      if (!a.loop) throw new Error(`"${p.who}.${p.clip}" does not loop, so it cannot start at an offset; key it later instead`);
      clip = shiftClip(a, p.offset, (l) => setup.get(l) ?? true);
    }
    if (loop && a.duration < duration - EPS) {
      const times = Math.round(duration / a.duration);
      if (Math.abs(times * a.duration - duration) < 1e-3) clip = tileClip(clip, times);
      else notes.push(`"${p.who}.${p.clip}" (${a.duration} s) does not fit a whole number of times in ${duration} s, so it holds its last pose at the end`);
    }
    if (a.duration > duration + EPS) notes.push(`"${p.who}.${p.clip}" (${a.duration} s) is longer than the scene clip (${duration} s) and is cut`);
    return a.mask ? withinMask(clip, a.mask, scene) : clip;
  });
  const anim: AnimationData = { name, duration: r4(duration), loop, tracks: [] };
  // Every part masked: the scene clip is masked to all of them (so as an overlay it leaves the
  // rest of each character alone). Any part unmasked poses its whole character, so no mask.
  if (sources.every((x) => x.a.mask)) {
    const bones = [...new Set(sources.flatMap((x) => x.a.mask!.bones ?? []))];
    const layers = [...new Set(sources.flatMap((x) => x.a.mask!.layers ?? []))];
    anim.mask = { ...(bones.length ? { bones } : {}), ...(layers.length ? { layers } : {}) };
  }
  const cut = <T extends { t: number }>(keys: T[]) => keys.filter((k) => k.t <= duration + EPS);
  for (const c of shaped) {
    anim.tracks.push(...c.tracks.map((t) => ({ ...t, keys: cut(t.keys) })).filter((t) => t.keys.length));
    if (c.constraintTracks?.length) (anim.constraintTracks ??= []).push(...c.constraintTracks.map((t) => ({ ...t, keys: cut(t.keys), ...(t.flags ? { flags: cut(t.flags) } : {}) })));
    if (c.deforms?.length) (anim.deforms ??= []).push(...c.deforms.map((t) => ({ ...t, keys: cut(t.keys) })).filter((t) => t.keys.length));
    if (c.layerTracks?.length) {
      (anim.layerTracks ??= []).push(...c.layerTracks.map((t): LayerTrack => ({
        layer: t.layer, ...(t.visible ? { visible: cut(t.visible) } : {}), ...(t.color ? { color: cut(t.color) } : {}),
      })));
    }
    if (c.warps) anim.warps = { ...(anim.warps ?? {}), ...Object.fromEntries(Object.entries(c.warps).map(([n, t]) => [n, { keys: t.keys.filter((k) => k.time <= duration + EPS) }])) };
    if (c.events?.length) (anim.events ??= []).push(...cut(c.events));
  }
  anim.events?.sort((a, b) => a.t - b.t);
  const order = expandDrawOrder(scene.layers.map((l) => l.name), shaped.map((c) => ({ ...c, drawOrder: c.drawOrder?.filter((k) => k.t <= duration + EPS) })), cast);
  if (order) anim.drawOrder = order;
  return { anim, notes };
}

/** A clip with only the tracks its mask lets through, the way Lithe applies a mask. */
function withinMask(anim: AnimationData, mask: NonNullable<AnimationData['mask']>, rig: RigData): AnimationData {
  const bones = maskedBones(rig.bones, mask);
  const layers = new Set(mask.layers ?? []);
  const a = structuredClone(anim);
  a.tracks = a.tracks.filter((t) => bones.has(t.bone));
  if (a.deforms) a.deforms = a.deforms.filter((t) => layers.has(t.layer));
  if (a.layerTracks) a.layerTracks = a.layerTracks.filter((t) => layers.has(t.layer));
  return a;
}

/** One character on its own, with its own names: what its motion scripts compile against. */
export function characterView(scene: RigData, cast: readonly string[], who: string): RigData {
  const mine = (n: string) => ownerOf(n, cast) === who;
  // The character's own root bone "<who>" is the scene's, not the character's: its bones hang
  // where they are in the scene, as roots again.
  const root = scene.bones.find((b) => b.name === who);
  const bones = scene.bones.filter((b) => mine(b.name) && b.name !== who)
    .map((b) => (b.parent === who && root ? { ...b, parent: null, x: b.x + root.x, y: b.y + root.y } : b));
  const keep = new Set(bones.map((b) => b.name));
  const index = new Map(scene.bones.map((b, i) => [i, bones.findIndex((x) => x.name === b.name)]));
  const layers = scene.layers.filter((l) => mine(l.name)).map((l) => (l.mesh ? { ...l, mesh: { ...l.mesh, weights: l.mesh.weights.map((w) => w.map((v, i) => (i % 2 ? v : index.get(v)!))) } } : l));
  const has = (list: string[]) => list.every((b) => keep.has(b));
  const sub: RigData = {
    ...scene,
    bones, layers,
    animations: scene.animations.filter((a) => mine(a.name)),
    parameters: scene.parameters?.filter((p) => mine(p.name)),
    skins: scene.skins?.filter((s) => mine(s.name)),
    paths: scene.paths?.filter((p) => mine(p.name) && has(p.points.map((x) => x.bone))),
    pathConstraints: scene.pathConstraints?.filter((p) => mine(p.name) && has(p.bones)),
    // Contact pins reach into another character, so they are not part of either one alone.
    ik: scene.ik?.filter((c) => mine(c.name) && has([...c.bones, c.target])),
    follows: scene.follows?.filter((c) => mine(c.name) && has([...c.bones, c.target])),
    transforms: scene.transforms?.filter((c) => mine(c.name) && has([c.bone, c.target])),
    physics: scene.physics?.filter((c) => mine(c.name)),
    clips: scene.clips?.filter((c) => mine(c.name)),
    points: scene.points?.filter((p) => mine(p.name)),
    boundingBoxes: scene.boundingBoxes?.filter((p) => mine(p.name)),
    events: scene.events?.filter((e) => mine(e.name)),
    warps: scene.warps?.filter((w) => mine(w.name)),
  };
  for (const k of Object.keys(sub) as (keyof RigData)[]) if (Array.isArray(sub[k]) && !(sub[k] as unknown[]).length && !['bones', 'layers', 'animations'].includes(k)) delete sub[k];
  return stripRig(sub, who);
}

/** A clip from a character's view, back under its names in the scene. */
export function prefixClip(anim: AnimationData, who: string): AnimationData {
  const shell = { version: 1, name: '', width: 1, height: 1, bones: [], layers: [], animations: [anim] } as RigData;
  return renameAll(shell, (kind, n) => (kind === 'bone' && n === who ? n : `${who}.${n}`)).animations[0];
}

export interface PairedScript {
  name: string;
  duration?: number;
  loop?: boolean;
  /** Each beat names its character with "who"; otherwise a normal motion-script beat. */
  beats: (Beat & { who: string })[];
}

type Compile = (rig: RigData, script: MotionScript) => { ops: unknown[]; notes: string[]; duration: number };

/** Compile a paired script: each character's beats on that character, merged into one scene clip. */
export function compilePaired(scene: RigData, cast: readonly string[], script: PairedScript, compile: Compile = compileMotionScript as unknown as Compile): { anim: AnimationData; notes: string[] } {
  if (!script || typeof script.name !== 'string' || !/^[A-Za-z0-9_@-]+$/.test(script.name)) throw new Error('"name" must be letters, digits, _, @ or -');
  if (!Array.isArray(script.beats) || !script.beats.length) throw new Error('"beats" must list at least one beat, each with "who"');
  const by = new Map<string, Beat[]>();
  for (const b of script.beats) {
    if (!b || !cast.includes(b.who)) throw new Error(`every beat needs "who", one of ${cast.join(', ')} (got ${JSON.stringify(b?.who)})`);
    const { who, ...beat } = b;
    by.set(who, [...(by.get(who) ?? []), beat as Beat]);
  }
  const notes: string[] = [];
  const views = new Map([...by.keys()].map((w) => [w, characterView(scene, cast, w)]));
  const tmp = '__cast_paired';
  const run = (who: string, duration?: number) => {
    try {
      return compile(views.get(who)!, { name: tmp, ...(duration !== undefined ? { duration } : {}), ...(script.loop !== undefined ? { loop: script.loop } : {}), beats: by.get(who)! });
    } catch (e) { throw new Error(`${who}: ${e instanceof Error ? e.message : String(e)}`); }
  };
  // Everyone shares one length: the script's, else the longest character's.
  const duration = script.duration ?? Math.max(...[...by.keys()].map((w) => run(w).duration));
  const parts: AnimationData[] = [];
  for (const who of by.keys()) {
    const r = run(who, duration);
    notes.push(...r.notes.map((n) => `${who}: ${n}`));
    const view = views.get(who)!;
    const after = applyOps(view, r.ops as never).rig;
    const anim = after.animations.find((a) => a.name === tmp);
    if (!anim) throw new Error(`${who}: the script made no clip`);
    const extra = after.animations.length - view.animations.length;
    if (extra !== 1 || after.bones.length !== view.bones.length || after.layers.length !== view.layers.length) throw new Error(`${who}: the script changed more than its clip; paired scripts may only make motion`);
    parts.push({ ...prefixClip(anim, who), name: `${who}.${tmp}` });
  }
  // Merge the compiled parts like any scene clip.
  const withParts: RigData = { ...scene, animations: [...scene.animations, ...parts] };
  const merged = mergeClips(withParts, cast, script.name, [...by.keys()].map((who) => ({ who, clip: tmp })), { duration, loop: script.loop ?? false });
  return { anim: merged.anim, notes: [...notes, ...merged.notes] };
}

/** Put a scene clip into the scene rig (replacing one this plugin made before) and record it. */
export function writeSceneClip(host: PluginHost, rigPath: string, anim: AnimationData, record: { parts: { who: string; clip: string; offset?: number }[] }): { backupId: string; warnings: string[] } {
  const config = readCast(rigPath);
  const rig = structuredClone(host.readRig(rigPath));
  const cast = config.cast.map((c) => c.who);
  if (ownerOf(anim.name, cast)) throw new Error(`"${anim.name}" is in a character's namespace; scene clips need a name without "<who>."`);
  const ours = config.clips?.[anim.name];
  if (rig.animations.some((a) => a.name === anim.name) && !ours) throw new Error(`the scene already has a clip "${anim.name}" that this plugin did not make`);
  rig.animations = rig.animations.filter((a) => a.name !== anim.name);
  rig.animations.push(anim);
  const written = host.writeRig(rigPath, rig);
  config.clips = { ...(config.clips ?? {}), [anim.name]: record };
  writeCast(rigPath, config);
  return written;
}
