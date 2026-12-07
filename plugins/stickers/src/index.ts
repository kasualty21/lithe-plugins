// Stickers plugin: a gallery of small cut-outs (nipples, tattoos, marks, fluids, decals) to drop
// onto a character, baked into a layer's texture or as a layer of their own that moves with it.
// The library is the user's own folder of PNGs; the plugin ships no art.

import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { LithePlugin, PluginHost } from '@lithe/plugins/api';
import { BLEND_MODES, type BlendMode } from '@lithe/core/types';
import { loadReviewStore } from '@lithe/cli/reviewStore';
import { decodePng, encodePng, thumbnail } from './image';
import { libraryDir, listStickers, type StickerMeta } from './library';
import { captureSticker, layersAt, placeStickers, previewPlacement, setupPointOf, type CaptureInput, type Placement, type PlaceResult } from './stickers';
import { readSticker } from './library';
import { checkWarp, type Warp } from './warp';
import { revertTexturePaint } from '@lithe/cli/paint';

const fail = (msg: string): never => { throw new Error(msg); };
// Core's CLI declares some flags (--layer) as lists for its own commands, so a flag can arrive as [value].
const str = (v: unknown): string | undefined => (typeof v === 'string' ? v
  : Array.isArray(v) && typeof v[v.length - 1] === 'string' ? v[v.length - 1] as string : undefined);
const nums = (v: unknown, n: number[] | number, what: string): number[] | undefined => {
  if (v === undefined) return undefined;
  const parts = (Array.isArray(v) ? v : String(v).split(',')).map(Number);
  const ok = Array.isArray(n) ? n.includes(parts.length) : parts.length === n;
  if (!ok || parts.some((x) => !Number.isFinite(x))) return fail(`${what}`);
  return parts;
};
const num = (v: unknown, what: string): number | undefined => {
  if (v === undefined || v === '') return undefined;
  const n = Number(v);
  return Number.isFinite(n) ? n : fail(`${what} must be a number`);
};
const listOf = (v: unknown): string[] | undefined =>
  v === undefined ? undefined : Array.isArray(v) ? v.map(String) : String(v).split(',').map((s) => s.trim()).filter(Boolean);
const bool = (v: unknown): boolean | undefined => (v === undefined ? undefined : v === true || v === 'true');
const blendOf = (v: unknown): BlendMode | undefined => {
  if (v === undefined) return undefined;
  return (BLEND_MODES as readonly string[]).includes(String(v)) ? String(v) as BlendMode : fail(`blend must be ${BLEND_MODES.join(', ')}`);
};
const modeOf = (v: unknown): 'bake' | 'layer' | undefined => (v === undefined ? undefined : v === 'bake' || v === 'layer' ? v : fail('mode must be bake or layer'));

/** Placements from a spec file / MCP array, or one from flags. */
function placementsOf(input: Record<string, unknown>): Placement[] {
  if (input.placements !== undefined) {
    if (!Array.isArray(input.placements) || !input.placements.length) fail('placements must be a list of { sticker, layer, at: [x, y], scale?, rotate?, flip?, warp?, opacity?, feather?, tone?, clip? }');
    return (input.placements as Record<string, unknown>[]).map((p, i) => placementOf(p, `placement ${i + 1}`));
  }
  return [placementOf(input, 'sticker')];
}

/** A reshape grid, as an object or (CLI) its JSON text. */
function warpOf(v: unknown): Warp | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  const w = (typeof v === 'string' ? JSON.parse(v) : v) as Warp;
  checkWarp(w);
  return w;
}

function noteOf(rigPath: string, id: string) {
  const note = loadReviewStore(rigPath).annotations.find((a) => a.id === id);
  return note ?? fail(`no note "${id}"`);
}

function placementOf(p: Record<string, unknown>, what: string): Placement {
  return {
    sticker: str(p.sticker) ?? fail(`${what}: needs sticker (an id from "sticker list")`),
    layer: str(p.layer) ?? fail(`${what}: needs layer (the layer it lands on)`),
    at: (nums(p.at, 2, `${what}: at must be x,y in rig pixels`) ?? fail(`${what}: needs at (x,y in rig pixels, read off a render)`)) as [number, number],
    scale: num(p.scale, 'scale'), rotate: num(p.rotate, 'rotate'), flip: bool(p.flip), opacity: num(p.opacity, 'opacity'), warp: warpOf(p.warp),
    feather: num(p.feather, 'feather'), tone: num(p.tone, 'tone'), clip: p.clip === undefined ? undefined : bool(p.clip),
  };
}

