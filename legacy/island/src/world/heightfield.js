/**
 * THE ISLAND — the shape of the whole game world.
 *
 * This is not "one blob of fbm". The island is a *composition* of named
 * landforms, each authored at a known place so the rest of the game can rely on
 * geography: the town sits on the west flats, the farm valley funnels you north
 * into the horseshoe bay, the pine ridge and its quarry wall the east, and the
 * volcanic peak dominates the south-east with a switchback climb wrapped around
 * it. Landforms are joined with polynomial smooth-min/max so the seams read as
 * geology rather than as boolean CSG.
 *
 * Pipeline (all of it runs once, in the constructor):
 *
 *   1. `_landform(x,z)` — the analytic macro shape, baked to `_macro`.
 *   2. a gradient pass over `_macro` adds BAND-LIMITED detail: fine noise whose
 *      amplitude collapses on steep ground (so cliffs stay readable) plus rock
 *      strata that only exist where rock is actually exposed.
 *   3. authored corridors are stamped into `_base`: the river (a V channel with
 *      a waterfall step), the summit switchback shelf and the quarry haul road.
 *   4. external systems call `carveRoad`/`carveFlat`, which accumulate into a
 *      separate carve buffer; `finalize()` then bakes `_base` + carves into `_h`
 *      and builds a min/max mip pyramid for raycast acceleration.
 *
 * Sampling is Catmull-Rom bicubic off the baked grid, with the *analytic*
 * derivative of that same interpolant driving `normal()` and `slope()`. That
 * matters: a wheel must never feel a triangle edge, and the visual normals must
 * agree with the physics normals to the last bit.
 *
 * Everything is deterministic — a seed in, the same island out, forever.
 */

import * as THREE from 'three';
import {
  makeRng, fbm2, ridged2, warpedFbm2,
  clamp, clamp01, lerp, smoothstep, smootherstep,
} from '../core/rng.js';
import { SURFACE } from '../art/palette.js';

// ---------------------------------------------------------------------------
// Authored geography. Exported so the road / town / prop / foliage agents can
// anchor to the same landmarks instead of guessing coordinates.
// Convention: NORTH is -Z, EAST is +X, Y is up, one unit is one metre.
// ---------------------------------------------------------------------------

export const ISLAND = {
  size: 1800,
  seaLevel: 0,

  /** Superellipse describing the nominal coast (before noise and the bay). */
  coast: { a: 800, b: 790, n: 2.7, radius: 795 },

  /**
   * Volcanic cone, south-east. The exponent above 1 gives a stratovolcano
   * profile — a broad drivable apron that steepens into an unclimbable summit,
   * which is exactly why the switchback road has to exist.
   */
  peak: { x: 400, z: 380, height: 246, baseRadius: 500, exp: 1.9, craterRadius: 52 },

  /** Horseshoe bay cut into the north coast. */
  bay: { x: 40, z: -652, rx: 274, rz: 218 },

  /** Rocky headlands framing the bay mouth. */
  headlands: [{ x: -368, z: -690, r: 104 }, { x: 448, z: -676, r: 96 }],

  /**
   * Large-scale coast modifiers, so the silhouette is composed rather than
   * merely perturbed: a long peninsula in the south-west and a bitten-out cove
   * on the east shore.
   */
  peninsula: { x: -690, z: 520, r: 150, tipX: -830, tipZ: 640, tipR: 96 },
  cove: { x: 806, z: 168, rx: 190, rz: 250 },

  /**
   * Free-standing hills. Without these the west half of the island is a
   * featureless table — these give the town district landmarks (lighthouse
   * knoll, shrine hill) while staying comfortably drivable.
   */
  hills: [
    { x: -628, z: -348, r: 235, h: 46, exp: 2.0 },   // lighthouse knoll
    { x: -486, z: 262, r: 210, h: 38, exp: 2.0 },    // shrine hill
    { x: -196, z: -472, r: 190, h: 33, exp: 2.1 },   // dune ridge behind the bay
    { x: 318, z: -252, r: 175, h: 42, exp: 2.0 },    // valley-mouth bluff
  ],

  /** Long pine ridge down the east side; `x` is the spine at z = -200. */
  ridge: { x: 566, wander: 62, zFrom: -490, zTo: 300, halfWidth: 300, exp: 1.7 },

  /** Quarry bite out of the ridge's east face. */
  quarry: { x: 646, z: -66, r: 108, floor: 14, bench: 10 },

  /** Farm valley axis, SW → NE, with raised shoulders either side. */
  valley: {
    ax: -230, az: 380, bx: 170, bz: -520,
    highY: 32, lowY: 3.5, shoulder: 54, shoulderAt: 258, shoulderWidth: 300,
    // Two competing constraints. Too fine and the terraces alias into a block
    // mosaic on a ~3.5 m grid; too coarse and every riser becomes an 8 m
    // retaining wall you cannot drive off, which from the air reads as a comb
    // of contour lines rather than as farmland. A 5.2 m step with a lazy 0.58
    // riser lands at ~4 cells of riser, ~6 of tread and a ~28° bank — steep
    // enough to be a wall, shallow enough that a rally car survives it.
    terraceStep: 5.2, terraceRiser: 0.58, terraceMix: 0.8,
  },

  /** Where the town wants to sit: flat, drivable, above the west sea cliffs. */
  townCenter: { x: -560, z: -60 },

  /** Offshore set dressing. */
  islet: { x: -782, z: 392, r: 96, height: 34 },
  // `cap` is the fraction of the radius that is dead-flat table; the rest is
  // flank. Small `cap` = a needle, large = a mesa. Radii are all ≥ 6 grid cells
  // so the cap survives sampling.
  seaStacks: [
    { x: -352, z: -856, r: 23, height: 38, cap: 0.40 },
    { x: 548, z: -812, r: 27, height: 32, cap: 0.52 },
    { x: 736, z: 548, r: 21, height: 29, cap: 0.38 },
    { x: -858, z: -292, r: 26, height: 46, cap: 0.44 },
    { x: -892, z: -206, r: 18, height: 31, cap: 0.34 },
  ],
};

// ---------------------------------------------------------------------------
// Shaping primitives
// ---------------------------------------------------------------------------

/** Polynomial smooth minimum (iq). `k` is the blend width, in metres. */
function smin(a, b, k) {
  const t = clamp01(0.5 + (0.5 * (b - a)) / k);
  return b + (a - b) * t - k * t * (1 - t);
}

function smax(a, b, k) {
  return -smin(-a, -b, k);
}

/**
 * Quantise a height into terraces with a *softened* riser. `riser` is the
 * fraction of each step spent transitioning: 0.16 is a near-vertical quarry
 * bench, 0.55 is a lazy agricultural terrace. C1 in `h` by construction —
 * smootherstep has zero slope at both ends and consecutive treads line up.
 */
function terrace(h, step, riser) {
  const f = h / step;
  const i = Math.floor(f);
  const t = f - i;
  const a = 0.5 - riser * 0.5;
  return (i + smootherstep(a, a + riser, t)) * step;
}

/** Triangle wave in [-1,1], period 1. Drives the switchback hairpins. */
function triWave(p) {
  const f = p - Math.floor(p);
  return 1 - 4 * Math.abs(f - 0.5);
}

/** Signed field of a disc: positive inside. */
function disc(x, z, cx, cz, r) {
  const dx = x - cx, dz = z - cz;
  return r - Math.sqrt(dx * dx + dz * dz);
}

/**
 * Steep-sided tower for sea stacks and the offshore islet.
 *
 * The silhouette that makes a sea stack read is a FLAT CAP over near-vertical
 * flanks. A pow() profile technically has one, but the plateau is only a
 * fraction of the radius wide, and on a 3.5 m grid the bicubic then rounds it
 * off into a smooth cone — a beige traffic cone standing in the water, which is
 * what these looked like before. So the cap is explicit: everything inside
 * `cap` of the radius is dead flat, and the flank is a single smootherstep.
 */
function tower(x, z, c) {
  const dx = x - c.x, dz = z - c.z;
  const d2 = dx * dx + dz * dz;
  if (d2 >= c.r * c.r) return 0;
  const u = 1 - Math.sqrt(d2) / c.r;              // 0 at the base, 1 at the axis
  const cap = c.cap || 0.42;
  return c.height * smootherstep(0, cap, u);
}

// Catmull-Rom basis: value and derivative with respect to the local parameter.
function catrom(p0, p1, p2, p3, t) {
  const b = 0.5 * (p2 - p0);
  const c = p0 - 2.5 * p1 + 2 * p2 - 0.5 * p3;
  const d = -0.5 * p0 + 1.5 * p1 - 1.5 * p2 + 0.5 * p3;
  return p1 + t * (b + t * (c + t * d));
}

function catromD(p0, p1, p2, p3, t) {
  const b = 0.5 * (p2 - p0);
  const c = p0 - 2.5 * p1 + 2 * p2 - 0.5 * p3;
  const d = -0.5 * p0 + 1.5 * p1 - 1.5 * p2 + 0.5 * p3;
  return b + t * (2 * c + t * 3 * d);
}

