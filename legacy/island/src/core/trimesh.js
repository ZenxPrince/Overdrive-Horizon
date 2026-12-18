/**
 * COLLISION QUERY CORE — the thing that decides whether the game feels solid.
 *
 * Two structures live here:
 *
 *   TriGrid      a uniform spatial-hash grid over a triangle soup. Everything
 *                that is *shaped* — terrain chunks, road decks, ramp surfaces,
 *                building shells, the loop-the-loop pipe — is baked into this.
 *   ColliderSet  a flat list of analytic primitives (OBB / sphere / capped
 *                cylinder). Everything that is *simple and moves or vanishes* —
 *                crates, barrels, bollards, containers, guardrail posts — lives
 *                here, because an analytic contact is both cheaper and gives a
 *                far cleaner normal than a triangulated box ever will.
 *
 * The car raycasts four wheels and sweeps its body against these every frame,
 * 60 times a second, so the design constraints are brutal and non-negotiable:
 *
 *   1. NO ALLOCATION IN A QUERY. Triangles are stored in flat typed arrays;
 *      buckets are a CSR-style pair of Int32Arrays (offsets + item list), never
 *      a Map or an array-of-arrays. Every query writes into a caller-supplied
 *      `out`. The only exception is the one-time lazy `build()`.
 *   2. NEVER PRODUCE A CONTACT THAT PUSHES A BODY INTO THE MESH. A single bad
 *      normal is a car welded to a wall, which is the #1 thing this project is
 *      not allowed to do. See `_gatherSphere` for the full sign policy.
 *   3. NEVER TUNNEL. Raycast traversal is exact 3D DDA (Amanatides & Woo), the
 *      per-triangle test is Möller-Trumbore with a barycentric epsilon so that
 *      a ray threading the shared edge of two triangles cannot fall between
 *      them, and triangles are inserted into cells with a padded bbox so a
 *      triangle lying exactly on a cell boundary lands in both neighbours.
 *
 * Coordinate conventions per CONTRACTS.md: Y up, metres, one unit = one metre.
 *
 * A returned `Hit` is `{hit, point, normal, distance, surface, object}`; a
 * returned `Contact` is `{normal, depth, point, surface, object, feature}`.
 * Both are mutated in place and must never be retained by a caller.
 */

import * as THREE from 'three';

// ---------------------------------------------------------------------------
// Tuning constants. These are all *physical* choices, so they are explained.
// ---------------------------------------------------------------------------

/**
 * Triangles whose doubled-area-squared falls under this are slivers: their
 * normal is numerically meaningless, so they would inject garbage contact
 * directions. 1e-12 in these units ≈ an edge under ~1 micrometre. Dropped.
 */
const MIN_TRI_AREA2 = 1e-12;

/**
 * Barycentric slack for the ray test. Two triangles meeting along an edge each
 * own exactly half of that edge in exact arithmetic; in floating point a ray
 * aimed at the seam can fail both tests and slip through a solid surface. A
 * hair of overlap makes the seam double-covered instead of uncovered — we take
 * the nearest hit, so double coverage is free.
 */
const BARY_EPS = 1e-7;

/** Parallel-ray rejection threshold for the Möller-Trumbore determinant. */
const RAY_DET_EPS = 1e-12;

/**
 * Cell-insertion padding, in metres. A triangle lying exactly in the plane
 * x = k·cellSize would otherwise be filed only in the +x cell, and a ray
 * sliding along that plane inside the -x cell would miss it. 0.1 mm of pad
 * costs a handful of extra bucket entries and removes the whole failure class.
 */
const CELL_PAD = 1e-4;

/**
 * A triangle spanning more cells than this (a 400 m terrain skirt quad, say)
 * is filed in an always-tested overflow list instead of being smeared across
 * thousands of buckets. Keeps build time and memory sane; the overflow list is
 * expected to hold a few dozen triangles at most.
 */
const MAX_CELLS_PER_TRI = 1536;

/**
 * Contacts whose normals are within 8° are the same physical contact seen
 * through two triangles of one flat wall. Returning both double-pushes the
 * body and it jitters, so they are merged.
 */
const CONTACT_MERGE_COS = Math.cos((8 * Math.PI) / 180);

/**
 * Two triangles sharing an edge with less than this much fold between them are
 * one surface, and the edge between them is an artefact of tessellation rather
 * than a feature of the world. See `_edgeFlat` — this is the threshold for the
 * internal-edge filter, which is the difference between a car sliding along a
 * wall and a car being flicked off it every time it crosses a quad diagonal.
 *
 * 12° is deliberately tight. A ramp lip or a kerb (20°+) keeps its real edge,
 * so a wheel resting on a ridge still gets the ridge normal, which is the whole
 * reason the closest-point test does the full vertex/edge/face region split.
 */
const FLAT_EDGE_COS = Math.cos((12 * Math.PI) / 180);

/** Quantisation for matching shared edges: 0.1 mm. */
const EDGE_QUANT = 10000;

/** Raw pre-merge contact capacity, and post-merge cap handed to the caller. */
const MAX_RAW_CONTACTS = 256;
const MAX_CONTACTS = 16;

/** Feature codes reported on a Contact — useful for FX (edge scrape vs slap). */
export const FEATURE = { FACE: 0, EDGE: 1, VERTEX: 2 };

/**
 * The classic three-prime spatial hash. Collisions only ever cost a few extra
 * narrow-phase tests: every item overlapping a cell IS in that cell's bucket,
 * so a collision can never cause a *missed* hit.
 */
function spatialHash(ix, iy, iz, mask) {
  const h = (Math.imul(ix, 73856093) ^ Math.imul(iy, 19349663) ^ Math.imul(iz, 83492791));
  return (h >>> 0) & mask;
}

// ---------------------------------------------------------------------------
// Module-scope scratch. Nothing below allocates once warmed up.
// ---------------------------------------------------------------------------

/** Closest-point-on-triangle result: x, y, z, plus the feature code. */
const _cp = new Float64Array(3);
let _cpFeature = FEATURE.FACE;
/**
 * Which edge (0 = v0v1, 1 = v1v2, 2 = v2v0) or which vertex (0/1/2) the closest
 * point landed on. Meaningless when the feature is FACE.
 */
let _cpIndex = 0;

/** Raw contact accumulator, drained and re-merged by every sphere query. */
const _rawNx = new Float64Array(MAX_RAW_CONTACTS);
const _rawNy = new Float64Array(MAX_RAW_CONTACTS);
const _rawNz = new Float64Array(MAX_RAW_CONTACTS);
const _rawPx = new Float64Array(MAX_RAW_CONTACTS);
const _rawPy = new Float64Array(MAX_RAW_CONTACTS);
const _rawPz = new Float64Array(MAX_RAW_CONTACTS);
const _rawDepth = new Float64Array(MAX_RAW_CONTACTS);
const _rawSurface = new Int32Array(MAX_RAW_CONTACTS);
const _rawFeature = new Int32Array(MAX_RAW_CONTACTS);
/** 1 when the body centre sits behind the source plane — a suspect contact. */
const _rawBehind = new Uint8Array(MAX_RAW_CONTACTS);
const _rawObject = new Array(MAX_RAW_CONTACTS).fill(null);
/** Sort permutation and the accepted set, both reused. */
const _rawOrder = new Int32Array(MAX_RAW_CONTACTS);
const _accepted = new Int32Array(MAX_CONTACTS);

/** Local-space scratch for the analytic primitives. */
const _l3 = new Float64Array(3);
const _l3b = new Float64Array(3);
/** 3x3 row-major world axes of a query OBB. */
const _qAxes = new Float64Array(9);

const _identityQuat = new THREE.Quaternion();

/**
 * Live query state. Every hot query stashes its parameters here and calls
 * plain methods/functions instead of closures — a closure per query per frame
 * is exactly the kind of quiet garbage that turns 60 fps into 58.
 */
let _rawCount = 0;
let _qcx = 0, _qcy = 0, _qcz = 0, _qr = 0, _qr2 = 0;
let _qbcx = 0, _qbcy = 0, _qbcz = 0;
let _qbhx = 0, _qbhy = 0, _qbhz = 0;
let _qbEx = 0, _qbEy = 0, _qbEz = 0, _qbBound = 0;
/** Current triangle, relative to the query box centre. */
let _tv0x = 0, _tv0y = 0, _tv0z = 0;
let _tv1x = 0, _tv1y = 0, _tv1z = 0;
let _tv2x = 0, _tv2y = 0, _tv2z = 0;
/** SAT accumulator. */
let _satDepth = 0, _satNx = 0, _satNy = 0, _satNz = 0;
let _satFaceDepth = 0, _satFaceSign = 1;

/** Fallback `out` so a lazy caller can `if (grid.raycast(o, d, 100))`. */
const _defaultHit = {
  hit: false,
  point: new THREE.Vector3(),
  normal: new THREE.Vector3(),
  distance: 0,
  surface: 0,
  object: null,
};

/** Give an `out` object its vectors, once, on first use. */
function prepHit(out) {
  if (!out.point) out.point = new THREE.Vector3();
  if (!out.normal) out.normal = new THREE.Vector3();
  out.hit = false;
  out.distance = Infinity;
  out.surface = 0;
  out.object = null;
  return out;
}

/** Reuse (or create once) `out[i]` as a Contact record. */
function prepContact(out, i) {
  let c = out[i];
  if (!c) {
    c = out[i] = {
      normal: new THREE.Vector3(),
      point: new THREE.Vector3(),
      depth: 0,
      surface: 0,
      object: null,
      feature: FEATURE.FACE,
    };
  } else {
    if (!c.normal) c.normal = new THREE.Vector3();
    if (!c.point) c.point = new THREE.Vector3();
  }
  return c;
}

/** Rotate (x,y,z) by a unit quaternion, writing into `o`. */
function quatRotate(qx, qy, qz, qw, x, y, z, o) {
  // v' = v + 2w(q × v) + 2q × (q × v), expanded.
  const tx = 2 * (qy * z - qz * y);
  const ty = 2 * (qz * x - qx * z);
  const tz = 2 * (qx * y - qy * x);
  o[0] = x + qw * tx + (qy * tz - qz * ty);
  o[1] = y + qw * ty + (qz * tx - qx * tz);
  o[2] = z + qw * tz + (qx * ty - qy * tx);
}

/**
 * Write the three body axes of a quaternion into a row-major 3x3.
 * Rows are the world-space directions of local +X, +Y, +Z.
 */
function axesFromQuat(q, out) {
  const qx = q ? q.x : 0, qy = q ? q.y : 0, qz = q ? q.z : 0;
  const qw = q ? q.w : 1;
  quatRotate(qx, qy, qz, qw, 1, 0, 0, _l3); out[0] = _l3[0]; out[1] = _l3[1]; out[2] = _l3[2];
  quatRotate(qx, qy, qz, qw, 0, 1, 0, _l3); out[3] = _l3[0]; out[4] = _l3[1]; out[5] = _l3[2];
  quatRotate(qx, qy, qz, qw, 0, 0, 1, _l3); out[6] = _l3[0]; out[7] = _l3[1]; out[8] = _l3[2];
  return out;
}

/**
 * Closest point on triangle (a, a+e1, a+e2) to p — the complete Ericson
 * region test from Real-Time Collision Detection §5.1.5. The point matters far
 * less than the *feature*: a sphere resting on a ridge must be pushed along the
 * edge-to-centre direction, not along either adjacent face normal, or it will
 * be shoved sideways off the ridge every frame.
 *
 * Writes the point into `_cp` and the feature code into `_cpFeature`.
 */
function closestPointOnTriangle(
  ax, ay, az, e1x, e1y, e1z, e2x, e2y, e2z, px, py, pz
) {
  const apx = px - ax, apy = py - ay, apz = pz - az;
  const d1 = e1x * apx + e1y * apy + e1z * apz;
  const d2 = e2x * apx + e2y * apy + e2z * apz;
  if (d1 <= 0 && d2 <= 0) {
    _cp[0] = ax; _cp[1] = ay; _cp[2] = az;
    _cpFeature = FEATURE.VERTEX; _cpIndex = 0;
    return;
  }

  // b = a + e1
  const bx = ax + e1x, by = ay + e1y, bz = az + e1z;
  const bpx = px - bx, bpy = py - by, bpz = pz - bz;
  const d3 = e1x * bpx + e1y * bpy + e1z * bpz;
  const d4 = e2x * bpx + e2y * bpy + e2z * bpz;
  if (d3 >= 0 && d4 <= d3) {
    _cp[0] = bx; _cp[1] = by; _cp[2] = bz;
    _cpFeature = FEATURE.VERTEX; _cpIndex = 1;
    return;
  }

  const vc = d1 * d4 - d3 * d2;
  if (vc <= 0 && d1 >= 0 && d3 <= 0) {
    const v = d1 / (d1 - d3);
    _cp[0] = ax + e1x * v; _cp[1] = ay + e1y * v; _cp[2] = az + e1z * v;
    _cpFeature = FEATURE.EDGE; _cpIndex = 0;      // edge v0→v1
    return;
  }

  // c = a + e2
  const cx = ax + e2x, cy = ay + e2y, cz = az + e2z;
  const cpx = px - cx, cpy = py - cy, cpz = pz - cz;
  const d5 = e1x * cpx + e1y * cpy + e1z * cpz;
  const d6 = e2x * cpx + e2y * cpy + e2z * cpz;
  if (d6 >= 0 && d5 <= d6) {
    _cp[0] = cx; _cp[1] = cy; _cp[2] = cz;
    _cpFeature = FEATURE.VERTEX; _cpIndex = 2;
    return;
  }

  const vb = d5 * d2 - d1 * d6;
  if (vb <= 0 && d2 >= 0 && d6 <= 0) {
    const w = d2 / (d2 - d6);
    _cp[0] = ax + e2x * w; _cp[1] = ay + e2y * w; _cp[2] = az + e2z * w;
    _cpFeature = FEATURE.EDGE; _cpIndex = 2;      // edge v2→v0
    return;
  }

  const va = d3 * d6 - d5 * d4;
  if (va <= 0 && d4 - d3 >= 0 && d5 - d6 >= 0) {
    const w = (d4 - d3) / (d4 - d3 + (d5 - d6));
    _cp[0] = bx + (cx - bx) * w;
    _cp[1] = by + (cy - by) * w;
    _cp[2] = bz + (cz - bz) * w;
    _cpFeature = FEATURE.EDGE; _cpIndex = 1;      // edge v1→v2
    return;
  }

  const denom = 1 / (va + vb + vc);
  const v = vb * denom, w = vc * denom;
  _cp[0] = ax + e1x * v + e2x * w;
  _cp[1] = ay + e1y * v + e2y * w;
  _cp[2] = az + e1z * v + e2z * w;
  _cpFeature = FEATURE.FACE;
}

