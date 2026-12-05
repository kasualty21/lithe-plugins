import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { binaryVersion, readSpine40Binary, spineBinaryLayout, type SpineAnimation, type SpineDocument, type SpineKey } from './spine-40-binary';
import { writeSpineBinary } from './spine-40-binary-writer';

/** Bezier curve fields in the reader's form (`curve` = cx1 of channel 0, then c2..c{4n}); float32-exact values. */
function bez(channels: number, seed = 0): Partial<SpineKey> {
  const values = Array.from({ length: channels * 4 }, (_, i) => ((i + seed) % 8) / 8);
  const key: Record<string, unknown> = { curve: values[0] };
  for (let i = 1; i < values.length; i++) key[`c${i + 1}`] = values[i];
  return key as Partial<SpineKey>;
}

/** A document in exactly the form `readSpine40Binary` produces, covering every section the reader handles. */
function makeDoc(version: '4.0.47' | '4.1.20', nonessential: boolean): SpineDocument {
  const v41 = version === '4.1.20';
  const ne = <T extends object>(fields: T): T | Record<string, never> => (nonessential ? fields : {});
  const seq = (sequence: object) => (v41 ? { sequence } : {});
  const inherit = ['normal', 'onlyTranslation', 'noRotationOrReflection', 'noScale', 'noScaleOrReflection'];
  const bones: SpineDocument['bones'] = [
    { name: 'root', rotation: 0, x: 0, y: 0, scaleX: 1, scaleY: 1, shearX: 0, shearY: 0, length: 0, transform: 'normal', skin: false, ...ne({ color: '9b9b9bff' }) },
    ...inherit.map((transform, i) => ({
      name: `b${i}`, parent: i === 0 ? 'root' : `b${i - 1}`, rotation: 12.5 * i, x: i, y: -2 * i, scaleX: 1.5, scaleY: 0.75,
      shearX: i === 2 ? 4 : 0, shearY: i === 3 ? -6 : 0, length: 20 + i, transform, skin: i === 4, ...ne({ color: 'ff00ff80' }),
    })),
    { name: '7', parent: 'root', rotation: 0, x: 0, y: 0, scaleX: 1, scaleY: 1, shearX: 0, shearY: 0, length: 5, transform: 'normal', skin: false, ...ne({ color: '989898ff' }) },
  ];
  const slots: SpineDocument['slots'] = [
    { name: 'body', bone: 'b0', color: 'ffffffff', blend: 'normal', attachment: 'body' },
    { name: 'arm', bone: 'b1', color: '11223344', dark: 'aabbcc', blend: 'additive', attachment: 'arm-mesh' },
    { name: 'fx', bone: 'b2', color: 'ffffff80', blend: 'multiply' },
    { name: 'clip', bone: 'root', color: 'ffffffff', blend: 'screen', attachment: 'clipper' },
    { name: 'rail', bone: 'root', color: 'ffffffff', blend: 'normal', attachment: 'rail' },
  ];
  const weighted = [1, 0, 1, 2, 1, 2, 1, 3, 4, 0.5, 2, 5, 6, 0.5, 1, 6, 7, 8, 1];
  const attachments: SpineDocument['skins'][number]['attachments'] = {
    body: {
      body: { type: 'region', path: 'images/body', rotation: 90, x: 1, y: 2, scaleX: 1, scaleY: -1, width: 64, height: 128, color: 'ffffffff', ...seq({ count: 3, start: 1, digits: 2, setupIndex: 1 }) },
      'body-alt': { type: 'region', name: 'body_alt', rotation: 0, x: 0, y: 0, scaleX: 1, scaleY: 1, width: 10, height: 10, color: 'ff0000ff' },
      hitbox: { type: 'boundingbox', vertexCount: 3, vertices: [0, 0, 10, 0, 0, 10], ...ne({ color: '60f000ff' }) },
      spot: { type: 'point', rotation: 45, x: 3, y: 4, ...ne({ color: 'f1f100ff' }) },
    },
    arm: {
      'arm-mesh': {
        type: 'mesh', path: 'arm', color: 'ffffffff', uvs: [0, 0, 1, 0, 0.5, 1], triangles: [0, 1, 2], vertices: weighted, hull: 3,
        ...seq({ count: 2, start: 0, digits: 1, setupIndex: 0 }), ...ne({ edges: [0, 2, 2, 4, 4, 0], width: 32, height: 48 }), vertexCount: 3,
      },
      'arm-plain': { type: 'mesh', color: 'ffffffff', uvs: [0, 0, 1, 0, 0, 1, 1, 1], triangles: [0, 1, 2, 1, 3, 2], vertices: [0, 0, 8, 0, 0, 8, 8, 8], hull: 4, ...ne({ edges: [], width: 8, height: 8 }), vertexCount: 4 },
      'arm-linked': { type: 'linkedmesh', path: 'arm2', color: 'ffff00ff', parent: 'arm-mesh', deform: true, ...ne({ width: 32, height: 48 }) },
    },
    clip: {
      clipper: { type: 'clipping', end: 'rail', vertexCount: 4, vertices: [1, 0, 1, 2, 1, 1, 0, 3, 4, 1, 1, 0, 5, 6, 1, 1, 0, 7, 8, 1], ...ne({ color: 'ce3a3aff' }) },
    },
    rail: {
      rail: { type: 'path', closed: false, constantSpeed: true, vertexCount: 6, vertices: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5], lengths: [10, 20], ...ne({ color: 'ff7f00ff' }) },
      loop: { type: 'path', closed: true, constantSpeed: false, vertexCount: 3, vertices: [1, 0, 0, 0, 1, 1, 1, 1, 1, 1, 1, 2, 2, 2, 1], lengths: [5], ...ne({ color: 'ff7f00ff' }) },
    },
  };
  const named: SpineDocument['skins'][number] = {
    name: 'armor', bones: ['b4'], ik: ['reach'], transform: ['follow'], path: ['along'],
    attachments: {
      arm: {
        'arm-mesh': { type: 'linkedmesh', color: 'ffffffff', skin: 'default', parent: 'arm-mesh', deform: false, ...seq({ count: 1, start: 0, digits: 0, setupIndex: 0 }), ...ne({ width: 1, height: 2 }) },
      },
      fx: { glow: { type: 'region', path: 'fx/glow', rotation: 0, x: 0, y: 0, scaleX: 2, scaleY: 2, width: 16, height: 16, color: '00ff0080' } },
    },
  };
  const ikKeys: SpineKey[] = [
    { time: 0, mix: 1, softness: 0, bendPositive: true, compress: false, stretch: true, ...bez(2) },
    { time: 0.5, mix: 0.5, softness: 2, bendPositive: false, compress: true, stretch: false, curve: 'stepped' },
    { time: 1, mix: 0, softness: 4, bendPositive: true, compress: false, stretch: false },
  ];
  const deformKeys: SpineKey[] = [
    { time: 0, vertices: [], ...bez(1, 3) },
    { time: 0.25, offset: 2, vertices: [0.5, -0.5, 1, 1], curve: 'stepped' },
    { time: 1, vertices: [] },
  ];
  const anim: SpineAnimation = {
    slots: {
      body: {
        attachment: [{ time: 0, name: 'body-alt' }, { time: 0.5, name: null }, { time: 1, name: 'body' }],
        rgba: [{ time: 0, color: 'ffffffff', ...bez(4, 1) }, { time: 0.5, color: 'ff000080', curve: 'stepped' }, { time: 1, color: '00ff00ff' }],
        alpha: [{ time: 0, value: 0.2, ...bez(1, 2) }, { time: 1, value: 1 }],
      },
      arm: {
        rgb: [{ time: 0, color: 'ffffff', ...bez(3) }, { time: 1, color: '102030' }],
        rgba2: [{ time: 0, light: 'ffffffff', dark: '000000', ...bez(7, 5) }, { time: 1, light: '80808080', dark: '112233' }],
        rgb2: [{ time: 0, light: 'ffffff', dark: '000000', curve: 'stepped' }, { time: 0.5, light: 'a0a0a0', dark: '010203', ...bez(6, 4) }, { time: 1, light: '000000', dark: 'ffffff' }],
      },
    },
    bones: {
      b1: {
        rotate: [{ time: 0, value: 0, ...bez(1) }, { time: 0.5, value: 30, curve: 'stepped' }, { time: 1, value: 0 }],
        translate: [{ time: 0, x: 0, y: 0, ...bez(2, 6) }, { time: 1, x: 10, y: -5 }],
        translatex: [{ time: 0, value: 1 }, { time: 1, value: 2 }],
        translatey: [{ time: 0, value: 3 }],
        scale: [{ time: 0, x: 1, y: 1, curve: 'stepped' }, { time: 1, x: 2, y: 0.5 }],
        scalex: [{ time: 0, value: 1.25 }],
        scaley: [{ time: 0, value: 0.75 }],
        shear: [{ time: 0, x: 0, y: 0, ...bez(2, 2) }, { time: 1, x: 5, y: 6 }],
        shearx: [{ time: 0, value: 3 }],
        sheary: [{ time: 0, value: -3 }],
      },
      7: { rotate: [{ time: 0, value: 1 }] },
    },
    ik: { reach: ikKeys },
    transform: {
      follow: [
        { time: 0, mixRotate: 1, mixX: 1, mixY: 1, mixScaleX: 0, mixScaleY: 0, mixShearY: 0.5, ...bez(6, 7) },
        { time: 1, mixRotate: 0, mixX: 0.5, mixY: 0.25, mixScaleX: 1, mixScaleY: 1, mixShearY: 1 },
      ],
    },
    path: {
      along: {
        position: [{ time: 0, position: 0, ...bez(1) }, { time: 1, position: 1 }],
        spacing: [{ time: 0, spacing: 2 }],
        mix: [{ time: 0, mixRotate: 1, mixX: 1, mixY: 0, ...bez(3, 1) }, { time: 1, mixRotate: 0, mixX: 0.5, mixY: 1 }],
      },
    },
    deform: { default: { arm: { 'arm-mesh': deformKeys } } },
    draworder: [
      { time: 0, offsets: [{ slot: 'fx', offset: -2 }, { slot: 'body', offset: 3 }] },
      { time: 1 },
    ],
    events: [
      { time: 0, name: 'step', int: -4, float: 0.5 },
      { time: 0.5, name: 'step', int: 1, float: 0, string: 'override' },
      { time: 0.75, name: 'labelled', int: 0, float: 0, string: 'default text' },
      { time: 1, name: 'sound', int: 2, float: 1.5, string: '', volume: 0.5, balance: -1 },
    ],
  };
  if (v41) {
    anim.attachments = {
      default: { arm: { 'arm-mesh': { deform: deformKeys } } },
      armor: { arm: { 'arm-mesh': { sequence: [
        { time: 0, mode: 'hold', index: 0, delay: 0 },
        { time: 0.5, mode: 'pingpongReverse', index: 1, delay: 0.25 },
        { time: 1, mode: 'loop', index: -1, delay: 0.125 },
      ] } } },
    };
  }
  return {
    skeleton: {
      hash: '0123456789abcdef', spine: version, x: -10, y: -20, width: 100, height: 200,
      ...ne({ fps: 30, images: './images/', audio: 'sounds' }),
    },
    bones,
    slots,
    ik: [
      { name: 'reach', order: 2, skin: true, bones: ['b0', 'b1'], target: 'b3', mix: 0.5, softness: 2, bendPositive: false, compress: true, stretch: false, uniform: true },
      { name: 'single', order: 0, skin: false, bones: ['b2'], target: 'root', mix: 1, softness: 0, bendPositive: true, compress: false, stretch: true, uniform: false },
    ],
    transform: [
      { name: 'follow', order: 1, skin: true, bones: ['b2', 'b3'], target: 'b0', local: true, relative: false, rotation: 10, x: 1, y: 2,
        scaleX: 0.5, scaleY: 0.25, shearY: 3, mixRotate: 1, mixX: 0.5, mixY: 0.25, mixScaleX: 0, mixScaleY: 1, mixShearY: 0.75 },
    ],
    path: [
      { name: 'along', order: 3, skin: true, bones: ['b4'], target: 'rail', positionMode: 'fixed', spacingMode: 'percent', rotateMode: 'chain scale',
        rotation: 5, position: 0.5, spacing: 1, mixRotate: 1, mixX: 0.5, mixY: 0.25 },
      { name: 'along2', order: 4, skin: false, bones: ['b3'], target: 'rail', positionMode: 'percent', spacingMode: 'length', rotateMode: 'tangent',
        rotation: 0, position: 0, spacing: 0, mixRotate: 1, mixX: 1 },
    ],
    skins: [{ name: 'default', attachments }, named],
    events: {
      step: { int: 0, float: 0 },
      labelled: { int: 1, float: 2, string: 'default text' },
      sound: { int: 0, float: 0, audio: 'boom.ogg', volume: 1, balance: 0.5 },
    },
    animations: { idle: anim, empty: {} },
  };
}

