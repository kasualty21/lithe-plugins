// ScenePlayer: drives a Lithe web player (L2DPlayer) from the <name>.scene.json that the adult
// scenes plugin exports. No dependencies; works with any L2DPlayer build that has play(),
// setParam(), time, duration, animation and onComplete.
//
//   import { L2DPlayer } from './l2d-player.js';
//   import { ScenePlayer } from './scene-player.js';
//   const player = await L2DPlayer.load(canvas, 'heroine.l2db');
//   const scene = await ScenePlayer.load(player, 'heroine.scene.json');
//   scene.play('ride', 'slow');
//   scene.setIntensity('ride', 0.8);   // picks the looping tier nearest 80 % (and eases heat there)
//   scene.setHeat(0.5, { seconds: 2 }); // blush, sweat and skin warmth, eased over 2 s
//   scene.finish('ride');              // plays the one-shot tier, then its "then" tier
//   scene.setOutfit('under');
//   scene.setCensor(true);             // only in a build exported with --format scene

/**
 * Where to start the next loop so it is at the same point of the stroke as the current one.
 * Tiers have different stroke counts (4 at a slow tempo, 6 at a fast one), so a fraction of the
 * whole loop would land mid-stroke; this keeps the stroke and its phase within it. A tier with no
 * stroke count is treated as one stroke per loop.
 */
export function strokeMatch(time, duration, strokes, nextDuration, nextStrokes) {
  const a = Math.max(1, strokes || 1), b = Math.max(1, nextStrokes || 1);
  const len = duration / a;
  const t = ((time % duration) + duration) % duration;
  const stroke = Math.min(a - 1, Math.floor(t / len));
  const phase = (t - stroke * len) / len;
  return ((stroke % b) + phase) * (nextDuration / b);
}

export class ScenePlayer {
  /** @param {any} player an L2DPlayer  @param {any} scene the parsed .scene.json */
  constructor(player, scene) {
    if (!scene || scene.scenefile !== 1) throw new Error('not a scene file (expected "scenefile": 1)');
    this.player = player;
    this.scene = scene;
    /** @type {{ scene: string, tier: string } | null} */
    this.current = null;
    this._outfit = 0;
    const previous = player.onComplete;
    player.onComplete = (name) => {
      this._completed(name);
      if (typeof previous === 'function') previous(name);
    };
  }

  /** Fetch a scene file and wrap the player. */
  static async load(player, url) {
    const res = await fetch(url);
    if (!res.ok) throw new Error(`could not load ${url}: ${res.status}`);
    return new ScenePlayer(player, await res.json());
  }

  /** Scene names. */
  get scenes() { return Object.keys(this.scene.scenes); }

  /** The tiers of a scene, in the order they were made (lowest intensity first). */
  tiers(scene) {
    const s = this.scene.scenes[scene];
    if (!s) throw new Error(`no scene "${scene}" (scenes: ${this.scenes.join(', ') || 'none'})`);
    return s.tiers;
  }

  /**
   * Switch to a tier. Looping tiers crossfade in at the same point of the stroke the current loop
   * is at, so the rhythm does not jump.
   */
  play(scene, tier, { fade = 0.3, matchPhase = true } = {}) {
    const t = this.tiers(scene).find((x) => x.name === tier);
    if (!t) throw new Error(`scene "${scene}" has no tier "${tier}"`);
    let from = 0;
    if (matchPhase && t.loop && this.current && this.current.scene === scene) {
      const was = this.tiers(scene).find((x) => x.name === this.current.tier);
      const dur = this.player.duration;
      const next = this._duration(t.clip);
      if (was && was.loop && dur > 0 && next > 0) from = strokeMatch(this.player.time, dur, was.strokes, next, t.strokes);
    }
    this.player.play(t.clip, { loop: t.loop, fade, from });
    this.current = { scene, tier };
    // A tier with its own blinks owns the eyes; the player's autoBlink would blink over it.
    if ('autoBlink' in this.player) {
      if (t.blinks) {
        if (this._autoBlink === undefined) this._autoBlink = this.player.autoBlink;
        if (this.player.autoBlink) this.player.autoBlink = false;
      } else this._restoreBlink();
    }
  }

  /** Leave the scene: the player's autoBlink comes back as it was. Play another clip yourself. */
  stop() {
    this.current = null;
    this._restoreBlink();
    if (this._heatFrame) cancelAnimationFrame(this._heatFrame);
  }

