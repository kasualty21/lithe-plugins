import type { BoneData, RigData } from '@lithe/core/types';
import { nameProblem, validateRig } from '@lithe/core/validate';

type JsonObject = Record<string, unknown>;

export interface SpineSetupOptions {
  name: string;
  /** L2D canvas in pixels. Required when the Spine export has empty bounds. */
  canvas?: { width: number; height: number };
}

function object(value: unknown, path: string): JsonObject {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${path}: expected an object`);
  }
  return value as JsonObject;
}

function number(value: unknown, path: string): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new Error(`${path}: expected a finite number`);
  }
  return value;
}

function name(value: unknown, path: string): string {
  const problem = nameProblem(value);
  if (problem) throw new Error(`${path}: ${problem}`);
  return value as string;
}

function empty(value: unknown): boolean {
  return value === undefined || (Array.isArray(value) ? value.length === 0
    : value !== null && typeof value === 'object' && Object.keys(value).length === 0);
}

function hasOnlyEmptyDefaultSkin(value: unknown): boolean {
  if (!Array.isArray(value) || value.length !== 1) return false;
  const skin = object(value[0], 'skins[0]');
  return skin.name === 'default' && Object.keys(skin).every(key => key === 'name' ||
    (key === 'attachments' && empty(skin[key])));
}

const flip = (value: number) => value === 0 ? 0 : -value;

export function requireSpine42(version: unknown): asserts version is string {
  if (typeof version !== 'string' || !/^4\.2\.\d+$/.test(version)) {
    throw new Error(`Expected an exact Spine 4.2.x version, got ${String(version)}`);
  }
}

function validateSetup(rig: RigData): void {
  name(rig.name, 'rig.name');
  for (const field of ['width', 'height'] as const) {
    if (number(rig[field], `rig.${field}`) <= 0) {
      throw new Error(`rig.${field}: canvas must be positive; supply an explicit canvas for empty Spine bounds`);
    }
  }

  const errors = validateRig(rig).filter(issue => issue.level === 'error');
  if (errors.length) throw new Error(errors.map(issue => `${issue.path}: ${issue.message}`).join('\n'));
  if (rig.bones[0].parent !== null || rig.bones.slice(1).some(bone => bone.parent === null)) {
    throw new Error('Spine setup requires exactly one root bone, listed first');
  }
}

/** Map a Spine 4.2 setup with one normally inherited bone hierarchy into an L2D rig. */
export function importSpineSetup(data: unknown, options: SpineSetupOptions): RigData {
  const document = object(data, 'Spine JSON');
  const header = object(document.skeleton, 'skeleton');
  requireSpine42(header.spine);
  const unsupported = Object.keys(document).filter(key => key !== 'skeleton' && key !== 'bones' &&
    !empty(document[key]) && !(key === 'skins' && hasOnlyEmptyDefaultSkin(document[key])));
  if (unsupported.length) throw new Error(`Unsupported Spine setup sections: ${unsupported.join(', ')}`);
  if (!Array.isArray(document.bones)) throw new Error('bones: expected an array');

  const bones = document.bones.map((value, index): BoneData => {
    const path = `bones[${index}]`;
    const bone = object(value, path);
    const field = (key: string, fallback: number) => number(bone[key] === undefined ? fallback : bone[key], `${path}.${key}`);
    if ((bone.inherit !== undefined && bone.inherit !== 'normal') ||
        (bone.transform !== undefined && bone.transform !== 'normal') ||
        (bone.skin !== undefined && bone.skin !== false) || field('shearX', 0) !== 0 || field('shearY', 0) !== 0) {
      throw new Error(`${path}: shear, non-normal inheritance and skin-required bones are unsupported`);
    }
    return {
      name: name(bone.name, `${path}.name`),
      parent: bone.parent === undefined ? null : name(bone.parent, `${path}.parent`),
      x: field('x', 0), y: flip(field('y', 0)), rotation: flip(field('rotation', 0)),
      scaleX: field('scaleX', 1), scaleY: field('scaleY', 1), length: field('length', 0),
    };
  });

  const rig: RigData = {
    version: 1, name: options.name,
    width: number(options.canvas?.width ?? header.width ?? 0, 'canvas.width'),
    height: number(options.canvas?.height ?? header.height ?? 0, 'canvas.height'),
    bones, layers: [], animations: [],
  };
  validateSetup(rig);
  return rig;
}

/** Produce Spine 4.2 JSON for the setup-bone subset. Visual and animation data need their own mapping. */
export function exportSpineSetup(data: unknown, version: string): JsonObject {
  requireSpine42(version);
  const document = object(data, 'L2D rig');
  for (const key of ['bones', 'layers', 'animations']) {
    if (!Array.isArray(document[key])) throw new Error(`rig.${key}: expected an array`);
  }
  const supported = new Set(['version', 'name', 'width', 'height', 'bones']);
  const unsupported = Object.keys(document).filter(key => !supported.has(key) && !empty(document[key]));
  if (unsupported.length) throw new Error(`Unsupported L2D setup sections: ${unsupported.join(', ')}`);
  const rig = data as RigData;
  rig.bones.forEach((bone, index) => {
    const path = `rig.bones[${index}]`;
    object(bone, path);
    name(bone.name, `${path}.name`);
    if (bone.parent !== null) name(bone.parent, `${path}.parent`);
  });
  validateSetup(rig);
  return {
    skeleton: { spine: version, width: rig.width, height: rig.height },
    bones: rig.bones.map(bone => ({
      name: bone.name,
      ...(bone.parent === null ? {} : { parent: bone.parent }),
      x: bone.x, y: flip(bone.y), rotation: flip(bone.rotation),
      scaleX: bone.scaleX, scaleY: bone.scaleY, length: bone.length,
    })),
  };
}
