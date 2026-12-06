// Contact: one character's hand held on another character's body. A target bone rides on the
// other character's bone, and IK on the arm reaches for it, so the hand stays on as the other
// character moves. Without "at" the hand stays where it is at setup; with "at" the arm reaches
// to that point.

import { resolve } from 'node:path';
import { applyAnimation } from '@lithe/core/animation';
import { buildArmContactPinOps } from '@lithe/core/contactPin';
import type { EditOp } from '@lithe/core/edit/types';
import { Skeleton } from '@lithe/core/skeleton';
import type { RigData } from '@lithe/core/types';
import type { PluginHost } from '@lithe/plugins/api';
import { readCast, writeCast } from './config';
import { ownerOf } from './names';

export interface ContactInput {
  /** Name for the pin (default "<who>_<side>_on_<bone>"). */
  name?: string;
  /** Whose hand. */
  who: string;
  side: 'l' | 'r';
  /** The scene bone the hand holds on to, e.g. "b.hip" (another character's, or its own). */
  on: string;
  /** Where, in scene pixels (default: where the hand is at setup). */
  at?: [number, number];
  /** IK mix 0..1 (default 1). */
  mix?: number;
  /** A scene clip to check reach through (default: setup only). */
  check?: string;
}

const ARM = {
  upperArm: /^(upper_?arm|up_?arm|arm)_?([lr])$/i,
  forearm: /^(fore_?arm|lower_?arm)_?([lr])$/i,
  hand: /^(hand|wrist)_?([lr])$/i,
};

function armBones(rig: RigData, who: string, side: 'l' | 'r'): { upperArm: string; forearm: string; hand: string } {
  const find = (re: RegExp, role: string) => {
    const hits = rig.bones.filter((b) => {
      if (!b.name.startsWith(`${who}.`)) return false;
      const m = re.exec(b.name.slice(who.length + 1));
      return !!m && m[2].toLowerCase() === side;
    });
    if (hits.length !== 1) throw new Error(`"${who}" has ${hits.length ? 'several' : 'no'} ${role} bone for side ${side} (looked for names like ${role}_${side})`);
    return hits[0].name;
  };
  return { upperArm: find(ARM.upperArm, 'upper_arm'), forearm: find(ARM.forearm, 'forearm'), hand: find(ARM.hand, 'hand') };
}

/** Bones a physics constraint moves (the bone and everything under it). */
function physicsDriven(rig: RigData): Set<string> {
  const out = new Set((rig.physics ?? []).map((p) => p.bone));
  for (const b of rig.bones) if (b.parent && out.has(b.parent)) out.add(b.name);
  return out;
}

export function reachReport(rig: RigData, chain: [string, string], target: string, clip?: string, steps = 24): { worst: number; at: number } {
  const sk = new Skeleton(rig);
  const i = (n: string) => rig.bones.findIndex((b) => b.name === n);
  const [u, f, t] = [i(chain[0]), i(chain[1]), i(target)];
  const length = (k: number) => { const m = sk.world[k]; return Math.hypot(m[0], m[1]) * rig.bones[k].length; };
  const measure = () => {
    sk.updateWorldTransforms();
    const reach = length(u) + length(f);
    const d = Math.hypot(sk.world[t][4] - sk.world[u][4], sk.world[t][5] - sk.world[u][5]);
    return d / (reach || 1);
  };
  const anim = clip ? rig.animations.find((a) => a.name === clip) : undefined;
  if (clip && !anim) throw new Error(`no clip "${clip}" to check`);
  if (!anim) { sk.setToSetupPose(); return { worst: measure(), at: 0 }; }
  let worst = 0, at = 0;
  for (let s = 0; s <= steps; s++) {
    const time = (anim.duration * s) / steps;
    applyAnimation(sk, anim, time);
    const r = measure();
    if (r > worst) { worst = r; at = time; }
  }
  return { worst, at };
}

