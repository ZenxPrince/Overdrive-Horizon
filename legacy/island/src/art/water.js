/**
 * STYLISED WATER — sea, river and rice paddies, painted rather than simulated.
 *
 * The target is a Kazuo Oga watercolour, not a game shader. Three ideas carry
 * the whole look and everything else in this file exists to serve them:
 *
 *  1. COLOUR IS BANDED BY DEPTH, NOT BY LIGHT. A baked field gives every
 *     fragment the true water depth and the signed distance to the coastline;
 *     depth is quantised into four flat sheets that shift HUE (jade → cyan →
 *     blue → indigo) rather than merely darkening. Band edges are displaced by
 *     noise so they read as a brush boundary, and they widen with distance so
 *     the far sea flattens into the haze instead of buzzing with detail.
 *
 *  2. THE FOAM IS A DISTANCE FIELD, NOT A SCROLLING TEXTURE. Two or three
 *     concentric painted lines ride the signed shore distance and advance and
 *     retreat on a wave phase that varies slowly ALONG the coast, so different
 *     stretches of beach surge out of step. Their width is broken up by the
 *     hand-painted `waterFoam` lace so every line has a dry-brush edge. Because
 *     the field is signed distance, the foam wraps sea stacks and headlands for
 *     free — there is no UV to go wrong.
 *
 *  3. HIGHLIGHTS ARE STROKES, NOT A SPECULAR LOBE. Long thin wind-aligned
 *     streaks and closed ripple contours, both quantised to hard edges, plus a
 *     small number of hard-edged glints toward the sun and one wide warm
 *     glitter band on the horizon. No normal-map sparkle field anywhere.
 *
 * The shading itself is `createToonMaterial` with two injections, so the water
 * shares the world's key light, shadow hue-shift, banding and aerial haze:
 * one injection paints the albedo before the cel ramp runs, the second adds
 * reflection, glints and foam after the ramp but BEFORE the haze, so distant
 * water dissolves into the sky with no hard line.
 *
 * The depth field is baked once from the heightfield with an exact Euclidean
 * distance transform, refined near the waterline by the analytic first-order
 * estimate `-h / |grad h|` — the EDT alone is only accurate to a cell, and the
 * foam needs sub-metre precision exactly where the EDT is worst.
 */

import * as THREE from 'three';
import { HEX, COL, TIME_OF_DAY, DEFAULT_TIME_OF_DAY } from './palette.js';
import { createToonMaterial } from './toon.js';
import { BUDGET, budget, Settings } from '../core/settings.js';
import { Tex } from '../core/assets.js';
import { makeRng, hash2, clamp, clamp01, lerp, smoothstep } from '../core/rng.js';

// ---------------------------------------------------------------------------
// Authored constants
// ---------------------------------------------------------------------------

const lin = (hex) => new THREE.Color(hex).convertSRGBToLinear();

/**
 * The depth palette. Deliberately a HUE walk, not a value walk: shallow water
 * over pale sand is a warm jade, the shelf is cyan, the drop-off is a saturated
 * cerulean and the abyss goes indigo-violet — the same cool-shadow rule the
 * rest of the game obeys, applied to distance-into-the-water instead of
 * distance-into-shadow.
 */
const SEA_COLORS = {
  sandy: lin('#79cfb0'),
  shallow: lin('#33b6bd'),
  mid: lin('#1a7fb2'),
  deep: lin('#134c80'),
  abyss: lin('#152f5e'),
};

/**
 * Cooler than the sea's shallows on purpose. A mountain river is snowmelt over
 * pale gravel — jade going straight to teal. An earlier pass ran the shallow
 * end through yellow-green and the channel read as pond algae, which is the one
 * colour that instantly makes water look stagnant.
 */
const RIVER_COLORS = {
  sandy: lin('#93d3bc'),
  shallow: lin('#48b8b2'),
  mid: lin('#25879c'),
  deep: lin('#175a7c'),
  abyss: lin('#134463'),
};

const PADDY_COLORS = {
  sandy: lin('#8ab88c'),
  shallow: lin('#6fb0a6'),
  mid: lin('#458a9a'),
  deep: lin('#2f6076'),
  abyss: lin('#264d63'),
};

/** Silt/mud read through shallow standing water. */
const BED_COLOR = lin('#6f7a48');
const FOAM_COLOR = lin(HEX.waterFoam);

/**
 * The farm valley, authored here rather than imported: `heightfield.js` owns
 * `ISLAND` but the contract does not export it across module lines, and the
 * paddy finder only needs a generous bounding corridor — the terraces
 * themselves are detected from the terrain, so an approximate corridor cannot
 * put a paddy in the wrong place, only fail to look for one.
 */
const VALLEY = { ax: -230, az: 380, bx: 170, bz: -520, halfWidth: 265 };

/**
 * The island's agricultural terrace riser, and how deep each tread is flooded.
 *
 * `PADDY_STEP` MUST match `ISLAND.valley.terraceStep` in heightfield.js — it is
 * the one number in this file that is not a free artistic choice. Quantising at
 * any other spacing slices the hillside into contour ribbons that cut across
 * the real treads, which is exactly what a mis-set value looks like: thin
 * stair-stepped strips of water lying at angles to the terrain.
 *
 * `PADDY_FLOOD` is large for a paddy (a real one is ankle deep) because the
 * heightfield carries ±2 m of band-limited grain on top of every tread. Water
 * at 20 cm would leave a rash of puddles; 2.3 m submerges the grain, still sits
 * ~3 m below the next riser, and the shader renders the depth as if it were
 * shallow so it never reads as a pond.
 */
const PADDY_STEP = 5.2;
const PADDY_FLOOD = 1.6;
const PADDY_MIN_CELLS = 55;

const FIELD_EXTENT = 1000;      // the baked field covers x,z ∈ [-1000, 1000]
const SEA_RADIUS = 9000;        // far enough that the rim is 100% haze
const SEA_NEAR_RADIUS = 1150;   // where the fine ring spacing gives way

const TAU = Math.PI * 2;

// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------

/**
 * Value noise + fbm. Prefixed `w` so it can never collide with toon.js, and
 * exported so a sky dome can be built from the same grain as the reflection.
 */
export const WATER_NOISE_GLSL = /* glsl */ `
float wHash12( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}
float wValue( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = wHash12( i );
  float b = wHash12( i + vec2( 1.0, 0.0 ) );
  float c = wHash12( i + vec2( 0.0, 1.0 ) );
  float d = wHash12( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}
float wFbm( vec2 p ) {
  float s = 0.0, a = 0.5;
  for ( int i = 0; i < 4; i++ ) {
    s += a * wValue( p );
    p = p * 2.03 + vec2( 11.3, 7.7 );
    a *= 0.5;
  }
  return s * 1.0667;
}
float wFbm2( vec2 p ) {
  return wValue( p ) * 0.62 + wValue( p * 2.07 + vec2( 5.1, 3.3 ) ) * 0.38;
}
/** One painted foam line: a stroke of width w centred on shore-distance c. */
float wFoamLine( float sd, float c, float w ) {
  return 1.0 - smoothstep( w * 0.42, w, abs( sd - c ) );
}
`;

/**
 * The painted sky, as a pure function.
 *
 * Exported so the water's fake reflection and any preview dome can be driven by
 * the SAME code — a reflection that disagrees with the sky above it is the
 * fastest way to make water look like a separate object pasted into the frame.
 * Three flat-ish sheets with soft joins, a warm band hugging the horizon and a
 * two-part sun (wide aureole + hard core).
 */
export const WATER_SKY_GLSL = /* glsl */ `
vec3 waterSkyColor( vec3 dir, vec3 top, vec3 mid, vec3 horizon, vec3 sunDir, vec3 sunCol ) {
  vec3 d = normalize( dir );
  float y = clamp( d.y, -1.0, 1.0 );
  float t = pow( clamp( y, 0.0, 1.0 ), 0.60 );
  vec3 c = mix( horizon, mid, smoothstep( 0.02, 0.33, t ) );
  c = mix( c, top, smoothstep( 0.33, 0.88, t ) );
  // The lens-warm horizon band. Narrow, and it must not wash the zenith.
  c = mix( c, horizon * 1.10, exp( -abs( y ) * 8.0 ) * 0.55 );
  float sd = max( dot( d, normalize( sunDir ) ), 0.0 );
  c += sunCol * pow( sd, 6.0 ) * 0.30;
  c += sunCol * smoothstep( 0.9972, 0.9990, sd ) * 1.8;
  // Below the horizon only the dome ever samples; keep it continuous.
  c = mix( horizon * 0.90, c, smoothstep( -0.16, 0.01, y ) );
  return c;
}
`;

const WATER_FRAG_PARS = /* glsl */ `
uniform float uWTime;
uniform sampler2D uWField;
uniform sampler2D uWFoamTex;
uniform float uWFieldScale;
uniform float uWFieldExtent;
uniform float uWFoamUv;
uniform vec3 uWSandy;
uniform vec3 uWShallow;
uniform vec3 uWMid;
uniform vec3 uWDeep;
uniform vec3 uWAbyss;
uniform vec3 uWFoamCol;
uniform vec3 uWBedCol;
uniform vec3 uWSkyTop;
uniform vec3 uWSkyMid;
uniform vec3 uWSkyHorizon;
uniform float uWReflect;
uniform float uWSkyGain;
uniform float uWSkyTint;
uniform float uWFresBase;
uniform float uWFresGain;
uniform float uWGlint;
uniform float uWSpecPow;
uniform float uWGlitter;
uniform float uWChop;
uniform float uWRunup;
uniform float uWRipple;
varying float vWWave;
varying vec4 vWA;
varying vec4 vWB;
` + WATER_NOISE_GLSL + WATER_SKY_GLSL;

const WATER_VERT_PARS = /* glsl */ `
uniform float uWTime;
uniform float uWFieldScale;
uniform float uWSwell;
#ifdef WATER_SEA
  uniform sampler2D uWField;
#else
  attribute vec4 aWaterA;
  attribute vec4 aWaterB;
#endif
varying float vWWave;
varying vec4 vWA;
varying vec4 vWB;
`;

/** Injected straight after toon.js materialises the world position. */
const WATER_VERT_BODY = /* glsl */ `
vWWave = 0.0;
vWA = vec4( 0.0 );
vWB = vec4( 1.0, 0.0, 0.0, 0.0 );
#ifdef WATER_SEA
{
  vec2 sp = toonWorld4.xz;
  vec2 fuv = sp * uWFieldScale + 0.5;
  // Deep by default: outside the baked field there is nothing but open ocean.
  float dep = 60.0;
  if ( fuv.x > 0.0 && fuv.x < 1.0 && fuv.y > 0.0 && fuv.y < 1.0 ) {
    // three compiles this as GLSL3 on WebGL2 and aliases texture2D → texture,
    // which is legal (lod 0) in a vertex shader; texture2DLod is not aliased.
    dep = texture2D( uWField, fuv ).g;
  }
  float t = uWTime * 0.62;
  float h = sin( sp.x * 0.047 + sp.y * 0.028 + t ) * 0.55
          + sin( sp.x * 0.019 - sp.y * 0.041 - t * 0.81 ) * 0.45
          + sin( sp.x * 0.113 - sp.y * 0.091 + t * 1.90 ) * 0.20;
  float near = 1.0 - smoothstep( 120.0, 620.0, length( cameraPosition - toonWorld4.xyz ) );
  h *= near;
  vWWave = h;
  // The swell must die before the shore or it would slide the painted
  // waterline back and forth against the sand.
  toonWorld4.y += h * uWSwell * smoothstep( 0.5, 7.0, dep );
}
#else
  vWA = aWaterA;
  vWB = aWaterB;
#endif
`;

/**
 * Injected after `<color_fragment>`: paints the water's ALBEDO (bands, strokes,
 * ripples, foam) and leaves the pieces the lighting pass needs in locals.
 */
