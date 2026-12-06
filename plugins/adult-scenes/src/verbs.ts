// Scene verbs: rhythmic motion with tempo ramps, impacts that shake the soft parts through their
// physics, breathing and body states, face states, and intensity phases. Same rules as Lithe's
// built-in verbs: parts, screen directions and normalised amounts. Soft parts (chest_l/r, hip_l/r)
// are physics-driven, so these verbs move their parents and let the physics react.
//
// Lithe registers plugin verbs itself (motionVerbs), so this file collects them in a list instead
// of calling registerVerb: the bundle has its own copy of Lithe's registry, which Lithe never reads.

import type { Keyframe } from '@lithe/core/types';
import type { Beat } from '@lithe/core/motion/types';
import { DIRS, partBone, setupColor, type MotionRig } from '@lithe/core/motion/rig';
import {
  addTranslate, applyPose, cwSign, EASE, envelope, oscillation, paramPose, rng, scaleKeys,
  TIMING, type BeatReader, type Verb, type VerbContext,
} from '@lithe/core/motion/verbs';

/** Heading the verbs are listed under in the Studio's Animate reference. */
export const GROUP = 'Intimate scenes';

export const sceneVerbs: Verb[] = [];
const registerVerb = (v: Verb): void => { sceneVerbs.push({ group: GROUP, ...v }); };

const smooth = (x: number) => { const c = Math.min(1, Math.max(0, x)); return c * c * (3 - 2 * c); };
const DIR4 = ['left', 'right', 'up', 'down'] as const;

/** Soft parts whose physics a move will visibly shake (for notes). */
function softBones(m: MotionRig): string[] {
  return (m.rig.physics ?? []).map((p) => p.bone).filter((b) => /^(chest|hip|breast|butt)_?[lr]$/i.test(b));
}

function faceOptional(ctx: VerbContext, b: BeatReader, fn: () => void, what: string): void {
  try { fn(); } catch (e) {
    if (/no ".*" parameter/.test((e as Error).message)) ctx.notes.push(`${b.beat.do}: skipped the ${what} (${(e as Error).message.replace(/^.*: /, '')})`);
    else throw e;
  }
}

/**
 * Lower both lids to `open` (0..1). On rigs whose closed eyes are a hard art swap with no lid
 * travel and no half-lid art, a partly open eye looks fully open: say so instead of failing quietly.
 */
function lids(ctx: VerbContext, b: BeatReader, open: number, env: ReturnType<typeof envelope>): void {
  faceOptional(ctx, b, () => {
    for (const s of ['l', 'r']) {
      const pose = paramPose(ctx, b, `eye_open_${s}`, open);
      const shows = pose.bones.length > 0 || pose.layers.some((l) => l.visible !== undefined && l.visible !== (ctx.m.rig.layers.find((x) => x.name === l.layer)?.visible !== false));
      if (!shows) ctx.notes.push(`${b.beat.do}: this rig cannot show half-closed eyes (no lid travel or half-lid art; face_variants.py --half-lids adds it), so the lids stay open`);
      applyPose(ctx, pose, env);
    }
  }, 'lids');
}

/** Phase of a tempo ramp at time u (cycles), from `bpmA` to `bpmB` over `span`. */
function rampPhase(u: number, span: number, bpmA: number, bpmB: number): number {
  const a = bpmA / 60, k = (bpmB - bpmA) / 60 / span;
  return a * u + 0.5 * k * u * u;
}

