/**
 * DESTRUCTIBLES — the things you smash.
 *
 * Design contract with the player: hitting a prop must be *loud and free*.
 * Nothing light may ever feel like a wall. Every kind therefore declares a
 * `kick` in metres-per-second of velocity the car actually loses, rather than a
 * force we hope tunes out nicely: a fruit cart costs you 0.30 m/s at 200 km/h
 * (invisible), a bollard costs 2.6 m/s and shakes the camera, a water tower
 * costs 3.4 and is meant to hurt.
 *
 * Rendering: intact props are one `InstancedMesh` per (kind, material). A prop
 * is a real little model — a crate has corner battens and a stencilled panel, a
 * vending machine has a lit product window, a coin slot and a button column —
 * because at 60 km/h in a Ghibli town the silhouette is the whole read.
 *
 * Breaking: the instance is dropped from the render list, its analytic collider
 * is removed, and a pre-authored set of chunks is spawned as real rigid bodies
 * in a private `PhysicsWorld`. Chunks are pooled and hard-capped at
 * `budget().debrisMax`; the oldest is recycled, and every chunk sinks and
 * shrinks out of existence rather than popping.
 *
 * Determinism: everything comes from the injected rng. No Math.random, ever.
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { COL, SURFACE } from '../art/palette.js';
import { createToonMaterial, attachOutline } from '../art/toon.js';
import { Tex } from '../core/assets.js';
import { PhysicsWorld } from '../core/physics.js';
import { bus, EV } from '../core/events.js';
import { budget, Settings } from '../core/settings.js';
import { makeRng, hash3, clamp, clamp01, lerp } from '../core/rng.js';

// ---------------------------------------------------------------------------
// Module scratch. Nothing in the update path may allocate.
// ---------------------------------------------------------------------------

const _v3 = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _v3c = new THREE.Vector3();
const _v3d = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _qb = new THREE.Quaternion();
const _eul = new THREE.Euler();
const _m4 = new THREE.Matrix4();
const _scale = new THREE.Vector3(1, 1, 1);
const _col = new THREE.Color();
const _up = new THREE.Vector3(0, 1, 0);
const _near = {};
const _nearB = {};
/**
 * Emit packet for the particle system.
 *
 * Deliberately sparse. Every key present here OVERRIDES the authored recipe for
 * that particle kind — pass a `color` and every splinter, ember and glass shard
 * comes out the same flat hue; pass a `gravity` and paper scraps fall like
 * bricks. So we hand over only the four things the particle author cannot know
 * (where, which way, how many, how big the source object was) and let
 * `particles.js` keep its own palette, lifetime, drag and flutter.
 */
const _emit = {
  position: new THREE.Vector3(), velocity: new THREE.Vector3(),
  count: 8, radius: 0.5, scale: 1,
};
const _destroyEvent = {
  prop: null, kind: '', point: new THREE.Vector3(),
  impulse: 0, mass: 0, score: 0, source: null,
};

const TAU = Math.PI * 2;

/** Radius, squared, of the prop-free zone around every bridge/tunnel portal. */
const BRIDGE_CLEAR_R2 = 42 * 42;
const DEG = Math.PI / 180;

// ---------------------------------------------------------------------------
// Geometry helpers. All of this runs once, at construction.
// ---------------------------------------------------------------------------

const B = (w, h, d) => new THREE.BoxGeometry(w, h, d);
const CY = (rt, rb, h, seg = 10, open = false, t0 = 0, tl = TAU) =>
  new THREE.CylinderGeometry(rt, rb, h, seg, 1, open, t0, tl);
const CONE = (r, h, seg = 8) => new THREE.ConeGeometry(r, h, seg);
const SPH = (r, w = 8, h = 6) => new THREE.SphereGeometry(r, w, h);
const TOR = (r, tube, rs = 6, ts = 16, arc = TAU) => new THREE.TorusGeometry(r, tube, rs, ts, arc);
const PL = (w, h) => new THREE.PlaneGeometry(w, h);
const LA = (pts, seg = 16) => new THREE.LatheGeometry(pts, seg);
const V2 = (x, y) => new THREE.Vector2(x, y);

/** Translate / rotate / scale a geometry in place. Order: scale, rot ZXY, move. */
function xf(g, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  if (sx !== 1 || sy !== 1 || sz !== 1) g.scale(sx, sy, sz);
  if (rz) g.rotateZ(rz);
  if (rx) g.rotateX(rx);
  if (ry) g.rotateY(ry);
  if (x || y || z) g.translate(x, y, z);
  return g;
}

/** Rescale UVs so a 2 m-tile texture reads at the right size on a 0.3 m plank. */
function uvs(g, s, t) {
  const uv = g.getAttribute('uv');
  if (!uv) return g;
  const ty = t === undefined ? s : t;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * s, uv.getY(i) * ty);
  uv.needsUpdate = true;
  return g;
}

function ensureColor(g) {
  if (!g.getAttribute('color')) {
    const n = g.getAttribute('position').count;
    const arr = new Float32Array(n * 3).fill(1);
    g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  }
  return g;
}

/**
 * Bake painterly variation into the vertex colours. This is what stops a
 * modelled prop reading as flat plastic: a little spatial tone drift, a cool
 * grime gradient in the contact zone, and an optional hue push.
 *
 * Values MULTIPLY the material colour, so they hover around 1.0.
 */
function shade(g, o = {}) {
  const jitter = o.jitter === undefined ? 0.055 : o.jitter;
  const aoY = o.aoY === undefined ? null : o.aoY;
  const aoDepth = o.aoDepth === undefined ? 0.3 : o.aoDepth;
  const aoStrength = o.aoStrength === undefined ? 0.26 : o.aoStrength;
  const topLift = o.topLift === undefined ? 0.0 : o.topLift;
  const topY = o.topY === undefined ? 1.0 : o.topY;
  const tint = o.tint || null;         // THREE.Color multiplier
  ensureColor(g);
  const col = g.getAttribute('color');
  const pos = g.getAttribute('position');
  const nrm = g.getAttribute('normal');
  for (let i = 0; i < pos.count; i++) {
    const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
    // Quantised hash → patches of tone rather than per-vertex confetti.
    const hv = hash3(Math.round(x * 9), Math.round(y * 9), Math.round(z * 9));
    let f = 1 + (hv - 0.5) * 2 * jitter;
    let r = f, gg = f, b = f;
    if (aoY !== null) {
      const t = clamp01((y - aoY) / aoDepth);
      const k = lerp(1 - aoStrength, 1, t * t);
      // Grime goes cool, never neutral grey — the single biggest painted tell.
      r *= k; gg *= k * 1.02; b *= k * 1.09;
    }
    if (topLift > 0) {
      const t = clamp01(y / topY);
      const k = 1 + topLift * t * t;
      r *= k * 1.03; gg *= k; b *= k * 0.97;
    }
    if (nrm) {
      // Sun-facing faces get a hint more body colour; this survives the cel
      // banding as a subtle painted "the artist lit this face" bias.
      const ny = nrm.getY(i);
      const k = 1 + ny * 0.035;
      r *= k; gg *= k; b *= k;
    }
    if (tint) { r *= tint.r; gg *= tint.g; b *= tint.b; }
    col.setXYZ(i, r, gg, b);
  }
  col.needsUpdate = true;
  return g;
}

/** Merge a bucket of geometries into one, guaranteeing matching attributes. */
function mergeAll(list) {
  for (const g of list) {
    ensureColor(g);
    if (!g.getAttribute('uv')) {
      const n = g.getAttribute('position').count;
      g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(n * 2), 2));
    }
    if (!g.index) {
      const n = g.getAttribute('position').count;
      const idx = new Uint32Array(n);
      for (let i = 0; i < n; i++) idx[i] = i;
      g.setIndex(new THREE.BufferAttribute(idx, 1));
    }
  }
  if (list.length === 1) return list[0];
  const merged = mergeGeometries(list, false);
  for (const g of list) g.dispose();
  return merged;
}

// ---------------------------------------------------------------------------
// Materials. One shared, cached toon material per look.
// ---------------------------------------------------------------------------

const _mix = (a, b, t) => new THREE.Color(a).lerp(new THREE.Color(b), t);
const lin = (hex) => new THREE.Color(hex).convertSRGBToLinear();

let _mats = null;

function materials() {
  if (_mats) return _mats;
  const T = (n, o) => Tex.get(n, o);
  const base = { vertexColors: true, outline: false };
  const m = (o) => createToonMaterial(Object.assign({}, base, o));

  // Every `map` here is already a finished painted surface with its own hue and
  // value. The material colour is therefore a near-white TINT, not a second
  // coat of paint: multiplying COL.wood by a wood texture lands the albedo down
  // around 0.06 linear, and no amount of key light rescues an object that dark.
  _mats = {
    wood: m({ color: lin('#e2b47c'), map: T('woodPlank'), roughness: 0.8 }),
    woodPale: m({ color: lin('#f4dcae'), map: T('woodPlank'), roughness: 0.82 }),
    woodDark: m({ color: lin('#d29b68'), map: T('woodPlank'), roughness: 0.84 }),
    crate: m({ color: lin('#f2d199'), map: T('woodPlank'), roughness: 0.8 }),
    bamboo: m({ color: lin('#dcec92'), map: T('bark'), roughness: 0.7, steps: 4 }),

    // Warm kraft rather than office paper: a stencilled crate panel that reads
    // pure white punches a hole in the silhouette and pulls the eye off the
    // prop's actual shape.
    sign: m({ color: lin('#eadcbc'), map: T('signKanji'), roughness: 0.7 }),
    banner: m({ color: lin('#fdf7ea'), map: T('banner'), roughness: 0.85, side: THREE.DoubleSide }),
    awning: m({ color: lin('#fdf7ea'), map: T('awningStripe'), roughness: 0.9, side: THREE.DoubleSide }),
    cloth: m({ color: lin('#fbf3e2'), map: T('fabric'), roughness: 0.95, side: THREE.DoubleSide }),
    paper: m({
      color: lin('#fff3d8'), map: T('lanternPaper'), roughness: 0.9,
      emissive: lin('#ffb35c'), emissiveIntensity: 0.85, steps: 2, rimStrength: 0.9,
    }),
    straw: m({ color: lin('#f2de9a'), map: T('tatami'), roughness: 0.95, steps: 4 }),

    metal: m({ color: lin('#dbdfea'), map: T('metalPlate'), roughness: 0.42, specular: 0.5 }),
    metalDark: m({ color: lin('#a6afc8'), map: T('metalPlate'), roughness: 0.45, specular: 0.45 }),
    metalRed: m({ color: lin('#ff6e55'), map: T('metalPlate'), roughness: 0.4, specular: 0.6 }),
    metalGreen: m({ color: lin('#63c4a6'), map: T('metalPlate'), roughness: 0.4, specular: 0.55 }),
    metalCream: m({ color: lin('#f9f0da'), map: T('metalPlate'), roughness: 0.44, specular: 0.5 }),
    rust: m({ color: lin('#e28c60'), map: T('metalPlate'), roughness: 0.72 }),

    concrete: m({ color: lin('#f2e8d4'), map: T('plaster'), roughness: 0.9 }),
    stone: m({ color: lin('#d6d2e0'), map: T('rock'), roughness: 0.88 }),
    terracotta: m({ color: lin('#e09571'), map: T('plaster'), roughness: 0.86 }),
    soil: m({ color: lin('#a87c54'), map: T('gravel'), roughness: 0.95 }),
    snow: m({ color: lin('#f9f7ff'), map: T('plaster'), roughness: 0.8, steps: 2, shadeTint: 0.8, rimStrength: 0.85 }),

    // Painted glass: opaque on purpose. A Ghibli window is a brushstroke, not a
    // portal, and it dodges every transparency-sorting artefact at 250 km/h.
    glass: m({
      color: lin('#a8d8e0'), roughness: 0.06, specular: 1.7, steps: 2,
      rimStrength: 1.15, rimPower: 1.7, emissive: lin('#3d5e78'), emissiveIntensity: 0.18,
    }),
    lit: m({
      color: lin('#fff4e0'), map: T('windowLit'), roughness: 0.5,
      emissive: lin('#ffd28a'), emissiveIntensity: 1.15, steps: 2,
    }),
    neon: m({
      color: COL.popMagenta, roughness: 0.35,
      emissive: lin('#ff4f9a'), emissiveIntensity: 1.9, steps: 2,
    }),
    neonCyan: m({
      color: COL.popCyan, roughness: 0.35,
      emissive: lin('#3fe0e8'), emissiveIntensity: 1.7, steps: 2,
    }),
    rubber: m({ color: lin('#7a7392'), map: T('metalPlate'), roughness: 0.95, steps: 2 }),
    // Thrown water: reads as foam, not as a blue marble.
    water: m({
      color: lin('#bdeef0'), roughness: 0.08, specular: 1.6, steps: 2,
      emissive: lin('#7fd4d2'), emissiveIntensity: 0.45, rimStrength: 1.0,
    }),
    // Neutral carrier for multi-hued vertex-coloured parts (produce, coal, …).
    tinted: m({ color: lin('#e8e2d2'), roughness: 0.72, steps: 3 }),
    // Shrub mass: a painted colour texture, never an alpha-cut billboard cross.
    foliage: m({
      color: lin('#a6dc70'), map: T('grassPainted'), roughness: 0.92, steps: 3,
      side: THREE.DoubleSide, wrap: 0.55, wrapGlow: 0.42, rimStrength: 0.75,
    }),
  };
  return _mats;
}

let _dmats = null;

/**
 * Debris gets its own material set, and this is not a nicety.
 *
 * A 20 cm chunk tumbling through the air presents most of its faces AWAY from
 * the key light. Prop-scale cel shading — three steps, a deep shade band, boosted
 * shadow saturation — crushes those faces to a saturated near-black, so a
 * smashed crate lands as a pile of maroon slivers instead of pale pine planks.
 *
 * So: a lighter body colour, two steps instead of three, a shallow shade step, a
 * wide warm wrap and a strong rim. Every chunk then keeps a readable silhouette
 * and its own hue no matter which way it is spinning, which is the entire point
 * of throwing it.
 */
function debrisMaterials() {
  if (_dmats) return _dmats;
  const T = (n, o) => Tex.get(n, o);
  const base = {
    vertexColors: true, outline: false, steps: 2,
    shadeDark: 0.76, shadeSat: 1.05, shadeTint: 0.20, bandSoft: 0.09,
    wrap: 0.54, wrapGlow: 0.42, rimStrength: 0.9, rimPower: 2.0, bleach: 0.3,
  };
  const m = (o) => createToonMaterial(Object.assign({}, base, o));
  const M = materials();
  _dmats = {
    wood: m({ color: lin('#f2cf9a'), map: T('woodPlank'), roughness: 0.8 }),
    woodPale: m({ color: lin('#fbe9c4'), map: T('woodPlank'), roughness: 0.82 }),
    woodDark: m({ color: lin('#e3b184'), map: T('woodPlank'), roughness: 0.84 }),
    bamboo: m({ color: lin('#e6f2a6'), map: T('bark'), roughness: 0.7 }),
    straw: m({ color: lin('#fbeaae'), map: T('tatami'), roughness: 0.95 }),
    rust: m({ color: lin('#f0a375'), map: T('metalPlate'), roughness: 0.72 }),
    metal: m({ color: lin('#e9edf6'), map: T('metalPlate'), roughness: 0.42, specular: 0.5 }),
    metalCream: m({ color: lin('#fdf6e4'), map: T('metalPlate'), roughness: 0.44, specular: 0.5 }),
    metalRed: m({ color: lin('#ff8168'), map: T('metalPlate'), roughness: 0.4, specular: 0.6 }),
    concrete: m({ color: lin('#f7efdf'), map: T('plaster'), roughness: 0.9 }),
    terracotta: m({ color: lin('#f0a682'), map: T('plaster'), roughness: 0.86 }),
    snow: m({ color: lin('#fbfaff'), map: T('plaster'), roughness: 0.8, shadeTint: 0.6 }),
    glass: m({
      color: lin('#bce6ee'), roughness: 0.06, specular: 1.7,
      rimStrength: 1.2, rimPower: 1.7, emissive: lin('#4a6f8a'), emissiveIntensity: 0.2,
    }),
    // Paper and cloth are lit from behind as often as in front — a torn awning
    // scrap tumbling past the sun should glow, so these lean on the wrap term.
    paper: m({
      color: lin('#fff6de'), map: T('lanternPaper'), roughness: 0.9,
      emissive: lin('#ffb35c'), emissiveIntensity: 0.9, wrap: 0.8, wrapGlow: 0.6,
      side: THREE.DoubleSide,
    }),
    awning: m({
      color: lin('#fffaee'), map: T('awningStripe'), roughness: 0.9,
      side: THREE.DoubleSide, wrap: 0.78, wrapGlow: 0.55,
    }),
    banner: m({
      color: lin('#fffaee'), map: T('banner'), roughness: 0.85,
      side: THREE.DoubleSide, wrap: 0.72, wrapGlow: 0.5,
    }),
    foliage: m({
      color: lin('#b8e884'), map: T('grassPainted'), roughness: 0.92,
      side: THREE.DoubleSide, wrap: 0.7, wrapGlow: 0.5,
    }),
    tinted: m({ color: lin('#f2ecdc'), roughness: 0.72 }),
    water: M.water,
    neon: M.neon,
    neonCyan: M.neonCyan,
  };
  return _dmats;
}

