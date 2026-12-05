import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { binaryDocumentToJson, convertSpineJsonText, convertSpinePaths, resolveTarget, spineJsonVersion } from './spine-convert';
import type { SpineDocument } from './spine-40-binary';

// A 4.1 file laid out the way Spine writes it, with the traps a careless rewrite would fall into:
// a bone *named* "transform", a top-level "transform" constraint section, animation "transform"
// timelines, a string containing `"transform":`, escaped quotes, and CRLF line ends.
const V41 = [
  '{',
  '"skeleton": { "hash": "abc", "spine": "4.1.24", "x": -10, "y": 0, "width": 20, "height": 30, "images": "./img\\\\\\"q/" },',
  '"bones": [',
  '\t{ "name": "root" },',
  '\t{ "name": "transform", "parent": "root", "transform": "noScale", "length": 5 },',
  '\t{ "name": "b\\"2", "parent": "transform", "rotation": 3, "transform": "onlyTranslation" }',
  '],',
  '"slots": [ { "name": "s", "bone": "root", "attachment": "\\"transform\\": x" } ],',
  '"transform": [ { "name": "t", "order": 1, "bones": [ "b\\"2" ], "target": "transform", "mixRotate": 0.5 } ],',
  '"skins": [ { "name": "default", "attachments": {} } ],',
  '"animations": { "a": { "transform": { "t": [ { "mixRotate": 1 } ] }, "bones": { "transform": { "rotate": [ { "value": 3 } ] } } } }',
  '}',
].join('\r\n');

const V42 = V41.replace('"4.1.24"', '"4.2.43"')
  .replace('"transform", "parent": "root", "transform": "noScale"', '"transform", "parent": "root", "inherit": "noScale"')
  .replace('"rotation": 3, "transform": "onlyTranslation"', '"rotation": 3, "inherit": "onlyTranslation"');

describe('convertSpineJsonText', () => {
  it('upgrades 4.1 to 4.2 by renaming only bone inheritance keys and the version, byte for byte', () => {
    const r = convertSpineJsonText(V41, '4.2');
    expect(r).toMatchObject({ from: '4.1.24', to: '4.2.43', changed: true, bones: 2 });
    expect(r.text).toBe(V42);
    expect(JSON.parse(r.text).bones[1]).toEqual({ name: 'transform', parent: 'root', inherit: 'noScale', length: 5 });
  });

  it('downgrades 4.2 back to the same 4.1 bytes, and leaves files already at the target alone', () => {
    expect(convertSpineJsonText(V42, '4.1.24').text).toBe(V41);
    expect(convertSpineJsonText(V42, '4.2.43')).toMatchObject({ changed: false, text: V42 });
    expect(convertSpineJsonText(V42, '4.2.50')).toMatchObject({ changed: true, to: '4.2.50', bones: 0 });
    expect(convertSpineJsonText('﻿' + V41).text).toBe('﻿' + V42);
  });

  it('drops the 4.2 reference scale going to 4.1, wherever it sits in the header', () => {
    for (const [header, want] of [
      ['{ "referenceScale": 100, "spine": "4.2.43" }', { spine: '4.1.24' }],
      ['{ "spine": "4.2.43", "referenceScale": 100, "x": 1 }', { spine: '4.1.24', x: 1 }],
      ['{ "spine": "4.2.43", "referenceScale": 100 }', { spine: '4.1.24' }],
    ] as const) {
      const text = `{ "skeleton": ${header}, "bones": [ { "name": "root" } ] }`;
      expect(JSON.parse(convertSpineJsonText(text, '4.1').text).skeleton).toEqual(want);
    }
  });

  it('refuses 4.2-only content going to 4.1, and versions it cannot convert', () => {
    const physics = JSON.stringify({ skeleton: { spine: '4.2.43' }, bones: [{ name: 'root' }], physics: [{ name: 'p', bone: 'root' }] });
    expect(() => convertSpineJsonText(physics, '4.1')).toThrow(/physics constraint/);
    const keyed = JSON.stringify({ skeleton: { spine: '4.2.43' }, bones: [{ name: 'root' }], animations: { a: { bones: { root: { inherit: [{ inherit: 'noScale' }] } } } } });
    expect(() => convertSpineJsonText(keyed, '4.1')).toThrow(/keyed inheritance on bone "root"/);
    expect(() => convertSpineJsonText(V41.replace('4.1.24', '4.0.64'))).toThrow(/Spine 4\.0\.64 JSON cannot be converted/);
    expect(() => convertSpineJsonText('{ "bones": [] }')).toThrow(/no "skeleton.spine"/);
    expect(() => resolveTarget('3.8')).toThrow(/writes 4\.1 or 4\.2/);
    expect(resolveTarget('4.1')).toEqual({ minor: '4.1', version: '4.1.24' });
    expect(spineJsonVersion(V41)).toBe('4.1.24');
  });
});

