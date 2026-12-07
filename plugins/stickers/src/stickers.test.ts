// Stickers: the pixel helpers, capturing into a library, and placing on a copy of Akane (baked into
// her topwear, and as a layer that follows it). The sticker art is drawn by the test.

import { cpSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadReviewStore } from '@lithe/cli/reviewStore';
import { AKANE, testHost } from '../../../test/host';
import { blank, decodePng, edgeColor, encodePng, featherEdge, keyBackdrop, matchTone, transform, type Img } from './image';
import { listStickers, readSticker, stickerPath } from './library';
import { Poser } from '@lithe/core/poser';
import { Skeleton, skinMesh } from '@lithe/core/skeleton';
import { blendAt, captureSticker, layersAt, placeStickers, previewPlacement, setupPointOf } from './stickers';
import { identityWarp, warpPixels, warpPoint, type Warp } from './warp';
import { corners, moveNode, nodes, resetShape, rotateBy, scaleBy, toRig, type Draft } from '../studio/draft';

const host = testHost('stickers');

/** A white picture with a red disc (and a white highlight inside it) on skin-coloured ground. */
function picture(): Img {
  const img = blank(80, 60);
  for (let y = 0; y < 60; y++) for (let x = 0; x < 80; x++) {
    const d = Math.hypot(x + 0.5 - 40, y + 0.5 - 30);
    const c = Math.hypot(x + 0.5 - 37, y + 0.5 - 27) < 3 ? [255, 255, 255] : d < 10 ? [200, 90, 90] : d < 20 ? [230, 190, 170] : [255, 255, 255];
    img.data.set([...c, 255], (y * 80 + x) * 4);
  }
  return img;
}

const alphaAt = (img: Img, x: number, y: number) => img.data[(y * img.width + x) * 4 + 3];

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'stickers-'));
  cpSync(dirname(AKANE), dir, { recursive: true });
  return join(dir, 'rig.json');
}

describe('pixels', () => {
  it('keys a backdrop that touches the border and keeps a highlight inside the subject', () => {
    const img = picture();
    keyBackdrop(img, [255, 255, 255]);
    expect(alphaAt(img, 2, 2)).toBe(0);
    expect(alphaAt(img, 40, 30)).toBe(255);
    expect(alphaAt(img, 37, 27)).toBe(255);
  });

  it('feathers the edge and records the colour just inside it', () => {
    const img = picture();
    keyBackdrop(img, [255, 255, 255]);
    featherEdge(img, 4);
    expect(alphaAt(img, 40, 11)).toBeLessThan(200);
    expect(alphaAt(img, 40, 30)).toBe(255);
    const edge = edgeColor(img)!;
    expect(Math.abs(edge[0] - 230)).toBeLessThan(15);
  });

  it('turns and scales about the anchor', () => {
    const img = blank(20, 10);
    img.data.set([255, 0, 0, 255], (5 * 20 + 15) * 4);
    const out = transform(img, [10, 5], { scale: 2, rotate: 90 });
    expect(out.img.width).toBe(20);
    expect(out.img.height).toBe(40);
    // The red pixel was 5.5 px right of the anchor: after 90° clockwise and x2 it is 11 px below it.
    let found = -1;
    for (let p = 0; p < out.img.width * out.img.height; p++) if (out.img.data[4 * p] > 200 && out.img.data[4 * p + 3] > 100) { found = p; break; }
    const fx = found % out.img.width, fy = Math.floor(found / out.img.width);
    expect(Math.abs(fx + 0.5 - out.anchor[0])).toBeLessThan(2);
    expect(Math.abs(fy + 0.5 - out.anchor[1] - 11)).toBeLessThan(2);
  });

  it('shifts colours toward the destination surface', () => {
    const img = picture();
    keyBackdrop(img, [255, 255, 255]);
    matchTone(img, [230, 190, 170], [160, 110, 90], 1);
    const o = (30 * 80 + 22) * 4;
    expect(img.data[o]).toBeLessThan(180);
  });
});

