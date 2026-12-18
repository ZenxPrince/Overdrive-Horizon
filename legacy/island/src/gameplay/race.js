/**
 * THE RACE DIRECTOR — events, checkpoints, laps, positions, results, and the
 * free-roam discoverables that make the island worth driving around when no
 * event is running.
 *
 * The one idea everything here is built on: **a route is a 1-D arc-length
 * space.** Every car is projected onto the route polyline once per frame,
 * giving a signed arc length `s` and a signed lateral offset. From that single
 * number we get, exactly and cheaply:
 *
 *   - position ordering (compare `lap * length + s`; no "nearest checkpoint"
 *     guessing, which is wrong the moment two cars are between the same pair),
 *   - checkpoint capture (a gate is captured when the traversed *interval*
 *     [sPrev, s] contains the gate's s — so a car at 90 m/s cannot tunnel
 *     through a gate no matter how big the frame's dt is),
 *   - lap counting including reversing back over the line (the arc length runs
 *     backwards, the wrap is detected with the opposite sign, the lap counter
 *     goes down and comes back up),
 *   - a photo finish (the finish is a threshold on a continuous quantity, so
 *     the crossing time is recovered by linear interpolation *inside* the
 *     frame, which resolves finishes a frame-quantised timer would tie).
 *
 * Nothing in `update()` allocates. All scratch is at module scope, all payload
 * objects for the recurring events are pre-built and mutated in place.
 */

import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { COL, HEX } from '../art/palette.js';
import { bus as globalBus, EV } from '../core/events.js';
import { Settings } from '../core/settings.js';
import { clamp, clamp01, lerp } from '../core/rng.js';
import { createToonMaterial, attachOutline } from '../art/toon.js';

// ---------------------------------------------------------------------------
// Tuning constants
// ---------------------------------------------------------------------------

/** Metres between baked route-polyline samples. */
const TRACK_STEP = 3.0;
/** Metres between checkpoint gates (before the count is clamped). */
const CP_SPACING = 250;
const CP_MIN = 4;
const CP_MAX = 22;

/** Capture volume: road width plus this each side. Deliberately generous. */
const CAPTURE_MARGIN = 5.0;
/** How far above the road a car can be and still take the gate (big air). */
const CAPTURE_UP = 11.0;
/** And how far below — for gates on a crest the car dives away from. */
const CAPTURE_DOWN = 3.5;

const GATE_HEIGHT = 9.4;
const GRID_ROW_GAP = 8.0;
const GRID_LATERAL = 2.7;

/** Countdown: "3" at t=0, "2", "1", then GO. */
const COUNTDOWN_SECONDS = 3.0;

/** Seconds of the wrong way before the warning fires, and before it clears. */
const WRONGWAY_ON = 1.1;
const WRONGWAY_OFF = 0.55;

/** Grace after the winner crosses before everyone still out there is a DNF. */
const DEFAULT_FINISH_GRACE = 50;

const KMH = 3.6;

// ---------------------------------------------------------------------------
// Module-scope scratch. The update path must never allocate.
// ---------------------------------------------------------------------------

const _v3a = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _v3c = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _mat4 = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _scale = new THREE.Vector3(1, 1, 1);
const _col = new THREE.Color();

/** Reusable projection result. */
function makeProjection() {
  return { s: 0, lateral: 0, dy: 0, index: 0, dist: 0, tx: 0, tz: 0, width: 12, y: 0 };
}
const _proj = makeProjection();

/** Reusable RoadNetwork.sample() output (their query path fills ours). */
function makeFrame() {
  return {
    point: new THREE.Vector3(), tangent: new THREE.Vector3(0, 0, 1),
    normal: new THREE.Vector3(0, 1, 0), right: new THREE.Vector3(1, 0, 0),
    width: 12, banking: 0, curvature: 0, grade: 0, edgeId: '', t: 0,
  };
}
const _frame = makeFrame();

// Pre-built event payloads — emitted many times, never re-allocated.
const _pCheckpoint = { vehicle: null, index: 0, total: 0, time: 0, missed: false, lap: 0 };
const _pLap = { vehicle: null, lap: 0, laps: 0, time: 0, best: 0 };
const _pCountdown = { n: 0 };
const _pToast = { text: '', icon: '', color: '', ms: 1800 };
const _pScore = { vehicle: null, kind: '', amount: 0, combo: 0, point: null };

// ===========================================================================
// 1. THE EVENT CATALOGUE
// ===========================================================================

/**
 * Difficulty is 1-5. `class` is the car class the event is run in
 * (`'any'` lets the player bring whatever they like). `route` is a name from
 * `RoadNetwork.routes()`.
 *
 * Type-specific fields:
 *   eliminator     interval  seconds between eliminations
 *   takedownDuel   target    takedowns to win
 *   stuntRun       target    score to beat, duration seconds
 *   speedTrapChain traps     number of traps spaced along the route
 *   crashJunction  junction  road-graph node id, duration seconds, target score
 */
export const EVENTS = [
  {
    id: 'coast-reach', name: 'Cliffside Reach', type: 'sprint',
    route: 'coast-sprint', laps: 1, opponents: 7, class: 'street', difficulty: 2,
    description: 'Nine kilometres of clifftop highway from the harbour head to the quarry gate. Keep the sea on your left and your nerve in the fast left-handers.',
  },
  {
    id: 'lantern-crit', name: 'Lantern Row Criterium', type: 'circuit',
    route: 'town-loop', laps: 3, opponents: 5, class: 'kei', difficulty: 2,
    description: 'Three laps of the old town. Tight, bunting-strung and full of fruit carts — the walls are closer than they look.',
  },
  {
    id: 'emberpeak-ascent', name: 'Emberpeak Ascent', type: 'sprint',
    route: 'summit-climb', laps: 1, opponents: 5, class: 'rally', difficulty: 4,
    description: 'From the Sunset Mile to the crater rim by way of every switchback on the volcano. Brake early. The guardrail is a suggestion.',
  },
  {
    id: 'harvest-dash', name: 'Harvest Dash', type: 'sprint',
    route: 'valley-dash', laps: 1, opponents: 6, class: 'rally', difficulty: 2,
    description: 'Dirt, waterwheels and rice terraces all the way down the valley to the bay. Loose surface, generous run-off, no excuses.',
  },
  {
    id: 'quarry-scrap', name: 'Quarry Scrap', type: 'circuit',
    route: 'quarry-run', laps: 2, opponents: 5, class: 'truck', difficulty: 3,
    description: 'Two laps down the benches, round the crusher yard and back up the haul road. Big machines, bigger hairpins.',
  },
  {
    id: 'grand-tour', name: 'The Sunset Grand Tour', type: 'circuit',
    route: 'grand-tour', laps: 1, opponents: 7, class: 'any', difficulty: 5,
    description: 'One lap of the entire island on the coastal ring. The blue-riband event: eighteen kilometres, every surface, every view.',
  },
  {
    id: 'horseshoe-eliminator', name: 'Horseshoe Eliminator', type: 'eliminator',
    route: 'bay-blast', laps: 3, opponents: 7, class: 'street', difficulty: 4,
    interval: 20,
    description: 'Round the horseshoe bay and back through the fields. Every twenty seconds last place goes home. Do not be last place.',
  },
  {
    id: 'pinecrest-attack', name: 'Pinecrest Tunnel Time Attack', type: 'timeAttack',
    route: 'tunnel-dash', laps: 1, opponents: 0, class: 'super', difficulty: 3,
    description: 'You, the clock, and the long dark under the pine ridge. The tunnel is flat out if you believe it is.',
  },
  {
    id: 'harbour-grudge', name: 'Harbour Grudge', type: 'takedownDuel',
    route: 'harbour-run', laps: 3, opponents: 1, class: 'muscle', difficulty: 3,
    target: 3,
    description: 'One rival, one harbour, three takedowns. The stone quay wall does most of the work if you can get them to it.',
  },
  {
    id: 'coast-chain', name: 'Coast Road Speed Chain', type: 'speedTrapChain',
    route: 'coast-sprint', laps: 1, opponents: 0, class: 'super', difficulty: 3,
    traps: 6, target: 1900,
    description: 'Six traps strung along the coast highway. Only the speed on the line counts — corner entry is somebody else\'s problem.',
  },
  {
    id: 'oldtown-stunt', name: 'Old Town Stunt Run', type: 'stuntRun',
    route: 'town-loop', laps: 2, opponents: 0, class: 'kei', difficulty: 2,
    target: 40000, duration: 120,
    description: 'Two minutes to wreck the market and drift the plaza. Points for air, points for angle, points for anything that used to be a crate.',
  },
  {
    id: 'market-carnage', name: 'Market Junction Carnage', type: 'crashJunction',
    route: 'harbour-run', laps: 1, opponents: 0, class: 'truck', difficulty: 2,
    junction: 't_c', duration: 45, target: 30, radius: 85,
    description: 'Forty-five seconds in the middle of Lantern Row with the heaviest thing in the garage. Maximum damage. Minimum apology.',
  },
  {
    id: 'crater-attack', name: 'Crater Rim Time Attack', type: 'timeAttack',
    route: 'summit-climb', laps: 1, opponents: 0, class: 'rally', difficulty: 4,
    description: 'The climb again, alone. No traffic to blame, no rival to draft, just the switchbacks and the split time.',
  },
  {
    id: 'island-eliminator', name: 'Island Eliminator', type: 'eliminator',
    route: 'grand-tour', laps: 1, opponents: 7, class: 'any', difficulty: 5,
    interval: 26,
    description: 'The full ring road, and the field thins out every twenty-six seconds. Survive to the harbour and the island is yours.',
  },
  {
    id: 'paddy-stunt', name: 'Waterwheel Stunt Run', type: 'stuntRun',
    route: 'valley-dash', laps: 1, opponents: 0, class: 'rally', difficulty: 3,
    target: 32000, duration: 100,
    description: 'Slide the terrace track, launch the sluice banks, and take the fences with you. The farmers have insurance.',
  },
  {
    id: 'pit-duel', name: 'Crusher Yard Duel', type: 'takedownDuel',
    route: 'quarry-run', laps: 2, opponents: 3, class: 'truck', difficulty: 4,
    target: 4,
    description: 'Four haulers, one pit, no rules worth mentioning. Four takedowns wins it — the benches are a long way down.',
  },
  {
    id: 'bay-mouth-sprint', name: 'Bay Mouth Sprint', type: 'sprint',
    route: 'bay-blast', laps: 1, opponents: 6, class: 'muscle', difficulty: 3,
    description: 'Over the bay mouth bridge, along the ridge foot and back across the fields. Long gears, longer braking zones.',
  },
  {
    id: 'harbour-crit', name: 'Harbour Head Criterium', type: 'circuit',
    route: 'harbour-run', laps: 2, opponents: 6, class: 'street', difficulty: 3,
    description: 'Two laps around the warehouses and out along the stone quay. The arcade shortcut is free time if you fit through it.',
  },
];

