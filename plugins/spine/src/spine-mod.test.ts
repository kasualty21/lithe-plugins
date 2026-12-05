import { copyFileSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { applyOps } from '@lithe/core/edit/index';
import type { EditOp } from '@lithe/core/edit/types';
import type { RigData } from '@lithe/core/types';
import { importSpineProject } from './spine-import';
import { buildMod, openMod, pageHeader, readModManifest, removeAtlasRegions } from './spine-mod';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;
type Img = { w: number; h: number; data: Uint8Array };

const px = (seed: number, x: number, y: number): [number, number, number, number] => [(x * 13 + seed * 7) & 255, (y * 17 + seed * 29) & 255, (seed * 53) & 255, 255];
function img(seed: number, w: number, h: number, rect: [number, number, number, number] = [0, 0, w, h]): Img {
  const data = new Uint8Array(w * h * 4);
  for (let y = rect[1]; y < rect[1] + rect[3]; y++) for (let x = rect[0]; x < rect[0] + rect[2]; x++) data.set(px(seed, x, y), (y * w + x) * 4);
  return { w, h, data };
}
function crop(i: Img, x0: number, y0: number, w: number, h: number): Img {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(i.data.subarray(((y0 + y) * i.w + x0 + x) * 4, ((y0 + y) * i.w + x0 + x) * 4 + 4), (y * w + x) * 4);
  return { w, h, data };
}
function put(page: PNG, i: Img, ox: number, oy: number, rotated: boolean): void {
  for (let y = 0; y < i.h; y++) for (let x = 0; x < i.w; x++) {
    const [dx, dy] = rotated ? [ox + y, oy + (i.w - 1 - x)] : [ox + x, oy + y];
    page.data.set(i.data.subarray((y * i.w + x) * 4, (y * i.w + x) * 4 + 4), (dy * page.width + dx) * 4);
  }
}

const IMAGES = { body: img(1, 10, 10, [2, 3, 6, 4]), eyes_open: img(2, 8, 4), eyes_closed: img(3, 8, 4), arm: img(4, 6, 4), hat: img(5, 6, 6) };

// Compact "key:value" spelling (as game atlases often use); body is trimmed, arm is rotated.
const ATLAS = `char.png
size:64,64
filter:Linear,Linear
scale:1.5
body
bounds:20,0,6,4
offsets:2,3,10,10
eyes_open
bounds:0,0,8,4
eyes_closed
bounds:0,10,8,4
arm
bounds:10,0,6,4
rotate:true
hat
bounds:30,0,6,6
`;

function doc(): J {
  const eye = (path: string) => ({ type: 'mesh', path, uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 22, 4, 22, 4, 18, -4, 18], hull: 4, width: 8, height: 4 });
  return {
    skeleton: { hash: 'abc', spine: '4.1.24', x: -50, y: 0, width: 100, height: 100, images: './images/', audio: '' },
    bones: [
      { name: 'root' },
      { name: 'hip', parent: 'root', y: 20, length: 10 },
      { name: 'arm', parent: 'hip', x: 10, rotation: 90, length: 15 },
    ],
    slots: [
      { name: 'body', bone: 'hip', attachment: 'body' },
      { name: 'face', bone: 'hip', attachment: 'eyes_open' },
      { name: 'arm', bone: 'arm', attachment: 'arm', color: 'ffffffcc' },
    ],
    skins: [{
      name: 'default',
      attachments: {
        body: { body: { x: 0, y: 5, width: 10, height: 10 } },
        face: { eyes_open: eye('eyes_open'), eyes_closed: eye('eyes_closed') },
        arm: { arm: { x: 7, width: 6, height: 4 } },
      },
    }],
    animations: {
      idle: {
        bones: { hip: { rotate: [{ value: 0, curve: [0.33, 0, 0.66, 5] }, { time: 0.5, value: 5, curve: [0.83, 5, 1, 0] }, { time: 1, value: 0 }] } },
        slots: { face: { attachment: [{ time: 0.4, name: 'eyes_closed' }, { time: 0.5, name: 'eyes_open' }] } },
        attachments: { default: { face: { eyes_open: { deform: [{}, { time: 0.5, vertices: [0, 1, 0, 1] }, { time: 1 }] } } } },
        drawOrder: [{ time: 0.2, offsets: [{ slot: 'arm', offset: -2 }] }, { time: 0.6 }],
      },
      wave: {
        bones: { arm: { rotate: [{ value: 0 }, { time: 0.25, value: 30 }, { time: 0.5, value: 0 }] } },
        physics: { '': [{ time: 0 }] },
        slots: { arm: { rgba2: [{ light: 'ff8080ff', dark: '204060' }, { time: 0.5, light: 'ffffffff', dark: '000000' }] } },
      },
    },
  };
}

