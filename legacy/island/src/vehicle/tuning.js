/**
 * CAR TUNING — the numbers that make each car a character.
 *
 * `CARS` holds hand-authored *specs* in human units (kg, metres, Nm, rpm,
 * m/s). `tuningFor(id)` resolves a spec into the derived, cache-friendly form
 * `Vehicle` actually consumes: spring rates from natural frequencies, a final
 * drive that makes the redline land exactly on the quoted top speed, and a drag
 * coefficient that makes that top speed an honest terminal velocity rather than
 * a number in a brochure.
 *
 * Design notes that matter for FEEL:
 *  - Springs are authored as a natural frequency (Hz) and a damping ratio, not
 *    as N/m. That is the only way a 700 kg kei car and a 2200 kg truck can be
 *    given the same *character* of ride while having wildly different rates.
 *  - `plateau` is the fraction of peak lateral force a tyre still makes far
 *    past its slip peak. It is THE drift knob: 0.62 = snappy and punishing,
 *    0.78 = lazy, hold-it-all-day slides.
 *  - `gears` are ratios only. The final drive is computed, so re-quoting a top
 *    speed never desynchronises the gearbox from the aero.
 */

import { clamp, clamp01, lerp } from '../core/rng.js';

/**
 * Arcade gravity. Heavier than Earth so jumps land instead of floating.
 * Play-tested at -20 and reported as "very floaty" — the car needs to feel
 * planted on crests and to come DOWN off a jump with intent.
 */
export const GRAVITY = -25.0;

/** Named engine shapes: [rpmFraction, torqueFraction] control points. */
export const TORQUE_CURVES = {
  na: [[0.00, 0.44], [0.12, 0.58], [0.26, 0.74], [0.45, 0.93], [0.62, 1.00],
       [0.80, 0.95], [0.92, 0.88], [1.00, 0.78]],
  highRev: [[0.00, 0.38], [0.15, 0.50], [0.30, 0.64], [0.50, 0.83], [0.72, 1.00],
            [0.88, 0.99], [1.00, 0.92]],
  turbo: [[0.00, 0.24], [0.10, 0.34], [0.22, 0.66], [0.34, 0.96], [0.55, 1.00],
          [0.78, 0.93], [1.00, 0.74]],
  bigBlock: [[0.00, 0.62], [0.10, 0.76], [0.24, 0.94], [0.40, 1.00], [0.62, 0.95],
             [0.82, 0.84], [1.00, 0.68]],
  diesel: [[0.00, 0.66], [0.10, 0.86], [0.24, 1.00], [0.44, 0.98], [0.68, 0.84],
           [1.00, 0.56]],
  electric: [[0.00, 1.00], [0.30, 1.00], [0.52, 0.92], [0.72, 0.78], [0.88, 0.66],
             [1.00, 0.56]],
};

/**
 * Every field a car may set, with the value used when it does not. Anything
 * absent from a spec falls through to here, so adding a knob never breaks an
 * older entry.
 */
