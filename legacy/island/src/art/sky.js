/**
 * SKY + LIGHTING — the single largest contributor to "does this frame look
 * like a painting".
 *
 * Everything in the world is lit by this file. It owns:
 *   - the painted gradient dome (zenith / mid / horizon, warm horizon band,
 *     pale mid-elevation ring, Mie-ish forward scatter, sun disc + flare,
 *     distant rain veil),
 *   - the cumulus decks: nested inward-facing shells whose fragment shader
 *     raymarches a cheap density field through a slab, so the clouds have real
 *     parallax, real flat bases and real cauliflower crowns — no scrolling
 *     texture, no billboards,
 *   - a flock of distant birds,
 *   - the directional key light and its shadow cascades,
 *   - the hemisphere ambient,
 *   - and the once-per-frame write into `TOON_GLOBALS` that relights the whole
 *     world (`updateToonUniforms`).
 *
 * Two structural decisions worth knowing before editing:
 *
 * 1. **Depth.** Every sky surface is a unit-radius shell parented to a group
 *    that sits on the camera, and its vertex shader forces `gl_Position.z = w`.
 *    That pins the shell to the far plane no matter what `camera.far` is, so
 *    there is no radius to keep in sync with the projection, no clipping at the
 *    zenith, and no seam at the horizon. `depthWrite` is off, so real geometry
 *    always wins the depth test against it.
 *
 * 2. **Cascades.** Three's `DirectionalLight` carries exactly one shadow map,
 *    and `toon.js` lights surfaces from `getShadowMask()` — the PRODUCT of every
 *    directional shadow. So a cascade is simply another directional light with
 *    the same direction, a tighter ortho frustum, and zero radiometric
 *    intensity: it contributes a shadow factor and nothing else. Each cascade is
 *    individually biased to be acne-free, so their product is too, and because
 *    `normalBias` shrinks a shadow rather than growing it, the sharpest cascade
 *    always wins in the overlap.
 */

import * as THREE from 'three';
import {
  COL, TIME_OF_DAY, DEFAULT_TIME_OF_DAY, lerpTimeOfDay,
} from './palette.js';
import { TOON_GLOBALS, updateToonUniforms } from './toon.js';
import { Settings, BUDGET, budget } from '../core/settings.js';
import { makeRng, clamp, clamp01 } from '../core/rng.js';

// ---------------------------------------------------------------------------
// Module-scope scratch. Nothing in update() may allocate.
// ---------------------------------------------------------------------------

const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _up = new THREE.Vector3(0, 1, 0);
const _origin = new THREE.Vector3();
const _lookM = new THREE.Matrix4();
const _lookInv = new THREE.Matrix4();
const _col = new THREE.Color();
const _hazeScratch = new THREE.Color();
const _corners = [];
for (let i = 0; i < 8; i++) _corners.push(new THREE.Vector3());

const DEG = Math.PI / 180;

/** Saturation scale around luminance, matching `toonSat()` in toon.js. */
function satColor(c, s) {
  const l = c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
  c.setRGB(
    Math.max(0, l + (c.r - l) * s),
    Math.max(0, l + (c.g - l) * s),
    Math.max(0, l + (c.b - l) * s)
  );
  return c;
}

// ---------------------------------------------------------------------------
// Shared GLSL
// ---------------------------------------------------------------------------

/**
 * Hash / value-noise kit. Deliberately hash-based rather than texture-based:
 * the project ships zero assets, and a 3D lookup texture would be one.
 */
const SKY_NOISE_GLSL = /* glsl */ `
float skHash12( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

float skHash13( vec3 p ) {
  p = fract( p * 0.1031 );
  p += dot( p, p.zyx + 31.32 );
  return fract( ( p.x + p.y ) * p.z );
}

float skVal2( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = skHash12( i );
  float b = skHash12( i + vec2( 1.0, 0.0 ) );
  float c = skHash12( i + vec2( 0.0, 1.0 ) );
  float d = skHash12( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

float skVal3( vec3 p ) {
  vec3 i = floor( p );
  vec3 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float n000 = skHash13( i );
  float n100 = skHash13( i + vec3( 1.0, 0.0, 0.0 ) );
  float n010 = skHash13( i + vec3( 0.0, 1.0, 0.0 ) );
  float n110 = skHash13( i + vec3( 1.0, 1.0, 0.0 ) );
  float n001 = skHash13( i + vec3( 0.0, 0.0, 1.0 ) );
  float n101 = skHash13( i + vec3( 1.0, 0.0, 1.0 ) );
  float n011 = skHash13( i + vec3( 0.0, 1.0, 1.0 ) );
  float n111 = skHash13( i + vec3( 1.0, 1.0, 1.0 ) );
  return mix( mix( mix( n000, n100, f.x ), mix( n010, n110, f.x ), f.y ),
              mix( mix( n001, n101, f.x ), mix( n011, n111, f.x ), f.y ), f.z );
}

// Rotate between octaves or the lattice shows through as a grid of blobs.
const mat2 SK_ROT = mat2( 0.8018, 0.5977, -0.5977, 0.8018 );

float skFbm2( vec2 p ) {
  float v = 0.0, a = 0.5;
  for ( int i = 0; i < 3; i ++ ) {
    v += a * skVal2( p );
    p = SK_ROT * p * 2.07;
    a *= 0.5;
  }
  return v * 1.1428571;
}

#ifndef SKY_OCT
  #define SKY_OCT 2
#endif

/**
 * BILLOW noise — value noise folded about its midpoint, so its high values form
 * isolated ROUNDED LOBES instead of the smooth ridges an ordinary fbm gives.
 *
 * This one function is why the clouds read as cauliflower. Erosion by a smooth
 * fbm carves smooth valleys and leaves smooth hills: cotton wool. Erosion by
 * (1 - billow) leaves the lobes standing proud and eats everything between
 * them, which is exactly the curdled, bubbling crown of a cumulus. Worley would
 * be the textbook choice and is rounder still, but it costs 27 cell lookups per
 * sample and this costs eight hashes.
 *
 * SMOOTH abs, not abs. A textbook billow folds about the midpoint with abs(),
 * which leaves a first-derivative KINK along every zero crossing of the
 * underlying noise. Those kinks are surfaces, not points: they slice the density
 * field into thin wafers, the wafers integrate to a low optical depth, and every
 * thin-cloud term downstream then lights them up. That is precisely the veined,
 * marbled, brain-coral look that this shader had before — sharp bright worms
 * crawling all over the interior of every cloud. Rounding the fold over the
 * middle quarter of the range costs one sqrt and removes the whole family of
 * artefacts while leaving the lobes exactly where they were.
 */
float skBillow3( vec3 p ) {
  float v = 0.0, a = 0.5, n = 0.0;
  for ( int i = 0; i < SKY_OCT; i ++ ) {
    float s = skVal3( p ) * 2.0 - 1.0;
    v += a * ( sqrt( s * s + 0.055 ) - 0.2345 ) * 1.2617;
    n += a;
    p = p * 2.17 + vec3( 19.7, 7.3, 11.1 );
    a *= 0.55;
  }
  return clamp( ( v / n ) * 1.28, 0.0, 1.0 );
}

/**
 * 4x4 ORDERED (Bayer) dither, 16 evenly spaced levels on a 4-pixel tile.
 *
 * This offsets the raymarch start, and the choice of pattern is the whole
 * difference between a clean cloud edge and a ruined one. Without an offset,
 * every sample position is a smooth function of screen Y (the slab entry
 * distance is), so the fixed step positions sweep in lockstep down the frame
 * and print a corduroy of horizontal ridges across every silhouette. With white
 * noise the edge becomes television static. Interleaved gradient noise — the
 * usual recommendation, and what this used to be — has too few effective levels
 * at low amplitude and a strong diagonal bias, so it leaves dashes.
 *
 * An ordered ladder fixes both ends: neighbouring pixels can never draw the
 * same offset, the sixteen levels tile the step interval uniformly, and the
 * residue is an even, directionless weave at the pixel scale — which against
 * this art direction reads as paper tooth rather than as an artefact.
 */
float skBayer2( vec2 a ) {
  a = floor( a );
  return fract( a.x * 0.5 + a.y * a.y * 0.75 );
}

float skBayer4( vec2 a ) {
  return skBayer2( a * 0.5 ) * 0.25 + skBayer2( a );
}

float skLuma( vec3 c ) { return dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ); }

vec3 skSat( vec3 c, float s ) {
  float l = skLuma( c );
  return max( vec3( 0.0 ), mix( vec3( l ), c, s ) );
}

// Gouache tone steps: the same quantiser toon.js uses, so cloud shading and
// surface shading share a visual grammar.
float skBand( float x, float steps, float soft ) {
  float v = clamp( x, 0.0, 1.0 ) * steps;
  float i = floor( v );
  float f = v - i;
  float h = clamp( soft * steps * 0.5, 0.02, 0.45 );
  return clamp( ( i + smoothstep( 0.5 - h, 0.5 + h, f ) ) / steps, 0.0, 1.0 );
}
`;

