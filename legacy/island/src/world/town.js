/**
 * town.js — the seaside old town, its landmarks, and every scrap of life in it.
 *
 * The whole point of this module is that the island must read as a PLACE, not a
 * level. So nothing here is "a box with a texture": every building is assembled
 * from a kit of parts by rules (plinth, pierced walls with real reveals, framed
 * and silled windows, eaves with rafter ends, gutter, downpipe, chimney), and
 * every street is dressed with the things people leave lying around.
 *
 * Construction strategy, and why:
 *  - Geometry is written straight into growable typed arrays (`MeshBuf`) and
 *    merged per block per material. Building 100+ composed buildings out of
 *    THREE.Mesh objects would cost thousands of draw calls; merged, the town is
 *    a few dozen.
 *  - UVs are BOX-PROJECTED in each building's own local frame, not baked per
 *    part. That keeps texel density identical across a 14 m wall and a 0.1 m
 *    window sill, and keeps brick courses horizontal on a building rotated 4°
 *    off the street — which world-space projection would not.
 *  - Wall colour is a VERTEX colour multiplying one shared plaster/brick map,
 *    so a dozen wall hues cost one material. The same vertex stream carries the
 *    damp staining at the base and the sun-bleached wear along the top edges.
 *  - Every window opening is a genuine hole in the wall slab: the wall is
 *    emitted as bands and piers around the openings, so the reveal you see is
 *    the real 0.34 m thickness of the wall, with the glass and the interior
 *    glow quad set back inside it.
 *
 * Owns: src/world/town.js and tests/town.html. Talks to heightfield/network
 * defensively — every sibling here is optional and a missing one only makes the
 * town flatter, never broken.
 */

import * as THREE from 'three';
import { COL, HEX, SURFACE, TIME_OF_DAY } from '../art/palette.js';
import {
  makeRng, fbm2, clamp, clamp01, lerp, smoothstep,
} from '../core/rng.js';
import { budget } from '../core/settings.js';
import { Tex } from '../core/assets.js';
import {
  createToonMaterial, createFoliageToonMaterial, attachOutline,
} from '../art/toon.js';

// ---------------------------------------------------------------------------
// Town constants. Positions are ADAPTIVE: the layout probes the heightfield for
// the shoreline and for flat ground, so the town lands correctly even if the
// island shape is re-seeded. These are the seeds of that search, not the answer.
// ---------------------------------------------------------------------------

const TOWN = {
  /** Matches ISLAND.townCenter in heightfield.js. Kept local so a missing
   *  heightfield module cannot take this one down with it. */
  cx: -560,
  cz: -60,
  // The north end used to reach -320, which walked the last cross streets onto
  // the bare lighthouse-knoll flank where the coast highway sits in >8 m of
  // cut — nothing but grading damage for no town.
  zFrom: -250,
  zTo: 225,
  /** Distance between the shore-parallel streets. */
  streetGap: 57,
  streetCount: 5,
  streetWidth: 11.5,
  alleyWidth: 6.0,
  sidewalk: 2.15,
  buildingCap: 178,
  blockSize: 118,
};

const PI = Math.PI;
const TAU = PI * 2;

// ---------------------------------------------------------------------------
// Colour helpers
// ---------------------------------------------------------------------------

const _tmpColA = new THREE.Color();
const _tmpColB = new THREE.Color();

/** Linear colour from an sRGB hex string. */
function lin(hex) {
  return new THREE.Color(hex).convertSRGBToLinear();
}

/**
 * The vertex tint that turns a shared map into a specific wall colour:
 * target / mapAverage, in linear space. Clamped so a wildly-off average cannot
 * blow a channel out past the tonemap shoulder.
 */
function tintFor(targetHex, mapAvgHex) {
  const t = lin(targetHex);
  const a = lin(mapAvgHex);
  return new THREE.Color(
    clamp(t.r / Math.max(a.r, 0.004), 0.05, 1.85),
    clamp(t.g / Math.max(a.g, 0.004), 0.05, 1.85),
    clamp(t.b / Math.max(a.b, 0.004), 0.05, 1.85),
  );
}

/** Rough average colour of each procedural map, measured from its recipe. */
const MAP_AVG = {
  plaster: '#e6d7b9',
  plasterPink: '#e6bdb0',
  brick: '#9c5742',
  roofTile: '#ad4f39',
  roofMetal: '#5c7d97',
  woodPlank: '#63472f',
  cobble: '#6a6478',
  metalPlate: '#7c8191',
  fabric: '#e2d5bb',
  awningStripe: '#ddd0b4',
  shoji: '#efe5cd',
  tatami: '#c9bc85',
  signKanji: '#7f5b3e',
  lanternPaper: '#f0d3a3',
  rock: '#8f8c9e',
  sand: '#e0cda0',
};

/** The wall kit. Each entry is (map bucket, target colour, roughness of look). */
const WALL_KINDS = [
  { id: 'cream', bucket: 'wall', map: 'plaster', hex: '#f2e3c4', weight: 26 },
  { id: 'cream2', bucket: 'wall', map: 'plaster', hex: '#ecdcb6', weight: 14 },
  { id: 'pink', bucket: 'wallPink', map: 'plasterPink', hex: '#eec3b4', weight: 15 },
  { id: 'ochre', bucket: 'wall', map: 'plaster', hex: '#e0bd85', weight: 16 },
  { id: 'mint', bucket: 'wall', map: 'plaster', hex: '#c8e0cf', weight: 10 },
  { id: 'sky', bucket: 'wall', map: 'plaster', hex: '#cfdcea', weight: 6 },
  { id: 'brick', bucket: 'brick', map: 'brick', hex: '#a3562f', weight: 9 },
  { id: 'timber', bucket: 'wood', map: 'woodPlank', hex: '#8a6242', weight: 8 },
];

const ROOF_KINDS = ['hip', 'gable', 'gable', 'hip', 'mansard', 'flat', 'kawara', 'shed'];

const ROOF_COLS = [
  { bucket: 'roofTile', hex: '#d9704a' },
  { bucket: 'roofTile', hex: '#c05237' },
  { bucket: 'roofTile', hex: '#e08a52' },
  { bucket: 'roofTile', hex: '#c9603f' },
  { bucket: 'roofMetal', hex: '#6fa0c4' },
  { bucket: 'roofMetal', hex: '#7aab84' },
  { bucket: 'roofTile', hex: '#a8776a' },
];

// ---------------------------------------------------------------------------
// Geometry primitives — cached, non-indexed, position+normal+uv.
// ---------------------------------------------------------------------------

const _geoCache = new Map();
function cached(key, make) {
  let g = _geoCache.get(key);
  if (!g) { g = make(); _geoCache.set(key, g); }
  return g;
}

function boxGeo() {
  return cached('box', () => new THREE.BoxGeometry(1, 1, 1).toNonIndexed());
}
function planeGeo() {
  return cached('plane', () => new THREE.PlaneGeometry(1, 1).toNonIndexed());
}
function cylGeo(rt, rb, h, seg = 12, open = false, t0 = 0, tl = TAU) {
  return cached(`c|${rt}|${rb}|${h}|${seg}|${open ? 1 : 0}|${t0.toFixed(3)}|${tl.toFixed(3)}`,
    () => new THREE.CylinderGeometry(rt, rb, h, seg, 1, !!open, t0, tl).toNonIndexed());
}
function sphGeo(r, ws = 12, hs = 8, ps = 0, pl = TAU, ts = 0, tlen = PI) {
  return cached(`s|${r}|${ws}|${hs}|${ps.toFixed(3)}|${pl.toFixed(3)}|${ts.toFixed(3)}|${tlen.toFixed(3)}`,
    () => new THREE.SphereGeometry(r, ws, hs, ps, pl, ts, tlen).toNonIndexed());
}
function torusGeo(r, tube, rs = 8, ts = 16, arc = TAU) {
  return cached(`t|${r}|${tube}|${rs}|${ts}|${arc.toFixed(3)}`,
    () => new THREE.TorusGeometry(r, tube, rs, ts, arc).toNonIndexed());
}

/** Minimal triangle-soup assembler for the shapes THREE has no primitive for. */
class Raw {
  constructor() { this.p = []; this.n = []; this.u = []; }
  tri(ax, ay, az, bx, by, bz, cx, cy, cz, ua, va, ub, vb, uc, vc) {
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    let nx = e1y * e2z - e1z * e2y;
    let ny = e1z * e2x - e1x * e2z;
    let nz = e1x * e2y - e1y * e2x;
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    this.p.push(ax, ay, az, bx, by, bz, cx, cy, cz);
    this.n.push(nx, ny, nz, nx, ny, nz, nx, ny, nz);
    this.u.push(ua || 0, va || 0, ub || 0, vb || 0, uc || 0, vc || 0);
    return this;
  }
  /** Quad a→b→c→d, wound so the normal follows the right-hand rule. */
  quad(a, b, c, d, uv) {
    const q = uv || QUAD_UV;
    this.tri(a[0], a[1], a[2], b[0], b[1], b[2], c[0], c[1], c[2],
      q[0], q[1], q[2], q[3], q[4], q[5]);
    this.tri(a[0], a[1], a[2], c[0], c[1], c[2], d[0], d[1], d[2],
      q[0], q[1], q[6], q[7], q[4], q[5]);
    return this;
  }
  /**
   * Ground quad whose normal is forced to point up. Road ribbons are generated
   * from a centreline whose winding flips with the direction of travel; getting
   * this wrong turns half the pavement invisible under a FrontSide material.
   */
  quadUp(a, b, c, d, uv) {
    const ny = (b[2] - a[2]) * (c[0] - a[0]) - (b[0] - a[0]) * (c[2] - a[2]);
    return ny >= 0 ? this.quad(a, b, c, d, uv) : this.quad(d, c, b, a, uv);
  }
  geo() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.u, 2));
    return g;
  }
}
const QUAD_UV = [0, 0, 1, 0, 1, 1, 0, 1];

/** Unit gable prism: 1×1×1, base at y=0, ridge along Z at x=0, y=1. */
function prismGeo() {
  return cached('prism', () => {
    const R = new Raw();
    const a = [-0.5, 0, -0.5], b = [0.5, 0, -0.5], c = [0.5, 0, 0.5], d = [-0.5, 0, 0.5];
    const r0 = [0, 1, -0.5], r1 = [0, 1, 0.5];
    R.quad(d, c, b, a);                                              // underside
    R.quad(b, c, r1, r0);                                            // +X slope
    R.quad(d, a, r0, r1);                                            // -X slope
    R.tri(a[0], a[1], a[2], b[0], b[1], b[2], r0[0], r0[1], r0[2]);   // -Z gable
    R.tri(c[0], c[1], c[2], d[0], d[1], d[2], r1[0], r1[1], r1[2]);   // +Z gable
    return R.geo();
  });
}

/** Round cache-key arguments so random dimensions cannot explode the cache. */
const qz = (v) => Math.round(v * 20) / 20;

/**
 * Hipped roof solid. Ridge runs along X. `w` spans X, `d` spans Z, apex at `h`.
 * Returned in a unit-ish local frame with the eave plane at y = 0.
 */
function hipRoofGeo(w0, d0, h0) {
  const w = qz(w0), d = qz(d0), h = qz(h0);
  const key = `hip|${w}|${d}|${h}`;
  return cached(key, () => {
    const R = new Raw();
    const hw = w * 0.5, hd = d * 0.5;
    const rl = Math.max(0.0, w - d) * 0.5;   // half ridge length
    const a = [-hw, 0, -hd], b = [hw, 0, -hd], c = [hw, 0, hd], dd = [-hw, 0, hd];
    const r0 = [-rl, h, 0], r1 = [rl, h, 0];
    R.quad(dd, c, b, a);                     // soffit plane
    R.quad(a, b, r1, r0);                    // -Z slope
    R.quad(c, dd, r0, r1);                   // +Z slope
    R.tri(b[0], b[1], b[2], c[0], c[1], c[2], r1[0], r1[1], r1[2]);  // +X hip
    R.tri(dd[0], dd[1], dd[2], a[0], a[1], a[2], r0[0], r0[1], r0[2]); // -X hip
    return R.geo();
  });
}

/**
 * Curved kawara roof: a gable whose slope is concave and flares at the eaves.
 * Built as a lofted strip so the tile UV can run true up the slope.
 */
function kawaraGeo(w0, d0, rise0, seg = 7) {
  const w = qz(w0), d = qz(d0), rise = qz(rise0);
  const key = `kaw|${w}|${d}|${rise}|${seg}`;
  return cached(key, () => {
    const R = new Raw();
    const hw = w * 0.5, hd = d * 0.5;
    // Profile: t=0 at the ridge, t=1 at the eave. y falls with a concave curve,
    // and the last span kicks up — the signature upturned Japanese eave.
    const prof = [];
    for (let i = 0; i <= seg; i++) {
      const t = i / seg;
      const x = hw * t;
      let y = rise * (1 - Math.pow(t, 1.65));
      if (t > 0.82) y += rise * 0.11 * Math.pow((t - 0.82) / 0.18, 2);
      prof.push([x, y]);
    }
    let arc = 0;
    const arcs = [0];
    for (let i = 1; i < prof.length; i++) {
      arc += Math.hypot(prof[i][0] - prof[i - 1][0], prof[i][1] - prof[i - 1][1]);
      arcs.push(arc);
    }
    for (let s = -1; s <= 1; s += 2) {
      for (let i = 0; i < seg; i++) {
        const p0 = prof[i], p1 = prof[i + 1];
        const u0 = arcs[i], u1 = arcs[i + 1];
        const A = [s * p0[0], p0[1], -hd], B = [s * p1[0], p1[1], -hd];
        const C = [s * p1[0], p1[1], hd], D = [s * p0[0], p0[1], hd];
        if (s > 0) R.quad(A, B, C, D, [u0, 0, u1, 0, u1, d, u0, d]);
        else R.quad(D, C, B, A, [u0, d, u1, d, u1, 0, u0, 0]);
        // Underside, dropped by the tile thickness so the eave has a lip.
        const th = 0.14;
        const A2 = [s * p0[0], p0[1] - th, -hd], B2 = [s * p1[0], p1[1] - th, -hd];
        const C2 = [s * p1[0], p1[1] - th, hd], D2 = [s * p0[0], p0[1] - th, hd];
        if (s > 0) R.quad(D2, C2, B2, A2, [u0, 0, u1, 0, u1, d, u0, d]);
        else R.quad(A2, B2, C2, D2, [u0, 0, u1, 0, u1, d, u0, d]);
      }
      // Eave lip end cap.
      const e = prof[seg], th = 0.14;
      const E1 = [s * e[0], e[1], -hd], E2 = [s * e[0], e[1], hd];
      const E3 = [s * e[0], e[1] - th, hd], E4 = [s * e[0], e[1] - th, -hd];
      if (s > 0) R.quad(E1, E2, E3, E4); else R.quad(E4, E3, E2, E1);
    }
    return R.geo();
  });
}

/**
 * Rectangular picture-frame tube — the window frame and the shopfront surround.
 * Outer w×h, member thickness `t`, projecting `depth` in Z.
 */
function frameGeo(w0, h0, t0, depth0) {
  const w = qz(w0), h = qz(h0), t = t0, depth = depth0;
  const key = `fr|${w}|${h}|${t.toFixed(3)}|${depth.toFixed(3)}`;
  return cached(key, () => {
    const R = new Raw();
    const ow = w * 0.5, oh = h * 0.5, iw = ow - t, ih = oh - t;
    const z0 = -depth * 0.5, z1 = depth * 0.5;
    const O = [[-ow, -oh], [ow, -oh], [ow, oh], [-ow, oh]];
    const I = [[-iw, -ih], [iw, -ih], [iw, ih], [-iw, ih]];
    for (let i = 0; i < 4; i++) {
      const j = (i + 1) % 4;
      // Front face ring
      R.quad([O[i][0], O[i][1], z1], [O[j][0], O[j][1], z1],
        [I[j][0], I[j][1], z1], [I[i][0], I[i][1], z1]);
      // Back face ring
      R.quad([I[i][0], I[i][1], z0], [I[j][0], I[j][1], z0],
        [O[j][0], O[j][1], z0], [O[i][0], O[i][1], z0]);
      // Outer skin
      R.quad([O[i][0], O[i][1], z0], [O[j][0], O[j][1], z0],
        [O[j][0], O[j][1], z1], [O[i][0], O[i][1], z1]);
      // Inner skin (the visible cheek of the frame)
      R.quad([I[j][0], I[j][1], z0], [I[i][0], I[i][1], z0],
        [I[i][0], I[i][1], z1], [I[j][0], I[j][1], z1]);
    }
    return R.geo();
  });
}

/** Annular sector extruded along Z — arches, ferris rims, arcade ribs. */
function arcGeo(rIn0, rOut0, thick, a0, a1, seg = 14) {
  const rIn = qz(rIn0), rOut = qz(rOut0);
  const key = `arc|${rIn}|${rOut}|${thick.toFixed(2)}|${a0.toFixed(3)}|${a1.toFixed(3)}|${seg}`;
  return cached(key, () => {
    const R = new Raw();
    const z0 = -thick * 0.5, z1 = thick * 0.5;
    for (let i = 0; i < seg; i++) {
      const t0 = a0 + (a1 - a0) * (i / seg);
      const t1 = a0 + (a1 - a0) * ((i + 1) / seg);
      const c0 = Math.cos(t0), s0 = Math.sin(t0);
      const c1 = Math.cos(t1), s1 = Math.sin(t1);
      const oi0 = [rOut * c0, rOut * s0], oi1 = [rOut * c1, rOut * s1];
      const ii0 = [rIn * c0, rIn * s0], ii1 = [rIn * c1, rIn * s1];
      R.quad([oi0[0], oi0[1], z1], [oi1[0], oi1[1], z1], [oi1[0], oi1[1], z0], [oi0[0], oi0[1], z0]);
      R.quad([ii0[0], ii0[1], z0], [ii1[0], ii1[1], z0], [ii1[0], ii1[1], z1], [ii0[0], ii0[1], z1]);
      R.quad([ii0[0], ii0[1], z1], [ii1[0], ii1[1], z1], [oi1[0], oi1[1], z1], [oi0[0], oi0[1], z1]);
      R.quad([oi0[0], oi0[1], z0], [oi1[0], oi1[1], z0], [ii1[0], ii1[1], z0], [ii0[0], ii0[1], z0]);
    }
    // End caps
    for (const [ang, flip] of [[a0, true], [a1, false]]) {
      const c = Math.cos(ang), s = Math.sin(ang);
      const A = [rIn * c, rIn * s, z0], B = [rOut * c, rOut * s, z0];
      const C = [rOut * c, rOut * s, z1], D = [rIn * c, rIn * s, z1];
      if (flip) R.quad(D, C, B, A); else R.quad(A, B, C, D);
    }
    return R.geo();
  });
}

/**
 * Tube along a polyline with a fixed world-up reference frame. Used for wires,
 * ropes, washing lines and handrails — anything that sags.
 */
function tubeGeo(pts, radius, sides = 4) {
  const R = new Raw();
  const n = pts.length;
  if (n < 2) return R.geo();
  const ring = [];
  for (let i = 0; i < sides; i++) {
    const a = (i / sides) * TAU;
    ring.push([Math.cos(a), Math.sin(a)]);
  }
  const prev = [];
  const dir = new THREE.Vector3();
  const up = new THREE.Vector3(0, 1, 0);
  const sx = new THREE.Vector3(), sy = new THREE.Vector3();
  const rings = [];
  for (let i = 0; i < n; i++) {
    const a = pts[Math.max(0, i - 1)], b = pts[Math.min(n - 1, i + 1)];
    dir.set(b.x - a.x, b.y - a.y, b.z - a.z).normalize();
    sx.crossVectors(dir, up);
    if (sx.lengthSq() < 1e-6) sx.set(1, 0, 0);
    sx.normalize();
    sy.crossVectors(sx, dir).normalize();
    const row = [];
    for (let k = 0; k < sides; k++) {
      row.push([
        pts[i].x + (sx.x * ring[k][0] + sy.x * ring[k][1]) * radius,
        pts[i].y + (sx.y * ring[k][0] + sy.y * ring[k][1]) * radius,
        pts[i].z + (sx.z * ring[k][0] + sy.z * ring[k][1]) * radius,
      ]);
    }
    rings.push(row);
  }
  for (let i = 0; i < n - 1; i++) {
    for (let k = 0; k < sides; k++) {
      const k2 = (k + 1) % sides;
      R.quad(rings[i][k], rings[i][k2], rings[i + 1][k2], rings[i + 1][k]);
    }
  }
  prev.length = 0;
  return R.geo();
}

/** Catenary-ish sag between two points. */
function sagPath(ax, ay, az, bx, by, bz, sag, n = 10, out) {
  const pts = out || [];
  pts.length = 0;
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const s = Math.sin(t * PI);
    pts.push(new THREE.Vector3(
      lerp(ax, bx, t),
      lerp(ay, by, t) - sag * s,
      lerp(az, bz, t),
    ));
  }
  return pts;
}

// ---------------------------------------------------------------------------
// Merged-geometry accumulator
// ---------------------------------------------------------------------------

const _ident = new THREE.Matrix4();
const _nmLocal = new THREE.Matrix3();
const _nmWorld = new THREE.Matrix3();
const _pv = new THREE.Vector3();
const _nv = new THREE.Vector3();
const _tintCol = new THREE.Color();

/**
 * Growable position/normal/uv/colour streams. `add()` bakes a part geometry
 * through a local (part → building) and a world (building → island) matrix,
 * generating box-projected UVs in the BUILDING frame.
 */
class MeshBuf {
  constructor(cap = 2048) {
    this.n = 0;
    this.cap = cap;
    this.pos = new Float32Array(cap * 3);
    this.nor = new Float32Array(cap * 3);
    this.uv = new Float32Array(cap * 2);
    this.col = new Float32Array(cap * 3);
  }

  _ensure(extra) {
    const need = this.n + extra;
    if (need <= this.cap) return;
    let cap = this.cap;
    while (cap < need) cap *= 2;
    const p = new Float32Array(cap * 3); p.set(this.pos.subarray(0, this.n * 3)); this.pos = p;
    const nn = new Float32Array(cap * 3); nn.set(this.nor.subarray(0, this.n * 3)); this.nor = nn;
    const u = new Float32Array(cap * 2); u.set(this.uv.subarray(0, this.n * 2)); this.uv = u;
    const c = new Float32Array(cap * 3); c.set(this.col.subarray(0, this.n * 3)); this.col = c;
    this.cap = cap;
  }

  /**
   * @param geo   non-indexed source geometry
   * @param local part → building matrix (may be null)
   * @param world building → world matrix, RIGID only (may be null)
   * @param color linear THREE.Color
   * @param tile  metres per texture tile; 0 keeps the source UVs
   * @param tint  optional (x,y,z in building space) → THREE.Color
   * @param uvS   when tile === 0, multiplies the source UVs
   */
  add(geo, local, world, color, tile = 2, tint = null, uvS = 1, uvT = 1) {
    const pa = geo.attributes.position.array;
    const na = geo.attributes.normal.array;
    const ua = geo.attributes.uv ? geo.attributes.uv.array : null;
    const count = geo.attributes.position.count;
    this._ensure(count);
    const L = local || _ident;
    _nmLocal.getNormalMatrix(L);
    const hasW = !!world;
    if (hasW) _nmWorld.setFromMatrix4(world);
    const invTile = tile > 0 ? 1 / tile : 0;
    let o3 = this.n * 3, o2 = this.n * 2;
    const P = this.pos, N = this.nor, U = this.uv, C = this.col;
    for (let i = 0; i < count; i++) {
      const i3 = i * 3;
      _pv.set(pa[i3], pa[i3 + 1], pa[i3 + 2]).applyMatrix4(L);
      _nv.set(na[i3], na[i3 + 1], na[i3 + 2]).applyMatrix3(_nmLocal).normalize();
      const lx = _pv.x, ly = _pv.y, lz = _pv.z;

      let u, v;
      if (invTile > 0) {
        const ax = Math.abs(_nv.x), ay = Math.abs(_nv.y), az = Math.abs(_nv.z);
        if (ay >= ax && ay >= az) { u = lx * invTile; v = lz * invTile; }
        else if (ax >= az) { u = lz * invTile; v = ly * invTile; }
        else { u = lx * invTile; v = ly * invTile; }
      } else if (ua) {
        const i2 = i * 2;
        u = ua[i2] * uvS; v = ua[i2 + 1] * uvT;
      } else { u = 0; v = 0; }

      let r = color.r, g = color.g, b = color.b;
      if (tint) {
        const t = tint(lx, ly, lz, _tintCol);
        r *= t.r; g *= t.g; b *= t.b;
      }

      if (hasW) { _pv.applyMatrix4(world); _nv.applyMatrix3(_nmWorld).normalize(); }

      P[o3] = _pv.x; P[o3 + 1] = _pv.y; P[o3 + 2] = _pv.z;
      N[o3] = _nv.x; N[o3 + 1] = _nv.y; N[o3 + 2] = _nv.z;
      C[o3] = r; C[o3 + 1] = g; C[o3 + 2] = b;
      U[o2] = u; U[o2 + 1] = v;
      o3 += 3; o2 += 2;
    }
    this.n += count;
  }

  get empty() { return this.n === 0; }

  build() {
    if (this.n === 0) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos.slice(0, this.n * 3), 3));
    g.setAttribute('normal', new THREE.BufferAttribute(this.nor.slice(0, this.n * 3), 3));
    g.setAttribute('uv', new THREE.BufferAttribute(this.uv.slice(0, this.n * 2), 2));
    g.setAttribute('color', new THREE.BufferAttribute(this.col.slice(0, this.n * 3), 3));
    g.computeBoundingSphere();
    g.computeBoundingBox();
    return g;
  }
}

/** Collects instance transforms for one InstancedMesh. */
class InstBuf {
  constructor() { this.m = []; this.c = []; }
  push(mat, col) { this.m.push(mat.clone()); this.c.push(col ? col.clone() : null); }
  get length() { return this.m.length; }
}

// ---------------------------------------------------------------------------
// Scratch — reused during construction only (this module allocates nothing per
// frame; the build path is allowed to, and does, allocate).
// ---------------------------------------------------------------------------

const M = new THREE.Matrix4();
const M2 = new THREE.Matrix4();
const Q = new THREE.Quaternion();
const V = new THREE.Vector3();
const V2 = new THREE.Vector3();
const E = new THREE.Euler();
const _up = new THREE.Vector3(0, 1, 0);
const _mRotY90 = new THREE.Matrix4().makeRotationY(PI * 0.5);

/** Compose a TRS matrix into `M` (or a supplied target) and return it. */
function trs(px, py, pz, rx, ry, rz, sx, sy, sz, out) {
  const m = out || M;
  E.set(rx, ry, rz);
  Q.setFromEuler(E);
  V.set(px, py, pz);
  V2.set(sx, sy, sz);
  return m.compose(V, Q, V2);
}

// ---------------------------------------------------------------------------
// TownSystem
// ---------------------------------------------------------------------------

export class TownSystem {
  constructor({ scene, collision, heightfield, network, rng, quality, camera } = {}) {
    this.scene = scene || null;
    this.tri = (collision && collision.tri) || null;
    this.colliders = (collision && collision.colliders) || null;
    this.heightfield = heightfield || null;
    this.network = network || null;
    this.rng = rng || makeRng('town');
    this.quality = quality || 'high';
    this.camera = camera || null;

    this.budget = budget();
    this.root = new THREE.Group();
    this.root.name = 'town';
    if (this.scene) this.scene.add(this.root);

    /** Everything we must free in dispose(). */
    this._geoms = [];
    this._ownMats = [];
    this._colliderIds = [];
    this._triGroups = [];

    /** Named camera framings, published for the preview page and photo mode. */
    this.cameras = {};
    /** Animated pieces, ticked in update(). */
    this._spinners = [];
    this._flickers = [];
    /** Per-block detail groups toggled by distance. */
    this._blocks = [];
    /** The ferris wheel is deliberately separable — powerplay.js breaks it off. */
    this.ferrisWheel = null;
    this.landmarks = {};

    this._elapsed = 0;
    this._lodTimer = 0;

    this._mats = this._makeMaterials();
    this._layout();
    this._buildStreets();
    this._buildBuildings();
    this._buildLandmarks();
    this._buildClutter();
    this._finishGeometry();
    this._makeCameras();

    // Our pads and lanes were carved after world.js already baked the field;
    // re-bake so ground queries agree with what we just built on.
    if (this.heightfield && this.heightfield.finalize && this._carved) {
      this.heightfield.finalize();
    }
  }

  // -------------------------------------------------------------------------
  // Materials
  // -------------------------------------------------------------------------

