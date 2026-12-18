/**
 * ART BIBLE — the single source of truth for the game's look.
 *
 * Direction: Studio Ghibli landscape painting (Kazuo Oga backgrounds) crossed
 * with Satoshi Kon's film work — so: hand-painted, gouache-flat skies and
 * hillsides, deep saturated viridian foliage, warm terracotta towns, and then
 * a parade-float streak of pop saturation (hot magentas, signage neon,
 * impossible sunset oranges) once you're at speed.
 *
 * HARD RULES (every material/shader/FX author must obey these):
 *  1. NO PURE BLACK and NO PURE WHITE anywhere. Shadows are deep indigo-violet,
 *     highlights are warm cream. Black kills the painted look instantly.
 *  2. Shadows are COOL, light is WARM. The hue shifts between lit and unlit,
 *     it does not merely darken. This is the #1 tell of hand-painted art.
 *  3. Cel banding, not smooth Lambert. 2-4 tone steps with a soft-but-narrow
 *     transition, plus a wide warm rim/wrap term.
 *  4. Every silhouette gets contact softening or a painted outline — never a
 *     raw hard polygon edge against the sky.
 *  5. Saturation increases with distance into the warm haze, it does not wash
 *     out to grey. Aerial perspective goes cream/rose, never fog-grey.
 */

import * as THREE from 'three';

const c = (hex) => new THREE.Color(hex).convertSRGBToLinear();
const srgb = (hex) => new THREE.Color(hex);

/** Raw hex strings, for UI/CSS and for authoring textures on a 2D canvas. */
export const HEX = {
  // --- sky & atmosphere -----------------------------------------------------
  skyZenith: '#2f7fd4',
  skyMid: '#79c0ef',
  skyHorizon: '#e8f2f0',
  skyHaze: '#fbe7cf',
  cloudLit: '#fffaf0',
  cloudMid: '#f2e6e2',
  cloudShadow: '#b9b6d4',
  cloudDeep: '#8f8fc0',

  sunCore: '#fff6d8',
  sunWarm: '#ffcf87',
  sunsetRose: '#ff9d84',
  sunsetMagenta: '#e05a94',

  // --- light -----------------------------------------------------------------
  sunLight: '#fff0c9',
  skyBounce: '#9dc9f5',
  groundBounce: '#cbb894',
  shadowTint: '#4b4a86',

  // --- terrain ---------------------------------------------------------------
  grassLit: '#8fc45a',
  grassMid: '#57a04a',
  grassDeep: '#2f6b47',
  grassDry: '#c9c05e',
  earth: '#a9764c',
  earthDeep: '#6d4a35',
  rock: '#9a97a8',
  rockDeep: '#5c5a78',
  sand: '#e8d6a8',
  cliffWarm: '#b08968',

  // --- foliage ---------------------------------------------------------------
  leafLit: '#a8d45c',
  leafMid: '#4e9b4a',
  leafDeep: '#245a43',
  leafShadow: '#1d4a52',
  trunk: '#6b4a3a',
  blossom: '#ffc2d8',
  blossomDeep: '#f58cb4',

  // --- water -----------------------------------------------------------------
  waterShallow: '#7fd4d2',
  waterMid: '#2f9ec4',
  waterDeep: '#1c5f8f',
  waterFoam: '#f4ffff',

  // --- town ------------------------------------------------------------------
  roofTerracotta: '#c9603f',
  roofRust: '#a3452f',
  roofBlue: '#4a7fa8',
  roofGreen: '#5f8f6a',
  wallCream: '#f2e3c4',
  wallOchre: '#e0bd85',
  wallPink: '#eec3b4',
  wallMint: '#c8e0cf',
  wood: '#8a6242',
  woodDark: '#5e4230',

  // --- road ------------------------------------------------------------------
  asphalt: '#6a6a80',
  asphaltWorn: '#818199',
  asphaltDark: '#4c4c66',
  roadLine: '#f6ecd2',
  roadLineWarn: '#f0c05a',
  curb: '#ded3c0',
  dirtRoad: '#b08355',

  // --- ember pop (signage, banners, FX, UI accents) ------------------------
  popMagenta: '#ff4f9a',
  popCyan: '#3fe0e8',
  popYellow: '#ffd23f',
  popOrange: '#ff8a3d',
  popViolet: '#8b5cf6',
  popRed: '#ef3f52',
  popLime: '#b6f24a',

  // --- FX --------------------------------------------------------------------
  smokeLight: '#f5eee6',
  smokeMid: '#cfc6cf',
  smokeDark: '#9a93b0',
  dust: '#e2c79a',
  sparkHot: '#fff3c4',
  sparkMid: '#ffb03f',
  sparkCool: '#ff5f3f',
  boostCore: '#d8f6ff',
  boostMid: '#4fc8ff',
  boostEdge: '#8b5cf6',

  // --- UI --------------------------------------------------------------------
  inkDark: '#2a2440',
  inkMid: '#4d4468',
  paper: '#fdf6e6',
  paperShade: '#efe0c4',
};

