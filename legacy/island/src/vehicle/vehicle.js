/**
 * THE CAR.
 *
 * A bespoke raycast arcade vehicle. Four suspension rays, a real load-sensitive
 * tyre model with a peak-and-falloff slip curve, a torque-curve engine with a
 * gearbox, and an arcade layer bolted on top that is generous below the limit
 * and forgiving past it.
 *
 * The three things that decide whether this feels expensive or cheap:
 *
 *  1. THE SLIP CURVE. Lateral force must rise to a peak at 6-9 degrees of slip
 *     and then *fall* to a plateau. A saturating (tanh-ish) tyre gives the
 *     "on rails, then suddenly gone" feel that reads as amateur; the falloff is
 *     what makes a slide something you can hold on the throttle and catch.
 *  2. WEIGHT TRANSFER. Braking must genuinely unload the rear, and lifting
 *     mid-corner must genuinely make it step out. Load moves through the
 *     springs (slow, felt as body motion) plus an instantaneous geometric term
 *     (fast, felt as grip changing under your right foot).
 *  3. ANTI-STUCK. It must be *impossible* to end up wedged. Five escalating
 *     layers, from per-step penetration recovery to a last-resort road respawn.
 *
 * Nothing in `update()` allocates.
 */

import * as THREE from 'three';
import { bus, EV } from '../core/events.js';
import { Settings } from '../core/settings.js';
import { clamp, clamp01, lerp, damp } from '../core/rng.js';
import { SURFACE } from '../art/palette.js';
import { tuningFor, engineTorque, GRAVITY } from './tuning.js';

// ---------------------------------------------------------------------------
// Module scratch. Every one of these exists so `update()` can stay allocation
// free at 120 Hz with eight cars in the world.
// ---------------------------------------------------------------------------
/**
 * Boost is a hold, not a resource. Earning it back was tied to the scoring
 * system (drifts, near misses, smashes), and a free-drive build has no scoring
 * loop to feed it — so a finite meter just meant boost was empty most of the
 * time. Set false to restore the burn-and-earn behaviour.
 */
const INFINITE_BOOST = true;

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _v4 = new THREE.Vector3();
const _v5 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _lat = new THREE.Vector3();
const _rel = new THREE.Vector3();
const _push = new THREE.Vector3();
const _tq = new THREE.Vector3();
const _imp = new THREE.Vector3();
const _q0 = new THREE.Quaternion();
const _q1 = new THREE.Quaternion();
const _down = new THREE.Vector3(0, -1, 0);
const _worldUp = new THREE.Vector3(0, 1, 0);
const _contacts = [];
const _respawnOut = { position: new THREE.Vector3(), heading: 0 };
/** Shaped so `RoadNetwork.nearest()` can write into it without allocating. */
const _nearOut = {
  edgeId: '', t: 0, lateral: 0, distance: Infinity, onRoad: false,
  point: new THREE.Vector3(), tangent: new THREE.Vector3(0, 0, 1),
  normal: new THREE.Vector3(0, 1, 0), width: 12, banking: 0, surface: 0,
};

function makeHit() {
  return {
    hit: false,
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    distance: Infinity,
    surface: SURFACE.ASPHALT,
    object: null,
  };
}
const _hit = makeHit();
const _hitB = makeHit();

const RAD2DEG = 180 / Math.PI;

/**
 * Pacejka-shaped slip curve, normalised to a peak of 1.
 *
 * `y = sin(C · atan(B·x))` — the whole model in one line. `C` is chosen so the
 * curve settles at `plateau` far past the peak, `B` so the peak lands exactly
 * at `peakX`. Returns the two constants; evaluation is `slipCurve()` below.
 */
function curveConsts(plateau, peakX) {
  const p = clamp(plateau, 0.30, 0.96);
  const C = 1 + (1 - (2 / Math.PI) * Math.asin(p));
  const B = Math.tan(Math.PI / (2 * C)) / Math.max(1e-4, peakX);
  return { B, C };
}

/** Evaluate the normalised slip curve. Odd in `x`, peak 1 at `peakX`. */
function slipCurve(x, B, C) {
  return Math.sin(C * Math.atan(B * x));
}

/** Slope of the curve at the origin — the tyre's cornering stiffness. */
function slipStiffness(B, C) {
  return B * C;
}

let _nextVehicleId = 1;

export class Vehicle {
  constructor({
    world, physics = null, tuning = null, tuningId = null,
    position = null, heading = 0, index = 0, isPlayer = false, name = null,
  } = {}) {
    this.world = world;
    this.physics = physics;
    this.index = index;
    this.isPlayer = !!isPlayer;
    this.id = _nextVehicleId++;

    // Accept either a resolved tuning object, an id, or nothing at all.
    let t = tuning;
    if (!t || typeof t.springF !== 'number') {
      t = tuningFor(tuningId || (t && t.id) || 'komorebi');
    }
    this.tuning = t;
    this.tuningId = t.id;
    this.name = name || t.name;
    this.carClass = t.class;
    this.gravity = t.gravity ?? GRAVITY;

    // --- rigid body state --------------------------------------------------
    this.position = new THREE.Vector3(0, 2, 0);
    this.quaternion = new THREE.Quaternion();
    this.velocity = new THREE.Vector3();
    this.angularVelocity = new THREE.Vector3();
    this.mass = t.mass;
    this.invMass = 1 / t.mass;

    this.forward = new THREE.Vector3(0, 0, 1);
    this.right = new THREE.Vector3(1, 0, 0);
    this.up = new THREE.Vector3(0, 1, 0);

    this.bodyBox = new THREE.Box3();

    // --- telemetry ---------------------------------------------------------
    this.speed = 0;
    this.speedKmh = 0;
    this.rpm = t.idleRpm;
    this.gear = 1;
    this.throttle = 0;
    this.brakeInput = 0;
    this.steerAngle = 0;
    this.steerNorm = 0;
    this.onGround = false;
    this.groundedWheels = 0;
    this.airTime = 0;
    this.surface = SURFACE.ASPHALT;
    this.drifting = false;
    this.driftAngle = 0;
    this.driftIntensity = 0;
    this.slipRatio = 0;
    this.lateralG = 0;
    this.longitudinalG = 0;
    this.boostAmount = 0.35;
    this.boosting = false;
    this.boostCharge = 0;
    this.damage = 0;
    this.wrecked = false;
    this.engineLoad = 0;
    this.shifting = false;
    this.revLimiting = false;
    this.wheelspin = 0;
    this.airborne = false;
    this.recovering = false;
    this.lastImpactSpeed = 0;
    this.odometer = 0;

    // --- wheels ------------------------------------------------------------
    this.wheels = [];
    const halfTrack = t.track * 0.5;
    for (let i = 0; i < 4; i++) {
      const front = i < 2;
      const left = (i & 1) === 0;
      this.wheels.push({
        index: i,
        front,
        left,
        localMount: new THREE.Vector3(
          left ? -halfTrack : halfTrack,
          front ? t.mountYF : t.mountYR,
          front ? t.cgToFront : -t.cgToRear),
        worldPos: new THREE.Vector3(),
        worldMount: new THREE.Vector3(),
        contact: false,
        contactPoint: new THREE.Vector3(),
        contactNormal: new THREE.Vector3(0, 1, 0),
        /** 0..1 fraction of available travel used. */
        compression: 0,
        compressionM: 0,
        prevCompressionM: 0,
        suspLength: front ? t.travelF : t.travelR,
        travel: front ? t.travelF : t.travelR,
        radius: t.wheelRadius,
        load: 0,
        suspForce: 0,
        spin: 0,
        spinAngle: 0,
        steer: 0,
        slip: 0,
        slipRatio: 0,
        skid: 0,
        surface: SURFACE.ASPHALT,
        fx: 0,
        fy: 0,
        object: null,
        bottomedOut: false,
      });
    }

    // Precomputed tyre curve constants — four numbers that define the feel.
    const cf = curveConsts(t.plateauF, t.peakSlipRadF);
    const cr = curveConsts(t.plateauR, t.peakSlipRadR);
    const cl = curveConsts(t.plateauLong, t.peakSlipRatio);
    this._latBF = cf.B; this._latCF = cf.C;
    this._latBR = cr.B; this._latCR = cr.C;
    this._lonB = cl.B; this._lonC = cl.C;
    this._lonStiff = slipStiffness(cl.B, cl.C);

    // --- body collision proxy: two rows of three spheres -------------------
    this._spheres = [];
    for (let iz = -1; iz <= 1; iz++) {
      for (let ix = -1; ix <= 1; ix += 2) {
        this._spheres.push(new THREE.Vector3(
          ix * t.bodySphereX, t.bodySphereY, iz * t.bodySphereZ));
      }
    }
    this._sphereWorld = this._spheres.map(() => new THREE.Vector3());
    this.bodyRadius = t.bodyRadius;
    /** Coarse spheres used for car-vs-car, along the centreline. */
    this._shuntLocal = [
      new THREE.Vector3(0, t.bodySphereY, t.bodySphereZ),
      new THREE.Vector3(0, t.bodySphereY, 0),
      new THREE.Vector3(0, t.bodySphereY, -t.bodySphereZ),
    ];
    this._shuntWorld = this._shuntLocal.map(() => new THREE.Vector3());
    this.shuntRadius = Math.max(t.dims.width, t.dims.height) * 0.5;

    // --- accumulators ------------------------------------------------------
    this._force = new THREE.Vector3();
    this._torque = new THREE.Vector3();
    this._accelLong = 0;
    this._accelLat = 0;

    // --- input -------------------------------------------------------------
    this._in = {
      throttle: 0, brake: 0, steer: 0, handbrake: 0, boost: 0,
      reset: false, lookBack: false, horn: false,
    };
    this._prevThrottle = 0;
    this._prevHandbrake = 0;
    this._resetLatch = false;

    // --- gearbox -----------------------------------------------------------
    this._shiftTimer = 0;
    this._shiftKick = 0;
    this._revLimitTimer = 0;
    this._gearHold = 0;
    this._clutch = 1;
    this._forwardArm = 0;

    // --- state machines ----------------------------------------------------
    this._stuckTimer = 0;
    this._invertTimer = 0;
    this._wiggleTimer = 0;
    this._wigglePhase = 0;
    // Real-displacement tracker for the stuck detector (see _antiStuck).
    this._dispRefX = 0;
    this._dispRefZ = 0;
    this._dispRefT = 0;
    this._dispSpeed = 10;
    this._cohereRefX = 0;
    this._cohereRefZ = 0;
    this._cohereRefT = 0;
    this._coherePinned = 0;
    this._submergedTimer = 0;
    this._inPlaceTries = 0;
    this._lastInPlaceAt = -1e9;
    this._jumpLatch = false;
    this._jumpCooldown = 0;
    this._buriedTimer = 0;
    this._groundCheckPhase = index & 3;
    this._airLandTimer = 0;
    this._scrapeTimer = 0;
    this._impactCooldown = 0;
    this._ploughTimer = 0;
    this._driftTimer = 0;
    this._driftEmit = false;
    this._boostEarn = 0;
    this._nearMissCooldown = 0;
    this._contactDepth = 0;
    this._hadBodyContact = false;
    this._blockedTimer = 0;
    this._escapeNormal = new THREE.Vector3();
    this._recoverTarget = new THREE.Vector3();
    this._recoverQuat = new THREE.Quaternion();
    this._recoverTimer = 0;
    this._resets = 0;
    this._time = 0;

    // --- boost earn/burn ---------------------------------------------------
    this._boostLatch = false;
    this._unsub = [];
    this._unsub.push(bus.on(EV.PROP_DESTROYED, (p) => {
      if (p && p.source === this) this.earnBoost(0.035, 'smash');
    }));
    this._unsub.push(bus.on(EV.TAKEDOWN, (p) => {
      if (p && p.attacker === this) this.earnBoost(0.34, 'takedown');
    }));
    this._unsub.push(bus.on(EV.NEAR_MISS, (p) => {
      if (p && p.vehicle === this) this.earnBoost(0.05, 'nearmiss');
    }));

    const startHeading = heading || 0;
    this.reset(position, startHeading);
  }

  // =========================================================================
  // Public API
  // =========================================================================

  setInput(input) {
    if (!input) return;
    const i = this._in;
    i.throttle = clamp01(+input.throttle || 0);
    i.brake = clamp01(+input.brake || 0);
    i.steer = clamp(+input.steer || 0, -1, 1);
    i.handbrake = clamp01(+input.handbrake || 0);
    i.boost = clamp01(+input.boost || 0);
    i.lookBack = !!input.lookBack;
    i.horn = !!input.horn;
    // `reset` is a tapped flag; latch it so a slow sim step cannot miss it.
    if (input.reset) this._resetLatch = true;
    if (input.jump) this._jumpLatch = true;
  }

