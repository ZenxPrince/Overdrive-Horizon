/**
 * ROAD MESHES — everything you actually drive on.
 *
 * The hard requirement here is SURFACE CONTINUITY. A car must never catch an
 * edge, so the whole module is built around one idea: *every* vertex that two
 * pieces of geometry share is produced by the same function call, not by two
 * functions that agree in principle.
 *
 *   - the carriageway cross-section is `_section()`; a junction patch's
 *     boundary is literally the ring `_section()` returns for the trimmed end
 *     of each incoming edge, so the weld is bit-exact.
 *   - the ground is carved to `centreline - drop`, where `drop` is derived from
 *     the *same* banking and shoulder numbers the mesh uses. The carve is
 *     guaranteed to sit below every point of the cross-section, so the road can
 *     never sink into the terrain and open a lip.
 *   - the outermost apron ring is snapped onto the finalised heightfield, so
 *     the road/terrain boundary is a weld rather than an overlap.
 *
 * `_scanSeams()` proves it: it walks every edge longitudinally and laterally,
 * sampling the composited drivable surface, and reports the largest
 * second-difference residual it can find. A step of h metres shows up as a
 * residual of h; a legitimately curved road shows up as κ·ds², i.e. microns.
 */

import * as THREE from 'three';
import { HEX, SURFACE } from '../art/palette.js';
import { Tex } from '../core/assets.js';
import { createToonMaterial } from '../art/toon.js';
import { budget } from '../core/settings.js';
import { makeRng, clamp, clamp01, lerp, smoothstep, smootherstep } from '../core/rng.js';
import { CROWN_RATIO, blendEndValue } from './roadgraph.js';

// ---------------------------------------------------------------------------
// Geometry accumulator. One per material; merged into a single BufferGeometry
// at the end so the whole road network is a handful of draw calls.
// ---------------------------------------------------------------------------

class Mesher {
  constructor(name) {
    this.name = name;
    this.p = []; this.n = []; this.uv = []; this.c = []; this.idx = [];
  }

  get vertexCount() { return this.p.length / 3; }
  get triangleCount() { return this.idx.length / 3; }

  vert(x, y, z, nx, ny, nz, u, v, r, g, b) {
    const i = this.p.length / 3;
    this.p.push(x, y, z);
    this.n.push(nx, ny, nz);
    this.uv.push(u, v);
    this.c.push(r, g, b);
    return i;
  }

  tri(a, b, c) { this.idx.push(a, b, c); }

  quad(a, b, c, d) { this.idx.push(a, b, c, a, c, d); }

  /** Weld two vertex rings of equal length into a strip. */
  strip(ra, rb) {
    for (let i = 0; i < ra.length - 1; i++) this.quad(ra[i], ra[i + 1], rb[i + 1], rb[i]);
  }

  build() {
    if (!this.idx.length) return null;
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.p, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.n, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.c, 3));
    g.setIndex(this.p.length / 3 > 65535
      ? new THREE.Uint32BufferAttribute(this.idx, 1)
      : new THREE.Uint16BufferAttribute(this.idx, 1));
    g.computeBoundingSphere();
    g.name = this.name;
    return g;
  }
}

// --- scratch ----------------------------------------------------------------

const _a = new THREE.Vector3(), _b = new THREE.Vector3();
const _c = new THREE.Vector3(), _d = new THREE.Vector3();
const _e1 = new THREE.Vector3(), _e2 = new THREE.Vector3(), _nrm = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m4 = new THREE.Matrix4();
const _box = new THREE.Vector3();

/** Face-normalled quad from four world points. Used for all the small stuff. */
function quadFlat(m, p0, p1, p2, p3, u0, v0, u1, v1, col) {
  _e1.subVectors(p1, p0);
  _e2.subVectors(p3, p0);
  _nrm.crossVectors(_e1, _e2).normalize();
  if (!Number.isFinite(_nrm.x) || _nrm.lengthSq() < 0.5) _nrm.set(0, 1, 0);
  const r = col[0], g = col[1], b = col[2];
  const nx = _nrm.x, ny = _nrm.y, nz = _nrm.z;
  const a = m.vert(p0.x, p0.y, p0.z, nx, ny, nz, u0, v0, r, g, b);
  const bb = m.vert(p1.x, p1.y, p1.z, nx, ny, nz, u1, v0, r, g, b);
  const cc = m.vert(p2.x, p2.y, p2.z, nx, ny, nz, u1, v1, r, g, b);
  const dd = m.vert(p3.x, p3.y, p3.z, nx, ny, nz, u0, v1, r, g, b);
  m.quad(a, bb, cc, dd);
}

/** Axis-aligned-in-local-frame box, oriented by a forward direction. */
function boxAt(m, cx, cy, cz, hx, hy, hz, dirX, dirZ, uvScale, col) {
  const fx = dirX, fz = dirZ;
  const rx = fz, rz = -fx;
  const P = boxAt._p || (boxAt._p = [
    new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(),
    new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3(), new THREE.Vector3()]);
  let k = 0;
  for (let sy = -1; sy <= 1; sy += 2) {
    for (const [sf, sr] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) {
      P[k++].set(
        cx + fx * hz * sf + rx * hx * sr,
        cy + hy * sy,
        cz + fz * hz * sf + rz * hx * sr);
    }
  }
  const s = uvScale;
  quadFlat(m, P[4], P[5], P[6], P[7], 0, 0, hx * 2 * s, hz * 2 * s, col);          // top
  quadFlat(m, P[3], P[2], P[1], P[0], 0, 0, hx * 2 * s, hz * 2 * s, col);          // bottom
  quadFlat(m, P[0], P[1], P[5], P[4], 0, 0, hz * 2 * s, hy * 2 * s, col);
  quadFlat(m, P[2], P[3], P[7], P[6], 0, 0, hz * 2 * s, hy * 2 * s, col);
  quadFlat(m, P[1], P[2], P[6], P[5], 0, 0, hx * 2 * s, hy * 2 * s, col);
  quadFlat(m, P[3], P[0], P[4], P[7], 0, 0, hx * 2 * s, hy * 2 * s, col);
}

/** Polynomial smooth max — keeps the verge above the terrain without a crease. */
function smax(a, b, k) {
  const t = clamp01(0.5 + (0.5 * (a - b)) / k);
  return a * t + b * (1 - t) + k * t * (1 - t);
}

const LIN = (hex) => new THREE.Color(hex).convertSRGBToLinear();
const WHITE = [1, 1, 1];

// ---------------------------------------------------------------------------

export class RoadSystem {
  constructor({ network, heightfield, scene, collision, quality } = {}) {
    this.network = network;
    this.hf = heightfield;
    this.scene = scene;
    this.tri = (collision && collision.tri) || null;
    this.colliders = (collision && collision.colliders) || null;
    this.quality = quality || 'high';
    this.rng = makeRng('roads');

    this.root = new THREE.Group();
    this.root.name = 'roads';
    if (scene) scene.add(this.root);

    this.meshes = [];
    this.materials = [];
    this.textures = [];
    this.colliderIds = [];
    this.groupIds = [];
    this._m = new Map();
    this._elapsed = 0;

    const tier = budget();
    this.detail = this.quality === 'low' ? 0.55 : this.quality === 'medium' ? 0.8 : 1.0;
    this.anis = tier.anisotropy || 4;

    this.stats = {
      triangles: 0, drawCalls: 0, carvedEdges: 0, junctions: 0,
      guardrailMetres: 0, seam: null, buildMs: 0,
    };

    if (!network) {
      console.error('roads: no RoadNetwork supplied');
      return;
    }

    const t0 = (typeof performance !== 'undefined' ? performance.now() : 0);
    this._prepare();
    this._settleGround();
    this._buildAll();
    this.stats.seam = this._scanSeams();
    this.stats.buildMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
  }

  // -------------------------------------------------------------------------
  // Cross-section geometry — the single source of truth
  // -------------------------------------------------------------------------

  /**
   * Per-edge lateral layout. Everything downstream (mesh, carve, kerbs,
   * junction patches, the seam scan) reads these numbers and nobody re-derives
   * them, which is why the pieces line up.
   */
  _prepare() {
    // A run of edges joined only by degree-2 nodes is one continuous road, so
    // it gets one width. Without this, two edges of a chain meet at the node
    // with a lateral step and leave a notch no verge can hide.
    const parent = new Map();
    const find = (k) => { while (parent.get(k) !== k) { parent.set(k, parent.get(parent.get(k))); k = parent.get(k); } return k; };
    for (const e of this.network.edges) parent.set(e.id, e.id);
    for (const node of this.network.nodes.values()) {
      if (node.edges.length !== 2) continue;
      const [p, q] = node.edges;
      // Only merge roads that are really the same road; a pier meeting a street
      // is allowed to change width at the join.
      if (Math.abs(p.edge.width - q.edge.width) > 4) continue;
      const rp = find(p.edge.id), rq = find(q.edge.id);
      if (rp !== rq) parent.set(rp, rq);
    }
    const runWidth = new Map();
    for (const e of this.network.edges) {
      const r = find(e.id);
      runWidth.set(r, Math.max(runWidth.get(r) || 0, e.width));
    }
    for (const e of this.network.edges) e.width = runWidth.get(find(e.id));

    for (const e of this.network.edges) {
      const hw = e.width * 0.5;
      const elevated = !!(e.bridge || e.tunnel);
      e.geo = {
        hw,
        crown: CROWN_RATIO * hw,
        kerbW: e.kerb ? 0.42 : 0,
        kerbH: e.kerb ? 0.145 : 0,
        walkW: e.sidewalk ? 2.6 : 0,
        shoulder: elevated ? 0 : 0.55 + e.width * 0.055,
        apron: elevated ? 0 : 2.2 + e.width * 0.145,
        elevated,
        laneW: e.width / Math.max(1, e.lanes),
      };
      // Where the carriageway stops being road: kerb + pavement live on top of
      // the shoulder, so the earthworks start outboard of them.
      e.geo.shelf = hw + e.geo.kerbW + e.geo.walkW;
      e.geo.maxBank = 0;
      e.geo.tight = false;
      for (let i = 0; i < e.n; i++) e.geo.maxBank = Math.max(e.geo.maxBank, Math.abs(e.bank[i]));
    }
    this._detectTight();
  }

