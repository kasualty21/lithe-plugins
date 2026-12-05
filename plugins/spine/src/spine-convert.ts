/**
 * Convert Spine skeletons between versions without going through a Lithe rig, so nothing Lithe does
 * not model (physics, extra transform constraints, sequences) is lost.
 *
 * Spine 4.1 JSON -> 4.2 JSON is an in-place text edit: the `skeleton.spine` version, and each bone's
 * inheritance key `transform` renamed to `inherit`. Everything else, formatting included, is kept
 * byte for byte. This was established by comparing 211 4.1.24 skeletons with the same files after a
 * game mod tool (BrownDustX) upgraded them to 4.2.43: those are the only differences. 4.2 -> 4.1 is the
 * same edit backwards, refused when the file uses something 4.1 does not have (physics, keyed
 * inheritance). Binary 4.0 / 4.1 .skel files are read and written out as JSON.
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, join, relative, resolve } from 'node:path';
import { parseSpineAtlas } from './spine-atlas';
import { binaryVersion, readSpine40Binary, type SpineDocument } from './spine-40-binary';

/** Versions written when a target is given only as "4.1" / "4.2". 4.2.43 matches the game tool's output. */
export const DEFAULT_PATCH: Record<SpineMinor, string> = { '4.1': '4.1.24', '4.2': '4.2.43' };
export type SpineMinor = '4.1' | '4.2';

/** "4.2" -> 4.2.43, "4.1.20" -> itself. Throws for versions the converter cannot write. */
export function resolveTarget(to: string | undefined): { minor: SpineMinor; version: string } {
  const v = (to ?? '4.2').trim();
  const m = /^4\.([12])(?:\.(\d+))?$/.exec(v);
  if (!m) throw new Error(`Cannot convert to Spine "${v}": the converter writes 4.1 or 4.2 (e.g. --to 4.2 or --to 4.2.43)`);
  const minor = `4.${m[1]}` as SpineMinor;
  return { minor, version: m[2] === undefined ? DEFAULT_PATCH[minor] : v };
}

const minorOf = (version: string): string => /^(\d+\.\d+)/.exec(version)?.[1] ?? version;

// ---------------------------------------------------------------- text scanning

interface Span { start: number; end: number }
interface Member { key: string; keySpan: Span; value: Span; /** End of the previous member's value, or -1 for the first member. */ prevEnd: number; /** Start of the next member's key, or -1 for the last. */ nextStart: number }

/** Minimal JSON scanner: spans of values, and members of the objects the callback asks about. */
class Scanner {
  i = 0;
  constructor(readonly text: string) {
    if (text.charCodeAt(0) === 0xfeff) this.i = 1;
  }

  private ws(): void {
    const t = this.text;
    for (;;) {
      const c = t.charCodeAt(this.i);
      if (c === 32 || c === 9 || c === 10 || c === 13) this.i++;
      else return;
    }
  }

  private fail(what: string): never {
    throw new Error(`Not valid JSON: ${what} at character ${this.i}`);
  }

  private string(): Span {
    const t = this.text, start = this.i;
    if (t[this.i] !== '"') this.fail('expected a string');
    this.i++;
    for (;;) {
      const next = t.indexOf('"', this.i);
      if (next < 0) this.fail('unterminated string');
      let bs = 0;
      for (let k = next - 1; t.charCodeAt(k) === 92; k--) bs++;
      this.i = next + 1;
      if (bs % 2 === 0) return { start, end: this.i };
    }
  }

  /** Skip one value; return its span. */
  skipValue(): Span {
    this.ws();
    const t = this.text, start = this.i, c = t[this.i];
    if (c === '"') return this.string();
    if (c === '{' || c === '[') {
      // Skip nested containers quickly: only strings need care.
      let depth = 0;
      for (;;) {
        const ch = t[this.i];
        if (ch === undefined) this.fail('unterminated container');
        if (ch === '"') { this.string(); continue; }
        if (ch === '{' || ch === '[') depth++;
        else if (ch === '}' || ch === ']') { depth--; if (depth === 0) { this.i++; return { start, end: this.i }; } }
        this.i++;
      }
    }
    const m = /^(?:-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null)/.exec(t.slice(this.i, this.i + 64));
    if (!m) this.fail('unexpected token');
    this.i += m[0].length;
    return { start, end: this.i };
  }

