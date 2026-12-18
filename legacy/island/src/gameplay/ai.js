/**
 * AI OPPONENTS — drivers that race the same car you do.
 *
 * There is no cheating in here. An `AIDriver` owns nothing but an `InputState`
 * and writes it into `vehicle.setInput()` exactly as the input manager does for
 * the player. Every metre an opponent gains it gained through the tyres.
 *
 * The shape of the thing:
 *
 *   RoutePlan   an arc-length resampling of a race route (or of a free-roam
 *               wander) along the *racing line*, carrying signed curvature and
 *               a grip-and-banking derived speed limit per sample. Built once,
 *               shared by every driver on that route. This is the "track
 *               knowledge" that makes the AI look like it has done a hundred
 *               laps: it knows the radius of a corner it cannot see yet.
 *
 *   AIDriver    localises itself on the plan, scans forward over the plan's
 *               speed limit using its *measured* braking deceleration to find
 *               the binding constraint, and steers with pure pursuit plus a
 *               yaw-rate damping term. Everything else — avoidance, overtaking,
 *               defending, drifting, boosting, recovery — is a lateral
 *               offset, a speed cap or a flag layered on top of that core.
 *
 *   AIDirector  watches the whole field and nudges pace by at most ±8%, biased
 *               heavily toward corner-exit aggression and boost timing rather
 *               than top speed, and frozen while a car is in the player's view
 *               so the rubber band is felt and never seen.
 *
 * Determinism: every random decision comes from a seeded stream keyed on the
 * driver index, never Math.random. Allocation: the constructors allocate, the
 * update path does not — all scratch is module scope, all plan data is typed
 * arrays, and a free-roam plan is deliberately closed into a loop so it never
 * needs rebuilding mid-drive.
 */

import * as THREE from 'three';
import { clamp, clamp01, lerp, damp, smoothstep, makeRng } from '../core/rng.js';
import { SURFACE_PROPS, SURFACE } from '../art/palette.js';
import { bus, EV } from '../core/events.js';
import { makeHit } from '../world/world.js';

const G = 9.81;

/** Arc-length resolution of a route plan. 4 m resolves every apex we author. */
const PLAN_SPACING = 4;

/** Peak arcade tyre friction on clean asphalt, matching the vehicle tuning. */
const BASE_MU = 1.45;

/** Nothing on this island is meant to be taken faster than this. */
const V_CEILING = 92;

const UP = new THREE.Vector3(0, 1, 0);

// --- module scratch: the update path must never allocate ---------------------
const _p0 = new THREE.Vector3();
const _p2 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _rgt = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _org = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _tmpA = new THREE.Vector3();
const _tmpB = new THREE.Vector3();
const _near = {
  edgeId: '', t: 0, lateral: 0, distance: Infinity, onRoad: false,
  point: new THREE.Vector3(), tangent: new THREE.Vector3(0, 0, 1),
  normal: new THREE.Vector3(0, 1, 0), width: 12, banking: 0, surface: 0,
};
const _frame = {
  point: new THREE.Vector3(), tangent: new THREE.Vector3(0, 0, 1),
  normal: new THREE.Vector3(0, 1, 0), right: new THREE.Vector3(1, 0, 0),
  width: 12, banking: 0, curvature: 0, grade: 0, edgeId: '', t: 0,
};

/**
 * Behavioural DNA. These are deliberately coarse — the visible difference
 * between two opponents has to survive being watched from 40 m away at
 * 250 km/h, so the knobs are big.
 */
export const PERSONALITIES = {
  clean: {
    corner: 1.00, aggression: 0.22, gapMin: 7.0, driftLove: 0.05,
    shortcut: 0.05, defend: 0.10, boostGreed: 0.55, precision: 1.00,
    overtakeUrge: 0.55, contactOk: 0.05,
  },
  aggressive: {
    corner: 1.05, aggression: 0.95, gapMin: 3.4, driftLove: 0.30,
    shortcut: 0.35, defend: 0.55, boostGreed: 0.92, precision: 0.86,
    overtakeUrge: 1.00, contactOk: 0.75,
  },
  drifter: {
    corner: 1.01, aggression: 0.50, gapMin: 5.4, driftLove: 1.00,
    shortcut: 0.20, defend: 0.28, boostGreed: 0.78, precision: 0.82,
    overtakeUrge: 0.72, contactOk: 0.30,
  },
  shortcutter: {
    corner: 0.99, aggression: 0.45, gapMin: 5.8, driftLove: 0.18,
    shortcut: 1.00, defend: 0.18, boostGreed: 0.82, precision: 0.92,
    overtakeUrge: 0.70, contactOk: 0.20,
  },
  blocker: {
    corner: 0.98, aggression: 0.60, gapMin: 5.0, driftLove: 0.10,
    shortcut: 0.05, defend: 1.00, boostGreed: 0.60, precision: 0.95,
    overtakeUrge: 0.40, contactOk: 0.45,
  },
};

export const PERSONALITY_LIST = Object.keys(PERSONALITIES);

/** Live drivers, so an AIDirector can find the ones racing its vehicles. */
const REGISTRY = new Set();

/** network -> (planKey -> RoutePlan). Plans are heavy; drivers share them. */
const PLAN_CACHE = new WeakMap();

function neutralInput() {
  return {
    throttle: 0, brake: 0, steer: 0, handbrake: 0, boost: 0,
    lookBack: false, reset: false, horn: false, camToggle: false, pause: false,
    ui: { up: false, down: false, left: false, right: false, confirm: false, back: false },
    device: 'keyboard', gamepadIndex: null,
  };
}

/** Signed angle from a to b about +Y, positive when b lies to a's right. */
function signedAngleRight(ax, az, bx, bz) {
  // right = forward x up = (-z, 0, x), so the right-handed cross product's
  // Y component is negated to get "how far to the right".
  const cross = az * bx - ax * bz;
  const dot = ax * bx + az * bz;
  return Math.atan2(cross, dot);
}

// ---------------------------------------------------------------------------
// RoutePlan
// ---------------------------------------------------------------------------

/**
 * An arc-length table along a chain of road edges, following the network's
 * racing line, carrying everything a driver needs to plan: position, tangent,
 * signed curvature, road width, surface, and the cornering speed limit that
 * curvature and banking imply.
 */
export class RoutePlan {
  /**
   * @param {object} network  RoadNetwork
   * @param {Array<{edgeId:string, reversed:boolean}>} edges
   * @param {object} [opts] {loop, spacing, name}
   */
  constructor(network, edges, opts = {}) {
    const spacing = opts.spacing || PLAN_SPACING;
    this.name = opts.name || '';
    this.spacing = spacing;
    this.loop = !!opts.loop;
    this.network = network;
    this.edges = edges.slice();

    // --- gather raw samples (construction-time allocation is fine) ----------
    const cx = [], cy = [], cz = [], rx = [], rz = [];
    const wid = [], bnk = [], srf = [], off = [], eix = [], grd = [];

    for (let ei = 0; ei < edges.length; ei++) {
      const seg = edges[ei];
      const eObj = network.edge ? network.edge(seg.edgeId) : null;
      const len = network.edgeLength(seg.edgeId);
      if (!(len > 1)) continue;
      const dirSign = seg.reversed ? -1 : 1;
      const steps = Math.max(2, Math.round(len / spacing));
      const last = (!this.loop && ei === edges.length - 1) ? steps : steps - 1;
      for (let k = 0; k <= last; k++) {
        const local = k / steps;
        const t = seg.reversed ? 1 - local : local;
        network.sample(seg.edgeId, t, _frame);
        const hx = _frame.tangent.x * dirSign;
        const hz = _frame.tangent.z * dirSign;
        const hl = Math.hypot(hx, hz) || 1;
        const tvx = hx / hl, tvz = hz / hl;
        // right = forward x up
        const rvx = -tvz, rvz = tvx;

        cx.push(_frame.point.x); cy.push(_frame.point.y); cz.push(_frame.point.z);
        rx.push(rvx); rz.push(rvz);
        wid.push(_frame.width);
        bnk.push(_frame.banking * dirSign);
        srf.push(eObj ? eObj.surface : SURFACE.ASPHALT);
        grd.push(_frame.grade * dirSign);
        eix.push(ei);

        // The racing offset lives in the edge's own frame; projecting it onto
        // the travel frame is the only way that survives a reversed edge.
        let o = 0;
        if (network.racingLine) {
          network.racingLine(seg.edgeId, t, _p0);
          o = (_p0.x - _frame.point.x) * rvx + (_p0.z - _frame.point.z) * rvz;
        }
        off.push(o);
      }
    }

    const n = cx.length;
    this.n = n;
    if (n < 4) {
      this._allocate(0);
      this.span = 0;
      return;
    }
    this.span = this.loop ? n * spacing : (n - 1) * spacing;
    this.length = this.span;

    // --- smooth the racing offset across junctions --------------------------
    // Each edge solves its own minimum-curvature line, so two edges meeting at
    // a through-node can arrive with different offsets. Three light Laplacian
    // passes clamped to the tarmac remove the kink without eating the apex.
    const tmp = new Float64Array(n);
    for (let pass = 0; pass < 4; pass++) {
      for (let i = 0; i < n; i++) {
        const a = this._idx(i - 1, n), b = this._idx(i + 1, n);
        tmp[i] = off[i] * 0.5 + off[a] * 0.25 + off[b] * 0.25;
      }
      for (let i = 0; i < n; i++) {
        const cap = Math.max(0, wid[i] * 0.5 - 1.8);
        off[i] = clamp(tmp[i], -cap, cap);
      }
    }

    this._allocate(n);
    for (let i = 0; i < n; i++) {
      const eObj = network.edge ? network.edge(this.edges[eix[i]].edgeId) : null;
      let crown = 0;
      if (eObj && network.crown) crown = network.crown(eObj, off[i]);
      this.px[i] = cx[i] + rx[i] * off[i];
      this.pz[i] = cz[i] + rz[i] * off[i];
      this.py[i] = cy[i] + off[i] * bnk[i] + crown;
      this.width[i] = wid[i];
      this.bank[i] = bnk[i];
      this.surf[i] = srf[i];
      this.grade[i] = grd[i];
      this.offset[i] = off[i];
      this.cx[i] = cx[i]; this.cz[i] = cz[i];
      this.edgeIdx[i] = eix[i];
    }

    this._bakeTangents();
    this._bakeCurvature();
    this._bakeSpeedLimit();
  }