  /**
   * Find roads that pass close to another road at a DIFFERENT height — the
   * stacked legs of a hairpin, a haul road under its own bench.
   *
   * This matters because `carveRoad` resolves overlapping corridors by taking
   * their weighted mean. Two legs 14 m apart with 10 m between them average to
   * a surface 5 m above the lower one, which puts solid ground up through the
   * tarmac. Roads flagged here get a narrow, hard-edged corridor whose reach
   * stops before it can touch its neighbour, and the verge batter is shortened
   * to match. The cost is a tighter shoulder; the alternative is a wall.
   */
  _detectTight() {
    const CELL = 26;
    const cells = new Map();
    const key = (a, b) => (a + 2048) * 4096 + (b + 2048);
    const all = [];
    for (const e of this.network.edges) {
      if (e.geo.elevated) continue;
      for (let i = 0; i < e.n; i += 3) {
        const rec = { e, i, x: e.px[i], y: e.py[i], z: e.pz[i] };
        all.push(rec);
        const k = key(Math.floor(rec.x / CELL), Math.floor(rec.z / CELL));
        let arr = cells.get(k);
        if (!arr) { arr = []; cells.set(k, arr); }
        arr.push(rec);
      }
    }
    for (const r of all) {
      if (r.e.geo.tight) continue;
      const cx = Math.floor(r.x / CELL), cz = Math.floor(r.z / CELL);
      for (let dz = -1; dz <= 1; dz++) {
        for (let dx = -1; dx <= 1; dx++) {
          const arr = cells.get(key(cx + dx, cz + dz));
          if (!arr) continue;
          for (const o of arr) {
            // Neighbouring samples of the same road, and the shared ends of two
            // roads at a junction, are supposed to be close and agree in height.
            if (o.e === r.e && Math.abs(o.i - r.i) < 70) continue;
            if (Math.abs(o.y - r.y) < 2.5) continue;
            if (Math.hypot(o.x - r.x, o.z - r.z) > 22) continue;
            r.e.geo.tight = true;
            o.e.geo.tight = true;
          }
        }
      }
    }
    for (const e of this.network.edges) {
      if (!e.geo.tight || e.geo.elevated) continue;
      e.geo.shoulder = 0.7;
      e.geo.apron = 2.6;
      e.geo.carvePad = 1.6;
      e.geo.carveBlend = 3.0;
    }
    for (const e of this.network.edges) {
      if (e.geo.carvePad === undefined) {
        e.geo.carvePad = 2.0;
        e.geo.carveBlend = e.geo.apron;
      }
    }
  }

  /** Interpolated frame at arc length `s` along an edge. Fills `out`. */
  _frame(e, s, out) {
    const f = clamp(s / e.ds, 0, e.n - 1.0001);
    const i = f | 0, t = f - i, j = i + 1;
    out.i = i; out.t = t;
    out.x = lerp(e.px[i], e.px[j], t);
    out.y = lerp(e.py[i], e.py[j], t);
    out.z = lerp(e.pz[i], e.pz[j], t);
    const tx = lerp(e.tx[i], e.tx[j], t), tz = lerp(e.tz[i], e.tz[j], t);
    const l = Math.hypot(tx, tz) || 1;
    out.tx = tx / l; out.tz = tz / l;
    out.rx = out.tz; out.rz = -out.tx;
    out.bank = lerp(e.bank[i], e.bank[j], t);
    out.grade = lerp(e.grade[i], e.grade[j], t);
    out.curv = lerp(e.curv[i], e.curv[j], t);
    out.s = s;
    return out;
  }

  /** Carriageway surface height at a lateral offset, in the frame's frame. */
  _surfaceY(e, fr, u) {
    const g = e.geo;
    const q = clamp(u / g.hw, -1, 1);
    return fr.y + u * fr.bank + g.crown * (1 - q * q);
  }

  /** Ground level the terrain is carved to under this station. */
  _carveY(e, fr) {
    const g = e.geo;
    let extra = 0;
    if (e._extra) {
      const i = clamp(Math.round(fr.s / e.ds), 0, e.n - 1);
      extra = e._extra[i];
    }
    // 0.35 m of sub-base under the lowest point of the section: enough that the
    // grid's own interpolation error can never push a stone up through the road.
    return fr.y - (g.hw * Math.abs(fr.bank) + 0.035 * g.shoulder + 0.35 + extra);
  }

  _terrain(x, z) {
    return this.hf ? this.hf.height(x, z) : 0;
  }

  // -------------------------------------------------------------------------
  // Carving. Runs before the heightfield is finalised, so the ground under
  // every road becomes the road's own profile minus a guaranteed clearance.
  // -------------------------------------------------------------------------

  _carve() {
    if (!this.hf || !this.hf.carveRoad) return;
    const fr = {};
    for (const e of this.network.edges) {
      if (e.geo.elevated) continue;
      const g = e.geo;
      const step = Math.max(3, Math.min(9, e.length / 6));
      const pts = [];
      let dev = 0;
      for (let s = 0; s <= e.length + 1e-6; s = Math.min(s + step, e.length)) {
        this._frame(e, s, fr);
        const y = this._carveY(e, fr);
        pts.push(new THREE.Vector3(fr.x, y, fr.z));
        dev = Math.max(dev, Math.abs(y - this._terrain(fr.x, fr.z)));
        if (s >= e.length) break;
      }
      // A margin past the pavement, because the bicubic that samples this grid
      // can overshoot right at the corridor boundary.
      const corridor = 2 * (g.shelf + g.shoulder + g.carvePad);
      // Now that the profile solver enforces a drivable grade, a road crossing
      // a steep flank can sit several metres out of the ground. The earthworks
      // have to widen with the cut, or the batter turns into a retaining wall
      // the verge geometry cannot cover. A tight corridor (stacked hairpins)
      // never gets to widen — there is another carriageway right there.
      const blend = g.tight ? g.carveBlend
        : clamp(g.carveBlend + dev * 1.35, g.carveBlend, 34);
      this.hf.carveRoad(pts, corridor, blend);
      this.stats.carvedEdges++;
    }
    // Deliberately NO carveFlat at junctions. The heightfield averages every
    // carve that touches a cell, so a flat disc at the node height fights the
    // approach roads on any gradient and lifts the ground back up through the
    // tarmac. Each edge already carves its own corridor right up to the node,
    // and the fan patch covers the corners.
  }

  /**
   * Carve, bake, measure, carve DEEPER, repeat.
   *
   * One carve is not enough on difficult ground. Where a road cuts a 40 m bank
   * the bicubic that samples the grid overshoots inward, and where two corridors
   * overlap the heightfield averages them; both leave ground standing above the
   * tarmac. The fix is to measure exactly how far the ground pokes through and
   * take that much more out of the carve target — never to raise the road. (An
   * earlier version lifted the road instead, which chases its own tail: the
   * carve follows the road up and the same proportional error comes straight
   * back, a metre higher every pass.)
   */
  _settleGround() {
    if (!this.hf || !this.hf.carveRoad) return;
    this._carve();
    if (this.hf.finalize) this.hf.finalize();
    for (let pass = 0; pass < 20; pass++) {
      const worst = this._deepenCarve();
      this.stats.settlePasses = pass + 1;
      this.stats.residual = +worst.toFixed(4);
      if (worst < 0.010) break;

      // Deepening alone cannot win against ground that LEANS OVER the road —
      // a cliff cut, where the wall above the corridor keeps sliding material
      // back across the carriageway. Carving deeper just digs a slot under an
      // overhang. The cure is a WIDER corridor, so the batter above the road
      // is taken back too. Escalate only the edges that are actually losing;
      // widening every road with a deep cut would flatten the whole island.
      // Escalate ONLY the handful of edges with a genuine wall standing in the
      // carriageway (a quarter-metre-plus), never the many with a centimetre of
      // ripple, and at most twice each.
      //
      // An earlier, looser version of this (anything over 2 cm, uncapped)
      // widened 304 edges and drove the global residual from 8 mm to 1.3 m:
      // `carveRoad` resolves overlapping corridors by AVERAGING them, so every
      // widened corridor that reached its neighbour lifted ground back through
      // that neighbour's tarmac. Widening is a scalpel, not a policy.
      // `tight` edges are excluded outright — they are flagged precisely
      // because another carriageway is close enough to be averaged against.
      for (const e of this.network.edges) {
        const g = e.geo;
        if (g.elevated || g.tight) continue;
        if (!(g._residual > 0.25)) continue;
        if ((g._widened || 0) >= 2) continue;
        g._widened = (g._widened || 0) + 1;
        g.carvePad = Math.min((g.carvePad || 2) + 1.4, 6);
        g.carveBlend = Math.min((g.carveBlend || 3) + 1.0, 34);
        this.stats.widenedEdges = (this.stats.widenedEdges || 0) + 1;
      }

      if (this.hf.clearCarves) this.hf.clearCarves();
      this._carve();
      if (this.hf.finalize) this.hf.finalize();
    }
  }

  /** How far the finalised ground pokes above each road, as extra carve depth. */
  _deepenCarve() {
    const fr = _FR;
    let worst = 0;
    for (const e of this.network.edges) {
      const g = e.geo;
      if (g.elevated) continue;
      const n = e.n;
      const extra = e._extra || (e._extra = new Float64Array(n));
      const need = e._need || (e._need = new Float64Array(n));
      const tmp = e._tmp2 || (e._tmp2 = new Float64Array(n));
      need.fill(0);
      const stride = Math.max(1, Math.round(2 / e.ds));
      for (let i = 0; i < n; i += stride) {
        this._frame(e, i * e.ds, fr);
        let poke = 0;
        for (const sgn of [-1, 1]) {
          // Denser lateral probing. The bicubic overshoot that pushes ground
          // through the tarmac peaks BETWEEN widely-spaced samples, so a
          // four-point probe measured a poke smaller than the real one and the
          // carve chased a target it could never reach.
          for (const f of [0, 0.2, 0.35, 0.5, 0.62, 0.75, 0.87, 1.0]) {
            const u = sgn * g.shelf * f;
            const t = this._terrain(fr.x + fr.rx * u, fr.z + fr.rz * u);
            poke = Math.max(poke, t + 0.05 - this._surfaceY(e, fr, u));
          }
        }
        if (poke > 0) {
          for (let k = i - stride + 1; k <= i + stride - 1; k++) {
            if (k >= 0 && k < n && poke > need[k]) need[k] = poke;
          }
        }
      }
      // Dilate then smooth: the corridor floor may dip but it must never step,
      // and it must never come back up short of where the ground was proud.
      const r = Math.max(2, Math.round(7 / e.ds));
      for (let p = 0; p < 2; p++) {
        for (let i = 0; i < n; i++) {
          let m = 0;
          for (let j = i - r; j <= i + r; j++) {
            const q = j < 0 ? 0 : (j >= n ? n - 1 : j);
            if (need[q] > m) m = need[q];
          }
          tmp[i] = m;
        }
        need.set(tmp);
      }
      // Smooth for a graceful corridor floor — but NEVER below the dilated
      // requirement. Averaging alone pulled a sharp local poke down under what
      // was actually needed, so the next pass measured the same poke and the
      // solver oscillated instead of converging (it was still 5.4 cm out after
      // hitting the pass cap, with 28 cm standing proud on the cliff highway).
      const dilated = e._dil || (e._dil = new Float64Array(n));
      dilated.set(need);
      for (let p = 0; p < 2; p++) {
        for (let i = 0; i < n; i++) {
          let sum = 0, c = 0;
          for (let j = i - r; j <= i + r; j++) {
            const q = j < 0 ? 0 : (j >= n ? n - 1 : j);
            sum += need[q]; c++;
          }
          tmp[i] = sum / c;
        }
        for (let i = 0; i < n; i++) {
          need[i] = tmp[i] > dilated[i] ? tmp[i] : dilated[i];
        }
      }
      let eWorst = 0;
      for (let i = 0; i < n; i++) {
        extra[i] += need[i];
        if (need[i] > eWorst) eWorst = need[i];
      }
      // Per-edge residual, so _settleGround can widen the corridor of the one
      // road that is losing rather than punishing every road with a huge cut.
      g._residual = eWorst;
      if (eWorst > worst) worst = eWorst;
    }
    return worst;
  }

