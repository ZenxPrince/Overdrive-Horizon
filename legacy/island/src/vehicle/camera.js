/**
 * THE CHASE CAMERA.
 *
 * An arcade racer is experienced almost entirely through this file. The car can
 * be perfect and the game will still feel dead if the camera is rigid, or sick
 * if it is springy. The rules this implementation is built on:
 *
 *  - Lag is information. A critically damped spring (zeta = 1, never below)
 *    trails the ideal pose so acceleration reads as the world falling away
 *    behind you. Zero overshoot: overshoot reads as a wobbly tripod, not speed.
 *  - The stiffness rises with the error, so the small-signal feel stays soft
 *    while a teleport, a landing or a mode change is caught in a few frames.
 *    Constant stiffness forces a choice between "floaty" and "welded"; this
 *    gets both.
 *  - You steer where you look. The look target leads the car along its VELOCITY
 *    (not its nose), scaled by speed, so entering a corner shows you the exit.
 *  - A drift is the money shot. While sliding, the boom yaws toward the
 *    direction of travel, so the camera ends up looking down the road past the
 *    car's shoulder instead of at the side of its own bodywork.
 *  - The camera may never be inside the world. Occlusion is resolved by trying
 *    to lift the boom first (you keep the distance, you gain a view of the
 *    landing) and only then by pulling in, and the final pose is re-verified
 *    against the collision world after the spring has run.
 *
 * Everything is allocation-free after construction: every temporary is hoisted
 * to module scope, and the two hit records are reused.
 *
 * Exports exactly what CONTRACTS.md specifies, plus `snap()` (used by the
 * screenshot harness and on respawn) and a read-only `timeScale` that main.js /
 * the FX director may consume to drive slow motion. This module never scales dt
 * itself — it only reports what it would like the world's time scale to be.
 */

import * as THREE from 'three';
import { clamp, clamp01, lerp, damp, smoothstep, smootherstep, hash2 } from '../core/rng.js';
import { Settings as GlobalSettings } from '../core/settings.js';
import { bus as globalBus, EV } from '../core/events.js';

// --- constants --------------------------------------------------------------

/** Reference top speed (m/s) used to normalise the speed-driven terms. */
const TOP_SPEED = 92;

/** Reference FOV the Settings slider is expressed against (Settings default). */
const FOV_REFERENCE = 74;

/**
 * Modes `cycleMode()` walks through — third-person only.
 *
 * The cockpit rigs ('hood', 'bumper') are deliberately NOT in the cycle: they
 * were reported broken in play and this is a game about looking at the island,
 * not at a dashboard. Their definitions stay below because `setMode()` is still
 * a public API and src/core/audio.js switches its engine filter on those names.
 */
const DRIVING_MODES = ['chase', 'close', 'cinematic'];

const WORLD_UP = new THREE.Vector3(0, 1, 0);
const AXIS_X = new THREE.Vector3(1, 0, 0);
const AXIS_Z = new THREE.Vector3(0, 0, 1);
const DEG = Math.PI / 180;

/**
 * Right-stick manual look. The stick orbits the boom around the car ON TOP of
 * whatever the rig is already doing, so drift-yaw, speed-pull and the airborne
 * lift all keep working while you look around.
 *
 * Signs, worked out against the basis rather than guessed: pushing the stick
 * RIGHT pans the view right, which means the camera swings to the car's LEFT,
 * which is a NEGATIVE rotation about +Y. Pushing UP raises the camera so you
 * look down over the island — Settings.invertY has already been applied to
 * `camY` by the input layer, so it must not be applied twice here.
 */
const LOOK_YAW_RATE = 2.6;              // rad/s at full stick
const LOOK_YAW_MAX = 160 * DEG;
const LOOK_PITCH_RATE = 1.5;
const LOOK_PITCH_MIN = -28 * DEG;       // camera dipped low, looking up
const LOOK_PITCH_MAX = 66 * DEG;        // camera high, looking down
const LOOK_DEADZONE = 0.02;
/** Seconds the framing is held after release before it eases back to the rig. */
const LOOK_HOLD = 1.2;
const LOOK_RECENTRE = 2.2;              // exponential rate once the hold expires

/**
 * Per-mode rig. Distances in metres, angles in radians, omegas in rad/s.
 *
 *  dist/height/side  boom offset behind / above / right of the car
 *  speedPull         extra boom length at top speed (the world stretches out)
 *  speedDrop         how much the boom sinks at top speed (low = fast)
 *  lookAhead(+Speed) metres the aim point leads the car, at rest / at top speed
 *  posOmega/lookOmega spring frequency; higher = tighter, less lag
 *  fovLo/fovHi       FOV at a standstill / at top speed with boost
 *  driftYaw          how far the boom follows the direction of travel (0..1.3)
 *  roll              multiplier on the cornering roll
 *  rig               true = bolted to the car (hood/bumper), no boom
 */
