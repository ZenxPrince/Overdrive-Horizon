/**
 * SCORING — the combo economy.
 *
 * Burnout's banked-vs-at-risk tension, wearing a Ghibli kimono. Everything you
 * earn during a chain sits in an *at-risk* pot with a big number and a shrinking
 * timer over it. Let the timer run out cleanly, or roll to a stop, and the pot
 * banks. Wreck it into a wall and the pot evaporates while the banked total
 * stays untouched. That single rule is what makes the last two seconds of a
 * long chain the most exciting two seconds in the game, so it is implemented
 * literally: `banked` never decreases, `atRisk` is the only thing a crash can
 * take, and `awarded === banked + atRisk + lost` holds exactly, forever.
 *
 * Exactness matters more than it looks. Points are integers end to end: every
 * award is rounded once, on the way in, and continuous earners (drift,
 * wall-ride) keep a fractional carry so a four-second slide contributes the same
 * whole number of points at 120 Hz as it would at 60 Hz. Nothing here ever
 * accumulates a float into a score, so a ten-thousand-event session totals the
 * same on every machine and the results screen adds up to the last digit.
 *
 * The system listens on the bus and, where the world is available, does its own
 * near-miss detection — the vehicle cannot know that a wall it *didn't* hit was
 * a wall it *nearly* hit, and threading a market arcade at 200 km/h has to pay.
 */

import * as THREE from 'three';
import { bus as globalBus, EV } from '../core/events.js';
import { Settings as globalSettings } from '../core/settings.js';
import { clamp, clamp01, smoothstep } from '../core/rng.js';

const RAD2DEG = 180 / Math.PI;

/** Extra event names this system owns. Others are canonical, from `EV`. */
export const EV_BOOST_CHARGE = 'boost:charge';
export const EV_COMBO_END = 'combo:end';
export const EV_COMBO_START = 'combo:start';

/** Score buckets. `breakdown().categories` has exactly these keys. */
export const SCORE_CATEGORIES = [
  'drift', 'air', 'trick', 'nearMiss', 'wallRide',
  'takedown', 'smash', 'speedTrap', 'cleanLap', 'award',
];

/**
 * Tuning. Every number here is a feel decision, not an implementation detail —
 * they are gathered so the whole economy can be re-balanced in one place.
 */
export const SCORE_TUNING = {
  // --- drift ---------------------------------------------------------------
  driftRate: 260,          // pts/s at the ideal angle, full speed, x1 multiplier
  driftMinSpeed: 5,        // m/s below which a slide is just a parking manoeuvre
  driftFlowGain: 0.06,     // per second of sustained slide, capped by driftFlowMax
  driftFlowMax: 8,
  driftLinkWindow: 0.9,    // s between slides that still counts as one run
  driftLinkBonus: 140,     // per link, multiplied by the link index
  driftMinRun: 0.4,        // shorter than this was a twitch, not a drift
  driftStale: 1.5,         // s without a drift event ⇒ assume the slide ended

  // --- air -----------------------------------------------------------------
  airTimeRate: 120,        // pts for 1 s of air…
  airTimeExp: 1.3,         // …growing superlinearly, so big jumps feel big
  airDistRate: 14,         // pts per horizontal metre covered airborne
  airHeightRate: 25,       // pts per metre of altitude gained over the takeoff
  airCleanBonus: 0.45,     // fraction added for landing on the wheels
  airMinTime: 0.5,
  trickPer360: 900,
  trickMinDeg: 140,        // below this it was a wobble, not a trick

  // --- near miss -----------------------------------------------------------
  nearMissBase: 110,
  nearMissWindow: 1.8,     // s to chain the next one
  nearMissChainStep: 0.35,
  nearMissChainMax: 3.2,
  nearMissDist: 1.55,      // m from the body centre — the "graze" threshold
  nearMissClear: 2.6,      // m it must re-open past to complete the miss
  nearMissCarDist: 3.7,    // m car-to-car
  nearMissMinSpeed: 17,    // m/s — slow proximity is parking, not bravery
  nearMissProbeHz: 30,

  // --- wall ride -----------------------------------------------------------
  wallRideRate: 230,
  wallRideMinSpeed: 13,
  wallRideHold: 0.32,      // s a scrape event keeps the ride alive
  wallRideMinRun: 0.35,

  // --- takedown / smash / traps -------------------------------------------
  takedownBase: 1500,
  takedownChainStep: 600,
  takedownWindow: 8,
  smashWindow: 1.6,
  smashChainStep: 0.28,
  smashChainMax: 4.2,
  smashDefault: 40,
  speedTrapRate: 6,        // pts per km/h through the trap
  cleanLapBase: 2500,

  // --- combo ---------------------------------------------------------------
  comboDecay: 4.2,         // s of nothing before the pot banks
  comboDecayMin: 2.6,      // …squeezed as the chain grows, so it stays tense
  comboDecayPerEvent: 0.055,
  comboStopSpeed: 2.5,     // m/s — rolling to a halt cashes out
  comboStopTime: 1.1,
  multStep: 0.25,          // exactly representable ⇒ base*mult never drifts
  multMax: 10,
  crashSeverity: 0.42,     // `car:impact` severity that kills a chain
  crashSpeed: 17,          // …or this closing speed, if severity is absent
  goldenPot: 25000,
};

/** How much boost bar (0..1) each thing pays out. Consumed by the vehicle. */
export const BOOST_YIELD = {
  driftPerSecond: 0.10,
  wallRidePerSecond: 0.12,
  airPerSecond: 0.03,
  nearMiss: 0.05,
  takedown: 0.5,
  smash: 0.02,
  speedTrap: 0.25,
  cleanLap: 1.0,
  award: 0.15,
};

/**
 * Named awards. Each fires at most once per combo chain, so a long chain reads
 * as an escalating story rather than the same banner eight times.
 */
