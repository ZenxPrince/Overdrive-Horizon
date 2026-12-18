/**
 * RIGID BODY WORLD — debris, destructible chunks, cones, barrels, wrecked-car
 * tumbles. NOT the player car (that is `src/vehicle/vehicle.js`, a bespoke
 * raycast vehicle that only borrows this module's collision queries).
 *
 * Design notes, because the choices here are the difference between "physics
 * that feels like a shipped arcade racer" and "physics that buzzes":
 *
 *  - Sequential impulses (Catto/Box2D lineage) at a fixed 120 Hz sub-step.
 *    Arcade debris does not need a fancy solver, it needs to never jitter and
 *    never tunnel, and to cost nothing once it has settled.
 *  - Gravity defaults to -22 m/s^2, not -9.81. Arcade racers exaggerate gravity
 *    so airborne mass comes down *fast* and impacts read as punchy; at real
 *    gravity a barrel floats for an eternity and reads as weightless.
 *  - **Speculative contacts** everywhere. A contact is created as soon as a
 *    feature is within `probe + travel` of geometry, with a *positive*
 *    separation, and the normal constraint is `vn >= -sep/h`. A body therefore
 *    stops exactly on the surface in the same sub-step it would have crossed
 *    it. This is what makes a 90 m/s glass shard behave against a 0.2 m plank
 *    without shrinking the timestep. A conservative-advancement raycast clamp
 *    backs it up for `ccd` bodies as a hard guarantee.
 *  - **Island sleeping.** Per-body sleeping is not enough: a crate may satisfy
 *    the velocity threshold while the crate holding it up is still settling,
 *    and sleeping it mid-settle is exactly how hobby stacks end up sunk into
 *    the floor. Bodies are unioned into islands through their contacts and an
 *    island only sleeps when *every* member has been quiet for 0.6 s.
 *  - **Warm starting** through a fixed-capacity numeric impulse cache. Without
 *    it, static friction does not exist: a box on a 15 degree slope creeps a
 *    few millimetres every frame forever. With it, it stands still.
 *  - **Rolling and spinning friction.** Coulomb friction alone only resists
 *    *sliding*, so a perfect sphere placed on a perfectly flat plane rolls
 *    until damping eventually gives up — a pebble was still creeping at 5 cm/s
 *    eight seconds after the dust settled, and because it kept brushing its
 *    neighbours it kept waking the whole pile back up. Real rubble is not
 *    round, does not roll cleanly, and sheds its spin into the ground. Three
 *    extra angular constraints per contact (twist about the normal, roll about
 *    the two tangents), each clamped to `mu_r * r * Pn` exactly like Coulomb,
 *    reproduce that and cost a few percent.
 *
 * Zero allocation after construction: every vector is a hoisted scratch, every
 * contact comes from a pool, the broadphase order is an Int32Array, and the
 * impulse cache is a flat open-addressed hash. Iteration order is by array
 * index only — never over a Set/Map of object identities — so the simulation is
 * bit-for-bit reproducible given the same inputs.
 */

import * as THREE from 'three';

// --------------------------------------------------------------------------
// Tunables. These are the knobs that decide how the world *feels*; they were
// picked against the test page in tests/physics.html, not guessed.
// --------------------------------------------------------------------------

const SHAPE_BOX = 0;
const SHAPE_SPHERE = 1;

/** Internal sub-step. 120 Hz keeps a 6-high crate stack stiff at 60 fps draw. */
const FIXED_H = 1 / 120;
/** Never run more than this many sub-steps per step() — the anti-spiral valve. */
const MAX_SUBSTEPS = 4;
/** Velocity iterations per sub-step. 8 is where stacking stops creeping. */
const VELOCITY_ITERATIONS = 8;

/** Penetration we tolerate silently (m). Below this the solver does nothing, so
 *  resting bodies have no correction impulse and therefore cannot buzz. */
const SLOP = 0.004;
/** Baumgarte position bias. 0.2 = firm but not bouncy. */
const BAUMGARTE = 0.2;
/** Cap on the positional push (m/s) so a deeply spawned body eases out instead
 *  of being launched. */
const MAX_BIAS_VELOCITY = 3.0;
/** Below this approach speed restitution is dropped to zero — the single most
 *  important line for "comes to rest instead of buzzing". */
const BOUNCE_THRESHOLD = 1.1;
/** Speculative contacts only get restitution once they are practically touching. */
const RESTITUTION_GAP = 0.02;
/** …and only get rolling resistance once they are genuinely bearing load. */
const ROLLING_CONTACT_GAP = 0.006;
/**
 * Rolling/spinning friction starts at this velocity iteration. Its clamp is a
 * fraction of the accumulated normal impulse, which is still converging in the
 * early iterations, so running it from the start costs a third of the solver to
 * refine a number that is about to change anyway. Half the iterations is
 * indistinguishable in behaviour and measurably cheaper.
 */
const ROLLING_FIRST_ITERATION = 6;

/** Skin thickness for feature probes against the static world (m). */
const PROBE_SKIN = 0.03;
/** Largest probe radius a CCD body may request — bounds query cost. */
const CCD_MAX_PROBE = 2.6;

const SLEEP_LINEAR = 0.09;       // m/s
const SLEEP_ANGULAR = 0.14;      // rad/s
const SLEEP_TIME = 0.6;          // s of quiet before an island sleeps

/**
 * Second, looser sleep gate. Island sleeping has one failure mode: in a large
 * pile, a single chunk balanced on a corner can hover a hair above the strict
 * threshold indefinitely and hold two hundred neighbours awake with it. A body
 * that has not exceeded a *walking pace* for two solid seconds is not going
 * anywhere a player will ever notice, so the island is frozen anyway. This is
 * what turns "the pile usually settles" into "the pile always settles".
 */
const SLEEP_RELAXED_LINEAR = 0.24;   // m/s
const SLEEP_RELAXED_ANGULAR = 0.55;  // rad/s
const SLEEP_RELAXED_TIME = 2.0;      // s

const MAX_LINEAR_SPEED = 220;    // m/s — sanity clamp, above any game speed
const MAX_ANGULAR_SPEED = 34;    // rad/s

/** 8 corners + 1 centre probe, up to 2 contacts kept per probe. */
const STATIC_PROBES = 9;
const CONTACTS_PER_PROBE = 2;
const STATIC_SLOTS = STATIC_PROBES * CONTACTS_PER_PROBE;

/** Contact points kept per body-vs-body manifold (a clipped quad). */
const MANIFOLD_MAX = 4;

// --------------------------------------------------------------------------
// Hoisted scratch. Nothing below this line may allocate during a step.
// --------------------------------------------------------------------------

const _sq = new THREE.Vector3();          // generic scratch query point
const _rayO = new THREE.Vector3();
const _rayD = new THREE.Vector3();
const _hitScratch = {
  hit: false, point: new THREE.Vector3(), normal: new THREE.Vector3(),
  distance: 0, surface: 0, object: null,
};
const _hitScratch2 = {
  hit: false, point: new THREE.Vector3(), normal: new THREE.Vector3(),
  distance: 0, surface: 0, object: null,
};

/** Reusable receiver for world.sphereContacts(). Pre-populated with writable
 *  contact objects; a well-behaved TriGrid either fills these or replaces the
 *  slots, and we only ever read up to the returned count. */
const PROBE_SLOTS = 24;
const _probeOut = [];
for (let i = 0; i < PROBE_SLOTS; i++) {
  _probeOut.push({ normal: new THREE.Vector3(), depth: 0, surface: 0, object: null,
    point: new THREE.Vector3() });
}

/** SAT result for box-vs-box. */
const _sat = {
  separated: false, code: 0, depth: 0,   // code 0..2 = A face, 3..5 = B face, 6+ = edge
  ai: 0, bi: 0, nx: 0, ny: 0, nz: 0,
};

/** Clip buffers: (u, v, w) triples. A rectangle clipped by a rectangle yields
 *  at most 8 vertices. */
const _clipA = new Float64Array(8 * 3);
const _clipB = new Float64Array(8 * 3);
const _pickIdx = new Int32Array(MANIFOLD_MAX);
const _extScratch = new Float64Array(3);

let _nextBodyId = 1;

// --------------------------------------------------------------------------
// Body
// --------------------------------------------------------------------------

/**
 * A rigid body. Either an oriented box (`halfExtents`) or a sphere (`radius`).
 * `mass <= 0` means infinite mass: a static/scripted body other bodies collide
 * with but which the solver never moves (containers, powerplay debris that is
 * animated by hand, a wrecked car's frozen shell).
 */
export class Body {
  constructor(opts = {}) {
    this.id = _nextBodyId++;
    /** Index into PhysicsWorld._bodies. Maintained by the world. */
    this.index = -1;

    this.shape = opts.radius !== undefined && opts.halfExtents === undefined
      ? SHAPE_SPHERE : SHAPE_BOX;

    this.position = new THREE.Vector3();
    this.quaternion = new THREE.Quaternion();
    this.velocity = new THREE.Vector3();
    this.angularVelocity = new THREE.Vector3();

    this.halfExtents = new THREE.Vector3(0.5, 0.5, 0.5);
    this.radius = opts.radius !== undefined ? opts.radius : 0.5;

    if (opts.position) this.position.copy(opts.position);
    if (opts.quaternion) this.quaternion.copy(opts.quaternion);
    if (opts.velocity) this.velocity.copy(opts.velocity);
    if (opts.angularVelocity) this.angularVelocity.copy(opts.angularVelocity);
    if (opts.halfExtents) this.halfExtents.copy(opts.halfExtents);

    this.restitution = opts.restitution !== undefined ? opts.restitution : 0.22;
    this.friction = opts.friction !== undefined ? opts.friction : 0.62;
    /**
     * Rolling/spinning resistance, as a fraction of the contact radius — i.e.
     * how far ahead of centre the normal force's line of action may shift. It
     * is a *shape* property standing in for the irregularity a convex primitive
     * cannot represent.
     *
     * The default is deliberately high by textbook standards (steel on steel is
     * 0.001) because the primitives lie: every chunk of smashed crate is a
     * perfect box and every fragment of plaster a perfect sphere, and a perfect
     * sphere rolls 23 m from a 6 m/s nudge. Real rubble is jagged and stops in
     * about four. Props that genuinely should roll — barrels on their side,
     * loose wheels, a runaway ferris wheel — set this down to 0.01-0.03
     * explicitly, which is the interesting case and deserves to be explicit.
     */
    this.rollingFriction = opts.rollingFriction !== undefined ? opts.rollingFriction : 0.18;
    this.linearDamping = opts.linearDamping !== undefined ? opts.linearDamping : 0.04;
    this.angularDamping = opts.angularDamping !== undefined ? opts.angularDamping : 0.14;
    /** Opt in to the conservative-advancement guarantee (small fast things). */
    this.ccd = !!opts.ccd;
    /** Bitmask pair: two bodies collide when (a.group & b.mask) && (b.group & a.mask). */
    this.group = opts.group !== undefined ? opts.group : 1;
    this.mask = opts.mask !== undefined ? opts.mask : 0xffffffff;
    /** Set false to have the solver ignore this body entirely (pooled/dead). */
    this.enabled = opts.enabled !== undefined ? opts.enabled : true;
    /** Set false for props that should never fall asleep (e.g. a rolling wheel). */
    this.allowSleep = opts.allowSleep !== undefined ? opts.allowSleep : true;
    /** Per-body gravity scale — bins of ash float, anvils do not. */
    this.gravityScale = opts.gravityScale !== undefined ? opts.gravityScale : 1;
    this.surface = opts.surface !== undefined ? opts.surface : 0;
    this.userData = opts.userData !== undefined ? opts.userData : null;

    this.force = new THREE.Vector3();
    this.torque = new THREE.Vector3();

    this._asleep = false;
    this.sleepTimer = 0;
    /** Quiet time under the relaxed thresholds — the anti-straggler timer. */
    this.restTimer = 0;
    /** Per-world cache id, assigned by PhysicsWorld.addBody(). */
    this.cid = 0;
    /** Set by the solver each sub-step: the largest overlap this body resolved. */
    this.maxPenetration = 0;
    /** True when the body had at least one contact in the last sub-step. */
    this.touching = false;

    // Rotation as a row-major 3x3 (r[3i+k]); world axis k is column k.
    this.rot = new Float64Array(9);
    // Inverse world inertia tensor, row-major 3x3 (symmetric).
    this.invI = new Float64Array(9);
    this.invIl = new Float64Array(3);   // inverse local principal inertia

    // AABB as flat numbers so the broadphase never touches an object property
    // chain in its inner loop.
    this.aMinX = 0; this.aMinY = 0; this.aMinZ = 0;
    this.aMaxX = 0; this.aMaxY = 0; this.aMaxZ = 0;
    this.boundRadius = 0.5;

    /** Warm-start store for contacts against the static world, keyed by probe
     *  slot so the mapping is stable across frames without any hashing. */
    this.warm = new Float32Array(STATIC_SLOTS * 3);
    /** Bitmask of warm slots that produced a contact this sub-step. Slots that
     *  did not must be zeroed, or a body that slides off a ledge replays the
     *  impulse that used to hold it up. */
    this.warmMask = 0;

    this.setMass(opts.mass !== undefined ? opts.mass : 1);
    this._updateRotation();
    this.updateBounds(0);
  }

