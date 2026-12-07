// Nipple sculpting: finding the areola in a layer image and rebuilding the mesh and weights there.
// The art here is drawn by the test (flat discs) and the rig is Akane's clothed sample: the plan
// only cares about mesh geometry, so any opaque meshed layer will do.

import { describe, expect, it } from 'vitest';
import type { MeshData, RigData } from '@lithe/core/types';
import { AKANE, testHost } from '../../../test/host';
import { borderVertices, findSpots, pixelToRig, planNipples, skinLike, touchingVertices, type Image } from './nipples';

const host = testHost('adult-scenes');
const center: [number, number] = [480, 520];

/** A flat skin image with an areola disc and a darker nipple disc on it. */
function skinImage(size: number, cx: number, cy: number, areolaR: number, nippleR: number): Image {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) for (let x = 0; x < size; x++) {
    const d = Math.hypot(x + 0.5 - cx, y + 0.5 - cy);
    const c = d <= nippleR ? [212, 128, 120] : d <= areolaR ? [226, 160, 145] : [236, 196, 176];
    data.set([...c, 255], (y * size + x) * 4);
  }
  return { width: size, height: size, data };
}

describe('findSpots', () => {
  it('finds the areola and its nipple core on skin', () => {
    const spots = findSpots(skinImage(96, 40, 52, 16, 5));
    expect(spots.length).toBe(1);
    const s = spots[0];
    expect(Math.hypot(s.ax - 40, s.ay - 52)).toBeLessThan(1.5);
    expect(Math.hypot(s.cx - 40, s.cy - 52)).toBeLessThan(1.5);
    expect(s.ra).toBeGreaterThan(12);
    expect(s.ra).toBeLessThan(20);
    expect(s.nippleR).toBeGreaterThan(2);
    expect(s.nippleR).toBeLessThan(9);
    expect(skinLike(s.surround)).toBeGreaterThan(0.5);
  });

  it('finds nothing on plain skin', () => {
    expect(findSpots(skinImage(64, 0, 0, 0, 0))).toEqual([]);
  });
});

describe('skinLike', () => {
  it('takes light and dark skin and refuses hair, cloth and dark ink', () => {
    expect(skinLike([240, 205, 185])).toBe(1);
    expect(skinLike([150, 105, 80])).toBeGreaterThan(0);
    expect(skinLike([60, 40, 35])).toBe(0);
    expect(skinLike([90, 140, 230])).toBe(0);
    expect(skinLike([250, 60, 160])).toBe(0);
  });
});

describe('pixelToRig', () => {
  const layer = { name: 'l', image: 'l.png', x: 100, y: 200, width: 50, height: 40, bone: 'root' } as never;
  it('maps through the layer rectangle without a mesh', () => {
    expect(pixelToRig(layer, { width: 100, height: 80 }, 49.5, 39.5)).toEqual([125, 220]);
  });
  it('maps through the mesh UVs, so a stretched texture lands where it is drawn', () => {
    const mesh: MeshData = { vertices: [0, 0, 200, 0, 200, 100, 0, 100], uvs: [0, 0, 1, 0, 1, 1, 0, 1], triangles: [0, 1, 2, 0, 2, 3] } as MeshData;
    const [x, y] = pixelToRig({ ...(layer as object), mesh } as never, { width: 100, height: 80 }, 49.5, 39.5);
    expect(x).toBeCloseTo(100);
    expect(y).toBeCloseTo(50);
  });
});

