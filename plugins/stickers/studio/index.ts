// Stickers plugin, Studio part: the "Stickers" tab. Drag a sticker from the gallery onto the canvas;
// move it, scale and turn it with its handles, mirror it, reshape it with a grid; then merge it into
// the layer under it or onto a new layer that follows that layer. The canvas shows the setup pose
// while one is being placed, and what it shows is what merging writes (the server makes the preview).
// Older Studio builds (no canvas tools) keep the note-or-coordinates form, which proposes for review.
// "Capture" cuts a new sticker from an open note's region.

import type { StudioCanvasTool, StudioPluginApi } from '@lithe/app/studioPlugins';
import { warpPixels, type Pixels, type Point } from '../src/warp';
import {
  corners, grid, inside, moveBy, moveNode, nodes, outline, resetShape, rotateBy, scaleBy, toRig, turnHandle, warpToSend, type Draft,
} from './draft';

interface Item { id: string; width: number; height: number; tags: string[]; ring: boolean; thumb: string }
interface Pin { id: string; text: string; point?: [number, number]; region?: [number, number, number, number]; layers?: string[] }
interface Context { library: string; layers: string[]; pins: Pin[] }
interface Placed { mode: string; file: string; batch?: { id: string }; warnings: string[]; rings: unknown[]; layerName?: string; backupId?: string }
interface Full { id: string; width: number; height: number; anchor: Point; png: string }

const DRAG_TYPE = 'application/x-lithe-sticker';

const CSS = `
.stk-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(72px, 1fr)); gap: 6px; max-height: 34vh; overflow: auto; margin: 6px 0; }
.stk-cell { border: 1px solid var(--line, #333); border-radius: 6px; padding: 3px; cursor: grab; text-align: center; font-size: 10px;
  background: repeating-conic-gradient(#8884 0 25%, transparent 0 50%) 0 0 / 12px 12px; overflow-wrap: anywhere; user-select: none; }
.stk-cell img { max-width: 100%; max-height: 64px; display: block; margin: 0 auto 2px; pointer-events: none; }
.stk-cell.on { outline: 2px solid var(--accent, #6cf); }
.stk-form { display: grid; grid-template-columns: auto 1fr; gap: 4px 8px; align-items: center; font-size: 12px; }
.stk-form input, .stk-form select { width: 100%; box-sizing: border-box; }
.stk-row { display: flex; gap: 6px; margin-top: 8px; flex-wrap: wrap; }
.stk-row button.on { outline: 2px solid var(--accent, #6cf); }
.stk-note { font-size: 11px; opacity: .8; margin: 4px 0; white-space: pre-wrap; }
.stk-warn { color: var(--amber, #e6a23c); }
.stk-draft { border: 1px solid var(--accent, #6cf); border-radius: 6px; padding: 6px; margin: 6px 0; }
details.stk-cap { margin-top: 10px; font-size: 12px; }
.stk-dropping { outline: 2px dashed var(--accent, #6cf); outline-offset: -4px; }
`;

function el<K extends keyof HTMLElementTagNameMap>(tag: K, props: Partial<HTMLElementTagNameMap[K]> = {}, ...children: (Node | string)[]): HTMLElementTagNameMap[K] {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...children);
  return node;
}

function field(form: HTMLElement, label: string, input: HTMLElement, title?: string): void {
  const l = el('label', { textContent: label });
  if (title) l.title = title;
  form.append(l, input);
}

const numberInput = (value: string, step = '0.1') => el('input', { type: 'number', value, step });
const errorText = (e: unknown) => String((e as Error)?.message ?? e);

function loadImage(src: string): Promise<HTMLImageElement> {
  return new Promise((ok, no) => {
    const img = new Image();
    img.onload = () => ok(img);
    img.onerror = () => no(new Error('could not load the sticker image'));
    img.src = src;
  });
}

function pixelsOf(img: HTMLImageElement): ImageData {
  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const ctx = c.getContext('2d')!;
  ctx.drawImage(img, 0, 0);
  return ctx.getImageData(0, 0, c.width, c.height);
}