  get asleep() { return this._asleep; }
  get isStatic() { return this.invMass === 0; }
  get isSphere() { return this.shape === SHAPE_SPHERE; }

  /** Recompute mass + principal inertia. Safe to call at runtime (chunk merge). */
  setMass(mass) {
    this.mass = mass > 0 ? mass : 0;
    this.invMass = mass > 0 ? 1 / mass : 0;
    const il = this.invIl;
    if (this.mass === 0) {
      il[0] = il[1] = il[2] = 0;
    } else if (this.shape === SHAPE_SPHERE) {
      // Solid sphere: I = 2/5 m r^2.
      const i = 0.4 * this.mass * this.radius * this.radius;
      il[0] = il[1] = il[2] = 1 / i;
    } else {
      const h = this.halfExtents;
      // Solid box about its centre, in terms of half extents: I = m/3 (hb^2+hc^2).
      const k = this.mass / 3;
      il[0] = 1 / (k * (h.y * h.y + h.z * h.z));
      il[1] = 1 / (k * (h.x * h.x + h.z * h.z));
      il[2] = 1 / (k * (h.x * h.x + h.y * h.y));
    }
    this._refreshBoundRadius();
    return this;
  }

  /** Resize in place (destructible chunks are re-fitted when they split). */
  setShape(opts) {
    if (opts.radius !== undefined) {
      this.shape = SHAPE_SPHERE;
      this.radius = opts.radius;
    } else if (opts.halfExtents) {
      this.shape = SHAPE_BOX;
      this.halfExtents.copy(opts.halfExtents);
    }
    this.setMass(this.mass);
    return this;
  }

  _refreshBoundRadius() {
    if (this.shape === SHAPE_SPHERE) {
      this.boundRadius = this.radius;
      this.minHalf = this.radius;
    } else {
      const h = this.halfExtents;
      this.boundRadius = Math.sqrt(h.x * h.x + h.y * h.y + h.z * h.z);
      this.minHalf = Math.min(h.x, Math.min(h.y, h.z));
    }
  }

  /** Rebuild the rotation matrix and the world inverse inertia from `quaternion`. */
  _updateRotation() {
    const q = this.quaternion, r = this.rot;
    const x = q.x, y = q.y, z = q.z, w = q.w;
    const x2 = x + x, y2 = y + y, z2 = z + z;
    const xx = x * x2, xy = x * y2, xz = x * z2;
    const yy = y * y2, yz = y * z2, zz = z * z2;
    const wx = w * x2, wy = w * y2, wz = w * z2;
    r[0] = 1 - (yy + zz); r[1] = xy - wz;       r[2] = xz + wy;
    r[3] = xy + wz;       r[4] = 1 - (xx + zz); r[5] = yz - wx;
    r[6] = xz - wy;       r[7] = yz + wx;       r[8] = 1 - (xx + yy);

    // invIworld = R * diag(invIl) * R^T   (the gyroscopic term is deliberately
    // omitted: it is unconditionally unstable at explicit-Euler timesteps and
    // nobody watching a barrel tumble has ever missed it).
    const il = this.invIl, m = this.invI;
    const a = il[0], b = il[1], c = il[2];
    for (let i = 0; i < 3; i++) {
      const i0 = r[i * 3], i1 = r[i * 3 + 1], i2 = r[i * 3 + 2];
      for (let j = i; j < 3; j++) {
        const j0 = r[j * 3], j1 = r[j * 3 + 1], j2 = r[j * 3 + 2];
        const v = i0 * a * j0 + i1 * b * j1 + i2 * c * j2;
        m[i * 3 + j] = v;
        m[j * 3 + i] = v;
      }
    }
  }

  /**
   * Refresh the broadphase AABB. `expand` inflates it by the distance the body
   * will travel this sub-step so speculative pairs are found before they touch.
   */
  updateBounds(expand) {
    const p = this.position;
    let ex, ey, ez;
    if (this.shape === SHAPE_SPHERE) {
      ex = ey = ez = this.radius;
    } else {
      const r = this.rot, h = this.halfExtents;
      ex = h.x * Math.abs(r[0]) + h.y * Math.abs(r[1]) + h.z * Math.abs(r[2]);
      ey = h.x * Math.abs(r[3]) + h.y * Math.abs(r[4]) + h.z * Math.abs(r[5]);
      ez = h.x * Math.abs(r[6]) + h.y * Math.abs(r[7]) + h.z * Math.abs(r[8]);
    }
    ex += expand; ey += expand; ez += expand;
    this.aMinX = p.x - ex; this.aMaxX = p.x + ex;
    this.aMinY = p.y - ey; this.aMaxY = p.y + ey;
    this.aMinZ = p.z - ez; this.aMaxZ = p.z + ez;
  }

  /** World-space position of box corner `i` (0..7). Writes into `out`. */
  corner(i, out) {
    const r = this.rot, h = this.halfExtents, p = this.position;
    const sx = (i & 1) ? h.x : -h.x;
    const sy = (i & 2) ? h.y : -h.y;
    const sz = (i & 4) ? h.z : -h.z;
    out.set(
      p.x + r[0] * sx + r[1] * sy + r[2] * sz,
      p.y + r[3] * sx + r[4] * sy + r[5] * sz,
      p.z + r[6] * sx + r[7] * sy + r[8] * sz,
    );
    return out;
  }

  /**
   * Apply an impulse (N·s). With `worldPoint` it also spins the body, which is
   * what makes a clipped bollard cartwheel instead of sliding.
   */
  applyImpulse(v, worldPoint) {
    if (this.invMass === 0) return this;
    this.wake();
    this.velocity.x += v.x * this.invMass;
    this.velocity.y += v.y * this.invMass;
    this.velocity.z += v.z * this.invMass;
    if (worldPoint) {
      const rx = worldPoint.x - this.position.x;
      const ry = worldPoint.y - this.position.y;
      const rz = worldPoint.z - this.position.z;
      const tx = ry * v.z - rz * v.y;
      const ty = rz * v.x - rx * v.z;
      const tz = rx * v.y - ry * v.x;
      const m = this.invI;
      this.angularVelocity.x += m[0] * tx + m[1] * ty + m[2] * tz;
      this.angularVelocity.y += m[3] * tx + m[4] * ty + m[5] * tz;
      this.angularVelocity.z += m[6] * tx + m[7] * ty + m[8] * tz;
    }
    return this;
  }

  /** Accumulate a force (N) for the next sub-step. Cleared after integration. */
  applyForce(v, worldPoint) {
    if (this.invMass === 0) return this;
    this.wake();
    this.force.add(v);
    if (worldPoint) {
      const rx = worldPoint.x - this.position.x;
      const ry = worldPoint.y - this.position.y;
      const rz = worldPoint.z - this.position.z;
      this.torque.x += ry * v.z - rz * v.y;
      this.torque.y += rz * v.x - rx * v.z;
      this.torque.z += rx * v.y - ry * v.x;
    }
    return this;
  }

  applyTorque(v) {
    if (this.invMass === 0) return this;
    this.wake();
    this.torque.add(v);
    return this;
  }

  sleep() {
    if (this._asleep) return this;
    this._asleep = true;
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this.sleepTimer = SLEEP_TIME;
    this.restTimer = SLEEP_RELAXED_TIME;
    return this;
  }

  wake() {
    if (this._asleep) {
      this._asleep = false;
      // Clear the warm-start cache: the impulses that held the body up are
      // stale the instant something hits it, and replaying them would kick.
      this.warm.fill(0);
      this.warmMask = 0;
    }
    this.sleepTimer = 0;
    this.restTimer = 0;
    return this;
  }

  /** Teleport (respawn, powerplay set dressing). Clears velocity and cache. */
  setTransform(position, quaternion) {
    if (position) this.position.copy(position);
    if (quaternion) this.quaternion.copy(quaternion);
    this.velocity.set(0, 0, 0);
    this.angularVelocity.set(0, 0, 0);
    this._updateRotation();
    this.updateBounds(0);
    this.warm.fill(0);
    this.wake();
    return this;
  }

  /** Kinetic + rotational energy (J). Used by the test page's stability proof. */
  kineticEnergy() {
    if (this.invMass === 0) return 0;
    const v = this.velocity, w = this.angularVelocity;
    const lin = 0.5 * this.mass * (v.x * v.x + v.y * v.y + v.z * v.z);
    // 0.5 * w . I w, with I in world space obtained from the local principal axes.
    const r = this.rot, il = this.invIl;
    let rot = 0;
    for (let k = 0; k < 3; k++) {
      // component of w along local axis k (column k of R)
      const wk = w.x * r[k] + w.y * r[3 + k] + w.z * r[6 + k];
      rot += (il[k] > 0 ? 1 / il[k] : 0) * wk * wk;
    }
    return lin + 0.5 * rot;
  }
}

// --------------------------------------------------------------------------
// Warm-start cache for body-vs-body manifolds.
// Open-addressed, fixed capacity, Int32/Float32 backed: no GC, no Map
// iteration, and stale rows age out on their own.
// --------------------------------------------------------------------------

class ImpulseCache {
  constructor(capacity = 4096) {
    this.mask = capacity - 1;
    this.keys = new Int32Array(capacity);          // 0 = empty
    this.stamps = new Int32Array(capacity);
    this.vals = new Float32Array(capacity * MANIFOLD_MAX * 3);
  }

  /** Row index for `key`, claimed and zeroed if new or expired. */
  row(key, frame) {
    const mask = this.mask, keys = this.keys, stamps = this.stamps;
    let i = (Math.imul(key, 0x9e3779b1) >>> 15) & mask;
    for (let probe = 0; probe < 8; probe++) {
      const k = keys[i];
      if (k === key) { stamps[i] = frame; return i; }
      if (k === 0 || frame - stamps[i] > 3) {
        keys[i] = key; stamps[i] = frame;
        const o = i * MANIFOLD_MAX * 3;
        for (let j = 0; j < MANIFOLD_MAX * 3; j++) this.vals[o + j] = 0;
        return i;
      }
      i = (i + 1) & mask;
    }
    // Bucket run is saturated (pathological); steal the home slot.
    i = (Math.imul(key, 0x9e3779b1) >>> 15) & mask;
    keys[i] = key; stamps[i] = frame;
    const o = i * MANIFOLD_MAX * 3;
    for (let j = 0; j < MANIFOLD_MAX * 3; j++) this.vals[o + j] = 0;
    return i;
  }

  clear() {
    this.keys.fill(0);
    this.stamps.fill(0);
    this.vals.fill(0);
  }
}

// --------------------------------------------------------------------------
// Contact pool
// --------------------------------------------------------------------------