  /** Hard place the car. Clears all motion and every stuck timer. */
  reset(position = null, heading = null) {
    const t = this.tuning;
    if (position) {
      this.position.copy(position);
    } else if (this.world && this.world.sampleGround) {
      this.world.sampleGround(this.position.x, this.position.z, _hit);
      this.position.y = _hit.point.y + t.cgHeight;
    }
    if (heading === null || heading === undefined) heading = this._heading || 0;
    this._heading = heading;
    this.quaternion.setFromAxisAngle(_worldUp, heading);
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this._force.set(0, 0, 0);
    this._torque.set(0, 0, 0);
    this._accelLong = 0;
    this._accelLat = 0;
    this.speed = 0;
    this.speedKmh = 0;
    this.gear = 1;
    // No reverse for the first moment after a spawn/reset: whatever inputs are
    // mid-flight during boot or a respawn cannot put the box in R.
    this._reverseLockout = 0.35;
    this._reverseArm = 0;
    this._forwardArm = 0;
    this.rpm = t.idleRpm;
    this.airTime = 0;
    this.airborne = false;
    this.drifting = false;
    this.driftAngle = 0;
    this.driftIntensity = 0;
    this.slipRatio = 0;
    this.wrecked = false;
    this.recovering = false;
    this._stuckTimer = 0;
    this._invertTimer = 0;
    this._wiggleTimer = 0;
    this._buriedTimer = 0;
    this._recoverTimer = 0;
    this._shiftTimer = 0;
    this._revLimitTimer = 0;
    this._dispRefX = this.position.x;
    this._dispRefZ = this.position.z;
    this._dispRefT = 0;
    this._dispSpeed = 10;
    this._cohereRefX = this.position.x;
    this._cohereRefZ = this.position.z;
    this._cohereRefT = 0;
    this._coherePinned = 0;
    this._submergedTimer = 0;
    this._contactDepth = 0;
    this._hadBodyContact = false;
    this._blockedTimer = 0;
    this._escapeNormal.set(0, 0, 0);
    for (const w of this.wheels) {
      w.spin = 0; w.compression = 0; w.compressionM = 0;
      w.prevCompressionM = 0; w.load = 0; w.suspForce = 0;
      w.contact = false; w.slip = 0; w.slipRatio = 0; w.skid = 0;
    }
    this._updateBasis();
    this._updateBox();
  }

  /**
   * Put the car back on the nearest road, facing along it. Defensive about the
   * world's helpers: several of them are optional or land later.
   */
  respawnOnRoad(fade = true) {
    const spot = this._findRespawn(this.position.x, this.position.z);
    // A gentle forward roll means the car is never "parked" after a recovery,
    // which is what makes a rescue read as a rescue and not as a punishment.
    this.reset(spot.position, spot.heading);
    _v0.set(Math.sin(spot.heading), 0, Math.cos(spot.heading));
    this.velocity.copy(_v0).multiplyScalar(4.0);
    this._resets++;
    if (fade) bus.emit(EV.CAR_RESET, { vehicle: this, point: this.position });
  }

  /** External hit (powerplays, explosions, the physics world). */
  applyHit(impulse, point, other = null) {
    if (!impulse) return;
    _v0.copy(impulse);
    if (!isFiniteVec(_v0)) return;
    this.velocity.addScaledVector(_v0, this.invMass);
    if (point) {
      _rel.copy(point).sub(this.position);
      _tq.crossVectors(_rel, _v0);
      this._applyAngularImpulse(_tq);
    }
    const sev = _v0.length() * this.invMass;
    if (sev > 2) {
      this.damage = clamp01(this.damage + sev / (52 * this.tuning.toughness));
      bus.emit(EV.CAR_IMPACT, {
        vehicle: this, other, speed: sev, point: point || this.position,
        normal: _v0.clone().normalize(), severity: clamp01(sev / 28),
      });
      if (this.damage >= 1 && !this.wrecked) this._wreck(other);
    }
  }

  /** Add to the boost tank. `amount` is a fraction of a full tank. */
  earnBoost(amount, kind = '') {
    if (!(amount > 0) || this.wrecked) return;
    const a = amount * (this.tuning.boostYield || 1);
    this.boostAmount = clamp01(this.boostAmount + a);
    this._boostEarn += a;
  }

  dispose() {
    for (const off of this._unsub) {
      try { off(); } catch (err) { console.error('[vehicle] unsubscribe threw', err); }
    }
    this._unsub.length = 0;
  }

  // =========================================================================
  // The step
  // =========================================================================

  update(dt, state) {
    if (!(dt > 0)) return;
    if (dt > 0.05) dt = 0.05;          // never integrate a stall
    this._time += dt;

    if (!this._sane()) return;         // hard reset already done

    const t = this.tuning;
    const inp = this._in;

    this._impactCooldown = Math.max(0, this._impactCooldown - dt);
    this._nearMissCooldown = Math.max(0, this._nearMissCooldown - dt);
    this._scrapeTimer = Math.max(0, this._scrapeTimer - dt);

    // Manual reset beats everything.
    if (this._resetLatch) {
      this._resetLatch = false;
      this.respawnOnRoad(true);
      return;
    }

    // A recovery glide owns the whole step: no forces, no collision.
    if (this.recovering) {
      this._recoverStep(dt);
      return;
    }

    this._updateBasis();
    this.speed = this.velocity.length();
    this.speedKmh = this.speed * 3.6;

    this._force.set(0, 0, 0);
    this._torque.set(0, 0, 0);
    const stepStartX = this.position.x;
    const stepStartZ = this.position.z;

    this._steering(dt, inp);
    this._suspension(dt);
    this._antiRoll();
    this._weightTransfer();
    const axleTorque = this._engine(dt, inp);
    this._tyres(dt, inp, axleTorque);
    this._arcade(dt, inp);
    this._aero(dt, inp);
    this._keelAssist(dt);
    if (!this.onGround) this._airControl(dt, inp);
    this._boost(dt, inp);
    this._bunnyHop(dt);

    this._integrate(dt);

    this._bodyCollision(dt);
    const movedStep = Math.hypot(
      this.position.x - stepStartX, this.position.z - stepStartZ);
    const claimedStep = Math.hypot(this.velocity.x, this.velocity.z) * dt;
    if (this._hadBodyContact && claimedStep > 0.025 &&
        movedStep < claimedStep * 0.55) {
      this._blockedTimer += dt;
      // Repeated position correction with a large retained velocity is the
      // classic "speedometer says 80, car is pinned to a wall" glitch. Bleed
      // it at the contact, before telemetry and tyre forces can amplify it.
      this.velocity.multiplyScalar(Math.exp(-30 * dt));
    } else {
      this._blockedTimer = Math.max(0, this._blockedTimer - dt * 3);
    }
    if (state && state.vehicles) this._carVsCar(dt, state.vehicles);
    this._antiStuck(dt, inp);

    this._updateBasis();
    this._updateBox();
    this._telemetry(dt);

    if (!this._sane()) return;
    this.odometer += this.speed * dt;
  }

  /**
   * Keel assist — the reason an arcade car almost never rolls over.
   *
   * Physically the roll moment from cornering scales with cg height, and any
   * honest raycast car with a believable cg will lift its inside wheels in a
   * hard kerb-clip. Real arcade racers all cheat here: below the roll angle a
   * stunt needs, an invisible keel shoves the roof back upright. The torque is
   * progressive — nothing until ~12° of lean beyond the surface slope, then
   * rising steeply — so banked roads and landing wobbles are untouched but a
   * flip simply never completes. Roll rate is damped alongside so the car
   * cannot pole-vault over the assist with angular momentum.
   */
  _keelAssist(dt) {
    if (this.groundedWheels === 0) return;   // airborne is _airControl's job
    // Average contact normal of whatever wheels are down.
    _v4.set(0, 0, 0);
    for (const w of this.wheels) if (w.contact) _v4.add(w.contactNormal);
    if (_v4.lengthSq() < 1e-6) return;
    _v4.normalize();

    const cosLean = clamp(this.up.dot(_v4), -1, 1);
    const lean = Math.acos(cosLean);
    // ~9 degrees of free lean. Banking, body roll and landing wobble all still
    // live inside this, but a corner no longer gets to start a topple: GTA and
    // Burnout cars simply do not roll from cornering, and that is the feel the
    // game is after.
    const dead = 0.155;
    if (lean > dead) {
      // Axis that rotates `up` toward the surface normal.
      _v0.crossVectors(this.up, _v4);
      const sin = _v0.length();
      if (sin > 1e-5) {
        _v0.multiplyScalar(1 / sin);
        const excess = lean - dead;
        // Quadratic ramp: gentle at first contact with the assist, decisive
        // (~30 rad/s²) by the time the car is at 45°. The old curve was half
        // this and a tip that got past ~35 degrees would keep going over.
        const strength = excess * excess * 52 + excess * 10;
        _v0.multiplyScalar(strength * dt);
        this.angularVelocity.add(_v0);
      }
      // Damp only the roll/pitch component of spin, never yaw — killing yaw
      // here would fight drifts, which are the whole point of the game.
      const yawPart = this.angularVelocity.dot(_v4);
      _v1.copy(_v4).multiplyScalar(yawPart);
      _v0.copy(this.angularVelocity).sub(_v1);      // roll+pitch spin
      const dampK = Math.min(1, (lean - dead) * 3.6) * 9.0;
      this.angularVelocity.addScaledVector(_v0, -Math.min(0.92, dampK * dt));
    }
  }

  /**
   * Bunny hop.
   *
   * A flat vertical kick that leaves horizontal velocity completely untouched,
   * so a hop never costs you speed — you sail over the obstacle at exactly the
   * pace you arrived. Requires two wheels down (you cannot hop off thin air),
   * and a short cooldown stops a held button turning the car into a pogo stick.
   */
  _bunnyHop(dt) {
    this._jumpCooldown = Math.max(0, this._jumpCooldown - dt);
    if (!this._jumpLatch) return;
    this._jumpLatch = false;
    if (this._jumpCooldown > 0 || this.groundedWheels < 2 || this.recovering) return;

    this._jumpCooldown = 0.55;
    // Straight up in WORLD space, not along the car's up: hopping on a banked
    // corner should clear the kerb, not fire you sideways off the camber.
    // v²/2g at g=25 gives ~2.9 m of rise — enough to clear a fence, a hay
    // bale, or a parapet you have no business clearing. (7.6 gave 1.2 m, which
    // read as a hiccup rather than a jump.)
    const kick = 12.0;
    if (this.velocity.y < kick) this.velocity.y = kick;
    // Unload the suspension so the visual squash reads as a launch, and give a
    // touch of nose-up so the car clears an obstacle front-wheels-first.
    for (const w of this.wheels) { w.compression = 0; w.compressionM = 0; w.contact = false; }
    this.groundedWheels = 0;
    this.onGround = false;
    // A whisper of nose-up for style. This was -0.5, tuned for the 1.2 m hop;
    // on the 2.9 m one that much spin outran the auto-level and the car came
    // down tail-first, then sat parked on its back bumper.
    this.angularVelocity.addScaledVector(this.right, -0.15);
    bus.emit(EV.CAR_AIRBORNE, { vehicle: this, speed: this.speed, hop: true });
  }

  // =========================================================================
  // Steering
  // =========================================================================

  _steering(dt, inp) {
    const t = this.tuning;
    const v = this.speed;
    // Speed-sensitive lock: 42 degrees in a car park, 9 at 300 km/h. Without
    // this the car is undriveable at speed and feels twitchy on a pad.
    const s = v / t.steerLockRef;
    const lockScale = t.steerLockMin + (1 - t.steerLockMin) / (1 + s * s);
    const maxLock = t.steerLockRad * lockScale;

    // InputState is documented as -1 = left, +1 = right (CONTRACTS.md §3), but
    // this vehicle's local basis puts +X on the driver's LEFT: with forward =
    // +Z and up = +Y, screen-right is world -X. The wheel direction downstream
    // is built as (sin(steer), 0, cos(steer)), i.e. positive steer swings the
    // wheels toward +X, so the input has to be inverted to make "steer right"
    // turn right. Doing it here, at the one boundary where player intent
    // becomes a steer angle, keeps everything downstream — Ackermann, the yaw
    // assist, the drift target, the visual wheel angle — on a single
    // consistent convention.
    const steerCmd = -inp.steer;
    let target = steerCmd * maxLock;

    // Counter-steer assist. Reads the body's sideslip and steers into the
    // slide for you, scaled by the player's own assist preference. It only
    // ever *adds* lock in the direction you are already sliding — it can never
    // fight a deliberate input, which is what stops it feeling autonomous.
    const assist = clamp01(Settings.get('steerAssist', 0.5)) * t.counterSteer;
    if (assist > 0 && this.onGround && v > 5) {
      _v0.copy(this.velocity);
      const vx = _v0.dot(this.right);
      const vz = _v0.dot(this.forward);
      const beta = Math.atan2(vx, Math.abs(vz) + 1.0);
      const counter = clamp(beta * assist * 1.15, -maxLock, maxLock);
      // Blend out when the driver is actively steering the other way. Compare
      // against the converted command, not the raw input — they are opposite
      // signs, and using the raw value here inverted the whole test.
      const opposing = steerCmd * counter < -0.02 ? 0.35 : 1;
      target = clamp(target + counter * opposing, -maxLock * 1.4, maxLock * 1.4);
    }

    const rate = (Math.abs(target) > Math.abs(this.steerAngle) ? t.steerRate : t.steerReturnRate);
    this.steerAngle = damp(this.steerAngle, target, rate, dt);
    this.steerNorm = t.steerLockRad > 0 ? this.steerAngle / t.steerLockRad : 0;

    const w = this.wheels;
    // A touch of Ackermann: the inside wheel turns more. Cheap, and it stops
    // the front axle scrubbing in slow hairpins.
    const ack = 0.14;
    w[0].steer = this.steerAngle * (this.steerAngle < 0 ? 1 + ack : 1 - ack);
    w[1].steer = this.steerAngle * (this.steerAngle > 0 ? 1 + ack : 1 - ack);
    w[2].steer = 0;
    w[3].steer = 0;
  }