  _allocate(n) {
    this.px = new Float32Array(n); this.py = new Float32Array(n); this.pz = new Float32Array(n);
    this.cx = new Float32Array(n); this.cz = new Float32Array(n);
    this.tx = new Float32Array(n); this.tz = new Float32Array(n);
    this.curv = new Float32Array(n);
    this.width = new Float32Array(n);
    this.bank = new Float32Array(n);
    this.grade = new Float32Array(n);
    this.offset = new Float32Array(n);
    this.vlim = new Float32Array(n);
    this.surf = new Uint8Array(n);
    this.edgeIdx = new Int32Array(n);
  }

  _idx(i, n) {
    const m = n === undefined ? this.n : n;
    if (this.loop) return ((i % m) + m) % m;
    return i < 0 ? 0 : i >= m ? m - 1 : i;
  }

  _bakeTangents() {
    const n = this.n;
    for (let i = 0; i < n; i++) {
      const a = this._idx(i - 1), b = this._idx(i + 1);
      let dx = this.px[b] - this.px[a];
      let dz = this.pz[b] - this.pz[a];
      const l = Math.hypot(dx, dz);
      if (l < 1e-6) { this.tx[i] = 1; this.tz[i] = 0; continue; }
      this.tx[i] = dx / l; this.tz[i] = dz / l;
    }
  }

  _bakeCurvature() {
    const n = this.n;
    const raw = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const a = this._idx(i - 1), b = this._idx(i + 1);
      const ax = this.px[i] - this.px[a], az = this.pz[i] - this.pz[a];
      const bx = this.px[b] - this.px[i], bz = this.pz[b] - this.pz[i];
      const la = Math.hypot(ax, az), lb = Math.hypot(bx, bz);
      const cxx = this.px[b] - this.px[a], czz = this.pz[b] - this.pz[a];
      const lc = Math.hypot(cxx, czz);
      if (la < 1e-4 || lb < 1e-4 || lc < 1e-4) { raw[i] = 0; continue; }
      // Signed Menger curvature; positive means the path bends toward the
      // travel frame's right vector.
      raw[i] = (2 * (ax * bz - az * bx)) / (la * lb * lc);
    }
    // Finite-difference curvature is noisy; a short blur keeps the apex but
    // stops a single sample dictating a braking point.
    const tmp = new Float32Array(n);
    for (let pass = 0; pass < 2; pass++) {
      for (let i = 0; i < n; i++) {
        const a = this._idx(i - 1), b = this._idx(i + 1);
        tmp[i] = raw[i] * 0.5 + raw[a] * 0.25 + raw[b] * 0.25;
      }
      raw.set(tmp);
    }
    this.curv.set(raw);
  }

  _bakeSpeedLimit() {
    const n = this.n;
    for (let i = 0; i < n; i++) {
      const k = Math.abs(this.curv[i]);
      const props = SURFACE_PROPS[this.surf[i]] || SURFACE_PROPS[SURFACE.ASPHALT];
      const mu = BASE_MU * (props.grip || 1);
      // Banking only helps when the surface leans into the corner; the sign
      // convention differs per authoring tool, so take the helpful part only.
      const help = clamp(-this.bank[i] * Math.sign(this.curv[i] || 1), 0, 0.22);
      const aLat = G * (mu + help);
      let v = k > 1e-5 ? Math.sqrt(aLat / k) : V_CEILING;
      // You cannot use 90 m/s of road that is six metres wide, whatever the
      // radius says: the line has no margin left for a mistake.
      v = Math.min(v, 26 + this.width[i] * 3.0, V_CEILING);
      this.vlim[i] = v;
    }
    // Min-filter: a corner's limit must apply slightly before and after its
    // apex, or the AI clips a single fast sample and arrives too hot.
    const tmp = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      let m = this.vlim[i];
      for (let d = -2; d <= 2; d++) {
        const j = this._idx(i + d);
        if (this.vlim[j] < m) m = this.vlim[j];
      }
      tmp[i] = m;
    }
    this.vlim.set(tmp);
  }

  /** Wrap (loop) or clamp (sprint) an arc-length coordinate. */
  wrapS(s) {
    if (!this.loop) return clamp(s, 0, this.span);
    const sp = this.span;
    if (sp <= 0) return 0;
    let v = s % sp;
    if (v < 0) v += sp;
    return v;
  }

  /** Fractional sample index for an arc length. */
  _at(s) {
    return this.wrapS(s) / this.spacing;
  }

  pointAt(s, out) {
    const f = this._at(s);
    const i = this._idx(Math.floor(f)), j = this._idx(Math.floor(f) + 1);
    const t = f - Math.floor(f);
    return out.set(
      lerp(this.px[i], this.px[j], t),
      lerp(this.py[i], this.py[j], t),
      lerp(this.pz[i], this.pz[j], t));
  }

  centreAt(s, out) {
    const f = this._at(s);
    const i = this._idx(Math.floor(f)), j = this._idx(Math.floor(f) + 1);
    const t = f - Math.floor(f);
    return out.set(lerp(this.cx[i], this.cx[j], t), 0, lerp(this.cz[i], this.cz[j], t));
  }

  tangentAt(s, out) {
    const f = this._at(s);
    const i = this._idx(Math.floor(f)), j = this._idx(Math.floor(f) + 1);
    const t = f - Math.floor(f);
    const x = lerp(this.tx[i], this.tx[j], t);
    const z = lerp(this.tz[i], this.tz[j], t);
    const l = Math.hypot(x, z) || 1;
    return out.set(x / l, 0, z / l);
  }

  rightAt(s, out) {
    this.tangentAt(s, out);
    const x = out.x, z = out.z;
    return out.set(-z, 0, x);
  }

  curvAt(s) {
    const f = this._at(s);
    const i = this._idx(Math.floor(f)), j = this._idx(Math.floor(f) + 1);
    return lerp(this.curv[i], this.curv[j], f - Math.floor(f));
  }

  vlimAt(s) {
    const f = this._at(s);
    const i = this._idx(Math.floor(f)), j = this._idx(Math.floor(f) + 1);
    return lerp(this.vlim[i], this.vlim[j], f - Math.floor(f));
  }

  widthAt(s) {
    const f = this._at(s);
    return this.width[this._idx(Math.floor(f))];
  }

  offsetAt(s) {
    const f = this._at(s);
    const i = this._idx(Math.floor(f)), j = this._idx(Math.floor(f) + 1);
    return lerp(this.offset[i], this.offset[j], f - Math.floor(f));
  }

  gradeAt(s) {
    const f = this._at(s);
    return this.grade[this._idx(Math.floor(f))];
  }

  surfaceAt(s) {
    return this.surf[this._idx(Math.floor(this._at(s)))];
  }

  /**
   * Nearest arc length to a world point, searched only in a window around a
   * hint so a hairpin that doubles back cannot teleport a driver forward.
   * Pass `window <= 0` for a global search.
   */
  nearestS(x, z, hintS, window) {
    const n = this.n;
    if (n < 2) return 0;
    let i0 = 0, i1 = n - 1;
    if (window > 0) {
      const c = Math.round(this._at(hintS));
      const w = Math.max(2, Math.ceil(window / this.spacing));
      i0 = c - w; i1 = c + w;
      if (!this.loop) { i0 = Math.max(0, i0); i1 = Math.min(n - 1, i1); }
    }
    let bestD = Infinity, bestI = 0, bestT = 0;
    for (let ii = i0; ii <= i1; ii++) {
      const i = this._idx(ii), j = this._idx(ii + 1);
      if (!this.loop && ii >= n - 1) break;
      const ax = this.px[i], az = this.pz[i];
      const ex = this.px[j] - ax, ez = this.pz[j] - az;
      const l2 = ex * ex + ez * ez;
      let t = l2 > 1e-9 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0;
      if (t < 0) t = 0; else if (t > 1) t = 1;
      const dx = x - (ax + ex * t), dz = z - (az + ez * t);
      const d = dx * dx + dz * dz;
      if (d < bestD) { bestD = d; bestI = ii; bestT = t; }
    }
    this.lastNearestDist = Math.sqrt(bestD);
    return (bestI + bestT) * this.spacing;
  }

  dispose() {
    this.px = this.py = this.pz = null;
    this.cx = this.cz = null;
    this.tx = this.tz = null;
    this.curv = this.vlim = this.width = this.bank = this.grade = this.offset = null;
    this.surf = this.edgeIdx = null;
    this.n = 0;
  }
}

