/**
 * A small hand-built runtime export that uses the format features the sample characters do not:
 * shear, every inherit mode, a mirrored parent, one-bone IK with stretch / compress, two-bone
 * 'bend' IK with stretch, constraint tracks (IK mix and flags, follow mixes), constraint `order`,
 * transform + follow constraints, path constraints in both spacings, soft-body physics with
 * gusting wind, warps (world and parented, falloff, order), deform keys, layer colour and
 * visibility keys, draw-order keys (base and masked), events, attachment points, tap boxes,
 * blend modes and inverted / shared clips.
 *
 * It has no artwork: it exists so compare.mjs can run the same file through the TypeScript
 * runtime and the C# core. `plain: true` strips parameters and masks (schema v1), which makes
 * the poser take its single-clip path instead of the expression stack.
 */

function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/** A (nx x ny)-vertex grid mesh weighted by `weigh(x, y)` -> [bone, weight, ...]. */
function grid(x0, y0, w, h, nx, ny, weigh) {
  const vertices = [], uvs = [], triangles = [], weights = [];
  for (let j = 0; j < ny; j++) {
    for (let i = 0; i < nx; i++) {
      const u = i / (nx - 1), v = j / (ny - 1);
      vertices.push(x0 + u * w, y0 + v * h);
      uvs.push(0.1 + 0.3 * u, 0.2 + 0.3 * v);
      weights.push(weigh(u, v));
    }
  }
  for (let j = 0; j < ny - 1; j++) {
    for (let i = 0; i < nx - 1; i++) {
      const a = j * nx + i, b = a + 1, c = a + nx, d = c + 1;
      triangles.push(a, b, c, b, d, c);
    }
  }
  return { vertices, uvs, triangles, weights, page: 0 };
}