  _makeMaterials() {
    const white = new THREE.Color(1, 1, 1);
    const anis = { };
    const mk = (o) => createToonMaterial(o);
    const m = {};

    // SHADE TUNING — read this before changing a number.
    //
    // A cream plaster wall in open shade is still CREAM. It loses value and
    // drifts a few degrees toward the sky's violet; it does not become a violet
    // wall. `shadeTint` is the hue rotation toward TOON_GLOBALS.shadowTint and
    // the shader already multiplies it by up to 1.3 inside a cast shadow, so
    // anything above ~0.3 here turns a sunlit Mediterranean street into a
    // twilight one. Paired with a shallow `shadeDark` (the shade band keeps
    // ~2/3 of its value) this is the two-value poster reading Oga uses: the
    // separation is carried by HUE and by the warm terminator glow, not by
    // dropping the shadow into the floor.
    const WALL_SHADE = { shadeSat: 1.14, shadeTint: 0.25, shadeDark: 0.66 };

    m.wall = mk({
      color: white, map: Tex.get('plaster', anis), vertexColors: true,
      steps: 3, roughness: 0.9, rimStrength: 0.55, ...WALL_SHADE,
      wrapGlow: 0.3,
    });
    m.wallPink = mk({
      color: white, map: Tex.get('plasterPink'), vertexColors: true,
      steps: 3, roughness: 0.9, rimStrength: 0.55, ...WALL_SHADE,
      wrapGlow: 0.3,
    });
    m.brick = mk({
      color: white, map: Tex.get('brick'), vertexColors: true,
      steps: 3, roughness: 0.95, rimStrength: 0.45,
      shadeSat: 1.12, shadeTint: 0.22, shadeDark: 0.64,
    });
    m.wood = mk({
      color: white, map: Tex.get('woodPlank'), vertexColors: true,
      steps: 3, roughness: 0.86, rimStrength: 0.5,
      shadeSat: 1.1, shadeTint: 0.22, shadeDark: 0.64,
    });
    // shadeDark is lifted on everything that meets the sky: a cel-shaded roof
    // slope facing away from a low sun reads as a black hole at the default.
    m.roofTile = mk({
      color: white, map: Tex.get('roofTile'), vertexColors: true,
      steps: 3, roughness: 0.88, rimStrength: 0.85,
      shadeSat: 1.2, shadeTint: 0.26, shadeDark: 0.68, wrapGlow: 0.32,
    });
    m.roofMetal = mk({
      color: white, map: Tex.get('roofMetal'), vertexColors: true,
      steps: 3, roughness: 0.55, specular: 0.35, rimStrength: 0.95,
      shadeSat: 1.1, shadeTint: 0.26, shadeDark: 0.66,
    });
    m.stone = mk({
      color: white, map: Tex.get('cobble'), vertexColors: true,
      steps: 3, roughness: 0.95, rimStrength: 0.4,
      shadeSat: 1.1, shadeTint: 0.2, shadeDark: 0.66,
    });
    // Street ribbons are generated from centrelines whose winding flips with
    // the direction of travel — double-sided is the honest fix, and the ground
    // never shows a back face to the camera anyway.
    // The carriageway is the single largest surface in every street-level shot.
    // A cast shadow lying across it is therefore the biggest block of colour in
    // the frame, so its shade gets the gentlest treatment of anything here —
    // enough hue shift to read as shade, not enough to read as a blue carpet.
    m.stoneGround = mk({
      color: white, map: Tex.get('cobble'), vertexColors: true,
      steps: 3, roughness: 0.96, rimStrength: 0.3,
      shadeSat: 1.06, shadeTint: 0.17, shadeDark: 0.70,
      side: THREE.DoubleSide,
    });
    m.rock = mk({
      color: white, map: Tex.get('rock'), vertexColors: true,
      steps: 3, roughness: 0.98, rimStrength: 0.42,
      shadeSat: 1.1, shadeTint: 0.24, shadeDark: 0.64,
    });
    m.trim = mk({
      color: white, vertexColors: true,
      steps: 3, roughness: 0.7, rimStrength: 0.65,
      shadeSat: 1.14, shadeTint: 0.24, shadeDark: 0.66,
    });
    m.metal = mk({
      color: white, map: Tex.get('metalPlate'), vertexColors: true,
      steps: 3, roughness: 0.45, specular: 0.5, rimStrength: 0.9,
    });
    // Glazing MUST be transparent. Every window in this file is built as a
    // reveal with a frame, a pane, and then a lit room, a curtain or a shelf of
    // goods set further back — and an opaque pane throws all of it away and
    // leaves the town punched with black rectangles. 0.34 is low enough that
    // the interior reads clearly and high enough that the pane still catches a
    // cool sky tint and its own specular. depthWrite off so a pane can never
    // occlude the very thing it is supposed to be revealing.
    m.glass = mk({
      color: white, vertexColors: true,
      steps: 2, roughness: 0.18, specular: 1.6, rimStrength: 1.5,
      rimColor: '#dff0ff', shadeDark: 0.78, shadeTint: 0.2,
      transparent: true, opacity: 0.34, depthWrite: false,
    });
    // Three warm interior lamps, set back inside the reveal so the glow has
    // somewhere to come FROM. Separate materials rather than a vertex-colour
    // emissive because emissive does not read vertex colour.
    m.glowWarm = mk({
      color: lin('#7a4a26'), emissive: lin('#ffcf87'), emissiveIntensity: 2.4,
      steps: 2, rimStrength: 0.2, outline: false,
    });
    m.glowAmber = mk({
      color: lin('#7d3f1e'), emissive: lin('#ff9d5c'), emissiveIntensity: 2.1,
      steps: 2, rimStrength: 0.2, outline: false,
    });
    m.glowCool = mk({
      color: lin('#4a5470'), emissive: lin('#cfe6ff'), emissiveIntensity: 1.5,
      steps: 2, rimStrength: 0.2, outline: false,
    });
    m.glowFlicker = mk({
      color: lin('#7a4a26'), emissive: lin('#ffd9a0'), emissiveIntensity: 2.2,
      steps: 2, rimStrength: 0.2, outline: false, cache: false,
    });
    this._flickerMat = m.glowFlicker;

    m.fabric = mk({
      color: white, map: Tex.get('awningStripe'), vertexColors: true,
      steps: 3, roughness: 0.94, side: THREE.DoubleSide, rimStrength: 0.9,
      wind: 0.22, windScale: 2.4,
    });
    m.cloth = mk({
      color: white, map: Tex.get('fabric'), vertexColors: true,
      steps: 3, roughness: 0.96, side: THREE.DoubleSide, rimStrength: 0.95,
      wind: 0.75, windScale: 3.2,
    });
    m.sign = mk({
      color: white, map: Tex.get('signKanji'), vertexColors: true,
      steps: 3, roughness: 0.8, side: THREE.DoubleSide, rimStrength: 0.7,
    });
    m.paper = mk({
      color: white, map: Tex.get('lanternPaper'), vertexColors: true,
      steps: 2, roughness: 0.9, emissive: lin('#ff8a3d'), emissiveIntensity: 0.85,
      rimStrength: 1.0,
    });
    m.shoji = mk({
      color: white, map: Tex.get('shoji'), vertexColors: true,
      steps: 2, roughness: 0.95, emissive: lin('#ffcf87'), emissiveIntensity: 0.45,
      side: THREE.DoubleSide,
    });
    // The inside of a reveal is dim, not black — it still catches sky bounce.
    m.dark = mk({
      color: white, vertexColors: true,
      steps: 2, roughness: 1.0, rimStrength: 0.3, shadeDark: 0.72,
    });
    m.leaf = createFoliageToonMaterial({
      color: white, map: Tex.get('leafCluster'), alphaMap: Tex.get('leafAlpha'),
      alphaTest: 0.42, vertexColors: true, wind: 0.9, windScale: 1.6,
    });
    // Light shafts inside the arcade. Additive, unlit — it is light, not a
    // surface, so the cel shader would be exactly wrong here.
    m.shaft = new THREE.MeshBasicMaterial({
      color: lin('#ffe9c0'), transparent: true, opacity: 0.16,
      blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide,
      vertexColors: true, toneMapped: true, fog: false,
    });
    this._ownMats.push(m.shaft);

    return m;
  }

  /** Bucket → material, used when a wall kind names its bucket. */
  _bucketMat(b) {
    return this._mats[b] || this._mats.wall;
  }

  // -------------------------------------------------------------------------
  // Terrain helpers
  // -------------------------------------------------------------------------

  _ground(x, z) {
    const hf = this.heightfield;
    if (hf && hf.height) {
      const h = hf.height(x, z);
      return Number.isFinite(h) ? h : 0;
    }
    return 0;
  }

  _slope(x, z) {
    const hf = this.heightfield;
    if (hf && hf.slope) return hf.slope(x, z);
    const d = 3;
    const a = this._ground(x - d, z), b = this._ground(x + d, z);
    const c = this._ground(x, z - d), e = this._ground(x, z + d);
    return clamp01(Math.hypot(b - a, e - c) / (2 * d) * 1.5);
  }

  /**
   * True when a `radius` footprint centred at (x,z) touches any road corridor.
   *
   * `_onRoad`'s `pad` widens the corridor, so passing the footprint radius as
   * the pad is exactly a circle-against-corridor test for a straight segment.
   * The four extra ring samples cover bends and junctions, where the nearest
   * segment's lateral distance understates the overlap. Generation-time only.
   */
  _footprintOnRoad(x, z, radius) {
    if (this._onRoad(x, z, radius)) return true;
    if (radius <= 0) return false;
    for (let k = 0; k < 4; k++) {
      const a = (k / 4) * TAU;
      if (this._onRoad(x + Math.cos(a) * radius, z + Math.sin(a) * radius, 0)) return true;
    }
    return false;
  }

  /**
   * Flattest spot within `r` of (x,z) that is at least `minY` above the sea and
   * whose `clear`-radius footprint does not sit on a road.
   *
   * The road test is not decoration. Roads are the flattest ground on the
   * island BY CONSTRUCTION — `roads.js` grades them dead level — so a search
   * that minimises slope is actively ATTRACTED to the carriageway. Every
   * landmark placed through here used to march onto the nearest street: the
   * greenhouses ended up straddling T16 forty metres from the spawn point.
   * Rejecting the corridor first is what makes "flattest" mean flat GROUND
   * rather than "the road".
   *
   * If nothing in range is clear we fall back to the old slope-only pick rather
   * than dropping the landmark — losing a building is worse than a tight fit,
   * and the caller can still skip individual pieces.
   */
  _flatSpotNear(x, z, r, minY = 2.0, steps = 9, clear = 0) {
    let bx = x, bz = z, best = Infinity;
    let fx = x, fz = z, fbest = Infinity;
    for (let i = 0; i < steps; i++) {
      for (let j = 0; j < steps; j++) {
        const px = x + (i / (steps - 1) - 0.5) * 2 * r;
        const pz = z + (j / (steps - 1) - 0.5) * 2 * r;
        const y = this._ground(px, pz);
        if (y < minY) continue;
        const s = this._slope(px, pz) + Math.hypot(px - x, pz - z) * 0.0022;
        if (s < fbest) { fbest = s; fx = px; fz = pz; }
        if (clear > 0 && this._footprintOnRoad(px, pz, clear)) continue;
        if (s < best) { best = s; bx = px; bz = pz; }
      }
    }
    if (best === Infinity) { bx = fx; bz = fz; }
    return { x: bx, z: bz, y: this._ground(bx, bz) };
  }

  /** Highest spot in an annulus around (x,z) — for the observatory. */
  _highSpotNear(x, z, rMin, rMax, steps = 26) {
    let bx = x + rMax, bz = z, best = -Infinity;
    for (let i = 0; i < steps; i++) {
      const a = (i / steps) * TAU;
      for (let k = 0; k <= 5; k++) {
        const r = lerp(rMin, rMax, k / 5);
        const px = x + Math.cos(a) * r, pz = z + Math.sin(a) * r;
        const y = this._ground(px, pz) - this._slope(px, pz) * 26;
        if (y > best) { best = y; bx = px; bz = pz; }
      }
    }
    return { x: bx, z: bz, y: this._ground(bx, bz) };
  }

  /** March inland from the sea until the ground clears `minY`. */
  _shoreX(z, fromX = -880, toX = -430, minY = 2.4) {
    for (let x = fromX; x < toX; x += 1.5) {
      if (this._ground(x, z) > minY) return x;
    }
    return toX;
  }

  /**
   * Half-width of the ground `roads.js` actually re-grades for a carriageway of
   * this width — shelf + shoulder + carve pad, NOT the carriageway.
   *
   * This distinction is the whole reason H01 used to sit under 2.65 m of
   * hillside. `heightfield.carveRoad` accumulates a weighted MEAN of every
   * carve that touches a cell, so a town street whose corridor overlaps the
   * highway's does not sit next to the highway — it averages the highway's own
   * terrace away, and the road mesh is then left buried under the ground it
   * used to stand on. Anything of ours that grades ground must clear this, not
   * merely clear the painted lanes.
   */
  _roadCorridorHalf(width) {
    return (width || 12) * 0.5 + 5.43;
  }

  /**
   * Signed distance from (x,z) out to the nearest road's KERB, in metres.
   * Negative means the point is on the carriageway. `Infinity` when there is no
   * road network to ask (the town must still build headless).
   */
  _roadClearance(x, z) {
    const net = this.network;
    if (!net || !net.nearest) return Infinity;
    try {
      const n = net.nearest(x, z, this._nearScratch || (this._nearScratch = {}));
      if (!n || n.lateral === undefined) return Infinity;
      return Math.abs(n.lateral) - (n.width || 12) * 0.5;
    } catch {
      return Infinity;
    }
  }

  /** True when a real road already occupies this point (so we must not build). */
  _onRoad(x, z, pad = 3.5) {
    const net = this.network;
    if (!net || !net.nearest) return false;
    try {
      const n = net.nearest(x, z, this._nearScratch || (this._nearScratch = {}));
      if (!n) return false;
      const w = this._roadCorridorHalf(n.width) + pad;
      return Math.abs(n.lateral === undefined ? 999 : n.lateral) < w;
    } catch {
      return false;
    }
  }

  _carveFlat(x, z, r, y, blend = 3.0) {
    const hf = this.heightfield;
    if (!hf || !hf.carveFlat) return;
    hf.carveFlat(x, z, r, y, blend);
    this._carved = true;
  }

  _carveRoad(pts, width, blend = 7) {
    const hf = this.heightfield;
    if (!hf || !hf.carveRoad) return;
    hf.carveRoad(pts, width, blend);
    this._carved = true;
  }

  /**
   * Carve a street corridor, tapering it shut as it approaches a real road.
   *
   * `carveRoad` iterates its polyline segment by segment and accumulates, so
   * carving each segment separately with its own width/blend is exactly
   * equivalent to one fat call — except that we can now shrink the corridor
   * where there is no room for it. A cross street may therefore run all the way
   * up to the corniche kerb and T into it, while its GRADING stops short of the
   * highway's own shelf and never enters the weighted mean that would flatten
   * the highway out from under its mesh.
   */
  _carveStreet(line, width, blend) {
    const hf = this.heightfield;
    if (!hf || !hf.carveRoad) return;
    const pair = this._carvePair || (this._carvePair = [
      new THREE.Vector3(), new THREE.Vector3(),
    ]);
    for (let i = 0; i < line.length - 1; i++) {
      const a = line[i], b = line[i + 1];
      // Ground we are allowed to touch, measured from the kerb of the nearest
      // road, with 2 m of margin so the road's own shoulder stays untouched.
      const room = Math.min(
        this._roadClearance(a.x, a.z),
        this._roadClearance(b.x, b.z),
        this._roadClearance((a.x + b.x) * 0.5, (a.z + b.z) * 0.5),
      ) - 2.0;
      if (room <= 1.0) continue;                 // hard against a road: mesh only
      const w = Math.min(width, Math.max(2, room * 1.1));
      const bl = Math.min(blend, Math.max(0.5, room - w * 0.5));
      pair[0].copy(a); pair[1].copy(b);
      hf.carveRoad(pair, w, bl);
      this._carved = true;
    }
  }

  // -------------------------------------------------------------------------
  // Layout — streets first, everything else hangs off them
  // -------------------------------------------------------------------------

  _layout() {
    const R = this.rng.fork('layout');
    this.rngLayout = R;

    // Average shoreline over the town's stretch of coast, then the quay 15 m in.
    let sum = 0, n = 0;
    for (let z = TOWN.zFrom; z <= TOWN.zTo; z += 25) { sum += this._shoreX(z); n++; }
    const shore = n ? sum / n : -786;
    this.shoreX = shore;
    const quayX = shore + 16;

    // Shore-parallel lane POSITIONS are searched, not spaced.
    //
    // They used to be a fixed 57 m pitch off the quay, which walked ns2 straight
    // down the middle of the coast highway and ns3 within a metre of T01. The
    // street carve then averaged those roads' terraces away and left up to
    // 2.65 m of hillside standing in H01's carriageway — an invisible wall at
    // highway speed. Each lane now has to clear every road corridor over the
    // whole length of the town before it is accepted; the upper town simply
    // starts on the far side of the corniche, which is what a real seaside town
    // does anyway.
    const laneReach = (TOWN.streetWidth + 2.5) * 0.5 + 9;   // this street's carve
    const laneXs = [quayX];
    {
      const limit = quayX + (TOWN.streetCount - 1) * TOWN.streetGap + 170;
      let x = quayX + TOWN.streetGap;
      while (laneXs.length < TOWN.streetCount && x < limit) {
        if (this._laneClear(x, laneReach)) { laneXs.push(x); x += TOWN.streetGap; }
        else x += 3;
      }
      // Never fail to produce a town: if the search ran out of island, fall back
      // to the plain pitch off the last lane we did accept.
      while (laneXs.length < TOWN.streetCount) {
        laneXs.push(laneXs[laneXs.length - 1] + TOWN.streetGap);
      }
    }

    /** Shore-parallel streets, seaward → inland. */
    this.streets = [];
    for (let i = 0; i < TOWN.streetCount; i++) {
      const x0 = laneXs[i];
      const phase = R.range(0, TAU);
      const amp = i === 0 ? 2.0 : R.range(2.2, 5.0);
      const pts = [];
      for (let z = TOWN.zFrom - 30; z <= TOWN.zTo + 30; z += 12) {
        const wander = amp * Math.sin(z * 0.0105 + phase) + amp * 0.45 * Math.sin(z * 0.029 - phase);
        pts.push(new THREE.Vector3(x0 + wander, 0, z));
      }
      this.streets.push({
        id: 'ns' + i,
        axis: 'ns',
        rank: i,
        pts,
        width: i === 0 ? 13.5 : (i === 1 ? TOWN.streetWidth : TOWN.streetWidth - 0.8),
        commercial: i === 1 || i === 2 || i === 3,
        x0,
      });
    }

    /** Cross streets, running inland from the quay. */
    this.crossZ = [];
    const inlandEnd = laneXs[laneXs.length - 1] + 26;
    let z = TOWN.zFrom + 8;
    while (z < TOWN.zTo) {
      this.crossZ.push(z);
      const phase = R.range(0, TAU);
      const pts = [];
      for (let x = quayX - 9; x <= inlandEnd; x += 11) {
        pts.push(new THREE.Vector3(x, 0, z + 2.6 * Math.sin(x * 0.017 + phase)));
      }
      const alley = R.chance(0.34);
      this.streets.push({
        id: 'ew' + this.crossZ.length,
        axis: 'ew',
        rank: 10,
        pts,
        width: alley ? TOWN.alleyWidth : TOWN.streetWidth - 1.2,
        commercial: false,
        alley,
        z0: z,
      });
      z += R.range(58, 84);
    }

    // Nothing the town lays down may cross a road. Cut every street into the
    // runs that stay off the carriageway; a cross street that met the corniche
    // now T-junctions into it from each side instead of running over it.
    this._trimStreetsOffRoads();

    // The arcade takes the surviving cross-street run nearest the town centre:
    // it is the one a driver is most likely to be funnelled down. Picked AFTER
    // the trim so the arches can never be asked to span a length of street that
    // was cut away.
    let arcadeStreet = null, bestD = Infinity;
    for (const s of this.streets) {
      if (s.axis !== 'ew') continue;
      const span = Math.abs(s.pts[s.pts.length - 1].x - s.pts[0].x);
      if (span < 60) continue;
      const d = Math.abs(s.z0 - (TOWN.cz + 20));
      if (d < bestD) { bestD = d; arcadeStreet = s; }
    }
    if (arcadeStreet) {
      this.arcadeZ = arcadeStreet.z0;
      arcadeStreet.width = 12.5;
      arcadeStreet.alley = false;
      arcadeStreet.arcade = true;
      arcadeStreet.commercial = true;
      arcadeStreet.rank = 1;
      const ax0 = Math.min(arcadeStreet.pts[0].x, arcadeStreet.pts[arcadeStreet.pts.length - 1].x);
      const ax1 = Math.max(arcadeStreet.pts[0].x, arcadeStreet.pts[arcadeStreet.pts.length - 1].x);
      this.arcadeX0 = ax0 + 12;
      this.arcadeX1 = Math.min(ax1 - 12, ax0 + 12 + TOWN.streetGap * 1.6);
    } else {
      this.arcadeZ = this.crossZ.length ? this.crossZ[0] : TOWN.cz;
      this.arcadeX0 = quayX + TOWN.streetGap * 0.62;
      this.arcadeX1 = quayX + TOWN.streetGap * 2.15;
    }

    this.quayX = quayX;
    this.inlandEnd = inlandEnd;

    // A harbour is a flat apron at water level, not a bank. Pin the quay street
    // to one height and let carveRoad cut the terrace for it; without this the
    // docks end up stranded halfway up a cliff.
    let qy = 0, qn = 0;
    for (let z = TOWN.zFrom; z <= TOWN.zTo; z += 25) { qy += this._ground(quayX, z); qn++; }
    this.quayY = clamp(qn ? qy / qn : 4, 3.2, 5.6);
  }

  /**
   * True when a shore-parallel lane at this x — wander included — keeps its
   * whole carve clear of every road corridor down the length of the town.
   */
  _laneClear(x, reach) {
    if (!this.network || !this.network.nearest) return true;
    // The lane wanders by at most 1.45 * amp, amp <= 5.0 (see the street loop).
    const WANDER = 7.3;
    for (let z = TOWN.zFrom - 30; z <= TOWN.zTo + 30; z += 8) {
      if (this._onRoad(x, z, reach)) return false;
      if (this._onRoad(x - WANDER, z, reach)) return false;
      if (this._onRoad(x + WANDER, z, reach)) return false;
    }
    return true;
  }

  /**
   * Cut every street into the contiguous runs that stay off the carriageway.
   *
   * A run that is too short to be a street is dropped outright — deleting a
   * 20 m stub is the right answer, and the alternative (letting the ribbon and
   * its carve run over a highway) is what buried H01. `this.streets[0]` is
   * always the quay, so it is never allowed to disappear.
   */
  _trimStreetsOffRoads() {
    if (!this.network || !this.network.nearest) return;
    const KEEP = 2.0;         // metres of clear ground we insist on past the kerb
    const MIN_PTS = 5;
    const out = [];
    for (const s of this.streets) {
      const runs = [];
      let cur = null;
      for (const p of s.pts) {
        if (this._roadClearance(p.x, p.z) < KEEP) { cur = null; continue; }
        if (!cur) { cur = []; runs.push(cur); }
        cur.push(p);
      }
      const kept = runs.filter((r) => r.length >= MIN_PTS);
      if (!kept.length) {
        // The quay is the town's spine and the docks hang off it — if it somehow
        // fouls a road, keep it whole and let the tapered carve sort the grading.
        if (s.rank === 0) out.push(s);
        continue;
      }
      for (let i = 0; i < kept.length; i++) {
        if (i === 0) { s.pts = kept[0]; out.push(s); continue; }
        out.push({ ...s, id: s.id + '_' + i, pts: kept[i] });
      }
    }
    this.streets = out;
  }

  /** Lateral offset of a street's centreline at a given position along it. */
  _streetAt(s, t, out) {
    const pts = s.pts;
    const f = clamp01(t) * (pts.length - 1);
    const i = Math.min(pts.length - 2, Math.floor(f));
    const u = f - i;
    const a = pts[i], b = pts[i + 1];
    out.pos.set(lerp(a.x, b.x, u), 0, lerp(a.z, b.z, u));
    out.dir.set(b.x - a.x, 0, b.z - a.z).normalize();
    out.right.set(-out.dir.z, 0, out.dir.x);
    return out;
  }

  // -------------------------------------------------------------------------
  // Street surfaces, kerbs and sidewalks
  // -------------------------------------------------------------------------

  _buildStreets() {
    const bufRoad = new MeshBuf(8192);
    const bufWalk = new MeshBuf(8192);
    const bufKerb = new MeshBuf(4096);
    // Warm grey setts, not blue-grey: the carriageway sits under a warm key and
    // is the value anchor the whole street is read against. Anything cooler
    // than this drags the entire frame toward dusk.
    const cobbleCol = tintFor('#8b8288', MAP_AVG.cobble);
    const walkCol = tintFor('#c6bca6', MAP_AVG.cobble);
    const kerbCol = tintFor('#ded3c0', MAP_AVG.cobble);
    const R = this.rng.fork('streets');

    // Carve the lanes flat first so the ribbon we lay matches the ground.
    for (const s of this.streets) {
      const line = [];
      const quay = s.rank === 0;
      for (const p of s.pts) {
        line.push(new THREE.Vector3(p.x, quay ? this.quayY : this._ground(p.x, p.z), p.z));
      }
      // Smooth the profile hard: a street that follows every terrain wobble is
      // both ugly and a car-launching ramp.
      if (!quay) {
        for (let pass = 0; pass < 8; pass++) {
          for (let i = 1; i < line.length - 1; i++) {
            line[i].y = (line[i - 1].y + line[i].y * 2 + line[i + 1].y) * 0.25;
          }
        }
      }
      s.line = line;
      // The quay carve is deliberately fat: it is cutting the whole dock apron
      // down to water level, not just a lane.
      this._carveStreet(line, quay ? s.width + 44 : s.width + 2.5, quay ? 16 : 9);
    }

    const raw = new Raw();
    for (const s of this.streets) {
      const L = s.line;
      const hw = s.width * 0.5;
      const walk = s.alley ? 0.9 : TOWN.sidewalk;
      const yBias = s.axis === 'ew' ? 0.014 : 0.0;
      for (let i = 0; i < L.length - 1; i++) {
        const a = L[i], b = L[i + 1];
        const dx = b.x - a.x, dz = b.z - a.z;
        const dl = Math.hypot(dx, dz) || 1;
        const rx = -dz / dl, rz = dx / dl;
        const uy = 0.045 + yBias;
        // Carriageway
        raw.p.length = 0; raw.n.length = 0; raw.u.length = 0;
        raw.quadUp(
          [a.x - rx * hw, a.y + uy, a.z - rz * hw],
          [b.x - rx * hw, b.y + uy, b.z - rz * hw],
          [b.x + rx * hw, b.y + uy, b.z + rz * hw],
          [a.x + rx * hw, a.y + uy, a.z + rz * hw],
        );
        // 1.45 m per tile: a sett reads at roughly 18 cm, which is what stops
        // the foreground of a driver's-eye shot looking like crazy paving.
        bufRoad.add(raw.geo(), null, null, cobbleCol, 1.45);

        // Sidewalks + kerb faces, broken at junctions so corners stay open.
        if (!s.alley && !this._nearJunction(a.x, a.z, s)) {
          for (const sgn of [-1, 1]) {
            const o0 = hw * sgn, o1 = (hw + walk) * sgn;
            const wy = a.y + 0.155 + yBias;
            const wy2 = b.y + 0.155 + yBias;
            raw.p.length = 0; raw.n.length = 0; raw.u.length = 0;
            raw.quadUp(
              [a.x + rx * o0, wy, a.z + rz * o0],
              [b.x + rx * o0, wy2, b.z + rz * o0],
              [b.x + rx * o1, wy2, b.z + rz * o1],
              [a.x + rx * o1, wy, a.z + rz * o1],
            );
            bufWalk.add(raw.geo(), null, null, walkCol, 1.5);
            // Kerb face
            raw.p.length = 0; raw.n.length = 0; raw.u.length = 0;
            raw.quad(
              [a.x + rx * o0, a.y + uy, a.z + rz * o0],
              [b.x + rx * o0, b.y + uy, b.z + rz * o0],
              [b.x + rx * o0, wy2, b.z + rz * o0],
              [a.x + rx * o0, wy, a.z + rz * o0],
            );
            bufKerb.add(raw.geo(), null, null, kerbCol, 1.4);
          }
        }

        // --- verge ---------------------------------------------------------
        // Paving carried on outward from the kerb until it is certainly under
        // the buildings' own aprons. Emitted for EVERY segment, junctions and
        // alleys included: the failure this exists to prevent is a hole, and a
        // hole only needs one skipped segment to open up.
        //
        // What used to be here was a short vertical skirt whose winding put its
        // normal on the road side — so the face you actually saw from the
        // street was its back, and it read as a black trench along the kerb
        // with grass at the bottom. A sloped, closed verge cannot fail that way.
        for (const sgn of [-1, 1]) {
          const o1 = (hw + walk) * sgn, o2 = (hw + walk + 4.6) * sgn;
          const wy = a.y + 0.155 + yBias, wy2 = b.y + 0.155 + yBias;
          const ga = clamp(this._ground(a.x + rx * o2, a.z + rz * o2) + 0.1, wy - 1.3, wy);
          const gb = clamp(this._ground(b.x + rx * o2, b.z + rz * o2) + 0.1, wy2 - 1.3, wy2);
          raw.p.length = 0; raw.n.length = 0; raw.u.length = 0;
          raw.quadUp(
            [a.x + rx * o1, wy, a.z + rz * o1],
            [b.x + rx * o1, wy2, b.z + rz * o1],
            [b.x + rx * o2, gb, b.z + rz * o2],
            [a.x + rx * o2, ga, a.z + rz * o2],
          );
          bufWalk.add(raw.geo(), null, null, walkCol, 1.5);
          // Closing skirt, wound so its normal faces AWAY from the road.
          raw.p.length = 0; raw.n.length = 0; raw.u.length = 0;
          const q0 = [a.x + rx * o2, ga, a.z + rz * o2];
          const q1 = [b.x + rx * o2, gb, b.z + rz * o2];
          const q2 = [b.x + rx * o2, gb - 2.6, b.z + rz * o2];
          const q3 = [a.x + rx * o2, ga - 2.6, a.z + rz * o2];
          if (sgn > 0) raw.quad(q3, q2, q1, q0);
          else raw.quad(q0, q1, q2, q3);
          bufWalk.add(raw.geo(), null, null, walkCol, 1.5);
        }
      }
      // Drain grates every so often, and a few painted-out patches.
      const nGrate = Math.floor(L.length / 9);
      for (let i = 0; i < nGrate; i++) {
        const p = L[Math.min(L.length - 1, 5 + i * 9)];
        if (!p) continue;
        trs(p.x + (R.chance(0.5) ? hw - 0.5 : -hw + 0.5), p.y + 0.06, p.z,
          0, 0, 0, 0.7, 0.05, 0.5);
        bufKerb.add(boxGeo(), M, null, tintFor('#5a5570', MAP_AVG.cobble), 0.6);
      }
    }

    this._addMesh(bufRoad, this._mats.stoneGround, this.root, { cast: false, receive: true, name: 'street.road' });
    this._addMesh(bufWalk, this._mats.stoneGround, this.root, { cast: false, receive: true, name: 'street.walk' });
    this._addMesh(bufKerb, this._mats.stoneGround, this.root, { cast: false, receive: true, name: 'street.kerb' });

    // Register the carriageway with the triangle grid so cars drive on stone.
    if (this.tri && this.tri.addGeometry) {
      const g = bufRoad.build();
      if (g) {
        const id = this.tri.addGeometry(g, null, SURFACE.STONE, this);
        this._triGroups.push(id);
        g.dispose();
      }
    }
  }