// ---------------------------------------------------------------------------
// Plan construction helpers
// ---------------------------------------------------------------------------

function planKeyFor(routeName, shortcuts) {
  return routeName + (shortcuts ? '|sc' : '');
}

function cachedPlan(network, key, build) {
  let byKey = PLAN_CACHE.get(network);
  if (!byKey) { byKey = new Map(); PLAN_CACHE.set(network, byKey); }
  let plan = byKey.get(key);
  if (!plan) {
    plan = build();
    if (plan) byKey.set(key, plan);
  }
  return plan;
}

/** The node a route step arrives at. */
function stepTo(network, step) {
  const e = network.edge(step.edgeId);
  if (!e) return null;
  return step.reversed ? e.a.id : e.b.id;
}
function stepFrom(network, step) {
  const e = network.edge(step.edgeId);
  if (!e) return null;
  return step.reversed ? e.b.id : e.a.id;
}

/**
 * Substitute stretches of a route with genuinely shorter alley/dirt paths.
 * This is what makes the `shortcutter` visibly take the market arcade and the
 * dry riverbed while everyone else stays on the highway.
 */
function applyShortcuts(network, steps, rng) {
  if (!network || steps.length < 3) return steps;
  const nodeAt = [stepFrom(network, steps[0])];
  for (const s of steps) nodeAt.push(stepTo(network, s));
  const out = [];
  let i = 0;
  let taken = 0;
  while (i < steps.length) {
    let replaced = false;
    // Try to jump 2..4 route steps at once through the back streets.
    for (let span = Math.min(4, steps.length - i); span >= 2 && !replaced; span--) {
      const from = nodeAt[i], to = nodeAt[i + span];
      if (!from || !to || from === to) continue;
      let baseLen = 0;
      for (let k = 0; k < span; k++) baseLen += network.edgeLength(steps[i + k].edgeId);
      const alt = shortcutPath(network, from, to, baseLen * 0.92);
      if (!alt) continue;
      // Only worth it if it is meaningfully shorter and actually a back route.
      let hasSide = false, minWidth = 99, altLen = 0;
      for (const st of alt) {
        const e = network.edge(st.edgeId);
        if (!e) { altLen = Infinity; break; }
        altLen += e.length;
        minWidth = Math.min(minWidth, e.width);
        if (e.kind === 'alley' || e.kind === 'dirt' || e.kind === 'rooftop' ||
            e.kind === 'boardwalk') hasSide = true;
      }
      if (!hasSide || minWidth < 5.5 || altLen > baseLen * 0.92) continue;
      if (!rng.chance(0.85)) continue;
      out.push(...alt);
      i += span;
      taken++;
      replaced = true;
    }
    if (!replaced) { out.push(steps[i]); i++; }
  }
  return taken > 0 ? out : steps;
}

/** Dijkstra with a length ceiling, biased to favour narrow back routes. */
function shortcutPath(network, fromId, toId, ceiling) {
  const dist = new Map([[fromId, 0]]);
  const prev = new Map();
  const seen = new Set();
  const queue = [fromId];
  while (queue.length) {
    let bi = 0;
    for (let i = 1; i < queue.length; i++) {
      if ((dist.get(queue[i]) ?? Infinity) < (dist.get(queue[bi]) ?? Infinity)) bi = i;
    }
    const id = queue.splice(bi, 1)[0];
    if (seen.has(id)) continue;
    seen.add(id);
    if (id === toId) break;
    const d0 = dist.get(id) || 0;
    if (d0 > ceiling) continue;
    const node = network.node(id);
    if (!node) continue;
    for (const l of node.edges) {
      const other = l.atStart ? l.edge.b.id : l.edge.a.id;
      if (seen.has(other)) continue;
      const nd = d0 + l.edge.length;
      if (nd > ceiling) continue;
      if (nd < (dist.get(other) ?? Infinity)) {
        dist.set(other, nd);
        prev.set(other, { from: id, link: l });
        queue.push(other);
      }
    }
  }
  if (!prev.has(toId)) return null;
  const out = [];
  let cur = toId;
  let guard = 0;
  while (cur !== fromId && guard++ < 64) {
    const st = prev.get(cur);
    if (!st) return null;
    out.unshift({ edgeId: st.link.edge.id, reversed: !st.link.atStart });
    cur = st.from;
  }
  return out.length ? out : null;
}

/**
 * A free-roam loop: walk the graph taking the straightest exit at each node
 * until we come back to a node we have already visited, then keep only the
 * cycle. Closing the loop means a wandering AI never has to rebuild its plan.
 */
function buildWanderLoop(network, startX, startZ, rng) {
  if (!network || !network.nearest) return null;
  network.nearest(startX, startZ, _near);
  const first = network.edge(_near.edgeId);
  if (!first) return null;

  const steps = [{ edgeId: first.id, reversed: false }];
  const visited = new Map([[first.a.id, 0]]);
  let node = first.b.id;
  let heading = null;

  for (let hop = 0; hop < 90; hop++) {
    if (visited.has(node)) {
      const cut = visited.get(node);
      const cycle = steps.slice(cut);
      if (cycle.length >= 3) return cycle;
      return steps;
    }
    visited.set(node, steps.length);
    const nd = network.node(node);
    if (!nd || !nd.edges.length) break;

    const prev = steps[steps.length - 1];
    const pe = network.edge(prev.edgeId);
    // Heading we arrive on, used to prefer going straight through a junction.
    const arrEnd = prev.reversed ? 0 : pe.n - 1;
    const arrPrev = prev.reversed ? 1 : pe.n - 2;
    heading = Math.atan2(pe.px[arrEnd] - pe.px[arrPrev], pe.pz[arrEnd] - pe.pz[arrPrev]);

    let best = null, bestScore = -Infinity;
    for (const l of nd.edges) {
      if (l.edge.id === prev.edgeId) continue;
      const e = l.edge;
      const i0 = l.atStart ? 0 : e.n - 1;
      const i1 = l.atStart ? 1 : e.n - 2;
      const h = Math.atan2(e.px[i1] - e.px[i0], e.pz[i1] - e.pz[i0]);
      let d = h - heading;
      while (d > Math.PI) d -= Math.PI * 2;
      while (d < -Math.PI) d += Math.PI * 2;
      // Straightest exit wins, wide roads win ties, plus a deterministic jitter
      // so two AI seeded differently wander differently.
      const score = -Math.abs(d) * 2.2 + e.width * 0.05 + rng.range(-0.35, 0.35);
      if (score > bestScore) { bestScore = score; best = l; }
    }
    if (!best) break;
    steps.push({ edgeId: best.edge.id, reversed: !best.atStart });
    node = best.atStart ? best.edge.b.id : best.edge.a.id;
  }
  return steps.length >= 2 ? steps : null;
}

// ---------------------------------------------------------------------------
// AIDriver
// ---------------------------------------------------------------------------

