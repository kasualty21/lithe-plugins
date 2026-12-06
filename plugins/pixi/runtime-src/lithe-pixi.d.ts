// Types for lithe-pixi.js: Lithe characters in PixiJS v8.

import type { Container, Texture } from 'pixi.js';

export type BlendMode = 'normal' | 'additive' | 'multiply' | 'screen';

export interface CharacterOptions {
  /** Animation to start with. Default: the first base animation. */
  animation?: string;
  /** Skin to start with. Default: none (the character's own layers). */
  skin?: string;
  /** Start playing immediately. Default true. */
  autoplay?: boolean;
  /** Run physics constraints. Default true. */
  physics?: boolean;
}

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

export interface PlayOptions {
  /** Override the animation's own loop flag. */
  loop?: boolean;
  /** Start time in seconds. Default 0. */
  from?: number;
  /** Crossfade from the previous base clip over this many seconds. */
  fade?: number;
}

export interface SetLayerOptions {
  weight?: number;
  loop?: boolean;
  fade?: number;
  mode?: 'add' | 'replace';
}

export interface FadeOptions {
  fade?: number;
}

export interface FiredEvent {
  name: string;
  int: number;
  float: number;
  string: string;
  audio?: string;
  volume: number;
  balance: number;
  time: number;
  animation: string;
  /** Layer slot, when a setLayer clip fired it. */
  slot?: string | number;
}

export interface ExpressionParameter {
  name: string;
  min: number;
  max: number;
  default: number;
  animation: string;
}

export interface WorldPoint {
  x: number;
  y: number;
  rotation: number;
}

export interface TapChoice {
  box: string;
  animation: string;
  returnTo?: string;
  fade: number;
}

export interface CharacterDrawItem {
  readonly name: string;
  readonly mesh: { page: number; uvs: ArrayLike<number>; triangles: ArrayLike<number> };
  readonly positions: Float32Array;
  readonly tint: readonly [number, number, number, number];
  readonly blend: BlendMode;
  readonly clip?: { polygon: Float32Array; invert: boolean };
}

export interface CharacterFrame {
  items: readonly CharacterDrawItem[];
  events: readonly FiredEvent[];
}

/** An exported character's data, as loadRuntimeData returns it (the .l2db / .l2d.json format). */
export type RuntimeData = { width: number; height: number } & Record<string, unknown>;

/** Lithe's renderer-agnostic character: poses a character and hands back what to draw. */
export declare class L2DCharacter {
  constructor(data: RuntimeData, options?: CharacterOptions);
  readonly animations: string[];
  readonly baseAnimations: string[];
  readonly expressions: string[];
  readonly parameters: ExpressionParameter[];
  readonly skins: string[];
  readonly animation: string | undefined;
  readonly skin: string | null;
  readonly playing: boolean;
  readonly time: number;
  readonly duration: number;
  readonly meshVersion: number;
  readonly drawableLayers: readonly CharacterDrawItem[];
  readonly frameItems: readonly CharacterDrawItem[];
  autoBlink: boolean;
  onComplete?: (animation: string) => void;
  onEvent?: (e: FiredEvent) => void;
  onTap?: (box: string, animation: string) => void;
  update(dt: number): CharacterFrame;
  play(name: string, options?: PlayOptions): void;
  setLayer(slot: string | number, name: string, options?: SetLayerOptions): void;
  clearLayer(slot: string | number, options?: FadeOptions): void;
  setParam(name: string, value: number): void;
  pause(): void;
  resume(): void;
  seek(seconds: number): void;
  setSkin(name: string | null): void;
  getPoint(name: string): WorldPoint | undefined;
  hitTest(x: number, y: number): string[];
  tap(x: number, y: number): TapChoice | undefined;
}

/** Fetch an exported character (.l2db or .l2d.json); `pages` are the atlas pages' absolute URLs. */
export declare function loadRuntimeData(url: string, base?: string): Promise<{ data: RuntimeData; pages: string[]; url: string }>;

/**
 * A Pixi Container that plays a Lithe character. Its local space is the character's rig space:
 * pixels, (0, 0) at the canvas's top-left, rigWidth x rigHeight.
 */
export declare class LitheCharacter extends Container {
  /** Load an exported character and its atlas pages. */
  static from(url: string, options?: LitheCharacterOptions): Promise<LitheCharacter>;
  constructor(data: RuntimeData, textures: Texture[], options?: LitheCharacterOptions);
  /** The playing character: the whole L2DCharacter API. */
  readonly character: L2DCharacter;
  /** Playback rate. */
  speed: number;
  readonly rigWidth: number;
  readonly rigHeight: number;
  /** Advance by dt seconds (0 re-poses) and update the meshes. */
  update(dt: number): void;
  play(name: string, options?: PlayOptions): void;
  setLayer(slot: string | number, name: string, options?: SetLayerOptions): void;
  clearLayer(slot: string | number, options?: FadeOptions): void;
  setParam(name: string, value: number): void;
  setSkin(name: string | null): void;
  pause(): void;
  resume(): void;
  seek(seconds: number): void;
  autoBlink: boolean;
  readonly animations: string[];
  readonly expressions: string[];
  readonly parameters: ExpressionParameter[];
  readonly skins: string[];
  onComplete: ((animation: string) => void) | undefined;
  onEvent: ((e: FiredEvent) => void) | undefined;
  onTap: ((box: string, animation: string) => void) | undefined;
}