describe('library and capture', () => {
  it('captures an ellipse from a PNG, keyed, with anchor, edge colour and ring', () => {
    const lib = mkdtempSync(join(tmpdir(), 'sticker-lib-'));
    const src = join(lib, '..', `src-${Date.now()}.png`);
    writeFileSync(src, encodePng(picture()));
    const s = captureSticker(host, lib, { from: src, id: 'marks/dot', ellipse: [40, 30, 19, 19], key: 'white', ring: { nippleRadius: 9, areola: { rx: 19, ry: 19 } }, tags: ['test'] });
    expect(s.id).toBe('marks/dot');
    expect(s.meta.anchor![0]).toBeCloseTo(s.width / 2, 0);
    expect(s.meta.edge).toBeDefined();
    expect(listStickers(lib).map((x) => x.id)).toEqual(['marks/dot']);
    expect(listStickers(lib, { tags: ['nope'] })).toEqual([]);
    expect(readSticker(lib, 'marks/dot').img.width).toBe(s.width);
    expect(() => stickerPath(lib, '../escape')).toThrow();
    expect(() => captureSticker(host, lib, { from: src, id: 'marks/dot', ellipse: [40, 30, 19, 19] })).toThrow(/exists/);
    // A cut already masked in the PNG records the skin colour it is given, not its own rim.
    const tight = captureSticker(host, lib, { from: src, id: 'marks/tight', key: 'white', edge: [230, 190, 170] });
    expect(tight.meta.edge).toEqual([230, 190, 170]);
  });

  it('captures from a rig layer texture', () => {
    const lib = mkdtempSync(join(tmpdir(), 'sticker-lib-'));
    const s = captureSticker(host, lib, { from: AKANE, id: 'akane/chest', layer: 'topwear', ellipse: [512, 520, 20, 14] });
    expect(s.width).toBeGreaterThan(30);
    expect(s.meta.source).toContain('topwear');
  });
});