const MODES = {
  chase: {
    dist: 8.6, height: 3.30, side: 0, pivotUp: 0.85,
    speedPull: 2.6, speedDrop: 0.45,
    lookAhead: 5.5, lookAheadSpeed: 19, lookUp: 1.35,
    posOmega: 6.6, lookOmega: 9.0, zeta: 1.0,
    fovLo: 58, fovHi: 88,
    driftYaw: 1.0, maxDriftYaw: 34 * DEG, lookDrift: 0.75,
    roll: 1.0, maxRoll: 5.0 * DEG,
    airLift: 3.0, airBack: 1.7, minDist: 2.4, rig: false,
  },
  close: {
    dist: 6.0, height: 2.35, side: 0, pivotUp: 0.8,
    speedPull: 1.7, speedDrop: 0.30,
    lookAhead: 4.5, lookAheadSpeed: 16, lookUp: 1.10,
    posOmega: 9.2, lookOmega: 11.5, zeta: 1.0,
    fovLo: 57, fovHi: 86,
    driftYaw: 0.85, maxDriftYaw: 28 * DEG, lookDrift: 0.7,
    roll: 0.85, maxRoll: 4.5 * DEG,
    airLift: 2.2, airBack: 1.2, minDist: 2.0, rig: false,
  },
  hood: {
    rig: true, rigPos: new THREE.Vector3(0, 1.14, 0.28), pivotUp: 0.9,
    speedPull: 0, speedDrop: 0,
    lookAhead: 11, lookAheadSpeed: 22, lookUp: 0.85,
    posOmega: 22, lookOmega: 15, zeta: 1.0,
    fovLo: 60, fovHi: 90,
    driftYaw: 0.35, maxDriftYaw: 16 * DEG, lookDrift: 0.5,
    roll: 0.5, maxRoll: 3.5 * DEG, carRoll: 0.85,
    airLift: 0, airBack: 0, minDist: 0,
  },
  bumper: {
    rig: true, rigPos: new THREE.Vector3(0, 0.52, 1.92), pivotUp: 0.5,
    speedPull: 0, speedDrop: 0,
    lookAhead: 14, lookAheadSpeed: 26, lookUp: 0.35,
    posOmega: 26, lookOmega: 17, zeta: 1.0,
    fovLo: 64, fovHi: 94,
    driftYaw: 0.30, maxDriftYaw: 14 * DEG, lookDrift: 0.45,
    roll: 0.7, maxRoll: 4.0 * DEG, carRoll: 1.0,
    airLift: 0, airBack: 0, minDist: 0,
  },
  cinematic: {
    dist: 12.8, height: 4.40, side: 2.40, pivotUp: 1.0,
    speedPull: 3.4, speedDrop: 0.55,
    lookAhead: 3.5, lookAheadSpeed: 13, lookUp: 1.75,
    posOmega: 3.4, lookOmega: 4.6, zeta: 1.0,
    fovLo: 52, fovHi: 78,
    driftYaw: 1.25, maxDriftYaw: 44 * DEG, lookDrift: 0.9,
    roll: 2.4, maxRoll: 9.0 * DEG,
    airLift: 4.0, airBack: 2.6, minDist: 3.0, rig: false,
  },
  orbit: {
    dist: 9.0, height: 2.90, side: 0, pivotUp: 0.85,
    speedPull: 0, speedDrop: 0,
    lookAhead: 0, lookAheadSpeed: 0, lookUp: 0.72,
    posOmega: 8.0, lookOmega: 10.0, zeta: 1.0,
    fovLo: 46, fovHi: 46,
    driftYaw: 0, maxDriftYaw: 0, lookDrift: 0,
    roll: 0, maxRoll: 0,
    airLift: 0, airBack: 0, minDist: 2.2, rig: false, orbitRate: 0.20,
  },
  photo: {
    dist: 8.6, height: 3.3, side: 0, pivotUp: 0.85,
    speedPull: 0, speedDrop: 0,
    lookAhead: 0, lookAheadSpeed: 0, lookUp: 0.9,
    posOmega: 12, lookOmega: 12, zeta: 1.0,
    fovLo: 58, fovHi: 58,
    driftYaw: 0, maxDriftYaw: 0, lookDrift: 0,
    roll: 0, maxRoll: 0,
    airLift: 0, airBack: 0, minDist: 0, rig: false, free: true,
  },
};

// --- module scratch (never allocate in update) ------------------------------

const _pos = new THREE.Vector3();
const _look = new THREE.Vector3();
const _pivot = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _right = new THREE.Vector3();
const _up = new THREE.Vector3();
const _aim = new THREE.Vector3();
const _aimLook = new THREE.Vector3();
const _travel = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _dir = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _tmp2 = new THREE.Vector3();
const _cand = new THREE.Vector3();
const _targetPos = new THREE.Vector3();
const _off = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _quatB = new THREE.Quaternion();
const _mat = new THREE.Matrix4();
const _contacts = [];

function makeHitRecord() {
  return {
    hit: false,
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    distance: Infinity,
    surface: 0,
    object: null,
  };
}
const _hitA = makeHitRecord();
const _hitB = makeHitRecord();

/**
 * Unconditionally stable damped spring (implicit Euler, closed form). Solving
 * implicitly matters: an explicit spring stiff enough to catch a landing blows
 * up at a 5 fps hitch, and this camera must survive a GC pause.
 */
function springVec(pos, vel, target, omega, zeta, dt) {
  if (dt <= 0 || omega <= 0) return;
  const f = 1 + 2 * dt * zeta * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const hhoo = dt * hoo;
  const detInv = 1 / (f + hhoo);
  const vx = (vel.x + hoo * (target.x - pos.x)) * detInv;
  const vy = (vel.y + hoo * (target.y - pos.y)) * detInv;
  const vz = (vel.z + hoo * (target.z - pos.z)) * detInv;
  vel.set(vx, vy, vz);
  pos.set(pos.x + dt * vx, pos.y + dt * vy, pos.z + dt * vz);
}

/** Scalar version, for the FOV and the roll/pitch trims. */
function springNum(state, key, vkey, target, omega, zeta, dt) {
  if (dt <= 0) return;
  const f = 1 + 2 * dt * zeta * omega;
  const oo = omega * omega;
  const hoo = dt * oo;
  const detInv = 1 / (f + dt * hoo);
  const v = (state[vkey] + hoo * (target - state[key])) * detInv;
  state[vkey] = v;
  state[key] += dt * v;
}

/** Deterministic value noise in 1D — shake must be reproducible for captures. */
function noise1(t, seed) {
  const i = Math.floor(t);
  const f = t - i;
  const a = hash2(i, seed);
  const b = hash2(i + 1, seed);
  const u = f * f * (3 - 2 * f);
  return (a + (b - a) * u) * 2 - 1;
}

/** Signed yaw (about +Y) needed to turn `from` into `to`. Both horizontal. */
function signedYaw(from, to) {
  const d = clamp(from.x * to.x + from.z * to.z, -1, 1);
  const cross = from.z * to.x - from.x * to.z;
  return Math.atan2(cross, d);
}

/** Rotate a horizontal unit vector about +Y, in place. */
function rotateY(v, angle) {
  const s = Math.sin(angle);
  const c = Math.cos(angle);
  const x = v.x * c + v.z * s;
  const z = -v.x * s + v.z * c;
  v.x = x;
  v.z = z;
  return v;
}

