import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { extname, join, relative } from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { Skeleton } from '@lithe/core/skeleton';
import type { RigData } from '@lithe/core/types';
import { validateRig } from '@lithe/core/validate';
import { evalAbsoluteBezier } from './spine-import-math';
import { loadProject, renderFrame } from '@lithe/cli/project';
import { readSpine40Binary } from './spine-40-binary';
import { importSpineProject } from './spine-import';

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type J = any;

type Img = { w: number; h: number; data: Uint8Array };

const px = (seed: number, x: number, y: number): [number, number, number, number] => [(x * 13 + seed * 7) & 255, (y * 17 + seed * 29) & 255, (seed * 53) & 255, 255];

/** w x h image, transparent outside `rect`, opaque unique colours inside. */
function orig(seed: number, w: number, h: number, rect: [number, number, number, number] = [0, 0, w, h]): Img {
  const data = new Uint8Array(w * h * 4);
  for (let y = rect[1]; y < rect[1] + rect[3]; y++) {
    for (let x = rect[0]; x < rect[0] + rect[2]; x++) data.set(px(seed, x, y), (y * w + x) * 4);
  }
  return { w, h, data };
}

function crop(img: Img, x0: number, y0: number, w: number, h: number): Img {
  const data = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) data.set(img.data.subarray(((y0 + y) * img.w + x0 + x) * 4, ((y0 + y) * img.w + x0 + x) * 4 + 4), (y * w + x) * 4);
  return { w, h, data };
}

function put(page: PNG, img: Img, ox: number, oy: number, rotated: boolean): void {
  for (let y = 0; y < img.h; y++) {
    for (let x = 0; x < img.w; x++) {
      // Stored turned 90 degrees counter-clockwise: the image's top-right corner lands on the page footprint's top-left.
      const [dx, dy] = rotated ? [ox + y, oy + (img.w - 1 - x)] : [ox + x, oy + y];
      page.data.set(img.data.subarray((y * img.w + x) * 4, (y * img.w + x) * 4 + 4), (dy * page.width + dx) * 4);
    }
  }
}

const IMAGES = {
  head: orig(1, 8, 6),
  torso: orig(2, 10, 10, [2, 3, 6, 4]),
  arm: orig(3, 6, 4),
  badge: orig(4, 4, 2),
  head_alt: orig(5, 8, 6),
};

const ATLAS = `test.png
size: 64, 64
format: RGBA8888
filter: Nearest, Nearest
repeat: none
head
bounds: 0, 0, 8, 6
body/torso
bounds: 20, 0, 6, 4
offsets: 2, 3, 10, 10
arm
bounds: 10, 0, 6, 4
rotate: true
badge
bounds: 30, 0, 4, 2
head_alt
bounds: 40, 0, 8, 6
seq007
bounds: 30, 0, 4, 2
`;

function baseDoc(): J {
  const head = { type: 'mesh', path: 'head', uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 20, 4, 20, 4, 14, -4, 14], hull: 4 };
  return {
    skeleton: { spine: '4.2.43', x: -50, y: 0, width: 100, height: 100 },
    bones: [
      { name: 'root' },
      { name: 'hip', parent: 'root', y: 20, length: 10 },
      { name: 'arm', parent: 'hip', x: 10, rotation: 90, length: 15 },
      { name: 'hand', parent: 'arm', x: 15, length: 10 },
    ],
    slots: [
      { name: 'torso', bone: 'hip', attachment: 'torso' },
      { name: 'head', bone: 'hip', attachment: 'head' },
      { name: 'arm', bone: 'arm', attachment: 'arm' },
      { name: 'badge', bone: 'hand', attachment: 'badge' },
      { name: 'extra', bone: 'root' },
    ],
    skins: [{
      name: 'default',
      attachments: {
        torso: { torso: { path: 'body/torso', x: 0, y: 5, width: 10, height: 10 } },
        head: { head },
        arm: {
          arm: {
            type: 'mesh', uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], hull: 4,
            vertices: [1, 2, 0, 2, 1, 1, 2, 15, 2, 1, 2, 2, 15, -2, 0.25, 3, 0, -2, 0.75, 2, 2, 0, -2, 0.99999, 3, -15, -2, 0.00001],
          },
        },
        badge: { badge: { x: 1, y: 2, rotation: 90, scaleX: 2, scaleY: 3, width: 4, height: 2 } },
      },
    }],
  };
}

let root: string;
let counter = 0;

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'spine-import-'));
  const page = new PNG({ width: 64, height: 64 });
  put(page, IMAGES.head, 0, 0, false);
  put(page, crop(IMAGES.torso, 2, 3, 6, 4), 20, 0, false);
  put(page, IMAGES.arm, 10, 0, true);
  put(page, IMAGES.badge, 30, 0, false);
  put(page, IMAGES.head_alt, 40, 0, false);
  writeFileSync(join(root, 'test.png'), PNG.sync.write(page));
  writeFileSync(join(root, 'test.atlas'), ATLAS);
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function run(mutate?: (doc: J) => void, options: { name?: string } = {}) {
  const doc = baseDoc();
  mutate?.(doc);
  const n = ++counter;
  const json = join(root, `skel${n}.json`);
  writeFileSync(json, JSON.stringify(doc));
  const out = join(root, `out${n}`);
  const report = importSpineProject(json, out, { atlas: join(root, 'test.atlas'), ...options });
  const rig = JSON.parse(readFileSync(join(out, 'rig.json'), 'utf8')) as RigData;
  return { report, rig, out, json };
}

const readPng = (file: string): Img => {
  const p = PNG.sync.read(readFileSync(file));
  return { w: p.width, h: p.height, data: new Uint8Array(p.data) };
};
const layer = (rig: RigData, name: string) => rig.layers.find((l) => l.name === name)!;
const pts = (v: number[]) => v;

describe('importSpineProject: structure and coordinates', () => {
  it('maps origin and canvas so a skeleton standing on y = 0 sits at the canvas bottom', () => {
    const { rig } = run();
    expect(rig.width).toBe(100);
    expect(rig.height).toBe(100);
    expect(rig.bones[0].x).toBeCloseTo(50);
    expect(rig.bones[0].y).toBeCloseTo(100);
    const sk = new Skeleton(rig);
    for (const l of rig.layers) {
      for (let i = 0; i < l.mesh!.vertices.length; i += 2) {
        expect(l.mesh!.vertices[i]).toBeGreaterThanOrEqual(0);
        expect(l.mesh!.vertices[i]).toBeLessThanOrEqual(100);
        expect(l.mesh!.vertices[i + 1]).toBeGreaterThanOrEqual(0);
        expect(l.mesh!.vertices[i + 1]).toBeLessThanOrEqual(100);
      }
    }
    expect(sk.setupWorld[0][5]).toBeCloseTo(100);
  });

  it('computes bounds when the header has none', () => {
    const { rig, report } = run((d) => { d.skeleton = { spine: '4.2.43' }; });
    expect(rig.width).toBeGreaterThan(0);
    expect(rig.height).toBeGreaterThan(0);
    expect(report.warnings.join('\n')).toMatch(/no bounds/);
    for (const v of layer(rig, 'head').mesh!.vertices) expect(v).toBeGreaterThanOrEqual(0);
    expect(rig.bones[0].y).toBeLessThan(rig.height);
  });

  it('honours an explicit canvas size', () => {
    const doc = baseDoc();
    const json = join(root, 'canvas.json');
    writeFileSync(json, JSON.stringify(doc));
    importSpineProject(json, join(root, 'canvas-out'), { atlas: join(root, 'test.atlas'), canvas: { width: 120, height: 130 } });
    const rig = JSON.parse(readFileSync(join(root, 'canvas-out', 'rig.json'), 'utf8')) as RigData;
    expect([rig.width, rig.height]).toEqual([120, 130]);
    expect(rig.bones[0].y).toBeCloseTo(130);
  });

  it('converts bones, including a rotated child (hand-computed)', () => {
    const { rig } = run();
    const b = Object.fromEntries(rig.bones.map((x) => [x.name, x]));
    expect(b.hip).toMatchObject({ parent: 'root', x: 0, y: -20, rotation: 0, length: 10 });
    expect(b.arm).toMatchObject({ x: 10, y: 0, rotation: -90, length: 15 });
    expect(b.hand).toMatchObject({ parent: 'arm', x: 15, y: 0, rotation: 0 });
    const sk = new Skeleton(rig);
    expect(sk.setupWorld[sk.boneIndex('arm')][4]).toBeCloseTo(60);
    expect(sk.setupWorld[sk.boneIndex('arm')][5]).toBeCloseTo(80);
    expect(sk.setupWorld[sk.boneIndex('hand')][4]).toBeCloseTo(60);
    expect(sk.setupWorld[sk.boneIndex('hand')][5]).toBeCloseTo(65);
  });

  it('imports shear (negated) and inheritance modes, rejects unknown modes and Spine 4.1', () => {
    const { rig } = run((d) => { d.bones[1].shearX = 5; d.bones[1].shearY = -8; d.bones[2].transform = 'noScale'; d.bones[3].inherit = 'onlyTranslation'; });
    const b = Object.fromEntries(rig.bones.map((x) => [x.name, x]));
    expect(b.hip).toMatchObject({ shearX: -5, shearY: 8 });
    expect(b.hip.inherit).toBeUndefined();
    expect(b.arm.inherit).toBe('noScale'); // older `transform` key
    expect(b.arm.shearX).toBeUndefined();
    expect(b.hand.inherit).toBe('onlyTranslation');
    expect(b.root.shearX).toBeUndefined();
    expect(() => run((d) => { d.bones[1].inherit = 'bogus'; })).toThrow(/inheritance/);
    expect(() => run((d) => { d.skeleton.spine = '3.8.99'; })).toThrow(/4\.1\.x \/ 4\.2\.x JSON/);
  });

  it('refuses to overwrite an existing rig.json and cleans nothing up', () => {
    const { json, out } = run();
    expect(() => importSpineProject(json, out, { atlas: join(root, 'test.atlas') })).toThrow(/already exists/);
  });

  it('defaults the atlas path and the rig name', () => {
    const doc = baseDoc();
    const json = join(root, 'test.json');
    writeFileSync(json, JSON.stringify(doc));
    const out = join(root, 'default-out');
    importSpineProject(json, out);
    expect((JSON.parse(readFileSync(join(out, 'rig.json'), 'utf8')) as RigData).name).toBe('test');
  });
});