describe('place', () => {
  const lib = mkdtempSync(join(tmpdir(), 'sticker-lib-'));
  const src = join(lib, '..', `place-src-${Date.now()}.png`);
  writeFileSync(src, encodePng(picture()));
  captureSticker(host, lib, { from: src, id: 'marks/dot', ellipse: [40, 30, 19, 19], key: 'white', ring: { nippleRadius: 9 } });

  it('bakes into a texture, with ring targets', () => {
    const rig = project();
    const before = readFileSync(join(dirname(rig), host.readRig(rig).layers.find((l) => l.name === 'topwear')!.image));
    const [r] = placeStickers(host, rig, lib, [{ sticker: 'marks/dot', layer: 'topwear', at: [512, 520], scale: 0.8 }]);
    expect(r.applied).toBe(true);
    expect(r.changedPixels).toBeGreaterThan(300);
    expect(r.rings).toEqual([{ layer: 'topwear', center: [512, 520], nippleRadius: 7.2 }]);
    expect(existsSync(join(dirname(rig), r.file))).toBe(true);
    expect(readFileSync(join(dirname(rig), host.readRig(rig).layers.find((l) => l.name === 'topwear')!.image)).equals(before)).toBe(false);
  });

  it('queues a matched pair as one paint batch from one source', () => {
    const rig = project();
    const [r] = placeStickers(host, rig, lib, [
      { sticker: 'marks/dot', layer: 'topwear', at: [470, 520] },
      { sticker: 'marks/dot', layer: 'topwear', at: [560, 520], flip: true },
    ], { propose: true });
    expect(r.applied).toBe(false);
    const batch = loadReviewStore(rig).batches.find((b) => b.id === r.batch!.id)!;
    expect(batch.paintOps).toHaveLength(2);
    expect(batch.paintSourcePath).toBe(r.file);
    expect(batch.paintSourceRect).toEqual(r.rect);
  });

  it('warns when the sticker falls outside the layer', () => {
    const rig = project();
    const [r] = placeStickers(host, rig, lib, [{ sticker: 'marks/dot', layer: 'nose', at: [512, 191] }], { dryRun: true });
    expect(r.warnings.join(' ')).toMatch(/outside nose's texture/);
  });

  it('adds a layer above its host, weighted like the host where it lands', () => {
    const rig = project();
    const [r] = placeStickers(host, rig, lib, [{ sticker: 'marks/dot', layer: 'topwear', at: [512, 520] }], { mode: 'layer', blend: 'multiply' });
    expect(r.applied).toBe(true);
    const after = host.readRig(rig);
    const names = after.layers.map((l) => l.name);
    expect(names.indexOf('sticker_dot')).toBe(names.indexOf('topwear') + 1);
    const layer = after.layers.find((l) => l.name === 'sticker_dot')!;
    expect(layer.blend).toBe('multiply');
    const top = after.layers.find((l) => l.name === 'topwear')!;
    const blend = blendAt(after, top.mesh!, 512, 520);
    const v = layer.mesh!.weights[0];
    const named = Object.fromEntries(Array.from({ length: v.length / 2 }, (_, k) => [after.bones[v[2 * k]].name, v[2 * k + 1]]));
    for (const [bone, w] of Object.entries(blend)) expect(Math.abs((named[bone] ?? 0) - w)).toBeLessThan(0.25);
  });

  it('proposes a sticker layer that Studio can approve (the batch bakes its mesh)', () => {
    const rig = project();
    const [r] = placeStickers(host, rig, lib, [{ sticker: 'marks/dot', layer: 'topwear', at: [512, 520] }], { mode: 'layer', propose: true });
    const batch = loadReviewStore(rig).batches.find((b) => b.id === r.batch!.id)!;
    expect(batch.ops.map((o) => o.op)).toEqual(['add-layer', 'bake-mesh', 'set-weights']);
    expect(decodePng(readFileSync(join(dirname(rig), r.file))).width).toBeGreaterThan(10);
  });

  it('carries a note made mid-clip back to setup pose', () => {
    const rig = host.readRig(AKANE);
    const top = rig.layers.find((l) => l.name === 'topwear')!;
    const clip = rig.animations.find((a) => a.name === 'action')!;
    const skeleton = new Skeleton(rig);
    new Poser(skeleton, rig).poseAt(clip, 1.2);
    skeleton.updateWorldTransforms();
    const posed = new Float32Array(top.mesh!.vertices.length);
    skinMesh(top.mesh!, skeleton, posed);
    // A vertex well inside the mesh: where it is drawn at 1.2 s maps back to where it is at setup.
    const i = top.mesh!.vertices.findIndex((v, k) => k % 2 === 0 && Math.abs(v - 512) < 40 && Math.abs(top.mesh!.vertices[k + 1] - 520) < 40) / 2;
    const setup: [number, number] = [top.mesh!.vertices[2 * i], top.mesh!.vertices[2 * i + 1]];
    const shown: [number, number] = [posed[2 * i], posed[2 * i + 1]];
    expect(Math.hypot(shown[0] - setup[0], shown[1] - setup[1])).toBeGreaterThan(1);
    const back = setupPointOf(host, AKANE, 'topwear', shown, 'action', 1.2);
    expect(Math.hypot(back[0] - setup[0], back[1] - setup[1])).toBeLessThan(0.5);
    expect(setupPointOf(host, AKANE, 'topwear', shown)).toEqual(shown);
  });
});

describe('reshape', () => {
  const lib = mkdtempSync(join(tmpdir(), 'sticker-lib-'));
  const src = join(lib, '..', `warp-src-${Date.now()}.png`);
  writeFileSync(src, encodePng(picture()));
  const dot = captureSticker(host, lib, { from: src, id: 'marks/dot', ellipse: [40, 30, 19, 19], key: 'white', ring: { nippleRadius: 9 } });

  it('leaves a sticker as it is with an even grid', () => {
    const img = picture();
    const r = warpPixels(img, [40, 30], identityWarp(80, 60), blank);
    expect([r.img.width, r.img.height, ...r.anchor]).toEqual([80, 60, 40, 30]);
    let worst = 0;
    for (let i = 0; i < img.data.length; i++) worst = Math.max(worst, Math.abs(img.data[i] - r.img.data[i]));
    expect(worst).toBeLessThanOrEqual(1);
  });

  it('stretches with a moved side and carries the anchor', () => {
    const w = identityWarp(80, 60);
    for (const i of [2, 5, 8]) w.points[i] = [120, w.points[i][1]]; // right column out by 40
    const r = warpPixels(picture(), [40, 30], w, blank);
    expect(r.img.width).toBe(120);
    expect(warpPoint(w, 80, 60, [40, 30])).toEqual([40, 30]); // the middle column did not move
    expect(warpPoint(w, 80, 60, [60, 30])[0]).toBeCloseTo(80, 5); // halfway to the right edge
    expect(r.img.data[(30 * 120 + 100) * 4 + 3]).toBe(255); // the stretched right half is painted
  });

  const draft = (): Draft => ({ width: 80, height: 60, anchor: [40, 30], at: [500, 400], scale: 1.5, rotate: 30, flip: true });

  it('moves one grid point and keeps the rest of the sticker where it was on screen', () => {
    const d0 = { ...draft(), warp: identityWarp(80, 60) };
    const before = nodes(d0);
    const d1 = moveNode(d0, 4, [before[4][0] + 12, before[4][1] - 7]); // the middle point: the anchor's own cells
    const after = nodes(d1);
    expect(after[4][0]).toBeCloseTo(before[4][0] + 12, 6);
    expect(after[4][1]).toBeCloseTo(before[4][1] - 7, 6);
    for (const i of [0, 1, 2, 3, 5, 6, 7, 8]) { expect(after[i][0]).toBeCloseTo(before[i][0], 6); expect(after[i][1]).toBeCloseTo(before[i][1], 6); }
    expect(d1.at).not.toEqual(d0.at); // the bent anchor moved with the middle point
    expect(nodes(resetShape(d1)).length).toBe(9);
  });

  it('scales and turns about the anchor', () => {
    const d = draft();
    expect(scaleBy(d, [510, 400], [520, 400]).scale).toBeCloseTo(3, 6);
    expect(rotateBy(d, [510, 400], [500, 410]).rotate).toBeCloseTo(120, 6);
    expect(rotateBy(d, [510, 400], [503, 410], true).rotate % 15).toBe(0);
  });

  it('previews where the merge lands, mirrored, turned and bent', () => {
    const rig = project();
    const w: Warp = identityWarp(dot.width, dot.height);
    w.points[8] = [w.points[8][0] + 10, w.points[8][1] + 6];
    const d: Draft = { width: dot.width, height: dot.height, anchor: dot.meta.anchor!, at: [512, 520], scale: 1.3, rotate: 25, flip: true, warp: w };
    const r = previewPlacement(host, rig, lib, { sticker: 'marks/dot', layer: 'topwear', at: d.at, scale: d.scale, rotate: d.rotate, flip: d.flip, warp: w, tone: 0 }, 'layer');
    // The canvas maps the bent picture with toRig; the server's rect is that picture's box turned.
    const xs = w.points.map((p) => p[0]), ys = w.points.map((p) => p[1]);
    const [x0, y0, x1, y1] = [Math.floor(Math.min(...xs)), Math.floor(Math.min(...ys)), Math.ceil(Math.max(...xs)), Math.ceil(Math.max(...ys))];
    const pts = [[x0, y0], [x1, y0], [x1, y1], [x0, y1]].map((p) => toRig(d)(p as [number, number]));
    const box = [Math.min(...pts.map((p) => p[0])), Math.min(...pts.map((p) => p[1])), Math.max(...pts.map((p) => p[0])), Math.max(...pts.map((p) => p[1]))];
    for (const [a, b] of [[box[0], r.rect[0]], [box[1], r.rect[1]], [box[2], r.rect[0] + r.rect[2]], [box[3], r.rect[1] + r.rect[3]]]) {
      expect(Math.abs(a - b)).toBeLessThanOrEqual(1.5);
    }
    expect(nodes(d)).toHaveLength(9);
    expect(corners(d)).toHaveLength(4);
    expect(toRig(d)(warpPoint(w, d.width, d.height, d.anchor))).toEqual(d.at);
  });

  it('bakes a bent sticker and scales its ring by the bend', () => {
    const rig = project();
    const w = identityWarp(dot.width, dot.height);
    w.points = w.points.map(([x, y]) => [dot.meta.anchor![0] + (x - dot.meta.anchor![0]) * 2, y]); // twice as wide
    const [r] = placeStickers(host, rig, lib, [{ sticker: 'marks/dot', layer: 'topwear', at: [512, 520], warp: w }], { dryRun: true });
    expect(r.rect[2]).toBeGreaterThan(dot.width * 1.9);
    expect(r.rings[0].nippleRadius).toBeCloseTo(9 * Math.SQRT2, 1);
  });

  it('finds the layer under a point', () => {
    const rig = project();
    expect(layersAt(rig, host.readRig(rig), [512, 520])[0]).toBeTruthy();
    expect(layersAt(rig, host.readRig(rig), [-50, -50])).toEqual([]);
  });
});