// ===========================================================================
// 2. FREE-ROAM DISCOVERABLES
// ===========================================================================

/**
 * Scattered across the island, anchored to road-graph edges so they always sit
 * on tarmac the player will actually drive over. `at` is {edge, t}; positions
 * are resolved from the network at construction, so they move with the roads.
 */
export const DISCOVERABLES = [
  // --- speed traps ---------------------------------------------------------
  { id: 'trap-headland', kind: 'speedTrap', name: 'Headland Sweep Trap', at: { edge: 'H02', t: 0.55 }, radius: 26 },
  { id: 'trap-sunset', kind: 'speedTrap', name: 'Sunset Mile Trap', at: { edge: 'H13', t: 0.5 }, radius: 26 },
  { id: 'trap-tunnel', kind: 'speedTrap', name: 'Pinecrest Tunnel Trap', at: { edge: 'R05', t: 0.5 }, radius: 24 },
  { id: 'trap-bridge', kind: 'speedTrap', name: 'Bay Mouth Bridge Trap', at: { edge: 'B01', t: 0.5 }, radius: 28 },
  { id: 'trap-corniche', kind: 'speedTrap', name: 'Southern Corniche Trap', at: { edge: 'H11', t: 0.45 }, radius: 26 },
  { id: 'trap-ridge', kind: 'speedTrap', name: 'Ridge Road Trap', at: { edge: 'H09', t: 0.5 }, radius: 26 },

  // --- drift zones ---------------------------------------------------------
  { id: 'drift-switchback', kind: 'driftZone', name: 'Switchback Drift', at: { edge: 'S01', t: 0.5 }, radius: 90, duration: 30 },
  { id: 'drift-quarry', kind: 'driftZone', name: 'Hairpin Three Drift', at: { edge: 'Q03', t: 0.5 }, radius: 55, duration: 25 },
  { id: 'drift-canal', kind: 'driftZone', name: 'Drainage Canal Drift', at: { edge: 'K03', t: 0.5 }, radius: 60, duration: 25 },
  { id: 'drift-terrace', kind: 'driftZone', name: 'Upper Paddies Drift', at: { edge: 'F02', t: 0.5 }, radius: 70, duration: 28 },
  { id: 'drift-windward', kind: 'driftZone', name: 'Windward Bend Drift', at: { edge: 'H14', t: 0.5 }, radius: 80, duration: 28 },

  // --- jump records --------------------------------------------------------
  { id: 'jump-riverbed', kind: 'jumpRecord', name: 'Dry Riverbed Gap', at: { edge: 'K09', t: 0.35 }, radius: 55 },
  { id: 'jump-quarry', kind: 'jumpRecord', name: 'Crusher Yard Leap', at: { edge: 'Q07', t: 0.4 }, radius: 55 },
  { id: 'jump-rooftop', kind: 'jumpRecord', name: 'Rooftop Run Drop', at: { edge: 'K06', t: 0.45 }, radius: 45 },
  { id: 'jump-temple', kind: 'jumpRecord', name: 'Shrine Stair Drop', at: { edge: 'K02', t: 0.4 }, radius: 45 },
  { id: 'jump-beach', kind: 'jumpRecord', name: 'Shell Strand Launch', at: { edge: 'K05', t: 0.5 }, radius: 50 },

  // --- smash runs ----------------------------------------------------------
  { id: 'smash-market', kind: 'smashRun', name: 'Market Arcade Rampage', at: { edge: 'K01', t: 0.5 }, radius: 34, target: 20, duration: 30 },
  { id: 'smash-quay', kind: 'smashRun', name: 'Waterfront Rampage', at: { edge: 'T10', t: 0.5 }, radius: 34, target: 20, duration: 30 },
  { id: 'smash-fishmarket', kind: 'smashRun', name: 'Fishmarket Rampage', at: { edge: 'T11', t: 0.5 }, radius: 34, target: 18, duration: 30 },
  { id: 'smash-terrace', kind: 'smashRun', name: 'Terrace Street Rampage', at: { edge: 'T14', t: 0.5 }, radius: 34, target: 18, duration: 30 },

  // --- hidden collectibles (paper lanterns from the summer festival) -------
  { id: 'find-pier', kind: 'collectible', name: 'Lantern on the Pier', at: { edge: 'K08', t: 0.85 }, radius: 14 },
  { id: 'find-adit', kind: 'collectible', name: 'Lantern in the Quarry Adit', at: { edge: 'K07', t: 0.5 }, radius: 14 },
  { id: 'find-rim', kind: 'collectible', name: 'Lantern on the Crater Rim', at: { edge: 'S02', t: 0.92 }, radius: 14 },
  { id: 'find-cliffpath', kind: 'collectible', name: 'Lantern on the Cliff Path', at: { edge: 'K12', t: 0.5 }, radius: 14 },
  { id: 'find-warehouse', kind: 'collectible', name: 'Lantern behind the Warehouses', at: { edge: 'K13', t: 0.5 }, radius: 14 },
  { id: 'find-riverbed', kind: 'collectible', name: 'Lantern in the Riverbed', at: { edge: 'K09', t: 0.72 }, radius: 14 },
  { id: 'find-shore', kind: 'collectible', name: 'Lantern on the East Shore', at: { edge: 'X02', t: 0.5 }, radius: 14 },
  { id: 'find-boardwalk', kind: 'collectible', name: 'Lantern under the Viaduct', at: { edge: 'K10', t: 0.5 }, radius: 14 },
];

const KIND_COLOR = {
  speedTrap: HEX.popCyan,
  driftZone: HEX.popMagenta,
  jumpRecord: HEX.popOrange,
  smashRun: HEX.popRed,
  collectible: HEX.popYellow,
};

// ===========================================================================
// 3. ROUTE TRACK — the arc-length space every gameplay rule lives in
// ===========================================================================

const HASH_CELL = 32;
const hashKey = (cx, cz) => ((cx + 4096) << 13) | ((cz + 4096) & 8191);

class RouteTrack {
  /**
   * @param {object} network  a RoadNetwork
   * @param {string} routeName one of network.routes()
   */
  constructor(network, routeName) {
    this.network = network;
    this.name = routeName;
    this.valid = false;
    this.error = '';

    const route = network && network.buildRoute ? network.buildRoute(routeName) : null;
    if (!route || !route.edges || route.edges.length === 0) {
      this.error = `route "${routeName}" did not build`;
      return;
    }
    this.route = route;

    // --- resample every edge into one continuous polyline -------------------
    const xs = [], ys = [], zs = [], tx = [], tz = [], ws = [];
    for (let ei = 0; ei < route.edges.length; ei++) {
      const step = route.edges[ei];
      const len = network.edgeLength(step.edgeId) || TRACK_STEP;
      const count = Math.max(2, Math.round(len / TRACK_STEP));
      // Consecutive edges share their junction point; keep it once.
      for (let i = ei === 0 ? 0 : 1; i <= count; i++) {
        const u = i / count;
        network.sample(step.edgeId, step.reversed ? 1 - u : u, _frame);
        let dx = _frame.tangent.x, dz = _frame.tangent.z;
        if (step.reversed) { dx = -dx; dz = -dz; }
        const hl = Math.hypot(dx, dz) || 1;
        xs.push(_frame.point.x); ys.push(_frame.point.y); zs.push(_frame.point.z);
        tx.push(dx / hl); tz.push(dz / hl);
        ws.push(_frame.width);
      }
    }

    const n = xs.length;
    if (n < 8) { this.error = `route "${routeName}" is too short`; return; }

    this.n = n;
    this.px = Float64Array.from(xs);
    this.py = Float64Array.from(ys);
    this.pz = Float64Array.from(zs);
    this.tx = Float64Array.from(tx);
    this.tz = Float64Array.from(tz);
    this.pw = Float64Array.from(ws);
    this.cum = new Float64Array(n);
    for (let i = 1; i < n; i++) {
      this.cum[i] = this.cum[i - 1] +
        Math.hypot(this.px[i] - this.px[i - 1], this.pz[i] - this.pz[i - 1]);
    }
    this.length = this.cum[n - 1];

    // A route is a loop when its two ends meet — that is what makes lapping,
    // and therefore the wrap-around arc-length arithmetic, legal.
    this.loop = Math.hypot(this.px[n - 1] - this.px[0], this.pz[n - 1] - this.pz[0]) < 8;

    // Open routes need room behind the line for a standing grid, so the start
    // line is set a little way in and the finish is the far end.
    this.startS = this.loop ? 0 : Math.min(46, this.length * 0.12);
    this.finishS = this.length;

    this._buildHash();
    this._buildCheckpoints();
    this.valid = true;
  }

  _buildHash() {
    const cells = new Map();
    const cellOf = (v) => Math.floor(v / HASH_CELL);
    for (let i = 0; i < this.n - 1; i++) {
      const pad = this.pw[i] * 0.5 + CAPTURE_MARGIN + 4;
      const x0 = Math.min(this.px[i], this.px[i + 1]) - pad;
      const x1 = Math.max(this.px[i], this.px[i + 1]) + pad;
      const z0 = Math.min(this.pz[i], this.pz[i + 1]) - pad;
      const z1 = Math.max(this.pz[i], this.pz[i + 1]) + pad;
      for (let cz = cellOf(z0); cz <= cellOf(z1); cz++) {
        for (let cx = cellOf(x0); cx <= cellOf(x1); cx++) {
          const k = hashKey(cx, cz);
          let arr = cells.get(k);
          if (!arr) { arr = []; cells.set(k, arr); }
          arr.push(i);
        }
      }
    }
    this._cells = new Map();
    for (const [k, arr] of cells) this._cells.set(k, Int32Array.from(arr));
    this._cellOf = cellOf;
  }

  /**
   * Checkpoints are spaced by arc length between the start line and the finish,
   * exclusive of both — the line itself is a gate of its own.
   */
  _buildCheckpoints() {
    const span = this.finishS - this.startS;
    const want = Math.round(clamp(span / CP_SPACING, CP_MIN, CP_MAX));
    const spacing = span / want;
    this.checkpoints = [];
    for (let k = 1; k <= want - (this.loop ? 0 : 1); k++) {
      const s = this.startS + spacing * k;
      if (s >= this.finishS - 1) break;
      this.checkpoints.push(this._makeCheckpoint(this.checkpoints.length, s));
    }
    if (this.checkpoints.length === 0) {
      this.checkpoints.push(this._makeCheckpoint(0, (this.startS + this.finishS) * 0.5));
    }
  }

