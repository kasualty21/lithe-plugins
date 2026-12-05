import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parseSpineAtlas } from './spine-atlas';
import { readSpine40Binary, Spine40BinaryError, spineAnimationDuration, type SpineAttachment, type SpineDocument } from './spine-40-binary';

/** Minimal big-endian writer for hand-built synthetic skeletons. */
class Writer {
  readonly out: number[] = [];
  byte(...values: number[]): this { this.out.push(...values); return this; }
  uint(value: number): this {
    let v = value;
    while (v >= 128) { this.out.push((v % 128) | 128); v = Math.floor(v / 128); }
    this.out.push(v);
    return this;
  }
  float(value: number): this {
    const view = new DataView(new ArrayBuffer(4));
    view.setFloat32(0, value);
    for (let i = 0; i < 4; i++) this.out.push(view.getUint8(i));
    return this;
  }
  floats(...values: number[]): this { for (const v of values) this.float(v); return this; }
  uint32(value: number): this { this.byte((value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255); return this; }
  bool(value: boolean): this { return this.byte(value ? 1 : 0); }
  string(value: string | null): this {
    if (value === null) return this.uint(0);
    const bytes = new TextEncoder().encode(value);
    this.uint(bytes.length + 1);
    this.out.push(...bytes);
    return this;
  }
  bytes(): Uint8Array { return new Uint8Array(this.out); }
}

function header(w: Writer, version = '4.0.47'): void {
  w.byte(1, 2, 3, 4, 5, 6, 7, 8).string(version).floats(-10, -20, 100, 200).bool(false);
}

/** Shared strings (1-based refs): 1 head, 2 mesh, 3 linked, 4 rig. */
const STRINGS = ['head', 'mesh', 'linked', 'rig'];

function setup(w: Writer, version = '4.0.47'): void {
  header(w, version);
  w.uint(STRINGS.length);
  for (const s of STRINGS) w.string(s);
  // bones: root, arm (child of root, noScale, with shear)
  w.uint(2);
  w.string('root').floats(0, 0, 0, 1, 1, 0, 0, 10).uint(0).bool(false);
  w.string('arm').uint(0).floats(15, 1, 2, 1, 1, 3, 0, 20).uint(3).bool(true);
  // slots: one with a setup attachment, additive blend, dark colour
  w.uint(2);
  w.string('body').uint(0).uint32(0x11223344).uint32(0xffffffff).uint(1).uint(0);
  w.string('hand').uint(1).uint32(0xffffffff).uint32(0x00aabbcc).uint(0).uint(1);
}

describe('readSpine40Binary (synthetic bytes)', () => {
  it('reads header, bones, slots, one IK constraint, region and weighted mesh, and a bezier rotate timeline', () => {
    const w = new Writer();
    setup(w);
    // IK: one bone chain of 1 bone, target root
    w.uint(1).string('ik1').uint(0).bool(false).uint(1).uint(1).uint(0).floats(0.5, 2).byte(255).bool(true).bool(false).bool(true);
    w.uint(0); // transform
    w.uint(0); // path
    // default skin: slot 0 -> region "head" + weighted mesh "mesh"
    w.uint(1).uint(0).uint(2);
    w.uint(1).uint(0).byte(0) // key "head", region
      .uint(0).floats(5, 1, 2, 1, 1, 30, 40).uint32(0xff0000ff);
    w.uint(2).uint(0).byte(2) // key "mesh", mesh
      .uint(0).uint32(0xffffffff).uint(3)
      .floats(0, 0, 1, 0, 0, 1)
      .uint(3).byte(0, 0, 0, 1, 0, 2)
      .bool(true)
      .uint(1).uint(0).floats(1, 2, 0.25)               // vertex 0: one bone
      .uint(2).uint(0).floats(3, 4, 0.5).uint(1).floats(5, 6, 0.5) // vertex 1: two bones
      .uint(1).uint(1).floats(7, 8, 1)                  // vertex 2
      .uint(3);                                         // hull
    w.uint(0); // named skins
    w.uint(0); // events
    // animation "wave": rotate timeline on arm with a bezier first segment
    w.uint(1).string('wave');
    w.uint(1);                       // declared timelines
    w.uint(0);                       // slot timeline groups
    w.uint(1).uint(1).uint(1).byte(0).uint(3).uint(1) // bone group: arm, 1 timeline, rotate, 3 frames, 1 bezier channel
      .float(0).float(0)
      .float(0.5).float(30).byte(2).floats(0.1, 0, 0.4, 30)
      .float(1).float(-10).byte(1);
    w.uint(0).uint(0).uint(0).uint(0); // ik, transform, path, deform
    w.uint(0).uint(0);                 // draw order, events

    const doc = readSpine40Binary(w.bytes());
    expect(doc.skeleton).toMatchObject({ spine: '4.0.47', x: -10, y: -20, width: 100, height: 200 });
    expect(doc.skeleton.hash).toBe('0102030405060708');
    expect(doc.bones.map(b => b.name)).toEqual(['root', 'arm']);
    expect(doc.bones[1]).toMatchObject({ parent: 'root', transform: 'noScale', skin: true, rotation: 15, shearX: 3, length: 20 });
    expect(doc.slots[0]).toMatchObject({ name: 'body', bone: 'root', color: '11223344', attachment: 'head', blend: 'normal' });
    expect(doc.slots[0].dark).toBeUndefined();
    expect(doc.slots[1]).toMatchObject({ bone: 'arm', dark: 'aabbcc', blend: 'additive' });
    expect(doc.slots[1].attachment).toBeUndefined();
    expect(doc.ik).toEqual([{ name: 'ik1', order: 0, skin: false, bones: ['arm'], target: 'root', mix: 0.5, softness: 2,
      bendPositive: false, compress: true, stretch: false, uniform: true }]);
    const skin = doc.skins[0];
    expect(skin.name).toBe('default');
    expect(skin.attachments.body.head).toMatchObject({ type: 'region', x: 1, y: 2, rotation: 5, width: 30, height: 40, color: 'ff0000ff' });
    const mesh = skin.attachments.body.mesh;
    expect(mesh.type).toBe('mesh');
    expect(mesh.uvs).toEqual([0, 0, 1, 0, 0, 1]);
    expect(mesh.triangles).toEqual([0, 1, 2]);
    expect(mesh.hull).toBe(3);
    expect(mesh.vertices).toEqual([1, 0, 1, 2, 0.25, 2, 0, 3, 4, 0.5, 1, 5, 6, 0.5, 1, 1, 7, 8, 1]);
    const keys = doc.animations!.wave.bones!.arm.rotate!;
    expect(keys).toHaveLength(3);
    // A key's curve describes the segment from that key to the next one.
    expect(keys[0]).toMatchObject({ time: 0, value: 0, c2: 0, c4: 30 });
    expect(keys[0].curve).toBeCloseTo(0.1);
    expect(keys[0].c3).toBeCloseTo(0.4);
    expect(keys[1]).toEqual({ time: 0.5, value: 30, curve: 'stepped' });
    expect(keys[2]).toEqual({ time: 1, value: -10 });
    expect(spineAnimationDuration(doc.animations!.wave)).toBe(1);
  });

  it('reads transform / path constraints, linked mesh, named skin, events, deform, draw order and stepped curves', () => {
    const w = new Writer();
    setup(w);
    w.uint(0); // ik
    w.uint(1).string('tc').uint(1).bool(true).uint(1).uint(1).uint(0).bool(true).bool(false)
      .floats(1, 2, 3, 4, 5, 6, 0.1, 0.2, 0.3, 0.4, 0.5, 0.6);
    w.uint(1).string('pc').uint(2).bool(false).uint(2).uint(0).uint(1).uint(0) // bones root,arm; target slot 0
      .uint(1).uint(2).uint(1).floats(1, 2, 3, 0.5, 0.25, 0.75); // offset rotation, position, spacing; mixes rotate, x, y
    // default skin: a mesh and a linked mesh in slot 1
    w.uint(1).uint(1).uint(2);
    w.uint(2).uint(0).byte(2).uint(0).uint32(0xffffffff).uint(3).floats(0, 0, 1, 0, 0, 1)
      .uint(3).byte(0, 0, 0, 1, 0, 2).bool(false).floats(0, 0, 10, 0, 0, 10).uint(3);
    w.uint(3).uint(0).byte(3).uint(0).uint32(0xffffffff).uint(0).uint(2).bool(true);
    // named skin "rig": bones [arm], ik [], transform [tc], path [pc], one point attachment in slot 0
    w.uint(1).uint(4).uint(1).uint(1).uint(0).uint(1).uint(0).uint(1).uint(0);
    w.uint(1).uint(0).uint(1).uint(1).uint(0).byte(5).floats(45, 3, 4);
    // events: "head" (string ref 1) int=-3 float=1.5 string "x" no audio
    w.uint(1).uint(1).uint(5).float(1.5).string('x').string(null);
    w.uint(1).string('all');
    w.uint(5); // declared: slot attachment + path position + deform + draw order + events
    // slot timelines: slot "hand" attachment timeline (type 0) with 2 frames
    w.uint(1).uint(1).uint(1).byte(0).uint(2).float(0).uint(2).float(1).uint(0);
    w.uint(0); // bones
    w.uint(0); // ik
    w.uint(0); // transform
    w.uint(1).uint(0).uint(1).byte(0).uint(2).uint(0) // path "pc": position timeline, 2 frames, 0 beziers
      .float(0).float(0.5).float(1).float(0.9).byte(1);
    // deform: skin 0 (default), slot hand, attachment mesh: 2 frames, linear
    w.uint(1).uint(0).uint(1).uint(1).uint(1).uint(2).uint(2).uint(0)
      .float(0).uint(0)
      .float(1).byte(0).uint(2).uint(1).floats(0.5, -0.5);
    // draw order: 1 key moving slot "hand" by +5 (a plain varint; the reader does not validate permutations)
    w.uint(1).float(0.25).uint(1).uint(1).uint(0xffffffff % 1 === 0 ? 5 : 0);
    // events: 1 key at t=0.5, event 0, int 7, float 2, has string, "y"
    w.uint(1).float(0.5).uint(0).uint(14).float(2).bool(true).string('y');

    const doc = readSpine40Binary(w.bytes());
    expect(doc.transform![0]).toMatchObject({ name: 'tc', order: 1, skin: true, bones: ['arm'], target: 'root', local: true,
      relative: false, rotation: 1, y: 3, shearY: 6, mixRotate: expect.closeTo(0.1), mixShearY: expect.closeTo(0.6) });
    expect(doc.path![0]).toMatchObject({ name: 'pc', bones: ['root', 'arm'], target: 'body', positionMode: 'percent',
      spacingMode: 'percent', rotateMode: 'chain', rotation: 1, spacing: 3, mixRotate: 0.5, mixX: 0.25, mixY: 0.75 });
    expect(doc.skins[0].attachments.hand.linked).toMatchObject({ type: 'linkedmesh', parent: 'mesh', deform: true });
    expect(doc.skins[1]).toMatchObject({ name: 'rig', bones: ['arm'], transform: ['tc'], path: ['pc'] });
    expect(doc.skins[1].attachments.body.head).toMatchObject({ type: 'point', rotation: 45, x: 3, y: 4 });
    expect(doc.events).toEqual({ head: { int: -3, float: 1.5, string: 'x' } });
    const anim = doc.animations!.all;
    expect(anim.slots!.hand.attachment).toEqual([{ time: 0, name: 'mesh' }, { time: 1, name: null }]);
    expect(anim.path!.pc.position![0]).toMatchObject({ time: 0, position: 0.5, curve: 'stepped' });
    expect(anim.deform!.default.hand.mesh[1]).toMatchObject({ time: 1, offset: 1, vertices: [0.5, -0.5] });
    expect(anim.deform!.default.hand.mesh[0].vertices).toEqual([]);
    expect(anim.draworder![0]).toMatchObject({ time: 0.25, offsets: [{ slot: 'hand', offset: 5 }] });
    expect(anim.events![0]).toMatchObject({ time: 0.5, name: 'head', int: 7, float: 2, string: 'y' });
  });

  it('reads open path attachments (one length per three vertices) and 4.1 meshes with nonessential data (sequence before edges)', () => {
    const w = new Writer();
    // Layouts confirmed on real 4.0.47 / 4.1.20 exports: path lengths are vertexCount / 3 even for
    // open paths, and a 4.1 mesh's sequence flag sits between the hull and the nonessential edges.
    w.byte(1, 2, 3, 4, 5, 6, 7, 8).string('4.1.20').floats(-10, -20, 100, 200).bool(true).float(30).string(null).string(null);
    w.uint(2).string('mesh').string('line');
    w.uint(1).string('root').floats(0, 0, 0, 1, 1, 0, 0, 10).uint(0).bool(false).uint32(0x9b9b9bff);
    w.uint(1).string('body').uint(0).uint32(0xffffffff).uint32(0xffffffff).uint(0).uint(0);
    w.uint(0).uint(0).uint(0); // ik, transform, path constraints
    w.uint(1).uint(0).uint(2); // default skin: slot 0, two attachments
    w.uint(1).uint(0).byte(2).uint(0).uint32(0xffffffff).uint(3).floats(0, 0, 1, 0, 0, 1)
      .uint(3).byte(0, 0, 0, 1, 0, 2).bool(false).floats(0, 0, 10, 0, 0, 10).uint(3)
      .bool(false)                                  // 4.1 sequence: none
      .uint(6).byte(0, 0, 0, 2, 0, 2, 0, 4, 0, 4, 0, 0) // nonessential edges
      .floats(10, 10);                              // nonessential width, height
    w.uint(2).uint(0).byte(4).bool(false).bool(true).uint(6).bool(false)
      .floats(0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5)   // 6 vertices
      .floats(7, 8)                                 // 6 / 3 = 2 lengths, open path
      .uint32(0xff8800ff);                          // nonessential colour
    w.uint(0).uint(0).uint(0); // named skins, events, animations
    const doc = readSpine40Binary(w.bytes());
    expect(doc.skins[0].attachments.body.mesh).toMatchObject({ type: 'mesh', hull: 3, edges: [0, 2, 2, 4, 4, 0], width: 10, height: 10 });
    expect(doc.skins[0].attachments.body.line).toMatchObject({ type: 'path', closed: false, constantSpeed: true, vertexCount: 6, lengths: [7, 8] });
  });

  it('rejects other versions, truncated data, trailing bytes and bad indices with a clear error', () => {
    const wrong = new Writer();
    header(wrong, '4.2.33');
    expect(() => readSpine40Binary(wrong.bytes())).toThrow(/Unsupported Spine binary version "4\.2\.33"/);

    const good = new Writer();
    setup(good);
    good.uint(0).uint(0).uint(0).uint(0).uint(0).uint(0).uint(0); // ik, transform, path, default skin, skins, events, animations
    const bytes = good.bytes();
    expect(readSpine40Binary(bytes).bones).toHaveLength(2);

    expect(() => readSpine40Binary(bytes.subarray(0, bytes.length - 12))).toThrow(Spine40BinaryError);
    expect(() => readSpine40Binary(new Uint8Array([...bytes, 0]))).toThrow(/unread bytes/);
    expect(() => readSpine40Binary(new Uint8Array())).toThrow(Spine40BinaryError);

    try { readSpine40Binary(bytes.subarray(0, bytes.length - 12)); } catch (error) {
      expect(error).toBeInstanceOf(Spine40BinaryError);
      const failure = error as Spine40BinaryError;
      expect(failure.partial.bones).toHaveLength(2); // everything read before the failing section is kept
      expect(failure.offset).toBeGreaterThan(0);
    }

    const badSlotBone = new Writer();
    header(badSlotBone);
    badSlotBone.uint(0).uint(1).string('root').floats(0, 0, 0, 1, 1, 0, 0, 0).uint(0).bool(false)
      .uint(1).string('s').uint(7).uint32(0).uint32(0xffffffff).uint(0).uint(0);
    expect(() => readSpine40Binary(badSlotBone.bytes())).toThrow(/slot bone index 7/);
  });

  it('reads 4.1 sequences on region and mesh attachments, sequence and deform attachment timelines, and gates by version', () => {
    const build = (version: string, v41: boolean): Uint8Array => {
      const w = new Writer();
      setup(w, version);
      w.uint(0).uint(0).uint(0); // ik, transform, path
      // default skin: slot 0 -> region "head" with a sequence, mesh "mesh" without one
      w.uint(1).uint(0).uint(2);
      w.uint(1).uint(0).byte(0).uint(0).floats(5, 1, 2, 1, 1, 30, 40).uint32(0xff0000ff);
      if (v41) w.bool(true).uint(3).uint(1).uint(2).uint(1); // count 3, start 1, digits 2, setup index 1
      w.uint(2).uint(0).byte(2).uint(0).uint32(0xffffffff).uint(3).floats(0, 0, 1, 0, 0, 1)
        .uint(3).byte(0, 0, 0, 1, 0, 2).bool(false).floats(0, 0, 10, 0, 0, 10).uint(3);
      if (v41) w.bool(false);
      w.uint(0).uint(0); // named skins, events
      w.uint(1).string('seq').uint(v41 ? 2 : 1); // one animation, declared timelines
      w.uint(0).uint(0).uint(0).uint(0).uint(0); // slots, bones, ik, transform, path
      if (v41) {
        w.uint(1).uint(0).uint(1).uint(0).uint(2); // attachment timelines: skin 0, slot 0, 2 timelines
        w.uint(1).byte(1).uint(2) // attachment "head": sequence timeline, 2 frames
          .float(0).uint32(2).float(0.1) // loop, index 0, delay 0.1
          .float(0.5).uint32((3 << 4) | 1).float(0.2); // once, index 3, delay 0.2
        w.uint(2).byte(0).uint(2).uint(0) // attachment "mesh": deform timeline, 2 frames, 0 beziers
          .float(0).uint(0)
          .float(1).byte(0).uint(2).uint(0).floats(0.5, -0.5);
      } else {
        w.uint(1).uint(0).uint(1).uint(0).uint(1).uint(2).uint(2).uint(0).float(0).uint(0).float(1).byte(0).uint(2).uint(0).floats(0.5, -0.5);
      }
      w.uint(0).uint(0); // draw order, events
      return w.bytes();
    };

    const doc = readSpine40Binary(build('4.1.20', true));
    expect(doc.skeleton.spine).toBe('4.1.20');
    expect(doc.skins[0].attachments.body.head).toMatchObject({ type: 'region', width: 30, sequence: { count: 3, start: 1, digits: 2, setupIndex: 1 } });
    expect(doc.skins[0].attachments.body.mesh.sequence).toBeUndefined();
    const anim = doc.animations!.seq;
    expect(anim.attachments!.default.body.head.sequence).toEqual([
      { time: 0, mode: 'loop', index: 0, delay: expect.closeTo(0.1) },
      { time: 0.5, mode: 'once', index: 3, delay: expect.closeTo(0.2) },
    ]);
    // Deform is kept both in the 4.1 attachments section and where the 4.0 importer path reads it.
    expect(anim.attachments!.default.body.mesh.deform).toHaveLength(2);
    expect(anim.deform!.default.body.mesh[1]).toMatchObject({ time: 1, offset: 0, vertices: [0.5, -0.5] });
    expect(spineAnimationDuration(anim)).toBe(1);

    // Without the 4.1 bytes the same content is a valid 4.0 file; an unsupported version is refused, truncation fails loudly.
    expect(readSpine40Binary(build('4.0.47', false)).animations!.seq.deform!.default.body.mesh).toHaveLength(2);
    expect(() => readSpine40Binary(build('4.2.0', true))).toThrow(/Unsupported Spine binary version "4\.2\.0"/);
    expect(() => readSpine40Binary(build('4.1.20', true).subarray(0, 120))).toThrow(Spine40BinaryError);
  });

  it('reads the 4.1 alpha slot timeline and preserves a trailing animation', () => {
    const w = new Writer();
    setup(w, '4.1.20');
    w.uint(0).uint(0).uint(0); // IK, transform, path
    w.uint(0).uint(0).uint(0); // default skin, named skins, events
    w.uint(2).string('fade').uint(1);
    w.uint(1).uint(0).uint(1).byte(5).uint(3).uint(1)
      .float(0).byte(255)
      .float(0.5).byte(128).byte(2).floats(0.125, 1, 0.375, 0.5)
      .float(1).byte(0).byte(1);
    w.uint(0).uint(0).uint(0).uint(0).uint(0).uint(0).uint(0);
    w.string('tail').uint(0).uint(0).uint(0).uint(0).uint(0).uint(0).uint(0).uint(0).uint(0);

    const { animations } = readSpine40Binary(w.bytes());
    expect(Object.keys(animations!)).toEqual(['fade', 'tail']);
    expect(animations!.fade.slots!.body.alpha).toEqual([
      { time: 0, value: 1, curve: 0.125, c2: 1, c3: 0.375, c4: 0.5 },
      { time: 0.5, value: 128 / 255, curve: 'stepped' },
      { time: 1, value: 0 },
    ]);
  });

  it('rejects a sequence whose setup index is out of range', () => {
    const w = new Writer();
    setup(w, '4.1.20');
    w.uint(0).uint(0).uint(0);
    w.uint(1).uint(0).uint(1).uint(1).uint(0).byte(0).uint(0).floats(0, 0, 0, 1, 1, 1, 1).uint32(0xffffffff)
      .bool(true).uint(2).uint(0).uint(1).uint(2);
    expect(() => readSpine40Binary(w.bytes())).toThrow(/Invalid sequence/);
  });
});

// ---------------------------------------------------------------------------------------------
// Real files (third-party assets, read only, never copied). Each folder is skipped when absent.
interface RealSet { label: string; version: string; dir: string; files: Array<[string, string, [number, number, number]]> }
const realSets: RealSet[] = [
  {
    label: 'real 4.0.47 files', version: '4.0.47',
    dir: process.env.L2D_SPINE_FIXTURES ?? 'C:\\Users\\Rick\\Documents\\ChatGPT\\Hardware Monitor\\work\\character-probe\\library\\c010',
    files: [
      ['c010_00.skel', 'c010_00.atlas', [302, 149, 6]],
      [join('aim', 'c010_aim_00.skel'), join('aim', 'c010_aim_00.atlas'), [163, 66, 12]],
      [join('cover', 'c010_cover_00.skel'), join('cover', 'c010_cover_00.atlas'), [203, 146, 13]],
    ],
  },
  {
    label: 'real 4.1.20 files', version: '4.1.20',
    dir: process.env.L2D_SPINE_FIXTURES_41 ?? 'C:\\Users\\Rick\\AppData\\Local\\Lumen HUD\\characters\\c502',
    files: [
      ['c502_00.skel', 'c502_00.atlas', [349, 293, 7]],
      [join('aim', 'c502_aim_00.skel'), join('aim', 'c502_aim_00.atlas'), [117, 61, 4]],
      [join('cover', 'c502_cover_00.skel'), join('cover', 'c502_cover_00.atlas'), [211, 171, 9]],
    ],
  },
];

function allNumbers(value: unknown, visit: (n: number) => void): void {
  if (typeof value === 'number') visit(value);
  else if (Array.isArray(value)) for (const v of value) allNumbers(v, visit);
  else if (value && typeof value === 'object') for (const v of Object.values(value)) allNumbers(v, visit);
}

function keyArrays(value: unknown, visit: (keys: Array<{ time: number }>) => void): void {
  if (Array.isArray(value)) {
    if (value.length && value.every(v => v && typeof v === 'object' && typeof (v as { time?: unknown }).time === 'number')) visit(value);
  } else if (value && typeof value === 'object') for (const v of Object.values(value)) keyArrays(v, visit);
}

function stats(name: string, doc: SpineDocument): string {
  const types: Record<string, number> = {};
  let sequences = 0;
  for (const skin of doc.skins) for (const slot of Object.values(skin.attachments)) for (const att of Object.values(slot)) {
    types[att.type] = (types[att.type] ?? 0) + 1;
    if (att.sequence) sequences++;
  }
  const anims = Object.entries(doc.animations ?? {}).map(([n, a]) => `${n}=${spineAnimationDuration(a).toFixed(3)}s`).join(', ');
  return [
    `[${name}] bones=${doc.bones.length} slots=${doc.slots.length} ik=${doc.ik?.length ?? 0} transform=${doc.transform?.length ?? 0} path=${doc.path?.length ?? 0}`,
    `  skins=${doc.skins.map(s => s.name).join(',')} events=${Object.keys(doc.events ?? {}).join(',') || '-'}`,
    `  attachments ${JSON.stringify(types)} with sequences=${sequences}`,
    `  bones with shear=${doc.bones.filter(b => b.shearX || b.shearY).length} non-normal inheritance=${doc.bones.filter(b => b.transform !== 'normal').length}`,
    `  slots with non-default blend=${doc.slots.filter(s => s.blend !== 'normal').length} non-white colour=${doc.slots.filter(s => s.color !== 'ffffffff').length} dark=${doc.slots.filter(s => s.dark).length}`,
    `  animations: ${anims}`,
  ].join('\n');
}

/** Atlas region names an attachment needs: its path/name, or for a sequence the base name plus each numbered frame. */
function atlasNames(att: SpineAttachment, key: string): string[] {
  const base = (att.path as string | undefined) ?? att.name ?? key;
  const seq = att.sequence as { count: number; start: number; digits: number } | undefined;
  if (!seq) return [base];
  return Array.from({ length: seq.count }, (_, i) => base + String(seq.start + i).padStart(seq.digits, '0'));
}

for (const set of realSets) {
  describe.skipIf(!existsSync(set.dir))(`readSpine40Binary (${set.label})`, () => {
    for (const [skelName, atlasName, [bones, slots, iks]] of set.files) {
      const skelPath = join(set.dir, skelName);
      describe.skipIf(!existsSync(skelPath))(skelName, () => {
        const doc = existsSync(skelPath) ? readSpine40Binary(new Uint8Array(readFileSync(skelPath))) : (undefined as never);

        it('consumes the whole file with the expected counts', () => {
          console.log(stats(skelName, doc));
          expect(doc.bones).toHaveLength(bones);
          expect(doc.slots).toHaveLength(slots);
          expect(doc.ik).toHaveLength(iks);
          expect(doc.skeleton.spine).toBe(set.version);
        });

        it('resolves setup attachments and keeps meshes and weights consistent', () => {
          const byName = new Map(doc.slots.map((s, i) => [s.name, i]));
          const def = doc.skins[0];
          for (const slot of doc.slots) {
            if (slot.attachment !== undefined) expect(def.attachments[slot.name]?.[slot.attachment], `${slot.name}/${slot.attachment}`).toBeDefined();
          }
          for (const [slotName, atts] of Object.entries(def.attachments)) {
            expect(byName.has(slotName)).toBe(true);
            for (const att of Object.values(atts)) {
              if (att.type !== 'mesh') continue;
              const vertexCount = att.vertexCount as number;
              const uvs = att.uvs as number[], triangles = att.triangles as number[], vertices = att.vertices as number[];
              expect(uvs.length).toBe(2 * vertexCount);
              expect(triangles.length % 3).toBe(0);
              for (const t of triangles) expect(t >= 0 && t < vertexCount).toBe(true);
              expect(att.hull as number).toBeLessThanOrEqual(vertexCount);
              if (vertices.length === vertexCount * 2) continue;
              let i = 0, vertex = 0;
              while (i < vertices.length) {
                const count = vertices[i++];
                let sum = 0;
                for (let b = 0; b < count; b++, i += 4) {
                  expect(vertices[i]).toBeGreaterThanOrEqual(0);
                  expect(vertices[i]).toBeLessThan(bones);
                  sum += vertices[i + 3];
                }
                expect(sum).toBeCloseTo(1, 2);
                vertex++;
              }
              expect(vertex).toBe(vertexCount);
            }
          }
        });

        it('finds every region/mesh texture name in the sibling atlas', () => {
          const atlas = parseSpineAtlas(readFileSync(join(set.dir, atlasName), 'utf8'));
          const names = new Set(atlas.flatMap(page => page.regions.map(r => r.name)));
          for (const skin of doc.skins) for (const atts of Object.values(skin.attachments)) {
            for (const [key, att] of Object.entries(atts)) {
              if (att.type !== 'region' && att.type !== 'mesh' && att.type !== 'linkedmesh') continue;
              for (const region of atlasNames(att, key)) expect(names.has(region), region).toBe(true);
            }
          }
        });

        it('has well-formed animations with finite numbers', () => {
          const names = Object.keys(doc.animations ?? {});
          expect(names.length).toBeGreaterThan(0);
          let positive = 0;
          for (const [name, anim] of Object.entries(doc.animations!)) {
            const duration = spineAnimationDuration(anim);
            expect(duration, name).toBeGreaterThanOrEqual(0);
            if (duration > 0) positive++;
            keyArrays(anim, keys => {
              for (let i = 1; i < keys.length; i++) expect(keys[i].time).toBeGreaterThanOrEqual(keys[i - 1].time);
            });
            // Deform ranges fit their mesh (deform values are (x, y) pairs per vertex).
            for (const [skinName, bySlot] of Object.entries(anim.deform ?? {})) {
              const skin = doc.skins.find(s => s.name === skinName)!;
              for (const [slotName, byAtt] of Object.entries(bySlot)) for (const [attName, keys] of Object.entries(byAtt)) {
                const att = skin.attachments[slotName]?.[attName] ?? doc.skins[0].attachments[slotName]?.[attName];
                if (!att || att.type !== 'mesh') continue;
                // Unweighted: 2 per vertex. Weighted: 2 per (bone, vertex) pair, i.e. one (x, y) per bone entry.
                const flat = att.vertices as number[], vertexCount = att.vertexCount as number;
                let limit = vertexCount * 2;
                if (flat.length !== limit) {
                  limit = 0;
                  for (let i = 0; i < flat.length; i += 1 + 4 * flat[i]) limit += 2 * flat[i];
                }
                for (const key of keys as unknown as Array<{ offset?: number; vertices: number[] }>) {
                  expect((key.offset ?? 0) + key.vertices.length).toBeLessThanOrEqual(limit);
                }
              }
            }
          }
          expect(positive).toBeGreaterThan(0);
          allNumbers(doc, n => { if (!Number.isFinite(n)) throw new Error('non-finite number'); });
        });
      });
    }

    it('has the sample folder layout', () => {
      expect(readdirSync(set.dir).some(f => f.endsWith('.skel'))).toBe(true);
    });
  });
}