// ---------------------------------------------------------------------------
// Module-scope scratch. Nothing in the sampling path allocates.
// ---------------------------------------------------------------------------

/** One-entry memo shared by height/normal/slope/surfaceAt on the same point. */
const _smp = { owner: null, gen: -1, x: NaN, z: NaN, h: 0, gx: 0, gz: 0 };
const _row = new Float64Array(4);
const _rowD = new Float64Array(4);
const _seg = { d2: 0, t: 0 };
const _poly = { d2: 0, y: 0, seg: 0, t: 0 };
const _vc = { tc: 0, perp: 0 };
const _slab = { lo: 0, hi: 0 };
/** Ray-march stack of (t0,t1) pairs — far more slots than the subdivision of a
 *  1800 m domain into ~1 m leaves can ever need. */
const _stack = new Float64Array(1024);

/** Squared distance from (x,z) to segment a→b, plus the parameter along it. */
function segDist(ax, az, bx, bz, x, z, out) {
  const ex = bx - ax, ez = bz - az;
  const l2 = ex * ex + ez * ez;
  let t = l2 > 1e-9 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0;
  if (t < 0) t = 0; else if (t > 1) t = 1;
  const dx = x - (ax + ex * t), dz = z - (az + ez * t);
  out.d2 = dx * dx + dz * dz;
  out.t = t;
  return out;
}

/** Nearest point on a flat [x,y,z,…] polyline. O(segments) — setup use only. */
function polyNearest(P, x, z, out) {
  let bd = Infinity, by = 0, bs = 0, bt = 0;
  const segs = (P.length / 3) - 1;
  for (let s = 0; s < segs; s++) {
    const i = s * 3;
    segDist(P[i], P[i + 2], P[i + 3], P[i + 5], x, z, _seg);
    if (_seg.d2 < bd) {
      bd = _seg.d2;
      by = P[i + 1] + (P[i + 4] - P[i + 1]) * _seg.t;
      bs = s; bt = _seg.t;
    }
  }
  out.d2 = bd; out.y = by; out.seg = bs; out.t = bt;
  return out;
}

/** Accept Vector3[] or a flat number array; returns a flat Float64Array. */
function toFlat(pts) {
  if (pts instanceof Float64Array) return pts;
  if (typeof pts[0] === 'number') return new Float64Array(pts);
  const out = new Float64Array(pts.length * 3);
  for (let i = 0; i < pts.length; i++) {
    out[i * 3] = pts[i].x; out[i * 3 + 1] = pts[i].y; out[i * 3 + 2] = pts[i].z;
  }
  return out;
}

function slabClip(o, d, lo, hi) {
  if (Math.abs(d) < 1e-9) {
    if (o < lo || o > hi) return false;
    _slab.lo = -Infinity; _slab.hi = Infinity;
    return true;
  }
  let a = (lo - o) / d, b = (hi - o) / d;
  if (a > b) { const t = a; a = b; b = t; }
  _slab.lo = a; _slab.hi = b;
  return b > 0;
}

// ===========================================================================

export class Heightfield {
  /**
   * @param {object} o
   * @param {number|string} [o.seed]       world seed
   * @param {number} [o.size]              domain edge length, metres
   * @param {number} [o.resolution]        samples per side of the baked grid
   */
  constructor({ seed = 'sunset-runners', size = ISLAND.size, resolution = 513 } = {}) {
    this.seed = seed;
    this.size = size;
    this.half = size * 0.5;
    this.n = Math.max(33, resolution | 1);       // odd, so there is a centre row
    this.cell = size / (this.n - 1);
    this.inv = 1 / this.cell;
    this.seaLevel = 0;

    const rng = makeRng(seed);
    /** Per-seed noise offsets. The *composition* is authored and never moves;
     *  only the grain of each landform changes with the seed. */
    const off = () => rng.range(-400, 400);
    this._o = {
      ca: off(), cb: off(), cc: off(), cd: off(), ce: off(), cf: off(),
      ba: off(), bb: off(), fa: off(), fb: off(),
      ra: off(), rb: off(), rc: off(),
      pa: off(), pb: off(), pc: off(),
      va: off(), vb: off(), vc: off(), vd: off(),
      da: off(), db: off(), dc: off(), dd: off(), de: off(), df: off(),
      sa: off(), sb: off(), sc: off(), sd: off(), cm: off(), cn: off(),
    };

    const N = this.n * this.n;
    this._macro = new Float32Array(N);
    this._base = new Float32Array(N);
    this._h = new Float32Array(N);
    // Carve accumulators: max-weight decides *how much* to flatten, the
    // weighted mean decides *to what*. Both combiners are commutative, so any
    // number of roads may carve the same ground in any order and a road carved
    // twice changes nothing.
    this._cw = new Float32Array(N);
    this._csw = new Float32Array(N);
    this._csy = new Float32Array(N);

    this._mip = [];
    this._gen = 0;
    this._finalized = false;
    this.minHeight = 0;
    this.maxHeight = 0;

    const t0 = (typeof performance !== 'undefined' ? performance.now() : 0);
    this._bakeMacro();
    this._addDetail();
    this._stampAuthoredFeatures();
    this.finalize();
    this.buildMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
  }

  // =========================================================================
  // Macro landform
  // =========================================================================

  /**
   * Signed distance (metres, positive inland) from the coastline. This single
   * function decides the entire silhouette of the island, so it gets two
   * separate crenellation terms: a broad warped one for bays and promontories,
   * a finer one for the rocky in-and-out of the shore itself.
   */
  _landDist(x, z) {
    const O = this._o, C = ISLAND.coast;
    const q = Math.pow(
      Math.pow(Math.abs(x) / C.a, C.n) + Math.pow(Math.abs(z) / C.b, C.n),
      1 / C.n);
    let d = (1 - q) * C.radius;
    d += (warpedFbm2(x * 0.0017 + O.ca, z * 0.0017 + O.cb, 4, 0.8) - 0.5) * 205;
    d += (fbm2(x * 0.0052 + O.cc, z * 0.0052 + O.cd, 3) - 0.5) * 92;
    // A third, finer octave gives the coast its coves and points — without it
    // the island silhouette reads as a smoothly perturbed circle.
    d += (ridged2(x * 0.0128 + O.cc * 0.4, z * 0.0128 + O.cd * 0.4, 3) - 0.5) * 44;

    // South-west peninsula: a lobe and a knuckle at its tip, added before the
    // bay so the bay can still bite through if it ever reaches this far.
    const PN = ISLAND.peninsula;
    d = smax(d, disc(x, z, PN.x, PN.z, PN.r), 70);
    d = smax(d, disc(x, z, PN.tipX, PN.tipZ, PN.tipR), 46);

    // Horseshoe bay: an ellipse subtracted from the land, with a ragged rim.
    const B = ISLAND.bay;
    const bx = (x - B.x) / B.rx, bz = (z - B.z) / B.rz;
    let bd = (Math.sqrt(bx * bx + bz * bz) - 1) * 268;
    bd += (fbm2(x * 0.008 + O.ce, z * 0.008 + O.cf, 3) - 0.5) * 58;
    // A mouth channel running due north from the bay out past the coast. The
    // bay MUST stay open to the sea — without this the coast noise can close it
    // into a lagoon, which loses the horseshoe entirely.
    // A hard `min` here left a straight-edged rectangular trough visible on the
    // seabed north of the bay. Flaring the channel as it runs out to sea, and
    // fading it in with a smooth-min, turns that slab into an estuary throat.
    const mouthZ = z + 640;
    if (mouthZ < 0) {
      const flare = B.rx * 0.62 + (-mouthZ) * 0.52;
      const mouth = (Math.abs(x - B.x) - flare) * 2.2;
      d = smin(d, smin(bd, mouth, 55), 62);
    } else {
      d = smin(d, bd, 62);
    }

    // East cove, bitten out of the shore below the ridge.
    const CV = ISLAND.cove;
    const cx = (x - CV.x) / CV.rx, cz = (z - CV.z) / CV.rz;
    d = smin(d, (Math.sqrt(cx * cx + cz * cz) - 1) * 200, 54);

    // ...and the two headlands that frame the bay mouth push the land back out.
    for (let i = 0; i < ISLAND.headlands.length; i++) {
      const hl = ISLAND.headlands[i];
      d = smax(d, disc(x, z, hl.x, hl.z, hl.r), 40);
    }
    return d;
  }

  /**
   * How rocky-and-vertical the coast is here. 0 = beach, 1 = sea cliff. South
   * and west take the prevailing weather so they are cut into cliffs; north and
   * east are sheltered and sandy. Patchy noise keeps it off the quadrant lines.
   */
  _cliffMask(x, z) {
    const O = this._o;
    const south = smoothstep(110, 430, z);
    const west = smoothstep(-300, -570, x);
    let m = Math.max(south, west) * 1.15 - 0.1;
    m += (fbm2(x * 0.0035 + O.cm, z * 0.0035 + O.cn, 3) - 0.5) * 0.62;
    // Headlands are rock whatever the coast around them is doing.
    for (let i = 0; i < ISLAND.headlands.length; i++) {
      const hl = ISLAND.headlands[i];
      m = Math.max(m, smoothstep(hl.r * 1.4, hl.r * 0.45,
        Math.hypot(x - hl.x, z - hl.z)));
    }
    return clamp01(m);
  }