  _makeCheckpoint(index, s) {
    const cp = {
      index, s,
      position: new THREE.Vector3(),
      forward: new THREE.Vector3(),
      right: new THREE.Vector3(),
      width: 12, halfWidth: 12,
      captureUp: CAPTURE_UP, captureDown: CAPTURE_DOWN,
      height: GATE_HEIGHT,
    };
    this.frameAt(s, cp.position, cp.forward);
    cp.width = this.widthAt(s);
    cp.halfWidth = cp.width * 0.5 + CAPTURE_MARGIN;
    cp.right.crossVectors(cp.forward, _up).normalize();
    return cp;
  }

  /** Polyline index (and fraction) for an arc length. */
  _locate(s) {
    const L = this.length;
    if (this.loop) { s = s % L; if (s < 0) s += L; }
    else s = clamp(s, 0, L);
    // Binary search the cumulative table.
    let lo = 0, hi = this.n - 1;
    while (lo + 1 < hi) {
      const mid = (lo + hi) >> 1;
      if (this.cum[mid] <= s) lo = mid; else hi = mid;
    }
    const seg = this.cum[hi] - this.cum[lo];
    return { i: lo, f: seg > 1e-9 ? (s - this.cum[lo]) / seg : 0 };
  }

  /** World point and unit horizontal tangent at an arc length. */
  frameAt(s, outPoint, outForward) {
    const { i, f } = this._locate(s);
    const j = Math.min(this.n - 1, i + 1);
    if (outPoint) {
      outPoint.set(
        lerp(this.px[i], this.px[j], f),
        lerp(this.py[i], this.py[j], f),
        lerp(this.pz[i], this.pz[j], f));
    }
    if (outForward) {
      const dx = lerp(this.tx[i], this.tx[j], f);
      const dz = lerp(this.tz[i], this.tz[j], f);
      const hl = Math.hypot(dx, dz) || 1;
      outForward.set(dx / hl, 0, dz / hl);
    }
    return outPoint;
  }

  widthAt(s) {
    const { i, f } = this._locate(s);
    return lerp(this.pw[i], this.pw[Math.min(this.n - 1, i + 1)], f);
  }

  /** Distance in arc length from `a` to `b`, signed, shortest way round. */
  wrapDelta(a, b) {
    let d = b - a;
    if (this.loop) {
      const L = this.length;
      if (d > L * 0.5) d -= L;
      else if (d < -L * 0.5) d += L;
    }
    return d;
  }

  /** Squared plan distance from (x,z) to segment i. Writes nothing. */
  _segDist2(i, x, z) {
    const ax = this.px[i], az = this.pz[i];
    const ex = this.px[i + 1] - ax, ez = this.pz[i + 1] - az;
    const l2 = ex * ex + ez * ez;
    let t = l2 > 1e-9 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const dx = x - (ax + ex * t), dz = z - (az + ez * t);
    this._segT = t;
    return dx * dx + dz * dz;
  }

  /**
   * Project a world point onto the route.
   *
   * `hintIndex >= 0` restricts the search to a window around where the car was
   * last frame. That is not an optimisation — it is correctness: several routes
   * (the harbour run, the town loop) touch the same tarmac twice, and a global
   * nearest-point query would happily teleport a car half a lap. The window is
   * abandoned and a global search run if the car is clearly not near it.
   */
  project(x, y, z, hintIndex, out) {
    const o = out || _proj;
    const n = this.n;
    let best = Infinity, bi = -1, bt = 0;

    if (hintIndex >= 0) {
      const W = Math.ceil(140 / TRACK_STEP);
      for (let k = -W; k <= W; k++) {
        let i = hintIndex + k;
        if (this.loop) { i = ((i % (n - 1)) + (n - 1)) % (n - 1); }
        else if (i < 0 || i >= n - 1) continue;
        const d = this._segDist2(i, x, z);
        if (d < best) { best = d; bi = i; bt = this._segT; }
      }
      // 45 m of slack: wider than any road plus its verge, narrow enough that a
      // respawn or a powerplay teleport falls through to the global search.
      if (best > 45 * 45) bi = -1;
    }

    if (bi < 0) {
      const cellOf = this._cellOf;
      let firstHit = -1;
      for (let ring = 0; ring <= 10; ring++) {
        const cx0 = cellOf(x) - ring, cx1 = cellOf(x) + ring;
        const cz0 = cellOf(z) - ring, cz1 = cellOf(z) + ring;
        for (let cz = cz0; cz <= cz1; cz++) {
          for (let cx = cx0; cx <= cx1; cx++) {
            if (ring > 0 && cx !== cx0 && cx !== cx1 && cz !== cz0 && cz !== cz1) continue;
            const bucket = this._cells.get(hashKey(cx, cz));
            if (!bucket) continue;
            for (let b = 0; b < bucket.length; b++) {
              const i = bucket[b];
              const d = this._segDist2(i, x, z);
              if (d < best) { best = d; bi = i; bt = this._segT; }
            }
          }
        }
        if (bi >= 0) {
          if (firstHit < 0) firstHit = ring;
          if (ring > firstHit) break;
        }
      }
      // Miles from anything the hash covers (fell off the island): brute force.
      if (bi < 0) {
        for (let i = 0; i < n - 1; i++) {
          const d = this._segDist2(i, x, z);
          if (d < best) { best = d; bi = i; bt = this._segT; }
        }
      }
    }

    const j = bi + 1;
    const segLen = this.cum[j] - this.cum[bi];
    o.index = bi;
    o.s = this.cum[bi] + segLen * bt;
    o.dist = Math.sqrt(best);
    o.tx = lerp(this.tx[bi], this.tx[j], bt);
    o.tz = lerp(this.tz[bi], this.tz[j], bt);
    const hl = Math.hypot(o.tx, o.tz) || 1;
    o.tx /= hl; o.tz /= hl;
    o.y = lerp(this.py[bi], this.py[j], bt);
    o.dy = y - o.y;
    o.width = lerp(this.pw[bi], this.pw[j], bt);
    // Signed lateral, positive to the route's right.
    const cx = x - lerp(this.px[bi], this.px[j], bt);
    const cz = z - lerp(this.pz[bi], this.pz[j], bt);
    o.lateral = cz * o.tx - cx * o.tz;
    return o;
  }

  dispose() {
    if (this._cells) this._cells.clear();
  }
}

// ===========================================================================
// 4. CHECKPOINT GATES — a painted torii over the road
// ===========================================================================