registerVerb({
  name: 'rhythm',
  summary: 'Repeated strokes (quick push, slower return) on the hip or chest for a while, with an optional tempo ramp; the rest of the body follows a little later.',
  fields: {
    part: 'hip | chest (default hip)', dir: 'stroke direction: left | right | up | down (default up)', amount: 'default medium',
    bpm: 'strokes per minute (default 90)', to: 'tempo at the end, for a ramp (default: bpm)', for: 'seconds, or "all" (default 4)',
    push: 'fraction of each stroke spent pushing, 0.15..0.85 (default 0.35)', follow: 'true | false: chest and head trail behind (default true)',
  },
  run(ctx, b) {
    const part = b.oneOf('part', ['hip', 'chest'] as const, 'hip');
    const bone = partBone(ctx.m, part);
    const [dx, dy] = DIRS[b.oneOf('dir', DIR4, 'up')];
    const whole = b.beat.for === 'all';
    const span = b.span(ctx, 4);
    let bpmA = b.num('bpm', 90, 10, 400), bpmB = b.num('to', bpmA, 10, 400);
    // A whole-loop rhythm must fit a whole number of strokes.
    if (whole) {
      const cycles = rampPhase(span, span, bpmA, bpmB);
      const fix = Math.max(1, Math.round(cycles)) / cycles;
      bpmA *= fix; bpmB *= fix;
    }
    const push = b.num('push', 0.35, 0.15, 0.85);
    const a = b.amount();
    const fade = whole ? 0 : Math.min(0.4, span / 4);
    const stroke = (cyc: number) => {
      const f = ((cyc % 1) + 1) % 1;
      return f < push ? smooth(f / push) : 1 - smooth((f - push) / (1 - push));
    };
    const shape = (lagCycles: number) => {
      const keys: Keyframe[] = [];
      const n = Math.max(4, Math.ceil(span * 40));
      for (let i = 0; i <= n; i++) {
        const u = (span * i) / n;
        const env = fade > 0 ? smooth(Math.min(u / fade, (span - u) / fade)) : 1;
        keys.push({ t: b.t + u, v: env * stroke(rampPhase(u, span, bpmA, bpmB) - lagCycles) });
      }
      return keys;
    };
    const p = ctx.m.profile;
    const px = a * (part === 'hip' ? p.hipPx : p.hipPx * 0.6);
    addTranslate(ctx, bone, dx * px, dy * px, shape(0));
    if (b.bool('follow') !== false) {
      if (part === 'hip' && ctx.m.parts.has('chest')) addTranslate(ctx, partBone(ctx.m, 'chest'), dx * px * 0.35, dy * px * 0.35, shape(0.08));
      addTranslate(ctx, partBone(ctx.m, 'head'), dx * px * 0.2, dy * px * 0.2, shape(0.16));
      const face = ctx.m.parts.get('face');
      if (face && dy) addTranslate(ctx, face, 0, -dy * p.parallaxPx * 0.25 * a, shape(0.12));
    }
    if (!softBones(ctx.m).length) ctx.notes.push('rhythm: no soft chest/hip physics bones, so nothing jiggles with the strokes');
    return b.t + span;
  },
});

registerVerb({
  name: 'impact',
  summary: 'One hit: the hip jolts, the chest rings a beat later (shaking soft parts through their physics), and the face flinches.',
  fields: { part: 'hip | chest (default hip)', dir: 'left | right | up | down (default up)', amount: 'default medium', face: 'true | false: flinch the face (default true)' },
  run(ctx, b) {
    const part = b.oneOf('part', ['hip', 'chest'] as const, 'hip');
    const [dx, dy] = DIRS[b.oneOf('dir', DIR4, 'up')];
    const a = b.amount();
    const p = ctx.m.profile;
    const ring = (start: number, period: number, bounces: number): Keyframe[] => {
      const keys: Keyframe[] = [{ t: start, v: 0, curve: [0.1, 0.9, 0.2, 1] }];
      let t = start + 0.04;
      for (let i = 0; i <= bounces; i++) { keys.push({ t, v: (-0.5) ** i, curve: [0.37, 0, 0.63, 1] }); t += period / 2; }
      keys.push({ t, v: 0 });
      return keys;
    };
    const main = ring(b.t, 0.2, 2);
    addTranslate(ctx, partBone(ctx.m, part), dx * a * p.hipPx, dy * a * p.hipPx, main);
    if (part === 'hip' && ctx.m.parts.has('chest')) {
      addTranslate(ctx, partBone(ctx.m, 'chest'), dx * a * p.hipPx * 0.55, dy * a * p.hipPx * 0.55, ring(b.t + 0.03, 0.17, 3));
    }
    addTranslate(ctx, partBone(ctx.m, 'head'), dx * a * p.hipPx * 0.25, dy * a * p.hipPx * 0.25, ring(b.t + 0.06, 0.22, 1));
    let end = main[main.length - 1].t + 0.25;
    if (b.bool('face') !== false) {
      const env = envelope(b.t, { attack: 0.05, hold: 0.12, release: 0.3, anticipate: 0, overshoot: 0 });
      lids(ctx, b, a >= 0.5 ? 0 : 1 - 0.7 * a, env);
      faceOptional(ctx, b, () => {
        for (const s of ['l', 'r']) applyPose(ctx, paramPose(ctx, b, `brow_${s}`, 0.6 * a), env);
      }, 'brow flinch');
      end = Math.max(end, env.end);
    }
    return end;
  },
});