  /** Sandy shelf → gentle ramp → wind dunes. */
  _beachProfile(d, x, z) {
    if (d <= 0) {
      // A shallow sandy apron, then a real drop-off so the sea reads deep.
      return d * 0.085 - 15 * smoothstep(0, 340, -d);
    }
    const O = this._o;
    const ramp = 0.052 * Math.min(d, 78);
    const dune = 4.6 * smoothstep(46, 132, d) *
      (0.35 + 0.65 * fbm2(x * 0.019 + O.sa, z * 0.019 + O.sb, 2));
    return ramp + dune;
  }

  /**
   * Cliff: a steep drop into deep water, a nearly flat wave-cut platform at the
   * waterline (as close as a heightfield gets to an undercut notch), then a
   * near-vertical wall up to the plateau the cliff is defending.
   */
  _cliffProfile(d, top) {
    if (d <= 0) return Math.max(-32, d * 0.30);
    // The wall's horizontal run scales with its height, so every cliff on the
    // island stands at roughly the same 60-65°. The floor of 8 m matters more
    // than the angle does: below ~2 grid cells the wall is not sampled often
    // enough to have a face, and the whole coastline degenerates into a
    // one-pixel dotted fringe of alternating rock and grass.
    const run = Math.min(21, Math.max(8, top * 0.50));
    return 2.0 * smoothstep(0, 3.0, d) + top * smootherstep(3.5, 3.5 + run, d);
  }

  /** Valley axis coords: `tc` along [0,1] SW→NE, `perp` metres off the axis. */
  _valleyCoords(x, z, out) {
    const V = ISLAND.valley, O = this._o;
    const ex = V.bx - V.ax, ez = V.bz - V.az;
    const l2 = ex * ex + ez * ez;
    const len = Math.sqrt(l2);
    const t = ((x - V.ax) * ex + (z - V.az) * ez) / l2;
    const tc = clamp01(t);
    // Signed perpendicular distance, then let the axis meander with t so the
    // valley snakes instead of ruling a straight line across the island.
    const cross = ((x - V.ax) * ez - (z - V.az) * ex) / len;
    const wander = (fbm2(tc * 5.1 + O.va, 7.7 + O.vb, 3) - 0.5) * 265;
    let perp = Math.abs(cross - wander);
    if (t < 0) perp = Math.hypot(perp, -t * len);
    else if (t > 1) perp = Math.hypot(perp, (t - 1) * len);
    out.tc = tc; out.perp = perp;
    return out;
  }

  /** Elevation of the island interior, ignoring the coastline entirely. */
  _inland(x, z) {
    const O = this._o;

    // --- rolling island-wide base -----------------------------------------
    // Two scales, because one is not enough: an ~800 m swell that decides which
    // parts of the island are high, and a ~240 m one that gives raking light
    // something to catch. ±6.5 m over 240 m is a 0.17 gradient at worst — you
    // can hold 200 km/h across it, but from the air the ground stops being a
    // billiard cloth and starts being countryside.
    let h = 9 + (warpedFbm2(x * 0.00125 + O.ba, z * 0.00125 + O.bb, 4, 0.75) - 0.5) * 36;
    h += (fbm2(x * 0.0042 + O.ba * 0.4, z * 0.0042 + O.bb * 0.4, 3) - 0.5) * 13;
    if (h < 4.0) h = 4.0;

    // --- WEST FLATS: the town's ground. Deliberately unexciting and drivable
    // everywhere, with a few shallow terraces so it is not a flat table.
    const wf = smoothstep(-110, -330, x);
    if (wf > 0.002) {
      let f = 9.5 + (fbm2(x * 0.0032 + O.fa, z * 0.0032 + O.fb, 3) - 0.5) * 15;
      // A ~120 m ripple on top: shallow enough that a street grid can still be
      // laid over it, deep enough that the flats read as dunes-and-hollows
      // rather than as the tabletop they would otherwise be.
      f += (fbm2(x * 0.0085 + O.fb, z * 0.0085 + O.fa, 3) - 0.5) * 7;
      if (f < 5.0) f = 5.0;
      f = lerp(f, terrace(f, 3.1, 0.55), 0.5);
      h = lerp(h, f, wf);
    }

    // --- FREE-STANDING HILLS ----------------------------------------------
    // These are ADDED, not smooth-maxed. A smooth-max against a profile with a
    // non-zero slope at its own footprint edge leaves a faint circular crease
    // exactly where the blend hands over — from the air that ring is the single
    // most obvious "this was made by a computer" tell on the whole island. A
    // compact kernel with zero value *and* zero slope at u = 0 has no edge to
    // give away, so the knoll simply grows out of the surrounding ground.
    for (let i = 0; i < ISLAND.hills.length; i++) {
      const H = ISLAND.hills[i];
      const dx = x - H.x, dz = z - H.z;
      const u = 1 - Math.sqrt(dx * dx + dz * dz) / H.r;
      if (u <= 0) continue;
      // u²(3-2u) feathers to nothing at the toe and flattens at the crown — a
      // rounded shoulder rather than a cone, which is what a weathered coastal
      // knoll actually looks like (and gives the lighthouse somewhere to stand).
      const bump = u * u * (3 - 2 * u);
      // The radial asymmetry is what stops four hills reading as four domes:
      // one slow noise term leans each hill and erodes one flank of it.
      const lean = 0.72 + 0.56 * fbm2(x * 0.0058 + O.fa * 0.3, z * 0.0058 + O.fb * 0.3, 3);
      h += (H.h - 8) * bump * (0.52 + 0.48 * u) * lean;
    }

    // --- EAST PINE RIDGE ---------------------------------------------------
    {
      const R = ISLAND.ridge;
      const spine = R.x + R.wander * Math.sin((z + 200) * 0.0041);
      const along = smoothstep(R.zFrom, R.zFrom + 150, z) *
        (1 - smoothstep(R.zTo - 95, R.zTo + 45, z));
      const u = 1 - Math.abs(x - spine) / R.halfWidth;
      // Outside the footprint the field keeps going *negative* so the
      // smooth-max cannot inflate the surrounding plain.
      let prof = u > 0 ? Math.pow(u, R.exp) : u * 1.6;
      const crest = 78 + 46 * ridged2(z * 0.0072 + O.ra, 11.7, 3);
      // Broad spurs, not rubble. At 0.0105 with a 0.52 swing this term put
      // ±32 m of relief into a 47 m half-wavelength — a gradient of 1.4, which
      // from above is a magenta cauliflower and from the ground is a scree
      // field nobody can read as "pine ridge". 160 m spurs at half the swing
      // still break the spine up, but they hold a silhouette.
      prof *= 0.86 + 0.30 * ridged2(x * 0.0062 + O.rb, z * 0.0062 + O.rc, 2);
      h = smax(h, crest * prof * along - 260 * (1 - along), 22);
    }

    // --- SOUTH-EAST PEAK: volcanic cone, crater, radiating erosion gullies --
    {
      const P = ISLAND.peak;
      const dx = x - P.x, dz = z - P.z;
      const r = Math.sqrt(dx * dx + dz * dz) + 1e-6;
      const t = 1 - r / P.baseRadius;
      let cone;
      if (t > 0) {
        cone = P.height * Math.pow(t, P.exp);

        // Radiating gullies: sampling noise in *direction* space makes each
        // feature constant along its ray, so they all converge on the summit
        // exactly as water-cut gullies do. A low-frequency warp keeps them from
        // looking drawn with a ruler.
        //
        // Frequency and amplitude are both deliberately restrained. Deep,
        // closely spaced gullies on a 3.5 m grid stop reading as landform and
        // start reading as fur: every gully wall crosses the rock/grass slope
        // threshold, so the mountain speckles. Broad gullies at ~19 m keep the
        // cone's silhouette while still radiating.
        const wx = (fbm2(x * 0.0042 + O.pa, z * 0.0042 + O.pb, 2) - 0.5) * 1.35;
        const g = ridged2((dx / r) * 3.3 + O.pc + wx,
          (dz / r) * 3.3 - O.pa * 0.13 + wx * 0.7, 3);
        const gAmp = 19 * smoothstep(0.02, 0.26, t) * (1 - smoothstep(0.70, 0.94, t));
        cone -= (1 - g) * gAmp;

        // Crater: replace the summit with a dished floor, then add a rim lip so
        // the highest ground on the island is the crater rim itself.
        const rr = r / P.craterRadius;
        if (rr < 2.4) {
          const floorY = P.height * 0.80 + 4 * rr * rr;
          const w = 1 - smootherstep(0.85, 1.35, rr);
          if (w > 0) cone = lerp(cone, Math.min(cone, floorY), w);
          cone += 12 * Math.exp(-Math.pow((rr - 1.05) / 0.32, 2));
        }
      } else {
        cone = t * 320;
      }
      h = smax(h, cone, 26);
    }

    // --- CENTRAL FARM VALLEY ----------------------------------------------
    // Built from *raised shoulders* plus a lowered floor. Shoulders are what
    // guarantee the valley reads as a valley even where the surrounding island
    // happens to be low; the floor profile is what makes it drivable and gives
    // the rice terraces something to step down.
    {
      const V = ISLAND.valley;
      const vc = this._valleyCoords(x, z, _vc);

      // The shoulders are the single biggest tell of procedural terrain: a
      // constant-width, constant-height berm either side of a straight axis
      // screams "bulldozer". So the crest line wanders in and out, and a
      // free-running 2D noise field breaks the whole swell into a chain of
      // separate hills with saddles between them.
      const along = fbm2(vc.tc * 6.2 + O.vb, 3.1 + O.va, 3);
      const lumps = fbm2(x * 0.0028 + O.vc * 0.5, z * 0.0028 + O.vd * 0.5, 3);
      const crestAt = V.shoulderAt + (along - 0.5) * 210;
      const p = (vc.perp - crestAt) / V.shoulderWidth;
      const bump = 1 - p * p;
      const sh = V.shoulder * (0.30 + 1.5 * lumps) * (0.6 + 0.8 * along) *
        (1 - smoothstep(0.78, 1.0, vc.tc)) *      // open out to the bay
        smoothstep(0.02, 0.16, vc.tc) *           // fade in at the head
        smoothstep(-430, -250, x);                // never intrude on the town
      // Beyond the toes the field dives, so smooth-max ignores it entirely.
      h = smax(h, sh * bump * (bump > 0 ? 1 : 3), 30);

      let floorY = lerp(V.highY, V.lowY, smoothstep(0, 1, vc.tc));
      floorY += (fbm2(x * 0.0045 + O.vc, z * 0.0045 + O.vd, 3) - 0.5) * 6;
      // Unbounded parabolic cross-section: it stops mattering the moment it
      // rises above the surrounding land, which is what keeps the valley from
      // reaching out and flattening the volcano 500 m away.
      const vh0 = floorY + vc.perp * vc.perp * 0.0011;
      let vh = vh0;
      // Rice terraces. Two constraints decide where they may exist:
      //  - the underlying ground must be gentle, or the tread between risers
      //    narrows below the grid spacing and the whole thing aliases into
      //    blocks. The valley's own cross-gradient is 2*0.0011*perp, so a perp
      //    cutoff *is* a gradient cutoff.
      //  - the valley must genuinely be cutting here. Terracing a surface that
      //    the smooth-min only half-takes produces a sawtooth comb along the
      //    boundary, which is the ugliest artefact this file can make.
      const paddy = V.terraceMix * smoothstep(0.10, 0.28, vc.tc) *
        (1 - smoothstep(0.64, 0.84, vc.tc)) *
        (1 - smoothstep(105, 205, vc.perp)) *
        smoothstep(2, 18, h - vh0);
      if (paddy > 0.002) {
        vh = lerp(vh0, terrace(vh0, V.terraceStep, V.terraceRiser), paddy);
      }
      h = smin(h, vh, 32);
    }

    // --- QUARRY: a stepped bite out of the ridge's east face ---------------
    {
      const Q = ISLAND.quarry;
      const dq = Math.hypot(x - Q.x, z - Q.z);
      // A perfectly circular pit rim is as much of a giveaway as a circular
      // hill, so the rim wanders by ±18 m. The wander is applied ONLY to the
      // falloff, never to the radius the benches are cut from: `terrace()`
      // amplifies its input gradient roughly 6x, so folding noise into the
      // bench radius turns a stepped pit into a fractal cauliflower.
      const dqRim = dq + (fbm2(x * 0.011 + O.ra * 0.7, z * 0.011 + O.rb * 0.7, 3) - 0.5) * 36;
      const inside = 1 - smoothstep(Q.r - 26, Q.r + 30, dqRim);
      if (inside > 0.002) {
        // Benches widen outward from the pit floor. The riser fraction sets how
        // vertical each bench face is: 0.30 puts ~1.5 grid cells across a 10 m
        // face (≈63°, unmistakably a quarry wall) while still being sampled
        // often enough that the benches read as steps instead of as static.
        const ramp = Q.floor + Math.max(0, dq - 46) * 0.62;
        h = lerp(h, smin(h, terrace(ramp, Q.bench, 0.30), 6), inside);
      }
    }

    return h;
  }

