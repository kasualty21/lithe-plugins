import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parseSpineAtlas } from './spine-atlas';
import { boundingBoxWorld } from '@lithe/core/attach';
import { decodeWeighted, evalAbsoluteCurve, evalKeys, spineSetupWorld, wrap180 } from './spine-export-math';
import { Poser } from '@lithe/core/poser';
import { Skeleton } from '@lithe/core/skeleton';
import type { MeshData, RigData } from '@lithe/core/types';
import { exportSpineProject } from './spine-export';
import { importSpineProject } from './spine-import';

const W = 200;
const H = 300;

function makePng(file: string, w: number, h: number, seed: number): void {
  const png = new PNG({ width: w, height: h });
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const i = (y * w + x) * 4;
      png.data[i] = (x * 7 + seed * 11) & 255;
      png.data[i + 1] = (y * 5 + seed * 3) & 255;
      png.data[i + 2] = (seed * 40) & 255;
      png.data[i + 3] = 255;
    }
  }
  writeFileSync(file, PNG.sync.write(png));
}

/** 3x3 grid over x 80..120, y 160..200; vertex 4 (centre) is interior. */
const bodyMesh: MeshData = (() => {
  const vertices: number[] = [];
  const uvs: number[] = [];
  const weights: number[][] = [];
  for (let r = 0; r < 3; r++) {
    for (let c = 0; c < 3; c++) {
      vertices.push(80 + c * 20, 160 + r * 20);
      uvs.push(c / 2, r / 2);
      weights.push(r === 0 ? [1, 1] : r === 1 ? [1, 0.5, 2, 0.5] : [2, 1]);
    }
  }
  const triangles: number[] = [];
  for (let r = 0; r < 2; r++) {
    for (let c = 0; c < 2; c++) {
      const i = r * 3 + c;
      triangles.push(i, i + 1, i + 3, i + 1, i + 4, i + 3);
    }
  }
  return { vertices, uvs, triangles, weights };
})();

const offs0 = Array.from({ length: 18 }, (_, i) => (i % 5) - 2);
const offs1 = Array.from({ length: 18 }, (_, i) => ((i * 3) % 7) - 3);

function makeRig(): RigData {
  const b = (name: string, parent: string | null, x: number, y: number, rotation: number, length: number) => ({
    name, parent, x, y, rotation, scaleX: 1, scaleY: 1, length,
  });
  return {
    version: 1,
    name: 'tiny',
    width: W,
    height: H,
    bones: [
      b('root', null, 100, 200, 0, 0),
      b('a', 'root', 10, -20, 0, 40),
      b('b', 'a', 40, 0, 30, 40),
      b('c', 'b', 40, 0, -10, 30),
      b('tgt', 'root', 60, -40, 0, 0),
      b('hair', 'root', -20, -80, 0, 30),
    ],
    layers: [
      { name: 'body', image: 'body.png', x: 80, y: 160, width: 40, height: 40, bones: ['a', 'b'], mesh: bodyMesh },
      { name: 'head', image: 'head.png', x: 85, y: 100, width: 30, height: 30, bones: ['c'], meshSpacing: 10 },
      { name: 'hat', image: 'hat.png', x: 90, y: 90, width: 20, height: 10, bones: ['c'], meshSpacing: 10 },
    ],
    skins: [{ name: 'alt', layers: { head: { image: 'head2.png' }, hat: { visible: false } } }],
    ik: [{ name: 'arm_ik', bones: ['b', 'c'], target: 'tgt', mix: 1, bend: 1 }],
    physics: [{ name: 'sway', bone: 'hair', strength: 80, damping: 8, mix: 1, gravity: 0, wind: 50, limit: 0 }],
    animations: [
      {
        name: 'move',
        duration: 1,
        loop: false,
        tracks: [
          { bone: 'a', prop: 'rotation', keys: [{ t: 0, v: 0, curve: [0.25, 0.1, 0.75, 0.9] }, { t: 1, v: 40 }] },
          { bone: 'a', prop: 'x', keys: [{ t: 0, v: 0, curve: 'stepped' }, { t: 1, v: 10 }] },
          { bone: 'a', prop: 'y', keys: [{ t: 0, v: 0, curve: 'stepped' }, { t: 1, v: 6 }] },
          { bone: 'b', prop: 'scaleX', keys: [{ t: 0, v: 1, curve: [0.4, 0, 0.6, 1] }, { t: 1, v: 1.5 }] },
          { bone: 'tgt', prop: 'x', keys: [{ t: 0, v: 0 }, { t: 1, v: 30 }] },
          { bone: 'tgt', prop: 'y', keys: [{ t: 0, v: 0, curve: 'stepped' }, { t: 0.5, v: 5 }, { t: 1, v: 5 }] },
        ],
        deforms: [{ layer: 'body', keys: [{ t: 0, offsets: offs0, curve: [0.25, 0, 0.75, 1] }, { t: 1, offsets: offs1 }] }],
      },
    ],
  };
}

let tmp: string;
let rigPath: string;
let rig: RigData;

type J = any;
const read = (dir: string, file: string): J => JSON.parse(readFileSync(join(dir, file), 'utf8'));

/** Linear interpolation of a Spine timeline at time t (hold outside); returns component list. */
function sampleTimeline(keys: J[] | undefined, comps: string[], t: number, def: number): number[] {
  if (!keys || keys.length === 0) return comps.map(() => def);
  const get = (k: J) => comps.map((c) => k[c]);
  if (t <= keys[0].time) return get(keys[0]);
  if (t >= keys[keys.length - 1].time) return get(keys[keys.length - 1]);
  let i = 0;
  while (keys[i + 1].time <= t) i++;
  const f = (t - keys[i].time) / (keys[i + 1].time - keys[i].time);
  const a = get(keys[i]);
  const b = get(keys[i + 1]);
  return a.map((v, c) => v + (b[c] - v) * f);
}