  _nearJunction(x, z, s) {
    if (s.axis === 'ns') {
      for (const cz of this.crossZ) if (Math.abs(z - cz) < 9.5) return true;
      return false;
    }
    for (const o of this.streets) {
      if (o.axis !== 'ns') continue;
      if (Math.abs(x - o.x0) < 10.5) return true;
    }
    return false;
  }

  // -------------------------------------------------------------------------
  // Plot subdivision + building construction
  // -------------------------------------------------------------------------

  _buildBuildings() {
    const R = this.rng.fork('plots');
    const plots = [];
    this._frontages = [];
    const frame = { pos: new THREE.Vector3(), dir: new THREE.Vector3(), right: new THREE.Vector3() };

    // Street priority: the two commercial streets get built out solid, the quay
    // and the back lanes get gappier runs so the town has yards and alleys.
    const ordered = this.streets.slice().sort((a, b) => {
      const pa = a.commercial ? 0 : (a.axis === 'ns' ? 1 : 2);
      const pb = b.commercial ? 0 : (b.axis === 'ns' ? 1 : 2);
      return pa - pb;
    });

    for (const s of ordered) {
      if (plots.length >= TOWN.buildingCap) break;
      const L = s.line;
      let total = 0;
      for (let i = 1; i < L.length; i++) total += Math.hypot(L[i].x - L[i - 1].x, L[i].z - L[i - 1].z);
      const density = s.commercial ? 0.985 : (s.axis === 'ns' ? 0.86 : 0.7);

      for (const sideSign of [-1, 1]) {
        // The quay's seaward side is water and dockyard, never housing.
        if (s.rank === 0 && sideSign < 0) continue;
        let t = R.range(0.02, 0.06);
        let runLeft = R.range(48, 120);
        let inRun = true;
        /** Plots on this one frontage, in order — garden walls fill the gaps. */
        const frontage = [];
        while (t < 0.97 && plots.length < TOWN.buildingCap) {
          const w = R.range(6.8, 15.0);
          const step = w / total;
          if (!inRun) {
            t += step * R.range(0.5, 1.4);
            runLeft -= w;
            if (runLeft <= 0) { inRun = true; runLeft = R.range(44, 120); }
            continue;
          }
          this._streetAt(s, t + step * 0.5, frame);
          const cxs = frame.pos.x, czs = frame.pos.z;
          const junction = s.axis === 'ns'
            ? this.crossZ.some((cz) => Math.abs(czs - cz) < 12)
            : this.streets.some((o) => o.axis === 'ns' && Math.abs(cxs - o.x0) < 12);
          if (junction) { t += step; continue; }

          const d = R.range(9.5, 16.5);
          const set = (s.alley ? 1.1 : TOWN.sidewalk + 0.2) + s.width * 0.5 + R.range(0, 0.5);
          const cx = cxs + frame.right.x * sideSign * (set + d * 0.5);
          const cz = czs + frame.right.z * sideSign * (set + d * 0.5);
          const gy = this._ground(cx, cz);

          // `pad` is OUR reach, not a fudge factor: a plot is a carveFlat pad
          // plus its own footprint, so it has to clear the road corridor by
          // half its larger dimension plus the pad blend.
          const plotPad = Math.max(w, d) * 0.62 + 3.4;
          if (gy < 2.2 || this._slope(cx, cz) > 0.42 || this._onRoad(cx, cz, plotPad)) {
            t += step; continue;
          }
          if (R.next() > density) { inRun = false; t += step; continue; }

          // The building's FRONT face is its local -Z (see `faces` in
          // `_building`). The plot centre was pushed along `right * sideSign`,
          // so the street lies back along `-right * sideSign` and the front has
          // to be yawed to point that way. Getting this term backwards turns
          // every shopfront, door, awning and hanging sign in the town to face
          // the back yard, and leaves the street lined with the sparse windows
          // of undetailed rear elevations — so verify it, do not eyeball it.
          const rot = Math.atan2(frame.dir.x, frame.dir.z) + PI * 0.5
            + (sideSign > 0 ? PI : 0) + R.range(-0.035, 0.035);

          const plot = {
            cx, cz, rot, w, d,
            street: s,
            frontX: cxs + frame.right.x * sideSign * set,
            frontZ: czs + frame.right.z * sideSign * set,
            commercial: s.commercial || (s.arcade === true) || R.chance(0.14),
            corner: false,
            seaward: s.rank <= 1,
          };
          plots.push(plot);
          frontage.push(plot);
          // Terraced: neighbours share a party wall, with only a hair of relief
          // between them. An old seaside town is a continuous street wall.
          t += step * R.range(1.0, 1.035);
          runLeft -= w;
          if (runLeft <= 0) { inRun = false; runLeft = R.range(26, 64); }
        }
        this._frontages.push(frontage);
      }
    }

    // Four tall blocks, spread out, so the roofline has punctuation instead of
    // an even hedge of 3-storey terraces. Chosen by position, not by luck, so
    // they never all clump into one corner of the town.
    const wanted = [
      [this.quayX + 20, TOWN.cz - 150], [this.quayX + 80, TOWN.cz + 30],
      [this.quayX + 145, TOWN.cz - 60], [this.quayX + 45, TOWN.cz + 140],
    ];
    for (const [wx, wz] of wanted) {
      let best = null, bd = Infinity;
      for (const pl of plots) {
        if (pl.tower) continue;
        const dd = (pl.cx - wx) * (pl.cx - wx) + (pl.cz - wz) * (pl.cz - wz);
        if (dd < bd) { bd = dd; best = pl; }
      }
      if (best && bd < 90 * 90) { best.tower = true; best.w = Math.max(best.w, 11); }
    }

    // Mark corner plots: anything within 20 m of a junction reads as a corner.
    for (const p of plots) {
      const nearNS = this.streets.some((o) => o.axis === 'ns' && Math.abs(p.cx - o.x0) < 22);
      const nearEW = this.crossZ.some((cz) => Math.abs(p.cz - cz) < 22);
      p.corner = nearNS && nearEW;
    }

    this.plots = plots;

    // Group plots into blocks for distance LOD.
    const blockMap = new Map();
    for (const p of plots) {
      const bx = Math.floor(p.cx / TOWN.blockSize);
      const bz = Math.floor(p.cz / TOWN.blockSize);
      const key = bx + ':' + bz;
      let b = blockMap.get(key);
      if (!b) {
        b = { key, plots: [], bufs: {}, lod: new MeshBuf(2048), cx: 0, cz: 0, r: 0 };
        blockMap.set(key, b);
      }
      b.plots.push(p);
    }

    const rngB = this.rng.fork('buildings');
    for (const b of blockMap.values()) {
      let sx = 0, sz = 0;
      for (const p of b.plots) { sx += p.cx; sz += p.cz; }
      b.cx = sx / b.plots.length; b.cz = sz / b.plots.length;
      let r = 0;
      for (const p of b.plots) r = Math.max(r, Math.hypot(p.cx - b.cx, p.cz - b.cz) + Math.max(p.w, p.d));
      b.r = r + 14;
      for (const p of b.plots) this._building(b, p, rngB);
      this._blocks.push(b);
    }
    this._yardWalls(this.rng.fork('yards'));
  }

  /**
   * Close the gaps in each street wall with a garden wall and a gate. Without
   * this the town reads as detached houses on lawns; with it, the street has a
   * continuous edge and the gaps become courtyards you glimpse through.
   */
  _yardWalls(R) {
    const nearestBlock = (x, z) => {
      let best = null, bd = Infinity;
      for (const b of this._blocks) {
        const d = (b.cx - x) * (b.cx - x) + (b.cz - z) * (b.cz - z);
        if (d < bd) { bd = d; best = b; }
      }
      return best;
    };
    const stoneCol = tintFor('#a49a86', MAP_AVG.cobble);
    const capCol = lin('#ded3c0');

    for (const frontage of this._frontages) {
      for (let i = 0; i < frontage.length - 1; i++) {
        const a = frontage[i], b = frontage[i + 1];
        const gap = Math.hypot(b.frontX - a.frontX, b.frontZ - a.frontZ)
          - (a.w + b.w) * 0.5;
        if (gap < 2.2 || gap > 34) continue;
        const mx = (a.frontX + b.frontX) * 0.5, mz = (a.frontZ + b.frontZ) * 0.5;
        const block = nearestBlock(mx, mz);
        if (!block || !block.bufs) continue;
        const rot = (a.rot + b.rot) * 0.5;
        const y = this._ground(mx, mz);
        const h = R.range(1.9, 2.8);
        const len = gap + 0.6;
        trs(mx, y + h * 0.5 - 0.7, mz, 0, rot, 0, len, h + 1.4, 0.42);
        this._buf(block, 'stone').add(boxGeo(), M, null, stoneCol, 1.5);
        trs(mx, y + h + 0.06, mz, 0, rot, 0, len + 0.2, 0.14, 0.6);
        this._buf(block, 'trim').add(boxGeo(), M, null, capCol, 0.6);
        // Gate piers and a timber gate
        const gw = Math.min(2.6, len * 0.42);
        for (const sgn of [-1, 1]) {
          trs(mx + Math.cos(rot) * sgn * gw * 0.5, y + h * 0.5 + 0.25,
            mz - Math.sin(rot) * sgn * gw * 0.5, 0, rot, 0, 0.5, h + 0.5, 0.6);
          this._buf(block, 'stone').add(boxGeo(), M, null,
            tintFor('#b8ae9a', MAP_AVG.cobble), 1.2);
        }
        trs(mx, y + h * 0.42, mz - Math.sin(rot) * 0.02, 0, rot, 0, gw - 0.4, h * 0.84, 0.1);
        this._buf(block, 'wood').add(boxGeo(), M, null,
          tintFor(R.pick(['#6b4a3a', '#3f9e9a', '#4a7fa8']), MAP_AVG.woodPlank), 0.8);
        // Something growing over the top — the reason to look into the gap.
        const n = Math.max(2, Math.round(len * 0.6));
        for (let k = 0; k < n; k++) {
          const f = (k + 0.5) / n - 0.5;
          const px = mx + Math.cos(rot) * f * len;
          const pz = mz - Math.sin(rot) * f * len;
          trs(px + R.range(-0.4, 0.4), y + h + R.range(0.2, 0.9), pz + R.range(0.2, 1.4),
            R.range(-0.3, 0.3), R.range(0, PI), 0, R.range(1.1, 2.0), R.range(1.0, 1.7), 1.4);
          this._buf(block, 'leaf').add(planeGeo(), M, null,
            lin(R.pick(['#4e9b4a', '#245a43', '#8fc45a'])), 0);
        }
        this._addBox(mx, y + h * 0.5, mz, len * 0.5, h * 0.5, 0.3, rot);
      }
    }
  }

  /**
   * Height of a street's drawn centreline nearest (x,z). Falls back to the
   * heightfield when the plot has no street — the quay apron and the landmark
   * plots both go through here.
   */
  _streetYNear(street, x, z) {
    const L = street && street.line;
    if (!L || !L.length) return this._ground(x, z);
    let best = L[0], bd = Infinity;
    for (let i = 0; i < L.length; i++) {
      const p = L[i];
      const dd = (p.x - x) * (p.x - x) + (p.z - z) * (p.z - z);
      if (dd < bd) { bd = dd; best = p; }
    }
    return best.y;
  }

  _buf(block, name) {
    let b = block.bufs[name];
    if (!b) { b = new MeshBuf(1024); block.bufs[name] = b; }
    return b;
  }

  /**
   * One composed building. Everything is emitted into the block's buffers in
   * the building's local frame, then pushed through `world`.
   */
  _building(block, plot, R) {
    const w = plot.w, d = plot.d;

    // Sit the pad on the highest corner, never the lowest: raising ground can
    // only ever hide a stale terrain mesh, lowering it would reveal the plinth.
    let hMax = -1e9, hMin = 1e9;
    for (const [ox, oz] of [[-0.5, -0.5], [0.5, -0.5], [0.5, 0.5], [-0.5, 0.5], [0, 0]]) {
      const px = plot.cx + ox * w * 0.9, pz = plot.cz + oz * d * 0.9;
      const h = this._ground(px, pz);
      if (h > hMax) hMax = h;
      if (h < hMin) hMin = h;
    }
    const padY = Math.min(hMax, hMin + 0.9);
    if (hMax - hMin > 0.35) {
      this._carveFlat(plot.cx, plot.cz, Math.max(w, d) * 0.62, padY, 3.4);
    }
    const sink = Math.max(1.6, hMax - hMin + 1.4);

    const world = new THREE.Matrix4().compose(
      new THREE.Vector3(plot.cx, padY, plot.cz),
      new THREE.Quaternion().setFromAxisAngle(_up, plot.rot),
      new THREE.Vector3(1, 1, 1),
    );

    const storeys = plot.tower ? R.pick([5, 5, 6])
      : plot.commercial ? R.pick([2, 3, 3, 3, 4, 4])
        : R.pick([2, 2, 3, 3, 3, 4]);
    const sh = R.range(3.05, 3.4);
    const groundH = plot.commercial ? sh + R.range(0.35, 0.8) : sh;
    const bodyH = groundH + (storeys - 1) * sh;
    const baseH = 0.5 + R.range(0, 0.35);

    const kind = pickWeighted(WALL_KINDS, R);
    const wallCol = tintFor(kind.hex, MAP_AVG[kind.map]);
    const wallBuf = this._buf(block, kind.bucket);
    const wallTile = kind.map === 'brick' ? 2.0 : 2.4;

    // Weathering: damp rising out of the pavement, sun-bleach up top.
    // The damp is a green-grey algal stain, NOT a blue one. Splashback on
    // plaster grows things; it does not paint the wall the colour of the sky.
    // (A cool damp here stacks with the shade hue rotation and turns every
    // ground floor in the town violet, which is exactly what it used to do.)
    const damp = lin('#96968b');
    const bleach = lin('#fff4dc');
    const tint = (x, y, z, out) => {
      const wet = 1 - smoothstep(0.25, 2.1, y);
      const sun = smoothstep(bodyH * 0.55, bodyH, y) * 0.16;
      const blot = fbm2(x * 0.55 + plot.cx * 0.1, y * 0.4 + plot.cz * 0.1, 3);
      const k = wet * (0.24 + 0.30 * blot);
      out.setRGB(
        lerp(1, damp.r, k) + sun * bleach.r,
        lerp(1, damp.g, k) + sun * bleach.g,
        lerp(1, damp.b, k) + sun * bleach.b,
      );
      return out;
    };

    const stoneCol = tintFor('#8c8598', MAP_AVG.cobble);
    const trimHex = R.pick(['#f6ecd2', '#6b4a3a', '#4a7fa8', '#5f8f6a', '#a3452f', '#ded3c0']);
    const trimCol = lin(trimHex);
    const trimBuf = this._buf(block, 'trim');

    // --- plinth ------------------------------------------------------------
    trs(0, (baseH - sink) * 0.5, 0, 0, 0, 0, w + 0.34, baseH + sink, d + 0.34);
    this._buf(block, 'stone').add(boxGeo(), M, world, stoneCol, 1.6, tint);

    // --- frontage apron ------------------------------------------------------
    // The building pad and the street ribbon are carved independently, so the
    // setback between the doorstep and the kerb is only approximately the
    // sidewalk width and raw terrain shows through as a ragged green strip at
    // the foot of every shopfront. Pave it.
    //
    // It has to be a RAMP, not a slab: pads routinely sit half a metre or more
    // above the carriageway, and a flat apron at pad height turns the frontage
    // into a plateau with a cliff where the pavement should be. So the inner
    // edge sits on the doorstep and the outer edge is pinned to the ground the
    // street was actually carved to, with a skirt hanging below to cover the
    // join. Built in world space because the two ends live at different heights
    // and the building's rigid frame cannot express that.
    {
      const apron = TOWN.sidewalk + 3.6;
      const nx = -Math.sin(plot.rot), nz = -Math.cos(plot.rot);   // front → street
      const tx = Math.cos(plot.rot), tz = -Math.sin(plot.rot);    // along the facade
      const hw2 = w * 0.5 + 0.8;
      const fx = plot.cx + nx * (d * 0.5 - 0.05), fz = plot.cz + nz * (d * 0.5 - 0.05);
      const ox = fx + nx * apron, oz = fz + nz * apron;
      const yIn = padY + 0.17;
      // Pin the outer lip to the STREET RIBBON, not to the heightfield. The
      // ribbon's profile was smoothed hard after carving, so the two disagree
      // by up to a few tens of centimetres — and matching the field instead of
      // the thing actually on screen is what leaves a gap you can see daylight
      // through at the kerb.
      const yOut = clamp(this._streetYNear(plot.street, ox, oz) + 0.16, yIn - 2.4, yIn);
      const apronCol = tintFor('#c6bca6', MAP_AVG.cobble);
      const gBuf = this._buf(block, 'stoneGround');
      const raw = new Raw();
      raw.quadUp(
        [fx - tx * hw2, yIn, fz - tz * hw2],
        [fx + tx * hw2, yIn, fz + tz * hw2],
        [ox + tx * hw2, yOut, oz + tz * hw2],
        [ox - tx * hw2, yOut, oz - tz * hw2],
      );
      gBuf.add(raw.geo(), null, null, apronCol, 1.5);
      raw.p.length = 0; raw.n.length = 0; raw.u.length = 0;
      raw.quad(
        [ox - tx * hw2, yOut, oz - tz * hw2],
        [ox + tx * hw2, yOut, oz + tz * hw2],
        [ox + tx * hw2, yOut - 3.2, oz + tz * hw2],
        [ox - tx * hw2, yOut - 3.2, oz - tz * hw2],
      );
      gBuf.add(raw.geo(), null, null, apronCol, 1.5);
    }

    // --- the shell: four wall slabs, pierced ---------------------------------
    // 0.42 m of wall is a deep reveal by modern standards and exactly what an
    // old plastered masonry town has; it is also what makes the shadow line
    // around every opening read from a moving car.
    const t = 0.42;
    const jetty = (!plot.commercial && storeys >= 3 && R.chance(0.3)) ? 0.32 : 0;
    const faces = [
      { n: 'front', sign: -1, axis: 'z', len: w, off: d * 0.5, street: true },
      { n: 'back', sign: 1, axis: 'z', len: w, off: d * 0.5, street: false },
      { n: 'left', sign: -1, axis: 'x', len: d, off: w * 0.5, street: plot.corner },
      { n: 'right', sign: 1, axis: 'x', len: d, off: w * 0.5, street: plot.corner },
    ];

    const litChance = 0.58;
    for (const f of faces) {
      this._facade(block, {
        f, w, d, t, baseH, bodyH, groundH, sh, storeys, jetty,
        wallBuf, wallCol, wallTile, tint, trimBuf, trimCol, world, R,
        commercial: plot.commercial && f.n === 'front',
        litChance, plot,
      });
    }

    // Corner chamfer: slice the street corner off with a narrow extra facet.
    if (plot.corner && R.chance(0.62)) {
      const cw = Math.min(w, d) * 0.34;
      const sgn = R.chance(0.5) ? 1 : -1;
      trs(sgn * (w * 0.5 - cw * 0.36), (baseH + bodyH) * 0.5 - 0.05, -(d * 0.5 - cw * 0.36),
        0, sgn * PI * 0.25, 0, cw * 1.42, bodyH - baseH + 0.1, t * 2.4);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
    }

    // --- roof ----------------------------------------------------------------
    const roofKind = plot.corner && R.chance(0.25) ? 'flat' : R.pick(ROOF_KINDS);
    const rc = R.pick(ROOF_COLS);
    const roofCol = tintFor(rc.hex, MAP_AVG[rc.bucket === 'roofTile' ? 'roofTile' : 'roofMetal']);
    const roofBuf = this._buf(block, rc.bucket);
    const eave = R.range(0.42, 0.72);
    const ridgeAlongX = R.chance(0.55);
    const topY = baseH + bodyH;

    this._roof(block, {
      kind: roofKind, w, d, t, topY, eave, ridgeAlongX, roofBuf, roofCol, rc,
      trimBuf, trimCol, world, R, tint, wallBuf, wallCol, wallTile, storeys,
    });

    // --- gutter + downpipe ---------------------------------------------------
    if (roofKind !== 'flat') {
      const gy = topY + 0.03;
      const gutCol = lin(R.chance(0.5) ? '#8a8f9e' : '#6b4a3a');
      const gg = cylGeo(0.085, 0.085, qz(w + eave * 1.6), 7, true, 0, PI);
      for (const sgn of [-1, 1]) {
        // Open half-round, mouth up: rotate the cylinder's Y axis onto X, then
        // spin the open side skyward.
        trs(0, gy, sgn * (d * 0.5 + eave - 0.06), 0, 0, PI * 0.5, 1, 1, 1);
        M.multiply(_mRotY90);
        this._buf(block, 'metal').add(gg, M, world, gutCol, 0.8);
      }
      // Downpipe on one corner, with brackets and a shoe.
      const px = (R.chance(0.5) ? 1 : -1) * (w * 0.5 - 0.28);
      const pz = -(d * 0.5 + 0.1);
      trs(px, (topY - sink) * 0.5, pz, 0, 0, 0, 1, 1, 1);
      const pipe = cylGeo(0.075, 0.075, topY + sink, 6);
      this._buf(block, 'metal').add(pipe, M, world, gutCol, 0.8);
      for (let i = 0; i < 3; i++) {
        trs(px, 1.2 + i * (topY / 3.2), pz + 0.06, 0, 0, 0, 0.26, 0.07, 0.16);
        this._buf(block, 'metal').add(boxGeo(), M, world, gutCol, 0.5);
      }
    }

    // --- chimney or roof vent -------------------------------------------------
    if (R.chance(0.72)) {
      const chx = R.range(-w * 0.28, w * 0.28);
      const chz = R.range(-d * 0.24, d * 0.24);
      const chh = R.range(1.5, 2.9);
      const chw = R.range(0.55, 0.9);
      trs(chx, topY + chh * 0.5, chz, 0, R.range(-0.1, 0.1), 0, chw, chh + 1.2, chw * 0.82);
      this._buf(block, 'brick').add(boxGeo(), M, world, tintFor('#a3562f', MAP_AVG.brick), 1.4, tint);
      trs(chx, topY + chh + 0.1, chz, 0, 0, 0, chw + 0.24, 0.16, chw * 0.82 + 0.24);
      trimBuf.add(boxGeo(), M, world, lin('#ded3c0'), 0.6);
      // Pots
      for (let i = 0; i < (R.chance(0.5) ? 2 : 1); i++) {
        trs(chx + (i - 0.5) * chw * 0.5, topY + chh + 0.42, chz, 0, 0, 0, 1, 1, 1);
        this._buf(block, 'brick').add(cylGeo(0.13, 0.16, 0.5, 8), M, world,
          tintFor('#c9603f', MAP_AVG.brick), 0.6);
      }
    } else {
      const vx = R.range(-w * 0.3, w * 0.3);
      trs(vx, topY + 0.35, 0, 0, 0, 0, 1, 1, 1);
      this._buf(block, 'metal').add(cylGeo(0.2, 0.2, 0.7, 8), M, world, lin('#8a8f9e'), 0.6);
      trs(vx, topY + 0.78, 0, 0, 0, 0, 1, 1, 1);
      this._buf(block, 'metal').add(sphGeo(0.26, 10, 6, 0, TAU, 0, PI * 0.5), M, world,
        lin('#9aa0ae'), 0.6);
    }

    // --- belfry on the landmark blocks ---------------------------------------
    if (plot.tower) {
      const bw = Math.min(w, d) * 0.52;
      const by = topY + (roofKind === 'flat' ? 0.2 : 0.0);
      trs(0, by + 2.6, 0, 0, 0, 0, bw, 5.2, bw);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      // Louvred openings on all four faces
      for (let f2 = 0; f2 < 4; f2++) {
        const a2 = f2 * PI * 0.5;
        trs(Math.sin(a2) * bw * 0.5, by + 3.4, Math.cos(a2) * bw * 0.5, 0, a2, 0,
          bw * 0.5, 1.9, 0.12);
        this._buf(block, 'dark').add(boxGeo(), M, world, lin('#4a4266'), 0.6);
        for (let k = 0; k < 5; k++) {
          trs(Math.sin(a2) * (bw * 0.5 + 0.05), by + 2.7 + k * 0.36,
            Math.cos(a2) * (bw * 0.5 + 0.05), 0.35, a2, 0, bw * 0.5, 0.1, 0.16);
          trimBuf.add(boxGeo(), M, world, lin('#ded3c0'), 0.4);
        }
      }
      // Clock face on the street elevation. The cylinder's axis is Y, so it
      // has to be tipped onto Z to face down the street.
      trs(0, by + 1.0, -(bw * 0.5 + 0.09), PI * 0.5, 0, 0, 1, 1, 1);
      trimBuf.add(cylGeo(qz(bw * 0.34), qz(bw * 0.34), 0.18, 16), M, world, lin('#f6ecd2'), 0.5);
      trs(0, by + 1.0, -(bw * 0.5 + 0.19), PI * 0.5, 0, 0, 1, 1, 1);
      trimBuf.add(cylGeo(qz(bw * 0.3), qz(bw * 0.3), 0.06, 16), M, world, lin('#3a3455'), 0.4);
      for (let k = 0; k < 2; k++) {
        trs(0, by + 1.0 + (k ? 0.22 : 0.34), -(bw * 0.5 + 0.22), 0, 0, k ? 1.1 : -0.4,
          0.07, k ? 0.5 : 0.75, 0.05);
        trimBuf.add(boxGeo(), M, world, lin('#f6ecd2'), 0.3);
      }
      // Little pyramid cap with a finial
      trs(0, by + 5.2, 0, 0, PI * 0.25, 0, bw * 1.5, bw * 0.85, bw * 1.5);
      roofBuf.add(cylGeo(0.001, 0.72, 1.0, 4), M, world, roofCol, 1.2);
      trs(0, by + 6.4, 0, 0, 0, 0, 1, 1, 1);
      this._buf(block, 'metal').add(cylGeo(0.03, 0.1, 1.1, 6), M, world, lin('#ffd23f'), 0.3);
      plot.towerTop = by + 6.9;
    }

    // --- vines ---------------------------------------------------------------
    if (R.chance(0.26)) {
      const leafBuf = this._buf(block, 'leaf');
      const side = R.chance(0.5) ? 1 : -1;
      const climbH = R.range(2.4, bodyH * 0.9);
      const n = Math.floor(climbH * 3.2);
      for (let i = 0; i < n; i++) {
        const yy = baseH + (i / n) * climbH + R.range(-0.2, 0.2);
        const xx = R.range(-w * 0.42, w * 0.42);
        const sc = R.range(0.55, 1.15) * (1 - i / (n * 1.6));
        trs(xx, yy, side * (d * 0.5 + 0.16), R.range(-0.3, 0.3),
          side > 0 ? 0 : PI, R.range(-0.5, 0.5), sc, sc, sc);
        leafBuf.add(planeGeo(), M, world,
          lin(R.pick(['#4e9b4a', '#245a43', '#a8d45c'])), 0);
      }
    }

    // --- coarse LOD volume ----------------------------------------------------
    trs(0, (baseH + bodyH) * 0.5, 0, 0, 0, 0, w + 0.2, bodyH + baseH, d + 0.2);
    block.lod.add(boxGeo(), M, world, wallCol, wallTile, tint);
    if (roofKind !== 'flat') {
      const rw = ridgeAlongX ? w + eave * 2 : d + eave * 2;
      const rd = ridgeAlongX ? d + eave * 2 : w + eave * 2;
      trs(0, topY, 0, 0, ridgeAlongX ? 0 : PI * 0.5, 0, rw, Math.min(rw, rd) * 0.42, rd);
      block.lod.add(prismGeo(), M, world, roofCol, 1.5);
    }

    // --- collision -------------------------------------------------------------
    if (this.colliders && this.colliders.addBox) {
      V.set(plot.cx, padY + (baseH + bodyH) * 0.5, plot.cz);
      V2.set(w * 0.5 + 0.16, (baseH + bodyH) * 0.5 + 0.3, d * 0.5 + 0.16);
      Q.setFromAxisAngle(_up, plot.rot);
      this._colliderIds.push(this.colliders.addBox(V, V2, Q, SURFACE.STONE, this));
    }

    plot.padY = padY;
    plot.topY = padY + topY;
    plot.storeys = storeys;
  }