export const AWARDS = {
  sunsetSlide:     { name: 'SUNSET SLIDE',     points: 1000, tier: 2 },
  teaCeremony:     { name: 'TEA CEREMONY',     points: 1500, tier: 3 },
  blossomStorm:    { name: 'BLOSSOM STORM',    points: 1200, tier: 2 },
  lanternFestival: { name: 'LANTERN FESTIVAL', points: 2000, tier: 3 },
  fruitSalad:      { name: 'FRUIT SALAD',      points: 900,  tier: 1 },
  marketDay:       { name: 'MARKET DAY',       points: 1400, tier: 2 },
  windTunnel:      { name: 'WIND TUNNEL',      points: 1100, tier: 2 },
  cliffhanger:     { name: 'CLIFFHANGER',      points: 1600, tier: 3 },
  rooftopRunner:   { name: 'ROOFTOP RUNNER',   points: 1800, tier: 3 },
  heronFlight:     { name: 'HERON FLIGHT',     points: 2400, tier: 4 },
  paperCrane:      { name: 'PAPER CRANE',      points: 2200, tier: 3 },
  emberRush:       { name: 'EMBER RUSH',     points: 2500, tier: 4 },
  typhoon:         { name: 'TYPHOON',          points: 3000, tier: 4 },
  streetRonin:     { name: 'STREET RONIN',     points: 2600, tier: 4 },
  goldenHour:      { name: 'GOLDEN HOUR',      points: 3500, tier: 5 },
  bulletTrain:     { name: 'BULLET TRAIN',     points: 1900, tier: 3 },
  cleanSweep:      { name: 'CLEAN SWEEP',      points: 1500, tier: 3 },
};

/**
 * The drift payoff curve, normalised to 1 at its peak.
 *
 * Peaks at ~41°, which is where a car looks its best on camera: enough angle to
 * read as a slide from any chase distance, not so much that the nose has left
 * the corner. Past 45° it falls away hard and is worth almost nothing beyond
 * 90°, because a full spin must never be the optimal way to farm points. Below
 * ~7° a car is just cornering.
 *
 * @param {number} deg  absolute slip angle in degrees
 * @returns {number} 0..1
 */
export function driftAngleFactor(deg) {
  const a = Math.abs(deg);
  if (a <= 7) return 0;
  const rise = smoothstep(7, 42, a);
  const fall = 1 - 0.95 * smoothstep(38, 96, a);
  return rise * fall;
}

/** Speed weighting shared by drift and wall-ride. 0 below walking pace. */
export function speedFactor(mps) {
  const f = smoothstep(5, 30, mps);
  return f * (1 + clamp01((mps - 30) / 70) * 0.7);
}

/**
 * Accept a slip angle in either unit. Radians is the contract, but a slip angle
 * beyond ~3.3 rad (190°) is meaningless, so anything larger is degrees.
 */
function toDegrees(a) {
  if (!Number.isFinite(a)) return 0;
  const abs = Math.abs(a);
  return abs > 3.3 ? abs : abs * RAD2DEG;
}

const BEST_SETTINGS_KEY = 'scoreBests';
const BEST_STORE_KEY = 'sunsetrunners.bests';
const BEST_FIELDS = [
  'score', 'run', 'combo', 'multiplier', 'driftTime', 'driftPoints',
  'airTime', 'airDistance', 'jumpHeight', 'smashChain', 'takedownChain',
  'speedTrapKmh', 'trickDegrees',
];

// --- module scratch: nothing below allocates once the system is constructed --
const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q0 = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
const _hit = {
  hit: false, point: new THREE.Vector3(), normal: new THREE.Vector3(),
  distance: 0, surface: 0, object: null,
};
const MAX_TRACKED_CARS = 24;

export class ScoreSystem {
  /**
   * @param {object} o
   * @param {import('../core/events.js').EventBus} [o.bus]
   * @param {object}  [o.settings]  Settings-shaped store for personal bests
   * @param {object}  [o.world]     for self-detected near misses (else taken from state)
   * @param {any[]}   [o.vehicles]  for car-to-car near misses (else taken from state)
   * @param {object}  [o.subject]   the vehicle being scored (else the first player)
   * @param {boolean} [o.detect]    run our own near-miss probes
   */
  constructor({
    bus = globalBus, settings = globalSettings, world = null, vehicles = null,
    subject = null, detect = true, tuning = null, persist = true,
  } = {}) {
    this.bus = bus;
    this.settings = settings;
    this.persist = persist;
    this.T = tuning ? { ...SCORE_TUNING, ...tuning } : SCORE_TUNING;
    this.subject = subject;
    this._world = world;
    this._vehicles = vehicles;
    this.detectNearMiss = detect;

    // --- the money -----------------------------------------------------------
    this._banked = 0;
    this._risk = 0;
    this.awarded = 0;   // every point ever handed out this session
    this.lost = 0;      // …and the ones a crash took back
    this._combo = 0;
    this._multiplier = 1;
    this._comboTimer = 0;
    this._comboStart = 0;
    this.peakMultiplier = 1;
    this.longestCombo = 0;
    this.biggestPot = 0;

    this._catBanked = Object.create(null);
    this._catRisk = Object.create(null);
    this._catCount = Object.create(null);
    for (const k of SCORE_CATEGORIES) {
      this._catBanked[k] = 0; this._catRisk[k] = 0; this._catCount[k] = 0;
    }

    // --- runs ----------------------------------------------------------------
    this._drift = {
      open: false, sliding: false, t: 0, gap: 0, points: 0, links: 0,
      carry: 0, peak: 0, angle: 0, speed: 0, since: 0,
    };
    this._wall = { open: false, t: 0, hold: 0, points: 0, carry: 0, speed: 0 };
    this._air = {
      open: false, t: 0, from: new THREE.Vector3(), peakY: 0, dist: 0,
      yaw: 0, pitch: 0, roll: 0, speed: 0, tracking: false,
    };
    this._prevQuat = new THREE.Quaternion();

    this._smashChain = 0;
    this._smashTimer = 0;
    this._smashKinds = Object.create(null);
    this._nmChain = 0;
    this._nmTimer = 0;
    this._tdChain = 0;
    this._tdTimer = 0;
    this._lapDirty = false;
    this._stopTimer = 0;

    // --- near-miss detection state ------------------------------------------
    this._probeAcc = 0;
    this._grazeL = { open: false, min: 99, speed: 0, px: 0, py: 0, pz: 0 };
    this._grazeR = { open: false, min: 99, speed: 0, px: 0, py: 0, pz: 0 };
    this._carOpen = new Uint8Array(MAX_TRACKED_CARS);
    this._carMin = new Float32Array(MAX_TRACKED_CARS);
    this._selfEmit = false;

    // --- boost economy -------------------------------------------------------
    this.boostCharge = 0;      // pull-based: read with takeBoostCharge()
    this._boostPending = 0;    // push-based: coalesced into 'boost:charge'
    this._boostTimer = 0;

    // --- presentation --------------------------------------------------------
    this.awards = [];
    this.lastAward = null;
    this.elapsed = 0;
    this._granting = false;
    this._closing = false;
    this._awardsThisCombo = new Set();

    // Ring of pre-built payloads: emitting must never allocate, and a listener
    // that stashes the payload for one frame still sees valid data.
    this._ring = [];
    for (let i = 0; i < 12; i++) {
      this._ring.push({
        vehicle: null, kind: '', amount: 0, base: 0, combo: 0, multiplier: 1,
        point: new THREE.Vector3(), name: '', id: '', tier: 0, chain: 0,
        duration: 0, total: 0, banked: 0, atRisk: 0, category: '',
      });
    }
    this._ringI = 0;
    this._boostEvent = { vehicle: null, amount: 0, total: 0, source: '' };
    this._comboEvent = {
      vehicle: null, clean: true, amount: 0, lost: 0, banked: 0,
      combo: 0, multiplier: 1, duration: 0,
    };
    this._nmEvent = {
      vehicle: null, other: null, distance: 0, speed: 0,
      point: new THREE.Vector3(),
    };

    this.bests = this._loadBests();
    this._bestsDirty = false;
    this._saveTimer = 0;

    this._off = [];
    this._bind();
  }