beforeAll(() => {
  tmp = mkdtempSync(join(tmpdir(), 'l2d-spine-'));
  makePng(join(tmp, 'body.png'), 40, 40, 1);
  makePng(join(tmp, 'head.png'), 30, 30, 2);
  makePng(join(tmp, 'hat.png'), 20, 10, 3);
  makePng(join(tmp, 'head2.png'), 30, 30, 4);
  rig = makeRig();
  rigPath = join(tmp, 'rig.json');
  writeFileSync(rigPath, JSON.stringify(rig));
});
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe('exportSpineProject (baked)', () => {
  let out: string;
  let json: J;
  let report: ReturnType<typeof exportSpineProject>;
  beforeAll(() => {
    out = join(tmp, 'out_baked');
    report = exportSpineProject(rigPath, out, { fps: 30 });
    json = read(out, 'tiny.json');
  });

  it('writes the files and the header', () => {
    for (const f of ['tiny.json', 'tiny.atlas', 'tiny.png']) expect(existsSync(join(out, f))).toBe(true);
    expect(report.files).toHaveLength(3);
    expect(json.skeleton).toEqual({ spine: '4.2.43', x: -100, y: 0, width: 200, height: 300 });
    expect(report.bones).toBe(6);
    expect(report.slots).toBe(3);
    expect(report.skins).toBe(3);
    expect(report.animations).toBe(1);
  });

  it('maps bones', () => {
    const byName = Object.fromEntries(json.bones.map((b: J) => [b.name, b]));
    expect(byName.root).toMatchObject({ name: 'root', y: 100 });
    expect(byName.root.x).toBeUndefined(); // 0 is the default and is omitted
    expect(byName.root.parent).toBeUndefined();
    expect(byName.a).toMatchObject({ parent: 'root', x: 10, y: 20, length: 40 });
    expect(byName.b).toMatchObject({ parent: 'a', x: 40, rotation: -30 });
    expect(byName.b.y).toBeUndefined();
    expect(byName.c).toMatchObject({ parent: 'b', x: 40, rotation: 10 });
    expect(byName.tgt).toMatchObject({ x: 60, y: 40 });
  });

  it('writes slots in draw order and the right skins', () => {
    expect(json.slots.map((s: J) => s.name)).toEqual(['body', 'head', 'hat']);
    expect(json.slots[0]).toEqual({ name: 'body', bone: 'a', attachment: 'body' });
    expect(json.skins.map((s: J) => s.name)).toEqual(['default', 'base', 'alt']);
    expect(json.skins[0].attachments).toEqual({});
    expect(Object.keys(json.skins[1].attachments)).toEqual(['body', 'head', 'hat']);
    expect(Object.keys(json.skins[2].attachments)).toEqual(['body', 'head']);
    expect(json.skins[1].attachments.head.head.path).toBeUndefined();
    expect(json.skins[2].attachments.head.head.path).toBe('head2');
  });

  it('encodes the weighted mesh so it decodes to the source positions', () => {
    const att = json.skins[1].attachments.body.body;
    expect(att.type).toBe('mesh');
    expect(att.width).toBe(40);
    const world = spineSetupWorld(json.bones);
    const infl = decodeWeighted(att.vertices);
    expect(infl).toHaveLength(9);
    expect(att.uvs).toHaveLength(18);
    const pos = infl.map((list) => {
      let x = 0, y = 0;
      for (const i of list) {
        const m = world[i.bone];
        x += i.weight * (m[0] * i.x + m[2] * i.y + m[4]);
        y += i.weight * (m[1] * i.x + m[3] * i.y + m[5]);
      }
      return [x, y];
    });
    const expected = (v: number) => [bodyMesh.vertices[v * 2] - 100, 300 - bodyMesh.vertices[v * 2 + 1]];
    const sourceOf = pos.map(([x, y]) => {
      const hit = bodyMesh.vertices.map((_, i) => i / 2).filter((i) => Number.isInteger(i)).find((v) => {
        const [ex, ey] = expected(v);
        return Math.hypot(ex - x, ey - y) < 0.02;
      });
      expect(hit).toBeDefined();
      return hit as number;
    });
    expect(new Set(sourceOf).size).toBe(9);
    sourceOf.forEach((src, nu) => {
      expect(att.uvs[nu * 2]).toBeCloseTo(bodyMesh.uvs[src * 2], 4);
      expect(att.uvs[nu * 2 + 1]).toBeCloseTo(bodyMesh.uvs[src * 2 + 1], 4);
    });

    // hull: first 8 vertices go around the outline in order; the interior vertex is last.
    expect(att.hull).toBe(8);
    expect(sourceOf[8]).toBe(4);
    const tri = att.triangles as number[];
    const use = new Map<string, number>();
    for (let i = 0; i < tri.length; i += 3) {
      for (let e = 0; e < 3; e++) {
        const a = tri[i + e], b = tri[i + ((e + 1) % 3)];
        const k = a < b ? `${a}-${b}` : `${b}-${a}`;
        use.set(k, (use.get(k) ?? 0) + 1);
      }
    }
    for (let h = 0; h < 8; h++) {
      const a = h, b = (h + 1) % 8;
      expect(use.get(a < b ? `${a}-${b}` : `${b}-${a}`)).toBe(1);
    }

    // triangles valid, counter-clockwise in Spine space, same total area as the source
    expect(tri.every((i) => Number.isInteger(i) && i >= 0 && i < 9)).toBe(true);
    let area = 0;
    for (let i = 0; i < tri.length; i += 3) {
      const [a, b, c] = [pos[tri[i]], pos[tri[i + 1]], pos[tri[i + 2]]];
      const s = ((b[0] - a[0]) * (c[1] - a[1]) - (b[1] - a[1]) * (c[0] - a[0])) / 2;
      expect(s).toBeGreaterThan(0);
      area += s;
    }
    expect(tri).toHaveLength(bodyMesh.triangles.length);
    expect(area).toBeCloseTo(1600, 1);
  });

  it('writes an atlas whose regions equal the source pixels', () => {
    const pages = parseSpineAtlas(readFileSync(join(out, 'tiny.atlas'), 'utf8'));
    expect(pages).toHaveLength(1);
    expect(pages[0].image).toBe('tiny.png');
    expect(pages[0].premultipliedAlpha).toBe(false);
    const names = pages[0].regions.map((r) => r.name).sort();
    expect(names).toEqual(['body', 'hat', 'head', 'head2']);
    const page = PNG.sync.read(readFileSync(join(out, 'tiny.png')));
    expect([page.width, page.height]).toEqual(pages[0].size);
    for (const r of pages[0].regions) {
      const src = PNG.sync.read(readFileSync(join(tmp, `${r.name}.png`)));
      const [bx, by, bw, bh] = r.bounds;
      expect([bw, bh]).toEqual([src.width, src.height]);
      for (let y = 0; y < bh; y++) {
        for (let x = 0; x < bw; x++) {
          const p = ((by + y) * page.width + bx + x) * 4;
          const s = (y * src.width + x) * 4;
          expect([...page.data.subarray(p, p + 4)]).toEqual([...src.data.subarray(s, s + 4)]);
        }
      }
    }
  });

  it('bakes bone animation that matches the poser, and writes no constraints', () => {
    expect(json.ik).toBeUndefined();
    expect(report.warnings.filter((w) => /dropped/i.test(w))).toEqual([]);
    const anim = json.animations.move;
    const skeleton = new Skeleton(rig);
    const poser = new Poser(skeleton, rig);
    for (const t of [0, 0.123, 0.25, 0.6, 0.8, 1]) {
      poser.poseAt(rig.animations[0], t);
      rig.bones.forEach((b, i) => {
        const tl = anim.bones?.[b.name] ?? {};
        const [rot] = sampleTimeline(tl.rotate, ['angle'], t, 0);
        const [tx, ty] = sampleTimeline(tl.translate, ['x', 'y'], t, 0);
        const [sx, sy] = sampleTimeline(tl.scale, ['x', 'y'], t, 1);
        const p = skeleton.pose[i];
        expect(Math.abs(wrap180(p.rotation - (b.rotation - rot)))).toBeLessThan(0.05);
        expect(Math.abs(p.x - (b.x + tx))).toBeLessThan(0.05);
        expect(Math.abs(p.y - (b.y - ty))).toBeLessThan(0.05);
        expect(Math.abs(p.scaleX - b.scaleX * sx)).toBeLessThan(0.05);
        expect(Math.abs(p.scaleY - b.scaleY * sy)).toBeLessThan(0.05);
      });
    }
    // the root never moves, so it has no timeline
    expect(anim.bones.root).toBeUndefined();
  });

  it('writes deform offsets that decode back to the rig-space offsets', () => {
    for (const skin of ['base', 'alt']) {
      const keys = json.animations.move.deform[skin].body.body;
      expect(keys.map((k: J) => k.time)).toEqual([0, 1]);
      expect(keys[0].curve).toEqual([0.25, 0, 0.75, 1]);
      const att = json.skins.find((s: J) => s.name === skin).attachments.body.body;
      const infl = decodeWeighted(att.vertices);
      const world = spineSetupWorld(json.bones);
      const bindPos = infl.map((list) => {
        let x = 0, y = 0;
        for (const i of list) {
          const m = world[i.bone];
          x += i.weight * (m[0] * i.x + m[2] * i.y + m[4]);
          y += i.weight * (m[1] * i.x + m[3] * i.y + m[5]);
        }
        return [x, y];
      });
      keys.forEach((k: J, ki: number) => {
        const src = ki === 0 ? offs0 : offs1;
        let at = 0;
        infl.forEach((list, nu) => {
          let dx = 0, dy = 0;
          for (const i of list) {
            const m = world[i.bone];
            const lx = k.vertices[at++], ly = k.vertices[at++];
            dx += i.weight * (m[0] * lx + m[2] * ly);
            dy += i.weight * (m[1] * lx + m[3] * ly);
          }
          const v = bodyMesh.vertices.findIndex((_, q) => q % 2 === 0 && Math.hypot(bodyMesh.vertices[q] - 100 - bindPos[nu][0], 300 - bodyMesh.vertices[q + 1] - bindPos[nu][1]) < 0.05) / 2;
          expect(dx).toBeCloseTo(src[v * 2], 1);
          expect(dy).toBeCloseTo(-src[v * 2 + 1], 1);
        });
        expect(at).toBe(k.vertices.length);
      });
    }
  });
});