const WATER_ALBEDO_GLSL = /* glsl */ `
// ===== SUNSET RUNNERS painted water =======================================
vec3  wP = vToonWorld;
vec3  wVd = normalize( cameraPosition - wP );
float wCam = length( cameraPosition - wP );
// Two detail envelopes. Everything high-frequency must be gone by the time a
// texel is smaller than a pixel or the sea boils; low-frequency band structure
// survives much further out.
float wFine = 1.0 - smoothstep( 70.0, 520.0, wCam );
float wMidD = 1.0 - smoothstep( 300.0, 2300.0, wCam );

vec2 wDirA = normalize( uWind.xy + vec2( 1e-5, 0.0 ) );
float wDepth = 6.0;
float wShore = 60.0;
float wSteep = 0.35;
float wFoam = 0.0;
float wAlpha = 1.0;
float wBed = 0.0;
float wReflMul = 1.0;

#ifdef WATER_SEA
{
  vec2 fuv = wP.xz * uWFieldScale + 0.5;
  vec4 fld = texture2D( uWField, clamp( fuv, vec2( 0.0015 ), vec2( 0.9985 ) ) );
  float rad = length( wP.xz );
  float outr = smoothstep( uWFieldExtent * 0.90, uWFieldExtent * 1.03, rad );
  wShore = mix( fld.r, 900.0, outr );
  wDepth = mix( fld.g, 60.0, outr );
  wSteep = fld.a;
}
#else
  wDepth = vWA.x;
  wShore = vWA.y;
  wSteep = 0.5;
#endif

// --- ripple gradient: three travelling sheets, analytic derivative ---------
vec2 wG = vec2( 0.0 );
{
  vec2 d1 = wDirA;
  vec2 d2 = normalize( wDirA + vec2( -wDirA.y, wDirA.x ) * 0.85 );
  vec2 d3 = normalize( wDirA - vec2( -wDirA.y, wDirA.x ) * 1.55 );
  float t = uWTime;
  float warp = ( wFbm( wP.xz * 0.013 ) - 0.5 ) * 9.0;
  float warp2 = ( wFbm( wP.xz * 0.041 + 5.0 ) - 0.5 ) * 5.0;
  // Each sheet is damped on its OWN wavelength. A 30 m swell still reads at a
  // kilometre; a 6 m chop is sub-pixel by 300 m and, left alone, turns the far
  // sea into a woven basket of aliasing. Damping the whole gradient uniformly
  // would either keep the fizz or flatten the swell — it has to be per-octave.
  wG += d1 * ( cos( dot( wP.xz, d1 ) * 0.21 + t * 1.05 + warp ) * 0.55 * 0.21 )
      * mix( 0.55, 1.0, wMidD );
  wG += d2 * ( cos( dot( wP.xz, d2 ) * 0.47 - t * 1.60 + warp * 1.7 ) * 0.28 * 0.47 )
      * mix( 0.14, 1.0, wFine );
  wG += d3 * ( cos( dot( wP.xz, d3 ) * 1.05 + t * 2.40 + warp2 ) * 0.13 * 1.05 )
      * mix( 0.02, 1.0, wFine );
  wG *= uWChop;
}
// Perturb the GEOMETRIC normal, so a near-vertical waterfall sheet still gets
// its ripples in the right plane.
vec3 wGeoN = normalize( ( vec4( normalize( vNormal ), 0.0 ) * viewMatrix ).xyz );
vec3 wN2 = normalize( wGeoN + vec3( -wG.x, 0.0, -wG.y ) );

// --- painted surface strokes ----------------------------------------------
vec2 wTanD = vec2( -wDirA.y, wDirA.x );
vec2 wSQ = vec2( dot( wP.xz, wDirA ), dot( wP.xz, wTanD ) );
float wStroke = 0.0;
{
  // Long, thin, wind-aligned: the frequency across the wind is ~13x the
  // frequency along it, which is what turns fbm into a brush drag. The absolute
  // scale matters as much as the ratio — an earlier pass used 120 m strokes and
  // they read as motion blur rather than as marks. A stroke has to be short
  // enough that you can see both of its ends.
  float s1 = wFbm( vec2( wSQ.x * 0.026 + uWTime * 0.085, wSQ.y * 0.34 ) );
  float k1 = smoothstep( 0.558, 0.586, s1 ) * ( 1.0 - smoothstep( 0.646, 0.688, s1 ) );
  float s2 = wFbm( vec2( wSQ.x * 0.072 - uWTime * 0.16, wSQ.y * 0.88 ) );
  float k2 = smoothstep( 0.586, 0.616, s2 ) * ( 1.0 - smoothstep( 0.688, 0.736, s2 ) );
  // A slow gate so the marks fall in DRIFTS with bare water between them. Without
  // it the strokes tile the whole surface evenly and the sea reads as brushed
  // metal — a painter leaves most of the sheet alone.
  float gate = smoothstep( 0.44, 0.66, wFbm( wSQ * vec2( 0.0042, 0.0115 ) + 9.0 ) );
  wStroke = clamp( k1 + k2 * 0.55, 0.0, 1.0 ) * gate * wMidD * uWRipple;
}
float wRings = 0.0;
{
  // Contour bands of a slowly warping field: closed painted rings, the mark a
  // brush leaves when water is disturbed. Cheaper and far more graphic than
  // any ring texture.
  float rn = wFbm( wP.xz * 0.042 + wDirA * uWTime * 0.30 );
  float fr = fract( rn * 4.4 - uWTime * 0.13 );
  wRings = ( smoothstep( 0.435, 0.472, fr ) - smoothstep( 0.520, 0.578, fr ) )
         * mix( 0.20, 1.0, wFine ) * wMidD * uWRipple;
}

vec3 wCol;

#ifdef WATER_SEA
{
  // Four flat sheets with NARROW joins. The joins are deliberately much thinner
  // than the bands they separate — a wide join is a gradient, and a gradient is
  // exactly what a painted sea does not have. They widen with distance so the
  // horizon settles into two or three sheets instead of a fizz of contours.
  float wide = 1.0 + smoothstep( 300.0, 2600.0, wCam ) * 2.2;
  // Jitter scaled by depth, so the shallow band edge wanders by centimetres and
  // the deep one by metres: a constant jitter would erase the shallow bands.
  float jit = ( wFbm( wP.xz * 0.0068 ) - 0.5 ) * 2.4 *
              ( 0.30 + 0.55 * sqrt( max( wDepth, 0.0 ) ) );
  float dq = max( wDepth + jit * mix( 0.35, 1.0, wMidD ), 0.0 );
  wCol = uWSandy;
  wCol = mix( wCol, uWShallow, smoothstep( 0.40 * wide, 0.85 * wide, dq ) );
  wCol = mix( wCol, uWMid,     smoothstep( 2.10 * wide, 2.95 * wide, dq ) );
  wCol = mix( wCol, uWDeep,    smoothstep( 6.60 * wide, 8.40 * wide, dq ) );
  wCol = mix( wCol, uWAbyss,   smoothstep( 18.0 * wide, 23.0 * wide, dq ) );

  // ---- the signature: concentric painted foam lines on the shore field ----
  float steep = clamp( wSteep, 0.0, 1.0 );
  float runup = uWRunup * mix( 1.45, 0.40, steep );
  // A phase that varies slowly ALONG the coast (the shore band is thin, so a
  // low-frequency field barely changes across it) — different beaches surge
  // out of step, which is what stops the whole island pulsing as one.
  float ph = wFbm( wP.xz * 0.0040 ) * 6.2831;
  float sw = sin( uWTime * 0.55 + ph ) * 0.62 + sin( uWTime * 0.33 + ph * 1.9 + 1.1 ) * 0.38;
  float adv = sw * 0.5 + 0.5;
  float e0 = adv * runup;

  // The break-up is the hand-painted waterFoam lace, not noise: real brush
  // lace has cell structure that fbm cannot fake.
  float lace = texture2D( uWFoamTex, wP.xz * uWFoamUv + vec2( 0.013, uWTime * 0.004 ) ).a;
  float lace2 = texture2D( uWFoamTex, wP.xz * uWFoamUv * 2.6 - vec2( uWTime * 0.010, 0.0 ) ).a;
  float brk = clamp( lace * 0.55 + lace2 * 0.45, 0.0, 1.0 );
  float wob = ( wFbm( wP.xz * 0.085 ) - 0.5 ) * 2.0;
  float wob2 = ( wFbm( wP.xz * 0.019 ) - 0.5 ) * 2.0;
  // Each line gets its OWN along-shore width modulator, taken to zero in
  // places. Killing the width is what a dry brush does; masking the brightness
  // instead just yields a grey line, which is why the earlier pass read as one
  // continuous soapy band.
  float g1 = smoothstep( 0.40, 0.58, wFbm( wP.xz * 0.026 + 3.7 ) * 0.6
                                    + wFbm( wP.xz * 0.105 + 1.1 ) * 0.4 );
  float g2 = smoothstep( 0.42, 0.60, wFbm( wP.xz * 0.034 - 8.1 ) * 0.6
                                    + wFbm( wP.xz * 0.140 - 2.3 ) * 0.4 );
  float g3 = smoothstep( 0.46, 0.64, wFbm( wP.xz * 0.021 + 17.3 ) * 0.6
                                    + wFbm( wP.xz * 0.088 + 6.5 ) * 0.4 );

  // 1) the surf itself: solid pigment from the waterline out, surging.
  float surfEdge = 0.45 + e0 * 0.60;
  float f = 1.0 - smoothstep( surfEdge - 0.35 - brk * 0.5, surfEdge + 0.25, wShore );
  f *= mix( 0.68, 1.0, brk );
  // 2) two or three painted lines further out, each a separate stroke — max(),
  //    not sum(), so they never accumulate into a wash.
  f = max( f, wFoamLine( wShore, e0 + 2.3 + wob2 * 1.3, ( 0.26 + brk * 0.80 ) * g1 ) * 0.95 );
  f = max( f, wFoamLine( wShore, e0 + 6.1 + wob2 * 2.1, ( 0.18 + brk * 0.60 ) * g2 ) * 0.66 );
  f = max( f, wFoamLine( wShore, e0 + 10.8 + wob2 * 2.8, ( 0.14 + brk * 0.42 ) * g3 ) * 0.38 );
  // 3) crest lace out in the open water so the sea is not bald between shores.
  f = max( f, smoothstep( 0.78, 1.02, vWWave ) * 0.22 * wFine
               * smoothstep( 1.2, 4.0, wDepth ) * brk );
  wFoam = clamp( f, 0.0, 1.0 );

  // Painted strokes and rings lighten toward foam, they do not "specular". Kept
  // deliberately weak: a stroke that carries a lot of white stops reading as a
  // mark ON blue water and starts reading as a hole THROUGH it.
  wCol = mix( wCol, mix( wCol, uWFoamCol, 0.30 ) * 1.05, wStroke * 0.52 );
  wCol = mix( wCol, mix( wCol, uWFoamCol, 0.16 ) * 1.06, wRings * 0.45 );
  // …and a matching DARK stroke. Gouache water is drawn with two brushes: the
  // pale crest and the cool trough right behind it. Only the pale one existed
  // before, which is why the sheet drifted milky instead of gaining contrast.
  wCol *= 1.0 - wRings * 0.10 - wStroke * 0.04;

  // A crisp painted waterline instead of a polygon intersection.
  float edgeJit = ( brk - 0.5 ) * 0.55 + wob * 0.22;
  wAlpha = smoothstep( 0.02, 0.55, wShore + edgeJit );
  wAlpha = max( wAlpha, wFoam * smoothstep( -0.15, 0.28, wShore + edgeJit ) );
}
#endif

#ifdef WATER_RIVER
{
  float hw = max( vWA.y, 0.4 );
  float rapids = vWA.z;
  float along = vWA.w;                       // metres travelled down the channel
  vec2 flow = normalize( vWB.xy + vec2( 1e-5, 0.0 ) );
  float lat = vWB.z;                         // -1 left bank .. +1 right bank
  wShore = ( 1.0 - abs( lat ) ) * hw;
  wDirA = flow;

  float wide = 1.0 + smoothstep( 120.0, 900.0, wCam ) * 1.4;
  float jit = ( wFbm( wP.xz * 0.055 ) - 0.5 ) * 0.85;
  float dq = wDepth + jit;
  wCol = uWSandy;
  wCol = mix( wCol, uWShallow, smoothstep( 0.25 * wide, 0.60 * wide, dq ) );
  wCol = mix( wCol, uWMid,     smoothstep( 1.10 * wide, 1.75 * wide, dq ) );
  wCol = mix( wCol, uWDeep,    smoothstep( 3.40 * wide, 4.60 * wide, dq ) );

  // The bed shows through the shallows — a river is never opaque at the edge.
  wBed = 1.0 - smoothstep( 0.10, 0.85, wDepth );

  // Everything is drawn in CHANNEL coordinates (across, downstream) rather than
  // world XZ. That is what makes the marks follow the water instead of sliding
  // through it, and it is the only way a near-vertical fall gets vertical
  // streaks instead of contour stripes.
  float speed = 2.2 + rapids * 16.0;
  float run = along + uWTime * speed;
  float lace = texture2D( uWFoamTex, vec2( lat * hw, -run ) * uWFoamUv * 1.8 ).a;

  // Standing waves: long in the flow direction, thin across it.
  float st = wFbm( vec2( lat * 3.4, run * 0.055 ) );
  float streak = smoothstep( 0.50, 0.57, st ) * ( 1.0 - smoothstep( 0.66, 0.75, st ) );

  // The fall proper: torn vertical ribbons, dense in the middle of the sheet
  // and shredding to spray at its edges.
  float fall = smoothstep( 0.55, 0.86, rapids );
  float tear = wFbm( vec2( lat * 13.0, run * 0.55 ) ) * 0.6
             + wFbm( vec2( lat * 31.0, run * 0.20 ) ) * 0.4;
  float ribs = smoothstep( 0.34, 0.56, tear );

  // Foam BUDGET. The failure mode of a stylised river is that every generous
  // term — standing waves, rapids, bank lace, the fall — maxes together and the
  // channel turns into a slab of cream with a green rim. So each term is gated
  // by the lace (which has real holes in it) and the whole thing is clamped
  // well under 1 outside the fall, leaving the depth palette in charge.
  float f = streak * ( 0.06 + rapids * 0.62 ) * ( 0.20 + 0.80 * lace );
  f = max( f, smoothstep( 0.42, 0.86, rapids ) * smoothstep( 0.30, 0.72, lace ) * 0.62 );
  // Never a solid slab: the mid-sheet is white, the flanks let the jade through.
  f = max( f, fall * mix( 0.30, 0.98, ribs ) * ( 1.0 - 0.45 * abs( lat ) ) );
  // Bank lace clinging to both edges — a hand's width, not a metre of margin.
  f = max( f, ( 1.0 - smoothstep( 0.0, 0.45 + rapids * 0.9, wShore ) )
               * ( 0.20 + 0.60 * lace ) );
  // High-frequency lace has to die with distance or the far channel is a strip
  // of aliasing speckle rather than a river.
  wFoam = clamp( f, 0.0, 1.0 ) * mix( 0.55, 1.0, wMidD );

  wCol = mix( wCol, mix( wCol, uWFoamCol, 0.30 ) * 1.08, streak * 0.45 );
  wCol = mix( wCol, uWBedCol, wBed * 0.40 );
  wAlpha = smoothstep( 0.0, 0.22, wDepth ) * 0.92 + 0.08;
  wAlpha = max( wAlpha, wFoam * 0.96 );
  // Feather the ribbon edge with the lace so the bank is a painted margin and
  // not the straight polygon boundary of a triangle strip.
  wAlpha *= smoothstep( 0.0, 0.55, wShore + ( lace - 0.5 ) * 0.7 );
  // Falling water is a veil, not a wall — you must read the cliff behind it.
  wAlpha *= 1.0 - fall * 0.30 * ( 0.35 + 0.65 * abs( lat ) );
  wReflMul = 0.75;
}
#endif

#ifdef WATER_PADDY
{
  float wall = vWA.z;
  float plot = vWA.w;
  vec2 rowd = normalize( vWB.xy + vec2( 1e-5, 0.0 ) );

  // A paddy is a mirror with a floor a foot underneath it. The water's own
  // colour barely matters — it is mud green seen through a sky.
  wCol = mix( uWSandy, uWShallow, smoothstep( 0.30, 1.20, wDepth ) );
  wCol = mix( wCol, uWMid, smoothstep( 1.20, 2.20, wDepth ) );
  wBed = 1.0 - smoothstep( 0.15, 1.60, wDepth );
  float silt = wFbm( wP.xz * 0.55 + plot * 31.0 ) * 0.5 + wFbm( wP.xz * 0.14 ) * 0.5;
  wCol = mix( wCol, uWBedCol * ( 0.75 + 0.5 * silt ), wBed * 0.72 );

  // Seedling rows, read as a tint through the water rather than as geometry.
  float row = fract( dot( wP.xz, rowd ) * 1.15 + plot * 7.0 );
  float rows = smoothstep( 0.34, 0.46, row ) * ( 1.0 - smoothstep( 0.54, 0.66, row ) );
  wCol = mix( wCol, mix( wCol, uWBedCol, 0.55 ), rows * 0.34 * wFine * ( 1.0 - wBed * 0.4 ) );

  // Still water: only the faintest breath of ripple, and it must not break the
  // reflection into noise.
  wStroke *= 0.22;
  wCol = mix( wCol, mix( wCol, uWFoamCol, 0.25 ), wStroke * 0.5 );

  // The rim: surface tension catching the light against the bund, plus the
  // dark reflected wall of the terrace above.
  float rim = 1.0 - smoothstep( 0.0, 0.45, wShore );
  wFoam = rim * 0.40 * ( 0.55 + 0.45 * wFbm( wP.xz * 1.7 ) );
  // The reflected terrace wall: a cool, wobbling band hugging the upslope bund.
  float refl = ( 1.0 - smoothstep( 0.4, 4.5, wShore ) ) * wall;
  refl *= 0.6 + 0.4 * wFbm( wP.xz * 0.9 + vec2( 0.0, uWTime * 0.12 ) );
  wCol = mix( wCol, uWBedCol * 0.55 + uWMid * 0.25, refl * 0.75 );
  // Real depth, not the clamped colour depth: this is what cuts the mud banks
  // out of the sheet wherever the terrain grain breaks the surface.
  wAlpha = smoothstep( 0.0, 0.30, vWB.w ) * 0.94;
  wAlpha = max( wAlpha, wFoam * smoothstep( -0.15, 0.25, vWB.w ) );
  // The plot is built on a cell grid; without a ragged feather its outline is a
  // staircase of 1.8 m steps, which is the one thing that would give it away.
  // The feather has to be several cells wide to actually hide the stair — a
  // 2.4 m ramp on a 1.8 m grid just softens each step individually and the
  // zig-zag survives. Two octaves of wobble at 3 m and 12 m break the remaining
  // straight runs into a bund line that looks walked-on.
  wAlpha *= smoothstep( 0.0, 3.4, wShore
                                + ( wFbm( wP.xz * 0.10 ) - 0.5 ) * 4.4
                                + ( wFbm( wP.xz * 0.38 ) - 0.5 ) * 2.0
                                + ( wFbm( wP.xz * 1.10 ) - 0.5 ) * 0.8 );
  wReflMul = 1.35 * ( 1.0 - refl * 0.8 );
}
#endif

diffuseColor.rgb *= wCol;
diffuseColor.a *= clamp( wAlpha, 0.0, 1.0 );
// ===== end painted water ==================================================
`;