let root: string;
let counter = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'spine-mod-'));
  const page = new PNG({ width: 64, height: 64 });
  put(page, crop(IMAGES.body, 2, 3, 6, 4), 20, 0, false);
  put(page, IMAGES.eyes_open, 0, 0, false);
  put(page, IMAGES.eyes_closed, 0, 10, false);
  put(page, IMAGES.arm, 10, 0, true);
  put(page, IMAGES.hat, 30, 0, false);
  writeFileSync(join(root, 'char.png'), PNG.sync.write(page));
  writeFileSync(join(root, 'char.atlas'), ATLAS);
  writeFileSync(join(root, 'char.json'), JSON.stringify(doc(), null, '\t'));
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

/** A fresh mod project of char.json. */
function open() {
  const n = ++counter;
  const proj = join(root, `proj${n}`);
  const report = openMod(join(root, 'char.json'), proj);
  const rig = JSON.parse(readFileSync(join(proj, 'rig.json'), 'utf8')) as RigData;
  return { proj, report, rig, out: join(root, `build${n}`) };
}
function edit(proj: string, ops: EditOp[]): RigData {
  const rig = JSON.parse(readFileSync(join(proj, 'rig.json'), 'utf8')) as RigData;
  const size = (image: string) => { const p = PNG.sync.read(readFileSync(join(proj, image))); return [p.width, p.height] as const; };
  const next = applyOps(rig, ops, { imageSize: size }).rig;
  writeFileSync(join(proj, 'rig.json'), JSON.stringify(next, null, 2));
  return next;
}
const readImg = (file: string): Img => { const p = PNG.sync.read(readFileSync(file)); return { w: p.width, h: p.height, data: new Uint8Array(p.data) }; };
const writeImg = (file: string, i: Img) => { const p = new PNG({ width: i.w, height: i.h }); p.data.set(i.data); writeFileSync(file, PNG.sync.write(p)); };
const built = (out: string): J => JSON.parse(readFileSync(join(out, 'char.json'), 'utf8'));
const same = (a: string, b: string) => readFileSync(a).equals(readFileSync(b));
function reimport(out: string) {
  const dir = `${out}_re`;
  importSpineProject(join(out, 'char.json'), dir);
  return { dir, rig: JSON.parse(readFileSync(join(dir, 'rig.json'), 'utf8')) as RigData };
}

describe('openMod', () => {
  it('keeps the originals and records where every layer came from', () => {
    const { proj } = open();
    for (const f of ['char.json', 'char.atlas', 'char.png']) expect(same(join(proj, 'mod/base', f), join(root, f))).toBe(true);
    const m = readModManifest(proj)!;
    expect(m.source).toMatchObject({ skeleton: 'char.json', atlas: 'char.atlas', binary: false, spine: '4.1.24', indent: '\t' });
    expect(m.layers['face~eyes_closed']).toMatchObject({ slot: 'face', attachment: 'eyes_closed', skin: 'default', region: 'eyes_closed', visible: false });
    expect(m.images['body.png'].region).toBe('body');
    expect(Object.keys(m.animations)).toEqual(['idle', 'wave']);
  });

  it('refuses a folder that is not a mod project', () => {
    expect(() => buildMod(root, join(root, 'nope'))).toThrow(/not a mod project/);
  });
});

