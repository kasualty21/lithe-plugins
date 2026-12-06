/**
 * Writer for Spine 4.0.x and 4.1.x binary skeleton files (.skel): the inverse of `readSpine40Binary`
 * in `spine-40-binary.ts`. Takes a document in the reader's JSON-shaped form and lays it out exactly as the
 * reader reads it (same field order, same 4.0 / 4.1 differences). Pure: uses no Node APIs.
 *
 * Written from the public Spine binary format description and our own reader only (clean-room).
 *
 * Byte-exact output: for a document returned by `readSpine40Binary` (the same object, edited or not) the writer
 * reuses `spineBinaryLayout(doc)`: the original shared-string table (a string listed twice is referenced by its
 * last copy, as Spine's exporter does), declared timeline counts, and the file order of name-keyed records.
 * Documents from elsewhere (e.g. parsed from JSON) get a table in first-use order and JS key order.
 *
 * 4.1 attachment timelines: the reader mirrors deform keys in both `deform` and `attachments[..].deform`.
 * The writer follows `attachments` for order and sequence keys, but takes deform keys from `deform` when both
 * hold them: edit deform keys in `deform`, and delete a deform timeline from both places.
 */

import type { SpineAnimation, SpineAttachment, SpineDocument, SpineKey } from './spine-40-binary';
import { spineBinaryLayout } from './spine-40-binary';

export interface WriteSpineBinaryOptions {
  /** Target version, e.g. "4.0.47" or "4.1.20". Defaults to `doc.skeleton.spine`. */
  version?: string;
  /** Write nonessential data (fps, images/audio paths, bone/attachment colours, mesh edges and size). Defaults to whether the document has `skeleton.fps`. */
  nonessential?: boolean;
  /**
   * Initial shared-string table, in order (strings the document no longer uses are kept; new ones are appended
   * in first-use order). Defaults to the table of the file the document was read from, when known.
   */
  strings?: readonly string[];
}

const BLEND = ['normal', 'additive', 'multiply', 'screen'];
const INHERIT = ['normal', 'onlyTranslation', 'noRotationOrReflection', 'noScale', 'noScaleOrReflection'];
const POSITION_MODE = ['fixed', 'percent'];
const SPACING_MODE = ['length', 'fixed', 'percent'];
const SEQUENCE_MODE = ['hold', 'once', 'loop', 'pingpong', 'onceReverse', 'loopReverse', 'pingpongReverse'];
const ROTATE_MODE = ['tangent', 'chain', 'chain scale'];
const BONE_TYPES = ['rotate', 'translate', 'translatex', 'translatey', 'scale', 'scalex', 'scaley', 'shear', 'shearx', 'sheary'] as const;
const SLOT_TYPES_40 = ['attachment', 'rgba', 'rgb', 'alpha', 'rgba2', 'rgb2'];
const SLOT_TYPES_41 = ['attachment', 'rgba', 'rgb', 'rgba2', 'rgb2', 'alpha'];

class Output {
  private buf = new Uint8Array(1 << 16);
  private view = new DataView(this.buf.buffer);
  length = 0;

  private ensure(extra: number): void {
    if (this.length + extra <= this.buf.length) return;
    let size = this.buf.length * 2;
    while (size < this.length + extra) size *= 2;
    const next = new Uint8Array(size);
    next.set(this.buf.subarray(0, this.length));
    this.buf = next;
    this.view = new DataView(next.buffer);
  }

  byte(value: number): void { this.ensure(1); this.buf[this.length++] = value & 255; }
  sbyte(value: number): void { this.byte(value < 0 ? value + 256 : value); }
  bool(value: boolean): void { this.byte(value ? 1 : 0); }
  uint32(value: number): void { this.ensure(4); this.view.setUint32(this.length, value >>> 0); this.length += 4; }
  int32(value: number): void { this.ensure(4); this.view.setInt32(this.length, value | 0); this.length += 4; }
  short(value: number): void { this.byte(value >> 8); this.byte(value); }

