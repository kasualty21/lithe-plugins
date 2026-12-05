import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { copyFile, mkdtemp, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { extname, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { exportSpineSetup, importSpineSetup, requireSpine42 } from './spine-setup';
import type { SpineSetupOptions } from './spine-setup';

const execFileAsync = promisify(execFile);

export interface SpineEditor {
  executable: string;
  version: string;
}

export type RunSpine = (executable: string, args: readonly string[]) => Promise<void>;

const runSpine: RunSpine = async (executable, args) => {
  try {
    await execFileAsync(executable, args, { windowsHide: true, timeout: 180_000, maxBuffer: 4 * 1024 * 1024 });
  } catch (cause) {
    const error = cause as Error & { code?: string; stdout?: string; stderr?: string };
    const detail = error.code === 'ENOENT' ? `Spine launcher was not found at ${executable}`
      : (error.stderr?.trim() || error.stdout?.trim() || error.message).slice(-4_000);
    throw new Error(`Spine conversion failed: ${detail}`, { cause });
  }
};

async function inScratch<T>(work: (folder: string) => Promise<T>): Promise<T> {
  const folder = await mkdtemp(join(tmpdir(), 'l2d-spine-'));
  try {
    return await work(folder);
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
}

const extension = (path: string) => extname(path).toLowerCase();

/** Delegate binary transcoding to the editor. Keep the destination untouched until conversion succeeds. */
export async function convertSpineFile(
  editor: SpineEditor, input: string, output: string, run: RunSpine = runSpine,
): Promise<void> {
  if (editor.version !== '4.0.47') requireSpine42(editor.version);
  const source = extension(input);
  const target = extension(output);
  if (!((target === '.json' && source === '.skel') ||
        (target === '.skel' && (source === '.json' || source === '.spine')))) {
    throw new Error('Expected .skel → .json, .json → .skel, or .spine → .skel');
  }
  const inputPath = resolve(input);
  if (!(await stat(inputPath)).isFile()) throw new Error(`Input must be a file: ${inputPath}`);
  await inScratch(async folder => {
    await run(editor.executable, [
      '--update', editor.version, '--input', inputPath, '--output', folder,
      '--export', target === '.json' ? 'json' : 'binary',
    ]);
    const files = (await readdir(folder, { withFileTypes: true }))
      .filter(entry => entry.isFile() && extension(entry.name) === target);
    if (files.length !== 1) {
      throw new Error(`Spine produced ${files.length} ${target} files; expected exactly one skeleton`);
    }
    const staged = join(folder, files[0].name);
    if (!(await stat(staged)).size) throw new Error(`Spine produced an empty ${target} file`);
    if (target === '.json') {
      const document = JSON.parse(await readFile(staged, 'utf8'));
      if (document?.skeleton?.spine !== editor.version || !Array.isArray(document.bones)) {
        throw new Error(`Expected exported skeleton JSON for Spine ${editor.version}`);
      }
    }
    await copyFile(staged, resolve(output), constants.COPYFILE_EXCL);
  });
}

export async function importSpineRig(
  editor: SpineEditor, input: string, output: string, options: SpineSetupOptions, run?: RunSpine,
): Promise<void> {
  requireSpine42(editor.version);
  if (extension(input) !== '.skel' || extension(output) !== '.json') {
    throw new Error('Rig import expects .skel input and .json output');
  }
  await inScratch(async folder => {
    const staged = join(folder, 'skeleton.json');
    await convertSpineFile(editor, input, staged, run);
    const rig = importSpineSetup(JSON.parse(await readFile(staged, 'utf8')), options);
    await writeFile(staged, JSON.stringify(rig, null, 2) + '\n');
    await copyFile(staged, resolve(output), constants.COPYFILE_EXCL);
  });
}

export async function exportSpineRig(
  editor: SpineEditor, input: string, output: string, run?: RunSpine,
): Promise<void> {
  if (extension(input) !== '.json' || extension(output) !== '.skel') {
    throw new Error('Rig export expects .json input and .skel output');
  }
  const rig = JSON.parse(await readFile(resolve(input), 'utf8'));
  const document = exportSpineSetup(rig, editor.version);
  await inScratch(async folder => {
    const staged = join(folder, 'skeleton.json');
    await writeFile(staged, JSON.stringify(document));
    await convertSpineFile(editor, staged, output, run);
  });
}