describe('buildMod', () => {
  it('copies the originals byte for byte when nothing was edited', () => {
    const { proj, out } = open();
    expect(buildMod(proj, undefined, { dryRun: true })).toMatchObject({ unchanged: true, changes: [] });
    const r = buildMod(proj, out);
    expect(r.unchanged).toBe(true);
    for (const f of ['char.json', 'char.atlas', 'char.png']) expect(same(join(out, f), join(root, f))).toBe(true);
  });

  it('repaints a trimmed region in place, leaving the skeleton, atlas and other pixels alone', () => {
    const { proj, out } = open();
    const file = join(proj, 'body.png');
    const art = readImg(file);
    for (let i = 0; i < art.data.length; i += 4) if (art.data[i + 3]) art.data[i] = 255 - art.data[i];
    writeImg(file, art);
    const r = buildMod(proj, out);
    expect(r.changes).toEqual([expect.stringMatching(/^texture "body": 24 pixel\(s\) repainted in place/)]);
    expect(same(join(out, 'char.json'), join(root, 'char.json'))).toBe(true);
    expect(same(join(out, 'char.atlas'), join(root, 'char.atlas'))).toBe(true);
    const page = readImg(join(out, 'char.png')), before = readImg(join(root, 'char.png'));
    let changed = 0;
    for (let y = 0; y < 64; y++) for (let x = 0; x < 64; x++) {
      const i = (y * 64 + x) * 4;
      if (page.data.subarray(i, i + 4).some((v, c) => v !== before.data[i + c])) {
        changed++;
        expect(x >= 20 && x < 26 && y >= 0 && y < 4).toBe(true);
      }
    }
    expect(changed).toBe(24);
    expect(readImg(join(reimport(out).dir, 'body.png')).data).toEqual(art.data);
  });

  it('repaints a rotated region in place', () => {
    const { proj, out } = open();
    const art = readImg(join(proj, 'arm.png'));
    art.data.set([1, 2, 3, 255], 0);
    writeImg(join(proj, 'arm.png'), art);
    buildMod(proj, out);
    expect(readImg(join(reimport(out).dir, 'arm.png')).data).toEqual(art.data);
  });

  it('moves art that grew past its trimmed area to an added page under the same region name', () => {
    const { proj, out } = open();
    const art = readImg(join(proj, 'body.png'));
    art.data.set([9, 9, 9, 255], 0); // top-left corner: outside the 6x4 trimmed box
    writeImg(join(proj, 'body.png'), art);
    const r = buildMod(proj, out);
    expect(r.changes[0]).toMatch(/texture "body": moved to an added page/);
    const atlas = readFileSync(join(out, 'char.atlas'), 'utf8');
    expect(atlas.match(/^body$/gm)).toHaveLength(1);
    expect(atlas).toMatch(/\n\nchar_mod\.png\nsize:16,16\nfilter:Linear,Linear\nscale:1\.5\nbody\nbounds:2,2,10,10\n$/);
    expect(same(join(out, 'char.png'), join(root, 'char.png'))).toBe(true);
    expect(readImg(join(reimport(out).dir, 'body.png')).data).toEqual(art.data);
  });

  it('replaces only the edited animation, with exact key times', () => {
    const { proj, out } = open();
    edit(proj, [{ op: 'set-key', anim: 'wave', bone: 'arm', prop: 'rotation', t: 0.25, v: -45 } as EditOp]);
    const r = buildMod(proj, out);
    expect(r.changes).toEqual(['animation "wave": bone "arm" rotate rewritten']);
    const before = doc(), after = built(out);
    expect(after.animations.idle).toEqual(before.animations.idle);
    expect(after.skins).toEqual(before.skins);
    expect(after.skeleton).toEqual(before.skeleton);
    expect(after.animations.wave.physics).toEqual(before.animations.wave.physics); // not a part Lithe touched
    expect(after.animations.wave.slots).toEqual(before.animations.wave.slots); // two-colour tint survives
    expect(after.animations.wave.bones.arm.rotate.map((k: J) => k.time ?? 0)).toEqual([0, 0.25, 0.5]);
    expect(after.animations.wave.bones.arm.rotate[1].value).toBe(45); // L2D clockwise -> Spine counter-clockwise
  });

  it('turns slot visibility keys back into the original slot\'s attachment timeline', () => {
    const { proj, out } = open();
    edit(proj, [
      { op: 'set-key', anim: 'idle', bone: 'hip', prop: 'rotation', t: 0.5, v: -8 } as EditOp,
      { op: 'set-layer-key', anim: 'idle', layer: 'face~eyes_closed', t: 0.45, visible: false } as EditOp,
    ]);
    const r = buildMod(proj, out);
    expect(r.changes).toEqual(['animation "idle": bone "hip" rotate, slot "face" attachment rewritten']);
    const idle = built(out).animations.idle;
    expect(idle.drawOrder).toEqual(doc().animations.idle.drawOrder);
    expect(idle.slots).toEqual({ face: { attachment: [{ time: 0.4, name: 'eyes_closed' }, { time: 0.45, name: null }, { time: 0.5, name: 'eyes_open' }] } });
    expect(idle.attachments).toEqual(doc().animations.idle.attachments); // untouched deform kept as written
  });

  it('writes an edited deform in the attachment\'s own vertex layout, in Spine\'s trimmed form', () => {
    const { proj, out } = open();
    const rig = edit(proj, [{ op: 'set-deform-key', anim: 'idle', layer: 'face', t: 0.5, edits: [{ region: 'all', translate: [1, 0] }] } as EditOp]);
    const want = rig.animations.find((a) => a.name === 'idle')!.deforms![0].keys[1].offsets;
    const r = buildMod(proj, out);
    expect(r.changes).toEqual(['animation "idle": deform of "face/eyes_open" rewritten']);
    const deform = built(out).animations.idle.attachments.default.face.eyes_open.deform;
    expect(deform.map((k: J) => k.time ?? 0)).toEqual([0, 0.5, 1]);
    expect(deform[0]).toEqual({ time: 0 });
    const back = reimport(out).rig.animations.find((a) => a.name === 'idle')!.deforms![0].keys[1].offsets;
    expect(back.map((v) => Math.round(v * 1000) / 1000)).toEqual(want.map((v) => Math.round(v * 1000) / 1000));
  });

  it('adds `<slot>~<name>` layers as attachments of that slot, and other new layers as new slots', () => {
    const { proj, out } = open();
    copyFileSync(join(proj, 'eyes_closed.png'), join(proj, 'eyes_angry.png'));
    writeImg(join(proj, 'hat.png'), IMAGES.hat);
    const face = readModManifest(proj)!;
    expect(face).toBeTruthy();
    edit(proj, [
      { op: 'add-layer', name: 'face~eyes_angry', image: 'eyes_angry.png', x: 46, y: 58, width: 8, height: 4, bones: ['hip'], above: 'face~eyes_closed', visible: false },
      { op: 'add-layer', name: 'hat', image: 'hat.png', x: 47, y: 50, width: 6, height: 6, bones: ['hip'], above: 'face~eyes_angry' },
    ]);
    const r = buildMod(proj, out);
    expect(r.changes).toEqual(expect.arrayContaining([
      'attachment "face/eyes_angry": added from layer "face~eyes_angry"',
      'slot "hat": added (bone "hip")',
      'attachment "hat/hat": added from layer "hat"',
      'slot "hat": setup attachment "hat"',
    ]));
    expect(r.changes.some((c) => c.startsWith('animation'))).toBe(false); // draw-order bookkeeping alone is not an edit
    const d = built(out);
    expect(d.slots.map((s: J) => s.name)).toEqual(['body', 'face', 'hat', 'arm']);
    expect(d.slots[1].attachment).toBe('eyes_open');
    expect(d.skins[0].attachments.face.eyes_angry.type).toBe('mesh');
    expect(d.skins[0].attachments.face.eyes_angry.path).toBeUndefined(); // region named like the attachment
    expect(d.skins[0].attachments.hat.hat.path).toBe('hat_2');
    const atlas = readFileSync(join(out, 'char.atlas'), 'utf8');
    expect(atlas).toMatch(/char_mod\.png\nsize:\d+,\d+\n/);
    expect(atlas).toMatch(/\neyes_angry\nbounds:/);
    expect(atlas).toMatch(/\nhat_2\nbounds:/); // "hat" is already a region of the original atlas
    // The new slot shifted "arm" one index back, so the kept draw-order key moves it by -3 now.
    expect(d.animations.idle.drawOrder).toEqual([{ time: 0.2, offsets: [{ slot: 'arm', offset: -3 }] }, { time: 0.6 }]);
    const back = reimport(out).rig;
    expect(back.layers.map((l) => l.name)).toEqual(['body', 'face', 'face~eyes_closed', 'face~eyes_angry', 'hat', 'arm']);
    expect(back.animations.find((a) => a.name === 'idle')!.drawOrder![0].order).toEqual(['arm', 'body', 'face', 'face~eyes_closed', 'face~eyes_angry', 'hat']);
  });

  it('writes a new skin as linked meshes (meshes) and region copies (regions)', () => {
    const { proj, out } = open();
    copyFileSync(join(proj, 'eyes_closed.png'), join(proj, 'eyes_sleepy.png'));
    copyFileSync(join(proj, 'body.png'), join(proj, 'body_swim.png'));
    edit(proj, [
      { op: 'add-skin', name: 'swim' },
      { op: 'set-skin-layer', skin: 'swim', layer: 'face', image: 'eyes_sleepy.png' },
      { op: 'set-skin-layer', skin: 'swim', layer: 'body', image: 'body_swim.png' },
    ] as EditOp[]);
    buildMod(proj, out);
    const swim = built(out).skins.find((s: J) => s.name === 'swim');
    expect(swim.attachments.face.eyes_open).toEqual({ type: 'linkedmesh', parent: 'eyes_open', path: 'eyes_sleepy', width: 8, height: 4 });
    expect(swim.attachments.body.body).toEqual({ x: 0, y: 5, width: 10, height: 10, path: 'body_swim' });
    const back = reimport(out).rig;
    expect(back.skins?.find((s) => s.name === 'swim')?.layers).toMatchObject({ face: { image: 'eyes_sleepy.png' }, body: { image: 'body_swim.png' } });
  });

  it('writes edited bone setup poses and new bones', () => {
    const { proj, out } = open();
    edit(proj, [
      { op: 'set-bone', name: 'arm', rotation: -80 },
      { op: 'add-bone', name: 'hat_tip', parent: 'hip', origin: [50, 60], tip: [50, 50] },
    ] as EditOp[]);
    const r = buildMod(proj, out);
    expect(r.changes).toEqual(['bone "arm": setup pose changed', 'bone "hat_tip": added']);
    const d = built(out);
    expect(d.bones[2]).toEqual({ name: 'arm', parent: 'hip', x: 10, rotation: 80, length: 15 });
    expect(d.bones[3]).toMatchObject({ name: 'hat_tip', parent: 'hip', y: 20, length: 10 });
    expect(d.bones[3].x).toBeUndefined();
  });

  it('removes the attachment of a deleted layer and clears the slot\'s setup attachment', () => {
    const { proj, out } = open();
    edit(proj, [{ op: 'remove-layer', name: 'arm' }]);
    const r = buildMod(proj, out);
    expect(r.changes).toContain('attachment "arm/arm" (skin "default"): removed (layer "arm" was deleted)');
    const d = built(out);
    expect(d.skins[0].attachments.arm).toBeUndefined();
    expect(d.slots[2].attachment).toBeUndefined();
  });

  it('rebuilds an edited mesh and reconverts the clips that deform it', () => {
    const { proj, out } = open();
    edit(proj, [{ op: 'move-vertices', layer: 'face', moves: [{ index: 0, by: [-1, 0] }] }]);
    const r = buildMod(proj, out);
    expect(r.changes).toEqual(expect.arrayContaining([
      'attachment "face/eyes_open" (skin "default"): mesh rebuilt from layer "face"',
      'animation "idle": deform of "face/eyes_open" rewritten',
    ]));
    const d = built(out);
    const att = d.skins[0].attachments.face.eyes_open;
    expect(att.type).toBe('mesh');
    expect(att.path).toBe(undefined); // region named like the attachment
    expect(att.width).toBe(8);
    expect(d.animations.idle.attachments.default.face.eyes_open.deform).toHaveLength(3);
  });

  it('reports colour changes on the slot', () => {
    const { proj, out } = open();
    edit(proj, [{ op: 'set-layer', name: 'arm', color: [1, 0, 0, 1] } as EditOp]);
    buildMod(proj, out);
    expect(built(out).slots[2].color).toBe('ff0000ff');
  });
});