registerVerb({
  name: 'jiggle',
  summary: 'A quick small shake of the chest or hip so the soft parts (physics) wobble and settle.',
  fields: { part: 'chest | hip (default chest)', amount: 'default small', dir: 'up | down | left | right (default up)' },
  run(ctx, b) {
    const part = b.oneOf('part', ['chest', 'hip'] as const, 'chest');
    const [dx, dy] = DIRS[b.oneOf('dir', DIR4, 'up')];
    const a = b.amount('amount', 0.3) * ctx.m.profile.hipPx * 0.6;
    const keys: Keyframe[] = [{ t: b.t, v: 0, curve: [0.37, 0, 0.63, 1] }];
    let t = b.t + 0.06;
    for (let i = 0; i < 4; i++) { keys.push({ t, v: (-0.55) ** i, curve: [0.37, 0, 0.63, 1] }); t += 0.09; }
    keys.push({ t, v: 0 });
    addTranslate(ctx, partBone(ctx.m, part), dx * a, dy * a, keys);
    // A small sideways counter-sway so left and right soft parts move out of step.
    const side = scaleKeys(keys.map((k, i) => ({ ...k, t: k.t + 0.03, v: i % 2 ? k.v : -k.v })), 0.35);
    addTranslate(ctx, partBone(ctx.m, part), dy * a, dx * a, side);
    if (!softBones(ctx.m).length) ctx.notes.push('jiggle: no soft chest/hip physics bones on this rig, so only the part itself shakes');
    return t + 0.6;
  },
});

registerVerb({
  name: 'pant',
  summary: 'Fast shallow breathing with the mouth held a little open, for a while.',
  fields: { amount: 'default medium', rate: 'breaths per second (default 1.8)', for: 'seconds, or "all" (default 3)', mouth: 'how open, 0..1 (default 0.35; 0 keeps it closed)' },
  run(ctx, b) {
    const chest = partBone(ctx.m, 'chest');
    const whole = b.beat.for === 'all';
    const span = b.span(ctx, 3);
    let period = 1 / b.num('rate', 1.8, 0.3, 5);
    if (whole) period = span / Math.max(1, Math.round(span / period));
    const a = b.amount();
    const keys = oscillation(b.t, span, period, whole ? 0 : Math.min(0.4, span / 4), 0.75).map((k) => ({ ...k, v: (k.v + 1) / 2 }));
    if (!whole) { keys[0].v = 0; keys[keys.length - 1].v = 0; }
    ctx.acc.add(chest, 'scaleY', scaleKeys(keys, a * ctx.m.profile.squash * 0.8));
    addTranslate(ctx, chest, 0, -a * ctx.m.profile.hipPx * 0.2, keys);
    // The head trails the chest by 0.05 s; over a whole loop that is a phase offset (a time shift
    // would push the last key past the loop end and the head would not come back).
    const headKeys = whole
      ? oscillation(b.t, span, period, 0, 0.75 - 0.05 / period).map((k) => ({ ...k, v: (k.v + 1) / 2 }))
      : keys.map((k) => ({ ...k, t: k.t + 0.05 }));
    addTranslate(ctx, partBone(ctx.m, 'head'), 0, -a * ctx.m.profile.hipPx * 0.08, headKeys);
    const open = b.num('mouth', 0.35, 0, 1);
    if (open > 0) {
      // A looping pant closes briefly at the seam so the loop starts and ends on the same mouth.
      const hold = Math.max(0, span - 0.4);
      faceOptional(ctx, b, () => applyPose(ctx, paramPose(ctx, b, 'mouth_open', open), envelope(b.t, { attack: 0.2, hold, release: 0.2, anticipate: 0, overshoot: 0 })), 'open mouth');
    }
    return b.t + span;
  },
});