/**
 * Shared vertex shader for every sky shell. `gl_Position.z = w` parks the
 * fragment exactly on the far plane; the `z >= -w` clip then degenerates to
 * `w >= 0`, which is precisely the behind-the-camera clip we want and the only
 * one this geometry needs.
 */
const SHELL_VERT = /* glsl */ `
varying vec3 vDir;
void main() {
  vDir = position;
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  gl_Position = projectionMatrix * mv;
  gl_Position.z = gl_Position.w;
}
`;

const DOME_FRAG = /* glsl */ `
precision highp float;
varying vec3 vDir;

uniform vec3 uTop;
uniform vec3 uMid;
uniform vec3 uHorizon;
uniform vec3 uHaze;
uniform vec3 uHazeWarm;
uniform vec3 uHazeCool;
uniform vec3 uCloudShadow;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunEnergy;
uniform float uSkyGain;
uniform float uRain;
uniform float uTime;

${SKY_NOISE_GLSL}

void main() {
  vec3 rd = normalize( vDir );
  float h = rd.y;
  float mu = dot( rd, uSunDir );
  float sunUp = clamp( uSunDir.y, -1.0, 1.0 );

  // How closely this ray shares the sun's compass bearing, ignoring elevation.
  float az = dot( normalize( rd.xz + vec2( 1e-5, 0.0 ) ),
                  normalize( uSunDir.xz + vec2( 1e-5, 0.0 ) ) );
  az = clamp( az, -1.0, 1.0 );

  // Mie-ish forward scatter drags the whole vertical ramp UPWARD on the sun's
  // side of the sky: the warm horizon colours reach higher there. This
  // asymmetry is the difference between a painted sky and a solid of
  // revolution, and it has to happen before the ramp, not as a tint after it.
  float lift = 0.055 * max( az, 0.0 ) * ( 1.0 - smoothstep( 0.0, 0.55, h ) );
  float hr = h - lift;
  float elev = asin( clamp( hr, -1.0, 1.0 ) );

  // --- the vertical ramp ---------------------------------------------------
  // Not a linear lerp. A real sky holds its zenith colour across most of the
  // dome and then collapses through the mid tone in the last ~25 degrees, so
  // both blends are smoothstep-shaped with deliberately offset, overlapping
  // ranges. Linear here is the single most common tell of a CG sky.
  float tMid = smoothstep( -0.02, 0.21, hr );
  float tTop = smoothstep( 0.13, 0.86, hr );
  tTop = tTop * tTop * ( 3.0 - 2.0 * tTop );
  vec3 c = mix( uHorizon, uMid, tMid );
  c = mix( c, uTop, tTop );

  // --- pale ring at ~18 degrees -------------------------------------------
  // Where the scattering path is neither short (zenith) nor long (horizon) the
  // sky loses chroma and gains a little value. Skipping this is what makes
  // painted skies read as a two-colour gradient. Kept narrow: widen it and the
  // whole dome desaturates to lavender.
  float ring = exp( -pow( ( elev - 0.31 ) / 0.115, 2.0 ) );
  c = mix( c, skSat( c, 0.68 ) * 1.05, ring * 0.22 );

  // --- warm band hugging the horizon (0-7 degrees) -------------------------
  float band = 1.0 - smoothstep( 0.0, 0.122, max( elev, 0.0 ) );
  band = pow( band, 1.25 );
  c = mix( c, uHaze * 1.05, band * 0.66 );

  // --- forward scatter, as a local halo rather than a global wash ----------
  // Restrained on purpose: the earlier version mixed a third of the sun's
  // colour across every ray facing the sun, which collapsed an ember sunset
  // into one flat orange.
  float fwd = max( mu, 0.0 );
  float fwdBroad = pow( fwd, 3.0 );
  float fwdTight = pow( fwd, 11.0 );
  vec3 scatter = mix( uHaze, uSunColor, 0.30 );
  c = mix( c, scatter, fwdBroad * 0.17 * ( 1.0 - tTop * 0.45 ) );
  c += uSunColor * uSunEnergy * fwdTight * 0.26 * ( 0.35 + 0.65 * smoothstep( -0.1, 0.3, sunUp ) );

  // A thin warm lens line right on the horizon, brightest toward the sun.
  float lens = exp( -max( elev, 0.0 ) / 0.038 );
  c += uHaze * lens * 0.10 * ( 0.30 + 0.70 * fwd );

  c *= uSkyGain;

  // --- join the world's aerial perspective ---------------------------------
  // toon.js steers its far haze WARM toward the sun and COOL-violet away from
  // it, on exactly this curve. Reproducing the same two colours and the same
  // blend (rather than using one averaged tint) is what makes a hillside
  // dissolve into the sky instead of ending at a line.
  // Exponent and blend range copied verbatim from toon.js's TOON_HAZE block.
  // Not "about the same" — the same. A distant hillside is driven to exactly
  // this colour, so any discrepancy prints as a line along the horizon where
  // the land stops and the sky starts.
  float inscat = pow( clamp( mu * 0.5 + 0.5, 0.0, 1.0 ), 2.2 );
  vec3 hzn = mix( uHazeCool, uHazeWarm, 0.32 + 0.68 * inscat );

  float join = 1.0 - smoothstep( -0.035, 0.050, h );
  c = mix( c, hzn, join * 0.93 );
  c = mix( c, hzn * 0.70, smoothstep( 0.0, -0.14, h ) );

  // --- sun disc + painted flare --------------------------------------------
  float sunFade = smoothstep( -0.07, 0.13, sunUp );
  float ang = acos( clamp( mu, -1.0, 1.0 ) );
  // A setting sun reddens and loses its hard edge; a high sun is a cream chip.
  vec3 discCol = mix( uSunColor * vec3( 1.20, 0.62, 0.36 ), uSunColor, sunFade );
  // The real sun is 0.53 degrees across, which at a 55 degree field of view is
  // about fourteen pixels — geometrically correct and, as a painted element,
  // nothing at all. This is roughly 2.5x life size with a soft margin, which is
  // what a painter draws and what every film still of a sunset shows.
  float disc = 1.0 - smoothstep( 0.0115, 0.0182, ang );
  float glowIn = exp( -ang / 0.034 );
  float glowMid = exp( -ang / 0.098 );
  // The outer glow has to stay under about 12 degrees. Wider than that and it
  // stops being a glow around the sun and becomes a general brightening of that
  // whole quarter of the dome, which flattens the sky's own gradient and bleaches
  // any cloud that happens to sit in it.
  float glowOut = exp( -ang / 0.155 );
  vec3 flare = discCol * ( disc * 13.0 + glowIn * 3.1 + glowMid * 1.05 + glowOut * 0.34 );

  // Anamorphic-ish streaks. Built in view space so they stay horizontal on
  // screen the way a real anamorphic flare does, rather than tumbling with the
  // world when the camera rolls into a corner.
  vec3 sv = ( viewMatrix * vec4( uSunDir, 0.0 ) ).xyz;
  vec3 rv = ( viewMatrix * vec4( rd, 0.0 ) ).xyz;
  if ( sv.z < -0.03 && rv.z < -0.03 ) {
    vec2 d = rv.xy / ( -rv.z ) - sv.xy / ( -sv.z );
    float r = length( d );
    // Streak LENGTHS are the whole difficulty here. A one-pixel-tall term that
    // decays over a third of the screen is not read as a flare at all — it is
    // read as a seam, a straight ruled line lying across the sky, and it is the
    // most conspicuous non-painterly mark the dome can make. Kept to roughly a
    // sun-width of reach each side, where it registers as glare on glass.
    float bar = exp( -abs( d.y ) / 0.0060 ) * exp( -abs( d.x ) / 0.115 );
    float barSoft = exp( -abs( d.y ) / 0.030 ) * exp( -abs( d.x ) / 0.070 );
    float diag = exp( -abs( d.y - d.x * 0.62 ) / 0.012 ) * exp( -r / 0.10 );
    float diag2 = exp( -abs( d.y + d.x * 0.48 ) / 0.010 ) * exp( -r / 0.075 );
    // Without this gate the streaks paint a faint cross right across a clear
    // sky whenever the sun is just off frame.
    float reach = 1.0 - smoothstep( 0.26, 0.72, r );
    flare += discCol * reach * ( bar * 0.62 + barSoft * 0.34 + diag * 0.22 + diag2 * 0.15 );
  }
  c += flare * uSunEnergy * sunFade * ( 0.32 + 0.68 * sunFade ) * ( 1.0 - uRain * 0.82 );

  // --- distant rain veil ----------------------------------------------------
  if ( uRain > 0.002 ) {
    // Sampled on the ray direction, not on an azimuth angle: atan() has a seam
    // at +/- pi and a curtain with a vertical join in it is worse than no
    // curtain at all.
    float lo = smoothstep( -0.020, 0.022, h );
    float hi = 1.0 - smoothstep( 0.025, 0.26, h );
    float veil = lo * hi;
    // Wide soft curtains hanging from the deck, with softer streaks inside
    // them. Sampled on the ray direction rather than on an azimuth angle:
    // atan() has a seam at +/- pi and a curtain with a vertical join in it is
    // worse than no curtain at all. The x/z shear leans the shafts downwind.
    vec3 sh = vec3( rd.x + rd.y * 0.45, rd.y, rd.z + rd.y * 0.30 );
    float curtain = skVal3( sh * vec3( 6.0, 2.0, 6.0 ) + vec3( 0.0, -uTime * 0.010, 0.0 ) );
    curtain = smoothstep( 0.30, 0.80, curtain );
    // Streaks an order of magnitude coarser than they look like they should be.
    // Rain shafts seen from kilometres away are broad soft columns, not visible
    // individual drops; sampling at drop frequency puts one noise cell inside
    // one pixel, which resolves as pure static rather than as rain.
    float streak = skVal3( sh * vec3( 26.0, 5.0, 26.0 ) + vec3( 0.0, -uTime * 0.9, 0.0 ) );
    streak = smoothstep( 0.22, 0.78, streak );
    float amt = veil * uRain * ( 0.26 + 0.88 * curtain ) * ( 0.55 + 0.52 * streak );
    // Distinctly darker and cooler than the sky behind it, or the shafts are
    // invisible against a grey overcast — which is exactly where they matter.
    vec3 veilCol = mix( uCloudShadow * 0.70, hzn, 0.22 );
    c = mix( c, veilCol, clamp( amt, 0.0, 0.92 ) );
  }

  // A hair of ordered noise: an 8-bit framebuffer will band a gradient this
  // large, and banding in the sky is instantly visible.
  c += ( skHash12( gl_FragCoord.xy ) - 0.5 ) * 0.0090;

  gl_FragColor = vec4( max( c, vec3( 0.0 ) ), 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const CLOUD_FRAG = /* glsl */ `