  /** The full macro height at a point, coast profile included. */
  _landform(x, z) {
    const O = this._o;
    const d = this._landDist(x, z);
    const cm = this._cliffMask(x, z);

    let h;
    if (d < -120) {
      // Deep water: interior relief cannot possibly show through, so skip it.
      h = lerp(this._beachProfile(d, x, z), this._cliffProfile(d, 0), cm);
    } else {
      const inl = this._inland(x, z);
      // A cliff line of constant height reads as a retaining wall. Vary the top
      // along the coast so the wall breaks into headlands, notches and ramps.
      const vary = (fbm2(x * 0.0044 + O.cm * 0.3, z * 0.0044 + O.cn * 0.3, 3) - 0.42) * 30;
      const top = clamp(inl + vary, 10, 46);
      const coast = lerp(this._beachProfile(d, x, z), this._cliffProfile(d, top), cm);
      // Blending *toward* the coast profile (rather than adding it) is what
      // keeps the town plateau at 4-14 m while still giving it a 30 m sea cliff.
      h = lerp(inl, coast, 1 - smoothstep(10, 150, d));
    }

    // Offshore rock: thin sea stacks and one small islet with its own beach.
    for (let i = 0; i < ISLAND.seaStacks.length; i++) h += tower(x, z, ISLAND.seaStacks[i]);
    const I = ISLAND.islet;
    h += I.height * Math.pow(clamp01(1 - Math.hypot(x - I.x, z - I.z) / I.r), 1.1);
    return h;
  }

  _bakeMacro() {
    const n = this.n, cell = this.cell, half = this.half, M = this._macro;
    for (let k = 0; k < n; k++) {
      const z = -half + k * cell;
      const row = k * n;
      for (let i = 0; i < n; i++) M[row + i] = this._landform(-half + i * cell, z);
    }
  }

  /**
   * Band-limited detail. The gradient of the *already baked* macro grid is
   * cheap, so the fine amplitude can collapse on steep ground — cliffs, quarry
   * benches and gullies stay crisp instead of dissolving into noise — and we
   * can add horizontally-bedded strata only where rock is genuinely exposed.
   */
  _addDetail() {
    const n = this.n, cell = this.cell, half = this.half, inv = this.inv;
    const M = this._macro, B = this._base, O = this._o;
    for (let k = 0; k < n; k++) {
      const z = -half + k * cell;
      const row = k * n;
      const km = (k > 0 ? k - 1 : 0), kp = (k < n - 1 ? k + 1 : n - 1);
      const rowM = km * n, rowP = kp * n;
      const invZ = inv / (kp - km);
      for (let i = 0; i < n; i++) {
        const x = -half + i * cell;
        const im = i > 0 ? i - 1 : 0;
        const ip = i < n - 1 ? i + 1 : n - 1;
        const gx = (M[row + ip] - M[row + im]) * inv / (ip - im);
        const gz = (M[rowP + i] - M[rowM + i]) * invZ;
        const g = Math.sqrt(gx * gx + gz * gz);

        const flat = 1 - smoothstep(0.28, 0.85, g);
        const steep = smoothstep(0.55, 1.30, g);
        const m = M[row + i];
        // Fade detail out underwater so we never sprout accidental islands, and
        // damp it hard through the tidal band. A ±1.8 m wobble either side of
        // y = 0 turns a clean coastline into a rash of one-cell islets and
        // puddles — the single ugliest thing a heightfield can do to a beach.
        const sub = smoothstep(-28, -3, m) * (0.16 + 0.84 * smoothstep(1.2, 11, m));

        // Three bands, each one comfortably above the Nyquist limit of a 3.5 m
        // grid. The finest is what stops open ground reading as poured putty in
        // a close shot; at ±0.35 m over 18 m it is a 0.12 gradient, which is
        // texture underfoot and nothing at all to a car at 250 km/h.
        let d = (fbm2(x * 0.055 + O.dd, z * 0.055 + O.dc, 2) - 0.5) * 0.70 * flat;
        d += (fbm2(x * 0.028 + O.da, z * 0.028 + O.db, 4) - 0.5) * 1.60 * flat;
        d += (warpedFbm2(x * 0.0085 + O.dc, z * 0.0085 + O.dd, 3, 0.5) - 0.5) *
          2.5 * (0.3 + 0.7 * flat);
        if (steep > 0.01) {
          // Bedding planes: horizontal, because they key off absolute height.
          d += Math.sin(m * 0.62 + 2.1) * 1.05 * steep;
          d += (ridged2(x * 0.017 + O.de, z * 0.017 + O.df, 2) - 0.5) * 2.4 * steep;
        }
        B[row + i] = m + d * sub;
      }
    }
  }