/** Colour ratio so a vertex-coloured part can carry a real hue on `tinted`. */
const TINT_BASE = lin('#e8e2d2');
function ratio(hex) {
  const c = lin(hex);
  return new THREE.Color(
    c.r / Math.max(1e-4, TINT_BASE.r),
    c.g / Math.max(1e-4, TINT_BASE.g),
    c.b / Math.max(1e-4, TINT_BASE.b),
  );
}

// ---------------------------------------------------------------------------
// Debris chunk families. Each is one pooled InstancedMesh.
// ---------------------------------------------------------------------------

/**
 * `body` is the rigid-body shape used for this family. Spheres cost the solver
 * ONE static probe; boxes cost nine. Anything small and tumbly is a sphere —
 * nobody has ever noticed a splinter's true inertia tensor, and the frame
 * budget notices immediately.
 */
function buildFamilies(rng) {
  const M = debrisMaterials();
  const F = {};

  const def = (name, geo, mat, o) => {
    shade(geo, Object.assign({ jitter: 0.09 }, o && o.shade));
    F[name] = Object.assign({
      name, geo, mat, mass: 2, sphere: true, radius: 0.12,
      half: new THREE.Vector3(0.12, 0.12, 0.12),
      // High friction plus a little drag: real debris stops where it lands, it
      // does not curl across the tarmac like an air-hockey puck.
      restitution: 0.18, friction: 0.95, gravityScale: 1,
      linearDamping: 0.13, angularDamping: 0.28, life: 8.5, spin: 8,
    }, o);
    delete F[name].shade;
    return F[name];
  };

  def('plank', uvs(xf(B(0.72, 0.075, 0.21), 0, 0, 0), 0.36, 0.11), M.wood, {
    mass: 3.2, sphere: false, half: new THREE.Vector3(0.36, 0.038, 0.105),
    life: 9.5, spin: 9,
  });
  def('plankPale', uvs(B(0.58, 0.07, 0.18), 0.3, 0.1), M.woodPale, {
    mass: 2.4, sphere: false, half: new THREE.Vector3(0.29, 0.035, 0.09), spin: 11,
  });
  def('splinter', uvs(B(0.24, 0.055, 0.08), 0.12, 0.05), M.woodPale, {
    mass: 0.5, radius: 0.08, spin: 22, life: 6.5,
  });
  // A barrel stave: a 60° slice of a cylinder wall, closed by a thin box core so
  // the silhouette still reads when it lands face-on.
  def('stave', uvs(xf(CY(0.34, 0.30, 0.94, 5, false, 0, 0.9), 0, 0, 0), 0.3, 0.4), M.woodDark, {
    mass: 2.6, sphere: false, half: new THREE.Vector3(0.13, 0.47, 0.13), spin: 10, life: 9,
  });
  def('hoop', xf(TOR(0.35, 0.026, 5, 14, 4.4), 0, 0, 0, Math.PI / 2), M.rust, {
    mass: 1.4, radius: 0.3, spin: 14, restitution: 0.42,
  });
  def('panelWood', uvs(B(0.62, 0.5, 0.08), 0.32, 0.26), M.wood, {
    mass: 3.6, sphere: false, half: new THREE.Vector3(0.31, 0.25, 0.04), spin: 7,
  });
  def('panelMetal', uvs(B(0.58, 0.46, 0.055), 0.29, 0.23), M.metal, {
    mass: 4.2, sphere: false, half: new THREE.Vector3(0.29, 0.23, 0.028), spin: 8,
    restitution: 0.34,
  });
  def('panelPaint', uvs(B(0.55, 0.44, 0.055), 0.27, 0.22), M.metalRed, {
    mass: 3.8, sphere: false, half: new THREE.Vector3(0.27, 0.22, 0.028), spin: 9,
  });
  def('tube', uvs(CY(0.046, 0.046, 1.1, 7), 0.2, 0.5), M.metal, {
    mass: 2.2, sphere: false, half: new THREE.Vector3(0.046, 0.55, 0.046),
    spin: 12, restitution: 0.4,
  });
  def('glass', xf(CONE(0.18, 0.42, 3), 0, 0, 0, Math.PI * 0.5), M.glass, {
    mass: 0.5, radius: 0.13, spin: 20, restitution: 0.16, life: 6.5,
  });
  def('paper', xf(PL(0.26, 0.32), 0, 0, 0), M.paper, {
    mass: 0.16, radius: 0.13, spin: 26, gravityScale: 0.3, linearDamping: 1.5,
    angularDamping: 0.5, life: 7.5, restitution: 0.05,
  });
  def('cloth', xf(PL(0.55, 0.42), 0, 0, 0), M.awning, {
    mass: 0.5, radius: 0.24, spin: 16, gravityScale: 0.42, linearDamping: 1.1,
    angularDamping: 0.6, life: 8.5, restitution: 0.05,
  });
  def('signScrap', uvs(xf(PL(0.8, 0.6), 0, 0, 0), 1, 1), M.banner, {
    mass: 0.9, radius: 0.34, spin: 13, gravityScale: 0.5, linearDamping: 0.9,
    angularDamping: 0.45, life: 9, restitution: 0.06,
  });
  def('fruit', SPH(0.105, 8, 6), M.tinted, {
    mass: 0.35, radius: 0.105, spin: 16, restitution: 0.34, friction: 0.85, life: 7.5,
  });
  def('can', uvs(CY(0.033, 0.033, 0.12, 8), 0.2, 0.1), M.metalCream, {
    mass: 0.35, radius: 0.06, spin: 24, restitution: 0.45, life: 7,
  });
  def('straw', uvs(xf(B(0.035, 0.34, 0.035), 0, 0, 0), 0.05, 0.2), M.straw, {
    mass: 0.1, radius: 0.09, spin: 26, gravityScale: 0.62, linearDamping: 0.9,
    life: 6.5, restitution: 0.08,
  });
  def('ceramic', uvs(xf(CY(0.32, 0.26, 0.34, 5, true, 0, 1.25), 0, 0, 0), 0.2, 0.2), M.terracotta, {
    mass: 1.0, radius: 0.17, spin: 17, restitution: 0.22, life: 8,
  });
  def('rubble', uvs(xf(B(0.32, 0.27, 0.3), 0, 0, 0), 0.16, 0.14), M.concrete, {
    mass: 5.5, radius: 0.17, spin: 9, restitution: 0.14, friction: 0.9, life: 10,
  });
  def('snowball', SPH(0.19, 8, 6), M.snow, {
    mass: 1.1, radius: 0.19, spin: 12, restitution: 0.12, friction: 0.85, life: 7,
  });
  def('bambooSeg', uvs(CY(0.052, 0.048, 0.78, 7), 0.2, 0.4), M.bamboo, {
    mass: 0.8, sphere: false, half: new THREE.Vector3(0.052, 0.39, 0.052),
    spin: 15, restitution: 0.35, life: 8,
  });
  def('leafScrap', xf(PL(0.2, 0.14), 0, 0, 0), M.foliage, {
    mass: 0.06, radius: 0.09, spin: 22, gravityScale: 0.22, linearDamping: 1.9,
    angularDamping: 0.6, life: 6.5, restitution: 0.02,
  });
  // Pure spectacle: a warm puff that rises out of a smashed lantern.
  def('flame', SPH(0.22, 8, 6), M.neon, {
    mass: 0.05, radius: 0.22, spin: 4, gravityScale: -0.55, linearDamping: 1.6,
    life: 0.85, restitution: 0, noCollide: true,
  });
  F.flame.mat = createToonMaterial({
    vertexColors: true, outline: false, color: lin('#ffb14a'),
    emissive: lin('#ff8a3d'), emissiveIntensity: 2.4, steps: 2, roughness: 0.4,
  });
  def('spark', SPH(0.07, 6, 4), M.neonCyan, {
    mass: 0.04, radius: 0.07, spin: 6, gravityScale: 0.35, linearDamping: 0.9,
    life: 1.1, restitution: 0.3, noCollide: true,
  });
  def('waterBlob', xf(SPH(0.24, 8, 6), 0, 0, 0, 0, 0, 0, 0.7, 1.5, 0.7), M.water, {
    mass: 0.4, radius: 0.22, spin: 5, gravityScale: 1.15, linearDamping: 0.3,
    life: 2.4, restitution: 0.05, noCollide: true,
  });

  // Produce gets its hue from the vertex colours so one InstancedMesh carries a
  // whole market's worth of fruit.
  const fruitHues = ['#ff8a3d', '#e0473f', '#b6f24a', '#ffd23f', '#ff4f9a', '#5f8f6a'];
  const fg = F.fruit.geo;
  ensureColor(fg);
  {
    const c = fg.getAttribute('color');
    const p = fg.getAttribute('position');
    const r = ratio(fruitHues[0]);
    for (let i = 0; i < p.count; i++) c.setXYZ(i, r.r, r.g, r.b);
    c.needsUpdate = true;
  }
  F._fruitHues = fruitHues.map((h) => ratio(h));
  void rng;
  return F;
}

// ---------------------------------------------------------------------------
// Prop models.
//
// Each builder returns a flat list of {m: materialKey, g: geometry} in the
// prop's local frame: origin at the ground contact, +Y up, +Z "front".
// ---------------------------------------------------------------------------

function mkCrate() {
  const o = [];
  const s = 0.86, h = s * 0.5, t = 0.075;
  o.push({ m: 'crate', g: shade(uvs(xf(B(s, s, s), 0, h, 0), 0.44, 0.44), { aoY: 0, aoDepth: 0.5, aoStrength: 0.3, jitter: 0.07 }) });
  // Corner battens on all twelve edges — the read that says "slatted box".
  for (let a = -1; a <= 1; a += 2) {
    for (let b = -1; b <= 1; b += 2) {
      o.push({ m: 'woodDark', g: uvs(xf(B(t, s + t * 0.6, t), a * h, h, b * h), 0.06, 0.4) });
      o.push({ m: 'woodDark', g: uvs(xf(B(s + t * 0.6, t, t), 0, h + a * (h - t * 0.5), b * h), 0.4, 0.06) });
      o.push({ m: 'woodDark', g: uvs(xf(B(t, t, s + t * 0.6), a * h, h + b * (h - t * 0.5), 0), 0.06, 0.4) });
    }
  }
  // Diagonal braces on two faces.
  for (let sgn = -1; sgn <= 1; sgn += 2) {
    o.push({ m: 'woodDark', g: uvs(xf(B(s * 1.34, 0.055, 0.05), 0, h, sgn * (h + 0.012), 0, 0, 0.72), 0.5, 0.05) });
  }
  // Stencilled shipping panel, very slightly proud so it never z-fights.
  o.push({ m: 'sign', g: uvs(xf(B(0.5, 0.34, 0.012), 0, h + 0.02, h + 0.05), 1, 1) });
  for (const e of o) if (e.m !== 'crate') shade(e.g, { jitter: 0.07, aoY: 0, aoDepth: 0.6, aoStrength: 0.2 });
  return o;
}

function mkBarrel() {
  const o = [];
  const pts = [
    V2(0.0001, 0), V2(0.29, 0), V2(0.305, 0.03), V2(0.345, 0.22),
    V2(0.362, 0.5), V2(0.345, 0.78), V2(0.305, 0.97), V2(0.29, 1.0), V2(0.0001, 1.0),
  ];
  o.push({ m: 'woodDark', g: shade(uvs(LA(pts, 18), 3, 1), { aoY: 0, aoDepth: 0.45, aoStrength: 0.32, topLift: 0.08, topY: 1.0 }) });
  for (const y of [0.13, 0.5, 0.87]) {
    const r = y === 0.5 ? 0.368 : 0.32;
    o.push({ m: 'rust', g: shade(xf(TOR(r, 0.028, 5, 18), 0, y, 0, Math.PI / 2), { jitter: 0.1 }) });
  }
  // Lid: a proud disc with a bung.
  o.push({ m: 'wood', g: shade(uvs(xf(CY(0.288, 0.288, 0.04, 16), 0, 1.01, 0), 1.2, 0.1), { jitter: 0.08 }) });
  o.push({ m: 'metal', g: shade(xf(CY(0.055, 0.055, 0.035, 8), 0, 1.04, 0.12), { jitter: 0.06 }) });
  return o;
}

function mkFence() {
  const o = [];
  const L = 2.4, H = 1.12;
  for (const x of [-L * 0.5 + 0.07, L * 0.5 - 0.07]) {
    o.push({ m: 'woodDark', g: uvs(xf(B(0.13, H, 0.13), x, H * 0.5, 0), 0.08, 0.55) });
    o.push({ m: 'woodDark', g: xf(CONE(0.1, 0.11, 4), x, H + 0.055, 0, 0, Math.PI * 0.25) });
  }
  for (const y of [0.3, 0.86]) {
    o.push({ m: 'wood', g: uvs(xf(B(L, 0.1, 0.055), 0, y, 0), 1.2, 0.05) });
  }
  const n = 9;
  for (let i = 0; i < n; i++) {
    const x = -L * 0.5 + 0.16 + (i * (L - 0.32)) / (n - 1);
    const h = 0.94 + ((i * 37) % 5) * 0.012;
    o.push({ m: 'woodPale', g: uvs(xf(B(0.1, h, 0.032), x, h * 0.5 + 0.03, 0.03), 0.06, 0.5) });
    o.push({ m: 'woodPale', g: xf(CONE(0.072, 0.08, 4), x, h + 0.07, 0.03, 0, Math.PI * 0.25) });
  }
  for (const e of o) shade(e.g, { aoY: 0, aoDepth: 0.4, aoStrength: 0.3, jitter: 0.07 });
  return o;
}

function mkMarketStall() {
  const o = [];
  const W = 2.7, D = 1.5, H = 2.2;
  for (const sx of [-1, 1]) {
    for (const sz of [-1, 1]) {
      o.push({ m: 'woodDark', g: uvs(xf(B(0.09, H, 0.09), sx * (W * 0.5 - 0.09), H * 0.5, sz * (D * 0.5 - 0.08)), 0.05, 1) });
    }
  }
  // Counter and its skirt.
  o.push({ m: 'wood', g: uvs(xf(B(W, 0.09, D), 0, 0.94, 0), 1.4, 0.8) });
  o.push({ m: 'woodPale', g: uvs(xf(B(W, 0.86, 0.05), 0, 0.47, -D * 0.5 + 0.03), 1.4, 0.45) });
  // Gable canopy: two sloped leaves plus a ridge cap.
  const slope = 0.34;
  for (const sz of [-1, 1]) {
    o.push({
      m: 'awning',
      g: uvs(xf(B(W + 0.34, 0.045, D * 0.62), 0, H + 0.14 - Math.sin(slope) * 0.1, sz * D * 0.28, sz * slope, 0, 0), 2.2, 0.9),
    });
  }
  o.push({ m: 'woodDark', g: uvs(xf(B(W + 0.36, 0.07, 0.09), 0, H + 0.29, 0), 1.4, 0.05) });
  // Scalloped valance: little tabs hanging off the front edge.
  for (let i = 0; i < 9; i++) {
    const x = -W * 0.5 + 0.16 + (i * (W - 0.32)) / 8;
    o.push({ m: 'awning', g: uvs(xf(B(0.24, 0.2, 0.03), x, H - 0.09, D * 0.5 + 0.06), 0.4, 0.3) });
  }
  // Produce boxes on the counter.
  for (let i = -1; i <= 1; i++) {
    o.push({ m: 'crate', g: uvs(xf(B(0.62, 0.24, 0.5), i * 0.82, 1.11, 0.06), 0.32, 0.14) });
    o.push({ m: 'woodDark', g: uvs(xf(B(0.64, 0.04, 0.52), i * 0.82, 1.23, 0.06), 0.32, 0.26) });
  }
  const M = materials();
  const hues = ['#ff8a3d', '#e0473f', '#b6f24a', '#ffd23f'];
  for (let i = 0; i < 22; i++) {
    const bx = ((i % 3) - 1) * 0.82;
    const g = SPH(0.085, 7, 5);
    xf(g, bx + (((i * 7) % 5) - 2) * 0.11, 1.28, 0.06 + (((i * 11) % 3) - 1) * 0.13);
    ensureColor(g);
    const r = ratio(hues[i % hues.length]);
    const c = g.getAttribute('color');
    for (let k = 0; k < c.count; k++) c.setXYZ(k, r.r, r.g, r.b);
    o.push({ m: 'tinted', g });
  }
  void M;
  for (const e of o) if (e.m !== 'tinted') shade(e.g, { aoY: 0, aoDepth: 0.7, aoStrength: 0.26, jitter: 0.06 });
  return o;
}

