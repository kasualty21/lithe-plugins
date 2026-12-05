import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { convertSpineFile, exportSpineRig, importSpineRig } from './src/spine-files';
import type { RunSpine } from './src/spine-files';
import { parseSpineAtlas } from './src/spine-atlas';
import { probeSpine40Setup } from './src/spine-40-probe';
import { exportSpineSetup, importSpineSetup } from './src/spine-setup';

const version = '4.2.43';
const options = { name: 'character' };
const source = {
  skeleton: { spine: version, width: 400, height: 500 },
  bones: [{ name: 'root' }, { name: 'child', parent: 'root', x: 14, y: -23, rotation: 37, scaleX: -2, length: 45 }],
  skins: [{ name: 'default', attachments: {} }],
};
const rig = importSpineSetup(source, options);
assert.deepEqual(rig.bones[1], {
  name: 'child', parent: 'root', x: 14, y: 23, rotation: -37, scaleX: -2, scaleY: 1, length: 45,
});
assert.deepEqual(importSpineSetup(exportSpineSetup(rig, version), options), rig);
assert.throws(() => importSpineSetup({ ...source, slots: [{ name: 'body' }] }, options), /slots/);
assert.throws(() => importSpineSetup({ ...source, skins: [{ name: 'costume' }] }, options), /skins/);
assert.throws(() => importSpineSetup({ ...source, bones: [{ name: 'root', shearX: 2 }] }, options), /shear/);
assert.throws(() => importSpineSetup({ ...source, bones: [...source.bones].reverse() }, options), /parent/);
assert.throws(() => importSpineSetup({ ...source, bones: [{ name: 'a' }, { name: 'b' }] }, options), /one root/);
assert.throws(() => importSpineSetup({ ...source, skeleton: { spine: version } }, options), /canvas/);
assert.equal(importSpineSetup({ ...source, skeleton: { spine: version } }, {
  ...options, canvas: { width: 512, height: 512 },
}).width, 512);
assert.throws(() => exportSpineSetup({ ...rig, animations: [{ name: 'idle' }] }, version), /animations/);
assert.throws(() => exportSpineSetup(rig, '4.3.0'), /4\.2/);

const atlas = `page.png
size: 20, 16
pma: true
scale: 1.1
hair
bounds: 5, 12, 4, 12
offsets: 1, 2, 7, 15
rotate: 270

second.png
eye
bounds: 0, 0, 3, 4
`;
const [firstPage, secondPage] = parseSpineAtlas(atlas);
assert.equal(firstPage.premultipliedAlpha, true);
assert.equal(firstPage.scale, 1.1);
assert.deepEqual(firstPage.regions, [{
  name: 'hair', index: -1, bounds: [5, 12, 4, 12], offsets: [1, 2, 7, 15], rotation: 270,
}]);
assert.deepEqual(secondPage.regions[0].offsets, [0, 0, 3, 4]);
assert.throws(() => parseSpineAtlas(atlas.replace('270', '180')), /outside page\.png/);
assert.throws(() => parseSpineAtlas(atlas.replace('7, 15', '7, 13')), /trimmed rectangle/);

const spineString = (value: string) => Buffer.concat([Buffer.from([Buffer.byteLength(value) + 1]), Buffer.from(value)]);
const floats = (...values: number[]) => {
  const result = Buffer.alloc(values.length * 4);
  values.forEach((value, i) => result.writeFloatBE(value, i * 4));
  return result;
};
const binary = Buffer.concat([
  Buffer.alloc(8), spineString('4.0.47'), floats(-10, -20, 100, 200), Buffer.from([0]),
  Buffer.from([1]), spineString('face'),
  Buffer.from([2]), spineString('root'), floats(0, 0, 0, 1, 1, 0, 0, 0), Buffer.from([0, 0]),
  spineString('head'), Buffer.from([0]), floats(30, 3, 11, 1, -1, 2, 0, 10), Buffer.from([1, 0]),
  Buffer.from([1]), spineString('head slot'), Buffer.from([1]), Buffer.from('88ccfffffffffffe', 'hex'),
  Buffer.from([1, 0, 2]),
]);
const probe = probeSpine40Setup(binary);
assert.deepEqual(probe.bounds, { x: -10, y: -20, width: 100, height: 200 });
assert.equal(probe.bones[1].parent, 0);
assert.equal(probe.bones[1].shearX, 2);
assert.equal(probe.bones[1].transformMode, 1);
assert.deepEqual(probe.slots[0], {
  name: 'head slot', bone: 1, color: '88ccffff', darkColor: 'fffffffe', attachment: 'face', blendMode: 0,
});
assert.equal(probe.ikCount, 2);
assert.throws(() => probeSpine40Setup(binary.subarray(0, -1)), /Truncated/);
const otherVersion = Buffer.from(binary);
otherVersion.write('4.2.43', 9);
assert.throws(() => probeSpine40Setup(otherVersion), /supports Spine 4\.0\.47/);

// Exercise the file boundary with a stand-in for the editor. These bytes are only a process fixture.
const folder = await mkdtemp(join(tmpdir(), 'l2d-spine-check-'));
try {
  const editor = { executable: 'Spine launcher path with spaces', version };
  const input = join(folder, 'input skeleton.skel');
  const decoded = join(folder, 'rig.json');
  const encoded = join(folder, 'output skeleton.skel');
  const payload = Buffer.from([1, 2, 3, 4]);
  await writeFile(input, payload);

  const runner: RunSpine = async (executable, args) => {
    assert.equal(executable, editor.executable);
    assert.deepEqual(args.slice(0, 3), ['--update', version, '--input']);
    assert.equal(args[4], '--output');
    assert.equal(args[6], '--export');
    if (args[7] === 'json') {
      assert.equal(args[3], input);
      await writeFile(join(args[5], 'editor filename.json'), JSON.stringify(source));
    } else {
      assert.equal(args[7], 'binary');
      assert.deepEqual(JSON.parse(await readFile(args[3], 'utf8')), exportSpineSetup(rig, version));
      await writeFile(join(args[5], 'editor filename.skel'), payload);
    }
  };

  await importSpineRig(editor, input, decoded, options, runner);
  assert.deepEqual(JSON.parse(await readFile(decoded, 'utf8')), rig);
  await exportSpineRig(editor, decoded, encoded, runner);
  assert.deepEqual(await readFile(encoded), payload);
  await assert.rejects(exportSpineRig(editor, decoded, encoded, runner), { code: 'EEXIST' });
  assert.deepEqual(await readFile(encoded), payload);

  await assert.rejects(convertSpineFile(editor, input, join(folder, 'missing.json'), async () => {}), /produced 0/);
  const ambiguous = join(folder, 'ambiguous.json');
  await assert.rejects(convertSpineFile(editor, input, ambiguous, async (_executable, args) => {
    await writeFile(join(args[5], 'first.json'), '{}');
    await writeFile(join(args[5], 'second.json'), '{}');
  }), /produced 2/);
  await assert.rejects(readFile(ambiguous), { code: 'ENOENT' });
} finally {
  await rm(folder, { recursive: true, force: true });
}

console.log('Isolated Spine interchange checks passed');