function makeContact() {
  return {
    a: null, b: null,
    nx: 0, ny: 0, nz: 0,
    t1x: 0, t1y: 0, t1z: 0,
    t2x: 0, t2y: 0, t2z: 0,
    rax: 0, ray: 0, raz: 0,
    rbx: 0, rby: 0, rbz: 0,
    sep: 0,
    nMass: 0, t1Mass: 0, t2Mass: 0,
    nImp: 0, t1Imp: 0, t2Imp: 0,
    bias: 0, restTarget: 0, allow: 0,
    friction: 0.6, restitution: 0,
    // Angular (rolling/spinning) friction: effective masses about n, t1, t2,
    // the accumulated angular impulses, and the lever arm the clamp uses.
    rMassN: 0, rMassT1: 0, rMassT2: 0,
    rImpN: 0, rImpT1: 0, rImpT2: 0,
    rollArm: 0,
    warmArr: null, warmOff: 0,
    surface: 0, object: null,
  };
}

/** Build an orthonormal tangent basis around n without a branch on zero. */
function tangentBasis(c) {
  const nx = c.nx, ny = c.ny, nz = c.nz;
  let ax, ay, az;
  if (Math.abs(nx) < 0.57735) { ax = 1; ay = 0; az = 0; }
  else { ax = 0; ay = 1; az = 0; }
  let t1x = ay * nz - az * ny;
  let t1y = az * nx - ax * nz;
  let t1z = ax * ny - ay * nx;
  const l = Math.sqrt(t1x * t1x + t1y * t1y + t1z * t1z) || 1;
  t1x /= l; t1y /= l; t1z /= l;
  c.t1x = t1x; c.t1y = t1y; c.t1z = t1z;
  c.t2x = ny * t1z - nz * t1y;
  c.t2y = nz * t1x - nx * t1z;
  c.t2z = nx * t1y - ny * t1x;
}

// --------------------------------------------------------------------------
// PhysicsWorld
// --------------------------------------------------------------------------

export class PhysicsWorld {
  /**
   * @param {object}  opts
   * @param {object}  opts.world     collision query source: {raycast, sphereContacts}
   *                                 (a TriGrid, a ColliderSet, or a tiny facade
   *                                 that forwards to both). Optional — bodies
   *                                 still collide with each other without it.
   * @param {number}  opts.gravity   m/s^2 on Y. Default -22 (arcade heavy).
   * @param {number}  opts.maxBodies capacity hint for the flat arrays.
   */
  constructor({ world = null, gravity = -22, maxBodies = 512 } = {}) {
    this._world = world;
    this.gravity = new THREE.Vector3(0, 0, 0);
    if (typeof gravity === 'number') this.gravity.set(0, gravity, 0);
    else if (gravity) this.gravity.copy(gravity);

    this._bodies = [];
    this._capacity = Math.max(64, maxBodies);

    // Broadphase: body indices sorted by AABB min X, insertion-sorted each
    // sub-step (the order barely changes, so this is O(n) in practice).
    this._order = new Int32Array(this._capacity);
    this._orderCount = 0;

    // Union-find over contacts, for island sleeping.
    this._parent = new Int32Array(this._capacity);
    this._islandTimer = new Float32Array(this._capacity);
    this._islandRelaxed = new Float32Array(this._capacity);

    /**
     * Warm-start keys are built from a *per-world* counter, not from the global
     * `Body.id`. Both are unique, but only this one is a function of the world
     * alone: with global ids, which pairs collide in the impulse hash depends on
     * how many bodies the page happened to construct earlier, so two identical
     * scenarios could diverge purely because of what ran before them. That is
     * not the determinism the netcode and the capture harness were promised.
     */
    this._nextCid = 1;

    this._contacts = [];
    for (let i = 0; i < 2048; i++) this._contacts.push(makeContact());
    this._contactCount = 0;

    this._cache = new ImpulseCache(4096);
    this._frame = 0;
    this._accumulator = 0;

    /** Per-step telemetry — the HUD debug overlay and the test page read this. */
    this.stats = {
      bodies: 0, awake: 0, asleep: 0, contacts: 0, pairs: 0,
      substeps: 0, ms: 0, maxPenetration: 0, sphereQueries: 0,
    };

    // Scratch that must be per-world (not module) because nested queries can
    // run while a step is in flight (a listener raycasting from an impact).
    this._c0 = new THREE.Vector3();
  }

  /** Inject or replace the static collision world (streaming, powerplays). */
  setWorld(world) { this._world = world; return this; }

  get bodies() { return this._bodies; }
  get bodyCount() { return this._bodies.length; }

  get awakeCount() {
    let n = 0;
    for (let i = 0; i < this._bodies.length; i++) {
      const b = this._bodies[i];
      if (b.enabled && !b._asleep && b.invMass > 0) n++;
    }
    return n;
  }

  addBody(opts = {}) {
    const body = opts instanceof Body ? opts : new Body(opts);
    body.index = this._bodies.length;
    body.cid = this._nextCid++;
    this._bodies.push(body);
    if (this._bodies.length > this._capacity) this._grow(this._bodies.length * 2);
    return body;
  }

  /** Convenience wrappers used all over the destructible code. */
  addBox(position, halfExtents, opts = {}) {
    return this.addBody({ ...opts, position, halfExtents });
  }

  addSphere(position, radius, opts = {}) {
    return this.addBody({ ...opts, position, radius });
  }

  removeBody(body) {
    const i = body.index;
    if (i < 0 || this._bodies[i] !== body) {
      const j = this._bodies.indexOf(body);
      if (j < 0) return false;
      body.index = j;
      return this.removeBody(body);
    }
    const last = this._bodies.pop();
    if (last !== body) {
      this._bodies[i] = last;
      last.index = i;
    }
    body.index = -1;
    return true;
  }

  /** Drop every body (race restart). Keeps the pools. */
  clear() {
    this._bodies.length = 0;
    this._contactCount = 0;
    this._cache.clear();
    this._accumulator = 0;
    this._nextCid = 1;
  }

  _grow(n) {
    const cap = 1 << Math.ceil(Math.log2(Math.max(64, n)));
    this._capacity = cap;
    this._order = new Int32Array(cap);
    this._parent = new Int32Array(cap);
    this._islandTimer = new Float32Array(cap);
    this._islandRelaxed = new Float32Array(cap);
    this._orderCount = -1;      // force a rebuild: the new order array is zeroed
  }

  /**
   * Advance the world. Splits `dt` into fixed sub-steps so behaviour is
   * frame-rate independent, and hard-caps the count so a hitch (tab restore,
   * shader compile) can never cascade into the classic death spiral.
   */
  step(dt) {
    const t0 = (typeof performance !== 'undefined') ? performance.now() : 0;
    if (!(dt > 0)) return;
    if (dt > 0.25) dt = 0.25;

    this._accumulator += dt;
    let n = Math.floor(this._accumulator / FIXED_H);
    if (n > MAX_SUBSTEPS) {
      // Behind by more than we are allowed to catch up on: run the maximum and
      // throw the rest of the debt away. Slow motion beats a freeze.
      n = MAX_SUBSTEPS;
      this._accumulator = 0;
    } else {
      this._accumulator -= n * FIXED_H;
    }

    const st = this.stats;
    st.substeps = n;
    st.contacts = 0;
    st.pairs = 0;
    st.maxPenetration = 0;
    st.sphereQueries = 0;

    for (let s = 0; s < n; s++) this._substep(FIXED_H);

    // Leftover accumulator time is intentionally *not* simulated — visual
    // interpolation is the renderer's business, and half-steps break
    // determinism.
    let awake = 0;
    for (let i = 0; i < this._bodies.length; i++) {
      const b = this._bodies[i];
      if (b.enabled && b.invMass > 0 && !b._asleep) awake++;
    }
    st.bodies = this._bodies.length;
    st.awake = awake;
    st.asleep = this._bodies.length - awake;
    st.ms = ((typeof performance !== 'undefined') ? performance.now() : 0) - t0;
  }

  // ------------------------------------------------------------------
  // One sub-step
  // ------------------------------------------------------------------

  _substep(h) {
    const bodies = this._bodies;
    const count = bodies.length;
    this._frame++;

    // 1. Integrate velocities and refresh derived state.
    const gx = this.gravity.x, gy = this.gravity.y, gz = this.gravity.z;
    for (let i = 0; i < count; i++) {
      const b = bodies[i];
      b.index = i;
      b.touching = false;
      b.maxPenetration = 0;
      b.warmMask = 0;
      if (!b.enabled) continue;
      if (b.invMass === 0 || b._asleep) {
        // Static and sleeping bodies still need a valid AABB and rotation for
        // other bodies to collide against, but cost nothing else.
        b.force.set(0, 0, 0);
        b.torque.set(0, 0, 0);
        b.updateBounds(0);
        continue;
      }

      const v = b.velocity, w = b.angularVelocity;
      const s = b.gravityScale;
      v.x += (gx * s + b.force.x * b.invMass) * h;
      v.y += (gy * s + b.force.y * b.invMass) * h;
      v.z += (gz * s + b.force.z * b.invMass) * h;

      const m = b.invI, tx = b.torque.x, ty = b.torque.y, tz = b.torque.z;
      if (tx || ty || tz) {
        w.x += (m[0] * tx + m[1] * ty + m[2] * tz) * h;
        w.y += (m[3] * tx + m[4] * ty + m[5] * tz) * h;
        w.z += (m[6] * tx + m[7] * ty + m[8] * tz) * h;
      }
      b.force.set(0, 0, 0);
      b.torque.set(0, 0, 0);

      // Implicit (unconditionally stable) exponential damping.
      const ld = 1 / (1 + b.linearDamping * h);
      const ad = 1 / (1 + b.angularDamping * h);
      v.multiplyScalar(ld);
      w.multiplyScalar(ad);

      const sp2 = v.x * v.x + v.y * v.y + v.z * v.z;
      if (sp2 > MAX_LINEAR_SPEED * MAX_LINEAR_SPEED) {
        v.multiplyScalar(MAX_LINEAR_SPEED / Math.sqrt(sp2));
      }
      const aw2 = w.x * w.x + w.y * w.y + w.z * w.z;
      if (aw2 > MAX_ANGULAR_SPEED * MAX_ANGULAR_SPEED) {
        w.multiplyScalar(MAX_ANGULAR_SPEED / Math.sqrt(aw2));
      }

      b._updateRotation();
      // Inflate by this sub-step's travel so the broadphase and the static
      // probes see contacts *before* the body is inside them.
      const travel = Math.sqrt(sp2) * h;
      b.updateBounds(Math.min(travel, b.ccd ? CCD_MAX_PROBE : b.boundRadius) + PROBE_SKIN);
    }

    // 2. Reset islands, then build contacts.
    for (let i = 0; i < count; i++) {
      this._parent[i] = i;
      this._islandTimer[i] = 1e9;
      this._islandRelaxed[i] = 1e9;
    }
    this._contactCount = 0;
    this._collectStaticContacts(h);
    this._collectPairContacts(h);
    this.stats.contacts += this._contactCount;

    // 3. Prepare + warm start + iterate.
    this._prepare(h);
    this._warmStart();
    for (let it = 0; it < VELOCITY_ITERATIONS; it++) {
      this._solveVelocities(it >= ROLLING_FIRST_ITERATION);
    }
    this._storeImpulses();

    // 4. Integrate positions (with the CCD safety net).
    for (let i = 0; i < count; i++) {
      const b = bodies[i];
      if (!b.enabled || b.invMass === 0 || b._asleep) continue;
      const p = b.position, v = b.velocity, w = b.angularVelocity;
      const px = p.x, py = p.y, pz = p.z;
      p.x += v.x * h; p.y += v.y * h; p.z += v.z * h;

      const q = b.quaternion;
      // dq/dt = 1/2 * omega_quat * q, then renormalise. Cheaper and steadier
      // than an exponential map at these timesteps.
      const qx = q.x, qy = q.y, qz = q.z, qw = q.w;
      const hh = 0.5 * h;
      q.x += hh * (w.x * qw + w.y * qz - w.z * qy);
      q.y += hh * (w.y * qw + w.z * qx - w.x * qz);
      q.z += hh * (w.z * qw + w.x * qy - w.y * qx);
      q.w += hh * (-(w.x * qx + w.y * qy + w.z * qz));
      const nl = Math.sqrt(q.x * q.x + q.y * q.y + q.z * q.z + q.w * q.w);
      if (nl > 1e-9) { const k = 1 / nl; q.x *= k; q.y *= k; q.z *= k; q.w *= k; }
      else q.set(0, 0, 0, 1);

      if (b.ccd) this._ccdClamp(b, px, py, pz);
      b._updateRotation();
      b.updateBounds(0);
    }

    // 5. Sleep bookkeeping, island-wide.
    this._updateSleep(h);
  }