describe('writeSpineBinary (synthetic round trip)', () => {
  for (const version of ['4.0.47', '4.1.20'] as const) {
    for (const nonessential of [true, false]) {
      it(`${version}, nonessential ${nonessential}: write -> read deep-equals the input`, () => {
        const doc = makeDoc(version, nonessential);
        const bytes = writeSpineBinary(doc);
        const back = readSpine40Binary(bytes);
        expect(back).toEqual(doc);
        // Writing what was read reproduces the same bytes.
        expect(writeSpineBinary(back)).toEqual(bytes);
      });
    }
  }

  it('drops nonessential data when asked, and the result still reads', () => {
    const doc = makeDoc('4.1.20', true);
    const back = readSpine40Binary(writeSpineBinary(doc, { nonessential: false }));
    expect(back.skeleton.fps).toBeUndefined();
    expect(back).toEqual(makeDoc('4.1.20', false));
  });

  it('converts a 4.0 document to the 4.1 layout via `version`', () => {
    const doc = makeDoc('4.0.47', false);
    const back = readSpine40Binary(writeSpineBinary(doc, { version: '4.1.20' }));
    expect(back.skeleton.spine).toBe('4.1.20');
    expect(back.skins).toEqual(doc.skins);
    expect(back.animations!.idle.slots).toEqual(doc.animations!.idle.slots);
    expect(back.animations!.idle.deform).toEqual(doc.animations!.idle.deform);
    expect(back.animations!.idle.attachments).toEqual({ default: { arm: { 'arm-mesh': { deform: doc.animations!.idle.deform!.default.arm['arm-mesh'] } } } });
  });

  it('refuses 4.1-only data (sequences) in the 4.0 layout', () => {
    expect(() => writeSpineBinary(makeDoc('4.1.20', false), { version: '4.0.47' })).toThrow(/Spine 4\.1/);
  });

  it('keeps a given shared-string table (duplicates included) and references the last copy', () => {
    const doc = makeDoc('4.0.47', false);
    const bytes = writeSpineBinary(doc, { strings: ['unused', 'body', 'body'] });
    const back = readSpine40Binary(bytes);
    expect(back).toEqual(doc);
    expect(spineBinaryLayout(back)!.strings.slice(0, 3)).toEqual(['unused', 'body', 'body']);
    expect(writeSpineBinary(back)).toEqual(bytes);
  });

  it('writes an edited document that still carries the layout of the file it was read from', () => {
    for (const version of ['4.0.47', '4.1.20'] as const) {
      const doc = readSpine40Binary(writeSpineBinary(makeDoc(version, true)));
      expect(spineBinaryLayout(doc)).toBeDefined();
      // Rename an attachment, add one under a new string, point a slot at it, drop and add animations and timelines.
      const body = doc.skins[0].attachments.body;
      body['body-renamed'] = body['body-alt'];
      delete body['body-alt'];
      body['brand-new'] = { type: 'region', path: 'images/new', rotation: 0, x: 0, y: 0, scaleX: 1, scaleY: 1, width: 4, height: 4, color: 'ffffffff' };
      doc.slots[2].attachment = 'brand-new';
      const idle = doc.animations!.idle;
      idle.slots!.body.attachment = [{ time: 0, name: 'body-renamed' }, { time: 1, name: 'brand-new' }];
      idle.bones!.b0 = { rotate: [{ time: 0, value: 5, curve: 'stepped' }, { time: 2, value: 6 }] };
      delete idle.bones!['7'];
      delete idle.events;
      delete doc.animations!.empty;
      doc.animations!.wave = { bones: { b3: { translatex: [{ time: 0, value: 1 }] } } };
      const back = readSpine40Binary(writeSpineBinary(doc));
      expect(back).toEqual(doc);
    }
  });

  it('rejects unknown names and unsupported versions', () => {
    const doc = makeDoc('4.0.47', false);
    expect(() => writeSpineBinary({ ...doc, slots: [{ ...doc.slots[0], bone: 'nope' }] })).toThrow(/Unknown bone "nope"/);
    expect(() => writeSpineBinary(doc, { version: '4.2.0' })).toThrow(/Unsupported/);
  });
});

