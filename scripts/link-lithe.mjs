// Point ./lithe at a Lithe checkout (the plugins build and test against its source).
// Usage: npm run link-lithe [-- <path to lithe>]   (default: LITHE_SRC, else ../lithe, else ../L2D)

import { existsSync, lstatSync, rmSync, symlinkSync } from 'node:fs';
import { resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const candidates = [process.argv[2], process.env.LITHE_SRC, '../lithe', '../L2D'].filter(Boolean).map((p) => resolve(root, p));
const target = candidates.find((p) => existsSync(resolve(p, 'src/plugins/api.ts')));
if (!target) {
  console.error(`No Lithe checkout found (looked in ${candidates.join(', ')}). Pass its path: npm run link-lithe -- <path>`);
  process.exit(1);
}
const link = resolve(root, 'lithe');
if (existsSync(link) || lstatSync(link, { throwIfNoEntry: false })) rmSync(link, { recursive: false, force: true });
symlinkSync(target, link, 'junction');
console.log(`lithe -> ${target}`);