describe('exportSpineProject (unbaked)', () => {
  let out: string;
  let json: J;
  let report: ReturnType<typeof exportSpineProject>;
  beforeAll(() => {
    out = join(tmp, 'out_unbaked');
    mkdirSync(out, { recursive: true });
    report = exportSpineProject(rigPath, out, { bake: false, pretty: true });
    json = read(out, 'tiny.json');
  });

  it('keeps the authored key times and round-trips a bezier', () => {
    const bones = json.animations.move.bones;
    const rot = bones.a.rotate;
    expect(rot.map((k: J) => k.time)).toEqual([0, 1]);
    expect(rot[0].angle).toBe(0);
    expect(rot[1].angle).toBe(-40);
    const curve = rot[0].curve as number[];
    expect(curve).toHaveLength(4);
    const mid = evalAbsoluteCurve(curve, 0, 0, 1, -40, 0.5);
    const authored = evalKeys(rig.animations[0].tracks[0].keys, 0.5);
    expect(mid).toBeCloseTo(-authored, 3);

    // x and y stepped together -> one stepped key; y is negated
    const tr = bones.a.translate;
    expect(tr.map((k: J) => k.time)).toEqual([0, 1]);
    expect(tr[0].curve).toBe('stepped');
    expect(tr[1]).toMatchObject({ x: 10, y: -6 });

    const sc = bones.b.scale;
    expect(sc[0].curve).toHaveLength(4);
    expect(sc[1]).toMatchObject({ x: 1.5, y: 1 });
  });

  it('writes bend IK and warns about the physics constraint and approximations', () => {
    expect(json.ik).toEqual([{ name: 'arm_ik', order: 0, bones: ['b', 'c'], target: 'tgt', mix: 1, bendPositive: false }]);
    expect(report.warnings.some((w) => /Physics constraint "sway"/.test(w))).toBe(true);
    expect(report.warnings.some((w) => /approximated/.test(w))).toBe(true);
  });

  it('writes deform in every skin containing the layer', () => {
    expect(Object.keys(json.animations.move.deform).sort()).toEqual(['alt', 'base']);
  });
});

describe('exportSpineProject: shear, inheritance, follows and IK flags', () => {
  const makeShearRig = (): RigData => {
    const r = makeRig();
    delete r.physics;
    r.bones[1] = { ...r.bones[1], shearX: 10, shearY: -5 };
    r.bones[2] = { ...r.bones[2], inherit: 'noScale' };
    r.animations[0].tracks.push(
      { bone: 'c', prop: 'shearX', keys: [{ t: 0, v: 0 }, { t: 1, v: 20 }] },
      { bone: 'c', prop: 'shearY', keys: [{ t: 0, v: 0 }, { t: 1, v: -10 }] },
      { bone: 'a', prop: 'shearY', keys: [{ t: 0, v: 0, curve: [0.25, 0.1, 0.75, 0.9] }, { t: 0.5, v: 8 }, { t: 1, v: 0 }] },
    );
    r.ik = [{ name: 'arm_ik', bones: ['b', 'c'], target: 'tgt', mix: 0.8, bend: -1, stretch: true, uniform: true, order: 5 }];
    r.follows = [{
      name: 'hair_follow', bones: ['hair'], target: 'tgt',
      offset: { rotation: 15, x: 3, y: -4, scaleX: 0.25, scaleY: 0, shearY: 6 },
      mix: { rotate: 0.5, x: 1, y: 0.25, scaleX: 0, scaleY: 0.5, shearY: 0.75 }, order: 1,
    }];
    return r;
  };
  const shearRig = makeShearRig();
  const shearPath = () => join(tmp, 'rig_shear.json');
  beforeAll(() => writeFileSync(shearPath(), JSON.stringify(shearRig)));

  it('writes shear (negated) and the inheritance mode on bones', () => {
    const out = join(tmp, 'out_shear_bones');
    const json = (exportSpineProject(shearPath(), out, { bake: false }), read(out, 'tiny.json'));
    const byName = Object.fromEntries(json.bones.map((b: J) => [b.name, b]));
    expect(byName.a).toMatchObject({ shearX: -10, shearY: 5 });
    expect(byName.a.inherit).toBeUndefined();
    expect(byName.b.inherit).toBe('noScale');
    expect(byName.b.shearX).toBeUndefined();
    expect(byName.c.inherit).toBeUndefined();
  });

  it('bakes shear so setup + timeline reproduces the poser', () => {
    const out = join(tmp, 'out_shear_baked');
    exportSpineProject(shearPath(), out, { fps: 30 });
    const anim = read(out, 'tiny.json').animations.move;
    const skeleton = new Skeleton(shearRig);
    const poser = new Poser(skeleton, shearRig);
    expect(anim.bones.c.shear).toBeDefined();
    expect(anim.bones.root).toBeUndefined();
    for (const t of [0, 0.123, 0.25, 0.5, 0.77, 1]) {
      poser.poseAt(shearRig.animations[0], t);
      shearRig.bones.forEach((b, i) => {
        const [shx, shy] = sampleTimeline(anim.bones?.[b.name]?.shear, ['x', 'y'], t, 0);
        const p = skeleton.pose[i];
        expect(Math.abs(p.shearX - ((b.shearX ?? 0) - shx))).toBeLessThan(0.05);
        expect(Math.abs(p.shearY - ((b.shearY ?? 0) - shy))).toBeLessThan(0.05);
      });
    }
  });

  it('writes authored shear tracks as one shear timeline, negated, with the bezier kept', () => {
    const out = join(tmp, 'out_shear_unbaked');
    exportSpineProject(shearPath(), out, { bake: false });
    const bones = read(out, 'tiny.json').animations.move.bones;
    expect(bones.c.shear).toEqual([{ time: 0, x: 0, y: 0 }, { time: 1, x: -20, y: 10 }]);
    const a = bones.a.shear;
    expect(a.map((k: J) => k.time)).toEqual([0, 0.5, 1]);
    expect(a[1]).toMatchObject({ x: 0, y: -8 });
    expect(a[0].curve).toHaveLength(4);
  });

  it('writes IK flags and follow constraints as a Spine transform constraint, in solve order', () => {
    const out = join(tmp, 'out_follow');
    const report = exportSpineProject(shearPath(), out, { bake: false });
    const json = read(out, 'tiny.json');
    expect(json.ik).toEqual([{
      name: 'arm_ik', order: 1, bones: ['b', 'c'], target: 'tgt', mix: 0.8, bendPositive: true, stretch: true, uniform: true,
    }]);
    expect(json.transform).toEqual([{
      name: 'hair_follow', order: 0, bones: ['hair'], target: 'tgt',
      rotation: -15, x: 3, y: 4, scaleX: 0.25, shearY: -6,
      mixRotate: 0.5, mixY: 0.25, mixScaleX: 0, mixScaleY: 0.5, mixShearY: 0.75,
    }]);
    expect(report.warnings.some((w) => /follow/i.test(w) && /dropped/i.test(w))).toBe(false);
  });

  it('writes local / relative flags and still drops L2D transforms with a warning', () => {
    const r = makeShearRig();
    r.follows![0] = { ...r.follows![0], local: true, relative: true };
    r.transforms = [{ name: 'tc', bone: 'a', target: 'tgt', rotate: 0.5, translate: 0, scale: 0 }];
    const p = join(tmp, 'rig_flags.json');
    writeFileSync(p, JSON.stringify(r));
    const out = join(tmp, 'out_flags');
    const report = exportSpineProject(p, out, { bake: false });
    expect(read(out, 'tiny.json').transform[0]).toMatchObject({ local: true, relative: true });
    expect(report.warnings.some((w) => /Transform constraint "tc" dropped/.test(w))).toBe(true);
  });
});