export class AIDriver {
  /**
   * @param {object} o
   * @param {object} o.vehicle      the Vehicle this driver controls
   * @param {object} o.network      RoadNetwork (may be null — driver idles)
   * @param {object} o.world        World, for probe rays and surfaces
   * @param {number} [o.skill]      0..1
   * @param {string} [o.personality]
   */
  constructor({ vehicle, network, world, skill = 0.75, personality = 'clean',
    seed, index, route = null } = {}) {
    this.v = vehicle;
    this.network = network || null;
    this.world = world || null;
    this.index = index !== undefined ? index : (vehicle && vehicle.index) || 0;
    this.skill = clamp01(skill);
    this.personalityName = PERSONALITIES[personality] ? personality : 'clean';
    this.pers = PERSONALITIES[this.personalityName];
    this.rng = makeRng(seed !== undefined ? seed : `ai-${this.index}-${this.personalityName}`);

    this.input = neutralInput();
    this.enabled = true;

    // --- car model, refined from measurement while driving ------------------
    const tuning = (vehicle && vehicle.tuning) || {};
    this.wheelbase = tuning.wheelbase || 2.6;
    this.steerLock = tuning.steerLock || 0.55;
    this.carHalfWidth = ((tuning.dims && tuning.dims[0]) || 1.9) * 0.5;
    this.carLength = (tuning.dims && tuning.dims[2]) || 4.3;
    /** Braking deceleration, m/s^2. Seeded with a prior, then measured. */
    this.brakeAccel = 13.0;
    this.driveAccel = 8.5;
    this._measSpeed = 0;

    // --- plan / localisation ------------------------------------------------
    this.plan = null;
    this.route = null;
    this.s = 0;
    this.lapsDone = 0;
    this._lastIdx = 0;
    this._lostTimer = 0;

    // --- control state -------------------------------------------------------
    this.steer = 0;
    this._steerLag = 0;
    this._yaw = 0;
    this._yawPrev = 0;
    this.yawRate = 0;
    this.targetSpeed = 30;
    this.speedCap = Infinity;   // OVERDRIVE HORIZON: civilians are capped; racers never are
    this._throttle = 0;
    this._brake = 0;
    this.lateralBias = 0;
    this._lateralGoal = 0;

    // --- tactical state ------------------------------------------------------
    this.avoidSteer = 0;
    this._avoidGoal = 0;
    this.blockedBy = null;
    this.overtakeSide = 0;
    this.overtakeTimer = 0;
    this.overtakeTarget = null;
    this.defendSide = 0;
    this.defendTimer = 0;
    this.defendCooldown = 0;
    this.shuntCooldown = 8;
    this.driftState = 'none';
    this.driftTimer = 0;
    this.driftCooldown = 0;

    // --- deliberate human error ----------------------------------------------
    this.errKind = '';
    this.errTimer = 0;
    this.errNext = this.rng.range(2, 9);
    this.wanderPhase = this.rng.range(0, Math.PI * 2);

    // --- recovery -------------------------------------------------------------
    this.recovery = 'none';
    this.recoveryTimer = 0;
    this.recoveryTotal = 0;
    this.stuckTimer = 0;
    this.offRoadTimer = 0;
    this.wrongWayTimer = 0;
    this.spinTimer = 0;
    this.recoveries = 0;
    this.resets = 0;

    // --- director-driven ------------------------------------------------------
    this.pace = 1;
    this.aggroScale = 1;
    this.laneBias = 0;
    this.catchUp = 0;
    this.gridHold = 0;

    // --- scheduling ------------------------------------------------------------
    // Heavy planning runs at ~20 Hz, staggered per driver so eight opponents
    // never do their thinking on the same frame.
    this._planAccum = (this.index * 0.0137) % 0.05;
    this._probeAccum = (this.index * 0.0091) % 0.05;
    this._hits = [makeHit(), makeHit(), makeHit(), makeHit(), makeHit()];
    this._probeDist = new Float32Array(5);
    this._probeAngle = new Float32Array([-0.44, -0.19, 0, 0.19, 0.44]);
    this._probeLen = 20;

    this.debug = {
      targetSpeed: 0, vlim: 0, mode: 'race', lateral: 0, curv: 0,
      overtaking: '', drifting: false, boost: 0, offRoad: false,
    };

    if (vehicle && vehicle.forward) {
      this._yaw = Math.atan2(vehicle.forward.x, vehicle.forward.z);
      this._yawPrev = this._yaw;
    }

    if (route) this.setRoute(route);
    else if (this.network) this._buildWanderPlan();

    REGISTRY.add(this);
  }

  get personality() { return this.personalityName; }

  /**
   * Distance covered along the route in metres, laps included. Monotonic while
   * the driver is going the right way, which is exactly what a race director
   * needs to sort a field.
   */
  get progress() {
    if (!this.plan) return 0;
    return this.lapsDone * this.plan.span + this.s;
  }

  /** 0..1 within the current lap. */
  get lapFraction() {
    if (!this.plan || !this.plan.span) return 0;
    return this.s / this.plan.span;
  }

  get lap() { return this.lapsDone; }

  /**
   * Point the driver at a route. Accepts a route name, a route object from
   * `network.buildRoute()`, or a raw `[{edgeId, reversed}]` chain.
   */
  setRoute(route) {
    if (!this.network) return;
    let steps = null, loop = false, name = '';
    if (typeof route === 'string') {
      const r = this.network.buildRoute(route);
      if (!r) return;
      steps = r.edges; loop = !!r.loop; name = route;
      this.route = r;
    } else if (route && Array.isArray(route.edges)) {
      steps = route.edges; loop = !!route.loop; name = route.name || 'route';
      this.route = route;
    } else if (Array.isArray(route)) {
      steps = route; loop = false; name = 'chain';
      this.route = { edges: steps, loop: false, name };
    }
    if (!steps || !steps.length) return;

    const useShortcuts = this.pers.shortcut > 0.5;
    const key = planKeyFor(name || 'anon', useShortcuts);
    const network = this.network;
    const rng = this.rng.fork('shortcut');
    this.plan = cachedPlan(network, key, () => {
      const chain = useShortcuts ? applyShortcuts(network, steps, rng) : steps;
      return new RoutePlan(network, chain, { loop, name: key });
    });
    this._relocalise(true);
    this.lapsDone = 0;
  }

  /** Free-roam: wander the network forever on a closed loop. */
  _buildWanderPlan() {
    const p = this.v ? this.v.position : null;
    const rng = this.rng.fork('wander');
    const steps = buildWanderLoop(this.network, p ? p.x : 0, p ? p.z : 0, rng);
    if (!steps) return;
    this.plan = new RoutePlan(this.network, steps, {
      loop: true, name: `wander-${this.index}`,
    });
    this._ownPlan = true;
    this._relocalise(true);
  }

  /** The field this driver races against; the director supplies it. */
  setTraffic(list) { this.traffic = list; }

  // -------------------------------------------------------------------------
  // Update
  // -------------------------------------------------------------------------

  update(dt, state) {
    const v = this.v;
    if (!v || !this.enabled || dt <= 0) return;
    const inp = this.input;
    inp.reset = false;
    inp.horn = false;

    if (!this.plan || this.plan.n < 4) {
      inp.throttle = 0; inp.brake = 0; inp.steer = 0;
      inp.handbrake = 0; inp.boost = 0;
      if (v.setInput) v.setInput(inp);
      return;
    }
    if (v.wrecked) {
      inp.throttle = 0; inp.brake = 1; inp.steer = 0;
      inp.handbrake = 0; inp.boost = 0;
      if (v.setInput) v.setInput(inp);
      return;
    }

    this._readCar(dt);
    this._localise(dt);
    this._measure(dt);

    this._planAccum += dt;
    const planTick = this._planAccum >= 0.05;
    if (planTick) {
      this._planAccum = 0;
      this._scanSpeed();
      this._scanTraffic(state);
      this._chooseLine();
    }

    this._probeAccum += dt;
    if (this._probeAccum >= 0.05) {
      this._probeAccum = 0;
      this._probeWorld();
    }

    this._updateErrors(dt);
    this._updateRecovery(dt);

    if (this.recovery === 'none') this._driveRace(dt);
    else this._driveRecovery(dt);

    this._commit(dt);
    if (v.setInput) v.setInput(inp);
  }

  // --- telemetry ------------------------------------------------------------

  _readCar(dt) {
    const v = this.v;
    _fwd.copy(v.forward || _fwd.set(0, 0, 1));
    _fwd.y = 0;
    if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, 1);
    _fwd.normalize();
    // right = forward x up, so a positive steer input turns toward +right.
    _rgt.set(-_fwd.z, 0, _fwd.x);

    this._yawPrev = this._yaw;
    this._yaw = Math.atan2(_fwd.x, _fwd.z);
    let d = this._yaw - this._yawPrev;
    while (d > Math.PI) d -= Math.PI * 2;
    while (d < -Math.PI) d += Math.PI * 2;
    // Increasing yaw rotates forward toward the LEFT, so negate for "turn rate
    // to the right", which is the sign the steering command uses.
    this.yawRate = damp(this.yawRate, -d / Math.max(dt, 1e-4), 26, dt);