  // ------------------------------------------------------------------
  // Contacts against the static world
  // ------------------------------------------------------------------

  _collectStaticContacts(h) {
    const wq = this._world;
    if (!wq || !wq.sphereContacts) return;
    const bodies = this._bodies;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      if (!b.enabled || b.invMass === 0 || b._asleep) continue;

      const v = b.velocity;
      const travel = Math.sqrt(v.x * v.x + v.y * v.y + v.z * v.z) * h;
      // Probe radius covers this sub-step's motion. For non-CCD bodies the
      // expansion is capped at the body's own thickness — that is enough to
      // stop ordinary debris from stepping through a kerb, without asking the
      // TriGrid for a huge sphere every frame.
      const cap = b.ccd ? CCD_MAX_PROBE : b.minHalf * 1.5;
      const probe = PROBE_SKIN + Math.min(travel * 1.06, cap);

      // Cheap rejection: one query with the bounding sphere. Bodies in open air
      // (the overwhelming majority) cost exactly one sphere test. For a sphere
      // body that same query *is* the contact query, so it is never repeated.
      this.stats.sphereQueries++;
      const bn = wq.sphereContacts(b.position, b.boundRadius + probe, _probeOut);
      if (bn <= 0) continue;

      if (b.shape === SHAPE_SPHERE) {
        // `arm` matters enormously here. The probe is centred on the sphere's
        // centre, but the contact is on its *surface*, a radius away along the
        // normal. Anchoring it at the centre gives friction a zero lever arm,
        // and a sphere with a zero lever arm is secretly a point mass: it can
        // never be spun up by the ground it slides on, and can never convert
        // spin back into travel. A ball dropped on a slope would skid down it
        // like a bar of soap instead of rolling.
        this._emitStaticProbe(b, b.position, bn, probe, 0, b.radius);
      } else {
        // Every corner gets probed, always.
        //
        // An earlier pass tried to cull corners using the surface normals the
        // bounding query had already returned — skip the corner unless some
        // nearby surface faces it — and it measured beautifully and was wrong.
        // A `sphereContacts` implementation reports *one* nearest point per
        // collider, so a static box beside the body contributes a single normal
        // aimed at whichever of its faces is nearest the body's centre. A
        // corner hanging over that box's side face is then culled against a
        // normal describing its top face, and the corner that was about to
        // catch the edge is never tested. The debris scenario found it inside
        // one run. Watertightness beats a few microseconds; the profile below
        // says the microseconds were not needed anyway.
        let deepest = 0;
        for (let k = 0; k < bn; k++) {
          if (_probeOut[k].depth > deepest) deepest = _probeOut[k].depth;
        }
        const c = this._c0;
        for (let ci = 0; ci < 8; ci++) {
          b.corner(ci, c);
          this.stats.sphereQueries++;
          const n = wq.sphereContacts(c, probe, _probeOut);
          if (n > 0) this._emitStaticProbe(b, c, n, probe, ci, 0);
        }

        // Centre probe: the escape hatch for a body that was spawned inside
        // geometry or shoved through it by a powerplay. Radius is just under
        // the inscribed radius so it never fires while resting — and since the
        // bounding query already measured how far the nearest surface is, we
        // can tell in advance whether it could fire at all.
        const cr = b.minHalf * 0.98;
        if (b.boundRadius + probe - deepest < cr) {
          this.stats.sphereQueries++;
          const n = wq.sphereContacts(b.position, cr, _probeOut);
          if (n > 0) this._emitStaticProbe(b, b.position, n, cr, 8, 0);
        }
      }
    }
  }

  /**
   * Turn the results of one probe sphere into at most CONTACTS_PER_PROBE
   * constraints, keeping the deepest. `sep = probe - depth` is the signed
   * distance from the probed feature to the surface, so positive values are
   * speculative contacts and negative values are real penetration.
   */
  _emitStaticProbe(body, point, n, probe, slotBase, arm) {
    let b0 = -1, d0 = -Infinity, b1 = -1, d1 = -Infinity;
    for (let i = 0; i < n && i < _probeOut.length; i++) {
      const d = _probeOut[i].depth;
      if (!(d > 0)) continue;
      if (d > d0) { b1 = b0; d1 = d0; b0 = i; d0 = d; }
      else if (d > d1) { b1 = i; d1 = d; }
    }
    if (b0 < 0) return;
    this._pushStatic(body, point, _probeOut[b0], probe, slotBase * CONTACTS_PER_PROBE, arm);
    if (b1 >= 0) {
      const n0 = _probeOut[b0].normal, n1 = _probeOut[b1].normal;
      // Skip a near-duplicate of the deepest contact: two constraints with the
      // same normal at the same point just double the effective stiffness.
      const dot = n0.x * n1.x + n0.y * n1.y + n0.z * n1.z;
      if (dot < 0.94) {
        this._pushStatic(body, point, _probeOut[b1], probe,
          slotBase * CONTACTS_PER_PROBE + 1, arm);
      }
    }
  }

  /** `arm` slides the anchor from the probe centre onto the body's surface. */
  _pushStatic(body, point, hit, probe, slot, arm) {
    const c = this._allocContact();
    if (!c) return;
    c.a = null;                    // the static world is body A: infinite mass
    c.b = body;
    const nrm = hit.normal;
    c.nx = nrm.x; c.ny = nrm.y; c.nz = nrm.z;
    c.rax = 0; c.ray = 0; c.raz = 0;
    c.rbx = point.x - body.position.x - nrm.x * arm;
    c.rby = point.y - body.position.y - nrm.y * arm;
    c.rbz = point.z - body.position.z - nrm.z * arm;
    c.sep = probe - hit.depth;
    c.friction = body.friction;
    c.restitution = body.restitution;
    // Lever arm for rolling resistance: the body's own inscribed radius, which
    // is the distance over which its weight can shift as it tips or rolls.
    c.rollArm = body.rollingFriction * (body.shape === SHAPE_SPHERE ? body.radius : body.minHalf);
    c.surface = hit.surface || 0;
    c.object = hit.object || null;
    c.warmArr = body.warm;
    c.warmOff = slot * 3;
    body.warmMask |= (1 << slot);
    body.touching = true;
  }

  // ------------------------------------------------------------------
  // Body vs body: sweep-and-prune broadphase + analytic narrow phase
  // ------------------------------------------------------------------

  _collectPairContacts(h) {
    const bodies = this._bodies;
    const count = bodies.length;
    if (count < 2) return;

    // Rebuild the sort order if the population changed, otherwise insertion
    // sort the (almost sorted) previous order — near-linear and stable, which
    // matters for determinism.
    const order = this._order;
    if (this._orderCount !== count) {
      for (let i = 0; i < count; i++) order[i] = i;
      this._orderCount = count;
    }
    for (let i = 1; i < count; i++) {
      const vi = order[i];
      const key = bodies[vi].aMinX;
      let j = i - 1;
      while (j >= 0 && bodies[order[j]].aMinX > key) { order[j + 1] = order[j]; j--; }
      order[j + 1] = vi;
    }

    for (let ii = 0; ii < count; ii++) {
      const ai = order[ii];
      const a = bodies[ai];
      if (!a.enabled) continue;
      const aMaxX = a.aMaxX;
      for (let jj = ii + 1; jj < count; jj++) {
        const bi = order[jj];
        const b = bodies[bi];
        if (b.aMinX > aMaxX) break;             // sweep-and-prune early out
        if (!b.enabled) continue;
        if (a.invMass === 0 && b.invMass === 0) continue;
        if (a._asleep && b._asleep) continue;   // a settled pile costs nothing
        if (!((a.group & b.mask) && (b.group & a.mask))) continue;
        if (a.aMinY > b.aMaxY || b.aMinY > a.aMaxY) continue;
        if (a.aMinZ > b.aMaxZ || b.aMinZ > a.aMaxZ) continue;

        // An awake body reaching a sleeper wakes it — but only if they are
        // genuinely overlapping, not merely AABB-adjacent, so a stack does not
        // wake itself up from the speculative margin alone.
        this.stats.pairs++;
        // Keep argument order deterministic and independent of the sort by
        // always passing the lower body id as A.
        if (a.id <= b.id) this._narrowPhase(a, b);
        else this._narrowPhase(b, a);
      }
    }
  }

  _narrowPhase(a, b) {
    const before = this._contactCount;
    if (a.shape === SHAPE_SPHERE && b.shape === SHAPE_SPHERE) {
      this._sphereSphere(a, b);
    } else if (a.shape === SHAPE_BOX && b.shape === SHAPE_SPHERE) {
      this._boxSphere(a, b, false);
    } else if (a.shape === SHAPE_SPHERE && b.shape === SHAPE_BOX) {
      this._boxSphere(b, a, true);
    } else {
      this._boxBox(a, b);
    }
    if (this._contactCount === before) return;

    // Any real (or nearly real) contact links the two bodies into one island
    // and wakes a sleeper against a moving neighbour.
    let deepest = Infinity;
    for (let i = before; i < this._contactCount; i++) {
      const c = this._contacts[i];
      if (c.sep < deepest) deepest = c.sep;
    }
    if (deepest < PROBE_SKIN) {
      // Waking a sleeper needs a *reason*. Waking on mere contact is the
      // classic sleep-thrash bug: one straggler brushing a settled pile wakes
      // its neighbours, their wake() resets their quiet timers, they wake
      // theirs, and a wavefront of pointless integration circulates through the
      // rubble forever — the pile never reaches "all asleep" and never stops
      // costing frame time. A body that is itself below the relaxed rest
      // threshold cannot impart momentum anyone would see, so for that contact
      // the sleeper is simply treated as static, which is what it is.
      if (a._asleep && !b._asleep && b.invMass > 0 && isDisturbing(b)) a.wake();
      if (b._asleep && !a._asleep && a.invMass > 0 && isDisturbing(a)) b.wake();
      this._union(a.index, b.index);
      a.touching = true; b.touching = true;
    }
  }

  _pairKey(a, b) {
    // Per-world cache ids, wrapped into 15 bits each. A wrap collision merely
    // loses warm-start data for one pair for a few frames.
    const ka = a.cid & 0x7fff, kb = b.cid & 0x7fff;
    return ((ka << 16) | (kb << 1) | 1) | 0;
  }

  _pushPair(a, b, nx, ny, nz, px, py, pz, sep, pointIndex, row) {
    const c = this._allocContact();
    if (!c) return null;
    c.a = a; c.b = b;
    c.nx = nx; c.ny = ny; c.nz = nz;
    c.rax = px - a.position.x; c.ray = py - a.position.y; c.raz = pz - a.position.z;
    c.rbx = px - b.position.x; c.rby = py - b.position.y; c.rbz = pz - b.position.z;
    c.sep = sep;
    // Geometric mean for friction, min for restitution: two bouncy things
    // bounce, one dead thing kills it. Reads better than the arithmetic mean.
    c.friction = Math.sqrt(a.friction * b.friction);
    c.restitution = Math.min(a.restitution, b.restitution);
    // The smaller body sets the lever arm: a pebble on a slab rolls like a
    // pebble, not like the slab.
    const ra = a.shape === SHAPE_SPHERE ? a.radius : a.minHalf;
    const rb = b.shape === SHAPE_SPHERE ? b.radius : b.minHalf;
    c.rollArm = Math.sqrt(a.rollingFriction * b.rollingFriction) * (ra < rb ? ra : rb);
    c.surface = b.surface;
    c.object = null;
    c.warmArr = this._cache.vals;
    c.warmOff = row * MANIFOLD_MAX * 3 + pointIndex * 3;
    return c;
  }

  _sphereSphere(a, b) {
    const dx = b.position.x - a.position.x;
    const dy = b.position.y - a.position.y;
    const dz = b.position.z - a.position.z;
    const d2 = dx * dx + dy * dy + dz * dz;
    const rsum = a.radius + b.radius + PROBE_SKIN;
    if (d2 > rsum * rsum) return;
    const d = Math.sqrt(d2);
    let nx, ny, nz;
    if (d > 1e-6) { nx = dx / d; ny = dy / d; nz = dz / d; }
    else { nx = 0; ny = 1; nz = 0; }        // coincident centres: pick up
    const sep = d - (a.radius + b.radius);
    // Contact point midway through the overlap.
    const px = a.position.x + nx * (a.radius + sep * 0.5);
    const py = a.position.y + ny * (a.radius + sep * 0.5);
    const pz = a.position.z + nz * (a.radius + sep * 0.5);
    const row = this._cache.row(this._pairKey(a, b), this._frame);
    this._pushPair(a, b, nx, ny, nz, px, py, pz, sep, 0, row);
  }

  /** Box (A) vs sphere (S). `flip` only affects which body owns the manifold. */
  _boxSphere(box, sph, flip) {
    const r = box.rot, h = box.halfExtents;
    const dx = sph.position.x - box.position.x;
    const dy = sph.position.y - box.position.y;
    const dz = sph.position.z - box.position.z;
    // Sphere centre in the box's local frame.
    let lx = dx * r[0] + dy * r[3] + dz * r[6];
    let ly = dx * r[1] + dy * r[4] + dz * r[7];
    let lz = dx * r[2] + dy * r[5] + dz * r[8];

    const cx = lx < -h.x ? -h.x : (lx > h.x ? h.x : lx);
    const cy = ly < -h.y ? -h.y : (ly > h.y ? h.y : ly);
    const cz = lz < -h.z ? -h.z : (lz > h.z ? h.z : lz);

    let nlx = lx - cx, nly = ly - cy, nlz = lz - cz;
    let d2 = nlx * nlx + nly * nly + nlz * nlz;
    let sep;
    const rad = sph.radius;

    if (d2 > 1e-12) {
      const d = Math.sqrt(d2);
      if (d - rad > PROBE_SKIN) return;
      sep = d - rad;
      nlx /= d; nly /= d; nlz /= d;
    } else {
      // Centre inside the box: escape along the least-penetrating face.
      const ox = h.x - Math.abs(lx), oy = h.y - Math.abs(ly), oz = h.z - Math.abs(lz);
      if (ox <= oy && ox <= oz) { nlx = lx < 0 ? -1 : 1; nly = 0; nlz = 0; sep = -ox - rad; }
      else if (oy <= oz) { nlx = 0; nly = ly < 0 ? -1 : 1; nlz = 0; sep = -oy - rad; }
      else { nlx = 0; nly = 0; nlz = lz < 0 ? -1 : 1; sep = -oz - rad; }
    }

    // Back to world: n = R * nl (columns are the world axes).
    const nx = r[0] * nlx + r[1] * nly + r[2] * nlz;
    const ny = r[3] * nlx + r[4] * nly + r[5] * nlz;
    const nz = r[6] * nlx + r[7] * nly + r[8] * nlz;
    const px = sph.position.x - nx * (rad + sep * 0.5);
    const py = sph.position.y - ny * (rad + sep * 0.5);
    const pz = sph.position.z - nz * (rad + sep * 0.5);

    // n points from the box toward the sphere; keep A/B consistent with that.
    const a = box, b = sph;
    const row = this._cache.row(this._pairKey(a, b), this._frame);
    this._pushPair(a, b, nx, ny, nz, px, py, pz, sep, 0, row);
  }

  // ---- box vs box: 15-axis SAT then face clipping -------------------

  /** Overlap of the two boxes along the given world axis (>=0 means overlap). */
  _axisOverlap(a, b, lx, ly, lz, dx, dy, dz) {
    const ar = a.rot, br = b.rot, ea = a.halfExtents, eb = b.halfExtents;
    const ra = ea.x * Math.abs(lx * ar[0] + ly * ar[3] + lz * ar[6])
             + ea.y * Math.abs(lx * ar[1] + ly * ar[4] + lz * ar[7])
             + ea.z * Math.abs(lx * ar[2] + ly * ar[5] + lz * ar[8]);
    const rb = eb.x * Math.abs(lx * br[0] + ly * br[3] + lz * br[6])
             + eb.y * Math.abs(lx * br[1] + ly * br[4] + lz * br[7])
             + eb.z * Math.abs(lx * br[2] + ly * br[5] + lz * br[8]);
    return ra + rb - Math.abs(lx * dx + ly * dy + lz * dz);
  }

  _boxBox(a, b) {
    const dx = b.position.x - a.position.x;
    const dy = b.position.y - a.position.y;
    const dz = b.position.z - a.position.z;
    const ar = a.rot, br = b.rot;
    const margin = PROBE_SKIN;

    let best = -Infinity, bestCode = -1;
    let bnx = 0, bny = 0, bnz = 0;

    // Face axes of A, then of B. Faces are checked first and win ties: an
    // edge-edge normal on a nearly-face-aligned pair flickers, and flickering
    // normals destroy warm starting.
    for (let k = 0; k < 3; k++) {
      const lx = ar[k], ly = ar[3 + k], lz = ar[6 + k];
      const ov = this._axisOverlap(a, b, lx, ly, lz, dx, dy, dz);
      if (ov < -margin) return;
      if (bestCode < 0 || ov < best) { best = ov; bestCode = k; bnx = lx; bny = ly; bnz = lz; }
    }
    let bestB = -Infinity, bestBCode = -1, bbx = 0, bby = 0, bbz = 0;
    for (let k = 0; k < 3; k++) {
      const lx = br[k], ly = br[3 + k], lz = br[6 + k];
      const ov = this._axisOverlap(a, b, lx, ly, lz, dx, dy, dz);
      if (ov < -margin) return;
      if (bestBCode < 0 || ov < bestB) { bestB = ov; bestBCode = k; bbx = lx; bby = ly; bbz = lz; }
    }
    // Bias toward A's faces so a symmetric pair does not oscillate between two
    // equally good axes. The bias must be *additive* — `best` is negative for a
    // speculative (still separated) pair, and a multiplicative bias silently
    // inverts there, which is exactly how a stack starts levitating.
    if (bestB < best - Math.max(1e-5, Math.abs(best) * 0.01)) {
      best = bestB; bestCode = 3 + bestBCode; bnx = bbx; bny = bby; bnz = bbz;
    }

    let edgeBest = Infinity, edgeI = -1, edgeJ = -1, enx = 0, eny = 0, enz = 0;
    for (let i = 0; i < 3; i++) {
      const aix = ar[i], aiy = ar[3 + i], aiz = ar[6 + i];
      for (let j = 0; j < 3; j++) {
        const bjx = br[j], bjy = br[3 + j], bjz = br[6 + j];
        let lx = aiy * bjz - aiz * bjy;
        let ly = aiz * bjx - aix * bjz;
        let lz = aix * bjy - aiy * bjx;
        const l2 = lx * lx + ly * ly + lz * lz;
        if (l2 < 1e-8) continue;               // near-parallel: face axes cover it
        const inv = 1 / Math.sqrt(l2);
        lx *= inv; ly *= inv; lz *= inv;
        const ov = this._axisOverlap(a, b, lx, ly, lz, dx, dy, dz);
        if (ov < -margin) return;
        if (ov < edgeBest) {
          edgeBest = ov; edgeI = i; edgeJ = j; enx = lx; eny = ly; enz = lz;
        }
      }
    }
    // Only believe an edge axis if it is clearly better than every face axis.
    // For two axis-aligned boxes the cross-product axes reproduce the face
    // axes exactly, so without this bias a resting stack would flip to a
    // one-point edge manifold and immediately start rocking.
    if (edgeI >= 0 && edgeBest < best - Math.max(1e-4, Math.abs(best) * 0.05)) {
      best = edgeBest; bestCode = 6; bnx = enx; bny = eny; bnz = enz;
    }

    // Orient the chosen normal from A toward B.
    if (bnx * dx + bny * dy + bnz * dz < 0) { bnx = -bnx; bny = -bny; bnz = -bnz; }

    if (bestCode === 6) {
      this._edgeContact(a, b, edgeI, edgeJ, bnx, bny, bnz, best);
    } else {
      this._faceContacts(a, b, bestCode, bnx, bny, bnz);
    }
  }

  /**
   * Single contact at the closest points of the two supporting edges.
   * `overlap` is the SAT overlap along the axis: positive = penetrating.
   */
  _edgeContact(a, b, i, j, nx, ny, nz, overlap) {
    const ar = a.rot, br = b.rot, ea = a.halfExtents, eb = b.halfExtents;
    // A's supporting edge: run along axis i, offset to the +n side on the other two.
    let axP = a.position.x, ayP = a.position.y, azP = a.position.z;
    for (let k = 0; k < 3; k++) {
      if (k === i) continue;
      const ux = ar[k], uy = ar[3 + k], uz = ar[6 + k];
      const e = k === 0 ? ea.x : (k === 1 ? ea.y : ea.z);
      const s = (ux * nx + uy * ny + uz * nz) >= 0 ? e : -e;
      axP += ux * s; ayP += uy * s; azP += uz * s;
    }
    const adx = ar[i], ady = ar[3 + i], adz = ar[6 + i];
    const aHalf = i === 0 ? ea.x : (i === 1 ? ea.y : ea.z);

    let bxP = b.position.x, byP = b.position.y, bzP = b.position.z;
    for (let k = 0; k < 3; k++) {
      if (k === j) continue;
      const ux = br[k], uy = br[3 + k], uz = br[6 + k];
      const e = k === 0 ? eb.x : (k === 1 ? eb.y : eb.z);
      const s = (ux * nx + uy * ny + uz * nz) <= 0 ? e : -e;
      bxP += ux * s; byP += uy * s; bzP += uz * s;
    }
    const bdx = br[j], bdy = br[3 + j], bdz = br[6 + j];
    const bHalf = j === 0 ? eb.x : (j === 1 ? eb.y : eb.z);

    // Closest points of two (infinite then clamped) lines.
    const rx = bxP - axP, ry = byP - ayP, rz = bzP - azP;
    const dd = adx * bdx + ady * bdy + adz * bdz;
    const den = 1 - dd * dd;
    let ta = 0, tb = 0;
    const ea1 = rx * adx + ry * ady + rz * adz;
    const eb1 = rx * bdx + ry * bdy + rz * bdz;
    if (Math.abs(den) > 1e-8) {
      ta = (ea1 - dd * eb1) / den;
      tb = (dd * ea1 - eb1) / den;
    }
    ta = ta < -aHalf ? -aHalf : (ta > aHalf ? aHalf : ta);
    tb = tb < -bHalf ? -bHalf : (tb > bHalf ? bHalf : tb);
    const pax = axP + adx * ta, pay = ayP + ady * ta, paz = azP + adz * ta;
    const pbx = bxP + bdx * tb, pby = byP + bdy * tb, pbz = bzP + bdz * tb;

    const px = (pax + pbx) * 0.5, py = (pay + pby) * 0.5, pz = (paz + pbz) * 0.5;
    const row = this._cache.row(this._pairKey(a, b), this._frame);
    this._pushPair(a, b, nx, ny, nz, px, py, pz, -overlap, 0, row);
  }

  /**
   * Face-vs-face manifold: clip the incident face polygon against the
   * reference face rectangle, in the reference face's own 2D frame, carrying
   * the along-normal coordinate so every surviving vertex keeps its true
   * separation.
   */
  _faceContacts(a, b, code, nx, ny, nz) {
    const refIsA = code < 3;
    const ref = refIsA ? a : b;
    const inc = refIsA ? b : a;
    const axis = refIsA ? code : code - 3;
    // Outward normal of the reference face, pointing at the incident box.
    const rnx = refIsA ? nx : -nx;
    const rny = refIsA ? ny : -ny;
    const rnz = refIsA ? nz : -nz;

    const rr = ref.rot, re = ref.halfExtents;
    const reArr0 = re.x, reArr1 = re.y, reArr2 = re.z;
    const rext = axis === 0 ? reArr0 : (axis === 1 ? reArr1 : reArr2);
    // Reference face centre.
    const fcx = ref.position.x + rnx * rext;
    const fcy = ref.position.y + rny * rext;
    const fcz = ref.position.z + rnz * rext;
    // Tangent frame of the reference face.
    const ku = (axis + 1) % 3, kv = (axis + 2) % 3;
    const ux = rr[ku], uy = rr[3 + ku], uz = rr[6 + ku];
    const vx = rr[kv], vy = rr[3 + kv], vz = rr[6 + kv];
    const eu = ku === 0 ? reArr0 : (ku === 1 ? reArr1 : reArr2);
    const ev = kv === 0 ? reArr0 : (kv === 1 ? reArr1 : reArr2);

    // Pick the incident face: the one most anti-parallel to the reference normal.
    const ir = inc.rot, ie = inc.halfExtents;
    let ja = 0, jdot = 0, jbest = -1;
    for (let k = 0; k < 3; k++) {
      const d = ir[k] * rnx + ir[3 + k] * rny + ir[6 + k] * rnz;
      const ad = Math.abs(d);
      if (ad > jbest) { jbest = ad; ja = k; jdot = d; }
    }
    const iExt = _extScratch;
    iExt[0] = ie.x; iExt[1] = ie.y; iExt[2] = ie.z;
    const sgn = jdot < 0 ? 1 : -1;             // face whose outward normal opposes rn
    const iax = ir[ja] * sgn, iay = ir[3 + ja] * sgn, iaz = ir[6 + ja] * sgn;
    const icx = inc.position.x + iax * iExt[ja];
    const icy = inc.position.y + iay * iExt[ja];
    const icz = inc.position.z + iaz * iExt[ja];
    const kp = (ja + 1) % 3, kq = (ja + 2) % 3;
    const pxv = ir[kp] * iExt[kp], pyv = ir[3 + kp] * iExt[kp], pzv = ir[6 + kp] * iExt[kp];
    const qxv = ir[kq] * iExt[kq], qyv = ir[3 + kq] * iExt[kq], qzv = ir[6 + kq] * iExt[kq];

    // Four incident vertices → (u, v, w) in the reference face frame.
    let n = 0;
    for (let s = 0; s < 4; s++) {
      const sp = (s === 0 || s === 3) ? 1 : -1;
      const sq = (s === 0 || s === 1) ? 1 : -1;
      const wx = icx + pxv * sp + qxv * sq - fcx;
      const wy = icy + pyv * sp + qyv * sq - fcy;
      const wz = icz + pzv * sp + qzv * sq - fcz;
      _clipA[n * 3] = wx * ux + wy * uy + wz * uz;
      _clipA[n * 3 + 1] = wx * vx + wy * vy + wz * vz;
      _clipA[n * 3 + 2] = wx * rnx + wy * rny + wz * rnz;
      n++;
    }

    n = clipRect(_clipA, n, _clipB, 0, eu);      // |u| <= eu
    if (n === 0) return;
    n = clipRect(_clipB, n, _clipA, 1, ev);      // |v| <= ev
    if (n === 0) return;

    // Keep the points that are actually near the face, then reduce to 4 with a
    // spread heuristic so the manifold cannot collapse to a line.
    let keep = 0;
    for (let i = 0; i < n; i++) {
      const w = _clipA[i * 3 + 2];
      if (w > PROBE_SKIN) continue;
      if (keep !== i) {
        _clipA[keep * 3] = _clipA[i * 3];
        _clipA[keep * 3 + 1] = _clipA[i * 3 + 1];
        _clipA[keep * 3 + 2] = _clipA[i * 3 + 2];
      }
      keep++;
    }
    if (keep === 0) return;
    const used = reducePoints(_clipA, keep, _pickIdx);

    const row = this._cache.row(this._pairKey(a, b), this._frame);
    for (let i = 0; i < used; i++) {
      const k = _pickIdx[i];
      const cu = _clipA[k * 3], cv = _clipA[k * 3 + 1], cw = _clipA[k * 3 + 2];
      const px = fcx + ux * cu + vx * cv + rnx * cw;
      const py = fcy + uy * cu + vy * cv + rny * cw;
      const pz = fcz + uz * cu + vz * cv + rnz * cw;
      this._pushPair(a, b, nx, ny, nz, px, py, pz, cw, i, row);
    }
  }

  // ------------------------------------------------------------------
  // Solver
  // ------------------------------------------------------------------

  _allocContact() {
    if (this._contactCount >= this._contacts.length) {
      if (this._contacts.length > 12000) return null;    // hard ceiling
      const add = this._contacts.length;
      for (let i = 0; i < add; i++) this._contacts.push(makeContact());
    }
    return this._contacts[this._contactCount++];
  }

  _prepare(h) {
    const invH = 1 / h;
    const list = this._contacts;
    let maxPen = 0;
    for (let i = 0; i < this._contactCount; i++) {
      const c = list[i];
      const a = c.a, b = c.b;
      tangentBasis(c);

      const ima = a ? a.invMass : 0;
      const imb = b ? b.invMass : 0;

      c.nMass = 1 / effectiveMass(a, b, ima, imb, c, c.nx, c.ny, c.nz);
      c.t1Mass = 1 / effectiveMass(a, b, ima, imb, c, c.t1x, c.t1y, c.t1z);
      c.t2Mass = 1 / effectiveMass(a, b, ima, imb, c, c.t2x, c.t2y, c.t2z);

      // Angular friction is not warm started: it is a resistance term, not a
      // load-bearing one, and a stale angular impulse replayed into a body that
      // has since been kicked reads as a phantom nudge.
      c.rImpN = 0; c.rImpT1 = 0; c.rImpT2 = 0;
      // A contact that is still separated must not transmit rolling resistance.
      // Speculative contacts exist so a body can be *stopped* at a surface it
      // has not reached yet; letting them also brake its spin across the gap
      // makes a settled stack creep, because every crate is surrounded by
      // near-miss corner probes that were never meant to be load paths.
      if (c.sep > ROLLING_CONTACT_GAP) c.rollArm = 0;
      if (c.rollArm > 0) {
        c.rMassN = angularEffectiveMass(a, b, c.nx, c.ny, c.nz);
        c.rMassT1 = angularEffectiveMass(a, b, c.t1x, c.t1y, c.t1z);
        c.rMassT2 = angularEffectiveMass(a, b, c.t2x, c.t2y, c.t2z);
      } else {
        c.rMassN = 0; c.rMassT1 = 0; c.rMassT2 = 0;
      }

      // Relative normal velocity now, for restitution.
      const vn = relativeNormalVelocity(c);

      const pen = -c.sep;
      if (pen > maxPen) maxPen = pen;
      if (a) a.maxPenetration = Math.max(a.maxPenetration, pen);
      if (b) b.maxPenetration = Math.max(b.maxPenetration, pen);

      c.bias = pen > SLOP
        ? Math.min(BAUMGARTE * (pen - SLOP) * invH, MAX_BIAS_VELOCITY)
        : 0;
      // Speculative allowance: a separated contact may approach only fast
      // enough to just touch by the end of the sub-step.
      c.allow = c.sep > 0 ? c.sep * invH : 0;
      c.restTarget = (c.sep < RESTITUTION_GAP && vn < -BOUNCE_THRESHOLD)
        ? -c.restitution * vn : 0;

      // Read warm-start impulses.
      const w = c.warmArr;
      if (w) {
        c.nImp = w[c.warmOff];
        c.t1Imp = w[c.warmOff + 1];
        c.t2Imp = w[c.warmOff + 2];
      } else {
        c.nImp = 0; c.t1Imp = 0; c.t2Imp = 0;
      }
    }
    if (maxPen > this.stats.maxPenetration) this.stats.maxPenetration = maxPen;
  }

  _warmStart() {
    const list = this._contacts;
    for (let i = 0; i < this._contactCount; i++) {
      const c = list[i];
      const px = c.nx * c.nImp + c.t1x * c.t1Imp + c.t2x * c.t2Imp;
      const py = c.ny * c.nImp + c.t1y * c.t1Imp + c.t2y * c.t2Imp;
      const pz = c.nz * c.nImp + c.t1z * c.t1Imp + c.t2z * c.t2Imp;
      applyPair(c, px, py, pz);
    }
  }

  _solveVelocities(withRolling) {
    const list = this._contacts;
    for (let i = 0; i < this._contactCount; i++) {
      const c = list[i];

      // --- normal ---
      let vn = relativeNormalVelocity(c);
      const target = c.bias + c.restTarget - c.allow;
      let lambda = -c.nMass * (vn - target);
      let newImp = c.nImp + lambda;
      if (newImp < 0) newImp = 0;
      lambda = newImp - c.nImp;
      c.nImp = newImp;
      if (lambda !== 0) applyPair(c, c.nx * lambda, c.ny * lambda, c.nz * lambda);

      // --- friction: an independent clamp per tangent, i.e. a friction pyramid
      // inscribed in (well, circumscribing) the Coulomb cone. Cheap, stable,
      // and the slight anisotropy is invisible on tumbling debris. ---
      const maxF = c.friction * c.nImp;
      if (maxF > 0) {
        let vt = relativeVelocityAlong(c, c.t1x, c.t1y, c.t1z);
        let l = -c.t1Mass * vt;
        let ni = c.t1Imp + l;
        if (ni > maxF) ni = maxF; else if (ni < -maxF) ni = -maxF;
        l = ni - c.t1Imp; c.t1Imp = ni;
        if (l !== 0) applyPair(c, c.t1x * l, c.t1y * l, c.t1z * l);

        vt = relativeVelocityAlong(c, c.t2x, c.t2y, c.t2z);
        l = -c.t2Mass * vt;
        ni = c.t2Imp + l;
        if (ni > maxF) ni = maxF; else if (ni < -maxF) ni = -maxF;
        l = ni - c.t2Imp; c.t2Imp = ni;
        if (l !== 0) applyPair(c, c.t2x * l, c.t2y * l, c.t2z * l);
      } else {
        c.t1Imp = 0; c.t2Imp = 0;
      }

      // --- rolling + spinning friction ---
      // Same Coulomb structure as above but on angular velocity, with the
      // clamp scaled by a lever arm so the units work out as a torque impulse.
      // Twist about the normal is "spinning" friction (a coin dying down on a
      // table), the two tangents are "rolling" friction (a pebble coming to a
      // stop instead of trickling downhill forever).
      const maxR = withRolling ? c.rollArm * c.nImp : 0;
      if (maxR > 0) {
        if (c.rMassN > 0) {
          let l = -relativeAngularAlong(c, c.nx, c.ny, c.nz) / c.rMassN;
          let ni = c.rImpN + l;
          if (ni > maxR) ni = maxR; else if (ni < -maxR) ni = -maxR;
          l = ni - c.rImpN; c.rImpN = ni;
          if (l !== 0) applyAngularPair(c, c.nx * l, c.ny * l, c.nz * l);
        }
        if (c.rMassT1 > 0) {
          let l = -relativeAngularAlong(c, c.t1x, c.t1y, c.t1z) / c.rMassT1;
          let ni = c.rImpT1 + l;
          if (ni > maxR) ni = maxR; else if (ni < -maxR) ni = -maxR;
          l = ni - c.rImpT1; c.rImpT1 = ni;
          if (l !== 0) applyAngularPair(c, c.t1x * l, c.t1y * l, c.t1z * l);
        }
        if (c.rMassT2 > 0) {
          let l = -relativeAngularAlong(c, c.t2x, c.t2y, c.t2z) / c.rMassT2;
          let ni = c.rImpT2 + l;
          if (ni > maxR) ni = maxR; else if (ni < -maxR) ni = -maxR;
          l = ni - c.rImpT2; c.rImpT2 = ni;
          if (l !== 0) applyAngularPair(c, c.t2x * l, c.t2y * l, c.t2z * l);
        }
      }
    }
  }

  _storeImpulses() {
    const list = this._contacts;
    for (let i = 0; i < this._contactCount; i++) {
      const c = list[i];
      const w = c.warmArr;
      if (!w) continue;
      w[c.warmOff] = c.nImp;
      w[c.warmOff + 1] = c.t1Imp;
      w[c.warmOff + 2] = c.t2Imp;
    }
    // Static warm slots that produced no contact this sub-step must decay to
    // zero, or a body that slides off an edge replays a stale support impulse.
    const bodies = this._bodies;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      if (b._asleep || b.invMass === 0 || !b.enabled) continue;
      const mask = b.warmMask;
      if (mask === 0) { b.warm.fill(0); continue; }
      const w = b.warm;
      for (let s = 0; s < STATIC_SLOTS; s++) {
        if (mask & (1 << s)) continue;
        const o = s * 3;
        w[o] = 0; w[o + 1] = 0; w[o + 2] = 0;
      }
    }
  }

  // ------------------------------------------------------------------
  // CCD safety net
  // ------------------------------------------------------------------

  /**
   * Conservative advancement: if the centre swept through geometry this
   * sub-step, put the body back at the surface and kill the normal component
   * of its velocity. Speculative contacts already handle almost everything;
   * this exists so "almost" becomes "always" for the fast small stuff.
   */
  _ccdClamp(body, px, py, pz) {
    const wq = this._world;
    if (!wq || !wq.raycast) return;
    let dx = body.position.x - px, dy = body.position.y - py, dz = body.position.z - pz;
    const len = Math.sqrt(dx * dx + dy * dy + dz * dz);
    const inner = body.shape === SHAPE_SPHERE ? body.radius : body.minHalf;
    // Only meaningful when the step is long compared to the body; at rest this
    // is skipped entirely, so a settled body is never frozen by its own floor.
    if (len < inner * 1.25 || len < 1e-4) return;
    const inv = 1 / len;
    dx *= inv; dy *= inv; dz *= inv;
    _rayO.set(px, py, pz);
    _rayD.set(dx, dy, dz);
    const hit = _hitScratch;
    hit.hit = false;
    if (!wq.raycast(_rayO, _rayD, len + inner, hit)) return;
    const stop = hit.distance - inner - PROBE_SKIN * 0.5;
    if (stop >= len) return;
    const t = stop > 0 ? stop : 0;
    body.position.set(px + dx * t, py + dy * t, pz + dz * t);
    const nx = hit.normal.x, ny = hit.normal.y, nz = hit.normal.z;
    const v = body.velocity;
    const vn = v.x * nx + v.y * ny + v.z * nz;
    if (vn < 0) {
      // Remove the approach velocity and keep a fraction of the slide so a
      // shard skitters along the plank instead of dying on it.
      v.x -= vn * nx; v.y -= vn * ny; v.z -= vn * nz;
      v.multiplyScalar(0.72);
    }
  }

  // ------------------------------------------------------------------
  // Islands + sleeping
  // ------------------------------------------------------------------

  _find(i) {
    const p = this._parent;
    let r = i;
    while (p[r] !== r) r = p[r];
    // Path compression, iterative (no recursion in the hot path).
    while (p[i] !== r) { const nx = p[i]; p[i] = r; i = nx; }
    return r;
  }

  _union(i, j) {
    if (i < 0 || j < 0) return;
    const a = this._find(i), b = this._find(j);
    if (a === b) return;
    // Union by index so the forest shape is a pure function of the input.
    if (a < b) this._parent[b] = a; else this._parent[a] = b;
  }

  _updateSleep(h) {
    const bodies = this._bodies;
    const count = bodies.length;
    const timers = this._islandTimer;
    const relaxed = this._islandRelaxed;

    // Per-body quiet timers: one strict, one merely "not going anywhere".
    for (let i = 0; i < count; i++) {
      const b = bodies[i];
      if (!b.enabled || b.invMass === 0 || b._asleep) continue;
      const v = b.velocity, w = b.angularVelocity;
      const lin2 = v.x * v.x + v.y * v.y + v.z * v.z;
      const ang2 = w.x * w.x + w.y * w.y + w.z * w.z;
      if (!b.allowSleep) {
        b.sleepTimer = 0;
        b.restTimer = 0;
        continue;
      }
      if (lin2 > SLEEP_LINEAR * SLEEP_LINEAR || ang2 > SLEEP_ANGULAR * SLEEP_ANGULAR) {
        b.sleepTimer = 0;
      } else {
        b.sleepTimer += h;
      }
      if (lin2 > SLEEP_RELAXED_LINEAR * SLEEP_RELAXED_LINEAR
          || ang2 > SLEEP_RELAXED_ANGULAR * SLEEP_RELAXED_ANGULAR) {
        b.restTimer = 0;
      } else {
        b.restTimer += h;
      }
    }

    // Island minimum: the whole group sleeps together or not at all.
    for (let i = 0; i < count; i++) {
      const b = bodies[i];
      if (!b.enabled || b.invMass === 0 || b._asleep) continue;
      const root = this._find(i);
      if (b.sleepTimer < timers[root]) timers[root] = b.sleepTimer;
      if (b.restTimer < relaxed[root]) relaxed[root] = b.restTimer;
    }
    for (let i = 0; i < count; i++) {
      const b = bodies[i];
      if (!b.enabled || b.invMass === 0 || b._asleep) continue;
      const root = this._find(i);
      if (timers[root] >= SLEEP_TIME || relaxed[root] >= SLEEP_RELAXED_TIME) b.sleep();
    }
  }

  // ------------------------------------------------------------------
  // Queries
  // ------------------------------------------------------------------

  /**
   * Nearest hit against the static world *and* the dynamic bodies.
   * `mask` filters bodies by their `group`.
   */
  raycast(origin, dir, maxDist, out, mask = 0xffffffff) {
    if (!out) out = _hitScratch2;
    if (!out.point) out.point = new THREE.Vector3();
    if (!out.normal) out.normal = new THREE.Vector3();
    out.hit = false;
    out.distance = maxDist;
    out.object = null;
    out.surface = 0;

    let found = false;
    const wq = this._world;
    if (wq && wq.raycast) {
      const h = _hitScratch;
      h.hit = false;
      if (wq.raycast(origin, dir, maxDist, h) && h.distance <= out.distance) {
        out.hit = true;
        out.distance = h.distance;
        out.point.copy(h.point);
        out.normal.copy(h.normal);
        out.surface = h.surface || 0;
        out.object = h.object || null;
        found = true;
      }
    }

    const bodies = this._bodies;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      if (!b.enabled || !(b.group & mask)) continue;
      const t = b.shape === SHAPE_SPHERE
        ? raySphere(origin, dir, b.position, b.radius)
        : rayBox(origin, dir, b, _hitScratch);
      if (t < 0 || t > out.distance) continue;
      out.hit = true;
      out.distance = t;
      out.point.set(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t);
      if (b.shape === SHAPE_SPHERE) {
        out.normal.set(
          (out.point.x - b.position.x) / b.radius,
          (out.point.y - b.position.y) / b.radius,
          (out.point.z - b.position.z) / b.radius,
        ).normalize();
      } else {
        out.normal.copy(_hitScratch.normal);
      }
      out.surface = b.surface;
      out.object = b;
      found = true;
    }
    return found;
  }

  /**
   * Sweep a sphere with conservative advancement against the static world.
   * Used by the vehicle for its wheel "did I clip a kerb" test and by the FX
   * layer to place decals without tunnelling through thin geometry.
   */
  sphereCast(origin, dir, radius, maxDist, out) {
    if (!out) out = _hitScratch2;
    if (!out.point) out.point = new THREE.Vector3();
    if (!out.normal) out.normal = new THREE.Vector3();
    out.hit = false;
    out.distance = maxDist;
    const wq = this._world;
    if (!wq || !wq.sphereContacts) return false;

    // Walk forward in bounded strides; when a stride lands in penetration,
    // bisect back to the surface. 18 iterations resolves to < 1 mm over 100 m.
    let t = 0;
    let stride = Math.max(radius * 0.75, 0.05);
    let lastFree = 0;
    let hitT = -1;
    for (let i = 0; i < 64 && t <= maxDist; i++) {
      _sq.set(origin.x + dir.x * t, origin.y + dir.y * t, origin.z + dir.z * t);
      const n = wq.sphereContacts(_sq, radius, _probeOut);
      if (n > 0) { hitT = t; break; }
      lastFree = t;
      t += stride;
    }
    if (hitT < 0) return false;

    let lo = lastFree, hi = hitT;
    for (let i = 0; i < 18; i++) {
      const mid = (lo + hi) * 0.5;
      _sq.set(origin.x + dir.x * mid, origin.y + dir.y * mid, origin.z + dir.z * mid);
      if (wq.sphereContacts(_sq, radius, _probeOut) > 0) hi = mid; else lo = mid;
    }
    _sq.set(origin.x + dir.x * hi, origin.y + dir.y * hi, origin.z + dir.z * hi);
    const n = wq.sphereContacts(_sq, radius, _probeOut);
    if (n <= 0) return false;
    let bestI = 0, bestD = -Infinity;
    for (let i = 0; i < n && i < _probeOut.length; i++) {
      if (_probeOut[i].depth > bestD) { bestD = _probeOut[i].depth; bestI = i; }
    }
    const c = _probeOut[bestI];
    out.hit = true;
    out.distance = hi;
    out.normal.copy(c.normal);
    out.point.set(
      _sq.x - c.normal.x * (radius - c.depth),
      _sq.y - c.normal.y * (radius - c.depth),
      _sq.z - c.normal.z * (radius - c.depth),
    );
    out.surface = c.surface || 0;
    out.object = c.object || null;
    return true;
  }

  /**
   * Wake everything within `radius` of a point and optionally kick it. This is
   * how an explosion, a powerplay collapse or a car ploughing into a settled
   * debris pile brings it back to life.
   */
  wakeNear(point, radius, impulse = 0) {
    const r2 = radius * radius;
    let n = 0;
    const bodies = this._bodies;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      if (!b.enabled || b.invMass === 0) continue;
      const dx = b.position.x - point.x;
      const dy = b.position.y - point.y;
      const dz = b.position.z - point.z;
      const d2 = dx * dx + dy * dy + dz * dz;
      if (d2 > r2) continue;
      b.wake();
      n++;
      if (impulse > 0) {
        const d = Math.sqrt(d2) || 1e-4;
        // Linear falloff, biased upward so debris lifts instead of skidding.
        const k = impulse * (1 - Math.sqrt(d2) / radius);
        _sq.set((dx / d) * k, (dy / d) * k + k * 0.55, (dz / d) * k);
        b.applyImpulse(_sq, point);
      }
    }
    return n;
  }

  /** Total energy of the awake set (J). The test page uses it as a stability proof. */
  totalEnergy(referenceY = 0) {
    let e = 0;
    const g = -this.gravity.y;
    const bodies = this._bodies;
    for (let i = 0; i < bodies.length; i++) {
      const b = bodies[i];
      if (!b.enabled || b.invMass === 0) continue;
      e += b.kineticEnergy() + b.mass * g * (b.position.y - referenceY);
    }
    return e;
  }

  dispose() {
    this._bodies.length = 0;
    this._contacts.length = 0;
    this._contactCount = 0;
    this._cache.clear();
    this._world = null;
  }
}