/**
 * Merge, filter and emit the raw contacts gathered in the `_raw*` scratch.
 *
 * The sign policy, which is the entire correctness story of this file:
 *
 *  - A contact is "behind" when the body centre is on the inner side of the
 *    source plane. Those are the dangerous ones: they arise from back faces of
 *    a thin wall, or from having already penetrated. They are kept only when
 *    nothing trustworthy contradicts them, because they are also the only way
 *    a body that HAS penetrated ever gets out.
 *  - Trustworthy (front-side) contacts are considered first and win any
 *    8°-cone merge, so a wall's back face can never override its front face.
 *  - A behind-contact whose normal opposes an accepted front-contact is
 *    dropped outright: that is exactly the thin-wall case, where obeying it
 *    would fling the body through the wall.
 *  - When *every* contact is behind (the body is inside a closed shell) only
 *    the shallowest is kept, so recovery pushes out the nearest wall rather
 *    than across the whole interior.
 *
 * @returns number of contacts written to `out`.
 */
function emitContacts(rawCount, radius, out) {
  if (rawCount === 0) return 0;

  // Order: front-side first, then by depth descending. Deepest-first makes the
  // greedy cone merge keep the deepest member of each cluster; front-first
  // makes a front contact the cluster representative whenever one exists.
  for (let i = 0; i < rawCount; i++) _rawOrder[i] = i;
  for (let i = 1; i < rawCount; i++) {
    const key = _rawOrder[i];
    const kb = _rawBehind[key], kd = _rawDepth[key];
    let j = i - 1;
    while (j >= 0) {
      const o = _rawOrder[j];
      const ob = _rawBehind[o], od = _rawDepth[o];
      if (ob > kb || (ob === kb && od < kd)) { _rawOrder[j + 1] = o; j--; }
      else break;
    }
    _rawOrder[j + 1] = key;
  }

  let n = 0;
  let frontCount = 0;
  for (let k = 0; k < rawCount && n < MAX_CONTACTS; k++) {
    const i = _rawOrder[k];
    const nx = _rawNx[i], ny = _rawNy[i], nz = _rawNz[i];
    let merged = false;
    for (let m = 0; m < n; m++) {
      const a = _accepted[m];
      const d = nx * _rawNx[a] + ny * _rawNy[a] + nz * _rawNz[a];
      if (d >= CONTACT_MERGE_COS) { merged = true; break; }
    }
    if (merged) continue;
    if (_rawBehind[i] && frontCount > 0) {
      // Suspect contact: only keep it if it does not fight a trusted one.
      let opposed = false;
      for (let m = 0; m < n; m++) {
        const a = _accepted[m];
        if (_rawBehind[a]) continue;
        if (nx * _rawNx[a] + ny * _rawNy[a] + nz * _rawNz[a] < -0.1) { opposed = true; break; }
      }
      if (opposed) continue;
    }
    if (!_rawBehind[i]) frontCount++;
    _accepted[n++] = i;
  }

  // Fully interior: keep the single shallowest escape route.
  if (frontCount === 0 && n > 1) {
    let bestSlot = 0;
    for (let m = 1; m < n; m++) {
      if (_rawDepth[_accepted[m]] < _rawDepth[_accepted[bestSlot]]) bestSlot = m;
    }
    _accepted[0] = _accepted[bestSlot];
    n = 1;
  }

  // A recovery push longer than two radii is never useful and is usually a
  // sign of a badly authored shell; clamp so a glitch cannot launch a car.
  const maxDepth = radius * 2;
  for (let m = 0; m < n; m++) {
    const i = _accepted[m];
    const c = prepContact(out, m);
    c.normal.set(_rawNx[i], _rawNy[i], _rawNz[i]);
    c.point.set(_rawPx[i], _rawPy[i], _rawPz[i]);
    c.depth = _rawDepth[i] > maxDepth ? maxDepth : _rawDepth[i];
    c.surface = _rawSurface[i];
    c.object = _rawObject[i];
    c.feature = _rawFeature[i];
  }
  for (let m = n; m < out.length; m++) {
    if (out[m]) out[m].depth = 0;
  }
  return n;
}

/**
 * One SAT axis test for a box (centre projection `bc`, projected radius `br`)
 * against an interval [`tmn`, `tmx`].
 * @returns overlap depth, or -1 when separated. Sign of the push direction is
 *          written to `_satSign` (+1 push box along +axis).
 */
let _satSign = 1;
function satOverlap(bc, br, tmn, tmx) {
  const hi = bc + br, lo = bc - br;
  if (tmx < lo || tmn > hi) return -1;
  const pushPlus = tmx - lo;   // move box +axis until its lo clears tmx
  const pushMinus = hi - tmn;  // move box -axis until its hi clears tmn
  if (pushMinus < pushPlus) { _satSign = -1; return pushMinus; }
  _satSign = 1;
  return pushPlus;
}

/**
 * One SAT axis of the OBB-vs-triangle test. Reads the query box from the
 * `_qb*` module state and the triangle from the `_tv*` state, accumulating the
 * minimum-translation axis into `_sat*`.
 * @returns false when this axis separates the two shapes (early out).
 */
function satTriAxis(lx, ly, lz, isFace) {
  const len2 = lx * lx + ly * ly + lz * lz;
  if (len2 < 1e-12) return true;   // degenerate cross product — nothing to test
  const il = 1 / Math.sqrt(len2);
  const nx = lx * il, ny = ly * il, nz = lz * il;
  const r = Math.abs(nx * _qAxes[0] + ny * _qAxes[1] + nz * _qAxes[2]) * _qbhx
    + Math.abs(nx * _qAxes[3] + ny * _qAxes[4] + nz * _qAxes[5]) * _qbhy
    + Math.abs(nx * _qAxes[6] + ny * _qAxes[7] + nz * _qAxes[8]) * _qbhz;
  const p0 = _tv0x * nx + _tv0y * ny + _tv0z * nz;
  const p1 = _tv1x * nx + _tv1y * ny + _tv1z * nz;
  const p2 = _tv2x * nx + _tv2y * ny + _tv2z * nz;
  const tmn = p0 < p1 ? (p0 < p2 ? p0 : p2) : (p1 < p2 ? p1 : p2);
  const tmx = p0 > p1 ? (p0 > p2 ? p0 : p2) : (p1 > p2 ? p1 : p2);
  const d = satOverlap(0, r, tmn, tmx);
  if (d < 0) return false;
  if (isFace) { _satFaceDepth = d; _satFaceSign = _satSign; }
  if (d < _satDepth) {
    _satDepth = d;
    _satNx = nx * _satSign; _satNy = ny * _satSign; _satNz = nz * _satSign;
  }
  return true;
}

/**
 * One SAT axis of the OBB-vs-OBB test. `A` is the query box (half extents
 * ah*), `B` the collider (half extents bh*), `d` the centre offset B - A.
 * @returns false when this axis separates them.
 */
function satObbAxis(lx, ly, lz, A, ahx, ahy, ahz, B, bhx, bhy, bhz, dx, dy, dz) {
  const len2 = lx * lx + ly * ly + lz * lz;
  // Near-parallel edge pairs give a degenerate cross product; those
  // configurations are already covered by the six face axes.
  if (len2 < 1e-10) return true;
  const il = 1 / Math.sqrt(len2);
  const nx = lx * il, ny = ly * il, nz = lz * il;
  const ra = Math.abs(nx * A[0] + ny * A[1] + nz * A[2]) * ahx
    + Math.abs(nx * A[3] + ny * A[4] + nz * A[5]) * ahy
    + Math.abs(nx * A[6] + ny * A[7] + nz * A[8]) * ahz;
  const rb = Math.abs(nx * B[0] + ny * B[1] + nz * B[2]) * bhx
    + Math.abs(nx * B[3] + ny * B[4] + nz * B[5]) * bhy
    + Math.abs(nx * B[6] + ny * B[7] + nz * B[8]) * bhz;
  const c = dx * nx + dy * ny + dz * nz;
  const overlap = ra + rb - Math.abs(c);
  if (overlap <= 0) return false;
  if (overlap < _satDepth) {
    _satDepth = overlap;
    // Push A away from B: against the centre-to-centre direction.
    const s = c >= 0 ? -1 : 1;
    _satNx = nx * s; _satNy = ny * s; _satNz = nz * s;
  }
  return true;
}

// ===========================================================================
// TriGrid
// ===========================================================================

/**
 * Per-triangle record layout inside `_tri` (Float32Array, stride 18):
 *   0..2   v0
 *   3..5   e1 = v1 - v0
 *   6..8   e2 = v2 - v0
 *   9..11  unit face normal (CCW winding ⇒ outward)
 *   12..14 bbox min
 *   15..17 bbox max
 * Float32 storage costs 0.06 mm of precision at 1 km from the origin, which is
 * three orders of magnitude below anything a car can feel, and halves the
 * cache footprint of the hot loops.
 */
const STRIDE = 18;

export class TriGrid {
  /**
   * @param {number} cellSize metres per grid cell. 8 m is tuned for road and
   *   building scale: a 12 m road spans two cells, a car sweep touches ≤ 8.
   */
  constructor(cellSize = 8) {
    this.cellSize = cellSize;
    this._inv = 1 / cellSize;

    this._cap = 0;
    this._count = 0;          // slots used, including dead ones
    this._live = 0;           // live triangles
    this._tri = new Float32Array(0);
    this._surface = new Int32Array(0);
    this._group = new Int32Array(0);
    this._alive = new Uint8Array(0);
    /**
     * Three bits per triangle: bit e is set when edge e (0 = v0v1, 1 = v1v2,
     * 2 = v2v0) is shared with a neighbour that is within FLAT_EDGE_COS of
     * coplanar. Rebuilt by build(). See `_sphereTri` for what it buys.
     */
    this._edgeFlat = new Uint8Array(0);

    // Group metadata, parallel arrays indexed by groupId.
    this._groupStart = [];
    this._groupCount = [];
    this._groupObject = [];
    this._groupLive = [];
    this._groupGen = [];      // bumped on removal so a stale id cannot revive
    this._deadTris = 0;

    // CSR buckets, built by build().
    this._bucketStart = new Int32Array(1);
    this._bucketItems = new Int32Array(0);
    this._cursor = new Int32Array(1);
    this._nBuckets = 0;
    this._mask = 0;

    /** Triangles too large to file sanely; always tested. */
    this._big = new Int32Array(0);
    this._bigCount = 0;

    /** Per-triangle visit stamps so a large triangle is tested once per query. */
    this._stamp = new Int32Array(0);
    this._stampTick = 0;

    this._minx = Infinity; this._miny = Infinity; this._minz = Infinity;
    this._maxx = -Infinity; this._maxy = -Infinity; this._maxz = -Infinity;

    this._dirty = true;

    /**
     * Bumped on every structural change. A powerplay dropping a bridge changes
     * the drivable world, and the AI's cached route samples have to be thrown
     * away; polling one integer is far cheaper than subscribing every consumer
     * to an event they would then have to de-duplicate.
     */
    this._version = 0;

    /**
     * Default backface behaviour for raycast(). FALSE (double-sided) because
     * the car must be able to stand on the inside of the loop-the-loop pipe
     * and on the underside of a bridge deck. Pass `cull = true` per-call for
     * things like a camera occlusion probe that only cares about front faces.
     */
    this.backfaceCull = false;
  }

  get triangleCount() { return this._live; }
  get groupCount() { return this._groupStart.length; }

  /** Monotonic counter, bumped whenever the triangle set changes. */
  get version() { return this._version; }

  /**
   * How many times `groupId` has been retired. Group ids are handed out
   * monotonically and never recycled, so a stale id can never address a
   * different group — this is only here so a holder can tell "my group is
   * gone" from "my group was never valid".
   */
  groupGeneration(groupId) {
    return (groupId >= 0 && groupId < this._groupGen.length) ? this._groupGen[groupId] : -1;
  }

  /** World bounds of everything currently baked in. Read-only, allocates. */
  get bounds() {
    return {
      minX: this._minx, minY: this._miny, minZ: this._minz,
      maxX: this._maxx, maxY: this._maxy, maxZ: this._maxz,
    };
  }

  // -- authoring ------------------------------------------------------------

  _ensure(extra) {
    const need = this._count + extra;
    if (need <= this._cap) return;
    let cap = this._cap || 1024;
    while (cap < need) cap *= 2;
    const tri = new Float32Array(cap * STRIDE);
    tri.set(this._tri.subarray(0, this._count * STRIDE));
    this._tri = tri;
    const surf = new Int32Array(cap);
    surf.set(this._surface.subarray(0, this._count));
    this._surface = surf;
    const grp = new Int32Array(cap);
    grp.set(this._group.subarray(0, this._count));
    this._group = grp;
    const alive = new Uint8Array(cap);
    alive.set(this._alive.subarray(0, this._count));
    this._alive = alive;
    // Adjacency is derived, not authored: build() recomputes it wholesale, so
    // the old contents are not worth carrying across the growth.
    this._edgeFlat = new Uint8Array(cap);
    this._cap = cap;
  }

  /**
   * @returns true when the triangle was kept (false ⇒ degenerate sliver).
   */
  _push(ax, ay, az, bx, by, bz, cx, cy, cz, surface, groupId) {
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    const len2 = nx * nx + ny * ny + nz * nz;
    if (len2 < MIN_TRI_AREA2) return false;
    const inv = 1 / Math.sqrt(len2);

    const i = this._count;
    const o = i * STRIDE;
    const t = this._tri;
    t[o] = ax; t[o + 1] = ay; t[o + 2] = az;
    t[o + 3] = e1x; t[o + 4] = e1y; t[o + 5] = e1z;
    t[o + 6] = e2x; t[o + 7] = e2y; t[o + 8] = e2z;
    t[o + 9] = nx * inv; t[o + 10] = ny * inv; t[o + 11] = nz * inv;
    t[o + 12] = Math.min(ax, bx, cx); t[o + 13] = Math.min(ay, by, cy); t[o + 14] = Math.min(az, bz, cz);
    t[o + 15] = Math.max(ax, bx, cx); t[o + 16] = Math.max(ay, by, cy); t[o + 17] = Math.max(az, bz, cz);
    this._surface[i] = surface;
    this._group[i] = groupId;
    this._alive[i] = 1;
    this._count++;
    this._live++;
    return true;
  }