function mkFruitCart() {
  const o = [];
  // Bed, tilted back a touch the way a barrow rests on its stand.
  o.push({ m: 'wood', g: uvs(xf(B(1.9, 0.09, 1.0), 0, 0.72, 0, 0.05), 1.1, 0.6) });
  for (const sz of [-1, 1]) {
    o.push({ m: 'woodPale', g: uvs(xf(B(1.9, 0.3, 0.05), 0, 0.87, sz * 0.5), 1.1, 0.18) });
  }
  for (const sx of [-1, 1]) {
    o.push({ m: 'woodPale', g: uvs(xf(B(0.05, 0.3, 1.0), sx * 0.94, 0.87, 0), 0.6, 0.18) });
  }
  // Wheels: a spoked disc, not a black doughnut.
  for (const sx of [-1, 1]) {
    o.push({ m: 'rubber', g: xf(TOR(0.34, 0.055, 6, 18), sx * 0.72, 0.36, 0.2, 0, Math.PI / 2) });
    o.push({ m: 'woodDark', g: xf(CY(0.09, 0.09, 0.09, 10), sx * 0.72, 0.36, 0.2, 0, 0, Math.PI / 2) });
    for (let k = 0; k < 6; k++) {
      // Spokes live in the wheel's plane (YZ), so they rotate about X.
      o.push({ m: 'woodPale', g: xf(B(0.032, 0.6, 0.032), sx * 0.72, 0.36, 0.2, (k * Math.PI) / 6, 0, 0) });
    }
  }
  // Handles and stand leg.
  for (const sx of [-1, 1]) {
    o.push({ m: 'woodDark', g: uvs(xf(B(0.06, 0.06, 0.9), sx * 0.8, 0.8, -0.9, -0.12), 0.05, 0.5) });
  }
  o.push({ m: 'woodDark', g: uvs(xf(B(0.07, 0.7, 0.07), 0, 0.35, 0.62), 0.05, 0.4) });
  // Parasol.
  o.push({ m: 'woodDark', g: uvs(xf(B(0.05, 1.3, 0.05), 0.7, 1.4, -0.2), 0.04, 0.7) });
  o.push({ m: 'awning', g: uvs(xf(CONE(0.85, 0.36, 10), 0.7, 2.16, -0.2), 2, 1) });
  // The mound of produce.
  const hues = ['#ff8a3d', '#e0473f', '#b6f24a', '#ffd23f', '#ff4f9a'];
  for (let i = 0; i < 26; i++) {
    const a = (i * 2.39996);
    const rad = 0.72 * Math.sqrt((i + 0.5) / 26);
    const g = SPH(0.1, 7, 5);
    xf(g, Math.cos(a) * rad, 0.83 + 0.16 * (1 - rad / 0.8), Math.sin(a) * rad * 0.5);
    ensureColor(g);
    const r = ratio(hues[i % hues.length]);
    const c = g.getAttribute('color');
    for (let k = 0; k < c.count; k++) c.setXYZ(k, r.r, r.g, r.b);
    o.push({ m: 'tinted', g });
  }
  for (const e of o) if (e.m !== 'tinted') shade(e.g, { aoY: 0, aoDepth: 0.6, aoStrength: 0.25, jitter: 0.06 });
  return o;
}

function mkHayBale() {
  const o = [];
  // Round bale lying on its side, axis along X.
  const body = uvs(xf(CY(0.72, 0.72, 1.5, 16), 0, 0.72, 0, 0, 0, Math.PI / 2), 3, 1.4);
  o.push({ m: 'straw', g: shade(body, { aoY: 0, aoDepth: 0.7, aoStrength: 0.3, jitter: 0.12 }) });
  // Twine bands: rings around the X axis the bale is rolled on.
  for (const x of [-0.42, 0, 0.42]) {
    o.push({ m: 'woodPale', g: shade(xf(TOR(0.73, 0.018, 4, 18), x, 0.72, 0, 0, Math.PI / 2, 0), { jitter: 0.1 }) });
  }
  // Loose straw sticking out of the ends and the crown — kills the "grey
  // cylinder" read instantly.
  for (let i = 0; i < 26; i++) {
    const a = (i / 26) * TAU + 0.3;
    const sx = i % 2 === 0 ? 0.78 : -0.78;
    const rr = 0.5 + ((i * 13) % 5) * 0.05;
    o.push({
      m: 'straw',
      g: shade(uvs(xf(B(0.02, 0.26, 0.02),
        sx, 0.72 + Math.sin(a) * rr, Math.cos(a) * rr,
        0.4 + ((i * 7) % 5) * 0.1, 0, 1.2 * Math.sign(sx)), 0.03, 0.12), { jitter: 0.16 }),
    });
  }
  for (let i = 0; i < 14; i++) {
    const t = (i / 14) * 1.4 - 0.7;
    o.push({
      m: 'straw',
      g: shade(uvs(xf(B(0.02, 0.22, 0.02), t, 1.46, ((i * 5) % 7 - 3) * 0.06,
        ((i * 3) % 5 - 2) * 0.16, 0, ((i * 11) % 5 - 2) * 0.14), 0.03, 0.12), { jitter: 0.16 }),
    });
  }
  return o;
}

function mkLantern() {
  const o = [];
  const H = 2.55;
  o.push({ m: 'stone', g: shade(uvs(xf(CY(0.11, 0.15, H, 8), 0, H * 0.5, 0), 0.4, 2), { aoY: 0, aoDepth: 0.6, aoStrength: 0.35, jitter: 0.07 }) });
  o.push({ m: 'stone', g: shade(uvs(xf(CY(0.26, 0.3, 0.13, 8), 0, 0.065, 0), 0.6, 0.1), { jitter: 0.08 }) });
  // Cross arm the lantern hangs from.
  o.push({ m: 'woodDark', g: shade(uvs(xf(B(0.55, 0.06, 0.06), 0.18, H - 0.06, 0), 0.3, 0.05), { jitter: 0.07 }) });
  o.push({ m: 'metalDark', g: xf(CY(0.012, 0.012, 0.22, 5), 0.42, H - 0.17, 0) });
  // Paper lantern: bulged lathe, warm and glowing.
  const pts = [
    V2(0.0001, 0), V2(0.13, 0.005), V2(0.2, 0.09), V2(0.235, 0.28),
    V2(0.235, 0.52), V2(0.2, 0.71), V2(0.13, 0.795), V2(0.0001, 0.8),
  ];
  const lant = LA(pts, 14);
  xf(lant, 0.42, H - 1.09, 0);
  o.push({ m: 'paper', g: shade(uvs(lant, 1, 1), { jitter: 0.05, topLift: 0.06, topY: H }) });
  for (const y of [H - 1.09, H - 0.295]) {
    o.push({ m: 'woodDark', g: xf(CY(0.075, 0.075, 0.035, 10), 0.42, y, 0) });
  }
  // Ribs, so it reads as paper over a frame.
  for (let i = 0; i < 5; i++) {
    o.push({ m: 'woodDark', g: xf(TOR(0.208 - Math.abs(i - 2) * 0.03, 0.008, 4, 12), 0.42, H - 0.95 + i * 0.14, 0, Math.PI / 2) });
  }
  o.push({ m: 'metalRed', g: shade(xf(CY(0.02, 0.05, 0.2, 6), 0.42, H - 1.19, 0), { jitter: 0.1 }) });
  return o;
}

function mkSignBoard() {
  const o = [];
  for (const sx of [-1, 1]) {
    o.push({ m: 'woodDark', g: uvs(xf(B(0.1, 2.0, 0.1), sx * 0.72, 1.0, 0), 0.06, 1) });
  }
  o.push({ m: 'sign', g: uvs(xf(B(1.74, 1.1, 0.08), 0, 1.55, 0), 1, 1) });
  o.push({ m: 'woodDark', g: uvs(xf(B(1.86, 0.09, 0.12), 0, 2.15, 0), 1, 0.06) });
  o.push({ m: 'woodDark', g: uvs(xf(B(1.86, 0.09, 0.12), 0, 0.95, 0), 1, 0.06) });
  // A little arrow plate bolted underneath.
  o.push({ m: 'metalGreen', g: uvs(xf(B(0.9, 0.24, 0.05), -0.1, 0.7, 0.02), 0.5, 0.14) });
  o.push({ m: 'metalGreen', g: xf(CONE(0.17, 0.24, 3), 0.42, 0.7, 0.02, Math.PI * 0.5, 0, -Math.PI * 0.5) });
  for (const e of o) shade(e.g, { aoY: 0, aoDepth: 0.7, aoStrength: 0.25, jitter: 0.06 });
  return o;
}

function mkMailbox() {
  const o = [];
  o.push({ m: 'concrete', g: uvs(xf(CY(0.14, 0.19, 0.12, 10), 0, 0.06, 0), 0.5, 0.1) });
  o.push({ m: 'metalDark', g: uvs(xf(CY(0.065, 0.065, 0.86, 8), 0, 0.49, 0), 0.3, 0.5) });
  // Body: a box with a half-round lid.
  o.push({ m: 'metalRed', g: uvs(xf(B(0.44, 0.4, 0.36), 0, 1.12, 0), 0.3, 0.26) });
  o.push({ m: 'metalRed', g: uvs(xf(CY(0.22, 0.22, 0.36, 12, false, Math.PI, Math.PI), 0, 1.32, 0, Math.PI * 0.5, 0, 0), 0.6, 0.3) });
  // Slot, hinge line, and the little flag.
  o.push({ m: 'metalDark', g: xf(B(0.3, 0.045, 0.02), 0, 1.34, 0.185) });
  o.push({ m: 'metalCream', g: uvs(xf(B(0.02, 0.34, 0.34), 0.225, 1.2, 0), 0.2, 0.2) });
  o.push({ m: 'metalCream', g: xf(B(0.03, 0.24, 0.02), -0.24, 1.42, 0) });
  o.push({ m: 'metalRed', g: xf(B(0.02, 0.14, 0.17), -0.24, 1.5, 0.09) });
  for (const e of o) shade(e.g, { aoY: 0, aoDepth: 0.5, aoStrength: 0.28, jitter: 0.05 });
  return o;
}

function mkBench() {
  const o = [];
  const W = 1.8;
  // Cast-iron end frames, built from a few boxes so the profile has a scroll.
  for (const sx of [-1, 1]) {
    const x = sx * (W * 0.5 - 0.1);
    o.push({ m: 'metalDark', g: uvs(xf(B(0.08, 0.44, 0.1), x, 0.22, 0.22), 0.05, 0.25) });
    o.push({ m: 'metalDark', g: uvs(xf(B(0.08, 0.44, 0.1), x, 0.22, -0.2), 0.05, 0.25) });
    o.push({ m: 'metalDark', g: uvs(xf(B(0.08, 0.1, 0.56), x, 0.44, 0.01), 0.05, 0.3) });
    o.push({ m: 'metalDark', g: uvs(xf(B(0.07, 0.62, 0.09), x, 0.74, -0.24, 0.19), 0.05, 0.35) });
    o.push({ m: 'metalDark', g: xf(CY(0.055, 0.055, 0.09, 8), x, 1.03, -0.35, 0, 0, Math.PI * 0.5) });
    o.push({ m: 'metalDark', g: uvs(xf(B(0.075, 0.1, 0.34), x, 0.02, 0.02), 0.05, 0.2) });
  }
  // Slats.
  for (let i = 0; i < 4; i++) {
    o.push({ m: 'woodPale', g: uvs(xf(B(W, 0.05, 0.12), 0, 0.49, -0.2 + i * 0.15), 1.1, 0.06) });
  }
  for (let i = 0; i < 3; i++) {
    const y = 0.68 + i * 0.17;
    o.push({ m: 'woodPale', g: uvs(xf(B(W, 0.12, 0.045), 0, y, -0.28 - i * 0.033, -0.19), 1.1, 0.07) });
  }
  for (const e of o) shade(e.g, { aoY: 0, aoDepth: 0.5, aoStrength: 0.28, jitter: 0.06 });
  return o;
}

function mkPlantPot() {
  const o = [];
  const pts = [
    V2(0.0001, 0), V2(0.21, 0), V2(0.235, 0.03), V2(0.295, 0.42),
    V2(0.32, 0.5), V2(0.335, 0.56), V2(0.31, 0.58), V2(0.285, 0.5),
    V2(0.24, 0.1), V2(0.0001, 0.08),
  ];
  o.push({ m: 'terracotta', g: shade(uvs(LA(pts, 14), 2, 1), { aoY: 0, aoDepth: 0.4, aoStrength: 0.3, jitter: 0.07 }) });
  o.push({ m: 'soil', g: shade(uvs(xf(CY(0.27, 0.26, 0.06, 14), 0, 0.5, 0), 1, 0.1), { jitter: 0.12 }) });
  // A stubby shrub: overlapping blobs, cel-shaded, no billboard cross.
  const blobs = [
    [0, 0.78, 0, 0.3], [0.16, 0.66, 0.1, 0.21], [-0.15, 0.68, -0.08, 0.19],
    [0.03, 0.96, -0.05, 0.19], [-0.1, 0.86, 0.14, 0.16],
  ];
  for (const [x, y, z, r] of blobs) {
    o.push({ m: 'foliage', g: shade(uvs(xf(SPH(r, 8, 6), x, y, z), 1, 1), { jitter: 0.13, topLift: 0.22, topY: 1.1 }) });
  }
  // A couple of flowers for the pop-saturation hit.
  for (let i = 0; i < 5; i++) {
    const a = i * 1.9;
    const g = SPH(0.05, 6, 4);
    xf(g, Math.cos(a) * 0.2, 0.88 + Math.sin(a * 2.1) * 0.08, Math.sin(a) * 0.18);
    ensureColor(g);
    const r = ratio(i % 2 ? '#ff4f9a' : '#ffd23f');
    const c = g.getAttribute('color');
    for (let k = 0; k < c.count; k++) c.setXYZ(k, r.r, r.g, r.b);
    o.push({ m: 'tinted', g });
  }
  return o;
}

function mkVendingMachine() {
  const o = [];
  const W = 1.0, H = 1.92, D = 0.76;
  o.push({ m: 'metalRed', g: shade(uvs(xf(B(W, H, D), 0, H * 0.5, 0), 0.5, 0.9), { aoY: 0, aoDepth: 0.55, aoStrength: 0.3, jitter: 0.05 }) });
  // Recessed lit product window.
  o.push({ m: 'lit', g: shade(uvs(xf(B(W * 0.68, H * 0.6, 0.02), -0.09, H * 0.6, D * 0.5 + 0.008), 1, 1), { jitter: 0.04 }) });
  // Product rows behind the glass.
  const hues = ['#3fe0e8', '#ffd23f', '#ff4f9a', '#b6f24a'];
  for (let row = 0; row < 4; row++) {
    for (let cx = 0; cx < 4; cx++) {
      const g = CY(0.045, 0.045, 0.12, 6);
      xf(g, -0.09 - 0.19 + cx * 0.126, 0.78 + row * 0.19, D * 0.5 + 0.02);
      ensureColor(g);
      const r = ratio(hues[(row + cx) % 4]);
      const c = g.getAttribute('color');
      for (let k = 0; k < c.count; k++) c.setXYZ(k, r.r, r.g, r.b);
      o.push({ m: 'tinted', g });
    }
  }
  o.push({ m: 'glass', g: shade(uvs(xf(B(W * 0.7, H * 0.62, 0.02), -0.09, H * 0.6, D * 0.5 + 0.036), 1, 1), { jitter: 0.03 }) });
  o.push({ m: 'metalDark', g: shade(uvs(xf(B(W * 0.74, H * 0.66, 0.03), -0.09, H * 0.6, D * 0.5 + 0.001), 0.5, 0.5), { jitter: 0.05 }) });
  // Button column, coin slot, delivery flap.
  for (let i = 0; i < 5; i++) {
    o.push({ m: 'metalCream', g: shade(xf(B(0.1, 0.07, 0.02), W * 0.5 - 0.14, 1.32 - i * 0.115, D * 0.5 + 0.014), { jitter: 0.05 }) });
  }
  o.push({ m: 'metalDark', g: shade(xf(B(0.14, 0.2, 0.025), W * 0.5 - 0.14, 1.52, D * 0.5 + 0.014), { jitter: 0.05 }) });
  o.push({ m: 'neonCyan', g: shade(xf(B(0.05, 0.012, 0.02), W * 0.5 - 0.14, 1.5, D * 0.5 + 0.028), { jitter: 0.02 }) });
  o.push({ m: 'metalDark', g: shade(uvs(xf(B(W * 0.66, 0.2, 0.03), -0.09, 0.3, D * 0.5 + 0.012), 0.5, 0.2), { jitter: 0.05 }) });
  // Branded crown band.
  o.push({ m: 'neon', g: shade(uvs(xf(B(W * 1.005, 0.22, D * 1.005), 0, H - 0.13, 0), 1, 1), { jitter: 0.03 }) });
  o.push({ m: 'metalDark', g: shade(uvs(xf(B(W * 1.02, 0.05, D * 1.02), 0, H + 0.01, 0), 1, 1), { jitter: 0.04 }) });
  // Feet, so it doesn't look glued to the pavement.
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    o.push({ m: 'metalDark', g: xf(B(0.1, 0.06, 0.1), sx * (W * 0.5 - 0.1), 0.03, sz * (D * 0.5 - 0.1)) });
  }
  return o;
}