// --------------------------------------------------------------------------
// Solver inner helpers. Free functions taking numbers so the JIT keeps them
// monomorphic and inlineable; none of them allocate.
// --------------------------------------------------------------------------

/** k = 1/m_eff along the axis (lx,ly,lz) at this contact. */
function effectiveMass(a, b, ima, imb, c, lx, ly, lz) {
  let k = ima + imb;
  if (a && ima > 0) {
    const rx = c.rax, ry = c.ray, rz = c.raz;
    const cx = ry * lz - rz * ly;
    const cy = rz * lx - rx * lz;
    const cz = rx * ly - ry * lx;
    const m = a.invI;
    const ix = m[0] * cx + m[1] * cy + m[2] * cz;
    const iy = m[3] * cx + m[4] * cy + m[5] * cz;
    const iz = m[6] * cx + m[7] * cy + m[8] * cz;
    k += cx * ix + cy * iy + cz * iz;
  }
  if (b && imb > 0) {
    const rx = c.rbx, ry = c.rby, rz = c.rbz;
    const cx = ry * lz - rz * ly;
    const cy = rz * lx - rx * lz;
    const cz = rx * ly - ry * lx;
    const m = b.invI;
    const ix = m[0] * cx + m[1] * cy + m[2] * cz;
    const iy = m[3] * cx + m[4] * cy + m[5] * cz;
    const iz = m[6] * cx + m[7] * cy + m[8] * cz;
    k += cx * ix + cy * iy + cz * iz;
  }
  return k > 1e-12 ? k : 1e-12;
}