describe('planNipples', () => {
  const meshOf = (rig: RigData, name: string) => rig.layers.find((l) => l.name === name)!.mesh!;

  it('rings the nipple with vertices and gives everything near it one blend', () => {
    const plan = planNipples(host, AKANE, [{ layer: 'topwear', center, nippleRadius: 5 }]);
    const n = plan.nipples[0];
    expect(n.status).toBe('rigged');
    expect(n.ringVertices).toBeGreaterThanOrEqual(6);
    expect(n.areolaVertices).toBeGreaterThanOrEqual(6);
    expect(plan.ops.map((o) => o.op)).toEqual(['add-vertices', 'set-weights']);

    const after = host.applyOps(AKANE, plan.ops, { dryRun: true }).rig;
    const before = meshOf(host.readRig(AKANE), 'topwear');
    const mesh = meshOf(after, 'topwear');
    expect(mesh.vertices.length / 2).toBe(before.vertices.length / 2 + n.ringVertices + n.areolaVertices + n.splitVertices);

    // Every vertex of a triangle over the nipple carries the same weights.
    const touching = new Set(touchingVertices(mesh, center[0], center[1], 5));
    expect(touching.size).toBeGreaterThan(6);
    const key = (v: number) => {
      const w = mesh.weights![v]; const m = new Map<number, number>();
      for (let i = 0; i < w.length; i += 2) if (w[i + 1] > 1e-6) m.set(w[i], +w[i + 1].toFixed(3));
      return JSON.stringify([...m].sort((a, b) => a[0] - b[0]));
    };
    expect(new Set([...touching].map(key)).size).toBe(1);
    // and none of them is on the outline.
    const border = borderVertices(mesh);
    for (const v of touching) expect(border.has(v)).toBe(false);
  });

  it('leaves a nipple whose triangles reach the outline as it is, and says why', () => {
    const plan = planNipples(host, AKANE, [{ layer: 'topwear', center: [562.8, 689], nippleRadius: 5 }]);
    expect(plan.nipples[0].status).toBe('left');
    expect(plan.ops).toEqual([]);
    expect(plan.notes.join(' ')).toMatch(/left as it is/);
  });

  it('adds a short spring bone per nipple when asked', () => {
    const plan = planNipples(host, AKANE, [
      { layer: 'topwear', center, nippleRadius: 5 },
      { layer: 'topwear', center: [560, 520], nippleRadius: 5 },
    ], { secondary: true });
    expect(plan.nipples.map((n) => n.bone).sort()).toEqual(['nipple_l', 'nipple_r']);
    const after = host.applyOps(AKANE, plan.ops, { dryRun: true }).rig;
    for (const name of ['nipple_l', 'nipple_r']) {
      const bone = after.bones.find((b) => b.name === name)!;
      expect(bone.length).toBeGreaterThan(0);
      const phys = after.physics!.find((p) => p.bone === name)!;
      expect(phys).toMatchObject({ rotate: 0, translate: 1 });
      expect(phys.limitTranslate).toBeGreaterThan(0);
    }
    expect(after.layers.find((l) => l.name === 'topwear')!.bones).toEqual(expect.arrayContaining(['nipple_l', 'nipple_r']));
  });

  it('bakes an automatic mesh first, and drops the bake when the nipple is left', () => {
    const plan = planNipples(host, AKANE, [{ layer: 'face', center: [512.5, 147.5], nippleRadius: 5 }]);
    expect(plan.nipples[0].status).toBe('rigged');
    expect(plan.ops[0]).toEqual({ op: 'bake-mesh', layer: 'face' });
    expect(() => host.applyOps(AKANE, plan.ops, { dryRun: true })).not.toThrow();
    const left = planNipples(host, AKANE, [
      { layer: 'face', center: [512.5, 147.5], nippleRadius: 5 },
      { layer: 'topwear', center: [562.8, 689], nippleRadius: 5 },
    ]);
    expect(left.nipples.map((n) => n.status)).toEqual(['rigged', 'left']);
    expect(left.ops.filter((o) => o.op === 'bake-mesh')).toEqual([{ op: 'bake-mesh', layer: 'face' }]);
  });

  it('refuses a point off the layer', () => {
    expect(() => planNipples(host, AKANE, [{ layer: 'topwear', center: [5, 5], nippleRadius: 5 }])).toThrow(/outside the mesh/);
    expect(() => planNipples(host, AKANE, [])).toThrow(/no nipples/);
  });
});

describe('adult_scenes nipples actions', () => {
  it('plans through the MCP tool from explicit targets', async () => {
    const { activate } = await import('./index');
    const plugin = activate(host);
    const kit = {
      safePath: (_: unknown, p: unknown) => String(p), asString: (v: unknown) => v as string | undefined,
      asNumber: (v: unknown) => v as number | undefined, asBoolean: (v: unknown) => v as boolean | undefined,
      jsonResult: (v: unknown) => v,
    };
    const tool = (plugin.mcpTools as unknown as (k: typeof kit) => { handler: (a: object, c: object) => unknown }[])(kit)[0];
    const result = tool.handler({ action: 'nipples_plan', rigPath: AKANE, targets: [{ layer: 'topwear', center, nippleRadius: 5 }] }, {}) as { ok: boolean; ops: unknown[]; nipples: { status: string }[] };
    expect(result.ok).toBe(true);
    expect(result.nipples[0].status).toBe('rigged');
    expect(result.ops.length).toBe(2);
    expect(() => tool.handler({ action: 'nipples_plan', rigPath: AKANE }, {})).toThrow(/give "at"/);
  });
});