  // ==========================================================================
  // Public surface
  // ==========================================================================

  /** Running total the HUD shows: what you have plus what you stand to lose. */
  get score() { return this._banked + this._risk; }
  /** Points a crash can no longer touch. Monotonically non-decreasing. */
  get banked() { return this._banked; }
  /** The pot riding on the current chain. */
  get atRisk() { return this._risk; }
  /** Scoring actions in the current chain. */
  get combo() { return this._combo; }
  /** 1..multMax, in exact 0.25 steps. */
  get multiplier() { return this._multiplier; }
  /** 0..1 — how much of the decay window is left. Drives the HUD ring. */
  get comboFraction() {
    if (this._combo <= 0) return 0;
    const w = this._comboWindow();
    return w > 0 ? clamp01(this._comboTimer / w) : 0;
  }
  get comboSeconds() { return Math.max(0, this._comboTimer); }
  get driftPoints() { return this._drift.open ? this._drift.points : 0; }
  get driftSeconds() { return this._drift.open ? this._drift.t : 0; }
  get airborne() { return this._air.open; }

  /**
   * Boost the vehicle has earned but not yet collected, as a 0..1 fraction of
   * its bar. Pull it once per frame; it resets to zero on read.
   */
  takeBoostCharge() {
    const c = this.boostCharge;
    this.boostCharge = 0;
    return c;
  }

  /** Per-category totals for the results screen. Allocates — never call per frame. */
  breakdown() {
    const categories = Object.create(null);
    const pending = Object.create(null);
    const counts = Object.create(null);
    let sum = 0;
    for (const k of SCORE_CATEGORIES) {
      categories[k] = this._catBanked[k];
      pending[k] = this._catRisk[k];
      counts[k] = this._catCount[k];
      sum += this._catBanked[k];
    }
    return {
      total: this.score,
      banked: this._banked,
      atRisk: this._risk,
      lost: this.lost,
      awarded: this.awarded,
      categories, pending, counts,
      categorySum: sum,
      combo: this._combo,
      multiplier: this._multiplier,
      peakMultiplier: this.peakMultiplier,
      longestCombo: this.longestCombo,
      biggestPot: this.biggestPot,
      awards: this.awards.slice(),
      bests: { ...this.bests },
      /** The conservation law this system guarantees. Handy in tests + QA. */
      consistent: this.awarded === this._banked + this._risk + this.lost
        && sum === this._banked,
    };
  }

  /** Wipe the session. Called on race start / free-roam restart. */
  reset() {
    this._closing = true;
    this._abortRuns();
    this._closing = false;
    this._banked = 0;
    this._risk = 0;
    this.awarded = 0;
    this.lost = 0;
    this._combo = 0;
    this._multiplier = 1;
    this._comboTimer = 0;
    this.peakMultiplier = 1;
    this.longestCombo = 0;
    this.biggestPot = 0;
    for (const k of SCORE_CATEGORIES) {
      this._catBanked[k] = 0; this._catRisk[k] = 0; this._catCount[k] = 0;
    }
    this.awards.length = 0;
    this.lastAward = null;
    this._awardsThisCombo.clear();
    this._smashChain = 0; this._smashTimer = 0;
    this._nmChain = 0; this._nmTimer = 0;
    this._tdChain = 0; this._tdTimer = 0;
    this._lapDirty = false;
    this.boostCharge = 0;
    this._boostPending = 0;
  }

  /** Cash out and fold the session into the personal bests. */
  endRun() {
    this._endCombo(true);
    if (this.score > this.bests.score) this._setBest('score', this.score);
    if (this.score > this.bests.run) this._setBest('run', this.score);
    this._saveBests();
  }

  setSubject(vehicle) {
    this.subject = vehicle || null;
    if (vehicle && vehicle.quaternion) this._prevQuat.copy(vehicle.quaternion);
  }

  resetBests() {
    this.bests = this._blankBests();
    this._bestsDirty = true;
    this._saveBests();
  }

  // ==========================================================================
  // Frame
  // ==========================================================================

  update(dt, state) {
    if (!(dt > 0)) return;
    if (state) {
      if (state.paused) return;
      if (!this._world && state.world) this._world = state.world;
      if (!this._vehicles && state.vehicles) this._vehicles = state.vehicles;
      if (!this.subject && state.players && state.players.length) {
        const p = state.players[0];
        if (p && p.vehicle) this.setSubject(p.vehicle);
      }
    }
    this.elapsed += dt;

    this._trackAir(dt);
    this._tickDrift(dt);
    this._tickWall(dt);

    // Chain windows expire whether or not anything else is happening.
    if (this._smashTimer > 0 && (this._smashTimer -= dt) <= 0) this._resetSmashChain();
    if (this._nmTimer > 0 && (this._nmTimer -= dt) <= 0) this._nmChain = 0;
    if (this._tdTimer > 0 && (this._tdTimer -= dt) <= 0) this._tdChain = 0;

    if (this.detectNearMiss) this._probe(dt);

    this._tickCombo(dt);
    this._flushBoost(dt);

    if (this._bestsDirty) {
      this._saveTimer += dt;
      if (this._saveTimer > 3) this._saveBests();
    }
  }

  dispose() {
    this.endRun();
    for (const off of this._off) {
      try { off(); } catch { /* already detached */ }
    }
    this._off.length = 0;
    this.subject = null;
    this._world = null;
    this._vehicles = null;
  }

