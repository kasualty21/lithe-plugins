/**
 * Reader for Spine 4.0.x (confirmed on 4.0.47) and 4.1.x (confirmed on 4.1.20) binary skeleton files (.skel). Produces a document in the shape of Spine's
 * skeleton JSON (https://esotericsoftware.com/spine-json-format). Pure: takes bytes, uses no Node APIs.
 *
 * Conventions of the output:
 *  - colours are lower-case hex strings (slot/attachment RGBA, slot dark RGB);
 *  - curves are omitted for linear, `"stepped"`, or `[cx1, cy1, cx2, cy2]` for bezier;
 *  - weighted vertices are the flat "boneCount, (boneIndex, x, y, weight)*" layout;
 *  - values equal to the JSON defaults are still written (the binary always has them).
 */

type Curve = 'stepped' | [number, number, number, number];

export interface SpineKey { time: number; curve?: Curve; [field: string]: unknown }

export interface SpineAttachment {
  type: 'region' | 'boundingbox' | 'mesh' | 'linkedmesh' | 'path' | 'point' | 'clipping';
  /** Real attachment name when it differs from the map key. */
  name?: string;
  [field: string]: unknown;
}

/** A Spine skeleton document in the shape of Spine's skeleton JSON (same field names and conventions as https://esotericsoftware.com/spine-json-format), produced from a 4.0.47 binary. */
export interface SpineDocument {
  skeleton: { hash: string; spine: string; x: number; y: number; width: number; height: number;
    fps?: number; images?: string; audio?: string };
  bones: Array<{ name: string; parent?: string; length: number; transform: string; skin: boolean;
    x: number; y: number; rotation: number; scaleX: number; scaleY: number; shearX: number; shearY: number;
    color?: string }>;
  slots: Array<{ name: string; bone: string; color: string; dark?: string; attachment?: string; blend: string }>;
  ik?: Array<{ name: string; order: number; skin: boolean; bones: string[]; target: string; mix: number;
    softness: number; bendPositive: boolean; compress: boolean; stretch: boolean; uniform: boolean }>;
  transform?: Array<{ name: string; order: number; skin: boolean; bones: string[]; target: string;
    local: boolean; relative: boolean; rotation: number; x: number; y: number; scaleX: number; scaleY: number;
    shearY: number; mixRotate: number; mixX: number; mixY: number; mixScaleX: number; mixScaleY: number; mixShearY: number }>;
  path?: Array<{ name: string; order: number; skin: boolean; bones: string[]; target: string;
    positionMode: string; spacingMode: string; rotateMode: string; rotation: number; position: number;
    spacing: number; mixRotate: number; mixX: number; mixY?: number }>;
  skins: Array<{ name: string; bones?: string[]; ik?: string[]; transform?: string[]; path?: string[];
    attachments: Record<string, Record<string, SpineAttachment>> }>;
  events?: Record<string, { int: number; float: number; string?: string; audio?: string; volume?: number; balance?: number }>;
  animations?: Record<string, SpineAnimation>;
}

export interface SpineAnimation {
  slots?: Record<string, { attachment?: SpineKey[]; rgba?: SpineKey[]; rgb?: SpineKey[]; alpha?: SpineKey[]; rgba2?: SpineKey[]; rgb2?: SpineKey[] }>;
  bones?: Record<string, Partial<Record<'rotate' | 'translate' | 'translatex' | 'translatey' | 'scale' | 'scalex' | 'scaley' | 'shear' | 'shearx' | 'sheary', SpineKey[]>>>;
  ik?: Record<string, SpineKey[]>;
  transform?: Record<string, SpineKey[]>;
  path?: Record<string, { position?: SpineKey[]; spacing?: SpineKey[]; mix?: SpineKey[] }>;
  /** skin name -> slot name -> attachment name -> keys */
  deform?: Record<string, Record<string, Record<string, SpineKey[]>>>;
  /** 4.1 only: skin -> slot -> attachment -> { deform, sequence } keys (deform is also mirrored in `deform`). */
  attachments?: Record<string, Record<string, Record<string, { deform?: SpineKey[]; sequence?: SpineKey[] }>>>;
  draworder?: Array<{ time: number; offsets?: Array<{ slot: string; offset: number }> }>;
  events?: Array<{ time: number; name: string; int?: number; float?: number; string?: string; volume?: number; balance?: number }>;
}

/** Thrown when a section cannot be read. `partial` holds everything read before it. */
export class Spine40BinaryError extends Error {
  constructor(message: string, readonly offset: number, readonly section: string, readonly partial: Partial<SpineDocument>) {
    super(message);
    this.name = 'Spine40BinaryError';
  }
}

class Input {
  offset = 0;
  private readonly view: DataView;
  private readonly decoder = new TextDecoder('utf-8', { fatal: true });

  constructor(readonly bytes: Uint8Array) {
    this.view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  }