function mkBollard() {
  const o = [];
  const H = 1.02;
  o.push({ m: 'concrete', g: shade(uvs(xf(CY(0.3, 0.34, 0.09, 12), 0, 0.045, 0), 1, 0.1), { jitter: 0.09 }) });
  o.push({ m: 'metalDark', g: shade(uvs(xf(CY(0.13, 0.16, H, 12), 0, H * 0.5, 0), 0.6, 1.4), { aoY: 0, aoDepth: 0.3, aoStrength: 0.3, jitter: 0.06 }) });
  o.push({ m: 'metalDark', g: shade(xf(SPH(0.13, 12, 6), 0, H, 0, 0, 0, 0, 1, 0.62, 1), { jitter: 0.05 }) });
  // Two reflective bands — the thing your eye actually tracks at speed.
  o.push({ m: 'neonCyan', g: shade(xf(CY(0.142, 0.142, 0.09, 12), 0, H - 0.16, 0), { jitter: 0.03 }) });
  o.push({ m: 'metalCream', g: shade(xf(CY(0.152, 0.155, 0.07, 12), 0, 0.24, 0), { jitter: 0.04 }) });
  return o;
}

function mkScaffold() {
  const o = [];
  const W = 3.2, H = 4.4, D = 1.3;
  const tube = (x, y, z, len, axis) => {
    const g = CY(0.042, 0.042, len, 7);
    if (axis === 'x') xf(g, x, y, z, 0, 0, Math.PI / 2);
    else if (axis === 'z') xf(g, x, y, z, Math.PI / 2, 0, 0);
    else xf(g, x, y, z);
    return uvs(g, 0.2, len * 0.4);
  };
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    o.push({ m: 'metal', g: tube(sx * W * 0.5, H * 0.5, sz * D * 0.5, H) });
    o.push({ m: 'metalDark', g: xf(B(0.16, 0.05, 0.16), sx * W * 0.5, 0.025, sz * D * 0.5) });
  }
  for (const y of [1.05, 2.2, 3.35, 4.35]) {
    for (const sz of [-1, 1]) o.push({ m: 'metal', g: tube(0, y, sz * D * 0.5, W, 'x') });
    for (const sx of [-1, 1]) o.push({ m: 'metal', g: tube(sx * W * 0.5, y, 0, D, 'z') });
  }
  // Diagonal braces on both long faces.
  for (const sz of [-1, 1]) {
    for (let i = 0; i < 2; i++) {
      const g = CY(0.036, 0.036, 3.4, 6);
      xf(g, i ? -0.8 : 0.8, 1.62 + i * 1.15, sz * D * 0.5, 0, 0, (i ? 1 : -1) * 1.12);
      o.push({ m: 'metalDark', g: uvs(g, 0.2, 1.4) });
    }
  }
  // Working platform planks and a kickboard.
  for (let i = 0; i < 4; i++) {
    o.push({ m: 'woodPale', g: uvs(xf(B(W - 0.1, 0.05, 0.3), 0, 2.28, -D * 0.5 + 0.2 + i * 0.31), 1.6, 0.15) });
  }
  o.push({ m: 'woodDark', g: uvs(xf(B(W - 0.1, 0.18, 0.04), 0, 2.4, D * 0.5 - 0.06), 1.6, 0.1) });
  // A bucket and a coil of rope for life.
  o.push({ m: 'metalCream', g: uvs(xf(CY(0.15, 0.12, 0.3, 10), 1.0, 2.46, -0.1), 0.6, 0.2) });
  o.push({ m: 'rust', g: xf(TOR(0.16, 0.03, 4, 12), -0.9, 2.34, 0.1, Math.PI / 2) });
  for (const e of o) shade(e.g, { aoY: 0, aoDepth: 1.2, aoStrength: 0.22, jitter: 0.07 });
  return o;
}

function mkBillboard() {
  const o = [];
  const W = 6.4, PH = 3.1, BH = 5.6;
  for (const sx of [-1, 1]) {
    const x = sx * W * 0.28;
    o.push({ m: 'metalDark', g: uvs(xf(CY(0.13, 0.17, BH, 8), x, BH * 0.5, 0), 0.5, 3) });
    o.push({ m: 'concrete', g: uvs(xf(B(0.7, 0.16, 0.7), x, 0.08, 0), 0.4, 0.1) });
    // Lattice cross-bracing between the legs.
    for (let i = 0; i < 4; i++) {
      o.push({ m: 'metalDark', g: uvs(xf(B(0.07, 1.6, 0.07), x, 0.9 + i * 1.2, 0, 0, 0, (i % 2 ? 1 : -1) * 0.55), 0.05, 0.8) });
    }
  }
  o.push({ m: 'metalDark', g: uvs(xf(B(W * 0.72, 0.14, 0.14), 0, BH - 0.4, 0), 1, 0.1) });
  o.push({ m: 'banner', g: uvs(xf(B(W, PH, 0.1), 0, BH + PH * 0.5 - 0.3, 0.03), 1, 1) });
  o.push({ m: 'metalDark', g: uvs(xf(B(W + 0.2, 0.16, 0.2), 0, BH + PH - 0.24, 0), 1, 0.1) });
  o.push({ m: 'metalDark', g: uvs(xf(B(W + 0.2, 0.16, 0.2), 0, BH - 0.36, 0), 1, 0.1) });
  // Maintenance walkway.
  o.push({ m: 'metal', g: uvs(xf(B(W * 0.9, 0.05, 0.4), 0, BH - 0.62, 0.28), 2, 0.2) });
  o.push({ m: 'metalDark', g: uvs(xf(B(W * 0.9, 0.35, 0.03), 0, BH - 0.42, 0.47), 2, 0.2) });
  // Three gooseneck spot lamps.
  for (let i = -1; i <= 1; i++) {
    const x = i * W * 0.3;
    o.push({ m: 'metalDark', g: xf(CY(0.03, 0.03, 0.6, 6), x, BH - 0.9, 0.5, 0.5) });
    o.push({ m: 'metalCream', g: uvs(xf(CONE(0.14, 0.24, 8), x, BH - 1.16, 0.72, -2.5), 0.4, 0.4) });
    o.push({ m: 'lit', g: uvs(xf(CY(0.12, 0.12, 0.02, 8), x, BH - 1.06, 0.76, -2.5), 1, 1) });
  }
  for (const e of o) shade(e.g, { aoY: 0, aoDepth: 2, aoStrength: 0.2, jitter: 0.06 });
  return o;
}

function mkWaterTower() {
  const o = [];
  const LEG = 6.2, TR = 2.15;
  for (let i = 0; i < 4; i++) {
    const a = i * (TAU / 4) + Math.PI / 4;
    const bx = Math.cos(a) * 2.4, bz = Math.sin(a) * 2.4;
    const tx = Math.cos(a) * 1.6, tz = Math.sin(a) * 1.6;
    const dx = tx - bx, dz = tz - bz;
    const len = Math.sqrt(dx * dx + dz * dz + LEG * LEG);
    const g = CY(0.11, 0.14, len, 7);
    // Splay each leg outward: rotate the +Y axis onto the leg direction.
    _v3.set(dx, LEG, dz).normalize();
    _q.setFromUnitVectors(_up, _v3);
    g.applyQuaternion(_q);
    g.translate((bx + tx) * 0.5, LEG * 0.5, (bz + tz) * 0.5);
    o.push({ m: 'metalDark', g: uvs(g, 0.5, 3) });
    o.push({ m: 'concrete', g: uvs(xf(B(0.6, 0.2, 0.6), bx, 0.1, bz), 0.4, 0.1) });
  }
  // Ring bracing.
  for (const y of [2.0, 4.0]) {
    const r = 2.4 - (y / LEG) * 0.8;
    o.push({ m: 'metalDark', g: xf(TOR(r, 0.05, 4, 16), 0, y, 0, Math.PI / 2) });
  }
  for (let i = 0; i < 4; i++) {
    const a = i * (TAU / 4) + Math.PI / 4 + 0.39;
    o.push({ m: 'metalDark', g: xf(B(0.06, 2.4, 0.06), Math.cos(a) * 2.1, 3.0, Math.sin(a) * 2.1, 0.5, -a, 0.5) });
  }
  // Tank: staved timber with steel bands and a conical roof.
  const pts = [V2(0.0001, 0), V2(TR, 0), V2(TR, 3.0), V2(0.0001, 3.05)];
  const tank = LA(pts, 20);
  xf(tank, 0, LEG, 0);
  o.push({ m: 'woodDark', g: shade(uvs(tank, 8, 2), { jitter: 0.07, topLift: 0.1, topY: LEG + 3 }) });
  for (let i = 0; i < 3; i++) {
    o.push({ m: 'rust', g: shade(xf(TOR(TR + 0.025, 0.035, 4, 20), 0, LEG + 0.4 + i * 1.05, 0, Math.PI / 2), { jitter: 0.09 }) });
  }
  o.push({ m: 'roofMetalTop', g: shade(uvs(xf(CONE(TR + 0.28, 1.05, 20), 0, LEG + 3.5, 0), 3, 1), { jitter: 0.08 }) });
  o.push({ m: 'metalDark', g: xf(CY(0.06, 0.06, 0.7, 6), 0, LEG + 4.3, 0) });
  o.push({ m: 'neonCyan', g: xf(SPH(0.14, 8, 6), 0, LEG + 4.65, 0) });
  // Ladder up one leg.
  for (let i = 0; i < 14; i++) {
    o.push({ m: 'metal', g: xf(B(0.42, 0.03, 0.03), 1.95, 0.6 + i * 0.44, 0.0) });
  }
  for (const sx of [-1, 1]) {
    o.push({ m: 'metal', g: xf(B(0.035, 6.4, 0.035), 1.95 + sx * 0.2, 3.4, 0) });
  }
  // Down-pipe.
  o.push({ m: 'rust', g: uvs(xf(CY(0.14, 0.14, LEG - 0.4, 8), -1.9, (LEG - 0.4) * 0.5, 0.7), 0.5, 3) });
  for (const e of o) if (!e.g.getAttribute('color')) shade(e.g, { aoY: 0, aoDepth: 2, aoStrength: 0.2, jitter: 0.06 });
  return o;
}

function mkPhoneBox() {
  const o = [];
  const W = 0.98, H = 2.5, D = 0.98;
  o.push({ m: 'metalRed', g: uvs(xf(B(W, 0.16, D), 0, 0.08, 0), 0.5, 0.1) });
  // Corner posts.
  for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
    o.push({ m: 'metalRed', g: uvs(xf(B(0.13, H - 0.3, 0.13), sx * (W * 0.5 - 0.065), H * 0.5, sz * (D * 0.5 - 0.065)), 0.1, 1.2) });
  }
  // Glazing: three stacked panes per side, with the mullions drawn in.
  for (let side = 0; side < 4; side++) {
    const a = side * (TAU / 4);
    const nx = Math.sin(a), nz = Math.cos(a);
    const isDoor = side === 0;
    for (let i = 0; i < 3; i++) {
      const y = 0.72 + i * 0.58;
      o.push({
        m: 'glass',
        g: uvs(xf(B(W - 0.2, 0.5, 0.03), nx * (D * 0.5 - 0.03), y, nz * (D * 0.5 - 0.03), 0, a, 0), 1, 1),
      });
      o.push({
        m: 'metalRed',
        g: uvs(xf(B(W - 0.16, 0.07, 0.05), nx * (D * 0.5 - 0.028), y + 0.29, nz * (D * 0.5 - 0.028), 0, a, 0), 0.4, 0.05),
      });
    }
    if (isDoor) {
      o.push({ m: 'metalCream', g: xf(B(0.05, 0.24, 0.05), 0.28, 1.2, D * 0.5 + 0.02) });
    } else {
      o.push({ m: 'metalRed', g: uvs(xf(B(W - 0.2, 0.42, 0.06), nx * (D * 0.5 - 0.03), 0.42, nz * (D * 0.5 - 0.03), 0, a, 0), 0.5, 0.2) });
    }
  }
  // Crown with the lit lettering, and a domed roof.
  o.push({ m: 'metalRed', g: uvs(xf(B(W + 0.06, 0.3, D + 0.06), 0, H - 0.22, 0), 0.6, 0.2) });
  for (let side = 0; side < 4; side++) {
    const a = side * (TAU / 4);
    o.push({
      m: 'lit',
      g: uvs(xf(B(W - 0.24, 0.17, 0.02), Math.sin(a) * (D * 0.5 + 0.035), H - 0.22, Math.cos(a) * (D * 0.5 + 0.035), 0, a, 0), 1, 1),
    });
  }
  o.push({ m: 'metalRed', g: shade(xf(SPH(0.62, 14, 7), 0, H - 0.08, 0, 0, 0, 0, 0.86, 0.42, 0.86), { jitter: 0.05 }) });
  o.push({ m: 'metalCream', g: xf(CY(0.05, 0.05, 0.14, 6), 0, H + 0.24, 0) });
  for (const e of o) if (!e.g.getAttribute('color')) shade(e.g, { aoY: 0, aoDepth: 0.8, aoStrength: 0.28, jitter: 0.05 });
  return o;
}

function mkBamboo() {
  const o = [];
  const canes = [
    [0, 0, 5.4, 0.055, 0.03, 0.02], [0.34, 0.18, 4.6, 0.048, -0.05, 0.04],
    [-0.3, 0.24, 5.0, 0.05, 0.04, -0.05], [0.16, -0.34, 4.1, 0.044, -0.03, -0.03],
    [-0.22, -0.28, 4.9, 0.052, 0.05, 0.03], [0.05, 0.42, 3.6, 0.04, -0.02, 0.05],
  ];
  for (const [x, z, h, r, lx, lz] of canes) {
    o.push({ m: 'bamboo', g: shade(uvs(xf(CY(r * 0.78, r, h, 7), x, h * 0.5, z, lx, 0, lz), 0.25, h * 0.6), { aoY: 0, aoDepth: 1.0, aoStrength: 0.3, jitter: 0.08, topLift: 0.18, topY: h }) });
    const nodes = Math.floor(h / 0.62);
    for (let i = 1; i <= nodes; i++) {
      const y = i * 0.62;
      o.push({ m: 'bamboo', g: shade(xf(CY(r * 1.16, r * 1.16, 0.05, 7), x + lx * y, y, z + lz * y), { jitter: 0.1 }) });
    }
    // Leaf sprays: narrow blades fanning up and out, not horizontal discs.
    for (let i = 0; i < 7; i++) {
      const a = i * 0.92 + x;
      const y = h * (0.55 + i * 0.062);
      const bx = x + lx * y, bz = z + lz * y;
      const g = SPH(0.34, 7, 5);
      // Long, thin, and thick enough to catch the light on two faces.
      xf(g, 0, 0, 0, 0, 0, 0, 0.24, 0.16, 1.0);
      g.translate(0, 0, 0.34);
      g.rotateX(-0.55);
      g.rotateY(a);
      g.translate(bx, y, bz);
      o.push({ m: 'foliage', g: shade(uvs(g, 1, 1), { jitter: 0.13, topLift: 0.28, topY: h }) });
    }
  }
  return o;
}