function canvasOf(px: Pixels): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = px.width; c.height = px.height;
  c.getContext('2d')!.putImageData(px as ImageData, 0, 0);
  return c;
}

export function register(studio: StudioPluginApi): void {
  const style = document.createElement('style');
  style.textContent = CSS;
  document.head.append(style);

  studio.addTab({
    id: 'stickers',
    label: 'Stickers',
    title: 'Drag cut-outs from your sticker library onto the canvas',
    mount(root) {
      const canvas = studio.canvas;
      let items: Item[] = [];
      let picked: string | undefined;
      let context: Context = { library: '', layers: [], pins: [] };
      let pinAt = '';
      const fullCache = new Map<string, Promise<{ full: Full; img: HTMLImageElement; pixels: ImageData }>>();

      const filter = el('input', { placeholder: 'Filter by name or tag', type: 'search' });
      const grid_ = el('div', { className: 'stk-grid' });
      const where = el('div', { className: 'stk-note' });
      const status = el('div', { className: 'stk-note' });
      const say = (text: string, warn = false) => { status.textContent = text; status.classList.toggle('stk-warn', warn); };

      // --- The sticker being placed on the canvas ---
      const dLayer = el('select');
      const dScale = numberInput('1', '0.05');
      const dTurn = numberInput('0', '1');
      const dTone = numberInput('0.7', '0.05');
      const dFeather = numberInput('0', '0.5');
      const dOpacity = numberInput('1', '0.05');
      const dClip = el('input', { type: 'checkbox', checked: true });
      const dBlend = el('select');
      for (const b of ['normal', 'multiply', 'screen', 'additive']) dBlend.append(el('option', { value: b, textContent: b }));
      const dHidden = el('input', { type: 'checkbox' });
      const dForm = el('div', { className: 'stk-form' });
      field(dForm, 'Layer', dLayer, 'The layer it merges into, or the one a new layer follows');
      field(dForm, 'Scale', dScale, 'Or drag a corner handle');
      field(dForm, 'Turn °', dTurn, 'Or drag the round handle (Shift: 15° steps)');
      field(dForm, 'Match tone', dTone, '0..1: shift its colours toward the skin it lands on');
      field(dForm, 'Feather px', dFeather, 'Extra soft edge');
      field(dForm, 'Opacity', dOpacity);
      field(dForm, 'Clip to layer', dClip, "Merge into layer: stay inside the layer's opaque pixels");
      field(dForm, 'New layer blend', dBlend, 'Merge to new layer: multiply suits ink and tattoos');
      field(dForm, 'New layer hidden', dHidden, 'Merge to new layer: start hidden (a clip, parameter or the game shows it)');
      const mirror = el('button', { textContent: 'Mirror', title: 'Flip left-right' });
      const reshape = el('button', { textContent: 'Reshape', title: 'Show a grid: drag its points to bend the sticker' });
      const unshape = el('button', { textContent: 'Reset shape' });
      const mergeInto = el('button', { textContent: 'Merge into layer', title: 'Paint it into the layer (Enter)' });
      const mergeNew = el('button', { textContent: 'Merge to new layer', title: 'A new layer above it, on the same bones, so it moves with it' });
      const cancel = el('button', { textContent: 'Cancel', title: 'Esc' });
      const dTitle = el('div', { className: 'stk-note' });
      const dStatus = el('div', { className: 'stk-note' });
      const draftBox = el('div', { className: 'stk-draft', hidden: true }, dTitle, dForm,
        el('div', { className: 'stk-row' }, mirror, reshape, unshape),
        el('div', { className: 'stk-row' }, mergeInto, mergeNew, cancel), dStatus);
      const undo = el('button', { textContent: 'Undo last merge', hidden: true });

      // --- Older Studio (no canvas tools), or placing for review: by note or coordinates ---
      const layer = el('select');
      const pin = el('select');
      const at = el('input', { placeholder: 'x, y (rig px)' });
      const scale = numberInput('1');
      const rotate = numberInput('0', '1');
      const flip = el('input', { type: 'checkbox' });
      const tone = numberInput('0.7');
      const feather = numberInput('0', '0.5');
      const opacity = numberInput('1');
      const clip = el('input', { type: 'checkbox', checked: true });
      const mode = el('select');
      mode.append(el('option', { value: 'bake', textContent: 'Bake into the layer' }), el('option', { value: 'layer', textContent: 'Own layer (follows it)' }));
      const blend = el('select');
      for (const b of ['normal', 'multiply', 'screen', 'additive']) blend.append(el('option', { value: b, textContent: b }));
      const hidden = el('input', { type: 'checkbox' });
      const form = el('div', { className: 'stk-form' });
      field(form, 'Layer', layer, 'The layer it lands on');
      field(form, 'At note', pin, "An open canvas note: the sticker's anchor lands on its point");
      field(form, 'or at', at);
      field(form, 'Scale', scale);
      field(form, 'Turn °', rotate);
      field(form, 'Mirror', flip);
      field(form, 'Match tone', tone, "0..1: shift its colours toward the skin it lands on");
      field(form, 'Feather px', feather);
      field(form, 'Opacity', opacity);
      field(form, 'Mode', mode);
      field(form, 'Clip to layer', clip, 'Bake: stay inside the layer\'s opaque pixels');
      field(form, 'Blend', blend, 'Own layer: multiply suits ink and tattoos');
      field(form, 'Start hidden', hidden, 'Own layer: hidden until a clip, parameter or the game shows it');
      const syncMode = () => { const own = mode.value === 'layer'; clip.disabled = own; blend.disabled = !own; hidden.disabled = !own; };
      mode.addEventListener('change', syncMode);
      syncMode();
      const propose = el('button', { textContent: 'Propose', title: 'Queue it for review (approve it in the Review panel)' });
      const byNote = el('details', { className: 'stk-cap', open: !canvas },
        el('summary', { textContent: canvas ? 'Place at a note, for review' : 'Place' }), form, el('div', { className: 'stk-row' }, propose));
      const reload = el('button', { textContent: 'Reload' });

      // --- Capture from an open note's region ---
      const capPin = el('select');
      const capName = el('input', { placeholder: 'set/name' });
      const capKey = el('select');
      for (const k of ['none', 'white', 'black']) capKey.append(el('option', { value: k, textContent: k }));
      const capEllipse = el('input', { type: 'checkbox', checked: true });
      const capFeather = numberInput('2', '0.5');
      const capLayer = el('select');
      const capTags = el('input', { placeholder: 'tags, comma separated' });
      const capForm = el('div', { className: 'stk-form' });
      field(capForm, 'From note', capPin, "Cut the region of this open canvas note");
      field(capForm, 'Name', capName);
      field(capForm, 'Layer', capLayer, 'Cut from this layer only (empty: what the canvas shows there)');
      field(capForm, 'Ellipse', capEllipse, 'Keep the ellipse inside the region');
      field(capForm, 'Feather px', capFeather);
      field(capForm, 'Key backdrop', capKey);
      field(capForm, 'Tags', capTags);
      const capture = el('button', { textContent: 'Capture' });
      const cap = el('details', { className: 'stk-cap' }, el('summary', { textContent: 'Capture a sticker' }), capForm, el('div', { className: 'stk-row' }, capture));

      const hint = el('div', { className: 'stk-note', textContent: canvas
        ? 'Drag a sticker onto the canvas. Then drag it to move, a corner to scale, the round handle to turn.'
        : 'This Studio is too old to drag stickers onto the canvas: place them by note or x, y below.' });
      root.append(filter, grid_, hint, draftBox, el('div', { className: 'stk-row' }, undo, reload), status, byNote, cap, where);

      const full = (id: string) => {
        let p = fullCache.get(id);
        if (!p) {
          p = studio.route<Full>('stickers/image', { id }).then(async (f) => {
            const img = await loadImage(f.png);
            return { full: f, img, pixels: pixelsOf(img) };
          });
          p.catch(() => fullCache.delete(id));
          fullCache.set(id, p);
        }
        return p;
      };

      // ---------------------------------------------------------------- the canvas tool
      interface Active { id: string; d: Draft; img: HTMLImageElement; pixels: ImageData; reshaping: boolean }
      let active: Active | undefined;
      let bentCache: { key: string; canvas: HTMLCanvasElement; anchor: Point } | undefined;
      let preview: { key: string; img: HTMLImageElement; rect: [number, number, number, number] } | undefined;
      let dragging: { kind: 'move' | 'scale' | 'turn' | 'node'; id: number; start: Point; d0: Draft; node?: number } | undefined;
      let previewTimer: number | undefined;
      let previewSeq = 0;
      let lastMerge: { backupId?: string; layerName?: string; what: string } | undefined;
      let viewScale = 1, viewRatio = 1;

      const placementOf = (a: Active) => ({
        sticker: a.id, layer: dLayer.value, at: a.d.at.map((v) => +v.toFixed(2)), scale: +a.d.scale.toFixed(4), rotate: a.d.rotate, flip: a.d.flip,
        ...(warpToSend(a.d) ? { warp: warpToSend(a.d) } : {}),
        tone: Number(dTone.value), feather: Number(dFeather.value), opacity: Number(dOpacity.value), clip: dClip.checked,
      });
      const previewKey = (a: Active) => JSON.stringify(placementOf(a));

      const schedulePreview = () => {
        if (previewTimer !== undefined) window.clearTimeout(previewTimer);
        previewTimer = window.setTimeout(async () => {
          previewTimer = undefined;
          if (!active || dragging || !dLayer.value) return;
          const a = active, key = previewKey(a), seq = ++previewSeq;
          try {
            const r = await studio.route<{ rect: [number, number, number, number]; warnings: string[]; png: string }>('stickers/preview',
              { placement: placementOf(a), mode: dClip.checked ? 'bake' : 'layer' });
            if (seq !== previewSeq || active !== a) return;
            preview = { key, img: await loadImage(r.png), rect: r.rect };
            dStatus.textContent = r.warnings.map((w) => `⚠ ${w}`).join('\n');
            dStatus.classList.toggle('stk-warn', r.warnings.length > 0);
            canvas?.redraw();
          } catch (e) { if (seq === previewSeq) { dStatus.textContent = errorText(e); dStatus.classList.add('stk-warn'); } }
        }, 180);
      };

      const changed = () => {
        if (!active) return;
        dScale.value = String(+active.d.scale.toFixed(3));
        dTurn.value = String(+active.d.rotate.toFixed(1));
        mirror.classList.toggle('on', active.d.flip);
        reshape.classList.toggle('on', active.reshaping);
        unshape.disabled = !warpToSend(active.d);
        canvas?.redraw();
        schedulePreview();
      };

      const bent = (a: Active) => {
        const w = warpToSend(a.d);
        if (!w) return undefined;
        const key = JSON.stringify(w);
        if (bentCache?.key !== key) {
          const r = warpPixels(a.pixels, a.d.anchor, w, (width, height) => new ImageData(width, height));
          bentCache = { key, canvas: canvasOf(r.img), anchor: r.anchor };
        }
        return bentCache;
      };

      const handlePx = () => 7 * viewRatio / viewScale; // rig pixels for 7 CSS pixels

      const tool: StudioCanvasTool = {
        draw(ctx, view) {
          viewScale = view.scale; viewRatio = view.ratio;
          const a = active;
          if (!a) return;
          const d = a.d;
          const u = view.ratio / view.scale; // rig pixels per CSS pixel
          if (preview && preview.key === previewKey(a) && !dragging) {
            ctx.drawImage(preview.img, preview.rect[0], preview.rect[1], preview.rect[2], preview.rect[3]);
          } else {
            ctx.save();
            ctx.globalAlpha = Math.max(0, Math.min(1, Number(dOpacity.value) || 1));
            ctx.translate(d.at[0], d.at[1]);
            ctx.rotate(d.rotate * Math.PI / 180);
            ctx.scale(d.scale * (d.flip ? -1 : 1), d.scale);
            const b = bent(a);
            if (b) ctx.drawImage(b.canvas, -b.anchor[0], -b.anchor[1]);
            else ctx.drawImage(a.img, -d.anchor[0], -d.anchor[1]);
            ctx.restore();
          }
          // Outline and handles, in screen-sized strokes.
          ctx.lineWidth = 1.5 * u;
          const ring = outline(d);
          ctx.setLineDash([5 * u, 4 * u]);
          ctx.strokeStyle = 'rgba(0,0,0,.8)';
          ctx.beginPath(); ring.forEach((p, i) => (i ? ctx.lineTo(p[0], p[1]) : ctx.moveTo(p[0], p[1]))); ctx.closePath(); ctx.stroke();
          ctx.lineDashOffset = 4.5 * u; ctx.strokeStyle = 'rgba(120,200,255,.95)'; ctx.stroke();
          ctx.setLineDash([]); ctx.lineDashOffset = 0;
          const h = handlePx();
          const dot = (p: Point, round: boolean, fill: string) => {
            ctx.beginPath();
            if (round) ctx.arc(p[0], p[1], h * 0.8, 0, Math.PI * 2); else ctx.rect(p[0] - h * 0.7, p[1] - h * 0.7, h * 1.4, h * 1.4);
            ctx.fillStyle = fill; ctx.fill(); ctx.strokeStyle = '#000'; ctx.lineWidth = u; ctx.stroke();
          };
          if (a.reshaping) {
            const g = grid(d), n = nodes(d);
            ctx.strokeStyle = 'rgba(120,200,255,.6)'; ctx.lineWidth = u;
            for (let r = 0; r < g.rows; r++) for (let c = 0; c < g.cols; c++) {
              const p = n[r * g.cols + c];
              if (c + 1 < g.cols) { const q = n[r * g.cols + c + 1]; ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke(); }
              if (r + 1 < g.rows) { const q = n[(r + 1) * g.cols + c]; ctx.beginPath(); ctx.moveTo(p[0], p[1]); ctx.lineTo(q[0], q[1]); ctx.stroke(); }
            }
            n.forEach((p) => dot(p, true, '#ffd23f'));
          } else {
            corners(d).forEach((p) => dot(p, false, '#fff'));
            const t = turnHandle(d, 22 * u);
            const top = corners(d);
            ctx.strokeStyle = 'rgba(255,255,255,.8)'; ctx.lineWidth = u;
            ctx.beginPath(); ctx.moveTo((top[0][0] + top[1][0]) / 2, (top[0][1] + top[1][1]) / 2); ctx.lineTo(t[0], t[1]); ctx.stroke();
            dot(t, true, '#7fd1ff');
          }
          // The anchor.
          ctx.strokeStyle = '#ff4fa3'; ctx.lineWidth = 1.5 * u;
          ctx.beginPath(); ctx.moveTo(d.at[0] - 5 * u, d.at[1]); ctx.lineTo(d.at[0] + 5 * u, d.at[1]);
          ctx.moveTo(d.at[0], d.at[1] - 5 * u); ctx.lineTo(d.at[0], d.at[1] + 5 * u); ctx.stroke();
        },
        pointerDown(id, p, event) {
          const a = active;
          if (!a) return false;
          const d = a.d, h = handlePx() * 1.6;
          const near = (q: Point) => Math.hypot(q[0] - p[0], q[1] - p[1]) <= h;
          if (a.reshaping) {
            const n = nodes(d);
            let best = -1, bestD = Infinity;
            n.forEach((q, i) => { const dd = Math.hypot(q[0] - p[0], q[1] - p[1]); if (dd < bestD) { bestD = dd; best = i; } });
            if (best >= 0 && bestD <= h) { dragging = { kind: 'node', id, start: p, d0: d, node: best }; return true; }
          } else {
            if (near(turnHandle(d, 22 * viewRatio / viewScale))) { dragging = { kind: 'turn', id, start: p, d0: d }; return true; }
            if (corners(d).some(near)) { dragging = { kind: 'scale', id, start: p, d0: d }; return true; }
          }
          if (inside(outline(d), p)) { dragging = { kind: 'move', id, start: p, d0: d }; return true; }
          void event;
          return false;
        },
        pointerMove(id, p, event) {
          if (!active || !dragging || dragging.id !== id) return false;
          const g = dragging;
          if (g.kind === 'move') active.d = moveBy(g.d0, g.start, p, g.d0.at);
          else if (g.kind === 'scale') active.d = scaleBy(g.d0, g.start, p);
          else if (g.kind === 'turn') active.d = rotateBy(g.d0, g.start, p, event.shiftKey);
          else if (g.kind === 'node' && g.node !== undefined) active.d = moveNode(g.d0, g.node, p);
          changed();
          return true;
        },
        pointerUp(id) {
          if (!dragging || dragging.id !== id) return false;
          dragging = undefined;
          changed();
          return true;
        },
        key(event) {
          if (!active) return false;
          if (event.key === 'Enter') { void merge('bake'); return true; }
          if (event.key === 'Escape' || event.key === 'Delete') { stop(); return true; }
          const step = event.shiftKey ? 10 : 1;
          const nudge = ({ ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] } as Record<string, number[]>)[event.key];
          if (nudge && !event.ctrlKey && !event.metaKey) { active.d = { ...active.d, at: [active.d.at[0] + nudge[0], active.d.at[1] + nudge[1]] }; changed(); return true; }
          return false;
        },
        ended() {
          active = undefined; dragging = undefined; preview = undefined; bentCache = undefined;
          draftBox.hidden = true;
        },
      };

      const stop = () => canvas?.end(tool);

      const start = async (id: string, point: Point) => {
        if (!canvas) return;
        try {
          const [{ full: f, img, pixels }, hit] = await Promise.all([full(id), studio.route<{ layers: string[] }>('stickers/hit', { at: point })]);
          if (!canvas.begin(tool)) return;
          active = { id, img, pixels, reshaping: false, d: { width: f.width, height: f.height, anchor: f.anchor, at: point, scale: 1, rotate: 0, flip: false } };
          preview = undefined; bentCache = undefined;
          if (hit.layers[0]) dLayer.value = hit.layers[0];
          dTitle.textContent = `${id}${hit.layers[0] ? ` on ${hit.layers[0]}` : ''}`;
          dStatus.textContent = hit.layers.length ? '' : 'No layer with paint under it: pick the layer above.';
          dStatus.classList.toggle('stk-warn', !hit.layers.length);
          draftBox.hidden = false;
          picked = id; draw();
          changed();
        } catch (e) { say(errorText(e), true); }
      };

      const merge = async (how: 'bake' | 'layer') => {
        const a = active;
        if (!a) return;
        if (!dLayer.value) { dStatus.textContent = 'Pick a layer first.'; return; }
        if (studio.unsaved()) { dStatus.textContent = 'Save or discard your other edits first: merging writes the saved project.'; dStatus.classList.add('stk-warn'); return; }
        const button = how === 'bake' ? mergeInto : mergeNew;
        studio.ui.setDisabled(button, 'Merging…');
        try {
          const placed = await studio.route<Placed[]>('stickers/merge', {
            placements: [placementOf(a)], mode: how, ...(how === 'layer' ? { blend: dBlend.value, hidden: dHidden.checked } : {}),
          });
          const r = placed[0];
          lastMerge = how === 'layer' ? { layerName: r.layerName, what: `layer ${r.layerName}` } : { backupId: r.backupId, what: `${a.id} in ${dLayer.value}` };
          undo.hidden = !lastMerge.layerName && !lastMerge.backupId;
          stop();
          say([how === 'layer' ? `Added layer ${r.layerName}.` : `Merged ${a.id} into ${dLayer.value}.`,
            ...r.warnings.map((w) => `⚠ ${w}`), ...(r.rings.length ? [`Nipple ring targets: ${JSON.stringify(r.rings)}`] : [])].join('\n'), r.warnings.length > 0);
          studio.toast(how === 'layer' ? `Sticker added as layer ${r.layerName}` : `Sticker merged into ${dLayer.value}`);
        } catch (e) { dStatus.textContent = errorText(e); dStatus.classList.add('stk-warn'); }
        finally { studio.ui.setDisabled(button, null); }
      };

      mirror.addEventListener('click', () => { if (active) { active.d = { ...active.d, flip: !active.d.flip }; changed(); } });
      reshape.addEventListener('click', () => { if (active) { active.reshaping = !active.reshaping; changed(); } });
      unshape.addEventListener('click', () => { if (active) { active.d = resetShape(active.d); changed(); } });
      mergeInto.addEventListener('click', () => void merge('bake'));
      mergeNew.addEventListener('click', () => void merge('layer'));
      cancel.addEventListener('click', stop);
      dScale.addEventListener('change', () => { const v = Number(dScale.value); if (active && v > 0) { active.d = { ...active.d, scale: v }; changed(); } });
      dTurn.addEventListener('change', () => { const v = Number(dTurn.value); if (active && Number.isFinite(v)) { active.d = { ...active.d, rotate: v }; changed(); } });
      for (const input of [dLayer, dTone, dFeather, dOpacity, dClip]) input.addEventListener('change', changed);
      undo.addEventListener('click', async () => {
        if (!lastMerge) return;
        if (studio.unsaved()) { say('Save or discard your other edits first.', true); return; }
        studio.ui.setDisabled(undo, 'Undoing…');
        try {
          await studio.route('stickers/undo', lastMerge.layerName ? { layerName: lastMerge.layerName } : { backupId: lastMerge.backupId });
          say(`Undid ${lastMerge.what}.`);
          lastMerge = undefined; undo.hidden = true;
        } catch (e) { say(errorText(e), true); }
        finally { studio.ui.setDisabled(undo, null); }
      });

      // Drops onto the canvas.
      if (canvas) {
        const area = canvas.element;
        const ours = (e: DragEvent) => !!e.dataTransfer?.types.includes(DRAG_TYPE);
        area.addEventListener('dragover', (e) => { if (!ours(e)) return; e.preventDefault(); e.dataTransfer!.dropEffect = 'copy'; area.classList.add('stk-dropping'); });
        area.addEventListener('dragleave', () => area.classList.remove('stk-dropping'));
        area.addEventListener('drop', (e) => {
          area.classList.remove('stk-dropping');
          if (!ours(e)) return;
          e.preventDefault();
          const id = e.dataTransfer!.getData(DRAG_TYPE);
          if (id) void start(id, canvas.clientToRig(e.clientX, e.clientY));
        });
      }

      // ---------------------------------------------------------------- gallery and forms
      const draw = () => {
        const q = filter.value.trim().toLowerCase();
        grid_.replaceChildren(...items.filter((s) => !q || s.id.toLowerCase().includes(q) || s.tags.some((t) => t.toLowerCase().includes(q))).map((s) => {
          const cell = el('div', { className: `stk-cell${s.id === picked ? ' on' : ''}`, title: `${s.id} ${s.width}x${s.height}${s.tags.length ? `\n${s.tags.join(', ')}` : ''}`, draggable: !!canvas },
            el('img', { src: s.thumb, alt: '' }), s.id.split('/').pop()!);
          cell.addEventListener('click', () => { picked = s.id; draw(); });
          cell.addEventListener('dragstart', (e) => {
            e.dataTransfer?.setData(DRAG_TYPE, s.id);
            e.dataTransfer?.setData('text/plain', s.id);
            if (e.dataTransfer) e.dataTransfer.effectAllowed = 'copy';
            void full(s.id); // start loading the full-size pixels
          });
          return cell;
        }));
        if (!items.length) grid_.append(el('div', { className: 'stk-note', textContent: `No stickers yet. Put PNGs in ${context.library || 'the library folder'} or capture one below.` }));
        propose.disabled = !picked;
      };

      const fillContext = () => {
        const keep = dLayer.value;
        dLayer.replaceChildren(...context.layers.map((n) => el('option', { value: n, textContent: n })));
        if (keep && context.layers.includes(keep)) dLayer.value = keep;
        layer.replaceChildren(...context.layers.map((n) => el('option', { value: n, textContent: n })));
        capLayer.replaceChildren(el('option', { value: '', textContent: '(canvas)' }), ...context.layers.map((n) => el('option', { value: n, textContent: n })));
        const withPoint = context.pins.filter((p) => p.point);
        pin.replaceChildren(el('option', { value: '', textContent: withPoint.length ? '(type x, y)' : '(no open notes)' }),
          ...withPoint.map((p) => el('option', { value: p.id, textContent: `${p.id}: ${p.text.slice(0, 30)}` })));
        capPin.replaceChildren(...context.pins.filter((p) => p.region).map((p) => el('option', { value: p.id, textContent: `${p.id}: ${p.text.slice(0, 30)}` })));
        capture.disabled = !capPin.options.length;
        where.textContent = `Library: ${context.library}`;
      };
      pin.addEventListener('change', () => {
        const p = context.pins.find((x) => x.id === pin.value);
        if (p?.point) {
          at.value = pinAt = p.point.map((v) => Math.round(v)).join(', ');
          const host = p.layers?.find((n) => context.layers.includes(n));
          if (host) layer.value = host;
        }
      });

      const load = async () => {
        try {
          [items, context] = await Promise.all([studio.route<Item[]>('stickers/list'), studio.route<Context>('stickers/context')]);
          fillContext();
          draw();
        } catch (e) { say(errorText(e), true); }
      };

      filter.addEventListener('input', draw);
      reload.addEventListener('click', () => { fullCache.clear(); void load(); });

      propose.addEventListener('click', async () => {
        const point = at.value.split(/[ ,]+/).filter(Boolean).map(Number);
        if (!picked) return;
        if (point.length !== 2 || point.some((n) => !Number.isFinite(n))) { say('Pick a note or type x, y in rig pixels.', true); return; }
        if (studio.unsaved()) { say('Save first: the sticker is placed on the saved project.', true); return; }
        studio.ui.setDisabled(propose, 'Placing…');
        try {
          const placed = await studio.route<Placed[]>('stickers/place', {
            placements: [{ sticker: picked, layer: layer.value, at: point, ...(pin.value && pinAt === at.value ? { pin: pin.value } : {}), scale: Number(scale.value), rotate: Number(rotate.value), flip: flip.checked,
              tone: Number(tone.value), feather: Number(feather.value), opacity: Number(opacity.value), clip: clip.checked }],
            mode: mode.value, blend: blend.value, hidden: hidden.checked, propose: true,
          });
          const r = placed[0];
          say([`Queued ${r.batch?.id ?? ''}: ${r.mode === 'layer' ? `new layer ${r.layerName}` : `baked into ${layer.value}`}. Approve it in Review.`,
            ...r.warnings.map((w) => `⚠ ${w}`), ...(r.rings.length ? [`Nipple ring targets: ${JSON.stringify(r.rings)}`] : [])].join('\n'), r.warnings.length > 0);
          studio.toast(`Sticker queued for review${r.batch ? ` (${r.batch.id})` : ''}`);
        } catch (e) { say(errorText(e), true); }
        finally { studio.ui.setDisabled(propose, null); }
      });

      capture.addEventListener('click', async () => {
        const p = context.pins.find((x) => x.id === capPin.value);
        if (!p?.region) return;
        const [x, y, w, h] = p.region;
        studio.ui.setDisabled(capture, 'Capturing…');
        try {
          const saved = await studio.route<{ id: string }>('stickers/capture', {
            pin: p.id, name: capName.value.trim(), key: capKey.value, feather: Number(capFeather.value), tags: capTags.value,
            ...(capLayer.value ? { layer: capLayer.value } : {}),
            ...(capEllipse.checked ? { ellipse: [x + w / 2, y + h / 2, w / 2, h / 2] } : { rect: [x, y, w, h] }),
          });
          studio.toast(`Saved sticker ${saved.id}`);
          picked = saved.id;
          await load();
        } catch (e) { say(errorText(e), true); }
        finally { studio.ui.setDisabled(capture, null); }
      });

      void load();
      return { shown: () => void load(), changed: () => void load() };
    },
  });
}
