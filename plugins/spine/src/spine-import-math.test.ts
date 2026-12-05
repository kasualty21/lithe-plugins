import { describe, expect, it } from 'vitest';
import {
  convertCurve, decodeVertices, extractRegion, l2dWeights, mergeColourChannels, parseChannelCurve, parseColour, parseCurve, resolveDrawOrder,
} from './spine-import-math';

describe('spine-import-math', () => {
  it('parses curve encodings', () => {
    expect(parseCurve({})).toBe('linear');
    expect(parseCurve({ curve: 'stepped' })).toBe('stepped');
    expect(parseCurve({ curve: [1, 2, 3, 4] })).toEqual([1, 2, 3, 4]);
    expect(parseCurve({ curve: 0.1, c2: 0.2, c3: 0.3, c4: 0.4 })).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(parseCurve({ curve: 0.1 })).toEqual([0.1, 0, 1, 1]);
    expect(parseCurve({ curve: 0.1, c5: 1, c6: 2, c7: 3, c8: 4 }, 1)).toEqual([1, 2, 3, 4]);
    // 4.x JSON: a two-value key's array holds x's curve, then y's.
    expect(parseCurve({ curve: [1, 2, 3, 4, 5, 6, 7, 8] }, 0)).toEqual([1, 2, 3, 4]);
    expect(parseCurve({ curve: [1, 2, 3, 4, 5, 6, 7, 8] }, 1)).toEqual([5, 6, 7, 8]);
    expect(parseCurve({ curve: [1, 2, 3, 4] }, 1)).toEqual([1, 2, 3, 4]);
  });

  it('handles a degenerate segment safely', () => {
    expect(convertCurve([0.5, 3, 0.6, 3], 0, 3, 1, 3)).toEqual([0.5, 0, 0.6, 1]);
    expect(convertCurve([0.5, 3, 0.6, 3], 1, 3, 1, 4)).toBe('linear');
  });

  it('detects weighted vs unweighted vertices and rejects malformed data', () => {
    expect(decodeVertices([1, 2, 3, 4], 4, 7, 'm')[1][0]).toEqual({ bone: 7, x: 3, y: 4, weight: 1 });
    expect(() => decodeVertices([1, 0, 0, 0, 1, 5], 4, 0, 'm')).toThrow();
    expect(l2dWeights([{ bone: 1, x: 0, y: 0, weight: 0 }])).toEqual([1, 1]);
  });

  it('un-premultiplies straight alpha when asked', () => {
    const page = { width: 1, height: 1, data: new Uint8Array([64, 32, 0, 128]) };
    const out = extractRegion(page, { name: 'p', bounds: [0, 0, 1, 1], offsets: [0, 0, 1, 1], rotation: 0 }, true);
    expect([...out.data]).toEqual([128, 64, 0, 128]);
  });

  it('rejects a region outside its page', () => {
    const page = { width: 2, height: 2, data: new Uint8Array(16) };
    expect(() => extractRegion(page, { name: 'p', bounds: [1, 0, 2, 1], offsets: [0, 0, 2, 1], rotation: 0 }, false)).toThrow(/outside/);
  });

  it('parses colours from hex strings and numbers', () => {
    expect(parseColour('ff8000', false)).toEqual([1, 128 / 255, 0, 1].map((v) => Math.round(v * 1e6) / 1e6));
    expect(parseColour('#00000080', true)![3]).toBeCloseTo(128 / 255, 6);
    expect(parseColour(0xff0000ff, true)).toEqual([1, 0, 0, 1]);
    expect(parseColour(0x0000ff, false)).toEqual([0, 0, 1, 1]);
    expect(parseColour('nope', true)).toBeNull();
    expect(parseColour(undefined, true)).toBeNull();
  });

  it('reads the curve of one channel of a multi-channel key', () => {
    const key = { curve: 0.1, c2: 0.2, c3: 0.3, c4: 0.4, c5: 1, c6: 2, c7: 3, c8: 4 };
    expect(parseChannelCurve(key, 0)).toEqual([0.1, 0.2, 0.3, 0.4]);
    expect(parseChannelCurve(key, 1)).toEqual([1, 2, 3, 4]);
    expect(parseChannelCurve(key, 2)).toEqual([0.1, 0.2, 0.3, 0.4]); // missing: channel 0's
    expect(parseChannelCurve({ curve: 'stepped' }, 3)).toBe('stepped');
    expect(parseChannelCurve({ curve: [1, 2, 3, 4, 5, 6, 7, 8] }, 1)).toEqual([5, 6, 7, 8]);
    expect(parseChannelCurve({}, 0)).toBe('linear');
  });

  it('resolves draw order offsets: listed slots move, the rest fill in setup order', () => {
    expect(resolveDrawOrder(4, [])).toEqual([0, 1, 2, 3]);
    expect(resolveDrawOrder(4, [{ slot: 0, offset: 2 }])).toEqual([1, 2, 0, 3]);
    expect(resolveDrawOrder(4, [{ slot: 3, offset: -3 }, { slot: 1, offset: 2 }])).toEqual([3, 0, 2, 1]);
    expect(resolveDrawOrder(3, [{ slot: 0, offset: 3 }])).toBeNull();
    expect(resolveDrawOrder(3, [{ slot: 0, offset: 1 }, { slot: 1, offset: 0 }])).toBeNull();
  });

  it('merges colour channels, keeping one shared curve and sampling when they differ', () => {
    const bez = (v0: number, v1: number): [number, number, number, number] => [0.25, v0 + 0.1 * (v1 - v0), 0.75, v0 + 0.9 * (v1 - v0)];
    const ch = (v0: number, v1: number) => [{ t: 0, v: v0, curve: bez(v0, v1) }, { t: 1, v: v1, curve: 'linear' as const }];
    const same = mergeColourChannels([ch(1, 0), ch(0.5, 1), undefined, undefined], [0, 0, 0.3, 0.7]);
    expect(same.approximated).toBe(false);
    expect(same.keys).toHaveLength(2);
    expect(same.keys[0].curve).toEqual([expect.closeTo(0.25, 9), expect.closeTo(0.1, 9), expect.closeTo(0.75, 9), expect.closeTo(0.9, 9)]);
    expect(same.keys[1].v).toEqual([0, 1, 0.3, 0.7]);
    const diff = mergeColourChannels([ch(1, 0), [{ t: 0, v: 0, curve: 'linear' }, { t: 1, v: 1, curve: 'linear' }]], [0, 0, 0, 1]);
    expect(diff.approximated).toBe(true);
    expect(diff.keys).toHaveLength(7);
    expect(diff.keys[3].v[1]).toBeCloseTo(0.5, 9);
  });
});