  // ==========================================================================
  // Bus wiring
  // ==========================================================================

  _bind() {
    const b = this.bus;
    if (!b || !b.on) return;
    const on = (name, fn) => this._off.push(b.on(name, fn));

    on(EV.CAR_DRIFT, (e) => this._onDrift(e));
    on(EV.CAR_AIRBORNE, (e) => this._onAirborne(e));
    on(EV.CAR_LANDED, (e) => this._onLanded(e));
    on(EV.CAR_IMPACT, (e) => this._onImpact(e));
    on(EV.CAR_SCRAPE, (e) => this._onScrape(e));
    on('wallride', (e) => this._onScrape(e));
    on(EV.CAR_WRECKED, (e) => this._onWrecked(e));
    on(EV.CAR_RESET, (e) => this._onWrecked(e));
    on(EV.NEAR_MISS, (e) => this._onNearMissEvent(e));
    on(EV.TAKEDOWN, (e) => this._onTakedown(e));
    on(EV.PROP_DESTROYED, (e) => this._onSmash(e));
    on('speedtrap', (e) => this._onSpeedTrap(e));
    on('speed:trap', (e) => this._onSpeedTrap(e));
    on(EV.LAP, (e) => this._onLap(e));
    on(EV.RACE_START, () => { this.reset(); this._lapDirty = false; });
    on(EV.RACE_FINISH, () => this.endRun());
  }

  /**
   * Is this event about the car we are scoring? A named subject wins; failing
   * that we score anything that has not explicitly declared itself an AI, so a
   * lone-vehicle test harness or an early build still produces numbers.
   */
  _owns(v) {
    if (v == null) return true;
    if (this.subject) return v === this.subject;
    return v.isPlayer !== false;
  }

  _adopt(v) {
    if (!this.subject && v && v.isPlayer !== false) this.setSubject(v);
  }

  // ==========================================================================
  // Points in
  // ==========================================================================

  /**
   * The one door points come through. `base` is pre-multiplier and integral;
   * the multiplier is an exact 0.25 step, so the product is exact and a single
   * round keeps the ledger in whole numbers.
   */
  _award(category, kind, base, point, fill) {
    const b = Math.max(0, Math.round(base));
    if (b <= 0) return 0;
    const amount = Math.round(b * this._multiplier);
    this._addPoints(category, amount);
    this._catCount[category]++;
    const ev = this._emitScore(kind, amount, b, point, category, fill);
    this._bump();
    return ev.amount;
  }

  /** Silent accumulation, used by the per-second earners. Integers only. */
  _addPoints(category, n) {
    if (!(n > 0)) return;
    this._risk += n;
    this._catRisk[category] += n;
    this.awarded += n;
    if (this._risk > this.biggestPot) this.biggestPot = this._risk;
  }

  _emitScore(kind, amount, base, point, category, fill) {
    const ev = this._ring[this._ringI = (this._ringI + 1) % this._ring.length];
    ev.vehicle = this.subject;
    ev.kind = kind;
    ev.category = category || kind;
    ev.amount = amount;
    ev.base = base;
    ev.combo = this._combo;
    ev.multiplier = this._multiplier;
    ev.name = '';
    ev.id = '';
    ev.tier = 0;
    ev.chain = 0;
    ev.duration = 0;
    ev.total = this.score;
    ev.banked = this._banked;
    ev.atRisk = this._risk;
    if (point && point.isVector3) ev.point.copy(point);
    else if (point) ev.point.set(point.x || 0, point.y || 0, point.z || 0);
    else if (this.subject && this.subject.position) ev.point.copy(this.subject.position);
    else ev.point.set(0, 0, 0);
    if (fill) fill(ev);
    ev.total = this.score;
    ev.banked = this._banked;
    ev.atRisk = this._risk;
    this.bus.emit(EV.SCORE, ev);
    return ev;
  }

  /** One completed scoring action: grow the chain, reset its fuse. */
  _bump() {
    if (this._closing) return;
    if (this._combo === 0) {
      this._comboStart = this.elapsed;
      this._comboEvent.vehicle = this.subject;
      this.bus.emit(EV_COMBO_START, this._comboEvent);
    }
    this._combo++;
    this._multiplier = Math.min(1 + this._combo * this.T.multStep, this.T.multMax);
    if (this._multiplier > this.peakMultiplier) this.peakMultiplier = this._multiplier;
    if (this._combo > this.longestCombo) this.longestCombo = this._combo;
    if (this._combo > this.bests.combo) this._setBest('combo', this._combo);
    if (this._multiplier > this.bests.multiplier) this._setBest('multiplier', this._multiplier);
    this._comboTimer = this._comboWindow();
    if (!this._granting) {
      if (this._multiplier >= 6) this._grant('emberRush');
      if (this._combo >= 25) this._grant('typhoon');
    }
  }

  _comboWindow() {
    const T = this.T;
    return Math.max(T.comboDecayMin, T.comboDecay - this._combo * T.comboDecayPerEvent);
  }

  _charge(kind, amount) {
    if (!(amount > 0)) return;
    this.boostCharge = clamp01(this.boostCharge + amount);
    this._boostPending += amount;
  }

  _flushBoost(dt) {
    this._boostTimer += dt;
    if (this._boostPending <= 0 || this._boostTimer < 0.1) return;
    this._boostTimer = 0;
    this._boostEvent.vehicle = this.subject;
    this._boostEvent.amount = this._boostPending;
    this._boostEvent.total = this.boostCharge;
    this._boostEvent.source = 'score';
    this._boostPending = 0;
    this.bus.emit(EV_BOOST_CHARGE, this._boostEvent);
  }

  // ==========================================================================
  // Awards
  // ==========================================================================

  _grant(id, point) {
    const def = AWARDS[id];
    if (!def || this._awardsThisCombo.has(id)) return false;
    this._awardsThisCombo.add(id);
    this._granting = true;
    const amount = this._award('award', 'award', def.points, point, (ev) => {
      ev.name = def.name;
      ev.id = id;
      ev.tier = def.tier;
    });
    this._granting = false;
    this._charge('award', BOOST_YIELD.award);
    // Rare + discrete: a results-screen record, never a per-frame allocation.
    if (this.awards.length < 64) {
      this.awards.push({ id, name: def.name, tier: def.tier, points: amount, at: this.elapsed });
    }
    this.lastAward = def.name;
    return true;
  }