  _openGroup(object) {
    const id = this._groupStart.length;
    this._groupStart.push(this._count);
    this._groupCount.push(0);
    this._groupObject.push(object || null);
    this._groupLive.push(1);
    this._groupGen.push(0);
    return id;
  }

  _closeGroup(id) {
    this._groupCount[id] = this._count - this._groupStart[id];
    this._dirty = true;
    this._version++;
    return id;
  }

  /**
   * Bake a BufferGeometry, optionally transformed. Handles indexed and
   * non-indexed geometry, and any of the interleaved/normal attribute layouts
   * three.js hands out.
   *
   * @param {THREE.BufferGeometry} geometry
   * @param {THREE.Matrix4|null} matrix  world transform, or null for identity
   * @param {number} surface  SURFACE.* enum
   * @param {*} [object]      owner handed back on every hit from this group
   * @returns {number} groupId
   */
  addGeometry(geometry, matrix, surface = 0, object = null) {
    const pos = geometry.getAttribute('position');
    if (!pos) return this._closeGroup(this._openGroup(object));
    const index = geometry.getIndex();
    const triCount = index ? (index.count / 3) | 0 : (pos.count / 3) | 0;

    const id = this._openGroup(object);
    this._ensure(triCount);

    // Pull the 12 matrix numbers out once — Matrix4.elements is column-major.
    let m0 = 1, m4 = 0, m8 = 0, m12 = 0;
    let m1 = 0, m5 = 1, m9 = 0, m13 = 0;
    let m2 = 0, m6 = 0, m10 = 1, m14 = 0;
    if (matrix) {
      const e = matrix.elements;
      m0 = e[0]; m4 = e[4]; m8 = e[8]; m12 = e[12];
      m1 = e[1]; m5 = e[5]; m9 = e[9]; m13 = e[13];
      m2 = e[2]; m6 = e[6]; m10 = e[10]; m14 = e[14];
    }

    for (let t = 0; t < triCount; t++) {
      const i0 = index ? index.getX(t * 3) : t * 3;
      const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
      const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
      const x0 = pos.getX(i0), y0 = pos.getY(i0), z0 = pos.getZ(i0);
      const x1 = pos.getX(i1), y1 = pos.getY(i1), z1 = pos.getZ(i1);
      const x2 = pos.getX(i2), y2 = pos.getY(i2), z2 = pos.getZ(i2);
      this._push(
        m0 * x0 + m4 * y0 + m8 * z0 + m12,
        m1 * x0 + m5 * y0 + m9 * z0 + m13,
        m2 * x0 + m6 * y0 + m10 * z0 + m14,
        m0 * x1 + m4 * y1 + m8 * z1 + m12,
        m1 * x1 + m5 * y1 + m9 * z1 + m13,
        m2 * x1 + m6 * y1 + m10 * z1 + m14,
        m0 * x2 + m4 * y2 + m8 * z2 + m12,
        m1 * x2 + m5 * y2 + m9 * z2 + m13,
        m2 * x2 + m6 * y2 + m10 * z2 + m14,
        surface, id
      );
    }
    return this._closeGroup(id);
  }

  /**
   * Bake a raw triangle list — 9 floats per triangle, already in world space.
   * @param {Float32Array|number[]} positions
   * @returns {number} groupId
   */
  addTriangles(positions, surface = 0, object = null) {
    const triCount = (positions.length / 9) | 0;
    const id = this._openGroup(object);
    this._ensure(triCount);
    for (let t = 0; t < triCount; t++) {
      const o = t * 9;
      this._push(
        positions[o], positions[o + 1], positions[o + 2],
        positions[o + 3], positions[o + 4], positions[o + 5],
        positions[o + 6], positions[o + 7], positions[o + 8],
        surface, id
      );
    }
    return this._closeGroup(id);
  }

  /**
   * Retire a group. Powerplays genuinely delete geometry mid-race (a bridge
   * section drops away, a scaffold collapses) and the collision must change
   * on the same frame, so this takes effect immediately: the triangles are
   * flagged dead and every query skips them. Storage is reclaimed at the next
   * build(), which the first subsequent query triggers automatically.
   */
  removeGroup(groupId) {
    if (groupId < 0 || groupId >= this._groupStart.length) return;
    if (!this._groupLive[groupId]) return;
    const start = this._groupStart[groupId];
    const end = start + this._groupCount[groupId];
    for (let i = start; i < end; i++) {
      if (this._alive[i]) { this._alive[i] = 0; this._live--; this._deadTris++; }
    }
    this._groupLive[groupId] = 0;
    this._groupGen[groupId]++;
    this._groupObject[groupId] = null;
    this._dirty = true;
    this._version++;
  }

  /** True when `groupId` is still present. */
  hasGroup(groupId) {
    return groupId >= 0 && groupId < this._groupLive.length && !!this._groupLive[groupId];
  }

  /** Slide live triangles down over the dead ones, fixing up group starts. */
  _compact() {
    let write = 0;
    const t = this._tri;
    for (let g = 0; g < this._groupStart.length; g++) {
      const start = this._groupStart[g];
      const count = this._groupCount[g];
      if (!this._groupLive[g]) { this._groupCount[g] = 0; this._groupStart[g] = write; continue; }
      if (start !== write) {
        t.copyWithin(write * STRIDE, start * STRIDE, (start + count) * STRIDE);
        this._surface.copyWithin(write, start, start + count);
        this._group.copyWithin(write, start, start + count);
        this._alive.copyWithin(write, start, start + count);
      }
      this._groupStart[g] = write;
      write += count;
    }
    this._count = write;
    this._deadTris = 0;
  }

  /** Cell range of triangle `i` along one axis, padded. */
  _cellLo(v) { return Math.floor((v - CELL_PAD) * this._inv); }
  _cellHi(v) { return Math.floor((v + CELL_PAD) * this._inv); }

  _hash(ix, iy, iz) {
    return spatialHash(ix, iy, iz, this._mask);
  }

  /**
   * Finalise: compact, recompute bounds, and rebuild the CSR buckets. Cheap
   * enough to call after every streaming chunk load; queries call it lazily if
   * an author forgets, so a stale grid can never silently return wrong answers.
   */
  /**
   * Find, for every triangle edge, whether the neighbour across it is close
   * enough to coplanar that the edge is an artefact of tessellation.
   *
   * This is the internal-edge (a.k.a. ghost-collision) filter. Without it, a
   * sphere resting on a flat surface anywhere near the diagonal that splits a
   * quad into two triangles gets, from the far triangle, a perfectly valid
   * *triangle* contact whose normal points along the diagonal — sideways and
   * often downward. Because that contact is deeper than the true face contact
   * it wins the sort, and the car gets flicked. Every soup-based collision
   * system has to solve this; the cheap and correct answer is to know which
   * edges are real.
   *
   * O(triangles) with one Map, at bake time only.
   */
  _buildAdjacency() {
    const n = this._count;
    const t = this._tri;
    if (this._edgeFlat.length < n) this._edgeFlat = new Uint8Array(Math.max(n, 1024));
    this._edgeFlat.fill(0, 0, n);
    if (n === 0) return;

    // hash → packed (triangle * 4 + edge) of the first triangle seen on that
    // edge. Coordinates are re-checked on a hit, so a hash collision can only
    // ever cause a missed pairing, never a wrong one.
    const seen = new Map();
    const q = (v) => Math.round(v * EDGE_QUANT);
    // Endpoints of edge `e` of triangle `i`, quantised, lexicographically
    // ordered so the two triangles that share an edge agree on the key.
    const ends = new Int32Array(6);
    const readEdge = (i, e, out) => {
      const o = i * STRIDE;
      const px = t[o], py = t[o + 1], pz = t[o + 2];
      const ax = e === 0 ? px : e === 1 ? px + t[o + 3] : px + t[o + 6];
      const ay = e === 0 ? py : e === 1 ? py + t[o + 4] : py + t[o + 7];
      const az = e === 0 ? pz : e === 1 ? pz + t[o + 5] : pz + t[o + 8];
      const bx = e === 0 ? px + t[o + 3] : e === 1 ? px + t[o + 6] : px;
      const by = e === 0 ? py + t[o + 4] : e === 1 ? py + t[o + 7] : py;
      const bz = e === 0 ? pz + t[o + 5] : e === 1 ? pz + t[o + 8] : pz;
      const qax = q(ax), qay = q(ay), qaz = q(az);
      const qbx = q(bx), qby = q(by), qbz = q(bz);
      const swap = qax > qbx || (qax === qbx && (qay > qby || (qay === qby && qaz > qbz)));
      out[0] = swap ? qbx : qax; out[1] = swap ? qby : qay; out[2] = swap ? qbz : qaz;
      out[3] = swap ? qax : qbx; out[4] = swap ? qay : qby; out[5] = swap ? qaz : qbz;
    };
    const other = new Int32Array(6);

    for (let i = 0; i < n; i++) {
      if (!this._alive[i]) continue;
      for (let e = 0; e < 3; e++) {
        readEdge(i, e, ends);
        let h = Math.imul(ends[0], 0x9e3779b1) ^ Math.imul(ends[1], 0x85ebca77);
        h = Math.imul(h ^ ends[2], 0xc2b2ae3d) ^ Math.imul(ends[3], 0x27d4eb2f);
        h = Math.imul(h ^ ends[4], 0x165667b1) ^ Math.imul(ends[5], 0x1b873593);
        h = (h ^ (h >>> 15)) >>> 0;

        const prev = seen.get(h);
        if (prev === undefined) { seen.set(h, i * 4 + e); continue; }
        const pi = prev >> 2, pe = prev & 3;
        readEdge(pi, pe, other);
        let same = true;
        for (let k = 0; k < 6; k++) if (other[k] !== ends[k]) { same = false; break; }
        if (!same) continue;                 // hash collision — leave the first

        const oi = i * STRIDE, op = pi * STRIDE;
        const dot = t[oi + 9] * t[op + 9] + t[oi + 10] * t[op + 10] + t[oi + 11] * t[op + 11];
        if (dot > FLAT_EDGE_COS) {
          this._edgeFlat[i] |= 1 << e;
          this._edgeFlat[pi] |= 1 << pe;
        }
        // Consumed: a third triangle on the same edge (a T-junction) starts a
        // fresh pairing rather than silently matching a face it does not touch.
        seen.delete(h);
      }
    }
  }