  get remaining(): number { return this.bytes.length - this.offset; }

  private take(length: number): number {
    const start = this.offset;
    if (length > this.bytes.length - start) throw new Error(`Truncated Spine binary at byte ${start}`);
    this.offset += length;
    return start;
  }

  skip(length: number): void { this.take(length); }
  byte(): number { return this.view.getUint8(this.take(1)); }
  sbyte(): number { return this.view.getInt8(this.take(1)); }
  int32(): number { return this.view.getInt32(this.take(4)); }
  uint32(): number { return this.view.getUint32(this.take(4)); }

  float(): number {
    const value = this.view.getFloat32(this.take(4));
    if (!Number.isFinite(value)) throw new Error(`Invalid float at byte ${this.offset - 4}`);
    return value;
  }

  bool(): boolean {
    const value = this.byte();
    if (value > 1) throw new Error(`Invalid boolean at byte ${this.offset - 1}`);
    return value === 1;
  }

  /** Unsigned varint (up to 5 bytes). */
  uint(): number {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      if (shift === 28 && byte > 15) break;
      value += (byte & 127) * 2 ** shift;
      if ((byte & 128) === 0) return value;
    }
    throw new Error(`Invalid varint ending at byte ${this.offset}`);
  }

  /** Varint whose 5-byte form is a two's-complement 32-bit value (used where negatives occur). */
  wrappedInt(): number {
    let value = 0;
    for (let shift = 0; shift <= 28; shift += 7) {
      const byte = this.byte();
      value += (byte & 127) * 2 ** shift;
      if ((byte & 128) === 0) return value | 0;
    }
    throw new Error(`Invalid varint ending at byte ${this.offset}`);
  }

  /** Zig-zag signed varint. */
  sint(): number {
    const value = this.uint();
    return value % 2 === 0 ? value / 2 : -(value + 1) / 2;
  }

  string(): string | null {
    const length = this.uint();
    if (length === 0) return null;
    const start = this.take(length - 1);
    return this.decoder.decode(this.bytes.subarray(start, this.offset));
  }

  count(label: string, minBytes: number): number {
    const count = this.uint();
    if (count > this.remaining / minBytes) throw new Error(`${label} count ${count} exceeds remaining data at byte ${this.offset}`);
    return count;
  }

  index(limit: number, label: string): number {
    const value = this.uint();
    if (value >= limit) throw new Error(`Invalid ${label} index ${value} (limit ${limit}) at byte ${this.offset}`);
    return value;
  }

  floats(count: number): number[] {
    if (count * 4 > this.remaining) throw new Error(`Truncated float array at byte ${this.offset}`);
    return Array.from({ length: count }, () => this.float());
  }
}

const hex8 = (value: number) => value.toString(16).padStart(8, '0');
const BLEND = ['normal', 'additive', 'multiply', 'screen'];
const INHERIT = ['normal', 'onlyTranslation', 'noRotationOrReflection', 'noScale', 'noScaleOrReflection'];
const POSITION_MODE = ['fixed', 'percent'];
const SPACING_MODE = ['length', 'fixed', 'percent'];
const SEQUENCE_MODE = ['hold', 'once', 'loop', 'pingpong', 'onceReverse', 'loopReverse', 'pingpongReverse'];
const ROTATE_MODE = ['tangent', 'chain', 'chain scale'];

/** The version string in a binary skeleton's header (after the 8-byte hash), or undefined if it does not look like one. */
export function binaryVersion(bytes: Uint8Array): string | undefined {
  const len = bytes[8];
  if (!(len > 1 && len < 32) || bytes.length < 8 + len) return undefined;
  const text = new TextDecoder().decode(bytes.subarray(9, 8 + len));
  return /^\d+\.\d+\.\d+/.test(text) ? text : undefined;
}

/**
 * Binary details the JSON-shaped document does not carry, kept per document read so `writeSpineBinary`
 * can reproduce the original bytes: the shared-string table order, and per animation how many timelines more
 * than it holds the file declared (some 4.1 exports over-declare). Held off the document so its shape is unchanged.
 */
export interface SpineBinaryLayout {
  strings: string[];
  extraTimelines: Map<string, number>;
  /** Original key order of each name-keyed record (JS lists integer-like keys such as "0" first, losing file order). */
  keyOrder: WeakMap<object, string[]>;
}
const layouts = new WeakMap<object, SpineBinaryLayout>();
/** The binary layout of a document returned by `readSpine40Binary` (undefined for documents from elsewhere). */
export function spineBinaryLayout(doc: object): SpineBinaryLayout | undefined { return layouts.get(doc); }

/** Read a Spine 4.0.x / 4.1.x binary skeleton. Throws Spine40BinaryError (with `partial`) if a section cannot be read. */
export const readSpineBinary = (bytes: Uint8Array): SpineDocument => readSpine40Binary(bytes);

