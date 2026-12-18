/**
 * Deterministic camera framings for the automated art review.
 *
 * Every shot poses the player car somewhere on the island, sets a speed and a
 * camera mode, picks a time of day, then lets the simulation warm up for a
 * fixed number of frames so LOD, particles and streaming settle. Because the
 * world is seeded and the warm-up is a fixed frame count, the same shot name
 * produces a comparable frame across iterations — which is what lets a critic
 * say "this got better" rather than "this is different".
 *
 * A shot's location is given either as a point on a named route (robust to
 * layout changes) or as raw world coordinates (with the car dropped onto
 * whatever surface is beneath). Missing routes fall back to coordinates.
 */

/**
 * @typedef {object} Shot
 * @property {string}  desc      what this shot is for, shown to the critic
 * @property {{route?:string, t?:number, x?:number, z?:number}} at
 * @property {number} [heading]  radians; omitted means "face along the road"
 * @property {number} [speed]    m/s the car is travelling at
 * @property {string} [cam]      'chase'|'close'|'hood'|'bumper'|'cinematic'|'orbit'
 * @property {string} [tod]      TIME_OF_DAY key
 * @property {number} [boost]    0..1 postfx boost drive
 * @property {number} [steer]    -1..1 held steering (for drift shots)
 * @property {number} [handbrake]
 * @property {number} [air]      launch the car upward at this m/s (jump shots)
 * @property {number} [warmup]   frames to simulate before capturing
 * @property {boolean}[hud]      leave the HUD visible (default false)
 * @property {number[]}[eye]     explicit camera position, overrides cam mode
 * @property {number[]}[look]    explicit camera target
 * @property {number} [fov]
 */

/**
 * Landmark coordinates mirrored from the `ISLAND` constant exported by
 * src/world/heightfield.js. Kept as literals rather than imported so that this
 * module has no hard dependency on the world building successfully — the review
 * harness has to keep working even when a system is mid-rewrite.
 * NORTH is -Z, EAST is +X.
 */
const PLACE = {
  town: [-560, -60],
  bayShore: [-90, -430],
  bayMouth: [60, -600],
  valley: [-30, -70],
  quarry: [612, -66],
  ridge: [540, -180],
  peak: [400, 380],
  westCliffs: [-660, 300],
  islet: [-782, 392],
};