describe('Spine round trip (export unbaked, then import)', () => {
  it('round-trips points and setup polygons with independent, collision-free slots', () => {
    const rig = makeRig();
    rig.points = [{ name: 'body', bone: 'c', x: 1.5, y: 2, rotation: 35 }];
    rig.boundingBoxes = [
      { name: 'body', points: [{ bone: 'a', x: 0, y: 0 }, { bone: 'a', x: 0, y: 2 }, { bone: 'a', x: 4, y: 1 }] },
      { name: 'mixed', points: [{ bone: 'a', x: 0, y: 0 }, { bone: 'b', x: 3, y: 7 }, { bone: 'c', x: 1, y: 12 }] },
    ];
    const file = join(tmp, 'attachment-rig.json');
    writeFileSync(file, JSON.stringify(rig));
    const out = join(tmp, 'attachment-spine');
    const report = exportSpineProject(file, out, { bake: false });
    expect(report.warnings).toContainEqual(expect.stringMatching(/"mixed" spans several bones/));
    const source = join(out, 'tiny.json');
    const doc = JSON.parse(readFileSync(source, 'utf8'));
    const base = doc.skins.find((skin: J) => skin.name === 'base').attachments;
    expect(doc.slots.slice(-3)).toEqual([
      { name: 'body_2', bone: 'c', attachment: 'body' },
      { name: 'body_3', bone: 'a', attachment: 'body' },
      { name: 'mixed', bone: 'a', attachment: 'mixed' },
    ]);
    expect(base.body_2.body).toEqual({ type: 'point', x: 1.5, y: -2, rotation: -35 });
    expect(base.body_3.body).toEqual({ type: 'boundingbox', vertexCount: 3, vertices: [0, 0, 0, -2, 4, -1] });
    const backDir = join(tmp, 'attachment-back');
    importSpineProject(source, backDir);
    const back = JSON.parse(readFileSync(join(backDir, 'rig.json'), 'utf8')) as RigData;
    expect(back.points).toEqual(rig.points);
    expect(back.boundingBoxes![0]).toEqual(rig.boundingBoxes[0]);
    const expected = boundingBoxWorld(new Skeleton(rig), rig.boundingBoxes[1]);
    const got = boundingBoxWorld(new Skeleton(back), back.boundingBoxes![1]);
    expect(back.boundingBoxes![1].points.map((corner) => corner.bone)).toEqual(['a', 'a', 'a']);
    got.forEach((v, i) => expect(v).toBeCloseTo(expected[i], 2));
  });

  it('keeps shear, inheritance, IK flags, follows and the posed world matrices', () => {
    const r = makeRig();
    delete r.physics;
    r.bones[1] = { ...r.bones[1], shearX: 12, shearY: -6 };
    r.bones[2] = { ...r.bones[2], inherit: 'noScale' };
    r.animations[0].tracks.push(
      { bone: 'a', prop: 'shearX', keys: [{ t: 0, v: 0 }, { t: 0.5, v: 15 }, { t: 1, v: -5 }] },
      { bone: 'c', prop: 'shearY', keys: [{ t: 0, v: 0 }, { t: 1, v: 20 }] },
    );
    r.ik = [{ name: 'c_ik', bones: ['c'], target: 'tgt', mix: 0.9, bend: 1, stretch: true, uniform: true, order: 0 }];
    r.follows = [{
      name: 'hair_follow', bones: ['hair'], target: 'tgt',
      offset: { rotation: 15, x: 3, y: -4, scaleX: 0.25, scaleY: 0.1, shearY: 6 },
      mix: { rotate: 0.5, x: 1, y: 0.25, scaleX: 0.5, scaleY: 0.5, shearY: 0.75 }, order: 1,
    }];
    const animation = r.animations[0];
    animation.constraintTracks = [
      { constraint: 'c_ik', prop: 'mix', keys: [{ t: 0, v: 0.2, curve: [0.25, 0, 0.75, 1] }, { t: 1, v: 0.9 }],
        flags: [{ t: 0, bend: 1, stretch: true }, { t: 1, bend: -1, compress: true }] },
      { constraint: 'hair_follow', prop: 'x', keys: [{ t: 0, v: 0.2 }, { t: 1, v: 0.9 }] },
      { constraint: 'hair_follow', prop: 'y', keys: [{ t: 0, v: 0.1, curve: [0.25, 0.2, 0.75, 0.9] }, { t: 1, v: 0.7 }] },
    ];
    const rp = join(tmp, 'rig_rt.json');
    writeFileSync(rp, JSON.stringify(r));
    const out = join(tmp, 'out_rt');
    exportSpineProject(rp, out, { bake: false });
    const timelines = JSON.parse(readFileSync(join(out, 'tiny.json'), 'utf8')).animations.move;
    expect(timelines.ik.c_ik[0]).toMatchObject({ time: 0, mix: 0.2, bendPositive: false, stretch: true, compress: false, curve: 0.25 });
    expect(timelines.transform.hair_follow[0]).toMatchObject({
      time: 0, mixRotate: 0.5, mixX: 0.2, mixY: 0.1, mixScaleX: 0.5, mixScaleY: 0.5, mixShearY: 0.75, c9: 0.25,
    });
    const baked = join(tmp, 'baked_constraint_rt');
    exportSpineProject(rp, baked, { bake: true });
    const bakedTimelines = JSON.parse(readFileSync(join(baked, 'tiny.json'), 'utf8')).animations.move;
    expect(bakedTimelines.ik).toBeUndefined();
    expect(bakedTimelines.transform).toBeUndefined();
    const imp = join(tmp, 'imported_rt');
    importSpineProject(join(out, 'tiny.json'), imp);
    const back = JSON.parse(readFileSync(join(imp, 'rig.json'), 'utf8')) as RigData;

    const near = (a: number | undefined, b: number | undefined, d = 0) => expect(Math.abs((a ?? d) - (b ?? d))).toBeLessThan(1e-3);
    expect(back.bones.map((b) => b.name)).toEqual(r.bones.map((b) => b.name));
    r.bones.forEach((b, i) => {
      const o = back.bones[i];
      expect(o.parent).toBe(b.parent);
      for (const k of ['x', 'y', 'rotation', 'length', 'shearX', 'shearY'] as const) near(o[k], b[k], 0);
      for (const k of ['scaleX', 'scaleY'] as const) near(o[k], b[k], 1);
      expect(o.inherit ?? 'normal').toBe(b.inherit ?? 'normal');
    });
    expect(back.ik).toHaveLength(1);
    expect(back.ik![0]).toMatchObject({ name: 'c_ik', bones: ['c'], target: 'tgt', bend: 1, stretch: true, uniform: true, order: 0 });
    near(back.ik![0].mix, 0.9);
    expect(back.ik![0].compress).toBeUndefined();
    expect(back.follows).toHaveLength(1);
    const f = back.follows![0], g = r.follows![0];
    expect([f.name, f.bones, f.target, f.order]).toEqual([g.name, g.bones, g.target, g.order]);
    for (const k of Object.keys(g.offset) as (keyof typeof g.offset)[]) near(f.offset[k], g.offset[k]);
    for (const k of Object.keys(g.mix) as (keyof typeof g.mix)[]) near(f.mix[k], g.mix[k]);

    const anim = back.animations.find((a) => a.name === 'move')!;
    expect(anim.constraintTracks).toHaveLength(7);
    expect(anim.constraintTracks?.[0].flags?.[1]).toEqual({ t: 1, bend: -1, compress: true, stretch: true });
    anim.loop = r.animations[0].loop; // Spine files carry no loop flag
    const sa = new Skeleton(r), sb = new Skeleton(back);
    const pa = new Poser(sa, r), pb = new Poser(sb, back);
    for (const t of [0, 0.2, 0.5, 0.83, 1]) {
      pa.poseAt(r.animations[0], t);
      pb.poseAt(anim, t);
      r.bones.forEach((b, i) => {
        for (let k = 0; k < 6; k++) expect(Math.abs(sa.world[i][k] - sb.world[i][k]), `${b.name} t=${t} m[${k}]`).toBeLessThan(1e-2);
      });
    }
  });
});