registerVerb({
  name: 'arch',
  summary: 'Arch the back: chest lifts, the face tips up, the hips settle; hold, return.',
  fields: { amount: 'default medium', ...TIMING },
  run(ctx, b) {
    const a = b.amount();
    const p = ctx.m.profile;
    const env = envelope(b.t, b.envelope({ attack: 0.6, hold: 1, release: 0.7 }));
    const chest = partBone(ctx.m, 'chest');
    addTranslate(ctx, chest, 0, -a * p.hipPx * 0.45, env.keys);
    ctx.acc.add(chest, 'scaleY', scaleKeys(env.keys, a * p.squash * 0.6));
    addTranslate(ctx, partBone(ctx.m, 'hip'), 0, a * p.hipPx * 0.2, env.keys);
    const face = ctx.m.parts.get('face');
    if (face) addTranslate(ctx, face, 0, -a * p.parallaxPx * 0.8, env.keys.map((k) => ({ ...k, t: k.t + 0.08 })));
    addTranslate(ctx, partBone(ctx.m, 'head'), 0, -a * p.hipPx * 0.25, env.keys.map((k) => ({ ...k, t: k.t + 0.05 })));
    return env.end + 0.1;
  },
});

registerVerb({
  name: 'slump',
  summary: 'Go limp: hips and chest sink, the head droops to one side, lids half close; hold, recover.',
  fields: { amount: 'default medium', dir: 'left | right: which way the head droops (default left)', ...TIMING },
  run(ctx, b) {
    const a = b.amount();
    const p = ctx.m.profile;
    const env = envelope(b.t, b.envelope({ attack: 0.8, hold: 1.5, release: 0.9 }));
    addTranslate(ctx, partBone(ctx.m, 'hip'), 0, a * p.hipPx * 0.5, env.keys);
    const chest = partBone(ctx.m, 'chest');
    addTranslate(ctx, chest, 0, a * p.hipPx * 0.35, env.keys);
    ctx.acc.add(chest, 'scaleY', scaleKeys(env.keys, -a * p.squash * 0.4));
    const head = partBone(ctx.m, 'head');
    const side = b.oneOf('dir', ['left', 'right'] as const, 'left') === 'right' ? 1 : -1;
    const late = env.keys.map((k) => ({ ...k, t: k.t + 0.15 }));
    ctx.acc.add(head, 'rotation', scaleKeys(late, side * a * p.headDeg * 0.8 * cwSign(ctx.m, head)));
    const face = ctx.m.parts.get('face');
    if (face) addTranslate(ctx, face, side * a * p.parallaxPx * 0.3, a * p.parallaxPx * 0.6, late);
    lids(ctx, b, 1 - 0.55 * a, env);
    faceOptional(ctx, b, () => applyPose(ctx, paramPose(ctx, b, 'mouth_open', 0.3), env), 'parted lips');
    return env.end + 0.2;
  },
});