/** THREE.Color in LINEAR space — use for material colors & lights. */
export const COL = Object.fromEntries(
  Object.entries(HEX).map(([k, v]) => [k, c(v)])
);

/** THREE.Color in sRGB — use for anything written into a texture/canvas. */
export const SRGB = Object.fromEntries(
  Object.entries(HEX).map(([k, v]) => [k, srgb(v)])
);

/**
 * Time-of-day presets. The world ships at `goldenAfternoon`; the others exist
 * so events and the photo mode can relight the whole scene coherently.
 */
export const TIME_OF_DAY = {
  goldenAfternoon: {
    name: 'Golden Afternoon',
    sunDirection: new THREE.Vector3(-0.42, 0.5, -0.76).normalize(),
    sunColor: c('#ffe6b0'),
    sunIntensity: 3.1,
    skyTop: c('#2f7fd4'),
    skyMid: c('#82c6ef'),
    skyHorizon: c('#f6e9d4'),
    hazeColor: c('#fbdcb4'),
    hazeDensity: 0.00085,
    ambientSky: c('#9dc9f5'),
    ambientGround: c('#cbb894'),
    ambientIntensity: 1.05,
    shadowTint: c('#5a5896'),
    exposure: 1.06,
    bloom: 0.42,
    cloudTint: c('#fffaf0'),
    cloudShadow: c('#bab7d6'),
  },
  clearNoon: {
    name: 'High Noon',
    sunDirection: new THREE.Vector3(-0.14, 0.94, -0.31).normalize(),
    sunColor: c('#fffbe8'),
    sunIntensity: 3.5,
    skyTop: c('#1f6ecd'),
    skyMid: c('#6fbcf2'),
    skyHorizon: c('#e6f4f2'),
    hazeColor: c('#dff0f2'),
    hazeDensity: 0.00055,
    ambientSky: c('#a8d4ff'),
    ambientGround: c('#c2b79a'),
    ambientIntensity: 1.15,
    shadowTint: c('#4a5a9a'),
    exposure: 1.0,
    bloom: 0.3,
    cloudTint: c('#ffffff'),
    cloudShadow: c('#c6c6e0'),
  },
  emberSunset: {
    // Formerly a much louder preset: bloom 0.72 with exposure 1.1 pushed every
    // warm surface into a smear. Same hour of day, calmer grade — the drama
    // now comes from the low sun angle, not from the post stack.
    name: 'Ember Sunset',
    sunDirection: new THREE.Vector3(-0.9, 0.14, -0.4).normalize(),
    sunColor: c('#ff9d5c'),
    sunIntensity: 3.0,
    skyTop: c('#5c4a92'),
    skyMid: c('#c9628f'),
    skyHorizon: c('#ffc687'),
    hazeColor: c('#f2a08a'),
    hazeDensity: 0.0011,
    ambientSky: c('#a888cc'),
    ambientGround: c('#cc8a60'),
    ambientIntensity: 0.95,
    shadowTint: c('#5a3a80'),
    exposure: 1.04,
    bloom: 0.42,
    cloudTint: c('#ffd8b0'),
    cloudShadow: c('#8f5a96'),
  },
  stormBreak: {
    name: 'Storm Break',
    sunDirection: new THREE.Vector3(-0.5, 0.36, -0.79).normalize(),
    sunColor: c('#e8ecf0'),
    sunIntensity: 2.1,
    skyTop: c('#3f4a72'),
    skyMid: c('#6f7fa0'),
    skyHorizon: c('#c8cdd4'),
    hazeColor: c('#b8c0cc'),
    hazeDensity: 0.0022,
    ambientSky: c('#8f9dc0'),
    ambientGround: c('#8a8478'),
    ambientIntensity: 0.9,
    shadowTint: c('#3f4470'),
    exposure: 1.04,
    bloom: 0.5,
    cloudTint: c('#dfe4ea'),
    cloudShadow: c('#6a7090'),
  },
};

export const DEFAULT_TIME_OF_DAY = 'goldenAfternoon';

/** Surface identifiers shared by world, vehicle physics and FX. */
export const SURFACE = {
  ASPHALT: 0,
  DIRT: 1,
  GRASS: 2,
  SAND: 3,
  WOOD: 4,
  METAL: 5,
  WATER: 6,
  STONE: 7,
  RUMBLE: 8,
};