export function readSpine40Binary(bytes: Uint8Array): SpineDocument {
  const input = new Input(bytes);
  const doc: Partial<SpineDocument> = {};
  let section = 'header';
  try {
    return read(input, doc, name => { section = name; });
  } catch (error) {
    if (error instanceof Spine40BinaryError) throw error;
    const message = error instanceof Error ? error.message : String(error);
    throw new Spine40BinaryError(`Spine binary: ${message} (section "${section}", byte ${input.offset})`,
      input.offset, section, doc);
  }
}

function read(input: Input, doc: Partial<SpineDocument>, enter: (name: string) => void): SpineDocument {
  const hashHigh = input.uint32();
  const hashLow = input.uint32();
  const version = input.string();
  if (version === null || !/^4\.[01]\.\d+$/.test(version)) throw new Error(`Unsupported Spine binary version ${version === null ? '(none)' : `"${version}"`}; only 4.0.x and 4.1.x are supported`);
  const v41 = version.startsWith('4.1.');
  const x = input.float(), y = input.float(), width = input.float(), height = input.float();
  const nonessential = input.bool();
  const skeleton: SpineDocument['skeleton'] = { hash: hex8(hashHigh) + hex8(hashLow), spine: version, x, y, width, height };
  if (nonessential) {
    skeleton.fps = input.float();
    const images = input.string(); if (images !== null) skeleton.images = images;
    const audio = input.string(); if (audio !== null) skeleton.audio = audio;
  }
  doc.skeleton = skeleton;

  enter('shared strings');
  const strings = Array.from({ length: input.count('Shared string', 1) }, () => {
    const value = input.string();
    if (value === null) throw new Error(`Null shared string at byte ${input.offset}`);
    return value;
  });
  const layout: SpineBinaryLayout = { strings, extraTimelines: new Map(), keyOrder: new WeakMap() };
  /** Record `key` in `obj`'s file order, then return `obj[key]` (created with `make` when absent). */
  const nest = <T>(obj: Record<string, T>, key: string, make: () => NoInfer<T>): T => {
    let keys = layout.keyOrder.get(obj);
    if (!keys) layout.keyOrder.set(obj, keys = []);
    if (!Object.prototype.hasOwnProperty.call(obj, key)) { keys.push(key); obj[key] = make(); }
    return obj[key];
  };
  const ref = (label: string): string | null => {
    const value = input.uint();
    if (value === 0) return null;
    if (value > strings.length) throw new Error(`Invalid ${label} string reference ${value} at byte ${input.offset}`);
    return strings[value - 1];
  };
  const refName = (label: string): string => {
    const value = ref(label);
    if (value === null) throw new Error(`Missing ${label} at byte ${input.offset}`);
    return value;
  };

  enter('bones');
  const boneNames: string[] = [];
  doc.bones = [];
  const boneCount = input.count('Bone', 34);
  if (boneCount === 0) throw new Error('Spine binary has no bones');
  for (let i = 0; i < boneCount; i++) {
    const name = input.string();
    if (!name) throw new Error(`Missing bone name at byte ${input.offset}`);
    const parent = i === 0 ? undefined : boneNames[input.index(i, 'parent bone')];
    const bone: SpineDocument['bones'][number] = {
      name, ...(parent === undefined ? {} : { parent }),
      rotation: input.float(), x: input.float(), y: input.float(), scaleX: input.float(), scaleY: input.float(),
      shearX: input.float(), shearY: input.float(), length: input.float(),
      transform: INHERIT[input.index(INHERIT.length, 'inheritance mode')], skin: input.bool(),
    };
    if (nonessential) bone.color = hex8(input.uint32());
    boneNames.push(name);
    doc.bones.push(bone);
  }

  enter('slots');
  const slotNames: string[] = [];
  doc.slots = [];
  const slotCount = input.count('Slot', 12);
  for (let i = 0; i < slotCount; i++) {
    const name = input.string();
    if (!name) throw new Error(`Missing slot name at byte ${input.offset}`);
    const bone = boneNames[input.index(boneCount, 'slot bone')];
    const color = hex8(input.uint32());
    const dark = input.uint32();
    const attachment = ref('slot attachment');
    const blend = BLEND[input.index(BLEND.length, 'blend mode')];
    const slot: SpineDocument['slots'][number] = { name, bone, color, blend };
    if (dark !== 0xffffffff) slot.dark = (dark & 0xffffff).toString(16).padStart(6, '0');
    if (attachment !== null) slot.attachment = attachment;
    slotNames.push(name);
    doc.slots.push(slot);
  }

  enter('ik constraints');
  const ikNames: string[] = [];
  const ik: NonNullable<SpineDocument['ik']> = [];
  for (let i = 0, n = input.count('IK constraint', 14); i < n; i++) {
    const name = input.string();
    if (!name) throw new Error(`Missing IK name at byte ${input.offset}`);
    const order = input.uint();
    const skin = input.bool();
    const bones = Array.from({ length: input.index(3, 'IK bone count') }, () => boneNames[input.index(boneCount, 'IK bone')]);
    if (bones.length === 0) throw new Error(`IK constraint "${name}" has no bones`);
    const target = boneNames[input.index(boneCount, 'IK target')];
    const mix = input.float(), softness = input.float();
    const bend = input.sbyte();
    if (bend !== 1 && bend !== -1) throw new Error(`Invalid IK bend direction ${bend} at byte ${input.offset - 1}`);
    ik.push({ name, order, skin, bones, target, mix, softness, bendPositive: bend > 0,
      compress: input.bool(), stretch: input.bool(), uniform: input.bool() });
    ikNames.push(name);
  }
  if (ik.length) doc.ik = ik;

  enter('transform constraints');
  const transformNames: string[] = [];
  const transform: NonNullable<SpineDocument['transform']> = [];
  for (let i = 0, n = input.count('Transform constraint', 20); i < n; i++) {
    const name = input.string();
    if (!name) throw new Error(`Missing transform constraint name at byte ${input.offset}`);
    const order = input.uint();
    const skin = input.bool();
    const bones = Array.from({ length: input.count('Transform bone', 1) }, () => boneNames[input.index(boneCount, 'transform bone')]);
    const target = boneNames[input.index(boneCount, 'transform target')];
    transform.push({ name, order, skin, bones, target, local: input.bool(), relative: input.bool(),
      rotation: input.float(), x: input.float(), y: input.float(), scaleX: input.float(), scaleY: input.float(),
      shearY: input.float(), mixRotate: input.float(), mixX: input.float(), mixY: input.float(),
      mixScaleX: input.float(), mixScaleY: input.float(), mixShearY: input.float() });
    transformNames.push(name);
  }
  if (transform.length) doc.transform = transform;

  enter('path constraints');
  const pathNames: string[] = [];
  const path: NonNullable<SpineDocument['path']> = [];
  for (let i = 0, n = input.count('Path constraint', 20); i < n; i++) {
    const name = input.string();
    if (!name) throw new Error(`Missing path constraint name at byte ${input.offset}`);
    const order = input.uint();
    const skin = input.bool();
    const bones = Array.from({ length: input.count('Path bone', 1) }, () => boneNames[input.index(boneCount, 'path bone')]);
    const target = slotNames[input.index(slotCount, 'path target slot')];
    path.push({ name, order, skin, bones, target,
      positionMode: POSITION_MODE[input.index(POSITION_MODE.length, 'position mode')],
      spacingMode: SPACING_MODE[input.index(SPACING_MODE.length, 'spacing mode')],
      rotateMode: ROTATE_MODE[input.index(ROTATE_MODE.length, 'rotate mode')],
      rotation: input.float(), position: input.float(), spacing: input.float(),
      mixRotate: input.float(), mixX: input.float() });
    // Three mixes (rotate, x, y), as in the path mix timeline; y is written only when it differs from x, like Spine's JSON.
    const mixY = input.float();
    if (mixY !== path[path.length - 1].mixX) path[path.length - 1].mixY = mixY;
    pathNames.push(name);
  }
  if (path.length) doc.path = path;

  // ---- skins ----
  enter('skins');
  const skins: SpineDocument['skins'] = [];
  doc.skins = skins;
  const skinNames: string[] = ['default'];
  const meshVertexLength = new Map<string, number>(); // "skin/slot/key" -> flat vertex float count (for deform checks)

  const readColor = () => hex8(input.uint32());
  const readRgb = () => [input.byte(), input.byte(), input.byte()].map(v => v.toString(16).padStart(2, '0')).join('');
  const readVertices = (vertexCount: number): number[] => {
    if (!input.bool()) return input.floats(vertexCount * 2);
    const out: number[] = [];
    for (let v = 0; v < vertexCount; v++) {
      const bones = input.count('Vertex bone', 13);
      out.push(bones);
      for (let b = 0; b < bones; b++) {
        out.push(input.index(boneCount, 'weighted vertex bone'), input.float(), input.float(), input.float());
      }
    }
    return out;
  };

  /** 4.1: optional image sequence (frame count, first frame number, digits, setup-pose frame). */
  const readSequence = (att: SpineAttachment): void => {
    if (!input.bool()) return;
    const count = input.uint(), start = input.uint(), digits = input.uint(), setupIndex = input.uint();
    if (count === 0 || setupIndex >= count) throw new Error(`Invalid sequence (count ${count}, setupIndex ${setupIndex}) at byte ${input.offset}`);
    att.sequence = { count, start, digits, setupIndex };
  };

  const readAttachments = (skinName: string): SpineDocument['skins'][number]['attachments'] => {
    const attachments: SpineDocument['skins'][number]['attachments'] = {};
    for (let s = 0, sc = input.count('Skin slot', 2); s < sc; s++) {
      const slotName = slotNames[input.index(slotCount, 'skin slot')];
      const bySlot = nest(attachments, slotName, () => ({}));
      for (let a = 0, ac = input.count('Attachment', 2); a < ac; a++) {
        const key = refName('attachment placeholder name');
        const realName = ref('attachment name');
        const type = input.byte();
        const att: SpineAttachment = { type: 'region' };
        if (realName !== null && realName !== key) att.name = realName;
        switch (type) {
          case 0: {
            att.type = 'region';
            const path = ref('region path'); if (path !== null) att.path = path;
            att.rotation = input.float(); att.x = input.float(); att.y = input.float();
            att.scaleX = input.float(); att.scaleY = input.float(); att.width = input.float(); att.height = input.float();
            att.color = readColor();
            if (v41) readSequence(att);
            break;
          }
          case 1: {
            att.type = 'boundingbox';
            const vertexCount = input.count('Bounding box vertex', 8);
            att.vertexCount = vertexCount;
            att.vertices = readVertices(vertexCount);
            if (nonessential) att.color = readColor();
            break;
          }
          case 2: {
            att.type = 'mesh';
            const path = ref('mesh path'); if (path !== null) att.path = path;
            att.color = readColor();
            const vertexCount = input.count('Mesh vertex', 8);
            att.uvs = input.floats(vertexCount * 2);
            const triangleCount = input.count('Triangle index', 2);
            att.triangles = Array.from({ length: triangleCount }, () => {
              const index = (input.byte() << 8) | input.byte();
              if (index >= vertexCount) throw new Error(`Triangle index ${index} >= vertex count ${vertexCount} at byte ${input.offset}`);
              return index;
            });
            const vertices = readVertices(vertexCount);
            att.vertices = vertices;
            meshVertexLength.set(`${skinName}/${slotName}/${key}`, vertices.length);
            att.hull = input.uint();
            // 4.1: the sequence comes before the nonessential edges and size (as in linked meshes).
            if (v41) readSequence(att);
            if (nonessential) {
              const edgeCount = input.count('Edge', 2);
              att.edges = Array.from({ length: edgeCount }, () => (input.byte() << 8) | input.byte());
              att.width = input.float(); att.height = input.float();
            }
            att.vertexCount = vertexCount;
            break;
          }
          case 3: {
            att.type = 'linkedmesh';
            const path = ref('linked mesh path'); if (path !== null) att.path = path;
            att.color = readColor();
            const skin = ref('linked mesh skin'); if (skin !== null) att.skin = skin;
            att.parent = refName('linked mesh parent');
            att.deform = input.bool();
            if (v41) readSequence(att);
            if (nonessential) { att.width = input.float(); att.height = input.float(); }
            break;
          }
          case 4: {
            att.type = 'path';
            att.closed = input.bool(); att.constantSpeed = input.bool();
            const vertexCount = input.count('Path vertex', 8);
            att.vertexCount = vertexCount;
            att.vertices = readVertices(vertexCount);
            if (vertexCount % 3 !== 0) throw new Error(`Path vertex count ${vertexCount} is not a multiple of 3 at byte ${input.offset}`);
            // One length per three vertices, open or closed (confirmed on 4.0.47 and 4.1.20 files).
            att.lengths = input.floats(vertexCount / 3);
            if (nonessential) att.color = readColor();
            break;
          }
          case 5: {
            att.type = 'point';
            att.rotation = input.float(); att.x = input.float(); att.y = input.float();
            if (nonessential) att.color = readColor();
            break;
          }
          case 6: {
            att.type = 'clipping';
            const end = input.index(slotCount, 'clipping end slot');
            att.end = slotNames[end];
            const vertexCount = input.count('Clipping vertex', 8);
            att.vertexCount = vertexCount;
            att.vertices = readVertices(vertexCount);
            if (nonessential) att.color = readColor();
            break;
          }
          default: throw new Error(`Unknown attachment type ${type} at byte ${input.offset - 1}`);
        }
        nest(bySlot, key, () => att);
        bySlot[key] = att;
      }
    }
    return attachments;
  };

  skins.push({ name: 'default', attachments: readAttachments('default') });
  for (let i = 0, n = input.count('Skin', 5); i < n; i++) {
    const name = refName('skin name');
    const list = (limit: number, names: string[], label: string) =>
      Array.from({ length: input.count(label, 1) }, () => names[input.index(limit, label)]);
    const bones = list(boneCount, boneNames, 'skin bone');
    const ikList = list(ik.length, ikNames, 'skin IK');
    const transformList = list(transform.length, transformNames, 'skin transform');
    const pathList = list(path.length, pathNames, 'skin path');
    const skin: SpineDocument['skins'][number] = { name, attachments: readAttachments(name) };
    if (bones.length) skin.bones = bones;
    if (ikList.length) skin.ik = ikList;
    if (transformList.length) skin.transform = transformList;
    if (pathList.length) skin.path = pathList;
    skins.push(skin);
    skinNames.push(name);
  }

  enter("events");
  const eventNames: string[] = [];
  const events: NonNullable<SpineDocument['events']> = {};
  const eventDefaults: Array<{ int: number; float: number; string?: string; audio?: string; volume?: number; balance?: number }> = [];
  for (let i = 0, n = input.count('Event', 12); i < n; i++) {
    const name = refName('event name');
    const def: NonNullable<SpineDocument['events']>[string] = { int: input.sint(), float: input.float() };
    const string = input.string(); if (string !== null) def.string = string;
    const audio = input.string();
    if (audio !== null) { def.audio = audio; def.volume = input.float(); def.balance = input.float(); }
    nest(events, name, () => def);
    events[name] = def;
    eventNames.push(name);
    eventDefaults.push(def);
  }
  if (eventNames.length) doc.events = events;

  enter('animations');
  const animations: Record<string, SpineAnimation> = {};
  doc.animations = animations;
  for (let i = 0, n = input.count('Animation', 8); i < n; i++) {
    const name = input.string();
    if (name === null) throw new Error(`Missing animation name at byte ${input.offset}`);
    enter(`animation "${name}"`);
    const anim = readAnimation(name);
    nest(animations, name, () => anim);
    animations[name] = anim;
  }

  /** Attach a curve to a key: `curve: "stepped"`, or bezier `curve, c2, c3, c4` (+ `c5..` for further channels). */
  function readCurve(key: SpineKey, channels: number): number {
    const type = input.byte();
    if (type === 0) return 0;
    if (type === 1) { key.curve = 'stepped'; return 0; }
    if (type !== 2) throw new Error(`Unknown curve type ${type} at byte ${input.offset - 1}`);
    for (let i = 0; i < channels * 4; i++) {
      const value = input.float();
      if (i === 0) key.curve = value as unknown as Curve;
      else key[`c${i + 1}`] = value;
    }
    return channels;
  }

  /**
   * Curve timelines: frame count, bezier count, then `time, values` per frame, each frame after the first
   * followed by the curve that leads INTO it from the previous key (stored on the previous key).
   */
  function curveFrames(count: number, channels: number, body: (key: SpineKey) => void, trailer?: (key: SpineKey) => void): SpineKey[] {
    const bezierCount = input.uint();
    const keys: SpineKey[] = [];
    let beziers = 0;
    for (let f = 0; f < count; f++) {
      const key: SpineKey = { time: input.float() };
      body(key);
      if (f > 0) beziers += readCurve(keys[f - 1], channels);
      trailer?.(key);
      keys.push(key);
    }
    // The count only sizes the runtime's curve storage, so files that declare more than they use load.
    if (beziers > bezierCount) throw new Error(`Timeline declares ${bezierCount} bezier channels but has ${beziers} (byte ${input.offset})`);
    return keys;
  }

  function readAnimation(name: string): SpineAnimation {
    const animationSection = `animation "${name}"`;
    const anim: SpineAnimation = {};
    const declared = input.uint();
    let timelines = 0;

    for (let s = 0, sc = input.count('Slot timeline group', 2); s < sc; s++) {
      const slot = slotNames[input.index(slotCount, 'timeline slot')];
      const group = nest(anim.slots ??= {}, slot, () => ({}));
      for (let t = 0, tc = input.count('Slot timeline', 2); t < tc; t++, timelines++) {
        const type = input.byte();
        enter(`${animationSection}, slot "${slot}", timeline type ${type}`);
        const count = input.count('Slot frame', 5);
        // Spine 4.1 places alpha after the two-color types.
        const kind = (v41
          ? ['attachment', 'rgba', 'rgb', 'rgba2', 'rgb2', 'alpha']
          : ['attachment', 'rgba', 'rgb', 'alpha', 'rgba2', 'rgb2'])[type];
        if (kind === 'attachment') {
          group.attachment = Array.from({ length: count }, () => {
            const key: SpineKey = { time: input.float() };
            key.name = ref('attachment timeline name');
            return key;
          });
        } else if (kind === 'rgba') {
          group.rgba = curveFrames(count, 4, key => { key.color = readColor(); });
        } else if (kind === 'rgb') {
          group.rgb = curveFrames(count, 3, key => { key.color = readRgb(); });
        } else if (kind === 'alpha') {
          group.alpha = curveFrames(count, 1, key => { key.value = input.byte() / 255; });
        } else if (kind === 'rgba2') {
          group.rgba2 = curveFrames(count, 7, key => { key.light = readColor(); key.dark = readRgb(); });
        } else if (kind === 'rgb2') {
          group.rgb2 = curveFrames(count, 6, key => { key.light = readRgb(); key.dark = readRgb(); });
        } else throw new Error(`Unknown slot timeline type ${type} at byte ${input.offset - 1}`);
      }
    }

    for (let b = 0, bc = input.count('Bone timeline group', 2); b < bc; b++) {
      const bone = boneNames[input.index(boneCount, 'timeline bone')];
      const group = nest(anim.bones ??= {}, bone, () => ({})) as Record<string, SpineKey[]>;
      for (let t = 0, tc = input.count('Bone timeline', 2); t < tc; t++, timelines++) {
        const type = input.byte();
        enter(`${animationSection}, bone "${bone}", timeline type ${type}`);
        const count = input.count('Bone frame', 5);
        const BONE_TYPES = ['rotate', 'translate', 'translatex', 'translatey', 'scale', 'scalex', 'scaley', 'shear', 'shearx', 'sheary'] as const;
        const field = BONE_TYPES[type];
        if (field === 'rotate') group.rotate = curveFrames(count, 1, key => { key.value = input.float(); });
        else if (field === 'translate' || field === 'scale' || field === 'shear') {
          group[field] = curveFrames(count, 2, key => { key.x = input.float(); key.y = input.float(); });
        } else if (field) {
          group[field] = curveFrames(count, 1, key => { key.value = input.float(); });
        } else throw new Error(`Unknown bone timeline type ${type} at byte ${input.offset - 1}`);
      }
    }

    enter(`${animationSection}, IK timelines`);
    for (let c = 0, cc = input.count('IK timeline', 2); c < cc; c++, timelines++) {
      const name = ikNames[input.index(ik.length, 'timeline IK')];
      const count = input.count('IK frame', 5);
      nest(anim.ik ??= {}, name, () => []);
      anim.ik[name] = curveFrames(count, 2, key => {
        key.mix = input.float(); key.softness = input.float();
      }, key => {
        // The three flag bytes follow the frame's values and the curve leading into it.
        const bend = input.sbyte();
        if (bend !== 1 && bend !== -1) throw new Error(`Invalid IK key bend direction ${bend} at byte ${input.offset - 1}`);
        key.bendPositive = bend > 0;
        key.compress = input.bool(); key.stretch = input.bool();
      });
    }

    enter(`${animationSection}, transform timelines`);
    for (let c = 0, cc = input.count('Transform timeline', 2); c < cc; c++, timelines++) {
      const name = transformNames[input.index(transform.length, 'timeline transform')];
      const count = input.count('Transform frame', 5);
      nest(anim.transform ??= {}, name, () => []);
      anim.transform[name] = curveFrames(count, 6, key => {
        key.mixRotate = input.float(); key.mixX = input.float(); key.mixY = input.float();
        key.mixScaleX = input.float(); key.mixScaleY = input.float(); key.mixShearY = input.float();
      });
    }

    enter(`${animationSection}, path timelines`);
    for (let c = 0, cc = input.count('Path timeline group', 2); c < cc; c++) {
      const name = pathNames[input.index(path.length, 'timeline path')];
      const group = nest(anim.path ??= {}, name, () => ({}));
      for (let t = 0, tc = input.count('Path timeline', 2); t < tc; t++, timelines++) {
        const type = input.byte();
        const count = input.count('Path frame', 5);
        if (type === 0) group.position = curveFrames(count, 1, key => { key.position = input.float(); });
        else if (type === 1) group.spacing = curveFrames(count, 1, key => { key.spacing = input.float(); });
        else if (type === 2) group.mix = curveFrames(count, 3, key => {
          key.mixRotate = input.float(); key.mixX = input.float(); key.mixY = input.float();
        });
        else throw new Error(`Unknown path timeline type ${type} at byte ${input.offset - 1}`);
      }
    }

    enter(`${animationSection}, attachment timelines`);
    for (let s = 0, sc = input.count(v41 ? 'Attachment timeline skin' : 'Deform skin', 2); s < sc; s++) {
      const skinName = skinNames[input.index(skinNames.length, 'deform skin')];
      for (let sl = 0, slc = input.count('Deform slot', 2); sl < slc; sl++) {
        const slot = slotNames[input.index(slotCount, 'deform slot')];
        for (let t = 0, tc = input.count('Deform timeline', 2); t < tc; t++, timelines++) {
          const attName = refName('deform attachment');
          // 4.1: a type byte (0 deform, 1 sequence) precedes the frame count.
          const kind = v41 ? input.byte() : 0;
          if (kind > 1) throw new Error(`Unknown attachment timeline type ${kind} at byte ${input.offset - 1}`);
          const count = input.count(kind === 1 ? 'Sequence frame' : 'Deform frame', kind === 1 ? 9 : 5);
          if (kind === 1) {
            // Sequence frames: time, (index << 4 | mode), delay.
            const keys: SpineKey[] = [];
            for (let f = 0; f < count; f++) {
              const time = input.float();
              const packed = input.int32();
              const mode = packed & 0xf;
              if (mode >= SEQUENCE_MODE.length) throw new Error(`Invalid sequence mode ${mode} at byte ${input.offset - 4}`);
              keys.push({ time, mode: SEQUENCE_MODE[mode], index: packed >> 4, delay: input.float() });
            }
            const attachments = nest(nest(anim.attachments ??= {}, skinName, () => ({})), slot, () => ({}));
            nest(attachments, attName, () => ({})).sequence = keys;
            continue;
          }
          // Deform frames are ordered `time, [curve into this frame], vertices`.
          const bezierCount = input.uint();
          const keys: SpineKey[] = [];
          let beziers = 0;
          for (let f = 0; f < count; f++) {
            const key: SpineKey = { time: input.float() };
            if (f > 0) beziers += readCurve(keys[f - 1], 1);
            // The first number is the count of stored values; `offset` follows only when it is non-zero.
            const stored = input.uint();
            if (stored === 0) key.vertices = [];
            else { key.offset = input.uint(); key.vertices = input.floats(stored); }
            keys.push(key);
          }
          // The count only sizes the runtime's curve storage, so files that declare more than they use load.
    if (beziers > bezierCount) throw new Error(`Deform timeline declares ${bezierCount} beziers but has ${beziers} (byte ${input.offset})`);
          const deformSlot = nest(nest(anim.deform ??= {}, skinName, () => ({})), slot, () => ({}));
          nest(deformSlot, attName, () => keys);
          deformSlot[attName] = keys;
          if (v41) nest(nest(nest(anim.attachments ??= {}, skinName, () => ({})), slot, () => ({})), attName, () => ({})).deform = keys;
        }
      }
    }

    enter(`${animationSection}, draw order`);
    const orderCount = input.count('Draw order', 5);
    if (orderCount) {
      anim.draworder = [];
      for (let k = 0; k < orderCount; k++) {
        const time = input.float();
        const changes = input.count('Draw order change', 2);
        const entry: NonNullable<SpineAnimation['draworder']>[number] = { time };
        if (changes) {
          entry.offsets = Array.from({ length: changes }, () => {
            const slot = slotNames[input.index(slotCount, 'draw order slot')];
            return { slot, offset: input.wrappedInt() };
          });
        }
        anim.draworder.push(entry);
      }
    }

    enter(`${animationSection}, events`);
    const eventCount = input.count('Event key', 5);
    if (eventCount) {
      anim.events = [];
      for (let k = 0; k < eventCount; k++) {
        const time = input.float();
        const index = input.index(eventNames.length, 'event');
        const def = eventDefaults[index];
        const entry: NonNullable<SpineAnimation['events']>[number] = { time, name: eventNames[index] };
        entry.int = input.sint(); entry.float = input.float();
        if (input.bool()) entry.string = input.string() ?? '';
        else if (def.string !== undefined) entry.string = def.string;
        if (def.audio !== undefined) { entry.volume = input.float(); entry.balance = input.float(); }
        anim.events.push(entry);
      }
    }
    const read = timelines + (orderCount ? 1 : 0) + (eventCount ? 1 : 0);
    // 4.1 files occasionally declare two more timelines than the data holds (seen on single-key colour animations);
    // everything else (bezier counts, exact end of file) still has to agree, so only "more read than declared" is fatal there.
    // Some repack tools leave the count at 0; Spine only uses it to size a list, so that loads too.
    if (v41 ? read > declared && declared !== 0 : read !== declared) {
      throw new Error(`Animation declares ${declared} timelines but ${read} were read (byte ${input.offset})`);
    }
    if (declared !== read) layout.extraTimelines.set(name, declared - read);
    return anim;
  }

  if (input.remaining !== 0) throw new Error(`${input.remaining} unread bytes after the last animation`);
  layouts.set(doc, layout);
  return doc as SpineDocument;
}

/** Latest key time of an animation (JSON-shaped), i.e. its duration. */
export function spineAnimationDuration(animation: SpineAnimation): number {
  let max = 0;
  const visit = (keys?: Array<{ time: number }>) => { for (const key of keys ?? []) max = Math.max(max, key.time); };
  for (const group of Object.values(animation.slots ?? {})) for (const keys of Object.values(group)) visit(keys);
  for (const group of Object.values(animation.bones ?? {})) for (const keys of Object.values(group)) visit(keys);
  for (const keys of Object.values(animation.ik ?? {})) visit(keys);
  for (const keys of Object.values(animation.transform ?? {})) visit(keys);
  for (const group of Object.values(animation.path ?? {})) { visit(group.position); visit(group.spacing); visit(group.mix); }
  for (const skin of Object.values(animation.deform ?? {})) {
    for (const slot of Object.values(skin)) for (const keys of Object.values(slot)) visit(keys);
  }
  visit(animation.draworder); visit(animation.events);
  return max;
}
