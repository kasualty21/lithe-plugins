import { spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { AKANE, ROOT, testHost } from '../../../test/host';
import { loadCharacterData, runScenario, type Scenario } from '../tests/reference';
import { activate, renpyProject } from './index';

const host = testHost('renpy');
const plugin = activate(host);
const dir = mkdtempSync(join(tmpdir(), 'lithe-renpy-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));
const TESTS = join(ROOT, 'plugins', 'renpy', 'tests');
const python = spawnSync('python3', ['--version']).status === 0 ? 'python3' : undefined;
const PROJECTS = join(ROOT, 'lithe', 'public', 'projects');

describe('renpy export', () => {
  it('writes the character into game/characters and, with --with-runtime, the runtime into game/', () => {
    const project = join(dir, 'MyNovel');
    const report = plugin.exports![0].run(AKANE, join(project, 'game'), { withRuntime: true });
    expect(renpyProject(join(project, 'game'))).toBe(project);
    expect(report.characterFile).toBe('game/characters/akane/akane.l2db');
    expect(existsSync(join(project, 'game/characters/akane/akane.l2db'))).toBe(true);
    expect(existsSync(join(project, 'game/lithe_character.rpy'))).toBe(true);
    for (const f of ['character.py', 'renpy_display.py', 'physics.py', 'binary.py']) expect(existsSync(join(project, 'game/lithe', f))).toBe(true);
    expect(report.summary).toContain('image akane = LitheCharacter("characters/akane/akane.l2db")');
  });
});

/** The character a test rig exports to, and the scenario played on it. */
function exportRig(rigPath: string, name: string): string {
  const out = join(dir, `export-${name}`);
  const result = host.exportProject(rigPath, out, { binary: true });
  return result.file;
}

function sinkRig(): string {
  const dest = join(dir, 'sink');
  cpSync(join(PROJECTS, '2b_layers'), dest, { recursive: true });
  const rig = join(dest, 'rig.json');
  host.applyOps(rig, JSON.parse(readFileSync(join(TESTS, 'fixtures', 'sink-ops.json'), 'utf8')));
  return rig;
}

describe.skipIf(!python)('the Python runtime', () => {
  const cases: [string, () => string][] = [
    ['lumi', () => join(PROJECTS, 'lumi_finished', 'rig.json')],
    ['akane', () => AKANE],
    ['sink', sinkRig],
  ];
  for (const [name, rig] of cases) {
    it(`plays ${name} exactly as Lithe's L2DCharacter does`, { timeout: 300_000 }, () => {
      const file = exportRig(rig(), name);
      const scenarioFile = join(TESTS, 'fixtures', `${name}.scenario.json`);
      const reference = runScenario(loadCharacterData(file), JSON.parse(readFileSync(scenarioFile, 'utf8')) as Scenario);
      const refFile = join(dir, `${name}.ref.json`);
      writeFileSync(refFile, JSON.stringify(reference));
      const r = spawnSync(python!, [join(TESTS, 'parity.py'), file, scenarioFile, refFile], { encoding: 'utf8' });
      const report = JSON.parse(r.stdout || '{}') as { ok?: boolean; problems?: string[]; frames?: number };
      expect(report.problems ?? [r.stderr]).toEqual([]);
      expect(report.ok).toBe(true);
      expect(report.frames).toBe((reference.frames as unknown[]).length);
    });
  }

  it('passes its own module tests (constraints, physics, expressions, the displayable)', { timeout: 600_000 }, () => {
    const r = spawnSync(python!, ['-m', 'unittest', 'discover', '-s', TESTS, '-t', TESTS, '-p', 'test_*.py'], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, LITHE_SINK_RIG: sinkRig() },
    });
    expect(r.status, r.stderr.slice(-3000)).toBe(0);
    expect(r.stderr).toMatch(/\nOK/);
  });

  it('ships only Python 3.9 syntax (Ren\'Py 8.1)', () => {
    const lithe = join(ROOT, 'plugins', 'renpy', 'runtime', 'game', 'lithe');
    const files = readdirSync(lithe).filter((f) => f.endsWith('.py')).map((f) => join(lithe, f));
    const check = 'import ast,sys\nfor f in sys.argv[1:]:\n    ast.parse(open(f).read(), f, feature_version=(3, 9))';
    const r = spawnSync(python!, ['-c', check, ...files], { encoding: 'utf8' });
    expect(r.stderr).toBe('');
  });
});