precision highp float;
varying vec3 vDir;

uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunEnergy;
uniform vec3 uCloudTint;
uniform vec3 uCloudShadow;
uniform vec3 uSkyBounce;
uniform float uRain;
uniform vec3 uHazeWarm;
uniform vec3 uHazeCool;
uniform float uHazeDensity;

uniform float uBase;
uniform float uThick;
uniform float uScale;
uniform float uCovLo;
uniform float uCovHi;
uniform float uErode;
uniform float uTaper;
uniform float uThr;
uniform float uSoft;
uniform float uOpacity;
uniform float uEvolve;
uniform vec2 uDrift;
uniform float uMaxStep;

${SKY_NOISE_GLSL}

#ifndef SKY_STEPS
  #define SKY_STEPS 10
#endif

#ifdef SKY_VOLUME
/**
 * Cumulus density.
 *
 * The silhouette is everything, and it is built in three separable parts.
 *
 * 1. A 2D COVERAGE field decides where clouds are at all. Because it has no
 *    vertical term, every cloud in the deck starts at the same altitude — that
 *    common flat base is the single strongest cue that these are cumulus and
 *    not fog.
 *
 * 2. A linear TAPER with height, not a ceiling. cov - hf * taper means the
 *    iso-surface at any altitude is the coverage contour eroded inward, so a
 *    dense core rises into a dome and a thin patch stays a pancake — from one
 *    field, with the horizontal cross-section shrinking continuously all the
 *    way up. The obvious alternative (smoothstep the height against a per-column
 *    top) gives every column a hard flat lid, and a deck of hard flat lids is
 *    precisely the stack of slabs that makes CG clouds look like brickwork.
 *
 * 3. BILLOW erosion, ramped up toward the crown. See skBillow3 — this is what
 *    turns a smooth dome into curds. Keeping its amplitude low at the base is
 *    what preserves part 1.
 */
float cloudDensity( vec3 p ) {
  vec2 q = ( p.xz + uDrift ) * uScale;

  // Domain warp. Two noise taps that push the coverage field around before it
  // is sampled: straight fbm contours are recognisably lumpy-round, and the
  // warp is what turns them into the lopsided, wind-sheared outlines real
  // clouds have.
  q += vec2( skVal2( q * 1.7 + vec2( 3.1, 8.6 ) ),
             skVal2( q * 1.7 + vec2( 21.4, 1.9 ) ) ) * 0.44 - 0.22;

  // A very-low-frequency mask on top of the coverage field. Without it the deck
  // is statistically uniform: clouds everywhere, gaps everywhere, and no
  // composition. With it the sky gets weather — cloud country and clear country
  // several kilometres wide, which is what gives a frame somewhere to breathe.
  float region = smoothstep( 0.30, 0.74, skVal2( q * 0.145 + vec2( 11.3, 4.7 ) ) );
  float cov = smoothstep( uCovLo, uCovHi, skFbm2( q ) * ( 0.46 + 0.82 * region ) );
  if ( cov <= 0.001 ) return 0.0;

  float hf = ( p.y - uBase ) / uThick;
  if ( hf < -0.02 || hf > 1.0 ) return 0.0;

  float d = cov - max( hf, 0.0 ) * uTaper;
  // The base is flat but not razor-cut: a shallow skirt in the bottom 4% of the
  // slab. Sharper than this and the underside aliases into a hard plane.
  d *= smoothstep( -0.015, 0.042, hf );
  if ( d <= 0.0 ) return 0.0;

  // Erosion frequency is a sampling decision as much as an art one: its second
  // octave has to stay comfortably above the ray step length or the curds alias
  // into speckle. Roughly 310 m and 145 m features against a ~60 m step.
  //
  // Coarser than looks right on paper, deliberately. A cumulus tower carries
  // maybe half a dozen readable bulges, not fifty; at 200 m the lobes stop being
  // silhouette and become texture, and texture on a cloud reads as noise. The
  // top ramp is likewise mild — cumulus crowns are lumpy, but a ramp steep
  // enough to shred them leaves a filigree of thin walls that no amount of
  // downstream shading can rescue.
  vec3 ep = vec3( p.x + uDrift.x, p.y * 1.45, p.z + uDrift.y ) * uScale * 2.05
          + vec3( 0.0, uEvolve, uEvolve * 0.62 );
  d -= ( 1.0 - skBillow3( ep ) ) * uErode * ( 0.34 + 0.62 * max( hf, 0.0 ) );

  return clamp( d, 0.0, 1.0 );
}
#endif