export function addContact(host: PluginHost, rigPath: string, input: ContactInput): { name: string; bone: string; ik: string; notes: string[]; warnings: string[]; backupId?: string } {
  const abs = resolve(rigPath);
  const config = readCast(abs);
  const cast = config.cast.map((c) => c.who);
  const rig = host.readRig(abs);
  if (!cast.includes(input.who)) throw new Error(`"${input.who}" is not in the cast (${cast.join(', ')})`);
  if (input.side !== 'l' && input.side !== 'r') throw new Error('side must be "l" or "r"');
  if (!rig.bones.some((b) => b.name === input.on)) throw new Error(`no bone "${input.on}" (scene bones are "<who>.<bone>")`);
  const owner = ownerOf(input.on, cast);
  if (!owner) throw new Error(`"${input.on}" belongs to no character`);
  if (physicsDriven(rig).has(input.on)) throw new Error(`"${input.on}" is moved by physics, so a hand on it would shake with it; hold its parent instead`);
  const arm = armBones(rig, input.who, input.side);
  const name = input.name ?? `${input.who}_${input.side}_on_${input.on.replace(/\./g, '_')}`;
  if (!/^[A-Za-z0-9_-]+$/.test(name)) throw new Error('"name" must be letters, digits, _ or -');
  if (config.contacts?.[name]) throw new Error(`there is already a contact "${name}"; remove it first`);
  const built = buildArmContactPinOps(rig, { side: input.side, anchor: input.on, ...arm, mix: input.mix ?? 1 });
  // The target rides on the other character, so it lives in that character's namespace; the IK
  // is the arm owner's. Both get the contact's name.
  const bone = `${owner}.contact_${name}`;
  const ik = `${input.who}.contact_${name}`;
  const ops: EditOp[] = built.ops.map((op) => {
    if (op.op === 'add-bone') return { ...op, name: bone, ...(input.at ? { origin: input.at } : {}) };
    if (op.op === 'add-ik') return { ...op, name: ik, target: bone };
    return op;
  });
  if (input.at && !(Array.isArray(input.at) && input.at.length === 2 && input.at.every(Number.isFinite))) throw new Error('"at" must be [x, y] in scene pixels');
  const dry = host.applyOps(abs, ops, { dryRun: true });
  const warnings: string[] = [];
  const notes: string[] = [`${arm.hand} holds on to ${input.on}${input.at ? ` at ${input.at.join(', ')}` : ' where it is at setup'}`];
  const setup = reachReport(dry.rig, [arm.upperArm, arm.forearm], bone);
  if (setup.worst > 1.001) warnings.push(`at setup the arm reaches only ${(100 / setup.worst).toFixed(0)}% of the way; move the characters closer or pick a nearer "at"`);
  if (input.check) {
    const r = reachReport(dry.rig, [arm.upperArm, arm.forearm], bone, input.check);
    if (r.worst > 1.001) warnings.push(`in "${input.check}" the hand falls short at ${r.at.toFixed(2)} s (the arm reaches ${(100 / r.worst).toFixed(0)}% of the way)`);
    else notes.push(`the arm reaches all through "${input.check}" (at most ${(r.worst * 100).toFixed(0)}% of its length)`);
  }
  const result = host.applyOps(abs, ops);
  config.contacts = { ...(config.contacts ?? {}), [name]: { bone, ik, hand: arm.hand, on: input.on } };
  writeCast(abs, config);
  return { name, bone, ik, notes, warnings: [...warnings, ...result.warnings.filter((w) => !/is hidden, no skin shows it/.test(w))], ...(result.backupId ? { backupId: result.backupId } : {}) };
}

export function removeContact(host: PluginHost, rigPath: string, name: string): { changes: string[] } {
  const abs = resolve(rigPath);
  const config = readCast(abs);
  const c = config.contacts?.[name];
  if (!c) throw new Error(`no contact "${name}"`);
  const rig = host.readRig(abs);
  const ops: EditOp[] = [];
  if (rig.ik?.some((x) => x.name === c.ik)) ops.push({ op: 'remove-ik', name: c.ik });
  if (rig.bones.some((b) => b.name === c.bone)) ops.push({ op: 'remove-bone', name: c.bone });
  const r = ops.length ? host.applyOps(abs, ops) : { changes: [] };
  delete config.contacts![name];
  writeCast(abs, config);
  return { changes: r.changes };
}
