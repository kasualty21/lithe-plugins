import { basename, extname } from 'node:path';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { parseSpineAtlas } from './spine-atlas';
import { probeSpine40Setup } from './spine-40-probe';
import { convertSpineFile, exportSpineRig, importSpineRig } from './spine-files';

const usage = `Usage:
  npx tsx src/modules/spine/spine-interop.ts <command> <input> <output> --spine <launcher> --version <version>
  npx tsx src/modules/spine/spine-interop.ts inspect-atlas <file.atlas>
  npx tsx src/modules/spine/spine-interop.ts inspect-skel <file.skel>

  transcode   .skel -> Spine .json, or Spine .json/.spine -> .skel (4.0.47 or 4.2.x)
  import-rig  .skel -> L2D rig .json (setup bones)
  export-rig  L2D rig .json -> .skel (setup bones)
  inspect-atlas  Print page and region metadata (no editor required)
  inspect-skel   Print Spine 4.0.47 setup bones and slots (no editor required)

  import-rig accepts --width <px> --height <px> to set the L2D canvas.
  Use Spine.com on Windows. Output directories must exist. Existing files are preserved.`;

async function main(): Promise<void> {
  const { values, positionals: [command, input, output, ...extra] } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: 'boolean', short: 'h' },
      spine: { type: 'string' }, version: { type: 'string' },
      width: { type: 'string' }, height: { type: 'string' },
    },
  });
  if (values.help) { console.log(usage); return; }
  if (command === 'inspect-atlas' || command === 'inspect-skel') {
    if (!input || output || Object.keys(values).length) throw new Error(usage);
    const data = command === 'inspect-atlas' ? parseSpineAtlas(await readFile(input, 'utf8'))
      : probeSpine40Setup(await readFile(input));
    console.log(JSON.stringify(data, null, 2));
    return;
  }
  if (!input || !output || extra.length || !values.spine || !values.version) throw new Error(usage);
  const editor = { executable: values.spine, version: values.version };
  const hasCanvas = values.width !== undefined || values.height !== undefined;
  if (hasCanvas && (command !== 'import-rig' || !values.width || !values.height)) {
    throw new Error('Supply --width and --height together for import-rig');
  }

  switch (command) {
    case 'transcode': return convertSpineFile(editor, input, output);
    case 'import-rig': return importSpineRig(editor, input, output, {
      name: basename(input, extname(input)),
      canvas: hasCanvas ? { width: Number(values.width), height: Number(values.height) } : undefined,
    });
    case 'export-rig': return exportSpineRig(editor, input, output);
    default: throw new Error(usage);
  }
}

main().catch((error: Error) => {
  console.error(error.message);
  process.exitCode = 1;
});