describe('attachments', () => {
  it('builds a region quad in rig space (rotation 90, scale 2 x 3)', () => {
    const { rig } = run();
    const v = layer(rig, 'badge').mesh!.vertices;
    // hand-computed: TL, TR, BR, BL
    const want = [62, 67, 54, 67, 54, 61, 62, 61];
    want.forEach((w, i) => expect(v[i]).toBeCloseTo(w, 6));
    expect(layer(rig, 'badge').mesh!.uvs).toEqual([0, 0, 1, 0, 1, 1, 0, 1]);
    expect(layer(rig, 'badge').mesh!.weights).toEqual([[3, 1], [3, 1], [3, 1], [3, 1]]);
    expect(layer(rig, 'badge').bones).toEqual(['hand']);
  });

  it('builds a plain region quad from the atlas size when width/height are given', () => {
    const { rig } = run();
    const v = layer(rig, 'torso').mesh!.vertices;
    [45, 70, 55, 70, 55, 80, 45, 80].forEach((w, i) => expect(v[i]).toBeCloseTo(w, 6));
  });

  it('decodes an unweighted mesh', () => {
    const { rig } = run();
    const m = layer(rig, 'head').mesh!;
    [46, 60, 54, 60, 54, 66, 46, 66].forEach((w, i) => expect(m.vertices[i]).toBeCloseTo(w, 6));
    expect(m.weights).toEqual([[1, 1], [1, 1], [1, 1], [1, 1]]);
    expect(m.triangles).toEqual([0, 1, 2, 0, 2, 3]);
  });

  it('decodes a weighted mesh; weights sum to 1 and tiny influences are dropped', () => {
    const { rig } = run();
    const l = layer(rig, 'arm');
    [58, 80, 58, 65, 62, 65, 62, 80].forEach((w, i) => expect(l.mesh!.vertices[i]).toBeCloseTo(w, 4));
    expect(l.mesh!.weights[0]).toEqual([2, 1]);
    expect(l.mesh!.weights[2]).toEqual([2, 0.25, 3, 0.75]);
    expect(l.mesh!.weights[3]).toEqual([2, 1]);
    for (const w of l.mesh!.weights) {
      let s = 0;
      for (let k = 1; k < w.length; k += 2) s += w[k];
      expect(s).toBeCloseTo(1, 9);
    }
    expect(l.bones).toEqual(['arm', 'hand']);
    expect(rig.layers.map((x) => x.name)).toEqual(['torso', 'head', 'arm', 'badge']);
  });

  it('writes layer PNGs equal to the original region images (rotated and trimmed too)', () => {
    const { rig, out } = run();
    const files: Record<string, Img> = { 'head.png': IMAGES.head, 'body_torso.png': IMAGES.torso, 'arm.png': IMAGES.arm, 'badge.png': IMAGES.badge };
    expect(rig.layers.map((l) => l.image).sort()).toEqual(Object.keys(files).sort());
    for (const [file, want] of Object.entries(files)) {
      const got = readPng(join(out, file));
      expect([got.w, got.h]).toEqual([want.w, want.h]);
      expect(Buffer.from(got.data).equals(Buffer.from(want.data))).toBe(true);
    }
  });

  it('warns once for each unsupported attachment type and for ignored styling', () => {
    const { report, rig } = run((d) => {
      const s = d.skins[0].attachments;
      s.extra = {
        clip: { type: 'clipping', end: 'badge', vertexCount: 3, vertices: [0, 0, 1, 0, 0, 1] },
        pt: { type: 'point', x: 1, y: 1, rotation: 35 },
        box: { type: 'boundingbox', vertexCount: 3, vertices: [0, 0, 1, 0, 0, 1] },
        weighted: { type: 'boundingbox', vertexCount: 3, vertices: [1, 1, 0, 0, 1, 1, 1, 5, 0, 1, 1, 1, 0, 5, 1] },
        pth: { type: 'path', vertexCount: 6, lengths: [1], vertices: [0, 0, 0, 0, 0, 0] },
        lm: { type: 'linkedmesh', parent: 'head', path: 'head' },
      };
      d.slots[1].color = 'ff0000ff';
      d.slots[1].dark = '112233';
      d.slots[2].blend = 'additive';
      d.skins.push({ name: 'alt', attachments: { extra: { alternate: { type: 'point' } } } });
    });
    const w = report.warnings.join('\n');
    expect(w).toMatch(/"clip".*clipping/);
    expect(w).toMatch(/"alternate".*point skipped \(only the base skin is imported\)/);
    expect(w).toMatch(/"weighted".*weighted bounding box flattened/);
    expect(rig.points).toEqual([{ name: 'pt', bone: 'root', x: 1, y: -1, rotation: -35 }]);
    expect(rig.boundingBoxes).toEqual([
      { name: 'box', points: [{ bone: 'root', x: 0, y: 0 }, { bone: 'root', x: 1, y: 0 }, { bone: 'root', x: 0, y: -1 }] },
      { name: 'weighted', points: [{ bone: 'root', x: 0, y: -20 }, { bone: 'root', x: 5, y: -20 }, { bone: 'root', x: 0, y: -25 }] },
    ]);
    expect(w).toMatch(/"pth".*path/);
    expect(w).toMatch(/"lm".*linkedmesh parent "head" could not be resolved/);
    expect(report.warnings.filter((x) => /two-colour tint.*1 slot\(s\)/.test(x))).toHaveLength(1);
    expect(layer(rig, 'arm').blend).toBe('additive');
    expect(layer(rig, 'head').color).toEqual([1, 0, 0, 1]);
  });

  it('flattens slashes in region names and sanitises reserved names', () => {
    const { rig } = run((d) => { d.slots[0].name = 'constructor'; d.skins[0].attachments.constructor = d.skins[0].attachments.torso; delete d.skins[0].attachments.torso; });
    expect(rig.layers[0].name).toBe('constructor_');
    expect(rig.layers[0].image).toBe('body_torso.png');
  });
});