    this.speed = Math.max(0, v.speed || 0);
    this.airborne = v.onGround === false || (v.groundedWheels !== undefined && v.groundedWheels === 0);
  }

  /** Learn what the car can actually do, so braking points fit this car. */
  _measure(dt) {
    const v = this.v;
    const sp = this.speed;
    const dv = (sp - this._measSpeed) / Math.max(dt, 1e-4);
    this._measSpeed = sp;
    if (this.airborne || sp < 6) return;
    if (this._brake > 0.75 && dv < -2) {
      this.brakeAccel = clamp(damp(this.brakeAccel, -dv, 0.7, dt), 6, 26);
    } else if (this._throttle > 0.9 && this._brake < 0.05 && dv > 0.5 && sp < 55) {
      this.driveAccel = clamp(damp(this.driveAccel, dv, 0.5, dt), 3, 22);
    }
  }

  // --- localisation ----------------------------------------------------------

  _localise(dt) {
    const plan = this.plan;
    const p = this.v.position;
    const window = 18 + this.speed * Math.max(dt, 1 / 60) * 6 + 14;
    const prevS = this.s;
    let s = plan.nearestS(p.x, p.z, this.s, window);
    let dist = plan.lastNearestDist;

    // Lost the plan entirely (respawn, big shortcut, spun off a cliff): find it
    // again globally, but only occasionally — a global search is not cheap.
    if (dist > Math.max(26, plan.widthAt(s))) {
      this._lostTimer += dt;
      if (this._lostTimer > 0.35) {
        this._lostTimer = 0;
        const gs = plan.nearestS(p.x, p.z, 0, 0);
        if (plan.lastNearestDist < dist) { s = gs; dist = plan.lastNearestDist; }
      }
    } else {
      this._lostTimer = 0;
    }

    if (plan.loop) {
      const half = plan.span * 0.5;
      let d = s - prevS;
      if (d < -half) this.lapsDone++;
      else if (d > half) this.lapsDone = Math.max(0, this.lapsDone - 1);
    }
    this.s = s;
    this.planDist = dist;
    this.debug.lateral = dist;
  }

  _gripNow() {
    const surf = this.v.surface !== undefined && this.v.surface !== null
      ? this.v.surface : this.plan.surfaceAt(this.s);
    const props = (this.world && this.world.surfaceProps)
      ? this.world.surfaceProps(surf)
      : (SURFACE_PROPS[surf] || SURFACE_PROPS[SURFACE.ASPHALT]);
    return props && props.grip ? props.grip : 1;
  }

  get corneringMargin() {
    // Skill buys commitment; the director's pace nudge is deliberately tiny
    // here, because a visible top-speed change is the tell that ruins it.
    const base = 0.80 + 0.20 * this.skill;
    const paceSpeed = 1 + (this.pace - 1) * 0.9;     // OVERDRIVE HORIZON: was 0.35; pace now really bites
    const damageLoss = 1 - clamp01(this.v.damage || 0) * 0.06;
    return base * this.pers.corner * paceSpeed * damageLoss;
  }

  // --- speed planning ---------------------------------------------------------

  /**
   * Walk forward over the plan's cornering limit, asking at every step "if I
   * stay at speed X now, can I still be down to that corner's limit when I get
   * there?". The binding answer is the target speed. Step size grows with
   * distance so a 340 m braking zone costs about thirty iterations.
   */
  _scanSpeed() {
    const plan = this.plan;
    const margin = this.corneringMargin;
    const grip = this._gripNow();
    const late = this.errKind === 'lateBrake' ? 1.30 : 1;
    const gradeAhead = plan.gradeAt(this.s + 30);
    // Downhill steals brakes, uphill lends them.
    let aBrake = this.brakeAccel * grip * late * (0.9 + 0.25 * this.skill) + G * gradeAhead;
    aBrake = clamp(aBrake, 3.5, 30);
    this._aBrake = aBrake;

    const v = Math.max(this.speed, 6);
    let target = plan.vlimAt(this.s + 5) * margin;
    const maxScan = Math.min(plan.span * 0.85, (v * v) / (2 * aBrake) + 45);
    let d = 4;
    let guard = 0;
    while (d < maxScan && guard++ < 96) {
      const vl = plan.vlimAt(this.s + d) * margin;
      // Reaction/measurement slack: never plan to brake from exactly the limit.
      const usable = Math.max(0, d - (4 + (1 - this.skill) * 6));
      const allowed = Math.sqrt(vl * vl + 2 * aBrake * usable);
      if (allowed < target) target = allowed;
      d += Math.max(plan.spacing, d * 0.11);
    }

    this.vlimHere = plan.vlimAt(this.s + 5);
    this.rawTarget = Math.min(target, V_CEILING);
    this.debug.vlim = this.vlimHere;
  }

  // --- world probes ------------------------------------------------------------

  _probeWorld() {
    const world = this.world;
    for (let i = 0; i < 5; i++) this._probeDist[i] = Infinity;
    if (!world || !world.raycast || this.airborne) return;
    const len = clamp(11 + this.speed * 1.05, 14, 55);
    this._probeLen = len;
    _org.copy(this.v.position);
    _org.y += 0.75;
    _org.addScaledVector(_fwd, 1.9);

    for (let i = 0; i < 5; i++) {
      const a = this._probeAngle[i];
      // Rotate forward about +Y by -a so positive a points to the car's right.
      const ca = Math.cos(a), sa = Math.sin(a);
      _dir.set(_fwd.x * ca + _rgt.x * sa, 0, _fwd.z * ca + _rgt.z * sa).normalize();
      const hit = this._hits[i];
      hit.hit = false;
      if (world.raycast(_org, _dir, len, hit) && hit.hit) {
        // A gentle upslope is road, not a wall — only near-vertical surfaces
        // are obstacles, or the AI brakes for every hill on the island.
        if (Math.abs(hit.normal.y) < 0.55) this._probeDist[i] = hit.distance;
      }
    }
  }

  // --- traffic ------------------------------------------------------------------

  _scanTraffic(state) {
    const list = this.traffic || (state && state.vehicles) || null;
    this.carAhead = null;
    this.carAheadGap = Infinity;
    this.carAheadSpeed = 0;
    this.carBehind = null;
    this.carBehindGap = Infinity;
    this.sideCar = 0;
    this.sidePush = 0;
    if (!list) return;

    const p = this.v.position;
    let bestAhead = Infinity, bestBehind = Infinity;

    for (let i = 0; i < list.length; i++) {
      const o = list[i];
      if (!o || o === this.v || !o.position) continue;
      const dx = o.position.x - p.x, dz = o.position.z - p.z;
      const dy = Math.abs((o.position.y || 0) - (p.y || 0));
      if (dy > 9) continue;                       // a bridge overhead is not traffic
      const d2 = dx * dx + dz * dz;
      if (d2 > 110 * 110) continue;
      const fd = dx * _fwd.x + dz * _fwd.z;
      const ld = dx * _rgt.x + dz * _rgt.z;
      const oSpeed = o.speed || 0;

      if (fd > 1.5 && fd < 70 && Math.abs(ld) < 5.2 + this.carHalfWidth) {
        const gap = fd - this.carLength;
        if (gap < bestAhead) {
          bestAhead = gap;
          this.carAhead = o;
          this.carAheadGap = gap;
          // Their speed measured along MY direction: a car turning away is not
          // really in the way.
          const of = o.forward || _fwd;
          this.carAheadSpeed = oSpeed * clamp(of.x * _fwd.x + of.z * _fwd.z, -1, 1);
          this.carAheadLat = ld;
        }
      } else if (fd < -1 && fd > -34 && Math.abs(ld) < 6.5) {
        const gap = -fd - this.carLength;
        if (gap < bestBehind) {
          bestBehind = gap;
          this.carBehind = o;
          this.carBehindGap = gap;
          this.carBehindLat = ld;
          this.carBehindSpeed = oSpeed;
        }
      }
      // Wheel-to-wheel: hold your line and lean away a little. This is the
      // single rule that stops a pack ping-ponging off each other.
      if (Math.abs(fd) < this.carLength + 1.2 && Math.abs(ld) < 4.4 && Math.abs(ld) > 0.05) {
        const side = ld > 0 ? 1 : -1;
        const closeness = clamp01(1 - Math.abs(ld) / 4.4);
        this.sideCar = side;
        this.sidePush -= side * closeness * (1.4 - this.pers.contactOk * 0.7);
      }
    }
  }

  // --- line selection ---------------------------------------------------------------

  /**
   * Decide where, laterally, this driver wants to be relative to the racing
   * line: overtaking offset, defensive offset, grid lane, and the deliberate
   * imprecision that keeps a low-skill driver looking human.
   */
  _chooseLine() {
    const plan = this.plan;
    const halfRoad = plan.widthAt(this.s) * 0.5;
    const room = Math.max(0.5, halfRoad - 1.7);
    const myOff = plan.offsetAt(this.s);
    let goal = 0;

    // --- overtaking ---------------------------------------------------------
    if (this.overtakeTimer <= 0) this.overtakeSide = 0;
    const ahead = this.carAhead;
    if (ahead && this.carAheadGap < 44 && this.carAheadGap > -2) {
      const slower = this.carAheadSpeed < Math.min(this.rawTarget, this.speed) - 1.2;
      const urge = this.pers.overtakeUrge * this.aggroScale * (0.55 + 0.45 * this.skill);
      if (slower && this.overtakeSide === 0 && urge > 0.35) {
        // Pick the side with actual tarmac left once you account for where
        // they are sitting. Prefer the inside of the next corner if it is open.
        const theirOff = myOff + (this.carAheadLat || 0);
        const needed = this.carHalfWidth * 2 + 1.1;
        const roomLeft = (theirOff - needed) - (-room);
        const roomRight = room - (theirOff + needed);
        const curvAhead = plan.curvAt(this.s + Math.max(20, this.carAheadGap));
        const insideSide = curvAhead > 0.004 ? 1 : curvAhead < -0.004 ? -1 : 0;
        let side = 0;
        if (insideSide === 1 && roomRight > 1.2) side = 1;
        else if (insideSide === -1 && roomLeft > 1.2) side = -1;
        else if (roomRight > roomLeft && roomRight > 1.0) side = 1;
        else if (roomLeft > 1.0) side = -1;
        if (side !== 0) {
          this.overtakeSide = side;
          // Commit. Dithering between sides is what makes AI look broken.
          this.overtakeTimer = 2.6 + 1.4 * this.pers.overtakeUrge;
          this.overtakeTarget = ahead;
        }
      }
      if (this.overtakeSide !== 0) {
        const theirOff = myOff + (this.carAheadLat || 0);
        goal = clamp(theirOff + this.overtakeSide * (this.carHalfWidth * 2 + 1.0),
          -room, room) - myOff;
      }
      this.debug.overtaking = this.overtakeSide ? (this.overtakeSide > 0 ? 'right' : 'left') : 'held';
    } else {
      this.overtakeTarget = null;
      this.debug.overtaking = '';
    }

    // --- defending ------------------------------------------------------------
    const behind = this.carBehind;
    const curvNow = Math.abs(plan.curvAt(this.s + 20));
    if (behind && this.carBehindGap < 22 && this.pers.defend > 0.3 &&
        this.defendCooldown <= 0 && curvNow < 0.012 &&
        (this.carBehindSpeed || 0) > this.speed - 0.5) {
      // Move once, toward the side they are trying to use, and then stay put.
      const side = (this.carBehindLat || 0) >= 0 ? 1 : -1;
      this.defendSide = side;
      this.defendTimer = 2.2 * this.pers.defend;
      this.defendCooldown = 4.5;
    }
    if (this.defendTimer > 0 && this.overtakeSide === 0) {
      const d = clamp(this.defendSide * (1.5 + 1.6 * this.pers.defend), -room, room) - myOff;
      goal = clamp(goal + d, -room * 1.05, room * 1.05);
    }

    // --- grid fan-out and the director's lane hint ----------------------------
    if (this.laneBias !== 0) goal = clamp(goal + this.laneBias, -room, room);

    // --- deliberate imprecision -------------------------------------------------
    const sloppy = (1 - this.skill) * (2 - this.pers.precision);
    goal += Math.sin(this.s * 0.011 + this.wanderPhase) * sloppy * 0.55;
    if (this.errKind === 'wideApex') goal += this.errAmount;

    this._lateralGoal = clamp(goal, -room - 0.4, room + 0.4);
  }

  _updateErrors(dt) {
    if (this.errTimer > 0) {
      this.errTimer -= dt;
      if (this.errTimer <= 0) this.errKind = '';
      return;
    }
    this.errNext -= dt;
    if (this.errNext > 0) return;
    this.errNext = lerp(3.0, 15.0, this.skill) * this.rng.range(0.6, 1.6);
    // A perfect driver still gets one wrong now and then; a poor one often.
    const rate = 0.14 + (1 - this.skill) * 0.7;
    if (!this.rng.chance(rate)) return;
    const roll = this.rng.next();
    if (roll < 0.45) {
      this.errKind = 'lateBrake';
      this.errTimer = this.rng.range(0.5, 1.2);
    } else if (roll < 0.85) {
      this.errKind = 'wideApex';
      this.errTimer = this.rng.range(1.0, 2.2);
      this.errAmount = this.rng.sign() * (0.7 + (1 - this.skill) * 2.0);
    } else {
      this.errKind = 'lift';
      this.errTimer = this.rng.range(0.25, 0.7);
    }
  }

  // --- recovery -----------------------------------------------------------------

  _updateRecovery(dt) {
    const v = this.v;
    const plan = this.plan;
    plan.tangentAt(this.s + 2, _tan);
    const along = _fwd.x * _tan.x + _fwd.z * _tan.z;
    this.alongTrack = along;

    // Off the tarmac? Ask the network, not the plan, so a shortcut still counts
    // as being on a road.
    let onRoad = true;
    if (this.network && this.network.nearest) {
      this.network.nearest(v.position.x, v.position.z, _near);
      onRoad = Math.abs(_near.lateral) <= _near.width * 0.5 + 1.6;
    }
    this.onRoad = onRoad;
    this.debug.offRoad = !onRoad;

    if (this.airborne) {
      this.offRoadTimer = Math.max(0, this.offRoadTimer - dt);
      this.stuckTimer = 0;
    } else {
      if (!onRoad) this.offRoadTimer += dt; else this.offRoadTimer = 0;
      const wants = this._throttle > 0.35 || this.recovery !== 'none';
      if (wants && this.speed < 1.3) this.stuckTimer += dt; else this.stuckTimer = 0;
    }
    if (along < -0.15 && this.speed > 1.5) this.wrongWayTimer += dt;
    else this.wrongWayTimer = 0;

    // Spun: still moving quickly, but not in the direction the nose points.
    let spun = false;
    if (this.speed > 5 && v.velocity) {
      const vl = Math.hypot(v.velocity.x, v.velocity.z) || 1e-4;
      const dotv = (v.velocity.x * _fwd.x + v.velocity.z * _fwd.z) / vl;
      spun = dotv < -0.25;
    }
    if (spun) this.spinTimer += dt; else this.spinTimer = 0;

    if (this.recovery === 'none') {
      if (this.stuckTimer > 1.1) this._enterRecovery('reverse');
      else if (this.offRoadTimer > 1.15) this._enterRecovery('rejoin');
      else if (this.wrongWayTimer > 0.7) this._enterRecovery('rejoin');
      else if (this.spinTimer > 0.35) this._enterRecovery('rejoin');
      return;
    }

    this.recoveryTimer += dt;
    this.recoveryTotal += dt;

    if (this.recovery === 'reverse') {
      if (this.recoveryTimer > 1.5 || this.speed > 5) {
        this.recovery = 'rejoin';
        this.recoveryTimer = 0;
      }
      return;
    }

    // Done when we are back on the road, pointing the right way, and rolling.
    if (onRoad && along > 0.55 && this.speed > 5 && this.planDist < 14) {
      this._rejoinHold = (this._rejoinHold || 0) + dt;
      if (this._rejoinHold > 0.35) {
        this.recovery = 'none';
        this._rejoinHold = 0;
        this.recoveryTimer = 0;
        this.debug.mode = 'race';
      }
    } else {
      this._rejoinHold = 0;
    }

    // Stuck against something the reverse could not clear. The vehicle has its
    // own anti-stuck, but asking for a reset is the honest last resort.
    if (this.stuckTimer > 2.6 && this.recoveryTimer > 3.5) {
      this.input.reset = true;
      this.resets++;
      this.stuckTimer = 0;
      this.recoveryTimer = 0;
    }
  }

  _enterRecovery(kind) {
    this.recovery = kind;
    this.recoveryTimer = 0;
    this.recoveries++;
    this.debug.mode = kind;
    this.driftState = 'none';
    this.overtakeSide = 0;
    this.overtakeTimer = 0;
  }

  _driveRecovery(dt) {
    const inp = this.input;
    const plan = this.plan;
    const v = this.v;

    // Aim at the road, not the racing line: the shortest way back to racing.
    let tx = 0, tz = 0;
    if (this.network && this.network.nearest) {
      this.network.nearest(v.position.x, v.position.z, _near);
      _aim.copy(_near.point);
      // Aim a little up the road so we rejoin at an angle, not perpendicular.
      plan.tangentAt(this.s + 12, _tan);
      _aim.addScaledVector(_tan, clamp(8 + this.speed * 0.6, 8, 26));
    } else {
      plan.pointAt(this.s + 18, _aim);
    }
    tx = _aim.x - v.position.x;
    tz = _aim.z - v.position.z;
    const fd = tx * _fwd.x + tz * _fwd.z;
    const ld = tx * _rgt.x + tz * _rgt.z;
    const wantSteer = clamp(signedAngleRight(_fwd.x, _fwd.z, tx, tz) * 1.5, -1, 1);

    if (this.recovery === 'reverse') {
      // Back away from whatever we are wedged against, steering so that the
      // nose swings toward the road as we go.
      inp.throttle = 0;
      inp.brake = 1;
      inp.steer = -wantSteer;
      inp.handbrake = 0;
      inp.boost = 0;
      this._throttle = 0; this._brake = 1;
      this.steer = damp(this.steer, inp.steer, 10, dt);
      inp.steer = this.steer;
      return;
    }

    // Rejoin. If we are pointing backwards down the road at speed, scrub it off
    // first — turning at 40 m/s facing the wrong way just puts us in a wall.
    const facingBack = fd < 0;
    let throttle = 0.5, brake = 0;
    if (facingBack && this.speed > 9) { throttle = 0; brake = 1; }
    else if (this.spinTimer > 0 && this.speed > 14) { throttle = 0.15; brake = 0.5; }
    else throttle = clamp01(0.45 + 0.3 * (1 - clamp01(this.speed / 22)));

    // Nearly stopped and still pointing the wrong way: full lock, gentle power.
    if (this.speed < 3 && facingBack) { throttle = 0.55; brake = 0; }

    inp.throttle = throttle;
    inp.brake = brake;
    inp.boost = 0;
    inp.handbrake = 0;
    this._throttle = throttle; this._brake = brake;

    const rate = 7.5;
    this.steer = damp(this.steer, clamp(wantSteer, -1, 1), rate, dt);
    inp.steer = this.steer;
  }

  // --- racing --------------------------------------------------------------------

  _driveRace(dt) {
    const plan = this.plan;
    const inp = this.input;
    const v = this.v;
    this.debug.mode = 'race';

    // --- lateral offset, smoothed so the car never darts ---------------------
    const biasRate = 1.6 + 1.8 * this.skill;
    this.lateralBias = damp(this.lateralBias, this._lateralGoal, biasRate, dt);
    if (this.overtakeTimer > 0) this.overtakeTimer -= dt;
    if (this.defendTimer > 0) this.defendTimer -= dt;
    if (this.defendCooldown > 0) this.defendCooldown -= dt;
    if (this.shuntCooldown > 0) this.shuntCooldown -= dt;
    if (this.driftCooldown > 0) this.driftCooldown -= dt;

    // --- where to point ------------------------------------------------------
    const drifting = this.driftState !== 'none';
    const look = clamp(7.5 + this.speed * 0.62, 9, 62) *
      (0.88 + 0.24 * this.skill) * (drifting ? 0.8 : 1);
    this.lookAhead = look;

    plan.pointAt(this.s + look, _aim);
    plan.rightAt(this.s + look, _tmpA);
    _aim.addScaledVector(_tmpA, this.lateralBias + this.sidePush);

    const dx = _aim.x - v.position.x;
    const dz = _aim.z - v.position.z;
    const fd = Math.max(2.5, dx * _fwd.x + dz * _fwd.z);
    const ld = dx * _rgt.x + dz * _rgt.z;

    // Pure pursuit: the arc through the target has curvature 2*lateral/L^2.
    const L2 = Math.max(9, fd * fd + ld * ld);
    const kappa = (2 * ld) / L2;
    let steerCmd = Math.atan(kappa * this.wheelbase) / this.steerLock;

    // Heading term: close the angle to the track direction a little ahead.
    plan.tangentAt(this.s + look * 0.4, _tan);
    const headErr = signedAngleRight(_fwd.x, _fwd.z, _tan.x, _tan.z);
    steerCmd += headErr * (0.30 + 0.18 * this.skill) * clamp01(30 / Math.max(this.speed, 8));

    // The D of the PD: drive the actual yaw rate onto the yaw rate the pursuit
    // arc demands. This is what removes the sawtooth entirely.
    const yawWant = clamp(this.speed * kappa, -2.6, 2.6);
    steerCmd += (yawWant - this.yawRate) * (0.22 + 0.10 * this.skill);

    // Airborne: hold the wheel roughly straight so the landing is not a spin.
    if (this.airborne) steerCmd *= 0.35;

    // --- obstacle avoidance ----------------------------------------------------
    let push = 0, imminent = Infinity;
    for (let i = 0; i < 5; i++) {
      const d = this._probeDist[i];
      if (!isFinite(d)) continue;
      const w = (1 - clamp01(d / this._probeLen));
      const a = this._probeAngle[i];
      if (i === 2) imminent = Math.min(imminent, d);
      else {
        // Steer away from the side the wall is on; the closer, the harder.
        push -= Math.sign(a) * w * w * 1.5;
        if (Math.abs(a) < 0.25) imminent = Math.min(imminent, d + 4);
      }
    }
    this._avoidGoal = clamp(push, -0.55, 0.55);
    this.avoidSteer = damp(this.avoidSteer, this._avoidGoal, 7, dt);
    steerCmd += this.avoidSteer;

    // --- speed -------------------------------------------------------------------
    let target = this.rawTarget;

    // A wall we are about to reach outranks the corner model.
    if (isFinite(imminent)) {
      const safe = Math.sqrt(Math.max(0, 2 * this._aBrake * Math.max(0, imminent - 5)));
      if (safe < target) target = Math.max(6, safe);
    }

    // Traffic: never plan to drive through the car in front.
    const ahead = this.carAhead;
    if (ahead) {
      const gapMin = this.pers.gapMin * (this.gridHold > 0 ? 1.8 : 1) /
        Math.max(0.5, this.aggroScale);
      const gap = this.carAheadGap;
      const blocked = this.overtakeSide === 0 || Math.abs(this.lateralBias - this._lateralGoal) > 1.4;
      if (gap < gapMin + this.speed * 0.32 && blocked) {
        const follow = this.carAheadSpeed + clamp((gap - gapMin) * 1.6, -14, 6);
        if (follow < target) target = Math.max(4, follow);
      }
      // Aggression is a shorter gap and a refusal to lift — not a deliberate
      // ram. The one real shunt is rate-limited so it stays an event.
      if (this.pers.contactOk > 0.6 && gap < 5.5 && this.shuntCooldown <= 0 &&
          Math.abs(plan.curvAt(this.s + 20)) < 0.01 &&
          this.carAheadSpeed < this.speed - 2) {
        target = this.rawTarget;
        this.shuntCooldown = 22;
      }
    }

    if (target > this.speedCap) target = this.speedCap;
    this.targetSpeed = target;
    this.debug.targetSpeed = target;
    this.debug.curv = plan.curvAt(this.s + 10);

    const err = target - this.speed;
    let throttle, brake = 0;
    if (err > 1.0) {
      throttle = clamp01(err / 5.5);
    } else if (err < -1.4) {
      brake = clamp01(-err / 7.0);
      throttle = 0;
    } else {
      // Neutral throttle holds the speed against drag without adding load.
      throttle = 0.42;
    }

    // --- corner-exit throttle modulation ----------------------------------------
    // Feed the power in as the wheel comes back. Physically this is the traction
    // circle: lateral load spent in the corner is not available for drive.
    const latUse = clamp01(Math.abs(this.speed * this.speed * plan.curvAt(this.s + 4)) /
      (G * BASE_MU * this._gripNow()));
    const straightening = clamp01(1 - Math.abs(this.steer) / 0.55);
    const exitBoost = 0.55 + 0.45 * this.exitAggro();
    const traction = clamp01(1 - latUse * latUse * (1.25 - 0.45 * this.skill));
    if (err > 0) {
      throttle = Math.min(1, throttle * (traction * 0.55 + 0.45) *
        (0.7 + 0.3 * straightening) * exitBoost + straightening * 0.25 * exitBoost);
    }
    if (this.errKind === 'lift') throttle *= 0.55;
    if (this.airborne) { throttle = Math.min(throttle, 0.6); brake = 0; }

    // --- drifting ------------------------------------------------------------------
    let handbrake = 0;
    const curvSoon = plan.curvAt(this.s + 8 + this.speed * 0.35);
    const hairpin = Math.abs(curvSoon) > 1 / 24;
    if (this.driftState === 'none') {
      const wants = this.pers.driftLove > 0.5
        ? hairpin && this.speed > 15
        : hairpin && this.speed > 26 && this.speed > target * 1.35;
      if (wants && !this.airborne && this.driftCooldown <= 0 && this.recovery === 'none') {
        this.driftState = 'init';
        this.driftTimer = 0.16 + 0.14 * this.pers.driftLove;
      }
    }
    if (this.driftState === 'init') {
      handbrake = 1;
      throttle = Math.min(throttle, 0.45);
      brake = 0;
      steerCmd *= 1.25;
      this.driftTimer -= dt;
      if (this.driftTimer <= 0) { this.driftState = 'hold'; this.driftTimer = 2.0; }
    } else if (this.driftState === 'hold') {
      throttle = Math.max(throttle, 0.72 * this.pers.driftLove);
      brake = 0;
      this.driftTimer -= dt;
      if (!hairpin || this.driftTimer <= 0 || this.speed < 8 || this.airborne) {
        this.driftState = 'none';
        this.driftCooldown = 2.2;
      }
    }
    this.debug.drifting = this.driftState !== 'none';

    // --- boost ----------------------------------------------------------------------
    let boost = 0;
    const have = this.v.boostAmount !== undefined ? this.v.boostAmount : 1;
    const reserve = clamp01(0.06 + (1 - this.pers.boostGreed) * 0.3 - this.catchUp * 0.25);
    if (have > reserve && !this.airborne && this.recovery === 'none' && this.speed > 12) {
      const runway = Math.min(
        plan.vlimAt(this.s + 30), plan.vlimAt(this.s + 70),
        plan.vlimAt(this.s + 30 + this.speed * 1.4));
      const straight = runway > this.speed + 7;
      const exiting = straightening > 0.62 && latUse < 0.55 && err > 3;
      const chasing = ahead && this.carAheadGap < 70 && this.carAheadGap > 6 &&
        this.overtakeSide !== 0;
      const wantBoost = (straight && this.speed > 20) ||
        (exiting && this.pers.boostGreed + this.exitAggro() > 1.0) ||
        (chasing && this.pers.boostGreed > 0.5) ||
        (this.catchUp > 0.5 && straight);
      if (wantBoost && target > this.speed + 2) boost = 1;
    }
    this.debug.boost = boost;

    // --- commit -----------------------------------------------------------------------
    inp.throttle = clamp01(throttle);
    inp.brake = clamp01(brake);
    inp.handbrake = handbrake;
    inp.boost = boost;
    this._throttle = inp.throttle;
    this._brake = inp.brake;
    this._steerRaw = clamp(steerCmd, -1, 1);
  }

  /**
   * Turn the desired steering angle into hands on a wheel: a reaction lag that
   * scales with skill, then a slew limit that tightens with speed. Together
   * these guarantee the trace is smooth rather than a sawtooth.
   */
  _commit(dt) {
    if (this.recovery !== 'none') return;      // recovery drives the wheel itself
    const want = this._steerRaw || 0;
    const reaction = 9 + 16 * this.skill;
    this._steerLag = damp(this._steerLag, want, reaction, dt);
    const maxRate = (5.2 - clamp01(this.speed / 72) * 2.9) * (0.8 + 0.35 * this.skill);
    const delta = clamp(this._steerLag - this.steer, -maxRate * dt, maxRate * dt);
    this.steer += delta;
    this.input.steer = clamp(this.steer, -1, 1);
  }

  /** How hard this driver is currently attacking corner exits, 0..1. */
  exitAggro() {
    return clamp01(0.35 + (this.pace - 1) * 6 + this.pers.aggression * 0.3 +
      this.catchUp * 0.35);
  }

  /** Put the driver back on its plan after an external respawn or teleport. */
  _relocalise() {
    if (!this.plan || !this.v) return;
    this.s = this.plan.nearestS(this.v.position.x, this.v.position.z, 0, 0);
    this.steer = 0; this._steerLag = 0; this.lateralBias = 0;
    this.avoidSteer = 0;
    this.recovery = 'none';
    this.stuckTimer = this.offRoadTimer = this.wrongWayTimer = this.spinTimer = 0;
  }

  /** Public: call after teleporting the car so lap counting stays honest. */
  resync() { this._relocalise(); }

  dispose() {
    REGISTRY.delete(this);
    if (this._ownPlan && this.plan && this.plan.dispose) this.plan.dispose();
    this.plan = null;
    this.traffic = null;
    this.carAhead = this.carBehind = this.overtakeTarget = null;
  }
}