describe('slot animation export', () => {
  const near = (a: number, b: number, tol = 1e-3) => expect(Math.abs(a - b)).toBeLessThan(tol);
  const SETUP = ['body', 'mouth_a', 'mouth_b', 'glow'];

  function slotRig(): RigData {
    const layer = (name: string, image: string, x: number, y: number, w: number, h: number) => ({ name, image, x, y, width: w, height: h, bones: ['a'], meshSpacing: 10 });
    return {
      version: 1, name: 'switch', width: W, height: H,
      bones: [
        { name: 'root', parent: null, x: 100, y: 200, rotation: 0, scaleX: 1, scaleY: 1, length: 0 },
        { name: 'a', parent: 'root', x: 10, y: -20, rotation: 0, scaleX: 1, scaleY: 1, length: 40 },
      ],
      layers: [
        { ...layer('body', 'body.png', 80, 160, 40, 40), color: [0.2, 0.4, 0.6, 1], blend: 'multiply' },
        { ...layer('mouth_a', 'hat.png', 90, 120, 20, 10), blend: 'screen' },
        { ...layer('mouth_b', 'hat.png', 90, 120, 20, 10), visible: false },
        { ...layer('glow', 'body.png', 80, 160, 40, 40), blend: 'additive' },
      ],
      animations: [{
        name: 'talk', duration: 2, loop: true,
        tracks: [{ bone: 'a', prop: 'rotation', keys: [{ t: 0, v: 0 }, { t: 2, v: 20 }] }],
        layerTracks: [
          { layer: 'mouth_a', visible: [{ t: 0.5, v: false }, { t: 1.5, v: true }] },
          { layer: 'mouth_b', visible: [{ t: 0.5, v: true }, { t: 1.5, v: false }] },
          {
            layer: 'glow',
            color: [
              { t: 0, v: [1, 1, 1, 1], curve: [0.25, 0.1, 0.75, 0.9] },
              { t: 1, v: [0.2, 0.4, 0.6, 0.2], curve: 'stepped' },
              { t: 1.5, v: [0.8, 0.8, 0.8, 1] },
              { t: 2, v: [1, 1, 1, 1] },
            ],
          },
        ],
        drawOrder: [
          { t: 1, order: ['glow', 'body', 'mouth_b', 'mouth_a'] },
          { t: 1.25, order: ['mouth_a', 'body', 'mouth_b', 'glow'] },
          { t: 1.75, order: SETUP },
        ],
      }],
    };
  }

  let dir: string;
  beforeAll(() => {
    dir = join(tmp, 'slotrig');
    mkdirSync(dir, { recursive: true });
    makePng(join(dir, 'body.png'), 40, 40, 1);
    makePng(join(dir, 'hat.png'), 20, 10, 3);
    writeFileSync(join(dir, 'rig.json'), JSON.stringify(slotRig()));
  });

  for (const bake of [true, false]) {
    describe(bake ? 'baked' : 'unbaked', () => {
      let out: string;
      let json: J;
      beforeAll(() => {
        out = join(tmp, `slot_out_${bake}`);
        exportSpineProject(join(dir, 'rig.json'), out, { bake });
        json = read(out, 'switch.json');
      });

      it('writes slot colour, no setup attachment for a hidden layer, and every attachment in the base skin', () => {
        expect(json.slots).toEqual([
          { name: 'body', bone: 'a', color: '336699ff', blend: 'multiply', attachment: 'body' },
          { name: 'mouth_a', bone: 'a', blend: 'screen', attachment: 'mouth_a' },
          { name: 'mouth_b', bone: 'a' },
          { name: 'glow', bone: 'a', blend: 'additive', attachment: 'glow' },
        ]);
        const base = json.skins.find((s: J) => s.name === 'base');
        expect(Object.keys(base.attachments)).toEqual(SETUP);
        expect(base.attachments.mouth_b.mouth_b.type).toBe('mesh');
      });

      it('writes attachment timelines (null when hidden) and rgba timelines with the split bezier form', () => {
        const slots = json.animations.talk.slots;
        expect(slots.mouth_a.attachment).toEqual([{ time: 0.5, name: null }, { time: 1.5, name: 'mouth_a' }]);
        expect(slots.mouth_b.attachment).toEqual([{ time: 0.5, name: 'mouth_b' }, { time: 1.5, name: null }]);
        expect(slots.body).toBeUndefined();
        const k = slots.glow.rgba;
        expect(k.map((x: J) => x.time)).toEqual([0, 1, 1.5, 2]);
        expect(k.map((x: J) => x.color)).toEqual(['ffffffff', '33669933', 'ccccccff', 'ffffffff']);
        // red 1 -> 0.2 and alpha 1 -> 0.2 over t 0..1: control values 1 + 0.1 * (-0.8) and 1 + 0.9 * (-0.8)
        const want = [0.25, 0.92, 0.75, 0.28];
        ['curve', 'c2', 'c3', 'c4'].forEach((f, i) => near(k[0][f], want[i]));
        ['c13', 'c14', 'c15', 'c16'].forEach((f, i) => near(k[0][f], want[i]));
        near(k[0].c6, 1 + 0.1 * (0.4 - 1));
        expect(k[1].curve).toBe('stepped');
        expect(k[2].curve).toBeUndefined();
      });

      it('writes draw order offsets that resolve back to the L2D order', () => {
        const d = json.animations.talk.drawOrder;
        expect(d.map((k: J) => k.time)).toEqual([1, 1.25, 1.75]);
        // [mouth_a, body, mouth_b, glow]: only mouth_a moves, one position back
        expect(d[1].offsets).toEqual([{ slot: 'mouth_a', offset: -1 }]);
        expect(d[2].offsets).toBeUndefined();
        const names: string[] = json.slots.map((s: J) => s.name);
        const resolved = (key: J): string[] => {
          const order = new Array<string | undefined>(names.length).fill(undefined);
          const moved = new Set<string>();
          for (const o of key.offsets ?? []) { order[names.indexOf(o.slot) + o.offset] = o.slot; moved.add(o.slot); }
          let next = 0;
          for (const n of names) { if (moved.has(n)) continue; while (order[next] !== undefined) next++; order[next] = n; }
          return order as string[];
        };
        expect(resolved(d[0])).toEqual(['glow', 'body', 'mouth_b', 'mouth_a']);
        expect(resolved(d[1])).toEqual(['mouth_a', 'body', 'mouth_b', 'glow']);
        expect(resolved(d[2])).toEqual(SETUP);
      });

      it('survives a round trip: names, times, values within 1e-3', () => {
        const imp = join(tmp, `slot_rt_${bake}`);
        importSpineProject(join(out, 'switch.json'), imp);
        const back = JSON.parse(readFileSync(join(imp, 'rig.json'), 'utf8')) as RigData;
        const orig = slotRig();
        expect(back.layers.map((l) => l.name)).toEqual(SETUP);
        expect(back.layers.map((l) => l.visible)).toEqual([undefined, undefined, false, undefined]);
        orig.layers.forEach((l, i) => {
          expect(back.layers[i].blend).toBe(l.blend);
          const c = back.layers[i].color;
          if (l.color) { expect(c).toBeDefined(); l.color.forEach((v, j) => near(c![j], v)); } else expect(c).toBeUndefined();
        });
        const a = back.animations[0], o = orig.animations[0];
        near(a.duration, o.duration);
        expect(a.layerTracks!.map((t) => t.layer).sort()).toEqual(o.layerTracks!.map((t) => t.layer).sort());
        for (const want of o.layerTracks!) {
          const got = a.layerTracks!.find((t) => t.layer === want.layer)!;
          expect(got.visible?.length).toBe(want.visible?.length);
          want.visible?.forEach((k, i) => { near(got.visible![i].t, k.t); expect(got.visible![i].v).toBe(k.v); });
          expect(got.color?.length).toBe(want.color?.length);
          want.color?.forEach((k, i) => {
            const g = got.color![i];
            near(g.t, k.t);
            k.v.forEach((v, j) => near(g.v[j], v));
            if (Array.isArray(k.curve)) { expect(Array.isArray(g.curve)).toBe(true); k.curve.forEach((v, j) => near((g.curve as number[])[j], v)); } else expect(g.curve ?? 'linear').toBe(k.curve ?? 'linear');
          });
        }
        expect(a.drawOrder!.map((k) => k.t)).toEqual(o.drawOrder!.map((k) => k.t));
        a.drawOrder!.forEach((k, i) => expect(k.order).toEqual(o.drawOrder![i].order));
      });
    });
  }
});