const DEFAULTS = {
  name: 'Unnamed',
  class: 'street',
  description: '',
  mass: 1250,
  /** length (z), width (x), height (y) of the visible body, metres. */
  dims: { length: 4.36, width: 1.92, height: 1.28 },
  wheelbase: 2.62,
  track: 1.62,
  /** Centre of gravity height above the ground at rest. */
  cgHeight: 0.54,
  /** Fraction of static weight carried by the FRONT axle. */
  frontBias: 0.53,
  /** CG offset ahead of the wheelbase midpoint is derived from frontBias. */
  wheelRadius: 0.345,
  wheelWidth: 0.24,
  /** Real cars are not uniform boxes; scales the box inertia tensor. */
  inertiaScale: 1.14,
  /** Arcade cheat: a lower yaw inertia rotates the car for you. 1 = honest. */
  yawInertiaScale: 0.82,

  // --- suspension ----------------------------------------------------------
  travelF: 0.24,
  travelR: 0.26,
  /** Undamped natural frequency of the sprung mass, Hz. */
  springHzF: 2.15,
  springHzR: 2.05,
  /** Critical damping fraction, compression stroke. Rebound is 1.4x this. */
  dampRatioF: 0.46,
  dampRatioR: 0.44,
  /** Anti-roll bar stiffness as a fraction of the axle's own spring rate. */
  antiRollF: 0.42,
  antiRollR: 0.30,

  // --- tyres ---------------------------------------------------------------
  /** Peak coefficient of friction at the nominal (static) wheel load. */
  gripF: 1.892,
  gripR: 1.914,
  /** Slip angle of peak lateral force, degrees. 6-9 is a road tyre. */
  peakSlipDegF: 7.4,
  peakSlipDegR: 8.0,
  /** Force still made far past the peak, as a fraction of peak. THE drift knob. */
  plateauF: 0.72,
  plateauR: 0.70,
  /** Slip ratio of peak longitudinal force. */
  peakSlipRatio: 0.13,
  plateauLong: 0.74,
  /** Longitudinal grip relative to lateral. */
  longGrip: 1.06,
  /**
   * How fast grip falls off as a tyre is loaded beyond nominal. This is what
   * makes weight transfer *matter* — the loaded outside tyre cannot repay all
   * the grip the unloaded inside one lost.
   */
  loadSensitivity: 0.34,

  // --- drivetrain ----------------------------------------------------------
  drive: 'rwd',           // 'fwd' | 'rwd' | 'awd'
  awdFrontSplit: 0.38,
  peakTorque: 366,
  torqueCurve: 'na',
  idleRpm: 900,
  redlineRpm: 7200,
  /** Fraction of redline where the automatic upshifts at full throttle. */
  shiftUpFrac: 0.94,
  shiftDownFrac: 0.46,
  shiftTime: 0.11,
  gears: [3.30, 2.08, 1.50, 1.16, 0.94, 0.78],
  reverseGear: 3.10,
  drivetrainEff: 0.90,
  /** Rotational inertia of one wheel + its share of the driveline, kg m². */
  wheelInertia: 1.5,

  // --- brakes --------------------------------------------------------------
  /** Total brake torque available across all four wheels, Nm. */
  brakeTorque: 5200,
  brakeBias: 0.62,        // fraction to the front axle
  handbrakeTorque: 3200,  // rear only

  // --- steering ------------------------------------------------------------
  steerLockDeg: 36,
  /** Speed (m/s) at which the lock has fallen to ~60% of maximum. */
  steerLockRef: 26,
  steerLockMin: 0.22,
  /** How quickly the road wheels chase the stick, rad/s at full lock. */
  steerRate: 6.94,
  steerReturnRate: 8.0,

  // --- aerodynamics --------------------------------------------------------
  /** Quoted terminal velocity on the flat without boost, m/s. */
  topSpeed: 82,
  /** Downforce in newtons at 60 m/s, split front/rear. */
  downforceF: 1400,
  downforceR: 2100,
  /** Rolling resistance coefficient. */
  rollingResistance: 0.016,

  // --- arcade layer --------------------------------------------------------
  /** Direct yaw torque from steering, as a multiple of mass. Rotation on tap. */
  yawAssist: 0.62,
  /** Extra grip below the limit. 0 = pure simulation. */
  gripAssist: 0.20,
  /** Slide angle (degrees) the drift-hold assist stabilises around. */
  driftTargetDeg: 26,
  driftHold: 0.55,
  /** Automatic counter-steer, further scaled by Settings 'steerAssist'. */
  counterSteer: 0.55,
  /** Rear grip lost per unit of throttle when already sliding — muscle cars. */
  powerOversteer: 0.10,
  /** Rear grip lost on a sudden lift mid-corner. */
  liftOversteer: 0.16,
  /** Air control authority, rad/s² per unit stick. */
  airPitch: 2.6,
  airRoll: 3.2,
  airYaw: 1.5,

  // --- boost ---------------------------------------------------------------
  /** Seconds of continuous boost from a full tank. */
  boostDuration: 4.2,
  /** Thrust as a multiple of body weight. */
  boostThrust: 0.42,
  /** Top speed added while boosting, m/s. */
  boostTopSpeed: 14,
  boostGrip: 0.08,
  /** Multiplier on everything this car earns. Slow cars refill faster. */
  boostYield: 1.0,

  // --- damage --------------------------------------------------------------
  /** Impact energy (relative) that writes off the car. */
  toughness: 1.0,

  paintHint: 0,
};

/**
 * The roster. Eleven cars, six classes, and no two that feel alike — the
 * differences are in the grip balance and the plateau far more than in power.
 */