  build() {
    if (this._deadTris > 0) this._compact();
    this._buildAdjacency();

    const n = this._count;
    const t = this._tri;

    this._minx = Infinity; this._miny = Infinity; this._minz = Infinity;
    this._maxx = -Infinity; this._maxy = -Infinity; this._maxz = -Infinity;
    for (let i = 0; i < n; i++) {
      if (!this._alive[i]) continue;
      const o = i * STRIDE;
      if (t[o + 12] < this._minx) this._minx = t[o + 12];
      if (t[o + 13] < this._miny) this._miny = t[o + 13];
      if (t[o + 14] < this._minz) this._minz = t[o + 14];
      if (t[o + 15] > this._maxx) this._maxx = t[o + 15];
      if (t[o + 16] > this._maxy) this._maxy = t[o + 16];
      if (t[o + 17] > this._maxz) this._maxz = t[o + 17];
    }

    // ~2 buckets per triangle keeps chains at one or two entries.
    let nb = 1024;
    while (nb < n * 2 && nb < (1 << 21)) nb *= 2;
    this._nBuckets = nb;
    this._mask = nb - 1;
    if (this._bucketStart.length !== nb + 1) {
      this._bucketStart = new Int32Array(nb + 1);
      this._cursor = new Int32Array(nb + 1);
    } else {
      this._bucketStart.fill(0);
    }
    if (this._stamp.length < n) this._stamp = new Int32Array(Math.max(n, 1024));
    this._stamp.fill(0);
    this._stampTick = 0;

    // Pass 1: count, and divert oversized triangles to the overflow list.
    let bigCount = 0;
    let total = 0;
    const counts = this._bucketStart;
    for (let i = 0; i < n; i++) {
      if (!this._alive[i]) continue;
      const o = i * STRIDE;
      const x0 = this._cellLo(t[o + 12]), x1 = this._cellHi(t[o + 15]);
      const y0 = this._cellLo(t[o + 13]), y1 = this._cellHi(t[o + 16]);
      const z0 = this._cellLo(t[o + 14]), z1 = this._cellHi(t[o + 17]);
      const span = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
      if (span > MAX_CELLS_PER_TRI) { bigCount++; continue; }
      for (let iz = z0; iz <= z1; iz++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let ix = x0; ix <= x1; ix++) {
            counts[this._hash(ix, iy, iz) + 1]++;
            total++;
          }
        }
      }
    }

    if (this._big.length < bigCount) this._big = new Int32Array(Math.max(bigCount, 16));
    this._bigCount = 0;

    // Prefix sum into start offsets.
    for (let b = 0; b < nb; b++) counts[b + 1] += counts[b];
    if (this._bucketItems.length < total) this._bucketItems = new Int32Array(Math.max(total, 16));
    this._cursor.set(counts);

    // Pass 2: fill.
    for (let i = 0; i < n; i++) {
      if (!this._alive[i]) continue;
      const o = i * STRIDE;
      const x0 = this._cellLo(t[o + 12]), x1 = this._cellHi(t[o + 15]);
      const y0 = this._cellLo(t[o + 13]), y1 = this._cellHi(t[o + 16]);
      const z0 = this._cellLo(t[o + 14]), z1 = this._cellHi(t[o + 17]);
      const span = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
      if (span > MAX_CELLS_PER_TRI) { this._big[this._bigCount++] = i; continue; }
      for (let iz = z0; iz <= z1; iz++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let ix = x0; ix <= x1; ix++) {
            this._bucketItems[this._cursor[this._hash(ix, iy, iz)]++] = i;
          }
        }
      }
    }

    this._dirty = false;
  }

  /** Next query stamp; wraps by clearing so a long session cannot overflow. */
  _nextTick() {
    if (++this._stampTick >= 0x7ffffffe) { this._stamp.fill(0); this._stampTick = 1; }
    return this._stampTick;
  }

  // -- raycast --------------------------------------------------------------

  /**
   * Möller-Trumbore against triangle `i`.
   * @returns t along the (unit) ray, or -1 for a miss. The determinant sign is
   *          left in `_rtBack` (1 ⇒ the ray hit the back face).
   */
  _rayTri(i, ox, oy, oz, dx, dy, dz, tmax, cull) {
    const o = i * STRIDE;
    const t = this._tri;
    const e1x = t[o + 3], e1y = t[o + 4], e1z = t[o + 5];
    const e2x = t[o + 6], e2y = t[o + 7], e2z = t[o + 8];

    const px = dy * e2z - dz * e2y;
    const py = dz * e2x - dx * e2z;
    const pz = dx * e2y - dy * e2x;
    const det = e1x * px + e1y * py + e1z * pz;
    if (cull) {
      if (det < RAY_DET_EPS) return -1;
    } else if (det > -RAY_DET_EPS && det < RAY_DET_EPS) {
      return -1;
    }
    const invDet = 1 / det;

    const tvx = ox - t[o], tvy = oy - t[o + 1], tvz = oz - t[o + 2];
    const u = (tvx * px + tvy * py + tvz * pz) * invDet;
    if (u < -BARY_EPS || u > 1 + BARY_EPS) return -1;

    const qx = tvy * e1z - tvz * e1y;
    const qy = tvz * e1x - tvx * e1z;
    const qz = tvx * e1y - tvy * e1x;
    const v = (dx * qx + dy * qy + dz * qz) * invDet;
    if (v < -BARY_EPS || u + v > 1 + 2 * BARY_EPS) return -1;

    const hit = (e2x * qx + e2y * qy + e2z * qz) * invDet;
    if (hit < 0 || hit > tmax) return -1;
    _rtBack = det < 0 ? 1 : 0;
    return hit;
  }

  /**
   * Nearest surface along a ray.
   *
   * Traversal is exact 3D DDA: we step cell to cell in ray order and stop the
   * instant the best hit found so far is nearer than the exit of the current
   * cell, which is what makes this O(cells crossed) rather than O(triangles).
   *
   * @param {THREE.Vector3} origin
   * @param {THREE.Vector3} dir      need not be normalised
   * @param {number} maxDist
   * @param {object} out             Hit, mutated in place
   * @param {boolean} [cull]         backface culling; defaults to this.backfaceCull
   */
  raycast(origin, dir, maxDist = Infinity, out = _defaultHit, cull = this.backfaceCull) {
    prepHit(out);
    if (this._dirty) this.build();
    if (this._live === 0) return false;

    let dx = dir.x, dy = dir.y, dz = dir.z;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl < 1e-12) return false;
    const idl = 1 / dl;
    dx *= idl; dy *= idl; dz *= idl;
    const ox = origin.x, oy = origin.y, oz = origin.z;
    const far = maxDist > 1e9 ? 1e9 : maxDist;
    if (far <= 0) return false;

    let bestT = far;
    let bestI = -1;
    let bestBack = 0;
    const tick = this._nextTick();

    // Oversized triangles are not in any bucket, so they are always tested.
    for (let k = 0; k < this._bigCount; k++) {
      const i = this._big[k];
      if (!this._alive[i]) continue;
      this._stamp[i] = tick;
      const t = this._rayTri(i, ox, oy, oz, dx, dy, dz, bestT, cull);
      if (t >= 0) { bestT = t; bestI = i; bestBack = _rtBack; }
    }

    // Clip the ray to the grid AABB so traversal starts at real content and
    // terminates without needing an explicit cell-bounds check.
    let t0 = 0, t1 = bestT;
    const pad = this.cellSize * 0.5;
    for (let a = 0; a < 3; a++) {
      const oa = a === 0 ? ox : a === 1 ? oy : oz;
      const da = a === 0 ? dx : a === 1 ? dy : dz;
      const lo = (a === 0 ? this._minx : a === 1 ? this._miny : this._minz) - pad;
      const hi = (a === 0 ? this._maxx : a === 1 ? this._maxy : this._maxz) + pad;
      if (da > -1e-12 && da < 1e-12) {
        if (oa < lo || oa > hi) { t1 = -1; break; }
        continue;
      }
      const inv = 1 / da;
      let na = (lo - oa) * inv;
      let fa = (hi - oa) * inv;
      if (na > fa) { const s = na; na = fa; fa = s; }
      if (na > t0) t0 = na;
      if (fa < t1) t1 = fa;
      if (t0 > t1) break;
    }

    if (t1 >= t0 && t0 <= bestT) {
      const cs = this.cellSize, inv = this._inv;
      // Nudge into the cell so a start exactly on a boundary plane resolves to
      // the cell the ray is actually entering.
      const ts = t0 + 1e-9;
      const px = ox + dx * ts, py = oy + dy * ts, pz = oz + dz * ts;
      let ix = Math.floor(px * inv), iy = Math.floor(py * inv), iz = Math.floor(pz * inv);

      const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
      const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
      const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;

      let tMaxX = Infinity, tDeltaX = Infinity;
      if (stepX !== 0) {
        const b = (ix + (stepX > 0 ? 1 : 0)) * cs;
        tMaxX = ts + (b - px) / dx;
        if (tMaxX < t0) tMaxX = t0;
        tDeltaX = cs / Math.abs(dx);
      }
      let tMaxY = Infinity, tDeltaY = Infinity;
      if (stepY !== 0) {
        const b = (iy + (stepY > 0 ? 1 : 0)) * cs;
        tMaxY = ts + (b - py) / dy;
        if (tMaxY < t0) tMaxY = t0;
        tDeltaY = cs / Math.abs(dy);
      }
      let tMaxZ = Infinity, tDeltaZ = Infinity;
      if (stepZ !== 0) {
        const b = (iz + (stepZ > 0 ? 1 : 0)) * cs;
        tMaxZ = ts + (b - pz) / dz;
        if (tMaxZ < t0) tMaxZ = t0;
        tDeltaZ = cs / Math.abs(dz);
      }

      const items = this._bucketItems;
      const starts = this._bucketStart;
      const stamp = this._stamp;
      let guard = 1 << 22;

      for (;;) {
        const h = this._hash(ix, iy, iz);
        const e = starts[h + 1];
        for (let k = starts[h]; k < e; k++) {
          const i = items[k];
          if (stamp[i] === tick || !this._alive[i]) continue;
          stamp[i] = tick;
          const t = this._rayTri(i, ox, oy, oz, dx, dy, dz, bestT, cull);
          if (t >= 0) { bestT = t; bestI = i; bestBack = _rtBack; }
        }

        const exit = tMaxX < tMaxY ? (tMaxX < tMaxZ ? tMaxX : tMaxZ)
          : (tMaxY < tMaxZ ? tMaxY : tMaxZ);
        // Any hit nearer than this cell's exit lies in a cell we have already
        // visited, so no later cell can improve on it.
        if (bestT <= exit) break;
        if (exit > t1 || exit === Infinity) break;
        if (--guard <= 0) break;

        if (tMaxX <= tMaxY && tMaxX <= tMaxZ) { ix += stepX; tMaxX += tDeltaX; }
        else if (tMaxY <= tMaxZ) { iy += stepY; tMaxY += tDeltaY; }
        else { iz += stepZ; tMaxZ += tDeltaZ; }
      }
    }

    if (bestI < 0) return false;

    const o = bestI * STRIDE;
    const t = this._tri;
    let nx = t[o + 9], ny = t[o + 10], nz = t[o + 11];
    // Double-sided hits report the normal facing the ray, which is what a
    // wheel or a body sweep needs to slide correctly off either side.
    if (bestBack) { nx = -nx; ny = -ny; nz = -nz; }
    out.hit = true;
    out.distance = bestT;
    out.point.set(ox + dx * bestT, oy + dy * bestT, oz + dz * bestT);
    out.normal.set(nx, ny, nz);
    out.surface = this._surface[bestI];
    out.object = this._groupObject[this._group[bestI]] || null;
    return true;
  }

  // -- sphere queries -------------------------------------------------------

  /**
   * True when the closest feature found on triangle `i` (in `_cpFeature` /
   * `_cpIndex`) is purely an artefact of tessellation. A vertex counts only
   * when BOTH of its edges in this triangle are flat: a corner where a real
   * boundary meets a tessellation cut is still a real corner, and a wheel
   * parked on it must be pushed away from the corner, not through the plate.
   */
  _isFlatFeature(i) {
    const mask = this._edgeFlat[i];
    if (_cpFeature === FEATURE.EDGE) return (mask & (1 << _cpIndex)) !== 0;
    // Vertex v shares edges v and (v + 2) % 3.
    const a = 1 << _cpIndex;
    const b = 1 << ((_cpIndex + 2) % 3);
    return (mask & a) !== 0 && (mask & b) !== 0;
  }

  /**
   * Test one triangle against the sphere held in the `_q*` query state,
   * appending at most one raw contact.
   */
  _sphereTri(i) {
    if (_rawCount >= MAX_RAW_CONTACTS) return;
    const t = this._tri;
    const o = i * STRIDE;
    // Cheap bbox reject before the (much heavier) region test.
    if (_qcx + _qr < t[o + 12] || _qcx - _qr > t[o + 15]) return;
    if (_qcy + _qr < t[o + 13] || _qcy - _qr > t[o + 16]) return;
    if (_qcz + _qr < t[o + 14] || _qcz - _qr > t[o + 17]) return;

    const ax = t[o], ay = t[o + 1], az = t[o + 2];
    const fnx = t[o + 9], fny = t[o + 10], fnz = t[o + 11];
    const sd = (_qcx - ax) * fnx + (_qcy - ay) * fny + (_qcz - az) * fnz;
    // Deep behind the plane: this triangle is not the one that owns the
    // contact — some other face of the shell is much closer to the surface.
    // Obeying it would shove the body straight through the mesh.
    if (sd < -_qr) return;

    closestPointOnTriangle(ax, ay, az, t[o + 3], t[o + 4], t[o + 5],
      t[o + 6], t[o + 7], t[o + 8], _qcx, _qcy, _qcz);
    const dx = _qcx - _cp[0], dy = _qcy - _cp[1], dz = _qcz - _cp[2];
    const d2 = dx * dx + dy * dy + dz * dz;
    if (d2 > _qr2) return;

    const raw = _rawCount;
    let nx, ny, nz, depth;
    if (sd < 0) {
      // The centre is on the inner side. Push straight back out along the face
      // normal — the only direction that can recover a real penetration.
      nx = fnx; ny = fny; nz = fnz;
      depth = _qr - sd;
      _rawBehind[raw] = 1;
    } else if (d2 < 1e-12) {
      // Centre exactly on the surface: the closest-point direction is
      // undefined, so fall back to the face normal.
      nx = fnx; ny = fny; nz = fnz;
      depth = _qr;
      _rawBehind[raw] = 0;
    } else if (_cpFeature !== FEATURE.FACE && this._isFlatFeature(i)) {
      // The closest feature is an edge or corner that only exists because this
      // surface was cut into triangles. Report the surface, not the cut: the
      // face normal at the plane distance. Skipping this is the single most
      // common way a triangle-soup collider throws a car off a flat wall.
      nx = fnx; ny = fny; nz = fnz;
      depth = _qr - sd;
      _rawFeature[raw] = FEATURE.FACE;
      _rawBehind[raw] = 0;
      _rawNx[raw] = nx; _rawNy[raw] = ny; _rawNz[raw] = nz;
      _rawPx[raw] = _qcx - nx * sd; _rawPy[raw] = _qcy - ny * sd; _rawPz[raw] = _qcz - nz * sd;
      _rawDepth[raw] = depth;
      _rawSurface[raw] = this._surface[i];
      _rawObject[raw] = this._groupObject[this._group[i]] || null;
      _rawCount = raw + 1;
      return;
    } else {
      // The general case, and the whole reason for the full Ericson region
      // test: on a REAL edge or vertex this is the edge-to-centre direction,
      // NOT the face normal, so a sphere resting on a kerb or a ramp lip stays
      // on it instead of being shoved sideways off it every frame.
      const d = Math.sqrt(d2);
      const id = 1 / d;
      nx = dx * id; ny = dy * id; nz = dz * id;
      depth = _qr - d;
      _rawBehind[raw] = 0;
    }

    _rawNx[raw] = nx; _rawNy[raw] = ny; _rawNz[raw] = nz;
    _rawPx[raw] = _cp[0]; _rawPy[raw] = _cp[1]; _rawPz[raw] = _cp[2];
    _rawDepth[raw] = depth;
    _rawSurface[raw] = this._surface[i];
    _rawObject[raw] = this._groupObject[this._group[i]] || null;
    _rawFeature[raw] = _cpFeature;
    _rawCount = raw + 1;
  }

  /**
   * Accumulate raw contacts for a sphere into the module scratch.
   * @returns raw count
   */
  _gatherSphere(cx, cy, cz, radius) {
    _qcx = cx; _qcy = cy; _qcz = cz;
    _qr = radius; _qr2 = radius * radius;
    _rawCount = 0;

    const inv = this._inv;
    const tick = this._nextTick();
    const stamp = this._stamp;

    for (let k = 0; k < this._bigCount; k++) {
      const i = this._big[k];
      if (!this._alive[i]) continue;
      stamp[i] = tick;
      this._sphereTri(i);
    }

    const x0 = Math.floor((cx - radius - CELL_PAD) * inv);
    const x1 = Math.floor((cx + radius + CELL_PAD) * inv);
    const y0 = Math.floor((cy - radius - CELL_PAD) * inv);
    const y1 = Math.floor((cy + radius + CELL_PAD) * inv);
    const z0 = Math.floor((cz - radius - CELL_PAD) * inv);
    const z1 = Math.floor((cz + radius + CELL_PAD) * inv);
    const items = this._bucketItems;
    const starts = this._bucketStart;
    for (let iz = z0; iz <= z1; iz++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let ix = x0; ix <= x1; ix++) {
          const h = this._hash(ix, iy, iz);
          const e = starts[h + 1];
          for (let k = starts[h]; k < e; k++) {
            const i = items[k];
            if (stamp[i] === tick || !this._alive[i]) continue;
            stamp[i] = tick;
            this._sphereTri(i);
          }
        }
      }
    }
    return _rawCount;
  }

  /**
   * Every distinct contact between a sphere and the soup, merged and sign-
   * checked. See `emitContacts` for the policy that guarantees no contact ever
   * points into the mesh.
   *
   * @param {THREE.Vector3} center
   * @param {number} radius
   * @param {Array} out  array of Contact records, reused in place
   * @returns {number} contacts written
   */
  sphereContacts(center, radius, out) {
    if (this._dirty) this.build();
    if (this._live === 0) return 0;
    const raw = this._gatherSphere(center.x, center.y, center.z, radius);
    return emitContacts(raw, radius, out);
  }

  /**
   * Nearest point on the soup within `radius` of `p` — the primitive the
   * vehicle uses for penetration recovery and for "am I under the terrain?".
   *
   * `out.normal` points from the surface toward `p` (i.e. the escape
   * direction) except when `p` is behind the face, where it is the face normal
   * so that the escape still goes outward.
   */
  closestPoint(p, radius, out = _defaultHit) {
    prepHit(out);
    if (this._dirty) this.build();
    if (this._live === 0) return false;

    const cx = p.x, cy = p.y, cz = p.z;
    const raw = this._gatherSphere(cx, cy, cz, radius);
    if (raw === 0) return false;

    // The contact with the least depth is the nearest surface point.
    let best = 0;
    for (let i = 1; i < raw; i++) if (_rawDepth[i] < _rawDepth[best]) best = i;
    out.hit = true;
    out.point.set(_rawPx[best], _rawPy[best], _rawPz[best]);
    out.normal.set(_rawNx[best], _rawNy[best], _rawNz[best]);
    out.distance = radius - _rawDepth[best];
    if (out.distance < 0) out.distance = 0;
    out.surface = _rawSurface[best];
    out.object = _rawObject[best];
    out.feature = _rawFeature[best];
    return true;
  }

  /**
   * OBB vs triangle soup, via SAT on the 13 candidate axes (3 box faces, the
   * triangle normal, 9 edge cross-products). The vehicle sweeps its body box
   * with this; the ColliderSet has the analytic equivalent.
   *
   * The triangle-normal axis is preferred whenever it is close to the minimum,
   * which is the standard cure for "internal edge" popping: without it a box
   * sliding along a flat floor made of many triangles periodically gets an
   * edge-cross axis as the MTV and is kicked sideways.
   */
  boxContacts(center, halfExtents, quaternion, out) {
    if (this._dirty) this.build();
    if (this._live === 0) return 0;

    axesFromQuat(quaternion || _identityQuat, _qAxes);
    _qbhx = halfExtents.x; _qbhy = halfExtents.y; _qbhz = halfExtents.z;
    _qbcx = center.x; _qbcy = center.y; _qbcz = center.z;
    // World-space AABB of the OBB, for broadphase.
    _qbEx = Math.abs(_qAxes[0]) * _qbhx + Math.abs(_qAxes[3]) * _qbhy + Math.abs(_qAxes[6]) * _qbhz;
    _qbEy = Math.abs(_qAxes[1]) * _qbhx + Math.abs(_qAxes[4]) * _qbhy + Math.abs(_qAxes[7]) * _qbhz;
    _qbEz = Math.abs(_qAxes[2]) * _qbhx + Math.abs(_qAxes[5]) * _qbhy + Math.abs(_qAxes[8]) * _qbhz;
    _qbBound = Math.sqrt(_qbhx * _qbhx + _qbhy * _qbhy + _qbhz * _qbhz);
    _rawCount = 0;

    const tick = this._nextTick();
    const stamp = this._stamp;

    for (let k = 0; k < this._bigCount; k++) {
      const i = this._big[k];
      if (!this._alive[i]) continue;
      stamp[i] = tick;
      this._boxTri(i);
    }
    const inv = this._inv;
    const x0 = Math.floor((_qbcx - _qbEx - CELL_PAD) * inv), x1 = Math.floor((_qbcx + _qbEx + CELL_PAD) * inv);
    const y0 = Math.floor((_qbcy - _qbEy - CELL_PAD) * inv), y1 = Math.floor((_qbcy + _qbEy + CELL_PAD) * inv);
    const z0 = Math.floor((_qbcz - _qbEz - CELL_PAD) * inv), z1 = Math.floor((_qbcz + _qbEz + CELL_PAD) * inv);
    const items = this._bucketItems, starts = this._bucketStart;
    for (let iz = z0; iz <= z1; iz++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let ix = x0; ix <= x1; ix++) {
          const h = this._hash(ix, iy, iz);
          const e = starts[h + 1];
          for (let k = starts[h]; k < e; k++) {
            const i = items[k];
            if (stamp[i] === tick || !this._alive[i]) continue;
            stamp[i] = tick;
            this._boxTri(i);
          }
        }
      }
    }
    // Depth clamp reference: the box's own bounding radius.
    return emitContacts(_rawCount, _qbBound, out);
  }

  /** OBB (in the `_qb*` query state) versus one triangle. */
  _boxTri(i) {
    if (_rawCount >= MAX_RAW_CONTACTS) return;
    const t = this._tri;
    const o = i * STRIDE;
    if (_qbcx + _qbEx < t[o + 12] || _qbcx - _qbEx > t[o + 15]) return;
    if (_qbcy + _qbEy < t[o + 13] || _qbcy - _qbEy > t[o + 16]) return;
    if (_qbcz + _qbEz < t[o + 14] || _qbcz - _qbEz > t[o + 17]) return;

    const e1x = t[o + 3], e1y = t[o + 4], e1z = t[o + 5];
    const e2x = t[o + 6], e2y = t[o + 7], e2z = t[o + 8];
    const fnx = t[o + 9], fny = t[o + 10], fnz = t[o + 11];

    // Triangle vertices relative to the box centre.
    _tv0x = t[o] - _qbcx; _tv0y = t[o + 1] - _qbcy; _tv0z = t[o + 2] - _qbcz;
    _tv1x = _tv0x + e1x; _tv1y = _tv0y + e1y; _tv1z = _tv0z + e1z;
    _tv2x = _tv0x + e2x; _tv2y = _tv0y + e2y; _tv2z = _tv0z + e2z;

    // Signed distance of the box centre from the triangle plane.
    const sd = -(_tv0x * fnx + _tv0y * fny + _tv0z * fnz);
    if (sd < -_qbBound) return;

    _satDepth = Infinity;
    _satFaceDepth = Infinity;
    _satFaceSign = 1;
    if (!satTriAxis(fnx, fny, fnz, true)) return;
    if (!satTriAxis(_qAxes[0], _qAxes[1], _qAxes[2], false)) return;
    if (!satTriAxis(_qAxes[3], _qAxes[4], _qAxes[5], false)) return;
    if (!satTriAxis(_qAxes[6], _qAxes[7], _qAxes[8], false)) return;
    const e3x = e2x - e1x, e3y = e2y - e1y, e3z = e2z - e1z;
    for (let a = 0; a < 3; a++) {
      const axx = _qAxes[a * 3], axy = _qAxes[a * 3 + 1], axz = _qAxes[a * 3 + 2];
      if (!satTriAxis(axy * e1z - axz * e1y, axz * e1x - axx * e1z, axx * e1y - axy * e1x, false)) return;
      if (!satTriAxis(axy * e2z - axz * e2y, axz * e2x - axx * e2z, axx * e2y - axy * e2x, false)) return;
      if (!satTriAxis(axy * e3z - axz * e3y, axz * e3x - axx * e3z, axx * e3y - axy * e3x, false)) return;
    }
    if (_satDepth === Infinity) return;

    let bnx = _satNx, bny = _satNy, bnz = _satNz, depth = _satDepth;
    // Prefer the triangle normal when it is nearly as shallow, and force it
    // whenever the MTV would push into the mesh. Without this a box sliding
    // over a flat floor built from many triangles periodically picks an
    // edge-cross axis and gets kicked sideways — the classic internal-edge bug.
    const intoMesh = sd > 0 && (bnx * fnx + bny * fny + bnz * fnz) < 0;
    if (_satFaceDepth <= depth * 1.25 || intoMesh) {
      depth = _satFaceDepth;
      const s = sd > 0 ? 1 : _satFaceSign;
      bnx = fnx * s; bny = fny * s; bnz = fnz * s;
    }

    const raw = _rawCount;
    _rawNx[raw] = bnx; _rawNy[raw] = bny; _rawNz[raw] = bnz;
    _rawPx[raw] = _qbcx - bnx * (depth * 0.5);
    _rawPy[raw] = _qbcy - bny * (depth * 0.5);
    _rawPz[raw] = _qbcz - bnz * (depth * 0.5);
    _rawDepth[raw] = depth;
    _rawSurface[raw] = this._surface[i];
    _rawObject[raw] = this._groupObject[this._group[i]] || null;
    _rawFeature[raw] = FEATURE.FACE;
    _rawBehind[raw] = sd < 0 ? 1 : 0;
    _rawCount = raw + 1;
  }

  // -- debug ----------------------------------------------------------------

  /**
   * DEV ONLY (allocates): the set of occupied cells, for drawing the grid.
   * @returns {Array<{ix:number, iy:number, iz:number}>}
   */
  debugOccupiedCells(limit = 20000) {
    if (this._dirty) this.build();
    const seen = new Set();
    const cells = [];
    const t = this._tri;
    for (let i = 0; i < this._count && cells.length < limit; i++) {
      if (!this._alive[i]) continue;
      const o = i * STRIDE;
      const x0 = this._cellLo(t[o + 12]), x1 = this._cellHi(t[o + 15]);
      const y0 = this._cellLo(t[o + 13]), y1 = this._cellHi(t[o + 16]);
      const z0 = this._cellLo(t[o + 14]), z1 = this._cellHi(t[o + 17]);
      for (let iz = z0; iz <= z1; iz++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let ix = x0; ix <= x1; ix++) {
            const key = `${ix},${iy},${iz}`;
            if (seen.has(key)) continue;
            seen.add(key);
            cells.push({ ix, iy, iz });
            if (cells.length >= limit) return cells;
          }
        }
      }
    }
    return cells;
  }

  /** DEV ONLY: read triangle `i` into three Vector3s. */
  debugTriangle(i, a, b, c) {
    const o = i * STRIDE;
    const t = this._tri;
    a.set(t[o], t[o + 1], t[o + 2]);
    b.set(t[o] + t[o + 3], t[o + 1] + t[o + 4], t[o + 2] + t[o + 5]);
    c.set(t[o] + t[o + 6], t[o + 1] + t[o + 7], t[o + 2] + t[o + 8]);
    return this._alive[i] === 1;
  }

  /** Drop every triangle and group but keep the allocated capacity. */
  clear() {
    this._count = 0;
    this._live = 0;
    this._deadTris = 0;
    this._groupStart.length = 0;
    this._groupCount.length = 0;
    this._groupObject.length = 0;
    this._groupLive.length = 0;
    this._groupGen.length = 0;
    this._bigCount = 0;
    this._dirty = true;
  }

  /** No GPU handles here, but the typed arrays are large — let them go. */
  dispose() {
    this.clear();
    this._tri = new Float32Array(0);
    this._surface = new Int32Array(0);
    this._group = new Int32Array(0);
    this._alive = new Uint8Array(0);
    this._edgeFlat = new Uint8Array(0);
    this._bucketItems = new Int32Array(0);
    this._bucketStart = new Int32Array(1);
    this._cursor = new Int32Array(1);
    this._stamp = new Int32Array(0);
    this._big = new Int32Array(0);
    this._cap = 0;
  }
}