/**
 * Is this body moving enough that hitting a sleeper should wake it? Deliberately
 * the *relaxed* rest threshold, not the strict one: the strict threshold is
 * about "has settled", this is about "can do anything to you".
 */
function isDisturbing(b) {
  const v = b.velocity, w = b.angularVelocity;
  return v.x * v.x + v.y * v.y + v.z * v.z > SLEEP_RELAXED_LINEAR * SLEEP_RELAXED_LINEAR
    || w.x * w.x + w.y * w.y + w.z * w.z > SLEEP_RELAXED_ANGULAR * SLEEP_RELAXED_ANGULAR;
}

/**
 * k = L·(Ia^-1 + Ib^-1)·L for a pure-torque constraint about the world axis L.
 * Returns 0 when neither body can rotate, which the caller reads as "skip".
 */
function angularEffectiveMass(a, b, lx, ly, lz) {
  let k = 0;
  if (a && a.invMass > 0) {
    const m = a.invI;
    k += lx * (m[0] * lx + m[1] * ly + m[2] * lz)
       + ly * (m[3] * lx + m[4] * ly + m[5] * lz)
       + lz * (m[6] * lx + m[7] * ly + m[8] * lz);
  }
  if (b && b.invMass > 0) {
    const m = b.invI;
    k += lx * (m[0] * lx + m[1] * ly + m[2] * lz)
       + ly * (m[3] * lx + m[4] * ly + m[5] * lz)
       + lz * (m[6] * lx + m[7] * ly + m[8] * lz);
  }
  return k > 1e-12 ? k : 0;
}