function mkSnowman() {
  const o = [];
  o.push({ m: 'snow', g: shade(uvs(xf(SPH(0.58, 14, 9), 0, 0.5, 0, 0, 0, 0, 1, 0.9, 1), 1, 1), { aoY: 0, aoDepth: 0.5, aoStrength: 0.3, jitter: 0.05, topLift: 0.1, topY: 1.8 }) });
  o.push({ m: 'snow', g: shade(uvs(xf(SPH(0.42, 13, 8), 0, 1.16, 0, 0, 0, 0, 1, 0.94, 1), 1, 1), { jitter: 0.05, topLift: 0.12, topY: 1.8 }) });
  o.push({ m: 'snow', g: shade(uvs(xf(SPH(0.3, 12, 8), 0, 1.66, 0), 1, 1), { jitter: 0.05, topLift: 0.16, topY: 1.9 }) });
  // Carrot, coal eyes and buttons, stick arms, bucket hat, scarf.
  const carrot = CONE(0.065, 0.3, 7);
  xf(carrot, 0, 1.68, 0.32, Math.PI * 0.5);
  ensureColor(carrot);
  {
    const r = ratio('#ff8a3d'); const c = carrot.getAttribute('color');
    for (let k = 0; k < c.count; k++) c.setXYZ(k, r.r, r.g, r.b);
  }
  o.push({ m: 'tinted', g: carrot });
  for (const sx of [-1, 1]) {
    o.push({ m: 'metalDark', g: xf(SPH(0.045, 6, 5), sx * 0.1, 1.75, 0.26) });
  }
  for (let i = 0; i < 3; i++) {
    o.push({ m: 'metalDark', g: xf(SPH(0.05, 6, 5), 0, 1.02 + i * 0.17, 0.38 - i * 0.03) });
  }
  for (const sx of [-1, 1]) {
    o.push({ m: 'woodDark', g: xf(B(0.038, 0.72, 0.038), sx * 0.5, 1.3, 0, 0, 0, sx * 0.75) });
    o.push({ m: 'woodDark', g: xf(B(0.028, 0.24, 0.028), sx * 0.78, 1.5, 0, 0, 0, sx * 0.3) });
  }
  o.push({ m: 'metal', g: shade(uvs(xf(CY(0.24, 0.3, 0.34, 12), 0, 2.0, 0), 0.8, 0.3), { jitter: 0.07 }) });
  o.push({ m: 'metal', g: xf(TOR(0.31, 0.02, 4, 14), 0, 1.86, 0, Math.PI / 2) });
  const scarf = TOR(0.31, 0.075, 5, 16);
  xf(scarf, 0, 1.44, 0, Math.PI / 2);
  ensureColor(scarf);
  {
    const r = ratio('#e0473f'); const c = scarf.getAttribute('color');
    for (let k = 0; k < c.count; k++) c.setXYZ(k, r.r, r.g, r.b);
  }
  o.push({ m: 'tinted', g: scarf });
  return o;
}

// ---------------------------------------------------------------------------
// The kind table.
//
// `kick` is metres-per-second of speed the CAR loses at a full-speed hit. Read
// it as the honest tuning knob it is: 0.06 is imperceptible, 3.4 is a crash.
// ---------------------------------------------------------------------------

const KINDS = [
  {
    name: 'crate', build: mkCrate, mass: 26, breakSpeed: 2.2, kick: 0.16, weight: 235,
    surface: SURFACE.WOOD, score: 40, sfx: 'woodBreak', outline: true,
    box: [0.46, 0.44, 0.46], boxY: 0.44, radius: 0.66, scatter: 'cluster',
    debris: [['plank', 6, 1], ['splinter', 5, 1], ['panelWood', 1, 1]],
    fx: [['woodSplinter', 14], ['impactPuff', 4]], fxScale: 0.9,
  },
  {
    name: 'barrel', build: mkBarrel, mass: 62, breakSpeed: 2.2, kick: 0.3, weight: 185,
    surface: SURFACE.WOOD, score: 60, sfx: 'woodBreak', outline: true,
    cyl: [0.37, 1.0], radius: 0.55, scatter: 'cluster',
    debris: [['stave', 5, 1], ['hoop', 3, 1], ['splinter', 3, 1], ['waterBlob', 6, 1]],
    fx: [['woodSplinter', 12], ['waterSpray', 14], ['splashRing', 1]],
    sheet: 2.6,
  },
  {
    name: 'fence', build: mkFence, mass: 45, breakSpeed: 1.8, kick: 0.2, weight: 260,
    surface: SURFACE.WOOD, score: 35, sfx: 'woodBreak', outline: true,
    box: [1.25, 0.58, 0.11], boxY: 0.58, radius: 1.3, scatter: 'line',
    debris: [['plank', 4, 1], ['plankPale', 5, 1], ['splinter', 4, 1]],
    fx: [['woodSplinter', 16], ['impactPuff', 3]],
  },
  {
    name: 'marketStall', build: mkMarketStall, mass: 130, breakSpeed: 3.0, kick: 0.45, weight: 40,
    surface: SURFACE.WOOD, score: 200, sfx: 'crunch', outline: true,
    box: [1.4, 1.2, 0.8], boxY: 1.2, radius: 1.9, scatter: 'market',
    debris: [['cloth', 4, 1], ['plank', 5, 1], ['fruit', 8, 1], ['panelWood', 2, 1], ['splinter', 4, 1]],
    fx: [['woodSplinter', 14], ['confetti', 16], ['impactPuff', 6]], fxScale: 1.25,
  },
  {
    name: 'fruitCart', build: mkFruitCart, mass: 95, breakSpeed: 2.2, kick: 0.3, weight: 36,
    surface: SURFACE.WOOD, score: 150, sfx: 'crunch', outline: true,
    box: [1.05, 0.75, 0.7], boxY: 0.75, radius: 1.4, scatter: 'market',
    debris: [['fruit', 10, 1], ['plank', 4, 1], ['hoop', 2, 1], ['cloth', 2, 1], ['splinter', 3, 1]],
    fx: [['confetti', 22], ['woodSplinter', 10]],
  },
  {
    name: 'hayBale', build: mkHayBale, mass: 190, breakSpeed: 1.8, kick: 0.35, weight: 110,
    surface: SURFACE.GRASS, score: 70, sfx: 'crunch', outline: true,
    cyl: [0.72, 1.5, 'x'], radius: 1.0, scatter: 'rural',
    debris: [['straw', 14, 1], ['snowball', 0, 1]],
    fx: [['grassClipping', 34], ['dustPuff', 8]], fxScale: 1.15,
  },
  {
    name: 'lantern', build: mkLantern, mass: 22, breakSpeed: 1.4, kick: 0.06, weight: 155,
    surface: SURFACE.STONE, score: 30, sfx: 'glass', outline: true,
    cyl: [0.2, 2.55], radius: 0.6, scatter: 'roadside', roadGap: 1.5,
    debris: [['paper', 6, 1], ['splinter', 4, 1], ['flame', 2, 1], ['ceramic', 2, 1]],
    fx: [['paperScrap', 14], ['emberRise', 12], ['impactPuff', 3]], fxScale: 0.8,
  },
  {
    name: 'signBoard', build: mkSignBoard, mass: 48, breakSpeed: 2.4, kick: 0.22, weight: 90,
    surface: SURFACE.WOOD, score: 55, sfx: 'woodBreak', outline: true,
    box: [0.9, 1.1, 0.12], boxY: 1.1, radius: 1.1, scatter: 'roadside', roadGap: 1.6,
    debris: [['signScrap', 3, 1], ['plank', 3, 1], ['splinter', 4, 1], ['panelMetal', 1, 1]],
    fx: [['woodSplinter', 12], ['paperScrap', 8]],
  },
  {
    name: 'mailbox', build: mkMailbox, mass: 32, breakSpeed: 2.2, kick: 0.18, weight: 60,
    surface: SURFACE.METAL, score: 45, sfx: 'metalScrape', outline: true,
    box: [0.26, 0.78, 0.24], boxY: 0.78, radius: 0.5, scatter: 'roadside', roadGap: 1.3,
    debris: [['panelPaint', 4, 1], ['paper', 8, 1], ['tube', 1, 1]],
    fx: [['paperScrap', 16], ['sparks', 8]], fxScale: 0.85,
  },
  {
    name: 'bench', build: mkBench, mass: 78, breakSpeed: 2.8, kick: 0.35, weight: 70,
    surface: SURFACE.WOOD, score: 65, sfx: 'woodBreak', outline: true,
    box: [0.92, 0.55, 0.36], boxY: 0.55, radius: 1.05, scatter: 'roadside', roadGap: 3.0,
    debris: [['plankPale', 6, 1], ['panelMetal', 2, 1], ['splinter', 3, 1]],
    fx: [['woodSplinter', 14], ['sparks', 6]],
  },
  {
    name: 'plantPot', build: mkPlantPot, mass: 38, breakSpeed: 1.8, kick: 0.14, weight: 120,
    surface: SURFACE.STONE, score: 35, sfx: 'crunch', outline: true,
    cyl: [0.34, 0.6], radius: 0.5, scatter: 'roadside', roadGap: 1.2,
    debris: [['ceramic', 6, 1], ['rubble', 2, 0.5], ['leafScrap', 6, 1]],
    fx: [['dustPuff', 8], ['leaf', 10]], fxScale: 0.85,
  },
  {
    name: 'vendingMachine', build: mkVendingMachine, mass: 280, breakSpeed: 2.0, kick: 1.3, weight: 40,
    surface: SURFACE.METAL, score: 250, sfx: 'glass', outline: true,
    box: [0.5, 0.96, 0.38], boxY: 0.96, radius: 0.8, scatter: 'roadside', roadGap: 5.0,
    debris: [['panelPaint', 4, 1], ['glass', 6, 1], ['can', 10, 1], ['spark', 6, 1], ['panelMetal', 2, 1]],
    fx: [['glassShard', 18], ['sparks', 14], ['impactPuff', 5]],
  },
  {
    // NOT PLACED. weight 0 keeps the kind (and its debris/FX wiring) alive for
    // anything that spawns one explicitly, while removing it from the world.
    //
    // At 850 kg with kick 2.6 a bollard is a hard stop, not something you smash
    // through, and `obstacle: true` put it INSIDE a driving lane via
    // _placeObstacleLines while `roadGap: 0.9` lined the verges with more. The
    // result was free-standing posts guarding bridge approaches and kerbs all
    // over the island — they read as scenery and then bounce you off the road.
    // Crates and barrels stay in the obstacle lines: those break.
    name: 'bollard', build: mkBollard, mass: 850, breakSpeed: 3.2, kick: 2.6, weight: 0,
    surface: SURFACE.STONE, score: 90, sfx: 'impactHeavy', outline: true,
    cyl: [0.18, 1.02], radius: 0.45, scatter: 'roadside', roadGap: 0.9, obstacle: false,
    debris: [['rubble', 3, 1], ['panelMetal', 1, 1], ['spark', 5, 1]],
    fx: [['sparks', 16], ['dustPuff', 8], ['shockwave', 1]], fxScale: 1.1,
  },
  {
    name: 'scaffold', build: mkScaffold, mass: 430, breakSpeed: 2.4, kick: 1.1, weight: 22,
    surface: SURFACE.METAL, score: 300, sfx: 'metalScrape', outline: true,
    box: [1.65, 2.25, 0.75], boxY: 2.25, radius: 2.0, scatter: 'roadside', roadGap: 6.5,
    debris: [['tube', 8, 1], ['plankPale', 4, 1], ['panelMetal', 2, 1], ['spark', 4, 1]],
    fx: [['sparks', 18], ['dustPuff', 10], ['woodSplinter', 8]], fxScale: 1.4,
  },
  {
    name: 'billboard', build: mkBillboard, mass: 950, breakSpeed: 7.0, kick: 1.7, weight: 12,
    surface: SURFACE.METAL, score: 400, sfx: 'metalScrape', outline: true,
    box: [3.3, 4.4, 0.4], boxY: 4.4, radius: 4.0, scatter: 'roadside', roadGap: 7.5,
    debris: [['signScrap', 6, 1.4], ['tube', 5, 1], ['panelMetal', 3, 1], ['spark', 5, 1]],
    fx: [['paperScrap', 22], ['sparks', 14], ['dustPuff', 8]], fxScale: 1.6,
  },
  {
    name: 'waterTower', build: mkWaterTower, mass: 3200, breakSpeed: 8.0, kick: 3.4, weight: 6,
    surface: SURFACE.METAL, score: 800, sfx: 'impactHeavy', outline: true,
    cyl: [2.2, 3.2, 'y', 7.6], radius: 3.0, scatter: 'far', roadGap: 7.0,
    debris: [['panelMetal', 6, 1.3], ['tube', 5, 1.2], ['waterBlob', 14, 1.4], ['hoop', 3, 1.4], ['plank', 4, 1.2]],
    fx: [['waterSpray', 46], ['splashRing', 2], ['sparks', 8]], fxScale: 2.0,
    sheet: 14,
  },
  {
    name: 'phoneBox', build: mkPhoneBox, mass: 340, breakSpeed: 2.2, kick: 1.2, weight: 20,
    surface: SURFACE.METAL, score: 220, sfx: 'glass', outline: true,
    box: [0.52, 1.25, 0.52], boxY: 1.25, radius: 0.8, scatter: 'roadside', roadGap: 5.0,
    debris: [['glass', 9, 1], ['panelPaint', 4, 1], ['tube', 2, 1]],
    fx: [['glassShard', 24], ['sparks', 8]],
  },
  {
    name: 'bamboo', build: mkBamboo, mass: 26, breakSpeed: 1.4, kick: 0.07, weight: 90,
    surface: SURFACE.WOOD, score: 30, sfx: 'woodBreak', outline: true,
    cyl: [0.55, 5.0], radius: 0.9, scatter: 'rural',
    debris: [['bambooSeg', 8, 1], ['leafScrap', 8, 1], ['splinter', 3, 1]],
    fx: [['woodSplinter', 12], ['leaf', 16]],
  },
  {
    name: 'snowmanStack', build: mkSnowman, mass: 85, breakSpeed: 1.4, kick: 0.1, weight: 24,
    surface: SURFACE.STONE, score: 120, sfx: 'crunch', outline: true,
    cyl: [0.6, 1.9], radius: 0.8, scatter: 'far',
    debris: [['snowball', 9, 1], ['splinter', 4, 1], ['panelMetal', 1, 0.6]],
    fx: [['dustPuff', 18], ['impactPuff', 6]], fxScale: 1.05,
  },
];

export const PROP_KINDS = KINDS.map((k) => k.name);

// ---------------------------------------------------------------------------
// PropSystem
// ---------------------------------------------------------------------------

const TIER_COUNT = { low: 0.34, medium: 0.62, high: 1.0, ultra: 1.45 };

export class PropSystem {
  /**
   * @param {object} o
   * @param {THREE.Object3D} o.scene       parent for every mesh this owns
   * @param {object} o.collision           {tri, colliders}
   * @param {object} o.rng                 seeded stream from rng.js
   * @param {object} o.heightfield         optional
   * @param {object} o.network             optional RoadNetwork
   * @param {object} [o.physics]           external PhysicsWorld (else private)
   * @param {object} [o.particles]         optional ParticleSystem
   * @param {object} [o.audio]             optional AudioEngine
   * @param {THREE.Camera} [o.camera]      streaming centre when there is no car
   */
  constructor(o = {}) {
    this.scene = o.scene || null;
    this.collision = o.collision || null;
    this.colliders = (o.collision && o.collision.colliders) || null;
    this.tri = (o.collision && o.collision.tri) || null;
    this.heightfield = o.heightfield || null;
    this.network = o.network || null;
    this.particles = o.particles || null;
    this.audio = o.audio || null;
    this.camera = o.camera || null;
    this.quality = o.quality || Settings.qualityTier();
    this.rng = o.rng || makeRng('props');

    const bud = budget();
    this.debrisMax = o.debrisMax || bud.debrisMax || 220;
    this.streamRadius = o.propRadius || bud.propRadius || 520;
    this.countScale = o.countScale === undefined
      ? (TIER_COUNT[this.quality] || 1.0) : o.countScale;
    // How many props may actually shatter in a single frame. See update().
    this.breaksPerFrame = o.breaksPerFrame || (this.quality === 'low' ? 12 : 26);

    this.root = new THREE.Group();
    this.root.name = 'props';
    if (this.scene) this.scene.add(this.root);
    this.debrisRoot = new THREE.Group();
    this.debrisRoot.name = 'propDebris';
    if (this.scene) this.scene.add(this.debrisRoot);

    this._families = buildFamilies(this.rng.fork('families'));
    this._kinds = [];
    this._kindByName = new Map();
    this._buildKindMeshes();
    this._buildDebrisMeshes();
    this._buildSheets();

    this.props = [];
    this._grid = new Map();          // spatial hash of intact props
    this._cell = 12;
    this._pending = [];              // staggered break queue
    this._pendFree = [];
    for (let i = 0; i < 2048; i++) {
      this._pending.push({ index: i, prop: null, t: 0, x: 0, y: 0, z: 0, impulse: 0, source: null, live: false });
      this._pendFree.push(i);
    }
    this._pendingCount = 0;

    // Debris chunks are simulated in a private world so a missing/foreign
    // physics owner can never stall the whole game. Only the heightfield and
    // the triangle soup are exposed to it: the analytic ColliderSet is a linear
    // scan, and 220 chunks probing 1500 prop colliders every sub-step is the
    // one thing that would genuinely blow the frame budget.
    this._ownPhysics = !o.physics;
    this.physics = o.physics || new PhysicsWorld({
      world: this._makeCollisionFacade(),
      gravity: -22,
      maxBodies: this.debrisMax + 16,
    });

    this._chunks = [];
    this._free = [];
    this._cursor = 0;
    this._spawnClock = 0;
    this._buildChunkPool();

    this._streamAt = new THREE.Vector3(1e9, 1e9, 1e9);
    this._elapsed = 0;
    this._placed = false;

    this.stats = {
      props: 0, alive: 0, instances: 0, colliders: 0,
      debris: 0, debrisMax: this.debrisMax, destroyed: 0, breakMs: 0,
    };

    this._onImpact = (e) => this._handleCarImpact(e);
    bus.on(EV.CAR_IMPACT, this._onImpact);
  }