describe('Spine export and round-trip of events', () => {
  for (const bake of [true, false]) {
    it(`exports and round-trips event definitions and animation event keys (bake=${bake})`, () => {
      const dir = join(tmp, `ev_src_${bake}`);
      mkdirSync(dir, { recursive: true });
      makePng(join(dir, 'body.png'), 32, 32, 1);
      const rig: RigData = {
        version: 1,
        name: 'evrig',
        width: 64,
        height: 64,
        bones: [{ name: 'root', parent: null, x: 32, y: 64, rotation: 0, scaleX: 1, scaleY: 1, length: 0 }],
        layers: [{ name: 'body', image: 'body.png', x: 16, y: 16, width: 32, height: 32, bones: ['root'] }],
        events: [
          { name: 'step', int: 1, float: 0.5, string: 'left', audio: 'sfx/step.wav', volume: 0.8, balance: -0.2 },
          { name: 'cue' },
        ],
        animations: [{
          name: 'walk',
          duration: 1,
          loop: true,
          tracks: [],
          events: [
            { t: 0, event: 'cue' },
            { t: 0.5, event: 'step', string: 'right', volume: 0.4, balance: 0.5 },
            { t: 0.5, event: 'cue', int: 7 },
          ],
        }],
      };
      const rigPath = join(dir, 'rig.json');
      writeFileSync(rigPath, JSON.stringify(rig));
      const out = join(tmp, `ev_out_${bake}`);
      exportSpineProject(rigPath, out, { bake });
      const exported = JSON.parse(readFileSync(join(out, 'evrig.json'), 'utf8')) as J;
      expect(exported.events).toEqual({
        step: { int: 1, float: 0.5, string: 'left', audio: 'sfx/step.wav', volume: 0.8, balance: -0.2 },
        cue: {},
      });
      expect(exported.animations.walk.events).toEqual([
        { time: 0, name: 'cue' },
        { time: 0.5, name: 'step', string: 'right', volume: 0.4, balance: 0.5 },
        { time: 0.5, name: 'cue', int: 7 },
      ]);

      const imp = join(tmp, `ev_imp_${bake}`);
      importSpineProject(join(out, 'evrig.json'), imp);
      const back = JSON.parse(readFileSync(join(imp, 'rig.json'), 'utf8')) as RigData;
      expect(back.events).toEqual(rig.events);
      expect(back.animations[0].events).toEqual(rig.animations[0].events);
    });
  }
});