  // ==========================================================================
  // Drift
  // ==========================================================================

  _onDrift(e) {
    if (!e || !this._owns(e.vehicle)) return;
    this._adopt(e.vehicle);
    const d = this._drift;
    if (e.active === false) {
      d.sliding = false;
      d.gap = 0;
      return;
    }
    d.angle = toDegrees(e.angleDeg !== undefined ? e.angleDeg : e.angle);
    d.speed = e.speed !== undefined ? e.speed
      : (e.vehicle && e.vehicle.speed) || (this.subject && this.subject.speed) || 0;
    d.since = 0;
    if (!d.open) {
      d.open = true; d.t = 0; d.points = 0; d.links = 0; d.carry = 0; d.peak = 0;
    } else if (!d.sliding) {
      // Caught it again through the transition — that is a link, not a new run.
      d.links++;
      const bonus = Math.round(this.T.driftLinkBonus * d.links * this._multiplier);
      d.points += bonus;
      this._addPoints('drift', bonus);
    }
    d.sliding = true;
    d.gap = 0;
  }

  _tickDrift(dt) {
    const d = this._drift;
    if (!d.open) return;
    const T = this.T;
    const v = this.subject;

    // Prefer live telemetry: an edge-triggered emitter would otherwise leave us
    // scoring a stale angle for the whole slide.
    if (v) {
      if (v.drifting === false && d.sliding) { d.sliding = false; d.gap = 0; }
      if (v.drifting && v.driftAngle !== undefined) d.angle = toDegrees(v.driftAngle);
      if (v.speed !== undefined) d.speed = v.speed;
    }
    d.since += dt;
    if (d.sliding && !v && d.since > T.driftStale) { d.sliding = false; d.gap = 0; }

    if (d.sliding) {
      d.t += dt;
      const af = driftAngleFactor(d.angle);
      if (af > d.peak) d.peak = af;
      // Nothing accrues until the slide has held for a moment: a flick of
      // oversteer out of every corner should not print money. Gating the
      // *accrual* rather than the payout keeps the ledger honest — every point
      // that enters the pot is announced by exactly one score event.
      if (d.speed >= T.driftMinSpeed && d.t >= T.driftMinRun) {
        const flow = 1 + Math.min(d.t, T.driftFlowMax) * T.driftFlowGain;
        const rate = T.driftRate * af * speedFactor(d.speed) * flow * this._multiplier;
        d.carry += rate * dt;
        const whole = Math.floor(d.carry);
        if (whole > 0) {
          d.carry -= whole;
          d.points += whole;
          this._addPoints('drift', whole);
        }
        this._charge('drift', BOOST_YIELD.driftPerSecond * af * dt);
      }
      if (this._combo > 0) this._comboTimer = this._comboWindow();
      if (d.t >= 6) this._grant('sunsetSlide');
      if (d.links >= 3) this._grant('teaCeremony');
    } else {
      d.gap += dt;
      if (d.gap > T.driftLinkWindow) this._finishDrift();
    }
  }

  _finishDrift() {
    const d = this._drift;
    if (!d.open) return;
    const points = d.points;
    const t = d.t;
    const links = d.links;
    d.open = false; d.sliding = false; d.points = 0; d.carry = 0; d.t = 0; d.links = 0;
    if (points <= 0) return;
    this._catCount.drift++;
    this._emitScore('drift', points, points, null, 'drift', (ev) => {
      ev.duration = t;
      ev.chain = links;
      ev.name = links > 0 ? 'CHAINED DRIFT' : 'DRIFT';
    });
    if (t > this.bests.driftTime) this._setBest('driftTime', t);
    if (points > this.bests.driftPoints) this._setBest('driftPoints', points);
    this._bump();
  }

  // ==========================================================================
  // Air & tricks
  // ==========================================================================

  _onAirborne(e) {
    if (!e || !this._owns(e.vehicle)) return;
    this._adopt(e.vehicle);
    const a = this._air;
    const v = this.subject;
    a.open = true;
    a.t = 0;
    a.dist = 0;
    a.yaw = 0; a.pitch = 0; a.roll = 0;
    a.speed = e.speed !== undefined ? e.speed : (v && v.speed) || 0;
    if (v && v.position) { a.from.copy(v.position); a.peakY = v.position.y; }
    else if (e.point) { a.from.copy(e.point); a.peakY = e.point.y; }
    else { a.from.set(0, 0, 0); a.peakY = 0; }
    a.tracking = !!(v && v.quaternion);
    if (a.tracking) this._prevQuat.copy(v.quaternion);
  }

  /**
   * Integrate the airborne rotation. The world-space delta quaternion is turned
   * into a rotation vector and projected onto the car's own axes, so a flip
   * counts as a flip no matter which way the car is pointing when it starts.
   */
  _trackAir(dt) {
    const a = this._air;
    if (!a.open) return;
    a.t += dt;
    const v = this.subject;
    if (!v) return;
    if (v.position) {
      _v0.set(v.position.x - a.from.x, 0, v.position.z - a.from.z);
      a.dist = _v0.length();
      if (v.position.y > a.peakY) a.peakY = v.position.y;
    }
    if (!a.tracking || !v.quaternion) return;

    _q0.copy(this._prevQuat).invert();
    _q1.copy(v.quaternion).multiply(_q0);
    const w = clamp(_q1.w, -1, 1);
    let ang = 2 * Math.acos(w);
    const s = Math.sqrt(Math.max(0, 1 - w * w));
    if (s > 1e-7) _v0.set(_q1.x / s, _q1.y / s, _q1.z / s);
    else _v0.set(0, 1, 0);
    if (ang > Math.PI) { ang = 2 * Math.PI - ang; _v0.negate(); }
    _v0.multiplyScalar(ang);

    if (v.up && v.up.isVector3) _v1.copy(v.up);
    else _v1.set(0, 1, 0).applyQuaternion(v.quaternion);
    a.yaw += _v0.dot(_v1);
    if (v.right && v.right.isVector3) _v1.copy(v.right);
    else _v1.set(1, 0, 0).applyQuaternion(v.quaternion);
    a.pitch += _v0.dot(_v1);
    if (v.forward && v.forward.isVector3) _v1.copy(v.forward);
    else _v1.set(0, 0, 1).applyQuaternion(v.quaternion);
    a.roll += _v0.dot(_v1);

    this._prevQuat.copy(v.quaternion);
    if (this._combo > 0) this._comboTimer = this._comboWindow();
  }