function captureOf(input: Record<string, unknown>): CaptureInput {
  const ring = input.ring === undefined ? undefined : typeof input.ring === 'object' ? input.ring as StickerMeta['ring']
    : (() => { const r = nums(input.ring, [1, 3, 4], 'ring must be nippleRadius[,areolaRx,areolaRy[,angle]]')!; return { nippleRadius: r[0], ...(r.length > 1 ? { areola: { rx: r[1], ry: r[2], angle: r[3] ?? 0 } } : {}) }; })();
  const key = input.key === undefined || input.key === 'none' ? undefined : input.key === 'white' || input.key === 'black' ? input.key : fail('key must be white, black or none');
  return {
    from: str(input.from) ?? fail('capture needs from (a PNG or a rig.json)'),
    id: str(input.name) ?? str(input.id) ?? fail('capture needs name (set/name, the sticker id)'),
    rect: nums(input.rect, 4, 'rect must be x,y,w,h') as CaptureInput['rect'],
    ellipse: nums(input.ellipse, [4, 5], 'ellipse must be cx,cy,rx,ry[,angle]'),
    layer: str(input.layer), key, feather: num(input.feather, 'feather'),
    anchor: nums(input.anchor, 2, 'anchor must be x,y') as [number, number] | undefined,
    edge: nums(input.edge, 3, 'edge must be r,g,b') as [number, number, number] | undefined,
    ring, tags: listOf(input.tags), note: str(input.note), replace: bool(input.replace),
  };
}

const resultLine = (r: PlaceResult) => [
  r.mode === 'bake'
    ? `${r.applied ? 'baked' : r.batch ? `queued ${r.batch.id} for Studio review:` : 'would bake'} ${r.changedPixels ?? 0} px from ${r.file} (rect ${r.rect.join(',')})`
    : `${r.applied ? 'added' : r.batch ? `queued ${r.batch.id} for Studio review: add` : 'would add'} layer ${r.layerName} (${r.file}, ${r.rect.join(',')})`,
  ...(r.backupId ? [`  backup ${r.backupId}`] : []),
  ...r.warnings.map((w) => `  warning: ${w}`),
  ...(r.rings.length ? [`  mesh ring targets: ${JSON.stringify(r.rings)}`] : []),
].join('\n');

const HELP = `l2d sticker - a gallery of cut-outs (nipples, tattoos, marks, fluids...) to drop onto layers

Usage:
  l2d sticker list [--tags a,b] [--library <dir>] [--json]
  l2d sticker capture <png|rig.json> --name set/name (--rect x,y,w,h | --ellipse cx,cy,rx,ry[,angle])
                      [--layer <layer>] [--key white|black] [--feather px] [--anchor x,y] [--edge r,g,b]
                      [--ring r[,rx,ry[,angle]]] [--tags a,b] [--note text] [--replace]
  l2d sticker place <rig.json> (--sticker set/name --layer <layer> --at x,y | --spec place.json)
                    [--scale s] [--rotate deg] [--flip] [--warp json] [--opacity 0..1] [--feather px] [--tone 0..1]
                    [--no-clip] [--mode bake|layer] [--name <layer>] [--blend normal|multiply|screen|additive]
                    [--hidden] [--propose] [--dry-run] [--preview out.png] [--targets-out rings.json]

The library is a folder of PNGs (default ~/Documents/L2D Projects/stickers, or LITHE_STICKERS_DIR,
or --library), in sub-folders by set; a sticker's id is its path without .png. A <name>.json beside
each holds its anchor, tags, edge colour and nipple ring. Neither Lithe nor this plugin ships art.

  capture  cut a sticker from a PNG (pixels) or a rig (rig pixels: a render of the region, or with
           --layer that layer's own texture). --ellipse keeps an ellipse with a soft edge; --key takes
           a flat white or black backdrop out where it touches the crop's border (a white highlight
           inside stays). The edge colour is recorded so placing can match skin tone; --edge gives it
           when the PNG's own alpha already cuts tight to the feature (an areola, say). --ring stores
           a nipple's radius and areola (source pixels) so placing can hand mesh-ring targets on.
  place    bake (default): drawn into the layer's texture; several stickers in --spec go in one batch
           from one source image, so a pair is reviewed and lands together. --no-clip lets it reach
           past the layer's outline (only inside the layer's image: widen the layer first if not).
           layer: a new layer above the host on the same bones, meshed and weighted like the host
           where it lands, so it follows; toggle it, tint it, blend it (--blend multiply for ink).
           --tone (default 0.7) shifts its colours toward the surface it lands on.
           --warp reshapes it: { "cols": 3, "rows": 3, "points": [[x, y], ...] }, control points over
           the sticker's own box in its own pixels (row by row, before scale, turn and mirror);
           move them from the even grid to bend it. "at" is where the bent anchor lands.
           --propose queues it for Studio review instead of applying.
  spec     { "placements": [ { "sticker": "nipples/a", "layer": "breast_l", "at": [1114, 770], "scale": 1,
             "rotate": 0, "flip": false, "warp": { "cols": 3, "rows": 3, "points": [...] }, "tone": 0.7, "clip": true }, ... ] }

Studio: the Stickers tab. Drag a sticker onto the canvas, then move it, scale and turn it with its
handles, mirror it, and reshape it with the grid; "Merge into layer" or "Merge to new layer".`;