void main() {
  vec3 rd = normalize( vDir );
  vec3 ro = cameraPosition;
  if ( rd.y < 0.0025 ) discard;

  float mu = dot( rd, uSunDir );
  float fwd = max( mu, 0.0 );
  vec3 col;
  float alpha;
  float dist;

#ifdef SKY_VOLUME
  float tB = ( uBase - ro.y ) / rd.y;
  float tT = ( uBase + uThick - ro.y ) / rd.y;
  float t0 = max( min( tB, tT ), 0.0 );
  float t1 = max( tB, tT );
  if ( t1 <= 0.0 ) discard;

  // Grazing rays cross tens of kilometres of slab. Rather than either
  // truncating them (which thins the deck exactly where it should be thickest)
  // or stepping 6 km at a time (which aliases into confetti), march a bounded
  // prefix at a sane step length and extrapolate the remaining optical depth
  // from what the prefix found.
  float path = t1 - t0;
  float marched = min( path, uMaxStep * float( SKY_STEPS ) );
  float dt = marched / float( SKY_STEPS );

  // Full-interval ordered offset. It has to be the full step: anything less
  // leaves the sample positions correlated across neighbouring scanlines, and
  // that correlation is exactly what prints as horizontal ridges. Spending the
  // whole interval converts a coherent structured artefact into an incoherent
  // pixel-scale one, which the alpha ramp below is then able to absorb.
  float jitter = skBayer4( gl_FragCoord.xy );
  float acc = 0.0;
  // Calibrated against the tapered profile: a vertical ray through a full-
  // coverage core integrates ~0.5 * uThick of density, so this lands it near
  // acc = 2.8 — comfortably past the alpha threshold, while a thin patch is
  // left translucent.
  float sigma = 5.6 / uThick;

  // Shading is taken at the transmittance-weighted CENTROID of the density
  // along the ray, not at a "first hit above a threshold". A first-hit test
  // snaps between step positions and stipples the whole cloud with band
  // flicker; a weighted mean is a smooth function of the ray direction.
  vec3 psum = vec3( 0.0 );
  float wsum = 0.0;

  for ( int i = 0; i < SKY_STEPS; i ++ ) {
    float t = t0 + ( float( i ) + jitter ) * dt;
    vec3 p = ro + rd * t;
    float d = cloudDensity( p );
    if ( d > 0.002 ) {
      float w = d * exp( -acc * 1.25 );
      psum += p * w;
      wsum += w;
      acc += d * dt * sigma;
    }
    if ( acc > 3.6 ) break;
  }
  // Extrapolate the unmarched tail, but well sub-linearly: a fully linear
  // extrapolation welds the horizon into an opaque wall and hides the sun.
  acc *= pow( path / max( marched, 1.0 ), 0.45 );
  if ( acc <= 0.006 || wsum <= 0.0 ) discard;

  vec3 hit = psum / wsum;

  // Two taps toward the sun: enough to make one bulge shadow the next, which
  // is all the self-shadowing a gouache cloud needs.
  float sl = uThick * 0.34;
  float s1 = cloudDensity( hit + uSunDir * sl );
  float s2 = cloudDensity( hit + uSunDir * sl * 3.2 );
  float sunT = exp( -( s1 * 2.9 + s2 * 1.5 ) );

  // "Am I near the top surface of this cloud?" — one tap straight up. Height in
  // the slab is the obvious substitute and it is wrong: a fair-weather pancake
  // sitting at the base has a fully sunlit crown but a low hf, so keying the
  // warm tone off hf paints every small cloud as though it were an underside.
  // A real occlusion test gets pancakes and towers right with the same term.
  float topness = 1.0 - clamp( cloudDensity( hit + vec3( 0.0, uThick * 0.30, 0.0 ) ) * 2.4,
                               0.0, 1.0 );

  // Widen the alpha ramp in proportion to how coarsely this ray was sampled.
  // A grazing ray steps through the slab far faster than an overhead one, so
  // its accumulated density carries real sampling noise, and pushing that
  // through a threshold tuned for a well-sampled vertical ray is what stipples
  // the horizon. Scaling the softness with the step length spends exactly as
  // much edge blur as the sampling error demands and no more — so the overhead
  // silhouettes, which is where the cloud shapes are actually read, stay crisp.
  float soft = uSoft * ( 1.0 + 4.5 * clamp( dt / uThick, 0.0, 1.0 ) );
  alpha = smoothstep( uThr - soft, uThr + soft, acc );

  // The silver lining is keyed off the ALPHA TRANSITION, not off raw optical
  // depth. Those are not the same set of pixels and the difference is the whole
  // artefact: any interior thin spot has a low optical depth too, so an
  // acc-driven rim fires along every internal crease and paints the cloud with
  // bright veins. alpha*(1-alpha) is non-zero only in the band where the
  // silhouette is actually resolving — opaque interior and empty sky both go to
  // zero — which is exactly and only where light wraps a real cloud edge.
  float rim = 4.0 * alpha * ( 1.0 - alpha );
  // A broader, much weaker skirt for genuinely thin cloud, kept clear of the
  // interior by the same reasoning.
  float translu = ( 1.0 - smoothstep( uThr * 0.9, uThr * 1.9, acc ) ) * ( 1.0 - alpha * 0.55 );

  // topness carries the warm-crown / cool-underside split; the sun
  // transmittance carries the form. Three gouache steps, no gradient. The
  // negative bias is what lets the darkest band actually occur — without it
  // every underside lands in the midtone and the whole sky goes pastel.
  float shade = clamp( topness * 0.46 + sunT * 0.78 * ( 1.0 - uRain * 0.30 )
                     + translu * 0.14 * ( 0.35 + 0.65 * fwd ) * ( 1.0 - uRain * 0.70 )
                     - 0.22, 0.0, 1.0 );
  shade = skBand( shade, 3.0, 0.075 );

  // A THREE-stop ramp, not a two-colour lerp. A straight mix from violet to
  // cream passes through neutral grey in the middle band, which is exactly the
  // muddy tone the art direction forbids; routing the midtone through a
  // saturated, brighter version of the shadow hue keeps the whole underside
  // cool and colourful and only lets warmth in at the crown.
  // The underside of a cloud is not lit by "less sun" — the sun does not reach
  // it at all. It is lit by the sky, so it takes the SKY's hue. Mixing the
  // ambient sky colour into the shadow end is what turns a flat grey base into
  // a violet one at sunset and a blue-lilac one at noon, from the same preset
  // data the rest of the world is lit by.
  vec3 shadowHue = mix( uCloudShadow, skSat( uSkyBounce, 1.30 ), 0.32 );
  // Storm decks are heavy: the same ramp, pulled down bodily.
  float moody = 1.0 - uRain * 0.40;
  vec3 cLow = skSat( shadowHue, 1.78 ) * 0.23 * moody;
  // The midtone leans a little toward the cloud's own body colour rather than
  // being a pure lift of the shadow hue, so the flank of a cumulus is a warm
  // lilac rather than a blue one — but only a little: past about a quarter the
  // whole deck goes pastel and the three tones stop reading as three.
  vec3 cMid = mix( skSat( shadowHue, 1.46 ) * 0.78, uCloudTint * 0.80, 0.20 ) * moody;
  // Even the brightest crown of a storm deck is a long way below cream: it has
  // kilometres of its own cloud above it, which no single-deck march can know
  // about. Pulling the top of the ramp down with rain stands in for that.
  // Sun colour rather than white in the crown: a cumulus top is lit by the key,
  // so at golden hour it is cream-amber and at noon it is near-white, from the
  // same expression.
  vec3 cHigh = mix( uCloudTint, uSunColor, 0.44 ) * 1.34 * ( 1.0 - uRain * 0.42 );
  col = shade < 0.5 ? mix( cLow, cMid, shade * 2.0 )
                    : mix( cMid, cHigh, shade * 2.0 - 1.0 );
  // Warm bounce onto the sunward faces. Gated hard into the brightest band so
  // it sharpens the crown instead of washing a little warmth over everything —
  // a broad version of this term is what turned the whole deck salmon.
  col += uSunColor * uSunEnergy * 0.30 * smoothstep( 0.55, 1.0, shade )
       * ( 0.30 + 0.70 * fwd ) * ( 1.0 - uRain * 0.60 );

  // Silver lining: the thin margins of a cloud with the sun behind it. Largely
  // suppressed in rain — a storm deck with bright rims everywhere reads as
  // smoke lit from inside, which is exactly what the storm frame was doing.
  col += uSunColor * uSunEnergy * pow( fwd, 4.0 ) * rim * 2.6 * ( 1.0 - uRain * 0.75 );
  dist = t0;
#else
  // Flat sheet: cirrus and high veil. One plane intersection, one thresholded
  // noise field, combed along the wind so it reads as fibrous rather than
  // blobby.
  float t = ( uBase - ro.y ) / rd.y;
  if ( t < 0.0 ) discard;
  // A sheet at 7 km reaches the ground 300 km away, so a ray only a couple of
  // degrees above the horizon smears one noise cell across a third of the
  // frame. The aerial-perspective fade below is not enough on its own — it
  // recolours the streak without removing it. Sheets simply end well above the
  // horizon, where the cumulus deck and the haze band take over.
  if ( rd.y < 0.055 ) discard;
  vec3 p = ro + rd * t;
  vec2 q = ( p.xz + uDrift ) * uScale;
  // Combed hard along the wind: cirrus is fibrous, and an isotropic noise field
  // at this altitude just reads as smoke.
  q.x *= 0.30;
  float n = skFbm2( q ) * 0.70 + skVal2( q * vec2( 5.5, 1.6 ) + vec2( uEvolve, 0.0 ) ) * 0.30;
  float a = smoothstep( uCovLo, uCovHi, n );
  if ( a <= 0.002 ) discard;

  float shade = skBand( clamp( a * 1.20 + 0.22, 0.0, 1.0 ), 3.0, 0.12 );
  vec3 cLow = skSat( mix( uCloudShadow, skSat( uSkyBounce, 1.30 ), 0.32 ), 1.40 ) * 0.85;
  vec3 cHigh = mix( uCloudTint, uSunColor, 0.22 ) * 1.22;
  col = mix( cLow, cHigh, shade );
  alpha = smoothstep( uThr - uSoft, uThr + uSoft, a );
  col += uSunColor * uSunEnergy * pow( fwd, 7.0 ) * ( 1.0 - alpha * 0.7 ) * 2.0;
  dist = t;
#endif

  // Aerial perspective on the clouds themselves: the deck must warm and pale
  // toward the horizon or it will sit in front of the sky instead of receding
  // into it.
  float f = clamp( 1.0 - exp( -uHazeDensity * min( dist, 60000.0 ) * 0.14 ), 0.0, 1.0 );
  float inscat = pow( clamp( mu * 0.5 + 0.5, 0.0, 1.0 ), 2.2 );
  // Saturate before blending, exactly as toon.js does to distant terrain.
  // Commandment 5: recession goes richer, not greyer. Blending straight to the
  // haze colour instead flattens the far deck into one formless cream field
  // with no banding left in it at all.
  col = skSat( col, 1.0 + f * 0.55 );
  col = mix( col, mix( uHazeCool, uHazeWarm, inscat ), f * 0.78 );
  // Distant deck must THIN, not just recolour, or the horizon becomes an opaque
  // wall and swallows both the sun and the warm band underneath it.
  alpha *= 1.0 - f * 0.86;

  // A fade into the horizon so the shell's own rim is never an edge. Volume
  // decks may run right down to it; sheets are already gone by 3 degrees.
#ifdef SKY_VOLUME
  // Volume decks end around 3 degrees. Below that a ray crosses tens of
  // kilometres of slab per step and the deck degenerates into a band of hard
  // little chips along the horizon; letting the dome's warm haze band own that
  // strip instead is both cheaper and what aerial perspective actually does.
  alpha *= smoothstep( 0.016, 0.082, rd.y ) * uOpacity;
#else
  alpha *= smoothstep( 0.055, 0.115, rd.y ) * uOpacity;
#endif
  if ( alpha <= 0.004 ) discard;

  gl_FragColor = vec4( max( col, vec3( 0.0 ) ), alpha );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const BIRD_VERT = /* glsl */ `
precision highp float;

attribute float aSpan;
attribute vec4 aBird;    // phase, orbit radius, angular speed, altitude
attribute vec2 aTrim;    // scale, flap rate

uniform float uTime;
uniform vec3 uCenter;

varying float vFade;
varying float vLift;
varying vec3 vRay;

void main() {
  float ang = aBird.x + uTime * aBird.z;
  vec3 c = uCenter + vec3( cos( ang ) * aBird.y, aBird.w, sin( ang ) * aBird.y );
  // A slow vertical breath, otherwise the flock reads as a rotating decal.
  c.y += sin( uTime * 0.31 + aBird.x * 2.7 ) * 3.4;

  vec3 fwd = vec3( -sin( ang ), 0.0, cos( ang ) );
  vec3 rgt = vec3( fwd.z, 0.0, -fwd.x );

  // Wings beat about the body axis; the tip travels further than the root, so
  // the dihedral is weighted by span. Beat is asymmetric (a slow, powered
  // downstroke and a fast recovery) which is what makes a silhouette read as a
  // bird rather than as a flapping triangle.
  float ph = uTime * aTrim.y + aBird.x * 5.1;
  float beat = sin( ph ) * 0.62 + sin( ph * 2.0 ) * 0.18;
  float dih = beat * 1.05 * pow( aSpan, 1.35 );

  float sx = position.x * cos( dih );
  float sy = abs( position.x ) * sin( dih );

  vec3 world = c + rgt * ( sx * aTrim.x ) + fwd * ( position.z * aTrim.x )
             + vec3( 0.0, sy * aTrim.x, 0.0 );

  vLift = clamp( beat * 0.5 + 0.5, 0.0, 1.0 );
  vec3 ray = world - cameraPosition;
  vFade = length( ray );
  vRay = ray / max( vFade, 1e-4 );
  gl_Position = projectionMatrix * viewMatrix * vec4( world, 1.0 );
}
`;

const BIRD_FRAG = /* glsl */ `
precision highp float;
varying float vFade;
varying float vLift;
varying vec3 vRay;

uniform vec3 uInk;
uniform vec3 uHazeWarm;
uniform vec3 uHazeCool;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunEnergy;
uniform float uHazeDensity;

void main() {
  // The top of the downstroke catches a little key light on the wing's upper
  // surface; the rest is a flat ink silhouette.
  vec3 c = mix( uInk, uInk + uSunColor * uSunEnergy * 0.35, vLift * 0.55 );
  float f = clamp( 1.0 - exp( -uHazeDensity * vFade * 1.9 ), 0.0, 0.86 );
  float inscat = pow( clamp( dot( vRay, uSunDir ) * 0.5 + 0.5, 0.0, 1.0 ), 3.0 );
  c = mix( c, mix( uHazeCool, uHazeWarm, inscat ), f );
  gl_FragColor = vec4( c, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ---------------------------------------------------------------------------
// Cloud shell definitions
// ---------------------------------------------------------------------------

/**
 * Ordered by importance, not by altitude: `budget().cloudLayers` takes the
 * first N, so the lowest tier still gets the deck that carries the look.
 * `base` is the altitude of the cloud BASE in metres — cumulus bases really are
 * a common flat altitude (the lifting condensation level), and honouring that
 * is most of why these read as clouds.
 */
const SHELLS = [
  {
    // Fair-weather cumulus: bases at the lifting condensation level around
    // 1.3 km, cells 600-1000 m across, vertical development up to a kilometre.
    // `scale` is 1/(metres per noise cell), and getting it wrong by a factor of
    // three is the difference between a sky and a fog bank — too coarse and
    // each cloud subtends 60 degrees and reads as a slab of weather rather than
    // as an object with a silhouette.
    id: 'cumulus', volume: true,
    base: 1280, thick: 1000, scale: 1 / 640,
    covLo: 0.530, covHi: 0.672, erode: 0.40, taper: 1.00,
    thr: 0.90, soft: 0.14, opacity: 1.0,
    drift: 5.6, evolve: 0.014, maxStep: 120,
    steps: { low: 9, medium: 12, high: 18, ultra: 24 },
    oct: { low: 1, medium: 2, high: 2, ultra: 3 },
  },
  {
    // Bigger, sparser congestus sitting well behind and above the hero deck.
    // Its only job is PARALLAX: two volumetric decks at different altitudes
    // slide past each other as the camera moves, and that relative motion is
    // most of what sells the sky as having depth rather than being a backdrop.
    id: 'congestus', volume: true,
    base: 2750, thick: 1500, scale: 1 / 1850,
    covLo: 0.575, covHi: 0.700, erode: 0.34, taper: 0.86,
    thr: 1.00, soft: 0.20, opacity: 0.50,
    drift: 2.9, evolve: 0.008, maxStep: 230,
    steps: { low: 5, medium: 7, high: 9, ultra: 12 },
    oct: { low: 1, medium: 1, high: 2, ultra: 2 },
  },
  {
    id: 'cirrus', volume: false,
    base: 7200, scale: 1 / 1500,
    covLo: 0.590, covHi: 0.780, thr: 0.44, soft: 0.22, opacity: 0.30,
    drift: 12.0, evolve: 0.034,
  },
  {
    id: 'veil', volume: false,
    base: 9800, scale: 1 / 5600,
    covLo: 0.620, covHi: 0.910, thr: 0.42, soft: 0.30, opacity: 0.12,
    drift: 18.0, evolve: 0.050,
  },
  {
    // Low, fast, ragged fractus below the main base. Almost pure taper and
    // heavy erosion, so it never forms a body — just torn shreds crossing in
    // front of the deck, which is the cheapest possible sense of wind.
    id: 'scud', volume: true,
    base: 620, thick: 260, scale: 1 / 400,
    covLo: 0.640, covHi: 0.790, erode: 0.62, taper: 1.25,
    thr: 0.85, soft: 0.20, opacity: 0.42,
    drift: 10.5, evolve: 0.032, maxStep: 70,
    steps: { low: 4, medium: 5, high: 7, ultra: 9 },
    oct: { low: 1, medium: 1, high: 2, ultra: 2 },
  },
];

// ---------------------------------------------------------------------------
// Preset plumbing
// ---------------------------------------------------------------------------

const PRESET_COLORS = ['sunColor', 'skyTop', 'skyMid', 'skyHorizon', 'hazeColor',
  'ambientSky', 'ambientGround', 'shadowTint', 'cloudTint', 'cloudShadow'];
const PRESET_NUMBERS = ['sunIntensity', 'hazeDensity', 'ambientIntensity',
  'exposure', 'bloom'];

function resolvePreset(nameOrPreset) {
  if (!nameOrPreset) return TIME_OF_DAY[DEFAULT_TIME_OF_DAY];
  if (typeof nameOrPreset === 'string') {
    return TIME_OF_DAY[nameOrPreset] || TIME_OF_DAY[DEFAULT_TIME_OF_DAY];
  }
  if (nameOrPreset.skyTop && nameOrPreset.sunDirection) return nameOrPreset;
  return TIME_OF_DAY[DEFAULT_TIME_OF_DAY];
}

function clonePreset(p, out = {}) {
  out.name = p.name;
  out.sunDirection = (out.sunDirection || new THREE.Vector3()).copy(p.sunDirection);
  for (const k of PRESET_COLORS) out[k] = (out[k] || new THREE.Color()).copy(p[k]);
  for (const k of PRESET_NUMBERS) out[k] = p[k];
  out.rain = rainOf(p);
  return out;
}

/**
 * How much rain a preset implies. Authored presets may carry an explicit
 * `rain`; otherwise the storm preset is the only wet one in the palette.
 */
function rainOf(p) {
  if (p.rain !== undefined) return p.rain;
  return /storm/i.test(p.name || '') ? 1 : 0;
}

// ---------------------------------------------------------------------------

export class SkySystem {
  constructor({ scene, renderer, quality, camera = null, seed = 'sky' } = {}) {
    this.scene = scene;
    this.renderer = renderer || null;
    this._camera = camera;
    this._tier = quality || Settings.qualityTier();
    this._budget = BUDGET[this._tier] || budget();
    this._rng = makeRng(seed);
    this._disposed = false;

    this._elapsed = 0;
    this._sunNdc = new THREE.Vector2(0, 0);
    /** False when the sun is behind the camera — the god-ray pass must skip. */
    this.sunVisible = false;

    const base = TIME_OF_DAY[Settings.get('timeOfDay') || DEFAULT_TIME_OF_DAY]
      || TIME_OF_DAY[DEFAULT_TIME_OF_DAY];
    this._from = clonePreset(base);
    this._to = base;
    this._preset = clonePreset(base);
    this._blendT = 1;
    this._blendDur = 0;

    // Wind that drives every cloud layer, so the whole sky moves as one system.
    this._windDir = new THREE.Vector2(0.87, 0.49).normalize();

    this.root = new THREE.Group();
    this.root.name = 'SkySystem';
    this.root.frustumCulled = false;
    this.root.renderOrder = -1000;
    if (scene) scene.add(this.root);

    this._sharedUniforms = {
      uSunDir: TOON_GLOBALS.sunDir,
      uSunColor: TOON_GLOBALS.sunColor,
      // Shared by reference with toon.js so the sky's idea of how bright the
      // sun is can never drift from the world's.
      uSunEnergy: TOON_GLOBALS.sunIntensity,
      uHazeWarm: { value: new THREE.Color() },
      uHazeCool: { value: new THREE.Color() },
      uHazeDensity: TOON_GLOBALS.hazeDensity,
      uTime: { value: 0 },
    };

    this._buildDome();
    this._buildClouds();
    this._buildBirds();
    this._buildLights();

    this._applyPreset(true);
  }

  // -------------------------------------------------------------------------
  // Construction
  // -------------------------------------------------------------------------

  _buildDome() {
    // 48x28 is enough: the shader is a pure function of direction, the mesh is
    // only there to rasterise the sphere of directions.
    this._domeGeo = new THREE.SphereGeometry(1, 48, 28);
    const u = this._sharedUniforms;
    this._domeMat = new THREE.ShaderMaterial({
      name: 'skyDome',
      uniforms: {
        uTop: { value: new THREE.Color() },
        uMid: { value: new THREE.Color() },
        uHorizon: { value: new THREE.Color() },
        uHaze: { value: new THREE.Color() },
        uCloudShadow: { value: new THREE.Color() },
        uHazeWarm: u.uHazeWarm,
        uHazeCool: u.uHazeCool,
        uSunDir: u.uSunDir,
        uSunColor: u.uSunColor,
        uSunEnergy: u.uSunEnergy,
        uSkyGain: { value: 1.14 },
        uRain: { value: 0 },
        uTime: u.uTime,
      },
      vertexShader: SHELL_VERT,
      fragmentShader: DOME_FRAG,
      side: THREE.BackSide,
      depthWrite: false,
      depthTest: true,
      fog: false,
    });
    this._dome = new THREE.Mesh(this._domeGeo, this._domeMat);
    this._dome.name = 'skyDome';
    this._dome.frustumCulled = false;
    this._dome.renderOrder = -1000;
    this._dome.matrixAutoUpdate = false;
    this._dome.updateMatrix();
    this.root.add(this._dome);
  }

  _buildClouds() {
    const count = clamp(this._budget.cloudLayers | 0, 1, SHELLS.length);
    const defs = SHELLS.slice(0, count);
    // Alpha-correct back to front: the highest deck is always the farthest.
    defs.sort((a, b) => b.base - a.base);

    // A cap rather than a full sphere: every shell discards below the horizon
    // anyway, and this halves the fragments the raymarch is even asked about.
    this._cloudGeo = new THREE.SphereGeometry(1, 44, 18, 0, Math.PI * 2, 0, Math.PI * 0.545);

    this._shells = [];
    const u = this._sharedUniforms;
    for (let i = 0; i < defs.length; i++) {
      const d = defs[i];
      const defines = {};
      if (d.volume) {
        defines.SKY_VOLUME = '';
        defines.SKY_STEPS = String((d.steps && d.steps[this._tier]) || 8);
        defines.SKY_OCT = String((d.oct && d.oct[this._tier]) || 2);
      }
      const mat = new THREE.ShaderMaterial({
        name: 'skyCloud:' + d.id,
        defines,
        uniforms: {
          uSunDir: u.uSunDir,
          uSunColor: u.uSunColor,
          uSunEnergy: u.uSunEnergy,
          uHazeWarm: u.uHazeWarm,
          uHazeCool: u.uHazeCool,
          uHazeDensity: u.uHazeDensity,
          uCloudTint: { value: new THREE.Color() },
          uCloudShadow: { value: new THREE.Color() },
          uSkyBounce: { value: new THREE.Color() },
          uRain: { value: 0 },
          uBase: { value: d.base },
          uThick: { value: d.thick || 1 },
          uScale: { value: d.scale },
          uCovLo: { value: d.covLo },
          uCovHi: { value: d.covHi },
          uErode: { value: d.erode || 0 },
          uTaper: { value: d.taper || 1 },
          uThr: { value: d.thr },
          uSoft: { value: d.soft },
          uOpacity: { value: d.opacity },
          uEvolve: { value: 0 },
          uDrift: { value: new THREE.Vector2() },
          uMaxStep: { value: d.maxStep || 200 },
        },
        vertexShader: SHELL_VERT,
        fragmentShader: CLOUD_FRAG,
        side: THREE.BackSide,
        transparent: true,
        depthWrite: false,
        depthTest: true,
        blending: THREE.NormalBlending,
        fog: false,
      });
      const mesh = new THREE.Mesh(this._cloudGeo, mat);
      mesh.name = 'skyCloud:' + d.id;
      mesh.frustumCulled = false;
      // Explicit order: three sorts transparents by renderOrder first, then by
      // view depth — and every shell sits at the camera, so depth would put
      // them in an arbitrary order relative to the world's own transparents.
      mesh.renderOrder = -970 + i;
      mesh.matrixAutoUpdate = false;
      mesh.updateMatrix();
      this.root.add(mesh);
      this._shells.push({ def: d, mesh, mat });
    }
  }

  _buildBirds() {
    const n = this._tier === 'low' ? 0 : 15;
    this._birds = null;
    if (!n) return;

    // A shallow swept V per bird: two triangles per wing so the wing can fold
    // without shearing, twelve vertices in total.
    const pos = [];
    const span = [];
    const push = (x, z, s) => { pos.push(x, 0, z); span.push(s); };
    for (const side of [-1, 1]) {
      push(0, 0.16, 0); push(0, -0.22, 0); push(side * 0.5, -0.10, 1);
      push(0, 0.16, 0); push(side * 0.5, -0.10, 1); push(side * 0.27, 0.06, 0.54);
    }

    const geo = new THREE.InstancedBufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('aSpan', new THREE.Float32BufferAttribute(span, 1));

    const bird = new Float32Array(n * 4);
    const trim = new Float32Array(n * 2);
    const r = this._rng.fork('birds');
    for (let i = 0; i < n; i++) {
      // Three loose sub-flocks rather than one ring — a single orbit reads as a
      // carousel the moment you watch it for two seconds.
      const flock = i % 3;
      const radius = [190, 330, 520][flock] * r.range(0.82, 1.2);
      const sign = flock === 1 ? -1 : 1;
      bird[i * 4 + 0] = r.range(0, Math.PI * 2) * 0.25 + flock * 2.1 + r.range(-0.35, 0.35);
      bird[i * 4 + 1] = radius;
      bird[i * 4 + 2] = sign * (14.0 / radius) * r.range(0.8, 1.25);
      // Elevations chosen so the flock sits between the horizon and the cloud
      // base from a camera near the ground: high enough to read against sky
      // rather than against terrain, low enough that a 4 m wingspan is still
      // several pixels across.
      bird[i * 4 + 3] = [125, 205, 290][flock] + r.range(-22, 22);
      // A gull is about 1.4 m across. These are 4-7 m, because a truthful one
      // at 400 m is a single pixel — and a single pixel that moves is noise,
      // not a bird. Scaled to about three pixels of wing at capture resolution.
      trim[i * 2 + 0] = r.range(4.4, 7.2);
      trim[i * 2 + 1] = r.range(5.2, 7.6);
    }
    geo.setAttribute('aBird', new THREE.InstancedBufferAttribute(bird, 4));
    geo.setAttribute('aTrim', new THREE.InstancedBufferAttribute(trim, 2));
    geo.instanceCount = n;

    const u = this._sharedUniforms;
    const mat = new THREE.ShaderMaterial({
      name: 'skyBirds',
      uniforms: {
        uTime: u.uTime,
        uCenter: { value: new THREE.Vector3() },
        uInk: { value: COL.inkMid.clone().multiplyScalar(0.7) },
        uHazeWarm: u.uHazeWarm,
        uHazeCool: u.uHazeCool,
        uSunDir: u.uSunDir,
        uSunColor: u.uSunColor,
        uSunEnergy: u.uSunEnergy,
        uHazeDensity: u.uHazeDensity,
      },
      vertexShader: BIRD_VERT,
      fragmentShader: BIRD_FRAG,
      side: THREE.DoubleSide,
      fog: false,
    });
    const mesh = new THREE.Mesh(geo, mat);
    mesh.name = 'skyBirds';
    mesh.frustumCulled = false;
    mesh.castShadow = false;
    mesh.receiveShadow = false;
    if (this.scene) this.scene.add(mesh);
    this._birds = { mesh, geo, mat, count: n };
  }

  _buildLights() {
    const b = this._budget;
    const n = clamp(b.shadowCascades | 0, 1, 4);
    const p = this._preset;

    this._cascades = [];
    for (let i = 0; i < n; i++) {
      // Only cascade 0 carries radiometric intensity. toon.js ignores direct
      // light contributions entirely (it lights from TOON_GLOBALS), but any
      // sibling that ships a stock material still needs exactly one sun — not
      // four stacked copies of it.
      const light = new THREE.DirectionalLight(p.sunColor, i === 0 ? p.sunIntensity : 0);
      light.name = 'sunCascade' + i;
      light.castShadow = true;
      // The far cascades cover 5-10x the area for the same visual weight, so
      // spending full resolution on them is pure waste.
      const size = i < 2 ? b.shadowMapSize : Math.max(1024, b.shadowMapSize >> 1);
      light.shadow.mapSize.set(size, size);
      light.shadow.radius = 1.4;
      light.shadow.camera.near = 0.5;
      light.shadow.camera.far = 1000;
      if (this.scene) {
        this.scene.add(light);
        this.scene.add(light.target);
      }
      this._cascades.push({ light, size, radius: 0, near: 0, far: 0 });
    }

    this._sunLight = this._cascades[0].light;

    this._hemi = new THREE.HemisphereLight(p.ambientSky, p.ambientGround, p.ambientIntensity);
    this._hemi.name = 'skyAmbient';
    if (this.scene) this.scene.add(this._hemi);

    this._splits = new Float32Array(n + 1);
  }

  // -------------------------------------------------------------------------
  // Time of day
  // -------------------------------------------------------------------------

  /**
   * Cross-fade the entire lighting rig. Everything the world reads — sky
   * colours, sun direction, sun colour, ambient, haze, shadow tint, cloud tint,
   * rain — moves together, because a partial transition looks like a bug.
   */
  setTimeOfDay(presetOrName, blendSeconds = 0) {
    const target = resolvePreset(presetOrName);
    if (blendSeconds > 0.001) {
      clonePreset(this._preset, this._from);
      this._to = target;
      this._blendDur = blendSeconds;
      this._blendT = 0;
    } else {
      clonePreset(target, this._from);
      this._to = target;
      this._blendDur = 0;
      this._blendT = 1;
      this._applyPreset(true);
    }
  }

  get preset() {
    return this._preset;
  }

  get sunLight() {
    return this._sunLight;
  }

  get sunScreenPos() {
    return this._sunNdc;
  }

  /** Cloud shell meshes, for a sibling that wants to hide the sky in photo mode. */
  get layers() {
    return this._shells;
  }

  // -------------------------------------------------------------------------
  // Per-frame
  // -------------------------------------------------------------------------

  update(dt, state) {
    if (this._disposed) return;
    const camera = (state && state.camera) || this._camera;
    this._elapsed = (state && state.elapsed !== undefined)
      ? state.elapsed : this._elapsed + dt;

    if (this._blendT < 1) {
      this._blendT = clamp01(this._blendT + dt / Math.max(this._blendDur, 1e-4));
      this._applyPreset(false);
    }

    const p = this._preset;
    const u = this._sharedUniforms;
    u.uTime.value = this._elapsed;

    // Cloud drift and internal evolution. Both are driven off elapsed time
    // rather than integrated per frame, so a capture at t = 40 s is identical
    // on every machine.
    const wx = this._windDir.x, wy = this._windDir.y;
    for (let i = 0; i < this._shells.length; i++) {
      const s = this._shells[i];
      const d = s.def;
      const drift = s.mat.uniforms.uDrift.value;
      drift.set(-wx * d.drift * this._elapsed, -wy * d.drift * this._elapsed);
      s.mat.uniforms.uEvolve.value = this._elapsed * d.evolve;
    }

    if (camera) {
      camera.updateMatrixWorld();
      this.root.position.copy(camera.position);
      this.root.updateMatrix();
      this.root.updateMatrixWorld(true);

      if (this._birds) {
        // Keep the flock in the same relative airspace so it is always
        // somewhere in frame, but let it lag so it does not feel welded on.
        const c = this._birds.mat.uniforms.uCenter.value;
        c.x = Math.round(camera.position.x / 220) * 220;
        c.z = Math.round(camera.position.z / 220) * 220;
        c.y = 0;
      }

      this._updateCascades(camera);
      this._updateSunScreen(camera);
    }

    // The one write that relights the world. Everything else in the game reads
    // TOON_GLOBALS; this is the only place it is authored.
    updateToonUniforms(p, this._elapsed, camera);

    // Must be recomputed after updateToonUniforms: it depends on the gained
    // sun and ambient intensities toon.js just wrote.
    this._updateHaze();
  }

  /** Recompute the lerped preset and push it into every consumer. */
  _applyPreset(force) {
    const t = this._blendT;
    if (t >= 1) {
      clonePreset(this._to, this._preset);
    } else {
      lerpTimeOfDay(this._from, this._to, t, this._preset);
      this._preset.rain = this._from.rain + (rainOf(this._to) - this._from.rain) * t;
    }
    const p = this._preset;

    const dm = this._domeMat.uniforms;
    dm.uTop.value.copy(p.skyTop);
    dm.uMid.value.copy(p.skyMid);
    dm.uHorizon.value.copy(p.skyHorizon);
    dm.uHaze.value.copy(p.hazeColor);
    dm.uCloudShadow.value.copy(p.cloudShadow);
    dm.uRain.value = p.rain;

    const rain = p.rain;
    for (let si = 0; si < this._shells.length; si++) {
      const s = this._shells[si];
      const d = s.def;
      const uni = s.mat.uniforms;
      uni.uCloudTint.value.copy(p.cloudTint);
      uni.uCloudShadow.value.copy(p.cloudShadow);
      uni.uSkyBounce.value.copy(p.ambientSky);
      uni.uRain.value = rain;
      // Storm: a lower, thicker, more continuous deck with a raggeder base —
      // but NOT a fully closed lid. A uniform overcast is a grey rectangle;
      // what makes a storm break read is that some structure survives.
      uni.uCovLo.value = d.covLo - rain * 0.125;
      uni.uCovHi.value = d.covHi - rain * 0.080;
      // Erosion DOWN in rain, not up. Raising it alongside coverage was the
      // mistake: a nearly continuous sheet chewed by heavy erosion becomes a
      // filigree of thin strands, every strand reads as fully sunlit because
      // nothing is above it or beside it, and the result is marbled smoke lit
      // from inside rather than a storm deck. A storm is MORE massive and LESS
      // detailed than fair weather.
      uni.uErode.value = (d.erode || 0) * (1 - rain * 0.45);
      // Taper down only slightly. It is tempting to flatten a storm deck hard,
      // but the height clip at the top of the slab then becomes reachable and
      // the deck grows a hard flat lid — the exact slab silhouette this whole
      // profile exists to avoid. Coverage, not taper, is what closes a sky.
      uni.uTaper.value = (d.taper || 1) * (1 - rain * 0.16);
      uni.uBase.value = d.base * (1 - rain * 0.26);
      if (d.thick) uni.uThick.value = d.thick * (1 + rain * 0.28);
      // High sheets are physically BEHIND a storm deck, so under rain they are
      // occluded — and rendering them anyway is worse than a no-op, because at
      // 12% alpha over a dark overcast they read as pale scratches on glass.
      uni.uOpacity.value = d.volume
        ? Math.min(1, d.opacity * (1 + rain * 0.32))
        : d.opacity * (1 - rain * 0.94);
    }

    for (let i = 0; i < this._cascades.length; i++) {
      const l = this._cascades[i].light;
      l.color.copy(p.sunColor);
      if (i === 0) l.intensity = p.sunIntensity;
    }
    this._hemi.color.copy(p.ambientSky);
    this._hemi.groundColor.copy(p.ambientGround);
    this._hemi.intensity = p.ambientIntensity;

    // A safety net only: the dome covers every pixel, so this is what you see
    // if the dome ever fails to compile. Never stomp a texture/cubemap a
    // sibling may have installed.
    if (this.scene) {
      if (!this.scene.background) this.scene.background = p.skyHorizon.clone();
      else if (this.scene.background.isColor) this.scene.background.copy(p.skyHorizon);
    }

    this._updateHaze();
  }

  /**
   * The exact two colours toon.js drives distant surfaces to — warm toward the
   * sun, cool-violet away from it. Duplicated here on purpose: the dome and the
   * world must converge on the same value at the horizon or there is a visible
   * line where the terrain stops. If toon.js's haze block is ever retuned this
   * must follow it.
   */
  _updateHaze() {
    const p = this._preset;
    const gain = 0.35 + TOON_GLOBALS.ambIntensity.value;
    const sunI = TOON_GLOBALS.sunIntensity.value;

    _col.copy(p.hazeColor);
    satColor(_col, 1.16).multiplyScalar(gain);

    const warm = this._sharedUniforms.uHazeWarm.value;
    warm.setRGB(
      _col.r * 1.10 + p.sunColor.r * sunI * 0.20,
      _col.g * 1.00 + p.sunColor.g * sunI * 0.20,
      _col.b * 0.86 + p.sunColor.b * sunI * 0.20
    );

    _hazeScratch.copy(p.ambientSky);
    satColor(_hazeScratch, 1.18).multiplyScalar(gain * 1.18);
    this._sharedUniforms.uHazeCool.value.copy(_col).lerp(_hazeScratch, 0.46);
  }

  // -------------------------------------------------------------------------
  // Shadow cascades
  // -------------------------------------------------------------------------

  /**
   * Fit one ortho shadow frustum per cascade to a slice of the view frustum.
   *
   * Three things matter and each of them is a visible artefact if you skip it:
   *  - the extent comes from the BOUNDING SPHERE of the slice, which is
   *    invariant under camera rotation, so the map does not resize as you steer;
   *  - the centre is snapped to whole shadow texels, so the map does not crawl
   *    as you drive (this is the difference between clean shadows and a
   *    permanent shimmer along every edge);
   *  - the light is pulled far enough back that a 210 m peak behind the slice
   *    still casts into it.
   */
  _updateCascades(camera) {
    const dir = this._preset.sunDirection;
    const b = this._budget;
    const n = this._cascades.length;
    const far = b.shadowDistance;
    const near = Math.max(camera.near || 0.1, 0.25);

    // Practical split scheme: mostly logarithmic so cascade 0 hugs the car,
    // with a little uniform mixed in so the last cascade is not absurdly deep.
    const LAMBDA = 0.78;
    this._splits[0] = near;
    for (let i = 1; i <= n; i++) {
      const f = i / n;
      const logS = near * Math.pow(far / near, f);
      const uniS = near + (far - near) * f;
      this._splits[i] = LAMBDA * logS + (1 - LAMBDA) * uniS;
    }

    // A stable up vector: only degenerate if the sun is within ~10 deg of
    // straight overhead, which no shipped preset is.
    if (Math.abs(dir.y) > 0.985) _up.set(0, 0, 1); else _up.set(0, 1, 0);

    const tanV = Math.tan((camera.fov || 60) * 0.5 * DEG);
    const aspect = camera.aspect || 16 / 9;
    const tanH = tanV * aspect;

    for (let ci = 0; ci < n; ci++) {
      const c = this._cascades[ci];
      const zn = this._splits[ci];
      const zf = this._splits[ci + 1];

      let k = 0;
      for (let e = 0; e < 2; e++) {
        const d = e === 0 ? zn : zf;
        const hy = d * tanV, hx = d * tanH;
        for (let sy = -1; sy <= 1; sy += 2) {
          for (let sx = -1; sx <= 1; sx += 2) {
            _corners[k++].set(sx * hx, sy * hy, -d).applyMatrix4(camera.matrixWorld);
          }
        }
      }

      _v1.set(0, 0, 0);
      for (let i = 0; i < 8; i++) _v1.add(_corners[i]);
      _v1.multiplyScalar(1 / 8);
      let radius = 0;
      for (let i = 0; i < 8; i++) radius = Math.max(radius, _v1.distanceTo(_corners[i]));
      // Quantise so a float wobble in aspect can never resize the map by a
      // fraction of a texel and reintroduce the crawl the snap just removed.
      radius = Math.ceil(radius * 8) / 8;
      c.radius = radius;

      const texel = (radius * 2) / c.size;
      _lookM.identity();
      _v2.copy(dir).negate();
      _lookM.lookAt(_origin, _v2, _up);
      _lookInv.copy(_lookM).transpose();          // pure rotation → inverse
      _v3.copy(_v1).applyMatrix4(_lookInv);
      _v3.x = Math.floor(_v3.x / texel) * texel;
      _v3.y = Math.floor(_v3.y / texel) * texel;
      _v1.copy(_v3).applyMatrix4(_lookM);

      // Room behind the slice for tall casters (the island peaks at ~210 m)
      // plus their own height above it.
      const back = radius + 380;
      c.light.position.copy(_v1).addScaledVector(dir, back);
      c.light.target.position.copy(_v1);
      c.light.target.updateMatrixWorld();
      c.light.updateMatrixWorld();

      const cam = c.light.shadow.camera;
      cam.left = -radius; cam.right = radius;
      cam.top = radius; cam.bottom = -radius;
      cam.near = 0.5;
      cam.far = back + radius + 60;
      cam.updateProjectionMatrix();

      // normalBias is in world units and does the real work; the depth bias is
      // a small constant on top, expressed in the shadow camera's own depth
      // range so it means the same thing on every cascade. Together they are
      // tuned to kill acne while keeping the offset far below one car-width, so
      // nothing peter-pans.
      c.light.shadow.normalBias = Math.max(0.022, texel * 1.7);
      c.light.shadow.bias = -(texel * 2.0 + 0.045) / (cam.far - cam.near);
      c.light.shadow.radius = ci === 0 ? 1.5 : 1.15;
    }
  }

  _updateSunScreen(camera) {
    _v1.copy(this._preset.sunDirection).multiplyScalar(10000).add(camera.position);
    _v1.project(camera);
    this.sunVisible = _v1.z > -1 && _v1.z < 1
      && _v1.x > -1.35 && _v1.x < 1.35 && _v1.y > -1.35 && _v1.y < 1.35;
    this._sunNdc.set(_v1.x, _v1.y);
  }

  // -------------------------------------------------------------------------

  dispose() {
    if (this._disposed) return;
    this._disposed = true;

    if (this.root.parent) this.root.parent.remove(this.root);
    this._domeGeo.dispose();
    this._domeMat.dispose();
    this._cloudGeo.dispose();
    for (const s of this._shells) s.mat.dispose();
    this._shells.length = 0;

    if (this._birds) {
      if (this._birds.mesh.parent) this._birds.mesh.parent.remove(this._birds.mesh);
      this._birds.geo.dispose();
      this._birds.mat.dispose();
      this._birds = null;
    }

    for (const c of this._cascades) {
      if (c.light.shadow && c.light.shadow.map) c.light.shadow.map.dispose();
      if (c.light.shadow && c.light.shadow.dispose) c.light.shadow.dispose();
      if (c.light.target.parent) c.light.target.parent.remove(c.light.target);
      if (c.light.parent) c.light.parent.remove(c.light);
      c.light.dispose();
    }
    this._cascades.length = 0;

    if (this._hemi) {
      if (this._hemi.parent) this._hemi.parent.remove(this._hemi);
      this._hemi.dispose();
      this._hemi = null;
    }
  }
}

export default SkySystem;