  _onLanded(e) {
    if (!e || !this._owns(e.vehicle)) return;
    this._adopt(e.vehicle);
    const a = this._air;
    const T = this.T;
    const airTime = e.airTime !== undefined ? e.airTime : a.t;
    // A landing with no matching takeoff carries no flight data — score the
    // hangtime the vehicle reported and nothing else, rather than reusing the
    // previous jump's geometry.
    const tracked = a.open;
    if (!tracked && airTime < T.airMinTime) return;

    const clean = !e.hard;
    const speed = e.speed !== undefined ? e.speed : (tracked ? a.speed : 0);
    // Without a vehicle transform to follow, ballistic distance is the best
    // estimate we have and is better than scoring the jump as zero metres.
    const dist = tracked && a.dist > 0.5 ? a.dist : Math.max(0, speed * airTime * 0.85);
    const height = tracked ? Math.max(0, a.peakY - a.from.y) : 0;
    const point = e.point || (this.subject && this.subject.position) || null;
    a.open = false;

    if (airTime >= T.airMinTime) {
      let base = T.airTimeRate * Math.pow(airTime, T.airTimeExp)
        + T.airDistRate * dist + T.airHeightRate * height;
      if (clean) base *= 1 + T.airCleanBonus;
      this._award('air', 'air', base, point, (ev) => {
        ev.duration = airTime;
        ev.name = clean ? 'BIG AIR' : 'AIR';
      });
      this._charge('air', BOOST_YIELD.airPerSecond * airTime);
      if (airTime > this.bests.airTime) this._setBest('airTime', airTime);
      if (dist > this.bests.airDistance) this._setBest('airDistance', dist);
      if (height > this.bests.jumpHeight) this._setBest('jumpHeight', height);
      if (airTime >= 2.2 && height >= 12) this._grant('rooftopRunner', point);
      if (clean && dist >= 45) this._grant('heronFlight', point);
    }

    // Tricks are scored separately so the breakdown can tell style from hangtime.
    const yawD = Math.abs(a.yaw) * RAD2DEG;
    const pitchD = Math.abs(a.pitch) * RAD2DEG;
    const rollD = Math.abs(a.roll) * RAD2DEG;
    const total = yawD + pitchD + rollD;
    if (total >= T.trickMinDeg && clean) {
      const label = pitchD >= yawD && pitchD >= rollD ? 'FLIP'
        : rollD >= yawD ? 'BARREL ROLL' : 'SPIN';
      const spins = Math.floor(total / 360);
      this._award('trick', 'trick', T.trickPer360 * (total / 360), point, (ev) => {
        ev.name = spins >= 2 ? `${spins}x ${label}` : label;
        ev.chain = spins;
      });
      if (total > this.bests.trickDegrees) this._setBest('trickDegrees', total);
      if (total >= 360) this._grant('paperCrane', point);
    }
    a.yaw = 0; a.pitch = 0; a.roll = 0; a.dist = 0; a.t = 0;
  }

  // ==========================================================================
  // Wall ride
  // ==========================================================================

  _onScrape(e) {
    if (!e || !this._owns(e.vehicle)) return;
    this._adopt(e.vehicle);
    const T = this.T;
    const v = e.vehicle || this.subject;
    const speed = e.speed !== undefined ? e.speed : (v && v.speed) || 0;
    if (speed < T.wallRideMinSpeed) return;
    // A wall-ride is a wall. Skimming a kerb or the ground is not one.
    if (e.normal && Math.abs(e.normal.y) > 0.55) return;
    const w = this._wall;
    if (!w.open) { w.open = true; w.t = 0; w.points = 0; w.carry = 0; }
    w.speed = speed;
    w.hold = T.wallRideHold;
  }

  _tickWall(dt) {
    const w = this._wall;
    if (!w.open) return;
    const T = this.T;
    const v = this.subject;
    if (v && v.speed !== undefined) w.speed = v.speed;
    w.hold -= dt;
    if (w.hold <= 0) { this._finishWall(); return; }
    w.t += dt;
    if (w.t >= T.wallRideMinRun) {
      w.carry += T.wallRideRate * speedFactor(w.speed) * this._multiplier * dt;
      const whole = Math.floor(w.carry);
      if (whole > 0) {
        w.carry -= whole;
        w.points += whole;
        this._addPoints('wallRide', whole);
      }
    }
    this._charge('wall', BOOST_YIELD.wallRidePerSecond * dt);
    if (this._combo > 0) this._comboTimer = this._comboWindow();
    if (w.t >= 2) this._grant('cliffhanger');
  }

  _finishWall() {
    const w = this._wall;
    if (!w.open) return;
    const points = w.points;
    const t = w.t;
    w.open = false; w.points = 0; w.carry = 0; w.t = 0; w.hold = 0;
    if (points <= 0) return;
    this._catCount.wallRide++;
    this._emitScore('wallRide', points, points, null, 'wallRide', (ev) => {
      ev.duration = t;
      ev.name = 'WALL RIDE';
    });
    this._bump();
  }

  // ==========================================================================
  // Near miss
  // ==========================================================================

  _onNearMissEvent(e) {
    if (this._selfEmit) return;      // our own probe already scored this one
    if (!e || !this._owns(e.vehicle)) return;
    this._adopt(e.vehicle);
    const v = e.vehicle || this.subject;
    const speed = e.speed !== undefined ? e.speed : (v && v.speed) || 0;
    const limit = e.other ? this.T.nearMissCarDist : this.T.nearMissDist;
    this._nearMiss(e.distance !== undefined ? e.distance : limit * 0.5,
      limit, speed, e.point, e.other);
  }

  _nearMiss(distance, limit, speed, point, other) {
    const T = this.T;
    if (speed < T.nearMissMinSpeed) return;
    this._nmChain = this._nmTimer > 0 ? this._nmChain + 1 : 1;
    this._nmTimer = T.nearMissWindow;
    const prox = clamp01(1 - distance / Math.max(limit, 1e-3));
    const chain = Math.min(1 + (this._nmChain - 1) * T.nearMissChainStep, T.nearMissChainMax);
    const base = T.nearMissBase * (0.55 + 0.45 * prox) * speedFactor(speed) * chain;
    this._award('nearMiss', 'nearMiss', base, point, (ev) => {
      ev.chain = this._nmChain;
      ev.name = this._nmChain >= 3 ? `NEAR MISS x${this._nmChain}` : 'NEAR MISS';
    });
    this._charge('nearMiss', BOOST_YIELD.nearMiss);
    if (this._nmChain >= 4) this._grant('marketDay', point);
    if (speed >= 55) this._grant('windTunnel', point);
  }