/**
 * Injected immediately after the cel ramp produces `toonLit` and BEFORE the
 * aerial haze, so reflection, glints and foam all recede into the sky properly.
 */
const WATER_LIGHT_GLSL = /* glsl */ `
{
  vec3 base = toonLit;

  // --- fake planar reflection ---------------------------------------------
  // Sampling the sky FUNCTION rather than a render target: cheaper, always in
  // sync with the dome, and it can be quantised into painted sheets, which a
  // real reflection can never be without looking like a broken mirror.
  // How much of the CHOP the reflection is allowed to see, faded out with
  // distance. At a grazing angle the fresnel term goes as the fourth power, so
  // a 30 cm ripple 500 m away swings the reflection from dark to bright inside
  // a few pixels and the far sea reads as corduroy. Past the near field the
  // reflection has to come off the flat plane; the depth bands, the strokes and
  // the glitter road carry the distance instead.
  vec3 nRefl = normalize( mix( wGeoN, wN2, 0.45 * mix( 0.10, 1.0, wFine ) ) );
  vec3 Rv = reflect( -wVd, nRefl );
  Rv.y = max( Rv.y, 0.012 );
  vec3 skyc = waterSkyColor( Rv, uWSkyTop, uWSkyMid, uWSkyHorizon, wL, sunCol );
  // The reflection is seen THROUGH the water's own pigment. Multiplying the sky
  // by the band colour's chroma (its hue and saturation at unit luminance) keeps
  // the reflection's VALUE — so the sheet still brightens toward the horizon —
  // while refusing to let it bleach the hue away. Without this the fresnel wash
  // turns every shallow into the same milk-cream and the depth bands, which are
  // the entire point of the palette, stop reading at all.
  float wLum = max( dot( wCol, vec3( 0.2126, 0.7152, 0.0722 ) ), 0.02 );
  skyc *= mix( vec3( 1.0 ), wCol / wLum, uWSkyTint );
  float fres = pow( 1.0 - clamp( dot( nRefl, wVd ), 0.0, 1.0 ), 4.0 );
  fres = uWFresBase + ( uWFresGain - uWFresBase ) * fres;
  fres = toonBand( fres, 2.0, 0.16 );
  base = mix( base, skyc * uWSkyGain, clamp( fres * uWReflect * wReflMul, 0.0, 1.0 ) );

  // --- a handful of hard-edged glints -------------------------------------
  // A Blinn power is the wrong tool here: on a near-flat sheet under a 30° sun,
  // pow(N·H, 500) is exactly zero everywhere and you get no glints at all. What
  // actually makes a sun path is the small fraction of ripple facets whose
  // normal lands within a couple of degrees of the half-vector, so we test that
  // angle directly. Widening the window with distance both merges the glints
  // into the classic broad glitter road AND is the anti-aliasing.
  vec3 Hh = normalize( wL + wVd );
  float ndh = clamp( dot( wN2, Hh ), 0.0, 1.0 );
  float gw = ( 1.0 / uWSpecPow ) * ( 1.0 + ( 1.0 - wFine ) * 5.0 + ( 1.0 - wMidD ) * 16.0 );
  float glint = smoothstep( 1.0 - 2.4 * gw, 1.0 - 0.45 * gw, ndh );
  // Twinkle mask: without it the glints form a continuous sheen, which is the
  // photographic look we are specifically avoiding.
  float tw = wFbm2( wP.xz * 1.15 + vec2( uWTime * 0.62, -uWTime * 0.47 ) );
  glint *= mix( 0.08, 1.0, smoothstep( 0.42, 0.72, tw ) );
  // Only the near field: past ~150 m the screen-space glitter road below is the
  // better-behaved term, and running both produces a double sun path.
  base += sunCol * glint * uWGlint * mix( 0.25, 1.0, wFine );

  // --- the glitter road ----------------------------------------------------
  // The wedge of broken light lying between the viewer and the sun. Built in a
  // PERSPECTIVE-NORMALISED frame — along-sun distance goes through a log and
  // across-sun offset is divided by it — so one dash occupies roughly the same
  // number of pixels whether it is 8 m or 800 m away. That is what a painter
  // does (marks get denser, not smaller, toward the horizon) and it is also a
  // free anti-aliasing: the strokes cannot alias if they never shrink.
  {
    vec2 saz = normalize( wL.xz + vec2( 1e-5, 0.0 ) );
    vec2 rel = wP.xz - cameraPosition.xz;
    float along = dot( rel, saz );
    float across = dot( rel, vec2( -saz.y, saz.x ) );
    float dcam = max( along, 2.0 );
    // sx and sy are proportional to screen x and screen y-below-the-horizon for
    // any point on a horizontal sheet. Drawing the glitter in THESE coordinates
    // instead of in metres is the whole trick: a dash then occupies a fixed
    // number of pixels at every distance, so the road gets denser toward the
    // horizon (which is what it does in life, and what a painter draws) instead
    // of shrinking into an aliasing fizz. A world-space stroke cannot do this —
    // it is either a blob up close or a shimmer far away.
    // It is also the physically honest frame: the sun path is anchored to the
    // observer, not to the water, and it slides along the sea as you move.
    float sy = max( cameraPosition.y - wP.y, 0.02 ) / dcam;
    float sx = across / dcam;
    // A wedge, narrow at the horizon and flaring toward the viewer.
    float halfSx = 0.038 + sy * 0.42;
    float inPath = exp( -pow( abs( sx ) / halfSx, 2.4 ) ) * step( 0.5, along );
    // Wide across, thin vertically: a glint reads as a short horizontal stroke.
    float dn = wFbm2( vec2( sx * 58.0, sy * 430.0 + uWTime * 0.85 ) ) * 0.62
             + wFbm2( vec2( sx * 151.0, sy * 1180.0 - uWTime * 1.4 ) ) * 0.38;
    float dash = smoothstep( 0.505, 0.545, dn ) * ( 1.0 - smoothstep( 0.655, 0.705, dn ) );
    // Sparse in the foreground where individual facets are metres wide, packed
    // toward the horizon where thousands of them fall in one pixel row.
    dash *= mix( 0.16, 1.0, 1.0 - smoothstep( 0.008, 0.055, sy ) );
    float graze = pow( 1.0 - clamp( abs( wVd.y ), 0.0, 1.0 ), 2.2 );
    // The wide warm wash the dashes sit in — without it the road is confetti.
    float wash = inPath * graze * ( 0.07 + 0.30 * smoothstep( 0.055, 0.006, sy ) );
    base += sunCol * uWGlitter * ( wash + dash * inPath * graze * 1.05 );
  }

  // --- foam last: it is pigment sitting ON the water ----------------------
  vec3 foamLit = uWFoamCol * ( amb * 1.05 + sunCol * 0.78 );
  base = mix( base, foamLit, clamp( wFoam, 0.0, 1.0 ) );

  toonLit = base;
}
`;