  // -- construction ---------------------------------------------------------

  _buildKindMeshes() {
    const M = materials();
    // The water-tower roof asks for a metal roof look that only it needs.
    if (!M.roofMetalTop) {
      M.roofMetalTop = createToonMaterial({
        vertexColors: true, outline: false, color: lin('#96c8ec'),
        map: Tex.get('roofMetal'), roughness: 0.5, specular: 0.4,
      });
    }
    for (let i = 0; i < KINDS.length; i++) {
      const def = KINDS[i];
      const entries = def.build();
      const buckets = new Map();
      for (const e of entries) {
        let list = buckets.get(e.m);
        if (!list) buckets.set(e.m, (list = []));
        list.push(e.g);
      }
      const parts = [];
      for (const [key, list] of buckets) {
        const geo = mergeAll(list);
        geo.computeBoundingSphere();
        parts.push({ key, geo, mat: M[key] || M.wood });
      }
      // Biggest bucket first so the silhouette part is index 0 (it carries the
      // outline hull).
      parts.sort((a, b) => b.geo.getAttribute('position').count - a.geo.getAttribute('position').count);
      const st = {
        def, index: i, name: def.name, parts, meshes: [], outlines: [],
        props: [], count: 0, capacity: 0, dirty: false,
      };
      this._kinds.push(st);
      this._kindByName.set(def.name, st);
    }
  }

  /** Allocate the InstancedMeshes once the per-kind population is known. */
  _allocInstances() {
    for (const st of this._kinds) {
      const cap = Math.max(1, st.props.length);
      if (st.capacity === cap && st.meshes.length) continue;
      this._freeKindMeshes(st);
      st.capacity = cap;
      for (let p = 0; p < st.parts.length; p++) {
        const part = st.parts[p];
        const mesh = new THREE.InstancedMesh(part.geo, part.mat, cap);
        mesh.name = `prop_${st.name}_${part.key}`;
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.frustumCulled = false;
        mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
        this.root.add(mesh);
        st.meshes.push(mesh);
        // One painted contour on the dominant part only: enough to stop a hard
        // polygon edge against the sky, cheap enough to keep at 1500 props.
        if (p === 0 && st.def.outline && this.quality !== 'low') {
          const ol = attachOutline(mesh, {
            color: part.mat.color, outlineWidth: 0.0075,
            outlineMinWorld: 0.012, outlineMaxWorld: 0.14,
          });
          if (ol) st.outlines.push(ol);
        }
        mesh.count = 0;
        for (const ol of st.outlines) ol.count = 0;
      }
    }
  }

  _freeKindMeshes(st) {
    for (const m of st.meshes) {
      if (m.parent) m.parent.remove(m);
      m.dispose();
    }
    st.meshes.length = 0;
    st.outlines.length = 0;
  }

  _buildDebrisMeshes() {
    this._famList = [];
    for (const key of Object.keys(this._families)) {
      if (key.startsWith('_')) continue;
      const f = this._families[key];
      f.geo.computeBoundingSphere();
      const mesh = new THREE.InstancedMesh(f.geo, f.mat, this.debrisMax);
      mesh.name = 'debris_' + key;
      mesh.count = 0;
      mesh.visible = false;
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      this.debrisRoot.add(mesh);
      f.mesh = mesh;
      f.live = 0;
      this._famList.push(f);
    }
  }

  /**
   * Pooled water sheets: an expanding painted annulus on the ground. A burst
   * water tower has to *do* something to the street or the set-piece lands flat.
   */
  _buildSheets() {
    this._sheets = [];
    // A wide annulus, not a hairline: the crest of the wave sits at ~0.72 of the
    // radius and the sheet thins to nothing both inside and out, so the burst
    // reads as water spreading over the street rather than as a wireframe circle.
    const geo = new THREE.RingGeometry(0.1, 1.0, 56, 5);
    geo.rotateX(-Math.PI / 2);
    ensureColor(geo);
    {
      const pos = geo.getAttribute('position');
      const col = geo.getAttribute('color');
      for (let i = 0; i < pos.count; i++) {
        const r = Math.hypot(pos.getX(i), pos.getZ(i));
        const crest = 1 - Math.abs(r - 0.72) / 0.62;
        const k = clamp01(crest) * 1.25 + 0.12;
        col.setXYZ(i, k * 1.02, k * 1.06, k * 1.1);
      }
      col.needsUpdate = true;
    }
    this._sheetGeo = geo;
    for (let i = 0; i < 4; i++) {
      const mat = createToonMaterial({
        color: COL.waterShallow, emissive: lin('#bff0f2'), emissiveIntensity: 0.35,
        transparent: true, opacity: 0.6, depthWrite: false, steps: 2,
        roughness: 0.1, specular: 1.2, outline: false, cache: false, vertexColors: true,
      });
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = 'propWaterSheet' + i;
      mesh.visible = false;
      mesh.renderOrder = 3;
      mesh.frustumCulled = false;
      this.debrisRoot.add(mesh);
      this._sheets.push({ mesh, mat, t: 0, life: 0, radius: 1 });
    }
  }

  _buildChunkPool() {
    for (let i = 0; i < this.debrisMax; i++) {
      const body = this.physics.addBody({
        radius: 0.12, mass: 1, enabled: false,
        restitution: 0.24, friction: 0.7,
        linearDamping: 0.05, angularDamping: 0.16, ccd: true,
      });
      this._chunks.push({
        body, fam: null, active: false, life: 0, maxLife: 1,
        scale: 1, born: 0, tint: new THREE.Color(1, 1, 1), index: i,
      });
      this._free.push(i);
    }
  }

  /**
   * {raycast, sphereContacts} facade for the debris physics. The heightfield
   * contributes an analytic ground contact so chunks always have a floor even
   * before the terrain mesh has been registered with the TriGrid.
   */
  _makeCollisionFacade() {
    const hf = this.heightfield;
    const tri = this.tri;
    const self = this;
    return {
      raycast(origin, dir, maxDist, out) {
        let found = false;
        if (hf && hf.raycast && hf.raycast(origin, dir, maxDist, out) && out.hit) found = true;
        if (tri && tri.raycast) {
          const d = found ? out.distance : maxDist;
          if (tri.raycast(origin, dir, d, out) && out.hit) found = true;
        }
        return found;
      },
      sphereContacts(center, radius, out) {
        let n = 0;
        if (tri && tri.sphereContacts) n = tri.sphereContacts(center, radius, out) || 0;
        // Ground plane from the heightfield.
        const h = hf && hf.height ? hf.height(center.x, center.z) : 0;
        const depth = radius - (center.y - h);
        if (depth > 0) {
          let c = out[n];
          if (!c) {
            c = out[n] = {
              normal: new THREE.Vector3(0, 1, 0), depth: 0, surface: 0,
              point: new THREE.Vector3(),
            };
          }
          if (hf && hf.normal) hf.normal(center.x, center.z, c.normal);
          else c.normal.set(0, 1, 0);
          c.depth = Math.min(depth, radius * 1.9);
          c.surface = hf && hf.surfaceAt ? hf.surfaceAt(center.x, center.z) : SURFACE.GRASS;
          c.object = null;
          if (c.point) c.point.set(center.x, h, center.z);
          n++;
        }
        void self;
        return n;
      },
    };
  }

  // -- placement ------------------------------------------------------------

  /**
   * Deterministic scatter. Roads are walked with `network.nearest()` so props
   * line the streets rather than being sprinkled over them; markets, docks,
   * alleys and rural verges each get their own mix.
   */
  place() {
    this.reset(true);
    // reset() revives dead props and re-adds their colliders, so every prop in
    // the list owns live collider ids at this point. Drop them before the list
    // is cleared or a re-place leaks an invisible wall at every old prop.
    for (const p of this.props) this._removeCollider(p);
    this.props.length = 0;
    for (const st of this._kinds) st.props.length = 0;
    this._grid.clear();

    const rng = this.rng.fork('place');
    const targets = new Map();
    let total = 0;
    for (const def of KINDS) {
      // weight 0 means "retired": no floor, or Math.max would resurrect one of
      // every kind we deliberately stopped placing.
      const n = def.weight > 0
        ? Math.max(1, Math.round(def.weight * this.countScale))
        : 0;
      targets.set(def.name, n);
      total += n;
    }
    this._targets = targets;

    if (this.network && this.network.nearest) {
      this._placeAlongRoads(rng.fork('roads'), targets);
      this._placeClusters(rng.fork('clusters'), targets);
      this._placeObstacleLines(rng.fork('obstacles'), targets);
    }
    this._placeScatter(rng.fork('scatter'), targets);

    this._allocInstances();
    this._registerColliders();
    this._streamAt.set(1e9, 1e9, 1e9);
    this._markAllDirty();
    this._flushDirty();
    this._placed = true;
    this.stats.props = this.props.length;
    void total;
  }

  _bounds() {
    const hf = this.heightfield;
    const half = hf && hf.size ? hf.size * 0.5 : 900;
    return half;
  }

  _groundY(x, z) {
    if (this.heightfield && this.heightfield.height) return this.heightfield.height(x, z);
    return 0;
  }

  _slopeAt(x, z) {
    if (this.heightfield && this.heightfield.slope) return this.heightfield.slope(x, z);
    return 0;
  }

  /** Walk the road network and line the verges. */
  _placeAlongRoads(rng, targets) {
    const half = this._bounds();
    const walks = Math.max(8, Math.round(46 * this.countScale));
    const roadside = KINDS.filter((k) => k.scatter === 'roadside');
    const lineKinds = KINDS.filter((k) => k.scatter === 'line');
    const weights = roadside.map((k) => k.weight);

    for (let w = 0; w < walks; w++) {
      const sx = rng.range(-half * 0.82, half * 0.82);
      const sz = rng.range(-half * 0.82, half * 0.82);
      let n = this.network.nearest(sx, sz, _near);
      if (!n || !n.point) continue;
      _v3.copy(n.point);
      _v3b.copy(n.tangent || _up).setY(0);
      if (_v3b.lengthSq() < 1e-6) continue;
      _v3b.normalize();
      let width = n.width || 12;
      const spacing = rng.range(7, 13);
      const steps = rng.int(10, 34);
      let side = rng.chance(0.5) ? 1 : -1;

      for (let s = 0; s < steps; s++) {
        _v3.addScaledVector(_v3b, spacing);
        n = this.network.nearest(_v3.x, _v3.z, _near);
        if (!n || !n.point) break;
        // Re-anchor to the centreline but keep heading, so the walk follows
        // curves instead of drifting off into a field.
        _v3d.copy(n.tangent || _v3b).setY(0);
        if (_v3d.lengthSq() > 1e-6) {
          _v3d.normalize();
          if (_v3d.dot(_v3b) < 0) _v3d.negate();
          _v3b.lerp(_v3d, 0.85).normalize();
        }
        _v3.copy(n.point);
        width = n.width || width;

        if (rng.chance(0.22)) side = -side;
        const def = rng.weighted(roadside, weights);
        if ((targets.get(def.name) || 0) <= 0) continue;
        const gap = def.roadGap || 1.4;
        // Right = tangent x up, so a positive side is the driver's right.
        _v3c.copy(_v3b).cross(_up).normalize();
        const lateral = width * 0.5 + gap + rng.range(0, 1.4);
        const px = _v3.x + _v3c.x * lateral * side;
        const pz = _v3.z + _v3c.z * lateral * side;
        if (this._tryPlace(def, px, pz, rng, Math.atan2(-_v3b.x, -_v3b.z) + (side > 0 ? Math.PI : 0))) {
          targets.set(def.name, targets.get(def.name) - 1);
        }
        // Occasional run of fence beside the same verge.
        if (lineKinds.length && rng.chance(0.16)) {
          const fd = rng.pick(lineKinds);
          if ((targets.get(fd.name) || 0) > 0) {
            for (let k = 0; k < 4; k++) {
              const fx = _v3.x + _v3c.x * (lateral + 0.6) * side + _v3b.x * k * 2.45;
              const fz = _v3.z + _v3c.z * (lateral + 0.6) * side + _v3b.z * k * 2.45;
              if ((targets.get(fd.name) || 0) <= 0) break;
              if (this._tryPlace(fd, fx, fz, rng, Math.atan2(_v3b.x, _v3b.z))) {
                targets.set(fd.name, targets.get(fd.name) - 1);
              }
            }
          }
        }
      }
    }
  }

  /** Markets, dock stacks, alley reward piles and jump-landing bonuses. */
  _placeClusters(rng, targets) {
    const half = this._bounds();
    const market = KINDS.filter((k) => k.scatter === 'market');
    const cluster = KINDS.filter((k) => k.scatter === 'cluster');
    const zones = Math.max(6, Math.round(26 * this.countScale));

    for (let z = 0; z < zones; z++) {
      const sx = rng.range(-half * 0.8, half * 0.8);
      const sz = rng.range(-half * 0.8, half * 0.8);
      const n = this.network.nearest(sx, sz, _near);
      if (!n || !n.point) continue;
      const width = n.width || 12;
      const isAlley = width < 8.5;
      _v3.copy(n.point);
      _v3b.copy(n.tangent || _up).setY(0).normalize();
      _v3c.copy(_v3b).cross(_up).normalize();
      const side = rng.chance(0.5) ? 1 : -1;
      const base = width * 0.5 + (isAlley ? 0.9 : 2.6);

      // Market row: stalls and carts facing the street.
      if (!isAlley && market.length && rng.chance(0.55)) {
        const stalls = rng.int(2, 5);
        for (let i = 0; i < stalls; i++) {
          const def = rng.pick(market);
          if ((targets.get(def.name) || 0) <= 0) continue;
          const along = (i - stalls * 0.5) * rng.range(3.4, 4.6);
          const px = _v3.x + _v3b.x * along + _v3c.x * (base + 1.4) * side;
          const pz = _v3.z + _v3b.z * along + _v3c.z * (base + 1.4) * side;
          const yaw = Math.atan2(-_v3c.x * side, -_v3c.z * side);
          if (this._tryPlace(def, px, pz, rng, yaw)) targets.set(def.name, targets.get(def.name) - 1);
        }
      }

      // Crate/barrel stacks — the dock look, and the reward inside a shortcut.
      const piles = isAlley ? rng.int(2, 4) : rng.int(1, 4);
      for (let p = 0; p < piles; p++) {
        const along = rng.range(-9, 9);
        const cx = _v3.x + _v3b.x * along + _v3c.x * (base + rng.range(0.4, 3.2)) * side;
        const cz = _v3.z + _v3b.z * along + _v3c.z * (base + rng.range(0.4, 3.2)) * side;
        const nStack = rng.int(3, 7);
        for (let i = 0; i < nStack; i++) {
          const def = rng.pick(cluster);
          if ((targets.get(def.name) || 0) <= 0) continue;
          const a = rng.range(0, TAU), r = rng.range(0, 1.5);
          const px = cx + Math.cos(a) * r, pz = cz + Math.sin(a) * r;
          if (this._tryPlace(def, px, pz, rng, rng.range(0, TAU))) {
            targets.set(def.name, targets.get(def.name) - 1);
          }
        }
        // A genuine stack: a second (and sometimes third) storey of crates.
        const stackDef = cluster.find((k) => k.name === 'crate');
        if (stackDef && rng.chance(0.6)) {
          const levels = rng.int(1, 2);
          for (let L = 1; L <= levels; L++) {
            const cnt = rng.int(1, 3 - Math.min(2, L - 1));
            for (let i = 0; i < cnt; i++) {
              if ((targets.get(stackDef.name) || 0) <= 0) break;
              const px = cx + rng.range(-0.6, 0.6);
              const pz = cz + rng.range(-0.6, 0.6);
              if (this._tryPlace(stackDef, px, pz, rng, rng.range(0, TAU), L * 0.9, true)) {
                targets.set(stackDef.name, targets.get(stackDef.name) - 1);
              }
            }
          }
        }
      }
    }
  }

  /**
   * Deliberate obstacle lines. These are the only props allowed on the road,
   * and they sit inside a lane — never straddling the centreline — so the line
   * can always be threaded rather than merely survived.
   */
  _placeObstacleLines(rng, targets) {
    const half = this._bounds();
    const obs = KINDS.filter((k) => k.obstacle || k.name === 'crate' || k.name === 'barrel');
    const lines = Math.max(3, Math.round(14 * this.countScale));
    for (let l = 0; l < lines; l++) {
      const sx = rng.range(-half * 0.75, half * 0.75);
      const sz = rng.range(-half * 0.75, half * 0.75);
      const n = this.network.nearest(sx, sz, _near);
      if (!n || !n.point) continue;
      const width = n.width || 12;
      if (width < 9) continue;                   // never block a shortcut
      _v3.copy(n.point);
      _v3b.copy(n.tangent || _up).setY(0).normalize();
      _v3c.copy(_v3b).cross(_up).normalize();
      const def = rng.pick(obs);
      const lane = rng.chance(0.5) ? 1 : -1;
      const count = rng.int(2, 4);
      for (let i = 0; i < count; i++) {
        if ((targets.get(def.name) || 0) <= 0) break;
        // 0.26..0.40 of the width keeps the centreline and the outer edge clear.
        const lat = width * (0.26 + i * 0.045) * lane;
        const along = i * rng.range(1.6, 3.0);
        const px = _v3.x + _v3b.x * along + _v3c.x * lat;
        const pz = _v3.z + _v3b.z * along + _v3c.z * lat;
        if (this._tryPlace(def, px, pz, rng, rng.range(0, TAU), 0, true)) {
          targets.set(def.name, targets.get(def.name) - 1);
        }
      }
    }
  }