  // =========================================================================
  // Suspension
  // =========================================================================

  _suspension(dt) {
    const t = this.tuning;
    const world = this.world;
    let grounded = 0;
    let surfaceVotes = -1;
    let bestLoad = 0;

    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      const travel = w.travel;
      const k = w.front ? t.springF : t.springR;
      const c = w.front ? t.damperF : t.damperR;
      const reb = w.front ? t.reboundMulF : t.reboundMulR;
      const maxF = w.front ? t.maxSuspForceF : t.maxSuspForceR;

      w.worldMount.copy(w.localMount).applyQuaternion(this.quaternion).add(this.position);
      w.prevCompressionM = w.compressionM;

      // Start the ray above the mount so a wheel that has sunk into geometry
      // still finds the surface it is standing on rather than reporting air.
      const lift = 0.35;
      _v0.copy(w.worldMount).addScaledVector(this.up, lift);
      _v1.copy(this.up).multiplyScalar(-1);
      const maxDist = lift + travel + w.radius;

      let hit = false;
      if (world && world.raycast) {
        hit = world.raycast(_v0, _v1, maxDist, _hit) && _hit.hit;
      }

      if (hit) {
        const d = _hit.distance - lift;
        const raw = travel + w.radius - d;
        if (raw > 0) {
          const nDotUp = _hit.normal.dot(this.up);
          if (nDotUp > 0.15) {
            w.contact = true;
            w.contactPoint.copy(_hit.point);
            w.contactNormal.copy(_hit.normal);
            w.surface = _hit.surface;
            w.object = _hit.object;
            w.compressionM = raw > travel ? travel : raw;
            w.compression = travel > 0 ? w.compressionM / travel : 0;
            w.suspLength = travel - w.compressionM;
            w.worldPos.copy(w.worldMount).addScaledVector(this.up, -(travel - w.compressionM));

            // Damper velocity from the true point velocity of the mount.
            _rel.copy(w.worldMount).sub(this.position);
            _v2.crossVectors(this.angularVelocity, _rel).add(this.velocity);
            const suspVel = -_v2.dot(this.up);

            let f = k * w.compressionM;
            // Progressive bump stop: the last tenth of the travel is a rubber
            // block, not a spring. This is what stops a 2 m drop bottoming out
            // into an infinitely stiff wall and throwing the car.
            const stopAt = travel * 0.86;
            w.bottomedOut = w.compressionM > stopAt;
            if (w.bottomedOut) {
              const over = (w.compressionM - stopAt) / Math.max(1e-4, travel - stopAt);
              f += k * 5.5 * over * over * (travel - stopAt);
            }
            f += c * suspVel * (suspVel < 0 ? reb : 1);
            if (f < 0) f = 0;
            if (f > maxF) f = maxF;
            // Off-camber surfaces carry less of the load through the strut.
            f *= nDotUp;
            w.suspForce = f;
            w.load = f;
            grounded++;
            if (f > bestLoad) { bestLoad = f; surfaceVotes = _hit.surface; }

            _v3.copy(this.up).multiplyScalar(f);
            this._addForceAt(_v3, w.worldMount);
            continue;
          }
        }
      }

      // Airborne wheel: droop to full extension, no load.
      w.contact = false;
      w.compressionM = 0;
      w.compression = 0;
      w.suspLength = travel;
      w.suspForce = 0;
      w.load = 0;
      w.bottomedOut = false;
      w.worldPos.copy(w.worldMount).addScaledVector(this.up, -travel);
    }