  /** Read the members of the object at the cursor. `descend(key)` may scan into a member's value itself and return true; otherwise the value is skipped. */
  object(onMember: (m: Member) => void, descend?: (key: string, scanner: Scanner) => boolean): Span {
    this.ws();
    const t = this.text, start = this.i;
    if (t[this.i] !== '{') this.fail('expected an object');
    this.i++;
    let prevEnd = -1;
    const members: Member[] = [];
    this.ws();
    if (t[this.i] === '}') { this.i++; return { start, end: this.i }; }
    for (;;) {
      this.ws();
      const keySpan = this.string();
      const key = JSON.parse(t.slice(keySpan.start, keySpan.end)) as string;
      this.ws();
      if (t[this.i] !== ':') this.fail('expected ":"');
      this.i++;
      this.ws();
      const valueStart = this.i;
      // `descend` returns true when it consumed the value itself (by scanning into it).
      const value = descend?.(key, this) ? { start: valueStart, end: this.i } : this.skipValue();
      const m: Member = { key, keySpan, value, prevEnd, nextStart: -1 };
      if (members.length) members[members.length - 1].nextStart = keySpan.start;
      members.push(m);
      prevEnd = value.end;
      this.ws();
      if (t[this.i] === ',') { this.i++; continue; }
      if (t[this.i] === '}') { this.i++; break; }
      this.fail('expected "," or "}"');
    }
    members.forEach(onMember);
    return { start, end: this.i };
  }

  /** Visit each element of the array at the cursor; objects go to `onObject`, other values are skipped. */
  arrayOfObjects(onObject: (index: number) => void): Span {
    this.ws();
    const t = this.text, start = this.i;
    if (t[this.i] !== '[') this.fail('expected an array');
    this.i++;
    let index = 0;
    this.ws();
    if (t[this.i] === ']') { this.i++; return { start, end: this.i }; }
    for (;;) {
      this.ws();
      if (t[this.i] === '{') onObject(index); else this.skipValue();
      index++;
      this.ws();
      if (t[this.i] === ',') { this.i++; continue; }
      if (t[this.i] === ']') { this.i++; break; }
      this.fail('expected "," or "]"');
    }
    return { start, end: this.i };
  }
}

interface TopLevel {
  version?: { value: string; span: Span };
  /** Bone members named `transform` / `inherit`, with the bone's index. */
  boneKeys: Array<{ key: string; span: Span; bone: number }>;
  /** `skeleton.referenceScale`, when present. */
  referenceScale?: Member;
}

/** Scan the parts of a Spine JSON skeleton the version edit touches. */
function scanTopLevel(text: string): TopLevel {
  const s = new Scanner(text);
  const out: TopLevel = { boneKeys: [] };
  const top = (key: string, sc: Scanner): boolean => {
    if (key === 'skeleton') {
      sc.object((m) => {
        if (m.key === 'spine' && text[m.value.start] === '"') out.version = { value: JSON.parse(text.slice(m.value.start, m.value.end)) as string, span: m.value };
        if (m.key === 'referenceScale') out.referenceScale = m;
      });
      return true;
    }
    if (key === 'bones') {
      sc.arrayOfObjects((bone) => {
        sc.object((m) => {
          if (m.key === 'transform' || m.key === 'inherit') out.boneKeys.push({ key: m.key, span: m.keySpan, bone });
        });
      });
      return true;
    }
    return false;
  };
  s.object(() => {}, top);
  return out;
}

/** The Spine version stored in a JSON skeleton's text, or undefined. */
export function spineJsonVersion(text: string): string | undefined {
  return scanTopLevel(text).version?.value;
}

/** What in a 4.2 document has no 4.1 form, as readable reasons (empty when it can go to 4.1). */
export function spine42OnlyFeatures(doc: Record<string, unknown>): string[] {
  const found: string[] = [];
  const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
  if (Array.isArray(doc.physics) && doc.physics.length) found.push(`${doc.physics.length} physics constraint(s)`);
  const anims = isObj(doc.animations) ? doc.animations : {};
  for (const [name, anim] of Object.entries(anims)) {
    if (!isObj(anim)) continue;
    if (isObj(anim.physics) && Object.keys(anim.physics).length) found.push(`physics timelines in animation "${name}"`);
    const bones = isObj(anim.bones) ? anim.bones : {};
    for (const [bone, tl] of Object.entries(bones)) if (isObj(tl) && tl.inherit !== undefined) found.push(`keyed inheritance on bone "${bone}" in animation "${name}"`);
  }
  if (Array.isArray(doc.skins)) {
    for (const skin of doc.skins) if (isObj(skin) && Array.isArray(skin.physics) && skin.physics.length) found.push(`physics constraints in skin "${String(skin.name)}"`);
  }
  return found;
}