  // =========================================================================
  // Authored corridors: river, switchback shelf, haul road
  // =========================================================================

  /** Bilinear read straight off `_base` — used while authoring corridors. */
  _rawBase(x, z) {
    const n = this.n;
    const fx = clamp((x + this.half) * this.inv, 0, n - 1.0001);
    const fz = clamp((z + this.half) * this.inv, 0, n - 1.0001);
    const i = fx | 0, k = fz | 0;
    const tx = fx - i, tz = fz - k;
    const B = this._base, r0 = k * n, r1 = r0 + n;
    const a = B[r0 + i] + (B[r0 + i + 1] - B[r0 + i]) * tx;
    const b = B[r1 + i] + (B[r1 + i + 1] - B[r1 + i]) * tx;
    return a + (b - a) * tz;
  }

  /** World-space AABB of a polyline, expanded by `pad`, as grid index bounds. */
  _polyBounds(P, pad) {
    let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
    for (let i = 0; i < P.length; i += 3) {
      if (P[i] < x0) x0 = P[i]; if (P[i] > x1) x1 = P[i];
      if (P[i + 2] < z0) z0 = P[i + 2]; if (P[i + 2] > z1) z1 = P[i + 2];
    }
    return this._boxBounds(x0 - pad, x1 + pad, z0 - pad, z1 + pad);
  }

  _boxBounds(x0, x1, z0, z1) {
    const n = this.n;
    return {
      i0: Math.max(0, Math.floor((x0 + this.half) * this.inv)),
      i1: Math.min(n - 1, Math.ceil((x1 + this.half) * this.inv)),
      k0: Math.max(0, Math.floor((z0 + this.half) * this.inv)),
      k1: Math.min(n - 1, Math.ceil((z1 + this.half) * this.inv)),
    };
  }