// ---------------------------------------------------------------------------

export class ChaseCamera {
  /**
   * @param {object}  o
   * @param {object}  o.vehicle   anything exposing the Vehicle telemetry shape
   * @param {THREE.PerspectiveCamera} o.camera
   * @param {object} [o.settings] defaults to the global Settings singleton
   * @param {object} [o.world]    for the ground-clearance queries (optional)
   * @param {object} [o.bus]      event bus (optional; defaults to the global)
   */
  constructor({ vehicle, camera, settings, world, bus, index = 0, mode = 'chase' } = {}) {
    this.vehicle = vehicle || null;
    this.camera = camera;
    this.settings = settings || GlobalSettings;
    this.world = world || null;
    this.bus = bus || globalBus;
    this.index = index;
    this.enabled = true;

    this._mode = MODES[mode] ? mode : 'chase';
    this._rig = MODES[this._mode];

    // Spring state. `pos`/`look` are the live camera pose; the `*Vel` vectors
    // are the spring velocities and must persist across modes so a mode change
    // never produces a discontinuity.
    this.position = new THREE.Vector3();
    this.lookTarget = new THREE.Vector3();
    this._posVel = new THREE.Vector3();
    this._lookVel = new THREE.Vector3();
    this._idealPos = new THREE.Vector3();
    this._idealLook = new THREE.Vector3();

    // Orientation trims (radians) with their own little springs.
    this._trim = {
      roll: 0, rollV: 0,
      pitch: 0, pitchV: 0,
      fov: 58, fovV: 0,
    };

    this._fovKick = 0;
    this._speed = 0;
    this._prevSpeed = 0;
    this._longAccel = 0;
    this._yawRate = 0;
    this._prevYaw = null;
    this._airT = 0;
    this._landDip = 0;
    this._landDipV = 0;
    this._orbitAngle = 0.9;
    this._elapsed = 0;

    // Shake (trauma model: amplitude decays, noise is deterministic).
    this._shakeAmp = 0;
    this._shakeT = 0;
    this._shakeDur = 0.001;

    // Cutaway / drama.
    this._focusTarget = null;
    this._focusT = 0;
    this._focusDur = 0;
    this._focusW = 0;
    this._drama = 0;
    this._dramaT = 0;
    this._slowT = 0;

    /** What this camera would like the world's time scale to be (read-only). */
    this.timeScale = 1;

    // Photo-mode free-fly state, driven by `move()` / `look()`.
    this._freeYaw = 0;
    this._freePitch = -0.12;
    this._freeVel = new THREE.Vector3();
    this._freeInput = { forward: 0, right: 0, up: 0, boost: 0 };
    this._lookDX = 0;
    this._lookDY = 0;
    // Right-stick manual look: additive boom yaw/elevation, how engaged it is
    // (0..1, so the look target can lean back toward the car while orbiting),
    // and the post-release hold before it eases home.
    this._lookYaw = 0;
    this._lookPitch = 0;
    this._lookAmt = 0;
    this._lookHold = 0;

    this._snapNext = true;
    this._lastCarPos = new THREE.Vector3();
    this._hasLast = false;

    /** Diagnostics the test bench and the debug overlay read. */
    this.stats = { clearancePulls: 0, contactPushes: 0, occluded: false };

    this._unsub = [];
    this._wire();

    if (this.vehicle && this.vehicle.position) this.snap();
  }

  // -------------------------------------------------------------------------
  // Public API (CONTRACTS.md)
  // -------------------------------------------------------------------------

  get mode() { return this._mode; }

  setMode(mode) {
    if (!MODES[mode] || mode === this._mode) return;
    const prev = this._mode;
    this._mode = mode;
    this._rig = MODES[mode];
    if (mode === 'photo') {
      // Free-fly starts exactly where the follow camera left off, so entering
      // photo mode is a hand-off rather than a cut.
      this._freeYaw = Math.atan2(
        this.lookTarget.x - this.position.x, this.lookTarget.z - this.position.z);
      _tmp.subVectors(this.lookTarget, this.position);
      const flat = Math.hypot(_tmp.x, _tmp.z);
      this._freePitch = Math.atan2(_tmp.y, flat || 1e-6);
      this._freeVel.set(0, 0, 0);
    }
    if (mode === 'orbit' && prev !== 'orbit') {
      // Keep the turntable phase continuous with wherever the camera is now.
      const v = this.vehicle;
      if (v && v.position) {
        this._orbitAngle = Math.atan2(
          this.position.x - v.position.x, this.position.z - v.position.z);
      }
    }
    // Rig modes sit inside the car; springing across that gap looks like the
    // camera flew through the bodywork, so those transitions are cuts.
    if (MODES[mode].rig || MODES[prev].rig) this._snapNext = true;
  }

  cycleMode() {
    const i = DRIVING_MODES.indexOf(this._mode);
    // From orbit/photo, `C` returns you to driving rather than doing nothing.
    this.setMode(DRIVING_MODES[i < 0 ? 0 : (i + 1) % DRIVING_MODES.length]);
    return this._mode;
  }

  /**
   * Impact shake. `strength` is roughly 0..1 (1 = a heavy crash), `ms` the
   * duration. Repeated hits take the louder of the two rather than summing, so
   * a pile-up cannot shake the screen into uselessness.
   */
  shake(strength = 0.5, ms = 350) {
    const s = clamp(strength, 0, 2);
    const dur = Math.max(60, ms) / 1000;
    if (s * dur <= this._shakeAmp * (this._shakeT / this._shakeDur)) return;
    this._shakeAmp = s;
    this._shakeDur = dur;
    this._shakeT = dur;
  }

  /**
   * Swing out to frame `target` (an Object3D, a Vector3, a Vehicle — anything
   * with a `.position`), hold, and come back. Implemented as a blend of the
   * FINAL pose, so the follow spring keeps running untouched underneath and the
   * return is already settled by the time the blend reaches zero.
   */
  focusOn(target, seconds = 1.6) {
    const p = target && (target.isVector3 ? target : target.position);
    if (!p) return;
    this._focusTarget = target;
    this._focusDur = Math.max(0.35, seconds);
    this._focusT = 0;
  }