  // -------------------------------------------------------------------------
  // Material / mesher registry
  // -------------------------------------------------------------------------

  _mesher(key) {
    let m = this._m.get(key);
    if (!m) { m = new Mesher(key); this._m.set(key, m); }
    return m;
  }

  _tile(name) {
    const info = Tex.info(name);
    return info ? info.tileMeters : 4;
  }

  _surfKey(e) {
    switch (e.surface) {
      case SURFACE.DIRT: return 'dirt';
      case SURFACE.SAND: return 'sand';
      case SURFACE.WOOD: return 'wood';
      case SURFACE.STONE: return 'stoneRoad';
      default: return 'asphalt';
    }
  }

  /**
   * Painted tyre polish. Real tarmac is two bright bands per lane with an
   * oil-darkened strip up the middle; getting that in vertex colour costs
   * nothing and reads at 300 km/h in a way a tiling texture never will.
   */
  _wear(e, u, sAlong, out) {
    const g = e.geo, hw = g.hw;
    let w = 0;
    for (let k = 0; k < e.lanes; k++) {
      const c = -hw + (k + 0.5) * g.laneW;
      const a = (u - (c - 0.80)) / 0.62, b = (u - (c + 0.80)) / 0.62;
      w += Math.exp(-a * a) + Math.exp(-b * b);
      const o = (u - c) / 0.95;
      w -= 0.6 * Math.exp(-o * o);
    }
    w = clamp(w, -0.62, 1.15);
    const grit = smoothstep(0.78, 1.0, Math.abs(u) / hw);
    // Longitudinal drift: three incommensurate waves make patches of older and
    // newer surface tens of metres long. Without it the tyre bands run
    // perfectly parallel for a kilometre and the tarmac reads as extruded
    // plastic — the single biggest reason road meshes look CG.
    const age = 0.055 * Math.sin(sAlong * 0.041 + u * 0.07)
      + 0.038 * Math.sin(sAlong * 0.0137 + 2.1)
      + 0.022 * Math.sin(sAlong * 0.113 + 4.7);
    const s = (1 - 0.16 * grit) * (1 + age);
    out[0] = clamp((1 + 0.26 * w) * s, 0.55, 1.34);
    out[1] = clamp((1 + 0.225 * w) * s, 0.55, 1.34);
    out[2] = clamp((1 + 0.135 * w) * s * (1 + 0.06 * grit), 0.55, 1.34);
    return out;
  }

  // -------------------------------------------------------------------------
  // Longitudinal tessellation
  // -------------------------------------------------------------------------

  _stations(e, s0, s1) {
    const out = [s0];
    const fr = _FR;
    let s = s0;
    const base = 8.5 * this.detail;
    while (s < s1 - 1e-6) {
      this._frame(e, s, fr);
      const k = Math.abs(fr.curv);
      // Chord error of a circular arc: keep it under ~12 mm.
      let step = base / (1 + k * 340);
      // Banking transitions get their own limit or they facet visibly.
      const i = Math.min(e.n - 2, (s / e.ds) | 0);
      const dB = Math.abs(e.bank[i + 1] - e.bank[i]) / e.ds;
      if (dB > 1e-4) step = Math.min(step, 0.02 / dB);
      step = clamp(step, 1.7 / this.detail, 11 * this.detail);
      s = Math.min(s + step, s1);
      out.push(s);
    }
    if (out.length < 3) out.splice(1, 0, (s0 + s1) * 0.5);
    return out;
  }

  _lateralFractions(e) {
    if (this.detail < 0.7) return [-1, -0.5, 0, 0.5, 1];
    if (e.width < 8) return [-1, -0.55, 0, 0.55, 1];
    return [-1, -0.74, -0.5, -0.26, 0, 0.26, 0.5, 0.74, 1];
  }

  // -------------------------------------------------------------------------
  // The carriageway + its earthworks
  // -------------------------------------------------------------------------

  /**
   * One cross-section ring of the carriageway, pushed into `m`. Returns the
   * vertex indices. Junction patches call this with the *same* arc length the
   * strip starts at, which is what makes the weld exact.
   */
  _ring(e, fr, m, tile, uvV) {
    const g = e.geo;
    const F = e._lat || (e._lat = this._lateralFractions(e));
    const ring = e._ringScratch || (e._ringScratch = []);
    ring.length = 0;
    const col = _COL3;
    for (let i = 0; i < F.length; i++) {
      const u = F[i] * g.hw;
      const y = this._surfaceY(e, fr, u);
      const lat = fr.bank - 2 * CROWN_RATIO * (u / g.hw);
      _a.set(fr.tx, fr.grade, fr.tz).normalize();          // tangent
      _b.set(fr.rx, lat, fr.rz).normalize();               // surface right
      _nrm.crossVectors(_a, _b).normalize();
      if (_nrm.y < 0) _nrm.negate();
      this._wear(e, u, fr.s, col);
      ring.push(m.vert(
        fr.x + fr.rx * u, y, fr.z + fr.rz * u,
        _nrm.x, _nrm.y, _nrm.z,
        u / tile, uvV,
        col[0], col[1], col[2]));
    }
    return ring;
  }

  /**
   * Kerbs drop to nothing at a junction — which is both what a real dropped
   * kerb does and the reason the junction patch can weld to a flat section.
   */
  _kerbScale(e, s) {
    const a = e.a.degree >= 3 ? smoothstep(e.trimA, e.trimA + 3.2, s) : 1;
    const b = e.b.degree >= 3
      ? smoothstep(e.length - e.trimB, e.length - e.trimB - 3.2, s) : 1;
    return Math.min(a, b);
  }

  /** Height at the outer edge of the pavement (or the carriageway if none). */
  _shelfY(e, fr, sgn) {
    const g = e.geo;
    const k = g.kerbW ? this._kerbScale(e, fr.s) : 0;
    return this._surfaceY(e, fr, sgn * g.shelf) + (g.kerbH + 0.012 * g.walkW) * k;
  }

  /** Batter from the pavement edge down onto the finalised terrain. */
  _vergeRing(e, fr, sgn, m, tile, uvV) {
    const g = e.geo;
    const span = g.shoulder + g.apron;
    const y0 = this._shelfY(e, fr, sgn);
    const uOut = sgn * (g.shelf + span);
    const terrOut = this._terrain(fr.x + fr.rx * uOut, fr.z + fr.rz * uOut);
    const fracs = this.detail < 0.7 ? _VERGE_LO : _VERGE_HI;
    const ring = [];
    // Start welded to the pavement edge so there is no crack at the kerb line.
    const u0 = sgn * g.shelf;
    ring.push(m.vert(fr.x + fr.rx * u0, y0, fr.z + fr.rz * u0,
      0, 1, 0, u0 / tile, uvV, 0.94, 0.93, 0.96));
    for (let k = 0; k < fracs.length; k++) {
      const f = fracs[k];
      const d = f * span;
      const u = sgn * (g.shelf + d);
      const px = fr.x + fr.rx * u, pz = fr.z + fr.rz * u;
      const tt = this._terrain(px, pz) + 0.012;
      let y;
      if (f >= 0.999) y = tt;
      else y = smax(lerp(y0, terrOut + 0.012, smootherstep(0, 1, f)), tt, 0.14);
      // Verge reads as gravel: bleached at the road, dirtier at the toe.
      const s = lerp(1.06, 0.86, f);
      ring.push(m.vert(px, y, pz, 0, 1, 0, u / tile, uvV, s, s * 0.985, s * 0.95));
    }
    return ring;
  }

  _buildEdge(e) {
    const g = e.geo;
    const s0 = e.trimA, s1 = e.length - e.trimB;
    if (s1 - s0 < 1.2) return;

    const key = this._surfKey(e);
    const m = this._mesher(key);
    const tile = this._tileFor(key);
    const vg = this._mesher('verge');
    const vTile = this._tileFor('verge');

    const stations = this._stations(e, s0, s1);
    e._sections = stations;
    const fr = _FR;
    let prev = null, prevL = null, prevR = null;

    for (let si = 0; si < stations.length; si++) {
      const s = stations[si];
      this._frame(e, s, fr);
      const ring = this._ring(e, fr, m, tile, s / tile).slice();
      if (prev) m.strip(ring, prev);
      prev = ring;

      if (!g.elevated) {
        const L = this._vergeRing(e, fr, -1, vg, vTile, s / vTile);
        const R = this._vergeRing(e, fr, 1, vg, vTile, s / vTile);
        if (prevL) { vg.strip(prevL, L); vg.strip(R, prevR); }
        prevL = L; prevR = R;
      }
    }
  }

  /** Full cross-section including kerb and pavement — the junction weld line. */
  _sectionPoints(e, s, out) {
    const g = e.geo;
    const fr = this._frame(e, s, _FR2);
    const F = e._lat || (e._lat = this._lateralFractions(e));
    const k = g.kerbW ? this._kerbScale(e, s) : 0;
    out.length = 0;
    const push = (u, y) => out.push({ x: fr.x + fr.rx * u, y, z: fr.z + fr.rz * u, u });
    if (g.kerbW) {
      push(-g.shelf, this._shelfY(e, fr, -1));
      push(-(g.hw + g.kerbW), this._surfaceY(e, fr, -(g.hw + g.kerbW)) + g.kerbH * k);
    }
    for (let i = 0; i < F.length; i++) push(F[i] * g.hw, this._surfaceY(e, fr, F[i] * g.hw));
    if (g.kerbW) {
      push(g.hw + g.kerbW, this._surfaceY(e, fr, g.hw + g.kerbW) + g.kerbH * k);
      push(g.shelf, this._shelfY(e, fr, 1));
    }
    return out;
  }

  // -------------------------------------------------------------------------
  // Paint
  // -------------------------------------------------------------------------

  _lineLayout(e) {
    const g = e.geo, hw = g.hw;
    const out = [];
    if (e.paint === 'highway') {
      if (e.lanes >= 3) {
        const c = -hw + g.laneW;
        out.push({ u: c - 0.30, key: 'lineSolid', w: 0.60 });
        out.push({ u: c + 0.30, key: 'lineSolid', w: 0.60 });
        out.push({ u: -hw + 2 * g.laneW, key: 'lineDash', w: 0.68 });
      } else {
        out.push({ u: 0, key: 'lineDash', w: 0.72 });
      }
      out.push({ u: -(hw - 0.60), key: 'lineSolid', w: 0.62 });
      out.push({ u: hw - 0.60, key: 'lineSolid', w: 0.62 });
    } else if (e.paint === 'street') {
      if (e.lanes >= 2) out.push({ u: 0, key: 'lineDash', w: 0.62 });
      out.push({ u: -(hw - 0.55), key: 'lineSolid', w: 0.52 });
      out.push({ u: hw - 0.55, key: 'lineSolid', w: 0.52 });
    }
    return out;
  }

