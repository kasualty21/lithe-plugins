import { createServer, type Server } from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { extname, join } from 'node:path';
import { build } from 'esbuild';
import { PNG } from 'pngjs';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { AKANE, ROOT, testHost } from '../../../test/host';
import { bundleRuntimeSources } from '../../../shared/runtime-build';
import { activate } from './index';

const LITHE_SRC = join(ROOT, 'lithe', 'src');
const dir = mkdtempSync(join(tmpdir(), 'lithe-pixi-'));
const pluginDir = join(dir, 'plugin');
const site = join(dir, 'site');
afterAll(() => rmSync(dir, { recursive: true, force: true }));

beforeAll(async () => {
  // The plugin as the build lays it out: the bundled runtime in runtime/.
  await bundleRuntimeSources(join(ROOT, 'plugins', 'pixi'), join(pluginDir, 'runtime'), LITHE_SRC, ['pixi.js']);
});

describe('pixi export', () => {
  it('writes the character as .l2db and, with --with-runtime, lithe/lithe-pixi.js', () => {
    const plugin = activate({ ...testHost('pixi'), dir: pluginDir });
    const format = plugin.exports![0];
    expect(format).toMatchObject({ format: 'pixi', hasRuntime: true });
    const report = format.run(AKANE, site, { withRuntime: true });
    expect(report.characterFile).toBe('characters/akane/akane.l2db');
    expect(existsSync(join(site, 'characters/akane/akane.l2db'))).toBe(true);
    expect(existsSync(join(site, 'lithe/lithe-pixi.js'))).toBe(true);
    expect(existsSync(join(site, 'lithe/lithe-pixi.d.ts'))).toBe(true);
    expect(report.summary).toMatch(/LitheCharacter\.from\('characters\/akane\/akane\.l2db'\)/);
    const bundle = readFileSync(join(site, 'lithe/lithe-pixi.js'), 'utf8');
    // pixi.js stays the game's own import; Lithe's runtime is inlined.
    expect(bundle).toMatch(/from\s*["']pixi\.js["']/);
    expect(bundle).not.toMatch(/@lithe\//);
  });
});

// The adapter against Lithe's own WebGL player, drawing the same exported character in Chromium.
const require = createRequire(import.meta.url);
let chromium: { launch(o: object): Promise<any> } | undefined;
try { chromium = require('playwright').chromium; } catch { chromium = undefined; }

const SHOT = `
window.shot = async (anim, t, opts) => {
  target.play(anim, { from: 0 }); target.pause();
  if (opts.param) for (const [k, v] of Object.entries(opts.param)) target.setParam(k, v);
  if (opts.layer) target.setLayer('x', opts.layer, { weight: 1 });
  target.seek(t); draw();
  return canvas.toDataURL('image/png');
};
window.ready = true;`;

const PLAYER_PAGE = `<!doctype html><body style="margin:0"><canvas id="c" width="512" height="768"></canvas><script type="module">
import { L2DPlayer } from './player.js';
const canvas = document.getElementById('c');
canvas.getContext('webgl2', { preserveDrawingBuffer: true, premultipliedAlpha: true, antialias: true, stencil: true });
const target = await L2DPlayer.load(canvas, 'characters/akane/akane.l2db', { autoplay: false, animation: 'idle' });
const draw = () => target.render();
${SHOT}</script></body>`;

const PIXI_PAGE = `<!doctype html><head><script type="importmap">{"imports":{"pixi.js":"./pixi.js"}}</script></head>
<body style="margin:0"><canvas id="c"></canvas><script type="module">
import { Application } from 'pixi.js';
import { LitheCharacter } from './lithe/lithe-pixi.js';
const canvas = document.getElementById('c');
const app = new Application();
await app.init({ canvas, width: 512, height: 768, backgroundAlpha: 0, preference: 'webgl', antialias: true, autoStart: false, preserveDrawingBuffer: true, resolution: 1 });
const target = await LitheCharacter.from('characters/akane/akane.l2db', { autoUpdate: false, autoplay: false, animation: 'idle' });
target.scale.set(512 / target.rigWidth);
app.stage.addChild(target);
const draw = () => app.render();
${SHOT}</script></body>`;

const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.png': 'image/png' };

describe.skipIf(!chromium)('pixi in a browser', () => {
  let server: Server;
  let port = 0;

  beforeAll(async () => {
    mkdirSync(site, { recursive: true });
    if (!existsSync(join(site, 'lithe/lithe-pixi.js'))) activate({ ...testHost('pixi'), dir: pluginDir }).exports![0].run(AKANE, site, { withRuntime: true });
    const bundle = (contents: string, outfile: string) => build({
      stdin: { contents, resolveDir: ROOT, loader: 'ts' },
      outfile, bundle: true, format: 'esm', platform: 'browser', target: 'es2022', alias: { '@lithe': LITHE_SRC }, logLevel: 'warning',
    });
    await bundle(`export * from '@lithe/runtime/index';`, join(site, 'player.js'));
    // The game's own pixi.js, as an ES module the page's import map points at.
    await bundle(`export * from 'pixi.js';`, join(site, 'pixi.js'));
    writeFileSync(join(site, 'player.html'), PLAYER_PAGE);
    writeFileSync(join(site, 'pixi.html'), PIXI_PAGE);
    server = createServer((req, res) => {
      const file = join(site, decodeURIComponent((req.url ?? '/').split('?')[0]));
      if (!file.startsWith(site) || !existsSync(file)) { res.writeHead(404); res.end(); return; }
      res.writeHead(200, { 'content-type': TYPES[extname(file)] ?? 'application/octet-stream' });
      res.end(readFileSync(file));
    });
    await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
    port = (server.address() as { port: number }).port;
  });
  afterAll(() => server?.close());

  it('draws the same frames as Lithe\'s player (clips, parameters, expression layers)', { timeout: 180_000 }, async () => {
    const cases: [string, number, object][] = [
      ['idle', 0, {}],
      ['idle', 1.3, {}],
      ['talk', 0.5, {}],
      ['gaze_life', 3.1, {}],
      ['idle', 2, { param: { eye_x: 0.8 } }],
      ['idle', 0.7, { layer: 'blink' }],
    ];
    const browser = await chromium!.launch({ args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader'] });
    const shots: Record<string, PNG[]> = {};
    try {
      for (const name of ['player', 'pixi']) {
        const page = await browser.newPage({ viewport: { width: 512, height: 768 } });
        const errors: string[] = [];
        page.on('pageerror', (e: Error) => errors.push(e.message));
        page.on('console', (m: { type(): string; text(): string }) => { if (m.type() === 'error') errors.push(m.text()); });
        await page.goto(`http://127.0.0.1:${port}/${name}.html`);
        await page.waitForFunction(() => (window as unknown as { ready?: boolean }).ready, null, { timeout: 30_000 })
          .catch((e: Error) => { throw new Error(`${name}.html did not load: ${errors.join('; ') || e.message}`); });
        expect(errors, name).toEqual([]);
        shots[name] = [];
        for (const [anim, t, opts] of cases) {
          const url: string = await page.evaluate(([a, s, o]: [string, number, object]) => (window as any).shot(a, s, o), [anim, t, opts]);
          shots[name].push(PNG.sync.read(Buffer.from(url.split(',')[1], 'base64')));
        }
        await page.close();
      }
    } finally {
      await browser.close();
    }
    // Akane's face (rig 362,160 300x240) at the pages' half scale: where the eye clips and blinks are.
    const FACE = [181, 80, 150, 120];
    cases.forEach((c, i) => {
      const a = shots.player[i], b = shots.pixi[i];
      expect([b.width, b.height]).toEqual([a.width, a.height]);
      const whole = offShare(a, b, [0, 0, a.width, a.height]);
      const face = offShare(a, b, FACE);
      if (process.env.PIXI_DEBUG) console.log(JSON.stringify(c), whole, face);
      // What differs is edge antialiasing and texture filtering, a fraction of a percent; a missing
      // layer, clip or wrong pose is several percent, most of all in the face.
      expect(whole.drawn, JSON.stringify(c)).toBeGreaterThan(50_000);
      expect(whole.share, JSON.stringify(c)).toBeLessThan(0.005);
      expect(face.share, `face ${JSON.stringify(c)}`).toBeLessThan(0.003);
    });
  });
});

/** Of the pixels the player draws in a rectangle, the share that differ by more than 32 in any channel. */
function offShare(a: PNG, b: PNG, [x0, y0, w, h]: number[]): { drawn: number; share: number } {
  let drawn = 0, off = 0;
  for (let y = y0; y < y0 + h; y++) {
    for (let x = x0; x < x0 + w; x++) {
      const p = (y * a.width + x) * 4;
      let d = 0;
      for (let k = 0; k < 4; k++) d = Math.max(d, Math.abs(a.data[p + k] - b.data[p + k]));
      if (a.data[p + 3] > 0) drawn++;
      if (d > 32) off++;
    }
  }
  return { drawn, share: drawn ? off / drawn : 0 };
}