describe('Spine export and round-trip of clipping attachments', () => {
  it('exports contiguous non-inverted clips and round-trips them, while warning on inverted clips', () => {
    const dir = join(tmp, 'clip_src');
    mkdirSync(dir, { recursive: true });
    makePng(join(dir, 'a.png'), 24, 24, 1);
    makePng(join(dir, 'b.png'), 24, 24, 2);
    makePng(join(dir, 'c.png'), 24, 24, 3);
    const rig: RigData = {
      version: 1, name: 'cliprig', width: 64, height: 64,
      bones: [
        { name: 'root', parent: null, x: 32, y: 64, rotation: 0, scaleX: 1, scaleY: 1, length: 0 },
        { name: 'head', parent: 'root', x: 0, y: -20, rotation: 0, scaleX: 1, scaleY: 1, length: 10 },
      ],
      layers: [
        { name: 'a', image: 'a.png', x: 10, y: 10, width: 24, height: 24, bones: ['root'] },
        { name: 'b', image: 'b.png', x: 10, y: 10, width: 24, height: 24, bones: ['head'] },
        { name: 'c', image: 'c.png', x: 10, y: 10, width: 24, height: 24, bones: ['root'] },
      ],
      clips: [
        {
          name: 'mask_ab',
          points: [{ bone: 'root', x: -10, y: -40 }, { bone: 'root', x: 10, y: -40 }, { bone: 'root', x: 0, y: -10 }],
          layers: ['a', 'b'],
        },
        {
          name: 'mask_inv',
          points: [{ bone: 'root', x: 0, y: -30 }, { bone: 'root', x: 5, y: -30 }, { bone: 'root', x: 0, y: -20 }],
          layers: ['c'],
          invert: true,
        },
      ],
      animations: [{ name: 'idle', duration: 1, loop: true, tracks: [] }],
    };
    const rigPath = join(dir, 'rig.json');
    writeFileSync(rigPath, JSON.stringify(rig));
    const out = join(tmp, 'clip_out');
    const exp = exportSpineProject(rigPath, out);
    expect(exp.warnings.some((w) => /mask_inv.*inverted/.test(w))).toBe(true);
    expect(exp.warnings.some((w) => /mask_ab/.test(w))).toBe(false);

    const imp = join(tmp, 'clip_imp');
    importSpineProject(join(out, 'cliprig.json'), imp);
    const back = JSON.parse(readFileSync(join(imp, 'rig.json'), 'utf8')) as RigData;
    expect(back.clips).toEqual([rig.clips![0]]);
  });

  it('warns and drops a clip whose layers are not contiguous in draw order', () => {
    const dir = join(tmp, 'clip_noncontig_src');
    mkdirSync(dir, { recursive: true });
    makePng(join(dir, 'a.png'), 24, 24, 1);
    makePng(join(dir, 'b.png'), 24, 24, 2);
    makePng(join(dir, 'c.png'), 24, 24, 3);
    const rig: RigData = {
      version: 1, name: 'nc', width: 64, height: 64,
      bones: [{ name: 'root', parent: null, x: 32, y: 64, rotation: 0, scaleX: 1, scaleY: 1, length: 0 }],
      layers: [
        { name: 'a', image: 'a.png', x: 10, y: 10, width: 24, height: 24, bones: ['root'] },
        { name: 'b', image: 'b.png', x: 10, y: 10, width: 24, height: 24, bones: ['root'] },
        { name: 'c', image: 'c.png', x: 10, y: 10, width: 24, height: 24, bones: ['root'] },
      ],
      clips: [{
        name: 'split',
        points: [{ bone: 'root', x: 0, y: -30 }, { bone: 'root', x: 10, y: -30 }, { bone: 'root', x: 0, y: -10 }],
        layers: ['a', 'c'],
      }],
      animations: [{ name: 'idle', duration: 1, loop: true, tracks: [] }],
    };
    const rigPath = join(dir, 'rig.json');
    writeFileSync(rigPath, JSON.stringify(rig));
    const exp = exportSpineProject(rigPath, join(tmp, 'clip_noncontig_out'));
    expect(exp.warnings.some((w) => /split.*not contiguous/.test(w))).toBe(true);
  });

  it('writes draw-order offsets against the slot list that includes the clip slot', () => {
    const dir = join(tmp, 'clip_order_src');
    mkdirSync(dir, { recursive: true });
    for (const [i, n] of ['a', 'b', 'c', 'd'].entries()) makePng(join(dir, `${n}.png`), 24, 24, i + 1);
    const layer = (name: string) => ({ name, image: `${name}.png`, x: 10, y: 10, width: 24, height: 24, bones: ['root'] });
    const rig: RigData = {
      version: 1, name: 'cliporder', width: 64, height: 64,
      bones: [{ name: 'root', parent: null, x: 32, y: 64, rotation: 0, scaleX: 1, scaleY: 1, length: 0 }],
      layers: [layer('a'), layer('b'), layer('c'), layer('d')],
      clips: [{
        name: 'mask',
        points: [{ bone: 'root', x: 0, y: -30 }, { bone: 'root', x: 10, y: -30 }, { bone: 'root', x: 0, y: -10 }],
        layers: ['b', 'c'],
      }],
      animations: [{
        name: 'swap', duration: 2, loop: true, tracks: [],
        drawOrder: [
          { t: 0.5, order: ['a', 'd', 'b', 'c'] }, // the clipped run moves as a block
          { t: 1, order: ['b', 'a', 'c', 'd'] }, // the clipped run is pulled apart
          { t: 1.5, order: ['a', 'b', 'c', 'd'] },
        ],
      }],
    };
    const rigPath = join(dir, 'rig.json');
    writeFileSync(rigPath, JSON.stringify(rig));
    const out = join(tmp, 'clip_order_out');
    const exp = exportSpineProject(rigPath, out);
    const json = JSON.parse(readFileSync(join(out, 'cliporder.json'), 'utf8'));
    const names: string[] = json.slots.map((sl: { name: string }) => sl.name);
    expect(names).toEqual(['a', 'mask', 'b', 'c', 'd']);
    // Spine's rule: listed slots go to setup index + offset, the others fill the gaps in setup order.
    const resolve = (key: { offsets?: { slot: string; offset: number }[] }): string[] => {
      const order = new Array<string | undefined>(names.length).fill(undefined);
      const moved = new Set<string>();
      for (const o of key.offsets ?? []) {
        const at = names.indexOf(o.slot) + o.offset;
        expect(order[at]).toBeUndefined();
        order[at] = o.slot;
        moved.add(o.slot);
      }
      const rest = names.filter((n) => !moved.has(n));
      return order.map((n) => n ?? (rest.shift() as string));
    };
    const keys = json.animations.swap.drawOrder;
    expect(resolve(keys[0])).toEqual(['a', 'd', 'mask', 'b', 'c']);
    expect(resolve(keys[1])).toEqual(['mask', 'b', 'a', 'c', 'd']);
    expect(resolve(keys[2])).toEqual(names);
    const broken = exp.warnings.filter((w) => /clip "mask"/.test(w));
    expect(broken.length).toBe(1);
    expect(broken[0]).toMatch(/at 1s/);
  });
});

describe('exportSpineProject (expressions and masks)', () => {
  it('bakes explicit expression layers and parameters, and warns in --no-bake mode', () => {
    const dir = join(tmp, 'expr_src');
    mkdirSync(dir, { recursive: true });
    makePng(join(dir, 'a.png'), 24, 24, 1);
    const exprRig: RigData = {
      version: 1, name: 'exprrig', width: 64, height: 64,
      bones: [
        { name: 'root', parent: null, x: 32, y: 64, rotation: 0, scaleX: 1, scaleY: 1, length: 0 },
        { name: 'head', parent: 'root', x: 0, y: -30, rotation: 0, scaleX: 1, scaleY: 1, length: 20 },
      ],
      layers: [{ name: 'a', image: 'a.png', x: 20, y: 20, width: 24, height: 24, bones: ['head'] }],
      animations: [
        { name: 'idle', duration: 1, loop: false, tracks: [{ bone: 'head', prop: 'rotation', keys: [{ t: 0, v: 0 }, { t: 1, v: 10 }] }] },
        { name: 'nod', duration: 1, loop: true, mask: { bones: ['head'] }, tracks: [{ bone: 'head', prop: 'rotation', keys: [{ t: 0, v: 20 }, { t: 1, v: 20 }] }] },
        { name: 'tilt', duration: 1, loop: false, tracks: [{ bone: 'head', prop: 'rotation', keys: [{ t: 0, v: -10 }, { t: 1, v: 10 }] }] },
      ],
      parameters: [{ name: 'head_tilt', min: -1, max: 1, default: 0, animation: 'tilt' }],
    };
    const exprRigPath = join(dir, 'rig.json');
    writeFileSync(exprRigPath, JSON.stringify(exprRig));

    // Baked export with --layer nod:0.5 (+10 deg) and --param head_tilt=1 (+10 deg) -> at t=0, head rotation is +20 deg (-20 in Spine).
    const bakedOut = join(tmp, 'expr_baked');
    exportSpineProject(exprRigPath, bakedOut, {
      bake: true,
      fps: 10,
      expression: {
        layers: [{ animation: exprRig.animations[1], weight: 0.5 }],
        params: { head_tilt: 1 },
      },
    });
    const bakedJson = read(bakedOut, 'exprrig.json');
    const headRot = bakedJson.animations.idle.bones.head.rotate;
    expect(headRot[0].value).toBeCloseTo(-20, 1);
    expect(headRot[headRot.length - 1].value).toBeCloseTo(-30, 1);

    // Unbaked export warns about masks, parameters, and ignored expression options.
    const unbakedOut = join(tmp, 'expr_unbaked');
    const unbaked = exportSpineProject(exprRigPath, unbakedOut, {
      bake: false,
      expression: {
        layers: [{ animation: exprRig.animations[1], weight: 0.5 }],
        params: { head_tilt: 1 },
      },
    });
    expect(unbaked.warnings.some((w) => /Masks and parameters/i.test(w))).toBe(true);
    expect(unbaked.warnings.some((w) => /Expression layer and parameter options/i.test(w))).toBe(true);
  });
});