  /** One pierced facade: bands, piers, reveals, frames, sills, glass, glow. */
  _facade(block, o) {
    const {
      f, w, d, t, baseH, bodyH, groundH, sh, storeys, jetty,
      wallBuf, wallCol, wallTile, tint, trimBuf, trimCol, world, R, commercial, litChance,
    } = o;

    const len = f.len;
    const half = len * 0.5;
    const outer = f.off;              // distance from centre to outer skin
    const detailed = f.street || f.n === 'front';

    // Local placement helper: (u along the facade, y, v depth from outer skin).
    const isZ = f.axis === 'z';
    const sgn = f.sign;
    const place = (u, y, depth, su, sy, sd) => {
      if (isZ) {
        trs(u, y, sgn * (outer - depth), 0, 0, 0, su, sy, sd);
      } else {
        trs(sgn * (outer - depth), y, -u * sgn, 0, PI * 0.5, 0, su, sy, sd);
      }
      return M;
    };

    // Window grid for this facade.
    const cols = detailed
      ? Math.max(1, Math.round(len / R.range(3.0, 3.9)))
      : Math.max(1, Math.round(len / R.range(4.4, 6.2)));
    const ww = detailed ? Math.min(1.5, len / cols * 0.48) : Math.min(1.1, len / cols * 0.34);
    const wh = detailed ? R.range(1.5, 1.85) : R.range(1.05, 1.35);

    const rows = [];
    for (let s = 1; s < storeys; s++) {
      const y0 = baseH + groundH + (s - 1) * sh;
      rows.push(y0 + sh * 0.5 - 0.08);
    }

    // Ground floor treatment.
    const shopH = groundH - 0.75;
    const shopW = Math.min(len - 1.5, len * 0.78);

    // --- solid bands and piers ------------------------------------------------
    const bandTop = baseH + groundH;
    // Ground storey band: solid except where the shopfront or the door punches.
    if (commercial) {
      const gw = shopW, gh = shopH;
      const sideW = (len - gw) * 0.5;
      // side piers
      for (const s2 of [-1, 1]) {
        place(s2 * (len - sideW) * 0.5, baseH + gh * 0.5 + 0.4, t * 0.5, sideW, gh + 0.8, t);
        wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      }
      // transom above the glazing
      place(0, baseH + gh + 0.4 + (groundH - gh - 0.4) * 0.5, t * 0.5,
        gw, groundH - gh - 0.4, t);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      // stall riser below
      place(0, baseH + 0.2, t * 0.5, gw, 0.4, t);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      this._shopfront(block, o, gw, gh, place, sgn, isZ, outer);
    } else {
      // A door plus one or two ground windows.
      const doorW = 1.05, doorH = 2.15;
      const doorU = f.n === 'front' ? R.range(-len * 0.28, len * 0.28) : 1e9;
      const openings = [];
      if (f.n === 'front') openings.push({ u: doorU, w: doorW, h: doorH, y0: baseH, door: true });
      if (detailed) {
        const gcols = Math.max(1, cols - (f.n === 'front' ? 1 : 0));
        for (let c = 0; c < gcols; c++) {
          const u = (c + 0.5) / gcols * len - half;
          if (f.n === 'front' && Math.abs(u - doorU) < doorW * 0.9 + ww * 0.6) continue;
          openings.push({ u, w: ww, h: wh, y0: baseH + groundH * 0.45 - wh * 0.5 });
        }
      }
      this._pierceBand(o, place, baseH, bandTop, openings, len);
      for (const op of openings) {
        if (op.door) this._door(block, o, op, place, sgn, isZ, outer);
        else this._window(block, o, op, place, R.chance(litChance) ? R : null);
      }
    }

    // Upper storeys.
    for (let s = 1; s < storeys; s++) {
      const y0 = baseH + groundH + (s - 1) * sh;
      const y1 = y0 + sh;
      const openings = [];
      const n = detailed ? cols : Math.max(1, Math.round(cols * 0.75));
      for (let c = 0; c < n; c++) {
        const u = (c + 0.5) / n * len - half;
        if (!detailed && R.chance(0.35)) continue;
        openings.push({ u, w: ww, h: wh, y0: y0 + (sh - wh) * 0.48 });
      }
      this._pierceBand(o, place, y0, y1, openings, len);
      for (const op of openings) {
        this._window(block, o, op, place, R.chance(litChance) ? R : null);
        // Shutters and small balconies pick out the street elevation.
        if (detailed && R.chance(0.3)) {
          for (const s2 of [-1, 1]) {
            place(op.u + s2 * (op.w * 0.5 + 0.19), op.y0 + op.h * 0.5, -0.04,
              0.34, op.h * 0.98, 0.07);
            trimBuf.add(boxGeo(), M, world, trimCol, 0.7);
          }
        }
        if (detailed && s === 1 && R.chance(0.26)) {
          this._balcony(block, o, op, place);
        }
      }
    }

    // Jettied top storey: a slab that oversails the street. Pure silhouette.
    if (jetty > 0 && f.n === 'front') {
      place(0, baseH + groundH + (storeys - 2) * sh - 0.14, -jetty * 0.5,
        len, 0.28, jetty + t);
      o.trimBuf.add(boxGeo(), M, world, trimCol, 0.8);
    }
  }

  /**
   * Emit the solid wall for one storey band as horizontal rails and vertical
   * piers around the openings. This is what makes the reveals real.
   */
  _pierceBand(o, place, y0, y1, openings, len) {
    const { t, wallBuf, wallCol, wallTile, tint, world } = o;
    const half = len * 0.5;
    if (!openings.length) {
      place(0, (y0 + y1) * 0.5, t * 0.5, len, y1 - y0, t);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      return;
    }
    const sorted = openings.slice().sort((a, b) => a.u - b.u);
    // Head and cill rails run the full width.
    let hi = -Infinity, lo = Infinity;
    for (const op of sorted) { hi = Math.max(hi, op.y0 + op.h); lo = Math.min(lo, op.y0); }
    hi = Math.min(hi, y1); lo = Math.max(lo, y0);
    if (y1 - hi > 0.01) {
      place(0, (hi + y1) * 0.5, t * 0.5, len, y1 - hi, t);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
    }
    if (lo - y0 > 0.01) {
      place(0, (y0 + lo) * 0.5, t * 0.5, len, lo - y0, t);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
    }
    // Piers between openings, plus the fill above/below each opening inside the
    // rail band (openings of differing height).
    let cursor = -half;
    for (const op of sorted) {
      const l = op.u - op.w * 0.5, r = op.u + op.w * 0.5;
      if (l - cursor > 0.01) {
        place((cursor + l) * 0.5, (lo + hi) * 0.5, t * 0.5, l - cursor, hi - lo, t);
        wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      }
      const oTop = op.y0 + op.h;
      if (hi - oTop > 0.01) {
        place(op.u, (oTop + hi) * 0.5, t * 0.5, op.w, hi - oTop, t);
        wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      }
      if (op.y0 - lo > 0.01) {
        place(op.u, (lo + op.y0) * 0.5, t * 0.5, op.w, op.y0 - lo, t);
        wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      }
      cursor = r;
    }
    if (half - cursor > 0.01) {
      place((cursor + half) * 0.5, (lo + hi) * 0.5, t * 0.5, half - cursor, hi - lo, t);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
    }
  }

  /** Frame, sill, lintel, glass and — sometimes — the lamp behind it. */
  _window(block, o, op, place, litRng) {
    const { t, trimBuf, trimCol, world, R } = o;
    const cy = op.y0 + op.h * 0.5;

    // Frame sits 0.13 m back from the outer skin, so the reveal casts a shadow.
    place(op.u, cy, 0.14, 1, 1, 1);
    trimBuf.add(frameGeo(op.w + 0.02, op.h + 0.02, 0.105, 0.14), M, world, trimCol, 0.5);
    // Mullion + transom
    place(op.u, cy, 0.15, 0.05, op.h - 0.1, 0.06);
    trimBuf.add(boxGeo(), M, world, trimCol, 0.4);
    place(op.u, cy + op.h * 0.16, 0.15, op.w - 0.1, 0.045, 0.06);
    trimBuf.add(boxGeo(), M, world, trimCol, 0.4);
    // Sill, projecting proud of the wall and wider than the opening.
    place(op.u, op.y0 - 0.055, -0.06, op.w + 0.3, 0.11, t + 0.14);
    trimBuf.add(boxGeo(), M, world, lin('#ded3c0'), 0.6);
    // Lintel
    place(op.u, op.y0 + op.h + 0.06, 0.02, op.w + 0.22, 0.12, t + 0.05);
    trimBuf.add(boxGeo(), M, world, lin('#ded3c0'), 0.6);

    // Glass, then the reveal's back wall, then the lamp quad deeper still.
    place(op.u, cy, 0.24, op.w - 0.02, op.h - 0.02, 0.02);
    this._buf(block, 'glass').add(boxGeo(), M, world, lin('#6388b0'), 0.9);
    if (litRng) {
      const which = litRng.next();
      // A few rooms get the animated lamp — a town where nothing changes while
      // you idle at a junction stops reading as inhabited.
      const bucket = which < 0.42 ? 'glowWarm' : which < 0.68 ? 'glowAmber'
        : which < 0.86 ? 'glowFlicker' : 'glowCool';
      const buf = this._buf(block, bucket);
      place(op.u, cy - 0.03, 0.33, op.w - 0.14, op.h - 0.2, 0.02);
      buf.add(boxGeo(), M, world, lin('#ffffff'), 0.9);
      // A silhouette in the room: a shelf or a curtain edge, so the glow has
      // structure instead of reading as a flat sticker.
      place(op.u + (which - 0.5) * op.w * 0.4, cy + op.h * 0.12, 0.30,
        op.w * 0.32, op.h * 0.42, 0.03);
      this._buf(block, 'dark').add(boxGeo(), M, world, lin('#4a4266'), 0.5);
    } else {
      place(op.u, cy, 0.40, op.w - 0.04, op.h - 0.04, 0.02);
      this._buf(block, 'dark').add(boxGeo(), M, world, lin('#59527c'), 0.7);
      // A drawn curtain, so an unlit window still has something inside it.
      if (R.chance(0.45)) {
        place(op.u + (R.chance(0.5) ? -1 : 1) * op.w * 0.24, cy, 0.36,
          op.w * 0.42, op.h - 0.1, 0.03);
        this._buf(block, 'cloth').add(boxGeo(), M, world,
          tintFor(R.pick(['#f6ecd2', '#e0bd85', '#c8e0cf']), MAP_AVG.fabric), 0.6);
      }
    }
    // A window box of geraniums on a lucky few — pure Ghibli, and it breaks the
    // grid of openings with a spot of hot colour.
    if (R.chance(0.14)) {
      place(op.u, op.y0 - 0.2, -0.2, op.w * 0.85, 0.22, 0.34);
      this._buf(block, 'wood').add(boxGeo(), M, world,
        tintFor('#6b4a3a', MAP_AVG.woodPlank), 0.5);
      for (let i = 0; i < 4; i++) {
        place(op.u + (i / 3 - 0.5) * op.w * 0.7, op.y0 - 0.05, -0.22, 0.26, 0.26, 0.26);
        this._buf(block, 'trim').add(sphGeo(1, 7, 5), M, world,
          lin(R.pick(['#ff4f9a', '#e0473f', '#ffd23f', '#8fc45a'])), 0.3);
      }
    }
  }

  _door(block, o, op, place, sgn, isZ, outer) {
    const { trimBuf, trimCol, world, R } = o;
    const cy = op.y0 + op.h * 0.5;
    place(op.u, cy, 0.1, 1, 1, 1);
    trimBuf.add(frameGeo(op.w + 0.14, op.h + 0.1, 0.12, 0.12), M, world, trimCol, 0.5);
    place(op.u, cy - 0.05, 0.22, op.w - 0.06, op.h - 0.12, 0.06);
    this._buf(block, 'wood').add(boxGeo(), M, world, tintFor('#6b4a3a', MAP_AVG.woodPlank), 0.9);
    // Panels
    for (let i = 0; i < 2; i++) {
      place(op.u, op.y0 + op.h * (0.28 + i * 0.36), 0.19, op.w - 0.34, op.h * 0.26, 0.03);
      this._buf(block, 'wood').add(boxGeo(), M, world, tintFor('#5e4230', MAP_AVG.woodPlank), 0.6);
    }
    // Step and a little canopy
    place(op.u, 0.07, -0.24, op.w + 0.5, 0.14, 0.7);
    this._buf(block, 'stone').add(boxGeo(), M, world, tintFor('#ded3c0', MAP_AVG.cobble), 0.8);
    if (R.chance(0.45)) {
      place(op.u, op.y0 + op.h + 0.34, -0.26, op.w + 0.7, 0.09, 0.75);
      trimBuf.add(boxGeo(), M, world, trimCol, 0.6);
      for (const s2 of [-1, 1]) {
        place(op.u + s2 * (op.w * 0.5 + 0.2), op.y0 + op.h + 0.12, -0.06, 0.06, 0.5, 0.06);
        this._buf(block, 'metal').add(boxGeo(), M, world, lin('#5a5570'), 0.4);
      }
    }
  }

  _balcony(block, o, op, place) {
    const { trimBuf, world } = o;
    const bw = op.w + 0.9;
    place(op.u, op.y0 - 0.14, -0.38, bw, 0.1, 0.9);
    this._buf(block, 'stone').add(boxGeo(), M, world, tintFor('#ded3c0', MAP_AVG.cobble), 0.7);
    const rail = lin('#4d4468');
    for (let i = 0; i <= 6; i++) {
      const u = op.u - bw * 0.5 + (i / 6) * bw;
      place(u, op.y0 + 0.28, -0.76, 0.045, 0.75, 0.045);
      this._buf(block, 'metal').add(boxGeo(), M, world, rail, 0.4);
    }
    place(op.u, op.y0 + 0.66, -0.76, bw, 0.06, 0.09);
    this._buf(block, 'metal').add(boxGeo(), M, world, rail, 0.4);
    for (const s2 of [-1, 1]) {
      place(op.u + s2 * bw * 0.5, op.y0 + 0.28, -0.42, 0.05, 0.75, 0.72);
      this._buf(block, 'metal').add(boxGeo(), M, world, rail, 0.4);
    }
  }

  /** Glazed shop, striped awning, hanging sign, crates, a bicycle. */
  _shopfront(block, o, gw, gh, place, sgn, isZ, outer) {
    const { baseH, trimBuf, trimCol, world, R } = o;
    const cy = baseH + 0.4 + gh * 0.5;
    // Recorded so `_makeCameras` can frame a run of ACTUAL shops rather than a
    // run of plots that merely had permission to be one.
    if (o.plot) o.plot.hasShop = true;

    // --- the room behind the glass -------------------------------------------
    // Built back-to-front as an actual little interior. The order matters: a
    // full-height emissive panel right behind the pane is not a lit shop, it is
    // a lightbox, and it reads at any distance as a blank tan rectangle with
    // the goods stuck on it like fridge magnets. What sells depth is a DIM back
    // wall, one small warm lamp high and deep, and stock silhouetted in front
    // of it — value contrast inside the opening, not brightness.
    place(0, cy, 1.75, gw - 0.15, gh - 0.05, 0.06);
    this._buf(block, 'dark').add(boxGeo(), M, world, lin('#4a3c46'), 0.9);
    // Side returns, so the reveal has walls and the room is not a flat cutout.
    for (const s3 of [-1, 1]) {
      place(s3 * (gw - 0.15) * 0.5, cy, 1.15, 0.06, gh - 0.05, 1.25);
      this._buf(block, 'dark').add(boxGeo(), M, world, lin('#584653'), 0.7);
    }
    // Strip lamp under the ceiling, deep in — the only light source in there.
    place(0, baseH + 0.4 + gh * 0.82, 1.45, gw * 0.72, 0.24, 0.05);
    this._buf(block, 'glowWarm').add(boxGeo(), M, world, lin('#ffffff'), 1.0);
    // The pool of light it throws on the back wall. Deliberately NOT emissive:
    // emissive ignores vertex colour, so a second glow material here would be
    // exactly as bright as the lamp and flatten the whole interior back out.
    // A warm mid-value surface next to one small hot source is the contrast.
    place(0, baseH + 0.4 + gh * 0.52, 1.68, gw * 0.8, gh * 0.44, 0.04);
    this._buf(block, 'dark').add(boxGeo(), M, world, lin('#9a6a44'), 1.0);
    // Counter and stock, silhouetted against that pool.
    place(0, baseH + 0.85, 1.0, gw * 0.86, 0.9, 0.5);
    this._buf(block, 'dark').add(boxGeo(), M, world, lin('#3f3550'), 0.6);
    for (let i = 0; i < 6; i++) {
      const u = -gw * 0.38 + (i / 5) * gw * 0.76;
      place(u, baseH + 1.35 + R.range(0, 0.55), 1.25,
        R.range(0.13, 0.3), R.range(0.24, 0.62), 0.14);
      this._buf(block, 'dark').add(boxGeo(), M, world, lin('#39304c'), 0.4);
    }
    // The pane last, set back half a metre — a real shop has a recessed door.
    place(0, cy, 0.55, gw - 0.2, gh - 0.1, 0.05);
    this._buf(block, 'glass').add(boxGeo(), M, world, lin('#527b9e'), 1.2);
    // Timber surround + mullions
    place(0, cy, 0.42, 1, 1, 1);
    trimBuf.add(frameGeo(gw, gh + 0.1, 0.16, 0.24), M, world, trimCol, 0.5);
    for (let i = 1; i < 3; i++) {
      place(-gw * 0.5 + (i / 3) * gw, cy, 0.5, 0.08, gh - 0.1, 0.12);
      trimBuf.add(boxGeo(), M, world, trimCol, 0.4);
    }

    // --- awning: a sloped striped sheet with a scalloped valance ------------
    if (R.chance(0.72)) {
      const aw = gw + 0.5, proj = R.range(1.5, 2.2);
      const ay = baseH + gh + 0.72;
      const fabBuf = this._buf(block, 'fabric');
      const fabCol = tintFor(R.pick(['#f6ecd2', '#ffd23f', '#ff8a3d', '#3fe0e8', '#e0473f']),
        MAP_AVG.awningStripe);
      // Shopfronts only ever occur on the -Z face, so we can lay the awning out
      // directly and get an honest rotation instead of a post-multiplied shear.
      const zOut = -outer;
      const tiltLen = Math.hypot(proj, proj * 0.34);
      trs(0, ay - proj * 0.17, zOut - proj * 0.5, -0.32, 0, 0, aw, 0.06, tiltLen);
      fabBuf.add(boxGeo(), M, world, fabCol, 0, null, aw / 2, tiltLen / 2);
      trs(0, ay - proj * 0.55, zOut - proj, 0, 0, 0, aw, 0.44, 0.05);
      fabBuf.add(boxGeo(), M, world, fabCol, 0, null, aw / 2, 0.3);
      for (const s2 of [-1, 1]) {
        trs(s2 * aw * 0.48, ay - proj * 0.19, zOut - proj * 0.5, -0.32, 0, 0,
          0.055, 0.055, tiltLen * 1.02);
        this._buf(block, 'metal').add(boxGeo(), M, world, lin('#5a5570'), 0.4);
      }
    }

    // --- hanging sign, perpendicular to the wall ----------------------------
    if (R.chance(0.8)) {
      const sy = baseH + gh + R.range(1.1, 1.7);
      const sw = R.range(0.7, 1.15), shh = R.range(0.85, 1.5);
      place(R.range(-gw * 0.3, gw * 0.3), sy, -0.7, 0.05, shh, sw);
      this._buf(block, 'sign').add(boxGeo(), M, world,
        tintFor(R.pick(['#f2e3c4', '#e0473f', '#3f9e9a', '#ffd23f']), MAP_AVG.signKanji), 0, null, 1, 1);
      // bracket
      place(0, sy + shh * 0.5 + 0.12, -0.42, 0.05, 0.05, 0.85);
      this._buf(block, 'metal').add(boxGeo(), M, world, lin('#3f3a58'), 0.4);
      place(0, sy + shh * 0.5 - 0.16, -0.06, 0.05, 0.42, 0.05);
      this._buf(block, 'metal').add(boxGeo(), M, world, lin('#3f3a58'), 0.4);
    }

    // --- goods and a bike outside --------------------------------------------
    const w2 = o.w;
    for (let i = 0; i < R.int(2, 5); i++) {
      const u = R.range(-w2 * 0.42, w2 * 0.42);
      const s = R.range(0.36, 0.6);
      place(u, s * 0.5, -R.range(0.5, 1.3), s, s, s * 0.85);
      M.multiply(new THREE.Matrix4().makeRotationY(R.range(-0.4, 0.4)));
      this._buf(block, 'wood').add(boxGeo(), M, world, tintFor('#8a6242', MAP_AVG.woodPlank), 0.7);
      // produce heaped on top
      for (let k = 0; k < 4; k++) {
        place(u + R.range(-s * 0.3, s * 0.3), s + 0.06, -R.range(0.5, 1.3) + R.range(-0.2, 0.2),
          0.13, 0.13, 0.13);
        this._buf(block, 'trim').add(sphGeo(1, 8, 6), M, world,
          lin(R.pick(['#e0473f', '#ffd23f', '#b6f24a', '#ff8a3d'])), 0.4);
      }
    }
  }

  /** Roof volume plus fascia, soffit, rafter ends, ridge and rooftop clutter. */
  _roof(block, o) {
    const {
      kind, w, d, t, topY, eave, ridgeAlongX, roofBuf, roofCol, rc,
      trimBuf, trimCol, world, R, tint, wallBuf, wallCol, wallTile, storeys,
    } = o;

    const rw = (ridgeAlongX ? w : d) + eave * 2;
    const rd = (ridgeAlongX ? d : w) + eave * 2;
    const yaw = ridgeAlongX ? 0 : PI * 0.5;
    const pitch = R.range(0.42, 0.62);

    const fasciaCol = lin('#e2d5bb');
    const addFascia = (halfW, halfD, y) => {
      for (const s2 of [-1, 1]) {
        trs(0, y - 0.11, s2 * halfD, 0, yaw, 0, halfW * 2 + 0.06, 0.24, 0.075);
        trimBuf.add(boxGeo(), M, world, fasciaCol, 0.6);
      }
      // Soffit board closing the overhang
      for (const s2 of [-1, 1]) {
        trs(0, y - 0.24, s2 * (halfD - eave * 0.5), 0, yaw, 0, halfW * 2, 0.05, eave);
        trimBuf.add(boxGeo(), M, world, fasciaCol, 0.7);
      }
      // Rafter ends — the little tooth pattern that sells an eave at 3 m
      const n = Math.max(3, Math.floor(halfW * 2 / 0.62));
      for (const s2 of [-1, 1]) {
        for (let i = 0; i <= n; i++) {
          const u = -halfW + (i / n) * halfW * 2;
          if (ridgeAlongX) trs(u, y - 0.17, s2 * (halfD - eave * 0.42), 0, 0, 0, 0.09, 0.14, eave * 0.95);
          else trs(s2 * (halfD - eave * 0.42), y - 0.17, -u, 0, 0, 0, eave * 0.95, 0.14, 0.09);
          this._buf(block, 'wood').add(boxGeo(), M, world,
            tintFor('#5e4230', MAP_AVG.woodPlank), 0.5);
        }
      }
    };

    if (kind === 'flat') {
      // Deck + parapet + coping. Rooftops are where the town's clutter lives.
      trs(0, topY + 0.05, 0, 0, 0, 0, w + 0.16, 0.1, d + 0.16);
      this._buf(block, 'stone').add(boxGeo(), M, world, tintFor('#7d7890', MAP_AVG.cobble), 1.6);
      const ph = R.range(0.6, 1.0);
      for (const [sx, sz, lw, ld] of [[0, -1, w + 0.3, 0.24], [0, 1, w + 0.3, 0.24],
        [-1, 0, 0.24, d + 0.3], [1, 0, 0.24, d + 0.3]]) {
        trs(sx * (w * 0.5 + 0.03), topY + 0.1 + ph * 0.5, sz * (d * 0.5 + 0.03), 0, 0, 0, lw, ph, ld);
        wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
        trs(sx * (w * 0.5 + 0.03), topY + 0.1 + ph + 0.05, sz * (d * 0.5 + 0.03),
          0, 0, 0, lw + 0.16, 0.1, ld + 0.16);
        trimBuf.add(boxGeo(), M, world, lin('#ded3c0'), 0.6);
      }
      this._roofClutter(block, o, topY + 0.12, w, d, R, true);
      return;
    }

    if (kind === 'kawara') {
      const rise = Math.min(rw, rd) * pitch * 0.55;
      trs(0, topY, 0, 0, yaw, 0, 1, 1, 1);
      roofBuf.add(kawaraGeo(rw, rd, rise, 8), M, world, roofCol, 0, null,
        1 / 1.5, 1 / 1.5);
      // Ridge billet
      trs(0, topY + rise + 0.1, 0, 0, yaw, 0, 0.5, 0.24, rd * 0.98);
      roofBuf.add(boxGeo(), M, world, roofCol, 1.2);
      // Gable walls under the curve
      for (const s2 of [-1, 1]) {
        trs(0, topY + rise * 0.42, s2 * rd * 0.5, 0, yaw, 0, rw * 0.9, rise * 0.84, 0.2);
        wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      }
      addFascia(rw * 0.5, rd * 0.5, topY);
      this._roofClutter(block, o, topY + rise, w, d, R, false);
      return;
    }

    if (kind === 'mansard') {
      const h1 = Math.min(rw, rd) * 0.28, h2 = h1 * 0.55;
      trs(0, topY, 0, 0, yaw, 0, 1, 1, 1);
      roofBuf.add(hipRoofGeo(rw, rd, h1 * 2.6), M, world, roofCol, 1.5);
      // Cap the steep skirt with a shallow upper hip
      trs(0, topY + h1, 0, 0, yaw, 0, 1, 1, 1);
      roofBuf.add(hipRoofGeo(rw * 0.55, rd * 0.55, h2), M, world, roofCol, 1.5);
      // Dormers
      const nd = Math.max(1, Math.floor(rw / 4.2));
      for (let i = 0; i < nd; i++) {
        const u = -rw * 0.5 + (i + 0.5) / nd * rw;
        const dz = rd * 0.5 - h1 * 0.45;
        const cy = topY + h1 * 0.36;
        // Dormer box, its little gable, and the lit window in its face — each
        // composed independently so nothing gets sheared by a post-multiply.
        const dyaw = ridgeAlongX ? 0 : PI * 0.5;
        const px = ridgeAlongX ? u : -dz + 0.2;
        const pz = ridgeAlongX ? -dz + 0.2 : -u;
        trs(px, cy, pz, 0, dyaw, 0, 1.15, 1.25, 1.1);
        wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
        trs(px, cy + 0.62, pz, 0, dyaw, 0, 1.3, 0.62, 1.2);
        roofBuf.add(prismGeo(), M, world, roofCol, 1.2);
        const fx = ridgeAlongX ? px : px - 0.56;
        const fz = ridgeAlongX ? pz - 0.56 : pz;
        trs(fx, cy + 0.05, fz, 0, dyaw, 0,
          ridgeAlongX ? 0.7 : 0.08, 0.75, ridgeAlongX ? 0.08 : 0.7);
        this._buf(block, 'glowWarm').add(boxGeo(), M, world, lin('#ffffff'), 0.5);
      }
      addFascia(rw * 0.5, rd * 0.5, topY);
      this._roofClutter(block, o, topY + h1 + h2, w, d, R, false);
      return;
    }

    if (kind === 'shed') {
      const rise = Math.min(rw, rd) * pitch * 0.55;
      const R2 = new Raw();
      const hw = rw * 0.5, hd = rd * 0.5;
      R2.quad([-hw, 0, -hd], [hw, 0, -hd], [hw, rise, hd], [-hw, rise, hd]);
      R2.quad([-hw, -0.16, hd], [hw, -0.16, hd], [hw, 0 - 0.16, -hd], [-hw, -0.16, -hd]);
      R2.quad([-hw, 0, hd], [-hw, rise, hd], [-hw, rise - 0.16, hd], [-hw, -0.16, hd]);
      trs(0, topY, 0, 0, yaw, 0, 1, 1, 1);
      roofBuf.add(R2.geo(), M, world, roofCol, 1.5);
      // Upstand wall at the high side
      trs(0, topY + rise * 0.5, (ridgeAlongX ? 1 : 0) * rd * 0.5, 0, yaw, 0,
        rw, rise, 0.22);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      addFascia(rw * 0.5, rd * 0.5, topY);
      this._roofClutter(block, o, topY + rise, w, d, R, false);
      return;
    }

    if (kind === 'hip') {
      const rise = Math.min(rw, rd) * pitch;
      trs(0, topY, 0, 0, yaw, 0, 1, 1, 1);
      roofBuf.add(hipRoofGeo(rw, rd, rise), M, world, roofCol, 1.5);
      // Ridge and hip capping
      const rl = Math.max(0.4, rw - rd);
      trs(0, topY + rise + 0.04, 0, 0, yaw, 0, rl, 0.18, 0.34);
      roofBuf.add(boxGeo(), M, world, roofCol, 1.0);
      addFascia(rw * 0.5, rd * 0.5, topY);
      this._roofClutter(block, o, topY + rise, w, d, R, false);
      return;
    }

    // gable
    const rise = Math.min(rw, rd) * pitch * 1.05;
    trs(0, topY, 0, 0, yaw, 0, rw, rise, rd);
    roofBuf.add(prismGeo(), M, world, roofCol, 1.5);
    trs(0, topY + rise + 0.03, 0, 0, yaw, 0, 0.36, 0.18, rd);
    roofBuf.add(boxGeo(), M, world, roofCol, 1.0);
    // Gable-end wall triangles and barge boards
    for (const s2 of [-1, 1]) {
      trs(0, topY, s2 * (rd * 0.5 - eave - 0.08), 0, yaw, 0, rw - eave * 2, rise * 0.98, 0.22);
      wallBuf.add(boxGeo(), M, world, wallCol, wallTile, tint);
      // The prism already covers it; the barge board rides the rake.
      for (const s3 of [-1, 1]) {
        const ang = Math.atan2(rise, rw * 0.5) * s3;
        const len = Math.hypot(rise, rw * 0.5);
        if (ridgeAlongX) {
          trs(-s3 * rw * 0.25, topY + rise * 0.5, s2 * (rd * 0.5 + 0.05),
            0, 0, ang, len, 0.15, 0.09);
        } else {
          trs(s2 * (rd * 0.5 + 0.05), topY + rise * 0.5, s3 * rw * 0.25,
            0, PI * 0.5, ang, len, 0.15, 0.09);
        }
        trimBuf.add(boxGeo(), M, world, fasciaCol, 0.6);
      }
    }
    addFascia(rw * 0.5, rd * 0.5, topY);
    this._roofClutter(block, o, topY + rise, w, d, R, false);
  }