// ---------------------------------------------------------------------------
// AIDirector
// ---------------------------------------------------------------------------

/**
 * The race engineer for the whole field.
 *
 * Rubber-banding is capped at ±8% of pace, and only about a third of that is
 * allowed to reach cornering speed — the rest arrives as corner-exit
 * aggression and boost timing, which a player reads as "they got a good run"
 * rather than "the game cheated". Pace also freezes entirely while a car is on
 * screen, so nobody ever watches an opponent change gear ratios mid-straight.
 */
export class AIDirector {
  constructor({ vehicles, network, world, drivers = null, bus: eventBus = bus } = {}) {
    this.vehicles = vehicles || [];
    this.network = network || null;
    this.world = world || null;
    this._drivers = drivers || null;
    this.bus = eventBus;

    this.aggression = 0.55;
    this.raceTime = 0;
    this.gridTimer = 0;
    this.enabled = true;
    this._tick = 0;
    this._scratchPace = new Map();

    this._onStart = () => this.startGrid();
    this._onFinish = () => { this.gridTimer = 0; };
    if (this.bus) {
      this.bus.on(EV.RACE_START, this._onStart);
      this.bus.on(EV.RACE_FINISH, this._onFinish);
    }
  }

  /** Every AI driver controlling one of our vehicles. */
  get drivers() {
    if (this._drivers) return this._drivers;
    const out = [];
    for (const d of REGISTRY) {
      if (this.vehicles.indexOf(d.v) >= 0) out.push(d);
    }
    return out;
  }