/** Backface flag written by `_rayTri`; module scope so the method allocates nothing. */
let _rtBack = 0;

// ===========================================================================
// ColliderSet
// ===========================================================================

const KIND_FREE = -1;
const KIND_BOX = 0;
const KIND_SPHERE = 1;
const KIND_CYLINDER = 2;

/**
 * Cell size for the ColliderSet broadphase, in metres. Props are 0.3–3 m and
 * guardrail/container boxes 2–6 m, so 6 m keeps most primitives inside one or
 * two cells while a car-sized query still only visits a handful.
 */
const COLLIDER_CELL = 6;

/**
 * Below this many primitives a linear scan with a bounding-sphere reject beats
 * hashing cells, so the grid stays switched off and costs nothing.
 */
const COLLIDER_GRID_MIN = 24;

/**
 * Newly added or just-moved primitives sit in a "loose" list that every query
 * tests unconditionally, which keeps add/move O(1). Once the list grows past
 * this the grid is rebuilt — the crossover where re-bucketing everything is
 * cheaper than testing the strays.
 */
const COLLIDER_LOOSE_MAX = 96;

/** A primitive spanning more cells than this is always tested instead. */
const COLLIDER_MAX_CELLS = 512;

/**
 * Analytic primitives. Prefer this over TriGrid for anything box-, ball- or
 * barrel-shaped: the contact normal is exact rather than being whichever of
 * twelve triangles happened to win, it costs no bucket memory, and it can be
 * disabled or removed in O(1) when a prop is smashed.
 *
 * Broadphase: a uniform spatial hash with exactly the same CSR layout as
 * TriGrid, plus a loose list of strays. The naive linear scan this replaced was
 * fine at a few hundred primitives, but the shipping island carries ~1500 prop
 * colliders and up to 220 debris chunks each doing a sphere query per physics
 * sub-step — that is 300k+ bounding-sphere rejects per frame, which is exactly
 * the sort of quiet tax that eats a sixth of the budget for nothing.
 *
 * The grid is a pure accelerator: it is rebuilt lazily, a stale bucket entry
 * simply costs one redundant narrow-phase test, and a removed primitive is
 * skipped by its `kind`. No query result depends on whether it is up to date.
 */