  /**
   * Self-detected near misses. The vehicle knows what it hit; only the world
   * knows what it *nearly* hit. Two side probes at 30 Hz cost two raycasts and
   * are what make threading the market arcade at speed feel like an achievement.
   */
  _probe(dt) {
    const v = this.subject;
    if (!v || !v.position) return;
    const T = this.T;
    const speed = v.speed !== undefined ? v.speed : 0;
    this._probeAcc += dt;
    if (this._probeAcc < 1 / T.nearMissProbeHz) return;
    this._probeAcc = 0;

    const world = this._world;
    if (world && world.raycast) {
      if (v.right && v.right.isVector3) _v1.copy(v.right);
      else if (v.quaternion) _v1.set(1, 0, 0).applyQuaternion(v.quaternion);
      else _v1.set(1, 0, 0);
      _v0.copy(v.position);
      _v0.y += 0.45;
      this._probeSide(world, this._grazeR, _v0, _v1, speed);
      _v1.negate();
      this._probeSide(world, this._grazeL, _v0, _v1, speed);
    }

    const list = this._vehicles;
    if (list) {
      const n = Math.min(list.length, MAX_TRACKED_CARS);
      for (let i = 0; i < n; i++) {
        const o = list[i];
        if (!o || o === v || !o.position) { this._carOpen[i] = 0; continue; }
        _v0.set(o.position.x - v.position.x, o.position.y - v.position.y,
          o.position.z - v.position.z);
        const d = _v0.length();
        if (!this._carOpen[i]) {
          if (d < T.nearMissCarDist && speed >= T.nearMissMinSpeed) {
            this._carOpen[i] = 1;
            this._carMin[i] = d;
          }
        } else {
          if (d < this._carMin[i]) this._carMin[i] = d;
          if (d > T.nearMissCarDist * 1.7) {
            this._carOpen[i] = 0;
            this._fireNearMiss(this._carMin[i], T.nearMissCarDist, speed, v.position, o);
          }
        }
      }
    }
  }

  _probeSide(world, side, origin, dir, speed) {
    const T = this.T;
    const reach = T.nearMissClear + 0.6;
    _hit.hit = false;
    _hit.distance = reach;
    let d = reach;
    try {
      if (world.raycast(origin, dir, reach, _hit)) d = _hit.distance;
    } catch { return; }
    if (!side.open) {
      if (d < T.nearMissDist && speed >= T.nearMissMinSpeed) {
        side.open = true;
        side.min = d;
        side.speed = speed;
        side.px = _hit.point.x; side.py = _hit.point.y; side.pz = _hit.point.z;
      }
    } else {
      if (d < side.min) {
        side.min = d;
        side.px = _hit.point.x; side.py = _hit.point.y; side.pz = _hit.point.z;
      }
      if (speed > side.speed) side.speed = speed;
      if (d > T.nearMissClear) {
        side.open = false;
        _v2.set(side.px, side.py, side.pz);
        this._fireNearMiss(side.min, T.nearMissDist, side.speed, _v2, null);
      }
    }
  }

  /** Score it and republish it, so FX/audio can react to detected misses too. */
  _fireNearMiss(distance, limit, speed, point, other) {
    this._nearMiss(distance, limit, speed, point, other);
    this._nmEvent.vehicle = this.subject;
    this._nmEvent.other = other;
    this._nmEvent.distance = distance;
    this._nmEvent.speed = speed;
    if (point) this._nmEvent.point.copy(point);
    this._selfEmit = true;
    this.bus.emit(EV.NEAR_MISS, this._nmEvent);
    this._selfEmit = false;
  }

  // ==========================================================================
  // Takedown / smash / traps / laps
  // ==========================================================================

  _onTakedown(e) {
    if (!e || !this._owns(e.attacker)) return;
    this._adopt(e.attacker);
    const T = this.T;
    this._tdChain = this._tdTimer > 0 ? this._tdChain + 1 : 1;
    this._tdTimer = T.takedownWindow;
    const base = T.takedownBase + T.takedownChainStep * (this._tdChain - 1);
    this._award('takedown', 'takedown', base, e.point, (ev) => {
      ev.chain = this._tdChain;
      ev.name = this._tdChain >= 2 ? `TAKEDOWN x${this._tdChain}` : 'TAKEDOWN';
    });
    this._charge('takedown', BOOST_YIELD.takedown);
    if (this._tdChain > this.bests.takedownChain) this._setBest('takedownChain', this._tdChain);
    if (this._tdChain >= 3) this._grant('streetRonin', e.point);
  }

  _onSmash(e) {
    if (!e) return;
    // Props broken by loose debris have no source; credit them to the player,
    // who almost certainly launched the debris in the first place.
    if (e.source != null && !this._owns(e.source)) return;
    const T = this.T;
    this._smashChain++;
    this._smashTimer = T.smashWindow;
    if (e.kind) this._smashKinds[e.kind] = (this._smashKinds[e.kind] || 0) + 1;
    const chain = Math.min(1 + (this._smashChain - 1) * T.smashChainStep, T.smashChainMax);
    const base = (e.score || T.smashDefault) * chain;
    this._award('smash', 'smash', base, e.point, (ev) => {
      ev.chain = this._smashChain;
      ev.name = this._smashChain >= 3 ? `SMASH x${this._smashChain}` : 'SMASH';
    });
    this._charge('smash', BOOST_YIELD.smash);
    if (this._smashChain > this.bests.smashChain) this._setBest('smashChain', this._smashChain);
    if (this._smashChain >= 6) this._grant('blossomStorm', e.point);
    if ((this._smashKinds.lantern || 0) >= 4) this._grant('lanternFestival', e.point);
    if ((this._smashKinds.fruitCart || 0) >= 1 && (this._smashKinds.marketStall || 0) >= 1) {
      this._grant('fruitSalad', e.point);
    }
  }

  _resetSmashChain() {
    this._smashChain = 0;
    this._smashTimer = 0;
    for (const k in this._smashKinds) this._smashKinds[k] = 0;
  }