/** @type {Record<string, Shot>} */
export const GAME_SHOTS = {
  // ---- establishing shots: is the WORLD beautiful? -------------------------
  overview: {
    desc: 'High oblique of the whole island — tests overall composition, landform silhouettes, colour harmony and aerial perspective.',
    at: { x: 0, z: 0 }, eye: [-1180, 660, 1120], look: [60, 60, -60],
    fov: 40, tod: 'goldenAfternoon', warmup: 140,
  },
  sunsetVista: {
    desc: 'Ember-sunset wide vista across the bay toward the peak — tests sky, god rays, warm haze and silhouette reading.',
    at: { x: PLACE.bayShore[0], z: PLACE.bayShore[1] }, eye: [-560, 210, -430], look: [400, 130, 380],
    fov: 46, tod: 'emberSunset', warmup: 150,
  },
  stormCoast: {
    desc: 'Storm-break lighting on the cliff coast — tests that the palette holds up in cool light without going grey and muddy.',
    at: { x: PLACE.westCliffs[0], z: PLACE.westCliffs[1] }, eye: [-880, 74, 470], look: [-600, 24, 210],
    fov: 52, tod: 'stormBreak', warmup: 140,
  },

  // ---- driver's-eye shots: does it look like a AAA racer? ------------------
  heroTown: {
    desc: "Chase camera behind the car on the town's main street at speed — the single most important frame in the game.",
    at: { route: 'town-loop', t: 0.18 }, speed: 34, cam: 'chase',
    tod: 'goldenAfternoon', warmup: 130, hud: false,
  },
  coastRoad: {
    desc: 'Cliff-edge coast road, cinematic camera — tests road material, guardrails, sea, distant island haze.',
    at: { route: 'coast-sprint', t: 0.42 }, speed: 48, cam: 'cinematic',
    tod: 'goldenAfternoon', warmup: 130,
  },
  summitSwitchback: {
    desc: 'High on the mountain switchbacks looking down over the island — tests verticality and long-range detail.',
    at: { route: 'summit-climb', t: 0.72 }, speed: 26, cam: 'chase',
    tod: 'goldenAfternoon', warmup: 130,
  },
  marketArcade: {
    desc: 'Driving through the covered market arcade — tests interior/exterior light contrast, props, close-quarters detail.',
    at: { route: 'town-loop', t: 0.63 }, speed: 22, cam: 'close',
    tod: 'goldenAfternoon', warmup: 120,
  },
  terraces: {
    desc: 'Rice-terrace farm valley — the most Ghibli frame in the game. Tests water, foliage, layered midground.',
    at: { x: PLACE.valley[0], z: PLACE.valley[1] }, speed: 30, cam: 'chase',
    tod: 'goldenAfternoon', warmup: 130,
  },
  harbour: {
    desc: 'Docks and cranes at the waterfront — tests hard industrial shapes against soft painted water.',
    at: { x: PLACE.bayShore[0], z: PLACE.bayShore[1] }, speed: 24, cam: 'chase',
    tod: 'goldenAfternoon', warmup: 120,
  },
  shrineSteps: {
    desc: 'Torii gate and shrine steps shortcut — tests set-piece readability and the stone/wood material set.',
    at: { x: -400, z: 80 }, speed: 20, cam: 'close', tod: 'goldenAfternoon', warmup: 120,
  },

  // ---- motion & spectacle: does it feel FAST and violent? ------------------
  boostSpeed: {
    desc: 'Full boost on the highway — tests speed lines, radial blur, chromatic aberration, boost flames, FOV push.',
    at: { route: 'coast-sprint', t: 0.2 }, speed: 84, boost: 1, cam: 'chase',
    tod: 'goldenAfternoon', warmup: 120,
  },
  driftSmoke: {
    desc: 'Mid-drift through a hairpin with the handbrake in — tests tyre smoke, skid decals, camera drift-lean.',
    at: { route: 'town-loop', t: 0.36 }, speed: 30, steer: 0.95, handbrake: 1,
    cam: 'chase', tod: 'goldenAfternoon', warmup: 110,
  },
  bayJump: {
    desc: 'Airborne off the bay kicker ramp — tests ramp geometry, air pose, dust, and the world seen from above.',
    at: { x: PLACE.bayMouth[0], z: PLACE.bayMouth[1] }, speed: 60, air: 14, cam: 'cinematic',
    tod: 'goldenAfternoon', warmup: 96,
  },
  quarryJump: {
    desc: 'The quarry mega-jump — the biggest air in the game, tests scale and the long ballistic arc.',
    at: { x: PLACE.quarry[0], z: PLACE.quarry[1] }, speed: 74, air: 18, cam: 'cinematic',
    tod: 'goldenAfternoon', warmup: 100,
  },
  smashRun: {
    desc: 'Ploughing through market stalls and crates — tests destruction debris, impact FX and score popups.',
    at: { route: 'town-loop', t: 0.52 }, speed: 40, cam: 'close',
    tod: 'goldenAfternoon', warmup: 120, hud: true,
  },

  // ---- presentation: is the UI up to standard? ----------------------------
  hudFull: {
    desc: 'HUD at racing speed with everything lit up — tests legibility, hand-drawn quality, and that it does not cover the road.',
    at: { route: 'coast-sprint', t: 0.3 }, speed: 66, boost: 0.6, cam: 'chase',
    tod: 'goldenAfternoon', warmup: 130, hud: true,
  },
  carDetail: {
    desc: 'Slow orbit close on the car — tests body shape design, paint shading, glass, wheels and the contact shadow.',
    at: { route: 'town-loop', t: 0.1 }, speed: 0, cam: 'orbit',
    tod: 'goldenAfternoon', warmup: 90,
  },
};

/** Shot groups the review workflows request as a unit. */
export const SHOT_SETS = {
  world: ['overview', 'sunsetVista', 'stormCoast', 'terraces', 'harbour'],
  driving: ['heroTown', 'coastRoad', 'summitSwitchback', 'marketArcade', 'shrineSteps'],
  spectacle: ['boostSpeed', 'driftSmoke', 'bayJump', 'quarryJump', 'smashRun'],
  presentation: ['hudFull', 'carDetail'],
  all: Object.keys(GAME_SHOTS),
};

export function shotNames(set = 'all') {
  return (SHOT_SETS[set] || SHOT_SETS.all).join(',');
}
