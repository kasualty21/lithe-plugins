// Lithe characters in PixiJS v8: a Container that plays an exported character (.l2db or .l2d.json).
//
//   import { LitheCharacter } from './lithe/lithe-pixi.js';
//   const hero = await LitheCharacter.from('characters/hero/hero.l2db');
//   app.stage.addChild(hero);
//   hero.play('idle');
//
// The animation is Lithe's own L2DCharacter (bundled into this file), so clips, crossfades,
// expression layers, parameters, skins, physics, events and taps behave exactly as in Lithe's web
// player; this file only draws its frames with Pixi meshes. The container's local space is the
// character's rig space: pixels, (0, 0) at the canvas's top-left, `rigWidth` x `rigHeight`.

import { Assets, Container, Graphics, Mesh, MeshGeometry, Ticker, type FederatedPointerEvent, type Texture } from 'pixi.js';
import { L2DCharacter, type CharacterDrawItem, type CharacterOptions, type FiredEvent, type PlayOptions, type SetLayerOptions, type FadeOptions } from '@lithe/runtime/character';
import { loadRuntimeData } from '@lithe/runtime/load';
import type { RuntimeData } from '@lithe/runtime/format';

export interface LitheCharacterOptions extends CharacterOptions {
  /** Advance with Pixi's shared ticker (default true). Off: call update(dt) yourself. */
  autoUpdate?: boolean;
  /** Playback rate (default 1). */
  speed?: number;
  /** Play a box's tap reaction when it is clicked or tapped (default false). */
  taps?: boolean;
  /** Mipmap the atlas pages, for characters drawn well below their size (default true). */
  mipmaps?: boolean;
}

const BLEND = { normal: 'normal', additive: 'add', multiply: 'multiply', screen: 'screen' } as const;

interface LayerView {
  mesh: Mesh;
  mask?: Graphics;
}

export class LitheCharacter extends Container {
  /** The playing character: the whole L2DCharacter API (play, setLayer, setParam, setSkin, ...). */
  readonly character: L2DCharacter;
  /** Playback rate. */
  speed: number;
  readonly rigWidth: number;
  readonly rigHeight: number;

  private readonly textures: Texture[];
  private readonly views = new Map<CharacterDrawItem, LayerView>();
  private readonly meshes = new Container();
  private readonly masks = new Container();
  private meshVersion = -1;
  private ticking = false;

  /** Load an exported character and its atlas pages. */
  static async from(url: string, options: LitheCharacterOptions = {}): Promise<LitheCharacter> {
    const base = typeof document !== 'undefined' ? document.baseURI : url;
    const { data, pages } = await loadRuntimeData(url, base);
    const mip = options.mipmaps !== false;
    const textures = await Promise.all(pages.map((src) => Assets.load<Texture>({ src, data: { autoGenerateMipmaps: mip } })));
    return new LitheCharacter(data, textures, options);
  }

  constructor(data: RuntimeData, textures: Texture[], options: LitheCharacterOptions = {}) {
    super();
    this.character = new L2DCharacter(data, options);
    this.textures = textures;
    this.speed = options.speed ?? 1;
    this.rigWidth = data.width;
    this.rigHeight = data.height;
    this.meshes.sortableChildren = true;
    // Masks live in the character's space so they move with it; Pixi does not draw a mask itself.
    this.addChild(this.meshes, this.masks);
    if (options.taps) {
      this.eventMode = 'static';
      this.on('pointertap', (e: FederatedPointerEvent) => {
        const p = this.toLocal(e.global);
        this.character.tap(p.x, p.y);
      });
    }
    if (options.autoUpdate !== false) {
      Ticker.shared.add(this.tick, this);
      this.ticking = true;
    }
    this.update(0);
  }

  private tick(ticker: Ticker): void {
    this.update((ticker.deltaMS / 1000) * this.speed);
  }