  _buildPaint(e) {
    if (e.paint === 'none' || !e._sections) return;
    const fr = _FR;
    for (const L of this._lineLayout(e)) {
      const m = this._mesher(L.key);
      const tile = this._tileFor(L.key);
      let prev = null;
      for (const s of e._sections) {
        this._frame(e, s, fr);
        const v = s / tile;
        const ring = [];
        for (const side of [-1, 1]) {
          const u = L.u + side * L.w * 0.5;
          const y = this._surfaceY(e, fr, u) + 0.017;
          ring.push(m.vert(fr.x + fr.rx * u, y, fr.z + fr.rz * u,
            0, 1, 0, side < 0 ? 0 : 1, v, 1, 1, 1));
        }
        if (prev) m.quad(ring[0], ring[1], prev[1], prev[0]);
        prev = ring;
      }
    }

    // Cat's eyes down the middle of a highway — warm studs, 12 m apart.
    if (e.paint === 'highway' && this.detail > 0.7) {
      const m = this._mesher('glow');
      const uMid = e.lanes >= 3 ? -e.geo.hw + e.geo.laneW : 0;
      for (let s = e.trimA + 6; s < e.length - e.trimB - 6; s += 12) {
        this._frame(e, s, fr);
        for (const side of [-1, 1]) {
          const u = uMid + side * 0.58;
          const y = this._surfaceY(e, fr, u) + 0.030;
          const cx = fr.x + fr.rx * u, cz = fr.z + fr.rz * u;
          _a.set(cx - fr.tx * 0.20 - fr.rx * 0.11, y, cz - fr.tz * 0.20 - fr.rz * 0.11);
          _b.set(cx + fr.tx * 0.20 - fr.rx * 0.11, y, cz + fr.tz * 0.20 - fr.rz * 0.11);
          _c.set(cx + fr.tx * 0.20 + fr.rx * 0.11, y, cz + fr.tz * 0.20 + fr.rz * 0.11);
          _d.set(cx - fr.tx * 0.20 + fr.rx * 0.11, y, cz - fr.tz * 0.20 + fr.rz * 0.11);
          quadFlat(m, _a, _b, _c, _d, 0, 0, 1, 1, WHITE);
        }
      }
    }

    for (const end of [0, 1]) {
      const node = end ? e.b : e.a;
      if (node.degree < 3) continue;
      if (e.kind !== 'street' && e.kind !== 'highway') continue;
      const base = end ? e.length - e.trimB : e.trimA;
      const dir = end ? -1 : 1;
      this._crosswalk(e, base + dir * 1.8, dir);
      if (e.length - e.trimA - e.trimB > 26) this._arrows(e, base + dir * 11, dir);
    }
  }

  _crosswalk(e, s0, dir) {
    const m = this._mesher('crosswalk');
    const tile = this._tileFor('crosswalk');
    const fr = _FR;
    const len = 4.5, steps = 3;
    const hw = e.geo.hw - 0.35;
    let prev = null;
    for (let i = 0; i <= steps; i++) {
      const s = s0 + dir * (len * i / steps);
      if (s < 0.2 || s > e.length - 0.2) return;
      this._frame(e, s, fr);
      const ring = [];
      for (let j = 0; j <= 4; j++) {
        const u = -hw + (2 * hw) * (j / 4);
        const y = this._surfaceY(e, fr, u) + 0.016;
        ring.push(m.vert(fr.x + fr.rx * u, y, fr.z + fr.rz * u,
          0, 1, 0, (len * i / steps) / tile, u / tile, 1, 1, 1));
      }
      if (prev) { if (dir > 0) m.strip(ring, prev); else m.strip(prev, ring); }
      prev = ring;
    }
  }

  _arrows(e, s0, dir) {
    if (s0 < e.trimA + 3 || s0 > e.length - e.trimB - 3) return;
    const m = this._mesher('arrow');
    const fr = this._frame(e, s0, _FR);
    const g = e.geo;
    const f = -dir;
    for (let k = 0; k < e.lanes; k++) {
      const u = -g.hw + (k + 0.5) * g.laneW;
      const y = this._surfaceY(e, fr, u) + 0.019;
      const P = (du, dv) => new THREE.Vector3(
        fr.x + fr.rx * (u + du) + fr.tx * dv * f, y,
        fr.z + fr.rz * (u + du) + fr.tz * dv * f);
      quadFlat(m, P(-0.30, -2.7), P(0.30, -2.7), P(0.30, 0.1), P(-0.30, 0.1), 0, 0, 1, 1, WHITE);
      const h0 = P(-0.88, 0.0), h1 = P(0.88, 0.0), h2 = P(0, 1.8);
      _e1.subVectors(h1, h0); _e2.subVectors(h2, h0);
      _nrm.crossVectors(_e1, _e2).normalize();
      if (_nrm.y < 0) _nrm.negate();
      const a = m.vert(h0.x, h0.y, h0.z, _nrm.x, _nrm.y, _nrm.z, 0, 0, 1, 1, 1);
      const b = m.vert(h1.x, h1.y, h1.z, _nrm.x, _nrm.y, _nrm.z, 1, 0, 1, 1, 1);
      const c = m.vert(h2.x, h2.y, h2.z, _nrm.x, _nrm.y, _nrm.z, 0.5, 1, 1, 1, 1);
      if (f > 0) m.tri(a, b, c); else m.tri(c, b, a);
    }
  }

  /** Sparse tar repairs, so no stretch of tarmac is ever perfectly uniform. */
  _patches(e) {
    if (e.surface !== SURFACE.ASPHALT || this.detail < 0.7) return;
    const m = this._mesher('crack');
    const r = this.rng, fr = _FR;
    const count = Math.floor(e.length / 110);
    for (let i = 0; i < count; i++) {
      const s = lerp(e.trimA + 8, e.length - e.trimB - 8, r.next());
      if (s <= 0 || s >= e.length) continue;
      this._frame(e, s, fr);
      const u = r.range(-0.7, 0.7) * e.geo.hw;
      const hl = r.range(1.6, 4.2), hu = r.range(0.9, 2.4);
      const pt = (du, dv) => new THREE.Vector3(
        fr.x + fr.rx * (u + du) + fr.tx * dv,
        this._surfaceY(e, fr, clamp(u + du, -e.geo.hw, e.geo.hw)) + 0.013,
        fr.z + fr.rz * (u + du) + fr.tz * dv);
      quadFlat(m, pt(-hu, -hl), pt(hu, -hl), pt(hu, hl), pt(-hu, hl), 0, 0, 1, 1, WHITE);
    }
  }

  // -------------------------------------------------------------------------
  // Kerbs, rumble strips, pavements, drains
  // -------------------------------------------------------------------------

  /** Kerb stations: fine through corners so the rumble banding reads. */
  _kerbStations(e) {
    const out = [];
    const s1 = e.length - e.trimB;
    const fr = _FR2;
    let s = e.trimA;
    while (s < s1 - 1e-6) {
      out.push(s);
      this._frame(e, s, fr);
      const tight = Math.abs(fr.curv) > 0.021;
      s = Math.min(s + (tight ? 1.7 : 5.5 * this.detail), s1);
    }
    out.push(s1);
    return out;
  }

  _buildKerbs(e) {
    const g = e.geo;
    if (!g.kerbW || !e._sections) return;
    const mk = this._mesher('kerb'), tk = this._tileFor('kerb');
    const mw = g.walkW ? this._mesher('walk') : null;
    const tw = mw ? this._tileFor('walk') : 1;
    const stations = this._kerbStations(e);
    const fr = _FR;

    for (const sgn of [-1, 1]) {
      let pf = null, pt2 = null, pw = null;
      for (const s of stations) {
        this._frame(e, s, fr);
        const k = this._kerbScale(e, s);
        // A racing kerb only where the corner is actually tight; plain warm
        // stone everywhere else, or every town street looks like a chicane.
        const warm = Math.abs(fr.curv) > 0.021 && (Math.floor(s / 1.7) & 1) === 0;
        const col = warm ? _KERB_WARM : _KERB_COOL;
        const uA = sgn * g.hw, uB = sgn * (g.hw + 0.07), uC = sgn * (g.hw + g.kerbW);
        const yA = this._surfaceY(e, fr, uA);
        const yB = this._surfaceY(e, fr, uB) + g.kerbH * k;
        const yC = this._surfaceY(e, fr, uC) + g.kerbH * k;
        const nx = sgn * fr.rx, nz = sgn * fr.rz;
        const V = (u, y, n0, n1, n2, uv) => mk.vert(
          fr.x + fr.rx * u, y, fr.z + fr.rz * u, n0, n1, n2, uv, s / tk,
          col[0], col[1], col[2]);
        const face = [V(uA, yA, nx, 0.30, nz, 0), V(uB, yB, nx, 0.30, nz, 0.1)];
        const top = [V(uB, yB, 0, 1, 0, 0.1), V(uC, yC, 0, 1, 0, 0.35)];
        if (pf) {
          if (sgn < 0) { mk.strip(pf, face); mk.strip(pt2, top); }
          else { mk.strip(face, pf); mk.strip(top, pt2); }
        }
        pf = face; pt2 = top;

        if (mw) {
          const uD = sgn * g.shelf;
          const yD = this._shelfY(e, fr, sgn);
          const walk = [
            mw.vert(fr.x + fr.rx * uC, yC, fr.z + fr.rz * uC, 0, 1, 0, uC / tw, s / tw, 0.98, 0.97, 1.0),
            mw.vert(fr.x + fr.rx * uD, yD, fr.z + fr.rz * uD, 0, 1, 0, uD / tw, s / tw, 0.92, 0.91, 0.96),
          ];
          if (pw) { if (sgn < 0) mw.strip(pw, walk); else mw.strip(walk, pw); }
          pw = walk;
        }
      }
    }

    // Gutter drains, and only on the downhill side so they read as plumbing.
    const md = this._mesher('metal');
    for (let s = e.trimA + 14; s < e.length - e.trimB - 8; s += 31) {
      this._frame(e, s, fr);
      const sgn = fr.bank >= 0 ? -1 : 1;
      const u = sgn * (g.hw - 0.30);
      const y = this._surfaceY(e, fr, u) + 0.016;
      const P = (du, dv) => new THREE.Vector3(
        fr.x + fr.rx * (u + du) + fr.tx * dv, y, fr.z + fr.rz * (u + du) + fr.tz * dv);
      quadFlat(md, P(-0.30, -0.55), P(0.30, -0.55), P(0.30, 0.55), P(-0.30, 0.55),
        0, 0, 0.6, 1.1, _METAL_DARK);
    }
  }

  // -------------------------------------------------------------------------
  // Guardrails, walls and fences
  // -------------------------------------------------------------------------