  /** Teleport to the ideal pose. Used on respawn and by the capture harness. */
  snap() {
    const v = this.vehicle;
    if (!v || !v.position || !this.camera) return;
    this._readCar(1 / 60);
    this._composeIdeal(1 / 60, true);
    this.position.copy(this._idealPos);
    this.lookTarget.copy(this._idealLook);
    this._posVel.set(0, 0, 0);
    this._lookVel.set(0, 0, 0);
    this._trim.roll = 0; this._trim.rollV = 0;
    this._trim.pitch = 0; this._trim.pitchV = 0;
    this._trim.fov = this._targetFov();
    this._trim.fovV = 0;
    this._fovKick = 0;
    this._shakeAmp = 0;
    this._shakeT = 0;
    this._focusW = 0;
    this._focusT = this._focusDur;
    this._snapNext = false;
    this._lastCarPos.copy(v.position);
    this._hasLast = true;
    this._applyToCamera(1 / 60);
  }

  /** Photo/orbit look input, in radians. Honours Settings.invertY. */
  look(dx, dy) {
    this._lookDX += dx;
    this._lookDY += this.settings.get('invertY', false) ? -dy : dy;
  }

  /** Photo-mode fly input: -1..1 per axis, car-independent. */
  move(forward, right, up, boost = 0) {
    this._freeInput.forward = forward;
    this._freeInput.right = right;
    this._freeInput.up = up;
    this._freeInput.boost = boost;
  }

  // -------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------

  update(dt, state) {
    const cam = this.camera;
    const v = this.vehicle;
    if (!cam || !this.enabled) return;
    // A hitch must not be integrated as one enormous step.
    dt = clamp(dt || 0, 0, 0.1);
    this._elapsed += dt;

    this._decayTimers(dt);

    if (this._mode === 'photo') {
      this._updateFree(dt);
      this._applyToCamera(dt);
      return;
    }

    if (!v || !v.position) {
      this._applyToCamera(dt);
      return;
    }

    // A respawn or a shot re-pose moves the car much further than it could
    // possibly have driven: cut rather than fly across the island.
    if (this._hasLast && this._lastCarPos.distanceToSquared(v.position) > 400) {
      this._snapNext = true;
    }
    this._lastCarPos.copy(v.position);
    this._hasLast = true;

    this._readCar(dt);
    this._readInput(state, dt);
    this._composeIdeal(dt, false);

    if (this._snapNext) {
      this.position.copy(this._idealPos);
      this.lookTarget.copy(this._idealLook);
      this._posVel.set(0, 0, 0);
      this._lookVel.set(0, 0, 0);
      this._snapNext = false;
    } else {
      const rig = this._rig;
      // Error-scaled stiffness: soft when the camera is where it belongs (so
      // acceleration is legible), progressively firmer as it falls behind (so a
      // landing, a wall-scrape or a mode change is caught inside a few frames)
      // without ever leaving critical damping.
      const posErr = this.position.distanceTo(this._idealPos);
      const lookErr = this.lookTarget.distanceTo(this._idealLook);
      const posOmega = rig.posOmega * (1 + 1.7 * clamp(posErr / 3.0, 0, 1.9)) *
        (this._drama > 0.02 ? 0.55 : 1);
      const lookOmega = rig.lookOmega * (1 + 1.2 * clamp(lookErr / 12.0, 0, 1.6));
      springVec(this.position, this._posVel, this._idealPos, posOmega, rig.zeta, dt);
      springVec(this.lookTarget, this._lookVel, this._idealLook, lookOmega, rig.zeta, dt);
    }

    this._applyCutaway(dt);

    // Final guarantee. The spring lags the (already cleared) ideal pose, and
    // during that lag it can still be on the wrong side of a tunnel mouth, so
    // the actual pose is re-verified every frame with a tighter margin.
    _pivot.copy(v.position).addScaledVector(WORLD_UP, this._rig.pivotUp);
    if (!this._rig.rig) this._clearance(this.position, _pivot, 0.34, false);
    this._depenetrate(this.position);

    this._applyToCamera(dt);
  }

  dispose() {
    for (const off of this._unsub) {
      try { off(); } catch { /* listener already gone */ }
    }
    this._unsub.length = 0;
    this.vehicle = null;
    this.world = null;
    this._focusTarget = null;
  }

  // -------------------------------------------------------------------------
  // Internals
  // -------------------------------------------------------------------------

  _wire() {
    const b = this.bus;
    if (!b || !b.on) return;
    const mine = (p) => !p || !p.vehicle || !this.vehicle || p.vehicle === this.vehicle;

    this._unsub.push(b.on(EV.CAR_IMPACT, (p) => {
      if (!mine(p)) return;
      const sev = p && p.severity !== undefined
        ? clamp01(p.severity)
        : clamp01((p && p.speed ? p.speed : 10) / 40);
      this.shake(0.25 + sev * 0.95, 180 + sev * 420);
      // A heavy crash earns the full treatment: slow motion and a low angle.
      if (sev > 0.62) this._beginDrama(0.85 + sev * 0.5, 0.42, null);
    }));

    this._unsub.push(b.on(EV.CAR_LANDED, (p) => {
      if (!mine(p)) return;
      const hard = p && (p.hard || (p.airTime || 0) > 0.7);
      const k = clamp01(((p && p.airTime) || 0.3) / 1.6);
      // Velocity impulse into the dip spring: peak = v0 / (omega * e), so this
      // works out at roughly 3.5 degrees of nose-down for a big landing.
      this._landDipV -= (hard ? 1.55 : 0.62) * (0.5 + 0.5 * k);
      if (hard) this.shake(0.22 + k * 0.4, 220);
    }));

    this._unsub.push(b.on(EV.CAR_RESET, (p) => {
      if (!mine(p)) return;
      this._snapNext = true;
    }));

    this._unsub.push(b.on(EV.BOOST_START, (p) => {
      if (!mine(p)) return;
      this._fovKick = 5.5;
    }));

    this._unsub.push(b.on(EV.TAKEDOWN, (p) => {
      if (!p) return;
      const involved = !this.vehicle || p.attacker === this.vehicle || p.victim === this.vehicle;
      if (!involved) return;
      const other = p.victim === this.vehicle ? p.attacker : p.victim;
      this._beginDrama(1.5, 0.34, other || (p.point ? p.point : null));
      this.shake(0.7, 420);
    }));

    this._unsub.push(b.on(EV.POWERPLAY_FIRED, (p) => {
      if (!p || !p.point) return;
      this.shake(0.55, 700);
      this.focusOn(p.point.isVector3 ? p.point : p, 2.2);
    }));
  }