  /** Whatever is left, spread over the land — rural verges, ridges, beaches. */
  _placeScatter(rng, targets) {
    const half = this._bounds();
    for (const def of KINDS) {
      let want = targets.get(def.name) || 0;
      let guard = Math.min(want * 30 + 60, 5000);
      while (want > 0 && guard-- > 0) {
        let px, pz;
        if (this.network && this.network.nearest && def.scatter !== 'far') {
          const sx = rng.range(-half * 0.85, half * 0.85);
          const sz = rng.range(-half * 0.85, half * 0.85);
          const n = this.network.nearest(sx, sz, _near);
          if (!n || !n.point) continue;
          _v3.copy(n.point);
          _v3b.copy(n.tangent || _up).setY(0);
          if (_v3b.lengthSq() < 1e-6) continue;
          _v3b.normalize();
          _v3c.copy(_v3b).cross(_up).normalize();
          const side = rng.chance(0.5) ? 1 : -1;
          const lat = (n.width || 12) * 0.5 + (def.roadGap || 1.4) + rng.range(0.5, 14);
          px = _v3.x + _v3c.x * lat * side + _v3b.x * rng.range(-14, 14);
          pz = _v3.z + _v3c.z * lat * side + _v3b.z * rng.range(-14, 14);
        } else {
          px = rng.range(-half * 0.85, half * 0.85);
          pz = rng.range(-half * 0.85, half * 0.85);
        }
        if (this._tryPlace(def, px, pz, rng, rng.range(0, TAU))) want--;
      }
      targets.set(def.name, want);
    }
  }

  _cellKey(x, z) {
    return ((Math.floor(x / this._cell) & 0xffff) << 16) | (Math.floor(z / this._cell) & 0xffff);
  }