export class ColliderSet {
  constructor(cellSize = COLLIDER_CELL) {
    this._items = [];
    this._byId = new Map();
    this._free = [];
    this._nextId = 1;
    this._count = 0;

    this._cell = cellSize;
    this._invCell = 1 / cellSize;
    /** CSR buckets over slot indices. */
    this._gStart = new Int32Array(1);
    this._gItems = new Int32Array(0);
    this._gCursor = new Int32Array(1);
    this._gMask = 0;
    this._gridOn = false;
    this._gridDirty = true;
    /** World AABB of everything filed in the grid, for ray clipping. */
    this._gMinX = Infinity; this._gMinY = Infinity; this._gMinZ = Infinity;
    this._gMaxX = -Infinity; this._gMaxY = -Infinity; this._gMaxZ = -Infinity;
    /** Slots not currently filed in a bucket (new, moved, or oversized). */
    this._loose = new Int32Array(COLLIDER_LOOSE_MAX * 2);
    this._looseCount = 0;
    /** Per-slot visit stamps, so a primitive spanning cells is tested once. */
    this._stamp = new Int32Array(0);
    this._tick = 0;
    /** Candidate slots for the current query. */
    this._cand = new Int32Array(256);
    this._candCount = 0;
    this._deadInGrid = 0;

    /**
     * Escape hatch: force the plain linear scan. Only two callers should ever
     * want this — the unit tests, which prove the grid returns bit-identical
     * answers to the reference path, and a debug build chasing a broadphase
     * bug. Flip it and call build() to take effect.
     */
    this.useGrid = true;
  }

  get count() { return this._count; }

  /** True when the broadphase grid is active (diagnostics / tests). */
  get gridActive() { return this._gridOn && !this._gridDirty; }

  _alloc() {
    if (this._free.length) {
      const idx = this._free.pop();
      const rec = this._items[idx];
      // Wipe the shape fields so a recycled slot cannot inherit dimensions
      // from a primitive of a different kind.
      rec.hx = rec.hy = rec.hz = 0;
      rec.radius = 0; rec.halfHeight = 0;
      return { idx, rec };
    }
    const rec = {
      kind: KIND_FREE, id: 0, enabled: true, surface: 0, object: null,
      cx: 0, cy: 0, cz: 0,
      hx: 0, hy: 0, hz: 0,
      radius: 0, halfHeight: 0,
      // Row-major body axes: rows are world directions of local +X, +Y, +Z.
      ax: new Float64Array(9),
      bound: 0,
      loose: false,
    };
    this._items.push(rec);
    return { idx: this._items.length - 1, rec };
  }

  _finish(idx, rec) {
    const id = this._nextId++;
    rec.id = id;
    rec.enabled = true;
    this._byId.set(id, idx);
    this._count++;
    this._touch(idx, rec);
    return id;
  }

  /**
   * Mark a slot as not-yet-filed. Cheap: it joins the loose list, and only when
   * that list gets long enough to be worth more than a rebuild do we re-bucket.
   */
  _touch(idx, rec) {
    if (rec.loose) return;
    this._pushLoose(idx, rec);
    if (this._looseCount > COLLIDER_LOOSE_MAX) this._gridDirty = true;
  }

  /** Join the loose list without arming a rebuild (used by build() itself). */
  _pushLoose(idx, rec) {
    rec.loose = true;
    // The stamp array must cover every slot the loose pass can visit, or the
    // de-duplication silently stops working and a primitive yields two contacts.
    if (this._stamp.length <= idx) {
      const grown = new Int32Array(Math.max(idx + 1, this._stamp.length * 2, 256));
      grown.set(this._stamp);
      this._stamp = grown;
    }
    if (this._looseCount >= this._loose.length) {
      const grown = new Int32Array(this._loose.length * 2);
      grown.set(this._loose);
      this._loose = grown;
    }
    this._loose[this._looseCount++] = idx;
  }

  /**
   * @param {THREE.Vector3} center
   * @param {THREE.Vector3} halfExtents
   * @param {THREE.Quaternion|null} quaternion
   */
  addBox(center, halfExtents, quaternion, surface = 0, object = null) {
    const { idx, rec } = this._alloc();
    rec.kind = KIND_BOX;
    rec.cx = center.x; rec.cy = center.y; rec.cz = center.z;
    rec.hx = halfExtents.x; rec.hy = halfExtents.y; rec.hz = halfExtents.z;
    axesFromQuat(quaternion || _identityQuat, rec.ax);
    rec.bound = Math.sqrt(rec.hx * rec.hx + rec.hy * rec.hy + rec.hz * rec.hz);
    rec.surface = surface;
    rec.object = object;
    return this._finish(idx, rec);
  }

  addSphere(center, radius, surface = 0, object = null) {
    const { idx, rec } = this._alloc();
    rec.kind = KIND_SPHERE;
    rec.cx = center.x; rec.cy = center.y; rec.cz = center.z;
    rec.radius = radius;
    rec.bound = radius;
    axesFromQuat(_identityQuat, rec.ax);
    rec.surface = surface;
    rec.object = object;
    return this._finish(idx, rec);
  }

  /** Finite, capped cylinder. Local +Y is the axis; `height` is the full length. */
  addCylinder(center, radius, height, quaternion, surface = 0, object = null) {
    const { idx, rec } = this._alloc();
    rec.kind = KIND_CYLINDER;
    rec.cx = center.x; rec.cy = center.y; rec.cz = center.z;
    rec.radius = radius;
    rec.halfHeight = height * 0.5;
    axesFromQuat(quaternion || _identityQuat, rec.ax);
    rec.bound = Math.sqrt(radius * radius + rec.halfHeight * rec.halfHeight);
    rec.surface = surface;
    rec.object = object;
    return this._finish(idx, rec);
  }

  /** Move/reorient an existing collider in place (no reallocation). */
  setTransform(id, center, quaternion) {
    const idx = this._byId.get(id);
    if (idx === undefined) return;
    const rec = this._items[idx];
    if (center) { rec.cx = center.x; rec.cy = center.y; rec.cz = center.z; }
    if (quaternion) axesFromQuat(quaternion, rec.ax);
    this._touch(idx, rec);
  }

  setEnabled(id, on) {
    const idx = this._byId.get(id);
    if (idx === undefined) return;
    this._items[idx].enabled = !!on;
  }

  isEnabled(id) {
    const idx = this._byId.get(id);
    return idx === undefined ? false : this._items[idx].enabled;
  }

  remove(id) {
    const idx = this._byId.get(id);
    if (idx === undefined) return;
    const rec = this._items[idx];
    rec.kind = KIND_FREE;
    rec.enabled = false;
    rec.object = null;
    this._byId.delete(id);
    this._free.push(idx);
    this._count--;
    // A dead bucket entry only costs a `kind` test, but a race restart deletes
    // every prop at once and would leave the grid mostly tombstones.
    if (++this._deadInGrid > 128) { this._deadInGrid = 0; this._gridDirty = true; }
  }

  clear() {
    for (let i = 0; i < this._items.length; i++) {
      this._items[i].kind = KIND_FREE;
      this._items[i].enabled = false;
      this._items[i].object = null;
      this._items[i].loose = false;
    }
    this._byId.clear();
    this._free.length = 0;
    for (let i = 0; i < this._items.length; i++) this._free.push(i);
    this._count = 0;
    this._looseCount = 0;
    this._gridOn = false;
    this._gridDirty = true;
  }

  dispose() {
    this.clear();
    this._items.length = 0;
    this._free.length = 0;
    this._gStart = new Int32Array(1);
    this._gItems = new Int32Array(0);
    this._gCursor = new Int32Array(1);
    this._stamp = new Int32Array(0);
    this._cand = new Int32Array(0);
  }

  // -- broadphase -----------------------------------------------------------