  /** Advance by dt seconds (0 re-poses) and update the meshes. The shared ticker calls this unless autoUpdate is off. */
  update(dt: number): void {
    const frame = this.character.update(Math.min(0.1, Math.max(0, dt)));
    this.syncMeshes();
    for (const view of this.views.values()) view.mesh.visible = false;
    frame.items.forEach((item, i) => {
      const view = this.views.get(item);
      if (!view) return;
      const { mesh } = view;
      mesh.visible = true;
      mesh.zIndex = i;
      const buffer = mesh.geometry.getBuffer('aPosition');
      (buffer.data as Float32Array).set(item.positions);
      buffer.update();
      const [r, g, b, a] = item.tint;
      mesh.tint = (Math.round(r * 255) << 16) | (Math.round(g * 255) << 8) | Math.round(b * 255);
      mesh.alpha = a;
      mesh.blendMode = BLEND[item.blend] ?? 'normal';
      if (view.mask && item.clip) {
        view.mask.clear().poly(Array.from(item.clip.polygon)).fill(0xffffff);
      }
    });
  }

  /** One Pixi mesh per layer the skin can show; rebuilt when the skin changes. */
  private syncMeshes(): void {
    if (this.meshVersion === this.character.meshVersion) return;
    for (const view of this.views.values()) {
      view.mesh.destroy({ children: true });
      view.mask?.destroy();
    }
    this.views.clear();
    for (const item of this.character.drawableLayers) {
      const positions = new Float32Array(item.positions.length);
      const geometry = new MeshGeometry({
        positions,
        uvs: new Float32Array(item.mesh.uvs),
        indices: new Uint32Array(item.mesh.triangles),
      });
      const mesh = new Mesh({ geometry, texture: this.textures[item.mesh.page] });
      mesh.label = item.name;
      this.meshes.addChild(mesh);
      const view: LayerView = { mesh };
      if (item.clip) {
        const mask = new Graphics();
        this.masks.addChild(mask);
        mesh.setMask({ mask, inverse: item.clip.invert });
        view.mask = mask;
      }
      this.views.set(item, view);
    }
    this.meshVersion = this.character.meshVersion;
  }

  // The common calls, so a game rarely needs `character` itself.
  play(name: string, options?: PlayOptions): void { this.character.play(name, options); }
  setLayer(slot: string | number, name: string, options?: SetLayerOptions): void { this.character.setLayer(slot, name, options); }
  clearLayer(slot: string | number, options?: FadeOptions): void { this.character.clearLayer(slot, options); }
  setParam(name: string, value: number): void { this.character.setParam(name, value); }
  setSkin(name: string | null): void { this.character.setSkin(name); this.update(0); }
  pause(): void { this.character.pause(); }
  resume(): void { this.character.resume(); }
  seek(seconds: number): void { this.character.seek(seconds); this.update(0); }
  get autoBlink(): boolean { return this.character.autoBlink; }
  set autoBlink(on: boolean) { this.character.autoBlink = on; }
  get animations(): string[] { return this.character.animations; }
  get expressions(): string[] { return this.character.expressions; }
  get parameters() { return this.character.parameters; }
  get skins(): string[] { return this.character.skins; }
  set onComplete(fn: ((animation: string) => void) | undefined) { this.character.onComplete = fn; }
  get onComplete(): ((animation: string) => void) | undefined { return this.character.onComplete; }
  set onEvent(fn: ((e: FiredEvent) => void) | undefined) { this.character.onEvent = fn; }
  get onEvent(): ((e: FiredEvent) => void) | undefined { return this.character.onEvent; }
  set onTap(fn: ((box: string, animation: string) => void) | undefined) { this.character.onTap = fn; }
  get onTap(): ((box: string, animation: string) => void) | undefined { return this.character.onTap; }

  override destroy(options?: Parameters<Container['destroy']>[0]): void {
    if (this.ticking) Ticker.shared.remove(this.tick, this);
    this.ticking = false;
    this.views.clear();
    super.destroy(options ?? { children: true });
  }
}

export { L2DCharacter, loadRuntimeData };
export type { CharacterDrawItem, FiredEvent, PlayOptions, SetLayerOptions, FadeOptions };