registerVerb({
  name: 'squirm',
  summary: 'Slow restless twisting of the hips and chest (seeded, so it is the same every compile).',
  fields: { amount: 'default small', for: 'seconds, or "all" (default 3)', rate: 'twists per second (default 0.7)' },
  run(ctx, b) {
    const span = b.span(ctx, 3);
    const whole = b.beat.for === 'all';
    const rate = b.num('rate', 0.7, 0.1, 4);
    const a = b.amount('amount', 0.3);
    const r = rng(0x5eed ^ (ctx.index * 104729));
    // Two sines per channel with whole-cycle periods when looping, random phases.
    const wave = (k: number) => {
      const f1 = whole ? Math.max(1, Math.round(span * rate)) / span : rate;
      const f2 = whole ? Math.max(1, Math.round(span * rate * 1.7)) / span : rate * 1.7;
      const p1 = r(), p2 = r();
      const keys: Keyframe[] = [];
      const n = Math.max(4, Math.ceil(span * 30));
      const fade = whole ? 0 : Math.min(0.5, span / 4);
      for (let i = 0; i <= n; i++) {
        const u = (span * i) / n;
        const env = fade ? smooth(Math.min(u / fade, (span - u) / fade)) : 1;
        keys.push({ t: b.t + u, v: k * env * (0.65 * Math.sin(2 * Math.PI * (f1 * u + p1)) + 0.35 * Math.sin(2 * Math.PI * (f2 * u + p2))) });
      }
      return keys;
    };
    const p = ctx.m.profile;
    const hip = partBone(ctx.m, 'hip'), chest = partBone(ctx.m, 'chest');
    ctx.acc.add(hip, 'rotation', wave(a * p.chestDeg * 0.8 * cwSign(ctx.m, hip)));
    addTranslate(ctx, hip, a * p.hipPx * 0.6, 0, wave(1));
    ctx.acc.add(chest, 'rotation', wave(a * p.chestDeg * cwSign(ctx.m, chest)));
    return b.t + span;
  },
});

registerVerb({
  name: 'dazed',
  summary: 'An unfocused look: lids half down, the eyes drift slowly, the head sways a little.',
  fields: { amount: 'default medium', for: 'seconds (default 3)' },
  run(ctx, b) {
    const span = b.span(ctx, 3);
    const a = b.amount();
    const env = envelope(b.t, { attack: 0.4, hold: Math.max(0, span - 0.8), release: 0.4, anticipate: 0, overshoot: 0 });
    lids(ctx, b, 1 - 0.45 * a, env);
    const r = rng(0xda2ed ^ (ctx.index * 31));
    // Slow drift: a few held gaze points with soft moves between them.
    let t = b.t + 0.3;
    while (t < b.t + span - 0.9) {
      const hold = 0.6 + r() * 0.6;
      const drift = envelope(t, { attack: 0.35, hold, release: 0.35, anticipate: 0, overshoot: 0 });
      const x = (r() * 2 - 1) * 0.5 * a, y = (0.2 + r() * 0.4) * a;
      faceOptional(ctx, b, () => {
        applyPose(ctx, paramPose(ctx, b, 'eye_x', x), drift);
        applyPose(ctx, paramPose(ctx, b, 'eye_y', y), drift);
      }, 'eye drift');
      t = drift.end;
    }
    const head = partBone(ctx.m, 'head');
    ctx.acc.add(head, 'rotation', scaleKeys(oscillation(b.t, span, Math.max(1.2, span / 2), span / 3), a * ctx.m.profile.headDeg * 0.25 * cwSign(ctx.m, head)));
    return b.t + span;
  },
});

registerVerb({
  name: 'eyes_roll',
  summary: 'Eyes roll up with the lids half down; hold, return.',
  fields: { amount: 'default large', ...TIMING },
  run(ctx, b) {
    const a = b.amount('amount', 0.8);
    const env = envelope(b.t, b.envelope({ attack: 0.3, hold: 1, release: 0.4 }));
    applyPose(ctx, paramPose(ctx, b, 'eye_y', a), env);
    lids(ctx, b, 1 - 0.4 * a, env);
    faceOptional(ctx, b, () => applyPose(ctx, paramPose(ctx, b, 'mouth_open', Math.max(0.3, 0.5 * a)), env), 'open mouth');
    return env.end;
  },
});