describe('binaryDocumentToJson', () => {
  it('lays a 4.1 binary document out as 4.2 JSON', () => {
    const doc = {
      skeleton: { hash: 'h', spine: '4.1.20', x: 0, y: 0, width: 1, height: 1 },
      bones: [
        { name: 'root', length: 0, transform: 'normal', skin: false, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shearX: 0, shearY: 0 },
        { name: 'b', parent: 'root', length: 0, transform: 'noScale', skin: false, x: 0, y: 0, rotation: 0, scaleX: 1, scaleY: 1, shearX: 0, shearY: 0 },
      ],
      slots: [], skins: [],
      animations: { a: { draworder: [{ time: 1 }], deform: { default: { s: { m: [{ time: 0 }] } } }, attachments: { default: { s: { m: { deform: [{ time: 0 }], sequence: [{ time: 0 }] } } } } } },
    } as unknown as SpineDocument;
    const json = binaryDocumentToJson(doc, '4.2') as Record<string, any>;
    expect(json.skeleton.spine).toBe('4.2.43');
    expect(json.bones.map((b: Record<string, unknown>) => [b.inherit, b.transform])).toEqual([[undefined, undefined], ['noScale', undefined]]);
    expect(json.animations.a).toEqual({ drawOrder: [{ time: 1 }], attachments: { default: { s: { m: { deform: [{ time: 0 }], sequence: [{ time: 0 }] } } } } });
    expect(doc.bones[1].transform).toBe('noScale'); // input untouched
    const keyed = binaryDocumentToJson({ ...doc, animations: { a: {
      bones: { b: { translate: [{ time: 0, x: 1, y: 2, curve: 0.1 as never, c2: 1, c3: 0.2, c4: 2, c5: 0.3, c6: 3, c7: 0.4, c8: 4 }, { time: 1, curve: 'stepped' }] } },
      path: { p: { position: [{ time: 0, position: 0.5 }], spacing: [{ time: 0, spacing: 3 }], mix: [{ time: 0, mixRotate: 1, mixX: 1 }] } },
    } } } as unknown as SpineDocument) as Record<string, any>;
    expect(keyed.animations.a.bones.b.translate).toEqual([{ time: 0, x: 1, y: 2, curve: [0.1, 1, 0.2, 2, 0.3, 3, 0.4, 4] }, { time: 1, curve: 'stepped' }]);
    expect(keyed.animations.a.path.p).toEqual({ position: [{ time: 0, value: 0.5 }], spacing: [{ time: 0, value: 3 }], mix: [{ time: 0, mixRotate: 1, mixX: 1 }] });
    expect((binaryDocumentToJson(doc, '4.1') as Record<string, any>).bones[1].transform).toBe('noScale');
  });
});

