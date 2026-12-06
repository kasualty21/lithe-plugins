// The scene's record, cast.json beside rig.json: who is in it, where each character came from
// and where it was placed. Paired clips and contact pins read it to find each character's names.

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export interface CastMember {
  /** The character's id: its names are "<who>.<name>" and its own root bone is "<who>". */
  who: string;
  /** The source rig.json it was composed from (absolute). */
  source: string;
  /** Offset of the source canvas's top-left in the scene, rig pixels. */
  x: number;
  y: number;
}

export interface CastConfig {
  version: 1;
  /** Back to front. */
  cast: CastMember[];
  /** Merged clips this plugin made, and what each was made from. */
  clips?: Record<string, { parts: { who: string; clip: string; offset?: number }[] }>;
  /** Contact pins this plugin made. */
  contacts?: Record<string, { bone: string; ik: string; hand: string; on: string }>;
}

export const CONFIG_FILE = 'cast.json';

export const configPath = (rigPath: string) => join(dirname(resolve(rigPath)), CONFIG_FILE);

export function readCast(rigPath: string): CastConfig {
  const file = configPath(rigPath);
  if (!existsSync(file)) throw new Error(`${rigPath} is not a cast scene (no ${CONFIG_FILE} beside it); make one with "lithe cast compose"`);
  const data = JSON.parse(readFileSync(file, 'utf8')) as CastConfig;
  if (data.version !== 1) throw new Error(`${file} is version ${String(data.version)}; this plugin reads version 1`);
  return data;
}

export function writeCast(rigPath: string, config: CastConfig): void {
  writeFileSync(configPath(rigPath), JSON.stringify(config, null, 2) + '\n');
}