/** Relative angular velocity (b - a) projected on L. */
function relativeAngularAlong(c, lx, ly, lz) {
  let wx = 0, wy = 0, wz = 0;
  const b = c.b;
  if (b) { const w = b.angularVelocity; wx = w.x; wy = w.y; wz = w.z; }
  const a = c.a;
  if (a) { const w = a.angularVelocity; wx -= w.x; wy -= w.y; wz -= w.z; }
  return wx * lx + wy * ly + wz * lz;
}

/** Apply a pure angular impulse +L to B and -L to A. No linear component. */
function applyAngularPair(c, lx, ly, lz) {
  const b = c.b;
  if (b && b.invMass > 0) {
    const m = b.invI, w = b.angularVelocity;
    w.x += m[0] * lx + m[1] * ly + m[2] * lz;
    w.y += m[3] * lx + m[4] * ly + m[5] * lz;
    w.z += m[6] * lx + m[7] * ly + m[8] * lz;
  }
  const a = c.a;
  if (a && a.invMass > 0) {
    const m = a.invI, w = a.angularVelocity;
    w.x -= m[0] * lx + m[1] * ly + m[2] * lz;
    w.y -= m[3] * lx + m[4] * ly + m[5] * lz;
    w.z -= m[6] * lx + m[7] * ly + m[8] * lz;
  }
}

