import { describe, expect, it } from 'vitest';
import { bezierToAbsolute, boundaryLoops, orderHull, reduceKeys, roundWeights, unwrapAngles } from './spine-export-math';

describe('spine-export-math', () => {
  it('orders the hull first and reports extra loops', () => {
    // square 0-1-2-3 with centre 4
    const tris = [0, 1, 4, 1, 2, 4, 2, 3, 4, 3, 0, 4];
    const h = orderHull(5, tris);
    expect(h.hull).toBe(4);
    expect(h.order[4]).toBe(4);
    expect(h.loops).toBe(1);
    // two separate triangles -> two loops
    expect(boundaryLoops(6, [0, 1, 2, 3, 4, 5])).toHaveLength(2);
  });

  it('unwraps angles and reduces collinear keys', () => {
    const u = unwrapAngles([170, -170, -150]);
    expect(u).toEqual([170, 190, 210]);
    expect(reduceKeys([0, 1, 2, 3], [[0], [1], [2], [5]], 1e-3)).toEqual([0, 2, 3]);
  });

  it('keeps weights summing to one and converts beziers to absolute units', () => {
    expect(roundWeights([1 / 3, 1 / 3, 1 / 3]).reduce((s, w) => s + w, 0)).toBeCloseTo(1, 10);
    expect(bezierToAbsolute([0.25, 0.1, 0.75, 0.9], 2, 10, 4, -10)).toEqual([2.5, 8, 3.5, -8]);
  });
});