    this.groundedWheels = grounded;
    this.onGround = grounded > 0;
    if (surfaceVotes >= 0) this.surface = surfaceVotes;
  }

  /**
   * Anti-roll bars. Transfer load across an axle in proportion to the
   * difference in compression. Front-biased ARBs are what give a car
   * understeer at the limit; rear-biased ones let it rotate.
   */
  _antiRoll() {
    const t = this.tuning;
    for (let axle = 0; axle < 2; axle++) {
      const a = this.wheels[axle * 2];
      const b = this.wheels[axle * 2 + 1];
      if (!a.contact && !b.contact) continue;
      const arb = axle === 0 ? t.arbF : t.arbR;
      const diff = (a.compressionM - b.compressionM) * arb;
      if (a.contact) {
        const f = clamp(-diff, -a.load * 0.85, a.load * 2.0);
        a.load = Math.max(0, a.load + f);
        _v3.copy(this.up).multiplyScalar(f);
        this._addForceAt(_v3, a.worldMount);
      }
      if (b.contact) {
        const f = clamp(diff, -b.load * 0.85, b.load * 2.0);
        b.load = Math.max(0, b.load + f);
        _v3.copy(this.up).multiplyScalar(f);
        this._addForceAt(_v3, b.worldMount);
      }
    }
  }

  /**
   * Geometric load transfer, on TOP of what the springs already did.
   *
   * A pure spring model transfers load only as fast as the body can roll and
   * pitch, which is a beat too slow to drive by. Real suspension links carry a
   * chunk of it instantly. This adds that instantaneous share to the tyre load
   * only — it is a grip effect, not a force, so it cannot destabilise anything,
   * and it sums to zero across each axle so total load is preserved.
   */
  _weightTransfer() {
    const t = this.tuning;
    const gain = 0.55;
    const dLong = this.mass * this._accelLong * t.cgHeight / t.wheelbase * gain;
    const dLat = this.mass * this._accelLat * t.cgHeight / t.track * gain;
    // Roll couple distribution: a stiffer axle takes more of the lateral shift.
    const rollF = clamp01((t.springF + t.arbF) /
      Math.max(1e-3, t.springF + t.arbF + t.springR + t.arbR));

    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      if (!w.contact) continue;
      const zSign = w.front ? 1 : -1;
      const xSign = w.left ? -1 : 1;
      const share = w.front ? rollF : 1 - rollF;
      let d = -zSign * dLong * 0.5;
      d += -xSign * dLat * share;
      w.load = Math.max(0, w.load + d);
    }
  }

  // =========================================================================
  // Engine + gearbox
  // =========================================================================

  _engine(dt, inp) {
    const t = this.tuning;
    const gears = t.gears;

    // Which wheels are driven?
    const driveFront = t.drive === 'fwd' || t.drive === 'awd';
    const driveRear = t.drive === 'rwd' || t.drive === 'awd';

    let spinSum = 0, spinCount = 0;
    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      if ((w.front && driveFront) || (!w.front && driveRear)) {
        spinSum += w.spin;
        spinCount++;
      }
    }
    const drivenSpin = spinCount ? spinSum / spinCount : 0;

    const vLong = this.velocity.dot(this.forward);

    // --- gear selection ----------------------------------------------------
    this._shiftTimer = Math.max(0, this._shiftTimer - dt);
    this._gearHold = Math.max(0, this._gearHold - dt);
    this._shiftKick = Math.max(0, this._shiftKick - dt);
    this.shifting = this._shiftTimer > 0;

    // Reverse: the opposite pedal first brakes the current direction, then
    // changes gear as the car reaches walking pace. Compare the pedals against
    // each other instead of waiting for the released pedal to decay to zero:
    // InputManager deliberately smooths keyboard edges, and the old absolute
    // thresholds added almost half a second of dead time to every direction
    // change.
    this._reverseLockout = Math.max(0, (this._reverseLockout || 0) - dt);
    const forwardIntent = inp.throttle > 0.20 && inp.throttle > inp.brake + 0.12;
    const reverseIntent = inp.brake > 0.24 && inp.brake > inp.throttle + 0.12;
    if (this.gear > 0 && reverseIntent && vLong < 0.8 &&
        this.speed < 2.8 && this._reverseLockout <= 0) {
      this._reverseArm = (this._reverseArm || 0) + dt;
    } else {
      this._reverseArm = Math.max(0, (this._reverseArm || 0) - dt * 4);
    }
    if (this.gear > 0 && this._reverseArm > 0.08) {
      this.gear = -1;
      this._gearHold = 0.08;
      this._reverseArm = 0;
      // A wheel still spinning forward can spend a full second fighting the
      // engine after the chassis has stopped. Remove only that wrong-way spin;
      // wheel speed already matching reverse is left untouched.
      for (const w of this.wheels) if (w.spin > 0) w.spin *= 0.08;
    }
    if (this.gear === -1 && forwardIntent && vLong > -2.8) {
      this._forwardArm += dt;
    } else {
      this._forwardArm = Math.max(0, this._forwardArm - dt * 4);
    }
    if (this.gear === -1 && this._gearHold <= 0 && this._forwardArm > 0.06) {
      this.gear = 1;
      this._gearHold = 0.08;
      this._forwardArm = 0;
      for (const w of this.wheels) if (w.spin < 0) w.spin *= 0.08;
    }

    const reverse = this.gear === -1;
    const ratio = reverse ? -t.reverseGear : gears[Math.max(0, this.gear - 1)];
    const overall = ratio * t.finalDrive;

    // --- rpm ---------------------------------------------------------------
    // Engine speed follows the driven wheels through the gearbox, with a
    // clutch that slips near a standstill so the engine never stalls.
    let rpmFromWheels = Math.abs(drivenSpin * overall) * (30 / Math.PI);
    const clutchSpeed = Math.min(1, Math.abs(vLong) / 4.5);
    this._clutch = clutchSpeed;
    const launchRpm = t.idleRpm + (t.redlineRpm * 0.55 - t.idleRpm) * inp.throttle;
    let rpm = lerp(Math.max(rpmFromWheels, t.idleRpm * 0.6), rpmFromWheels, clutchSpeed);
    if (clutchSpeed < 1) rpm = Math.max(rpm, lerp(launchRpm, t.idleRpm, clutchSpeed));
    rpm = clamp(rpm, t.idleRpm, t.redlineRpm * 1.03);
    // Smooth a little: raw wheel-derived rpm is noisy when a tyre is spinning.
    this.rpm = damp(this.rpm, rpm, 26, dt);

    // --- automatic gearbox -------------------------------------------------
    // An automatic never holds a high gear at walking pace. Without this snap,
    // the launch clutch-slip rpm (which reads ~55% of redline at full throttle)
    // sits above the shift-up point and walks the box all the way to top gear
    // while the car is stationary — leaving it revving in 5th with no torque,
    // which is exactly the "can't pull away without boost" failure.
    if (!reverse && this.gear > 1 && this.speed < 2.2 && this._shiftTimer <= 0) {
      this.gear = 1;
      this._gearHold = 0.2;
    }
    if (!reverse && this._shiftTimer <= 0 && this._gearHold <= 0) {
      const nGears = gears.length;
      // Gate upshifts on clutch engagement: while the clutch slips, rpm is the
      // launch flare, not road speed, and shifting on it is meaningless.
      if (this._clutch > 0.85 &&
          this.gear < nGears && this.rpm > t.shiftUpRpm && inp.throttle > 0.12) {
        this.gear++;
        this._shiftTimer = t.shiftTime;
        this._gearHold = t.shiftTime + 0.22;
        // Shift kick: a brief torque overshoot as the clutch re-engages. It is
        // physically a driveline shock and perceptually the "punch" of a shift.
        this._shiftKick = 0.18;
      } else if (this.gear > 1 && this.rpm < t.shiftDownRpm) {
        this.gear--;
        this._shiftTimer = t.shiftTime * 0.7;
        this._gearHold = t.shiftTime + 0.18;
        // Rev-match: blip to where the engine will actually be in the new gear
        // so the downshift does not send a braking shock through the tyres.
        const newRatio = gears[this.gear - 1] * t.finalDrive;
        this.rpm = clamp(Math.abs(drivenSpin * newRatio) * (30 / Math.PI),
          t.idleRpm, t.redlineRpm);
      }
    }

    // --- rev limiter: bounce, do not clip ----------------------------------
    this._revLimitTimer = Math.max(0, this._revLimitTimer - dt);
    if (this.rpm >= t.redlineRpm * 0.998 && this._revLimitTimer <= 0) {
      this._revLimitTimer = 0.075;
    }
    this.revLimiting = this._revLimitTimer > 0;

    // --- torque ------------------------------------------------------------
    let throttle = inp.throttle;
    if (reverse) {
      // The accelerator is braking while reverse motion is being removed; do
      // not simultaneously keep driving the wheels backwards.
      throttle = forwardIntent ? 0 : inp.brake;
    } else if (reverseIntent && !(inp.throttle > 0.6 && inp.brake > 0.6)) {
      // Preserve deliberate brake-stands, but remove residual smoothed
      // throttle during an ordinary forward-to-reverse change.
      throttle = 0;
    }
    this.throttle = throttle;

    let engT = engineTorque(t, this.rpm) * throttle;
    if (this.revLimiting) engT *= 0.05;
    if (this.shifting) engT *= 0.08;
    if (this._shiftKick > 0) engT *= 1 + 0.30 * (this._shiftKick / 0.18);
    if (this.wrecked) engT = 0;
    // Engine braking on a closed throttle, so lifting actually slows the car
    // and loads the front axle. It is applied at the AXLE below because its
    // sign must oppose wheel motion; subtracting it from engine torque
    // unconditionally drove a stationary car backwards in first gear.
    const engBrake = (1 - throttle) * t.peakTorque * 0.085 *
      clamp01(this.rpm / (t.redlineRpm * 0.6));

    this.engineLoad = clamp01(throttle * 0.75 + clamp01(engT / Math.max(1, t.peakTorque)) * 0.25);

    const driveOverall = Math.abs(overall);
    let axle = engT * driveOverall * t.drivetrainEff * (reverse ? -1 : 1);
    const wheelSpeed = Math.abs(drivenSpin) * t.wheelRadius;
    const brakeSpeed = Math.max(Math.abs(vLong), wheelSpeed);
    const brakeBlend = clamp01((brakeSpeed - 0.15) / 1.35);
    const motionSign = Math.abs(vLong) > 0.20 ? Math.sign(vLong) : Math.sign(drivenSpin);
    axle -= motionSign * engBrake * driveOverall * t.drivetrainEff * brakeBlend;

    this._driveFront = driveFront;
    this._driveRear = driveRear;
    return axle;
  }

  // =========================================================================
  // Tyres — the heart of the whole thing
  // =========================================================================

  _tyres(dt, inp, axleTorque) {
    const t = this.tuning;
    const world = this.world;

    // Distribute drive torque. A geared LSD sends torque to the slower wheel,
    // which is what stops an open diff turning every corner exit into a
    // one-wheel smoke show.
    const driveFront = this._driveFront, driveRear = this._driveRear;
    let frontShare = 0, rearShare = 0;
    if (driveFront && driveRear) {
      frontShare = t.awdFrontSplit;
      rearShare = 1 - t.awdFrontSplit;
    } else if (driveFront) frontShare = 1;
    else rearShare = 1;

    const surf = world && world.surfaceProps
      ? world.surfaceProps(this.surface)
      : { grip: 1, rollDrag: 1, skid: 1 };

    // Grip modifiers that apply to the whole car.
    const boostGrip = this.boosting ? t.boostGrip : 0;
    const damageGrip = -0.10 * this.damage;

    let totalFx = 0, totalFy = 0;
    let maxSlipRatio = 0, maxSkid = 0;
    let sumLat = 0;

    for (let i = 0; i < 4; i++) {
      const w = this.wheels[i];
      const front = w.front;
      const share = front ? frontShare * 0.5 : rearShare * 0.5;

      // --- torques on the wheel hub ---------------------------------------
      let driveT = axleTorque * share;
      // LSD bias: compare with the sibling on the same axle.
      const sib = this.wheels[front ? (i === 0 ? 1 : 0) : (i === 2 ? 3 : 2)];
      if (Math.abs(driveT) > 1) {
        const d = w.spin - sib.spin;
        driveT -= clamp(d * t.wheelInertia * 9.0, -Math.abs(driveT) * 0.55,
          Math.abs(driveT) * 0.55);
      }

      // Brakes. Full throttle bleeds brake torque off the DRIVEN axle so a
      // brake-stand becomes a burnout that creeps, never a car welded to the
      // spot — the single most common way an arcade racer feels stuck.
      const isDriven = (front && driveFront) || (!front && driveRear);
      let brakeT = t.brakeTorque * (front ? t.brakeBias : 1 - t.brakeBias) * 0.5 * inp.brake;
      if (this.gear === -1) {
        // In reverse the brake pedal is the reverse throttle, so it must not
        // also clamp the wheels — but the ACCELERATOR while rolling backwards
        // must brake, or a car reversing down any slope can never re-engage
        // first gear (the "can't go forwards without boost" trap).
        brakeT = t.brakeTorque * (front ? t.brakeBias : 1 - t.brakeBias) * 0.5 * inp.throttle;
      }
      if (isDriven) brakeT *= 1 - 0.80 * inp.throttle;
      if (!front) brakeT += t.handbrakeTorque * 0.5 * inp.handbrake;

      if (!w.contact) {
        // Free wheel: drive spins it up, brakes slow it, drag settles it.
        let net = driveT - Math.sign(w.spin) * Math.min(brakeT, Math.abs(w.spin) * t.wheelInertia / dt);
        net -= w.spin * 0.35;
        w.spin += (net / t.wheelInertia) * dt;
        w.spin = clamp(w.spin, -400, 400);
        w.spinAngle = (w.spinAngle + w.spin * dt) % (Math.PI * 2);
        w.slip = 0; w.slipRatio = 0; w.skid = 0; w.fx = 0; w.fy = 0;
        continue;
      }

      // --- tyre frame on the contact plane --------------------------------
      _fwd.set(Math.sin(w.steer), 0, Math.cos(w.steer)).applyQuaternion(this.quaternion);
      const n = w.contactNormal;
      _fwd.addScaledVector(n, -_fwd.dot(n));
      if (_fwd.lengthSq() < 1e-8) _fwd.copy(this.forward);
      _fwd.normalize();
      _lat.crossVectors(n, _fwd).normalize();

      _rel.copy(w.contactPoint).sub(this.position);
      _v2.crossVectors(this.angularVelocity, _rel).add(this.velocity);
      const vLong = _v2.dot(_fwd);
      const vLat = _v2.dot(_lat);

      // --- load-sensitive friction ----------------------------------------
      const Fz = w.load;
      if (Fz <= 1) {
        w.slip = 0; w.slipRatio = 0; w.skid = 0; w.fx = 0; w.fy = 0;
        w.spin += (driveT / t.wheelInertia) * dt;
        continue;
      }
      const loadRatio = Fz / t.nominalLoad;
      // Grip falls as a tyre is overloaded. This is the reason weight transfer
      // costs you overall grip instead of merely moving it around.
      const loadFactor = clamp(1 - t.loadSensitivity * (loadRatio - 1), 0.42, 1.30);

      let muBase = (front ? t.gripF : t.gripR) * loadFactor * (surf.grip || 1) +
        boostGrip + damageGrip;

      // Arcade generosity: extra grip only while you are BELOW the limit, so
      // it flatters normal driving and disappears the moment you commit to a
      // slide. Applied via the drift intensity from the previous step.
      muBase *= 1 + t.gripAssist * (1 - this.driftIntensity);

      // Handbrake kills rear lateral grip instantly — the drift initiator.
      let muLat = muBase;
      let muLong = muBase * t.longGrip;
      // High-speed composure: lateral grip firms up as speed rises, so a fast
      // sweeper is driven rather than skated. Fully off while the handbrake is
      // down — deliberate drifts keep their slide; it is the uninvited one at
      // 140 km/h that goes away.
      const composure = clamp01((this.speed - 13) / 18) * (1 - inp.handbrake);
      muLat *= 1 + 0.22 * composure;
      if (!front) {
        muLat *= 1 - 0.72 * inp.handbrake;
        muLong *= 1 - 0.55 * inp.handbrake;
        // Power-on oversteer for the muscle class, lift-off oversteer for all.
        // Faded by the same composure: throttle-out rotation is a corner-exit
        // move at road speeds, not licence to spin the rear away at 130 —
        // full lock plus full throttle at 82 km/h used to swap ends entirely.
        muLat *= 1 - t.powerOversteer * inp.throttle *
          clamp01(this.driftIntensity + 0.35) * (1 - 0.65 * composure);
        const lift = clamp01(this._prevThrottle - inp.throttle) * 6;
        muLat *= 1 - t.liftOversteer * clamp01(lift) * clamp01(this.lateralG / 6);
      }
      if (this.wrecked) { muLat *= 0.55; muLong *= 0.55; }

      // --- slip angle -> lateral force ------------------------------------
      const denom = Math.abs(vLong) + 0.9;
      const alpha = Math.atan2(-vLat, denom);
      const B = front ? this._latBF : this._latBR;
      const C = front ? this._latCF : this._latCR;
      let fy = muLat * Fz * slipCurve(alpha, B, C);

      // --- slip ratio -> longitudinal force -------------------------------
      const vRef = Math.max(Math.abs(vLong), 2.0);
      const kappa = (w.spin * w.radius - vLong) / vRef;
      let fx = muLong * Fz * slipCurve(kappa, this._lonB, this._lonC);

      // --- friction ellipse ------------------------------------------------
      const capX = muLong * Fz, capY = muLat * Fz;
      const combined = Math.hypot(fx / capX, fy / capY);
      if (combined > 1) { fx /= combined; fy /= combined; }

      // --- wheel hub dynamics, solved semi-implicitly ----------------------
      // The tyre is a very stiff spring between the hub and the road. Solving
      // the hub explicitly at 120 Hz makes it ring; this one-step implicit
      // damping term makes it unconditionally calm without softening the tyre.
      let net = driveT - fx * w.radius;
      const brakeCap = Math.abs(w.spin) * t.wheelInertia / dt + Math.abs(driveT);
      const bT = Math.min(brakeT, brakeCap);
      net -= Math.sign(w.spin) * bT;
      const dFx = muLong * Fz * this._lonStiff * w.radius / vRef;
      const implicit = 1 + (dt / t.wheelInertia) * dFx * w.radius;
      w.spin += (dt / t.wheelInertia) * net / implicit;
      // Lockup: brakes must be able to actually stop a wheel.
      if (brakeT > 0 && Math.abs(w.spin) < 0.6 && Math.abs(driveT) < brakeT) w.spin = 0;
      const spinCap = (Math.abs(vLong) + 45) / w.radius;
      w.spin = clamp(w.spin, -spinCap, spinCap);
      w.spinAngle = (w.spinAngle + w.spin * dt) % (Math.PI * 2);

      // --- apply -----------------------------------------------------------
      _v3.copy(_fwd).multiplyScalar(fx).addScaledVector(_lat, fy);
      this._addForceAt(_v3, w.contactPoint);

      w.slip = alpha;
      w.slipRatio = kappa;
      w.fx = fx;
      w.fy = fy;
      const skid = clamp01((Math.abs(alpha) / (front ? t.peakSlipRadF : t.peakSlipRadR) - 0.85) * 1.3) +
        clamp01((Math.abs(kappa) / t.peakSlipRatio - 0.9) * 0.7);
      w.skid = clamp01(skid) * (surf.skid ?? 1);
      if (w.skid > maxSkid) maxSkid = w.skid;
      if (Math.abs(kappa) > Math.abs(maxSlipRatio)) maxSlipRatio = kappa;

      totalFx += fx;
      totalFy += fy;
      sumLat += Math.abs(alpha);
    }

    this.slipRatio = maxSlipRatio;
    this.wheelspin = maxSkid;
    // Feed the next step's geometric load transfer.
    this._accelLong = totalFx * this.invMass;
    this._accelLat = totalFy * this.invMass;
    this.longitudinalG = this._accelLong;
    this.lateralG = Math.abs(this._accelLat);
    this._prevThrottle = inp.throttle;

    // Rolling resistance, scaled by the surface. Grass really should sap you.
    if (this.onGround) {
      const totalLoad = this.wheels[0].load + this.wheels[1].load +
        this.wheels[2].load + this.wheels[3].load;
      const rr = t.rollingResistance * totalLoad * (surf.rollDrag || 1);
      if (this.speed > 0.05) {
        _v3.copy(this.velocity).multiplyScalar(-rr / Math.max(this.speed, 0.05));
        this._force.add(_v3);
      }
    }
  }

  // =========================================================================
  // The arcade layer
  // =========================================================================

  _arcade(dt, inp) {
    const t = this.tuning;
    if (!this.onGround) return;
    const groundFrac = this.groundedWheels * 0.25;
    let vLongNow = this.velocity.dot(this.forward);
    const forwardIntent = inp.throttle > 0.20 && inp.throttle > inp.brake + 0.12;
    const reverseIntent = inp.brake > 0.24 && inp.brake > inp.throttle + 0.12;

    // Neutral auto-hold removes the tiny fore/aft oscillation a stiff
    // raycast tyre can sustain around zero speed. It only exists below walking
    // pace with both pedals released, so coasting and direction changes are
    // untouched.
    if (inp.throttle < 0.04 && inp.brake < 0.04 && inp.handbrake < 0.04) {
      const vLatHold = this.velocity.dot(this.right);
      if (Math.abs(vLongNow) < 0.8 && Math.abs(vLatHold) < 0.55) {
        const hold = 1 - Math.exp(-9.0 * dt);
        this.velocity.addScaledVector(this.forward, -vLongNow * hold);
        this.velocity.addScaledVector(this.right, -vLatHold * hold);
        for (const w of this.wheels) w.spin *= Math.exp(-8.0 * dt);
        vLongNow = this.velocity.dot(this.forward);
      }
    }

    // Direction changes should feel like one continuous pedal action: the
    // opposite pedal brakes to zero, the gearbox crosses neutral, then the
    // same held pedal pulls away. The tyre solver still supplies most of the
    // stop, but this low-speed backstop prevents wheel-slip oscillation from
    // stretching a 10 km/h direction change into several seconds.
    if (this.gear > 0 && reverseIntent && vLongNow > 0) {
      const dv = Math.min(vLongNow, 12.0 * inp.brake * dt);
      this.velocity.addScaledVector(this.forward, -dv);
    } else if (this.gear === -1 && forwardIntent && vLongNow < 0) {
      const dv = Math.min(-vLongNow, 12.0 * inp.throttle * dt);
      this.velocity.addScaledVector(this.forward, dv);
    }

    // A small launch assist below jogging pace fills the gap while the
    // raycast wheels synchronise after a direction change. It stays well
    // inside available tyre grip and fades completely by 6 m/s.
    const driveInput = this.gear === -1
      ? (reverseIntent ? inp.brake : 0)
      : (forwardIntent ? inp.throttle : 0);
    if (driveInput > 0) {
      const launch = clamp01(1 - Math.abs(vLongNow) / 8.0);
      _v0.copy(this.forward).multiplyScalar(
        (this.gear === -1 ? -1 : 1) * this.mass * -this.gravity *
        0.32 * driveInput * launch * groundFrac);
      this._force.add(_v0);
    }

    // --- hill assist -------------------------------------------------------
    // Climbing was weak for an honest reason: on a slope, gravity's along-road
    // component fights the drive force while the normal load (and therefore
    // the grip that force is limited by) is REDUCED by cos(theta). The car
    // ends up traction-limited part-way up a switchback and just sits there.
    // Cancelling most of the gravity component on a climb is the standard
    // arcade answer: the hill still reads as a hill, it just stops being a
    // wall. Only while the player is actually asking to go up.
    const slopeUp = -this.forward.y;         // +ve when the nose points uphill
    if (slopeUp > 0.03 && inp.throttle > 0.15) {
      // Stronger at a crawl: the cases that matter are pulling away up a bank,
      // popping over a kerb lip, or clawing up a short earthwork at walking
      // pace — exactly where torque through barely-loaded tyres is weakest.
      const lowSpeed = 1 + 0.7 * clamp01(1 - this.speed / 9);
      const help = clamp01((slopeUp - 0.03) / 0.30) * inp.throttle * groundFrac;
      _v0.copy(this.forward).multiplyScalar(
        help * this.mass * -this.gravity * 0.85 * lowSpeed);
      this._force.add(_v0);
    }

    // --- spin governor -----------------------------------------------------
    // Without the handbrake, a tarmac slide is capped near 40 degrees: past
    // that the slide is scrubbed off and the yaw spin damped, hard in
    // proportion to the excess. Full lock plus full throttle at 80 km/h used
    // to swap ends completely (~82 degrees); handbrake drifts are untouched —
    // that slide is the one the player asked for.
    // Implemented as a direction CLAMP, not a force: the drift-plateau tyres
    // are shaped to sustain a slide, so any opposing force just gets eaten by
    // the plateau while the yaw keeps pumping. Blending the planar velocity
    // back toward the heading cannot be outrun, converges in ~0.2 s, and its
    // strength is exactly the excess angle — under the cap it does nothing.
    if (inp.handbrake < 0.3 && this.groundedWheels >= 1) {
      const vy = this.velocity.y;
      _v0.copy(this.velocity); _v0.y = 0;
      const mag = _v0.length();
      if (mag > 4) {
        _v1.copy(this.forward); _v1.y = 0;
        const fl = _v1.length();
        if (fl > 1e-4) {
          _v1.multiplyScalar((this.velocity.dot(this.forward) >= 0 ? 1 : -1) / fl);
          const cosSlip = clamp(_v0.dot(_v1) / mag, -1, 1);
          const slipNow = Math.acos(cosSlip);
          const SPIN_CAP = 0.61;                  // ~35 degrees
          if (slipNow > SPIN_CAP) {
            const alpha = clamp01((slipNow - SPIN_CAP) / Math.max(slipNow, 1e-3)) *
              (1 - Math.exp(-14 * dt));
            _v1.multiplyScalar(mag);
            _v0.lerp(_v1, alpha);
            this.velocity.set(_v0.x, vy, _v0.z);
            const yawRate = this.angularVelocity.dot(this.up);
            this.angularVelocity.addScaledVector(this.up,
              -yawRate * clamp01((slipNow - SPIN_CAP) / 0.3) * 6.0 * dt);
          }
        }
      }
    }
    const vLong = this.velocity.dot(this.forward);
    const vLat = this.velocity.dot(this.right);
    const speed = this.speed;

    // Sideslip of the body: the drift angle a player actually perceives.
    const drift = speed > 1.2 ? Math.atan2(vLat, Math.abs(vLong) + 0.5) : 0;
    this.driftAngle = drift;
    const absDrift = Math.abs(drift);
    // Intensity ramps in from 9 degrees and saturates near the target angle.
    this.driftIntensity = clamp01((absDrift - 0.16) / Math.max(0.12, t.driftTargetRad - 0.02)) *
      clamp01(speed / 9);

    // --- rotation assist ---------------------------------------------------
    // A yaw-rate controller, not a raw torque: it targets the yaw rate the
    // steering geometry is asking for, so it makes the car crisp without ever
    // rotating it somewhere you did not point it.
    let omegaDes = vLong * Math.tan(this.steerAngle) / t.wheelbase;

    // Drift-hold: while sliding, blend the target toward the yaw rate that
    // sustains the ideal slide angle. This is what lets you sit at 30 degrees
    // on the throttle instead of oscillating between grip and a spin.
    if (this.driftIntensity > 0.05) {
      const sign = Math.sign(drift) || 1;
      const targetAngle = sign * t.driftTargetRad *
        (0.7 + 0.5 * clamp01(inp.throttle + inp.handbrake));
      const err = targetAngle - drift;
      const hold = omegaDes + err * 2.4;
      // Hold a slide only when the player is ASKING for one — handbrake, or
      // big steer with real throttle — and fade it with speed. This controller
      // used to engage on any slip above a whisker, which meant an ordinary
      // half-lock sweeper at 80 km/h was actively STEERED into a 60-degree
      // drift and held there: the "too slidy at speed" complaint was not tyre
      // physics at all, it was this assist doing its job too eagerly.
      const intent = clamp01(inp.handbrake * 1.5 +
        Math.abs(this.steerNorm || inp.steer) * inp.throttle * 0.8);
      const comp = clamp01((speed - 13) / 18) * (1 - inp.handbrake);
      omegaDes = lerp(omegaDes, hold,
        clamp01(t.driftHold * this.driftIntensity) * intent * (1 - 0.75 * comp));
    }

    const omegaY = this.angularVelocity.dot(this.up);
    const err = clamp(omegaDes - omegaY, -2.4, 2.4);
    const authority = t.yawAssist * clamp01(speed / 6) * groundFrac;
    let tau = err * this.tuning.inertia.y * 3.4 * authority;
    // Never let the assist out-torque the tyres: it is a helper, not a driver.
    const cap = t.yawAssist * this.mass * 3.2;
    tau = clamp(tau, -cap, -0 - cap < 0 ? cap : cap);
    _tq.copy(this.up).multiplyScalar(tau);
    this._torque.add(_tq);

    // Handbrake yaw kick on the press edge — the snap that starts a drift.
    if (inp.handbrake > 0.5 && this._prevHandbrake <= 0.5 && speed > 6) {
      const dir = Math.abs(this.steerNorm) > 0.05 ? Math.sign(this.steerNorm) : (Math.sign(drift) || 1);
      _tq.copy(this.up).multiplyScalar(dir * this.tuning.inertia.y * 2.6 * clamp01(speed / 22));
      this._applyAngularImpulse(_tq);
    }
    this._prevHandbrake = inp.handbrake;

    // Spin damping: past the drift target the assist becomes a brake on yaw,
    // which is what makes a big slide *catchable* rather than terminal.
    if (absDrift > t.driftTargetRad * 1.25) {
      const over = clamp01((absDrift - t.driftTargetRad * 1.25) / 0.5);
      _tq.copy(this.up).multiplyScalar(-omegaY * this.tuning.inertia.y * 1.5 * over * groundFrac);
      this._torque.add(_tq);
    }

    // Drift events, with hysteresis so the HUD does not flicker.
    const wantDrift = absDrift > 0.20 && speed > 8;
    if (wantDrift) this._driftTimer += dt; else this._driftTimer = 0;
    const nowDrifting = this._driftTimer > 0.08;
    if (nowDrifting !== this.drifting) {
      this.drifting = nowDrifting;
      bus.emit(EV.CAR_DRIFT, {
        vehicle: this, angle: drift, speed, active: nowDrifting,
      });
    }
    if (this.drifting) {
      // Boost is earned by commitment: angle x speed x time.
      this.earnBoost(dt * 0.10 * this.driftIntensity * clamp01(speed / 30));
    }
  }

  // =========================================================================
  // Aerodynamics
  // =========================================================================

  _aero(dt, inp) {
    const t = this.tuning;
    const speed = this.speed;

    // Gravity — with a fast-fall term once airborne and descending. Symmetric
    // gravity that is honest on the way up but heavy on the way down is the
    // classic anti-float trick: jumps still launch the same, but the hang at
    // the top is short and the landing arrives with intent.
    let g = this.gravity;
    if (!this.onGround && this.velocity.y < 0) g *= 1.35;
    _v3.set(0, g * this.mass, 0);
    this._force.add(_v3);

    if (speed > 0.2) {
      // Quadratic drag. `dragK` was derived from the quoted top speed, so the
      // brochure number and the physics agree by construction.
      const drag = t.dragK * speed * speed;
      _v3.copy(this.velocity).multiplyScalar(-drag / speed);
      this._force.add(_v3);

      // Terminal-velocity backstop. Only bites above the quoted maximum, so it
      // never flattens the last 20 km/h the way a naive limiter does.
      const vmax = t.topSpeed + (this.boosting ? t.boostTopSpeed : 0);
      if (speed > vmax) {
        const over = speed - vmax;
        _v3.copy(this.velocity).multiplyScalar(-t.overspeedK * this.mass * over / speed);
        this._force.add(_v3);
      }
    }

    // Downforce, applied at the axles so it also pitches the car and shows up
    // as suspension compression at speed.
    if (speed > 8 && this.onGround) {
      const q = speed * speed;
      const dfF = t.downforceK_F * q;
      const dfR = t.downforceK_R * q;
      _v0.copy(this.forward).multiplyScalar(t.cgToFront).add(this.position);
      _v3.copy(this.up).multiplyScalar(-dfF);
      this._addForceAt(_v3, _v0);
      _v0.copy(this.forward).multiplyScalar(-t.cgToRear).add(this.position);
      _v3.copy(this.up).multiplyScalar(-dfR);
      this._addForceAt(_v3, _v0);
    }

    // Water drag: driving through the shallows must cost you.
    if (this.world && this.world.waterHeightAt) {
      const wh = this.world.waterHeightAt(this.position.x, this.position.z);
      const depth = wh - (this.position.y - t.cgHeight * 0.6);
      if (depth > 0.05) {
        const d = clamp01(depth / 1.2);
        _v3.copy(this.velocity).multiplyScalar(-d * 2.4 * this.mass * 0.02);
        this._force.add(_v3);
        if (depth > 1.4) {
          // Buoyancy, so a car in deep water bobs to the surface instead of
          // driving along the seabed.
          _v3.set(0, this.mass * -this.gravity * 0.7 * clamp01((depth - 1.4) / 1.0), 0);
          this._force.add(_v3);
        }
      }
    }
  }

  // =========================================================================
  // Airborne
  // =========================================================================

  _airControl(dt, inp) {
    const t = this.tuning;
    const I = t.inertia;

    // Stick authority. Steer rolls and yaws, pedals pitch.
    _tq.copy(this.forward).multiplyScalar(-inp.steer * t.airRoll * I.z);
    this._torque.add(_tq);
    _tq.copy(this.up).multiplyScalar(inp.steer * t.airYaw * I.y * 0.42);
    this._torque.add(_tq);
    const pitch = (inp.brake - inp.throttle);
    _tq.copy(this.right).multiplyScalar(pitch * t.airPitch * I.x);
    this._torque.add(_tq);

    // Air damping, or the car keeps whatever rotation the ramp gave it forever.
    _tq.copy(this.angularVelocity).multiplyScalar(-0.9);
    _tq.x *= I.x; _tq.y *= I.y; _tq.z *= I.z;
    this._torque.add(_tq);

    // Auto-level grows with airtime, but a severely tilted car that is already
    // descending starts correcting immediately. Waiting on the airtime clock
    // is what let a tail-first landing become a static bumper stand before the
    // recovery system finally noticed it. The velocity gate leaves the launch
    // half of a jump free for player-controlled tricks.
    const timedLevel = clamp01((this.airTime - 0.18) / 0.65) * 4.2;
    const tiltLevel = clamp01((0.82 - this.up.y) / 0.62) *
      clamp01((5.0 - this.velocity.y) / 6.0) * 10.0;
    const level = Math.max(timedLevel, tiltLevel);
    let targetUpX = 0, targetUpY = 1, targetUpZ = 0;

    // LANDING ALIGNMENT. Look at where we are actually going to touch down and
    // rotate to meet it. Without this every downhill landing is a nose-dive
    // into the hill, which is the single most frustrating thing in an arcade
    // racer with jumps.
    let alignStrength = 0;
    this._airLandTimer -= dt;
    if (this.airTime > 0.22 && this.world && this.world.raycastDown) {
      _hitB.hit = false;
      if (this.world.raycastDown(this.position.x, this.position.y, this.position.z,
        90, _hitB) && _hitB.hit) {
        const fall = Math.max(0.5, -this.velocity.y);
        // The body touches before its centre reaches the surface. This matters
        // most when pitched steeply: a rear bumper can land nearly half a car
        // length below the CG, while the old centre-only estimate still
        // believed the ground was seconds away.
        const tiltSpan = Math.sqrt(Math.max(0, 1 - this.up.y * this.up.y));
        const support = Math.max(t.cgHeight * 0.65,
          Math.max(0, this.up.y) * t.cgHeight + tiltSpan * t.dims.length * 0.43);
        const clearance = Math.max(0, _hitB.distance - support);
        const tGround = clearance / fall;
        if (tGround < 1.2) {
          alignStrength = clamp01(1 - tGround / 1.2);
          alignStrength *= alignStrength;
          // Blend toward the surface normal but keep some world up, so a steep
          // bank does not tip the car over on touchdown.
          _v4.copy(_hitB.normal).multiplyScalar(0.78).addScaledVector(_worldUp, 0.30).normalize();
          targetUpX = _v4.x; targetUpY = _v4.y; targetUpZ = _v4.z;
        }
      }
    }

    const gain = level + alignStrength * 7.0;
    if (gain > 0.001) {
      _v4.set(targetUpX, targetUpY, targetUpZ);
      _v5.crossVectors(this.up, _v4);            // axis that rotates up -> target
      const sin = _v5.length();
      if (sin > 1e-5) {
        const angle = Math.atan2(sin, this.up.dot(_v4));
        _v5.multiplyScalar(angle / sin);
        _tq.copy(_v5).multiplyScalar(gain);
        _tq.x *= I.x; _tq.y *= I.y; _tq.z *= I.z;
        this._torque.add(_tq);
        // Critical damping on the levelling axes only.
        _v5.normalize();
        const along = this.angularVelocity.dot(_v5);
        _tq.copy(_v5).multiplyScalar(-along * 2.0 * Math.sqrt(Math.max(gain, 0.01)));
        _tq.x *= I.x; _tq.y *= I.y; _tq.z *= I.z;
        this._torque.add(_tq);
      }
    }

    // Keeping the throttle pinned in the air spins the wheels up so you land
    // ready to go — a small thing that makes jumps feel good.
    if (inp.throttle > 0.5) this.earnBoost(dt * 0.07);
  }

  // =========================================================================
  // Boost
  // =========================================================================

  _boost(dt, inp) {
    const t = this.tuning;
    // Infinite boost: the meter stays full and never drains, so boost is a
    // thing you hold rather than a resource you ration. Earning it back was a
    // scoring mechanic, and there is no scoring to feed it in a free-drive
    // build. Flip INFINITE_BOOST to restore the burn.
    if (INFINITE_BOOST) this.boostAmount = 1;
    const want = inp.boost > 0.4 && this.boostAmount > 0.02 && !this.wrecked;
    if (want !== this.boosting) {
      this.boosting = want;
      bus.emit(want ? EV.BOOST_START : EV.BOOST_END, { vehicle: this });
    }
    if (this.boosting) {
      if (!INFINITE_BOOST) {
        this.boostAmount = clamp01(this.boostAmount - t.boostBurnRate * dt);
      }
      const thrust = t.boostThrust * this.mass * -this.gravity;
      // Thrust along the car, not the velocity: boosting sideways in a drift
      // should push you sideways. That is the Burnout feel.
      _v3.copy(this.forward).multiplyScalar(thrust * (this.onGround ? 1 : 0.55));
      this._force.add(_v3);
      if (this.boostAmount <= 0.001) {
        this.boosting = false;
        bus.emit(EV.BOOST_END, { vehicle: this });
      }
    }
    // `boostCharge` is a smoothed earn *rate* so the HUD can pulse when the
    // meter is actively filling, rather than only showing a level.
    this.boostCharge = damp(this.boostCharge, clamp01(this._boostEarn / Math.max(dt, 1e-3) * 0.8), 8, dt);
    this._boostEarn = 0;
  }

  // =========================================================================
  // Integration
  // =========================================================================

  _integrate(dt) {
    const I = this.tuning.inertia;

    // Linear.
    _v0.copy(this._force).multiplyScalar(this.invMass * dt);
    this.velocity.add(_v0);

    // Angular: torque into the body frame, divide by the diagonal inertia,
    // back out. The gyroscopic term is deliberately dropped — for a car it is
    // negligible and it is a classic source of instability at 120 Hz.
    _q0.copy(this.quaternion).invert();
    _v1.copy(this._torque).applyQuaternion(_q0);
    _v1.x /= I.x; _v1.y /= I.y; _v1.z /= I.z;
    _v1.applyQuaternion(this.quaternion).multiplyScalar(dt);
    this.angularVelocity.add(_v1);

    // Sanity clamps. A car can spin fast; it cannot spin at 40 rad/s.
    const w2 = this.angularVelocity.lengthSq();
    if (w2 > 100) this.angularVelocity.multiplyScalar(10 / Math.sqrt(w2));
    const v2 = this.velocity.lengthSq();
    if (v2 > 25600) this.velocity.multiplyScalar(160 / Math.sqrt(v2));

    // A whisker of damping keeps numerical energy out of the system.
    this.angularVelocity.multiplyScalar(Math.exp(-0.35 * dt));

    // Point rays from the leading collision spheres provide a cheap CCD
    // backstop. At the fastest vehicle speed one 120 Hz step is slightly wider
    // than the lowest car's body spheres, so a thin post or wall can otherwise
    // be entirely behind the car before the discrete contact pass sees it.
    // Only steep faces participate: suspension owns ramps and road crests.
    let moveScale = 1;
    _v2.copy(this.velocity);
    const travel = _v2.length() * dt;
    const r = this.bodyRadius;
    const world = this.world;
    if (travel > r * 0.55 && world && world.raycast) {
      _v3.copy(_v2).normalize();
      let bestSafe = travel;
      let bestNx = 0, bestNy = 0, bestNz = 0;
      for (let i = 0; i < this._spheres.length; i++) {
        _v0.copy(this._spheres[i]).applyQuaternion(this.quaternion).add(this.position);
        _hitB.hit = false;
        if (!world.raycast(_v0, _v3, travel + r, _hitB) || !_hitB.hit) continue;
        if (_hitB.distance <= 0.015 || _hitB.normal.y > 0.55 ||
            _v3.dot(_hitB.normal) > -0.12) continue;
        const safe = Math.max(0, _hitB.distance - r * 0.88);
        if (safe < bestSafe) {
          bestSafe = safe;
          bestNx = _hitB.normal.x; bestNy = _hitB.normal.y; bestNz = _hitB.normal.z;
        }
      }
      if (bestSafe < travel) {
        moveScale = bestSafe / Math.max(travel, 1e-6);
        // Leave a small closing component for _bodyCollision to turn into an
        // impact event and rotation, but never enough to cross the face.
        _v4.set(bestNx, bestNy, bestNz);
        const vn = this.velocity.dot(_v4);
        if (vn < 0) this.velocity.addScaledVector(_v4, -vn * 0.55);
      }
    }

    this.position.addScaledVector(_v2, dt * moveScale);

    // q += 0.5 * omega * q * dt
    _q1.set(this.angularVelocity.x * dt * 0.5, this.angularVelocity.y * dt * 0.5,
      this.angularVelocity.z * dt * 0.5, 0);
    _q1.multiply(this.quaternion);
    this.quaternion.set(
      this.quaternion.x + _q1.x, this.quaternion.y + _q1.y,
      this.quaternion.z + _q1.z, this.quaternion.w + _q1.w).normalize();
  }

  // =========================================================================
  // Body collision — must SLIDE, never stop dead
  // =========================================================================

  _bodyCollision(dt) {
    const world = this.world;
    if (!world || !world.sphereContacts) return;
    const t = this.tuning;
    const r = this.bodyRadius;

    _push.set(0, 0, 0);
    let worstNormalSpeed = 0;
    let worstDepth = 0;
    let scrapeSpeed = 0;
    let hitPointX = 0, hitPointY = 0, hitPointZ = 0;
    let hitNx = 0, hitNy = 1, hitNz = 0;
    let anyContact = false;
    let hitObject = null;
    this._contactDepth = 0;
    this._hadBodyContact = false;
    this._escapeNormal.set(0, 0, 0);

    for (let s = 0; s < this._spheres.length; s++) {
      const c = this._sphereWorld[s];
      c.copy(this._spheres[s]).applyQuaternion(this.quaternion).add(this.position);

      let n = 0;
      try {
        n = world.sphereContacts(c, r, _contacts) | 0;
      } catch (err) {
        console.error('[vehicle] sphereContacts threw', err);
        return;
      }
      for (let k = 0; k < n; k++) {
        const ct = _contacts[k];
        if (!ct || !(ct.depth > 0)) continue;
        const nrm = ct.normal;
        if (!isFiniteVec(nrm)) continue;

        // Near-flat ground the suspension already owns. Only intervene when it
        // is a real penetration, otherwise the body fights its own springs.
        const flat = nrm.y > 0.62;
        if (flat && this.groundedWheels > 0 && ct.depth < r * 0.55) continue;

        anyContact = true;
        if (ct.depth > worstDepth) worstDepth = ct.depth;
        if (!flat) {
          this._escapeNormal.addScaledVector(nrm, ct.depth);
          if (ct.depth > this._contactDepth) this._contactDepth = ct.depth;
        }

        // Accumulate a single push that satisfies every contact, rather than
        // summing them — summing double-counts corners and launches cars.
        const already = _push.dot(nrm);
        const need = ct.depth - already;
        if (need > 0) _push.addScaledVector(nrm, need * 0.85);

        const vn = this.velocity.dot(nrm);
        if (vn < 0) {
          const closing = -vn;
          if (closing > worstNormalSpeed) {
            worstNormalSpeed = closing;
            hitPointX = ct.point.x; hitPointY = ct.point.y; hitPointZ = ct.point.z;
            hitNx = nrm.x; hitNy = nrm.y; hitNz = nrm.z;
            hitObject = ct.object;
          }
          // SLIDE: kill the normal component, keep almost all of the tangent.
          // A glancing blow at 250 km/h must cost you a little speed and a lot
          // of composure, never bring you to a halt.
          const restitution = flat ? 0.12 : 0.22;
          this.velocity.addScaledVector(nrm, closing * (1 + restitution));
          _v0.copy(this.velocity).addScaledVector(nrm, -this.velocity.dot(nrm));
          const glance = clamp01(closing / Math.max(1, this.speed));
          const loss = lerp(0.02, 0.30, glance);
          this.velocity.addScaledVector(_v0, -loss);

          // Off-centre hits rotate you. This is most of what makes crashing
          // read as physical rather than as a scripted bounce.
          _rel.copy(ct.point).sub(this.position);
          // Contact normals point OUT of the obstacle, so the impulse has the
          // same sign as the normal. The old negative sign spun the struck end
          // back into walls and made kerb hits pitch down into the road.
          _imp.copy(nrm).multiplyScalar(closing * this.mass * 0.16);
          _tq.crossVectors(_rel, _imp);
          this._applyAngularImpulse(_tq, 3.0);
        } else if (!flat) {
          // Sustained low-angle wall contact: a scrape, not an impact.
          _v0.copy(this.velocity).addScaledVector(nrm, -this.velocity.dot(nrm));
          const tang = _v0.length();
          if (tang > scrapeSpeed) {
            scrapeSpeed = tang;
            hitPointX = ct.point.x; hitPointY = ct.point.y; hitPointZ = ct.point.z;
            hitNx = nrm.x; hitNy = nrm.y; hitNz = nrm.z;
          }
        }
      }
    }

    if (anyContact) {
      this._hadBodyContact = true;
      if (this._escapeNormal.lengthSq() > 1e-8) this._escapeNormal.normalize();
      // Cap the correction so a bad frame can never look like a teleport.
      const len = _push.length();
      if (len > 0.5) _push.multiplyScalar(0.5 / len);
      this.position.add(_push);
      // Apply scrape drag once per vehicle step. Applying it once per sphere
      // and per triangle made the same wall six to twelve times stickier
      // depending on mesh tessellation, so a glancing impact could erase all
      // forward speed and pin the car in place.
      if (scrapeSpeed > 1) {
        _v0.copy(this.velocity);
        if (this._escapeNormal.lengthSq() > 1e-8) {
          _v0.addScaledVector(this._escapeNormal,
            -_v0.dot(this._escapeNormal));
        }
        const scrapeLoss = 1 - Math.exp(-0.72 * dt);
        this.velocity.addScaledVector(_v0, -scrapeLoss);
      }
    }

    // --- events ------------------------------------------------------------
    if (worstNormalSpeed > 2.6 && this._impactCooldown <= 0) {
      this._impactCooldown = 0.10;
      const severity = clamp01(worstNormalSpeed / 26);
      this.lastImpactSpeed = worstNormalSpeed;
      this.damage = clamp01(this.damage + severity * severity * 0.42 / t.toughness);
      _v0.set(hitPointX, hitPointY, hitPointZ);
      _v1.set(hitNx, hitNy, hitNz);
      bus.emit(EV.CAR_IMPACT, {
        vehicle: this, other: hitObject, speed: worstNormalSpeed,
        point: _v0, normal: _v1, severity,
      });
      // Smash whatever we just hit.
      if (this.world && this.world.damageAt && worstNormalSpeed > 3.5) {
        try {
          this.world.damageAt(_v0, 2.4, this.mass * worstNormalSpeed * 0.35, this);
        } catch (err) { console.error('[vehicle] damageAt threw', err); }
      }
      if (this.damage >= 1 && !this.wrecked) this._wreck(null);
    } else if (scrapeSpeed > 6 && this._scrapeTimer <= 0) {
      this._scrapeTimer = 0.07;
      _v0.set(hitPointX, hitPointY, hitPointZ);
      _v1.set(hitNx, hitNy, hitNz);
      bus.emit(EV.CAR_SCRAPE, {
        vehicle: this, speed: scrapeSpeed, point: _v0, normal: _v1,
        severity: clamp01(scrapeSpeed / 40),
      });
      this.earnBoost(dt * 0.05);
    }

    // Ploughing through scenery at speed: smash props we are driving into even
    // when the collision response barely registers them.
    this._ploughTimer -= dt;
    if (this._ploughTimer <= 0 && this.speed > 13 && this.world && this.world.damageAt) {
      this._ploughTimer = 0.1;
      _v0.copy(this.forward).multiplyScalar(t.dims.length * 0.5).add(this.position);
      try {
        this.world.damageAt(_v0, 1.9, this.mass * this.speed * 0.25, this);
      } catch (err) { console.error('[vehicle] damageAt threw', err); }
    }
  }

  // =========================================================================
  // Car vs car — Burnout shunts
  // =========================================================================

  _carVsCar(dt, vehicles) {
    for (let i = 0; i < vehicles.length; i++) {
      const other = vehicles[i];
      if (!other || other === this || !other.position) continue;
      // Each pair is resolved once, by the lower index.
      if (other.index <= this.index) continue;

      _v0.copy(other.position).sub(this.position);
      const distSq = _v0.lengthSq();
      const reach = (this.tuning.dims.length + other.tuning.dims.length) * 0.55;
      if (distSq > reach * reach) continue;

      // Near-miss: close and fast, but not touching.
      if (distSq > 9 && this._nearMissCooldown <= 0) {
        _v1.copy(this.velocity).sub(other.velocity);
        if (_v1.length() > 14 && distSq < 26) {
          this._nearMissCooldown = 0.9;
          bus.emit(EV.NEAR_MISS, { vehicle: this, other, point: this.position });
          bus.emit(EV.NEAR_MISS, { vehicle: other, other: this, point: other.position });
        }
      }

      for (let a = 0; a < 3; a++) {
        this._shuntWorld[a].copy(this._shuntLocal[a])
          .applyQuaternion(this.quaternion).add(this.position);
      }
      for (let b = 0; b < 3; b++) {
        other._shuntWorld[b].copy(other._shuntLocal[b])
          .applyQuaternion(other.quaternion).add(other.position);
      }

      const rSum = this.shuntRadius + other.shuntRadius;
      for (let a = 0; a < 3; a++) {
        for (let b = 0; b < 3; b++) {
          _v0.copy(other._shuntWorld[b]).sub(this._shuntWorld[a]);
          const d2 = _v0.lengthSq();
          if (d2 >= rSum * rSum || d2 < 1e-6) continue;
          const d = Math.sqrt(d2);
          _v0.multiplyScalar(1 / d);                 // normal, this -> other
          const depth = rSum - d;

          const mA = this.mass, mB = other.mass;
          const total = mA + mB;
          this.position.addScaledVector(_v0, -depth * (mB / total) * 0.5);
          other.position.addScaledVector(_v0, depth * (mA / total) * 0.5);

          _v1.copy(this.velocity).sub(other.velocity);
          const vn = _v1.dot(_v0);
          if (vn <= 0) continue;                     // separating

          const j = (1 + 0.28) * vn / (1 / mA + 1 / mB);
          this.velocity.addScaledVector(_v0, -j / mA);
          other.velocity.addScaledVector(_v0, j / mB);

          // A side or rear hit spins the victim. Front-to-front just shoves.
          const sideness = 1 - Math.abs(_v0.dot(other.forward));
          _rel.copy(this._shuntWorld[a]).sub(other.position);
          _imp.copy(_v0).multiplyScalar(j * (0.35 + 0.55 * sideness));
          _tq.crossVectors(_rel, _imp);
          other._applyAngularImpulse(_tq, 4.0);
          _rel.copy(other._shuntWorld[b]).sub(this.position);
          _imp.copy(_v0).multiplyScalar(-j * 0.30);
          _tq.crossVectors(_rel, _imp);
          this._applyAngularImpulse(_tq, 4.0);

          if (vn > 3 && this._impactCooldown <= 0) {
            this._impactCooldown = 0.12;
            const sev = clamp01(vn / 22);
            const dmgA = sev * sev * 0.22 / this.tuning.toughness;
            const dmgB = sev * sev * 0.42 * (0.6 + 0.7 * sideness) / other.tuning.toughness;
            this.damage = clamp01(this.damage + dmgA);
            other.damage = clamp01(other.damage + dmgB);
            _v2.copy(this._shuntWorld[a]).add(other._shuntWorld[b]).multiplyScalar(0.5);
            bus.emit(EV.CAR_IMPACT, {
              vehicle: this, other, speed: vn, point: _v2, normal: _v0, severity: sev,
            });
            bus.emit(EV.CAR_IMPACT, {
              vehicle: other, other: this, speed: vn, point: _v2, normal: _v0, severity: sev,
            });
            if (other.damage >= 1 && !other.wrecked) other._wreck(this);
            else if (this.damage >= 1 && !this.wrecked) this._wreck(other);
            this.earnBoost(0.06 + 0.12 * sev);
          }
        }
      }
    }
  }

  _wreck(attacker) {
    if (this.wrecked) return;
    this.wrecked = true;
    this.damage = 1;
    bus.emit(EV.CAR_WRECKED, { vehicle: this, by: attacker || null, point: this.position });
    if (attacker && attacker !== this) {
      bus.emit(EV.TAKEDOWN, { attacker, victim: this, point: this.position });
    }
    // Wrecks recover: this is a racer, not a demolition sim. Fifteen hundred
    // milliseconds of chaos, then you are driving again.
    this._wreckTimer = 1.6;
  }

  // =========================================================================
  // ANTI-STUCK — five layers, in order of escalation
  // =========================================================================

  _antiStuck(dt, inp) {
    const t = this.tuning;
    const world = this.world;

    if (this.wrecked) {
      this._wreckTimer -= dt;
      if (this._wreckTimer <= 0) { this.wrecked = false; this.damage = 0.55; }
    }

    // --- Layer 1b: never below the floor ------------------------------------
    // `sampleGround` from just above the car finds the surface it should be
    // standing on — tunnel-safe, unlike sampling from the sky.
    this._groundCheckPhase = (this._groundCheckPhase + 1) & 3;
    if (this._groundCheckPhase === 0 && world && world.sampleGround) {
      world.sampleGround(this.position.x, this.position.z, _hit, this.position.y + 2.5);
      const floor = _hit.point.y;
      const minY = floor + t.cgHeight * 0.42;
      if (this.position.y < minY) {
        const lift = Math.min(minY - this.position.y, 1.6);
        this.position.y += lift;
        if (this.velocity.y < 0) this.velocity.y = 0;
        this._buriedTimer += dt * 4;
      } else {
        this._buriedTimer = Math.max(0, this._buriedTimer - dt * 4);
      }
    }
    if (this.position.y < -55) {
      this._beginRecovery(true);
      return;
    }

    // --- Layer 1c: the open sea --------------------------------------------
    // ONLY the sea ejects you. Rivers, fords, rice paddies and flooded
    // terraces are all drivable — splashing through them is half the point of
    // free-roaming this island.
    //
    // This deliberately does NOT consult WaterSystem.heightAt. That returns the
    // water-plane level of whatever body covers the cell, and the paddy grid
    // snaps to the nearest cell centre — so standing next to a terrace wall
    // returns the NEIGHBOURING terrace's level, metres overhead, which read as
    // "submerged" and teleported the player out of the valley. The seabed is
    // unambiguous: ground genuinely below sea level, and the car down in it.
    if (world && world.heightfield) {
      const seabed = world.heightfield.height(this.position.x, this.position.z);
      const inSea = seabed < -1.0 && this.position.y < -0.25;
      if (inSea) this._submergedTimer += dt;
      else this._submergedTimer = Math.max(0, this._submergedTimer - dt * 3);
      // A long dwell: driving off a slipway and turning straight back out
      // should never be punished, only actually swimming out to sea.
      if (this._submergedTimer > 2.0) {
        this._submergedTimer = 0;
        this._beginRecovery(true);
        return;
      }
    }

    const throttleHeld = this._in.throttle > 0.35 || this._in.brake > 0.35;
    // "Crawling" must be measured as real displacement, never as |velocity|.
    // A car pinned against a wall keeps a large velocity vector — the contact
    // solver blocks position but does not zero velocity — so it can report
    // 80 km/h while it has not moved a centimetre in seconds. Judging by speed
    // here is exactly how cars ended up permanently wedged.
    this._dispRefT += dt;
    if (this._dispRefT >= 0.2) {
      const moved = Math.hypot(
        this.position.x - this._dispRefX, this.position.z - this._dispRefZ);
      this._dispSpeed = moved / this._dispRefT;
      this._dispRefT = 0;
      this._dispRefX = this.position.x;
      this._dispRefZ = this.position.z;
      // While pinned, the phantom velocity also poisons everything downstream
      // (drift detection, FX, the HUD needle) — bleed it off hard.
      const planarSpeed = Math.hypot(this.velocity.x, this.velocity.z);
      if (throttleHeld && this._dispSpeed < 0.9 && planarSpeed > 1.5) {
        this.velocity.multiplyScalar(0.20);
      }
    }
    this._coherePinned = Math.max(0, this._coherePinned - dt);
    let crawling = this._dispSpeed < 1.0;

    // A second, longer window catches a car that jitters back and forth around
    // one contact: each short sample can look like movement even though the
    // car returns to the same spot over the interval a player perceives.
    this._cohereRefT += dt;
    if (this._cohereRefT >= 0.5) {
      const moved = Math.hypot(
        this.position.x - this._cohereRefX, this.position.z - this._cohereRefZ);
      const planarSpeed = Math.hypot(this.velocity.x, this.velocity.z);
      if (throttleHeld && moved < 0.35) {
        this._coherePinned = 0.65;
        if (planarSpeed > 5) this.velocity.multiplyScalar(0.05);
      }
      this._cohereRefT = 0;
      this._cohereRefX = this.position.x;
      this._cohereRefZ = this.position.z;
    }
    if (this._coherePinned > 0) crawling = true;

    // --- Layer 2: inverted --------------------------------------------------
    // 0.45 ≈ 63° of lean. The old 0.2 threshold only caught a car that was
    // fully upside down — a nose-stand against a fence sits at 70-80° with its
    // up vector at 0.17-0.34 and was left standing there like a monument.
    // Nobody leans 63° at walking pace on purpose.
    // Also: "airborne" but motionless. A flying car is never slow — falling
    // accelerates it — so zero wheels down + walking pace for over a second
    // means the chassis is propped on a fence, a rock, or its own nose.
    const propped = this.airTime > 1.2 && this.speed < 0.8;
    if ((this.up.y < 0.45 && this.speed < 3.5) || propped) this._invertTimer += dt;
    else this._invertTimer = Math.max(0, this._invertTimer - dt * 2);

    if (this._invertTimer > 1.0) {
      // Self-right: torque toward world up plus a nudge so the roof unloads.
      _v4.crossVectors(this.up, _worldUp);
      const sin = _v4.length();
      if (sin > 1e-4) {
        const ang = Math.atan2(sin, this.up.dot(_worldUp));
        _v4.multiplyScalar(ang / sin);
        _tq.copy(_v4).multiplyScalar(3.4);
        _tq.x *= t.inertia.x; _tq.y *= t.inertia.y; _tq.z *= t.inertia.z;
        _v0.copy(_tq).multiplyScalar(dt);
        this._applyAngularImpulseWorldTorque(_v0);
      }
      this.angularVelocity.multiplyScalar(0.94);
      if (this.velocity.y < 2.2) this.velocity.y += 9.0 * dt;
    }

    // --- Layer 3: wedged, throttle held -------------------------------------
    if (throttleHeld && crawling && !this.recovering) this._stuckTimer += dt;
    else this._stuckTimer = Math.max(0, this._stuckTimer - dt * 3);

    // A known contact normal is a real escape direction, so use it before the
    // generic alternating wiggle. This starts as a continuous physical shove
    // rather than waiting for the visible snap of an in-place reset.
    if (this._stuckTimer > 0.45 && this._escapeNormal.lengthSq() > 0.25) {
      const urgency = clamp01((this._stuckTimer - 0.45) / 0.75);
      this.velocity.addScaledVector(this._escapeNormal, (4.0 + urgency * 5.0) * dt);
      if (this.velocity.y < 1.8) this.velocity.y += (2.0 + urgency * 4.0) * dt;
      this.position.addScaledVector(this._escapeNormal, 0.18 * urgency * dt);
    }

    if (this._stuckTimer > 0.8) {
      this._wiggleTimer += dt;
      // Alternate a yaw kick and a fore/aft shove. A wedge has a way out; the
      // trick is simply to stop pushing in the one direction that does not.
      const phase = Math.floor(this._wiggleTimer / 0.30);
      const dir = (phase & 1) ? 1 : -1;
      const fore = (phase & 2) ? 1 : -1;
      _tq.copy(this.up).multiplyScalar(dir * t.inertia.y * 5.5 * dt);
      this._applyAngularImpulseWorldTorque(_tq);
      _v0.copy(this.forward).multiplyScalar(fore * 9.0 * dt);
      _v0.y += 3.5 * dt;
      this.velocity.add(_v0);
      // Lift slightly: most wedges are a nose under a kerb or a sill on a rock.
      this.position.y += 0.5 * dt;
    }

    // --- Layer 4: give up, put it back on the road --------------------------
    const invertedTooLong = this._invertTimer > 3.2;
    // Being wedged or flipped is recoverable where you stand. Being BURIED in
    // geometry is not — there is no local surface to be lifted onto — so that
    // one still goes back to the road.
    const retrying = this._inPlaceTries > 0 &&
      (this.odometer - this._lastInPlaceAt) < 40;
    if (this._buriedTimer > 2.5) this._beginRecovery(true);
    else if (this._stuckTimer > (retrying ? 0.55 : 1.15) || invertedTooLong) {
      this._beginRecovery(false);
    }
  }

  /**
   * Free the car.
   *
   * Off-road exploring is a first-class activity here, so being wedged on a
   * boulder must NOT mean being dragged back to the nearest carriageway — that
   * is the single most immersion-breaking thing an open-world driving game can
   * do. First we try to recover IN PLACE: same spot, same heading, lifted onto
   * the local ground and set upright. Only if that has already failed once
   * nearby (a genuinely un-driveable pocket of geometry)
   * do we fall back to the road.
   */
  _beginRecovery(force = false) {
    const now = this.odometer;
    // One in-place attempt inside ~40 m of travel means a repeat is a real
    // trap, not bad luck; the next recovery uses a road immediately.
    const repeat = (now - this._lastInPlaceAt) < 40 ? this._inPlaceTries + 1 : 1;
    const canRecoverHere = !force && repeat <= 1 && this.world &&
      this.world.sampleGround && this.position.y > -30;

    if (canRecoverHere) {
      this._inPlaceTries = repeat;
      this._lastInPlaceAt = now;
      // Move away from the surface that trapped us before finding the local
      // floor. Resetting at the identical coordinates merely replayed the same
      // penetration and could consume two full recovery cycles in one spot.
      const escape = this._escapeNormal.lengthSq() > 0.25
        ? this.bodyRadius + 0.45 : 0;
      // Even without a useful contact normal, advance far enough that a
      // vertical-only self-right cannot leave the car on the same snag.
      const forwardClear = escape > 0 ? 1.0 : 3.0;
      const tx = this.position.x + this._escapeNormal.x * escape +
        Math.sin(this._heading) * forwardClear;
      const tz = this.position.z + this._escapeNormal.z * escape +
        Math.cos(this._heading) * forwardClear;
      this.world.sampleGround(tx, tz, _hit,
        this.position.y + 3);
      this._recoverTarget.set(
        tx, _hit.point.y + this.tuning.cgHeight + 0.15, tz);
      this._recoverHeading = this._heading;
      this._recoverQuat.setFromAxisAngle(_worldUp, this._recoverHeading);
      this.recovering = true;
      this._recoverTimer = 0;
      this.velocity.set(0, 0, 0);
      this.angularVelocity.set(0, 0, 0);
      this._stuckTimer = 0;
      this._invertTimer = 0;
      this._buriedTimer = 0;
      this._wiggleTimer = 0;
      this.speed = 0;
      this.speedKmh = 0;
      this._resets++;
      bus.emit(EV.CAR_RESET, { vehicle: this, point: this.position, inPlace: true });
      return;
    }

    this._inPlaceTries = 0;
    const spot = this._findRespawn(this.position.x, this.position.z);
    this._recoverTarget.copy(spot.position);
    // The nearest road point can be exactly underneath a trapped car. Move a
    // short car-length along the lane so the fallback cannot put it back into
    // the same obstacle or leave the watchdog seeing only a vertical lift.
    this._recoverTarget.x += Math.sin(spot.heading) * 4.5;
    this._recoverTarget.z += Math.cos(spot.heading) * 4.5;
    if (this.world && this.world.sampleGround) {
      this.world.sampleGround(
        this._recoverTarget.x, this._recoverTarget.z, _hit, spot.position.y + 4);
      this._recoverTarget.y = Math.max(this._recoverTarget.y,
        _hit.point.y + this.tuning.cgHeight + 0.20);
    }
    this._recoverQuat.setFromAxisAngle(_worldUp, spot.heading);
    this._recoverHeading = spot.heading;
    this.recovering = true;
    this._recoverTimer = 0;
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this._stuckTimer = 0;
    this._invertTimer = 0;
    this._buriedTimer = 0;
    this._wiggleTimer = 0;
    this.speed = 0;
    this.speedKmh = 0;
    this._resets++;
    bus.emit(EV.CAR_RESET, { vehicle: this, point: this._recoverTarget });
  }

  _recoverStep(dt) {
    this._recoverTimer += dt;
    // Recovery must itself be impossible to get stuck. If a tunnel/terrain
    // layer disagreement keeps lifting the ghost away from its requested
    // target, accept the safe position already reached and resume driving.
    if (this._recoverTimer > 2.5) {
      this._recoverTarget.copy(this.position);
    }
    _v0.copy(this._recoverTarget).sub(this.position);
    const d = _v0.length();
    // Nearby recoveries ease across visibly; long road recoveries retain the
    // old cap so they still finish inside the bounded safety window.
    const stepMax = Math.min(1.8,
      Math.max(0.08, d * (1 - Math.exp(-9 * dt))));
    if (d > 0.25) {
      _v0.multiplyScalar(Math.min(stepMax, d) / d);
      this.position.add(_v0);
      // A direct ghost path to the road may cross a ridge. Ride over the
      // local surface instead of travelling through the hillside.
      if (this.world && this.world.sampleGround) {
        this.world.sampleGround(this.position.x, this.position.z, _hit);
        const minY = _hit.point.y + this.tuning.cgHeight + 0.20;
        if (this.position.y < minY) {
          this.position.y = minY;
          const dx = this._recoverTarget.x - this.position.x;
          const dz = this._recoverTarget.z - this.position.z;
          if (dx * dx + dz * dz < 1.0 && this._recoverTarget.y < minY) {
            this._recoverTarget.y = minY;
          }
        }
      }
      this.quaternion.slerp(this._recoverQuat, clamp01(dt * 9));
      this._updateBasis();
      this._updateBox();
      return;
    }
    this.position.copy(this._recoverTarget);
    this.reset(this._recoverTarget, this._recoverHeading);
    _v0.set(Math.sin(this._recoverHeading), 0, Math.cos(this._recoverHeading));
    this.velocity.copy(_v0).multiplyScalar(4.5);
    this.recovering = false;
    this.speed = 4.5;
    this.speedKmh = 16.2;
  }

  /** A road-centreline spawn, robust to a missing or throwing road network. */
  _findRespawn(x, z) {
    const out = _respawnOut;
    out.position.set(x, 2, z);
    out.heading = this._heading || 0;
    const world = this.world;
    if (!world) return out;

    // The world helper is preferred, but it is not required to exist and it
    // must never be able to take the car down with it.
    if (world.respawnPointNear) {
      try {
        const r = world.respawnPointNear(x, z, out);
        if (r && r.position && Number.isFinite(r.position.x)) {
          if (r !== out) { out.position.copy(r.position); out.heading = r.heading || 0; }
          out.position.y += 0.4;
          return out;
        }
      } catch (err) {
        console.warn('[vehicle] world.respawnPointNear failed, using the road graph', err.message);
      }
    }
    if (world.network && world.network.nearest) {
      try {
        const n = world.network.nearest(x, z, _nearOut);
        if (n && n.point && Number.isFinite(n.point.x)) {
          out.position.copy(n.point);
          out.position.y += 1.4;
          if (n.tangent) out.heading = Math.atan2(n.tangent.x, n.tangent.z);
          return out;
        }
      } catch (err) {
        console.warn('[vehicle] network.nearest failed, using the ground', err.message);
      }
    }
    if (world.sampleGround) {
      world.sampleGround(x, z, _hit);
      out.position.set(x, _hit.point.y + this.tuning.cgHeight + 0.3, z);
    }
    return out;
  }

  // =========================================================================
  // Bookkeeping
  // =========================================================================

  _telemetry(dt) {
    this.speed = this.velocity.length();
    this.speedKmh = this.speed * 3.6;

    const wasAir = this.airborne;
    if (this.groundedWheels === 0) {
      this.airTime += dt;
      if (!wasAir && this.airTime > 0.14) {
        this.airborne = true;
        bus.emit(EV.CAR_AIRBORNE, { vehicle: this, speed: this.speed });
      }
    } else {
      if (wasAir) {
        const hard = this.airTime > 0.6 && Math.abs(this._landingImpact || 0) > 6;
        bus.emit(EV.CAR_LANDED, {
          vehicle: this, airTime: this.airTime, speed: this.speed,
          point: this.position, hard,
        });
        // A landing costs a little speed and a lot of suspension: that cost is
        // what makes big air feel like a decision rather than a free ride.
        if (this.airTime > 0.4) {
          const bite = clamp01(this.airTime * 0.10) * (hard ? 1.6 : 1);
          this.velocity.multiplyScalar(1 - 0.06 * bite);
          this.earnBoost(clamp01(this.airTime * 0.10));
        }
        this.airborne = false;
      }
      this._landingImpact = -this.velocity.y;
      this.airTime = 0;
    }
  }

  _updateBasis() {
    this.forward.set(0, 0, 1).applyQuaternion(this.quaternion);
    this.right.set(1, 0, 0).applyQuaternion(this.quaternion);
    this.up.set(0, 1, 0).applyQuaternion(this.quaternion);
    this._heading = Math.atan2(this.forward.x, this.forward.z);
  }

  _updateBox() {
    const d = this.tuning.dims;
    const half = Math.max(d.length, d.width) * 0.5;
    this.bodyBox.min.set(
      this.position.x - half, this.position.y - this.tuning.cgHeight, this.position.z - half);
    this.bodyBox.max.set(
      this.position.x + half, this.position.y + d.height, this.position.z + half);
  }

  _addForceAt(force, point) {
    this._force.add(force);
    _rel.copy(point).sub(this.position);
    _v5.crossVectors(_rel, force);
    this._torque.add(_v5);
  }

  /** Apply an angular impulse (N·m·s) through the inertia tensor. */
  _applyAngularImpulse(impulseTorque, cap = 6) {
    const I = this.tuning.inertia;
    _q0.copy(this.quaternion).invert();
    _v4.copy(impulseTorque).applyQuaternion(_q0);
    _v4.x /= I.x; _v4.y /= I.y; _v4.z /= I.z;
    _v4.applyQuaternion(this.quaternion);
    const l = _v4.length();
    if (l > cap) _v4.multiplyScalar(cap / l);
    this.angularVelocity.add(_v4);
  }

  /** Same, for a torque already scaled by the inertia tensor and dt. */
  _applyAngularImpulseWorldTorque(scaledTorque) {
    const I = this.tuning.inertia;
    _q0.copy(this.quaternion).invert();
    _v5.copy(scaledTorque).applyQuaternion(_q0);
    _v5.x /= I.x; _v5.y /= I.y; _v5.z /= I.z;
    _v5.applyQuaternion(this.quaternion);
    const l = _v5.length();
    if (l > 8) _v5.multiplyScalar(8 / l);
    this.angularVelocity.add(_v5);
  }

  /**
   * Layer 6: nothing in this class is allowed to silently corrupt. If any
   * number stops being a number the car is rebuilt from scratch and it is
   * logged loudly, because that is a bug somebody has to fix.
   */
  _sane() {
    const p = this.position, v = this.velocity, w = this.angularVelocity;
    const q = this.quaternion;
    if (isFiniteVec(p) && isFiniteVec(v) && isFiniteVec(w) &&
        Number.isFinite(q.x) && Number.isFinite(q.y) &&
        Number.isFinite(q.z) && Number.isFinite(q.w) &&
        Math.abs(p.x) < 1e6 && Math.abs(p.y) < 1e6 && Math.abs(p.z) < 1e6) {
      return true;
    }
    console.error(`[vehicle ${this.index}] non-finite state — hard reset`, {
      p: p.toArray(), v: v.toArray(), w: w.toArray(),
    });
    const x = Number.isFinite(p.x) ? p.x : 0;
    const z = Number.isFinite(p.z) ? p.z : 0;
    this.position.set(0, 0, 0);
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this.quaternion.identity();
    const spot = this._findRespawn(x, z);
    this.reset(spot.position, spot.heading);
    this.recovering = false;
    return false;
  }
}

function isFiniteVec(v) {
  return Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z);
}

export { curveConsts as _curveConsts, slipCurve as _slipCurve };
export default Vehicle;