  _restoreBlink() {
    if (this._autoBlink === undefined) return;
    const was = this._autoBlink;
    this._autoBlink = undefined;
    if (was && !this.player.autoBlink) this.player.autoBlink = true;
  }

  /**
   * Pick the looping tier for an intensity from 0 (first) to 1 (last). When the character has a
   * heat parameter it eases to the same value (options.heat: false leaves it alone;
   * options.heatSeconds sets how long, default 1.5).
   */
  setIntensity(scene, value, options = {}) {
    const loops = this.tiers(scene).filter((t) => t.loop);
    if (!loops.length) throw new Error(`scene "${scene}" has no looping tiers`);
    const v = Math.min(1, Math.max(0, Number(value) || 0));
    const tier = loops[Math.round(v * (loops.length - 1))];
    if (!this.current || this.current.scene !== scene || this.current.tier !== tier.name) this.play(scene, tier.name, options);
    if (this.hasHeat && options.heat !== false) this.setHeat(v, { seconds: options.heatSeconds ?? 1.5 });
    return tier.name;
  }

  /** Whether this character has a heat parameter (blush, sweat, skin warmth). */
  get hasHeat() { return !!this.scene.heat; }

  /** The current heat, 0..1. */
  get heat() { return this._heat || 0; }

  /** Set heat (0..1), at once or eased over options.seconds. */
  setHeat(value, { seconds = 0 } = {}) {
    if (!this.scene.heat) throw new Error('this character has no heat parameter (lithe adult heat adds one)');
    const to = Math.min(1, Math.max(0, Number(value) || 0));
    if (this._heatFrame) cancelAnimationFrame(this._heatFrame);
    this._heatFrame = 0;
    const apply = (v) => { this._heat = v; this.player.setParam(this.scene.heat.parameter, v); };
    const from = this.heat;
    if (!(seconds > 0) || typeof requestAnimationFrame !== 'function' || Math.abs(to - from) < 1e-4) { apply(to); return; }
    const start = performance.now();
    const step = (now) => {
      const k = Math.min(1, (now - start) / (seconds * 1000));
      apply(from + (to - from) * k * k * (3 - 2 * k));
      this._heatFrame = k < 1 ? requestAnimationFrame(step) : 0;
    };
    this._heatFrame = requestAnimationFrame(step);
  }

  /** Play a one-shot tier (default: the scene's first one); it returns to its "then" tier when it ends. */
  finish(scene, tier, options) {
    const t = tier ? this.tiers(scene).find((x) => x.name === tier) : this.tiers(scene).find((x) => !x.loop);
    if (!t || t.loop) throw new Error(`scene "${scene}" has no one-shot tier${tier ? ` "${tier}"` : ''}`);
    this.play(scene, t.name, { ...options, matchPhase: false });
  }

  /** Outfit stage names (the first is the setup look). */
  get outfits() { return this.scene.outfits ? this.scene.outfits.stages : []; }

  get outfit() { return this.outfits[this._outfit]; }

  setOutfit(name) {
    const o = this.scene.outfits;
    if (!o) throw new Error('this character has no outfit stages');
    const i = typeof name === 'number' ? name : o.stages.indexOf(name);
    if (!(i >= 0 && i < o.stages.length)) throw new Error(`no outfit stage "${name}" (stages: ${o.stages.join(', ')})`);
    this.player.setParam(o.parameter, i);
    this._outfit = i;
  }

  /** Whether this build can switch the censor (exported with --format scene). */
  get canCensor() { return !!this.scene.censor; }

  /** True / false for a build exported censored / uncensored; undefined for a switchable build. */
  get fixedCensor() { return this.scene.censored; }

  setCensor(on) {
    if (!this.scene.censor) throw new Error(this.scene.censored === undefined ? 'this character has no censor layers' : `this build is fixed ${this.scene.censored ? 'censored' : 'uncensored'}`);
    this.player.setParam(this.scene.censor.parameter, on ? 1 : 0);
  }

  _duration(clip) {
    const a = (this.player.data && this.player.data.animations || []).find((x) => x.name === clip);
    return a ? a.duration : 0;
  }

  _completed(name) {
    if (!this.current) return;
    const t = this.tiers(this.current.scene).find((x) => x.name === this.current.tier);
    if (t && !t.loop && t.clip === name && t.then) this.play(this.current.scene, t.then, { matchPhase: false });
  }
}