  /**
   * Rebuild the bucket grid. Called lazily by the first query after the loose
   * list overflows; authors may call it directly after a bulk placement pass so
   * the first frame of a race does not pay for it mid-query.
   */
  build() {
    const items = this._items;
    const n = items.length;
    this._looseCount = 0;
    for (let i = 0; i < n; i++) items[i].loose = false;

    if (!this.useGrid || this._count < COLLIDER_GRID_MIN) {
      // Small sets: a linear scan with a bounding-sphere reject wins outright.
      this._gridOn = false;
      this._gridDirty = false;
      return;
    }

    if (this._stamp.length < n) this._stamp = new Int32Array(Math.max(n, 256));
    let nb = 64;
    while (nb < this._count * 2 && nb < (1 << 18)) nb *= 2;
    this._gMask = nb - 1;
    if (this._gStart.length !== nb + 1) {
      this._gStart = new Int32Array(nb + 1);
      this._gCursor = new Int32Array(nb + 1);
    } else {
      this._gStart.fill(0);
    }

    const inv = this._invCell;
    const counts = this._gStart;
    let total = 0;
    this._gMinX = Infinity; this._gMinY = Infinity; this._gMinZ = Infinity;
    this._gMaxX = -Infinity; this._gMaxY = -Infinity; this._gMaxZ = -Infinity;
    for (let i = 0; i < n; i++) {
      const rec = items[i];
      if (rec.kind === KIND_FREE) continue;
      const b = rec.bound;
      if (rec.cx - b < this._gMinX) this._gMinX = rec.cx - b;
      if (rec.cy - b < this._gMinY) this._gMinY = rec.cy - b;
      if (rec.cz - b < this._gMinZ) this._gMinZ = rec.cz - b;
      if (rec.cx + b > this._gMaxX) this._gMaxX = rec.cx + b;
      if (rec.cy + b > this._gMaxY) this._gMaxY = rec.cy + b;
      if (rec.cz + b > this._gMaxZ) this._gMaxZ = rec.cz + b;
      const x0 = Math.floor((rec.cx - b) * inv), x1 = Math.floor((rec.cx + b) * inv);
      const y0 = Math.floor((rec.cy - b) * inv), y1 = Math.floor((rec.cy + b) * inv);
      const z0 = Math.floor((rec.cz - b) * inv), z1 = Math.floor((rec.cz + b) * inv);
      const span = (x1 - x0 + 1) * (y1 - y0 + 1) * (z1 - z0 + 1);
      if (span > COLLIDER_MAX_CELLS) { this._pushLoose(i, rec); continue; }
      for (let iz = z0; iz <= z1; iz++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let ix = x0; ix <= x1; ix++) {
            counts[spatialHash(ix, iy, iz, this._gMask) + 1]++;
            total++;
          }
        }
      }
    }
    for (let b = 0; b < nb; b++) counts[b + 1] += counts[b];
    if (this._gItems.length < total) this._gItems = new Int32Array(Math.max(total, 64));
    this._gCursor.set(counts);

    for (let i = 0; i < n; i++) {
      const rec = items[i];
      if (rec.kind === KIND_FREE || rec.loose) continue;
      const b = rec.bound;
      const x0 = Math.floor((rec.cx - b) * inv), x1 = Math.floor((rec.cx + b) * inv);
      const y0 = Math.floor((rec.cy - b) * inv), y1 = Math.floor((rec.cy + b) * inv);
      const z0 = Math.floor((rec.cz - b) * inv), z1 = Math.floor((rec.cz + b) * inv);
      for (let iz = z0; iz <= z1; iz++) {
        for (let iy = y0; iy <= y1; iy++) {
          for (let ix = x0; ix <= x1; ix++) {
            this._gItems[this._gCursor[spatialHash(ix, iy, iz, this._gMask)]++] = i;
          }
        }
      }
    }
    this._gridOn = true;
    this._gridDirty = false;
  }

  _nextTick() {
    if (++this._tick >= 0x7ffffffe) { this._stamp.fill(0); this._tick = 1; }
    return this._tick;
  }

  _pushCand(i) {
    if (this._candCount >= this._cand.length) {
      const grown = new Int32Array(this._cand.length * 2 || 256);
      grown.set(this._cand);
      this._cand = grown;
    }
    this._cand[this._candCount++] = i;
  }

  /** Every loose slot, stamped so the grid pass will not repeat them. */
  _gatherLoose(tick) {
    const stamp = this._stamp;
    for (let k = 0; k < this._looseCount; k++) {
      const i = this._loose[k];
      const rec = this._items[i];
      if (rec.kind === KIND_FREE || !rec.enabled) continue;
      if (stamp[i] === tick) continue;
      stamp[i] = tick;
      this._pushCand(i);
    }
  }

  /**
   * Candidate slots overlapping a world AABB. Writes into `_cand`; returns the
   * count. Allocation-free after warm-up.
   */
  _gatherAABB(minx, miny, minz, maxx, maxy, maxz) {
    this._candCount = 0;
    if (this._gridDirty) this.build();
    if (!this._gridOn) {
      // Linear mode: hand back everything live and let the narrow phase reject.
      const items = this._items;
      for (let i = 0; i < items.length; i++) {
        const rec = items[i];
        if (rec.kind === KIND_FREE || !rec.enabled) continue;
        this._pushCand(i);
      }
      return this._candCount;
    }
    const tick = this._nextTick();
    this._gatherLoose(tick);

    const inv = this._invCell;
    const x0 = Math.floor(minx * inv), x1 = Math.floor(maxx * inv);
    const y0 = Math.floor(miny * inv), y1 = Math.floor(maxy * inv);
    const z0 = Math.floor(minz * inv), z1 = Math.floor(maxz * inv);
    const items = this._items, stamp = this._stamp;
    const starts = this._gStart, list = this._gItems;
    for (let iz = z0; iz <= z1; iz++) {
      for (let iy = y0; iy <= y1; iy++) {
        for (let ix = x0; ix <= x1; ix++) {
          const h = spatialHash(ix, iy, iz, this._gMask);
          const e = starts[h + 1];
          for (let k = starts[h]; k < e; k++) {
            const i = list[k];
            if (stamp[i] === tick) continue;
            stamp[i] = tick;
            const rec = items[i];
            if (rec.kind === KIND_FREE || !rec.enabled) continue;
            this._pushCand(i);
          }
        }
      }
    }
    return this._candCount;
  }

  /**
   * Candidate slots along a ray corridor, by 3D DDA. There is no early-out on
   * distance here: a collider query touches a handful of cells and the
   * bounding-sphere reject in the narrow phase is two dozen flops, so walking
   * the whole corridor once is cheaper than the bookkeeping to stop early.
   */
  _gatherRay(ox, oy, oz, dx, dy, dz, maxDist) {
    this._candCount = 0;
    if (this._gridDirty) this.build();
    if (!this._gridOn) {
      const items = this._items;
      for (let i = 0; i < items.length; i++) {
        const rec = items[i];
        if (rec.kind === KIND_FREE || !rec.enabled) continue;
        this._pushCand(i);
      }
      return this._candCount;
    }
    const tick = this._nextTick();
    this._gatherLoose(tick);

    // Clip the ray to the grid's world AABB so a 1 km wheel probe does not walk
    // a hundred empty cells before it reaches anything.
    const cs = this._cell, inv = this._invCell;
    let t0 = 0, t1 = maxDist;
    for (let a = 0; a < 3; a++) {
      const oa = a === 0 ? ox : a === 1 ? oy : oz;
      const da = a === 0 ? dx : a === 1 ? dy : dz;
      const lo = (a === 0 ? this._gMinX : a === 1 ? this._gMinY : this._gMinZ) - cs;
      const hi = (a === 0 ? this._gMaxX : a === 1 ? this._gMaxY : this._gMaxZ) + cs;
      if (da > -1e-12 && da < 1e-12) {
        if (oa < lo || oa > hi) { t1 = -1; break; }
        continue;
      }
      const ia = 1 / da;
      let na = (lo - oa) * ia, fa = (hi - oa) * ia;
      if (na > fa) { const s = na; na = fa; fa = s; }
      if (na > t0) t0 = na;
      if (fa < t1) t1 = fa;
      if (t0 > t1) break;
    }
    if (t1 < t0) return this._candCount;

    const ts = t0 + 1e-9;
    const sx = ox + dx * ts, sy = oy + dy * ts, sz = oz + dz * ts;
    let ix = Math.floor(sx * inv), iy = Math.floor(sy * inv), iz = Math.floor(sz * inv);
    const stepX = dx > 0 ? 1 : dx < 0 ? -1 : 0;
    const stepY = dy > 0 ? 1 : dy < 0 ? -1 : 0;
    const stepZ = dz > 0 ? 1 : dz < 0 ? -1 : 0;
    let tMaxX = Infinity, tDeltaX = Infinity;
    if (stepX !== 0) {
      tMaxX = ts + ((ix + (stepX > 0 ? 1 : 0)) * cs - sx) / dx;
      tDeltaX = cs / Math.abs(dx);
    }
    let tMaxY = Infinity, tDeltaY = Infinity;
    if (stepY !== 0) {
      tMaxY = ts + ((iy + (stepY > 0 ? 1 : 0)) * cs - sy) / dy;
      tDeltaY = cs / Math.abs(dy);
    }
    let tMaxZ = Infinity, tDeltaZ = Infinity;
    if (stepZ !== 0) {
      tMaxZ = ts + ((iz + (stepZ > 0 ? 1 : 0)) * cs - sz) / dz;
      tDeltaZ = cs / Math.abs(dz);
    }

    // Insertion uses each primitive's bounding-sphere AABB, which is exactly the
    // set of cells it can be hit in, so walking the corridor cell by cell is
    // sufficient — no need to widen by a cell on the step axis.
    const items = this._items, stamp = this._stamp;
    const starts = this._gStart, list = this._gItems;
    const tEnd = t1 < maxDist ? t1 : maxDist;
    let guard = 4096;
    for (;;) {
      const h = spatialHash(ix, iy, iz, this._gMask);
      const e = starts[h + 1];
      for (let k = starts[h]; k < e; k++) {
        const i = list[k];
        if (stamp[i] === tick) continue;
        stamp[i] = tick;
        const rec = items[i];
        if (rec.kind === KIND_FREE || !rec.enabled) continue;
        this._pushCand(i);
      }
      const exit = tMaxX < tMaxY ? (tMaxX < tMaxZ ? tMaxX : tMaxZ)
        : (tMaxY < tMaxZ ? tMaxY : tMaxZ);
      if (exit > tEnd || exit === Infinity) break;
      if (--guard <= 0) break;
      if (tMaxX <= tMaxY && tMaxX <= tMaxZ) { ix += stepX; tMaxX += tDeltaX; }
      else if (tMaxY <= tMaxZ) { iy += stepY; tMaxY += tDeltaY; }
      else { iz += stepZ; tMaxZ += tDeltaZ; }
    }
    return this._candCount;
  }

  // -- raycast --------------------------------------------------------------

  /**
   * Nearest primitive along a ray. The returned normal always faces the ray
   * (`normal · dir < 0`), including when the origin is inside a primitive, in
   * which case the exit surface is reported — a car that has somehow ended up
   * inside a container still gets a usable direction to push out along.
   */
  raycast(origin, dir, maxDist = Infinity, out = _defaultHit) {
    prepHit(out);
    let dx = dir.x, dy = dir.y, dz = dir.z;
    const dl = Math.sqrt(dx * dx + dy * dy + dz * dz);
    if (dl < 1e-12) return false;
    const idl = 1 / dl;
    dx *= idl; dy *= idl; dz *= idl;
    const ox = origin.x, oy = origin.y, oz = origin.z;
    let bestT = maxDist > 1e9 ? 1e9 : maxDist;
    if (bestT <= 0) return false;
    let bestRec = null;
    let bnx = 0, bny = 0, bnz = 0;

    const nc = this._gatherRay(ox, oy, oz, dx, dy, dz, bestT);
    const cand = this._cand;
    for (let c = 0; c < nc; c++) {
      const rec = this._items[cand[c]];
      // Bounding-sphere reject: distance from the centre to the ray line.
      const rx = rec.cx - ox, ry = rec.cy - oy, rz = rec.cz - oz;
      const proj = rx * dx + ry * dy + rz * dz;
      if (proj < -rec.bound || proj > bestT + rec.bound) continue;
      const perp2 = rx * rx + ry * ry + rz * rz - proj * proj;
      if (perp2 > rec.bound * rec.bound) continue;

      let t = -1;
      if (rec.kind === KIND_SPHERE) t = this._raySphere(rec, ox, oy, oz, dx, dy, dz, bestT);
      else if (rec.kind === KIND_BOX) t = this._rayBox(rec, ox, oy, oz, dx, dy, dz, bestT);
      else t = this._rayCylinder(rec, ox, oy, oz, dx, dy, dz, bestT);
      if (t < 0) continue;
      bestT = t;
      bestRec = rec;
      bnx = _l3b[0]; bny = _l3b[1]; bnz = _l3b[2];
    }

    if (!bestRec) return false;
    if (bnx * dx + bny * dy + bnz * dz > 0) { bnx = -bnx; bny = -bny; bnz = -bnz; }
    out.hit = true;
    out.distance = bestT;
    out.point.set(ox + dx * bestT, oy + dy * bestT, oz + dz * bestT);
    out.normal.set(bnx, bny, bnz);
    out.surface = bestRec.surface;
    out.object = bestRec.object;
    return true;
  }

  /** Writes the surface normal into `_l3b`. @returns t or -1 */
  _raySphere(rec, ox, oy, oz, dx, dy, dz, tmax) {
    const mx = ox - rec.cx, my = oy - rec.cy, mz = oz - rec.cz;
    const b = mx * dx + my * dy + mz * dz;
    const c = mx * mx + my * my + mz * mz - rec.radius * rec.radius;
    const disc = b * b - c;
    if (disc < 0) return -1;
    const sq = Math.sqrt(disc);
    let t = -b - sq;
    if (t < 0) t = -b + sq;          // origin inside: take the exit
    if (t < 0 || t > tmax) return -1;
    const ir = 1 / rec.radius;
    _l3b[0] = (mx + dx * t) * ir;
    _l3b[1] = (my + dy * t) * ir;
    _l3b[2] = (mz + dz * t) * ir;
    return t;
  }

  _rayBox(rec, ox, oy, oz, dx, dy, dz, tmax) {
    const a = rec.ax;
    const rx = ox - rec.cx, ry = oy - rec.cy, rz = oz - rec.cz;
    // Ray into the box's own frame.
    const lo0 = rx * a[0] + ry * a[1] + rz * a[2];
    const lo1 = rx * a[3] + ry * a[4] + rz * a[5];
    const lo2 = rx * a[6] + ry * a[7] + rz * a[8];
    const ld0 = dx * a[0] + dy * a[1] + dz * a[2];
    const ld1 = dx * a[3] + dy * a[4] + dz * a[5];
    const ld2 = dx * a[6] + dy * a[7] + dz * a[8];

    let tmin = -Infinity, tmaxHit = tmax;
    let inAxis = -1, inSign = 1, outAxis = -1, outSign = 1;
    for (let k = 0; k < 3; k++) {
      const lo = k === 0 ? lo0 : k === 1 ? lo1 : lo2;
      const ld = k === 0 ? ld0 : k === 1 ? ld1 : ld2;
      const h = k === 0 ? rec.hx : k === 1 ? rec.hy : rec.hz;
      if (ld > -1e-12 && ld < 1e-12) {
        if (lo < -h || lo > h) return -1;
        continue;
      }
      const inv = 1 / ld;
      let t1 = (-h - lo) * inv;
      let t2 = (h - lo) * inv;
      let s1 = ld > 0 ? -1 : 1;     // outward normal of the entered face
      if (t1 > t2) { const s = t1; t1 = t2; t2 = s; s1 = -s1; }
      if (t1 > tmin) { tmin = t1; inAxis = k; inSign = s1; }
      if (t2 < tmaxHit) { tmaxHit = t2; outAxis = k; outSign = -s1; }
      if (tmin > tmaxHit) return -1;
    }
    let t, axis, sign;
    if (tmin >= 0) { t = tmin; axis = inAxis; sign = inSign; }
    else if (tmaxHit >= 0 && tmaxHit <= tmax) { t = tmaxHit; axis = outAxis; sign = outSign; }
    else return -1;
    if (t > tmax || axis < 0) return -1;
    _l3b[0] = a[axis * 3] * sign;
    _l3b[1] = a[axis * 3 + 1] * sign;
    _l3b[2] = a[axis * 3 + 2] * sign;
    return t;
  }

  _rayCylinder(rec, ox, oy, oz, dx, dy, dz, tmax) {
    const a = rec.ax;
    const rx = ox - rec.cx, ry = oy - rec.cy, rz = oz - rec.cz;
    const px = rx * a[0] + ry * a[1] + rz * a[2];
    const py = rx * a[3] + ry * a[4] + rz * a[5];
    const pz = rx * a[6] + ry * a[7] + rz * a[8];
    const vx = dx * a[0] + dy * a[1] + dz * a[2];
    const vy = dx * a[3] + dy * a[4] + dz * a[5];
    const vz = dx * a[6] + dy * a[7] + dz * a[8];
    const r = rec.radius, hh = rec.halfHeight;

    // Collect every candidate crossing, then pick the nearest in [0, tmax].
    let bestT = Infinity, bestKind = -1, bestSign = 1;

    // Infinite side surface in the local XZ plane.
    const qa = vx * vx + vz * vz;
    if (qa > 1e-14) {
      const qb = px * vx + pz * vz;
      const qc = px * px + pz * pz - r * r;
      const disc = qb * qb - qa * qc;
      if (disc >= 0) {
        const sq = Math.sqrt(disc);
        const roots = _l3;      // reuse: two roots, near then far
        roots[0] = (-qb - sq) / qa;
        roots[1] = (-qb + sq) / qa;
        for (let k = 0; k < 2; k++) {
          const t = roots[k];
          if (t < 0 || t > tmax || t >= bestT) continue;
          const y = py + vy * t;
          if (y < -hh || y > hh) continue;
          bestT = t; bestKind = 0; bestSign = 1;
        }
      }
    }
    // The two caps.
    if (vy > 1e-14 || vy < -1e-14) {
      for (let s = -1; s <= 1; s += 2) {
        const t = (s * hh - py) / vy;
        if (t < 0 || t > tmax || t >= bestT) continue;
        const x = px + vx * t, z = pz + vz * t;
        if (x * x + z * z > r * r) continue;
        bestT = t; bestKind = 1; bestSign = s;
      }
    }

    // Note both roots and both caps are considered with t >= 0, so a ray that
    // starts inside naturally reports the exit surface rather than missing.
    if (bestKind < 0) return -1;

    if (bestKind === 0) {
      const lx = px + vx * bestT, lz = pz + vz * bestT;
      const il = 1 / Math.max(1e-12, Math.sqrt(lx * lx + lz * lz));
      const nx = lx * il, nz = lz * il;
      _l3b[0] = a[0] * nx + a[6] * nz;
      _l3b[1] = a[1] * nx + a[7] * nz;
      _l3b[2] = a[2] * nx + a[8] * nz;
    } else {
      _l3b[0] = a[3] * bestSign;
      _l3b[1] = a[4] * bestSign;
      _l3b[2] = a[5] * bestSign;
    }
    return bestT;
  }

  // -- sphere contacts ------------------------------------------------------

  /**
   * Contacts between a sphere and every enabled primitive. Interior cases push
   * out along the shallowest face, which is what makes a wheel that has sunk
   * into a crate pop out cleanly instead of shooting across the street.
   */
  sphereContacts(center, radius, out) {
    const cx = center.x, cy = center.y, cz = center.z;
    let raw = 0;
    const nc = this._gatherAABB(cx - radius, cy - radius, cz - radius,
      cx + radius, cy + radius, cz + radius);
    const cand = this._cand;
    for (let c = 0; c < nc && raw < MAX_RAW_CONTACTS; c++) {
      const rec = this._items[cand[c]];
      const dx0 = cx - rec.cx, dy0 = cy - rec.cy, dz0 = cz - rec.cz;
      const reach = rec.bound + radius;
      if (dx0 * dx0 + dy0 * dy0 + dz0 * dz0 > reach * reach) continue;

      let ok = false;
      if (rec.kind === KIND_SPHERE) ok = this._sphereVsSphere(rec, cx, cy, cz, radius);
      else if (rec.kind === KIND_BOX) ok = this._sphereVsBox(rec, cx, cy, cz, radius);
      else ok = this._sphereVsCylinder(rec, cx, cy, cz, radius);
      if (!ok) continue;

      _rawNx[raw] = _l3b[0]; _rawNy[raw] = _l3b[1]; _rawNz[raw] = _l3b[2];
      _rawPx[raw] = cx - _l3b[0] * (radius - _cpDepth);
      _rawPy[raw] = cy - _l3b[1] * (radius - _cpDepth);
      _rawPz[raw] = cz - _l3b[2] * (radius - _cpDepth);
      _rawDepth[raw] = _cpDepth;
      _rawSurface[raw] = rec.surface;
      _rawObject[raw] = rec.object;
      _rawFeature[raw] = _cpFeature;
      _rawBehind[raw] = _cpInside;
      raw++;
    }
    return emitContacts(raw, radius, out);
  }

  _sphereVsSphere(rec, cx, cy, cz, radius) {
    const dx = cx - rec.cx, dy = cy - rec.cy, dz = cz - rec.cz;
    const d2 = dx * dx + dy * dy + dz * dz;
    const sum = rec.radius + radius;
    if (d2 > sum * sum) return false;
    const d = Math.sqrt(d2);
    if (d < 1e-9) {
      // Concentric: any direction is as good as another; +Y keeps a car upright.
      _l3b[0] = 0; _l3b[1] = 1; _l3b[2] = 0;
      _cpDepth = sum;
      _cpInside = 1;
    } else {
      const id = 1 / d;
      _l3b[0] = dx * id; _l3b[1] = dy * id; _l3b[2] = dz * id;
      _cpDepth = sum - d;
      _cpInside = d < rec.radius ? 1 : 0;
    }
    _cpFeature = FEATURE.FACE;
    return true;
  }

  _sphereVsBox(rec, cx, cy, cz, radius) {
    const a = rec.ax;
    const rx = cx - rec.cx, ry = cy - rec.cy, rz = cz - rec.cz;
    const l0 = rx * a[0] + ry * a[1] + rz * a[2];
    const l1 = rx * a[3] + ry * a[4] + rz * a[5];
    const l2 = rx * a[6] + ry * a[7] + rz * a[8];
    const c0 = l0 < -rec.hx ? -rec.hx : l0 > rec.hx ? rec.hx : l0;
    const c1 = l1 < -rec.hy ? -rec.hy : l1 > rec.hy ? rec.hy : l1;
    const c2 = l2 < -rec.hz ? -rec.hz : l2 > rec.hz ? rec.hz : l2;
    const q0 = l0 - c0, q1 = l1 - c1, q2 = l2 - c2;
    const d2 = q0 * q0 + q1 * q1 + q2 * q2;

    if (d2 > 1e-16) {
      if (d2 > radius * radius) return false;
      const d = Math.sqrt(d2);
      const id = 1 / d;
      const n0 = q0 * id, n1 = q1 * id, n2 = q2 * id;
      _l3b[0] = a[0] * n0 + a[3] * n1 + a[6] * n2;
      _l3b[1] = a[1] * n0 + a[4] * n1 + a[7] * n2;
      _l3b[2] = a[2] * n0 + a[5] * n1 + a[8] * n2;
      _cpDepth = radius - d;
      _cpInside = 0;
      // Face / edge / vertex depends on how many axes were clamped.
      let clamped = 0;
      if (c0 !== l0) clamped++;
      if (c1 !== l1) clamped++;
      if (c2 !== l2) clamped++;
      _cpFeature = clamped >= 3 ? FEATURE.VERTEX : clamped === 2 ? FEATURE.EDGE : FEATURE.FACE;
      return true;
    }

    // Centre is inside the box: escape through the nearest face.
    const g0 = rec.hx - Math.abs(l0);
    const g1 = rec.hy - Math.abs(l1);
    const g2 = rec.hz - Math.abs(l2);
    let axis = 0, gap = g0;
    if (g1 < gap) { axis = 1; gap = g1; }
    if (g2 < gap) { axis = 2; gap = g2; }
    const sign = (axis === 0 ? l0 : axis === 1 ? l1 : l2) >= 0 ? 1 : -1;
    _l3b[0] = a[axis * 3] * sign;
    _l3b[1] = a[axis * 3 + 1] * sign;
    _l3b[2] = a[axis * 3 + 2] * sign;
    _cpDepth = radius + gap;
    _cpInside = 1;
    _cpFeature = FEATURE.FACE;
    return true;
  }

  _sphereVsCylinder(rec, cx, cy, cz, radius) {
    const a = rec.ax;
    const rx = cx - rec.cx, ry = cy - rec.cy, rz = cz - rec.cz;
    const l0 = rx * a[0] + ry * a[1] + rz * a[2];
    const l1 = rx * a[3] + ry * a[4] + rz * a[5];
    const l2 = rx * a[6] + ry * a[7] + rz * a[8];
    const r = rec.radius, hh = rec.halfHeight;
    const rd = Math.sqrt(l0 * l0 + l2 * l2);

    const insideRad = rd <= r;
    const insideCap = l1 >= -hh && l1 <= hh;

    if (insideRad && insideCap) {
      // Interior: pick side wall or cap, whichever is nearer.
      const gapSide = r - rd;
      const gapCap = hh - Math.abs(l1);
      if (gapCap < gapSide) {
        const sign = l1 >= 0 ? 1 : -1;
        _l3b[0] = a[3] * sign; _l3b[1] = a[4] * sign; _l3b[2] = a[5] * sign;
        _cpDepth = radius + gapCap;
        _cpFeature = FEATURE.FACE;
      } else {
        const il = rd > 1e-9 ? 1 / rd : 0;
        const n0 = rd > 1e-9 ? l0 * il : 1, n2 = rd > 1e-9 ? l2 * il : 0;
        _l3b[0] = a[0] * n0 + a[6] * n2;
        _l3b[1] = a[1] * n0 + a[7] * n2;
        _l3b[2] = a[2] * n0 + a[8] * n2;
        _cpDepth = radius + gapSide;
        _cpFeature = FEATURE.FACE;
      }
      _cpInside = 1;
      return true;
    }

    // Closest point on the capped cylinder, in local space.
    const cl1 = l1 < -hh ? -hh : l1 > hh ? hh : l1;
    let cl0 = l0, cl2 = l2;
    if (!insideRad) {
      const s = r / rd;
      cl0 = l0 * s; cl2 = l2 * s;
    }
    const q0 = l0 - cl0, q1 = l1 - cl1, q2 = l2 - cl2;
    const d2 = q0 * q0 + q1 * q1 + q2 * q2;
    if (d2 > radius * radius) return false;
    const d = Math.sqrt(d2);
    if (d < 1e-9) {
      // On the rim exactly — use the outward radial direction.
      const il = rd > 1e-9 ? 1 / rd : 0;
      const n0 = rd > 1e-9 ? l0 * il : 1, n2 = rd > 1e-9 ? l2 * il : 0;
      _l3b[0] = a[0] * n0 + a[6] * n2;
      _l3b[1] = a[1] * n0 + a[7] * n2;
      _l3b[2] = a[2] * n0 + a[8] * n2;
      _cpDepth = radius;
    } else {
      const id = 1 / d;
      const n0 = q0 * id, n1 = q1 * id, n2 = q2 * id;
      _l3b[0] = a[0] * n0 + a[3] * n1 + a[6] * n2;
      _l3b[1] = a[1] * n0 + a[4] * n1 + a[7] * n2;
      _l3b[2] = a[2] * n0 + a[5] * n1 + a[8] * n2;
      _cpDepth = radius - d;
    }
    _cpInside = 0;
    _cpFeature = (!insideRad && (l1 < -hh || l1 > hh)) ? FEATURE.EDGE : FEATURE.FACE;
    return true;
  }

  // -- box contacts ---------------------------------------------------------

  /**
   * OBB vs every enabled primitive, via SAT on the 15 axes (3 + 3 faces, 9
   * edge cross-products), returning the minimum-translation axis and depth.
   * This is the vehicle's body-vs-world query against props.
   *
   * Spheres are handled exactly. Cylinders are treated as their tight OBB —
   * for bollards, barrels and lamp posts the difference is under a centimetre
   * of contact position and it keeps the body response perfectly stable.
   */
  boxContacts(center, halfExtents, quaternion, out) {
    axesFromQuat(quaternion || _identityQuat, _qAxes);
    const cx = center.x, cy = center.y, cz = center.z;
    const hx = halfExtents.x, hy = halfExtents.y, hz = halfExtents.z;
    const bound = Math.sqrt(hx * hx + hy * hy + hz * hz);
    let raw = 0;

    const nc = this._gatherAABB(cx - bound, cy - bound, cz - bound,
      cx + bound, cy + bound, cz + bound);
    const cand = this._cand;
    for (let c = 0; c < nc && raw < MAX_RAW_CONTACTS; c++) {
      const rec = this._items[cand[c]];
      const dx0 = rec.cx - cx, dy0 = rec.cy - cy, dz0 = rec.cz - cz;
      const reach = rec.bound + bound;
      if (dx0 * dx0 + dy0 * dy0 + dz0 * dz0 > reach * reach) continue;

      let ok;
      if (rec.kind === KIND_SPHERE) {
        ok = this._boxVsSphere(rec, cx, cy, cz, hx, hy, hz);
      } else {
        // Cylinder → tight OBB in its own frame.
        const bhx = rec.kind === KIND_BOX ? rec.hx : rec.radius;
        const bhy = rec.kind === KIND_BOX ? rec.hy : rec.halfHeight;
        const bhz = rec.kind === KIND_BOX ? rec.hz : rec.radius;
        ok = this._obbVsObb(cx, cy, cz, hx, hy, hz, rec, bhx, bhy, bhz);
      }
      if (!ok) continue;

      _rawNx[raw] = _l3b[0]; _rawNy[raw] = _l3b[1]; _rawNz[raw] = _l3b[2];
      _rawPx[raw] = cx - _l3b[0] * (bound - _cpDepth * 0.5);
      _rawPy[raw] = cy - _l3b[1] * (bound - _cpDepth * 0.5);
      _rawPz[raw] = cz - _l3b[2] * (bound - _cpDepth * 0.5);
      _rawDepth[raw] = _cpDepth;
      _rawSurface[raw] = rec.surface;
      _rawObject[raw] = rec.object;
      _rawFeature[raw] = FEATURE.FACE;
      _rawBehind[raw] = 0;
      raw++;
    }
    return emitContacts(raw, bound, out);
  }

  /** Sphere vs the query OBB. Normal pushes the BOX away from the sphere. */
  _boxVsSphere(rec, cx, cy, cz, hx, hy, hz) {
    const rx = rec.cx - cx, ry = rec.cy - cy, rz = rec.cz - cz;
    const l0 = rx * _qAxes[0] + ry * _qAxes[1] + rz * _qAxes[2];
    const l1 = rx * _qAxes[3] + ry * _qAxes[4] + rz * _qAxes[5];
    const l2 = rx * _qAxes[6] + ry * _qAxes[7] + rz * _qAxes[8];
    const c0 = l0 < -hx ? -hx : l0 > hx ? hx : l0;
    const c1 = l1 < -hy ? -hy : l1 > hy ? hy : l1;
    const c2 = l2 < -hz ? -hz : l2 > hz ? hz : l2;
    const q0 = l0 - c0, q1 = l1 - c1, q2 = l2 - c2;
    const d2 = q0 * q0 + q1 * q1 + q2 * q2;
    if (d2 > 1e-16) {
      if (d2 > rec.radius * rec.radius) return false;
      const d = Math.sqrt(d2);
      const id = -1 / d;                          // negate: push box away
      const n0 = q0 * id, n1 = q1 * id, n2 = q2 * id;
      _l3b[0] = _qAxes[0] * n0 + _qAxes[3] * n1 + _qAxes[6] * n2;
      _l3b[1] = _qAxes[1] * n0 + _qAxes[4] * n1 + _qAxes[7] * n2;
      _l3b[2] = _qAxes[2] * n0 + _qAxes[5] * n1 + _qAxes[8] * n2;
      _cpDepth = rec.radius - d;
      return true;
    }
    // Sphere centre inside the box: escape along the nearest face.
    const g0 = hx - Math.abs(l0), g1 = hy - Math.abs(l1), g2 = hz - Math.abs(l2);
    let axis = 0, gap = g0;
    if (g1 < gap) { axis = 1; gap = g1; }
    if (g2 < gap) { axis = 2; gap = g2; }
    const sign = (axis === 0 ? l0 : axis === 1 ? l1 : l2) >= 0 ? -1 : 1;
    _l3b[0] = _qAxes[axis * 3] * sign;
    _l3b[1] = _qAxes[axis * 3 + 1] * sign;
    _l3b[2] = _qAxes[axis * 3 + 2] * sign;
    _cpDepth = rec.radius + gap;
    return true;
  }

  /**
   * SAT between the query OBB (axes in `_qAxes`) and `rec`'s frame with the
   * given half extents. Writes the MTV direction (pushing the QUERY box away)
   * into `_l3b` and the depth into `_cpDepth`.
   */
  _obbVsObb(cx, cy, cz, hx, hy, hz, rec, bhx, bhy, bhz) {
    const A = _qAxes, B = rec.ax;
    const dx = rec.cx - cx, dy = rec.cy - cy, dz = rec.cz - cz;
    _satDepth = Infinity;

    for (let k = 0; k < 3; k++) {
      if (!satObbAxis(A[k * 3], A[k * 3 + 1], A[k * 3 + 2],
        A, hx, hy, hz, B, bhx, bhy, bhz, dx, dy, dz)) return false;
    }
    for (let k = 0; k < 3; k++) {
      if (!satObbAxis(B[k * 3], B[k * 3 + 1], B[k * 3 + 2],
        A, hx, hy, hz, B, bhx, bhy, bhz, dx, dy, dz)) return false;
    }
    for (let i = 0; i < 3; i++) {
      const axx = A[i * 3], axy = A[i * 3 + 1], axz = A[i * 3 + 2];
      for (let j = 0; j < 3; j++) {
        const bxx = B[j * 3], bxy = B[j * 3 + 1], bxz = B[j * 3 + 2];
        if (!satObbAxis(axy * bxz - axz * bxy, axz * bxx - axx * bxz, axx * bxy - axy * bxx,
          A, hx, hy, hz, B, bhx, bhy, bhz, dx, dy, dz)) return false;
      }
    }
    if (_satDepth === Infinity) return false;
    _l3b[0] = _satNx; _l3b[1] = _satNy; _l3b[2] = _satNz;
    _cpDepth = _satDepth;
    return true;
  }

  /** DEV ONLY (allocates): snapshot of every live primitive, for debug draw. */
  debugList() {
    const out = [];
    for (let i = 0; i < this._items.length; i++) {
      const r = this._items[i];
      if (r.kind === KIND_FREE) continue;
      out.push({
        id: r.id,
        kind: r.kind === KIND_BOX ? 'box' : r.kind === KIND_SPHERE ? 'sphere' : 'cylinder',
        enabled: r.enabled,
        center: new THREE.Vector3(r.cx, r.cy, r.cz),
        halfExtents: new THREE.Vector3(r.hx, r.hy, r.hz),
        radius: r.radius,
        height: r.halfHeight * 2,
        axes: Array.from(r.ax),
        surface: r.surface,
      });
    }
    return out;
  }
}

/** Depth / inside flags written by the analytic primitive helpers. */
let _cpDepth = 0;
let _cpInside = 0;