// ---------------------------------------------------------------------------
// Exact Euclidean distance transform (Felzenszwalb & Huttenlocher)
// ---------------------------------------------------------------------------

function edt1d(f, d, v, zz, n) {
  let k = 0;
  v[0] = 0;
  zz[0] = -Infinity;
  zz[1] = Infinity;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= zz[k]) {
      k--;
      s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    zz[k] = s;
    zz[k + 1] = Infinity;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (zz[k + 1] < q) k++;
    const dx = q - v[k];
    d[q] = dx * dx + f[v[k]];
  }
}

/** In-place squared-distance transform of a seed grid (0 = seed, INF = free). */
function edt2d(grid, w, h) {
  const n = Math.max(w, h);
  const f = new Float64Array(n);
  const d = new Float64Array(n);
  const v = new Int32Array(n + 1);
  const zz = new Float64Array(n + 2);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) f[x] = grid[row + x];
    edt1d(f, d, v, zz, w);
    for (let x = 0; x < w; x++) grid[row + x] = d[x];
  }
  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) f[y] = grid[y * w + x];
    edt1d(f, d, v, zz, h);
    for (let y = 0; y < h; y++) grid[y * w + x] = d[y];
  }
}

// ---------------------------------------------------------------------------
// Module scratch — nothing below allocates per frame
// ---------------------------------------------------------------------------

const _sv = new THREE.Vector3();
const _sv2 = new THREE.Vector3();
const _skyTop = new THREE.Color();
const _skyMid = new THREE.Color();
const _skyHor = new THREE.Color();

// ===========================================================================

export class WaterSystem {
  /**
   * @param {object} o
   * @param {THREE.Object3D} o.scene       parent to attach to
   * @param {THREE.WebGLRenderer} [o.renderer]
   * @param {object} [o.heightfield]       Heightfield (optional — degrades to a bare sea)
   * @param {string} [o.quality]           quality tier name
   * @param {object} [o.particles]         ParticleSystem, if it exists yet
   */
  constructor({ scene, renderer, heightfield, quality, particles, camera, network = null } = {}) {
    this.scene = scene || null;
    this.renderer = renderer || null;
    this.hf = heightfield || null;
    // Roads win over water: a flooded carriageway is the most
    // immersion-breaking thing on this island, so paddy levels and the
    // river surface are masked out of every road corridor.
    this._network = network || null;
    this._roadProbe = {};
    this.camera = camera || null;
    this.particles = particles || null;
    this.quality = quality || null;
    this.B = (quality && BUDGET[quality]) || budget();
    this.rng = makeRng('water');

    this.root = new THREE.Group();
    this.root.name = 'water';
    if (this.scene) this.scene.add(this.root);

    this.time = 0;
    this._materials = [];
    this._geometries = [];
    this._disposed = false;

    /** Named world positions the preview/debug pages frame their shots on. */
    this.anchors = {};

    const tier = quality || 'high';
    this._res = tier === 'low' ? 384 : tier === 'medium' ? 512 : 768;
    this._reflect = this.B.waterReflect ? 1.0 : 0.5;

    this.foamTex = Tex.get('waterFoam');
    this._foamUv = 1 / ((this.foamTex.userData.tileMeters || 6) * 0.55);

    this._bakeField();
    this._buildSea();
    this._buildRiver();
    this._buildPaddies();
    this._buildRings();

    this._syncSky(TIME_OF_DAY[DEFAULT_TIME_OF_DAY]);
  }

  // -------------------------------------------------------------------------
  // The depth / shoreline field
  // -------------------------------------------------------------------------

  /**
   * Bake (signed shore distance, depth, land height, shore steepness) into one
   * half-float RGBA texture.
   *
   * Near the waterline the EDT is replaced by `-h / |grad h|`, the first-order
   * distance to the zero crossing of the height field. That estimate is exact
   * for a linear beach and stays sub-metre for 15-20 m out, which is precisely
   * the range the foam lines live in and precisely where a 2.6 m EDT grid is
   * useless.
   */
  _bakeField() {
    const R = this._res;
    const ext = FIELD_EXTENT;
    const cell = (ext * 2) / (R - 1);
    this._fieldExtent = ext;
    this._fieldRes = R;
    this._fieldCell = cell;

    const hgt = new Float32Array(R * R);
    const hf = this.hf;
    for (let k = 0; k < R; k++) {
      const z = -ext + k * cell;
      const row = k * R;
      for (let i = 0; i < R; i++) {
        const x = -ext + i * cell;
        hgt[row + i] = hf ? hf.height(x, z) : -20;
      }
    }

    // Two seeded grids → exact distance to land and exact distance to water.
    const INF = 1e12;
    const toLand = new Float64Array(R * R);
    const toSea = new Float64Array(R * R);
    for (let i = 0; i < R * R; i++) {
      const land = hgt[i] > 0;
      toLand[i] = land ? 0 : INF;
      toSea[i] = land ? INF : 0;
    }
    edt2d(toLand, R, R);
    edt2d(toSea, R, R);

    const data = new Uint16Array(R * R * 4);
    const half = THREE.DataUtils.toHalfFloat;
    for (let k = 0; k < R; k++) {
      const row = k * R;
      const km = k > 0 ? k - 1 : 0;
      const kp = k < R - 1 ? k + 1 : R - 1;
      for (let i = 0; i < R; i++) {
        const idx = row + i;
        const im = i > 0 ? i - 1 : 0;
        const ip = i < R - 1 ? i + 1 : R - 1;
        const gx = (hgt[row + ip] - hgt[row + im]) / ((ip - im) * cell);
        const gz = (hgt[kp * R + i] - hgt[km * R + i]) / ((kp - km) * cell);
        const gm = Math.sqrt(gx * gx + gz * gz);

        const h = hgt[idx];
        // Half-cell bias removal: a binary EDT measures centre-to-centre.
        const dE = (h > 0 ? -Math.sqrt(toSea[idx]) : Math.sqrt(toLand[idx])) * cell
          - Math.sign(h > 0 ? -1 : 1) * cell * 0.5;
        const dA = -h / Math.max(gm, 0.030);
        const t = smoothstep(4.0, 22.0, Math.abs(dE));
        let sd = lerp(dA, dE, t);
        if (!Number.isFinite(sd)) sd = dE;
        sd = clamp(sd, -140, 140);

        const o = idx * 4;
        data[o] = half(sd);
        data[o + 1] = half(clamp(-h, 0, 60));
        data[o + 2] = half(clamp(h, 0, 40));
        data[o + 3] = half(clamp01(gm * 1.9));
      }
    }

    const tex = new THREE.DataTexture(data, R, R, THREE.RGBAFormat, THREE.HalfFloatType);
    tex.name = 'waterField';
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.generateMipmaps = false;
    tex.colorSpace = THREE.NoColorSpace;
    tex.needsUpdate = true;
    this.fieldTex = tex;
  }

  // -------------------------------------------------------------------------
  // Material
  // -------------------------------------------------------------------------