export const CARS = {
  // --- kei -----------------------------------------------------------------
  kappa: {
    name: 'Kappa 660',
    class: 'kei',
    description: 'A shopping trolley with a turbo — screams, tips, and out-corners things it has no business beating.',
    mass: 720,
    dims: { length: 3.32, width: 1.48, height: 1.42 },
    wheelbase: 2.34, track: 1.30, cgHeight: 0.52, frontBias: 0.61,
    wheelRadius: 0.285, wheelWidth: 0.17,
    inertiaScale: 1.08, yawInertiaScale: 0.74,
    travelF: 0.26, travelR: 0.27, springHzF: 2.0, springHzR: 1.9,
    dampRatioF: 0.44, dampRatioR: 0.42, antiRollF: 0.30, antiRollR: 0.24,
    gripF: 1.76, gripR: 1.672, peakSlipDegF: 8.2, peakSlipDegR: 9.0,
    plateauF: 0.74, plateauR: 0.70, loadSensitivity: 0.28,
    drive: 'fwd', peakTorque: 149, torqueCurve: 'turbo',
    redlineRpm: 9200, idleRpm: 1100,
    gears: [3.62, 2.24, 1.60, 1.21, 0.95], reverseGear: 3.40,
    wheelInertia: 0.9, brakeTorque: 3000, brakeBias: 0.68, handbrakeTorque: 1900,
    steerLockDeg: 42, steerLockRef: 22, steerRate: 8.29,
    topSpeed: 59, downforceF: 500, downforceR: 620,
    yawAssist: 0.72, gripAssist: 0.26, driftTargetDeg: 22, driftHold: 0.48,
    powerOversteer: 0.02, liftOversteer: 0.22,
    boostDuration: 3.4, boostThrust: 0.50, boostTopSpeed: 13, boostYield: 1.35,
    toughness: 0.68, paintHint: 7,
  },
  daruma: {
    name: 'Daruma Ippan',
    class: 'kei',
    description: 'A delivery van on stilts. Rolls like a ship, carries momentum like a sin, and will absolutely land on its roof.',
    mass: 830,
    dims: { length: 3.44, width: 1.50, height: 1.86 },
    wheelbase: 2.44, track: 1.32, cgHeight: 0.74, frontBias: 0.57,
    wheelRadius: 0.30, wheelWidth: 0.17,
    inertiaScale: 1.22, yawInertiaScale: 0.86,
    travelF: 0.30, travelR: 0.32, springHzF: 1.62, springHzR: 1.52,
    dampRatioF: 0.40, dampRatioR: 0.38, antiRollF: 0.20, antiRollR: 0.16,
    gripF: 1.584, gripR: 1.562, peakSlipDegF: 8.8, peakSlipDegR: 9.4,
    plateauF: 0.76, plateauR: 0.74, loadSensitivity: 0.40,
    drive: 'fwd', peakTorque: 132, torqueCurve: 'na',
    redlineRpm: 7600, idleRpm: 950,
    gears: [3.85, 2.30, 1.58, 1.14, 0.86], reverseGear: 3.60,
    wheelInertia: 1.0, brakeTorque: 2900, brakeBias: 0.66, handbrakeTorque: 1800,
    steerLockDeg: 40, steerLockRef: 20, steerRate: 7.17,
    topSpeed: 54, downforceF: 300, downforceR: 380,
    yawAssist: 0.54, gripAssist: 0.28, driftTargetDeg: 20, driftHold: 0.42,
    liftOversteer: 0.24,
    boostDuration: 3.2, boostThrust: 0.48, boostTopSpeed: 12, boostYield: 1.45,
    toughness: 0.62, paintHint: 5,
  },

  // --- street --------------------------------------------------------------
  hachi: {
    name: 'Kagura 86R',
    class: 'street',
    description: 'Light, honest, rear-drive. Does nothing you did not ask for, which is exactly why it is the one you learn on.',
    mass: 1075,
    dims: { length: 4.24, width: 1.78, height: 1.28 },
    wheelbase: 2.57, track: 1.54, cgHeight: 0.48, frontBias: 0.53,
    wheelRadius: 0.32, wheelWidth: 0.22,
    inertiaScale: 1.10, yawInertiaScale: 0.78,
    travelF: 0.22, travelR: 0.24, springHzF: 2.25, springHzR: 2.10,
    dampRatioF: 0.48, dampRatioR: 0.46, antiRollF: 0.44, antiRollR: 0.34,
    gripF: 1.914, gripR: 1.87, peakSlipDegF: 7.0, peakSlipDegR: 7.8,
    plateauF: 0.71, plateauR: 0.72, loadSensitivity: 0.32,
    drive: 'rwd', peakTorque: 283, torqueCurve: 'highRev',
    redlineRpm: 8200, idleRpm: 900,
    gears: [3.63, 2.19, 1.54, 1.21, 1.00, 0.79], reverseGear: 3.44,
    wheelInertia: 1.3, brakeTorque: 4600, brakeBias: 0.62, handbrakeTorque: 3100,
    steerLockDeg: 38, steerLockRef: 25, steerRate: 7.62,
    topSpeed: 72, downforceF: 900, downforceR: 1200,
    yawAssist: 0.66, gripAssist: 0.18, driftTargetDeg: 30, driftHold: 0.62,
    powerOversteer: 0.09, liftOversteer: 0.20,
    boostDuration: 4.0, boostThrust: 0.44, boostTopSpeed: 14, boostYield: 1.18,
    toughness: 0.88, paintHint: 0,
  },
  komorebi: {
    name: 'Komorebi GT-S',
    class: 'street',
    description: 'All-wheel-drive and quietly quick. Grips where others slide, so you spend your talent on the exit instead of the entry.',
    mass: 1355,
    dims: { length: 4.52, width: 1.90, height: 1.32 },
    wheelbase: 2.68, track: 1.62, cgHeight: 0.52, frontBias: 0.56,
    wheelRadius: 0.345,
    inertiaScale: 1.16, yawInertiaScale: 0.84,
    travelF: 0.21, travelR: 0.22, springHzF: 2.40, springHzR: 2.30,
    dampRatioF: 0.50, dampRatioR: 0.48, antiRollF: 0.50, antiRollR: 0.38,
    gripF: 2.046, gripR: 2.024, peakSlipDegF: 6.6, peakSlipDegR: 7.0,
    plateauF: 0.68, plateauR: 0.69, loadSensitivity: 0.33,
    drive: 'awd', awdFrontSplit: 0.42, peakTorque: 415, torqueCurve: 'turbo',
    redlineRpm: 7400,
    gears: [3.42, 2.12, 1.52, 1.18, 0.96, 0.80], reverseGear: 3.20,
    brakeTorque: 6000, brakeBias: 0.63, handbrakeTorque: 3000,
    steerLockDeg: 34, steerLockRef: 28, steerRate: 7.39,
    topSpeed: 84, downforceF: 1500, downforceR: 2000,
    yawAssist: 0.56, gripAssist: 0.16, driftTargetDeg: 22, driftHold: 0.50,
    powerOversteer: 0.04, liftOversteer: 0.12,
    boostDuration: 4.4, boostThrust: 0.40, boostTopSpeed: 15, boostYield: 1.0,
    toughness: 1.02, paintHint: 3,
  },

  // --- muscle --------------------------------------------------------------
  thunderhead: {
    name: 'Thunderhead 440',
    class: 'muscle',
    description: 'Two tonnes of torque and bad ideas. The throttle is a steering input; the steering wheel is a suggestion.',
    mass: 1760,
    dims: { length: 5.06, width: 2.02, height: 1.36 },
    wheelbase: 2.98, track: 1.70, cgHeight: 0.55, frontBias: 0.56,
    wheelRadius: 0.375, wheelWidth: 0.30,
    inertiaScale: 1.20, yawInertiaScale: 0.92,
    travelF: 0.26, travelR: 0.29, springHzF: 1.80, springHzR: 1.66,
    dampRatioF: 0.40, dampRatioR: 0.36, antiRollF: 0.30, antiRollR: 0.18,
    gripF: 1.87, gripR: 1.738, peakSlipDegF: 7.6, peakSlipDegR: 8.8,
    plateauF: 0.74, plateauR: 0.78, loadSensitivity: 0.38,
    drive: 'rwd', peakTorque: 805, torqueCurve: 'bigBlock',
    redlineRpm: 6200, idleRpm: 750,
    gears: [2.94, 1.86, 1.32, 1.00, 0.78], reverseGear: 2.70,
    wheelInertia: 2.1, brakeTorque: 6400, brakeBias: 0.60, handbrakeTorque: 4200,
    steerLockDeg: 33, steerLockRef: 24, steerRate: 6.05,
    topSpeed: 87, downforceF: 700, downforceR: 900,
    yawAssist: 0.60, gripAssist: 0.18, driftTargetDeg: 34, driftHold: 0.70,
    powerOversteer: 0.24, liftOversteer: 0.14,
    boostDuration: 4.6, boostThrust: 0.40, boostTopSpeed: 15, boostYield: 0.92,
    toughness: 1.30, paintHint: 8,
  },
  cinder: {
    name: 'Cinder Coupe',
    class: 'muscle',
    description: 'The 440 after a diet and an argument with a wind tunnel. Still slides everywhere, just faster and on purpose.',
    mass: 1580,
    dims: { length: 4.78, width: 1.96, height: 1.30 },
    wheelbase: 2.82, track: 1.66, cgHeight: 0.50, frontBias: 0.52,
    wheelRadius: 0.36, wheelWidth: 0.28,
    inertiaScale: 1.16, yawInertiaScale: 0.86,
    travelF: 0.23, travelR: 0.25, springHzF: 2.05, springHzR: 1.92,
    dampRatioF: 0.46, dampRatioR: 0.42, antiRollF: 0.42, antiRollR: 0.26,
    gripF: 1.958, gripR: 1.87, peakSlipDegF: 7.2, peakSlipDegR: 8.2,
    plateauF: 0.72, plateauR: 0.76, loadSensitivity: 0.35,
    drive: 'rwd', peakTorque: 695, torqueCurve: 'bigBlock',
    redlineRpm: 6800,
    gears: [3.06, 1.94, 1.40, 1.06, 0.86, 0.70], reverseGear: 2.86,
    wheelInertia: 1.9, brakeTorque: 6600, brakeBias: 0.61, handbrakeTorque: 3900,
    steerLockDeg: 34, steerLockRef: 25, steerRate: 6.61,
    topSpeed: 92, downforceF: 1100, downforceR: 1600,
    yawAssist: 0.62, gripAssist: 0.17, driftTargetDeg: 31, driftHold: 0.66,
    powerOversteer: 0.19, liftOversteer: 0.16,
    boostDuration: 4.4, boostThrust: 0.42, boostTopSpeed: 16, boostYield: 0.95,
    toughness: 1.18, paintHint: 1,
  },

  // --- rally ---------------------------------------------------------------
  tanuki: {
    name: 'Tanuki WRX',
    class: 'rally',
    description: 'Long-legged, mud-hungry and unbothered. Ramps are landing strips and the grass is just a wider road.',
    mass: 1290,
    dims: { length: 4.40, width: 1.86, height: 1.46 },
    wheelbase: 2.62, track: 1.60, cgHeight: 0.58, frontBias: 0.57,
    wheelRadius: 0.335,
    inertiaScale: 1.14, yawInertiaScale: 0.80,
    travelF: 0.34, travelR: 0.36, springHzF: 1.72, springHzR: 1.64,
    dampRatioF: 0.52, dampRatioR: 0.50, antiRollF: 0.26, antiRollR: 0.22,
    gripF: 1.826, gripR: 1.848, peakSlipDegF: 8.4, peakSlipDegR: 8.8,
    plateauF: 0.78, plateauR: 0.79, loadSensitivity: 0.24,
    drive: 'awd', awdFrontSplit: 0.40, peakTorque: 488, torqueCurve: 'turbo',
    redlineRpm: 7000,
    gears: [3.54, 2.16, 1.56, 1.20, 0.96, 0.80], reverseGear: 3.30,
    brakeTorque: 5400, brakeBias: 0.58, handbrakeTorque: 4600,
    steerLockDeg: 40, steerLockRef: 26, steerRate: 8.06,
    topSpeed: 78, downforceF: 1000, downforceR: 1300,
    yawAssist: 0.74, gripAssist: 0.22, driftTargetDeg: 32, driftHold: 0.74,
    powerOversteer: 0.10, liftOversteer: 0.22,
    boostDuration: 4.6, boostThrust: 0.44, boostTopSpeed: 14, boostYield: 1.12,
    toughness: 1.14, paintHint: 6,
  },
  harrier: {
    name: 'Harrier Group S',
    class: 'rally',
    description: 'Homologation-special lunacy: turbo lag, then a shove in the back and a horizon that has moved.',
    mass: 1160,
    dims: { length: 4.10, width: 1.94, height: 1.32 },
    wheelbase: 2.48, track: 1.66, cgHeight: 0.50, frontBias: 0.44,
    wheelRadius: 0.33,
    inertiaScale: 1.06, yawInertiaScale: 0.72,
    travelF: 0.30, travelR: 0.32, springHzF: 1.94, springHzR: 1.86,
    dampRatioF: 0.54, dampRatioR: 0.52, antiRollF: 0.34, antiRollR: 0.30,
    gripF: 1.892, gripR: 2.002, peakSlipDegF: 7.8, peakSlipDegR: 8.2,
    plateauF: 0.76, plateauR: 0.77, loadSensitivity: 0.26,
    drive: 'awd', awdFrontSplit: 0.32, peakTorque: 543, torqueCurve: 'turbo',
    redlineRpm: 7800,
    gears: [3.30, 2.08, 1.55, 1.22, 1.00, 0.84], reverseGear: 3.10,
    brakeTorque: 5800, brakeBias: 0.55, handbrakeTorque: 4800,
    steerLockDeg: 39, steerLockRef: 27, steerRate: 8.51,
    topSpeed: 90, downforceF: 1600, downforceR: 2300,
    yawAssist: 0.78, gripAssist: 0.20, driftTargetDeg: 30, driftHold: 0.72,
    powerOversteer: 0.14, liftOversteer: 0.24,
    boostDuration: 4.2, boostThrust: 0.46, boostTopSpeed: 16, boostYield: 1.05,
    toughness: 1.00, paintHint: 4,
  },

  // --- super ---------------------------------------------------------------
  zephyr: {
    name: 'Zephyr Type-S',
    class: 'super',
    description: 'Mid-engined, wing-heavy, terrifyingly quick. Rewards commitment; punishes a lift with a pirouette.',
    mass: 1385,
    dims: { length: 4.58, width: 2.02, height: 1.14 },
    wheelbase: 2.70, track: 1.74, cgHeight: 0.42, frontBias: 0.42,
    wheelRadius: 0.36, wheelWidth: 0.32,
    inertiaScale: 1.04, yawInertiaScale: 0.78,
    travelF: 0.16, travelR: 0.18, springHzF: 2.80, springHzR: 2.65,
    dampRatioF: 0.56, dampRatioR: 0.54, antiRollF: 0.60, antiRollR: 0.44,
    gripF: 2.156, gripR: 2.266, peakSlipDegF: 6.2, peakSlipDegR: 6.6,
    plateauF: 0.66, plateauR: 0.67, loadSensitivity: 0.30,
    drive: 'rwd', peakTorque: 762, torqueCurve: 'highRev',
    redlineRpm: 8800, idleRpm: 1050,
    gears: [3.10, 2.06, 1.58, 1.26, 1.03, 0.86, 0.72], reverseGear: 2.90,
    wheelInertia: 1.4, brakeTorque: 8200, brakeBias: 0.64, handbrakeTorque: 3400,
    steerLockDeg: 31, steerLockRef: 32, steerRate: 7.17,
    topSpeed: 105, downforceF: 3200, downforceR: 5000,
    yawAssist: 0.50, gripAssist: 0.14, driftTargetDeg: 24, driftHold: 0.52,
    powerOversteer: 0.16, liftOversteer: 0.24,
    boostDuration: 4.8, boostThrust: 0.38, boostTopSpeed: 18, boostYield: 0.82,
    toughness: 0.92, paintHint: 2,
  },
  nagare: {
    name: 'Nagare Vision-e',
    class: 'super',
    description: 'Silent, all-wheel-drive, instantaneous. No gears to wait for — just a horizon that arrives early.',
    mass: 1470,
    dims: { length: 4.64, width: 1.98, height: 1.18 },
    wheelbase: 2.76, track: 1.70, cgHeight: 0.40, frontBias: 0.48,
    wheelRadius: 0.355,
    inertiaScale: 1.08, yawInertiaScale: 0.82,
    travelF: 0.17, travelR: 0.18, springHzF: 2.70, springHzR: 2.60,
    dampRatioF: 0.58, dampRatioR: 0.56, antiRollF: 0.56, antiRollR: 0.46,
    gripF: 2.134, gripR: 2.156, peakSlipDegF: 6.4, peakSlipDegR: 6.8,
    plateauF: 0.65, plateauR: 0.66, loadSensitivity: 0.31,
    drive: 'awd', awdFrontSplit: 0.46, peakTorque: 878, torqueCurve: 'electric',
    redlineRpm: 9600, idleRpm: 0,
    gears: [2.20, 1.10], reverseGear: 2.20,
    brakeTorque: 8600, brakeBias: 0.66, handbrakeTorque: 3200,
    steerLockDeg: 32, steerLockRef: 33, steerRate: 7.62,
    topSpeed: 100, downforceF: 2600, downforceR: 3600,
    yawAssist: 0.52, gripAssist: 0.15, driftTargetDeg: 20, driftHold: 0.46,
    powerOversteer: 0.06, liftOversteer: 0.14,
    boostDuration: 5.0, boostThrust: 0.44, boostTopSpeed: 18, boostYield: 0.86,
    toughness: 0.98, paintHint: 9,
  },

  // --- truck ---------------------------------------------------------------
  hauler: {
    name: 'Kodama Hauler',
    class: 'truck',
    description: 'Wins every argument by mass. Slow to turn, impossible to stop, and the undisputed king of the takedown.',
    mass: 2200,
    dims: { length: 5.44, width: 2.14, height: 1.94 },
    wheelbase: 3.30, track: 1.78, cgHeight: 0.82, frontBias: 0.58,
    wheelRadius: 0.42, wheelWidth: 0.32,
    inertiaScale: 1.26, yawInertiaScale: 1.00,
    travelF: 0.32, travelR: 0.34, springHzF: 1.60, springHzR: 1.50,
    dampRatioF: 0.44, dampRatioR: 0.42, antiRollF: 0.22, antiRollR: 0.16,
    gripF: 1.672, gripR: 1.716, peakSlipDegF: 8.6, peakSlipDegR: 9.0,
    plateauF: 0.77, plateauR: 0.78, loadSensitivity: 0.42,
    drive: 'awd', awdFrontSplit: 0.44, peakTorque: 1000, torqueCurve: 'diesel',
    redlineRpm: 4600, idleRpm: 650,
    gears: [4.10, 2.42, 1.60, 1.16, 0.88], reverseGear: 3.90,
    wheelInertia: 3.0, brakeTorque: 7400, brakeBias: 0.60, handbrakeTorque: 4400,
    steerLockDeg: 36, steerLockRef: 20, steerRate: 5.38,
    topSpeed: 66, downforceF: 300, downforceR: 400,
    yawAssist: 0.46, gripAssist: 0.24, driftTargetDeg: 26, driftHold: 0.58,
    powerOversteer: 0.08, liftOversteer: 0.10,
    boostDuration: 5.2, boostThrust: 0.46, boostTopSpeed: 12, boostYield: 1.20,
    toughness: 1.70, paintHint: 5,
  },
};