// ---------------------------------------------------------------------------------------------
// Real files (third-party assets, read in place, never copied). Set L2D_SPINE_FIXTURES to a folder of .skel files.
//
// Byte identity: read -> write reproduces the original bytes when the reader's document can carry everything.
// `readSpine40Binary` keeps the shared-string table, the declared timeline counts and the file order of
// name-keyed records (integer-like names such as bone "0" would otherwise sort first) in `spineBinaryLayout`, and
// the writer references the LAST copy of a string the table holds twice, as Spine's exporter does. The known
// exception: a file that lists the same bone (or slot) twice in one animation's timeline groups. The JSON-shaped
// document has one entry per bone, so the reader keeps the later group's timelines and the earlier ones are not
// written back; the file comes out shorter but reads back to the same document.
const fixtureDir = process.env.L2D_SPINE_FIXTURES;
const skelFiles: string[] = [];
if (fixtureDir && existsSync(fixtureDir)) {
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir)) {
      const full = join(dir, entry);
      if (statSync(full).isDirectory()) walk(full);
      else if (entry.toLowerCase().endsWith('.skel')) skelFiles.push(full);
    }
  };
  walk(fixtureDir);
}

describe.skipIf(skelFiles.length === 0)('writeSpineBinary (L2D_SPINE_FIXTURES corpus)', () => {
  let identical = 0;
  let tested = 0;
  const different: string[] = [];
  afterAll(() => {
    console.log(`Spine binary writer: ${identical}/${tested} files byte-identical after read -> write`
      + (different.length ? `; semantic-only: ${different.join(', ')}` : ''));
  });
  for (const file of skelFiles) {
    const rel = relative(fixtureDir!, file);
    it(rel, () => {
      const bytes = new Uint8Array(readFileSync(file));
      if (!/^4\.[01]\./.test(binaryVersion(bytes) ?? '')) return; // only 4.0 / 4.1 binaries are in scope
      tested++;
      const first: SpineDocument = readSpine40Binary(bytes);
      const written = writeSpineBinary(first);
      expect(readSpine40Binary(written)).toEqual(first);
      // A document that went through JSON (as after editing it on disk) has no binary layout: still a faithful file.
      // (Compared with the JSON copy: JSON turns -0 into 0.)
      const plain = JSON.parse(JSON.stringify(first)) as SpineDocument;
      expect(spineBinaryLayout(plain)).toBeUndefined();
      expect(readSpine40Binary(writeSpineBinary(plain))).toEqual(plain);
      if (written.length === bytes.length && written.every((b, i) => b === bytes[i])) identical++;
      else different.push(rel);
    }, 60_000);
  }
});