  _railRuns(e, sgn) {
    const g = e.geo;
    // The build frame is mirrored (see roadgraph `_bakeBanking`), so the
    // internal +1 side is the driver's left.
    const label = sgn > 0 ? 'left' : 'right';
    const forced = e.guardrail === label || e.guardrail === 'both';
    const auto = e.guardrail === 'auto';
    if (!forced && !auto) return [];
    const fr = _FR2;
    const flags = [];
    for (const s of e._sections) {
      this._frame(e, s, fr);
      const uo = sgn * (g.shelf + g.shoulder + g.apron + 3);
      const t = this._terrain(fr.x + fr.rx * uo, fr.z + fr.rz * uo);
      // Even an AUTHORED rail must justify itself with a drop. Where the verge
      // is flat you should be able to roll on and off the road from the side —
      // a steel barrier along open ground is just a wall between you and the
      // island. Forced rails keep a much lower bar than auto ones (they were
      // authored for a reason), but 1.3 m of drop is the floor.
      flags.push(fr.y - t > (forced ? 1.3 : 3.4));
    }
    // Raw runs first, with NO length test — merging has to happen before any
    // filtering, or one bad sample in the middle of a long drop splits a real
    // barrier into two stubs and both then get thrown away.
    const raw = [];
    let start = -1;
    for (let i = 0; i <= flags.length; i++) {
      if (i < flags.length && flags[i]) { if (start < 0) start = i; }
      else if (start >= 0) { raw.push([start, i - 1]); start = -1; }
    }

    const S = e._sections;
    const merged = [];
    for (const r of raw) {
      const last = merged.length ? merged[merged.length - 1] : null;
      // A brief shelf in the middle of a long fall should not cut the rail.
      if (last && (S[r[0]] - S[last[1]]) < RAIL_GAP_MERGE_M) last[1] = r[1];
      else merged.push([r[0], r[1]]);
    }

    // Drop stubs. An isolated few metres of guardrail is not a safety barrier —
    // it is a free-standing lump of steel in the verge with a collider on it,
    // and that is exactly how it played: something you clip on the way into a
    // bridge and stop dead on. The island had 13 of these, the shortest 4.6 m.
    // An AUTHORED rail (`guardrail: 'left'|'right'|'both'`) is never dropped;
    // this only prunes the ones the terrain test invents.
    const out = [];
    for (const r of merged) {
      // Forced (authored) rails keep a lower floor: a 12 m run over a real
      // drop is protection worth having, but anything shorter is a stub.
      if ((S[r[1]] - S[r[0]]) >= (forced ? 12 : RAIL_MIN_RUN_M)) out.push(r);
    }
    return out;
  }

  _buildGuard(e) {
    if (e.guardrail === 'none' || !e._sections || e.geo.elevated) return;
    const g = e.geo;
    const mm = this._mesher('metal'), tm = this._tileFor('metal');
    const fr = _FR;
    // A real W-beam profile, given in (lateral offset toward the road, height
    // above the verge, brightness). Two troughs and a centre rib is what makes
    // a guardrail read as a guardrail at 200 m instead of as a taut wire: the
    // rib catches the key light in one continuous bright line and the troughs
    // stay in cool shade, so the barrier draws its own horizon.
    const PROFILE = _WBEAM;
    for (const sgn of [-1, 1]) {
      for (const [i0, i1] of this._railRuns(e, sgn)) {
        let prev = null;
        let postAcc = 99, colAcc = 0, colStart = null;
        for (let i = i0; i <= i1; i++) {
          const s = e._sections[i];
          this._frame(e, s, fr);
          const u0 = sgn * (g.shelf + 0.66);
          const yv = this._shelfY(e, fr, sgn) - 0.02;
          const cur = [];
          for (let k = 0; k < PROFILE.length; k++) {
            const p = PROFILE[k];
            const a = PROFILE[k > 0 ? k - 1 : k], b = PROFILE[k < PROFILE.length - 1 ? k + 1 : k];
            const dO = b[0] - a[0], dH = b[1] - a[1];
            const nl = Math.hypot(dO, dH) || 1;
            const nLat = -dH / nl, nUp = dO / nl;
            const u = u0 + sgn * p[0];
            cur.push(mm.vert(
              fr.x + fr.rx * u, yv + p[1], fr.z + fr.rz * u,
              sgn * fr.rx * nLat, nUp, sgn * fr.rz * nLat,
              s / tm, p[1] / tm, p[2], p[2] * 0.99, p[2] * 1.04));
          }
          if (prev) { if (sgn < 0) mm.strip(prev, cur); else mm.strip(cur, prev); }
          prev = cur;

          const seg = i > i0 ? s - e._sections[i - 1] : 0;
          postAcc += seg; colAcc += seg;
          if (postAcc >= 3.6) {
            postAcc = 0;
            const up = u0 + sgn * 0.10;
            boxAt(mm, fr.x + fr.rx * up, yv + 0.30, fr.z + fr.rz * up,
              0.085, 0.62, 0.075, fr.tx, fr.tz, 0.6, _METAL_DARK);
          }
          if (colStart === null) colStart = { x: fr.x + fr.rx * u0, z: fr.z + fr.rz * u0, y: yv };
          if (colAcc >= 11 || i === i1) {
            this._addRailCollider(colStart, fr.x + fr.rx * u0, fr.z + fr.rz * u0, yv, fr);
            colAcc = 0; colStart = null;
            this.stats.guardrailMetres += 11;
          }
        }
      }
    }
  }

  _addRailCollider(from, x, z, yv, fr) {
    if (!this.colliders) return;
    const cx = (from.x + x) * 0.5, cz = (from.z + z) * 0.5;
    const len = Math.hypot(x - from.x, z - from.z) * 0.5 + 0.2;
    if (len < 0.4) return;
    const ang = Math.atan2(x - from.x, z - from.z);
    _q.setFromAxisAngle(_AXIS_Y, ang);
    _a.set(cx, (from.y + yv) * 0.5 + 0.62, cz);
    _box.set(0.16, 0.42, len);
    this.colliderIds.push(this.colliders.addBox(_a, _box, _q, SURFACE.METAL, null));
  }

  _buildWall(e) {
    if (!e.wall || !e._sections) return;
    const g = e.geo;
    const stone = e.wall === 'stone';
    const mm = this._mesher(stone ? 'rock' : 'timber');
    const tm = this._tileFor(stone ? 'rock' : 'timber');
    const col = stone ? _STONE_COL : _WOOD_COL;
    const fr = _FR;
    const h = stone ? 0.82 : 1.12;
    const RAILS = [0.44, 0.94];
    for (const sgn of [-1, 1]) {
      let prevStone = null;
      const prevRail = [null, null];
      let postAcc = 99, prevS = null, colAcc = 0, colStart = null;
      for (const s of e._sections) {
        this._frame(e, s, fr);
        const u = sgn * (g.shelf + 0.55);
        const yv = this._shelfY(e, fr, sgn) - 0.02;
        const x = fr.x + fr.rx * u, z = fr.z + fr.rz * u;
        const nx = -sgn * fr.rx, nz = -sgn * fr.rz;

        if (stone) {
          const cur = [
            mm.vert(x, yv - 0.15, z, nx, 0.1, nz, s / tm, 0, col[0], col[1], col[2]),
            mm.vert(x, yv + h, z, nx, 0.1, nz, s / tm, h / tm, col[0] * 1.08, col[1] * 1.07, col[2] * 1.04),
            mm.vert(x - fr.rx * sgn * 0.34, yv + h + 0.05, z - fr.rz * sgn * 0.34,
              0, 1, 0, s / tm, (h + 0.4) / tm, col[0] * 1.16, col[1] * 1.13, col[2] * 1.1),
          ];
          if (prevStone) {
            if (sgn < 0) { mm.quad(prevStone[0], cur[0], cur[1], prevStone[1]); mm.quad(prevStone[1], cur[1], cur[2], prevStone[2]); }
            else { mm.quad(cur[0], prevStone[0], prevStone[1], cur[1]); mm.quad(cur[1], prevStone[1], prevStone[2], cur[2]); }
          }
          prevStone = cur;
        } else {
          postAcc += prevS === null ? 99 : s - prevS;
          if (postAcc >= 3.4) {
            postAcc = 0;
            boxAt(mm, x, yv + h * 0.5, z, 0.075, h * 0.5, 0.075, fr.tx, fr.tz, 0.8, col);
          }
          for (let ri = 0; ri < RAILS.length; ri++) {
            const hh = RAILS[ri];
            const cur = [
              mm.vert(x, yv + hh - 0.055, z, nx, 0, nz, s / tm, 0, col[0], col[1], col[2]),
              mm.vert(x, yv + hh + 0.055, z, nx, 0, nz, s / tm, 0.13, col[0] * 1.12, col[1] * 1.09, col[2] * 1.05),
            ];
            const p = prevRail[ri];
            if (p) {
              if (sgn < 0) mm.quad(p[0], cur[0], cur[1], p[1]);
              else mm.quad(cur[0], p[0], p[1], cur[1]);
            }
            prevRail[ri] = cur;
          }
        }
        prevS = s;
        colAcc++;
        if (colStart === null) colStart = { x, z, y: yv };
        else if (colAcc >= 4) {
          this._addWallCollider(colStart, x, z, yv, h, stone);
          colAcc = 0; colStart = null;
        }
      }
    }
  }

  _addWallCollider(from, x, z, yv, h, stone) {
    if (!this.colliders) return;
    const len = Math.hypot(x - from.x, z - from.z) * 0.5 + 0.25;
    if (len < 0.5) return;
    _q.setFromAxisAngle(_AXIS_Y, Math.atan2(x - from.x, z - from.z));
    _a.set((from.x + x) * 0.5, (from.y + yv) * 0.5 + h * 0.5, (from.z + z) * 0.5);
    _box.set(stone ? 0.22 : 0.10, h * 0.5, len);
    this.colliderIds.push(this.colliders.addBox(_a, _box, _q,
      stone ? SURFACE.STONE : SURFACE.WOOD, null));
  }

  // -------------------------------------------------------------------------
  // Tunnels
  // -------------------------------------------------------------------------