  _tooClose(x, z, r) {
    const c = this._cell;
    const x0 = Math.floor((x - r) / c), x1 = Math.floor((x + r) / c);
    const z0 = Math.floor((z - r) / c), z1 = Math.floor((z + r) / c);
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this._grid.get(((cx & 0xffff) << 16) | (cz & 0xffff));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const p = list[i];
          const dx = p.x - x, dz = p.z - z;
          const rr = r + p.radius;
          if (dx * dx + dz * dz < rr * rr * 0.36) return true;
        }
      }
    }
    return false;
  }

  _gridAdd(p) {
    const key = this._cellKey(p.x, p.z);
    let list = this._grid.get(key);
    if (!list) this._grid.set(key, (list = []));
    list.push(p);
    p._cellKey = key;
  }

  _gridRemove(p) {
    const list = this._grid.get(p._cellKey);
    if (!list) return;
    const i = list.indexOf(p);
    if (i >= 0) list.splice(i, 1);
  }

  /** @returns {boolean} true when the prop was accepted. */
  /**
   * Keep the verges clear on the run-up to every elevated road.
   *
   * A bridge approach is the one place where the driveable width pinches: the
   * carve narrows onto the abutment, the parapet starts, and the player is
   * committing to a line. Anything standing in the verge there reads as a
   * barrier placed to block the bridge, and it was happening at most of them
   * because the ordinary roadside scatter has no idea a bridge is coming.
   *
   * Zones are the endpoint of every `bridge`/`tunnel` edge plus a radius, built
   * once and cached — this runs inside the placement loop for thousands of
   * candidate props.
   */
  _nearBridgeApproach(x, z) {
    let zones = this._bridgeZones;
    if (!zones) {
      zones = this._bridgeZones = [];
      const graph = this.network && this.network.graph;
      if (graph && graph.edges && graph.nodes) {
        const byId = new Map();
        for (const n of graph.nodes) if (n && n.id) byId.set(n.id, n.pos);
        for (const e of graph.edges) {
          if (!(e.bridge || e.tunnel)) continue;
          for (const id of [e.from, e.to]) {
            const p = byId.get(id);
            if (p) zones.push(p[0], p[2]);
          }
        }
      }
    }
    for (let i = 0; i < zones.length; i += 2) {
      const dx = x - zones[i], dz = z - zones[i + 1];
      if (dx * dx + dz * dz < BRIDGE_CLEAR_R2) return true;
    }
    return false;
  }

  _tryPlace(def, x, z, rng, yaw, yLift = 0, allowRoad = false) {
    const half = this._bounds();
    if (x < -half + 8 || x > half - 8 || z < -half + 8 || z > half - 8) return false;
    const y = this._groundY(x, z);
    if (y < 0.55) return false;                      // in the sea
    if (this._slopeAt(x, z) > 0.34) return false;    // sliding off a cliff

    if (!allowRoad && this.network && this.network.nearest) {
      const n = this.network.nearest(x, z, _nearB);
      if (n && n.lateral !== undefined) {
        const clear = (n.width || 12) * 0.5 + 0.35;
        if (Math.abs(n.lateral) < clear) return false;
      }
    }
    // Deliberately NOT gated on `allowRoad`: the obstacle-line placer sets that
    // flag to put crates and barrels in a lane on purpose, and a lane of them
    // right at a bridge portal is precisely the thing being complained about.
    if (this._nearBridgeApproach(x, z)) return false;
    if (this._tooClose(x, z, def.radius)) return false;

    const s = 1 + rng.gauss(0, 0.045);
    const prop = {
      __prop: true,
      kind: def.name, def, k: this._kindByName.get(def.name).index,
      id: this.props.length,
      x, y: y + yLift, z,
      yaw: yaw === undefined ? rng.range(0, TAU) : yaw + rng.gauss(0, 0.05),
      pitch: rng.gauss(0, 0.012), roll: rng.gauss(0, 0.012),
      scale: clamp(s, 0.88, 1.14),
      tintR: 1 + rng.gauss(0, 0.05),
      tintG: 1 + rng.gauss(0, 0.045),
      tintB: 1 + rng.gauss(0, 0.05),
      radius: def.radius,
      alive: true, colliderIds: [], _cellKey: 0,
      stacked: yLift > 0,
    };
    this.props.push(prop);
    this._kindByName.get(def.name).props.push(prop);
    this._gridAdd(prop);
    return true;
  }

  // -- colliders ------------------------------------------------------------

  _registerColliders() {
    if (!this.colliders) return;
    for (const p of this.props) this._addCollider(p);
    this.stats.colliders = this.props.length;
  }

  _addCollider(p) {
    if (!this.colliders || !p.alive) return;
    const def = p.def;
    const s = p.scale;
    _eul.set(p.pitch, p.yaw, p.roll, 'YXZ');
    _q.setFromEuler(_eul);
    if (def.box) {
      _v3.set(p.x, p.y + def.boxY * s, p.z);
      _v3b.set(def.box[0] * s, def.box[1] * s, def.box[2] * s);
      p.colliderIds.push(this.colliders.addBox(_v3, _v3b, _q, def.surface, p));
    } else if (def.cyl) {
      const [r, h, axis, yOff] = def.cyl;
      if (axis === 'x') {
        _qb.setFromAxisAngle(_v3d.set(0, 0, 1), Math.PI / 2);
        _q.multiply(_qb);
        _v3.set(p.x, p.y + r * s, p.z);
      } else {
        _v3.set(p.x, p.y + (yOff !== undefined ? yOff : h * 0.5) * s, p.z);
      }
      p.colliderIds.push(this.colliders.addCylinder(_v3, r * s, h * s, _q, def.surface, p));
    }
  }

  _removeCollider(p) {
    if (!this.colliders) return;
    for (let i = 0; i < p.colliderIds.length; i++) this.colliders.remove(p.colliderIds[i]);
    p.colliderIds.length = 0;
  }

  // -- instance streaming ---------------------------------------------------

  _markAllDirty() {
    for (const st of this._kinds) st.dirty = true;
  }

  _rebuildKind(st) {
    const meshes = st.meshes;
    if (!meshes.length) return;
    const cx = this._streamAt.x, cz = this._streamAt.z;
    const cull = this._streamAt.x < 1e8;
    const r2 = this.streamRadius * this.streamRadius;
    let n = 0;
    const props = st.props;
    for (let i = 0; i < props.length; i++) {
      const p = props[i];
      if (!p.alive) continue;
      if (cull) {
        const dx = p.x - cx, dz = p.z - cz;
        if (dx * dx + dz * dz > r2) continue;
      }
      _eul.set(p.pitch, p.yaw, p.roll, 'YXZ');
      _q.setFromEuler(_eul);
      _v3.set(p.x, p.y, p.z);
      _scale.set(p.scale, p.scale, p.scale);
      _m4.compose(_v3, _q, _scale);
      _col.setRGB(p.tintR, p.tintG, p.tintB);
      for (let m = 0; m < meshes.length; m++) {
        meshes[m].setMatrixAt(n, _m4);
        meshes[m].setColorAt(n, _col);
      }
      n++;
    }
    st.count = n;
    for (let m = 0; m < meshes.length; m++) {
      meshes[m].count = n;
      meshes[m].instanceMatrix.needsUpdate = true;
      if (meshes[m].instanceColor) meshes[m].instanceColor.needsUpdate = true;
    }
    for (let m = 0; m < st.outlines.length; m++) st.outlines[m].count = n;
    st.dirty = false;
  }

  _flushDirty() {
    let instances = 0;
    for (const st of this._kinds) {
      if (st.dirty) this._rebuildKind(st);
      instances += st.count;
    }
    this.stats.instances = instances;
  }

  // -- breaking -------------------------------------------------------------

  /**
   * Break everything destructible inside a sphere. The wave is staggered by
   * distance so a powerplay reads as a shockwave travelling outward rather than
   * as one frame in which a whole street vanishes.
   * @returns {number} props that will be destroyed.
   */
  damageAt(point, radius, impulse = 4000, source = null) {
    if (!this._placed) return 0;
    const t0 = (typeof performance !== 'undefined') ? performance.now() : 0;
    const c = this._cell;
    const x0 = Math.floor((point.x - radius) / c), x1 = Math.floor((point.x + radius) / c);
    const z0 = Math.floor((point.z - radius) / c), z1 = Math.floor((point.z + radius) / c);
    const r2 = radius * radius;
    // The wave always takes the same wall-clock time to cross, whatever the
    // radius. A fixed metres-per-second would clamp everything beyond ~25 m
    // onto one frame, which is both ugly (no wave) and a spike.
    const waveTime = clamp(radius / 55, 0.1, 0.7);
    let n = 0;
    for (let cx = x0; cx <= x1; cx++) {
      for (let cz = z0; cz <= z1; cz++) {
        const list = this._grid.get(((cx & 0xffff) << 16) | (cz & 0xffff));
        if (!list) continue;
        for (let i = 0; i < list.length; i++) {
          const p = list[i];
          if (!p.alive || p._queued) continue;
          const dx = p.x - point.x, dy = p.y - point.y, dz = p.z - point.z;
          const d2 = dx * dx + dy * dy * 0.35 + dz * dz;
          if (d2 > r2) continue;
          const d = Math.sqrt(d2);
          const falloff = 1 - clamp01(d / Math.max(1e-3, radius)) * 0.65;
          if (this._queueBreak(p, point.x, point.y, point.z, impulse * falloff,
            (d / Math.max(1e-3, radius)) * waveTime, source)) n++;
        }
      }
    }
    this.stats.breakMs = ((typeof performance !== 'undefined') ? performance.now() : 0) - t0;
    return n;
  }

  _queueBreak(prop, x, y, z, impulse, delay, source) {
    if (!prop.alive || prop._queued) return false;
    if (delay <= 0) {
      this._break(prop, x, y, z, impulse, source);
      return true;
    }
    // Full queue: break immediately rather than silently dropping the prop.
    if (!this._pendFree.length) {
      this._break(prop, x, y, z, impulse, source);
      return true;
    }
    const slot = this._pending[this._pendFree.pop()];
    slot.prop = prop; slot.t = delay; slot.x = x; slot.y = y; slot.z = z;
    slot.impulse = impulse; slot.source = source; slot.live = true;
    prop._queued = true;
    this._pendingCount++;
    return true;
  }

  /** Destroy one prop: drop the instance, drop the collider, throw the chunks. */
  _break(prop, hx, hy, hz, impulse, source) {
    if (!prop.alive) return;
    prop.alive = false;
    prop._queued = false;
    const def = prop.def;
    this._removeCollider(prop);
    this._gridRemove(prop);
    this._kinds[prop.k].dirty = true;
    this.stats.destroyed++;

    // Direction of the blow, flattened and normalised.
    let dx = prop.x - hx, dz = prop.z - hz;
    let dl = Math.sqrt(dx * dx + dz * dz);
    if (dl < 1e-4) { dx = 0; dz = 1; dl = 1; }
    dx /= dl; dz /= dl;
    // `impulse` is mass·Δv, so this recovers the Δv the prop was given — which
    // makes chunk energy track IMPACT SPEED rather than prop mass. Without it a
    // water tower would erupt and a crate would crumble, when in truth both are
    // hit by the same car at the same speed.
    const vEq = Math.sqrt(Math.max(0, impulse) / Math.max(1, def.mass));
    const power = clamp(vEq * 1.5 + 2.2, 3.6, 13);

    const rng = this.rng;
    const s = prop.scale;
    for (let i = 0; i < def.debris.length; i++) {
      const rec = def.debris[i];
      const fam = this._families[rec[0]];
      if (!fam) continue;
      let count = rec[1];
      if (count <= 0) continue;
      if (this.quality === 'low') count = Math.max(1, Math.round(count * 0.5));
      const csz = (rec[2] || 1) * s;
      for (let k = 0; k < count; k++) {
        const a = rng.range(0, TAU);
        const rr = rng.range(0.1, 0.85) * def.radius * s;
        const ph = rng.range(0.12, 0.95);
        const px = prop.x + Math.cos(a) * rr;
        const pz = prop.z + Math.sin(a) * rr;
        const py = prop.y + ph * (def.boxY ? def.boxY * 2 : (def.cyl ? def.cyl[1] : 1)) * s + 0.15;
        // Away from the impact, upward, with sideways spray.
        const out = rng.range(0.35, 0.95);
        const vx = dx * power * out + Math.cos(a) * power * 0.34 + rng.gauss(0, 0.6);
        const vz = dz * power * out + Math.sin(a) * power * 0.34 + rng.gauss(0, 0.6);
        const vy = power * rng.range(0.28, 0.85) + 1.4;
        this._spawnChunk(fam, px, py, pz, vx, vy, vz, csz * rng.range(0.82, 1.2), rng);
      }
    }

    if (def.sheet) this._spawnSheet(prop.x, prop.y, prop.z, def.sheet);

    // Particles, if that system has landed.
    if (this.particles && this.particles.emit && def.fx) {
      const hh = def.boxY ? def.boxY : (def.cyl ? def.cyl[1] * 0.5 : 0.6);
      _emit.position.set(prop.x, prop.y + hh * s, prop.z);
      // Half the prop's own escape velocity: the burst leans the way the car
      // was going without outrunning the rigid-body chunks it sits among.
      _emit.velocity.set(dx * power * 0.45, power * 0.3, dz * power * 0.45);
      _emit.radius = def.radius * s * 0.62;
      _emit.scale = def.fxScale || 1;
      for (let i = 0; i < def.fx.length; i++) {
        _emit.count = def.fx[i][1];
        try { this.particles.emit(def.fx[i][0], _emit); } catch { /* kind unknown to that build */ }
      }
    }
    if (this.audio && this.audio.play && def.sfx) {
      _v3.set(prop.x, prop.y + 0.5, prop.z);
      try { this.audio.play(def.sfx, { position: _v3, volume: clamp01(0.35 + power * 0.09) }); } catch { /* no voice */ }
    }

    _destroyEvent.prop = prop;
    _destroyEvent.kind = def.name;
    _destroyEvent.point.set(prop.x, prop.y + (def.boxY || 0.5) * 0.5, prop.z);
    _destroyEvent.impulse = impulse;
    _destroyEvent.mass = def.mass;
    _destroyEvent.score = def.score;
    _destroyEvent.source = source;
    bus.emit(EV.PROP_DESTROYED, _destroyEvent);
  }

  // -- debris ---------------------------------------------------------------

  _spawnChunk(fam, x, y, z, vx, vy, vz, scale, rng) {
    let slot;
    if (this._free.length) {
      slot = this._chunks[this._free.pop()];
    } else {
      // Pool exhausted: recycle round-robin, which is the oldest slot when
      // spawn rates are uniform, and O(1) when 700 props break in one wave.
      // `_retire` returns the slot to the free list, so take it straight back;
      // popping blind would hand out an index that is still live.
      slot = this._chunks[this._cursor];
      this._cursor = (this._cursor + 1) % this._chunks.length;
      this._retire(slot);
      const back = this._free.lastIndexOf(slot.index);
      if (back >= 0) this._free.splice(back, 1);
    }
    const body = slot.body;
    if (fam.sphere) body.setShape({ radius: fam.radius * scale });
    else {
      _v3.set(fam.half.x * scale, fam.half.y * scale, fam.half.z * scale);
      body.setShape({ halfExtents: _v3 });
    }
    body.setMass(Math.max(0.03, fam.mass * scale * scale * scale));
    body.position.set(x, y, z);
    body.velocity.set(vx, vy, vz);
    body.angularVelocity.set(
      rng.gauss(0, fam.spin), rng.gauss(0, fam.spin), rng.gauss(0, fam.spin));
    body.quaternion.set(rng.gauss(0, 1), rng.gauss(0, 1), rng.gauss(0, 1), rng.gauss(0, 1)).normalize();
    body.restitution = fam.restitution;
    body.friction = fam.friction;
    body.linearDamping = fam.linearDamping;
    body.angularDamping = fam.angularDamping;
    body.gravityScale = fam.gravityScale;
    body.mask = fam.noCollide ? 0 : 0xffffffff;
    body.group = fam.noCollide ? 0 : 1;
    body.enabled = true;
    body.wake();
    body.sleepTimer = 0;

    slot.fam = fam;
    slot.active = true;
    slot.life = 0;
    slot.maxLife = fam.life * (0.82 + rng.next() * 0.4);
    slot.scale = scale;
    slot.born = this._spawnClock++;
    if (fam.name === 'fruit') {
      const hues = this._families._fruitHues;
      const h = hues[Math.floor(rng.next() * hues.length) % hues.length];
      slot.tint.copy(h);
    } else {
      // A settled heap of thirty broken crates must not read as one brown mass.
      // `w` walks each chunk along a warm↔cool axis rather than merely up and
      // down in value, which is what stops a debris field going monochrome.
      const j = 1 + rng.gauss(0, 0.075);
      const w = rng.gauss(0, 0.075);
      slot.tint.setRGB(
        clamp(j * (1 + w * 1.5), 0.6, 1.5),
        clamp(j * (1 + w * 0.15), 0.6, 1.5),
        clamp(j * (1 - w * 1.6), 0.6, 1.5));
    }
  }

  _retire(slot) {
    if (!slot.active) return;
    slot.active = false;
    slot.fam = null;
    slot.body.enabled = false;
    slot.body.velocity.set(0, 0, 0);
    slot.body.angularVelocity.set(0, 0, 0);
    this._free.push(slot.index);
  }

  _spawnSheet(x, y, z, radius) {
    let best = null;
    for (const s of this._sheets) { if (s.life <= 0) { best = s; break; } }
    if (!best) {
      best = this._sheets[0];
      for (const s of this._sheets) if (s.t > best.t) best = s;
    }
    best.life = 1.9;
    best.t = 0;
    best.radius = radius;
    best.mesh.position.set(x, y + 0.06, z);
    best.mesh.visible = true;
  }

  // -- per-frame ------------------------------------------------------------

  update(dt, state) {
    if (dt <= 0) return;
    this._elapsed += dt;

    // Streaming centre: the player if we have one, else an injected camera.
    let cx = null, cz = null;
    if (state && state.players && state.players.length &&
        state.players[0] && state.players[0].vehicle && state.players[0].vehicle.position) {
      cx = state.players[0].vehicle.position.x;
      cz = state.players[0].vehicle.position.z;
    } else if (this.camera) {
      cx = this.camera.position.x;
      cz = this.camera.position.z;
    }
    if (cx !== null) {
      const dx = cx - this._streamAt.x, dz = cz - this._streamAt.z;
      if (dx * dx + dz * dz > 32 * 32) {
        this._streamAt.set(cx, 0, cz);
        this._markAllDirty();
      }
    }

    // Staggered chain reactions, rate-limited.
    //
    // A powerplay that levels a whole street queues hundreds of props whose
    // delays cluster into a handful of frames. Breaking them all the instant
    // their timer expires spikes one frame to five times the budget — the exact
    // hitch a player reads as "the game stuttered when I hit the big one".
    // Overflow slides to the next frame instead: at 26 props per frame the wave
    // still crosses a street in a third of a second, which reads as a
    // continuous collapse, and no frame ever pays for more than 26 breaks.
    if (this._pendingCount > 0) {
      let budgetLeft = this.breaksPerFrame;
      for (let i = 0; i < this._pending.length; i++) {
        const q = this._pending[i];
        if (!q.live) continue;
        q.t -= dt;
        if (q.t > 0) continue;
        if (budgetLeft <= 0) { q.t = 0; continue; }
        budgetLeft--;
        q.live = false;
        this._pendingCount--;
        this._pendFree.push(q.index);
        const p = q.prop;
        q.prop = null;
        if (p) { p._queued = false; this._break(p, q.x, q.y, q.z, q.impulse, q.source); }
      }
    }

    if (state && state.players) this._sweepVehicles(dt, state);

    if (this._ownPhysics) this.physics.step(dt);
    this._updateDebris(dt);
    this._updateSheets(dt);
    this._flushDirty();

    let alive = 0;
    for (let i = 0; i < this.props.length; i++) if (this.props[i].alive) alive++;
    this.stats.alive = alive;
    this.stats.props = this.props.length;
    this.stats.colliders = this.colliders ? this.colliders.count : 0;
  }

  /** Cars smash props on contact. Deliberately generous — this is the fun bit. */
  _sweepVehicles(dt, state) {
    const players = state.players;
    for (let pi = 0; pi < players.length; pi++) {
      const pl = players[pi];
      const v = pl && pl.vehicle;
      if (!v || !v.position) continue;
      const speed = v.speed !== undefined ? v.speed
        : (v.velocity ? v.velocity.length() : 0);
      if (speed < 0.8) continue;
      this.impact(v.position, v.velocity || _up, 2.35, v, speed);
    }
    void dt;
  }

  /**
   * Sweep a sphere through the props and break whatever it touches.
   * Also the hook the test bench and powerplay set-pieces drive.
   * @returns {number} props broken this call.
   */
  impact(center, velocity, radius, source, speedOverride) {
    if (!this._placed) return 0;
    const speed = speedOverride !== undefined ? speedOverride
      : (velocity && velocity.length ? velocity.length() : 0);
    let vx = 0, vz = 0;
    if (velocity) { vx = velocity.x; vz = velocity.z; }
    const vl = Math.sqrt(vx * vx + vz * vz) || 1;
    vx /= vl; vz /= vl;

    const c = this._cell;
    const reach = radius + 2.4;
    const x0 = Math.floor((center.x - reach) / c), x1 = Math.floor((center.x + reach) / c);
    const z0 = Math.floor((center.z - reach) / c), z1 = Math.floor((center.z + reach) / c);
    let broke = 0;
    for (let gx = x0; gx <= x1; gx++) {
      for (let gz = z0; gz <= z1; gz++) {
        const list = this._grid.get(((gx & 0xffff) << 16) | (gz & 0xffff));
        if (!list) continue;
        for (let i = list.length - 1; i >= 0; i--) {
          const p = list[i];
          if (!p.alive || p._queued) continue;
          const dx = p.x - center.x, dz = p.z - center.z;
          const rr = radius + p.radius * 0.72;
          if (dx * dx + dz * dz > rr * rr) continue;
          const def = p.def;
          const top = p.y + (def.boxY ? def.boxY * 2 : (def.cyl ? def.cyl[1] : 1)) * p.scale;
          if (center.y - 1.3 > top || center.y + 2.0 < p.y) continue;

          if (speed < def.breakSpeed) {
            // Too slow to break it, but a heavy prop still shoves you.
            if (def.kick > 0.5) this._kickBack(source, p, vx, vz, speed * 0.35);
            continue;
          }
          this._kickBack(source, p, vx, vz, speed);
          this._break(p, center.x - vx * 1.2, center.y, center.z - vz * 1.2,
            def.mass * speed, source);
          broke++;
        }
      }
    }
    return broke;
  }

  /**
   * The honest half of the deal: how much the car actually pays. `kick` is a
   * Δv in m/s, so a hay bale costs a third of a metre per second at any speed
   * and a bollard costs 2.6 — no mass-ratio maths that quietly turns a fruit
   * cart into a wall.
   */
  _kickBack(vehicle, prop, vx, vz, speed) {
    if (!vehicle || !vehicle.applyHit) return;
    const def = prop.def;
    const mass = vehicle.mass || (vehicle.tuning && vehicle.tuning.mass) || 1300;
    // Momentum matters: the further above the prop's break speed you are, the
    // less it costs you. The old cost SCALED UP with speed (clamp01(speed/26)),
    // so hitting a crate at 120 km/h punished you more than at 20 — cars felt
    // like they bounced off the things they were destroying. Now a fast car
    // rams through (quarter cost); the low-speed nudge-and-shove is unchanged.
    const dominance = clamp01((speed - def.breakSpeed) / (def.breakSpeed * 2.5 + 6));
    const dv = def.kick * clamp01(speed / 26) * (1 - 0.75 * dominance);
    if (dv < 0.005) return;
    const j = mass * dv;
    // A little lift and a little sideways so a big hit unsettles the car
    // instead of merely braking it.
    const side = ((prop.id & 1) ? 1 : -1) * 0.18;
    _v3.set(-vx * j + vz * j * side, j * 0.1, -vz * j - vx * j * side);
    _v3b.set(prop.x, prop.y + (def.boxY || 0.5), prop.z);
    try { vehicle.applyHit(_v3, _v3b, prop); } catch { /* vehicle mid-reset */ }
  }

  /** The vehicle's own collision pass found one of our colliders. */
  _handleCarImpact(e) {
    if (!e || !e.other || !e.other.__prop) return;
    const p = e.other;
    if (!p.alive || p._queued) return;
    const speed = e.speed || 0;
    if (speed < p.def.breakSpeed) return;
    const px = e.point ? e.point.x : p.x;
    const py = e.point ? e.point.y : p.y;
    const pz = e.point ? e.point.z : p.z;
    this._break(p, px, py, pz, p.def.mass * speed, e.vehicle || null);
  }

  _updateDebris(dt) {
    const fams = this._famList;
    for (let i = 0; i < fams.length; i++) fams[i].live = 0;
    let live = 0;

    for (let i = 0; i < this._chunks.length; i++) {
      const ch = this._chunks[i];
      if (!ch.active) continue;
      ch.life += dt;
      const fam = ch.fam;
      if (ch.life >= ch.maxLife) { this._retire(ch); continue; }

      // Sink-and-shrink, never a pop. The last 1.2 s pulls the chunk into the
      // ground while it shrinks, which reads as "settling into the dust".
      const fadeStart = ch.maxLife - 1.2;
      let s = ch.scale;
      let sink = 0;
      if (ch.life > fadeStart) {
        const t = clamp01((ch.life - fadeStart) / 1.2);
        s *= 1 - t * t;
        sink = -t * t * fam.radius * 1.4;
        if (s < 0.02) { this._retire(ch); continue; }
      }

      const b = ch.body;
      const idx = fam.live;
      if (idx >= this.debrisMax) continue;
      _v3.set(b.position.x, b.position.y + sink, b.position.z);
      _scale.set(s, s, s);
      _m4.compose(_v3, b.quaternion, _scale);
      fam.mesh.setMatrixAt(idx, _m4);
      fam.mesh.setColorAt(idx, ch.tint);
      fam.live++;
      live++;
    }

    for (let i = 0; i < fams.length; i++) {
      const f = fams[i];
      f.mesh.count = f.live;
      f.mesh.visible = f.live > 0;
      if (f.live > 0) {
        f.mesh.instanceMatrix.needsUpdate = true;
        if (f.mesh.instanceColor) f.mesh.instanceColor.needsUpdate = true;
      }
    }
    this.stats.debris = live;
  }

  _updateSheets(dt) {
    for (let i = 0; i < this._sheets.length; i++) {
      const s = this._sheets[i];
      if (s.life <= 0) continue;
      s.t += dt;
      const t = clamp01(s.t / s.life);
      if (t >= 1) { s.life = 0; s.mesh.visible = false; continue; }
      // Fast out, slow stop — water thrown outward and then spreading thin.
      const e = 1 - Math.pow(1 - t, 2.4);
      const r = 0.4 + e * s.radius;
      s.mesh.scale.set(r, 1, r);
      s.mat.opacity = 0.72 * (1 - t * t);
      s.mesh.position.y += dt * 0.02;
    }
  }

  // -- lifecycle ------------------------------------------------------------

  /** Put every prop back and clear all debris. Race restart. */
  reset(skipDirty = false) {
    for (let i = 0; i < this._pending.length; i++) {
      const q = this._pending[i];
      if (q.prop) q.prop._queued = false;
      if (q.live) this._pendFree.push(q.index);
      q.live = false; q.prop = null;
    }
    this._pendingCount = 0;

    for (let i = 0; i < this._chunks.length; i++) {
      if (this._chunks[i].active) this._retire(this._chunks[i]);
    }
    for (let i = 0; i < this._famList.length; i++) {
      this._famList[i].live = 0;
      this._famList[i].mesh.count = 0;
      this._famList[i].mesh.visible = false;
    }
    for (const s of this._sheets) { s.life = 0; s.mesh.visible = false; }

    for (let i = 0; i < this.props.length; i++) {
      const p = this.props[i];
      if (p.alive) continue;
      p.alive = true;
      p._queued = false;
      this._gridAdd(p);
      this._addCollider(p);
    }
    this.stats.destroyed = 0;
    this.stats.debris = 0;
    if (!skipDirty) {
      this._markAllDirty();
      this._flushDirty();
    }
  }

  dispose() {
    bus.off(EV.CAR_IMPACT, this._onImpact);
    for (const p of this.props) this._removeCollider(p);
    for (const st of this._kinds) {
      this._freeKindMeshes(st);
      for (const part of st.parts) part.geo.dispose();
      st.parts.length = 0;
      st.props.length = 0;
    }
    for (const f of this._famList) {
      if (f.mesh.parent) f.mesh.parent.remove(f.mesh);
      f.mesh.dispose();
      f.geo.dispose();
    }
    this._famList.length = 0;
    for (const s of this._sheets) {
      if (s.mesh.parent) s.mesh.parent.remove(s.mesh);
      s.mat.dispose();
    }
    this._sheets.length = 0;
    if (this._sheetGeo) this._sheetGeo.dispose();
    if (this._ownPhysics && this.physics.clear) this.physics.clear();
    this._chunks.length = 0;
    this.props.length = 0;
    this._grid.clear();
    if (this.root.parent) this.root.parent.remove(this.root);
    if (this.debrisRoot.parent) this.debrisRoot.parent.remove(this.debrisRoot);
    // Toon materials and Tex textures are shared, cached singletons — freeing
    // them here would blank out every other system that asked for the same look.
  }

  // -- test / debug helpers -------------------------------------------------

  /** Place one prop of `kind` at a world position. Used by the test bench. */
  addProp(kind, x, y, z, yaw = 0, scale = 1) {
    const st = this._kindByName.get(kind);
    if (!st) return null;
    const prop = {
      __prop: true, kind, def: st.def, k: st.index, id: this.props.length,
      x, y, z, yaw, pitch: 0, roll: 0, scale,
      tintR: 1, tintG: 1, tintB: 1,
      radius: st.def.radius, alive: true, colliderIds: [], _cellKey: 0, stacked: false,
    };
    this.props.push(prop);
    st.props.push(prop);
    this._gridAdd(prop);
    return prop;
  }

  /** Finalise a hand-built layout (after addProp calls). */
  commit() {
    this._allocInstances();
    if (this.colliders) {
      for (const p of this.props) if (p.alive && !p.colliderIds.length) this._addCollider(p);
    }
    this._placed = true;
    this._markAllDirty();
    this._flushDirty();
    this.stats.props = this.props.length;
  }

  /** Smallest distance from any prop to the nearest road centreline. */
  minRoadClearance() {
    if (!this.network || !this.network.nearest) return Infinity;
    let min = Infinity;
    for (const p of this.props) {
      const n = this.network.nearest(p.x, p.z, _nearB);
      if (!n || n.lateral === undefined) continue;
      const l = Math.abs(n.lateral);
      if (l < min) min = l;
    }
    return min;
  }

  get aliveCount() {
    let n = 0;
    for (let i = 0; i < this.props.length; i++) if (this.props[i].alive) n++;
    return n;
  }

  get debrisCount() {
    let n = 0;
    for (let i = 0; i < this._chunks.length; i++) if (this._chunks[i].active) n++;
    return n;
  }
}

export default PropSystem;