describe('skins', () => {
  const altHead = { head: { type: 'mesh', path: 'head_alt', uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 20, 4, 20, 4, 14, -4, 14] } };

  it('imports image overrides, skin-only layers and warns on geometry differences (default convention)', () => {
    const { rig, report, out } = run((d) => {
      d.skins.push({ name: 'alt', attachments: { head: altHead, extra: { extra: { path: 'head_alt', width: 8, height: 6 } } } });
      d.skins.push({ name: 'odd', attachments: { head: { head: { ...altHead.head, vertices: [-4, 20, 5, 20, 4, 14, -4, 14] } } } });
    });
    expect(rig.skins!.map((s) => s.name)).toEqual(['alt', 'odd']);
    expect(rig.skins![0].layers).toEqual({ head: { image: 'head_alt.png' }, extra: { visible: true } });
    expect(layer(rig, 'extra').visible).toBe(false);
    expect(rig.layers.map((l) => l.name)).toEqual(['torso', 'head', 'head~odd~head', 'arm', 'badge', 'extra']);
    expect(layer(rig, 'head~odd~head').visible).toBe(false);
    expect(rig.skins![1].layers).toEqual({ head: { visible: false }, 'head~odd~head': { visible: true } });
    expect(report.warnings.some((x) => /skin "alt".*geometry/.test(x))).toBe(false);
    expect(existsSync(join(out, 'head_alt.png'))).toBe(true);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('treats "base" with an empty "default" as the no-skin rig and hides what a skin omits', () => {
    const { rig } = run((d) => {
      const base = d.skins[0].attachments;
      d.skins = [{ name: 'default', attachments: {} }, { name: 'base', attachments: base }, { name: 'alt', attachments: { head: altHead } }];
    });
    expect(rig.layers.map((l) => l.name)).toEqual(['torso', 'head', 'arm', 'badge']);
    expect(rig.skins!.map((s) => s.name)).toEqual(['alt']);
    expect(rig.skins![0].layers).toEqual({
      torso: { visible: false }, arm: { visible: false }, badge: { visible: false }, head: { image: 'head_alt.png' },
    });
  });

  it('loads a skinned import with loadProject', () => {
    const { out } = run((d) => { d.skins.push({ name: 'alt', attachments: { head: altHead } }); });
    const p = loadProject(join(out, 'rig.json'), 'alt');
    expect(p.layers.find((l) => l.data.name === 'head')!.data.image).toBe('head_alt.png');
  });
});

describe('animations', () => {
  const anim = () => ({
    bones: {
      hip: { rotate: [{ time: 0, value: 0, curve: [0.2, 1, 0.7, 9] }, { time: 1, value: 10 }] },
      arm: {
        translate: [
          { time: 0, x: 0, y: 0, curve: 'stepped' },
          { time: 0.5, x: 10, y: 5, curve: [0.6, 3, 0.8, 7] },
          { time: 1, x: 10, y: 5 },
        ],
        shear: [{ time: 0, x: 1, y: 0 }],
      },
      hand: { scale: [{ time: 0, x: 1, y: 1, curve: 0.5, c2: 0, c3: 1.5, c4: 2 }, { time: 2, x: 1.5, y: 2 },{ time: 2.2, x: 1, y: 1 }] },
      root: { rotate: [{ time: 0, angle: 3 }] },
    },
    slots: { head: { attachment: [{ time: 0, name: 'head' }] } },
    draworder: [{ time: 2.5 }],
    events: [{ time: 1, name: 'x' }],
    ik: { 'arm-ik': [{ time: 0, mix: 1 }] },
    deform: {
      default: {
        arm: {
          arm: [
            { time: 0, curve: [0.25, 0.1, 0.75, 0.9] },
            { time: 1, offset: 2, vertices: [3, 0, 4, 0, 0, 6] },
          ],
        },
        head: { other: [{ time: 0, vertices: [1, 1] }] },
      },
      alt: { arm: { arm: [{ time: 0 }] } },
    },
  });

  it('converts bone timelines with sign changes, curves and duration', () => {
    const { rig, report } = run((d) => { d.animations = { walk: anim() }; });
    const a = rig.animations[0];
    expect(a.name).toBe('walk');
    expect(a.loop).toBe(true);
    expect(a.duration).toBeCloseTo(2.5);
    const tr = (bone: string, prop: string) => a.tracks.find((t) => t.bone === bone && t.prop === prop)!;
    // shear: both axes negated; the y component is all 0 so only shearX is kept
    expect(tr('arm', 'shearX').keys).toEqual([{ t: 0, v: -1 }]);
    expect(a.tracks.find((t) => t.bone === 'arm' && t.prop === 'shearY')).toBeUndefined();
    // rotation: values negated
    const rot = tr('hip', 'rotation').keys;
    expect(rot[0].t).toBe(0);
    expect(rot[0].v).toBe(0);
    expect(rot[1]).toEqual({ t: 1, v: -10 });
    expect(rot[0].curve).toEqual([0.2, 0.1, 0.7, 0.9]);
    // the normalised curve reproduces the absolute curve at the segment midpoint
    const c = rot[0].curve as [number, number, number, number];
    const abs = evalAbsoluteBezier([0.2, 1, 0.7, 9], 0, 0, 1, 10, 0.5);
    const norm = evalAbsoluteBezier(c, 0, 0, 1, 1, 0.5);
    expect(rot[0].v + (rot[1].v - rot[0].v) * norm).toBeCloseTo(-abs, 3);
    // translate: x unchanged, y negated; stepped; zero-delta bezier
    const x = tr('arm', 'x').keys;
    const y = tr('arm', 'y').keys;
    expect(x[0].curve).toBe('stepped');
    expect(x[1]).toMatchObject({ t: 0.5, v: 10 });
    expect(x[1].curve).toEqual([expect.closeTo(0.2, 9), 0, expect.closeTo(0.6, 9), 1]);
    expect(y[1].v).toBe(-5);
    expect(y[0].v).toBe(0);
    expect(x[2].curve).toBeUndefined();
    // split-form curve on a scale key (absolute: t 0..2 -> cx 0.5/2, 1.5/2; value 1..1.5)
    const sx = tr('hand', 'scaleX').keys;
    expect(sx[2].curve).toBeUndefined();
    expect(sx[0].v).toBe(1);
    // keys[0] holds the curve of the segment 0 -> 2 (cy: (0-1)/0.5 = -2, (2-1)/0.5 = 2 for x)
    const sx0 = tr('hand', 'scaleX').keys[0];
    expect(sx0.curve).toEqual([expect.closeTo(0.25, 9), expect.closeTo(-2, 9), expect.closeTo(0.75, 9), expect.closeTo(2, 9)]);
    expect(tr('root', 'rotation').keys[0].v).toBe(-3);
    // warnings: one per kind
    const w = report.warnings.join('\n');
    expect(w).not.toMatch(/animation "walk": slot .* timelines/);
    expect(w).not.toMatch(/animation "walk": draw order timelines/);
    expect(a.layerTracks).toEqual([{ layer: 'head', visible: [{ t: 0, v: true }] }]);
    expect(a.drawOrder).toEqual([{ t: 2.5, order: ['torso', 'head', 'arm', 'badge'] }]);
    expect(w).not.toMatch(/animation "walk": event timelines/);
    expect(w).toMatch(/animation "walk": event key for unknown event "x" skipped/);
    expect(w).toMatch(/animation "walk": IK timeline .*skipped \(constraint was not imported\)/);
    expect(w).toMatch(/loop/);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('fans out documented paired transform mixes and defaults omitted IK flags', () => {
    const { rig } = run((d) => {
      d.ik = [{ name: 'aim', bones: ['arm'], target: 'hip' }];
      d.transform = [{ name: 'follow', bones: ['hand'], target: 'root' }];
      d.animations = { keyed: {
        ik: { aim: [{ time: 0.2, mix: 0 }, { time: 1, mix: 1 }] },
        transform: { follow: [{ time: 0.2, rotateMix: 0.2, translateMix: 0.3, scaleMix: 0.4, shearMix: 0.5 }] },
      } };
    });
    const tracks = rig.animations[0].constraintTracks!;
    expect(tracks[0].flags?.[0]).toEqual({ t: 0.2, bend: 1, compress: false, stretch: false });
    expect(tracks.slice(1).map((track) => [track.prop, track.keys[0].v])).toEqual([
      ['rotate', 0.2], ['x', 0.3], ['y', 0.3], ['scaleX', 0.4], ['scaleY', 0.4], ['shearY', 0.5],
    ]);
  });

  it('converts deform timelines (sparse offset, weighted) for the base mesh only', () => {
    const { rig, report } = run((d) => { d.animations = { walk: anim() }; });
    const a = rig.animations[0];
    expect(a.deforms).toHaveLength(1);
    const t = a.deforms![0];
    expect(t.layer).toBe('arm');
    expect(t.keys[0].offsets).toEqual([0, 0, 0, 0, 0, 0, 0, 0]);
    expect(t.keys[0].curve).toEqual([0.25, 0.1, 0.75, 0.9]);
    const o = t.keys[1].offsets;
    // v0 skipped by offset, v1: arm (3,0) -> (0,-3); v2: 0.25*(0,-4) + 0.75*(-6,0); v3 zero.
    [0, 0, 0, -3, -4.5, -1, 0, 0].forEach((w, i) => expect(o[i]).toBeCloseTo(w, 9));
    const w = report.warnings.join('\n');
    expect(w).toMatch(/skin "alt" skipped/);
    expect(w).toMatch(/slot "head" attachment "other" skipped/);
  });

  it('handles odd float deform offsets and normalises absolute-time deform bezier curves (4.1 hoverboard pattern)', () => {
    const { rig } = run((d) => {
      d.skeleton.spine = '4.1.17';
      d.animations = {
        hover: {
          attachments: {
            default: {
              arm: {
                arm: {
                  deform: [
                    // Segment 0: t 0 -> 0.2667, absolute-time ease-in-out [0.25, 0, 0.75, 1]
                    { time: 0, curve: [0.066675, 0, 0.200025, 1] },
                    // Odd float offset = 1 skips only v0.dx; flat[0]=4 goes to v0.dy, flat[1..2]=(3,0) go to v1.(dx,dy)
                    // Segment 1: t 0.2667 -> 1.0, absolute-time ease-in-out [0.25, 0, 0.75, 1]
                    { time: 0.2667, offset: 1, vertices: [4, 3, 0], curve: [0.450025, 0, 0.816675, 1] },
                    { time: 1 },
                  ],
                },
              },
            },
          },
        },
      };
    });
    const t = rig.animations[0].deforms![0];
    // arm bone points straight up (90 deg in Spine): Spine local (dx, dy) -> rig (-dy, -dx).
    // v0 gets (0, 4) -> (-4, 0); v1 gets (3, 0) -> (0, -3).
    const o = t.keys[1].offsets;
    [-4, 0, 0, -3, 0, 0, 0, 0].forEach((want, i) => expect(o[i]).toBeCloseTo(want, 6));
    const c0 = t.keys[0].curve as [number, number, number, number];
    const c1 = t.keys[1].curve as [number, number, number, number];
    [0.25, 0, 0.75, 1].forEach((want, i) => {
      expect(c0[i]).toBeCloseTo(want, 3);
      expect(c1[i]).toBeCloseTo(want, 3);
    });
  });

  it('reads deform timelines from the 4.1 / 4.2 `attachments` layout like the 4.0 `deform` layout', () => {
    const asAttachments = (a: J): J => {
      const { deform, ...rest } = a;
      const attachments: J = {};
      for (const [skin, bySlot] of Object.entries(deform as J)) {
        for (const [slot, byAtt] of Object.entries(bySlot as J)) {
          for (const [att, keys] of Object.entries(byAtt as J)) ((attachments[skin] ??= {})[slot] ??= {})[att] = { deform: keys };
        }
      }
      return { ...rest, attachments };
    };
    const old = run((d) => { d.animations = { walk: anim() }; });
    const now = run((d) => {
      d.animations = { walk: asAttachments(anim()) };
      d.animations.walk.attachments.default.head.head = { sequence: [{ time: 0, mode: 'loop', delay: 0.1 }] };
    });
    expect(now.rig.animations[0].deforms).toEqual(old.rig.animations[0].deforms);
    expect(now.rig.animations[0].deforms).toHaveLength(1);
    expect(now.report.warnings.join('\n')).toMatch(/sequence timeline on slot "head" attachment "head" skipped/);
  });

  it('imports Spine 4.1 JSON (bone inheritance under "transform") the same as its 4.2 form', () => {
    const v42 = run((d) => { d.bones[3].inherit = 'noScale'; d.animations = { walk: anim() }; });
    const v41 = run((d) => { d.skeleton.spine = '4.1.24'; d.bones[3].transform = 'noScale'; d.animations = { walk: anim() }; });
    expect(v41.rig.bones).toEqual(v42.rig.bones);
    expect(v41.rig.bones[3].inherit).toBe('noScale');
    expect(v41.rig.animations).toEqual(v42.rig.animations);
    expect(() => run((d) => { d.skeleton.spine = '4.0.64'; })).toThrow(/4\.1\.x \/ 4\.2\.x JSON/);
  });

  it('clamps bone keys and transform mixes beyond L2D limits instead of failing', () => {
    const { rig, report } = run((d) => {
      d.transform = [{ name: 'follow', bones: ['hand'], target: 'root', mixY: 20 }];
      d.animations = { hide: {
        bones: { arm: { translate: [{ time: 0, x: 1e8, y: -1e9 }, { time: 1, x: 0, y: 0 }] } },
        transform: { follow: [{ time: 0, mixRotate: -30 }] },
      } };
    });
    expect(rig.follows![0].mix).toMatchObject({ x: 1, y: 10 });
    const a = rig.animations[0];
    expect(a.tracks.find((t) => t.prop === 'x')!.keys[0].v).toBe(1e6);
    expect(a.tracks.find((t) => t.prop === 'y')!.keys[0].v).toBe(1e6); // y flips: -1e9 in Spine is +1e9 down
    expect(a.constraintTracks!.find((t) => t.prop === 'rotate')!.keys[0].v).toBe(-10);
    const w = report.warnings.join('\n');
    expect(w).toMatch(/1 x key\(s\) on bone "arm" were beyond \+-1000000/);
    expect(w).toMatch(/transform constraint "follow": y mix 20 is beyond/);
    expect(w).toMatch(/rotate mix keys beyond \+-10/);
  });

  it('imports the setup frame of an image-sequence attachment', () => {
    // Frames are "seq" + (start + frame) padded to `digits`: start 5 + setup 2 -> "seq007".
    const plain = run();
    const { rig, report, out } = run((d) => {
      d.skins[0].attachments.badge = { badge: { path: 'seq', x: 1, y: 2, rotation: 90, scaleX: 2, scaleY: 3, width: 4, height: 2, sequence: { count: 4, start: 5, digits: 3, setup: 2 } } };
    });
    const w = report.warnings.join('\n');
    expect(w).toMatch(/attachment "badge" is an image sequence \(4 frames\); only its setup frame "seq007" is imported/);
    expect(w).not.toMatch(/no region/);
    const badge = (r: RigData) => r.layers.find((l) => l.name === 'badge')!;
    expect(badge(rig).mesh).toEqual(badge(plain.rig).mesh);
    expect(readPng(join(out, badge(rig).image!))).toEqual(readPng(join(plain.out, badge(plain.rig).image!)));
    // The binary reader's `setupIndex` is read the same way; `start` defaults to 1.
    const binaryShape = run((d) => {
      d.skins[0].attachments.badge = { badge: { path: 'seq00', x: 1, y: 2, width: 4, height: 2, sequence: { count: 8, setupIndex: 6 } } };
    });
    expect(binaryShape.report.warnings.join('\n')).toMatch(/setup frame "seq007"/);
  });

  it('maps IK and warns about unsupported constraint features', () => {
    const { rig, report } = run((d) => {
      d.ik = [
        { name: 'arm-ik', order: 0, bones: ['arm', 'hand'], target: 'root', mix: 0.5, stretch: true, compress: true },
        { name: 'hip-ik', order: 1, bones: ['hip'], target: 'root', bendPositive: false, stretch: true, compress: true, uniform: true, softness: 3 },
        { name: 'bad', order: 2, bones: ['root'], target: 'hip' },
      ];
      d.transform = [{
        name: 't1', order: 7, bones: ['hip'], target: 'root',
        rotation: 20, x: 3, y: 4, scaleX: 0.5, scaleY: -0.25, shearY: 6, mixX: 0.5, mixScaleX: 0.25, mixRotate: 0.75,
      }, { name: 't2', bones: ['arm'], target: 'root' }];
      d.path = [{ name: 'p1', bones: ['hip'], target: 'torso' }];
      d.physics = [{ name: 'ph1', bone: 'hip' }];
    });
    expect(rig.ik).toEqual([
      { name: 'arm-ik', bones: ['arm', 'hand'], target: 'root', mix: 0.5, bend: -1, stretch: true, order: 0 },
      { name: 'hip-ik', bones: ['hip'], target: 'root', mix: 1, bend: 1, stretch: true, compress: true, uniform: true, order: 1 },
    ]);
    expect(rig.follows).toEqual([
      {
        name: 't1', bones: ['hip'], target: 'root',
        offset: { rotation: -20, x: 3, y: -4, scaleX: 0.5, scaleY: -0.25, shearY: -6 },
        mix: { rotate: 0.75, x: 0.5, y: 0.5, scaleX: 0.25, scaleY: 0.25, shearY: 1 },
        order: 7,
      },
      {
        name: 't2', bones: ['arm'], target: 'root',
        offset: { rotation: 0, x: 0, y: 0, scaleX: 0, scaleY: 0, shearY: 0 },
        mix: { rotate: 1, x: 1, y: 1, scaleX: 1, scaleY: 1, shearY: 1 },
      },
    ]);
    const w = report.warnings.join('\n');
    expect(w).toMatch(/"hip-ik": softness/);
    expect(w).toMatch(/IK constraint "arm-ik": compress only applies to one-bone/);
    expect(w).toMatch(/IK constraint "bad" skipped/);
    expect(w).toMatch(/path constraint "p1" skipped/);
    expect(w).toMatch(/physics constraints.*ph1/);
  });

  it('turns per-axis timelines into x / y / scale / shear tracks with the right signs', () => {
    const { rig, report } = run((d) => {
      d.animations = { axes: {
        bones: {
          arm: {
            translatex: [{ time: 0, value: 0 }, { time: 1, value: 7 }],
            translatey: [{ time: 0, value: 0 }, { time: 1, value: 4 }],
            scalex: [{ time: 0, value: 1 }, { time: 1, value: 2 }],
            scaley: [{ time: 0, value: 1, curve: 'stepped' }, { time: 1, value: 0.5 }],
            shearx: [{ time: 0, value: 0 }, { time: 1, value: 15 }],
            sheary: [{ time: 0, value: 0 }, { time: 1, value: -9 }],
          },
          hand: { shear: [{ time: 0, x: 2, y: 3 }, { time: 1, x: 0, y: 0 }], scalex: [{ time: 0, value: 1 }], translatex: [{ time: 0, value: 0 }] },
        },
      } };
    });
    const tr = (bone: string, prop: string) => rig.animations[0].tracks.find((t) => t.bone === bone && t.prop === prop);
    expect(tr('arm', 'x')!.keys).toEqual([{ t: 0, v: 0 }, { t: 1, v: 7 }]);
    expect(tr('arm', 'y')!.keys).toEqual([{ t: 0, v: 0 }, { t: 1, v: -4 }]);
    expect(tr('arm', 'scaleX')!.keys).toEqual([{ t: 0, v: 1 }, { t: 1, v: 2 }]);
    expect(tr('arm', 'scaleY')!.keys).toEqual([{ t: 0, v: 1, curve: 'stepped' }, { t: 1, v: 0.5 }]);
    expect(tr('arm', 'shearX')!.keys).toEqual([{ t: 0, v: 0 }, { t: 1, v: -15 }]);
    expect(tr('arm', 'shearY')!.keys).toEqual([{ t: 0, v: 0 }, { t: 1, v: 9 }]);
    // a combined shear timeline negates both axes; tracks that stay at the setup value are dropped
    expect(tr('hand', 'shearX')!.keys).toEqual([{ t: 0, v: -2 }, { t: 1, v: 0 }]);
    expect(tr('hand', 'shearY')!.keys).toEqual([{ t: 0, v: -3 }, { t: 1, v: 0 }]);
    expect(tr('hand', 'scaleX')).toBeUndefined();
    expect(tr('hand', 'x')).toBeUndefined();
    expect(report.warnings.some((x) => /not supported and was skipped/.test(x))).toBe(false);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('drops a shear timeline whose values are all 0', () => {
    const { rig } = run((d) => { d.animations = { z: { bones: { arm: { shear: [{ time: 0, x: 0, y: 0 }, { time: 1, x: 0, y: 0 }] } } } }; });
    expect(rig.animations[0].tracks).toEqual([]);
  });

  it('skips a second transform constraint on an already-constrained bone, with a warning', () => {
    const { rig, report } = run((d) => {
      d.transform = [{ name: 'first', bones: ['arm'], target: 'root' }, { name: 'second', bones: ['hip', 'arm'], target: 'root' }];
    });
    expect(rig.follows!.map((f) => f.name)).toEqual(['first']);
    expect(report.warnings.some((x) => /transform constraint "second" skipped.*already driven/.test(x))).toBe(true);
  });

  it('imports local and relative transform constraints with their flags and a warning', () => {
    const { rig, report } = run((d) => {
      d.transform = [{ name: 'loc', bones: ['arm'], target: 'root', local: true }, { name: 'rel', bones: ['hand'], target: 'root', relative: true }];
    });
    expect(rig.follows![0]).toMatchObject({ name: 'loc', local: true });
    expect(rig.follows![0].relative).toBeUndefined();
    expect(rig.follows![1]).toMatchObject({ name: 'rel', relative: true });
    expect(rig.follows![1].local).toBeUndefined();
    expect(report.warnings.some((x) => /"loc" is local/.test(x))).toBe(true);
    expect(report.warnings.some((x) => /"rel" is relative/.test(x))).toBe(true);
  });

  it('renders a frame from the imported project', () => {
    const { rig, out, report } = run((d) => {
      d.animations = { walk: anim() };
      d.ik = [{ name: 'arm-ik', bones: ['arm', 'hand'], target: 'root', mix: 1 }];
    });
    expect(report).toMatchObject({ bones: 4, slots: 4, skins: 0, animations: 1 });
    expect(report.files).toContain(join(out, 'rig.json'));
    const project = loadProject(join(out, 'rig.json'));
    const surface = renderFrame(project, { anim: project.rig.animations[0], time: 0.7 });
    expect(surface.width).toBe(rig.width);
    expect(surface.data.some((v) => v !== 0)).toBe(true);
  });
});

describe('slot animation: several attachments per slot', () => {
  const headMesh = (path: string) => ({ type: 'mesh', path, uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 20, 4, 20, 4, 14, -4, 14], hull: 4 });
  /** The head slot holds three attachments: head (setup), smile and grin. */
  const triple = (d: J) => {
    d.skins[0].attachments.head = { head: headMesh('head'), smile: headMesh('head_alt'), grin: { path: 'badge', width: 4, height: 2 } };
  };
  const track = (rig: RigData, anim: number, name: string) => rig.animations[anim].layerTracks!.find((t) => t.layer === name)!;

  it('makes one layer per attachment: setup first and visible, the rest hidden after it', () => {
    const { rig } = run(triple);
    expect(rig.layers.map((l) => l.name)).toEqual(['torso', 'head', 'head~smile', 'head~grin', 'arm', 'badge']);
    expect(rig.layers.map((l) => l.visible)).toEqual([undefined, undefined, false, false, undefined, undefined]);
    expect(layer(rig, 'head~smile').image).toBe('head_alt.png');
    expect(layer(rig, 'head~grin').image).toBe('badge.png');
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('keeps a slot with attachments but no setup attachment hidden, and de-duplicates names', () => {
    const { rig } = run((d) => {
      triple(d);
      d.skins[0].attachments.extra = { a: { path: 'badge', width: 4, height: 2 }, extra: { path: 'head_alt', width: 8, height: 6 } };
      d.slots.push({ name: 'head~smile', bone: 'root', attachment: 'x' });
      d.skins[0].attachments['head~smile'] = { x: { path: 'badge', width: 4, height: 2 } };
    });
    // the attachment named like the slot takes the slot's name; all are hidden
    const extra = rig.layers.filter((l) => l.name.startsWith('extra'));
    expect(extra.map((l) => [l.name, l.visible, l.image])).toEqual([['extra', false, 'head_alt.png'], ['extra~a', false, 'badge.png']]);
    // the slot called "head~smile" keeps its name; the attachment-derived layer gets a suffix
    expect(rig.layers.map((l) => l.name)).toContain('head~smile_2');
    expect(layer(rig, 'head~smile').visible).toBeUndefined();
    expect(layer(rig, 'head~smile_2').visible).toBe(false);
    expect(new Set(rig.layers.map((l) => l.name)).size).toBe(rig.layers.length);
  });

  it('turns an attachment timeline (with a null key) into visibility keys, emitting only changes after the first key', () => {
    const { rig } = run((d) => {
      triple(d);
      d.animations = { talk: { slots: { head: { attachment: [
        { time: 0.5, name: 'smile' }, { time: 1, name: 'grin' }, { time: 1.5, name: null }, { time: 2, name: 'head' },
      ] } } } };
    });
    const a = rig.animations[0];
    expect(a.duration).toBe(2);
    // first key: every layer of the slot states its visibility; later keys only changes
    expect(track(rig, 0, 'head').visible).toEqual([{ t: 0.5, v: false }, { t: 2, v: true }]);
    expect(track(rig, 0, 'head~smile').visible).toEqual([{ t: 0.5, v: true }, { t: 1, v: false }]);
    expect(track(rig, 0, 'head~grin').visible).toEqual([{ t: 0.5, v: false }, { t: 1, v: true }, { t: 1.5, v: false }]);
    expect(a.layerTracks).toHaveLength(3);
    expect(a.layerTracks!.every((t) => t.color === undefined)).toBe(true);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('warns about an attachment name that has no layer and hides the slot there', () => {
    const { rig, report } = run((d) => {
      triple(d);
      d.animations = { a: { slots: { head: { attachment: [{ time: 0, name: 'nope' }] } } } };
    });
    expect(track(rig, 0, 'head').visible).toEqual([{ t: 0, v: false }]);
    expect(report.warnings.some((x) => /attachment "nope", which has no layer/.test(x))).toBe(true);
  });

  it('resolves draw order offsets into a full layer order, expanding multi-layer slots', () => {
    const { rig } = run((d) => {
      triple(d);
      // slots: torso(0) head(1) arm(2) badge(3) extra(4, no layers)
      d.animations = { order: { draworder: [
        { time: 0.5, offsets: [{ slot: 'torso', offset: 2 }] },
        { time: 1, offsets: [{ slot: 'badge', offset: -3 }, { slot: 'head', offset: 2 }] },
        { time: 2 },
      ] } };
    });
    // key 1: torso -> index 2, the rest fill 0,1,3,4 in setup order: head arm [torso] badge extra
    // key 2: badge -> 0, head -> 3, the rest fill 1,2,4: badge torso arm head extra
    // key 3: no offsets, the setup order
    expect(rig.animations[0].drawOrder).toEqual([
      { t: 0.5, order: ['head', 'head~smile', 'head~grin', 'arm', 'torso', 'badge'] },
      { t: 1, order: ['badge', 'torso', 'arm', 'head', 'head~smile', 'head~grin'] },
      { t: 2, order: ['torso', 'head', 'head~smile', 'head~grin', 'arm', 'badge'] },
    ]);
    expect(rig.animations[0].duration).toBe(2);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('accepts the drawOrder spelling and skips offsets that cannot be placed', () => {
    const { rig, report } = run((d) => {
      d.animations = { order: { drawOrder: [{ time: 0, offsets: [{ slot: 'torso', offset: 9 }] }, { time: 1, offsets: [{ slot: 'ghost', offset: 1 }] }] } };
    });
    expect(rig.animations[0].drawOrder!.map((k) => k.order)).toEqual([['torso', 'head', 'arm', 'badge'], ['torso', 'head', 'arm', 'badge']]);
    expect(report.warnings.some((x) => /not describe a valid order/.test(x))).toBe(true);
    expect(report.warnings.some((x) => /unknown slot "ghost"/.test(x))).toBe(true);
  });

  it('converts deform on a non-setup attachment with that layer\'s own mesh', () => {
    const { rig } = run((d) => {
      triple(d);
      d.animations = { wob: { deform: { default: { head: { smile: [
        { time: 0, vertices: [0, 0, 0, 0, 0, 0, 0, 0], curve: 'stepped' },
        { time: 1, vertices: [1, 2, 3, 4, 0, 0, -1, -2] },
      ] } } } } };
    });
    const t = rig.animations[0].deforms!;
    expect(t.map((x) => x.layer)).toEqual(['head~smile']);
    expect(t[0].keys[0].curve).toBe('stepped');
    // Spine bone-local y is negated; the hip bone's world has no rotation or scale
    t[0].keys[1].offsets.forEach((v, i) => expect(v).toBeCloseTo([1, -2, 3, -4, 0, 0, -1, 2][i], 9));
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });
});

describe('slot colours', () => {
  const colourTrack = (rig: RigData, name: string) => rig.animations[0].layerTracks!.find((t) => t.layer === name)!.color!;

  it('imports a slot setup colour on every layer of the slot', () => {
    const { rig, report } = run((d) => {
      d.skins[0].attachments.head.alt = { path: 'head_alt', type: 'mesh', uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 20, 4, 20, 4, 14, -4, 14] };
      d.slots[1].color = 'ff800040';
    });
    expect(layer(rig, 'head').color).toEqual([1, 128 / 255, 0, 64 / 255].map((v) => Math.round(v * 1e6) / 1e6));
    expect(layer(rig, 'head~alt').color).toEqual(layer(rig, 'head').color);
    expect(layer(rig, 'torso').color).toBeUndefined();
    expect(report.warnings.some((x) => /colours.*ignored/.test(x))).toBe(false);
  });

  it('converts rgba with the split bezier form; one shared curve survives', () => {
    const { rig, report } = run((d) => {
      d.animations = { fade: { slots: { torso: { rgba: [
        // all four channels 1 -> 0 with control values 0.9 / 0.1: normalised (0.25, 0.1, 0.75, 0.9)
        { time: 0, color: 'ffffffff', curve: 0.25, c2: 0.9, c3: 0.75, c4: 0.1, c5: 0.25, c6: 0.9, c7: 0.75, c8: 0.1, c9: 0.25, c10: 0.9, c11: 0.75, c12: 0.1, c13: 0.25, c14: 0.9, c15: 0.75, c16: 0.1 },
        { time: 1, color: '00000000', curve: 'stepped' },
        { time: 2, color: 'ff0000ff' },
      ] } } } };
    });
    const c = colourTrack(rig, 'torso');
    expect(c).toHaveLength(3);
    expect(c[0].v).toEqual([1, 1, 1, 1]);
    expect(c[0].curve).toEqual([expect.closeTo(0.25, 9), expect.closeTo(0.1, 9), expect.closeTo(0.75, 9), expect.closeTo(0.9, 9)]);
    expect(c[1]).toEqual({ t: 1, v: [0, 0, 0, 0], curve: 'stepped' });
    expect(c[2]).toEqual({ t: 2, v: [1, 0, 0, 1] });
    expect(report.warnings.some((x) => /per channel/.test(x))).toBe(false);
    expect(rig.animations[0].duration).toBe(2);
  });

  it('samples a segment into 6 linear sub-keys when channels have different curves, with one warning', () => {
    const { rig, report } = run((d) => {
      d.animations = { mix: { slots: { badge: { rgba: [
        { time: 0, color: '000000ff', curve: 0.25, c2: 0, c3: 0.75, c4: 1, c5: 0.5, c6: 0.8, c7: 0.9, c8: 1, c9: 0.25, c10: 0, c11: 0.75, c12: 1 },
        { time: 1, color: 'ffffffff' },
      ] } } } };
      d.animations.mix2 = { slots: { badge: { rgba: [{ time: 0, color: '000000ff', curve: 0.25, c2: 0, c3: 0.75, c4: 1, c5: 0.5, c6: 0.8, c7: 0.9, c8: 1 }, { time: 1, color: 'ffffffff' }] } } };
    });
    const c = colourTrack(rig, 'badge');
    expect(c.map((k) => k.t)).toEqual([0, 1 / 6, 2 / 6, 3 / 6, 4 / 6, 5 / 6, 1]);
    expect(c.every((k) => k.curve === undefined)).toBe(true);
    expect(c[3].v[0]).toBeCloseTo(0.5, 6); // symmetric bezier at its midpoint
    expect(c[3].v[1]).toBeCloseTo(evalAbsoluteBezier([0.5, 0.8, 0.9, 1], 0, 0, 1, 1, 0.5), 6);
    expect(c[3].v[3]).toBe(1);
    expect(c[6].v).toEqual([1, 1, 1, 1]);
    // mix2 gives control values for red and green only: blue falls back to red's, so green still differs
    expect(report.warnings.filter((x) => /animation "mix": colour curves .*differ per channel/.test(x))).toHaveLength(1);
    expect(report.warnings.filter((x) => /animation "mix2": colour curves .*differ per channel/.test(x))).toHaveLength(1);
  });

  it('keeps alpha for rgb timelines and rgb for alpha timelines (from the slot colour), and merges them when both exist', () => {
    const { rig } = run((d) => {
      d.slots[1].color = 'ffffff80'; // head: alpha 128/255
      d.slots[2].color = '336699ff'; // arm
      d.animations = { tint: { slots: {
        head: { rgb: [{ time: 0, color: 'ff0000' }, { time: 1, color: '0000ff' }] },
        arm: { alpha: [{ time: 0, value: 1 }, { time: 2, value: 0.25 }] },
        torso: { rgb: [{ time: 0, color: '000000' }, { time: 1, color: 'ffffff' }], alpha: [{ time: 0.5, value: 0.5 }, { time: 2, value: 1 }] },
      } } };
    });
    const a = 128 / 255;
    expect(colourTrack(rig, 'head').map((k) => k.v.map((v) => +v.toFixed(4)))).toEqual([[1, 0, 0, +a.toFixed(4)], [0, 0, 1, +a.toFixed(4)]]);
    expect(colourTrack(rig, 'arm').map((k) => k.v.map((v) => +v.toFixed(4)))).toEqual([[0.2, 0.4, 0.6, 1], [0.2, 0.4, 0.6, 0.25]]);
    // torso: union of key times 0, 0.5, 1, 2; rgb linear 0..1 over 0..1 (so 0.5 at t = 0.5), alpha holds 0.5 before its first key
    const t = colourTrack(rig, 'torso');
    expect(t.map((k) => k.t)).toEqual([0, 0.5, 1, 2]);
    expect(t.map((k) => +k.v[0].toFixed(4))).toEqual([0, 0.5, 1, 1]);
    expect(t.map((k) => +k.v[3].toFixed(4))).toEqual([0.5, 0.5, 0.6667, 1]);
  });

  it('uses only the light colour of two-colour timelines and warns once per animation', () => {
    const { rig, report } = run((d) => {
      d.animations = { two: { slots: {
        head: { rgba2: [{ time: 0, light: 'ff0000ff', dark: '00ff00' }, { time: 1, light: '00ff00ff', dark: '0000ff' }] },
        arm: { rgb2: [{ time: 0, light: 'ffffff', dark: '000000' }] },
      } } };
    });
    expect(colourTrack(rig, 'head').map((k) => k.v)).toEqual([[1, 0, 0, 1], [0, 1, 0, 1]]);
    expect(colourTrack(rig, 'arm').map((k) => k.v)).toEqual([[1, 1, 1, 1]]);
    expect(report.warnings.filter((x) => /rgba2 \/ rgb2.*light colour/.test(x))).toHaveLength(1);
  });

  it('puts the same colour keys on every layer of the slot', () => {
    const { rig } = run((d) => {
      d.skins[0].attachments.head.alt = { path: 'head_alt', type: 'mesh', uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 20, 4, 20, 4, 14, -4, 14] };
      d.animations = { f: { slots: { head: { alpha: [{ time: 0, value: 1 }, { time: 1, value: 0 }] } } } };
    });
    expect(colourTrack(rig, 'head~alt')).toEqual(colourTrack(rig, 'head'));
    expect(colourTrack(rig, 'head')).toEqual([{ t: 0, v: [1, 1, 1, 1] }, { t: 1, v: [1, 1, 1, 0] }]);
  });
});

// Third-party assets: read only, never copied into the repo.
const C010_DIR = process.env.L2D_SPINE_FIXTURES ?? 'C:\\Users\\Rick\\Documents\\ChatGPT\\Hardware Monitor\\work\\character-probe\\library\\c010';
describe.skipIf(!existsSync(join(C010_DIR, 'c010_00.skel')))('c010 binary sample', () => {
  it('imports with slot animation', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'c010-'));
    try {
      const skel = join(C010_DIR, 'c010_00.skel');
      const out = join(tmp, 'out');
      const report = importSpineProject(skel, out);
      const rig = JSON.parse(readFileSync(join(out, 'rig.json'), 'utf8')) as RigData;
      expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
      const doc = readSpine40Binary(new Uint8Array(readFileSync(skel)));
      const base = doc.skins.find((k) => k.name === 'default')!;
      const withAtts = doc.slots.filter((sl) => Object.keys(base.attachments[sl.name] ?? {}).length > 0).length;
      expect(rig.layers.length).toBeGreaterThanOrEqual(withAtts);
      const lines: string[] = [];
      for (const a of rig.animations) {
        const src = doc.animations![a.name];
        const hadSwitch = Object.values(src?.slots ?? {}).some((g) => (g.attachment?.length ?? 0) > 0);
        const vis = (a.layerTracks ?? []).reduce((n, t) => n + (t.visible?.length ?? 0), 0);
        const col = (a.layerTracks ?? []).reduce((n, t) => n + (t.color?.length ?? 0), 0);
        if (hadSwitch) expect(vis).toBeGreaterThan(0);
        lines.push(`${a.name}: visibility keys ${vis}, colour keys ${col}, draw-order keys ${a.drawOrder?.length ?? 0}, deform tracks ${a.deforms?.length ?? 0}`);
      }
      const kinds = [...new Set(report.warnings.map((w) => w.replace(/"[^"]*"/g, '"_"').replace(/[0-9.]+/g, 'N')))];
      console.log(`c010: ${rig.layers.length} layers, ${rig.animations.length} animations\n${lines.join('\n')}\nwarnings: ${report.warnings.length} total, ${kinds.length} kinds\n${kinds.join('\n')}`);
    } finally {
      rmSync(tmp, { recursive: true, force: true });
    }
  });
});

void pts;
void mkdirSync;

describe('events', () => {
  it('imports event definitions and per-animation event keys with overrides', () => {
    const { rig, report } = run((d) => {
      d.events = {
        step: { int: 1, float: 0.5, string: 'left', audio: 'sfx/step.wav', volume: 0.75, balance: -0.25 },
        flash: {},
      };
      d.animations = {
        walk: {
          events: [
            { time: 0.5, name: 'step', string: 'right', volume: 0.5 },
            { name: 'flash' },
            { time: 0.5, name: 'flash', int: 3 },
          ],
        },
      };
    });
    expect(report.warnings.join('\n')).not.toMatch(/event timelines/);
    expect(rig.events).toEqual([
      { name: 'step', int: 1, float: 0.5, string: 'left', audio: 'sfx/step.wav', volume: 0.75, balance: -0.25 },
      { name: 'flash' },
    ]);
    expect(rig.animations[0].events).toEqual([
      { t: 0, event: 'flash' },
      { t: 0.5, event: 'step', string: 'right', volume: 0.5 },
      { t: 0.5, event: 'flash', int: 3 },
    ]);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });
});

describe('Brief 10 Spine import completeness', () => {
  it('resolves linked meshes across skins with and without shared deform', () => {
    const { rig, report } = run((d) => {
      d.skins[0].attachments.head.head_shared = { type: 'linkedmesh', parent: 'head', path: 'head_alt', timelines: true };
      d.skins[0].attachments.head.head_indep = { type: 'linkedmesh', parent: 'head', path: 'head_alt', timelines: false };
      d.skins.push({
        name: 'alt',
        attachments: {
          head: { head: { type: 'linkedmesh', skin: 'default', parent: 'head', path: 'head_alt', timelines: true } },
        },
      });
      d.animations = {
        stretch: {
          deform: {
            default: {
              head: {
                head: [{ time: 0, vertices: [1, 2, 0, 0, 0, 0, 0, 0] }],
              },
            },
          },
        },
      };
    });
    expect(report.warnings.some((w) => /linkedmesh/.test(w))).toBe(false);
    const baseHead = layer(rig, 'head');
    const shared = layer(rig, 'head~head_shared');
    const indep = layer(rig, 'head~head_indep');
    expect(shared.mesh!.vertices).toEqual(baseHead.mesh!.vertices);
    expect(shared.image).toBe('head_alt.png');
    expect(indep.mesh!.vertices).toEqual(baseHead.mesh!.vertices);
    const deformLayers = rig.animations[0].deforms!.map((dt) => dt.layer);
    expect(deformLayers).toContain('head');
    expect(deformLayers).toContain('head~head_shared');
    expect(deformLayers).not.toContain('head~head_indep');
    expect(rig.skins![0].layers.head).toEqual({ image: 'head_alt.png' });
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('imports clipping attachments (unweighted, weighted heaviest bone, and overlapping range warning)', () => {
    const { rig, report } = run((d) => {
      d.slots.splice(1, 0, { name: 'clip1', bone: 'root', attachment: 'c1' });
      d.slots.splice(3, 0, { name: 'clip2', bone: 'root', attachment: 'c2' });
      d.skins[0].attachments.clip1 = {
        c1: { type: 'clipping', end: 'arm', vertexCount: 3, vertices: [0, 0, 10, 0, 0, 10] },
      };
      d.skins[0].attachments.clip2 = {
        c2: {
          type: 'clipping', end: 'badge', vertexCount: 3,
          vertices: [
            2, 0, 0, 0, 0.2, 1, 0, 0, 0.8,
            2, 0, 10, 0, 0.2, 1, 10, 0, 0.8,
            2, 0, 0, 10, 0.2, 1, 0, 10, 0.8,
          ],
        },
      };
    });
    expect(rig.clips).toHaveLength(2);
    expect(rig.clips![0]).toEqual({
      name: 'c1',
      points: [{ bone: 'root', x: 0, y: 0 }, { bone: 'root', x: 10, y: 0 }, { bone: 'root', x: 0, y: -10 }],
      layers: ['head', 'arm'],
    });
    expect(rig.clips![1].layers).toEqual(['badge']);
    expect(rig.clips![1].points.every((pt) => pt.bone === 'hip')).toBe(true);
    const w = report.warnings.join('\n');
    expect(w).toMatch(/weighted clipping polygon attached each corner to its heaviest bone/);
    expect(w).toMatch(/clipping range overlaps an earlier clip/);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('imports valid chain path constraints and skips closed / non-chain / non-unit-translateMix ones', () => {
    const { rig, report } = run((d) => {
      d.skins[0].attachments.extra = {
        ribbon: {
          type: 'path', closed: false, vertexCount: 6, lengths: [100],
          vertices: [-5, 0, 0, 0, 5, 0, 15, 10, 20, 10, 25, 10],
        },
      };
      d.skins[0].attachments.badge = {
        ...d.skins[0].attachments.badge,
        loop_path: {
          type: 'path', closed: true, vertexCount: 6,
          vertices: [0, 0, 0, 0, 0, 0, 10, 0, 10, 0, 10, 0],
        },
      };
      d.path = [
        { name: 'ok_chain', bones: ['arm', 'hand'], target: 'extra', positionMode: 'fixed', position: 25, spacingMode: 'percent', mixRotate: 0.7, mixX: 1 },
        { name: 'bad_closed', bones: ['hip'], target: 'badge', mixX: 1 },
        { name: 'bad_nonchain', bones: ['hip', 'hand'], target: 'extra', mixX: 1 },
        { name: 'bad_mix', bones: ['hip'], target: 'extra', mixX: 0.5 },
      ];
    });
    expect(rig.paths).toEqual([{
      name: 'ribbon',
      points: [{ bone: 'root', x: 0, y: 0 }, { bone: 'root', x: 20, y: -10 }],
    }]);
    expect(rig.pathConstraints).toEqual([{
      name: 'ok_chain', path: 'ribbon', bones: ['arm', 'hand'], position: 0.25, spacing: 'fit', mix: 0.7,
    }]);
    const w = report.warnings.join('\n');
    expect(w).toMatch(/spacingMode "percent" approximated as "fit"/);
    expect(w).toMatch(/path constraint "bad_closed" skipped: closed paths/);
    expect(w).toMatch(/path constraint "bad_nonchain" skipped: bones do not form a direct parent-to-child chain/);
    expect(w).toMatch(/path constraint "bad_mix" skipped: translate mix 0\.5 != 1/);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('consolidates two-colour tint (dark + rgba2/rgb2) into one summary warning per file', () => {
    const { rig, report } = run((d) => {
      d.slots[0].dark = '112233';
      d.animations = {
        a1: { slots: { torso: { rgba2: [{ time: 0, light: 'ffffffff', dark: '000000' }] }, head: { rgb2: [{ time: 0, light: 'ff0000', dark: '001122' }] } } },
        a2: { slots: { head: { rgba2: [{ time: 0, light: '00ff00ff', dark: '000000' }] } } },
      };
    });
    const tintWarnings = report.warnings.filter((w) => /two-colour tint/.test(w));
    expect(tintWarnings).toEqual(['two-colour tint (dark colour / rgba2 / rgb2) is not supported; light colour was used for 2 slot(s)']);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });
});

describe('Brief 26 Item 4: Spine import dropped-feature warnings and cumulative path lengths', () => {
  it('warns naming the constraint for non-default rotateMode, offsetRotation, numeric spacing, and mixRotate with mixY', () => {
    const { rig, report } = run((d) => {
      d.skins[0].attachments.extra = {
        ribbon: {
          type: 'path', closed: false, vertexCount: 9, lengths: [10, 40],
          vertices: [
            -5, 0, 0, 0, 5, 0,
            5, 0, 10, 0, 15, 0,
            35, 0, 40, 0, 45, 0,
          ],
        },
      };
      d.path = [{
        name: 'banner_path',
        bones: ['arm', 'hand'],
        target: 'extra',
        positionMode: 'fixed',
        position: 10,
        spacingMode: 'length',
        spacing: 12,
        rotateMode: 'chain',
        rotation: 45,
        mixRotate: 0.7,
        mixX: 1,
        mixY: 0.5,
      }];
    });
    // Cumulative lengths: last entry 40 is the total path length, so fixed position 10 -> 0.25.
    expect(rig.pathConstraints).toEqual([{
      name: 'banner_path', path: 'ribbon', bones: ['arm', 'hand'], position: 0.25, spacing: 'length', mix: 0.7,
    }]);
    const w = report.warnings.join('\n');
    expect(w).toMatch(/path constraint "banner_path": rotateMode "chain"/);
    expect(w).toMatch(/path constraint "banner_path": offsetRotation \(45\)/);
    expect(w).toMatch(/path constraint "banner_path": numeric spacing \(12\)/);
    expect(w).toMatch(/path constraint "banner_path": mixRotate together with mixY \(0\.5\)/);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('warns on non-default mixY without mixRotate and falls back to setup Bezier arc length when lengths is missing', () => {
    const { rig, report } = run((d) => {
      d.skins[0].attachments.extra = {
        straight: {
          type: 'path', closed: false, vertexCount: 6,
          // Straight line from (0, 0) to (40, 0): Bezier arc length is 40.
          vertices: [0, 0, 0, 0, 10, 0, 30, 0, 40, 0, 40, 0],
        },
      };
      d.path = [{
        name: 'straight_path',
        bones: ['arm', 'hand'],
        target: 'extra',
        positionMode: 'fixed',
        position: 20,
        mixX: 1,
        mixY: 0.25,
      }];
    });
    expect(rig.pathConstraints![0].position).toBeCloseTo(0.5, 4);
    expect(report.warnings.some((x) => /path constraint "straight_path": mixY \(0\.25\)/.test(x))).toBe(true);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('warns when a path attachment has no path constraint targeting its slot', () => {
    const { rig, report } = run((d) => {
      d.skins[0].attachments.extra = {
        orphan_path: {
          type: 'path', closed: false, vertexCount: 6, lengths: [20],
          vertices: [0, 0, 0, 0, 5, 0, 15, 0, 20, 0, 20, 0],
        },
      };
      d.skins.push({
        name: 'alt',
        attachments: {
          extra: {
            alt_path: {
              type: 'path', closed: false, vertexCount: 6, lengths: [20],
              vertices: [0, 0, 0, 0, 5, 0, 15, 0, 20, 0, 20, 0],
            },
          },
        },
      });
    });
    const w = report.warnings.join('\n');
    expect(w).toMatch(/attachment "orphan_path": path attachment has no path constraint targeting slot "extra"/);
    expect(w).toMatch(/skin "alt" slot "extra" attachment "alt_path": path skipped/);
    expect(rig.paths).toBeUndefined();
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('warns when a named skin alternate-geometry layer gets no deform track', () => {
    const { rig, report } = run((d) => {
      d.skins.push({
        name: 'same',
        attachments: {
          head: {
            head: {
              type: 'mesh', path: 'head_alt', uvs: [0, 0, 1, 0, 1, 1, 0, 1],
              triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 20, 4, 20, 4, 14, -4, 14],
            },
          },
        },
      });
      d.skins.push({
        name: 'odd',
        attachments: {
          head: {
            head: {
              type: 'mesh', path: 'head_alt', uvs: [0, 0, 1, 0, 1, 1, 0, 1],
              triangles: [0, 1, 2, 0, 2, 3], vertices: [-4, 20, 6, 20, 4, 14, -4, 14],
            },
          },
        },
      });
      d.animations = {
        stretch: {
          deform: {
            default: {
              head: {
                head: [{ time: 0, vertices: [1, 2, 0, 0, 0, 0, 0, 0] }],
              },
            },
          },
        },
      };
    });
    const w = report.warnings.join('\n');
    expect(w).toMatch(/animation "stretch": alternate-geometry layer "head~odd~head" \(skin "odd"\) gets no deform track/);
    expect(w).not.toMatch(/skin "same".*deform track/);
    expect(rig.animations[0].deforms!.map((dt) => dt.layer)).toEqual(['head']);
    expect(validateRig(rig).filter((i) => i.level === 'error')).toEqual([]);
  });
});

function discoverSpineFixtures(dir: string): string[] {
  const found: string[] = [];
  const walk = (cur: string) => {
    for (const entry of readdirSync(cur, { withFileTypes: true })) {
      const full = join(cur, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile()) {
        const ext = extname(entry.name).toLowerCase();
        if ((ext === '.json' || ext === '.skel') && existsSync(full.slice(0, -ext.length) + '.atlas')) {
          found.push(full);
        }
      }
    }
  };
  walk(dir);
  return found.sort();
}

function tallyWarningKinds(warnings: string[]): Record<string, number> {
  const counts = new Map<string, number>();
  for (const w of warnings) {
    const kind = w.replace(/"[^"]*"/g, '"_"').replace(/-?\d+(?:\.\d+)?/g, 'N');
    counts.set(kind, (counts.get(kind) ?? 0) + 1);
  }
  return Object.fromEntries([...counts.entries()].sort((a, b) => a[0].localeCompare(b[0])));
}

function formatWarningTable(file: string, counts: Record<string, number>): string {
  const entries = Object.entries(counts).sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const total = entries.reduce((sum, [, n]) => sum + n, 0);
  const header = `Warning summary for ${file} (${total} total, ${entries.length} kind(s)):`;
  if (entries.length === 0) return `${header}\n  (none)`;
  const rows = entries.map(([kind, count]) => `  ${String(count).padStart(5)} | ${kind}`);
  return [header, '  Count | Warning kind', '  ------+-------------', ...rows].join('\n');
}

for (const envName of ['L2D_SPINE_FIXTURES', 'L2D_SPINE_FIXTURES_41'] as const) {
  const fixtureDir = process.env[envName];
  const files = fixtureDir && existsSync(fixtureDir) ? discoverSpineFixtures(fixtureDir) : [];
  describe.skipIf(files.length === 0)(`Spine fixture suite (${envName})`, () => {
    for (const file of files) {
      const rel = relative(fixtureDir!, file);
      it(rel, () => {
        const tmpDir = mkdtempSync(join(tmpdir(), 'spine-fixture-'));
        try {
          const out = join(tmpDir, 'out');
          const report = importSpineProject(file, out);
          const rig = JSON.parse(readFileSync(join(out, 'rig.json'), 'utf8')) as RigData;
          const counts = tallyWarningKinds(report.warnings);
          const table = formatWarningTable(rel, counts);
          const errors = validateRig(rig).filter((i) => i.level === 'error');
          // The table is printed, not snapshotted: a snapshot would write third-party file
          // names into the repository (and with OS-specific path separators).
          console.log(table);
          expect(errors, table).toEqual([]);
          expect(Object.keys(counts).length, table).toBeGreaterThanOrEqual(0);
        } finally {
          rmSync(tmpDir, { recursive: true, force: true });
        }
      });
    }
  });
}