  _buildTunnel(e) {
    const g = e.geo;
    const mm = this._mesher('tunnelRock'), tm = this._tileFor('tunnelRock');
    const mc = this._mesher('concrete');
    const ml = this._mesher('glow');
    const fr = _FR;
    const R = g.hw + 1.0;              // springing half-width = arch radius
    const WALL = 2.1;
    const NA = 11;
    const step = 4.2 / this.detail;
    const stations = [];
    for (let s = 0; s <= e.length; s = Math.min(s + step, e.length)) {
      stations.push(s);
      if (s >= e.length) break;
    }

    // Tell the heightfield where the bore is, so rays starting inside it stop
    // hitting the hill above the roof (the phantom that flung cars into the
    // arch). Once per builder, the previous build's bores are cleared first.
    if (this.hf && this.hf.registerBore) {
      if (!this._boresRegistered) {
        this._boresRegistered = true;
        if (this.hf.clearBores) this.hf.clearBores();
      }
      const borePts = [];
      for (let i = 0; i < stations.length; i += 1) {
        this._frame(e, stations[i], fr);
        borePts.push(fr.x, this._surfaceY(e, fr, 0), fr.z);
      }
      this._frame(e, e.length, fr);
      borePts.push(fr.x, this._surfaceY(e, fr, 0), fr.z);
      this.hf.registerBore(borePts, R, WALL + R + 0.6);
    }

    let prev = null;
    for (const s of stations) {
      this._frame(e, s, fr);
      const baseY = this._surfaceY(e, fr, 0) - g.crown;
      const ring = [];
      for (let j = 0; j <= NA; j++) {
        const th = Math.PI * (j / NA);
        const u = -R * Math.cos(th);
        const y = baseY + WALL * smoothstep(0, 0.14, Math.sin(th)) + R * Math.sin(th);
        // Normals point inward — the shell is only ever seen from inside.
        const inX = -(fr.rx * (u / R)), inZ = -(fr.rz * (u / R));
        const inY = -Math.sin(th);
        ring.push(mm.vert(fr.x + fr.rx * u, y, fr.z + fr.rz * u,
          inX, inY, inZ, u / tm, s / tm, 0.86, 0.85, 0.94));
      }
      if (prev) mm.strip(prev, ring);
      prev = ring;

      // A ledge from the kerb out to the tunnel wall, so there is no hole.
      for (const sgn of [-1, 1]) {
        const uA = sgn * g.shelf, uB = sgn * R;
        const yA = this._shelfY(e, fr, sgn);
        const yB = baseY;
        const P = (u, y, ds2) => new THREE.Vector3(
          fr.x + fr.rx * u + fr.tx * ds2, y, fr.z + fr.rz * u + fr.tz * ds2);
        if (s > 0) {
          const back = -step;
          if (sgn < 0) quadFlat(mc, P(uA, yA, back), P(uA, yA, 0), P(uB, yB, 0), P(uB, yB, back), 0, 0, 1, 1, _CONCRETE);
          else quadFlat(mc, P(uB, yB, back), P(uB, yB, 0), P(uA, yA, 0), P(uA, yA, back), 0, 0, 1, 1, _CONCRETE);
        }
      }
    }

    // Interior lights: warm fittings at the crown every 17 m, each with a pool
    // of spill painted onto the arch itself. A flat horizontal plate under the
    // fitting (the obvious way to fake this) reads as a girder from any oblique
    // angle; a strip that follows the vault reads as light.
    const ms = this._mesher('spill');
    for (let s = 8; s < e.length - 6; s += 17) {
      this._frame(e, s, fr);
      const baseY = this._surfaceY(e, fr, 0) - g.crown;
      const y = baseY + WALL + R - 0.22;
      const P = (du, dv) => new THREE.Vector3(
        fr.x + fr.rx * du + fr.tx * dv, y, fr.z + fr.rz * du + fr.tz * dv);
      quadFlat(ml, P(0.9, 1.5), P(-0.9, 1.5), P(-0.9, -1.5), P(0.9, -1.5), 0, 0, 1, 1, _LAMP);

      const AR = 7, AL = 4;
      const SPAN = 5.5;                     // metres of bore lit either side
      let prev = null;
      for (let li = -AL; li <= AL; li++) {
        const dv = (li / AL) * SPAN;
        const fade = Math.cos((li / AL) * Math.PI * 0.5);
        const row = [];
        for (let j = 0; j <= AR; j++) {
          const th = Math.PI * (0.22 + 0.56 * (j / AR));
          const k = 0.982;                  // just inside the shell
          const u = -R * k * Math.cos(th);
          const yy = baseY + WALL * smoothstep(0, 0.14, Math.sin(th)) + R * k * Math.sin(th);
          const across = Math.sin(Math.PI * (j / AR));
          const b = fade * fade * across * 0.9;
          row.push(ms.vert(
            fr.x + fr.rx * u + fr.tx * dv, yy, fr.z + fr.rz * u + fr.tz * dv,
            0, -1, 0, j / AR, li / AL, b * _LAMP[0], b * _LAMP[1], b * _LAMP[2]));
        }
        if (prev) ms.strip(prev, row);
        prev = row;
      }
    }

    // Portal facades — a thick concrete ring so the mouth reads as built.
    for (const end of [0, 1]) {
      const s = end ? e.length - 0.4 : 0.4;
      this._frame(e, s, fr);
      const baseY = this._surfaceY(e, fr, 0) - g.crown;
      const out = end ? 1 : -1;
      const D = 1.1;
      for (let j = 0; j < NA; j++) {
        const th0 = Math.PI * (j / NA), th1 = Math.PI * ((j + 1) / NA);
        const pt = (th, k, dv) => {
          const u = -R * k * Math.cos(th);
          const y = baseY + WALL * smoothstep(0, 0.14, Math.sin(th)) + R * k * Math.sin(th);
          return new THREE.Vector3(
            fr.x + fr.rx * u + fr.tx * dv * out, y, fr.z + fr.rz * u + fr.tz * dv * out);
        };
        quadFlat(mc, pt(th0, 1, D), pt(th1, 1, D), pt(th1, 1.16, D), pt(th0, 1.16, D), 0, 0, 1, 1, _CONCRETE);
        quadFlat(mc, pt(th0, 1.16, 0), pt(th1, 1.16, 0), pt(th1, 1.16, D), pt(th0, 1.16, D), 0, 0, 1, 1, _CONCRETE);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Bridges
  // -------------------------------------------------------------------------

  _buildBridge(e) {
    const g = e.geo;
    const timber = e.kind === 'boardwalk';
    const roof = e.kind === 'rooftop';
    const mStruct = this._mesher(timber ? 'timber' : 'concrete');
    const tS = this._tileFor(timber ? 'timber' : 'concrete');
    const mMetal = this._mesher('metal');
    const mPier = this._mesher(timber ? 'timber' : 'rock');
    const col = timber ? _WOOD_COL : _CONCRETE;
    const fr = _FR;
    const deckT = timber ? 0.45 : (roof ? 0.6 : 1.15);
    const parapetH = timber ? 0.0 : (roof ? 0.55 : 0.95);
    const stations = e._sections || [];
    if (stations.length < 2) return;

    let prevOuter = null, prevSoffit = null;
    for (const s of stations) {
      this._frame(e, s, fr);
      const uL = -(g.shelf + 0.35), uR = g.shelf + 0.35;
      const yL = this._shelfY(e, fr, -1), yR = this._shelfY(e, fr, 1);
      const soffY = this._surfaceY(e, fr, 0) - deckT;
      const P = (u, y) => new THREE.Vector3(fr.x + fr.rx * u, y, fr.z + fr.rz * u);
      const outer = [P(uL, yL), P(uR, yR)];
      const soff = [P(uL, soffY), P(uR, soffY)];
      if (prevOuter) {
        quadFlat(mStruct, prevOuter[0], outer[0], soff[0], prevSoffit[0], 0, s / tS, 1, s / tS + 1, col);
        quadFlat(mStruct, soff[1], outer[1], prevOuter[1], prevSoffit[1], 0, s / tS, 1, s / tS + 1, col);
        quadFlat(mStruct, prevSoffit[0], soff[0], soff[1], prevSoffit[1], 0, s / tS, 1, s / tS + 1,
          [col[0] * 0.82, col[1] * 0.82, col[2] * 0.9]);
      }
      prevOuter = outer; prevSoffit = soff;

      // Deck edge fill: the strip between the carriageway and the parapet.
      for (const sgn of [-1, 1]) {
        const uA = sgn * g.shelf, uB = sgn * (g.shelf + 0.35);
        const yA = this._shelfY(e, fr, sgn);
        if (s > stations[0]) {
          const idx = stations.indexOf(s);
          const sp = stations[idx - 1];
          this._frame(e, sp, _FR2);
          const yAp = this._shelfY(e, _FR2, sgn);
          const Q = (f2, u, y) => new THREE.Vector3(f2.x + f2.rx * u, y, f2.z + f2.rz * u);
          if (sgn < 0) quadFlat(mStruct, Q(_FR2, uB, yAp), Q(_FR2, uA, yAp), Q(fr, uA, yA), Q(fr, uB, yA), 0, 0, 1, 1, col);
          else quadFlat(mStruct, Q(_FR2, uA, yAp), Q(_FR2, uB, yAp), Q(fr, uB, yA), Q(fr, uA, yA), 0, 0, 1, 1, col);
          this._frame(e, s, fr);
        }
      }
    }

    // Parapets + railing.
    if (parapetH > 0) {
      for (const sgn of [-1, 1]) {
        let prev = null, colAcc = 0, colStart = null;
        for (const s of stations) {
          this._frame(e, s, fr);
          const u = sgn * (g.shelf + 0.18);
          const yv = this._shelfY(e, fr, sgn);
          const x = fr.x + fr.rx * u, z = fr.z + fr.rz * u;
          const nx = -sgn * fr.rx, nz = -sgn * fr.rz;
          const cur = [
            mStruct.vert(x, yv, z, nx, 0, nz, s / tS, 0, col[0], col[1], col[2]),
            mStruct.vert(x, yv + parapetH, z, nx, 0, nz, s / tS, parapetH / tS, col[0] * 1.1, col[1] * 1.09, col[2] * 1.05),
            mStruct.vert(x - fr.rx * sgn * 0.36, yv + parapetH + 0.06, z - fr.rz * sgn * 0.36,
              0, 1, 0, s / tS, (parapetH + 0.4) / tS, col[0] * 1.18, col[1] * 1.15, col[2] * 1.1),
          ];
          if (prev) {
            if (sgn < 0) { mStruct.quad(prev[0], cur[0], cur[1], prev[1]); mStruct.quad(prev[1], cur[1], cur[2], prev[2]); }
            else { mStruct.quad(cur[0], prev[0], prev[1], cur[1]); mStruct.quad(cur[1], prev[1], prev[2], cur[2]); }
          }
          prev = cur;
          colAcc++;
          if (colStart === null) colStart = { x, z, y: yv };
          else if (colAcc >= 3) {
            this._addWallCollider(colStart, x, z, yv, parapetH + 0.4, true);
            colAcc = 0; colStart = null;
          }
        }
      }
    }

    // Railing posts on top (and the whole railing for a timber pier).
    //
    // Only where the deck actually stands off the ground. These used to run
    // the full edge length, so on the approach — where the deck is AT ground
    // level — they became rows of free-standing dark posts flanking the
    // roadway with nothing visibly connecting them: they read as barriers
    // guarding the bridge mouth, which is exactly how players described them.
    // A railing with no drop behind it protects nothing.
    const railDrop = (s, sgn2) => {
      this._frame(e, s, fr);
      const uo = sgn2 * (g.shelf + 2.5);
      return fr.y - this._terrain(fr.x + fr.rx * uo, fr.z + fr.rz * uo);
    };
    for (const sgn of [-1, 1]) {
      for (let s = 1; s < e.length - 1; s += 2.6) {
        if (railDrop(s, sgn) < 1.1) continue;
        this._frame(e, s, fr);
        const u = sgn * (g.shelf + 0.12);
        const yv = this._shelfY(e, fr, sgn) + parapetH;
        boxAt(timber ? mStruct : mMetal, fr.x + fr.rx * u, yv + 0.46,
          fr.z + fr.rz * u, 0.055, 0.46, 0.055, fr.tx, fr.tz, 0.8,
          timber ? _WOOD_COL : _METAL_DARK);
      }
      let prev = null;
      for (const s of stations) {
        if (railDrop(s, sgn) < 1.1) { prev = null; continue; }
        this._frame(e, s, fr);
        const u = sgn * (g.shelf + 0.12);
        const yv = this._shelfY(e, fr, sgn) + parapetH + 0.84;
        const mR = timber ? mStruct : mMetal;
        const cur = [
          mR.vert(fr.x + fr.rx * u, yv - 0.05, fr.z + fr.rz * u, -sgn * fr.rx, 0, -sgn * fr.rz, s / tS, 0, 1, 1, 1),
          mR.vert(fr.x + fr.rx * u, yv + 0.05, fr.z + fr.rz * u, -sgn * fr.rx, 0, -sgn * fr.rz, s / tS, 0.1, 1.08, 1.07, 1.1),
        ];
        if (prev) { if (sgn < 0) mR.quad(prev[0], cur[0], cur[1], prev[1]); else mR.quad(cur[0], prev[0], prev[1], cur[1]); }
        prev = cur;
      }
    }

    // Piers down to whatever is underneath.
    const spacing = timber ? 7 : (roof ? 13 : 46);
    for (let s = spacing * 0.5; s < e.length - spacing * 0.35; s += spacing) {
      this._frame(e, s, fr);
      const top = this._surfaceY(e, fr, 0) - deckT;
      const ground = this._terrain(fr.x, fr.z);
      const h = top - ground;
      // 2.2, not 1.2: near the abutments the deck hugs the ground, and the old
      // gate built rows of knee-high posts marching along the approach — free-
      // standing colliders in the carriageway that read as barriers guarding
      // the bridge. A deck within 2.2 m of the ground carries itself.
      if (h < 2.2) continue;
      const halfW = timber ? 0.16 : (roof ? 0.35 : 1.7);
      const offs = timber || roof ? [-g.hw + 0.5, g.hw - 0.5] : [0];
      for (const uo of offs) {
        const x = fr.x + fr.rx * uo, z = fr.z + fr.rz * uo;
        // Never stand a pier in ANOTHER road's carriageway (a bridge crossing
        // a street at grade used to plant its trestle legs in the junction).
        // `n.lateral` is signed distance from that road's centreline; skip if
        // the leg is inside its corridor — unless that road is this bridge
        // itself, whose deck is far above the leg.
        if (this.network && this.network.nearest) {
          const n = this.network.nearest(x, z, _NEAR);
          if (n && n.edgeId !== e.id && n.lateral !== undefined &&
              Math.abs(n.lateral) < (n.width || 12) * 0.5 + 1.2 &&
              Math.abs((n.point ? n.point.y : ground) - ground) < 4) {
            continue;
          }
        }
        boxAt(mPier, x, ground + h * 0.5, z, halfW, h * 0.5,
          timber ? 0.16 : (roof ? 0.35 : 1.1), fr.tx, fr.tz, 0.35,
          timber ? _WOOD_COL : _STONE_COL);
        if (this.colliders) {
          _a.set(x, ground + h * 0.5, z);
          _q.setFromAxisAngle(_AXIS_Y, Math.atan2(fr.tx, fr.tz));
          _box.set(halfW, h * 0.5, timber ? 0.16 : (roof ? 0.35 : 1.1));
          this.colliderIds.push(this.colliders.addBox(_a, _box, _q, SURFACE.STONE, null));
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Junction patches
  // -------------------------------------------------------------------------

  _buildJunction(node) {
    if (node.degree < 3 || node.radius <= 0) return;
    const links = node.edges.slice();
    for (const l of links) {
      const e = l.edge;
      l._s = l.atStart ? e.trimA : e.length - e.trimB;
      l._phi = Math.atan2(l.tan.z, l.tan.x);
    }
    links.sort((a, b) => a._phi - b._phi);

    const boundary = [];
    const scratch = [];
    for (let k = 0; k < links.length; k++) {
      const l = links[k];
      this._sectionPoints(l.edge, l._s, scratch);
      // Within one section, increasing u decreases phi, so walk it backwards.
      const ordered = l.atStart ? scratch.slice().reverse() : scratch.slice();
      for (const p of ordered) boundary.push({ x: p.x, y: p.y, z: p.z, edge: l.edge });
      // Corner arc into the next approach.
      const nx = links[(k + 1) % links.length];
      const a0 = boundary[boundary.length - 1];
      this._sectionPoints(nx.edge, nx._s, scratch);
      const nOrdered = nx.atStart ? scratch.slice().reverse() : scratch.slice();
      const a1 = nOrdered[0];
      const r0 = Math.hypot(a0.x - node.x, a0.z - node.z);
      const r1 = Math.hypot(a1.x - node.x, a1.z - node.z);
      let p0 = Math.atan2(a0.z - node.z, a0.x - node.x);
      let p1 = Math.atan2(a1.z - node.z, a1.x - node.x);
      while (p1 < p0) p1 += Math.PI * 2;
      const gapDeg = (p1 - p0) * 57.2958;
      const steps = clamp(Math.round(gapDeg / 22), 1, 6);
      for (let i = 1; i < steps; i++) {
        const t = i / steps;
        const ang = lerp(p0, p1, t);
        const rr = lerp(r0, r1, t) * 1.02;
        const x = node.x + Math.cos(ang) * rr, z = node.z + Math.sin(ang) * rr;
        const ty = this._terrain(x, z) + 0.02;
        // Follow proud terrain only up to a hand's height above the weld line.
        // The corner wedge between two approaches is outside both carve
        // corridors, and letting the arc ride it unbounded is what stuck sharp
        // raised edges out of the tarmac at junction corners — the patch
        // turned into a ramp over the wedge instead of paving across it.
        // (Carving the wedge flat instead was tried and rejected: junction
        // discs overlap the settled corridors and the weighted-mean carve
        // dragged whole approaches off their profile — 11 new holes.)
        const weld = lerp(a0.y, a1.y, smootherstep(0, 1, t));
        const capped = Math.min(ty, Math.max(a0.y, a1.y) + 0.06);
        boundary.push({ x, y: Math.max(weld, capped), z, edge: null });
      }
    }
    if (boundary.length < 6) return;

    // The patch is paved with whatever the widest approach is paved with.
    let widest = links[0].edge;
    for (const l of links) if (l.edge.width > widest.width) widest = l.edge;
    const m = this._mesher(this._surfKey(widest));
    const tile = this._tileFor(this._surfKey(widest));

    const K = 4;
    const cy = node.y + CROWN_RATIO * widest.geo.hw * 0.55;
    // Junction wear runs the other way round from a road's: the middle is
    // where everything drips and nothing polishes, and the bright ring is the
    // arc every turning wheel scrubs. Flat 1.0 across the whole disc is what
    // made it read as a plate dropped on top of the tarmac.
    const centre = m.vert(node.x, cy, node.z, 0, 1, 0,
      node.x / tile, node.z / tile, 0.88, 0.875, 0.90);
    let prevRing = null;
    for (let k = 1; k <= K; k++) {
      const f = k / K, w = smootherstep(0, 1, f);
      const polish = 0.88 + 0.30 * smoothstep(0.18, 0.78, f) - 0.06 * smoothstep(0.86, 1.0, f);
      const ring = [];
      for (const b of boundary) {
        const x = lerp(node.x, b.x, f), z = lerp(node.z, b.z, f);
        const y = lerp(cy, b.y, w);
        // A slow lobe round the disc keeps the ring from reading as a decal.
        const ang = Math.atan2(z - node.z, x - node.x);
        const col = polish * (1 + 0.045 * Math.sin(ang * 3 + 1.1));
        ring.push(m.vert(x, y, z, 0, 1, 0, x / tile, z / tile, col, col * 0.995, col * 1.02));
      }
      if (k === 1) {
        for (let i = 0; i < ring.length; i++) {
          m.tri(centre, ring[(i + 1) % ring.length], ring[i]);
        }
      } else {
        for (let i = 0; i < ring.length; i++) {
          const j = (i + 1) % ring.length;
          m.quad(prevRing[i], prevRing[j], ring[j], ring[i]);
        }
      }
      prevRing = ring;
    }
    this.stats.junctions++;
  }

  // -------------------------------------------------------------------------
  // Build orchestration, materials, collision
  // -------------------------------------------------------------------------

  /**
   * World metres per texture tile for a material key.
   *
   * `tileScale` exists because one painted texture serves several jobs at very
   * different physical sizes: the same cobble that reads as a 3 m stretch of
   * town square has to read as 25 cm setts when it is a pavement, or a kerb
   * looks like a garden wall lying on its side.
   */
  _tileFor(key) {
    const def = MATERIALS[key];
    if (!def || !def.tex) return 4;
    let t = this._tileCache && this._tileCache[key];
    if (t === undefined) {
      t = this._tile(def.tex) * (def.tileScale || 1);
      (this._tileCache || (this._tileCache = {}))[key] = t;
    }
    return t;
  }

  _buildAll() {
    for (const e of this.network.edges) {
      this._buildEdge(e);
      this._buildPaint(e);
      this._buildKerbs(e);
      this._patches(e);
      if (e.tunnel) this._buildTunnel(e);
      else if (e.bridge) this._buildBridge(e);
      else { this._buildGuard(e); this._buildWall(e); }
    }
    for (const node of this.network.nodes.values()) this._buildJunction(node);
    this._finish();
  }

  _finish() {
    const identity = _m4.identity();
    for (const [key, mesher] of this._m) {
      const geo = mesher.build();
      if (!geo) continue;
      const def = MATERIALS[key] || MATERIALS.asphalt;
      const mat = this._material(key, def);
      const mesh = new THREE.Mesh(geo, mat);
      mesh.name = 'road:' + key;
      mesh.castShadow = !!def.cast;
      mesh.receiveShadow = true;
      mesh.matrixAutoUpdate = false;
      mesh.renderOrder = def.order || 0;
      mesh.updateMatrix();
      this.root.add(mesh);
      this.meshes.push(mesh);
      this.stats.triangles += geo.index.count / 3;
      this.stats.drawCalls++;

      if (this.tri && def.surface !== undefined && def.surface !== null) {
        this.groupIds.push(this.tri.addGeometry(geo, identity, def.surface, mesh));
      }
    }
  }

  _material(key, def) {
    const tex = def.tex ? Tex.get(def.tex, def.opts) : null;
    if (tex) {
      tex.anisotropy = this.anis;
      this.textures.push(tex);
    }
    const mat = createToonMaterial({
      color: def.color ? LIN(def.color) : new THREE.Color(1, 0.995, 0.985),
      map: tex,
      vertexColors: true,
      steps: def.steps || 3,
      bandSoft: 0.24,
      roughness: def.rough === undefined ? 0.9 : def.rough,
      specular: def.spec || 0,
      rimStrength: def.rim === undefined ? 0.34 : def.rim,
      shadeSat: 1.5,
      transparent: !!def.paint || !!def.additive,
      alphaTest: def.paint ? 0.35 : 0,
      depthWrite: !def.paint && !def.additive,
      fog: !def.additive,
      receiveHaze: !def.additive,
      emissive: def.glow ? LIN(def.glow) : undefined,
      emissiveIntensity: def.glow ? (def.glowI === undefined ? 1.35 : def.glowI) : 0,
      side: def.side || THREE.FrontSide,
      cache: false,
    });
    if (def.paint || def.offset) {
      // Paint is 17 mm of geometry above the tarmac; at 400 m that is inside
      // the depth buffer's noise floor, so it needs the offset as well.
      mat.polygonOffset = true;
      mat.polygonOffsetFactor = -4;
      mat.polygonOffsetUnits = -6;
    }
    if (def.additive) mat.blending = THREE.AdditiveBlending;
    this.materials.push(mat);
    return mat;
  }

  // -------------------------------------------------------------------------
  // VERIFICATION: prove there is no step anywhere a wheel can reach
  // -------------------------------------------------------------------------

  /**
   * Second-difference scan of the composited drivable surface.
   *
   * Along and across every edge we sample the surface a car actually rests on
   * (the analytic carriageway inside the kerb line, the finalised terrain
   * outside the verge) at a fixed spacing, and look at |y0 - 2·y1 + y2|. A real
   * road contributes κ·ds² — microns. A step of h metres contributes h. So the
   * maximum residual IS the maximum discontinuity, with no threshold tuning.
   */
  _scanSeams(dsLong = 0.25, report = null) {
    const out = report || {
      maxLong: 0, maxLat: 0, maxEdgeGap: 0, maxJunction: 0,
      worstLong: null, worstLat: null, worstGap: null, samples: 0, pass: false,
    };
    const fr0 = {}, fr1 = {}, fr2 = {};
    for (const e of this.network.edges) {
      const g = e.geo;
      const s0 = e.trimA, s1 = e.length - e.trimB;
      if (s1 - s0 < 3) continue;
      const lats = [-0.94, -0.6, -0.2, 0.2, 0.6, 0.94];

      // --- longitudinal ---------------------------------------------------
      for (const lf of lats) {
        const u = lf * g.hw;
        let y0 = null, y1 = null;
        for (let s = s0; s <= s1; s += dsLong) {
          this._frame(e, s, fr0);
          const y2 = this._surfaceY(e, fr0, u);
          if (y0 !== null) {
            const r = Math.abs(y0 - 2 * y1 + y2);
            out.samples++;
            if (r > out.maxLong) {
              out.maxLong = r;
              out.worstLong = { edge: e.id, s: +s.toFixed(2), u: +u.toFixed(2), r: +r.toFixed(5) };
            }
          }
          y0 = y1; y1 = y2;
        }
      }

      // --- lateral, right across the carriageway and out into the verge ---
      const step = Math.max(2, (s1 - s0) / 90);
      for (let s = s0; s <= s1; s += step) {
        this._frame(e, s, fr1);
        let y0 = null, y1 = null;
        for (let u = -g.hw; u <= g.hw + 1e-6; u += 0.25) {
          const y2 = this._surfaceY(e, fr1, u);
          if (y0 !== null) {
            const r = Math.abs(y0 - 2 * y1 + y2);
            out.samples++;
            if (r > out.maxLat) {
              out.maxLat = r;
              out.worstLat = { edge: e.id, s: +s.toFixed(2), u: +u.toFixed(2), r: +r.toFixed(5) };
            }
          }
          y0 = y1; y1 = y2;
        }

        // --- the road/terrain weld -----------------------------------------
        if (g.elevated) continue;
        for (const sgn of [-1, 1]) {
          const shelfY = this._shelfY(e, fr1, sgn);
          const terrIn = this._terrain(fr1.x + fr1.rx * sgn * g.shelf, fr1.z + fr1.rz * sgn * g.shelf);
          // Positive means the ground is ABOVE the pavement — a lip a wheel
          // could catch. Negative is a covered batter, which is fine.
          const lip = terrIn - shelfY;
          out.samples++;
          if (lip > out.maxEdgeGap) {
            out.maxEdgeGap = lip;
            out.worstGap = { edge: e.id, s: +s.toFixed(2), side: sgn, lip: +lip.toFixed(4) };
          }
        }
      }
    }

    // --- junction welds: every approach section against the patch boundary --
    const scratch = [];
    for (const node of this.network.nodes.values()) {
      if (node.degree < 3) continue;
      for (const l of node.edges) {
        const e = l.edge;
        const s = l.atStart ? e.trimA : e.length - e.trimB;
        this._sectionPoints(e, s, scratch);
        for (const p of scratch) {
          // The patch's outermost ring IS this point, so the only way this can
          // disagree is if the two callers saw different geometry.
          const fr = this._frame(e, s, fr2);
          const y = Math.abs(p.u) <= e.geo.hw
            ? this._surfaceY(e, fr, p.u)
            : p.y;
          const d = Math.abs(y - p.y);
          out.samples++;
          if (d > out.maxJunction) out.maxJunction = d;
        }
      }
    }

    out.maxAny = Math.max(out.maxLong, out.maxLat, out.maxEdgeGap, out.maxJunction);
    out.pass = out.maxAny < 0.02;
    return out;
  }

  // -------------------------------------------------------------------------

  update(dt) {
    this._elapsed += dt;
  }

  dispose() {
    for (const mesh of this.meshes) {
      if (mesh.parent) mesh.parent.remove(mesh);
      if (mesh.geometry) mesh.geometry.dispose();
    }
    for (const mat of this.materials) mat.dispose();
    if (this.tri && this.tri.removeGroup) {
      for (const id of this.groupIds) this.tri.removeGroup(id);
    }
    if (this.colliders && this.colliders.remove) {
      for (const id of this.colliderIds) this.colliders.remove(id);
    }
    this.meshes.length = 0;
    this.materials.length = 0;
    this.groupIds.length = 0;
    this.colliderIds.length = 0;
    this._m.clear();
    if (this.root.parent) this.root.parent.remove(this.root);
  }
}

/**
 * One entry per draw call. `surface` is what the TriGrid registers the group
 * as; `null` means the geometry is decoration and gets no collision.
 */
const MATERIALS = {
  // Tints are deliberate separation, not decoration: tarmac has to read cool
  // and dark against a warm ochre verge or the whole frame turns into one
  // lavender smear at speed. Everything here is a MULTIPLIER on an already
  // painted texture, so values above 1 in a channel are how the warm/cool
  // split is dialled in without touching the texture library.
  asphalt: { tex: 'asphalt', surface: SURFACE.ASPHALT, rough: 0.95, color: '#d6d1e0' },
  dirt: { tex: 'dirtRoad', surface: SURFACE.DIRT, rough: 0.98, color: '#f6ddb4' },
  sand: { tex: 'sand', surface: SURFACE.SAND, rough: 0.99, color: '#fbeecb' },
  wood: { tex: 'woodPlank', surface: SURFACE.WOOD, rough: 0.85, color: '#f0d2a6' },
  stoneRoad: { tex: 'cobble', surface: SURFACE.STONE, rough: 0.88, tileScale: 0.55, color: '#d9d4dd' },
  verge: { tex: 'gravel', surface: SURFACE.DIRT, rough: 0.99, tileScale: 0.8, color: '#e6dcc4' },
  // 3 m cobbles on a 40 cm kerb face read as a rockery. A third of the tile
  // puts roughly one sett per 25 cm, which is what a kerb actually is.
  kerb: { tex: 'cobble', surface: SURFACE.RUMBLE, rough: 0.8, tileScale: 0.30, color: '#faf3e4', side: THREE.DoubleSide },
  walk: { tex: 'cobble', surface: SURFACE.STONE, rough: 0.86, tileScale: 0.34, color: '#f4eff0' },
  metal: { tex: 'metalPlate', surface: SURFACE.METAL, rough: 0.42, spec: 0.55, cast: true, tileScale: 0.7, color: '#e2e0ea', side: THREE.DoubleSide },
  rock: { tex: 'rock', surface: SURFACE.STONE, rough: 0.95, cast: true, color: '#ddd8e6', side: THREE.DoubleSide },
  // The tunnel bore gets its own material with a cool self-lit floor value, so
  // the unlit side of the arch lands on deep indigo instead of black. The bore
  // sees no sun at all, so the emissive term IS its lighting: without it the
  // shaded half of the arch goes to the one colour the art bible forbids.
  tunnelRock: { tex: 'rock', surface: SURFACE.STONE, rough: 0.96, color: '#b9b2c8', glow: '#584d86', glowI: 1.15, side: THREE.DoubleSide },
  concrete: { tex: 'plaster', surface: SURFACE.STONE, rough: 0.9, cast: true, color: '#e3ded4', side: THREE.DoubleSide },
  timber: { tex: 'woodPlank', surface: SURFACE.WOOD, rough: 0.88, cast: true, color: '#d9c3a4', side: THREE.DoubleSide },
  lineSolid: { tex: 'roadLineSolid', paint: true, surface: null, order: 1, rough: 0.7 },
  lineDash: { tex: 'roadLineDash', paint: true, surface: null, order: 1, rough: 0.7 },
  crosswalk: { tex: 'crosswalk', paint: true, surface: null, order: 1, rough: 0.7 },
  crack: { tex: 'crackDecal', paint: true, surface: null, order: 1, rough: 0.95 },
  arrow: { tex: null, offset: true, surface: null, order: 1, color: HEX.roadLine, rough: 0.7 },
  glow: { tex: null, offset: true, surface: null, order: 2, color: HEX.sparkHot, glow: HEX.sunWarm, rough: 0.4 },
  // Light spill inside the tunnel. Additive with a vertex-colour falloff, so
  // the pool has no edge at all — the one place in the road system where the
  // geometry is pretending to be photons rather than matter.
  spill: { tex: null, surface: null, order: 3, color: '#ffffff', glow: HEX.sunWarm, glowI: 2.2, additive: true, rough: 1 },
};

const _AXIS_Y = new THREE.Vector3(0, 1, 0);
const _KERB_COOL = [1.0, 0.99, 1.02];
// A racing kerb, not a bag of satsumas. The warm block only has to be
// *identifiably* warmer than the stone beside it; pushing red past ~1.06 turns
// every hairpin into a fairground.
const _KERB_WARM = [1.06, 0.90, 0.86];
/**
 * Automatic guardrail run shaping.
 *
 * `_railRuns` decides where a rail is needed by sampling the drop beside the
 * road, which is noisy: it produces both fragments (a brief shelf splitting one
 * long barrier) and stubs (a single dip that nobody would fence). Merge below
 * the first distance, discard below the second.
 */
const RAIL_GAP_MERGE_M = 14;
const RAIL_MIN_RUN_M = 26;

const _METAL_DARK = [1.02, 1.0, 1.08];
const _STONE_COL = [0.94, 0.92, 0.98];
const _WOOD_COL = [1.0, 0.94, 0.86];
const _CONCRETE = [0.96, 0.95, 0.99];
const _LAMP = [1.0, 0.95, 0.8];
const _LAMP_SOFT = [0.42, 0.36, 0.26];

// Shared scratch for the build pass (single-threaded, never re-entered).
const _FR = {
  i: 0, t: 0, s: 0, x: 0, y: 0, z: 0,
  tx: 0, tz: 0, rx: 1, rz: 0, bank: 0, grade: 0, curv: 0,
};
const _FR2 = Object.assign({}, _FR);
/** Scratch for network.nearest() queries during pier placement. */
const _NEAR = {};
const _COL3 = [1, 1, 1];
const _VERGE_HI = [0.28, 0.62, 1.0];
const _VERGE_LO = [0.5, 1.0];

/** [lateral offset toward the road, height above verge, brightness]. */
const _WBEAM = [
  [0.00, 0.36, 0.86],
  [-0.03, 0.44, 0.92],
  [-0.13, 0.52, 0.78],
  [-0.02, 0.63, 1.22],
  [-0.13, 0.74, 0.80],
  [-0.03, 0.82, 0.98],
  [-0.20, 0.88, 1.16],
];