describe('convertSpinePaths', () => {
  let dir: string;
  const list = (d: string): string[] => {
    const out: string[] = [];
    (function walk(p: string) { for (const n of readdirSync(p)) { const q = join(p, n); if (statSync(q).isDirectory()) walk(q); else out.push(relative(d, q).replace(/\\/g, '/')); } })(d);
    return out.sort();
  };

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'spine-convert-'));
    const mods = join(dir, 'mods');
    mkdirSync(join(mods, 'a', 'deep'), { recursive: true });
    writeFileSync(join(mods, 'a', 'one.json'), V41);
    writeFileSync(join(mods, 'a', 'one.atlas'), 'one.png\nsize: 1, 1\n');
    writeFileSync(join(mods, 'a', 'one.png'), 'png');
    writeFileSync(join(mods, 'a', 'deep', 'done.json'), V42);
    writeFileSync(join(mods, 'a', 'settings.json'), '{ "volume": 3 }');
    writeFileSync(join(mods, 'a', 'bin.skel'), new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 7, 52, 46, 50, 46, 52, 51]));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  it('mirrors a folder to --out, converting skeletons and copying everything else', () => {
    const out = join(dir, 'out');
    const r = convertSpinePaths([join(dir, 'mods')], { out });
    expect(r).toMatchObject({ to: '4.2.43', converted: 1, unchanged: 1, failed: 1, copied: 3 });
    expect(r.files.find((f) => f.status === 'failed')!.reason).toMatch(/binary Spine 4\.2\.43 cannot be read/);
    expect(readFileSync(join(out, 'a', 'one.json'), 'utf8')).toBe(V42);
    expect(readFileSync(join(out, 'a', 'deep', 'done.json'), 'utf8')).toBe(V42);
    expect(list(out)).toEqual(['a/deep/done.json', 'a/one.atlas', 'a/one.json', 'a/one.png', 'a/settings.json']);
    expect(() => convertSpinePaths([join(dir, 'mods')], { out: join(dir, 'mods', 'x') })).toThrow(/inside/);
    expect(() => convertSpinePaths([join(dir, 'mods')], {})).toThrow(/--out <folder> or --in-place/);
  });

  it('copies a single file with its atlas and pages', () => {
    const out = join(dir, 'single');
    const r = convertSpinePaths([join(dir, 'mods', 'a', 'one.json')], { out, to: '4.2' });
    expect(r).toMatchObject({ converted: 1, copied: 2 });
    expect(list(out)).toEqual(['one.atlas', 'one.json', 'one.png']);
  });

  it('rewrites in place with a backup of only the files it changes, and is idempotent', () => {
    const mods = join(dir, 'mods');
    const r = convertSpinePaths([mods], { inPlace: true });
    expect(r).toMatchObject({ converted: 1, unchanged: 1, skipped: 1 });
    expect(readFileSync(join(mods, 'a', 'one.json'), 'utf8')).toBe(V42);
    expect(r.backup).toMatch(/mods_backup_\d{8}_\d{6}$/);
    expect(list(r.backup!)).toEqual(['a/one.json']);
    expect(readFileSync(join(r.backup!, 'a', 'one.json'), 'utf8')).toBe(V41);
    const again = convertSpinePaths([mods], { inPlace: true });
    expect(again).toMatchObject({ converted: 0, unchanged: 2 });
    expect(again.backup).toBeUndefined();
    const back = convertSpinePaths([join(mods, 'a', 'one.json')], { inPlace: true, backup: false, to: '4.1' });
    expect(back).toMatchObject({ converted: 1 });
    expect(back.backup).toBeUndefined();
    expect(readFileSync(join(mods, 'a', 'one.json'), 'utf8')).toBe(V41);
    expect(existsSync(join(mods, 'a', 'settings.json'))).toBe(true);
  });
});

// Optional: the real before/after pairs from a game mod tool's 4.1 -> 4.2 upgrade, kept outside the repo.
// L2D_SPINE_CONVERT_PAIRS="<folder of 4.1 originals>;<same folder after the upgrade>"
const PAIRS = process.env.L2D_SPINE_CONVERT_PAIRS?.split(';');
describe.skipIf(!PAIRS || PAIRS.length !== 2 || !PAIRS.every((p) => existsSync(p)))('convertSpineJsonText on real upgraded mods', () => {
  it('reproduces every upgraded file byte for byte, and the originals going back', () => {
    const [before, after] = PAIRS!;
    const files: string[] = [];
    (function walk(p: string) { for (const n of readdirSync(p)) { const q = join(p, n); if (statSync(q).isDirectory()) walk(q); else if (n.endsWith('.json')) files.push(q); } })(before);
    let checked = 0;
    for (const f of files) {
      const twin = join(after, relative(before, f));
      if (!existsSync(twin)) continue;
      const a = readFileSync(f, 'utf8'), b = readFileSync(twin, 'utf8');
      if (spineJsonVersion(a)?.startsWith('4.1') !== true) continue;
      expect(convertSpineJsonText(a, spineJsonVersion(b)).text === b, f).toBe(true);
      expect(convertSpineJsonText(b, spineJsonVersion(a)).text === a, f).toBe(true);
      checked++;
    }
    expect(checked).toBeGreaterThan(0);
  }, 600_000);
});
