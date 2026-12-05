import { sampleIkFlag, sampleMix } from '@lithe/core/constraintTracks';
import { bezierToAbsolute } from './spine-export-math';
import { FOLLOW_MIX_PROPERTIES, type AnimationData, type ConstraintTrack, type RigData } from '@lithe/core/types';

type Json = Record<string, unknown>;
type Segment = 'linear' | 'stepped' | 'split-bezier' | [number, number, number, number];
const SUBDIVISIONS = 12;

function segment(track: ConstraintTrack | undefined, a: number, b: number): Segment {
  if (!track?.keys.length) return 'linear';
  if (track.keys[0].t === b) return 'stepped'; // Entering the timeline from setup is a jump.
  let lo = 0, hi = track.keys.length;
  while (lo < hi) {
    const mid = (lo + hi) >>> 1;
    if (track.keys[mid].t < b) lo = mid + 1;
    else hi = mid;
  }
  if (lo === 0 || lo === track.keys.length) return 'linear';
  const left = track.keys[lo - 1], right = track.keys[lo];
  const curve = left.curve;
  if (!Array.isArray(curve)) return curve ?? 'linear';
  return left.t === a && right.t === b ? bezierToAbsolute(curve, a, left.v, b, right.v) : 'split-bezier';
}

/** Merge independent absolute mix channels onto Spine's common frame times. */
function constraintFrames(
  tracks: (ConstraintTrack | undefined)[], defaults: number[], fields: string[],
  flagTimes: number[], extra: (time: number) => Json, warn: () => void,
): Json[] {
  const times = [...new Set([...tracks.flatMap((track) => track?.keys.map((key) => key.t) ?? []), ...flagTimes])].sort((a, b) => a - b);
  const valueAt = (c: number, t: number) => sampleMix(tracks[c]?.keys, t, defaults[c]);
  const frame = (t: number): Json => {
    const result: Json = { time: t, ...extra(t) };
    fields.forEach((field, c) => { result[field] = valueAt(c, t); });
    return result;
  };
  const out: Json[] = [];
  let approximate = false;
  for (let i = 0; i < times.length; i++) {
    const a = times[i], b = times[i + 1], key = frame(a);
    out.push(key);
    if (b === undefined) break;
    const segments = tracks.map((track) => segment(track, a, b));
    const moving = segments.filter((s, c) => s === 'split-bezier' || valueAt(c, a) !== valueAt(c, b));
    if (segments.includes('stepped') && moving.every((s) => s === 'stepped')) key.curve = 'stepped';
    else if (moving.includes('split-bezier') || moving.includes('stepped')) {
      approximate = true;
      for (let j = 1; j < SUBDIVISIONS; j++) out.push(frame(a + (b - a) * j / SUBDIVISIONS));
      if (moving.includes('stepped')) {
        // A shared curve cannot both ramp and step. Keep the ramp across the jump short.
        out.push(frame(b - Math.min((b - a) / 24, Math.max(1e-6, b * 2e-7))));
      }
    } else if (moving.some(Array.isArray)) {
      const linear = (v0: number, v1: number) => bezierToAbsolute([1 / 3, 1 / 3, 2 / 3, 2 / 3], a, v0, b, v1);
      const channels = segments.map((s, c) => Array.isArray(s) ? s : linear(valueAt(c, a), valueAt(c, b)));
      // The second IK Bézier component is softness, which L2D omits.
      if (fields.length === 1) channels.push(linear(0, 0));
      channels.flat().forEach((v, c) => { key[c === 0 ? 'curve' : `c${c + 1}`] = v; });
    }
  }
  if (approximate) warn();
  return out;
}

export function constraintTimelines(rig: RigData, anim: AnimationData, warnings: string[]): Json {
  const tracks = anim.constraintTracks ?? [];
  const ik: Record<string, Json[]> = Object.create(null);
  const transform: Record<string, Json[]> = Object.create(null);
  const warn = (name: string) => () => warnings.push(`Animation "${anim.name}": constraint "${name}" curves approximated with linear sub-keys to combine channels on shared Spine key times.`);
  for (const c of rig.ik ?? []) {
    const track = tracks.find((t) => t.constraint === c.name && t.prop === 'mix');
    if (!track) continue;
    const flags = track.flags;
    const frames = constraintFrames([track], [c.mix], ['mix'], flags?.map((key) => key.t) ?? [], (t) => ({
      bendPositive: (sampleIkFlag(flags, t, 'bend') ?? c.bend) === -1,
      stretch: sampleIkFlag(flags, t, 'stretch') ?? c.stretch ?? false,
      compress: sampleIkFlag(flags, t, 'compress') ?? c.compress ?? false,
    }), warn(c.name));
    if (frames.length) ik[c.name] = frames;
  }
  for (const c of rig.follows ?? []) {
    const channels = FOLLOW_MIX_PROPERTIES.map((prop) => tracks.find((t) => t.constraint === c.name && t.prop === prop));
    const frames = constraintFrames(channels, FOLLOW_MIX_PROPERTIES.map((prop) => c.mix[prop]),
      ['mixRotate', 'mixX', 'mixY', 'mixScaleX', 'mixScaleY', 'mixShearY'], [], () => ({}), warn(c.name));
    if (frames.length) transform[c.name] = frames;
  }
  return { ...(Object.keys(ik).length ? { ik } : {}), ...(Object.keys(transform).length ? { transform } : {}) };
}