export function buildSynthetic({ plain = false } = {}) {
  const r = rng(20261205);
  const noise = (n, amp) => Array.from({ length: n }, () => Math.round((r() * 2 - 1) * amp * 1000) / 1000);

  const bone = (name, parent, x, y, rotation, length, extra = {}) => ({ name, parent, x, y, rotation, scaleX: 1, scaleY: 1, length, ...extra });
  const bones = [
    bone('root', null, 200, 300, 0, 0),
    bone('spine', 'root', 0, 0, -90, 80),
    bone('arm_u', 'spine', 80, 0, 30, 60),
    bone('arm_l', 'arm_u', 60, 0, 40, 50),
    bone('hand_target', 'root', 90, -120, 0, 0),
    bone('aim', 'root', -60, -40, 0, 40),
    bone('aim_target', 'root', -100, -100, 0, 0),
    bone('mirror', 'root', -30, 20, 15, 30, { scaleX: -1 }),
    bone('mirror_child', 'mirror', 30, 0, 20, 25),
    bone('shear_b', 'spine', 40, 0, 10, 30, { shearX: 12, shearY: -8, scaleY: 1.3 }),
    bone('inh_ot', 'shear_b', 20, 5, 25, 20, { inherit: 'onlyTranslation' }),
    bone('inh_nr', 'shear_b', 10, -15, -20, 20, { inherit: 'noRotationOrReflection' }),
    bone('inh_ns', 'mirror', 15, 10, 35, 20, { inherit: 'noScale' }),
    bone('inh_nsr', 'mirror', 5, 25, -35, 20, { inherit: 'noScaleOrReflection' }),
    bone('follower', 'root', 150, 50, 0, 30),
    bone('tfollow', 'root', -150, 60, 0, 30),
    bone('tail0', 'root', 0, 40, 90, 30),
    bone('tail1', 'tail0', 30, 0, 0, 30),
    bone('tail2', 'tail1', 30, 0, 0, 30),
    bone('p_a', 'root', 20, 60, 0, 0),
    bone('p_b', 'spine', -70, 40, 0, 0),
    bone('p_c', 'root', 80, 150, 0, 0),
    bone('hair', 'spine', 80, 0, 170, 50),
    bone('hair2', 'hair', 50, 0, 0, 40),
    bone('tailb0', 'root', -80, 80, 90, 20),
    bone('tailb1', 'tailb0', 20, 0, 0, 20),
  ];
  const bi = Object.fromEntries(bones.map((b, i) => [b.name, i]));

  const layers = [
    { name: 'body', mesh: grid(160, 200, 80, 110, 3, 4, (u, v) => [bi.spine, 1 - v, bi.root, v]) },
    { name: 'tailmesh', mesh: grid(185, 340, 30, 90, 2, 4, (u, v) => v < 0.5 ? [bi.tail0, 1 - v, bi.tail1, v] : [bi.tail1, 1 - v, bi.tail2, v]) },
    { name: 'arm', mesh: grid(200, 190, 110, 40, 4, 2, (u) => [bi.arm_u, 1 - u, bi.arm_l, u]) },
    { name: 'warped', mesh: grid(150, 150, 100, 100, 3, 3, (u, v) => [bi.root, 0.5, bi.spine, 0.25 + 0.25 * u, bi.shear_b, 0.25 - 0.25 * u]) },
    { name: 'hair', mesh: grid(180, 120, 40, 100, 2, 3, (u, v) => [bi.hair, 1 - v, bi.hair2, v]) },
    { name: 'glow', mesh: grid(120, 260, 60, 60, 2, 2, () => [bi.mirror_child, 1]), blend: 'additive', color: [1, 0.8, 0.6, 0.9] },
    { name: 'shade', mesh: grid(100, 240, 50, 50, 2, 2, () => [bi.follower, 0.6, bi.tfollow, 0.4]), blend: 'multiply' },
    { name: 'screen', mesh: grid(220, 240, 50, 50, 2, 2, () => [bi.inh_ns, 0.5, bi.inh_nr, 0.5]), blend: 'screen', visible: false },
    { name: 'never', mesh: grid(0, 0, 10, 10, 2, 2, () => [bi.root, 1]), visible: false },
  ];
  const layerNames = layers.map((l) => l.name);
  const reorder = (...front) => [...layerNames.filter((n) => !front.includes(n)), ...front];

  const key = (t, v, curve) => (curve === undefined ? { t, v } : { t, v, curve });
  const ease = [0.42, 0, 0.58, 1];
  const over = [0.3, -0.4, 0.6, 1.5];

  const idle = {
    name: 'idle', duration: 2, loop: true,
    tracks: [
      { bone: 'spine', prop: 'rotation', keys: [key(0, 0, ease), key(1, 14, over), key(2, 0)] },
      { bone: 'root', prop: 'x', keys: [key(0, 0, 'stepped'), key(0.6, 12, 'linear'), key(1.4, -8, ease), key(2, 0)] },
      { bone: 'root', prop: 'y', keys: [key(0, 0, ease), key(1, 9, ease), key(2, 0)] },
      { bone: 'arm_u', prop: 'rotation', keys: [key(0, -10), key(1, 25, ease), key(2, -10)] },
      { bone: 'arm_u', prop: 'scaleX', keys: [key(0, 1), key(1, 1.2), key(2, 1)] },
      { bone: 'hand_target', prop: 'x', keys: [key(0, 0, ease), key(0.7, 70, ease), key(1.5, -60, ease), key(2, 0)] },
      { bone: 'hand_target', prop: 'y', keys: [key(0, 0), key(1, 60, over), key(2, 0)] },
      { bone: 'aim_target', prop: 'x', keys: [key(0, 0), key(1, 85, ease), key(2, 0)] },
      { bone: 'aim_target', prop: 'y', keys: [key(0, 0), key(0.5, 70), key(1.5, -30), key(2, 0)] },
      { bone: 'mirror', prop: 'rotation', keys: [key(0, 0), key(1, -40, ease), key(2, 0)] },
      { bone: 'mirror', prop: 'scaleY', keys: [key(0, 1), key(1, 0.7), key(2, 1)] },
      { bone: 'shear_b', prop: 'shearX', keys: [key(0, 0), key(1, 20), key(2, 0)] },
      { bone: 'shear_b', prop: 'shearY', keys: [key(0, 0, ease), key(1, -15, ease), key(2, 0)] },
      { bone: 'shear_b', prop: 'scaleX', keys: [key(0, 1), key(1, 1.4), key(2, 1)] },
      { bone: 'p_c', prop: 'x', keys: [key(0, 0), key(1, -90, ease), key(2, 0)] },
      { bone: 'p_a', prop: 'y', keys: [key(0, 0), key(1, 30), key(2, 0)] },
      { bone: 'no_such_bone', prop: 'rotation', keys: [key(0, 5)] },
      { bone: 'arm_l', prop: 'y', keys: [] },
    ],
    constraintTracks: [
      { constraint: 'arm_ik', prop: 'mix', keys: [key(0.5, 0.2, ease), key(1.2, 1), key(1.8, 0.8)],
        flags: [{ t: 0.8, bend: -1 }, { t: 1.4, stretch: false, bend: 1 }, { t: 1.7, compress: true }] },
      { constraint: 'aim_ik', prop: 'mix', keys: [key(0, 1), key(1, 0.4), key(2, 1)], flags: [{ t: 0.3, stretch: false }, { t: 1.1, compress: false, stretch: true }] },
      { constraint: 'fol', prop: 'rotate', keys: [key(0, 0.6), key(1, 0), key(2, 0.6)] },
      { constraint: 'fol', prop: 'x', keys: [key(0.4, 1), key(1.6, 0.1)] },
      { constraint: 'fol', prop: 'shearY', keys: [key(0, 0.5), key(2, 0.5)] },
      { constraint: 'nope', prop: 'mix', keys: [key(0, 1)] },
    ],
    deforms: [
      { layer: 'warped', keys: [{ t: 0, offsets: noise(18, 0), curve: ease }, { t: 0.9, offsets: noise(18, 9), curve: over }, { t: 2, offsets: noise(18, 0) }] },
      { layer: 'hair', keys: [{ t: 0.5, offsets: noise(12, 5) }] },
      { layer: 'arm', keys: [{ t: 0, offsets: noise(10, 5) }] }, // wrong length: ignored
    ],
    warps: {
      w_world: { keys: [{ time: 0, deltas: noise(18, 0), curve: ease }, { time: 1, deltas: noise(18, 14) }, { time: 2, deltas: noise(18, 0) }] },
      w_par: { keys: [{ time: 0.2, deltas: noise(16, 10), curve: 'stepped' }, { time: 1.3, deltas: noise(16, 10), curve: over }, { time: 1.9, deltas: noise(16, 3) }] },
      w_free: { keys: [{ time: 0, deltas: noise(8, 12) }] },
    },
    layerTracks: [
      { layer: 'screen', visible: [{ t: 0.5, v: true }, { t: 1.5, v: false }] },
      { layer: 'glow', color: [{ t: 0.2, v: [1, 1, 1, 1], curve: ease }, { t: 1, v: [0.2, 0.5, 1, 0.4], curve: 'stepped' }, { t: 1.6, v: [1, 0.3, 0.3, 0] }] },
      { layer: 'shade', visible: [{ t: 0, v: true }], color: [{ t: 0, v: [0.5, 0.5, 0.5, 1] }, { t: 2, v: [1, 1, 1, 0.5] }] },
    ],
    drawOrder: [{ t: 0.7, order: reorder('body', 'arm') }, { t: 1.3, order: [...layerNames].reverse() }],
    events: [{ t: 0, event: 'step' }, { t: 0.5, event: 'ping', int: 7 }, { t: 0.5, event: 'step', string: 'mid', volume: 0.9 }, { t: 1.9, event: 'ping', float: 2.5, balance: 1 }],
  };

  const wave = {
    name: 'wave', duration: 1, loop: false,
    tracks: [
      { bone: 'arm_u', prop: 'rotation', keys: [key(0, 0, ease), key(0.5, -60, ease), key(1, 10)] },
      { bone: 'arm_l', prop: 'rotation', keys: [key(0, 0), key(0.3, 35), key(1, -20)] },
      { bone: 'spine', prop: 'scaleY', keys: [key(0, 1), key(1, 1.25)] },
      { bone: 'hand_target', prop: 'y', keys: [key(0, -40), key(1, 30)] },
    ],
    constraintTracks: [
      { constraint: 'arm_ik', prop: 'mix', keys: [key(0, 0), key(1, 0.5)], flags: [{ t: 0, bend: -1, stretch: true }] },
      { constraint: 'fol', prop: 'y', keys: [key(0, 0), key(1, 1)] },
    ],
    deforms: [{ layer: 'warped', keys: [{ t: 0, offsets: noise(18, 6) }, { t: 1, offsets: noise(18, 6) }] }],
    warps: { w_world: { keys: [{ time: 0, deltas: noise(18, 8) }, { time: 1, deltas: noise(18, 8) }] } },
    layerTracks: [{ layer: 'body', color: [{ t: 0, v: [1, 1, 1, 1] }, { t: 1, v: [1, 0.5, 0.5, 0.6] }] }, { layer: 'screen', visible: [{ t: 0.4, v: true }] }],
    drawOrder: [{ t: 0.5, order: reorder('hair') }],
    events: [{ t: 0.25, event: 'ping' }, { t: 1, event: 'step', int: 9 }],
  };

  const nod = {
    name: 'nod', duration: 0.6, loop: false,
    tracks: [{ bone: 'spine', prop: 'rotation', keys: [key(0, 0, ease), key(0.3, -20, ease), key(0.6, 0)] }, { bone: 'root', prop: 'y', keys: [key(0, 0), key(0.6, 15)] }],
    events: [{ t: 0.6, event: 'ping' }],
  };

  const exprA = {
    name: 'expr_a', duration: 0.5, loop: false,
    mask: { bones: ['arm_u'], layers: ['glow', 'warped', 'body'] },
    tracks: [
      { bone: 'arm_l', prop: 'rotation', keys: [key(0, 0), key(0.5, 50)] },
      { bone: 'arm_u', prop: 'scaleX', keys: [key(0, 1), key(0.5, 1.5)] },
      { bone: 'arm_u', prop: 'x', keys: [key(0, 0), key(0.5, 12)] },
      { bone: 'spine', prop: 'rotation', keys: [key(0, 90)] }, // outside the mask: ignored
    ],
    constraintTracks: [
      { constraint: 'arm_ik', prop: 'mix', keys: [key(0, 1), key(0.5, 0.1)], flags: [{ t: 0.1, bend: -1 }] },
      { constraint: 'fol', prop: 'rotate', keys: [key(0, 1)] }, // follower is outside the mask: ignored
    ],
    deforms: [{ layer: 'warped', keys: [{ t: 0, offsets: noise(18, 0) }, { t: 0.5, offsets: noise(18, 7) }] }, { layer: 'hair', keys: [{ t: 0, offsets: noise(12, 9) }] }],
    warps: { w_world: { keys: [{ time: 0, deltas: noise(18, 0) }, { time: 0.5, deltas: noise(18, 11) }] }, w_free: { keys: [{ time: 0, deltas: noise(8, 20) }] } },
    layerTracks: [
      { layer: 'glow', visible: [{ t: 0.2, v: false }], color: [{ t: 0, v: [0, 1, 0, 1] }, { t: 0.5, v: [0, 0, 1, 0.5] }] },
      { layer: 'shade', visible: [{ t: 0, v: false }] }, // outside the mask: ignored
    ],
    drawOrder: [{ t: 0.1, order: reorder('glow', 'warped', 'body') }],
    events: [{ t: 0.4, event: 'step' }],
  };

  const exprLoop = {
    name: 'expr_loop', duration: 0.8, loop: true,
    mask: { bones: ['mirror', 'hair'] },
    tracks: [{ bone: 'mirror_child', prop: 'rotation', keys: [key(0, 0, ease), key(0.4, 45, ease), key(0.8, 0)] }, { bone: 'hair', prop: 'x', keys: [key(0, 0), key(0.4, 10), key(0.8, 0)] }],
    events: [{ t: 0, event: 'ping', string: 'loop' }, { t: 0.6, event: 'step' }],
  };

  const blink = {
    name: 'blink', duration: 1.5, loop: true,
    mask: { layers: ['screen', 'never'] },
    tracks: [],
    layerTracks: [{ layer: 'screen', visible: [{ t: 0.2, v: true }, { t: 0.9, v: false }] }, { layer: 'never', visible: [{ t: 0, v: false }] }],
    events: [{ t: 0.2, event: 'ping', string: 'blink' }],
  };

  const paramP = {
    name: 'param_p', duration: 1, loop: false,
    mask: { bones: ['aim_target'], layers: ['shade', 'glow'] },
    tracks: [{ bone: 'aim_target', prop: 'x', keys: [key(0, 0), key(1, 120)] }, { bone: 'aim_target', prop: 'y', keys: [key(0, 0, ease), key(1, 60)] }],
    layerTracks: [{ layer: 'shade', visible: [{ t: 0, v: true }, { t: 0.5, v: false }] }],
    drawOrder: [{ t: 0, order: reorder('shade', 'glow') }, { t: 0.5, order: reorder('glow', 'shade') }],
  };
  const paramQ = {
    name: 'param_q', duration: 2, loop: false,
    mask: { bones: ['mirror'] },
    tracks: [{ bone: 'mirror', prop: 'rotation', keys: [key(0, -30), key(1, 0), key(2, 30)] }, { bone: 'mirror', prop: 'scaleX', keys: [key(0, 0.8), key(1, 1), key(2, 1.3)] }],
  };

  const pt = (b, x, y) => ({ bone: b, x, y });
  const data = {
    format: 'l2d-runtime', version: 2, name: 'synthetic', width: 400, height: 500,
    atlas: { pages: [{ image: 'synthetic.png', width: 64, height: 64 }] },
    bones, layers,
    animations: [idle, wave, nod, exprA, exprLoop, blink, paramP, paramQ],
    parameters: [
      { name: 'p', min: 0, max: 1, default: 0, animation: 'param_p' },
      { name: 'q', min: -1, max: 1, default: 0, animation: 'param_q' },
      { name: 'broken', min: 1, max: 1, default: 1, animation: 'param_q' },
      { name: 'missing', min: 0, max: 1, default: 0, animation: 'no_such_clip' },
    ],
    ik: [
      { name: 'arm_ik', bones: ['arm_u', 'arm_l'], target: 'hand_target', mix: 0.8, bend: 1, stretch: true, order: 2 },
      { name: 'aim_ik', bones: ['aim'], target: 'aim_target', mix: 1, bend: 1, stretch: true, compress: true, uniform: true },
    ],
    transforms: [{ name: 'tf', bone: 'tfollow', target: 'spine', rotate: 0.5, translate: 0.7, scale: 0.4, order: 1 }],
    follows: [
      { name: 'fol', bones: ['follower'], target: 'arm_l', offset: { rotation: 10, x: 5, y: -5, scaleX: 0.1, scaleY: -0.1, shearY: 5 },
        mix: { rotate: 0.6, x: 0.5, y: 0.4, scaleX: 0.3, scaleY: 0.2, shearY: 0.5 }, order: 2 },
      { name: 'fol_local', bones: ['inh_ot'], target: 'root', offset: { rotation: 0, x: 0, y: 0, scaleX: 0, scaleY: 0, shearY: 0 },
        mix: { rotate: 1, x: 1, y: 1, scaleX: 1, scaleY: 1, shearY: 1 }, local: true },
    ],
    physics: [
      { name: 'ph_hair2', bone: 'hair2', strength: 40, damping: 4, mix: 1, gravity: 0, wind: 0, limit: 0 },
      { name: 'ph_hair', bone: 'hair', strength: 60, damping: 5, mix: 0.9, gravity: 30, wind: 10, windGust: 80, windFreq: 0.7, windPhase: 1.25,
        limit: 40, rotate: 0.8, translate: 0.3, scale: 0.5, volume: true, limitTranslate: 6, limitScale: 0.2 },
      { name: 'ph_mirror', bone: 'mirror_child', strength: 50, damping: 6, mix: 1, gravity: 20, wind: 0, limit: 30, translate: 0.5, scale: 0.4 },
    ],
    paths: [{ name: 'curve', points: [pt('p_a', 0, 0), pt('p_b', 5, 5), pt('p_c', 0, 0)] }, { name: 'line', points: [pt('p_c', 0, 0), pt('p_a', 0, -20)] }],
    pathConstraints: [
      { name: 'pc_len', path: 'curve', bones: ['tail0', 'tail1', 'tail2'], position: 0.1, spacing: 'length', mix: 0.9 },
      { name: 'pc_fit', path: 'line', bones: ['tailb0', 'tailb1'], position: 0.3, spacing: 'fit', mix: 1 },
    ],
    clips: [
      { name: 'c_inv', points: [pt('root', -30, -90), pt('spine', 60, 40), pt('arm_u', 20, 30), pt('root', 60, 10), pt('root', -10, 30)], layers: ['arm', 'warped'], invert: true },
      { name: 'c_hair', points: [pt('hair', 0, -25), pt('hair', 60, 0), pt('hair2', 10, 30)], layers: ['hair'] },
    ],
    points: [{ name: 'muzzle', bone: 'mirror_child', x: 10, y: 2, rotation: 30 }, { name: 'tip', bone: 'arm_l', x: 50, y: 0, rotation: -90 }],
    boundingBoxes: [
      { name: 'box_none', points: [pt('root', -40, -120), pt('root', 40, -120), pt('root', 40, 40), pt('root', -40, 40)] },
      { name: 'box_body', points: [pt('root', -40, -120), pt('spine', 90, 40), pt('root', 40, 40), pt('root', -40, 40)], tap: { anims: ['wave', 'nod'], fade: 0.2 } },
      { name: 'box_arm', points: [pt('arm_u', -10, -30), pt('arm_u', 80, -30), pt('arm_u', 80, 30), pt('arm_u', -10, 30)], tap: { anims: ['nod'], next: 'idle' } },
    ],
    events: [{ name: 'step', int: 3, float: 1.5, string: 'x', audio: 'step.ogg', volume: 0.5, balance: -0.2 }, { name: 'ping' }],
    warps: [
      { name: 'w_world', layers: ['warped', 'body'], x: 150, y: 150, width: 100, height: 100, cols: 3, rows: 3, falloff: 25, order: 2 },
      { name: 'w_par', parent: 'spine', layers: ['warped'], x: 140, y: 140, width: 120, height: 120, cols: 2, rows: 4, order: 1 },
      { name: 'w_free', layers: ['arm', 'warped'], x: 200, y: 180, width: 120, height: 60, cols: 2, rows: 2 },
    ],
  };

  if (plain) {
    data.version = 1;
    data.name = 'synthetic_plain';
    delete data.parameters;
    data.animations = [idle, wave, nod].map((a) => ({ ...a }));
  }
  return data;
}