  float(value: number): void {
    if (!Number.isFinite(value)) throw new Error(`Cannot write non-finite float ${value}`);
    this.ensure(4); this.view.setFloat32(this.length, value); this.length += 4;
  }

  floats(values: readonly number[]): void { for (const v of values) this.float(v); }

  /** Unsigned varint; negative values are written as their 32-bit two's complement (5 bytes). */
  uint(value: number): void {
    if (!Number.isInteger(value)) throw new Error(`Cannot write non-integer varint ${value}`);
    let v = value < 0 ? value >>> 0 : value;
    if (v > 0xffffffff) throw new Error(`Varint ${value} out of range`);
    while (v >= 128) { this.byte((v % 128) | 128); v = Math.floor(v / 128); }
    this.byte(v);
  }

  /** Zig-zag signed varint. */
  sint(value: number): void { this.uint(value >= 0 ? value * 2 : -value * 2 - 1); }

  string(value: string | null | undefined): void {
    if (value === null || value === undefined) { this.uint(0); return; }
    const bytes = new TextEncoder().encode(value);
    this.uint(bytes.length + 1);
    this.bytes(bytes);
  }

  bytes(bytes: Uint8Array): void { this.ensure(bytes.length); this.buf.set(bytes, this.length); this.length += bytes.length; }
  result(): Uint8Array { return this.buf.slice(0, this.length); }
}

const num = (value: unknown, fallback: number): number => (typeof value === 'number' ? value : fallback);

function parseHex(value: unknown, digits: 6 | 8, fallback: number, label: string): number {
  if (value === undefined || value === null) return fallback;
  if (typeof value !== 'string' || !new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(value)) {
    throw new Error(`Invalid ${label} colour ${JSON.stringify(value)} (expected ${digits} hex digits)`);
  }
  return parseInt(value, 16) >>> 0;
}

function indexer(names: readonly string[], label: string): (name: unknown) => number {
  const map = new Map<string, number>();
  names.forEach((name, i) => { if (!map.has(name)) map.set(name, i); });
  return name => {
    const index = typeof name === 'string' ? map.get(name) : undefined;
    if (index === undefined) throw new Error(`Unknown ${label} ${JSON.stringify(name)}`);
    return index;
  };
}

function pick<T>(list: readonly T[], value: unknown, label: string): number {
  const index = list.indexOf(value as T);
  if (index < 0) throw new Error(`Invalid ${label} ${JSON.stringify(value)}`);
  return index;
}