registerVerb({
  name: 'phase',
  gain: (beats) => phaseGain(beats),
  summary: 'Scale the strength of every other beat inside a window: build (0.4 -> 1), peak (1 -> 1.35), release (1 -> 0.4), or from/to.',
  fields: { for: 'seconds (default 2)', shape: 'build | peak | release', from: 'strength at the start (0..2)', to: 'strength at the end (0..2)' },
  // The compiler reads phase beats before the others (see phaseGain); running one adds nothing.
  run(_ctx, b) {
    b.oneOf('shape', ['build', 'peak', 'release'] as const, 'build');
    b.num('from', 1, 0, 2);
    b.num('to', 1, 0, 2);
    return b.t + b.num('for', 2, 0.05, 3600);
  },
});

const SHAPES = { build: [0.4, 1], peak: [1, 1.35], release: [1, 0.4] } as const;

/** Strength multiplier at time t from the script's phase beats (1 outside every window). */
export function phaseGain(beats: readonly Beat[]): ((t: number) => number) | undefined {
  const windows = beats.filter((x) => x.do === 'phase').map((x) => {
    const shape = typeof x.shape === 'string' && x.shape in SHAPES ? SHAPES[x.shape as keyof typeof SHAPES] : [1, 1];
    const num = (v: unknown, d: number) => (typeof v === 'number' && Number.isFinite(v) ? Math.max(0, Math.min(2, v)) : d);
    const span = typeof x.for === 'number' && x.for > 0 ? x.for : 2;
    return { t0: x.t, t1: x.t + span, from: num(x.from, shape[0]), to: num(x.to, shape[1]) };
  });
  if (!windows.length) return undefined;
  return (t) => {
    let g = 1;
    for (const w of windows) if (t >= w.t0 && t <= w.t1) g *= w.from + (w.to - w.from) * smooth((t - w.t0) / (w.t1 - w.t0 || 1));
    return g;
  };
}

/** A stable 32-bit seed from a string (FNV-1a), so a tier's detail compiles the same every time. */
export function seedOf(text: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < text.length; i++) { h ^= text.charCodeAt(i); h = Math.imul(h, 0x01000193); }
  return h >>> 0;
}

const at2 = (x: number) => Math.round(x * 100) / 100;

const flag = (b: BeatReader, f: string): boolean => {
  const v = b.beat[f];
  if (v === undefined) return true;
  if (typeof v !== 'boolean') b.fail(`"${f}" must be true or false`);
  return v as boolean;
};