/** Stable, deterministic ordering. */
export const CAR_LIST = Object.keys(CARS);

/** Ids grouped by class, for car-select screens. */
export function carsByClass(cls) {
  return CAR_LIST.filter((id) => (CARS[id].class || 'street') === cls);
}

/**
 * Torque at an rpm, in Nm. The curve is normalised, so the shape is shared and
 * the magnitude is the car's own.
 */
export function engineTorque(tuning, rpm) {
  const pts = tuning.curve;
  const f = clamp01(rpm / tuning.redlineRpm);
  // Small table, linear scan: faster than a binary search at this size.
  for (let i = 1; i < pts.length; i++) {
    if (f <= pts[i][0]) {
      const a = pts[i - 1], b = pts[i];
      const t = (f - a[0]) / Math.max(1e-6, b[0] - a[0]);
      return tuning.peakTorque * lerp(a[1], b[1], t);
    }
  }
  return tuning.peakTorque * pts[pts.length - 1][1];
}

const _resolved = new Map();

function mergeDims(a, b) {
  return { length: b?.length ?? a.length, width: b?.width ?? a.width, height: b?.height ?? a.height };
}

/**
 * Resolve a spec into the derived form the physics wants. Cached: the result is
 * treated as immutable by `Vehicle`, and several cars may share an id.
 */