/** Write a Spine 4.0.x / 4.1.x binary skeleton from a document in the shape `readSpine40Binary` produces. */
export function writeSpineBinary(doc: SpineDocument, opts: WriteSpineBinaryOptions = {}): Uint8Array {
  const version = opts.version ?? doc.skeleton.spine;
  if (!/^4\.[01]\.\d+$/.test(version)) throw new Error(`Unsupported Spine binary version "${version}"; only 4.0.x and 4.1.x can be written`);
  const v41 = version.startsWith('4.1.');
  const nonessential = opts.nonessential ?? doc.skeleton.fps !== undefined;
  const layout = spineBinaryLayout(doc);
  /** `Object.entries`, in the original file's key order when the record came from the reader (integer-like keys would otherwise come first). */
  const entries = <T>(obj: Record<string, T> | undefined): Array<[string, T]> => {
    if (!obj) return [];
    const order = layout?.keyOrder.get(obj);
    if (!order) return Object.entries(obj);
    const result: Array<[string, T]> = [];
    const done = new Set<string>();
    for (const key of order) if (!done.has(key) && Object.prototype.hasOwnProperty.call(obj, key)) { done.add(key); result.push([key, obj[key]]); }
    for (const [key, value] of Object.entries(obj)) if (!done.has(key)) result.push([key, value]);
    return result;
  };

  // Shared strings: seeded with the original table (when known), extended in first-use order.
  const strings: string[] = [...(opts.strings ?? layout?.strings ?? [])];
  const stringIndex = new Map<string, number>();
  strings.forEach((s, i) => stringIndex.set(s, i));

  const body = new Output();
  const ref = (value: unknown): void => {
    if (value === undefined || value === null) { body.uint(0); return; }
    if (typeof value !== 'string') throw new Error(`Expected a string, got ${JSON.stringify(value)}`);
    let index = stringIndex.get(value);
    if (index === undefined) { index = strings.length; strings.push(value); stringIndex.set(value, index); }
    body.uint(index + 1);
  };

  const boneNames = doc.bones.map(b => b.name);
  const slotNames = doc.slots.map(s => s.name);
  const ikNames = (doc.ik ?? []).map(c => c.name);
  const transformNames = (doc.transform ?? []).map(c => c.name);
  const pathNames = (doc.path ?? []).map(c => c.name);
  const boneIndex = indexer(boneNames, 'bone');
  const slotIndex = indexer(slotNames, 'slot');
  const ikIndex = indexer(ikNames, 'IK constraint');
  const transformIndex = indexer(transformNames, 'transform constraint');
  const pathIndex = indexer(pathNames, 'path constraint');
  if (boneNames.length === 0) throw new Error('A Spine skeleton needs at least one bone');

  const color = (value: unknown, fallback: number, label: string) => body.uint32(parseHex(value, 8, fallback, label));
  const rgb = (value: unknown, label: string) => {
    const v = parseHex(value, 6, 0xffffff, label);
    body.byte(v >>> 16); body.byte(v >>> 8); body.byte(v);
  };

  // ---- bones ----
  body.uint(doc.bones.length);
  doc.bones.forEach((bone, i) => {
    body.string(bone.name);
    if (i > 0) {
      const parent = boneIndex(bone.parent);
      if (parent >= i) throw new Error(`Bone "${bone.name}" must come after its parent "${bone.parent}"`);
      body.uint(parent);
    }
    body.float(num(bone.rotation, 0)); body.float(num(bone.x, 0)); body.float(num(bone.y, 0));
    body.float(num(bone.scaleX, 1)); body.float(num(bone.scaleY, 1));
    body.float(num(bone.shearX, 0)); body.float(num(bone.shearY, 0)); body.float(num(bone.length, 0));
    body.uint(pick(INHERIT, bone.transform ?? 'normal', 'inheritance mode'));
    body.bool(!!bone.skin);
    if (nonessential) color(bone.color, 0x989898ff, 'bone');
  });

  // ---- slots ----
  body.uint(doc.slots.length);
  for (const slot of doc.slots) {
    body.string(slot.name);
    body.uint(boneIndex(slot.bone));
    color(slot.color, 0xffffffff, 'slot');
    // Dark colour: RGB in the low three bytes (the reader keeps only those), -1 for none. No dark slot occurs in the
    // test corpus, so the high byte is written as 0 to match the reader's own synthetic fixture.
    body.uint32(slot.dark === undefined ? 0xffffffff : parseHex(slot.dark, 6, 0, 'slot dark'));
    ref(slot.attachment);
    body.uint(pick(BLEND, slot.blend ?? 'normal', 'blend mode'));
  }

  // ---- constraints ----
  const ik = doc.ik ?? [];
  body.uint(ik.length);
  for (const c of ik) {
    body.string(c.name); body.uint(num(c.order, 0)); body.bool(!!c.skin);
    if (c.bones.length < 1 || c.bones.length > 2) throw new Error(`IK constraint "${c.name}" needs one or two bones`);
    body.uint(c.bones.length); for (const b of c.bones) body.uint(boneIndex(b));
    body.uint(boneIndex(c.target));
    body.float(num(c.mix, 1)); body.float(num(c.softness, 0));
    body.sbyte(c.bendPositive === false ? -1 : 1);
    body.bool(!!c.compress); body.bool(!!c.stretch); body.bool(!!c.uniform);
  }

  const transform = doc.transform ?? [];
  body.uint(transform.length);
  for (const c of transform) {
    body.string(c.name); body.uint(num(c.order, 0)); body.bool(!!c.skin);
    body.uint(c.bones.length); for (const b of c.bones) body.uint(boneIndex(b));
    body.uint(boneIndex(c.target));
    body.bool(!!c.local); body.bool(!!c.relative);
    body.floats([num(c.rotation, 0), num(c.x, 0), num(c.y, 0), num(c.scaleX, 0), num(c.scaleY, 0), num(c.shearY, 0),
      num(c.mixRotate, 1), num(c.mixX, 1), num(c.mixY, 1), num(c.mixScaleX, 1), num(c.mixScaleY, 1), num(c.mixShearY, 1)]);
  }

  const path = doc.path ?? [];
  body.uint(path.length);
  for (const c of path) {
    body.string(c.name); body.uint(num(c.order, 0)); body.bool(!!c.skin);
    body.uint(c.bones.length); for (const b of c.bones) body.uint(boneIndex(b));
    body.uint(slotIndex(c.target));
    body.uint(pick(POSITION_MODE, c.positionMode ?? 'percent', 'position mode'));
    body.uint(pick(SPACING_MODE, c.spacingMode ?? 'length', 'spacing mode'));
    body.uint(pick(ROTATE_MODE, c.rotateMode ?? 'tangent', 'rotate mode'));
    const mixX = num(c.mixX, 1);
    body.floats([num(c.rotation, 0), num(c.position, 0), num(c.spacing, 0), num(c.mixRotate, 1), mixX, num(c.mixY, mixX)]);
  }

  // ---- skins ----
  const writeVertices = (att: SpineAttachment, vertexCount: number): void => {
    const vertices = (att.vertices ?? []) as number[];
    const weighted = vertices.length !== vertexCount * 2;
    body.bool(weighted);
    if (!weighted) { body.floats(vertices); return; }
    let i = 0;
    for (let v = 0; v < vertexCount; v++) {
      const bones = vertices[i++];
      if (!Number.isInteger(bones) || i + bones * 4 > vertices.length) throw new Error('Malformed weighted vertices');
      body.uint(bones);
      for (let b = 0; b < bones; b++) {
        body.uint(vertices[i++]);
        body.float(vertices[i++]); body.float(vertices[i++]); body.float(vertices[i++]);
      }
    }
    if (i !== vertices.length) throw new Error(`Weighted vertices hold ${vertices.length - i} extra values`);
  };

  const writeSequence = (att: SpineAttachment): void => {
    const seq = att.sequence as { count: number; start: number; digits: number; setupIndex: number } | undefined;
    if (!v41) {
      if (seq) throw new Error('Attachment sequences need Spine 4.1');
      return;
    }
    body.bool(!!seq);
    if (seq) { body.uint(seq.count); body.uint(num(seq.start, 1)); body.uint(num(seq.digits, 0)); body.uint(num(seq.setupIndex, 0)); }
  };

  const writeAttachments = (attachments: SpineDocument['skins'][number]['attachments']): void => {
    const slots = entries(attachments);
    body.uint(slots.length);
    for (const [slotName, bySlot] of slots) {
      body.uint(slotIndex(slotName));
      const atts = entries(bySlot);
      body.uint(atts.length);
      for (const [key, att] of atts) {
        ref(key);
        ref(att.name ?? null);
        switch (att.type) {
          case 'region':
            body.byte(0);
            ref(att.path);
            body.floats([num(att.rotation, 0), num(att.x, 0), num(att.y, 0), num(att.scaleX, 1), num(att.scaleY, 1),
              num(att.width, 32), num(att.height, 32)]);
            color(att.color, 0xffffffff, 'region');
            writeSequence(att);
            break;
          case 'boundingbox': {
            body.byte(1);
            const vertexCount = num(att.vertexCount, 0);
            body.uint(vertexCount);
            writeVertices(att, vertexCount);
            if (nonessential) color(att.color, 0x60f000ff, 'bounding box');
            break;
          }
          case 'mesh': {
            body.byte(2);
            ref(att.path);
            color(att.color, 0xffffffff, 'mesh');
            const uvs = (att.uvs ?? []) as number[];
            const vertexCount = uvs.length / 2;
            body.uint(vertexCount);
            body.floats(uvs);
            const triangles = (att.triangles ?? []) as number[];
            body.uint(triangles.length);
            for (const t of triangles) body.short(t);
            writeVertices(att, vertexCount);
            body.uint(num(att.hull, 0));
            writeSequence(att);
            if (nonessential) {
              const edges = (att.edges ?? []) as number[];
              body.uint(edges.length);
              for (const e of edges) body.short(e);
              body.float(num(att.width, 0)); body.float(num(att.height, 0));
            }
            break;
          }
          case 'linkedmesh':
            body.byte(3);
            ref(att.path);
            color(att.color, 0xffffffff, 'linked mesh');
            ref(att.skin);
            ref(att.parent);
            body.bool(att.deform !== false);
            writeSequence(att);
            if (nonessential) { body.float(num(att.width, 0)); body.float(num(att.height, 0)); }
            break;
          case 'path': {
            body.byte(4);
            body.bool(!!att.closed); body.bool(att.constantSpeed !== false);
            const vertexCount = num(att.vertexCount, 0);
            if (vertexCount % 3 !== 0) throw new Error(`Path "${key}" vertex count ${vertexCount} is not a multiple of 3`);
            body.uint(vertexCount);
            writeVertices(att, vertexCount);
            const lengths = (att.lengths ?? []) as number[];
            if (lengths.length !== vertexCount / 3) throw new Error(`Path "${key}" needs ${vertexCount / 3} lengths, has ${lengths.length}`);
            body.floats(lengths);
            if (nonessential) color(att.color, 0xff7f00ff, 'path');
            break;
          }
          case 'point':
            body.byte(5);
            body.floats([num(att.rotation, 0), num(att.x, 0), num(att.y, 0)]);
            if (nonessential) color(att.color, 0xf1f100ff, 'point');
            break;
          case 'clipping': {
            body.byte(6);
            body.uint(slotIndex(att.end));
            const vertexCount = num(att.vertexCount, 0);
            body.uint(vertexCount);
            writeVertices(att, vertexCount);
            if (nonessential) color(att.color, 0xce3a3aff, 'clipping');
            break;
          }
          default: throw new Error(`Unknown attachment type ${JSON.stringify((att as { type: unknown }).type)} for "${key}"`);
        }
      }
    }
  };

  const defaultSkin = doc.skins.find(s => s.name === 'default');
  const otherSkins = doc.skins.filter(s => s !== defaultSkin);
  const skinNames = ['default', ...otherSkins.map(s => s.name)];
  const skinIndex = indexer(skinNames, 'skin');
  writeAttachments(defaultSkin?.attachments ?? {});
  body.uint(otherSkins.length);
  for (const skin of otherSkins) {
    ref(skin.name);
    const list = (names: string[] | undefined, index: (name: unknown) => number) => {
      body.uint(names?.length ?? 0);
      for (const n of names ?? []) body.uint(index(n));
    };
    list(skin.bones, boneIndex);
    list(skin.ik, ikIndex);
    list(skin.transform, transformIndex);
    list(skin.path, pathIndex);
    writeAttachments(skin.attachments);
  }

  // ---- events ----
  const events = entries(doc.events);
  const eventIndex = indexer(events.map(([n]) => n), 'event');
  body.uint(events.length);
  for (const [name, def] of events) {
    ref(name);
    body.sint(num(def.int, 0)); body.float(num(def.float, 0));
    body.string(def.string);
    body.string(def.audio);
    if (def.audio !== undefined && def.audio !== null) { body.float(num(def.volume, 1)); body.float(num(def.balance, 0)); }
  }

  // ---- animations ----
  const animations = entries(doc.animations);
  body.uint(animations.length);
  for (const [name, anim] of animations) {
    body.string(name);
    writeAnimation(name, anim);
  }

  function writeCurve(key: SpineKey, channels: number): number {
    const curve = key.curve as unknown;
    if (curve === undefined || curve === null || curve === 'linear') { body.byte(0); return 0; }
    if (curve === 'stepped') { body.byte(1); return 0; }
    body.byte(2);
    const values: number[] = Array.isArray(curve)
      ? curve as number[]
      : [curve as number, ...Array.from({ length: channels * 4 - 1 }, (_, i) => key[`c${i + 2}`] as number)];
    if (values.length < channels * 4) throw new Error(`Bezier curve needs ${channels * 4} values, has ${values.length}`);
    for (let i = 0; i < channels * 4; i++) body.float(num(values[i], NaN));
    return channels;
  }

  /** Mirror of the reader's `curveFrames`: bezier count, then per frame `time, values, [curve into it], [trailer]`. */
  function curveFrames(keys: SpineKey[], channels: number, values: (key: SpineKey) => void, trailer?: (key: SpineKey) => void): void {
    body.uint(keys.length);
    let beziers = 0;
    for (let f = 0; f < keys.length - 1; f++) if (isBezier(keys[f].curve)) beziers += channels;
    body.uint(beziers);
    keys.forEach((key, f) => {
      body.float(key.time ?? 0);
      values(key);
      if (f > 0) writeCurve(keys[f - 1], channels);
      trailer?.(key);
    });
  }

  function writeAnimation(name: string, anim: SpineAnimation): void {
    const out = { count: 0 };
    const slotGroups = entries(anim.slots).map(([slot, group]) =>
      [slot, Object.entries(group).filter(([, keys]) => keys !== undefined) as Array<[string, SpineKey[]]>] as const);
    const boneGroups = entries(anim.bones).map(([bone, group]) =>
      [bone, Object.entries(group).filter(([, keys]) => keys !== undefined) as Array<[string, SpineKey[]]>] as const);
    const ikTimelines = entries(anim.ik);
    const transformTimelines = entries(anim.transform);
    const pathGroups = entries(anim.path).map(([p, group]) =>
      [p, Object.entries(group).filter(([, keys]) => keys !== undefined) as Array<[string, SpineKey[]]>] as const);
    const attachmentTimelines = collectAttachmentTimelines(anim);
    const draworder = anim.draworder ?? [];
    const eventKeys = anim.events ?? [];

    for (const [, g] of slotGroups) out.count += g.length;
    for (const [, g] of boneGroups) out.count += g.length;
    out.count += ikTimelines.length + transformTimelines.length;
    for (const [, g] of pathGroups) out.count += g.length;
    for (const [, slots] of attachmentTimelines) for (const [, atts] of slots) out.count += atts.length;
    if (draworder.length) out.count++;
    if (eventKeys.length) out.count++;
    body.uint(Math.max(0, out.count + (layout?.extraTimelines.get(name) ?? 0)));

    const slotTypes = v41 ? SLOT_TYPES_41 : SLOT_TYPES_40;
    body.uint(slotGroups.length);
    for (const [slot, timelines] of slotGroups) {
      body.uint(slotIndex(slot));
      body.uint(timelines.length);
      for (const [kind, keys] of timelines) {
        body.byte(pick(slotTypes, kind, 'slot timeline type'));
        if (kind === 'attachment') {
          body.uint(keys.length);
          for (const key of keys) { body.float(key.time ?? 0); ref(key.name); }
        } else if (kind === 'rgba') curveFrames(keys, 4, key => color(key.color, 0xffffffff, 'rgba key'));
        else if (kind === 'rgb') curveFrames(keys, 3, key => rgb(key.color, 'rgb key'));
        else if (kind === 'alpha') curveFrames(keys, 1, key => body.byte(Math.round(num(key.value, 1) * 255)));
        else if (kind === 'rgba2') curveFrames(keys, 7, key => { color(key.light, 0xffffffff, 'rgba2 light'); rgb(key.dark, 'rgba2 dark'); });
        else if (kind === 'rgb2') curveFrames(keys, 6, key => { rgb(key.light, 'rgb2 light'); rgb(key.dark, 'rgb2 dark'); });
      }
    }

    body.uint(boneGroups.length);
    for (const [bone, timelines] of boneGroups) {
      body.uint(boneIndex(bone));
      body.uint(timelines.length);
      for (const [kind, keys] of timelines) {
        body.byte(pick(BONE_TYPES, kind, 'bone timeline type'));
        if (kind === 'translate' || kind === 'scale' || kind === 'shear') {
          const d = kind === 'scale' ? 1 : 0;
          curveFrames(keys, 2, key => { body.float(num(key.x, d)); body.float(num(key.y, d)); });
        } else {
          const d = kind === 'scalex' || kind === 'scaley' ? 1 : 0;
          curveFrames(keys, 1, key => body.float(num(key.value, d)));
        }
      }
    }

    body.uint(ikTimelines.length);
    for (const [c, keys] of ikTimelines) {
      body.uint(ikIndex(c));
      curveFrames(keys, 2, key => { body.float(num(key.mix, 1)); body.float(num(key.softness, 0)); }, key => {
        body.sbyte(key.bendPositive === false ? -1 : 1);
        body.bool(!!key.compress); body.bool(!!key.stretch);
      });
    }

    body.uint(transformTimelines.length);
    for (const [c, keys] of transformTimelines) {
      body.uint(transformIndex(c));
      curveFrames(keys, 6, key => {
        for (const f of ['mixRotate', 'mixX', 'mixY', 'mixScaleX', 'mixScaleY', 'mixShearY']) body.float(num(key[f], 1));
      });
    }

    body.uint(pathGroups.length);
    for (const [p, timelines] of pathGroups) {
      body.uint(pathIndex(p));
      body.uint(timelines.length);
      for (const [kind, keys] of timelines) {
        if (kind === 'position') { body.byte(0); curveFrames(keys, 1, key => body.float(num(key.position, 0))); }
        else if (kind === 'spacing') { body.byte(1); curveFrames(keys, 1, key => body.float(num(key.spacing, 0))); }
        else if (kind === 'mix') {
          body.byte(2);
          curveFrames(keys, 3, key => { body.float(num(key.mixRotate, 1)); body.float(num(key.mixX, 1)); body.float(num(key.mixY, 1)); });
        } else throw new Error(`Invalid path timeline type ${JSON.stringify(kind)}`);
      }
    }

    body.uint(attachmentTimelines.length);
    for (const [skin, slots] of attachmentTimelines) {
      body.uint(skinIndex(skin));
      body.uint(slots.length);
      for (const [slot, atts] of slots) {
        body.uint(slotIndex(slot));
        body.uint(atts.length);
        for (const [attName, kind, keys] of atts) {
          ref(attName);
          if (v41) body.byte(kind === 'sequence' ? 1 : 0);
          else if (kind === 'sequence') throw new Error('Sequence timelines need Spine 4.1');
          body.uint(keys.length);
          if (kind === 'sequence') {
            for (const key of keys) {
              body.float(key.time ?? 0);
              body.int32((num(key.index, 0) << 4) | pick(SEQUENCE_MODE, key.mode ?? 'hold', 'sequence mode'));
              body.float(num(key.delay, 0));
            }
            continue;
          }
          let beziers = 0;
          for (let f = 0; f < keys.length - 1; f++) if (isBezier(keys[f].curve)) beziers++;
          body.uint(beziers);
          keys.forEach((key, f) => {
            body.float(key.time ?? 0);
            if (f > 0) writeCurve(keys[f - 1], 1);
            const vertices = (key.vertices ?? []) as number[];
            body.uint(vertices.length);
            if (vertices.length) { body.uint(num(key.offset, 0)); body.floats(vertices); }
          });
        }
      }
    }

    body.uint(draworder.length);
    for (const entry of draworder) {
      body.float(entry.time ?? 0);
      const offsets = entry.offsets ?? [];
      body.uint(offsets.length);
      for (const o of offsets) { body.uint(slotIndex(o.slot)); body.uint(o.offset); }
    }

    body.uint(eventKeys.length);
    for (const key of eventKeys) {
      body.float(key.time ?? 0);
      const index = eventIndex(key.name);
      const def = events[index][1];
      body.uint(index);
      body.sint(num(key.int, num(def.int, 0))); body.float(num(key.float, num(def.float, 0)));
      const own = key.string !== undefined && key.string !== def.string;
      body.bool(own);
      if (own) body.string(key.string);
      if (def.audio !== undefined && def.audio !== null) { body.float(num(key.volume, num(def.volume, 1))); body.float(num(key.balance, num(def.balance, 0))); }
    }
  }

  /** skin -> slot -> [attachment, kind, keys]; 4.1 reads `attachments` (deform keys preferring `deform`), 4.0 reads `deform`. */
  function collectAttachmentTimelines(anim: SpineAnimation): Array<[string, Array<[string, Array<[string, 'deform' | 'sequence', SpineKey[]]>]>]> {
    const result = new Map<string, Map<string, Array<[string, 'deform' | 'sequence', SpineKey[]]>>>();
    const seen = new Set<string>();
    const add = (skin: string, slot: string, att: string, kind: 'deform' | 'sequence', keys: SpineKey[] | undefined) => {
      if (!keys) return;
      const id = `${skin}\u0000${slot}\u0000${att}\u0000${kind}`;
      if (seen.has(id)) return;
      seen.add(id);
      let slots = result.get(skin);
      if (!slots) result.set(skin, slots = new Map());
      let atts = slots.get(slot);
      if (!atts) slots.set(slot, atts = []);
      atts.push([att, kind, keys]);
    };
    for (const [skin, slots] of entries(anim.attachments)) {
      for (const [slot, atts] of entries(slots)) {
        for (const [att, entry] of entries(atts)) {
          for (const kind of Object.keys(entry) as Array<'deform' | 'sequence'>) {
            if (kind === 'deform') add(skin, slot, att, kind, anim.deform?.[skin]?.[slot]?.[att] ?? entry.deform);
            else if (kind === 'sequence') add(skin, slot, att, kind, entry.sequence);
          }
        }
      }
    }
    for (const [skin, slots] of entries(anim.deform)) {
      for (const [slot, atts] of entries(slots)) {
        for (const [att, keys] of entries(atts)) add(skin, slot, att, 'deform', keys);
      }
    }
    return [...result].map(([skin, slots]) => [skin, [...slots]]);
  }

  // ---- header + shared strings + body ----
  const out = new Output();
  const hash = /^[0-9a-fA-F]{16}$/.test(doc.skeleton.hash ?? '') ? doc.skeleton.hash : '0000000000000000';
  out.uint32(parseInt(hash.slice(0, 8), 16));
  out.uint32(parseInt(hash.slice(8), 16));
  out.string(version);
  out.floats([num(doc.skeleton.x, 0), num(doc.skeleton.y, 0), num(doc.skeleton.width, 0), num(doc.skeleton.height, 0)]);
  out.bool(nonessential);
  if (nonessential) {
    out.float(num(doc.skeleton.fps, 30));
    out.string(doc.skeleton.images);
    out.string(doc.skeleton.audio);
  }
  out.uint(strings.length);
  for (const s of strings) out.string(s);
  out.bytes(body.result());
  return out.result();
}

function isBezier(curve: unknown): boolean {
  return curve !== undefined && curve !== null && curve !== 'stepped' && curve !== 'linear';
}