  _onSpeedTrap(e) {
    if (!e || !this._owns(e.vehicle)) return;
    this._adopt(e.vehicle);
    // m/s is the house unit, but a trap that reports km/h is easy to spot:
    // 95 m/s is already past the game's top speed.
    const raw = e.kmh !== undefined ? e.kmh
      : (e.speed !== undefined ? (e.speed <= 95 ? e.speed * 3.6 : e.speed) : 0);
    const kmh = Math.max(0, raw);
    if (kmh <= 0) return;
    this._award('speedTrap', 'speedTrap', kmh * this.T.speedTrapRate, e.point, (ev) => {
      ev.name = e.name ? `${e.name} — ${Math.round(kmh)} KM/H` : `SPEED TRAP ${Math.round(kmh)}`;
      ev.duration = kmh;
    });
    this._charge('speedTrap', BOOST_YIELD.speedTrap);
    if (kmh > this.bests.speedTrapKmh) this._setBest('speedTrapKmh', kmh);
    if (kmh >= 300) this._grant('bulletTrain', e.point);
  }

  _onLap(e) {
    if (!e || !this._owns(e.vehicle)) return;
    this._adopt(e.vehicle);
    if (!this._lapDirty) {
      this._award('cleanLap', 'cleanLap', this.T.cleanLapBase, null, (ev) => {
        ev.name = 'CLEAN LAP';
        ev.duration = e.time || 0;
      });
      this._charge('cleanLap', BOOST_YIELD.cleanLap);
      this._grant('cleanSweep');
    }
    this._lapDirty = false;
  }

  // ==========================================================================
  // Crash & combo lifecycle
  // ==========================================================================

  _onImpact(e) {
    if (!e || !this._owns(e.vehicle)) return;
    // Any contact ends an open near-miss: it stopped being a miss.
    this._grazeL.open = false;
    this._grazeR.open = false;
    this._carOpen.fill(0);
    const T = this.T;
    const sev = e.severity !== undefined ? e.severity : 0;
    const spd = e.speed !== undefined ? e.speed : 0;
    const big = sev >= T.crashSeverity || (e.severity === undefined && spd >= T.crashSpeed);
    if (!big) return;
    this._lapDirty = true;
    this._endCombo(false);
  }

  _onWrecked(e) {
    if (e && !this._owns(e.vehicle)) return;
    this._lapDirty = true;
    this._grazeL.open = false;
    this._grazeR.open = false;
    this._carOpen.fill(0);
    this._endCombo(false);
  }

  _tickCombo(dt) {
    const T = this.T;
    const holding = this._drift.open || this._wall.open || this._air.open;
    const v = this.subject;
    if (v && v.speed !== undefined && v.speed < T.comboStopSpeed && !holding) {
      this._stopTimer += dt;
      if (this._stopTimer >= T.comboStopTime && this._combo > 0) {
        this._endCombo(true);
        this._stopTimer = 0;
      }
    } else {
      this._stopTimer = 0;
    }
    if (this._combo <= 0 || holding) return;
    this._comboTimer -= dt;
    if (this._comboTimer <= 0) this._endCombo(true);
  }

  /** Close any open run so its points are reported before the pot is settled. */
  _abortRuns() {
    this._finishDrift();
    this._finishWall();
    this._air.open = false;
    this._air.t = 0;
    this._air.dist = 0;
    this._air.yaw = 0; this._air.pitch = 0; this._air.roll = 0;
  }

  /**
   * Settle the chain. Clean ⇒ the pot banks and can never be taken again.
   * Dirty ⇒ the pot is gone and `banked` does not move by a single point.
   */
  _endCombo(clean) {
    if (this._closing) return;
    this._closing = true;
    this._abortRuns();

    if (clean && this._risk >= this.T.goldenPot) {
      this._closing = false;
      this._grant('goldenHour');
      this._closing = true;
    }

    const pot = this._risk;
    const duration = this.elapsed - this._comboStart;
    const hadChain = this._combo > 0 || pot > 0;

    if (clean) {
      this._banked += pot;
      for (const k of SCORE_CATEGORIES) {
        this._catBanked[k] += this._catRisk[k];
        this._catRisk[k] = 0;
      }
    } else {
      this.lost += pot;
      for (const k of SCORE_CATEGORIES) this._catRisk[k] = 0;
    }
    this._risk = 0;

    if (hadChain) {
      const ev = this._comboEvent;
      ev.vehicle = this.subject;
      ev.clean = clean;
      ev.amount = pot;
      ev.lost = clean ? 0 : pot;
      ev.banked = this._banked;
      ev.combo = this._combo;
      ev.multiplier = this._multiplier;
      ev.duration = duration;
      this.bus.emit(EV_COMBO_END, ev);
    }

    this._combo = 0;
    this._multiplier = 1;
    this._comboTimer = 0;
    this._awardsThisCombo.clear();
    this._resetSmashChain();
    this._nmChain = 0; this._nmTimer = 0;
    this._tdChain = 0; this._tdTimer = 0;
    this._closing = false;

    if (this._banked > this.bests.score) this._setBest('score', this._banked);
  }

  // ==========================================================================
  // Personal bests
  // ==========================================================================

  _blankBests() {
    const b = Object.create(null);
    for (const f of BEST_FIELDS) b[f] = 0;
    b.multiplier = 1;
    return b;
  }

  _setBest(key, value) {
    this.bests[key] = value;
    this._bestsDirty = true;
  }

  /**
   * Settings is the interface, but it only round-trips keys it declares, so the
   * durable copy lives in its own localStorage slot. Both are written, so the
   * menu can read (and clear) bests through Settings like everything else.
   */
  _loadBests() {
    const out = this._blankBests();
    let raw = null;
    try {
      if (this.settings && this.settings.get) raw = this.settings.get(BEST_SETTINGS_KEY, null);
    } catch { /* no settings store */ }
    if (raw == null && this.persist) {
      try { raw = localStorage.getItem(BEST_STORE_KEY); } catch { /* private mode */ }
    }
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { raw = null; }
    }
    if (raw && typeof raw === 'object') {
      for (const f of BEST_FIELDS) {
        const v = raw[f];
        if (typeof v === 'number' && Number.isFinite(v) && v > out[f]) out[f] = v;
      }
    }
    return out;
  }

  _saveBests() {
    this._bestsDirty = false;
    this._saveTimer = 0;
    let json;
    try { json = JSON.stringify(this.bests); } catch { return; }
    try {
      if (this.settings && this.settings.set) this.settings.set(BEST_SETTINGS_KEY, json);
    } catch { /* ignore */ }
    if (!this.persist) return;
    try { localStorage.setItem(BEST_STORE_KEY, json); } catch { /* private mode */ }
  }
}

export default ScoreSystem;