/** Fill a constant vertex colour so a whole gate can be one material. */
function tinted(geo, hex) {
  const c = _col.set(hex).convertSRGBToLinear();
  const count = geo.attributes.position.count;
  const arr = new Float32Array(count * 3);
  for (let i = 0; i < count; i++) {
    arr[i * 3] = c.r; arr[i * 3 + 1] = c.g; arr[i * 3 + 2] = c.b;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

function placed(geo, x, y, z, rotZ) {
  _mat4.makeRotationZ(rotZ || 0);
  _mat4.setPosition(x, y, z);
  geo.applyMatrix4(_mat4);
  return geo;
}

/**
 * Build one torii arch spanning `span` metres, standing on y = 0, facing +Z.
 *
 * The kasagi (top lintel) is swept as a short chain of boxes along a shallow
 * parabola: a real torii's crown lifts at the ends, and that upward curl is the
 * whole silhouette. Boxes rather than a custom tube because their normals are
 * guaranteed correct, and at this scale the faceting reads as adzed timber.
 */
function buildToriiGeometry(span, isFinish) {
  const parts = [];
  const hs = span * 0.5;
  const H = GATE_HEIGHT;
  const postR = clamp(span * 0.045, 0.34, 0.58);
  const lean = 0.028;                       // posts lean inward, as they do

  const woodLit = isFinish ? HEX.popViolet : HEX.roofTerracotta;
  const woodDeep = isFinish ? HEX.popMagenta : HEX.roofRust;
  const stone = HEX.curb;

  for (const sgn of [-1, 1]) {
    const px = sgn * (hs + postR * 0.6);
    const post = new THREE.CylinderGeometry(postR * 0.86, postR, H, 12, 1, false);
    parts.push(tinted(placed(post, px - sgn * H * lean * 0.5, H * 0.5, 0, sgn * lean), woodLit));
    const base = new THREE.CylinderGeometry(postR * 1.5, postR * 1.75, 0.7, 12, 1, false);
    parts.push(tinted(placed(base, px, 0.34, 0), stone));
  }

  // Nuki — the tie beam through the posts.
  const nukiY = H * 0.66;
  parts.push(tinted(placed(
    new THREE.BoxGeometry(span + postR * 4.6, 0.62, 0.86), 0, nukiY, 0), woodDeep));

  // Gakuzuka — the little strut carrying the plaque.
  parts.push(tinted(placed(
    new THREE.BoxGeometry(0.5, H - nukiY - 0.5, 0.6), 0, (nukiY + H) * 0.5 + 0.1, 0), woodDeep));

  // Kasagi + shimaki, swept along y = H + curl * (x/ext)^2.
  const ext = hs + postR * 3.6;
  const curl = 0.9;
  const SEG = 11;
  for (let k = 0; k < SEG; k++) {
    const u0 = -1 + (2 * k) / SEG, u1 = -1 + (2 * (k + 1)) / SEG;
    const x0 = u0 * ext, x1 = u1 * ext;
    const y0 = H + curl * u0 * u0, y1 = H + curl * u1 * u1;
    const mx = (x0 + x1) * 0.5, my = (y0 + y1) * 0.5;
    const len = Math.hypot(x1 - x0, y1 - y0) * 1.06;   // overlap hides the joints
    const ang = Math.atan2(y1 - y0, x1 - x0);
    parts.push(tinted(placed(
      new THREE.BoxGeometry(len, 0.52, 1.02), mx, my + 0.62, 0, ang), woodDeep));
    parts.push(tinted(placed(
      new THREE.BoxGeometry(len, 0.34, 0.8), mx, my + 0.16, 0, ang), woodLit));
  }

  const merged = mergeGeometries(parts, false);
  for (const p of parts) p.dispose();
  merged.computeBoundingSphere();
  return merged;
}

/** A hanging banner of painted pop stripes, slung under the tie beam. */
function buildBannerGeometry(span, isFinish) {
  const w = Math.min(span * 0.62, 7.2);
  const h = 2.35;
  const cols = 6;
  const geo = new THREE.PlaneGeometry(w, h, cols, 3);
  const pos = geo.attributes.position;
  const arr = new Float32Array(pos.count * 3);
  const paletteA = isFinish
    ? [HEX.paper, HEX.inkMid, HEX.paper, HEX.inkMid, HEX.paper, HEX.inkMid]
    : [HEX.popMagenta, HEX.popYellow, HEX.paper, HEX.popCyan, HEX.popYellow, HEX.popMagenta];
  for (let i = 0; i < pos.count; i++) {
    const u = clamp01((pos.getX(i) + w * 0.5) / w);
    const band = Math.min(cols - 1, Math.floor(u * cols + 1e-4));
    const c = _col.set(paletteA[band % paletteA.length]).convertSRGBToLinear();
    // Darken toward the bottom hem so the cloth has a painted fall of shade.
    const v = clamp01((pos.getY(i) + h * 0.5) / h);
    const k = 0.72 + 0.28 * v;
    arr[i * 3] = c.r * k; arr[i * 3 + 1] = c.g * k; arr[i * 3 + 2] = c.b * k;
  }
  geo.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return geo;
}

// ===========================================================================
// 5. DISCOVERABLES
// ===========================================================================

const RECORD_STORE = 'sunsetrunners.records';

/**
 * Personal bests. They belong in Settings (the game's one persistence door),
 * but Settings only round-trips keys it knows about, so the blob is mirrored
 * into its own localStorage entry to survive a reload. Both are written; the
 * localStorage copy is the one that is read back.
 */
function loadRecords() {
  let out = {};
  try {
    const raw = localStorage.getItem(RECORD_STORE);
    if (raw) out = JSON.parse(raw) || {};
  } catch { /* private mode — records live for this session only */ }
  const fromSettings = Settings.get('raceRecords', null);
  if (fromSettings && typeof fromSettings === 'object') {
    for (const k of Object.keys(fromSettings)) if (out[k] === undefined) out[k] = fromSettings[k];
  }
  return out;
}

function saveRecords(records) {
  try { localStorage.setItem(RECORD_STORE, JSON.stringify(records)); } catch { /* quota */ }
  Settings.set('raceRecords', records);
}

class DiscoverableSystem {
  constructor({ network, scene, bus, world, particles, audio }) {
    this.network = network;
    this.scene = scene || null;
    this.bus = bus;
    this.world = world || null;
    this.particles = particles || null;
    this.audio = audio || null;

    this.records = loadRecords();
    this.items = [];
    this.active = null;
    this._time = 0;
    this._visible = true;

    this._resolve();
    this._buildMarkers();
  }

  _resolve() {
    for (const spec of DISCOVERABLES) {
      const pos = new THREE.Vector3();
      const fwd = new THREE.Vector3(0, 0, 1);
      let ok = false;
      if (this.network && spec.at) {
        const e = this.network.edge ? this.network.edge(spec.at.edge) : null;
        if (e) {
          this.network.sample(spec.at.edge, spec.at.t, _frame);
          pos.copy(_frame.point);
          fwd.copy(_frame.tangent).setY(0).normalize();
          ok = true;
        }
      }
      if (!ok) continue;
      this.items.push({
        spec, id: spec.id, kind: spec.kind, name: spec.name,
        position: pos, forward: fwd,
        radius: spec.radius || 30,
        inside: false, running: false, timer: 0,
        value: 0, peak: 0,
        collected: false,
        marker: -1,
      });
    }
    for (const it of this.items) {
      if (it.kind === 'collectible' && this.records['found.' + it.id]) it.collected = true;
    }
  }

  _buildMarkers() {
    if (!this.scene) return;
    const count = this.items.length;
    if (!count) return;

    // One diamond and one ground ring per discoverable, instanced: 2 draw calls
    // for the whole island's worth of markers.
    this.pinGeo = new THREE.OctahedronGeometry(1.15, 0);
    this.ringGeo = new THREE.TorusGeometry(3.1, 0.3, 6, 26);
    this.ringGeo.rotateX(-Math.PI * 0.5);

    this.markerMat = createToonMaterial({
      color: COL.cloudLit, vertexColors: false, steps: 3,
      rimStrength: 0.9, rimColor: COL.popYellow, roughness: 0.55,
      emissive: COL.popYellow, emissiveIntensity: 0.22, cache: false,
    });

    this.pins = new THREE.InstancedMesh(this.pinGeo, this.markerMat, count);
    this.rings = new THREE.InstancedMesh(this.ringGeo, this.markerMat, count);
    this.pins.frustumCulled = false;
    this.rings.frustumCulled = false;
    this.pins.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.rings.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.pins.name = 'discoverablePins';
    this.rings.name = 'discoverableRings';

    for (let i = 0; i < count; i++) {
      const it = this.items[i];
      it.marker = i;
      _col.set(KIND_COLOR[it.kind] || HEX.popYellow).convertSRGBToLinear();
      this.pins.setColorAt(i, _col);
      this.rings.setColorAt(i, _col);
    }
    this.pins.instanceColor.needsUpdate = true;
    this.rings.instanceColor.needsUpdate = true;

    this.group = new THREE.Group();
    this.group.name = 'discoverables';
    this.group.add(this.pins, this.rings);
    attachOutline(this.pins, { color: COL.popYellow, outlineWidth: 0.05, outlineRel: 0.1 });
    this.scene.add(this.group);
    this._writeMatrices(0);
  }

  setVisible(on) {
    this._visible = on;
    if (this.group) this.group.visible = on;
  }

  _writeMatrices(t) {
    if (!this.pins) return;
    for (let i = 0; i < this.items.length; i++) {
      const it = this.items[i];
      const hidden = it.kind === 'collectible' && it.collected;
      const bob = hidden ? 0 : Math.sin(t * 1.5 + i * 1.7) * 0.35;
      const spin = hidden ? 0 : t * 0.9 + i;
      const lift = hidden ? -50 : 3.4 + bob;
      const pulse = it.running ? 1.35 + Math.sin(t * 9) * 0.15 : 1;

      _quat.setFromAxisAngle(_up, spin);
      _scale.set(pulse, pulse, pulse);
      _v3a.set(it.position.x, it.position.y + lift, it.position.z);
      _mat4.compose(_v3a, _quat, _scale);
      this.pins.setMatrixAt(i, _mat4);

      _quat.setFromAxisAngle(_up, -spin * 0.4);
      const rs = hidden ? 0.001 : (it.inside ? 1.25 : 1) * clamp(it.radius / 30, 0.7, 2.4);
      _scale.set(rs, rs, rs);
      _v3a.set(it.position.x, it.position.y + (hidden ? -50 : 0.35), it.position.z);
      _mat4.compose(_v3a, _quat, _scale);
      this.rings.setMatrixAt(i, _mat4);
    }
    this.pins.instanceMatrix.needsUpdate = true;
    this.rings.instanceMatrix.needsUpdate = true;
  }

  best(id) { return this.records[id] || 0; }

  _setBest(id, value, higherIsBetter = true) {
    const cur = this.records[id];
    const better = cur === undefined || (higherIsBetter ? value > cur : value < cur);
    if (better) { this.records[id] = value; saveRecords(this.records); }
    return better;
  }

  _toast(text, color, ms = 2400) {
    _pToast.text = text; _pToast.icon = ''; _pToast.color = color || HEX.popYellow; _pToast.ms = ms;
    this.bus.emit(EV.UI_TOAST, _pToast);
  }

  /** Called by the director when a prop breaks anywhere on the island. */
  notifyPropDestroyed(point) {
    const it = this.active;
    if (!it || it.kind !== 'smashRun' || !it.running) return;
    if (point && it.position.distanceToSquared(point) > 120 * 120) return;
    it.value++;
    if (it.value >= (it.spec.target || 20)) this._completeSmash(it, true);
  }

  /** Called by the director on every landing, with the takeoff point. */
  notifyLanding(takeoff, landing) {
    if (!takeoff || !landing) return;
    for (const it of this.items) {
      if (it.kind !== 'jumpRecord') continue;
      if (it.position.distanceToSquared(takeoff) > it.radius * it.radius * 2.25) continue;
      const dist = Math.hypot(landing.x - takeoff.x, landing.z - takeoff.z);
      if (dist < 8) return;
      const isBest = this._setBest(it.id, dist, true);
      this._toast(
        `${it.name.toUpperCase()} — ${dist.toFixed(1)} m${isBest ? '  NEW BEST' : ''}`,
        isBest ? HEX.popLime : HEX.popOrange, 2600);
      _pScore.vehicle = null; _pScore.kind = 'jumpRecord';
      _pScore.amount = Math.round(dist * 40); _pScore.combo = 1; _pScore.point = landing;
      this.bus.emit(EV.SCORE, _pScore);
      return;
    }
  }

  update(dt, vehicle) {
    this._time += dt;
    if (!this._visible) return;
    this._writeMatrices(this._time);
    if (!vehicle || !vehicle.position) return;

    const px = vehicle.position.x, py = vehicle.position.y, pz = vehicle.position.z;
    const speed = vehicle.speed || 0;

    for (const it of this.items) {
      const dx = px - it.position.x, dy = py - it.position.y, dz = pz - it.position.z;
      const d2 = dx * dx + dz * dz;
      const inside = d2 < it.radius * it.radius && Math.abs(dy) < 26;
      const entered = inside && !it.inside;
      const left = !inside && it.inside;
      it.inside = inside;

      switch (it.kind) {
        case 'speedTrap':
          if (inside) it.peak = Math.max(it.peak, speed);
          if (left && it.peak > 4) {
            const kmh = it.peak * KMH;
            const isBest = this._setBest(it.id, kmh, true);
            this._toast(
              `${it.name.toUpperCase()} — ${kmh.toFixed(0)} km/h${isBest ? '  NEW BEST' : ''}`,
              isBest ? HEX.popLime : HEX.popCyan, 2400);
            _pScore.vehicle = vehicle; _pScore.kind = 'speedTrap';
            _pScore.amount = Math.round(kmh * 12); _pScore.combo = 1; _pScore.point = it.position;
            this.bus.emit(EV.SCORE, _pScore);
            it.peak = 0;
          }
          break;

        case 'driftZone':
          if (entered) {
            it.value = 0; it.running = true; this.active = it;
            this._toast(`${it.name.toUpperCase()} — DRIFT!`, HEX.popMagenta, 1800);
          }
          if (inside && it.running && vehicle.drifting) {
            it.value += (vehicle.driftIntensity || 1) * speed * dt * 12;
          }
          if (left && it.running) {
            it.running = false;
            if (this.active === it) this.active = null;
            const score = Math.round(it.value);
            if (score > 200) {
              const isBest = this._setBest(it.id, score, true);
              this._toast(
                `${it.name.toUpperCase()} — ${score}${isBest ? '  NEW BEST' : ''}`,
                isBest ? HEX.popLime : HEX.popMagenta, 2600);
              _pScore.vehicle = vehicle; _pScore.kind = 'driftZone';
              _pScore.amount = score; _pScore.combo = 1; _pScore.point = it.position;
              this.bus.emit(EV.SCORE, _pScore);
            }
            it.value = 0;
          }
          break;

        case 'smashRun':
          if (entered && !it.running && (this.active === null || this.active === it)) {
            it.running = true; it.timer = it.spec.duration || 30; it.value = 0;
            this.active = it;
            this._toast(
              `${it.name.toUpperCase()} — SMASH ${it.spec.target || 20} IN ${it.timer | 0}s`,
              HEX.popRed, 2600);
          }
          if (it.running) {
            it.timer -= dt;
            if (it.timer <= 0) this._completeSmash(it, false);
          }
          break;

        case 'collectible':
          if (inside && !it.collected) {
            it.collected = true;
            this.records['found.' + it.id] = 1;
            saveRecords(this.records);
            const total = this.items.filter((q) => q.kind === 'collectible').length;
            const got = this.items.filter((q) => q.kind === 'collectible' && q.collected).length;
            this._toast(`${it.name.toUpperCase()}  ${got}/${total}`, HEX.popYellow, 3000);
            _pScore.vehicle = vehicle; _pScore.kind = 'collectible';
            _pScore.amount = 2500; _pScore.combo = 1; _pScore.point = it.position;
            this.bus.emit(EV.SCORE, _pScore);
            if (this.particles) {
              this.particles.emit('confetti', { position: it.position, count: 40, spread: 6 });
            }
            if (this.audio) this.audio.play('lapChime', { position: it.position });
          }
          break;

        default:
          break;
      }
    }
  }

  _completeSmash(it, won) {
    it.running = false;
    it.timer = 0;
    if (this.active === it) this.active = null;
    const target = it.spec.target || 20;
    const isBest = this._setBest(it.id, it.value, true);
    this._toast(
      won ? `${it.name.toUpperCase()} — CLEARED! ${it.value}/${target}`
        : `${it.name.toUpperCase()} — ${it.value}/${target}${isBest ? '  NEW BEST' : ''}`,
      won ? HEX.popLime : HEX.popRed, 2800);
    if (won) {
      _pScore.vehicle = null; _pScore.kind = 'smashRun';
      _pScore.amount = it.value * 500; _pScore.combo = 1; _pScore.point = it.position;
      this.bus.emit(EV.SCORE, _pScore);
    }
    it.value = 0;
  }

  dispose() {
    if (this.group && this.group.parent) this.group.parent.remove(this.group);
    if (this.pinGeo) this.pinGeo.dispose();
    if (this.ringGeo) this.ringGeo.dispose();
    if (this.markerMat) this.markerMat.dispose();
    if (this.pins) this.pins.dispose();
    if (this.rings) this.rings.dispose();
    this.items.length = 0;
  }
}

// ===========================================================================
// 6. THE RACE DIRECTOR
// ===========================================================================

/** Per-vehicle race state. One of these per entrant, reused for the event. */
class Entry {
  constructor(vehicle, index, name) {
    this.vehicle = vehicle;
    this.index = index;
    this.name = name;
    this.reset();
    // The object handed out by `standings` — mutated, never re-created.
    this.standing = {
      vehicle, name, position: index + 1, lap: 1, progress: 0,
      time: 0, best: 0, finished: false, dnf: false,
    };
  }

  reset() {
    this.s = 0; this.sPrev = 0;
    this.hint = -1;
    this.lapsDone = 0;
    this.progress = 0; this.progressPrev = 0;
    this.lateral = 0; this.lateralPrev = 0;
    this.dy = 0; this.dyPrev = 0;
    this.nextCp = 0;
    this.missed = 0;
    this.lapTimes = [];
    this.lapStart = 0;
    this.bestLap = 0;
    this.finished = false;
    this.finishTime = 0;
    this.dnf = false;
    this.eliminated = false;
    this.position = this.index + 1;
    this.topSpeed = 0;
    this.driftScore = 0;
    this.airTime = 0;
    this.stuntScore = 0;
    this.takedowns = 0;
    this.propsSmashed = 0;
    this.trapTotal = 0;
    this.trapsHit = 0;
    this.damageDealt = 0;
    this.offRoute = false;
    this.wrongWay = false;
    this._wrongT = 0;
    this._rightT = 0;
    this.airborne = false;
    this.takeoff = new THREE.Vector3();
    this.landing = new THREE.Vector3();
  }
}

export class RaceDirector {
  /**
   * @param {object} o
   * @param {object} o.world     the World (used for the scene root + damage)
   * @param {object} o.network   RoadNetwork
   * @param {Array}  o.vehicles  every vehicle in the sim, player first
   * @param {object} o.bus       the event bus
   * @param {object} [o.scene]   where gates go; defaults to world.root
   * @param {object} [o.particles] optional ParticleSystem for gate FX
   * @param {object} [o.audio]     optional AudioEngine for gate sounds
   */
  constructor({ world, network, vehicles, bus, scene, particles, audio } = {}) {
    this.world = world || null;
    this.network = network || (world && world.network) || null;
    this.vehicles = vehicles || [];
    this.bus = bus || globalBus;
    this.scene = scene || (world && (world.root || world.scene)) || null;
    this.particles = particles || null;
    this.audio = audio || null;

    this.phase = 'idle';          // 'idle'|'countdown'|'running'|'finished'
    this.event = null;
    this.track = null;
    this.entries = [];
    this.clock = 0;
    this.results = null;

    this._tracks = new Map();
    this._standings = [];
    this._countdownT = 0;
    this._countdownShown = -1;
    this._elimTimer = 0;
    this._elimWarned = -1;
    this._winnerTime = -1;
    this._traps = [];
    this._junction = new THREE.Vector3();
    this._elapsed = 0;

    // --- gates ------------------------------------------------------------
    this.gateGroup = new THREE.Group();
    this.gateGroup.name = 'checkpointGates';
    if (this.scene) this.scene.add(this.gateGroup);
    this._gates = [];
    this._archGeo = new Map();
    this._bannerGeo = new Map();
    this._ripples = [];
    this._rippleGeo = null;
    this._bannerMat = null;
    this._lineMat = null;

    this.discoverables = this.network
      ? new DiscoverableSystem({
        network: this.network, scene: this.scene, bus: this.bus,
        world: this.world, particles: this.particles, audio: this.audio,
      })
      : null;

    this._unsub = [];
    this._installListeners();
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  get active() { return this.phase !== 'idle'; }
  get racing() { return this.phase === 'running'; }
  get events() { return EVENTS; }

  /** Sorted, position-numbered standings. Reuses its objects. */
  get standings() {
    const list = this._standings;
    list.length = 0;
    for (const e of this.entries) list.push(e.standing);
    list.sort(compareStandings);
    for (let i = 0; i < list.length; i++) list[i].position = i + 1;
    return list;
  }

  /** The event descriptor for an id, or null. */
  eventById(id) {
    for (const e of EVENTS) if (e.id === id) return e;
    return null;
  }

  /** Build (and cache) the arc-length track for a named route. */
  trackFor(routeName) {
    let t = this._tracks.get(routeName);
    if (!t) {
      t = new RouteTrack(this.network, routeName);
      this._tracks.set(routeName, t);
    }
    return t && t.valid ? t : null;
  }

  startEvent(eventId) {
    const ev = typeof eventId === 'object' && eventId ? eventId : this.eventById(eventId);
    if (!ev) { console.error(`race: unknown event "${eventId}"`); return false; }
    if (!this.network) { console.error('race: no road network — cannot start an event'); return false; }

    const track = this.trackFor(ev.route);
    if (!track) { console.error(`race: event "${ev.id}" has an unusable route "${ev.route}"`); return false; }

    this.abandonQuiet();

    this.event = ev;
    this.track = track;
    this.clock = 0;
    this.results = null;
    this._winnerTime = -1;
    this._countdownT = 0;
    this._countdownShown = -1;
    this._elimTimer = 0;
    this._elimWarned = -1;

    const laps = Math.max(1, ev.laps || 1);
    this.laps = track.loop ? laps : 1;
    this.finishProgress = this.laps * track.length;

    // --- entrants ----------------------------------------------------------
    const want = Math.max(1, (ev.opponents || 0) + 1);
    const field = [];
    for (const v of this.vehicles) {
      if (!v) continue;
      field.push(v);
      if (field.length >= want) break;
    }
    this.entries.length = 0;
    for (let i = 0; i < field.length; i++) {
      const v = field[i];
      const name = v.name || (v.isPlayer ? Settings.get('playerName', 'Runner') : `Runner ${i + 1}`);
      const e = new Entry(v, i, name);
      this.entries.push(e);
    }

    this._placeGrid();
    this._buildTraps();
    this._resolveJunction();
    this._buildGates();
    if (this.discoverables) this.discoverables.setVisible(false);

    this.phase = 'countdown';
    this._emitToast(ev.name.toUpperCase(), HEX.popYellow, 3200);
    return true;
  }

  /** Give up: the player DNFs and the results screen still gets its data. */
  abandon() {
    if (this.phase === 'idle') return;
    for (const e of this.entries) {
      if (!e.finished) { e.dnf = true; e.standing.dnf = true; }
    }
    this._finishRace(true);
  }

  /** Tear down without producing results (used when starting another event). */
  abandonQuiet() {
    if (this.phase === 'idle') return;
    this._releaseHold();
    this._clearGates();
    this.entries.length = 0;
    this.phase = 'idle';
    this.event = null;
    if (this.discoverables) this.discoverables.setVisible(true);
  }

  restart() {
    const ev = this.event || this.results && this.results.event;
    if (!ev) return false;
    const id = ev.id;
    this.abandonQuiet();
    if (this.world && this.world.reset) this.world.reset();
    return this.startEvent(id);
  }

  // -------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------

  update(dt, state) {
    if (!(dt > 0)) return;
    this._elapsed += dt;
    this._updateGateFx(dt);

    if (this.phase === 'idle') {
      if (this.discoverables) this.discoverables.update(dt, this._playerVehicle());
      return;
    }

    if (this.phase === 'countdown') {
      this._updateCountdown(dt);
      return;
    }

    if (this.phase !== 'running') return;

    this.clock += dt;
    const track = this.track;
    const L = track.length;

    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      const v = e.vehicle;
      if (!v || !v.position) continue;
      if (e.finished || e.dnf || e.eliminated) { this._syncStanding(e); continue; }

      // --- project onto the route ---------------------------------------
      track.project(v.position.x, v.position.y, v.position.z, e.hint, _proj);
      e.hint = _proj.index;
      const sNew = _proj.s;
      const ds = track.wrapDelta(e.s, sNew);

      e.lateralPrev = e.lateral; e.lateral = _proj.lateral;
      e.dyPrev = e.dy; e.dy = _proj.dy;
      e.offRoute = Math.abs(_proj.lateral) > _proj.width * 0.5 + 18;

      // A wrap in either direction is a crossing of the start/finish line.
      let crossedForward = false;
      if (track.loop) {
        if (sNew - e.s < -L * 0.5) { e.lapsDone++; crossedForward = true; }
        else if (sNew - e.s > L * 0.5) { e.lapsDone--; }
      }

      e.sPrev = e.s;
      e.s = sNew;
      e.progressPrev = e.progress;
      e.progress = e.lapsDone * L + sNew;

      // --- telemetry -----------------------------------------------------
      const speed = v.speed || 0;
      if (speed > e.topSpeed) e.topSpeed = speed;
      if (v.drifting) {
        const add = (v.driftIntensity || 1) * speed * dt * 12;
        e.driftScore += add;
        e.stuntScore += add;
      }

      // --- checkpoints ---------------------------------------------------
      if (ds > 0) this._scanCheckpoints(e);

      // --- lap bookkeeping ------------------------------------------------
      if (crossedForward) this._onLineCrossing(e, dt, ds);

      // --- wrong way ------------------------------------------------------
      this._updateWrongWay(e, dt, _proj);

      // --- finish ---------------------------------------------------------
      if (!e.finished && this._distanceComplete(e)) {
        let time = this.clock;
        if (this._isDistanceEvent()) {
          const span = e.progress - e.progressPrev;
          const u = span > 1e-6 ? clamp01((this.finishProgress - e.progressPrev) / span) : 1;
          time = this.clock - dt * (1 - u);
        }
        this._finishEntry(e, time);
      }

      this._syncStanding(e);
    }

    this._updateTypeRules(dt);
    this._updateStandingsOrder();

    // Everyone home (or out) — or the grace after the winner has run out.
    let live = 0;
    for (const e of this.entries) if (!e.finished && !e.dnf && !e.eliminated) live++;
    if (live === 0) { this._finishRace(false); return; }
    if (this._winnerTime >= 0) {
      const grace = this.event.finishGrace || DEFAULT_FINISH_GRACE;
      if (this.clock - this._winnerTime > grace) {
        for (const e of this.entries) {
          if (!e.finished && !e.eliminated) { e.dnf = true; e.standing.dnf = true; }
        }
        this._finishRace(false);
      }
    }
  }

  // -------------------------------------------------------------------------
  // Start procedure
  // -------------------------------------------------------------------------

  _placeGrid() {
    const track = this.track;
    const L = track.length;
    for (let i = 0; i < this.entries.length; i++) {
      const e = this.entries[i];
      const row = i >> 1;
      const side = (i & 1) ? 1 : -1;
      // Behind the line on a loop; behind the start gate on a point-to-point.
      const back = 6 + row * GRID_ROW_GAP;
      let s = track.loop ? L - back : Math.max(1.5, track.startS - back);
      if (track.loop && s < 0) s += L;

      track.frameAt(s, _v3a, _v3b);
      _v3c.crossVectors(_v3b, _up).normalize();          // route right
      const halfW = track.widthAt(s) * 0.5;
      const off = clamp(GRID_LATERAL, 0, Math.max(0.6, halfW - 1.4)) * side;
      _v3a.addScaledVector(_v3c, off);

      const heading = Math.atan2(_v3b.x, _v3b.z);
      const v = e.vehicle;
      if (v) {
        if (v.reset) v.reset(_v3a, heading);
        else if (v.position) { v.position.copy(_v3a); }
        v.raceHold = true;
      }
      e.reset();
      e.s = s;
      e.sPrev = s;
      e.lapsDone = track.loop ? -1 : 0;
      e.progress = e.lapsDone * L + s;
      e.progressPrev = e.progress;
      e.hint = track.project(_v3a.x, _v3a.y, _v3a.z, -1, _proj).index;
      e.position = i + 1;
      e.standing.position = i + 1;
      e.standing.finished = false;
      e.standing.dnf = false;
      this._syncStanding(e);
    }
  }

  _updateCountdown(dt) {
    this._countdownT += dt;
    // Cars are physically held: zeroing velocity every frame keeps them planted
    // on the grid without needing cooperation from vehicle.js or the AI.
    for (const e of this.entries) {
      const v = e.vehicle;
      if (!v) continue;
      v.raceHold = true;
      if (v.velocity) v.velocity.set(0, 0, 0);
      if (v.angularVelocity) v.angularVelocity.set(0, 0, 0);
    }

    const shown = Math.max(0, Math.ceil(COUNTDOWN_SECONDS - this._countdownT));
    if (shown !== this._countdownShown) {
      this._countdownShown = shown;
      _pCountdown.n = shown;
      this.bus.emit(EV.COUNTDOWN, _pCountdown);
    }
    if (this._countdownT >= COUNTDOWN_SECONDS) {
      this._releaseHold();
      this.phase = 'running';
      this.clock = 0;
      for (const e of this.entries) e.lapStart = 0;
      this.bus.emit(EV.RACE_START, { event: this.event, laps: this.laps, entries: this.entries.length });
    }
  }

  _releaseHold() {
    for (const e of this.entries) if (e.vehicle) e.vehicle.raceHold = false;
  }

  // -------------------------------------------------------------------------
  // Checkpoints, laps, wrong way, finishing
  // -------------------------------------------------------------------------

  /**
   * Walk every checkpoint whose arc length lies in the interval the car covered
   * this frame. Working in *progress* space (lap * length + s) makes the wrap
   * arithmetic disappear and makes tunnelling impossible: however far the car
   * moved, the interval still contains the gate.
   */
  _scanCheckpoints(e) {
    const track = this.track;
    const cps = track.checkpoints;
    const L = track.length;
    const from = e.progressPrev;
    const to = e.progress;
    if (to <= from) return;
    const base = Math.floor(from / L) * L;
    const kLo = track.loop ? -1 : 0;
    const kHi = track.loop ? 1 : 0;

    for (let c = 0; c < cps.length; c++) {
      const cp = cps[c];
      for (let k = kLo; k <= kHi; k++) {
        const at = base + k * L + cp.s;
        if (at <= from || at > to) continue;
        const u = clamp01((at - from) / (to - from));
        const lat = lerp(e.lateralPrev, e.lateral, u);
        const dy = lerp(e.dyPrev, e.dy, u);
        if (Math.abs(lat) > cp.halfWidth) continue;
        if (dy > cp.captureUp || dy < -cp.captureDown) continue;
        this._captureCheckpoint(e, cp, this.clock);
      }
    }
  }

  _captureCheckpoint(e, cp, time) {
    const n = this.track.checkpoints.length;
    let missed = false;
    if (cp.index === e.nextCp) {
      e.nextCp = (e.nextCp + 1) % n;
    } else {
      const skipped = ((cp.index - e.nextCp) % n + n) % n;
      // A gate behind us is just a car shuffling back and forth over one it
      // already took — silently ignored, not a missed checkpoint.
      if (skipped >= n - 1) return;
      e.missed += skipped;
      e.nextCp = (cp.index + 1) % n;
      missed = true;
      if (e.vehicle && e.vehicle.isPlayer) {
        this._emitToast(skipped === 1 ? 'CHECKPOINT MISSED' : `${skipped} CHECKPOINTS MISSED`,
          HEX.popRed, 2000);
      }
    }

    _pCheckpoint.vehicle = e.vehicle;
    _pCheckpoint.index = cp.index;
    _pCheckpoint.total = n;
    _pCheckpoint.time = time;
    _pCheckpoint.missed = missed;
    _pCheckpoint.lap = Math.max(1, e.lapsDone + 1);
    this.bus.emit(EV.CHECKPOINT, _pCheckpoint);

    this._triggerGate(cp.index, e);
  }

  _onLineCrossing(e, dt, ds) {
    const track = this.track;
    // Sub-frame crossing time: the line sits at a whole multiple of the length.
    const span = Math.max(1e-6, ds);
    const overshoot = ((e.progress % track.length) + track.length) % track.length;
    const u = clamp01(1 - overshoot / span);
    const tCross = this.clock - dt * (1 - u);

    if (e.lapsDone <= 0) {
      e.lapStart = tCross;               // the flag drop, not a completed lap
      this._triggerGate(-1, e);
      return;
    }
    const lapTime = tCross - e.lapStart;
    e.lapStart = tCross;
    e.lapTimes.push(lapTime);
    if (!e.bestLap || lapTime < e.bestLap) e.bestLap = lapTime;
    e.nextCp = 0;

    _pLap.vehicle = e.vehicle;
    _pLap.lap = e.lapsDone;
    _pLap.laps = this.laps;
    _pLap.time = lapTime;
    _pLap.best = e.bestLap;
    this.bus.emit(EV.LAP, _pLap);
    this._triggerGate(-1, e);

    if (e.vehicle && e.vehicle.isPlayer && e.lapsDone < this.laps) {
      this._emitToast(
        `LAP ${e.lapsDone + 1}/${this.laps}  ${formatTime(lapTime)}${e.missed ? '  (CP MISSED)' : ''}`,
        e.missed ? HEX.popRed : HEX.popCyan, 2200);
    }
  }

  _updateWrongWay(e, dt, proj) {
    const v = e.vehicle;
    if (!v || !v.velocity) return;
    const speed = v.speed || 0;
    const along = v.velocity.x * proj.tx + v.velocity.z * proj.tz;
    if (speed > 6 && along < -speed * 0.35) {
      e._wrongT += dt; e._rightT = 0;
    } else {
      e._rightT += dt;
      if (e._rightT > WRONGWAY_OFF) e._wrongT = 0;
    }
    const wrong = e._wrongT > WRONGWAY_ON;
    if (wrong !== e.wrongWay) {
      e.wrongWay = wrong;
      if (wrong && v.isPlayer) this._emitToast('WRONG WAY', HEX.popRed, 1600);
      this.bus.emit('race:wrongway', { vehicle: v, wrongWay: wrong });
    }
  }

  /** True when the event is won by covering the route distance. */
  _isDistanceEvent() {
    const t = this.event.type;
    return t === 'circuit' || t === 'sprint' || t === 'timeAttack' || t === 'eliminator';
  }

  /** Has this entry driven the whole distance? (Type rules may override.) */
  _distanceComplete(e) {
    const t = this.event.type;
    if (t === 'takedownDuel' || t === 'stuntRun' || t === 'crashJunction') return false;
    if (t === 'speedTrapChain') return this._traps.length > 0 && e.trapsHit >= this._traps.length;
    return e.progress >= this.finishProgress;
  }

  _finishEntry(e, time) {
    e.finished = true;
    e.finishTime = Math.max(0, time);
    e.standing.finished = true;
    if (this._winnerTime < 0) this._winnerTime = e.finishTime;
    if (e.vehicle) e.vehicle.raceFinished = true;
    this.bus.emit('race:entryFinish', { vehicle: e.vehicle, time: e.finishTime, name: e.name });
  }

  // -------------------------------------------------------------------------
  // Event-type rules
  // -------------------------------------------------------------------------

  _buildTraps() {
    this._traps.length = 0;
    if (!this.event || this.event.type !== 'speedTrapChain') return;
    const track = this.track;
    const count = Math.max(2, this.event.traps || 5);
    const span = track.finishS - track.startS;
    for (let i = 0; i < count; i++) {
      const s = track.startS + span * ((i + 1) / (count + 1));
      this._traps.push({ s, best: 0 });
    }
  }

  _resolveJunction() {
    if (!this.event || this.event.type !== 'crashJunction') return;
    const node = this.network && this.network.node ? this.network.node(this.event.junction) : null;
    if (node) this._junction.set(node.x, node.y, node.z);
    else this.track.frameAt(this.track.length * 0.5, this._junction, null);
  }

  _updateTypeRules(dt) {
    const ev = this.event;
    switch (ev.type) {
      case 'eliminator': this._updateEliminator(dt); break;
      case 'takedownDuel': this._updateTargetRule(dt, (e) => e.takedowns, ev.target || 3, 'TAKEDOWNS'); break;
      case 'stuntRun': this._updateTimedScore(dt, (e) => e.stuntScore, ev.target || 30000, ev.duration || 120); break;
      case 'crashJunction': this._updateTimedScore(dt, (e) => e.damageDealt, ev.target || 25, ev.duration || 45); break;
      case 'speedTrapChain': this._updateTraps(dt); break;
      default: break;
    }
  }

  _updateEliminator(dt) {
    const interval = this.event.interval || 20;
    this._elimTimer += dt;
    const left = interval - this._elimTimer;
    let live = 0, last = null;
    const order = this.standings;
    for (let i = order.length - 1; i >= 0; i--) {
      const st = order[i];
      if (st.finished || st.dnf) continue;
      live++;
      if (!last) last = st;
    }
    if (live <= 1) return;

    if (left <= 5.4) {
      const tick = Math.max(0, Math.ceil(left));
      if (tick !== this._elimWarned) {
        this._elimWarned = tick;
        if (tick > 0) {
          this._emitToast(`ELIMINATION IN ${tick} — ${(last && last.name) || ''}`.trim(), HEX.popRed, 1100);
        }
      }
    }
    if (this._elimTimer >= interval) {
      this._elimTimer = 0;
      this._elimWarned = -1;
      if (last) {
        const e = this._entryFor(last.vehicle);
        if (e) {
          e.eliminated = true;
          e.dnf = true;
          e.standing.dnf = true;
          if (e.vehicle) e.vehicle.raceHold = false;
          this.bus.emit('race:eliminated', { vehicle: e.vehicle, name: e.name });
          this._emitToast(`${e.name.toUpperCase()} ELIMINATED`, HEX.popRed, 2400);
        }
      }
    }
  }

  _updateTargetRule(dt, get, target, label) {
    for (const e of this.entries) {
      if (e.finished || e.dnf) continue;
      if (get(e) >= target) {
        this._finishEntry(e, this.clock);
        this._emitToast(`${e.name.toUpperCase()} WINS — ${target} ${label}`, HEX.popLime, 2800);
        for (const o of this.entries) {
          if (o !== e && !o.finished) { o.dnf = true; o.standing.dnf = true; }
        }
        return;
      }
    }
  }

  _updateTimedScore(dt, get, target, duration) {
    const left = duration - this.clock;
    if (left <= 5.2) {
      const tick = Math.max(0, Math.ceil(left));
      if (tick !== this._elimWarned) {
        this._elimWarned = tick;
        if (tick > 0) { _pCountdown.n = tick; this.bus.emit(EV.COUNTDOWN, _pCountdown); }
      }
    }
    for (const e of this.entries) {
      if (e.finished || e.dnf) continue;
      if (get(e) >= target) {
        this._finishEntry(e, this.clock);
        this._emitToast(`TARGET BEATEN — ${Math.round(get(e))}`, HEX.popLime, 2800);
      }
    }
    if (this.clock >= duration) {
      for (const e of this.entries) if (!e.finished) this._finishEntry(e, this.clock);
    }
  }

  _updateTraps(dt) {
    for (const e of this.entries) {
      if (e.finished || e.dnf) continue;
      const v = e.vehicle;
      if (!v) continue;
      for (let i = e.trapsHit; i < this._traps.length; i++) {
        const trap = this._traps[i];
        if (e.progress < trap.s || e.progressPrev >= trap.s) break;
        const kmh = (v.speed || 0) * KMH;
        e.trapTotal += kmh;
        e.trapsHit = i + 1;
        trap.best = Math.max(trap.best, kmh);
        if (v.isPlayer) {
          this._emitToast(`TRAP ${e.trapsHit}/${this._traps.length} — ${kmh.toFixed(0)} km/h  (${Math.round(e.trapTotal)})`,
            HEX.popCyan, 1800);
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Results
  // -------------------------------------------------------------------------

  _finishRace(abandoned) {
    if (this.phase === 'idle' || this.phase === 'finished') return;
    this.phase = 'finished';
    this._releaseHold();

    const order = this.entries.slice().sort((a, b) => {
      if (a.finished !== b.finished) return a.finished ? -1 : 1;
      if (a.finished && b.finished) return a.finishTime - b.finishTime;
      if (a.eliminated !== b.eliminated) return a.eliminated ? 1 : -1;
      return b.progress - a.progress;
    });

    const rows = [];
    for (let i = 0; i < order.length; i++) {
      const e = order[i];
      e.position = i + 1;
      e.standing.position = i + 1;
      rows.push({
        position: i + 1,
        name: e.name,
        vehicle: e.vehicle,
        isPlayer: !!(e.vehicle && e.vehicle.isPlayer),
        time: e.finished ? e.finishTime : 0,
        gap: e.finished && order[0].finished ? e.finishTime - order[0].finishTime : 0,
        bestLap: e.bestLap,
        lapTimes: e.lapTimes.slice(),
        laps: e.lapsDone,
        topSpeed: e.topSpeed,
        topSpeedKmh: e.topSpeed * KMH,
        driftScore: Math.round(e.driftScore),
        stuntScore: Math.round(e.stuntScore),
        airTime: e.airTime,
        takedowns: e.takedowns,
        propsSmashed: e.propsSmashed,
        damageDealt: e.damageDealt,
        trapTotal: Math.round(e.trapTotal),
        missedCheckpoints: e.missed,
        finished: e.finished,
        dnf: e.dnf && !e.finished,
        eliminated: e.eliminated,
      });
    }

    // Photo finish: two cars inside a tenth is closer than a frame can resolve,
    // which is exactly why the crossing times are interpolated sub-frame.
    let photo = false;
    if (rows.length > 1 && rows[0].finished && rows[1].finished) {
      photo = (rows[1].time - rows[0].time) < 0.12;
    }

    this.results = {
      event: this.event,
      eventId: this.event.id,
      eventName: this.event.name,
      type: this.event.type,
      route: this.event.route,
      laps: this.laps,
      abandoned: !!abandoned,
      photoFinish: photo,
      totalTime: rows[0] ? rows[0].time : 0,
      results: rows,
      rows,
    };

    if (photo) this._emitToast('PHOTO FINISH', HEX.popMagenta, 3200);
    const win = rows.find((r) => r.isPlayer);
    if (win && !abandoned) {
      this._emitToast(
        win.finished ? `FINISHED ${ordinal(win.position)}  ${formatTime(win.time)}` : 'DID NOT FINISH',
        win.position === 1 ? HEX.popLime : HEX.popYellow, 4000);
    }

    this.bus.emit(EV.RACE_FINISH, this.results);

    this._clearGates();
    if (this.discoverables) this.discoverables.setVisible(true);
    this.phase = 'idle';
  }

  // -------------------------------------------------------------------------
  // Gates
  // -------------------------------------------------------------------------

  _sharedBannerMaterial() {
    if (!this._bannerMat) {
      this._bannerMat = createToonMaterial({
        color: COL.cloudLit, vertexColors: true, side: THREE.DoubleSide,
        steps: 3, rimStrength: 0.5, roughness: 0.85,
        wind: 0.55, windScale: 1.6, cache: false,
      });
    }
    return this._bannerMat;
  }

  _sharedLineMaterial() {
    if (!this._lineMat) {
      this._lineMat = createToonMaterial({
        color: COL.roadLineWarn, steps: 2, rimStrength: 0.2,
        roughness: 0.95, cache: false,
      });
      // The stripe is painted ON the tarmac; the offset keeps it off the
      // z-fighting knife-edge without floating it above the surface.
      this._lineMat.polygonOffset = true;
      this._lineMat.polygonOffsetFactor = -6;
      this._lineMat.polygonOffsetUnits = -6;
    }
    return this._lineMat;
  }

  _archGeometry(span, isFinish) {
    const key = `${Math.round(span)}|${isFinish ? 1 : 0}`;
    let g = this._archGeo.get(key);
    if (!g) { g = buildToriiGeometry(Math.round(span), isFinish); this._archGeo.set(key, g); }
    return g;
  }

  _bannerGeometry(span, isFinish) {
    const key = `${Math.round(span)}|${isFinish ? 1 : 0}`;
    let g = this._bannerGeo.get(key);
    if (!g) { g = buildBannerGeometry(Math.round(span), isFinish); this._bannerGeo.set(key, g); }
    return g;
  }

  _buildGates() {
    this._clearGates();
    if (!this.scene || !this.track) return;

    const track = this.track;
    const list = [];
    for (const cp of track.checkpoints) list.push({ cp, isFinish: false });
    // The line itself: one gate on a circuit, two on a point-to-point.
    list.push({ cp: track._makeCheckpoint(-1, track.loop ? 0 : track.finishS - 0.5), isFinish: true });
    if (!track.loop) list.push({ cp: track._makeCheckpoint(-2, track.startS), isFinish: true });

    for (const item of list) {
      const gate = this._makeGate(item.cp, item.isFinish);
      this._gates.push(gate);
      this.gateGroup.add(gate.root);
    }

    if (!this._rippleGeo) this._rippleGeo = new THREE.RingGeometry(0.86, 1.0, 44);
    while (this._ripples.length < 6) {
      const mat = new THREE.MeshBasicMaterial({
        color: COL.popCyan, transparent: true, opacity: 0,
        depthWrite: false, side: THREE.DoubleSide, fog: false,
      });
      const mesh = new THREE.Mesh(this._rippleGeo, mat);
      mesh.visible = false;
      mesh.frustumCulled = false;
      mesh.renderOrder = 6;
      this.gateGroup.add(mesh);
      this._ripples.push({ mesh, mat, life: 0, span: 6 });
    }
  }

  _makeGate(cp, isFinish) {
    const span = clamp(cp.width + 2.4, 7, 20);
    const archGeo = this._archGeometry(span, isFinish);
    const archMat = createToonMaterial({
      color: COL.cloudLit, vertexColors: true, steps: 3,
      rimStrength: 0.75, rimColor: isFinish ? COL.popCyan : COL.sunWarm,
      roughness: 0.72, emissive: isFinish ? COL.popCyan : COL.popYellow,
      emissiveIntensity: 0, cache: false,
    });
    const arch = new THREE.Mesh(archGeo, archMat);
    arch.castShadow = true;
    arch.receiveShadow = true;
    arch.name = 'checkpointGate';
    attachOutline(arch, {
      color: isFinish ? COL.popViolet : COL.roofRust,
      outlineWidth: 0.03, outlineRel: 0.045, outlineMaxWorld: 0.16,
    });

    const banner = new THREE.Mesh(this._bannerGeometry(span, isFinish), this._sharedBannerMaterial());
    banner.position.set(0, GATE_HEIGHT * 0.66 - 1.5, 0);
    banner.castShadow = false;

    const lineGeo = new THREE.PlaneGeometry(cp.width, 1.7);
    lineGeo.rotateX(-Math.PI * 0.5);
    const line = new THREE.Mesh(lineGeo, this._sharedLineMaterial());
    line.position.y = 0.06;
    line.receiveShadow = false;

    const root = new THREE.Group();
    root.add(arch, banner, line);
    root.position.copy(cp.position);
    // The gate stands square across the road: local +X spans it, local -Z is
    // the direction of travel, so makeBasis takes the *backward* vector.
    _v3b.copy(cp.forward);
    _v3c.crossVectors(_v3b, _up).normalize();
    _v3a.copy(_v3b).negate();
    _mat4.makeBasis(_v3c, _up, _v3a);
    root.quaternion.setFromRotationMatrix(_mat4);

    return {
      cp, isFinish, root, arch, archMat, banner, line, lineGeo,
      flash: 0, span,
    };
  }

  _triggerGate(index, entry) {
    // Only the player's own passes light the world up; a pack of AI cars
    // strobing every gate would be noise.
    if (entry && entry.vehicle && entry.vehicle.isPlayer === false) return;
    let gate = null;
    for (const g of this._gates) {
      if (index < 0 ? g.isFinish : g.cp.index === index) { gate = g; break; }
    }
    if (!gate) return;
    gate.flash = 1;

    for (const r of this._ripples) {
      if (r.life > 0) continue;
      r.life = 1;
      r.span = gate.span;
      r.mesh.visible = true;
      r.mesh.position.copy(gate.root.position);
      r.mesh.position.y += GATE_HEIGHT * 0.42;
      r.mesh.quaternion.copy(gate.root.quaternion);
      r.mat.color.copy(gate.isFinish ? COL.popCyan : COL.popYellow);
      break;
    }

    if (this.audio && this.audio.play) {
      this.audio.play(gate.isFinish ? 'lapChime' : 'checkpoint', { position: gate.root.position });
    }
    if (this.particles && this.particles.emit) {
      this.particles.emit('confetti', {
        position: gate.root.position, count: 18, spread: gate.span * 0.5, life: 1.4,
      });
    }
  }

  _updateGateFx(dt) {
    for (let i = 0; i < this._gates.length; i++) {
      const g = this._gates[i];
      if (g.flash <= 0) continue;
      g.flash = Math.max(0, g.flash - dt * 1.8);
      // Ease out of the flash on a curve so it reads as a pulse, not a switch.
      g.archMat.emissiveIntensity = g.flash * g.flash * 1.5;
    }
    for (let i = 0; i < this._ripples.length; i++) {
      const r = this._ripples[i];
      if (r.life <= 0) continue;
      r.life = Math.max(0, r.life - dt * 1.5);
      const grow = (1 - r.life);
      const s = r.span * (0.35 + grow * 1.15);
      r.mesh.scale.set(s, s, s);
      r.mat.opacity = r.life * r.life * 0.85;
      if (r.life <= 0) r.mesh.visible = false;
    }
  }

  _clearGates() {
    for (const g of this._gates) {
      this.gateGroup.remove(g.root);
      g.archMat.dispose();
      g.lineGeo.dispose();
      g.root.clear();
    }
    this._gates.length = 0;
    for (const r of this._ripples) { r.life = 0; r.mesh.visible = false; }
  }

  // -------------------------------------------------------------------------
  // Bus wiring
  // -------------------------------------------------------------------------

  _installListeners() {
    const on = (name, fn) => this._unsub.push(this.bus.on(name, fn));

    on(EV.TAKEDOWN, (p) => {
      if (!p) return;
      const e = this._entryFor(p.attacker);
      if (e) {
        e.takedowns++;
        e.stuntScore += 5000;
        if (this.phase === 'running' && e.vehicle && e.vehicle.isPlayer) {
          this._emitToast(`TAKEDOWN  ${e.takedowns}`, HEX.popMagenta, 1800);
        }
      }
    });

    on(EV.PROP_DESTROYED, (p) => {
      if (!p || !p.point) return;
      if (this.discoverables) this.discoverables.notifyPropDestroyed(p.point);
      if (this.phase !== 'running') return;
      // No attacker in the payload by contract, so the smash is attributed to
      // whoever was close enough to have caused it.
      const e = this._nearestEntry(p.point, 14);
      if (!e) return;
      e.propsSmashed++;
      e.stuntScore += 400;
      if (this.event.type === 'crashJunction') {
        const r = this.event.radius || 80;
        if (this._junction.distanceToSquared(p.point) < r * r) e.damageDealt++;
      }
    });

    on(EV.CAR_AIRBORNE, (p) => {
      const e = this._entryFor(p && p.vehicle);
      if (!e || !p.vehicle || !p.vehicle.position) return;
      e.airborne = true;
      e.takeoff.copy(p.vehicle.position);
    });

    on(EV.CAR_LANDED, (p) => {
      if (!p || !p.vehicle) return;
      const e = this._entryFor(p.vehicle);
      const land = p.point || p.vehicle.position;
      if (e) {
        e.airTime += p.airTime || 0;
        e.stuntScore += (p.airTime || 0) * 900;
        if (e.airborne && land) {
          e.landing.copy(land);
          if (e.vehicle && e.vehicle.isPlayer && this.discoverables) {
            this.discoverables.notifyLanding(e.takeoff, e.landing);
          }
        }
        e.airborne = false;
      } else if (this.discoverables && p.vehicle.isPlayer) {
        this.discoverables.notifyLanding(this._freeTakeoff, land);
      }
    });

    // Free-roam jumps are tracked even with no event running.
    this._freeTakeoff = new THREE.Vector3();
    on(EV.CAR_AIRBORNE, (p) => {
      if (this.phase !== 'idle') return;
      if (p && p.vehicle && p.vehicle.isPlayer && p.vehicle.position) {
        this._freeTakeoff.copy(p.vehicle.position);
      }
    });

    on(EV.CAR_IMPACT, (p) => {
      if (this.phase !== 'running' || !p) return;
      if (this.event.type !== 'crashJunction') return;
      const e = this._entryFor(p.vehicle);
      if (!e || !p.point) return;
      const r = this.event.radius || 80;
      if (this._junction.distanceToSquared(p.point) < r * r && (p.severity || 0) > 0.35) {
        e.damageDealt += 1;
      }
    });
  }

  _entryFor(vehicle) {
    if (!vehicle) return null;
    for (const e of this.entries) if (e.vehicle === vehicle) return e;
    return null;
  }

  _nearestEntry(point, maxDist) {
    let best = null, bd = maxDist * maxDist;
    for (const e of this.entries) {
      const v = e.vehicle;
      if (!v || !v.position) continue;
      const d = v.position.distanceToSquared(point);
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }

  _playerVehicle() {
    for (const v of this.vehicles) if (v && v.isPlayer) return v;
    return this.vehicles[0] || null;
  }

  _syncStanding(e) {
    const st = e.standing;
    st.lap = clamp(e.lapsDone + 1, 1, this.laps);
    st.progress = e.progress;
    st.time = e.finished ? e.finishTime : this.clock;
    st.best = e.bestLap;
    st.finished = e.finished;
    st.dnf = e.dnf;
    st.name = e.name;
    st.wrongWay = e.wrongWay;
    st.missed = e.missed;
  }

  _updateStandingsOrder() {
    const list = this.standings;      // sorts and numbers in place
    for (let i = 0; i < list.length; i++) {
      const e = this._entryFor(list[i].vehicle);
      if (e) e.position = i + 1;
    }
  }

  _emitToast(text, color, ms) {
    _pToast.text = text;
    _pToast.icon = '';
    _pToast.color = color || HEX.popYellow;
    _pToast.ms = ms || 2000;
    this.bus.emit(EV.UI_TOAST, _pToast);
  }

  // -------------------------------------------------------------------------

  dispose() {
    for (const u of this._unsub) { try { u(); } catch { /* already gone */ } }
    this._unsub.length = 0;
    this._clearGates();
    for (const g of this._archGeo.values()) g.dispose();
    for (const g of this._bannerGeo.values()) g.dispose();
    this._archGeo.clear();
    this._bannerGeo.clear();
    for (const r of this._ripples) { r.mesh.geometry = null; r.mat.dispose(); }
    this._ripples.length = 0;
    if (this._rippleGeo) this._rippleGeo.dispose();
    if (this._bannerMat) this._bannerMat.dispose();
    if (this._lineMat) this._lineMat.dispose();
    if (this.gateGroup && this.gateGroup.parent) this.gateGroup.parent.remove(this.gateGroup);
    for (const t of this._tracks.values()) t.dispose();
    this._tracks.clear();
    if (this.discoverables) this.discoverables.dispose();
    this.entries.length = 0;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function compareStandings(a, b) {
  if (a.finished !== b.finished) return a.finished ? -1 : 1;
  if (a.finished && b.finished) return a.time - b.time;
  if (a.dnf !== b.dnf) return a.dnf ? 1 : -1;
  return b.progress - a.progress;
}

export function formatTime(t) {
  if (!(t > 0)) return '--:--.--';
  const m = Math.floor(t / 60);
  const s = t - m * 60;
  return `${m}:${s < 10 ? '0' : ''}${s.toFixed(2)}`;
}

function ordinal(n) {
  const s = ['th', 'st', 'nd', 'rd'];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

/** Exposed for the test page and the event board: the route behind an event. */
export function trackForEvent(network, eventId) {
  const ev = EVENTS.find((e) => e.id === eventId);
  if (!ev) return null;
  const t = new RouteTrack(network, ev.route);
  return t.valid ? t : null;
}

export { RouteTrack };
export default RaceDirector;
