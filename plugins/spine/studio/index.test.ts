import { describe, expect, it } from 'vitest';
import { modSlotOf, type ModStatus } from './index';

const status: ModStatus = { mod: true, layers: { face: { slot: 'head_slot', attachment: 'face', skin: 'default' } } };

describe('modSlotOf', () => {
  it('reads the slot from the manifest, or from a `<slot>~<name>` layer name', () => {
    expect(modSlotOf(status, 'face')).toBe('head_slot');
    expect(modSlotOf(status, 'mouth~smile')).toBe('mouth');
    expect(modSlotOf(status, 'hat')).toBeUndefined();
  });
  it('is undefined outside mod projects', () => {
    expect(modSlotOf(null, 'mouth~smile')).toBeUndefined();
    expect(modSlotOf({ mod: false }, 'mouth~smile')).toBeUndefined();
  });
});