export interface TextConversion {
  text: string;
  from: string;
  to: string;
  /** False when the file was already at the target version (text returned unchanged). */
  changed: boolean;
  /** Bone keys renamed. */
  bones: number;
}

/**
 * Convert Spine 4.1 / 4.2 skeleton JSON text to `to` ("4.1", "4.2" or an exact 4.1.x / 4.2.x) by
 * editing the text in place. Throws for other source versions and for 4.2-only content going to 4.1.
 */
export function convertSpineJsonText(text: string, to: string = '4.2'): TextConversion {
  const target = resolveTarget(to);
  const scan = scanTopLevel(text);
  if (!scan.version) throw new Error('Not a Spine skeleton: no "skeleton.spine" version');
  const from = scan.version.value;
  const fromMinor = minorOf(from);
  if (fromMinor !== '4.1' && fromMinor !== '4.2') {
    throw new Error(`Spine ${from} JSON cannot be converted: the converter reads 4.1 and 4.2 JSON (and 4.0 / 4.1 .skel)`);
  }
  if (from === target.version) return { text, from, to: from, changed: false, bones: 0 };

  if (fromMinor === '4.2' && target.minor === '4.1') {
    const blockers = spine42OnlyFeatures(JSON.parse(text.replace(/^﻿/, '')) as Record<string, unknown>);
    if (blockers.length) throw new Error(`Cannot convert to 4.1: the file uses ${blockers.slice(0, 5).join(', ')}${blockers.length > 5 ? ` and ${blockers.length - 5} more` : ''}, which Spine 4.1 does not have`);
  }

  const edits: Array<{ start: number; end: number; text: string }> = [];
  edits.push({ start: scan.version.span.start, end: scan.version.span.end, text: JSON.stringify(target.version) });
  const wantKey = target.minor === '4.2' ? 'inherit' : 'transform';
  let bones = 0;
  for (const k of scan.boneKeys) {
    if (k.key === wantKey) continue;
    edits.push({ start: k.span.start, end: k.span.end, text: JSON.stringify(wantKey) });
    bones++;
  }
  if (target.minor === '4.1' && scan.referenceScale) {
    // 4.2's skeleton reference scale has no 4.1 field: drop the member with its comma.
    const m = scan.referenceScale;
    edits.push(m.prevEnd >= 0 ? { start: m.prevEnd, end: m.value.end, text: '' } : { start: m.keySpan.start, end: m.nextStart >= 0 ? m.nextStart : m.value.end, text: '' });
  }
  edits.sort((a, b) => b.start - a.start);
  let out = text;
  for (const e of edits) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return { text: out, from, to: target.version, changed: true, bones };
}

// ---------------------------------------------------------------- binary -> JSON

/**
 * The binary reader stores a bezier as `curve: cx1, c2: cy1, c3: cx2, c4: cy2` (then `c5..` per extra
 * channel); 4.x JSON holds the same numbers as one array, `curve: [cx1, cy1, cx2, cy2, ...]`.
 */
function joinSplitCurves(value: unknown): void {
  if (Array.isArray(value)) { for (const v of value) joinSplitCurves(v); return; }
  if (value === null || typeof value !== 'object') return;
  const key = value as Record<string, unknown>;
  if (typeof key.curve === 'number') {
    const curve = [key.curve];
    for (let i = 2; typeof key[`c${i}`] === 'number'; i++) { curve.push(key[`c${i}`] as number); delete key[`c${i}`]; }
    key.curve = curve;
    return;
  }
  for (const v of Object.values(key)) if (v !== null && typeof v === 'object') joinSplitCurves(v);
}

/**
 * A 4.0 / 4.1 binary skeleton as Spine JSON of `to`. The binary reader's document already uses JSON
 * field names; this moves what is laid out differently: deform timelines under `attachments` (4.1+),
 * `drawOrder`, bone inheritance under `inherit` for 4.2, and the version.
 */