export function tuningFor(id) {
  const key = typeof id === 'string' ? id : 'komorebi';
  if (_resolved.has(key)) return _resolved.get(key);

  const spec = CARS[key] || CARS.komorebi || {};
  const t = { ...DEFAULTS, ...spec };
  t.id = CARS[key] ? key : 'komorebi';
  t.dims = mergeDims(DEFAULTS.dims, spec.dims);
  t.curve = TORQUE_CURVES[t.torqueCurve] || TORQUE_CURVES.na;
  t.gravity = t.gravity ?? GRAVITY;

  // --- global roll stability -----------------------------------------------
  // Arcade racers of this school (GTA V, Burnout Paradise) are close to
  // impossible to tip from cornering alone. Two levers, applied centrally so
  // every entry in CARS moves together and each car KEEPS its character — a kei
  // van still leans far more than a supercar, it just no longer goes over:
  //   - stiffer anti-roll bars keep the inside wheel loaded, so a tip never
  //     starts (this is what stops the lift, rather than catching it after);
  //   - a slightly lower CG shortens the roll moment arm the corner acts on.
  t.antiRollF = Math.min(0.95, t.antiRollF * 1.45);
  t.antiRollR = Math.min(0.95, t.antiRollR * 1.45);
  t.cgHeight *= 0.90;

  const g = -t.gravity;
  const m = t.mass;

  // --- mass distribution ---------------------------------------------------
  // Positive z is forward, so a front-biased car has its CG ahead of centre.
  t.cgToFront = t.wheelbase * (1 - t.frontBias);
  t.cgToRear = t.wheelbase * t.frontBias;
  t.staticFront = m * g * t.frontBias * 0.5;   // per wheel
  t.staticRear = m * g * (1 - t.frontBias) * 0.5;
  t.nominalLoad = m * g * 0.25;

  const L = t.dims.length, W = t.dims.width, H = t.dims.height;
  const k = (m / 12) * t.inertiaScale;
  t.inertia = {
    x: k * (H * H + L * L),                     // pitch
    y: k * (W * W + L * L) * t.yawInertiaScale, // yaw
    z: k * (W * W + H * H),                     // roll
  };

  // --- suspension ----------------------------------------------------------
  const cornerF = m * t.frontBias * 0.5;
  const cornerR = m * (1 - t.frontBias) * 0.5;
  const wF = 2 * Math.PI * t.springHzF;
  const wR = 2 * Math.PI * t.springHzR;
  t.springF = cornerF * wF * wF;
  t.springR = cornerR * wR * wR;
  t.damperF = 2 * t.dampRatioF * Math.sqrt(t.springF * cornerF);
  t.damperR = 2 * t.dampRatioR * Math.sqrt(t.springR * cornerR);
  // Rebound damping always exceeds bump damping: it is what stops a car
  // pogoing off a kerb, and it is why a real car settles in one motion.
  t.reboundMulF = 1.45;
  t.reboundMulR = 1.40;
  t.arbF = t.springF * t.antiRollF;
  t.arbR = t.springR * t.antiRollR;
  // Static sag, capped so a soft car still has bump travel left.
  t.sagF = Math.min(g / (wF * wF), t.travelF * 0.62);
  t.sagR = Math.min(g / (wR * wR), t.travelR * 0.62);
  // Suspension mount heights in body space, chosen so the CG sits at cgHeight
  // above the ground with the car at rest.
  t.mountYF = -(t.cgHeight - t.wheelRadius) + (t.travelF - t.sagF);
  t.mountYR = -(t.cgHeight - t.wheelRadius) + (t.travelR - t.sagR);
  // A hard landing must never be able to fling the car: cap each corner.
  t.maxSuspForceF = cornerF * g * 9.0;
  t.maxSuspForceR = cornerR * g * 9.0;

  // --- gearbox -------------------------------------------------------------
  // Derive the final drive so the redline lands just past the quoted top speed
  // in top gear. Quoting a top speed then hand-guessing a diff is how gearboxes
  // and aero drift apart.
  const topGear = t.gears[t.gears.length - 1];
  const rpmAtTop = t.redlineRpm * 0.955;
  t.finalDrive = (rpmAtTop * (Math.PI / 30) * t.wheelRadius) / (t.topSpeed * topGear);
  t.shiftUpRpm = t.redlineRpm * t.shiftUpFrac;
  t.shiftDownRpm = t.redlineRpm * t.shiftDownFrac;

  // --- aerodynamics --------------------------------------------------------
  // Drag is set so that the wheel force available at the quoted top speed is
  // only a little above the drag there: the car accelerates all the way to its
  // number and then stops, without a rubber-band limiter doing the work.
  const wheelForceAtTop =
    (engineTorque(t, rpmAtTop) * topGear * t.finalDrive * t.drivetrainEff) / t.wheelRadius;
  const rollingAtTop = t.rollingResistance * m * g;
  t.dragK = Math.max(0.05,
    (wheelForceAtTop * 0.86 - rollingAtTop) / (t.topSpeed * t.topSpeed));
  // Final safety net so a downhill run or a following wind cannot run away.
  t.overspeedK = 26.0;
  t.downforceK_F = t.downforceF / (60 * 60);
  t.downforceK_R = t.downforceR / (60 * 60);

  // --- derived arcade ------------------------------------------------------
  t.steerLockRad = t.steerLockDeg * Math.PI / 180;
  t.peakSlipRadF = t.peakSlipDegF * Math.PI / 180;
  t.peakSlipRadR = t.peakSlipDegR * Math.PI / 180;
  t.driftTargetRad = t.driftTargetDeg * Math.PI / 180;
  t.boostBurnRate = 1 / Math.max(0.5, t.boostDuration);

  // Body collision proxy: two rows of three spheres tracing the body box.
  t.bodyRadius = Math.min(W, H) * 0.42;
  t.bodySphereY = -t.cgHeight + t.bodyRadius + 0.20;
  t.bodySphereX = W * 0.5 - t.bodyRadius;
  t.bodySphereZ = L * 0.5 - t.bodyRadius;

  Object.freeze(t.inertia);
  Object.freeze(t.dims);
  Object.freeze(t);
  _resolved.set(key, t);
  return t;
}

/** Human-readable one-line stat summary, for the car-select screen. */
export function statLine(id) {
  const t = tuningFor(id);
  return `${t.name} · ${t.class} · ${t.mass} kg · ${Math.round(t.topSpeed * 3.6)} km/h · ${t.drive.toUpperCase()}`;
}

/** 0..1 bars for a car-select stat readout. Purely presentational. */
export function statBars(id) {
  const t = tuningFor(id);
  return {
    speed: clamp01((t.topSpeed - 44) / 50),
    accel: clamp01((t.peakTorque * t.finalDrive * t.gears[0] / t.wheelRadius) / (t.mass * 22)),
    grip: clamp01(((t.gripF + t.gripR) * 0.5 - 1.35) / 0.75),
    drift: clamp01(((t.plateauF + t.plateauR) * 0.5 - 0.62) / 0.20),
    weight: clamp01((t.mass - 650) / 1600),
  };
}

export { DEFAULTS as CAR_DEFAULTS, clamp as _clamp };