registerVerb({
  name: 'react',
  summary: 'The face of a scene at a heat level, held for a while (or the whole loop): lids lower, lips part, brows lift, blinks get slower, the gaze drifts at high levels. A whole loop starts and ends on the same face.',
  fields: {
    level: '0..1 (default 0.5)', for: 'seconds, or "all" (default 3)', seed: 'text that picks the blink times (default the beat\'s place)',
    lids: 'true | false (default true)', blink: 'true | false (default true)', mouth: 'true | false (default true)',
    brows: 'true | false (default true)', gaze: 'true | false: drift at level 0.6 and up (default true)',
  },
  run(ctx, b) {
    const level = b.num('level', 0.5, 0, 1);
    const whole = b.beat.for === 'all';
    const span = b.span(ctx, 3);
    const t0 = b.t, t1 = b.t + span;
    const seed = b.beat.seed;
    if (seed !== undefined && typeof seed !== 'string') b.fail('"seed" must be text');
    const r = rng(seedOf(typeof seed === 'string' ? seed : `react:${ctx.index}`));
    // The held shape: flat over a whole loop (equal at both ends), else eased in and out.
    const edge = whole ? 0 : Math.min(0.3, span / 4);
    const hold: Keyframe[] = whole
      ? [{ t: t0, v: 1 }, { t: t1, v: 1 }]
      : [{ t: t0, v: 0, curve: EASE }, { t: t0 + edge, v: 1, curve: 'linear' }, { t: t1 - edge, v: 1, curve: EASE }, { t: t1, v: 0 }];
    const held = (keys: Keyframe[]) => ({ keys, end: t1, peak: t0 + edge, releaseAt: whole ? Infinity : t1 - edge });

    // Blinks: fewer and lazier as the level rises; none within reach of the loop's seam.
    const blinks: ReturnType<typeof envelope>[] = [];
    if (flag(b, 'blink')) {
      const gap = 2.6 + 2.2 * level;
      const close = at2(0.07 + 0.05 * level), shut = at2(0.04 + 0.12 * level), open = at2(0.16 + 0.22 * level);
      const lo = t0 + edge + 0.25, hi = t1 - edge - 0.25 - (close + shut + open);
      // Times on whole hundredths: layer swaps are keyed at rounded times (older Lithe compared
      // them unrounded and could leave the closed eyes showing).
      const at = (x: number) => Math.round(x * 100) / 100;
      let t = at(lo + r() * Math.min(gap, Math.max(0, hi - lo)) * 0.6);
      while (t <= hi) {
        blinks.push(envelope(t, { attack: close, hold: shut, release: open, anticipate: 0, overshoot: 0 }));
        t = at(blinks[blinks.length - 1].end + gap * (0.7 + r() * 0.6));
      }
    }
    if (flag(b, 'blink') && !blinks.length) ctx.notes.push(`react: no blink fits in ${span.toFixed(2)} s, so this stretch has none`);
    // The lids' held shape dips to 0 under each blink, so held + blink adds up to fully closed.
    const lidKeys: Keyframe[] = [...hold];
    for (const e of blinks) for (const k of e.keys) lidKeys.push({ t: k.t, v: 1 - k.v, curve: k.curve });
    lidKeys.sort((a, c) => a.t - c.t);
    const lidOpen = 1 - 0.45 * level;
    if (flag(b, 'lids') && level > 0.05) {
      faceOptional(ctx, b, () => {
        for (const s of ['l', 'r']) {
          const pose = paramPose(ctx, b, `eye_open_${s}`, lidOpen);
          if (!pose.bones.length && !pose.layers.some((l) => l.visible !== undefined && l.visible !== (ctx.m.rig.layers.find((x) => x.name === l.layer)?.visible !== false))) {
            ctx.notes.push('react: this rig cannot show half-closed eyes (no lid travel or half-lid art), so the lids stay open');
            break;
          }
          applyPose(ctx, pose, held(blinks.length ? lidKeys : hold));
        }
      }, 'lowered lids');
    }
    for (const e of blinks) faceOptional(ctx, b, () => { for (const s of ['l', 'r']) applyPose(ctx, paramPose(ctx, b, `eye_open_${s}`, 0), e); }, 'blinks');
    if (flag(b, 'mouth') && level > 0.05) faceOptional(ctx, b, () => applyPose(ctx, paramPose(ctx, b, 'mouth_open', 0.08 + 0.42 * level), held(hold)), 'parted lips');
    if (flag(b, 'brows') && level > 0.05) {
      faceOptional(ctx, b, () => { for (const s of ['l', 'r']) applyPose(ctx, paramPose(ctx, b, `brow_${s}`, 0.4 * level), held(hold)); }, 'lifted brows');
    }
    if (flag(b, 'gaze') && level >= 0.6) {
      const a = (level - 0.5) * 2;
      let t = t0 + edge + 0.3;
      while (t < t1 - edge - 1.2) {
        const drift = envelope(t, { attack: 0.4, hold: 0.5 + r() * 0.5, release: 0.4, anticipate: 0, overshoot: 0 });
        if (drift.end > t1 - edge - 0.1) break;
        const x = (r() * 2 - 1) * 0.35 * a, y = (0.15 + r() * 0.35) * a;
        faceOptional(ctx, b, () => {
          applyPose(ctx, paramPose(ctx, b, 'eye_x', x), drift);
          applyPose(ctx, paramPose(ctx, b, 'eye_y', y), drift);
        }, 'gaze drift');
        t = drift.end + 0.3 + r() * 0.6;
      }
    }
    return t1;
  },
});