export function binaryDocumentToJson(doc: SpineDocument, to: string = '4.2'): Record<string, unknown> {
  const target = resolveTarget(to);
  const out = structuredClone(doc) as unknown as Record<string, unknown> & SpineDocument;
  out.skeleton.spine = target.version;
  for (const bone of out.bones as Array<Record<string, unknown>>) {
    const mode = bone.transform;
    delete bone.transform;
    if (mode !== undefined && mode !== 'normal') bone[target.minor === '4.2' ? 'inherit' : 'transform'] = mode;
  }
  for (const anim of Object.values(out.animations ?? {}) as Array<Record<string, unknown>>) {
    joinSplitCurves(anim);
    // Path position / spacing keys hold their number under `value` in 4.x JSON.
    for (const tl of Object.values((anim.path ?? {}) as Record<string, Record<string, Array<Record<string, unknown>>>>)) {
      for (const field of ['position', 'spacing'] as const) {
        for (const key of tl[field] ?? []) if (field in key) { key.value = key[field]; delete key[field]; }
      }
    }
    if (anim.draworder !== undefined) { anim.drawOrder = anim.draworder; delete anim.draworder; }
    const deform = anim.deform as Record<string, Record<string, Record<string, unknown>>> | undefined;
    if (deform) {
      const atts = ((anim.attachments ??= {}) as Record<string, Record<string, Record<string, Record<string, unknown>>>>);
      for (const [skin, bySlot] of Object.entries(deform)) {
        for (const [slot, byAtt] of Object.entries(bySlot)) {
          for (const [att, keys] of Object.entries(byAtt)) (((atts[skin] ??= {})[slot] ??= {})[att] ??= {}).deform ??= keys;
        }
      }
      delete anim.deform;
    }
  }
  return out;
}

// ---------------------------------------------------------------- files

export type ConvertStatus = 'converted' | 'unchanged' | 'skipped' | 'failed';

export interface ConvertedFile {
  input: string;
  /** Where the result was written (absent when nothing was written). */
  output?: string;
  status: ConvertStatus;
  from?: string;
  to?: string;
  reason?: string;
}

export interface SpineConvertOptions {
  /** Target: "4.2" (default), "4.1", or an exact 4.1.x / 4.2.x. */
  to?: string;
  /** Write results under this folder (keeping folder structure, with atlases and pages copied). */
  out?: string;
  /** Rewrite the input files where they are. */
  inPlace?: boolean;
  /** With inPlace: copy each file to a backup folder first (default true). */
  backup?: boolean;
  /** Pretty-print JSON written from binary skeletons. */
  pretty?: boolean;
  /** Called after each file, for progress output. */
  onFile?(file: ConvertedFile): void;
}

export interface SpineConvertReport {
  to: string;
  files: ConvertedFile[];
  converted: number;
  unchanged: number;
  skipped: number;
  failed: number;
  /** Folder the originals were copied to (in-place only). */
  backup?: string;
  /** Other files copied to `out` (atlases, pages, everything next to the skeletons). */
  copied: number;
}

function head(path: string, n = 512): string {
  const buf = readFileSync(path).subarray(0, n);
  return new TextDecoder().decode(buf).replace(/^﻿/, '');
}

/** Is this path a Spine skeleton the converter reads? (.skel by name, .json by its first bytes.) */
export function isSpineSkeletonFile(path: string): boolean {
  const ext = extname(path).toLowerCase();
  if (ext === '.skel') return true;
  if (ext !== '.json') return false;
  const text = head(path);
  return /^\s*\{\s*"skeleton"\s*:/.test(text) || /"spine"\s*:\s*"\d+\.\d+/.test(text);
}

function walk(dir: string, into: string[]): void {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, entry.name);
    if (entry.isDirectory()) walk(p, into);
    else if (entry.isFile()) into.push(p);
  }
}

const inside = (base: string, p: string): boolean => {
  const rel = relative(base, p);
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
};