export function activate(host: PluginHost): LithePlugin {
  if (typeof host.applyOps !== 'function') throw new Error(`needs a newer Lithe (this one is ${host.version}: it has no host.applyOps)`);
  const library = (dir?: unknown) => libraryDir(str(dir));
  const place = (rigPath: string, input: Record<string, unknown>) => placeStickers(host, rigPath, library(input.library), placementsOf(input), {
    mode: modeOf(input.mode), propose: bool(input.propose), dryRun: bool(input.dryRun), title: str(input.title), name: str(input.name),
    blend: blendOf(input.blend), hidden: bool(input.hidden), preview: bool(input.preview),
  });
  const listing = (input: Record<string, unknown>) => listStickers(library(input.library), { tags: listOf(input.tags), prefix: str(input.set) })
    .map(({ id, width, height, meta }) => ({ id, width, height, ...meta }));
  return {
    commands: [{
      name: 'sticker',
      summary: 'A gallery of cut-outs (nipples, tattoos, marks, fluids) to drop onto layers, baked in or as a layer that follows.',
      help: HELP,
      flags: { library: 'string', tags: 'string', name: 'string', rect: 'string', ellipse: 'string', layer: 'string', key: 'string', feather: 'string',
        anchor: 'string', edge: 'string', ring: 'string', warp: 'string', note: 'string', replace: 'boolean', sticker: 'string', at: 'string', scale: 'string', rotate: 'string',
        flip: 'boolean', opacity: 'string', tone: 'string', 'no-clip': 'boolean', mode: 'string', blend: 'string', hidden: 'boolean', propose: 'boolean',
        spec: 'string', preview: 'string', 'targets-out': 'string', set: 'string' },
      run({ args, values }) {
        const [sub, a] = args;
        if (sub === 'list') {
          const items = listing(values);
          return { report: { library: library(values.library), stickers: items },
            text: items.length ? items.map((s) => `${s.id}  ${s.width}x${s.height}${s.tags?.length ? `  [${s.tags.join(', ')}]` : ''}${s.ring ? '  ring' : ''}`).join('\n')
              : `no stickers in ${library(values.library)} yet (capture some)` };
        }
        if (sub === 'capture') {
          const sticker = captureSticker(host, library(values.library), captureOf({ ...values, from: a }));
          return { report: sticker, text: `saved ${sticker.id} (${sticker.width}x${sticker.height}) to ${sticker.path}` };
        }
        if (sub === 'place') {
          const rigPath = a ?? fail('sticker place needs a rig.json path');
          const spec = str(values.spec) ? JSON.parse(readFileSync(resolve(str(values.spec)!), 'utf8')) as Record<string, unknown> : {};
          const input: Record<string, unknown> = { ...values, ...spec, clip: values['no-clip'] ? false : undefined,
            dryRun: values['dry-run'], preview: !!values.preview };
          const results = place(rigPath, input);
          if (str(values.preview) && results[0].preview) writeFileSync(resolve(str(values.preview)!), results[0].preview);
          const rings = results.flatMap((r) => r.rings);
          if (str(values['targets-out']) && rings.length) writeFileSync(resolve(str(values['targets-out'])!), `${JSON.stringify(rings, null, 2)}\n`);
          return { report: results.map(({ preview, ...r }) => r), text: results.map(resultLine).join('\n') };
        }
        return fail(`unknown sticker action "${sub ?? ''}"; see "l2d help sticker"`);
      },
    }],
    mcpTools: ({ safePath, optPath, asString, jsonResult }) => [{
      definition: {
        name: 'sticker',
        description:
          'A gallery of cut-outs (nipples, tattoos, marks, fluids, decals) the user keeps in a library folder, to drop onto a layer. ' +
          'action "list": the stickers (id, size, tags, anchor, ring). "capture": cut one from a PNG (pixels) or a rig.json (rig pixels: a render of the region, or "layer"\'s own texture), ' +
          'with "ellipse" [cx, cy, rx, ry, angle?] and/or "rect", "key" white|black to take a flat backdrop out, "feather", "edge" [r, g, b] (the skin around the feature, when the PNG’s alpha already cuts tight to it), "ring" { nippleRadius, areola: { rx, ry, angle } } for nipples. ' +
          '"place": "placements" [{ sticker, layer, at: [x, y] rig px, scale?, rotate? deg, flip?, warp? { cols, rows, points: [[x, y], ...] } (reshape: control points over the sticker’s own box in its own pixels, row by row, before scale/turn/mirror; at is where the bent anchor lands), opacity?, feather?, tone? 0..1 (default 0.7, match the skin), clip? (default true) }]. ' +
          'mode "bake" (default) paints them into the layers in one batch from one source image (place a matched pair together); "layer" adds each as a layer above its host on the same bones, weighted like the host there, so it follows (toggle, tint, blend "multiply" for ink). ' +
          'propose: true queues it for Studio review (do this unless told to apply); dryRun checks. Results carry warnings (parts outside the layer, clipped) and "rings": mesh-ring targets for nipple stickers.',
        inputSchema: {
          type: 'object',
          properties: {
            action: { type: 'string', enum: ['list', 'capture', 'place'] },
            rigPath: { type: 'string', description: 'place: the project rig.json.' },
            library: { type: 'string', description: 'Library folder (default ~/Documents/L2D Projects/stickers).' },
            tags: { type: 'array', items: { type: 'string' } },
            from: { type: 'string', description: 'capture: a PNG or rig.json.' },
            name: { type: 'string', description: 'capture: the sticker id set/name. place, layer mode: the new layer name.' },
            rect: { type: 'array', items: { type: 'number' } },
            ellipse: { type: 'array', items: { type: 'number' } },
            layer: { type: 'string', description: 'capture: cut from this layer\'s texture.' },
            key: { type: 'string', enum: ['white', 'black', 'none'] },
            feather: { type: 'number' },
            anchor: { type: 'array', items: { type: 'number' } },
            edge: { type: 'array', items: { type: 'number' }, description: 'capture: [r, g, b] of the skin around the feature.' },
            ring: { type: 'object' },
            note: { type: 'string' },
            replace: { type: 'boolean' },
            placements: { type: 'array', items: { type: 'object' } },
            mode: { type: 'string', enum: ['bake', 'layer'] },
            blend: { type: 'string', enum: [...BLEND_MODES] },
            hidden: { type: 'boolean' },
            propose: { type: 'boolean' },
            dryRun: { type: 'boolean' },
            title: { type: 'string' },
          },
          required: ['action'],
        },
      },
      handler: (args, ctx) => {
        const action = asString(args.action, 'action');
        const lib = optPath(ctx, args.library, 'library');
        if (action === 'list') return jsonResult({ library: library(lib), stickers: listing({ ...args, library: lib }) });
        if (action === 'capture') {
          const from = safePath(ctx, args.from, 'from');
          return jsonResult({ ok: true, sticker: captureSticker(host, library(lib), captureOf({ ...args, from })) });
        }
        if (action === 'place') {
          const rigPath = safePath(ctx, args.rigPath, 'rigPath');
          const results = place(rigPath, { ...args, library: lib, preview: true });
          const content: { type: string; text?: string; data?: string; mimeType?: string }[] = [
            { type: 'text', text: JSON.stringify({ ok: true, results: results.map(({ preview, ...r }) => r) }, null, 2) },
          ];
          for (const r of results) if (r.preview) content.push({ type: 'image', data: r.preview.toString('base64'), mimeType: 'image/png' });
          return { content } as ReturnType<typeof jsonResult>;
        }
        return jsonResult({ ok: false, error: `unknown action "${action}"` }, true);
      },
    }],
    studioRoutes: [
      {
        name: 'stickers/list',
        handle: ({ body }) => listStickers(libraryDir()).filter((s) => !str(body.tag) || s.meta.tags?.includes(str(body.tag)!) || s.id.split('/').includes(str(body.tag)!))
          .map((s) => {
            let thumb = '';
            try { thumb = `data:image/png;base64,${encodePng(thumbnail(decodePng(readFileSync(s.path)), 96)).toString('base64')}`; } catch { /* unreadable: no thumbnail */ }
            return { id: s.id, width: s.width, height: s.height, tags: s.meta.tags ?? [], ring: !!s.meta.ring, set: s.meta.set, thumb };
          }),
      },
      {
        name: 'stickers/context',
        handle: ({ rigPath }) => {
          const rig = host.readRig(rigPath);
          const pins = loadReviewStore(rigPath).annotations.filter((a) => a.status === 'open')
            .map((a) => ({ id: a.id, text: a.text, point: a.point, region: a.region, layers: a.layers }));
          return { library: libraryDir(), layers: rig.layers.map((l) => l.name).reverse(), pins };
        },
      },
      {
        name: 'stickers/place',
        writes: true,
        handle: ({ rigPath, body }) => {
          // A placement at a note: the note's point, carried back to setup pose through the layer.
          const placements = Array.isArray(body.placements) ? (body.placements as Record<string, unknown>[]).map((p) => {
            const note = str(p.pin) ? noteOf(rigPath, str(p.pin)!) : undefined;
            if (!note?.point) return p;
            return { ...p, at: setupPointOf(host, rigPath, str(p.layer) ?? fail('needs layer'), note.point, note.anim, note.time) };
          }) : body.placements;
          return place(rigPath, { ...body, placements, propose: body.propose !== false, library: undefined }).map(({ preview, ...r }) => r);
        },
      },
      {
        // Full-size pixels for the canvas, with what dragging it needs.
        name: 'stickers/image',
        handle: ({ body }) => {
          const { sticker, img } = readSticker(libraryDir(), str(body.id) ?? fail('needs id'));
          return { id: sticker.id, width: img.width, height: img.height, anchor: sticker.meta.anchor ?? [img.width / 2, img.height / 2],
            png: `data:image/png;base64,${encodePng(img).toString('base64')}` };
        },
      },
      {
        // The topmost layer under a setup-pose point (what a drop lands on).
        name: 'stickers/hit',
        handle: ({ rigPath, body }) => {
          const at = nums(body.at, 2, 'at must be [x, y]') as [number, number];
          return { layers: layersAt(rigPath, host.readRig(rigPath), at) };
        },
      },
      {
        // What merging would put on the canvas now (reshape, tone, feather, clip), drawn where it lands.
        name: 'stickers/preview',
        handle: ({ rigPath, body }) => {
          const p = placementOf(body.placement as Record<string, unknown> ?? fail('needs placement'), 'placement');
          const r = previewPlacement(host, rigPath, libraryDir(), p, modeOf(body.mode) ?? 'bake');
          return { rect: r.rect, warnings: r.warnings, png: `data:image/png;base64,${encodePng(r.img).toString('base64')}` };
        },
      },
      {
        // Studio's drag-and-drop: the user placed it and pressed Merge, so it applies (backed up).
        name: 'stickers/merge',
        writes: true,
        handle: ({ rigPath, body }) => place(rigPath, { ...body, propose: false, library: undefined }).map(({ preview, ...r }) => r),
      },
      {
        // Undo a merge: a baked one from its paint backup, a new layer by removing it (and its image).
        name: 'stickers/undo',
        writes: true,
        handle: ({ rigPath, body }) => {
          if (str(body.layerName)) {
            const name = str(body.layerName)!;
            const rig = host.readRig(rigPath);
            const layer = rig.layers.find((l) => l.name === name) ?? fail(`no layer "${name}" (already gone?)`);
            const applied = host.applyOps(rigPath, [{ op: 'remove-layer', name } as never]);
            try { rmSync(resolve(dirname(rigPath), layer.image), { force: true }); } catch { /* keep the file */ }
            return { undone: 'layer', backupId: applied.backupId };
          }
          const restored = revertTexturePaint(rigPath, str(body.backupId) ?? fail('needs backupId or layerName'));
          return { undone: 'bake', restored: restored.restored };
        },
      },
      {
        name: 'stickers/capture',
        handle: ({ rigPath, body }) => {
          // A note's region, moved back to setup pose (where the capture renders) by its centre's shift.
          const note = str(body.pin) ? noteOf(rigPath, str(body.pin)!) : undefined;
          if (!note?.region) return captureSticker(host, libraryDir(), captureOf({ ...body, from: rigPath }));
          const [x, y, w, h] = note.region;
          const on = str(body.layer) ?? note.layers?.[0];
          const centre: [number, number] = [x + w / 2, y + h / 2];
          const [sx, sy] = on ? setupPointOf(host, rigPath, on, centre, note.anim, note.time) : centre;
          const region = body.ellipse !== undefined ? { ellipse: [sx, sy, w / 2, h / 2] } : { rect: [sx - w / 2, sy - h / 2, w, h] };
          return captureSticker(host, libraryDir(), captureOf({ ...body, ...region, from: rigPath }));
        },
      },
    ],
  };
}