  _beginDrama(seconds, slowScale, focus) {
    this._dramaT = Math.max(this._dramaT, seconds);
    this._slowT = Math.max(this._slowT, seconds * 0.72);
    this._slowScale = slowScale;
    if (focus) this.focusOn(focus, seconds);
  }

  _decayTimers(dt) {
    if (this._shakeT > 0) this._shakeT = Math.max(0, this._shakeT - dt);
    if (this._focusT < this._focusDur) this._focusT += dt;
    if (this._dramaT > 0) this._dramaT = Math.max(0, this._dramaT - dt);
    if (this._slowT > 0) this._slowT = Math.max(0, this._slowT - dt);
    this._drama = damp(this._drama, this._dramaT > 0 ? 1 : 0, this._dramaT > 0 ? 7 : 3.2, dt);
    // Ease out of slow motion faster than we ease in: the punch lands on entry.
    const want = this._slowT > 0 ? (this._slowScale || 0.35) : 1;
    this.timeScale = damp(this.timeScale, want, this._slowT > 0 ? 14 : 4.5, dt);
    this._fovKick = damp(this._fovKick, 0, 3.2, dt);
  }

  /** Pull the telemetry we need off the vehicle, filling in anything absent. */
  _readCar(dt) {
    const v = this.vehicle;

    if (v.quaternion) {
      _fwd.set(0, 0, 1).applyQuaternion(v.quaternion);
      _right.set(1, 0, 0).applyQuaternion(v.quaternion);
      _up.set(0, 1, 0).applyQuaternion(v.quaternion);
    } else {
      _fwd.copy(v.forward || AXIS_Z);
      _right.copy(v.right || AXIS_X);
      _up.copy(v.up || WORLD_UP);
    }
    if (v.forward) _fwd.copy(v.forward);
    if (v.up) _up.copy(v.up);
    if (v.right) _right.copy(v.right);

    _vel.copy(v.velocity || _tmp.set(0, 0, 0));
    this._prevSpeed = this._speed;
    this._speed = v.speed !== undefined ? v.speed : _vel.length();
    if (dt > 1e-5) {
      const a = (this._speed - this._prevSpeed) / dt;
      // Heavy smoothing: raw frame-to-frame acceleration is pure noise on a
      // raycast vehicle and would make the nose twitch.
      this._longAccel = damp(this._longAccel, clamp(a, -60, 60), 7, dt);
    }

    // Flattened facing — the boom lives in the horizontal plane so that a car
    // cresting a hill does not throw the camera at the sky.
    _aim.set(_fwd.x, 0, _fwd.z);
    if (_aim.lengthSq() < 1e-6) _aim.set(Math.sin(this._prevYaw || 0), 0, Math.cos(this._prevYaw || 0));
    _aim.normalize();

    const yaw = Math.atan2(_aim.x, _aim.z);
    if (this._prevYaw === null) this._prevYaw = yaw;
    let dy = yaw - this._prevYaw;
    while (dy > Math.PI) dy -= Math.PI * 2;
    while (dy < -Math.PI) dy += Math.PI * 2;
    this._prevYaw = yaw;
    if (dt > 1e-5) this._yawRate = damp(this._yawRate, clamp(dy / dt, -6, 6), 9, dt);

    const air = v.onGround === false || (v.airTime || 0) > 0.05;
    this._airT = air ? this._airT + dt : Math.max(0, this._airT - dt * 3.2);
    if (v.airTime !== undefined && air) this._airT = Math.max(this._airT, v.airTime);
  }

  _readInput(state, dt) {
    this._lookBack = false;
    let lx = 0, ly = 0;
    const players = state && state.players;
    if (players && players.length) {
      let p = players[this.index];
      if (!p || (p.camera && p.camera !== this)) {
        p = null;
        for (let i = 0; i < players.length; i++) {
          if (players[i] && players[i].camera === this) { p = players[i]; break; }
        }
      }
      if (p && p.input) {
        this._lookBack = !!p.input.lookBack;
        lx = p.input.camX || 0;
        ly = p.input.camY || 0;
      }
    }
    // Always run, even with no player: a seat that loses its pad must ease the
    // camera home rather than freeze at whatever angle it was left on.
    this._trackManualLook(lx, ly, dt || 0);
  }

  /**
   * Integrate the right stick into an additive boom yaw/elevation.
   *
   * Released, the framing is held for a beat and then eased back to the rig —
   * recentring the instant the thumb leaves the stick fights the player every
   * time they nudge it mid-corner.
   */
  _trackManualLook(lx, ly, dt) {
    const active = Math.abs(lx) > LOOK_DEADZONE || Math.abs(ly) > LOOK_DEADZONE;
    if (active) {
      this._lookYaw = clamp(this._lookYaw - lx * LOOK_YAW_RATE * dt,
        -LOOK_YAW_MAX, LOOK_YAW_MAX);
      this._lookPitch = clamp(this._lookPitch - ly * LOOK_PITCH_RATE * dt,
        LOOK_PITCH_MIN, LOOK_PITCH_MAX);
      this._lookHold = LOOK_HOLD;
    } else if (this._lookHold > 0) {
      this._lookHold -= dt;
    } else if (this._lookYaw !== 0 || this._lookPitch !== 0) {
      const k = 1 - Math.exp(-LOOK_RECENTRE * dt);
      this._lookYaw -= this._lookYaw * k;
      this._lookPitch -= this._lookPitch * k;
      if (Math.abs(this._lookYaw) < 1e-4) this._lookYaw = 0;
      if (Math.abs(this._lookPitch) < 1e-4) this._lookPitch = 0;
    }
    // Derived, not integrated, so it can never disagree with the angles.
    const y = Math.abs(this._lookYaw) / LOOK_YAW_MAX;
    const p = this._lookPitch >= 0
      ? this._lookPitch / LOOK_PITCH_MAX
      : this._lookPitch / LOOK_PITCH_MIN;
    this._lookAmt = clamp01(y > p ? y : p);
  }