  /**
   * A cel-shaded water material of one of four flavours. Built on
   * `createToonMaterial` and then chained through a second `onBeforeCompile`
   * so shadows, instancing and the shared light rig all survive; the toon
   * program cache key is overridden because two water flavours can share an
   * identical toon option signature while compiling to different code.
   */
  _makeMaterial(kind, opts = {}) {
    const pal = opts.palette || SEA_COLORS;
    const mat = createToonMaterial({
      color: 0xffffff,
      steps: 1,
      bandSoft: 0.16,
      wrap: 0.35,
      wrapGlow: 0.10,
      rimStrength: 0.0,
      specular: 0,
      shadeDark: 0.55,
      shadeSat: 1.50,
      shadeTint: 0.60,
      shadowDepth: 0.20,
      ditherAmount: 0.020,
      transparent: true,
      depthWrite: true,
      fog: false,
      cache: false,
      receiveHaze: true,
    });

    const u = {
      uWTime: { value: 0 },
      uWField: { value: this.fieldTex },
      uWFoamTex: { value: this.foamTex },
      uWFieldScale: { value: 1 / (this._fieldExtent * 2) },
      uWFieldExtent: { value: this._fieldExtent },
      uWFoamUv: { value: this._foamUv },
      uWSandy: { value: pal.sandy.clone() },
      uWShallow: { value: pal.shallow.clone() },
      uWMid: { value: pal.mid.clone() },
      uWDeep: { value: pal.deep.clone() },
      uWAbyss: { value: pal.abyss.clone() },
      uWFoamCol: { value: FOAM_COLOR.clone() },
      uWBedCol: { value: (opts.bed || BED_COLOR).clone() },
      uWSkyTop: { value: new THREE.Color() },
      uWSkyMid: { value: new THREE.Color() },
      uWSkyHorizon: { value: new THREE.Color() },
      uWReflect: { value: opts.reflect === undefined ? this._reflect : opts.reflect },
      uWSkyGain: { value: opts.skyGain === undefined ? 0.62 : opts.skyGain },
      uWSkyTint: { value: opts.skyTint === undefined ? 0.45 : opts.skyTint },
      uWFresBase: { value: opts.fresBase === undefined ? 0.03 : opts.fresBase },
      uWFresGain: { value: opts.fresGain === undefined ? 0.50 : opts.fresGain },
      uWGlint: { value: opts.glint === undefined ? 2.30 : opts.glint },
      uWSpecPow: { value: opts.specPow === undefined ? 480.0 : opts.specPow },
      uWGlitter: { value: opts.glitter === undefined ? 0.55 : opts.glitter },
      uWChop: { value: opts.chop === undefined ? 1.0 : opts.chop },
      uWRunup: { value: opts.runup === undefined ? 4.6 : opts.runup },
      uWRipple: { value: opts.ripple === undefined ? 1.0 : opts.ripple },
      uWSwell: { value: opts.swell === undefined ? 0.0 : opts.swell },
    };

    const define = 'WATER_' + kind.toUpperCase();
    mat.defines[define] = '';
    mat.name = 'water:' + kind;

    const baseCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader) => {
      baseCompile(shader);
      Object.assign(shader.uniforms, u);

      let v = WATER_VERT_PARS + shader.vertexShader;
      v = replaceOnce(v, 'vec4 toonWorld4 = modelMatrix * mvPosition;',
        'vec4 toonWorld4 = modelMatrix * mvPosition;\n' + WATER_VERT_BODY, 'vertex anchor');
      shader.vertexShader = v;

      let f = WATER_FRAG_PARS + shader.fragmentShader;
      f = replaceOnce(f, '#include <color_fragment>',
        '#include <color_fragment>\n' + WATER_ALBEDO_GLSL, 'albedo anchor');
      f = replaceOnce(f, 'vec3 toonLit = albedoBanded * ( amb + sunCol * band );',
        'vec3 toonLit = albedoBanded * ( amb + sunCol * band );\n' + WATER_LIGHT_GLSL,
        'light anchor');
      shader.fragmentShader = f;
    };
    mat.customProgramCacheKey = () => 'sunsetWater|' + kind;

    // NO polygon offset. A slope-scaled offset on a plane seen at a grazing
    // angle is enormous — it shoves the whole near sea behind the sea bed. The
    // waterline is cut by the signed-distance alpha ramp instead, which removes
    // the near-coplanar band before the depth buffer ever has to arbitrate it.
    mat.polygonOffset = false;