const stamp = (d = new Date()): string => {
  const two = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${two(d.getMonth() + 1)}${two(d.getDate())}_${two(d.getHours())}${two(d.getMinutes())}${two(d.getSeconds())}`;
};

/** Convert one skeleton to text in memory; `jsonOut` says the result is JSON written from a .skel. */
function convertOne(path: string, to: string, pretty: boolean): { text: string; from: string; to: string; changed: boolean; jsonOut: boolean } {
  if (extname(path).toLowerCase() === '.skel') {
    const bytes = new Uint8Array(readFileSync(path));
    const version = binaryVersion(bytes) ?? '';
    if (!/^4\.[01]\./.test(version)) throw new Error(`binary Spine ${version || '(unknown version)'} cannot be read: .skel files are read for Spine 4.0 and 4.1`);
    const doc = binaryDocumentToJson(readSpine40Binary(bytes), to);
    return { text: JSON.stringify(doc, null, pretty ? 2 : undefined) + (pretty ? '\n' : ''), from: version, to: resolveTarget(to).version, changed: true, jsonOut: true };
  }
  const r = convertSpineJsonText(readFileSync(path, 'utf8'), to);
  return { text: r.text, from: r.from, to: r.to, changed: r.changed, jsonOut: false };
}

/** The atlas next to a skeleton and the page images it names (for copying a single file's companions). */
function companions(skeleton: string): string[] {
  const atlas = skeleton.slice(0, skeleton.length - extname(skeleton).length) + '.atlas';
  if (!existsSync(atlas)) return [];
  const files = [atlas];
  try {
    for (const page of parseSpineAtlas(readFileSync(atlas, 'utf8'))) {
      const p = resolve(dirname(atlas), page.image);
      if (inside(dirname(atlas), p) && existsSync(p)) files.push(p);
    }
  } catch { /* an atlas we cannot parse is still copied */ }
  return files;
}

/**
 * Convert Spine skeletons (files, or every skeleton in folders) to another Spine version. Exactly
 * one of `out` / `inPlace`. Binary .skel input is written as JSON, so it needs `out`.
 */
export function convertSpinePaths(inputs: string[], options: SpineConvertOptions): SpineConvertReport {
  const target = resolveTarget(options.to);
  if (!inputs.length) throw new Error('spine-convert needs at least one file or folder');
  if (!!options.out === !!options.inPlace) throw new Error('Give either --out <folder> or --in-place');
  const report: SpineConvertReport = { to: target.version, files: [], converted: 0, unchanged: 0, skipped: 0, failed: 0, copied: 0 };
  const out = options.out ? resolve(options.out) : undefined;
  const backupRoots = new Map<string, string>();
  const record = (f: ConvertedFile) => { report.files.push(f); report[f.status]++; options.onFile?.(f); };

  for (const raw of inputs) {
    const input = resolve(raw);
    const info = lstatSync(input, { throwIfNoEntry: false });
    if (!info) { record({ input, status: 'failed', reason: 'not found' }); continue; }
    const isDir = info.isDirectory();
    const root = isDir ? input : dirname(input);
    if (out && isDir && inside(input, out)) throw new Error(`--out ${out} is inside ${input}; choose a folder outside it`);
    const all: string[] = [];
    if (isDir) walk(input, all); else all.push(input);
    const skeletons = new Set(all.filter((p) => { try { return isSpineSkeletonFile(p); } catch { return false; } }));
    if (!isDir && !skeletons.has(input)) { record({ input, status: 'failed', reason: 'not a Spine skeleton (.json or .skel)' }); continue; }

    for (const file of [...skeletons].sort()) {
      const rel = relative(root, file);
      try {
        if (options.inPlace && extname(file).toLowerCase() === '.skel') {
          record({ input: file, status: 'skipped', reason: 'binary .skel cannot be rewritten in place (Lithe writes JSON); use --out to get a .json' });
          continue;
        }
        const r = convertOne(file, target.version, options.pretty === true);
        if (!r.changed && options.inPlace) { record({ input: file, status: 'unchanged', from: r.from, to: r.to, reason: `already ${r.from}` }); continue; }
        let dest: string;
        if (options.inPlace) {
          dest = file;
          if (options.backup !== false) {
            const key = isDir ? input : root;
            let backup = backupRoots.get(key);
            if (!backup) {
              backup = isDir ? `${input}_backup_${stamp()}` : join(root, `spine_backup_${stamp()}`);
              backupRoots.set(key, backup);
              report.backup ??= backup;
            }
            const copy = join(backup, rel);
            mkdirSync(dirname(copy), { recursive: true });
            copyFileSync(file, copy);
          }
        } else {
          dest = join(out!, isDir ? rel : basename(file));
          if (r.jsonOut) dest = dest.slice(0, dest.length - extname(dest).length) + '.json';
          if (resolve(dest) === file) throw new Error('the output would overwrite the input; use --in-place for that');
          mkdirSync(dirname(dest), { recursive: true });
        }
        writeFileSync(dest, r.text);
        record({ input: file, output: dest, status: r.changed ? 'converted' : 'unchanged', from: r.from, to: r.to, ...(r.changed ? {} : { reason: `already ${r.from}; copied` }) });
      } catch (e) {
        record({ input: file, status: 'failed', reason: (e as Error).message });
      }
    }

    // With --out, bring along what the skeletons need: the whole folder for folder input, or the atlas and pages for a file.
    if (out) {
      const others = isDir ? all.filter((p) => !skeletons.has(p)) : companions(input);
      for (const p of others) {
        const dest = join(out, isDir ? relative(root, p) : basename(p));
        if (resolve(dest) === p || existsSync(dest)) continue;
        mkdirSync(dirname(dest), { recursive: true });
        copyFileSync(p, dest);
        report.copied++;
      }
    }
  }
  return report;
}