describe('Brief 26 Item 6: --no-bake honesty and baked parameter defaults', () => {
  it('does not bake drawOrder in --no-bake mode even with expression layers/params and warns once', () => {
    const dir = join(tmp, 'nobake_draworder_src');
    mkdirSync(dir, { recursive: true });
    makePng(join(dir, 'a.png'), 24, 24, 1);
    makePng(join(dir, 'b.png'), 24, 24, 2);
    const r: RigData = {
      version: 1, name: 'nobake_do', width: 64, height: 64,
      bones: [
        { name: 'root', parent: null, x: 32, y: 64, rotation: 0, scaleX: 1, scaleY: 1, length: 0 },
        { name: 'head', parent: 'root', x: 0, y: -30, rotation: 0, scaleX: 1, scaleY: 1, length: 20 },
      ],
      layers: [
        { name: 'a', image: 'a.png', x: 20, y: 20, width: 24, height: 24, bones: ['head'] },
        { name: 'b', image: 'b.png', x: 20, y: 20, width: 24, height: 24, bones: ['head'] },
      ],
      animations: [
        { name: 'idle', duration: 1, loop: false, tracks: [] },
        {
          name: 'swap_expr', duration: 1, loop: true, tracks: [],
          drawOrder: [{ t: 0, order: ['b', 'a'] }],
        },
        {
          name: 'param_swap', duration: 1, loop: false, tracks: [],
          drawOrder: [{ t: 1, order: ['b', 'a'] }],
        },
      ],
      parameters: [{ name: 'flip_order', min: 0, max: 1, default: 0, animation: 'param_swap' }],
    };
    const p = join(dir, 'rig.json');
    writeFileSync(p, JSON.stringify(r));

    const out = join(tmp, 'nobake_draworder_out');
    const report = exportSpineProject(p, out, {
      bake: false,
      expression: {
        layers: [{ animation: r.animations[1], weight: 1 }],
        params: { flip_order: 1 },
      },
    });
    const exported = read(out, 'nobake_do.json');
    // Unbaked idle has no authored drawOrder, so expression drawOrder must NOT be baked in.
    expect(exported.animations.idle.drawOrder).toBeUndefined();
    const exprWarnings = report.warnings.filter((w) => /Expression layer and parameter options are ignored/i.test(w));
    expect(exprWarnings).toHaveLength(1);
  });

  it('applies parameter defaults consistently across bones, slot timelines, deform timelines, and drawOrder in baked mode without explicit --layer/--param', () => {
    const dir = join(tmp, 'param_defaults_src');
    mkdirSync(dir, { recursive: true });
    makePng(join(dir, 'a.png'), 24, 24, 1);
    makePng(join(dir, 'b.png'), 24, 24, 2);
    const quadMesh: MeshData = {
      vertices: [20, 20, 44, 20, 44, 44, 20, 44],
      uvs: [0, 0, 1, 0, 1, 1, 0, 1],
      triangles: [0, 1, 2, 0, 2, 3],
      weights: [[1, 1], [1, 1], [1, 1], [1, 1]],
    };
    const r: RigData = {
      version: 1, name: 'paramdef', width: 64, height: 64,
      bones: [
        { name: 'root', parent: null, x: 32, y: 64, rotation: 0, scaleX: 1, scaleY: 1, length: 0 },
        { name: 'head', parent: 'root', x: 0, y: -30, rotation: 0, scaleX: 1, scaleY: 1, length: 20 },
      ],
      layers: [
        { name: 'a', image: 'a.png', x: 20, y: 20, width: 24, height: 24, bones: ['head'], mesh: quadMesh },
        { name: 'b', image: 'b.png', x: 20, y: 20, width: 24, height: 24, bones: ['head'] },
      ],
      animations: [
        { name: 'idle', duration: 1, loop: false, tracks: [] },
        {
          name: 'mood', duration: 1, loop: false,
          tracks: [{ bone: 'head', prop: 'rotation', keys: [{ t: 0, v: 0 }, { t: 1, v: 25 }] }],
          layerTracks: [
            { layer: 'b', visible: [{ t: 0, v: true }, { t: 1, v: false }] },
            { layer: 'a', color: [{ t: 0, v: [1, 1, 1, 1] }, { t: 1, v: [1, 0, 0, 1] }] },
          ],
          deforms: [{
            layer: 'a',
            keys: [
              { t: 0, offsets: [0, 0, 0, 0, 0, 0, 0, 0] },
              { t: 1, offsets: [4, -2, 0, 0, 0, 0, 0, 0] },
            ],
          }],
          drawOrder: [{ t: 1, order: ['b', 'a'] }],
        },
      ],
      // Default = 1 activates the t=1 end of "mood" even when no --param or --layer is passed.
      parameters: [{ name: 'mood_p', min: 0, max: 1, default: 1, animation: 'mood' }],
    };
    const p = join(dir, 'rig.json');
    writeFileSync(p, JSON.stringify(r));

    const out = join(tmp, 'param_defaults_out');
    exportSpineProject(p, out, { bake: true, fps: 10 });
    const exported = read(out, 'paramdef.json');
    const idle = exported.animations.idle;

    // Bones reflect default +25 deg (-25 in Spine).
    expect(idle.bones.head.rotate[0].value).toBeCloseTo(-25, 1);
    // Deform timelines reflect default deform offsets on layer "a" (matching Poser/ExpressionStack).
    expect(idle.deform.base.a.a).toBeDefined();
    expect(idle.deform.base.a.a[0].vertices.some((v: number) => Math.abs(v) > 1)).toBe(true);
    // At-rest parameters leave slot visibility/color and drawOrder untouched per ExpressionStack.
    expect(idle.slots).toBeUndefined();
    expect(idle.drawOrder).toBeUndefined();

    // Moving the parameter away from its default via options.expression activates slot visibility/color and drawOrder too.
    const movedOut = join(tmp, 'param_moved_out');
    exportSpineProject(p, movedOut, { bake: true, fps: 10, expression: { params: { mood_p: 0.5 } } });
    const movedIdle = read(movedOut, 'paramdef.json').animations.idle;
    expect(movedIdle.bones.head.rotate[0].value).toBeCloseTo(-12.5, 1);
    expect(movedIdle.slots.a.rgba[0].color).toBe('ff8080ff');
    expect(movedIdle.deform.base.a.a).toBeDefined();
  });
});

describe('baked export keeps authored deform keys', () => {
  it("writes an animation's own deform keys unchanged when no parameter or layer deforms the layer", () => {
    const dir = join(tmp, 'deform_keep_src');
    mkdirSync(dir, { recursive: true });
    makePng(join(dir, 'body.png'), 40, 40, 1);
    makePng(join(dir, 'head.png'), 30, 30, 2);
    makePng(join(dir, 'hat.png'), 20, 10, 3);
    makePng(join(dir, 'head2.png'), 30, 30, 4);
    const r = makeRig();
    // A parameter whose clip turns a bone but deforms nothing: the rig takes the expression path,
    // and before the fix every deform was then sampled at every frame.
    r.animations.push({ name: 'nod_clip', duration: 1, loop: false,
      tracks: [{ bone: 'c', prop: 'rotation', keys: [{ t: 0, v: 0 }, { t: 1, v: 10 }] }] });
    r.parameters = [{ name: 'nod', min: 0, max: 1, default: 0, animation: 'nod_clip' }];
    const p = join(dir, 'rig.json');
    writeFileSync(p, JSON.stringify(r));
    const out = join(tmp, 'deform_keep_out');
    exportSpineProject(p, out, { bake: true, fps: 30 });
    const move = read(out, 'tiny.json').animations.move;
    const keys = move.deform[Object.keys(move.deform)[0]].body.body;
    expect(keys).toHaveLength(2); // the two authored keys, not duration x fps samples
    expect(keys[1].time).toBe(1);
  });
});