  /** Water tanks, AC boxes, aerials and washing — the roofscape. */
  _roofClutter(block, o, y, w, d, R, flat) {
    const { world } = o;
    const metal = this._buf(block, 'metal');
    const wood = this._buf(block, 'wood');
    if (flat) {
      if (R.chance(0.75)) {
        // Rooftop water tank on a steel frame — the definitive Japanese rooftop.
        const tx = R.range(-w * 0.24, w * 0.24), tz = R.range(-d * 0.24, d * 0.24);
        const legH = R.range(0.8, 1.5), tr = R.range(0.75, 1.15), th = R.range(1.1, 1.7);
        for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
          trs(tx + sx * tr * 0.62, y + legH * 0.5, tz + sz * tr * 0.62, 0, 0, 0, 0.1, legH, 0.1);
          metal.add(boxGeo(), M, world, lin('#5a5570'), 0.4);
        }
        trs(tx, y + legH + th * 0.5, tz, 0, 0, 0, 1, 1, 1);
        metal.add(cylGeo(tr, tr, th, 12), M, world, lin('#9aa0ae'), 1.1);
        trs(tx, y + legH + th + 0.12, tz, 0, 0, 0, 1, 1, 1);
        metal.add(cylGeo(tr * 0.82, tr, 0.26, 12), M, world, lin('#b6bcc8'), 1.1);
      }
      if (R.chance(0.8)) {
        for (let i = 0; i < R.int(1, 3); i++) {
          trs(R.range(-w * 0.36, w * 0.36), y + 0.28, R.range(-d * 0.36, d * 0.36),
            0, R.range(0, PI), 0, R.range(0.7, 1.0), 0.55, R.range(0.5, 0.75));
          metal.add(boxGeo(), M, world, lin('#8f95a4'), 0.7);
        }
      }
      if (R.chance(0.5)) {
        // Stair head-house
        trs(R.range(-w * 0.22, w * 0.22), y + 1.1, R.range(-d * 0.22, d * 0.22),
          0, 0, 0, 1.9, 2.2, 1.7);
        this._buf(block, 'wall').add(boxGeo(), M, world,
          tintFor('#e0d3b4', MAP_AVG.plaster), 2.0);
      }
    }
    if (R.chance(0.72)) {
      // TV aerial
      const ax = R.range(-w * 0.32, w * 0.32), az = R.range(-d * 0.32, d * 0.32);
      const mh = R.range(1.6, 2.8);
      trs(ax, y + mh * 0.5, az, 0, 0, 0, 0.055, mh, 0.055);
      metal.add(boxGeo(), M, world, lin('#4d4468'), 0.4);
      const ay = R.range(0, PI);
      for (let i = 0; i < 5; i++) {
        const yy = y + mh * (0.55 + i * 0.1);
        trs(ax, yy, az, 0, ay, 0, 1.35 - i * 0.13, 0.035, 0.035);
        metal.add(boxGeo(), M, world, lin('#4d4468'), 0.3);
      }
    }
    if (R.chance(0.6)) {
      // A line of washing strung across the roof
      const cloth = this._buf(block, 'cloth');
      const y0 = y + R.range(0.9, 1.6);
      const x0 = -w * 0.36, x1 = w * 0.36;
      const zz = R.range(-d * 0.25, d * 0.25);
      for (const xx of [x0, x1]) {
        trs(xx, y + (y0 - y) * 0.5, zz, 0, 0, 0, 0.07, y0 - y, 0.07);
        wood.add(boxGeo(), M, world, tintFor('#8a6242', MAP_AVG.woodPlank), 0.4);
      }
      const pts = sagPath(x0, y0, zz, x1, y0, zz, 0.26, 8);
      cloth.add(tubeGeo(pts, 0.02, 3), null, world, lin('#cfc6cf'), 0.5);
      const n = R.int(3, 6);
      for (let i = 0; i < n; i++) {
        const t2 = (i + 0.6) / (n + 0.2);
        const p = pts[Math.round(t2 * (pts.length - 1))];
        const ch = R.range(0.6, 1.05), cw = R.range(0.4, 0.75);
        trs(p.x, p.y - ch * 0.5, p.z, 0, R.range(-0.2, 0.2), 0, cw, ch, 0.02);
        cloth.add(planeGeo(), M, world,
          tintFor(R.pick(['#f6ecd2', '#3fe0e8', '#ff4f9a', '#ffd23f', '#8fc45a']), MAP_AVG.fabric),
          0);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Mesh emission
  // -------------------------------------------------------------------------

  _addMesh(buf, mat, parent, opts = {}) {
    const g = buf && buf.build ? buf.build() : buf;
    if (!g) return null;
    const mesh = new THREE.Mesh(g, mat);
    mesh.castShadow = opts.cast !== false;
    mesh.receiveShadow = opts.receive !== false;
    mesh.name = opts.name || 'town.part';
    (parent || this.root).add(mesh);
    this._geoms.push(g);
    if (opts.outline) {
      attachOutline(mesh, {
        outlineColor: opts.outline,
        outlineWidth: opts.outlineWidth || 0.0032,
        outlineMinWorld: 0.004,
        outlineMaxWorld: 0.28,
      });
    }
    return mesh;
  }

  _bufIn(bufs, name) {
    let b = bufs[name];
    if (!b) { b = new MeshBuf(1024); bufs[name] = b; }
    return b;
  }

  _flush(bufs, parent, opts = {}) {
    for (const name of Object.keys(bufs)) {
      const mat = this._mats[name];
      if (!mat) continue;
      this._addMesh(bufs[name], mat, parent, {
        outline: OUTLINE_HEX[name] && opts.outline !== false ? OUTLINE_HEX[name] : null,
        cast: opts.cast,
        receive: opts.receive,
        name: (opts.name || 'town') + '.' + name,
      });
    }
  }

  /** Build one prop once, per material bucket, then instance it everywhere. */
  _instanced(bufs, insts, parent, name) {
    if (!insts.length) return null;
    const group = new THREE.Group();
    group.name = name;
    (parent || this.root).add(group);
    for (const bucket of Object.keys(bufs)) {
      const geo = bufs[bucket].build();
      if (!geo) continue;
      const mat = this._mats[bucket] || this._mats.trim;
      const im = new THREE.InstancedMesh(geo, mat, insts.length);
      im.name = name + '.' + bucket;
      im.castShadow = true;
      im.receiveShadow = true;
      let anyCol = false;
      for (let i = 0; i < insts.length; i++) {
        im.setMatrixAt(i, insts.m[i]);
        if (insts.c[i]) { im.setColorAt(i, insts.c[i]); anyCol = true; }
      }
      if (anyCol && im.instanceColor) im.instanceColor.needsUpdate = true;
      im.instanceMatrix.needsUpdate = true;
      this._geoms.push(geo);
      group.add(im);
      if (OUTLINE_HEX[bucket]) {
        attachOutline(im, {
          outlineColor: OUTLINE_HEX[bucket], outlineWidth: 0.003, outlineMaxWorld: 0.16,
        });
      }
    }
    return group;
  }

  _addTri(buf, surface) {
    if (!this.tri || !this.tri.addGeometry) return;
    const g = buf && buf.build ? buf.build() : buf;
    if (!g) return;
    this._triGroups.push(this.tri.addGeometry(g, null, surface, this));
    g.dispose();
  }

  _addBox(x, y, z, hx, hy, hz, rot = 0, surface = SURFACE.STONE) {
    if (!this.colliders || !this.colliders.addBox) return;
    V.set(x, y, z); V2.set(hx, hy, hz); Q.setFromAxisAngle(_up, rot);
    this._colliderIds.push(this.colliders.addBox(V, V2, Q, surface, this));
  }

  _addCyl(x, y, z, r, h, surface = SURFACE.STONE) {
    if (!this.colliders || !this.colliders.addCylinder) return;
    V.set(x, y, z); Q.identity();
    this._colliderIds.push(this.colliders.addCylinder(V, r, h, Q, surface, this));
  }

  // -------------------------------------------------------------------------
  // Landmarks
  // -------------------------------------------------------------------------

  _buildLandmarks() {
    this._lighthouse();
    this._arcade();
    this._shrine();
    this._docks();
    this._funfair();
    this._viaduct();
    this._windmill();
    this._greenhouses();
    this._waterwheels();
    this._observatory();
  }

  // --- lighthouse ----------------------------------------------------------
  _lighthouse() {
    const R = this.rng.fork('lighthouse');
    // The most westerly point of the town's coast: a real headland light sits
    // where the land runs out, not on a convenient flat.
    let bx = this.shoreX, bz = TOWN.zFrom - 20, best = Infinity;
    for (let z = TOWN.zFrom - 70; z < TOWN.zFrom + 60; z += 6) {
      const sx = this._shoreX(z, -880, -520, 1.6);
      if (sx < best) { best = sx; bx = sx; bz = z; }
    }
    const x = bx + 5, z = bz;
    const gy = Math.max(this._ground(x, z), 1.5);
    const baseY = gy + 1.2;
    this._carveFlat(x, z, 15, baseY, 9);

    const g = new THREE.Group();
    g.name = 'lighthouse';
    this.root.add(g);
    const bufs = {};
    const world = new THREE.Matrix4().makeTranslation(x, baseY, z);

    // Rock outcrop it stands on
    const rockCol = tintFor('#9a97a8', MAP_AVG.rock);
    for (let i = 0; i < 7; i++) {
      const a = (i / 7) * TAU + 0.3;
      const rr = R.range(6, 11);
      trs(Math.cos(a) * rr * 0.7, -R.range(0.6, 2.4), Math.sin(a) * rr * 0.7,
        R.range(-0.2, 0.2), R.range(0, PI), R.range(-0.2, 0.2),
        R.range(4, 8), R.range(2.4, 4.5), R.range(4, 8));
      this._bufIn(bufs, 'rock').add(sphGeo(1, 8, 6), M, world, rockCol, 2.6);
    }
    trs(0, -1.4, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'rock').add(cylGeo(9.5, 12.5, 4.5, 14), M, world, rockCol, 3.0);

    // Tower: four stacked frusta so the entasis reads, banded cream/terracotta.
    const H = 27;
    const bands = 6;
    let ry = 0;
    for (let i = 0; i < bands; i++) {
      const h = H / bands;
      const r0 = lerp(3.5, 1.9, i / bands);
      const r1 = lerp(3.5, 1.9, (i + 1) / bands);
      trs(0, ry + h * 0.5, 0, 0, 0, 0, 1, 1, 1);
      this._bufIn(bufs, i % 2 === 0 ? 'wall' : 'brick').add(
        cylGeo(r1, r0, h, 20), M, world,
        i % 2 === 0 ? tintFor('#f2e3c4', MAP_AVG.plaster) : tintFor('#c9603f', MAP_AVG.brick),
        2.6);
      ry += h;
    }
    // Windows up the shaft
    for (let i = 0; i < 5; i++) {
      const yy = 4 + i * 4.4;
      const rr = lerp(3.5, 1.9, yy / H);
      const a = i * 1.1;
      trs(Math.cos(a) * (rr - 0.1), yy, Math.sin(a) * (rr - 0.1), 0, -a, 0, 0.5, 1.0, 0.5);
      this._bufIn(bufs, 'glowWarm').add(boxGeo(), M, world, lin('#ffffff'), 0.6);
      trs(Math.cos(a) * (rr + 0.02), yy, Math.sin(a) * (rr + 0.02), 0, -a, 0, 1, 1, 1);
      this._bufIn(bufs, 'trim').add(frameGeo(0.7, 1.25, 0.12, 0.16), M, world, lin('#f6ecd2'), 0.5);
    }
    // Gallery
    trs(0, H + 0.35, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'stone').add(cylGeo(3.5, 3.0, 0.7, 20), M, world,
      tintFor('#ded3c0', MAP_AVG.cobble), 1.6);
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * TAU;
      trs(Math.cos(a) * 3.2, H + 1.25, Math.sin(a) * 3.2, 0, -a, 0, 0.07, 1.05, 0.07);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, world, lin('#3f3a58'), 0.4);
    }
    trs(0, H + 1.78, 0, PI * 0.5, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'metal').add(torusGeo(3.24, 0.06, 6, 24), M, world, lin('#3f3a58'), 0.5);
    // Lantern room
    trs(0, H + 3.0, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'glass').add(cylGeo(2.1, 2.1, 2.6, 12), M, world, lin('#7fd4d2'), 1.4);
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * TAU;
      trs(Math.cos(a) * 2.1, H + 3.0, Math.sin(a) * 2.1, 0, -a, 0, 0.11, 2.7, 0.11);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, world, lin('#4d4468'), 0.4);
    }
    trs(0, H + 3.0, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'glowWarm').add(cylGeo(1.0, 1.0, 1.5, 10), M, world, lin('#ffffff'), 1.0);
    // Copper dome + finial
    trs(0, H + 4.35, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'roofMetal').add(sphGeo(2.25, 16, 8, 0, TAU, 0, PI * 0.5), M, world,
      tintFor('#5f8f6a', MAP_AVG.roofMetal), 1.8);
    trs(0, H + 6.9, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'metal').add(cylGeo(0.05, 0.12, 1.4, 6), M, world, lin('#ffd23f'), 0.4);

    // Keeper's cottage
    const cw = 7, cd = 5.4, ch = 3.2;
    const cwm = new THREE.Matrix4().makeTranslation(x + 8.5, baseY, z + 4.5);
    trs(0, ch * 0.5, 0, 0, 0.4, 0, cw, ch, cd);
    this._bufIn(bufs, 'wall').add(boxGeo(), cwm.clone().multiply(M), null,
      tintFor('#f2e3c4', MAP_AVG.plaster), 2.4);
    trs(0, ch, 0, 0, 0.4, 0, cw + 1.1, 2.0, cd + 1.1);
    this._bufIn(bufs, 'roofTile').add(prismGeo(), cwm.clone().multiply(M), null,
      tintFor('#a3452f', MAP_AVG.roofTile), 1.5);
    for (let i = 0; i < 3; i++) {
      trs(-2.2 + i * 2.2, 1.7, -cd * 0.5 - 0.02, 0, 0.4, 0, 0.9, 1.1, 0.2);
      this._bufIn(bufs, 'glowWarm').add(boxGeo(), cwm.clone().multiply(M), null, lin('#ffffff'), 0.6);
    }

    this._flush(bufs, g, { name: 'lighthouse' });
    this._addCyl(x, baseY + H * 0.5, z, 3.2, H, SURFACE.STONE);
    this._addBox(x + 8.5, baseY + ch * 0.5, z + 4.5, cw * 0.5, ch * 0.5, cd * 0.5, 0.4);
    this.landmarks.lighthouse = { x, y: baseY, z, height: H + 7 };
  }

  // --- covered market arcade (drive-through) --------------------------------
  _arcade() {
    const R = this.rng.fork('arcade');
    const s = this.streets.find((st) => st.arcade);
    if (!s) return;
    const g = new THREE.Group();
    g.name = 'arcade';
    this.root.add(g);
    const bufs = {};

    const span = 7.9;            // half-span; carriageway is 12.5 m
    const spring = 3.5;          // where the arch springs from the wall head
    const x0 = this.arcadeX0, x1 = this.arcadeX1;
    const ribEvery = 4.3;
    const n = Math.max(6, Math.round((x1 - x0) / ribEvery));
    const timber = tintFor('#8a6242', MAP_AVG.woodPlank);
    const truss = tintFor('#b8562f', MAP_AVG.metalPlate);

    const yAt = (x) => {
      const L = s.line;
      let best = L[0], bd = Infinity;
      for (const p of L) { const d = Math.abs(p.x - x); if (d < bd) { bd = d; best = p; } }
      return best.y;
    };
    const zAt = (x) => {
      const L = s.line;
      let best = L[0], bd = Infinity;
      for (const p of L) { const d = Math.abs(p.x - x); if (d < bd) { bd = d; best = p; } }
      return best.z;
    };

    for (let i = 0; i <= n; i++) {
      const x = lerp(x0, x1, i / n);
      const z = zAt(x);
      const y = yAt(x);
      const w = new THREE.Matrix4().makeTranslation(x, y, z);
      // Side columns
      for (const sgn of [-1, 1]) {
        trs(0, spring * 0.5, sgn * span, 0, 0, 0, 0.34, spring, 0.34);
        this._bufIn(bufs, 'wood').add(boxGeo(), M, w, timber, 0.8);
        this._addBox(x, y + spring * 0.5, z + sgn * span, 0.22, spring * 0.5, 0.22);
      }
      // Arch rib, in the ZY plane
      trs(0, spring, 0, 0, PI * 0.5, 0, 1, 1, 1);
      this._bufIn(bufs, 'metal').add(arcGeo(span - 0.2, span, 0.22, 0, PI, 16), M, w, truss, 1.2);
      // Tie rod
      trs(0, spring + span * 0.42, 0, PI * 0.5, 0, 0, 1, 1, 1);
      this._bufIn(bufs, 'metal').add(cylGeo(0.05, 0.05, span * 1.82, 5), M, w, truss, 0.4);
    }

    // Roof sheeting between ribs — a translucent barrel that lets shafts down.
    const segs = 16;
    for (let i = 0; i < n; i++) {
      const xa = lerp(x0, x1, i / n), xb = lerp(x0, x1, (i + 1) / n);
      const za = zAt(xa), zb = zAt(xb);
      const ya = yAt(xa), yb = yAt(xb);
      // Leave a clerestory gap every third bay so light can actually fall in.
      const gap = (i % 3) === 1;
      const raw = new Raw();
      for (let k = 0; k < segs; k++) {
        if (gap && k > segs * 0.42 && k < segs * 0.58) continue;
        const t0 = (k / segs) * PI, t1 = ((k + 1) / segs) * PI;
        const p0 = [Math.cos(t0) * span, Math.sin(t0) * span];
        const p1 = [Math.cos(t1) * span, Math.sin(t1) * span];
        raw.quad(
          [xa, ya + spring + p0[1], za + p0[0]],
          [xb, yb + spring + p0[1], zb + p0[0]],
          [xb, yb + spring + p1[1], zb + p1[0]],
          [xa, ya + spring + p1[1], za + p1[0]],
        );
      }
      this._bufIn(bufs, 'shoji').add(raw.geo(), null, null,
        tintFor('#efe5cd', MAP_AVG.shoji), 1.8);
    }

    // Hanging bulbs down the centre line, on a sagging cable.
    const bulbInst = new InstBuf();
    for (let i = 0; i < n; i++) {
      const xa = lerp(x0, x1, i / n), xb = lerp(x0, x1, (i + 1) / n);
      const pts = sagPath(xa, yAt(xa) + spring + span * 0.72, zAt(xa),
        xb, yAt(xb) + spring + span * 0.72, zAt(xb), 0.5, 6);
      this._bufIn(bufs, 'metal').add(tubeGeo(pts, 0.025, 3), null, null, lin('#3f3a58'), 0.4);
      for (let k = 1; k < 5; k += 2) {
        const p = pts[k];
        bulbInst.push(new THREE.Matrix4().makeTranslation(p.x, p.y - 0.42, p.z),
          lin(R.pick(['#ffd23f', '#ffcf87', '#ff8a3d'])));
      }
    }
    // Bunting strung between the ribs
    for (let i = 0; i < n; i += 2) {
      const xa = lerp(x0, x1, i / n), xb = lerp(x0, x1, Math.min(1, (i + 2) / n));
      for (const sgn of [-1, 1]) {
        const pts = sagPath(xa, yAt(xa) + spring + 1.6, zAt(xa) + sgn * span * 0.62,
          xb, yAt(xb) + spring + 1.6, zAt(xb) + sgn * span * 0.62, 0.75, 8);
        this._bufIn(bufs, 'metal').add(tubeGeo(pts, 0.018, 3), null, null, lin('#4d4468'), 0.4);
        for (let k = 1; k < pts.length - 1; k++) {
          const p = pts[k];
          trs(p.x, p.y - 0.24, p.z, 0, 0, 0, 0.34, 0.48, 0.02);
          this._bufIn(bufs, 'cloth').add(planeGeo(), M, null,
            tintFor(R.pick(['#ff4f9a', '#ffd23f', '#3fe0e8', '#b6f24a', '#ff8a3d']), MAP_AVG.fabric), 0);
        }
      }
    }

    // Banners hung from the ribs, kanji facing the driver.
    for (let i = 1; i < n; i += 3) {
      const x = lerp(x0, x1, i / n);
      for (const sgn of [-1, 1]) {
        trs(x, yAt(x) + spring + 1.1, zAt(x) + sgn * (span - 0.55), 0, PI * 0.5, 0, 0.02, 2.4, 0.75);
        this._bufIn(bufs, 'sign').add(boxGeo(), M, null,
          tintFor(R.pick(['#f2e3c4', '#e0473f', '#3f9e9a']), MAP_AVG.signKanji), 0);
      }
    }

    // Light shafts: cheap, but this is the shot the arcade exists for.
    const shaftBuf = this._bufIn(bufs, 'shaft');
    const dir = new THREE.Vector3(0.42, -0.5, 0.76).normalize();
    for (let i = 1; i < n; i += 3) {
      const x = lerp(x0, x1, i / n);
      const z = zAt(x), y = yAt(x) + spring + span;
      const len = (y - yAt(x)) / 0.5;
      const segsL = 7;
      for (let k = 0; k < segsL; k++) {
        const f0 = k / segsL, f1 = (k + 1) / segsL;
        const c = lin('#ffe9c0').multiplyScalar(Math.pow(1 - f0, 1.4) * 0.9);
        const raw = new Raw();
        const wA = 1.5 + f0 * 2.4, wB = 1.5 + f1 * 2.4;
        const aX = x + dir.x * len * f0, aY = y + dir.y * len * f0, aZ = z + dir.z * len * f0;
        const bX = x + dir.x * len * f1, bY = y + dir.y * len * f1, bZ = z + dir.z * len * f1;
        raw.quad([aX - wA * 0.5, aY, aZ], [aX + wA * 0.5, aY, aZ],
          [bX + wB * 0.5, bY, bZ], [bX - wB * 0.5, bY, bZ]);
        shaftBuf.add(raw.geo(), null, null, c, 0);
      }
    }

    this._flush(bufs, g, { name: 'arcade' });
    if (bulbInst.length) {
      const bb = {};
      this._bufIn(bb, 'paper').add(sphGeo(0.13, 8, 6), null, null, lin('#ffffff'), 0.6);
      this._instanced(bb, bulbInst, g, 'arcade.bulbs');
    }
    // Shafts must not write depth or occlude; push them last.
    g.traverse((o) => { if (o.material === this._mats.shaft) { o.renderOrder = 5; o.castShadow = false; o.receiveShadow = false; } });

    const mid = (x0 + x1) * 0.5;
    this.landmarks.arcade = { x0, x1, x: mid, z: zAt(mid), y: yAt(mid), span, spring };
  }

  // --- Shinto shrine --------------------------------------------------------
  _shrine() {
    const R = this.rng.fork('shrine');
    const spot = this._flatSpotNear(this.inlandEnd + 95, TOWN.cz - 115, 45, 4, 15, 14);
    const g = new THREE.Group();
    g.name = 'shrine';
    this.root.add(g);
    const bufs = {};

    // A shrine has to be ABOVE you — the climb is the whole experience. The
    // terrain here is near-flat, so rather than hunt for a hill that may not
    // exist under a re-seeded island, the shrine builds its own: a battered
    // stone podium with retaining walls and a real flight of steps up to it.
    const groundY = this._ground(spot.x, spot.z);
    const podRise = 9.0;
    const topY = groundY + podRise;
    const startX = spot.x - 40;
    const startY = this._ground(startX, spot.z);
    const nSteps = 36;
    const runTotal = 26;
    const stepX0 = startX + 6, stepX1 = spot.x - 13;
    this._carveFlat(spot.x + 4, spot.z, 24, groundY, 12);

    const stoneCol = tintFor('#b0a894', MAP_AVG.cobble);
    const stoneDark = tintFor('#8e8677', MAP_AVG.cobble);
    const stepBuf = this._bufIn(bufs, 'stone');
    const stepTri = new MeshBuf(2048);

    // Podium: a battered retaining box under the whole precinct.
    const podW = 46, podD = 40;
    for (let i = 0; i < 5; i++) {
      const f = i / 5, f1 = (i + 1) / 5;
      const inset = f * 1.6;
      trs(spot.x + 6, groundY + podRise * (f + f1) * 0.5 - 0.6,
        spot.z, 0, 0, 0, podW - inset * 2, podRise / 5 + 1.2, podD - inset * 2);
      stepBuf.add(boxGeo(), M, null, i % 2 ? stoneDark : stoneCol, 2.2);
    }
    trs(spot.x + 6, topY + 0.2, spot.z, 0, 0, 0, podW - 3.0, 0.5, podD - 3.0);
    stepBuf.add(boxGeo(), M, null, tintFor('#c8c0ae', MAP_AVG.cobble), 2.4);
    stepTri.add(boxGeo(), M, null, stoneCol, 2.4);
    this._addBox(spot.x + 6, groundY + podRise * 0.5, spot.z,
      (podW - 3) * 0.5, podRise * 0.5, (podD - 3) * 0.5);

    // The flight itself: 36 real treads climbing the podium face.
    for (let i = 0; i < nSteps; i++) {
      const t = i / nSteps;
      const x = lerp(stepX0, stepX1, t);
      const y = lerp(startY, topY, t);
      const run = runTotal / nSteps;
      trs(x, y - 0.8, spot.z, 0, 0, 0, run * 1.04, 1.8, 9.0);
      stepBuf.add(boxGeo(), M, null, i % 2 ? stoneCol : stoneDark, 1.4);
      stepTri.add(boxGeo(), M, null, stoneCol, 1.4);
    }
    this._addTri(stepTri, SURFACE.STONE);
    // Flanking parapets of the stair, stepping down with it.
    for (const sgn of [-1, 1]) {
      for (let i = 0; i < nSteps; i += 3) {
        const t = i / nSteps;
        const x = lerp(stepX0, stepX1, t);
        const y = lerp(startY, topY, t);
        trs(x, y + 0.28, spot.z + sgn * 5.1, 0, 0, 0, runTotal / nSteps * 3.1, 1.9, 0.7);
        stepBuf.add(boxGeo(), M, null, tintFor('#9a9282', MAP_AVG.cobble), 1.4);
      }
    }

    // Torii at the foot of the steps: two battered pillars, curved kasagi.
    const torii = (tx, ty, scale) => {
      const verm = lin('#e0473f');
      const h = 7.2 * scale, sp = 5.4 * scale;
      for (const sgn of [-1, 1]) {
        trs(tx, ty + h * 0.5, spot.z + sgn * sp * 0.5, 0, 0, sgn * 0.022, 1, 1, 1);
        this._bufIn(bufs, 'trim').add(cylGeo(0.34 * scale, 0.44 * scale, h, 12), M, null, verm, 1.2);
        trs(tx, ty + 0.12, spot.z + sgn * sp * 0.5, 0, 0, 0, 1, 1, 1);
        this._bufIn(bufs, 'stone').add(cylGeo(0.6 * scale, 0.7 * scale, 0.5, 12), M, null,
          tintFor('#9a97a8', MAP_AVG.cobble), 0.9);
        this._addCyl(tx, ty + h * 0.5, spot.z + sgn * sp * 0.5, 0.42 * scale, h);
      }
      // nuki (lower tie) and gakuzuka
      trs(tx, ty + h * 0.74, spot.z, 0, 0, 0, 0.42 * scale, 0.42 * scale, sp + 1.1 * scale);
      this._bufIn(bufs, 'trim').add(boxGeo(), M, null, verm, 0.9);
      trs(tx, ty + h * 0.87, spot.z, 0, 0, 0, 0.34 * scale, 1.1 * scale, 0.34 * scale);
      this._bufIn(bufs, 'trim').add(boxGeo(), M, null, verm, 0.7);
      // shimaki + kasagi: the top beam curves up at the ends
      const segN = 14;
      for (let i = 0; i < segN; i++) {
        const f0 = i / segN - 0.5, f1 = (i + 1) / segN - 0.5;
        const z0 = spot.z + f0 * (sp + 2.4 * scale), z1 = spot.z + f1 * (sp + 2.4 * scale);
        const y0 = ty + h + Math.pow(Math.abs(f0) * 2, 2.6) * 0.32 * scale;
        const y1 = ty + h + Math.pow(Math.abs(f1) * 2, 2.6) * 0.32 * scale;
        trs(tx, (y0 + y1) * 0.5 + 0.28 * scale, (z0 + z1) * 0.5,
          Math.atan2(y1 - y0, z1 - z0), 0, 0,
          0.62 * scale, 0.34 * scale, Math.hypot(y1 - y0, z1 - z0) * 1.05);
        this._bufIn(bufs, 'trim').add(boxGeo(), M, null, verm, 0.8);
        trs(tx, (y0 + y1) * 0.5, (z0 + z1) * 0.5,
          Math.atan2(y1 - y0, z1 - z0), 0, 0,
          0.5 * scale, 0.26 * scale, Math.hypot(y1 - y0, z1 - z0) * 1.05);
        this._bufIn(bufs, 'trim').add(boxGeo(), M, null, lin('#a3452f'), 0.8);
      }
    };
    torii(startX + 2.5, startY, 1.0);
    torii(spot.x - 12, topY - 0.2, 0.72);

    // Stone lanterns: two at the foot on the approach, the rest lining the
    // path across the podium. Never mid-flight, where they would float off the
    // battered face of the retaining wall.
    for (let i = 0; i < 6; i++) {
      const onPodium = i > 0;
      const x = onPodium ? stepX1 + 3.0 + (i - 1) * 4.6 : startX + 3.0;
      const y = onPodium ? topY + 0.45 : startY;
      for (const sgn of [-1, 1]) {
        const lz = spot.z + sgn * 6.4;
        trs(x, y + 0.35, lz, 0, 0, 0, 1, 1, 1);
        this._bufIn(bufs, 'stone').add(cylGeo(0.28, 0.4, 0.7, 8), M, null, stoneCol, 0.8);
        trs(x, y + 1.05, lz, 0, 0, 0, 1, 1, 1);
        this._bufIn(bufs, 'stone').add(cylGeo(0.16, 0.16, 0.75, 8), M, null, stoneCol, 0.7);
        trs(x, y + 1.62, lz, 0, 0, 0, 0.62, 0.55, 0.62);
        this._bufIn(bufs, 'stone').add(boxGeo(), M, null, stoneCol, 0.6);
        trs(x, y + 1.62, lz, 0, 0, 0, 0.42, 0.42, 0.42);
        this._bufIn(bufs, 'glowAmber').add(boxGeo(), M, null, lin('#ffffff'), 0.5);
        trs(x, y + 2.0, lz, 0, PI * 0.25, 0, 1.0, 0.45, 1.0);
        this._bufIn(bufs, 'stone').add(cylGeo(0.05, 0.62, 0.45, 4), M, null, stoneCol, 0.6);
      }
    }

    // Honden: raised timber hall with a deep curved kawara roof and chigi.
    const hx = spot.x + 8, hz = spot.z, hy = topY;
    const hw = 9.5, hd = 7.5, hh = 3.6;
    const wm = new THREE.Matrix4().makeTranslation(hx, hy, hz);
    trs(0, 0.55, 0, 0, 0, 0, hw + 2.6, 1.1, hd + 2.6);
    this._bufIn(bufs, 'stone').add(boxGeo(), M, wm, stoneCol, 1.6);
    trs(0, 1.1 + hh * 0.5, 0, 0, 0, 0, hw, hh, hd);
    this._bufIn(bufs, 'wood').add(boxGeo(), wm.clone().multiply(M), null,
      tintFor('#8a6242', MAP_AVG.woodPlank), 1.8);
    // Verandah posts
    for (let i = 0; i < 6; i++) {
      const px = -hw * 0.5 - 1.0 + (i / 5) * (hw + 2.0);
      for (const sgn of [-1, 1]) {
        trs(px, 1.1 + hh * 0.5, sgn * (hd * 0.5 + 1.0), 0, 0, 0, 0.24, hh, 0.24);
        this._bufIn(bufs, 'trim').add(boxGeo(), wm.clone().multiply(M), null, lin('#e0473f'), 0.8);
      }
    }
    // Kawara over the honden: dark slate-blue. Painted onto the metal map
    // rather than the terracotta one, which fights any attempt to tint it cool.
    trs(0, 1.1 + hh, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'roofMetal').add(kawaraGeo(hw + 5.4, hd + 4.4, 3.3, 8),
      wm.clone().multiply(M), null, tintFor('#4e5468', MAP_AVG.roofMetal), 0, null, 0.5, 0.5);
    // Chigi (crossed finials) + katsuogi
    for (const sgn of [-1, 1]) {
      for (const s2 of [-1, 1]) {
        trs(sgn * (hd + 4.4) * 0.0, 1.1 + hh + 3.2, sgn * (hd + 4.4) * 0.45,
          0, 0, s2 * 0.42, 0.22, 3.0, 0.22);
        this._bufIn(bufs, 'trim').add(boxGeo(), wm.clone().multiply(M), null, lin('#ded3c0'), 0.6);
      }
    }
    for (let i = 0; i < 4; i++) {
      trs(0, 1.1 + hh + 3.42, -(hd + 4.4) * 0.3 + i * (hd + 4.4) * 0.2, PI * 0.5, 0, PI * 0.5, 1, 1, 1);
      this._bufIn(bufs, 'trim').add(cylGeo(0.2, 0.2, 2.0, 8), wm.clone().multiply(M), null,
        lin('#ded3c0'), 0.6);
    }
    // Shimenawa rope with shide, hung across the honden front
    const rope = sagPath(hx - hw * 0.42, hy + 4.0, hz - hd * 0.5 - 1.2,
      hx + hw * 0.42, hy + 4.0, hz - hd * 0.5 - 1.2, 0.45, 8);
    this._bufIn(bufs, 'cloth').add(tubeGeo(rope, 0.14, 6), null, null,
      tintFor('#efe5cd', MAP_AVG.fabric), 0.6);
    for (let i = 1; i < rope.length - 1; i += 2) {
      const p = rope[i];
      trs(p.x, p.y - 0.42, p.z, 0, 0, 0, 0.2, 0.7, 0.02);
      this._bufIn(bufs, 'cloth').add(planeGeo(), M, null, tintFor('#fdf6e6', MAP_AVG.fabric), 0);
    }
    // Komainu on plinths
    for (const sgn of [-1, 1]) {
      const kx = hx - hw * 0.5 - 3.4, kz = hz + sgn * (hd * 0.5 + 1.2);
      trs(kx, hy + 0.6, kz, 0, 0, 0, 0.9, 1.2, 0.9);
      this._bufIn(bufs, 'stone').add(boxGeo(), M, null, stoneCol, 0.8);
      trs(kx, hy + 1.55, kz, 0, 0, 0, 0.55, 0.7, 1.0);
      this._bufIn(bufs, 'stone').add(sphGeo(1, 8, 6), M, null, stoneCol, 0.7);
      trs(kx - 0.35, hy + 2.0, kz, 0, 0, 0, 0.42, 0.42, 0.42);
      this._bufIn(bufs, 'stone').add(sphGeo(1, 8, 6), M, null, stoneCol, 0.6);
    }
    // Ema rack
    for (let i = 0; i < 9; i++) {
      trs(hx - 3.0, hy + 1.7 - (i % 3) * 0.36, hz + hd * 0.5 + 3.2 + Math.floor(i / 3) * 0.3,
        0, 0.2, 0, 0.3, 0.24, 0.03);
      this._bufIn(bufs, 'wood').add(boxGeo(), M, null,
        tintFor(i % 2 ? '#e0bd85' : '#f2e3c4', MAP_AVG.woodPlank), 0.4);
    }

    this._flush(bufs, g, { name: 'shrine' });
    this._addBox(hx, hy + 1.1 + hh * 0.5, hz, hw * 0.5, hh * 0.5 + 0.6, hd * 0.5);
    this.landmarks.shrine = {
      x: hx, y: hy, z: hz,
      toriiX: startX + 2.5, toriiY: startY, toriiZ: spot.z,
      stepX0, stepX1, topY, startY,
    };
  }

  // --- harbour docks --------------------------------------------------------
  _docks() {
    const R = this.rng.fork('docks');
    const quay = this.streets[0];
    const g = new THREE.Group();
    g.name = 'docks';
    this.root.add(g);
    const bufs = {};
    const stoneCol = tintFor('#8f8c9e', MAP_AVG.cobble);
    const L = quay.line;
    const edgeOff = quay.width * 0.5 + TOWN.sidewalk;

    // Quay wall: a continuous face from the deck down into the water.
    for (let i = 0; i < L.length - 1; i++) {
      const a = L[i], b = L[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z;
      const dl = Math.hypot(dx, dz) || 1;
      const rx = -dz / dl, rz = dx / dl;
      const ax = a.x - rx * edgeOff, az = a.z - rz * edgeOff;
      const bx = b.x - rx * edgeOff, bz = b.z - rz * edgeOff;
      const raw = new Raw();
      raw.quad([ax, a.y + 0.2, az], [bx, b.y + 0.2, bz], [bx, -4.0, bz], [ax, -4.0, az]);
      raw.quad([ax, -4.0, az], [bx, -4.0, bz], [bx, b.y + 0.2, bz], [ax, a.y + 0.2, az]);
      // Deck strip filling out to the wall
      raw.quadUp([ax, a.y + 0.2, az], [ax + rx * 2.4, a.y + 0.2, az + rz * 2.4],
        [bx + rx * 2.4, b.y + 0.2, bz + rz * 2.4], [bx, b.y + 0.2, bz]);
      this._bufIn(bufs, 'stone').add(raw.geo(), null, null, stoneCol, 2.6);
      this._addBox((ax + bx) * 0.5 - rx * 0.6, (a.y - 3.6) * 0.5, (az + bz) * 0.5 - rz * 0.6,
        Math.max(1.4, dl * 0.55), 2.2, 1.4, Math.atan2(dx, dz));
    }

    // Bollards, fenders, crates, nets along the edge.
    const bollard = new InstBuf();
    for (let i = 2; i < L.length - 2; i += 2) {
      const a = L[i], b = L[i + 1];
      const dx = b.x - a.x, dz = b.z - a.z, dl = Math.hypot(dx, dz) || 1;
      const rx = -dz / dl, rz = dx / dl;
      bollard.push(new THREE.Matrix4().makeTranslation(
        a.x - rx * (edgeOff - 1.1), a.y + 0.2, a.z - rz * (edgeOff - 1.1)), null);
      if (R.chance(0.5)) {
        // Tyre fender hanging on the wall, facing out over the water
        trs(a.x - rx * edgeOff, a.y - 0.5, a.z - rz * edgeOff, 0, PI * 0.5, 0, 1, 1, 1);
        this._bufIn(bufs, 'dark').add(torusGeo(0.42, 0.13, 6, 10), M, null, lin('#3b3556'), 0.6);
      }
    }

    // Two timber piers reaching into the harbour.
    const pierZ = [TOWN.zFrom + 55, TOWN.zFrom + 165];
    const pierEnds = [];
    for (const pz of pierZ) {
      let base = L[0];
      for (const p of L) if (Math.abs(p.z - pz) < Math.abs(base.z - pz)) base = p;
      const px0 = base.x - edgeOff;
      const len = 46, wid = 7.5;
      const deckY = Math.max(base.y * 0.5, 2.4);
      const raw = new Raw();
      raw.quadUp([px0, deckY, pz - wid * 0.5], [px0 - len, deckY, pz - wid * 0.5],
        [px0 - len, deckY, pz + wid * 0.5], [px0, deckY, pz + wid * 0.5]);
      this._bufIn(bufs, 'wood').add(raw.geo(), null, null,
        tintFor('#8a6242', MAP_AVG.woodPlank), 1.4);
      // Fascia so the deck is not a knife edge
      for (const sgn of [-1, 1]) {
        trs(px0 - len * 0.5, deckY - 0.2, pz + sgn * wid * 0.5, 0, 0, 0, len, 0.4, 0.24);
        this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#5e4230', MAP_AVG.woodPlank), 0.9);
      }
      // Piles
      for (let i = 0; i < 9; i++) {
        const x = px0 - 2 - (i / 8) * (len - 4);
        for (const sgn of [-1, 1]) {
          trs(x, (deckY - 4) * 0.5, pz + sgn * (wid * 0.5 - 0.5), R.range(-0.03, 0.03), 0, R.range(-0.03, 0.03), 1, 1, 1);
          this._bufIn(bufs, 'wood').add(cylGeo(0.26, 0.3, deckY + 4, 8), M, null,
            tintFor('#5e4230', MAP_AVG.woodPlank), 1.0);
        }
      }
      this._addBox(px0 - len * 0.5, deckY - 0.3, pz, len * 0.5, 0.35, wid * 0.5, 0, SURFACE.WOOD);
      pierEnds.push({ x: px0 - len, z: pz, y: deckY, x0: px0, wid });
    }

    // Gantry cranes on the quay.
    const craneCol = tintFor('#ffd23f', MAP_AVG.metalPlate);
    const craneDark = lin('#4d4468');
    for (let ci = 0; ci < 2; ci++) {
      const cz = TOWN.zFrom + 20 + ci * 130;
      let base = L[0];
      for (const p of L) if (Math.abs(p.z - cz) < Math.abs(base.z - cz)) base = p;
      const cx = base.x - edgeOff + 5.5;
      const cy = base.y + 0.2;
      const legH = 17, gauge = 11;
      for (const sx of [-1, 1]) {
        for (const sz of [-1, 1]) {
          trs(cx + sx * 5.0, cy + legH * 0.5, cz + sz * gauge * 0.5, 0, 0, sx * 0.055, 0.75, legH, 0.75);
          this._bufIn(bufs, 'metal').add(boxGeo(), M, null, craneCol, 1.2);
        }
        this._addBox(cx + sx * 5.0, cy + legH * 0.5, cz, 0.7, legH * 0.5, gauge * 0.5 + 0.7);
      }
      // Portal beam + boom reaching over the water
      trs(cx, cy + legH + 0.9, cz, 0, 0, 0, 13.0, 1.5, gauge + 2.0);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, null, craneCol, 1.4);
      trs(cx - 17, cy + legH + 1.4, cz, 0, 0, -0.06, 26, 0.9, 2.4);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, null, craneCol, 1.4);
      trs(cx + 9, cy + legH + 1.4, cz, 0, 0, 0.03, 12, 0.8, 2.0);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, null, craneCol, 1.4);
      // Lattice bracing
      for (let i = 0; i < 9; i++) {
        const bx = cx - 17 - 11 + i * 3.0;
        trs(bx, cy + legH + 2.6, cz, 0, 0, (i % 2 ? 1 : -1) * 0.9, 3.2, 0.22, 0.22);
        this._bufIn(bufs, 'metal').add(boxGeo(), M, null, craneDark, 0.6);
      }
      // Machinery house + trolley + hook
      trs(cx + 7.5, cy + legH + 3.2, cz, 0, 0, 0, 4.4, 2.8, 4.0);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, null, lin('#5c6a80'), 1.2);
      const tx = cx - 12;
      trs(tx, cy + legH + 0.4, cz, 0, 0, 0, 2.4, 1.2, 2.4);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, null, craneDark, 0.8);
      const hookPts = [new THREE.Vector3(tx, cy + legH - 0.2, cz), new THREE.Vector3(tx, cy + 5.5, cz)];
      this._bufIn(bufs, 'metal').add(tubeGeo(hookPts, 0.06, 4), null, null, craneDark, 0.5);
      trs(tx, cy + 4.6, cz, 0, 0, 0, 2.2, 1.4, 2.2);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, null, lin('#8f95a4'), 0.8);
    }

    // Container stacks.
    // Muted down hard: raw pop colours at this size read as unlit billboards.
    const contCols = ['#a8483f', '#3f7d78', '#48628f', '#c39a3f', '#b06a3a', '#6a5a8f'];
    for (let s = 0; s < 7; s++) {
      const cz = TOWN.zFrom + 40 + s * 26 + R.range(-6, 6);
      let base = L[0];
      for (const p of L) if (Math.abs(p.z - cz) < Math.abs(base.z - cz)) base = p;
      const cx = base.x - edgeOff + R.range(4, 9);
      const cy = base.y + 0.2;
      const stack = R.int(1, 3);
      for (let i = 0; i < stack; i++) {
        const cl = R.range(11.0, 12.4), cw = 2.44, chh = 2.6;
        trs(cx + R.range(-0.35, 0.35), cy + chh * 0.5 + i * chh, cz + R.range(-0.3, 0.3),
          0, R.range(-0.05, 0.05), 0, cw, chh, cl);
        this._bufIn(bufs, 'metal').add(boxGeo(), M, null,
          tintFor(R.pick(contCols), MAP_AVG.metalPlate), 1.1);
        // End doors and corrugation, so it is not a plain block
        trs(cx, cy + chh * 0.5 + i * chh, cz + R.range(5.4, 6.0), 0, 0, 0, cw * 0.92, chh * 0.86, 0.12);
        this._bufIn(bufs, 'metal').add(boxGeo(), M, null, lin('#8f95a4'), 0.6);
        for (let k = 0; k < 9; k++) {
          trs(cx, cy + chh * 0.5 + i * chh, cz - 5.4 + k * 1.25, 0, 0, 0, cw + 0.1, chh * 0.9, 0.1);
          this._bufIn(bufs, 'metal').add(boxGeo(), M, null, lin('#6f7482'), 0.6);
        }
      }
      this._addBox(cx, cy + stack * 1.3, cz, 1.4, stack * 1.3, 6.2, 0, SURFACE.METAL);
    }

    // Moored fishing boats.
    for (let i = 0; i < 7; i++) {
      const pe = pierEnds[i % 2];
      const along = R.range(6, 40);
      const bx = pe.x0 - along;
      const bz = pe.z + (i % 2 ? 1 : -1) * (pe.wid * 0.5 + R.range(2.2, 3.4));
      this._boat(bufs, bx, bz, R.range(-0.12, 0.12) + (i % 2 ? 0 : PI), R);
    }
    // A couple anchored out in the bay for depth.
    for (let i = 0; i < 3; i++) {
      this._boat(bufs, this.shoreX - R.range(60, 130), TOWN.zFrom + R.range(20, 220),
        R.range(0, TAU), R, 1.25);
    }

    // Nets, floats and crates heaped on the quay.
    for (let i = 0; i < 26; i++) {
      const t = R.range(0.08, 0.92);
      const p = L[Math.floor(t * (L.length - 1))];
      const dx = -1;
      const x = p.x - edgeOff + R.range(0.8, 2.2) * -dx;
      const z = p.z + R.range(-3, 3);
      const y = p.y + 0.2;
      const which = R.next();
      if (which < 0.4) {
        const s = R.range(0.5, 0.85);
        trs(x, y + s * 0.5, z, 0, R.range(0, PI), 0, s, s, s * 1.2);
        this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#8a6242', MAP_AVG.woodPlank), 0.7);
      } else if (which < 0.7) {
        trs(x, y + 0.3, z, 0, R.range(0, PI), 0, R.range(1.4, 2.2), 0.55, R.range(1.0, 1.8));
        this._bufIn(bufs, 'cloth').add(sphGeo(1, 8, 5), M, null,
          tintFor(R.pick(['#3f9e9a', '#4a7f2f', '#5c6a80']), MAP_AVG.fabric), 1.0);
      } else {
        for (let k = 0; k < 3; k++) {
          trs(x + R.range(-0.5, 0.5), y + 0.28, z + R.range(-0.5, 0.5), 0, 0, 0, 1, 1, 1);
          this._bufIn(bufs, 'trim').add(sphGeo(0.28, 8, 6), M, null,
            lin(R.pick(['#ff8a3d', '#ffd23f', '#e0473f', '#f2e3c4'])), 0.4);
        }
      }
    }
    // Buoys bobbing in the harbour
    for (let i = 0; i < 16; i++) {
      const bx = this.shoreX - R.range(10, 90);
      const bz = TOWN.zFrom + R.range(0, 260);
      trs(bx, -0.1, bz, 0, 0, 0, 1, 1, 1);
      this._bufIn(bufs, 'trim').add(sphGeo(0.42, 8, 6), M, null,
        lin(R.pick(['#ff4f9a', '#ffd23f', '#3fe0e8'])), 0.5);
      trs(bx, 0.5, bz, 0, 0, 0, 1, 1, 1);
      this._bufIn(bufs, 'metal').add(cylGeo(0.04, 0.04, 0.8, 4), M, null, lin('#4d4468'), 0.3);
    }

    this._flush(bufs, g, { name: 'docks' });
    if (bollard.length) {
      const bb = {};
      this._bufIn(bb, 'metal').add(cylGeo(0.19, 0.24, 0.66, 8), new THREE.Matrix4().makeTranslation(0, 0.33, 0), null, lin('#4d4468'), 0.5);
      this._bufIn(bb, 'metal').add(sphGeo(0.2, 8, 5), new THREE.Matrix4().makeTranslation(0, 0.68, 0), null, lin('#5c6a80'), 0.4);
      this._instanced(bb, bollard, g, 'docks.bollards');
    }
    this.landmarks.docks = { x: this.shoreX, z: TOWN.zFrom + 120, piers: pierEnds };
  }

  _boat(bufs, x, z, rot, R, scale = 1) {
    const w = new THREE.Matrix4().compose(
      new THREE.Vector3(x, 0, z),
      new THREE.Quaternion().setFromAxisAngle(_up, rot),
      new THREE.Vector3(scale, scale, scale));
    const hullCol = tintFor(R.pick(['#f2e3c4', '#4a7fa8', '#3f9e9a', '#e0473f']), MAP_AVG.woodPlank);
    const L = R.range(7.5, 11.5), B = R.range(2.4, 3.2);
    // Hull: a tapered wedge with a raised sheer, not a floating box.
    const raw = new Raw();
    const segs = 8;
    for (let i = 0; i < segs; i++) {
      const f0 = i / segs, f1 = (i + 1) / segs;
      const t0 = Math.sin(f0 * PI), t1 = Math.sin(f1 * PI);
      const b0 = B * 0.5 * Math.pow(t0, 0.55), b1 = B * 0.5 * Math.pow(t1, 0.55);
      const z0 = -L * 0.5 + f0 * L, z1 = -L * 0.5 + f1 * L;
      const sheer0 = 0.85 + 0.5 * Math.pow(Math.abs(f0 - 0.5) * 2, 2);
      const sheer1 = 0.85 + 0.5 * Math.pow(Math.abs(f1 - 0.5) * 2, 2);
      for (const sgn of [-1, 1]) {
        const A = [sgn * b0, sheer0, z0], Bp = [sgn * b1, sheer1, z1];
        const C = [sgn * b1 * 0.35, -0.75, z1], D = [sgn * b0 * 0.35, -0.75, z0];
        if (sgn > 0) raw.quad(A, Bp, C, D); else raw.quad(D, C, Bp, A);
      }
      // Deck
      raw.quadUp([-b0, sheer0, z0], [b0, sheer0, z0], [b1, sheer1, z1], [-b1, sheer1, z1]);
    }
    this._bufIn(bufs, 'wood').add(raw.geo(), null, w, hullCol, 1.6);
    // Gunwale rubbing strake
    for (const sgn of [-1, 1]) {
      trs(sgn * B * 0.48, 0.9, 0, 0, 0, 0, 0.12, 0.16, L * 0.9);
      this._bufIn(bufs, 'trim').add(boxGeo(), M, w, lin('#3b3556'), 0.6);
    }
    // Wheelhouse
    trs(0, 1.75, L * 0.16, 0, 0, 0, B * 0.72, 1.6, L * 0.24);
    this._bufIn(bufs, 'wall').add(boxGeo(), M, w, tintFor('#f2e3c4', MAP_AVG.plaster), 1.4);
    trs(0, 2.0, L * 0.16 - L * 0.13, 0, 0, 0, B * 0.55, 0.7, 0.08);
    this._bufIn(bufs, 'glowWarm').add(boxGeo(), M, w, lin('#ffffff'), 0.5);
    trs(0, 2.62, L * 0.16, 0, 0, 0, B * 0.8, 0.16, L * 0.28);
    this._bufIn(bufs, 'roofMetal').add(boxGeo(), M, w, tintFor('#4a7fa8', MAP_AVG.roofMetal), 0.9);
    // Mast + rigging + a couple of floats
    trs(0, 3.6, -L * 0.06, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'wood').add(cylGeo(0.07, 0.1, 5.0, 6), M, w, tintFor('#5e4230', MAP_AVG.woodPlank), 0.6);
    const rig = sagPath(0, 6.0, -L * 0.06, 0, 1.0, L * 0.46, 0.25, 6);
    this._bufIn(bufs, 'metal').add(tubeGeo(rig, 0.02, 3), null, w, lin('#4d4468'), 0.4);
    const rig2 = sagPath(0, 6.0, -L * 0.06, 0, 1.0, -L * 0.46, 0.25, 6);
    this._bufIn(bufs, 'metal').add(tubeGeo(rig2, 0.02, 3), null, w, lin('#4d4468'), 0.4);
    for (let i = 0; i < 3; i++) {
      trs(B * 0.42 * (i % 2 ? 1 : -1), 0.85, -L * 0.2 + i * 1.4, 0, 0, 0, 1, 1, 1);
      this._bufIn(bufs, 'trim').add(sphGeo(0.26, 8, 5), M, w,
        lin(R.pick(['#ff8a3d', '#ffd23f', '#e0473f'])), 0.4);
    }
  }

  // --- funfair with a separable ferris wheel ---------------------------------
  _funfair() {
    const R = this.rng.fork('funfair');
    const spot = this._flatSpotNear(this.quayX + 22, TOWN.zTo + 58, 40, 3);
    const gy = spot.y;
    this._carveFlat(spot.x, spot.z, 42, gy, 12);
    const g = new THREE.Group();
    g.name = 'funfair';
    this.root.add(g);
    const bufs = {};

    // --- ferris wheel: its own group so powerplay can cut it loose ----------
    const wheelR = 21;
    const hubY = gy + wheelR + 3.6;
    const wheelGroup = new THREE.Group();
    wheelGroup.name = 'ferrisWheel';
    wheelGroup.position.set(spot.x, hubY, spot.z);
    g.add(wheelGroup);
    const wbufs = {};
    const rimCol = tintFor('#ffd23f', MAP_AVG.metalPlate);
    const spokeCol = lin('#f6ecd2');
    // The rims stay in the XY plane: the wheel stands upright and turns about Z.
    for (const sz of [-1.6, 1.6]) {
      trs(0, 0, sz, 0, 0, 0, 1, 1, 1);
      this._bufIn(wbufs, 'metal').add(torusGeo(wheelR, 0.34, 6, 40), M, null, rimCol, 1.4);
      trs(0, 0, sz, 0, 0, 0, 1, 1, 1);
      this._bufIn(wbufs, 'metal').add(torusGeo(qz(wheelR * 0.55), 0.2, 6, 32), M, null, rimCol, 1.2);
    }
    const nSpoke = 16;
    for (let i = 0; i < nSpoke; i++) {
      const a = (i / nSpoke) * TAU;
      for (const sz of [-1.6, 1.6]) {
        trs(Math.cos(a) * wheelR * 0.5, Math.sin(a) * wheelR * 0.5, sz, 0, 0, a + PI * 0.5,
          0.11, wheelR, 0.11);
        this._bufIn(wbufs, 'metal').add(boxGeo(), M, null, spokeCol, 0.7);
      }
      // Cross bracing between the rims
      trs(Math.cos(a) * wheelR, Math.sin(a) * wheelR, 0, PI * 0.5, 0, 0, 0.13, 3.4, 0.13);
      this._bufIn(wbufs, 'metal').add(boxGeo(), M, null, spokeCol, 0.6);
    }
    trs(0, 0, 0, PI * 0.5, 0, 0, 1, 1, 1);
    this._bufIn(wbufs, 'metal').add(cylGeo(1.5, 1.5, 4.4, 12), M, null, lin('#5c6a80'), 1.0);
    // Gondolas hang from the rim; they stay upright because they are separate
    // children of the wheel that we counter-rotate each frame.
    this._gondolas = [];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU;
      const pod = new THREE.Group();
      pod.position.set(Math.cos(a) * wheelR, Math.sin(a) * wheelR, 0);
      wheelGroup.add(pod);
      const pb = {};
      const col = tintFor(R.pick(['#ff4f9a', '#3fe0e8', '#ffd23f', '#b6f24a', '#ff8a3d', '#8b5cf6']),
        MAP_AVG.metalPlate);
      trs(0, -1.5, 0, 0, 0, 0, 0.14, 1.6, 0.14);
      this._bufIn(pb, 'metal').add(boxGeo(), M, null, lin('#5c6a80'), 0.5);
      trs(0, -3.0, 0, 0, 0, 0, 2.4, 1.6, 3.0);
      this._bufIn(pb, 'metal').add(boxGeo(), M, null, col, 1.0);
      trs(0, -3.9, 0, 0, 0, 0, 2.6, 0.4, 3.2);
      this._bufIn(pb, 'metal').add(boxGeo(), M, null, lin('#f6ecd2'), 0.8);
      trs(0, -2.3, 0, 0, 0, 0, 2.5, 0.3, 3.1);
      this._bufIn(pb, 'roofMetal').add(boxGeo(), M, null, col, 0.8);
      this._flush(pb, pod, { name: 'gondola', outline: false });
      this._gondolas.push(pod);
    }
    this._flush(wbufs, wheelGroup, { name: 'ferris' });

    // A-frame supports and the base
    for (const sz of [-1, 1]) {
      for (const sx of [-1, 1]) {
        const footX = sx * 13, footZ = sz * 9;
        const dx = -footX, dz = -footZ, dy = wheelR + 3.6;
        const len = Math.hypot(dx, dy, dz);
        const mid = new THREE.Vector3(spot.x + footX * 0.5, gy + dy * 0.5, spot.z + footZ * 0.5);
        const dir = new THREE.Vector3(dx, dy, dz).normalize();
        const q = new THREE.Quaternion().setFromUnitVectors(_up, dir);
        M.compose(mid, q, new THREE.Vector3(0.85, len, 0.85));
        this._bufIn(bufs, 'metal').add(boxGeo(), M, null, rimCol, 1.2);
      }
      trs(spot.x, gy + 0.5, spot.z + sz * 9, 0, 0, 0, 28, 1.0, 2.4);
      this._bufIn(bufs, 'stone').add(boxGeo(), M, null, tintFor('#8f8c9e', MAP_AVG.cobble), 1.6);
      this._addBox(spot.x, gy + 0.5, spot.z + sz * 9, 14, 0.5, 1.2);
    }

    // Helter-skelter, carousel, booths and string lights.
    const hx = spot.x + 34, hz = spot.z - 14;
    for (let i = 0; i < 7; i++) {
      const r = lerp(4.2, 0.8, i / 7);
      trs(hx, gy + i * 2.1 + 1.05, hz, 0, 0, 0, 1, 1, 1);
      this._bufIn(bufs, 'trim').add(cylGeo(lerp(4.2, 0.8, (i + 1) / 7), r, 2.1, 14), M, null,
        lin(i % 2 ? '#f6ecd2' : '#e0473f'), 1.2);
    }
    trs(hx, gy + 16.4, hz, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'roofMetal').add(cylGeo(0.05, 1.5, 2.6, 12), M, null,
      tintFor('#4a7fa8', MAP_AVG.roofMetal), 1.0);
    this._addCyl(hx, gy + 8, hz, 3.4, 16);

    const cx = spot.x + 30, cz = spot.z + 22;
    trs(cx, gy + 0.35, cz, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'wood').add(cylGeo(8.5, 8.5, 0.7, 20), M, null,
      tintFor('#8a6242', MAP_AVG.woodPlank), 1.6);
    const carousel = new THREE.Group();
    carousel.position.set(cx, gy + 0.7, cz);
    g.add(carousel);
    const cb = {};
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * TAU;
      trs(Math.cos(a) * 7.0, 2.0, Math.sin(a) * 7.0, 0, 0, 0, 1, 1, 1);
      this._bufIn(cb, 'metal').add(cylGeo(0.11, 0.11, 4.0, 6), M, null, lin('#ffd23f'), 0.6);
      trs(Math.cos(a) * 7.0, 1.3, Math.sin(a) * 7.0, 0, -a, 0, 0.55, 1.1, 1.5);
      this._bufIn(cb, 'trim').add(sphGeo(1, 8, 6), M, null,
        lin(['#f6ecd2', '#e0473f', '#4a7fa8'][i % 3]), 0.6);
    }
    trs(0, 4.3, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(cb, 'fabric').add(cylGeo(1.0, 9.0, 2.0, 16), M, null,
      tintFor('#ff4f9a', MAP_AVG.awningStripe), 1.6);
    this._flush(cb, carousel, { name: 'carousel' });
    this._spinners.push({ obj: carousel, speed: 0.22 });
    this._addCyl(cx, gy + 2, cz, 8.6, 4);

    // Ticket booths
    for (let i = 0; i < 3; i++) {
      const bx = spot.x - 22 + i * 12, bz = spot.z + 26 + R.range(-3, 3);
      trs(bx, gy + 1.4, bz, 0, R.range(-0.3, 0.3), 0, 3.0, 2.8, 2.6);
      this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#f2e3c4', MAP_AVG.woodPlank), 1.4);
      trs(bx, gy + 3.1, bz, 0, 0, 0, 3.8, 0.9, 3.4);
      this._bufIn(bufs, 'fabric').add(prismGeo(), M, null,
        tintFor(R.pick(['#e0473f', '#3fe0e8', '#ffd23f']), MAP_AVG.awningStripe), 1.2);
      trs(bx, gy + 1.7, bz - 1.35, 0, 0, 0, 1.6, 1.0, 0.1);
      this._bufIn(bufs, 'glowWarm').add(boxGeo(), M, null, lin('#ffffff'), 0.5);
      this._addBox(bx, gy + 1.4, bz, 1.6, 1.4, 1.4);
    }
    // String lights across the fairground
    for (let i = 0; i < 6; i++) {
      const ax = spot.x - 28 + i * 12, az = spot.z + 34;
      const bx = ax + 12, bz = spot.z + 34;
      trs(ax, gy + 3.0, az, 0, 0, 0, 0.14, 6.0, 0.14);
      this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#5e4230', MAP_AVG.woodPlank), 0.5);
      const pts = sagPath(ax, gy + 5.8, az, bx, gy + 5.8, bz, 1.0, 8);
      this._bufIn(bufs, 'metal').add(tubeGeo(pts, 0.02, 3), null, null, lin('#4d4468'), 0.4);
      for (let k = 1; k < pts.length - 1; k++) {
        trs(pts[k].x, pts[k].y - 0.2, pts[k].z, 0, 0, 0, 1, 1, 1);
        this._bufIn(bufs, 'paper').add(sphGeo(0.16, 6, 5), M, null,
          lin(R.pick(['#ffd23f', '#ff4f9a', '#3fe0e8'])), 0.4);
      }
    }

    this._flush(bufs, g, { name: 'funfair' });
    this._spinners.push({ obj: wheelGroup, speed: 0.055, axis: 'z', pods: this._gondolas });
    this.ferrisWheel = {
      root: wheelGroup, radius: wheelR,
      center: new THREE.Vector3(spot.x, hubY, spot.z),
      /** Detach for the powerplay: the wheel becomes a free object. */
      release: () => {
        const w = wheelGroup;
        this._spinners = this._spinners.filter((s) => s.obj !== w);
        w.getWorldPosition(V);
        this.root.remove(w);
        return w;
      },
    };
    this.landmarks.funfair = { x: spot.x, y: gy, z: spot.z, wheelR };
  }

  // --- rail viaduct ---------------------------------------------------------
  _viaduct() {
    const R = this.rng.fork('viaduct');
    const ax = this.inlandEnd + 44, az = TOWN.zTo - 10;
    const bx = this.inlandEnd + 176, bz = TOWN.zTo - 220;
    const g = new THREE.Group();
    g.name = 'viaduct';
    this.root.add(g);
    const bufs = {};

    const len = Math.hypot(bx - ax, bz - az);
    const nArch = Math.max(5, Math.round(len / 22));
    let maxG = -Infinity;
    for (let i = 0; i <= nArch; i++) {
      const t = i / nArch;
      maxG = Math.max(maxG, this._ground(lerp(ax, bx, t), lerp(az, bz, t)));
    }
    const deckY = maxG + 14;
    const dirX = (bx - ax) / len, dirZ = (bz - az) / len;
    const yaw = Math.atan2(dirX, dirZ);
    const stone = tintFor('#c0a887', MAP_AVG.cobble);
    const stoneDark = tintFor('#9a8468', MAP_AVG.cobble);
    const span = len / nArch;

    for (let i = 0; i < nArch; i++) {
      const t0 = i / nArch, t1 = (i + 1) / nArch;
      const cx = lerp(ax, bx, (t0 + t1) * 0.5), cz = lerp(az, bz, (t0 + t1) * 0.5);
      // Pier — unless it would stand in a street. The viaduct crosses several
      // town roads, and its piers used to land square on the carriageway
      // (T15/T16 both had one): a 5 x 8 m stone column with a collider, sitting
      // in the road, right where the map says "drive here". The arches span
      // the gap perfectly well without that one leg.
      const px = lerp(ax, bx, t0), pz = lerp(az, bz, t0);
      const pgy = this._ground(px, pz);
      if (!this._footprintOnRoad(px, pz, 5.2)) {
        trs(px, (pgy + deckY - 3.0) * 0.5, pz, 0, yaw, 0, 5.0, deckY - 3.0 - pgy + 1.0, 8.0);
        this._bufIn(bufs, 'stone').add(boxGeo(), M, null, stone, 2.6);
        this._addBox(px, (pgy + deckY) * 0.5, pz, 2.6, (deckY - pgy) * 0.5, 4.2, yaw);
      }
      // Arch ring spanning to the next pier
      trs(cx, deckY - 3.0, cz, 0, yaw + PI * 0.5, 0, 1, 1, 1);
      this._bufIn(bufs, 'stone').add(arcGeo(span * 0.5 - 1.0, span * 0.5, 8.4, 0, PI, 12),
        M, null, stoneDark, 2.2);
      // Spandrel walls above the arch haunches
      for (const sgn of [-1, 1]) {
        trs(cx + dirX * sgn * span * 0.36, deckY - 1.4, cz + dirZ * sgn * span * 0.36,
          0, yaw, 0, span * 0.26, 3.2, 8.4);
        this._bufIn(bufs, 'stone').add(boxGeo(), M, null, stone, 2.4);
      }
    }
    // Deck, parapets, ballast and rails
    const mx = (ax + bx) * 0.5, mz = (az + bz) * 0.5;
    trs(mx, deckY + 0.4, mz, 0, yaw, 0, 9.2, 0.8, len + 6);
    this._bufIn(bufs, 'stone').add(boxGeo(), M, null, stone, 2.6);
    for (const sgn of [-1, 1]) {
      trs(mx + (-dirZ) * sgn * 4.2, deckY + 1.5, mz + dirX * sgn * 4.2, 0, yaw, 0, 0.6, 1.4, len + 6);
      this._bufIn(bufs, 'stone').add(boxGeo(), M, null, stone, 2.2);
      trs(mx + (-dirZ) * sgn * 4.2, deckY + 2.28, mz + dirX * sgn * 4.2, 0, yaw, 0, 0.9, 0.18, len + 6);
      this._bufIn(bufs, 'trim').add(boxGeo(), M, null, lin('#ded3c0'), 0.8);
    }
    trs(mx, deckY + 1.05, mz, 0, yaw, 0, 6.4, 0.5, len + 6);
    this._bufIn(bufs, 'rock').add(boxGeo(), M, null, tintFor('#8f8c9e', MAP_AVG.rock), 1.2);
    for (const sgn of [-1, 1]) {
      trs(mx + (-dirZ) * sgn * 0.75, deckY + 1.36, mz + dirX * sgn * 0.75, 0, yaw, 0,
        0.14, 0.16, len + 6);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, null, lin('#6b6a80'), 1.0);
    }
    // Sleepers
    const nSl = Math.floor(len / 2.4);
    for (let i = 0; i < nSl; i++) {
      const t = (i + 0.5) / nSl;
      trs(lerp(ax, bx, t), deckY + 1.22, lerp(az, bz, t), 0, yaw, 0, 2.6, 0.16, 0.3);
      this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#5e4230', MAP_AVG.woodPlank), 0.7);
    }

    this._flush(bufs, g, { name: 'viaduct' });
    this.landmarks.viaduct = { ax, az, bx, bz, deckY };
  }

  // --- windmill -------------------------------------------------------------
  _windmill() {
    const R = this.rng.fork('windmill');
    const spot = this._flatSpotNear(this.inlandEnd + 150, TOWN.cz + 165, 55, 5, 15, 12);
    const gy = spot.y;
    this._carveFlat(spot.x, spot.z, 16, gy, 8);
    const g = new THREE.Group();
    g.name = 'windmill';
    this.root.add(g);
    const bufs = {};
    const w = new THREE.Matrix4().makeTranslation(spot.x, gy, spot.z);

    const H = 15;
    for (let i = 0; i < 5; i++) {
      const h = H / 5;
      trs(0, i * h + h * 0.5, 0, 0, 0, 0, 1, 1, 1);
      this._bufIn(bufs, 'stone').add(
        cylGeo(lerp(4.4, 2.5, (i + 1) / 5), lerp(4.4, 2.5, i / 5), h, 18), M, w,
        tintFor(i % 2 ? '#e8dcc0' : '#e0d3b4', MAP_AVG.cobble), 2.4);
    }
    // Gallery
    trs(0, 6.4, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'wood').add(cylGeo(5.0, 5.0, 0.35, 18), M, w,
      tintFor('#8a6242', MAP_AVG.woodPlank), 1.4);
    for (let i = 0; i < 22; i++) {
      const a = (i / 22) * TAU;
      trs(Math.cos(a) * 4.8, 6.9, Math.sin(a) * 4.8, 0, 0, 0, 0.07, 0.95, 0.07);
      this._bufIn(bufs, 'wood').add(boxGeo(), M, w, tintFor('#5e4230', MAP_AVG.woodPlank), 0.4);
    }
    trs(0, 7.4, 0, PI * 0.5, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'wood').add(torusGeo(4.83, 0.06, 5, 22), M, w,
      tintFor('#5e4230', MAP_AVG.woodPlank), 0.5);
    // Windows and door
    for (let i = 0; i < 4; i++) {
      const a = i * 1.4;
      const yy = 2.5 + i * 3.0;
      const rr = lerp(4.4, 2.5, yy / H) - 0.05;
      trs(Math.cos(a) * rr, yy, Math.sin(a) * rr, 0, -a, 0, 0.5, 0.9, 0.5);
      this._bufIn(bufs, 'glowWarm').add(boxGeo(), M, w, lin('#ffffff'), 0.5);
      trs(Math.cos(a) * (rr + 0.06), yy, Math.sin(a) * (rr + 0.06), 0, -a, 0, 1, 1, 1);
      this._bufIn(bufs, 'trim').add(frameGeo(0.72, 1.1, 0.11, 0.14), M, w, lin('#f6ecd2'), 0.5);
    }
    trs(-4.1, 1.15, 0, 0, PI * 0.5, 0, 1.5, 2.3, 0.3);
    this._bufIn(bufs, 'wood').add(boxGeo(), M, w, tintFor('#6b4a3a', MAP_AVG.woodPlank), 0.8);
    // Boat-shaped cap
    trs(0, H + 1.4, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'roofMetal').add(sphGeo(2.9, 16, 8, 0, TAU, 0, PI * 0.55), M, w,
      tintFor('#4a7fa8', MAP_AVG.roofMetal), 1.8);
    trs(0, H + 0.55, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'wood').add(cylGeo(2.95, 2.7, 1.1, 16), M, w,
      tintFor('#5e4230', MAP_AVG.woodPlank), 1.2);
    // Tail pole
    trs(0, H + 0.4, 4.2, -0.5, 0, 0, 0.2, 0.2, 7.0);
    this._bufIn(bufs, 'wood').add(boxGeo(), M, w, tintFor('#5e4230', MAP_AVG.woodPlank), 0.7);

    // Sails on a hub, rotating.
    const sails = new THREE.Group();
    sails.position.set(spot.x, gy + H + 0.9, spot.z - 3.1);
    g.add(sails);
    const sb = {};
    this._bufIn(sb, 'metal').add(cylGeo(0.45, 0.45, 1.5, 10),
      trs(0, 0, 0, PI * 0.5, 0, 0, 1, 1, 1).clone(), null, lin('#5c6a80'), 0.7);
    for (let i = 0; i < 4; i++) {
      const a = (i / 4) * TAU;
      const armL = 11.5;
      trs(Math.cos(a) * armL * 0.5, Math.sin(a) * armL * 0.5, 0, 0, 0, a + PI * 0.5,
        0.22, armL, 0.22);
      this._bufIn(sb, 'wood').add(boxGeo(), M, null, tintFor('#5e4230', MAP_AVG.woodPlank), 0.8);
      // Lattice: whisker bars and a half-clothed sail
      for (let k = 1; k <= 8; k++) {
        const f = k / 9;
        trs(Math.cos(a) * armL * f, Math.sin(a) * armL * f, 0, 0, 0, a,
          0.1, 2.6, 0.1);
        this._bufIn(sb, 'wood').add(boxGeo(), M, null, tintFor('#6b4a3a', MAP_AVG.woodPlank), 0.5);
      }
      trs(Math.cos(a) * armL * 0.55, Math.sin(a) * armL * 0.55, 0.14, 0, 0, a + PI * 0.5,
        1.25, armL * 0.72, 0.03);
      this._bufIn(sb, 'cloth').add(planeGeo(), M, null, tintFor('#f6ecd2', MAP_AVG.fabric), 0);
    }
    this._flush(sb, sails, { name: 'sails' });
    this._spinners.push({ obj: sails, speed: 0.42, axis: 'z' });

    this._flush(bufs, g, { name: 'windmill' });
    this._addCyl(spot.x, gy + H * 0.5, spot.z, 4.2, H);
    this.landmarks.windmill = { x: spot.x, y: gy, z: spot.z };
  }

  // --- greenhouses ----------------------------------------------------------
  _greenhouses() {
    const R = this.rng.fork('glass');
    // 21 m clear: the five houses span +-20.7 m in x about the spot. A finer
    // grid than the default 9 because rejecting road corridors throws away a
    // lot of candidates and 11 m spacing leaves too few to choose from.
    const spot = this._flatSpotNear(this.inlandEnd + 118, TOWN.cz + 45, 46, 4, 17, 21);
    const g = new THREE.Group();
    g.name = 'greenhouses';
    this.root.add(g);
    const bufs = {};
    const frameCol = lin('#e8e2d0');
    for (let i = 0; i < 5; i++) {
      const gx = spot.x + (i % 3) * 15 - 15;
      const gz = spot.z + Math.floor(i / 3) * 16 - 8;
      // Even with a clear group centre one house of the five can still reach a
      // street. Skip that one rather than shove the whole cluster somewhere
      // worse — and skip it BEFORE the carve, or it re-grades the carriageway.
      if (this._footprintOnRoad(gx, gz, 8)) continue;
      const gy = this._ground(gx, gz);
      this._carveFlat(gx, gz, 8, gy, 4);
      const w = 9.5, d = 12.5, h = 2.7;
      const wm = new THREE.Matrix4().makeTranslation(gx, gy, gz);
      trs(0, 0.25, 0, 0, 0, 0, w + 0.6, 0.5, d + 0.6);
      this._bufIn(bufs, 'stone').add(boxGeo(), M, wm, tintFor('#8f8c9e', MAP_AVG.cobble), 1.4);
      trs(0, 0.5 + h * 0.5, 0, 0, 0, 0, w, h, d);
      this._bufIn(bufs, 'glass').add(boxGeo(), M, wm, lin('#a8d8d0'), 1.6);
      trs(0, 0.5 + h, 0, 0, 0, 0, w, 2.3, d);
      this._bufIn(bufs, 'glass').add(prismGeo(), M, wm, lin('#c0e4dc'), 1.6);
      // Glazing bars
      for (let k = 0; k <= 8; k++) {
        const zz = -d * 0.5 + (k / 8) * d;
        trs(0, 0.5 + h * 0.5, zz, 0, 0, 0, w + 0.1, 0.1, 0.1);
        this._bufIn(bufs, 'trim').add(boxGeo(), M, wm, frameCol, 0.5);
        trs(0, 0.5 + h, zz, 0, 0, 0, w + 0.1, 2.32, 0.1);
        this._bufIn(bufs, 'trim').add(prismGeo(), M, wm, frameCol, 0.5);
      }
      for (const sgn of [-1, 1]) {
        trs(sgn * w * 0.5, 0.5 + h * 0.5, 0, 0, 0, 0, 0.12, h, d + 0.1);
        this._bufIn(bufs, 'trim').add(boxGeo(), M, wm, frameCol, 0.5);
      }
      trs(0, 0.5 + h + 2.35, 0, 0, 0, 0, 0.16, 0.16, d + 0.2);
      this._bufIn(bufs, 'trim').add(boxGeo(), M, wm, frameCol, 0.5);
      // A propped-open roof vent
      trs(w * 0.18, 0.5 + h + 1.5, R.range(-3, 3), 0, 0, -0.9, 2.2, 0.08, 2.0);
      this._bufIn(bufs, 'glass').add(boxGeo(), M, wm, lin('#bfe6de'), 1.2);
      // Green haze of plants inside
      for (let k = 0; k < 9; k++) {
        trs(R.range(-w * 0.36, w * 0.36), 0.9, R.range(-d * 0.4, d * 0.4),
          0, R.range(0, PI), 0, R.range(0.8, 1.5), R.range(0.7, 1.3), R.range(0.8, 1.5));
        this._bufIn(bufs, 'leaf').add(planeGeo(), M, wm,
          lin(R.pick(['#4e9b4a', '#245a43', '#8fc45a'])), 0);
      }
      this._addBox(gx, gy + 1.9, gz, w * 0.5, 1.9, d * 0.5);
      // Water butt
      trs(gx + w * 0.5 + 1.0, gy + 0.9, gz + d * 0.3, 0, 0, 0, 1, 1, 1);
      this._bufIn(bufs, 'metal').add(cylGeo(0.7, 0.7, 1.8, 10), M, null, lin('#5f8f6a'), 1.0);
    }
    this._flush(bufs, g, { name: 'greenhouses' });
    this.landmarks.greenhouses = { x: spot.x, y: spot.y, z: spot.z };
  }

  // --- rice terraces with waterwheels ---------------------------------------
  _waterwheels() {
    const R = this.rng.fork('wheel');
    const spot = this._flatSpotNear(this.inlandEnd + 205, TOWN.cz + 215, 55, 5, 17, 26);
    const g = new THREE.Group();
    g.name = 'waterwheels';
    this.root.add(g);
    const bufs = {};

    // Paddy bunds stepping down the slope, with a millrace between them.
    for (let i = 0; i < 5; i++) {
      const px = spot.x - 22 + i * 11;
      const pz = spot.z;
      const py = this._ground(px, pz);
      this._carveFlat(px, pz, 12, py, 6);
      for (const sgn of [-1, 1]) {
        trs(px, py + 0.28, pz + sgn * 11, 0, 0, 0, 11, 0.56, 1.2);
        this._bufIn(bufs, 'stone').add(boxGeo(), M, null,
          tintFor('#8a7455', MAP_AVG.cobble), 1.2);
      }
      trs(px, py + 0.16, pz, 0, 0, 0, 10.6, 0.1, 21);
      this._bufIn(bufs, 'glass').add(boxGeo(), M, null, lin('#7fd4d2'), 2.4);
      // Rice shoots
      for (let k = 0; k < 26; k++) {
        trs(px + R.range(-5, 5), py + 0.45, pz + R.range(-10, 10),
          0, R.range(0, PI), 0, R.range(0.5, 0.9), R.range(0.5, 0.8), R.range(0.5, 0.9));
        this._bufIn(bufs, 'leaf').add(planeGeo(), M, null,
          lin(R.pick(['#8fc45a', '#57a04a', '#c9c05e'])), 0);
      }
    }

    // Three wheels on a timber millrace.
    for (let i = 0; i < 3; i++) {
      const wx = spot.x - 18 + i * 19;
      const wz = spot.z - 13;
      const wy = this._ground(wx, wz);
      // Race channel
      trs(wx, wy + 1.6, wz - 3.6, 0, 0, 0, 1.4, 0.7, 9);
      this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#5e4230', MAP_AVG.woodPlank), 1.0);
      trs(wx, wy + 1.75, wz - 3.6, 0, 0, 0, 1.1, 0.16, 8.8);
      this._bufIn(bufs, 'glass').add(boxGeo(), M, null, lin('#7fd4d2'), 1.4);
      // Support posts
      for (const sgn of [-1, 1]) {
        trs(wx + sgn * 1.9, wy + 1.4, wz, 0, 0, 0, 0.34, 2.8, 0.34);
        this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#5e4230', MAP_AVG.woodPlank), 0.8);
      }
      const wheel = new THREE.Group();
      wheel.position.set(wx, wy + 2.4, wz);
      g.add(wheel);
      const wb = {};
      const woodCol = tintFor('#8a6242', MAP_AVG.woodPlank);
      const rr = 2.6;
      for (const sx of [-0.75, 0.75]) {
        trs(sx, 0, 0, 0, PI * 0.5, 0, 1, 1, 1);
        this._bufIn(wb, 'wood').add(torusGeo(rr, 0.13, 5, 20), M, null, woodCol, 0.8);
        trs(sx, 0, 0, 0, PI * 0.5, 0, 1, 1, 1);
        this._bufIn(wb, 'wood').add(torusGeo(rr * 0.42, 0.1, 5, 14), M, null, woodCol, 0.7);
      }
      for (let k = 0; k < 14; k++) {
        const a = (k / 14) * TAU;
        trs(0, Math.sin(a) * rr * 0.5, Math.cos(a) * rr * 0.5, a, 0, 0, 1.7, 0.09, rr);
        this._bufIn(wb, 'wood').add(boxGeo(), M, null, woodCol, 0.6);
        // Paddle
        trs(0, Math.sin(a) * rr, Math.cos(a) * rr, a, 0, 0, 1.6, 0.7, 0.08);
        this._bufIn(wb, 'wood').add(boxGeo(), M, null, tintFor('#6b4a3a', MAP_AVG.woodPlank), 0.6);
      }
      trs(0, 0, 0, 0, 0, PI * 0.5, 1, 1, 1);
      this._bufIn(wb, 'wood').add(cylGeo(0.2, 0.2, 2.0, 8), M, null,
        tintFor('#5e4230', MAP_AVG.woodPlank), 0.6);
      this._flush(wb, wheel, { name: 'waterwheel' });
      this._spinners.push({ obj: wheel, speed: 0.65, axis: 'x' });

      // Mill shed beside it
      trs(wx + 4.6, wy + 1.6, wz + 1.5, 0, R.range(-0.2, 0.2), 0, 4.4, 3.2, 5.0);
      this._bufIn(bufs, 'wood').add(boxGeo(), M, null, tintFor('#8a6242', MAP_AVG.woodPlank), 1.4);
      trs(wx + 4.6, wy + 3.2, wz + 1.5, 0, 0, 0, 5.4, 1.5, 6.0);
      this._bufIn(bufs, 'roofTile').add(prismGeo(), M, null,
        tintFor('#a3452f', MAP_AVG.roofTile), 1.5);
      this._addBox(wx + 4.6, wy + 1.6, wz + 1.5, 2.2, 1.6, 2.5);
    }
    this._flush(bufs, g, { name: 'waterwheels' });
    this.landmarks.waterwheels = { x: spot.x, y: spot.y, z: spot.z };
  }

  // --- hilltop observatory ---------------------------------------------------
  _observatory() {
    const spot = this._highSpotNear(TOWN.cx, TOWN.cz, 240, 430);
    const R = this.rng.fork('obs');
    const gy = spot.y;
    this._carveFlat(spot.x, spot.z, 20, gy, 10);
    const g = new THREE.Group();
    g.name = 'observatory';
    this.root.add(g);
    const bufs = {};
    const w = new THREE.Matrix4().makeTranslation(spot.x, gy, spot.z);

    trs(0, 0.4, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'stone').add(cylGeo(11.5, 12.5, 0.8, 22), M, w,
      tintFor('#a9a3b2', MAP_AVG.cobble), 2.4);
    trs(0, 4.0, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'wall').add(cylGeo(6.6, 7.0, 7.2, 22), M, w,
      tintFor('#f2e3c4', MAP_AVG.plaster), 2.6);
    // A ring of tall windows in the drum
    for (let i = 0; i < 10; i++) {
      const a = (i / 10) * TAU;
      trs(Math.cos(a) * 6.6, 4.4, Math.sin(a) * 6.6, 0, -a, 0, 0.7, 2.6, 0.4);
      this._bufIn(bufs, i % 3 === 0 ? 'glowCool' : 'glass').add(boxGeo(), M, w,
        i % 3 === 0 ? lin('#ffffff') : lin('#33507a'), 0.9);
      trs(Math.cos(a) * 6.75, 4.4, Math.sin(a) * 6.75, 0, -a, 0, 1, 1, 1);
      this._bufIn(bufs, 'trim').add(frameGeo(0.95, 2.9, 0.14, 0.16), M, w, lin('#ded3c0'), 0.5);
    }
    trs(0, 7.8, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'trim').add(cylGeo(7.6, 7.2, 0.5, 22), M, w, lin('#ded3c0'), 1.2);
    // Dome with an open shutter slit
    trs(0, 8.0, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'roofMetal').add(sphGeo(6.8, 22, 11, 0.32, TAU - 0.64, 0, PI * 0.5),
      M, w, tintFor('#8f95a4', MAP_AVG.roofMetal), 2.6);
    // Slit interior + the telescope poking out
    trs(0, 8.0, 0, 0, 0, 0, 1, 1, 1);
    this._bufIn(bufs, 'dark').add(sphGeo(6.5, 12, 10, 0.34, 0.62, 0, PI * 0.5), M, w,
      lin('#2f2b47'), 1.6);
    trs(3.0, 11.4, 0.6, 0, 0, -0.62, 1, 1, 1);
    this._bufIn(bufs, 'metal').add(cylGeo(0.85, 1.05, 7.0, 12), M, w, lin('#5c6a80'), 1.2);
    // Shutter leaves parked open
    for (const sgn of [-1, 1]) {
      trs(0, 8.0, 0, 0, sgn * 0.42, 0, 1, 1, 1);
      this._bufIn(bufs, 'metal').add(sphGeo(7.05, 12, 10, 0.30, 0.16, 0, PI * 0.5), M, w,
        lin('#b6bcc8'), 2.0);
    }
    // Annex + steps up to the platform
    trs(-9.0, 2.0, 5.0, 0, 0.5, 0, 8.0, 4.0, 6.0);
    this._bufIn(bufs, 'wall').add(boxGeo(), M, w, tintFor('#e0d3b4', MAP_AVG.plaster), 2.2);
    trs(-9.0, 4.2, 5.0, 0, 0.5, 0, 9.0, 1.4, 7.0);
    this._bufIn(bufs, 'roofMetal').add(prismGeo(), M, w,
      tintFor('#4a7fa8', MAP_AVG.roofMetal), 1.5);
    for (let i = 0; i < 24; i++) {
      const a = (i / 24) * TAU;
      trs(Math.cos(a) * 12.0, 1.35, Math.sin(a) * 12.0, 0, -a, 0, 0.08, 1.1, 0.08);
      this._bufIn(bufs, 'metal').add(boxGeo(), M, w, lin('#4d4468'), 0.4);
    }
    this._flush(bufs, g, { name: 'observatory' });
    this._addCyl(spot.x, gy + 4, spot.z, 7.2, 8);
    this._addBox(spot.x - 9, gy + 2, spot.z + 5, 4, 2, 3, 0.5);
    this.landmarks.observatory = { x: spot.x, y: gy, z: spot.z };
  }

  // -------------------------------------------------------------------------
  // Street life
  // -------------------------------------------------------------------------

  _buildClutter() {
    const R = this.rng.fork('clutter');
    const g = new THREE.Group();
    g.name = 'townClutter';
    this.root.add(g);
    const loose = {};

    const lampI = new InstBuf();
    const poleI = new InstBuf();
    const bikeI = new InstBuf();
    const potI = new InstBuf();
    const vendI = new InstBuf();
    const catI = new InstBuf();
    const lantI = new InstBuf();
    const stallI = new InstBuf();
    const benchI = new InstBuf();

    const prevPole = new Map();

    for (const s of this.streets) {
      const L = s.line;
      let dist = 0;
      const edge = s.width * 0.5 + (s.alley ? 0.5 : TOWN.sidewalk * 0.55);
      for (let i = 1; i < L.length; i++) {
        const a = L[i - 1], b = L[i];
        const seg = Math.hypot(b.x - a.x, b.z - a.z);
        const dx = (b.x - a.x) / seg, dz = (b.z - a.z) / seg;
        const rx = -dz, rz = dx;
        for (let d = 0; d < seg; d += 1.0) {
          dist += 1.0;
          const px = a.x + dx * d, pz = a.z + dz * d, py = a.y;
          const yaw = Math.atan2(dx, dz);

          // Street lamps, alternating sides.
          if (dist % 23 < 1 && !s.alley && !s.arcade) {
            const sgn = (Math.floor(dist / 23) % 2) ? 1 : -1;
            lampI.push(new THREE.Matrix4().compose(
              new THREE.Vector3(px + rx * edge * sgn, py + 0.15, pz + rz * edge * sgn),
              new THREE.Quaternion().setFromAxisAngle(_up, yaw + (sgn > 0 ? PI : 0)),
              new THREE.Vector3(1, 1, 1)), null);
          }
          // Telegraph poles, with wires strung to the previous one.
          if (dist % 31 < 1 && s.rank <= 3 && !s.arcade) {
            const sgn = 1;
            const wx = px + rx * (edge + 0.55) * sgn, wz = pz + rz * (edge + 0.55) * sgn;
            poleI.push(new THREE.Matrix4().compose(
              new THREE.Vector3(wx, py + 0.15, wz),
              new THREE.Quaternion().setFromAxisAngle(_up, yaw),
              new THREE.Vector3(1, 1, 1)), null);
            const prev = prevPole.get(s.id);
            if (prev && Math.hypot(wx - prev.x, wz - prev.z) < 45) {
              for (let k = -1; k <= 1; k++) {
                const off = k * 0.62;
                const ox = rx * off, oz = rz * off;
                const pts = sagPath(prev.x + ox, prev.y + 7.3 + Math.abs(k) * 0.5, prev.z + oz,
                  wx + ox, py + 0.15 + 7.3 + Math.abs(k) * 0.5, wz + oz, 1.1, 8);
                this._bufIn(loose, 'metal').add(tubeGeo(pts, 0.028, 3), null, null,
                  lin('#3f3a58'), 0.4);
              }
            }
            prevPole.set(s.id, { x: wx, y: py + 0.15, z: wz });
          }
          // Bunting across the commercial streets.
          if (s.commercial && !s.arcade && dist % 47 < 1) {
            const pts = sagPath(px - rx * (edge + 2.2), py + 7.4, pz - rz * (edge + 2.2),
              px + rx * (edge + 2.2), py + 7.4, pz + rz * (edge + 2.2), 1.5, 9);
            this._bufIn(loose, 'metal').add(tubeGeo(pts, 0.02, 3), null, null, lin('#4d4468'), 0.4);
            for (let k = 1; k < pts.length - 1; k++) {
              const p = pts[k];
              trs(p.x, p.y - 0.28, p.z, 0, yaw, 0, 0.4, 0.56, 0.02);
              this._bufIn(loose, 'cloth').add(planeGeo(), M, null,
                tintFor(R.pick(['#ff4f9a', '#ffd23f', '#3fe0e8', '#b6f24a', '#ff8a3d', '#f6ecd2']),
                  MAP_AVG.fabric), 0);
            }
          }
          // Paper lanterns outside the shops.
          if (s.commercial && dist % 17 < 1) {
            const sgn = R.chance(0.5) ? 1 : -1;
            lantI.push(new THREE.Matrix4().makeTranslation(
              px + rx * (edge + 0.4) * sgn, py + 3.0, pz + rz * (edge + 0.4) * sgn), null);
          }
          // Bikes, pots, vending machines, benches, market stalls.
          if (dist % 13 < 1 && !s.alley) {
            const sgn = R.chance(0.5) ? 1 : -1;
            const ox = px + rx * (edge + R.range(0.4, 1.2)) * sgn;
            const oz = pz + rz * (edge + R.range(0.4, 1.2)) * sgn;
            const q = new THREE.Quaternion().setFromAxisAngle(_up, yaw + R.range(-0.5, 0.5));
            const pos = new THREE.Vector3(ox, py + 0.15, oz);
            const one = new THREE.Vector3(1, 1, 1);
            const roll = R.next();
            if (roll < 0.3) bikeI.push(new THREE.Matrix4().compose(pos, q, one), null);
            else if (roll < 0.62) {
              potI.push(new THREE.Matrix4().compose(pos, q, one),
                lin(R.pick(['#c9603f', '#e0bd85', '#8a6242'])));
            } else if (roll < 0.74) vendI.push(new THREE.Matrix4().compose(pos, q, one), null);
            else if (roll < 0.86) benchI.push(new THREE.Matrix4().compose(pos, q, one), null);
            else if (s.commercial) stallI.push(new THREE.Matrix4().compose(pos, q, one),
              lin(R.pick(['#e0473f', '#3fe0e8', '#ffd23f', '#b6f24a'])));
          }
        }
      }
    }

    // Cats, sunning themselves on walls and steps.
    for (const p of this.plots) {
      if (!R.chance(0.09)) continue;
      const a = p.rot;
      const ox = Math.cos(a) * R.range(-p.w * 0.4, p.w * 0.4);
      const oz = Math.sin(a) * R.range(-p.w * 0.4, p.w * 0.4);
      catI.push(new THREE.Matrix4().compose(
        new THREE.Vector3(p.cx + ox - Math.sin(a) * (p.d * 0.5 + 0.1),
          (p.padY || 0) + R.range(0.9, 1.6),
          p.cz + oz - Math.cos(a) * (p.d * 0.5 + 0.1)),
        new THREE.Quaternion().setFromAxisAngle(_up, a + R.range(-0.6, 0.6)),
        new THREE.Vector3(1, 1, 1)), lin(R.pick(['#f2e3c4', '#3a3552', '#e0bd85', '#a3452f'])));
    }

    // Washing strung between facing buildings across the narrow lanes.
    const cloth = this._bufIn(loose, 'cloth');
    for (const s of this.streets) {
      if (!s.alley && s.rank > 2) continue;
      const L = s.line;
      for (let i = 6; i < L.length - 6; i += 7) {
        if (!R.chance(0.55)) continue;
        const a = L[i];
        const b = L[i + 1] || a;
        const dl = Math.hypot(b.x - a.x, b.z - a.z) || 1;
        const rx = -(b.z - a.z) / dl, rz = (b.x - a.x) / dl;
        const reach = s.width * 0.5 + TOWN.sidewalk + 1.4;
        const y = a.y + R.range(5.0, 7.5);
        const pts = sagPath(a.x - rx * reach, y, a.z - rz * reach,
          a.x + rx * reach, y, a.z + rz * reach, 0.7, 9);
        this._bufIn(loose, 'metal').add(tubeGeo(pts, 0.02, 3), null, null, lin('#4d4468'), 0.4);
        for (let k = 1; k < pts.length - 1; k++) {
          if (R.chance(0.25)) continue;
          const p = pts[k];
          const ch = R.range(0.7, 1.4), cw = R.range(0.5, 0.95);
          trs(p.x, p.y - ch * 0.5 - 0.05, p.z, 0, Math.atan2(rx, rz) + PI * 0.5, 0, cw, ch, 0.02);
          cloth.add(planeGeo(), M, null,
            tintFor(R.pick(['#f6ecd2', '#3fe0e8', '#ff4f9a', '#ffd23f', '#8fc45a', '#cfdcea']),
              MAP_AVG.fabric), 0);
        }
      }
    }

    this._flush(loose, g, { name: 'clutter' });

    // --- instanced prop kits --------------------------------------------------
    const lampBufs = {};
    {
      const post = this._bufIn(lampBufs, 'metal');
      post.add(cylGeo(0.07, 0.11, 4.4, 8), new THREE.Matrix4().makeTranslation(0, 2.2, 0), null,
        lin('#3f3a58'), 0.6);
      post.add(cylGeo(0.2, 0.26, 0.5, 8), new THREE.Matrix4().makeTranslation(0, 0.25, 0), null,
        lin('#4d4468'), 0.5);
      trs(0, 4.3, -0.55, 0.9, 0, 0, 0.09, 1.3, 0.09);
      post.add(boxGeo(), M, null, lin('#3f3a58'), 0.5);
      trs(0, 4.72, -1.05, 0, 0, 0, 0.42, 0.14, 0.42);
      post.add(boxGeo(), M, null, lin('#3f3a58'), 0.4);
      const head = this._bufIn(lampBufs, 'glowWarm');
      trs(0, 4.42, -1.05, 0, 0, 0, 1, 1, 1);
      head.add(cylGeo(0.3, 0.17, 0.46, 8), M, null, lin('#ffffff'), 0.4);
    }
    this._instanced(lampBufs, lampI, g, 'lamps');

    const poleBufs = {};
    {
      const b = this._bufIn(poleBufs, 'wood');
      b.add(cylGeo(0.13, 0.19, 9.0, 8), new THREE.Matrix4().makeTranslation(0, 4.5, 0), null,
        tintFor('#5e4230', MAP_AVG.woodPlank), 0.9);
      for (let k = 0; k < 2; k++) {
        trs(0, 7.6 + k * 0.62, 0, 0, 0, 0, 1.5, 0.1, 0.12);
        b.add(boxGeo(), M, null, tintFor('#6b4a3a', MAP_AVG.woodPlank), 0.5);
      }
      const ins = this._bufIn(poleBufs, 'glass');
      for (let k = 0; k < 2; k++) {
        for (let i = -1; i <= 1; i++) {
          trs(i * 0.62, 7.72 + k * 0.62, 0, 0, 0, 0, 1, 1, 1);
          ins.add(cylGeo(0.05, 0.07, 0.16, 6), M, null, lin('#7fd4d2'), 0.3);
        }
      }
      trs(0, 5.4, 0.22, 0, 0, 0, 0.5, 0.7, 0.28);
      this._bufIn(poleBufs, 'metal').add(boxGeo(), M, null, lin('#5c6a80'), 0.4);
    }
    this._instanced(poleBufs, poleI, g, 'poles');

    const bikeBufs = {};
    {
      const m = this._bufIn(bikeBufs, 'metal');
      const t = this._bufIn(bikeBufs, 'dark');
      // Wheels roll along X, so they stay in the XY plane (axis Z).
      for (const wx of [-0.52, 0.52]) {
        trs(wx, 0.34, 0, 0, 0, 0, 1, 1, 1);
        t.add(torusGeo(0.33, 0.035, 5, 14), M, null, lin('#2f2b47'), 0.4);
        trs(wx, 0.34, 0, 0, 0, 0, 1, 1, 1);
        m.add(torusGeo(0.2, 0.012, 4, 10), M, null, lin('#8f95a4'), 0.3);
      }
      const bars = [
        [-0.4, 0.42, 0, 0.55, 0.05, -0.5], [0.05, 0.62, 0, 0.95, 0.05, 0.15],
        [0.3, 0.42, 0, 0.5, 0.05, 0.9], [-0.1, 0.35, 0, 0.85, 0.05, 0.05],
      ];
      for (const [bx, by, bz, bl, bt, ang] of bars) {
        trs(bx, by, bz, 0, 0, ang, bl, bt, bt);
        m.add(boxGeo(), M, null, lin('#4a7fa8'), 0.4);
      }
      trs(0.52, 0.78, 0, 0, 0, 0, 0.05, 0.42, 0.05);
      m.add(boxGeo(), M, null, lin('#8f95a4'), 0.3);
      trs(0.52, 0.99, 0, 0, 0, 0, 0.05, 0.05, 0.46);
      m.add(boxGeo(), M, null, lin('#2f2b47'), 0.3);
      trs(-0.36, 0.76, 0, 0, 0, 0, 0.26, 0.09, 0.16);
      t.add(boxGeo(), M, null, lin('#3b3556'), 0.3);
      trs(0.62, 0.86, 0, 0, 0, 0, 0.3, 0.26, 0.34);
      this._bufIn(bikeBufs, 'wood').add(boxGeo(), M, null,
        tintFor('#8a6242', MAP_AVG.woodPlank), 0.4);
    }
    this._instanced(bikeBufs, bikeI, g, 'bikes');

    const potBufs = {};
    {
      this._bufIn(potBufs, 'brick').add(cylGeo(0.3, 0.22, 0.42, 10),
        new THREE.Matrix4().makeTranslation(0, 0.21, 0), null, new THREE.Color(1, 1, 1), 0.5);
      const l = this._bufIn(potBufs, 'leaf');
      for (let i = 0; i < 5; i++) {
        const a = (i / 5) * TAU;
        trs(Math.cos(a) * 0.16, 0.62 + (i % 2) * 0.18, Math.sin(a) * 0.16,
          0.25, a, 0, 0.62, 0.62, 0.62);
        l.add(planeGeo(), M, null, lin(i % 2 ? '#4e9b4a' : '#8fc45a'), 0);
      }
    }
    this._instanced(potBufs, potI, g, 'pots');

    const vendBufs = {};
    {
      this._bufIn(vendBufs, 'metal').add(boxGeo(),
        trs(0, 0.9, 0, 0, 0, 0, 1.05, 1.8, 0.72).clone(), null, lin('#e0473f'), 0.8);
      this._bufIn(vendBufs, 'glowCool').add(boxGeo(),
        trs(0, 1.15, -0.37, 0, 0, 0, 0.86, 1.05, 0.04).clone(), null, lin('#ffffff'), 0.5);
      this._bufIn(vendBufs, 'trim').add(boxGeo(),
        trs(0, 0.42, -0.38, 0, 0, 0, 0.86, 0.3, 0.04).clone(), null, lin('#f6ecd2'), 0.4);
    }
    this._instanced(vendBufs, vendI, g, 'vending');

    const benchBufs = {};
    {
      const b = this._bufIn(benchBufs, 'wood');
      trs(0, 0.44, 0, 0, 0, 0, 1.7, 0.09, 0.5);
      b.add(boxGeo(), M, null, tintFor('#8a6242', MAP_AVG.woodPlank), 0.5);
      trs(0, 0.75, 0.24, -0.2, 0, 0, 1.7, 0.42, 0.07);
      b.add(boxGeo(), M, null, tintFor('#8a6242', MAP_AVG.woodPlank), 0.5);
      for (const sx of [-0.72, 0.72]) {
        trs(sx, 0.22, 0, 0, 0, 0, 0.1, 0.44, 0.46);
        this._bufIn(benchBufs, 'metal').add(boxGeo(), M, null, lin('#3f3a58'), 0.4);
      }
    }
    this._instanced(benchBufs, benchI, g, 'benches');

    const catBufs = {};
    {
      const c = this._bufIn(catBufs, 'trim');
      trs(0, 0.15, 0, 0, 0, 0, 0.5, 0.22, 0.2);
      c.add(sphGeo(1, 8, 6), M, null, new THREE.Color(1, 1, 1), 0.3);
      trs(0.26, 0.24, 0, 0, 0, 0, 0.17, 0.16, 0.15);
      c.add(sphGeo(1, 8, 6), M, null, new THREE.Color(1, 1, 1), 0.3);
      for (const sz of [-0.07, 0.07]) {
        trs(0.28, 0.36, sz, 0, 0, -0.2, 0.07, 0.11, 0.05);
        c.add(boxGeo(), M, null, new THREE.Color(1, 1, 1), 0.2);
      }
      const tail = [new THREE.Vector3(-0.24, 0.16, 0), new THREE.Vector3(-0.36, 0.24, 0.05),
        new THREE.Vector3(-0.4, 0.36, 0.02)];
      c.add(tubeGeo(tail, 0.035, 4), null, null, new THREE.Color(1, 1, 1), 0.2);
    }
    this._instanced(catBufs, catI, g, 'cats');

    const lantBufs = {};
    {
      this._bufIn(lantBufs, 'paper').add(cylGeo(0.2, 0.2, 0.62, 10),
        new THREE.Matrix4().makeTranslation(0, 0, 0), null, new THREE.Color(1, 1, 1), 0.4);
      const m = this._bufIn(lantBufs, 'metal');
      m.add(boxGeo(), trs(0, 0.36, 0, 0, 0, 0, 0.16, 0.08, 0.16).clone(), null, lin('#3f3a58'), 0.3);
      m.add(boxGeo(), trs(0, 0.75, 0, 0, 0, 0, 0.03, 0.7, 0.03).clone(), null, lin('#3f3a58'), 0.3);
    }
    this._instanced(lantBufs, lantI, g, 'lanterns');

    const stallBufs = {};
    {
      const w = this._bufIn(stallBufs, 'wood');
      trs(0, 0.85, 0, 0, 0, 0, 2.4, 0.1, 1.3);
      w.add(boxGeo(), M, null, tintFor('#8a6242', MAP_AVG.woodPlank), 0.6);
      for (const [sx, sz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
        trs(sx * 1.1, 1.05, sz * 0.55, 0, 0, 0, 0.08, 2.1, 0.08);
        w.add(boxGeo(), M, null, tintFor('#5e4230', MAP_AVG.woodPlank), 0.4);
      }
      trs(0, 2.28, 0, 0, 0, 0, 2.8, 0.6, 1.8);
      this._bufIn(stallBufs, 'fabric').add(prismGeo(), M, null, new THREE.Color(1, 1, 1), 1.0);
      const t = this._bufIn(stallBufs, 'trim');
      for (let i = 0; i < 7; i++) {
        trs(-0.9 + (i % 4) * 0.6, 1.0, -0.25 + Math.floor(i / 4) * 0.45, 0, 0, 0, 1, 1, 1);
        t.add(sphGeo(0.13, 7, 5), M, null,
          lin(['#e0473f', '#ffd23f', '#b6f24a', '#ff8a3d'][i % 4]), 0.3);
      }
    }
    this._instanced(stallBufs, stallI, g, 'stalls');

    this._clutterGroup = g;
  }

  // -------------------------------------------------------------------------
  // Finish: emit the per-block meshes and their coarse LOD twins
  // -------------------------------------------------------------------------

  _finishGeometry() {
    for (const b of this._blocks) {
      b.full = new THREE.Group();
      b.full.name = 'block.' + b.key;
      this.root.add(b.full);
      this._flush(b.bufs, b.full, { name: 'block' });
      const lodGeo = b.lod.build();
      if (lodGeo) {
        const mesh = new THREE.Mesh(lodGeo, this._mats.wall);
        mesh.castShadow = true;
        mesh.receiveShadow = true;
        mesh.visible = false;
        mesh.name = 'blockLod.' + b.key;
        this.root.add(mesh);
        this._geoms.push(lodGeo);
        attachOutline(mesh, { outlineColor: '#3d3560', outlineWidth: 0.006 });
        b.lodMesh = mesh;
      }
      b.bufs = null;
      b.lod = null;
    }
    // Flickering windows share one material we animate; collect it once.
    this._flickers.push(this._mats.glowFlicker);
  }

  // -------------------------------------------------------------------------
  // Published camera framings
  // -------------------------------------------------------------------------

  _makeCameras() {
    // Stand where the street wall is actually continuous on both sides — a
    // hand-picked t would land in a courtyard as soon as the seed changed.
    // Score every candidate stand-point on every commercial street and take the
    // global best. What we are buying is a corridor: walls close on BOTH sides
    // (min(left,right) is weighted hardest, so one dense side and one empty one
    // never wins) and, above all, actual awnings and signs in the first 30 m —
    // a stretch of garden walls is a legal frame and a useless one.
    let main = this.streets[1] || this.streets[0];
    let bestI = 6, bestScore = -1;
    for (const st of this.streets) {
      if (st.axis !== 'ns' || !st.commercial || !st.line) continue;
      const SL = st.line;
      for (let i = 4; i < SL.length - 12; i++) {
        const p = SL[i];
        let left = 0, right = 0, shopsNear = 0;
        for (const pl of this.plots) {
          const dz = pl.cz - p.z;
          if (dz < -8 || dz > 52) continue;
          const dx = pl.cx - p.x;
          const ax = Math.abs(dx);
          if (ax < 4 || ax > 26) continue;
          if (dx > 0) right++; else left++;
          if (pl.hasShop && dz < 34) shopsNear++;
        }
        const score = Math.min(left, right) * 4 + (left + right) + shopsNear * 6;
        if (score > bestScore) { bestScore = score; bestI = i; main = st; }
      }
    }
    const L = main.line;
    // A trimmed street can be shorter than the framing window wants.
    bestI = Math.max(0, Math.min(bestI, L.length - 12));
    const a = L[bestI];
    const b = L[Math.min(L.length - 1, bestI + 9)];
    this.cameras.street = {
      // Driver's eye, 1.35 m, sitting in the left-hand wheel track rather than
      // on the crown — the asymmetry is what gives the shot a near wall to run
      // the eye down and a far wall to read the rhythm against.
      pos: [a.x - 3.1, a.y + 1.35, a.z],
      target: [b.x - 0.6, b.y + 3.6, b.z],
      fov: 66,
    };

    const dk = this.landmarks.docks;
    const lh = this.landmarks.lighthouse;
    if (dk) {
      this.cameras.waterfront = {
        pos: [this.shoreX - 74, 11.0, dk.z + 116],
        target: [this.quayX - 8, 10.0, dk.z - 34],
        fov: 54,
      };
    }
    const ar = this.landmarks.arcade;
    if (ar) {
      this.cameras.market = {
        pos: [ar.x1 + 9, ar.y + 1.9, ar.z + 2.2],
        target: [ar.x0 - 4, ar.y + 4.2, ar.z - 0.6],
        fov: 68,
      };
    }
    const sh = this.landmarks.shrine;
    if (sh) {
      this.cameras.shrine = {
        // Low and close at the foot of the flight, so the torii towers and the
        // steps run away up out of frame — the climb has to be felt.
        pos: [sh.stepX0 - 20, sh.startY + 2.4, sh.toriiZ + 11],
        target: [sh.x - 2, sh.topY + 4.6, sh.z - 1],
        fov: 52,
      };
    }
    // Low enough that the roofs still overlap each other — a true top-down
    // turns a roofscape into a floorplan and throws away every silhouette.
    this.cameras.rooftops = {
      pos: [this.quayX + 26, this._ground(TOWN.cx, TOWN.cz) + 27, TOWN.cz + 70],
      target: [this.quayX + 108, this._ground(TOWN.cx, TOWN.cz) + 9, TOWN.cz - 40],
      fov: 44,
    };

    // Skyline: judged purely on silhouette rhythm, so compose it like an
    // elevation. Sit low (a boat's eye, not a drone's) and aim between the
    // lighthouse on the headland and the tall stuff inland, so the frame runs
    // low-headland → dense roofline → punctuation. Closer than it wants to be:
    // aerial haze is doing real work at this range and a further stand-off
    // dissolves exactly the thing the shot exists to test.
    const lhm = this.landmarks.lighthouse;
    const zLeft = lhm ? lhm.z : TOWN.cz - 120;
    this.cameras.skyline = {
      pos: [this.shoreX - 150, 21, TOWN.cz + 168],
      target: [this.quayX + 52, 26, (zLeft + TOWN.cz) * 0.5 - 20],
      fov: 46,
    };
  }

  // -------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------

  update(dt, state) {
    this._elapsed += dt;

    for (let i = 0; i < this._spinners.length; i++) {
      const s = this._spinners[i];
      const ax = s.axis || 'y';
      if (ax === 'y') s.obj.rotation.y += s.speed * dt;
      else if (ax === 'x') s.obj.rotation.x += s.speed * dt;
      else s.obj.rotation.z += s.speed * dt;
      // Ferris gondolas hang plumb no matter where the rim has carried them.
      if (s.pods) {
        const r = -s.obj.rotation.z;
        for (let k = 0; k < s.pods.length; k++) s.pods[k].rotation.z = r;
      }
    }

    // A handful of windows breathe, which is what stops the town reading as a
    // static matte painting when you sit still in it.
    const f = this._flickerMat;
    if (f) {
      const t = this._elapsed;
      f.emissiveIntensity = 2.0 + 0.35 * Math.sin(t * 2.3) * Math.sin(t * 0.77 + 1.1);
    }

    // Distance LOD, a few times a second — the blocks are big, nothing pops.
    this._lodTimer -= dt;
    if (this._lodTimer > 0) return;
    this._lodTimer = 0.28;

    let cx = 0, cz = 0, has = false;
    if (this.camera) {
      cx = this.camera.position.x; cz = this.camera.position.z; has = true;
    } else if (state && state.players && state.players[0] && state.players[0].vehicle) {
      const p = state.players[0].vehicle.position;
      if (p) { cx = p.x; cz = p.z; has = true; }
    }
    if (!has) return;
    const radius = (this.budget.propRadius || 520);
    for (let i = 0; i < this._blocks.length; i++) {
      const b = this._blocks[i];
      const d = Math.hypot(cx - b.cx, cz - b.cz) - b.r;
      const near = d < radius;
      if (b.full.visible !== near) b.full.visible = near;
      if (b.lodMesh && b.lodMesh.visible === near) b.lodMesh.visible = !near;
    }
  }

  dispose() {
    for (const g of this._geoms) g.dispose();
    this._geoms.length = 0;
    // Toon materials are cached and shared across the whole game (see
    // `userData.toonShared`); freeing them here would blank out other systems.
    // Only the handful we own outright get disposed.
    for (const m of this._ownMats) m.dispose();
    this._ownMats.length = 0;
    if (this._mats.glowFlicker && this._mats.glowFlicker.userData.toonShared === false) {
      this._mats.glowFlicker.dispose();
    }
    if (this.colliders && this.colliders.remove) {
      for (const id of this._colliderIds) {
        try { this.colliders.remove(id); } catch { /* already gone */ }
      }
    }
    this._colliderIds.length = 0;
    if (this.tri && this.tri.removeGroup) {
      for (const id of this._triGroups) {
        try { this.tri.removeGroup(id); } catch { /* already gone */ }
      }
    }
    this._triGroups.length = 0;
    if (this.root.parent) this.root.parent.remove(this.root);
    this._blocks.length = 0;
    this._spinners.length = 0;
  }
}

/** Painted ink colour for each material family's inverted-hull outline. */
const OUTLINE_HEX = {
  wall: '#4c4270',
  wallPink: '#5f4060',
  brick: '#50303e',
  wood: '#3f2e32',
  roofTile: '#552b3a',
  roofMetal: '#2a4058',
  stone: '#454260',
  rock: '#403e58',
};

function pickWeighted(list, rng) {
  let total = 0;
  for (const e of list) total += e.weight;
  let r = rng.next() * total;
  for (const e of list) { r -= e.weight; if (r <= 0) return e; }
  return list[list.length - 1];
}