  /** Build the ideal camera pose for this frame into `_idealPos/_idealLook`. */
  _composeIdeal(dt, forSnap) {
    const v = this.vehicle;
    const rig = this._rig;
    const speed01 = clamp01(this._speed / TOP_SPEED);
    const drift = clamp01(v.driftIntensity !== undefined
      ? v.driftIntensity
      : (v.drifting ? clamp01(Math.abs(v.driftAngle || 0) / 0.6) : 0));

    _pivot.copy(v.position).addScaledVector(WORLD_UP, rig.pivotUp);

    // --- yaw: how far the boom follows the direction of TRAVEL --------------
    _travel.set(_vel.x, 0, _vel.z);
    const flatSpeed = _travel.length();
    let travelYaw = 0;
    if (flatSpeed > 3.5) {
      _travel.multiplyScalar(1 / flatSpeed);
      // Reversing must not whip the camera 180 degrees around the car.
      if (_travel.x * _aim.x + _travel.z * _aim.z > 0.15) {
        travelYaw = signedYaw(_aim, _travel);
      }
    } else {
      _travel.copy(_aim);
    }

    const boomYaw = clamp(travelYaw * rig.driftYaw * (0.25 + 0.75 * drift),
      -rig.maxDriftYaw, rig.maxDriftYaw);
    _tmp.copy(_aim);
    rotateY(_tmp, boomYaw);
    if (this._lookBack) rotateY(_tmp, Math.PI);

    // The aim used for the look target leans harder on travel than the boom
    // does — the boom keeps the car in frame, the look point finds the exit.
    const lookYaw = clamp(travelYaw * rig.lookDrift * (0.45 + 0.55 * drift),
      -rig.maxDriftYaw * 1.4, rig.maxDriftYaw * 1.4);
    _aimLook.copy(_aim);
    rotateY(_aimLook, lookYaw);
    if (this._lookBack) rotateY(_aimLook, Math.PI);

    // --- position ------------------------------------------------------------
    const airBlend = smoothstep(0.12, 0.85, this._airT);
    if (rig.rig) {
      // Hood / bumper: bolted to the shell, so it rolls and pitches with it.
      _pos.copy(rig.rigPos);
      if (v.quaternion) _pos.applyQuaternion(v.quaternion);
      _pos.add(v.position);
    } else if (this._mode === 'orbit') {
      this._orbitAngle += dt * (rig.orbitRate || 0.2) + this._lookDX;
      this._lookDX = 0;
      const h = clamp(rig.height + this._lookDY * 6, 1.1, 7.5);
      this._lookDY = 0;
      _pos.set(
        v.position.x + Math.sin(this._orbitAngle) * rig.dist,
        v.position.y + h,
        v.position.z + Math.cos(this._orbitAngle) * rig.dist);
    } else {
      const dist = rig.dist + rig.speedPull * speed01 + rig.airBack * airBlend;
      const height = rig.height - rig.speedDrop * speed01 + rig.airLift * airBlend;
      _right.crossVectors(WORLD_UP, _tmp).normalize();
      _pos.copy(v.position)
        .addScaledVector(_tmp, -dist)
        .addScaledVector(WORLD_UP, height)
        .addScaledVector(_right, rig.side);

      // --- right-stick manual look ------------------------------------------
      // Orbit the finished boom about the pivot: yaw around world up, then
      // elevation about the boom's own horizontal right axis. Doing it here,
      // before the clearance raycasts further down, means looking into a
      // hillside gets the same pullback as any other camera position.
      if (this._lookYaw !== 0 || this._lookPitch !== 0) {
        _off.copy(_pos).sub(_pivot);
        _off.applyAxisAngle(WORLD_UP, this._lookYaw);
        _right.crossVectors(WORLD_UP, _off);
        if (_right.lengthSq() > 1e-8) {
          _right.normalize();
          // Positive rotation about that axis lowers the boom, so raising the
          // camera is a negative angle.
          _off.applyAxisAngle(_right, -this._lookPitch);
        }
        _pos.copy(_pivot).add(_off);
      }
    }

    // --- look target ---------------------------------------------------------
    const ahead = rig.lookAhead + rig.lookAheadSpeed * speed01;
    _look.copy(v.position)
      .addScaledVector(_aimLook, ahead)
      .addScaledVector(WORLD_UP, rig.lookUp + airBlend * 0.6);
    if (rig.rig) {
      // A rig camera looks where the car points, including its pitch, or a
      // ramp take-off would leave you staring at the horizon.
      _tmp2.copy(_fwd).normalize();
      _look.copy(_pos)
        .addScaledVector(_tmp2, ahead * 0.55)
        .addScaledVector(_aimLook, ahead * 0.45)
        .addScaledVector(WORLD_UP, rig.lookUp * 0.4);
    }
    // In the air, aim down the ballistic path so the landing is on screen.
    if (airBlend > 0.01 && !rig.rig) {
      const fall = clamp(_vel.y * 0.45, -14, 4);
      _look.y += fall * airBlend;
    }

    // While the player is orbiting by hand, pull the aim back toward the car.
    // Left on the lookahead point, swinging the boom 160 degrees would slide
    // the car straight out of shot.
    if (this._lookAmt > 1e-3 && !rig.rig) {
      _cand.copy(_pivot).addScaledVector(WORLD_UP, rig.lookUp * 0.5);
      _look.lerp(_cand, this._lookAmt * 0.85);
    }

    // --- crash drama: drop to a low, wide, close angle -----------------------
    if (this._drama > 0.01) {
      _right.crossVectors(WORLD_UP, _aim).normalize();
      _cand.copy(v.position)
        .addScaledVector(_aim, -5.4)
        .addScaledVector(WORLD_UP, 0.85)
        .addScaledVector(_right, 3.4);
      _pos.lerp(_cand, this._drama * 0.9);
      _cand.copy(v.position).addScaledVector(WORLD_UP, 1.05);
      _look.lerp(_cand, this._drama * 0.9);
    }

    // --- keep the boom out of the scenery ------------------------------------
    if (!rig.rig) this._clearance(_pos, _pivot, 0.55, true);
    else this._floorOnly(_pos, 0.22);

    this._idealPos.copy(_pos);
    this._idealLook.copy(_look);
    if (forSnap) return;
  }