  /** Fan the grid out for the first seconds so the start is not a demolition. */
  startGrid() {
    this.gridTimer = 8.5;
    this.raceTime = 0;
    const list = this.drivers;
    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      d.gridHold = 3.0;
      d.pace = 1;
      // Alternate lanes outward from the centreline: a two-by-two grid.
      d.laneBias = ((i % 2) ? 1 : -1) * (1.5 + 0.9 * Math.floor(i / 2));
      d.resync();
    }
  }

  update(dt, state) {
    if (!this.enabled || dt <= 0) return;
    this.raceTime += dt;
    const list = this.drivers;
    if (!list.length) return;

    for (let i = 0; i < list.length; i++) {
      const d = list[i];
      if (d.gridHold > 0) d.gridHold -= dt;
      if (this.gridTimer > 0) {
        // Slide the lane offsets back to the racing line as the pack strings out.
        d.laneBias *= Math.max(0, 1 - dt / 4.0);
      }
      if (!d.traffic) d.setTraffic(this.vehicles);
    }
    if (this.gridTimer > 0) this.gridTimer -= dt;

    // Heavy bookkeeping at 10 Hz; the pace ramp is slow by design anyway.
    this._tick += dt;
    if (this._tick < 0.1) return;
    const tdt = this._tick;
    this._tick = 0;

    // --- who is where ---------------------------------------------------------
    const player = this._findPlayer(state);
    let leader = -Infinity, hindmost = Infinity, sum = 0;
    for (const d of list) {
      const p = d.progress;
      if (p > leader) leader = p;
      if (p < hindmost) hindmost = p;
      sum += p;
    }
    const mean = sum / list.length;
    let reference = mean;
    if (player) {
      const pp = this._playerProgress(player, list);
      if (pp !== null) reference = pp;
    }

    // The field gets meaner as the race goes on and when it is bunched up.
    const spread = leader - hindmost;
    const bunched = clamp01(1 - spread / 400);
    this.aggression = clamp(0.62 + this.raceTime / 240 * 0.3 + bunched * 0.25, 0.55, 1.0);

    for (const d of list) {
      const gap = reference - d.progress;          // >0 means the AI is behind
      /* OVERDRIVE HORIZON: the elastic used to be ±8% and the player simply out-drove it
         after the first minute. Now it is asymmetric: a rival that falls behind gets up
         to +14% (out of sight, as before) and one that leads barely eases off (-3%), so
         the pack keeps coming for you for the whole race. */
      let want = gap > 0 ? 1 + clamp(gap / 300, 0, 1) * 0.14 : 1 + clamp(gap / 420, -1, 0) * 0.03;
      if (leader - d.progress > 220) want = Math.max(want, 1.10);
      want = clamp(want, 0.97, 1.14);

      const visible = player ? this._visibleTo(player, d.v) : false;
      // On screen: hold whatever pace it already had. The change must happen
      // out of sight, or the player sees the elastic.
      const rate = visible ? 0 : 0.45;
      d.pace = damp(d.pace, want, rate, tdt);
      d.catchUp = clamp01((d.pace - 1) / 0.14);
      d.aggroScale = clamp(this.aggression * (0.7 + d.catchUp * 0.6), 0.4, 1.5);
    }
  }

  _findPlayer(state) {
    if (state && state.players && state.players.length &&
        state.players[0] && state.players[0].vehicle) {
      return state.players[0].vehicle;
    }
    for (const v of this.vehicles) if (v && v.isPlayer) return v;
    return null;
  }

  /** Project the player onto an AI's plan so the gap is measured in race terms. */
  _playerProgress(player, list) {
    const ref = list[0];
    if (!ref || !ref.plan || ref.plan.n < 4) return null;
    const plan = ref.plan;
    if (this._playerS === undefined) {
      this._playerS = plan.nearestS(player.position.x, player.position.z, 0, 0);
      this._playerLaps = 0;
    }
    const prev = this._playerS;
    const s = plan.nearestS(player.position.x, player.position.z, prev, 160);
    if (plan.loop) {
      const half = plan.span * 0.5;
      const d = s - prev;
      if (d < -half) this._playerLaps++;
      else if (d > half) this._playerLaps = Math.max(0, this._playerLaps - 1);
    }
    this._playerS = s;
    return this._playerLaps * plan.span + s;
  }

  /** Roughly: is this car in the player's field of view and close enough to read? */
  _visibleTo(player, other) {
    if (!player || !other || !player.position || !other.position) return false;
    const dx = other.position.x - player.position.x;
    const dz = other.position.z - player.position.z;
    const d2 = dx * dx + dz * dz;
    if (d2 > 190 * 190) return false;
    const f = player.forward;
    if (!f) return true;
    const d = Math.sqrt(d2) || 1e-4;
    // A chase camera sees a wide cone ahead plus a little behind the car.
    return (dx * f.x + dz * f.z) / d > 0.30;
  }

  dispose() {
    if (this.bus) {
      this.bus.off(EV.RACE_START, this._onStart);
      this.bus.off(EV.RACE_FINISH, this._onFinish);
    }
    this._drivers = null;
    this.vehicles = [];
  }
}