    mat.userData.waterUniforms = u;
    this._materials.push(mat);
    return mat;
  }

  _syncSky(preset) {
    const p = preset || TIME_OF_DAY[DEFAULT_TIME_OF_DAY];
    _skyTop.copy(p.skyTop || COL.skyZenith);
    _skyMid.copy(p.skyMid || COL.skyMid);
    _skyHor.copy(p.skyHorizon || COL.skyHorizon);
    for (const m of this._materials) {
      const u = m.userData.waterUniforms;
      if (!u) continue;
      u.uWSkyTop.value.copy(_skyTop);
      u.uWSkyMid.value.copy(_skyMid);
      u.uWSkyHorizon.value.copy(_skyHor);
    }
  }

  // -------------------------------------------------------------------------
  // The sea
  // -------------------------------------------------------------------------

  /**
   * A radial disc, densest where the coastline is and stretching to 9 km so the
   * rim is fully absorbed by the haze — the sea must never end in a visible
   * edge against the sky.
   */
  _buildSea() {
    const tier = this.quality || 'high';
    const rings = tier === 'low' ? 90 : tier === 'medium' ? 120 : 156;
    const segs = tier === 'low' ? 120 : tier === 'medium' ? 160 : 200;

    const vcount = (rings + 1) * (segs + 1);
    const pos = new Float32Array(vcount * 3);
    const nrm = new Float32Array(vcount * 3);
    const idx = new Uint32Array(rings * segs * 6);

    let p = 0;
    for (let ri = 0; ri <= rings; ri++) {
      const t = ri / rings;
      const r = seaRadius(t);
      for (let si = 0; si <= segs; si++) {
        const a = (si / segs) * TAU;
        pos[p * 3] = Math.cos(a) * r;
        pos[p * 3 + 1] = 0;
        pos[p * 3 + 2] = Math.sin(a) * r;
        nrm[p * 3 + 1] = 1;
        p++;
      }
    }
    let q = 0;
    for (let ri = 0; ri < rings; ri++) {
      for (let si = 0; si < segs; si++) {
        const a = ri * (segs + 1) + si;
        const b = a + segs + 1;
        // Wound so the face normal is +Y: with x=cos θ, z=sin θ, increasing θ
        // runs clockwise when seen from above, so the naive order faces down
        // and the whole sea vanishes under back-face culling.
        idx[q++] = a; idx[q++] = a + 1; idx[q++] = b;
        idx[q++] = a + 1; idx[q++] = b + 1; idx[q++] = b;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), SEA_RADIUS);
    this._geometries.push(geo);

    const mat = this._makeMaterial('sea', {
      palette: SEA_COLORS,
      swell: 0.26,
      runup: 3.6,
      // The fresnel wash is the single biggest threat to the depth palette, so
      // it is kept low and what does get through is tinted by the water itself.
      fresGain: 0.34,
      skyGain: 0.58,
      skyTint: 0.52,
      glitter: 1.15,
      chop: 1.0,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'sea';
    mesh.receiveShadow = true;
    mesh.castShadow = false;
    mesh.frustumCulled = false;
    mesh.renderOrder = 1;
    this.root.add(mesh);
    this.sea = mesh;
  }

  // -------------------------------------------------------------------------
  // The river
  // -------------------------------------------------------------------------

  /**
   * Follow the channel the heightfield already cut. The surface is dropped
   * below the authored bank line and then forced to stay above the real bed;
   * the wetted half-width is MEASURED by marching out from the centreline until
   * the terrain rises through the surface, which is the only way to guarantee
   * the ribbon never floats over a bank or vanishes into one.
   */
  _buildRiver() {
    // Off by default — see Settings.riverWater. The generated surface is
    // wider than the carved channel and floats above the valley floor.
    if (!Settings.get('riverWater', false)) {
      this._riverStations = null;
      this.riverStations = [];
      return;
    }

    const hf = this.hf;
    const src = hf && hf.riverPath;
    if (!src || src.length < 12) return;

    const m = src.length / 3;
    const PER = 9;                       // stations per authored segment
    const N = (m - 1) * PER + 1;
    const st = [];

    for (let i = 0; i < N; i++) {
      const g = Math.min(i / PER, m - 1.0001);
      const s = Math.floor(g);
      const t = g - s;
      // Catmull-Rom in plan, linear in height: a spline through the 24 m
      // waterfall step would overshoot and lift the lip off the cliff.
      const x = crom(src, s, 0, t, m);
      const z = crom(src, s, 2, t, m);
      const yTop = lerp(src[s * 3 + 1], src[(s + 1) * 3 + 1], t);
      const u = g / (m - 1);
      const authHW = lerp(5.0, 21.0, Math.pow(u, 0.75));
      const authD = lerp(1.4, 6.4, Math.pow(u, 0.8));
      st.push({ x, z, yTop, u, authHW, authD, y: 0, hwL: 0, hwR: 0, dx: 0, dz: 0, rap: 0 });
    }

    // Tangents.
    for (let i = 0; i < N; i++) {
      const a = st[Math.max(0, i - 1)];
      const b = st[Math.min(N - 1, i + 1)];
      let dx = b.x - a.x, dz = b.z - a.z;
      const l = Math.hypot(dx, dz) || 1;
      st[i].dx = dx / l;
      st[i].dz = dz / l;
    }

    // Surface height. Anchored to the REAL bed, not to the authored bank line:
    // the channel is stamped with a smooth-min, so wherever the terrain was
    // already lower than the authored profile the bed sits well below it, and a
    // surface derived from the bank line ends up as a glass shelf floating over
    // the hillside. Bed + a shallow depth can never do that.
    let prevY = Infinity;
    for (let i = 0; i < N; i++) {
      const s = st[i];
      const bed = hf.height(s.x, s.z);
      s.bed = bed;
      let y = bed + clamp(s.authD * 0.55, 0.30, 2.10);
      // Monotone descent, but never at the cost of dropping under the bed.
      if (y > prevY) y = Math.max(prevY, bed + 0.12);
      prevY = y;
      s.y = y;
    }

    // Slope → rapids. Smoothed, because a single steep station reads as a glitch.
    for (let i = 0; i < N; i++) {
      const a = st[Math.max(0, i - 1)];
      const b = st[Math.min(N - 1, i + 1)];
      const ds = Math.hypot(b.x - a.x, b.z - a.z) || 1;
      st[i].rawSlope = Math.max(0, (a.y - b.y) / ds);
    }
    for (let i = 0; i < N; i++) {
      let acc = 0, wsum = 0;
      for (let j = -2; j <= 2; j++) {
        const q = st[clamp(i + j, 0, N - 1)];
        const w = 1 - Math.abs(j) / 3;
        acc += q.rawSlope * w; wsum += w;
      }
      st[i].rap = clamp01((acc / wsum) * 1.35);
    }

    // Measured wetted width, per side.
    for (let i = 0; i < N; i++) {
      const s = st[i];
      const nx = -s.dz, nz = s.dx;
      const cap = s.authHW * 1.5;
      s.hwL = marchBank(hf, s.x, s.z, -nx, -nz, s.y, cap);
      s.hwR = marchBank(hf, s.x, s.z, nx, nz, s.y, cap);
      // Reaching the cap means no bank was found — the surface is spilling over
      // open ground. Pull the sheet in rather than letting it shelf outward.
      if (s.hwL >= cap - 1e-3) s.hwL = s.authHW * 0.85;
      if (s.hwR >= cap - 1e-3) s.hwR = s.authHW * 0.85;
      if (s.rap > 0.45) {
        // On a fall the perpendicular march is meaningless — it either stops at
        // once on the chute wall or runs out over open air. Pin the sheet to the
        // authored channel width so it can neither vanish nor become a slab.
        const w = s.authHW * lerp(0.62, 0.42, clamp01((s.rap - 0.45) / 0.55));
        s.hwL = w; s.hwR = w;
      } else {
        const floor = s.authHW * 0.22;
        s.hwL = Math.max(s.hwL, floor);
        s.hwR = Math.max(s.hwR, floor);
      }
    }
    // A hard width step between a fall station and its neighbour reads as a
    // torn sheet, so run a small box blur over the widths.
    for (let pass = 0; pass < 2; pass++) {
      const L = st.map((s) => s.hwL), R = st.map((s) => s.hwR);
      for (let i = 1; i < N - 1; i++) {
        st[i].hwL = (L[i - 1] + L[i] * 2 + L[i + 1]) * 0.25;
        st[i].hwR = (R[i - 1] + R[i] * 2 + R[i + 1]) * 0.25;
      }
    }

    // Trim the mouth: below this the bay's sea plane owns the water.
    let last = N - 1;
    while (last > 4 && st[last].y < 0.45) last--;
    const used = st.slice(0, last + 1);
    if (used.length < 6) return;

    const LAT = 7;
    const vn = used.length * LAT;
    const pos = new Float32Array(vn * 3);
    const nrm = new Float32Array(vn * 3);
    const wa = new Float32Array(vn * 4);
    const wb = new Float32Array(vn * 4);
    const idx = new Uint32Array((used.length - 1) * (LAT - 1) * 6);

    // Arc length along the channel, so the shader can scroll marks downstream
    // in real metres rather than in a normalised parameter that stretches.
    let run = 0;
    for (let i = 0; i < used.length; i++) {
      const s = used[i];
      if (i > 0) run += Math.hypot(s.x - used[i - 1].x, s.z - used[i - 1].z);
      const nx = -s.dz, nz = s.dx;
      // Fade the last few stations out so the river dissolves into the bay.
      const tailFade = clamp01((used.length - 1 - i) / 6);
      for (let j = 0; j < LAT; j++) {
        const f = (j / (LAT - 1)) * 2 - 1;
        const hw = f < 0 ? s.hwL : s.hwR;
        const off = f * hw;
        const x = s.x + nx * off;
        const z = s.z + nz * off;
        const vi = i * LAT + j;
        pos[vi * 3] = x;
        pos[vi * 3 + 1] = s.y;
        pos[vi * 3 + 2] = z;
        wa[vi * 4] = Math.max(0.02, s.y - hf.height(x, z));
        wa[vi * 4 + 1] = hw;
        wa[vi * 4 + 2] = s.rap * (0.35 + 0.65 * tailFade);
        wa[vi * 4 + 3] = run;
        wb[vi * 4] = s.dx;
        wb[vi * 4 + 1] = s.dz;
        wb[vi * 4 + 2] = f;
        wb[vi * 4 + 3] = 0;
      }
    }
    let q = 0;
    for (let i = 0; i < used.length - 1; i++) {
      for (let j = 0; j < LAT - 1; j++) {
        const a = i * LAT + j;
        const b = a + LAT;
        // Lateral runs along the LEFT-hand perpendicular, so this order is the
        // one that puts the face normal up rather than into the river bed.
        idx[q++] = a; idx[q++] = a + 1; idx[q++] = b;
        idx[q++] = a + 1; idx[q++] = b + 1; idx[q++] = b;
      }
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('aWaterA', new THREE.BufferAttribute(wa, 4));
    geo.setAttribute('aWaterB', new THREE.BufferAttribute(wb, 4));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    geo.computeVertexNormals();
    geo.computeBoundingSphere();
    this._geometries.push(geo);

    const mat = this._makeMaterial('river', {
      palette: RIVER_COLORS,
      bed: lin('#7a7148'),
      runup: 1.2,
      skyTint: 0.40,
      glitter: 0.35,
      glint: 1.15,
      specPow: 380,
      chop: 1.5,
      skyGain: 0.62,
      fresGain: 0.55,
      ripple: 0.8,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'river';
    mesh.receiveShadow = true;
    mesh.renderOrder = 3;
    this.root.add(mesh);
    this.river = mesh;
    this._riverStations = used;
    /** Public for debug/preview framing: {x,y,z,dx,dz,hwL,hwR,rap,u} per station. */
    this.riverStations = used;

    // The plume where the river leaves the ridge: the single biggest step down.
    let fallI = 0;
    let bestDrop = -1;
    for (let i = 1; i < used.length; i++) {
      const d = used[i - 1].y - used[i].y;
      if (d > bestDrop) { bestDrop = d; fallI = i; }
    }
    if (bestDrop > 2.0) {
      const s = used[Math.min(fallI + 1, used.length - 1)];
      this._buildSpray(s.x, s.y + 0.4, s.z, Math.max(6, s.authHW), bestDrop);
      this.anchors.waterfall = { x: used[fallI].x, y: used[fallI - 1].y, z: used[fallI].z };
    }

    // A good rapids framing: the steepest station that is not the fall itself.
    let bestRap = -1, rapI = Math.floor(used.length * 0.55);
    for (let i = 4; i < used.length - 4; i++) {
      const r = used[i].rap;
      if (r < 0.85 && r > bestRap && Math.abs(i - fallI) > 8) { bestRap = r; rapI = i; }
    }
    const rs = used[rapI];
    this.anchors.river = { x: rs.x, y: rs.y, z: rs.z };
    const ms = used[Math.floor(used.length * 0.75)];
    this.anchors.riverLower = { x: ms.x, y: ms.y, z: ms.z };
  }

  /**
   * Self-animating spray at the foot of the waterfall: one InstancedMesh whose
   * puffs rise, expand and fade purely from `uWTime` and a per-instance phase,
   * so the CPU cost after construction is a single uniform write.
   */
  _buildSpray(x, y, z, radius, drop) {
    const COUNT = 64;
    const g = makeQuadGeometry(0.5);

    const seed = new Float32Array(COUNT * 4);
    const r = this.rng.fork('spray');
    for (let i = 0; i < COUNT; i++) {
      // Clustered on the plunge point rather than spread evenly across the
      // pool: a plume is dense where the water lands and thins outward, and a
      // uniform disc of puffs reads as two lumps of cotton wool either side of
      // the fall — which is exactly what the first version looked like.
      const a = r.range(0, TAU);
      const rad = Math.pow(r.next(), 0.55) * radius * 1.35;
      seed[i * 4] = Math.cos(a) * rad;
      seed[i * 4 + 1] = Math.sin(a) * rad;
      seed[i * 4 + 2] = i / COUNT + r.range(-0.008, 0.008);  // phase
      seed[i * 4 + 3] = r.range(0.30, 1.15);                 // size
    }
    g.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 4));
    g.instanceCount = COUNT;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(x, y, z), radius * 3 + drop);
    this._geometries.push(g);

    const mat = new THREE.ShaderMaterial({
      name: 'waterSpray',
      uniforms: {
        uWTime: { value: 0 },
        uMap: { value: Tex.get('smokePuff') },
        uOrigin: { value: new THREE.Vector3(x, y, z) },
        uRise: { value: Math.min(drop * 0.95, 22) },
        uScale: { value: radius * 0.62 },
        uTint: { value: FOAM_COLOR.clone().lerp(lin(HEX.cloudLit), 0.5) },
        uWarm: { value: lin(HEX.sunWarm) },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aSeed;
        uniform float uWTime;
        uniform vec3 uOrigin;
        uniform float uRise;
        uniform float uScale;
        varying vec2 vUv;
        varying float vAge;
        void main() {
          float age = fract( uWTime * 0.20 + aSeed.z );
          vAge = age;
          vUv = uv;
          // Puffs are born tight against the plunge point and are pushed OUT as
          // they rise, so the plume is a cone standing on its point.
          float spread = 0.18 + age * age * 1.35;
          vec3 c = uOrigin + vec3( aSeed.x, 0.0, aSeed.y ) * spread;
          c.y += uRise * pow( age, 0.55 );
          vec4 mv = viewMatrix * vec4( c, 1.0 );
          float s = uScale * aSeed.w * ( 0.35 + age * 2.2 );
          mv.xy += position.xy * s;
          gl_Position = projectionMatrix * mv;
        }`,
      fragmentShader: /* glsl */ `
        uniform sampler2D uMap;
        uniform vec3 uTint;
        uniform vec3 uWarm;
        varying vec2 vUv;
        varying float vAge;
        void main() {
          vec4 t = texture2D( uMap, vUv );
          // Wispy, not a grey cloud: low peak alpha and a fast falloff. With 64
          // overlapping puffs the per-puff alpha has to stay tiny or the plume
          // becomes an opaque white boulder sitting in the pool.
          float a = t.a * pow( sin( vAge * 3.14159 ), 1.6 ) * 0.115;
          if ( a < 0.004 ) discard;
          // Warms and loses body as it climbs: the top of a plume is sunlit mist.
          vec3 c = mix( mix( uTint, uWarm, 0.22 ), uWarm, vAge * 0.75 );
          gl_FragColor = vec4( c * ( 0.90 + 0.45 * vAge ), a );
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'waterfallSpray';
    mesh.renderOrder = 5;
    mesh.frustumCulled = false;
    this.root.add(mesh);
    this._spray = mesh;
    this._sprayMat = mat;
  }

  // -------------------------------------------------------------------------
  // Rice paddies
  // -------------------------------------------------------------------------

  /**
   * Find the flooded terraces by reading the terrain, not by replaying the
   * heightfield's authoring maths.
   *
   * The catch is that the island carries a couple of metres of band-limited
   * detail noise on top of everything, so "is this cell flat?" is hopeless at
   * sample resolution — every terrace tread has a 0.2 slope of grain on it. So
   * the whole search runs on a HEAVILY SMOOTHED copy of the height: blur out the
   * grain, quantise what is left into 3.3 m contour bands, and flood-fill each
   * band. That yields broad contour-following plots, which is exactly the shape
   * a hillside paddy has. The water then sits high enough above the band that
   * the surviving grain mostly stays submerged; where it does not, the terrain
   * simply pokes through as a bank, which is also what a real paddy looks like.
   */
  _buildPaddies() {
    // Off by default. The plot finder was selecting terraces far outside the
    // farm valley, so the sheets appeared as a dark green liquid lying over
    // open hillsides and across roads. Sea and river are unaffected; re-enable
    // from Settings once the plot selection is constrained to the valley.
    if (!Settings.get('paddyWater', false)) {
      this._paddyGrid = null;
      return;
    }

    const hf = this.hf;
    if (!hf) return;

    const CELL = 1.8;
    const STEP = PADDY_STEP;
    const FLOOD = PADDY_FLOOD;
    const x0 = Math.min(VALLEY.ax, VALLEY.bx) - VALLEY.halfWidth;
    const x1 = Math.max(VALLEY.ax, VALLEY.bx) + VALLEY.halfWidth;
    const z0 = Math.min(VALLEY.az, VALLEY.bz) - VALLEY.halfWidth;
    const z1 = Math.max(VALLEY.az, VALLEY.bz) + VALLEY.halfWidth;
    const NX = Math.floor((x1 - x0) / CELL) + 1;
    const NZ = Math.floor((z1 - z0) / CELL) + 1;

    const ex = VALLEY.bx - VALLEY.ax, ez = VALLEY.bz - VALLEY.az;
    const el2 = ex * ex + ez * ez;

    const H = new Float32Array(NX * NZ);
    const inCorridor = new Uint8Array(NX * NZ);
    for (let k = 0; k < NZ; k++) {
      const z = z0 + k * CELL;
      for (let i = 0; i < NX; i++) {
        const x = x0 + i * CELL;
        const idx = k * NX + i;
        let t = ((x - VALLEY.ax) * ex + (z - VALLEY.az) * ez) / el2;
        t = clamp01(t);
        const px = VALLEY.ax + ex * t, pz = VALLEY.az + ez * t;
        H[idx] = hf.height(x, z);
        if (Math.hypot(x - px, z - pz) > VALLEY.halfWidth) continue;
        if (t < 0.05 || t > 0.96) continue;
        inCorridor[idx] = 1;
      }
    }

    // Separable box blur, twice: ~15 m of smoothing, which is wider than the
    // island's finest detail octave and narrower than a terrace.
    const S = new Float32Array(NX * NZ);
    const T = new Float32Array(NX * NZ);
    const RAD = 4;
    S.set(H);
    for (let pass = 0; pass < 2; pass++) {
      for (let k = 0; k < NZ; k++) {
        for (let i = 0; i < NX; i++) {
          let s = 0, c = 0;
          for (let a = -RAD; a <= RAD; a++) {
            const ii = i + a;
            if (ii < 0 || ii >= NX) continue;
            s += S[k * NX + ii]; c++;
          }
          T[k * NX + i] = s / c;
        }
      }
      for (let k = 0; k < NZ; k++) {
        for (let i = 0; i < NX; i++) {
          let s = 0, c = 0;
          for (let b = -RAD; b <= RAD; b++) {
            const kk = k + b;
            if (kk < 0 || kk >= NZ) continue;
            s += T[kk * NX + i]; c++;
          }
          S[k * NX + i] = s / c;
        }
      }
    }

    // --- the field lattice ---------------------------------------------------
    // The terrain's terraces are enormous near the valley axis — the floor is a
    // parabola of curvature 0.0011, so where it is nearly level a single 5.2 m
    // tread is over a hundred metres wide. Flooding one of those gives a lake,
    // not a paddy. A farmer does not flood a hundred metres of hillside in one
    // go either: they wall it into fields. So a jittered Voronoi lattice at
    // roughly one field per 30 m cuts the treads into plots, and the cells that
    // sit near a Voronoi boundary become the earth bund between them. Combined
    // with the contour bands this yields the Ghibli mosaic — irregular plots,
    // each following a contour, each holding its own sheet of sky.
    const SITE = 30;
    const si0 = Math.floor(x0 / SITE) - 1, si1 = Math.floor(x1 / SITE) + 1;
    const sk0 = Math.floor(z0 / SITE) - 1, sk1 = Math.floor(z1 / SITE) + 1;
    const SW = si1 - si0 + 1, SH = sk1 - sk0 + 1;
    const siteX = new Float32Array(SW * SH);
    const siteZ = new Float32Array(SW * SH);
    for (let k = 0; k < SH; k++) {
      for (let i = 0; i < SW; i++) {
        const gi = si0 + i, gk = sk0 + k;
        const a = hash2(gi * 0.731 + 11.3, gk * 0.517 - 4.9);
        const b = hash2(gi * 0.293 - 7.1, gk * 0.887 + 21.7);
        siteX[k * SW + i] = (gi + 0.5 + (a - 0.5) * 0.90) * SITE;
        siteZ[k * SW + i] = (gk + 0.5 + (b - 0.5) * 0.90) * SITE;
      }
    }

    // Quantise the smoothed height onto the terrace ladder. `round` puts every
    // cell on its nearest tread, so the risers split evenly between the tread
    // above and the one below; rejecting the cells that land far from a tread
    // height then deletes the riser from both, which is what leaves a strip of
    // dry ground between neighbouring plots instead of a shared seam.
    const band = new Int32Array(NX * NZ).fill(-99999);
    const site = new Int32Array(NX * NZ).fill(-1);
    const st = this._riverStations;
    for (let k = 1; k < NZ - 1; k++) {
      const z = z0 + k * CELL;
      for (let i = 1; i < NX - 1; i++) {
        const idx = k * NX + i;
        if (!inCorridor[idx]) continue;
        const hs = S[idx];
        if (hs < 5.0 || hs > 62) continue;
        const gx = (S[idx + 1] - S[idx - 1]) / (2 * CELL);
        const gz = (S[idx + NX] - S[idx - NX]) / (2 * CELL);
        // Generous, because a 15 m box blur rounds a 5.2 m riser into a ramp of
        // roughly 0.25 and a tighter gate would reject every tread edge.
        if (Math.hypot(gx, gz) > 0.34) continue;
        const lvl = Math.round(hs / STEP);
        if (Math.abs(hs - lvl * STEP) > STEP * 0.38) continue;

        const x = x0 + i * CELL;
        // Never flood the river: it already has a surface, and two transparent
        // sheets at different heights over the same ground read as a glitch.
        if (st) {
          let near = false;
          for (let s = 0; s < st.length; s += 2) {
            const q = st[s];
            const dx = x - q.x, dz = z - q.z;
            const rr = Math.max(q.hwL, q.hwR) + 9;
            if (dx * dx + dz * dz < rr * rr) { near = true; break; }
          }
          if (near) continue;
        }

        // Nearest and second-nearest field centre. Their difference is the
        // classic Voronoi edge distance, and it is what the bund is cut from.
        const gi = Math.floor(x / SITE) - si0, gk = Math.floor(z / SITE) - sk0;
        let d1 = 1e18, d2 = 1e18, s1 = -1;
        for (let dk = -1; dk <= 1; dk++) {
          const kk = gk + dk;
          if (kk < 0 || kk >= SH) continue;
          for (let di = -1; di <= 1; di++) {
            const ii = gi + di;
            if (ii < 0 || ii >= SW) continue;
            const sidx = kk * SW + ii;
            const dx = x - siteX[sidx], dz = z - siteZ[sidx];
            const d = dx * dx + dz * dz;
            if (d < d1) { d2 = d1; d1 = d; s1 = sidx; }
            else if (d < d2) { d2 = d; }
          }
        }
        // A wobbling wall, 1.6-3.4 m of earth, so the mosaic is walked-on rather
        // than plotted by a computational geometry library.
        const wall = 2.5 + (hash2(x * 0.09, z * 0.09) - 0.5) * 1.8;
        if (Math.sqrt(d2) - Math.sqrt(d1) < wall) continue;

        band[idx] = lvl;
        site[idx] = s1;
      }
    }

    const plot = new Int32Array(NX * NZ).fill(-1);
    const stack = new Int32Array(NX * NZ);
    const plots = [];
    for (let start = 0; start < NX * NZ; start++) {
      if (band[start] === -99999 || plot[start] >= 0) continue;
      const lvl = band[start];
      const sid = site[start];
      let sp = 0;
      stack[sp++] = start;
      plot[start] = plots.length;
      let n = 0, sx = 0, sz = 0;
      const cells = [];
      while (sp > 0) {
        const c = stack[--sp];
        const ci = c % NX, ck = (c / NX) | 0;
        n++; cells.push(c);
        sx += ci; sz += ck;
        for (let d = 0; d < 4; d++) {
          const ii = ci + (d === 0 ? 1 : d === 1 ? -1 : 0);
          const kk = ck + (d === 2 ? 1 : d === 3 ? -1 : 0);
          if (ii < 0 || kk < 0 || ii >= NX || kk >= NZ) continue;
          const q = kk * NX + ii;
          if (plot[q] >= 0 || band[q] !== lvl || site[q] !== sid) continue;
          plot[q] = plots.length;
          stack[sp++] = q;
        }
      }
      if (n < PADDY_MIN_CELLS) {
        for (const c of cells) plot[c] = -1;
        continue;
      }
      const rr = makeRng('paddy' + lvl + '_' + sid);
      const ang = rr.range(0, Math.PI);
      plots.push({
        id: plots.length,
        // A few centimetres of level difference between neighbours. Each field
        // is sluiced separately, so their surfaces never quite agree — and that
        // tiny mismatch is what makes the bund between two plots read as a wall
        // holding water back rather than as a crack in one big sheet.
        level: lvl * STEP + FLOOD + (rr.next() - 0.5) * 0.55,
        rowX: Math.cos(ang), rowZ: Math.sin(ang),
        tone: rr.next(),
        cx: x0 + (sx / n) * CELL, cz: z0 + (sz / n) * CELL,
        cells: n,
      });
    }
    if (!plots.length) return;

    // Chamfer distance to the nearest non-paddy cell, in metres.
    const dist = new Float32Array(NX * NZ);
    for (let i = 0; i < NX * NZ; i++) dist[i] = plot[i] >= 0 ? 1e9 : 0;
    for (let k = 0; k < NZ; k++) {
      for (let i = 0; i < NX; i++) {
        const c = k * NX + i;
        let d = dist[c];
        if (i > 0) d = Math.min(d, dist[c - 1] + CELL);
        if (k > 0) d = Math.min(d, dist[c - NX] + CELL);
        if (i > 0 && k > 0) d = Math.min(d, dist[c - NX - 1] + CELL * 1.4142);
        dist[c] = d;
      }
    }
    for (let k = NZ - 1; k >= 0; k--) {
      for (let i = NX - 1; i >= 0; i--) {
        const c = k * NX + i;
        let d = dist[c];
        if (i < NX - 1) d = Math.min(d, dist[c + 1] + CELL);
        if (k < NZ - 1) d = Math.min(d, dist[c + NX] + CELL);
        if (i < NX - 1 && k < NZ - 1) d = Math.min(d, dist[c + NX + 1] + CELL * 1.4142);
        dist[c] = d;
      }
    }

    // Build geometry over cells whose four corners belong to one plot.
    const remap = new Int32Array(NX * NZ).fill(-1);
    const posA = [], nrmA = [], waA = [], wbA = [], idxA = [];
    const levelGrid = new Float32Array(NX * NZ).fill(-1e9);

    const vert = (c) => {
      if (remap[c] >= 0) return remap[c];
      const ci = c % NX, ck = (c / NX) | 0;
      const x = x0 + ci * CELL, z = z0 + ck * CELL;
      const pl = plots[plot[c]];
      const y = pl.level;
      const depth = y - H[c];
      // How much terrace wall stands over this vertex — its reflection is the
      // dark band you see along the upslope bund of every Ghibli paddy.
      let up = -1e9;
      for (let d = 0; d < 4; d++) {
        const ax = x + (d === 0 ? 7 : d === 1 ? -7 : 0);
        const az = z + (d === 2 ? 7 : d === 3 ? -7 : 0);
        const hv = hf.height(ax, az);
        if (hv > up) up = hv;
      }
      const wall = clamp01((up - y) / 3.0);
      const id = posA.length / 3;
      posA.push(x, y, z);
      nrmA.push(0, 1, 0);
      // Two depths. The COLOUR depth is clamped so a plot always reads as a
      // hand's breadth of muddy water over a visible bed, however much water
      // was actually needed to drown the terrain grain; the TRUE depth drives
      // the alpha, so wherever the grain breaks the surface a real mud bank
      // appears instead of the sheet simply being tinted.
      waA.push(Math.min(Math.max(depth, 0.02), 1.05), dist[c], wall, pl.tone);
      wbA.push(pl.rowX, pl.rowZ, 0, depth);
      remap[c] = id;
      // Never advertise a water level over a road.
      levelGrid[c] = this._onRoad(x, z) ? -1e9 : y;
      return id;
    };

    for (let k = 0; k < NZ - 1; k++) {
      for (let i = 0; i < NX - 1; i++) {
        const a = k * NX + i, b = a + 1, c = a + NX, d = c + 1;
        const p = plot[a];
        if (p < 0 || plot[b] !== p || plot[c] !== p || plot[d] !== p) continue;
        const va = vert(a), vb = vert(b), vc = vert(c), vd = vert(d);
        idxA.push(va, vc, vb, vb, vc, vd);
      }
    }
    if (!idxA.length) return;

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array(posA), 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(new Float32Array(nrmA), 3));
    geo.setAttribute('aWaterA', new THREE.BufferAttribute(new Float32Array(waA), 4));
    geo.setAttribute('aWaterB', new THREE.BufferAttribute(new Float32Array(wbA), 4));
    geo.setIndex(idxA.length > 65000
      ? new THREE.BufferAttribute(new Uint32Array(idxA), 1)
      : new THREE.BufferAttribute(new Uint16Array(idxA), 1));
    geo.computeBoundingSphere();
    this._geometries.push(geo);

    const mat = this._makeMaterial('paddy', {
      palette: PADDY_COLORS,
      bed: BED_COLOR,
      reflect: 1.0,
      skyGain: 0.78,
      // A paddy is the one water in the game that IS a mirror, so its reflection
      // keeps almost all of the sky's own hue rather than being filtered through
      // the pigment the way the sea's is.
      skyTint: 0.14,
      fresBase: 0.26,
      fresGain: 0.70,
      glitter: 0.18,
      // A paddy is flat enough that the facet-angle glint has almost no spread:
      // either the whole sheet is inside the window and it flares into a single
      // white smudge, or none of it is. The sky reflection does this job here.
      glint: 0.30,
      specPow: 1100,
      chop: 0.34,
      ripple: 0.55,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'ricePaddies';
    mesh.receiveShadow = true;
    mesh.renderOrder = 2;
    this.root.add(mesh);
    this.paddies = mesh;

    this._paddyGrid = { x0, z0, NX, NZ, CELL, level: levelGrid };

    // Frame the biggest STAIRCASE, not the biggest single plot. One large sheet
    // of water on a hillside is a lake; what says "rice terrace" is four or five
    // plots at different levels stacked in the same view.
    let best = plots[0], bestScore = -1;
    for (const p of plots) {
      let neighbours = 0;
      for (const q of plots) {
        if (q === p) continue;
        if (Math.hypot(q.cx - p.cx, q.cz - p.cz) < 130 && q.level !== p.level) neighbours++;
      }
      const score = p.cells + neighbours * 260;
      if (score > bestScore) { bestScore = score; best = p; }
    }
    this.anchors.paddy = { x: best.cx, y: best.level, z: best.cz };
    this._plots = plots;
  }

  // -------------------------------------------------------------------------
  // Splash rings
  // -------------------------------------------------------------------------

  _buildRings() {
    const COUNT = 28;
    this._ringCount = COUNT;
    this._ringCursor = 0;

    const g = makeQuadGeometry(1.0);

    const a = new Float32Array(COUNT * 4);   // x, y, z, startTime
    const b = new Float32Array(COUNT * 2);   // strength, seed
    for (let i = 0; i < COUNT; i++) a[i * 4 + 3] = -1000;
    this._ringA = a;
    this._ringB = b;
    this._ringAttrA = new THREE.InstancedBufferAttribute(a, 4);
    this._ringAttrB = new THREE.InstancedBufferAttribute(b, 2);
    this._ringAttrA.setUsage(THREE.DynamicDrawUsage);
    this._ringAttrB.setUsage(THREE.DynamicDrawUsage);
    g.setAttribute('aRing', this._ringAttrA);
    g.setAttribute('aRing2', this._ringAttrB);
    g.instanceCount = COUNT;
    g.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 4000);
    this._geometries.push(g);

    const mat = new THREE.ShaderMaterial({
      name: 'waterRings',
      uniforms: {
        uWTime: { value: 0 },
        uFoam: { value: FOAM_COLOR.clone() },
        uWarm: { value: lin(HEX.sunWarm) },
      },
      vertexShader: /* glsl */ `
        attribute vec4 aRing;
        attribute vec2 aRing2;
        uniform float uWTime;
        varying vec2 vUv;
        varying float vAge;
        varying float vSeed;
        void main() {
          float age = ( uWTime - aRing.w ) / ( 1.1 + aRing2.x * 0.5 );
          vAge = age;
          vSeed = aRing2.y;
          vUv = uv;
          if ( age < 0.0 || age > 1.0 || aRing2.x <= 0.0 ) {
            gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
            return;
          }
          float rad = ( 0.5 + aRing2.x * 0.7 ) * ( 0.30 + age * 2.1 );
          vec3 p = aRing.xyz + vec3( position.x, 0.0, -position.y ) * rad;
          gl_Position = projectionMatrix * viewMatrix * vec4( p, 1.0 );
        }`,
      fragmentShader: /* glsl */ `
        uniform vec3 uFoam;
        uniform vec3 uWarm;
        varying vec2 vUv;
        varying float vAge;
        varying float vSeed;
        ${WATER_NOISE_GLSL}
        void main() {
          vec2 d = vUv * 2.0 - 1.0;
          float r = length( d );
          if ( r > 1.0 ) discard;
          float ang = atan( d.y, d.x );
          // Broken, hand-drawn circumference — never a clean vector circle.
          float wob = wFbm2( vec2( ang * 2.4 + vSeed * 19.0, vSeed * 7.0 ) ) - 0.5;
          float rr = r + wob * 0.10;
          // TWO THIN STROKES. The earlier pass used wide overlapping ramps whose
          // shoulders met in the middle, so every ring rendered as a soft white
          // disc — a lens-dirt blob, not a mark on water. A painted ring is a
          // line: it must be narrow enough that the water shows through inside.
          float a = ( 1.0 - smoothstep( 0.90, 0.99, rr ) ) * smoothstep( 0.78, 0.87, rr );
          a += ( 1.0 - smoothstep( 0.56, 0.63, rr ) ) * smoothstep( 0.47, 0.54, rr ) * 0.55;
          // Dry-brush gaps around the circumference, so it is drawn, not plotted.
          a *= 0.30 + 0.70 * smoothstep( 0.34, 0.62,
                 wFbm2( vec2( ang * 3.7 + vSeed * 41.0, 3.0 ) ) );
          a *= ( 1.0 - vAge ) * ( 1.0 - vAge ) * 0.70;
          if ( a < 0.006 ) discard;
          gl_FragColor = vec4( mix( uFoam, uWarm, 0.25 ), a );
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }`,
      transparent: true,
      depthWrite: false,
      side: THREE.DoubleSide,
    });
    const mesh = new THREE.Mesh(g, mat);
    mesh.name = 'splashRings';
    mesh.renderOrder = 6;
    mesh.frustumCulled = false;
    this.root.add(mesh);
    this._rings = mesh;
    this._ringMat = mat;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  update(dt, state) {
    if (this._disposed) return;
    this.time += dt;
    const t = this.time;
    for (let i = 0; i < this._materials.length; i++) {
      const u = this._materials[i].userData.waterUniforms;
      if (u) u.uWTime.value = t;
    }
    if (this._ringMat) this._ringMat.uniforms.uWTime.value = t;
    if (this._sprayMat) this._sprayMat.uniforms.uWTime.value = t;

    // Keep the fake reflection honest when the sky relights.
    const preset = state && state.timeOfDay;
    if (preset && preset.skyTop && preset.skyTop !== this._lastSkyTop) {
      this._lastSkyTop = preset.skyTop;
      this._syncSky(preset);
    }
  }

  /**
   * Spawn a painted ring at a point, and a spray burst through the particle
   * system if one exists. `strength` is roughly "how violent", 0..3.
   */
  splash(point, strength = 1) {
    if (this._disposed || !point) return;
    const s = clamp(strength, 0.15, 3);
    const y = this.heightAt(point.x, point.z);
    const sy = Number.isFinite(y) ? y + 0.05 : point.y;

    const i = this._ringCursor;
    this._ringCursor = (i + 1) % this._ringCount;
    const a = this._ringA, b = this._ringB;
    a[i * 4] = point.x;
    a[i * 4 + 1] = sy;
    a[i * 4 + 2] = point.z;
    a[i * 4 + 3] = this.time;
    b[i * 2] = s;
    b[i * 2 + 1] = (i * 0.6180339887) % 1;
    this._ringAttrA.needsUpdate = true;
    this._ringAttrB.needsUpdate = true;

    const ps = this.particles;
    if (ps && ps.emit) {
      _sv.set(point.x, sy, point.z);
      ps.emit('waterSpray', {
        position: _sv,
        count: Math.round(6 + s * 10),
        scale: 0.5 + s * 0.5,
        life: 0.5 + s * 0.35,
        spread: 0.7,
        gravity: -9,
        color: HEX.waterFoam,
      });
      if (s > 1.2) {
        _sv2.set(point.x, sy, point.z);
        ps.emit('splashRing', { position: _sv2, scale: 0.8 + s * 0.6, life: 0.7 });
      }
    }
  }

  /** Let a late-arriving particle system hook itself up. */
  setParticles(p) {
    this.particles = p;
  }

  /**
   * Height of the water surface at a point: the paddy level inside a terrace,
   * the channel height inside the river, 0 over the sea, and -Infinity on dry
   * land. The vehicle reads this to know it is in the shallows.
   */
  /**
   * True when a point lies on (or within a whisker of) a carriageway.
   * Bridges, fords and paddy-side lanes otherwise end up with a sheet of
   * water drawn across the tarmac and reported as drivable depth.
   */
  _onRoad(x, z, pad = 1.5) {
    if (!this._network || !this._network.nearest) return false;
    const nr = this._network.nearest(x, z, this._roadProbe);
    if (!nr || nr.distance === undefined) return false;
    return nr.distance < (nr.width || 12) * 0.5 + pad;
  }

  heightAt(x, z) {
    if (this._disposed) return -Infinity;

    const st = this._riverStations;
    if (st) {
      // Nearest station wins; stations are ~2-5 m apart so a segment test buys
      // nothing but a lot of arithmetic in the wheel loop.
      let bd = Infinity, bi = -1;
      for (let i = 0; i < st.length; i++) {
        const dx = x - st[i].x, dz = z - st[i].z;
        const d = dx * dx + dz * dz;
        if (d < bd) { bd = d; bi = i; }
      }
      if (bi >= 0) {
        const s = st[bi];
        const nx = -s.dz, nz = s.dx;
        const lat = (x - s.x) * nx + (z - s.z) * nz;
        const hw = lat < 0 ? s.hwL : s.hwR;
        // A bridge deck over the river must not report river depth, or the car
        // "wades" across every crossing.
        if (Math.abs(lat) <= hw && Math.sqrt(bd) <= hw + 6 && !this._onRoad(x, z, 0)) {
          return s.y;
        }
      }
    }

    const pg = this._paddyGrid;
    if (pg) {
      const i = Math.round((x - pg.x0) / pg.CELL);
      const k = Math.round((z - pg.z0) / pg.CELL);
      if (i >= 0 && k >= 0 && i < pg.NX && k < pg.NZ) {
        const lv = pg.level[k * pg.NX + i];
        if (lv > -1e8) return lv;
      }
    }

    if (this.hf) return this.hf.height(x, z) < 0 ? 0 : -Infinity;
    return 0;
  }

  dispose() {
    if (this._disposed) return;
    this._disposed = true;
    for (const g of this._geometries) g.dispose();
    this._geometries.length = 0;
    for (const m of this._materials) m.dispose();
    this._materials.length = 0;
    if (this._ringMat) this._ringMat.dispose();
    if (this._sprayMat) this._sprayMat.dispose();
    if (this.fieldTex) this.fieldTex.dispose();
    this.fieldTex = null;
    if (this.root.parent) this.root.parent.remove(this.root);
    this.sea = this.river = this.paddies = null;
    this._riverStations = null;
    this._paddyGrid = null;
  }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A camera-facing unit quad for instancing. Built by hand rather than from
 * `PlaneGeometry` so the shared attribute objects are never owned by a second
 * geometry that could dispose their GPU buffers out from under us.
 */
function makeQuadGeometry(h) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
    -h, -h, 0, h, -h, 0, h, h, 0, -h, h, 0,
  ]), 3));
  g.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([
    0, 0, 1, 0, 1, 1, 0, 1,
  ]), 2));
  g.setIndex(new THREE.BufferAttribute(new Uint16Array([0, 1, 2, 0, 2, 3]), 1));
  return g;
}