/** Per-surface driving + FX response. Consumed by vehicle.js and fx.js. */
export const SURFACE_PROPS = {
  [SURFACE.ASPHALT]: { grip: 1.0, rollDrag: 1.0, dustColor: COL.smokeMid, dustRate: 0.0, rumble: 0.02, skid: 1.0 },
  [SURFACE.DIRT]: { grip: 0.74, rollDrag: 1.35, dustColor: COL.dust, dustRate: 1.0, rumble: 0.35, skid: 0.5 },
  [SURFACE.GRASS]: { grip: 0.66, rollDrag: 1.7, dustColor: COL.grassMid, dustRate: 0.7, rumble: 0.28, skid: 0.35 },
  [SURFACE.SAND]: { grip: 0.58, rollDrag: 2.2, dustColor: COL.sand, dustRate: 1.3, rumble: 0.22, skid: 0.3 },
  [SURFACE.WOOD]: { grip: 0.9, rollDrag: 1.1, dustColor: COL.wood, dustRate: 0.15, rumble: 0.5, skid: 0.8 },
  [SURFACE.METAL]: { grip: 0.95, rollDrag: 0.95, dustColor: COL.smokeLight, dustRate: 0.0, rumble: 0.08, skid: 1.1 },
  [SURFACE.WATER]: { grip: 0.42, rollDrag: 3.0, dustColor: COL.waterFoam, dustRate: 1.6, rumble: 0.4, skid: 0.2 },
  [SURFACE.STONE]: { grip: 0.94, rollDrag: 1.05, dustColor: COL.rock, dustRate: 0.2, rumble: 0.3, skid: 0.9 },
  [SURFACE.RUMBLE]: { grip: 0.85, rollDrag: 1.2, dustColor: COL.curb, dustRate: 0.1, rumble: 1.0, skid: 0.7 },
};

/** Car paint sets — deliberately gouache, with a warm-to-cool two-tone. */
export const CAR_PAINTS = [
  { name: 'Lantern Red', base: '#e0473f', shade: '#8f2f4a', accent: '#ffd23f' },
  { name: 'Harbour Coral', base: '#ff7f6a', shade: '#b04a5f', accent: '#3fe0e8' },
  { name: 'Tidepool Teal', base: '#3f9e9a', shade: '#245a5f', accent: '#ffd23f' },
  { name: 'Skyline Blue', base: '#4a7fd4', shade: '#2f4a8f', accent: '#ffe6b0' },
  { name: 'Ember Magenta', base: '#ff4f9a', shade: '#8b2f6a', accent: '#b6f24a' },
  { name: 'Seaside Cream', base: '#f2e3c4', shade: '#b09a72', accent: '#e0473f' },
  { name: 'Dusk Violet', base: '#8b5cf6', shade: '#4a2f8f', accent: '#ffd23f' },
  { name: 'Meadow Lime', base: '#b6f24a', shade: '#4a7f2f', accent: '#ff4f9a' },
  { name: 'Harbour Slate', base: '#5c6a80', shade: '#33394d', accent: '#ff8a3d' },
  { name: 'Midnight Ink', base: '#3a3552', shade: '#221f36', accent: '#3fe0e8' },
  // OVERDRIVE HORIZON: touge-manga colours. Pale bodies get violet shadows (not grey),
  // dark bodies get a blue-violet lift, so the cel bands read like inked panels.
  { name: 'Panda White', base: '#f6f2ea', shade: '#8f8bb4', accent: '#1a1226' },
  { name: 'Touge Black', base: '#2b2740', shade: '#120e22', accent: '#ff4f9a' },
  { name: 'Sakura Pink', base: '#f7a8c4', shade: '#a45a96', accent: '#fdf6e6' },
  { name: 'Bayside Blue', base: '#2f6fe0', shade: '#1d2f8a', accent: '#ffd23f' },
  { name: 'Rising Orange', base: '#ff7a1a', shade: '#a2332f', accent: '#fdf6e6' },
  { name: 'Silver Streak', base: '#c3cbdc', shade: '#6a6f9a', accent: '#ff4f9a' },
  { name: 'Gilded Dawn', base: '#e8c35a', shade: '#9a5a2a', accent: '#fdf6e6' },   // legend reward
];

/**
 * Lerp two time-of-day presets. Used by the sky system for smooth transitions
 * and by powerplay events that briefly push the world toward emberSunset.
 */
export function lerpTimeOfDay(a, b, t, out = {}) {
  out.name = t < 0.5 ? a.name : b.name;
  out.sunDirection = (out.sunDirection || new THREE.Vector3())
    .copy(a.sunDirection).lerp(b.sunDirection, t).normalize();
  for (const key of ['sunColor', 'skyTop', 'skyMid', 'skyHorizon', 'hazeColor',
    'ambientSky', 'ambientGround', 'shadowTint', 'cloudTint', 'cloudShadow']) {
    out[key] = (out[key] || new THREE.Color()).copy(a[key]).lerp(b[key], t);
  }
  for (const key of ['sunIntensity', 'hazeDensity', 'ambientIntensity',
    'exposure', 'bloom']) {
    out[key] = a[key] + (b[key] - a[key]) * t;
  }
  return out;
}
