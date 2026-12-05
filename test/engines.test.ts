import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exportProject } from '@lithe/cli/export';
import { activate as godot } from '../plugins/godot/src/index';
import { activate as unity } from '../plugins/unity/src/index';
import { AKANE, testHost } from './host';

let dir: string;
beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'lithe-engines-')); });
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe('engine runtime plugins', () => {
  it('exports a character into a Unity project, with the package and its .meta files when asked', () => {
    const project = join(dir, 'unity_project');
    const report = unity(testHost('unity')).exports![0].run(AKANE, project, { withRuntime: true });
    expect(report.characterFile).toBe('Assets/StreamingAssets/Lithe/akane/akane.l2d.json');
    expect(existsSync(join(project, report.characterFile as string))).toBe(true);
    for (const f of ['package.json', 'package.json.meta', 'Runtime/Unity/LitheCharacter.cs', 'Runtime/Unity/LitheCharacter.cs.meta', 'Runtime/Core/Lithe.Runtime.Core.asmdef', 'Runtime/Resources/LitheUnlit.shader']) {
      expect(existsSync(join(project, 'Packages/com.lithe.runtime', f)), f).toBe(true);
    }
    expect(report.warnings.join(' ')).toMatch(/Gamma colour-space/);
    expect(report.summary).toContain('Lithe/akane/akane.l2d.json');
  });

  it('exports a character into a Godot project, with the addon when asked', () => {
    const project = join(dir, 'godot_project');
    const run = godot(testHost('godot')).exports![0].run;
    const plain = run(AKANE, project, {});
    expect(plain.characterFile).toBe('characters/akane/akane.l2d.json');
    expect(existsSync(join(project, 'characters/akane/akane.l2d.json'))).toBe(true);
    expect(existsSync(join(project, 'addons'))).toBe(false);
    expect(plain.summary).toContain('res://characters/akane/akane.l2d.json');

    const withAddon = run(AKANE, project, { withRuntime: true });
    expect(existsSync(join(project, 'addons/l2d/l2d_character.gd'))).toBe(true);
    expect(withAddon.files.some((f) => f.endsWith('addons/l2d/plugin.cfg'))).toBe(true);
    // The same bytes the plain web export writes: the engine reads the JSON runtime format unchanged.
    const web = exportProject(AKANE, join(dir, 'web'), {});
    expect(readFileSync(join(project, 'characters/akane/akane.l2d.json'), 'utf8')).toBe(readFileSync(web.file, 'utf8'));
  });
});