/** Ring radius as a function of 0..1: dense out to the coast, then stretched. */
function seaRadius(t) {
  if (t < 0.46) {
    const s = t / 0.46;
    return SEA_NEAR_RADIUS * (0.18 * s + 0.82 * Math.pow(s, 1.7));
  }
  const s = (t - 0.46) / 0.54;
  return SEA_NEAR_RADIUS + (SEA_RADIUS - SEA_NEAR_RADIUS) * Math.pow(s, 2.7);
}

/** Catmull-Rom on one component of a flat point array, clamped at the ends. */
function crom(P, s, comp, t, m) {
  const i0 = Math.max(0, s - 1), i1 = s, i2 = Math.min(m - 1, s + 1), i3 = Math.min(m - 1, s + 2);
  const p0 = P[i0 * 3 + comp], p1 = P[i1 * 3 + comp];
  const p2 = P[i2 * 3 + comp], p3 = P[i3 * 3 + comp];
  const a = p1;
  const b = 0.5 * (p2 - p0);
  const c = p0 - 2.5 * p1 + 2 * p2 - 0.5 * p3;
  const d = -0.5 * p0 + 1.5 * p1 - 1.5 * p2 + 0.5 * p3;
  return a + t * (b + t * (c + t * d));
}

/** March outward until the terrain rises through `y`; returns metres. */
function marchBank(hf, x, z, nx, nz, y, cap) {
  const STEP = 0.5;
  let d = STEP;
  while (d < cap) {
    if (hf.height(x + nx * d, z + nz * d) >= y - 0.03) return Math.max(0.6, d - STEP * 0.5);
    d += STEP;
  }
  return cap;
}

function replaceOnce(src, find, repl, label) {
  if (src.indexOf(find) < 0) {
    console.warn('[water] shader anchor missing:', label);
    return src;
  }
  return src.replace(find, repl);
}