  /**
   * Ground / geometry clearance.
   *
   * Order matters: try to keep the boom LENGTH and buy the clearance with
   * height first (you keep the sense of speed and you gain a view of what you
   * are about to land on), and only shorten the boom when lifting it does not
   * help — which is exactly the tunnel case, where lifting is what would put
   * the camera in the rock.
   */
  _clearance(pos, pivot, margin, allowRaise) {
    const w = this.world;
    this.stats.occluded = false;
    if (!w || !w.raycast) {
      this._floorOnly(pos, 0.7);
      return;
    }

    _dir.subVectors(pos, pivot);
    let len = _dir.length();
    if (len < 1e-4) return;
    _dir.multiplyScalar(1 / len);

    if (w.raycast(pivot, _dir, len + margin, _hitA) && _hitA.hit) {
      this.stats.occluded = true;
      let placed = false;
      if (allowRaise) {
        // Two candidate lifts: enough to clear a guardrail, then a wall.
        for (let i = 1; i <= 2 && !placed; i++) {
          _cand.copy(pos).addScaledVector(WORLD_UP, i * 1.35);
          _tmp2.subVectors(_cand, pivot);
          const l2 = _tmp2.length();
          if (l2 < 1e-4) break;
          _tmp2.multiplyScalar(1 / l2);
          if (!(w.raycast(pivot, _tmp2, l2 + margin, _hitB) && _hitB.hit)) {
            pos.copy(_cand);
            placed = true;
          }
        }
      }
      if (!placed) {
        const d = Math.max(this._rig.minDist || 1.6, _hitA.distance - margin);
        pos.copy(pivot).addScaledVector(_dir, d);
        this.stats.clearancePulls++;
      }
    }

    // Local floor: a short ray straight down from the camera. Sampling the
    // ground from above instead would find a tunnel ROOF and shove the camera
    // through it.
    _tmp.copy(pos).y += 0.05;
    _dir.set(0, -1, 0);
    const floorGap = 0.7;
    if (w.raycast(_tmp, _dir, floorGap + 0.05, _hitA) && _hitA.hit) {
      pos.y = _hitA.point.y + floorGap;
    }
    // Local ceiling, checked after the lift so a tunnel bore keeps us honest.
    _tmp.copy(pos);
    _dir.set(0, 1, 0);
    if (w.raycast(_tmp, _dir, 1.0, _hitA) && _hitA.hit) {
      pos.y = Math.min(pos.y, _hitA.point.y - 0.45);
    }

    // Re-verify: raising for the floor may have re-occluded the boom.
    _dir.subVectors(pos, pivot);
    len = _dir.length();
    if (len > 1e-4) {
      _dir.multiplyScalar(1 / len);
      if (w.raycast(pivot, _dir, len + margin * 0.7, _hitA) && _hitA.hit) {
        const d = Math.max(this._rig.minDist || 1.2, _hitA.distance - margin * 0.7);
        pos.copy(pivot).addScaledVector(_dir, d);
        this.stats.clearancePulls++;
      }
    }
  }

  /** Rig cameras only need to not be underground when the car is on a kerb. */
  _floorOnly(pos, gap) {
    const w = this.world;
    if (!w || !w.raycast) return;
    _tmp.copy(pos).y += 0.05;
    _dir.set(0, -1, 0);
    if (w.raycast(_tmp, _dir, gap + 0.05, _hitA) && _hitA.hit) {
      pos.y = _hitA.point.y + gap;
    }
  }

  /**
   * Last line of defence: if the camera sphere is intersecting anything, push
   * it out along the contact normals. Cheap (one broadphase query) and it makes
   * "the camera is never inside geometry" a guarantee rather than a hope.
   */
  _depenetrate(pos) {
    const w = this.world;
    if (!w || !w.sphereContacts) return;
    const r = 0.42;
    for (let iter = 0; iter < 2; iter++) {
      const n = w.sphereContacts(pos, r, _contacts);
      if (!n) return;
      let moved = 0;
      for (let i = 0; i < n; i++) {
        const c = _contacts[i];
        if (!c || !c.normal) continue;
        const depth = c.depth !== undefined ? c.depth : 0;
        if (depth <= 0) continue;
        pos.addScaledVector(c.normal, depth + 0.02);
        moved++;
      }
      if (!moved) return;
      this.stats.contactPushes++;
    }
  }

  /** Blend the finished follow pose toward the focus framing. */
  _applyCutaway(dt) {
    const tgt = this._focusTarget;
    if (!tgt) { this._focusW = 0; return; }
    const p = tgt.isVector3 ? tgt : tgt.position;
    if (!p) { this._focusTarget = null; this._focusW = 0; return; }

    const t = this._focusT;
    const dur = this._focusDur;
    if (t >= dur) {
      this._focusW = damp(this._focusW, 0, 6, dt);
      if (this._focusW < 0.002) { this._focusW = 0; this._focusTarget = null; }
      return;
    }
    const inT = Math.min(0.45, dur * 0.3);
    const outT = Math.min(0.55, dur * 0.35);
    let w = 1;
    if (t < inT) w = smootherstep(0, inT, t);
    else if (t > dur - outT) w = 1 - smootherstep(dur - outT, dur, t);
    this._focusW = damp(this._focusW, w, 9, dt);
    if (this._focusW < 0.002) return;

    const car = this.vehicle && this.vehicle.position ? this.vehicle.position : this.position;
    _cand.addVectors(car, p).multiplyScalar(0.5);
    _dir.subVectors(p, car);
    _dir.y = 0;
    const span = _dir.length();
    if (span < 0.5) _dir.copy(_aim);
    else _dir.multiplyScalar(1 / span);
    _tmp.crossVectors(WORLD_UP, _dir).normalize();

    const back = clamp(9 + span * 0.55, 9, 26);
    _tmp2.copy(_cand)
      .addScaledVector(_tmp, back * 0.72)
      .addScaledVector(WORLD_UP, 3.1 + span * 0.08);
    this.position.lerp(_tmp2, this._focusW);
    _tmp2.copy(_cand).addScaledVector(WORLD_UP, 1.0);
    this.lookTarget.lerp(_tmp2, this._focusW);
  }