function relativeVelocityAlong(c, lx, ly, lz) {
  let vx = 0, vy = 0, vz = 0;
  const b = c.b;
  if (b) {
    const w = b.angularVelocity, v = b.velocity;
    vx = v.x + (w.y * c.rbz - w.z * c.rby);
    vy = v.y + (w.z * c.rbx - w.x * c.rbz);
    vz = v.z + (w.x * c.rby - w.y * c.rbx);
  }
  const a = c.a;
  if (a) {
    const w = a.angularVelocity, v = a.velocity;
    vx -= v.x + (w.y * c.raz - w.z * c.ray);
    vy -= v.y + (w.z * c.rax - w.x * c.raz);
    vz -= v.z + (w.x * c.ray - w.y * c.rax);
  }
  return vx * lx + vy * ly + vz * lz;
}

function relativeNormalVelocity(c) {
  return relativeVelocityAlong(c, c.nx, c.ny, c.nz);
}

/** Apply +P to B and -P to A, with the matching angular parts. */
function applyPair(c, px, py, pz) {
  const b = c.b;
  if (b && b.invMass > 0) {
    b.velocity.x += px * b.invMass;
    b.velocity.y += py * b.invMass;
    b.velocity.z += pz * b.invMass;
    const tx = c.rby * pz - c.rbz * py;
    const ty = c.rbz * px - c.rbx * pz;
    const tz = c.rbx * py - c.rby * px;
    const m = b.invI, w = b.angularVelocity;
    w.x += m[0] * tx + m[1] * ty + m[2] * tz;
    w.y += m[3] * tx + m[4] * ty + m[5] * tz;
    w.z += m[6] * tx + m[7] * ty + m[8] * tz;
  }
  const a = c.a;
  if (a && a.invMass > 0) {
    a.velocity.x -= px * a.invMass;
    a.velocity.y -= py * a.invMass;
    a.velocity.z -= pz * a.invMass;
    const tx = c.ray * pz - c.raz * py;
    const ty = c.raz * px - c.rax * pz;
    const tz = c.rax * py - c.ray * px;
    const m = a.invI, w = a.angularVelocity;
    w.x -= m[0] * tx + m[1] * ty + m[2] * tz;
    w.y -= m[3] * tx + m[4] * ty + m[5] * tz;
    w.z -= m[6] * tx + m[7] * ty + m[8] * tz;
  }
}

/**
 * Sutherland-Hodgman clip of a (u,v,w) polygon against |axis| <= limit.
 * `axis` is 0 for u, 1 for v. Interpolates w so separations survive clipping.
 */
function clipRect(src, n, dst, axis, limit) {
  let out = 0;
  // Two half-planes per axis: +limit then -limit. We do them in one pass each
  // into alternating buffers via an internal temporary at the tail of `dst`.
  out = clipHalf(src, n, dst, axis, limit, 1);
  if (out === 0) return 0;
  // Clip the negative side in place using src as scratch.
  const m = clipHalf(dst, out, src, axis, -limit, -1);
  if (m === 0) return 0;
  for (let i = 0; i < m * 3; i++) dst[i] = src[i];
  return m;
}

/** Keep vertices with sign*(coord) <= sign*limit, i.e. inside the half-plane. */
function clipHalf(src, n, dst, axis, limit, sign) {
  let out = 0;
  for (let i = 0; i < n; i++) {
    const j = (i + 1) % n;
    const ai = i * 3, bi = j * 3;
    const av = src[ai + axis], bv = src[bi + axis];
    const da = sign * (av - limit);
    const db = sign * (bv - limit);
    const aIn = da <= 0, bIn = db <= 0;
    if (aIn) {
      dst[out * 3] = src[ai]; dst[out * 3 + 1] = src[ai + 1]; dst[out * 3 + 2] = src[ai + 2];
      out++;
    }
    if (aIn !== bIn && out < 8) {
      const t = da / (da - db);
      dst[out * 3] = src[ai] + (src[bi] - src[ai]) * t;
      dst[out * 3 + 1] = src[ai + 1] + (src[bi + 1] - src[ai + 1]) * t;
      dst[out * 3 + 2] = src[ai + 2] + (src[bi + 2] - src[ai + 2]) * t;
      out++;
    }
    if (out >= 8) break;
  }
  return out;
}

/**
 * Reduce a clipped polygon to at most 4 well-spread contact points: the
 * deepest one plus the extremes along the two diagonals. Keeping the deepest
 * point matters for penetration recovery; keeping the extremes is what stops a
 * resting box from pivoting on a collapsed manifold.
 */
function reducePoints(pts, n, idxOut) {
  if (n <= MANIFOLD_MAX) {
    for (let i = 0; i < n; i++) idxOut[i] = i;
    return n;
  }
  let deepest = 0, dw = Infinity;
  let maxPP = -Infinity, maxPPi = 0;
  let maxMM = -Infinity, maxMMi = 0;
  let maxPM = -Infinity, maxPMi = 0;
  let maxMP = -Infinity, maxMPi = 0;
  for (let i = 0; i < n; i++) {
    const u = pts[i * 3], v = pts[i * 3 + 1], w = pts[i * 3 + 2];
    if (w < dw) { dw = w; deepest = i; }
    if (u + v > maxPP) { maxPP = u + v; maxPPi = i; }
    if (-u - v > maxMM) { maxMM = -u - v; maxMMi = i; }
    if (u - v > maxPM) { maxPM = u - v; maxPMi = i; }
    if (v - u > maxMP) { maxMP = v - u; maxMPi = i; }
  }
  let count = 0;
  idxOut[count++] = deepest;
  // Inlined "append if new" — a closure here would allocate every manifold.
  for (let pass = 0; pass < 4 && count < MANIFOLD_MAX; pass++) {
    const cand = pass === 0 ? maxPPi : pass === 1 ? maxMMi : pass === 2 ? maxPMi : maxMPi;
    let dup = false;
    for (let k = 0; k < count; k++) if (idxOut[k] === cand) { dup = true; break; }
    if (!dup) idxOut[count++] = cand;
  }
  return count;
}

/** Ray vs sphere; returns the near hit distance or -1. */
function raySphere(origin, dir, center, radius) {
  const ox = origin.x - center.x, oy = origin.y - center.y, oz = origin.z - center.z;
  const b = ox * dir.x + oy * dir.y + oz * dir.z;
  const c = ox * ox + oy * oy + oz * oz - radius * radius;
  const disc = b * b - c;
  if (disc < 0) return -1;
  const s = Math.sqrt(disc);
  const t0 = -b - s;
  if (t0 >= 0) return t0;
  const t1 = -b + s;
  return t1 >= 0 ? t1 : -1;
}

/** Ray vs oriented box (slab test in the body's local frame). */
function rayBox(origin, dir, body, out) {
  const r = body.rot, h = body.halfExtents, p = body.position;
  const dx = origin.x - p.x, dy = origin.y - p.y, dz = origin.z - p.z;
  const ox = dx * r[0] + dy * r[3] + dz * r[6];
  const oy = dx * r[1] + dy * r[4] + dz * r[7];
  const oz = dx * r[2] + dy * r[5] + dz * r[8];
  const rx = dir.x * r[0] + dir.y * r[3] + dir.z * r[6];
  const ry = dir.x * r[1] + dir.y * r[4] + dir.z * r[7];
  const rz = dir.x * r[2] + dir.y * r[5] + dir.z * r[8];

  let tmin = -Infinity, tmax = Infinity, axis = 0, sign = 1;
  // X
  for (let k = 0; k < 3; k++) {
    const o = k === 0 ? ox : (k === 1 ? oy : oz);
    const d = k === 0 ? rx : (k === 1 ? ry : rz);
    const e = k === 0 ? h.x : (k === 1 ? h.y : h.z);
    if (Math.abs(d) < 1e-9) {
      if (o < -e || o > e) return -1;
      continue;
    }
    const inv = 1 / d;
    let t1 = (-e - o) * inv, t2 = (e - o) * inv;
    let s = -1;
    if (t1 > t2) { const t = t1; t1 = t2; t2 = t; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = k; sign = s; }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }
  const t = tmin >= 0 ? tmin : tmax;
  if (t < 0) return -1;
  if (out) {
    // Local face normal back to world (columns of R are the world axes).
    const nlx = axis === 0 ? sign : 0;
    const nly = axis === 1 ? sign : 0;
    const nlz = axis === 2 ? sign : 0;
    out.normal.set(
      r[0] * nlx + r[1] * nly + r[2] * nlz,
      r[3] * nlx + r[4] * nly + r[5] * nlz,
      r[6] * nlx + r[7] * nly + r[8] * nlz,
    );
  }
  return t;
}

/** Exposed so callers can talk about shapes without magic numbers. */
export const SHAPE = { BOX: SHAPE_BOX, SPHERE: SHAPE_SPHERE };

/** Exposed for tests and for the debug overlay's legend. */
export const PHYSICS_TUNING = {
  FIXED_H, MAX_SUBSTEPS, VELOCITY_ITERATIONS, SLOP, BAUMGARTE,
  BOUNCE_THRESHOLD, SLEEP_LINEAR, SLEEP_ANGULAR, SLEEP_TIME, PROBE_SKIN,
  SLEEP_RELAXED_LINEAR, SLEEP_RELAXED_ANGULAR, SLEEP_RELAXED_TIME,
  MAX_LINEAR_SPEED, MAX_ANGULAR_SPEED, MANIFOLD_MAX,
};