  /**
   * Give an authored polyline a *drivable, monotone* vertical profile derived
   * from the terrain it crosses: sample, box-blur, then force a minimum grade.
   * `dir` +1 walks from index 0 climbing, -1 walks from the last index climbing
   * (i.e. index 0 is the high end).  `mode` 'raise' keeps the profile at or
   * above the terrain (a road on an embankment), 'lower' keeps it at or below
   * (a river, which must never flow uphill and must never float).
   */
  _profileFromTerrain(P, { blur = 5, dir = 1, minGrade = 0.006, mode = 'raise' } = {}) {
    const m = P.length / 3;
    const raw = new Float64Array(m);
    for (let i = 0; i < m; i++) raw[i] = this._rawBase(P[i * 3], P[i * 3 + 2]);
    const sm = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      let s = 0, c = 0;
      for (let j = -blur; j <= blur; j++) {
        const q = i + j;
        if (q < 0 || q >= m) continue;
        const w = 1 - Math.abs(j) / (blur + 1);
        s += raw[q] * w;
        c += w;
      }
      sm[i] = s / c;
    }
    const start = dir > 0 ? 0 : m - 1;
    const end = dir > 0 ? m : -1;
    const stp = dir > 0 ? 1 : -1;
    let prev = sm[start];
    P[start * 3 + 1] = prev;
    for (let i = start + stp; i !== end; i += stp) {
      const j = i - stp;
      const seg = Math.hypot(P[i * 3] - P[j * 3], P[i * 3 + 2] - P[j * 3 + 2]);
      if (mode === 'raise') prev = Math.max(sm[i], prev + minGrade * seg);
      else prev = Math.min(sm[i], prev - minGrade * seg);
      P[i * 3 + 1] = prev;
    }
    return P;
  }

  /**
   * Cut a smooth V channel along a polyline. `halfW`/`depth` are per-point so
   * the river can widen and deepen toward its mouth. Combining is a plain
   * minimum into a scratch buffer first and a single smooth-min afterwards —
   * doing it per segment directly would over-deepen at every joint.
   */
  _stampChannel(P, halfW, depth, k = 5.0) {
    const B = this._base, n = this.n, cell = this.cell, half = this.half;
    const m = P.length / 3;
    let reachMax = 0;
    for (let i = 0; i < m; i++) reachMax = Math.max(reachMax, halfW[i] * 3.2 + 14);

    const bb = this._polyBounds(P, reachMax);
    const T = this._scratch(n * n);
    for (let kk = bb.k0; kk <= bb.k1; kk++) {
      const row = kk * n;
      for (let ii = bb.i0; ii <= bb.i1; ii++) T[row + ii] = Infinity;
    }

    for (let s = 0; s < m - 1; s++) {
      const a = s * 3;
      const ax = P[a], ay = P[a + 1], az = P[a + 2];
      const bx = P[a + 3], by = P[a + 4], bz = P[a + 5];
      const hwA = halfW[s], hwB = halfW[s + 1];
      const dpA = depth[s], dpB = depth[s + 1];
      const reach = Math.max(hwA, hwB) * 3.2 + 14;
      const sb = this._boxBounds(Math.min(ax, bx) - reach, Math.max(ax, bx) + reach,
        Math.min(az, bz) - reach, Math.max(az, bz) + reach);
      for (let kk = sb.k0; kk <= sb.k1; kk++) {
        const z = -half + kk * cell, row = kk * n;
        for (let ii = sb.i0; ii <= sb.i1; ii++) {
          const x = -half + ii * cell;
          segDist(ax, az, bx, bz, x, z, _seg);
          const t = _seg.t;
          const hw = hwA + (hwB - hwA) * t;
          const dp = dpA + (dpB - dpA) * t;
          const d = Math.sqrt(_seg.d2);
          if (d > hw * 3.2 + 14) continue;
          const y = ay + (by - ay) * t;
          const u = d / hw;
          // Inside: a smooth V rising to the water line. Outside: a bank that
          // keeps climbing, so the smooth-min stops biting a few widths out.
          const rise = u <= 1 ? dp * smootherstep(0, 1, u) : dp + (u - 1) * hw * 0.6;
          const v = y - dp + rise;
          const idx = row + ii;
          if (v < T[idx]) T[idx] = v;
        }
      }
    }

    for (let kk = bb.k0; kk <= bb.k1; kk++) {
      const row = kk * n;
      for (let ii = bb.i0; ii <= bb.i1; ii++) {
        const idx = row + ii;
        if (T[idx] < Infinity) B[idx] = smin(B[idx], T[idx], k);
      }
    }
  }

  /**
   * Flatten a shelf toward a polyline's own vertical profile — a cut on the
   * uphill side, a fill on the downhill side. Used for the summit switchback
   * and the quarry haul road, which have to exist in the terrain itself so the
   * road system has sane ground to lay tarmac on. Accumulates max-weight and a
   * weighted mean target, then applies once, so hairpins do not double-flatten.
   */
  _stampShelf(P, halfW, blend) {
    const B = this._base, n = this.n, cell = this.cell, half = this.half;
    const m = P.length / 3;
    const reach = halfW + blend;
    const bb = this._polyBounds(P, reach + cell);
    const W = this._scratch(n * n);
    const SY = this._scratch2(n * n);
    const SW = this._scratch3(n * n);
    for (let kk = bb.k0; kk <= bb.k1; kk++) {
      const row = kk * n;
      for (let ii = bb.i0; ii <= bb.i1; ii++) { W[row + ii] = 0; SY[row + ii] = 0; SW[row + ii] = 0; }
    }

    for (let s = 0; s < m - 1; s++) {
      const a = s * 3;
      const ax = P[a], ay = P[a + 1], az = P[a + 2];
      const bx = P[a + 3], by = P[a + 4], bz = P[a + 5];
      const sb = this._boxBounds(Math.min(ax, bx) - reach, Math.max(ax, bx) + reach,
        Math.min(az, bz) - reach, Math.max(az, bz) + reach);
      for (let kk = sb.k0; kk <= sb.k1; kk++) {
        const z = -half + kk * cell, row = kk * n;
        for (let ii = sb.i0; ii <= sb.i1; ii++) {
          const x = -half + ii * cell;
          segDist(ax, az, bx, bz, x, z, _seg);
          const d = Math.sqrt(_seg.d2);
          if (d >= reach) continue;
          const w = 1 - smootherstep(halfW, reach, d);
          const idx = row + ii;
          if (w > W[idx]) W[idx] = w;
          SW[idx] += w;
          SY[idx] += w * (ay + (by - ay) * _seg.t);
        }
      }
    }

    for (let kk = bb.k0; kk <= bb.k1; kk++) {
      const row = kk * n;
      for (let ii = bb.i0; ii <= bb.i1; ii++) {
        const idx = row + ii;
        if (W[idx] > 1e-5 && SW[idx] > 1e-6) {
          B[idx] = lerp(B[idx], SY[idx] / SW[idx], W[idx]);
        }
      }
    }
  }

  _scratch(n) { return (this._s1 && this._s1.length === n) ? this._s1 : (this._s1 = new Float32Array(n)); }
  _scratch2(n) { return (this._s2 && this._s2.length === n) ? this._s2 : (this._s2 = new Float32Array(n)); }
  _scratch3(n) { return (this._s3 && this._s3.length === n) ? this._s3 : (this._s3 = new Float32Array(n)); }

  /** The switchback climb: a constant-grade helix with hairpins, on the cone. */
  _makeSwitchback() {
    const P = ISLAND.peak;
    const SEG = 176, y0 = 30, y1 = 168;
    const out = new Float64Array((SEG + 1) * 3);
    for (let i = 0; i <= SEG; i++) {
      const u = i / SEG;
      const y = lerp(y0, y1, u);
      // Radius at which the pure cone reaches this height, so the road hugs the
      // mountain instead of floating off it, and hairpins stay a leg apart.
      const r = P.baseRadius * (1 - Math.pow(y / P.height, 1 / P.exp));
      const ang = 2.42 + triWave(u * 2.5 + 0.25) * 1.30 + u * 0.62;
      out[i * 3] = P.x + Math.cos(ang) * r;
      out[i * 3 + 1] = y;
      out[i * 3 + 2] = P.z + Math.sin(ang) * r;
    }
    return out;
  }

  _stampAuthoredFeatures() {
    // ---- summit switchback ------------------------------------------------
    this.switchbackPath = this._makeSwitchback();
    this._profileFromTerrain(this.switchbackPath,
      { blur: 11, dir: 1, minGrade: 0.010, mode: 'raise' });
    this._stampShelf(this.switchbackPath, 7.5, 12);

    // ---- quarry haul road: out of the pit and round the east flank --------
    this.haulRoadPath = new Float64Array([
      644, 0, -62, 692, 0, -46, 730, 0, -20, 754, 0, 20,
      748, 0, 66, 718, 0, 100, 680, 0, 124, 642, 0, 142,
    ]);
    this._profileFromTerrain(this.haulRoadPath,
      { blur: 3, dir: 1, minGrade: 0.02, mode: 'raise' });
    this._stampShelf(this.haulRoadPath, 9, 14);

    // ---- the river -------------------------------------------------------
    // A spring high on the cone's north-west flank, a waterfall where it leaves
    // the volcano's shoulder, then the terraced valley floor all the way to the
    // bay. Waypoints 4 and 5 sit only ~6 m apart in plan on purpose: after the
    // profile pass they take the heights of their *outer* neighbours, which
    // concentrates the whole shoulder drop into one near-vertical step.
    // Meanders are deliberate: rivers wander most where the ground is flattest,
    // so the upper reach is nearly straight and the valley floor snakes.
    const P = new Float64Array([
      330, 0, 300, 302, 0, 276, 272, 0, 258, 240, 0, 236, 215, 0, 215,
      196, 0, 196, 191, 0, 191,
      170, 0, 166, 148, 0, 136, 120, 0, 112, 88, 0, 96, 54, 0, 68,
      26, 0, 32, 4, 0, -12, -14, 0, -58, -8, 0, -110, 16, 0, -152,
      46, 0, -188, 62, 0, -234, 56, 0, -288, 38, 0, -336, 46, 0, -388,
      74, 0, -426, 96, 0, -472, 92, 0, -524, 72, 0, -572, 58, 0, -626,
      56, 0, -682, 60, 0, -736,
    ]);
    // Walk downstream from the spring taking the monotone *lower* envelope of
    // the terrain: the bed is then guaranteed to be at or below ground and to
    // fall continuously all the way to the sea.
    this._profileFromTerrain(P, { blur: 4, dir: 1, minGrade: 0.006, mode: 'lower' });
    const lip = P[3 * 3 + 1];
    const pool = P[6 * 3 + 1];
    P[4 * 3 + 1] = lip;      // flat pool above the lip
    P[5 * 3 + 1] = pool;     // plunge pool below it
    this.riverPath = P;
    this.waterfall = {
      x: (P[4 * 3] + P[5 * 3]) * 0.5,
      z: (P[4 * 3 + 2] + P[5 * 3 + 2]) * 0.5,
      top: lip, bottom: pool, drop: lip - pool,
    };

    const m = P.length / 3;
    const halfW = new Float64Array(m);
    const depth = new Float64Array(m);
    for (let i = 0; i < m; i++) {
      const u = i / (m - 1);
      halfW[i] = lerp(5.0, 22.0, Math.pow(u, 0.75));
      depth[i] = lerp(1.4, 6.4, Math.pow(u, 0.8));
    }
    halfW[4] = 12; depth[4] = 1.8;    // shallow lip, so the water spills wide
    halfW[5] = 17; depth[5] = 9.0;    // plunge pool
    halfW[6] = 14; depth[6] = 6.0;
    this._stampChannel(P, halfW, depth, 5.0);

    // Scratch buffers were only needed while authoring.
    this._s1 = this._s2 = this._s3 = null;
  }

  // =========================================================================
  // Public carving API
  // =========================================================================

  /**
   * Flatten a corridor toward the road's own vertical profile.
   *
   * Contributions accumulate rather than mutate: the flatten *strength* is the
   * running max of every carve that touched a cell, the flatten *target* is
   * their weight-average. Both operators are commutative and the max is
   * idempotent, so a junction where four roads overlap resolves to one sane
   * surface regardless of build order, and carving a road twice changes
   * nothing. The shoulder weight uses smootherstep, so the corridor meets
   * untouched ground with matching value *and* slope — a road can never leave
   * a step at its edge.
   *
   * @param {THREE.Vector3[]|number[]} centerline points; y is the road height
   * @param {number} width  full corridor width, metres
   * @param {number} blend  shoulder width outside the corridor, metres
   */
  carveRoad(centerline, width = 12, blend = 10) {
    if (!centerline || centerline.length < 2) return;
    const P = toFlat(centerline);
    const m = P.length / 3;
    if (m < 2) return;
    const halfW = Math.max(1, width * 0.5);
    const reach = halfW + Math.max(0.5, blend);
    const n = this.n, cell = this.cell, half = this.half;
    const CW = this._cw, CSW = this._csw, CSY = this._csy;

    // Per-segment iteration: a road that crosses the island touches only its
    // own corridor, not the whole bounding box of the route.
    for (let s = 0; s < m - 1; s++) {
      const a = s * 3;
      const ax = P[a], ay = P[a + 1], az = P[a + 2];
      const bx = P[a + 3], by = P[a + 4], bz = P[a + 5];
      const sb = this._boxBounds(Math.min(ax, bx) - reach, Math.max(ax, bx) + reach,
        Math.min(az, bz) - reach, Math.max(az, bz) + reach);
      for (let kk = sb.k0; kk <= sb.k1; kk++) {
        const z = -half + kk * cell, row = kk * n;
        for (let ii = sb.i0; ii <= sb.i1; ii++) {
          const x = -half + ii * cell;
          segDist(ax, az, bx, bz, x, z, _seg);
          const d = Math.sqrt(_seg.d2);
          if (d >= reach) continue;
          const w = 1 - smootherstep(halfW, reach, d);
          const idx = row + ii;
          if (w > CW[idx]) CW[idx] = w;
          CSW[idx] += w;
          CSY[idx] += w * (ay + (by - ay) * _seg.t);
        }
      }
    }
    this._gen++;
    this._finalized = false;
  }

  /**
   * Flatten a disc to `y` — building pads, plazas, car parks. Shares the
   * accumulator with `carveRoad`, so a plaza a road runs through blends with it
   * instead of fighting it.
   */
  carveFlat(x, z, radius, y, blend = 6) {
    const r = Math.max(0.5, radius);
    const reach = r + Math.max(0.5, blend);
    const n = this.n, cell = this.cell, half = this.half;
    const sb = this._boxBounds(x - reach, x + reach, z - reach, z + reach);
    const CW = this._cw, CSW = this._csw, CSY = this._csy;
    for (let kk = sb.k0; kk <= sb.k1; kk++) {
      const wz = -half + kk * cell, row = kk * n;
      for (let ii = sb.i0; ii <= sb.i1; ii++) {
        const wx = -half + ii * cell;
        const d = Math.hypot(wx - x, wz - z);
        if (d >= reach) continue;
        const w = 1 - smootherstep(r, reach, d);
        const idx = row + ii;
        if (w > CW[idx]) CW[idx] = w;
        CSW[idx] += w;
        CSY[idx] += w * y;
      }
    }
    this._gen++;
    this._finalized = false;
  }

  /** Drop every accumulated carve. `finalize()` afterwards restores the base. */
  clearCarves() {
    this._cw.fill(0); this._csw.fill(0); this._csy.fill(0);
    this._gen++;
    this._finalized = false;
  }

  // =========================================================================
  // Bake
  // =========================================================================

  /** Bake base + carves into the sampled grid and rebuild the raycast pyramid. */
  finalize() {
    const N = this.n * this.n;
    const H = this._h, B = this._base, CW = this._cw, CSW = this._csw, CSY = this._csy;
    let lo = Infinity, hi = -Infinity;
    for (let i = 0; i < N; i++) {
      let v = B[i];
      const w = CW[i];
      if (w > 1e-5 && CSW[i] > 1e-6) v += (CSY[i] / CSW[i] - v) * (w * w * (3 - 2 * w));
      H[i] = v;
      if (v < lo) lo = v;
      if (v > hi) hi = v;
    }
    this.minHeight = lo;
    this.maxHeight = hi;
    this._buildMips();
    this._gen++;
    this._finalized = true;
    return this;
  }

  /**
   * Min/max pyramid over grid quads.
   *
   * Level 0 bounds each quad using the whole 4x4 stencil the bicubic
   * interpolant reads, plus a margin for Catmull-Rom overshoot: the basis has
   * negative lobes of 1/16, so a tensor-product patch can exceed its stencil's
   * range by at most ~0.27 of that range. Being conservative here is precisely
   * what makes `raycast` immune to tunnelling.
   */
  _buildMips() {
    const n = this.n, H = this._h;
    const w0 = n - 1;
    const mn = new Float32Array(w0 * w0);
    const mx = new Float32Array(w0 * w0);
    for (let k = 0; k < w0; k++) {
      for (let i = 0; i < w0; i++) {
        let lo = Infinity, hi = -Infinity;
        for (let b = -1; b <= 2; b++) {
          const kk = clamp(k + b, 0, n - 1) * n;
          for (let a = -1; a <= 2; a++) {
            const v = H[kk + clamp(i + a, 0, n - 1)];
            if (v < lo) lo = v;
            if (v > hi) hi = v;
          }
        }
        const pad = (hi - lo) * 0.30 + 0.02;
        const idx = k * w0 + i;
        mn[idx] = lo - pad;
        mx[idx] = hi + pad;
      }
    }
    this._mip = [{ w: w0, min: mn, max: mx, step: this.cell }];

    let cw = w0, cmin = mn, cmax = mx, step = this.cell;
    while (cw > 2) {
      const nw = Math.ceil(cw / 2);
      const nmin = new Float32Array(nw * nw);
      const nmax = new Float32Array(nw * nw);
      for (let k = 0; k < nw; k++) {
        for (let i = 0; i < nw; i++) {
          let lo = Infinity, hi = -Infinity;
          for (let b = 0; b < 2; b++) {
            const kk = k * 2 + b;
            if (kk >= cw) continue;
            for (let a = 0; a < 2; a++) {
              const ii = i * 2 + a;
              if (ii >= cw) continue;
              const q = kk * cw + ii;
              if (cmin[q] < lo) lo = cmin[q];
              if (cmax[q] > hi) hi = cmax[q];
            }
          }
          nmin[k * nw + i] = lo;
          nmax[k * nw + i] = hi;
        }
      }
      step *= 2;
      this._mip.push({ w: nw, min: nmin, max: nmax, step });
      cw = nw; cmin = nmin; cmax = nmax;
    }
  }

  /** Max terrain height over a world-space XZ box, read at pyramid level `L`. */
  _mipMax(L, x0, x1, z0, z1) {
    const lv = this._mip[L];
    if (!lv) return this.maxHeight + 1;
    const inv = 1 / lv.step, w = lv.w, half = this.half;
    let i0 = Math.floor((x0 + half) * inv), i1 = Math.floor((x1 + half) * inv);
    let k0 = Math.floor((z0 + half) * inv), k1 = Math.floor((z1 + half) * inv);
    if (i0 < 0) i0 = 0;
    if (k0 < 0) k0 = 0;
    if (i1 > w - 1) i1 = w - 1;
    if (k1 > w - 1) k1 = w - 1;
    if (i1 < i0 || k1 < k0) return -Infinity;
    let hi = -Infinity;
    const mx = lv.max;
    for (let k = k0; k <= k1; k++) {
      const row = k * w;
      for (let i = i0; i <= i1; i++) if (mx[row + i] > hi) hi = mx[row + i];
    }
    return hi;
  }

  // =========================================================================
  // Sampling
  // =========================================================================

  /**
   * Catmull-Rom bicubic value *and* analytic gradient in one pass, memoised for
   * the very common case of height/normal/slope/surfaceAt all hitting the same
   * point in the same frame. Because the gradient is the exact derivative of the
   * same interpolant, `normal()` and `height()` can never disagree.
   */
  _sample(x, z) {
    const s = _smp;
    if (s.owner === this && s.gen === this._gen && s.x === x && s.z === z) return s;

    const n = this.n, H = this._h;
    let fx = (x + this.half) * this.inv;
    let fz = (z + this.half) * this.inv;
    if (!(fx >= 0)) fx = 0; else if (fx > n - 1) fx = n - 1;
    if (!(fz >= 0)) fz = 0; else if (fz > n - 1) fz = n - 1;
    let i = fx | 0, k = fz | 0;
    if (i > n - 2) i = n - 2;
    if (k > n - 2) k = n - 2;
    const tx = fx - i, tz = fz - k;

    const i0 = i > 0 ? i - 1 : 0;
    const i2 = i + 1;
    const i3 = i + 2 < n ? i + 2 : n - 1;

    for (let r = 0; r < 4; r++) {
      let kk = k - 1 + r;
      if (kk < 0) kk = 0; else if (kk > n - 1) kk = n - 1;
      const row = kk * n;
      const p0 = H[row + i0], p1 = H[row + i], p2 = H[row + i2], p3 = H[row + i3];
      _row[r] = catrom(p0, p1, p2, p3, tx);
      _rowD[r] = catromD(p0, p1, p2, p3, tx);
    }

    s.owner = this;
    s.gen = this._gen;
    s.x = x; s.z = z;
    s.h = catrom(_row[0], _row[1], _row[2], _row[3], tz);
    s.gx = catrom(_rowD[0], _rowD[1], _rowD[2], _rowD[3], tz) * this.inv;
    s.gz = catromD(_row[0], _row[1], _row[2], _row[3], tz) * this.inv;
    return s;
  }

  height(x, z) {
    return this._sample(x, z).h;
  }

  normal(x, z, out) {
    const s = this._sample(x, z);
    const v = out || new THREE.Vector3();
    return v.set(-s.gx, 1, -s.gz).normalize();
  }

  /** 0..1 — the sine of the ground angle. 0.35 ≈ 20°, 0.62 ≈ 38°, 1 = vertical. */
  slope(x, z) {
    const s = this._sample(x, z);
    const g2 = s.gx * s.gx + s.gz * s.gz;
    return Math.sqrt(g2 / (1 + g2));
  }

  /** Gradient magnitude (rise over run) — convenient for road grading. */
  gradient(x, z) {
    const s = this._sample(x, z);
    return Math.sqrt(s.gx * s.gx + s.gz * s.gz);
  }

  // =========================================================================
  // Surface classification
  // =========================================================================

  _inQuarry(x, z) {
    const Q = ISLAND.quarry;
    const dx = x - Q.x, dz = z - Q.z;
    const r = Q.r + 14;
    return dx * dx + dz * dz < r * r;
  }

  _nearPath(P, x, z, r) {
    if (!P) return false;
    polyNearest(P, x, z, _poly);
    return _poly.d2 < r * r;
  }

  /**
   * SURFACE.* by rule, with every threshold jittered by noise so no boundary
   * lands on a clean contour line. Cheap enough to call per wheel per frame:
   * one memoised bicubic plus a handful of small fbm evaluations.
   */
  surfaceAt(x, z) {
    const O = this._o;
    const s = this._sample(x, z);
    const h = s.h;
    const g2 = s.gx * s.gx + s.gz * s.gz;
    const sl = Math.sqrt(g2 / (1 + g2));

    const j = (fbm2(x * 0.0125 + O.sa, z * 0.0125 + O.sb, 3) - 0.5) * 2 +
      (fbm2(x * 0.045 + O.sc, z * 0.045 + O.sd, 2) - 0.5) * 0.9;

    // Below the waterline: the vehicle wants to know it is wading, and the
    // water system draws the surface above it.
    if (h < -0.45) return h < -13 + j * 5 ? SURFACE.STONE : SURFACE.SAND;

    // Industry overrides the natural rules wholesale.
    if (this._inQuarry(x, z)) return sl > 0.20 + j * 0.05 ? SURFACE.STONE : SURFACE.DIRT;
    if (this._nearPath(this.haulRoadPath, x, z, 13)) return SURFACE.DIRT;
    if (h > 36 && this._nearPath(this.switchbackPath, x, z, 10)) return SURFACE.DIRT;

    // High alpine rock, and anything genuinely steep.
    if (h > 168 + j * 13) return SURFACE.STONE;
    if (sl > 0.60 + j * 0.05) return SURFACE.STONE;

    // Beaches on the sheltered coasts, wave-cut rock platform on exposed ones.
    if (h < 4.7 + j * 1.3) {
      return this._cliffMask(x, z) > 0.45 ? SURFACE.STONE : SURFACE.SAND;
    }

    // Farm terrace risers and cart tracks read as bare earth.
    const vc = this._valleyCoords(x, z, _vc);
    // Terrace risers are narrow by construction; anything broader than that is
    // hillside, and painting whole hillsides brown looks like spilled paint.
    // The window is deliberately tight. Widen it and whole hillsides turn brown,
    // which at ground level looks less like ploughed earth and more like a
    // coffee stain spilled across the valley.
    if (vc.tc > 0.10 && vc.tc < 0.86 && vc.perp < 150 && sl > 0.40 + j * 0.04) {
      return SURFACE.DIRT;
    }

    // Treeline: grass gives way to scree.
    if (h > 122 + j * 15) return sl > 0.30 + j * 0.05 ? SURFACE.STONE : SURFACE.DIRT;
    return SURFACE.GRASS;
  }

  // =========================================================================
  // Raycast
  // =========================================================================

  /**
   * Hierarchical ray march against the min/max pyramid, refined by bisection.
   *
   * The pruning test is strictly conservative — a segment is discarded only when
   * the ray provably stays above the pyramid's padded maximum over the whole of
   * that segment's footprint — so it cannot tunnel through a ridge no matter how
   * oblique the ray. Near halves are examined before far halves, so the first
   * hit found is the nearest one. Cost is ~10-20 pyramid probes for a typical
   * wheel ray, which is what makes four wheels times many cars affordable.
   */
  /**
   * Register a tunnel bore so rays that START inside it decline the analytic
   * terrain.
   *
   * Elevated edges are never carved, so the hill stays solid over every tunnel
   * deck — and for any ray originating below the surface this field used to
   * answer "hit, at t≈0, at the HILLTOP". Inside a bore that meant all four
   * wheel rays clamped against a phantom ceiling tens of metres overhead: the
   * car was flung into the arch and wedged there. With the origin masked, the
   * trimesh (the real deck and arch) answers instead.
   *
   * `pts` is a flat [x, y, z, ...] polyline of deck stations in world space.
   */
  registerBore(pts, halfWidth, clearance) {
    if (!this._bores) this._bores = [];
    for (let i = 0; i + 5 < pts.length; i += 3) {
      this._bores.push({
        ax: pts[i], ay: pts[i + 1], az: pts[i + 2],
        bx: pts[i + 3], by: pts[i + 4], bz: pts[i + 5],
        hw2: (halfWidth + 0.8) * (halfWidth + 0.8),
        clear: clearance,
      });
    }
  }

  clearBores() {
    if (this._bores) this._bores.length = 0;
  }

  /** True when (x,y,z) is inside any registered tunnel bore volume. */
  insideBore(x, y, z) {
    const B = this._bores;
    if (!B || !B.length) return false;
    for (let i = 0; i < B.length; i++) {
      const s = B[i];
      const dx = s.bx - s.ax, dz = s.bz - s.az;
      const l2 = dx * dx + dz * dz;
      const t = l2 > 1e-9 ? ((x - s.ax) * dx + (z - s.az) * dz) / l2 : 0;
      // Unclamped on purpose: a clamped t gives every segment END a full-radius
      // disc, and the first segment's disc reached out of the portal onto the
      // junction outside — masking the terrain fallback there and exposing a
      // one-sample hole at the R04/R05 weld. Interior coverage is unaffected;
      // consecutive segments tile t in [0,1] end to end.
      if (t < -0.12 || t > 1.12) continue;
      const px = s.ax + dx * t, pz = s.az + dz * t;
      const ox = x - px, oz = z - pz;
      if (ox * ox + oz * oz > s.hw2) continue;
      const deckY = s.ay + (s.by - s.ay) * t;
      if (y > deckY - 2.0 && y < deckY + s.clear) return true;
    }
    return false;
  }

  raycast(origin, dir, maxDist, out) {
    if (!out) out = {};
    if (!out.point) out.point = new THREE.Vector3();
    if (!out.normal) out.normal = new THREE.Vector3();
    out.hit = false;
    out.object = null;
    out.distance = maxDist;

    // Inside a tunnel the analytic hill is a lie — let the trimesh answer.
    if (this._bores && this._bores.length &&
        this.insideBore(origin.x, origin.y, origin.z)) {
      return false;
    }

    const ox = origin.x, oy = origin.y, oz = origin.z;
    let dx = dir.x, dy = dir.y, dz = dir.z;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (!(dl > 1e-12)) return false;
    dx /= dl; dy /= dl; dz /= dl;

    // Clip to the domain in X/Z and to the height range in Y before marching.
    let t0 = 0, t1 = maxDist;
    const hx = this.half - 1e-4;
    if (!slabClip(ox, dx, -hx, hx)) return false;
    t0 = Math.max(t0, _slab.lo); t1 = Math.min(t1, _slab.hi);
    if (!slabClip(oz, dz, -hx, hx)) return false;
    t0 = Math.max(t0, _slab.lo); t1 = Math.min(t1, _slab.hi);
    if (!slabClip(oy, dy, this.minHeight - 2, this.maxHeight + 2)) return false;
    t0 = Math.max(t0, _slab.lo); t1 = Math.min(t1, _slab.hi);
    if (t1 <= t0) return false;

    const leaf = Math.max(0.4, this.cell * 0.35);
    const topLevel = this._mip.length - 1;
    let sp = 0;
    _stack[sp++] = t0; _stack[sp++] = t1;

    for (let guard = 0; sp > 0 && guard < 8000; guard++) {
      const b = _stack[--sp];
      const a = _stack[--sp];

      const ax = ox + dx * a, az = oz + dz * a, ay = oy + dy * a;
      const bx = ox + dx * b, bz = oz + dz * b, by = oy + dy * b;
      const x0 = ax < bx ? ax : bx, x1 = ax < bx ? bx : ax;
      const z0 = az < bz ? az : bz, z1 = az < bz ? bz : az;
      const yLo = ay < by ? ay : by;

      // Coarsest level whose cells still bracket this footprint in a couple of
      // probes — the pyramid does the work, not the loop.
      const span = Math.max(x1 - x0, z1 - z0) * this.inv;
      let L = span > 2 ? Math.ceil(Math.log2(span * 0.5)) : 0;
      if (L > topLevel) L = topLevel;
      if (L < 0) L = 0;
      if (yLo > this._mipMax(L, x0, x1, z0, z1)) continue;

      if (b - a <= leaf) {
        if (this._refineLeaf(ox, oy, oz, dx, dy, dz, a, b, out)) return true;
        continue;
      }
      const mid = (a + b) * 0.5;
      _stack[sp++] = mid; _stack[sp++] = b;   // far half, examined second
      _stack[sp++] = a; _stack[sp++] = mid;   // near half, examined first
    }
    return false;
  }

  _refineLeaf(ox, oy, oz, dx, dy, dz, a, b, out) {
    const SUB = 6;
    let ta = a;
    if ((oy + dy * a) - this.height(ox + dx * a, oz + dz * a) <= 0) {
      // Already at or under the surface where this segment starts.
      this._fillHit(ox + dx * a, oy + dy * a, oz + dz * a, a, out);
      return true;
    }
    for (let k = 1; k <= SUB; k++) {
      const tb = a + (b - a) * (k / SUB);
      if ((oy + dy * tb) - this.height(ox + dx * tb, oz + dz * tb) <= 0) {
        // Bisect the bracketed root. 40 halvings is far below float precision.
        let lo = ta, hi = tb;
        for (let it = 0; it < 40 && hi - lo > 1e-5; it++) {
          const mid = (lo + hi) * 0.5;
          if ((oy + dy * mid) - this.height(ox + dx * mid, oz + dz * mid) > 0) lo = mid;
          else hi = mid;
        }
        const t = (lo + hi) * 0.5;
        this._fillHit(ox + dx * t, oy + dy * t, oz + dz * t, t, out);
        return true;
      }
      ta = tb;
    }
    return false;
  }

  _fillHit(x, y, z, t, out) {
    // Snap Y onto the field so the reported point is exactly on the surface.
    out.hit = true;
    out.point.set(x, this.height(x, z), z);
    this.normal(x, z, out.normal);
    out.distance = t;
    out.surface = this.surfaceAt(x, z);
    out.object = null;
    return out;
  }

  /** Convenience wrapper for the overwhelmingly common straight-down probe. */
  sampleDown(x, z, out) {
    if (!out) out = {};
    if (!out.point) out.point = new THREE.Vector3();
    if (!out.normal) out.normal = new THREE.Vector3();
    const h = this.height(x, z);
    out.hit = true;
    out.point.set(x, h, z);
    this.normal(x, z, out.normal);
    out.distance = 0;
    out.surface = this.surfaceAt(x, z);
    out.object = null;
    return out;
  }

  // =========================================================================

  /** Nothing here owns a GPU handle; provided for lifecycle symmetry. */
  dispose() {
    this._macro = null;
    this._base = null;
    this._h = null;
    this._cw = this._csw = this._csy = null;
    this._s1 = this._s2 = this._s3 = null;
    this._mip = [];
    if (_smp.owner === this) { _smp.owner = null; _smp.gen = -1; }
  }
}