  /** Photo mode: a free-flying camera that ignores the car entirely. */
  _updateFree(dt) {
    this._freeYaw -= this._lookDX;
    this._freePitch = clamp(this._freePitch - this._lookDY, -1.45, 1.45);
    this._lookDX = 0;
    this._lookDY = 0;

    const cp = Math.cos(this._freePitch);
    _fwd.set(Math.sin(this._freeYaw) * cp, Math.sin(this._freePitch), Math.cos(this._freeYaw) * cp);
    _right.crossVectors(WORLD_UP, _fwd).normalize();

    const inp = this._freeInput;
    const sp = 14 * (1 + inp.boost * 2.5);
    _tmp.set(0, 0, 0)
      .addScaledVector(_fwd, inp.forward * sp)
      .addScaledVector(_right, inp.right * sp)
      .addScaledVector(WORLD_UP, inp.up * sp);
    // Momentum, so a photo pass is smooth enough to actually compose a shot.
    this._freeVel.lerp(_tmp, clamp01(dt * 6));
    this.position.addScaledVector(this._freeVel, dt);
    this._depenetrate(this.position);
    this.lookTarget.copy(this.position).addScaledVector(_fwd, 12);

    this._trim.fov = damp(this._trim.fov, this._targetFov(), 5, dt);
  }

  /** Steady-state FOV for the current speed and mode, before the boost kick. */
  _targetFov() {
    const rig = this._rig;
    const s = clamp01(this._speed / TOP_SPEED);
    // Slightly convex so the last third of the speed range still reads as
    // "faster" instead of saturating.
    const curve = Math.pow(s, 0.85);
    const scale = clamp(this.settings.get('fov', FOV_REFERENCE) / FOV_REFERENCE, 0.55, 1.5);
    return clamp(lerp(rig.fovLo, rig.fovHi, curve) * scale, 20, 130);
  }

  /** Push the pose onto the THREE camera, with the trims, shake and FOV. */
  _applyToCamera(dt) {
    const cam = this.camera;
    const rig = this._rig;

    // --- orientation trims ---------------------------------------------------
    // Roll opposite the turn: the horizon tips against the corner, which reads
    // as lateral load the way a banked pan does in a car chase.
    const latAccel = this._yawRate * this._speed;
    const rollTarget = clamp(-latAccel * 0.0042 * rig.roll, -rig.maxRoll, rig.maxRoll);
    springNum(this._trim, 'roll', 'rollV', rollTarget, 5.5, 1.0, dt);

    // Nose dips under braking (negative pitch looks down), lifts a touch under
    // hard acceleration.
    let pitchTarget = clamp(this._longAccel * 0.0026, -0.055, 0.030);
    if (rig.rig) pitchTarget *= 0.5;
    springNum(this._trim, 'pitch', 'pitchV', pitchTarget, 6.5, 1.0, dt);
    // Landing dip lives on its own spring so it can punch without the smoothing
    // that the braking dip needs.
    springNum(this, '_landDip', '_landDipV', 0, 9.0, 0.85, dt);

    if (rig.carRoll && this.vehicle && this.vehicle.quaternion) {
      _tmp.set(1, 0, 0).applyQuaternion(this.vehicle.quaternion);
      this._trim.roll += clamp(Math.asin(clamp(_tmp.y, -1, 1)) * rig.carRoll, -0.5, 0.5);
    }

    // --- FOV -----------------------------------------------------------------
    springNum(this._trim, 'fov', 'fovV', this._targetFov(), 4.2, 1.0, dt);
    const fov = clamp(this._trim.fov + this._fovKick, 18, 135);
    if (Math.abs(cam.fov - fov) > 1e-4) {
      cam.fov = fov;
      cam.updateProjectionMatrix();
    }
    this.fov = fov;

    // --- pose ----------------------------------------------------------------
    _targetPos.copy(this.position);
    _look.copy(this.lookTarget);

    // --- shake ---------------------------------------------------------------
    const shakeScale = clamp(this.settings.get('cameraShake', 1), 0, 2);
    let sh = 0;
    if (this._shakeT > 0 && shakeScale > 0) {
      const k = this._shakeT / this._shakeDur;
      sh = this._shakeAmp * k * k * shakeScale;
      const t = this._elapsed;
      _tmp.set(noise1(t * 26, 3), noise1(t * 31, 17), noise1(t * 23, 41))
        .multiplyScalar(sh * 0.34);
      _targetPos.add(_tmp);
      _look.addScaledVector(_tmp, -1.4);
    }
    this.shakeAmount = sh;

    if (_targetPos.distanceToSquared(_look) < 1e-6) _look.z += 1;
    cam.position.copy(_targetPos);
    cam.up.copy(WORLD_UP);
    _mat.lookAt(_targetPos, _look, WORLD_UP);
    cam.quaternion.setFromRotationMatrix(_mat);

    const roll = this._trim.roll + (sh > 0 ? noise1(this._elapsed * 19, 7) * sh * 0.03 : 0);
    if (Math.abs(roll) > 1e-5) {
      _quat.setFromAxisAngle(AXIS_Z, roll);
      cam.quaternion.multiply(_quat);
    }
    const pitch = this._trim.pitch + this._landDip;
    if (Math.abs(pitch) > 1e-5) {
      _quatB.setFromAxisAngle(AXIS_X, pitch);
      cam.quaternion.multiply(_quatB);
    }
    cam.updateMatrixWorld();
  }
}

export default ChaseCamera;
