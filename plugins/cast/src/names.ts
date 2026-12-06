// Names: every name in a rig, and every place one is referenced, renamed in one pass. A scene
// holds each character under its own namespace ("<who>.<name>"), so two characters with a bone
// called "head" never collide. Kept as one explicit walk over the rig format so nothing is missed:
// the tests check that no bare source name survives a prefix and that stripping gives the source
// back exactly.

import type { RigData } from '@lithe/core/types';

export type NameKind =
  | 'bone' | 'layer' | 'animation' | 'parameter' | 'skin' | 'path' | 'constraint'
  | 'clip' | 'point' | 'box' | 'event' | 'warp';

export type Renamer = (kind: NameKind, name: string) => string;

/** A deep copy of the rig with every name and reference passed through `rename`, and every file path through `file`. */
export function renameAll(src: RigData, rename: Renamer, file: (path: string) => string = (p) => p): RigData {
  const rig = structuredClone(src);
  const b = (n: string) => rename('bone', n);
  const l = (n: string) => rename('layer', n);
  const a = (n: string) => rename('animation', n);
  const c = (n: string) => rename('constraint', n);
  for (const x of rig.bones) { x.name = b(x.name); if (x.parent) x.parent = b(x.parent); }
  for (const x of rig.layers) { x.name = l(x.name); x.image = file(x.image); x.bones = x.bones.map(b); }
  for (const x of rig.animations) {
    x.name = a(x.name);
    for (const t of x.tracks) t.bone = b(t.bone);
    if (x.mask) {
      if (x.mask.bones) x.mask.bones = x.mask.bones.map(b);
      if (x.mask.layers) x.mask.layers = x.mask.layers.map(l);
    }
    for (const t of x.constraintTracks ?? []) t.constraint = c(t.constraint);
    for (const t of x.deforms ?? []) t.layer = l(t.layer);
    for (const t of x.layerTracks ?? []) t.layer = l(t.layer);
    for (const k of x.drawOrder ?? []) k.order = k.order.map(l);
    for (const k of x.events ?? []) k.event = rename('event', k.event);
    if (x.warps) x.warps = Object.fromEntries(Object.entries(x.warps).map(([n, t]) => [rename('warp', n), t]));
  }
  for (const x of rig.parameters ?? []) { x.name = rename('parameter', x.name); x.animation = a(x.animation); }
  for (const x of rig.skins ?? []) {
    x.name = rename('skin', x.name);
    x.layers = Object.fromEntries(Object.entries(x.layers).map(([n, o]) => [l(n), o.image ? { ...o, image: file(o.image) } : o]));
  }
  for (const x of rig.paths ?? []) { x.name = rename('path', x.name); for (const p of x.points) p.bone = b(p.bone); }
  for (const x of rig.pathConstraints ?? []) { x.name = c(x.name); x.path = rename('path', x.path); x.bones = x.bones.map(b); }
  for (const x of rig.ik ?? []) { x.name = c(x.name); x.bones = x.bones.map(b); x.target = b(x.target); }
  for (const x of rig.follows ?? []) { x.name = c(x.name); x.bones = x.bones.map(b); x.target = b(x.target); }
  for (const x of rig.transforms ?? []) { x.name = c(x.name); x.bone = b(x.bone); x.target = b(x.target); }
  for (const x of rig.physics ?? []) { x.name = c(x.name); x.bone = b(x.bone); }
  for (const x of rig.clips ?? []) { x.name = rename('clip', x.name); for (const p of x.points) p.bone = b(p.bone); x.layers = x.layers.map(l); }
  for (const x of rig.points ?? []) { x.name = rename('point', x.name); x.bone = b(x.bone); }
  for (const x of rig.boundingBoxes ?? []) {
    x.name = rename('box', x.name);
    for (const p of x.points) p.bone = b(p.bone);
    if (x.tap) { x.tap.anims = x.tap.anims.map(a); if (x.tap.next) x.tap.next = a(x.tap.next); }
  }
  for (const x of rig.events ?? []) { x.name = rename('event', x.name); if (x.audio) x.audio = file(x.audio); }
  for (const x of rig.warps ?? []) { x.name = rename('warp', x.name); if (x.parent) x.parent = b(x.parent); x.layers = x.layers.map(l); }
  return rig;
}

/** Characters' ids: short, letters and digits, so "<who>.<name>" reads well and parses back. */
export const WHO = /^[A-Za-z][A-Za-z0-9]{0,15}$/;

/** The rig with every name under "<who>." and every file under "<who>/". */
export function prefixRig(rig: RigData, who: string): RigData {
  return renameAll(rig, (_k, n) => `${who}.${n}`, (p) => `${who}/${p}`);
}

/** Undo prefixRig: names and files that carry the prefix lose it; others are left alone. */
export function stripRig(rig: RigData, who: string): RigData {
  const strip = (n: string) => (n.startsWith(`${who}.`) ? n.slice(who.length + 1) : n);
  return renameAll(rig, (_k, n) => strip(n), (p) => (p.startsWith(`${who}/`) ? p.slice(who.length + 1) : p));
}

/** Every name the rig defines, by kind (what renameAll renames at its definition). */
export function definedNames(rig: RigData): Map<string, NameKind> {
  const out = new Map<string, NameKind>();
  const add = (k: NameKind, list: { name: string }[] | undefined) => { for (const x of list ?? []) out.set(x.name, k); };
  add('bone', rig.bones); add('layer', rig.layers); add('animation', rig.animations); add('parameter', rig.parameters);
  add('skin', rig.skins); add('path', rig.paths); add('constraint', rig.pathConstraints); add('constraint', rig.ik);
  add('constraint', rig.follows); add('constraint', rig.transforms); add('constraint', rig.physics); add('clip', rig.clips);
  add('point', rig.points); add('box', rig.boundingBoxes); add('event', rig.events); add('warp', rig.warps);
  return out;
}

/** Whose namespace a scene name is in ("a.head" -> "a"; a character's own root bone is just "a"). */
export function ownerOf(name: string, cast: readonly string[]): string | undefined {
  const dot = name.indexOf('.');
  const head = dot < 0 ? name : name.slice(0, dot);
  return cast.includes(head) ? head : undefined;
}