describe('Spine 4.2 JSON', () => {
  it('builds unedited files byte for byte and keeps 4.2 fields when a clip changes', () => {
    const d = doc();
    d.skeleton.spine = '4.2.43';
    d.bones[2].inherit = 'noScale';
    d.animations.wave.bones.hip = { inherit: [{ inherit: 'normal' }, { time: 0.3, inherit: 'onlyTranslation' }] };
    const dir = join(root, 'v42');
    rmSync(dir, { recursive: true, force: true });
    writeFileSync(join(root, 'char42.json'), JSON.stringify(d));
    openMod(join(root, 'char42.json'), dir, { atlas: join(root, 'char.atlas') });
    const out0 = join(root, 'v42_b0');
    buildMod(dir, out0);
    expect(same(join(out0, 'char42.json'), join(root, 'char42.json'))).toBe(true);
    edit(dir, [{ op: 'set-key', anim: 'wave', bone: 'arm', prop: 'rotation', t: 0.25, v: -10 } as EditOp]);
    const out1 = join(root, 'v42_b1');
    buildMod(dir, out1);
    const after = JSON.parse(readFileSync(join(out1, 'char42.json'), 'utf8'));
    expect(after.bones).toEqual(d.bones);
    expect(after.animations.wave.bones.hip).toEqual(d.animations.wave.bones.hip); // inherit timeline kept
    expect(after.animations.wave.bones.arm.rotate[1].value).toBe(10);
  });
});

describe('atlas text helpers', () => {
  it('removes region entries and leaves everything else', () => {
    expect(removeAtlasRegions(ATLAS, new Set(['eyes_open', 'arm']))).toBe(ATLAS.replace('eyes_open\nbounds:0,0,8,4\n', '').replace('arm\nbounds:10,0,6,4\nrotate:true\n', ''));
  });
  it('copies the first page header for an added page', () => {
    expect(pageHeader(ATLAS, 10, 20)).toEqual(['size:10,20', 'filter:Linear,Linear', 'scale:1.5']);
    expect(pageHeader('p.png\nformat: RGBA8888\nr\nbounds: 0, 0, 1, 1\n', 4, 4)).toEqual(['size: 4, 4', 'format: RGBA8888']);
  });
});
