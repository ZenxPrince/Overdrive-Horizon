/**
 * CEL SHADING — the look of the whole game lives in this file.
 *
 * Everything is built on `MeshStandardMaterial` and injected with
 * `onBeforeCompile`, which is the only way to keep three's shadow maps, fog,
 * `InstancedMesh`, morph targets and vertex colours working. We do NOT
 * hand-roll a ShaderMaterial: that path silently loses shadow maps and is the
 * usual reason toon shaders in Three.js look like flat vertex colour.
 *
 * What we replace is only the *lighting*. three still gives us:
 *   - albedo (`diffuse` * `map` * `vColor`),
 *   - a perturbed view-space `normal` (normal/bump maps included),
 *   - `getShadowMask()` — a single PCF-filtered shadow factor,
 * and we then light the surface entirely from `TOON_GLOBALS`. That indirection
 * is the point: the game has exactly one key light and one ambient rig, so a
 * single write in `updateToonUniforms()` relights every material in the world,
 * including ones created before the time of day changed.
 *
 * The five commandments (see palette.js) drive every constant here:
 *   1. no pure black / white  →  the darkest band still carries ambient,
 *   2. shadows COOL, light WARM  →  `toonShadeAlbedo()` rotates hue at MATCHED
 *      luminance, so shadowed grass reads blue-green instead of going to mud,
 *   3. cel banding  →  `toonBand()` quantises with a narrow soft edge, plus a
 *      wide warm wrap and a thin drawn fresnel rim,
 *   4. no hard silhouette  →  inverted-hull outlines with constant screen width,
 *   5. distance goes warm and MORE saturated  →  `TOON_HAZE`.
 */

import * as THREE from 'three';
import { COL, TIME_OF_DAY, DEFAULT_TIME_OF_DAY } from './palette.js';
import { Settings } from '../core/settings.js';

// ---------------------------------------------------------------------------
// Shared globals
// ---------------------------------------------------------------------------

/**
 * Perceptual gains applied to the palette's physical-ish light intensities.
 *
 * The presets are authored for a PBR pipeline (sunIntensity ≈ 3.1); a banded
 * ramp has no energy conservation, so we rescale. The ratio between these two
 * numbers is the whole mood of the game: physically, open shade is ~20% of
 * sunlight, but painters compress that to nearer 50% because a 5:1 range on
 * paper reads as a hole. Together with `shadeDark` these land the light-to-
 * shade step at roughly 1.6:1 in DISPLAY value — Oga, not Nikon.
 *
 * The absolute numbers matter as much as the ratio. Fill that approaches the
 * key in strength is the classic "flat CG" failure: it lifts the shadow into
 * the light's value range so the banding has nothing to divide, and because
 * skylight is blue it simultaneously drags the LIT mass toward neutral. A key
 * that carries ~2.2× the fill is what lets a single warm light own the picture.
 */
const SUN_GAIN = 0.32;
const AMB_GAIN = 0.60;

const _defaultPreset = TIME_OF_DAY[DEFAULT_TIME_OF_DAY];

/**
 * Uniform OBJECTS (not values) shared by reference with every material this
 * module creates. Sibling systems may read these — e.g. foliage.js needs
 * `wind` and `time` for its own shaders — but only `updateToonUniforms()`
 * should write them.
 *
 * `wind` packs (dirX, dirZ, strength, gustiness) into one vec4 so the wind
 * function is a single uniform fetch in the vertex shader.
 */
export const TOON_GLOBALS = {
  sunDir: { value: _defaultPreset.sunDirection.clone() },
  sunColor: { value: _defaultPreset.sunColor.clone() },
  sunIntensity: { value: _defaultPreset.sunIntensity * SUN_GAIN },
  shadowTint: { value: _defaultPreset.shadowTint.clone() },
  ambSky: { value: _defaultPreset.ambientSky.clone() },
  ambGround: { value: _defaultPreset.ambientGround.clone() },
  ambIntensity: { value: _defaultPreset.ambientIntensity * AMB_GAIN },
  hazeColor: { value: _defaultPreset.hazeColor.clone() },
  hazeDensity: { value: _defaultPreset.hazeDensity },
  /**
   * Scale height of the haze, in metres. Generous on purpose: the falloff is
   * applied from the SURFACE's altitude, but the sight-line to a distant ridge
   * spends most of its length down in the thick air near the observer. A tight
   * scale height therefore un-hazes exactly the far mountains that need it most
   * and brings them back through as olive mud.
   */
  hazeHeight: { value: 260.0 },
  time: { value: 0 },
  wind: { value: new THREE.Vector4(0.87, 0.49, 1.0, 1.0) },
  cameraPos: { value: new THREE.Vector3() },
};

/**
 * Push a time-of-day preset into the shared uniforms. Call ONCE per frame from
 * main.js (or the sky system) before rendering; every toon material in the
 * scene picks the change up on the same frame.
 *
 * `camera` is only used for `TOON_GLOBALS.cameraPos`, which exists for sibling
 * CPU code — the shaders themselves use three's built-in `cameraPosition`, so
 * split-screen still hazes correctly per eye.
 */
export function updateToonUniforms(preset, elapsed = 0, camera = null) {
  const p = preset || _defaultPreset;
  const g = TOON_GLOBALS;

  if (p.sunDirection) g.sunDir.value.copy(p.sunDirection).normalize();
  if (p.sunColor) g.sunColor.value.copy(p.sunColor);
  if (p.sunIntensity !== undefined) g.sunIntensity.value = p.sunIntensity * SUN_GAIN;
  if (p.shadowTint) g.shadowTint.value.copy(p.shadowTint);
  if (p.ambientSky) g.ambSky.value.copy(p.ambientSky);
  if (p.ambientGround) g.ambGround.value.copy(p.ambientGround);
  if (p.ambientIntensity !== undefined) g.ambIntensity.value = p.ambientIntensity * AMB_GAIN;
  if (p.hazeColor) g.hazeColor.value.copy(p.hazeColor);
  if (p.hazeDensity !== undefined) g.hazeDensity.value = p.hazeDensity;

  g.time.value = elapsed;

  // Gustiness breathes on two incommensurate periods so the world never falls
  // into a visible loop.
  const w = g.wind.value;
  w.w = 0.72 + 0.28 * Math.sin(elapsed * 0.11) * Math.sin(elapsed * 0.037 + 1.7);

  if (camera) g.cameraPos.value.setFromMatrixPosition(camera.matrixWorld);
}

// ---------------------------------------------------------------------------
// GLSL: the global wind function, shared verbatim with foliage.js
// ---------------------------------------------------------------------------

/**
 * The one true wind. Exported as a string so `foliage.js` can paste the exact
 * same maths into its own shaders — if trees, grass and banners disagree by a
 * single constant the world instantly stops feeling like one place.
 *
 * Contract:
 *   vec3 toonWind( vec3 worldPos, vec3 originPos, float t, vec4 wind,
 *                  float amount, float scale )
 *   worldPos  vertex position in world space
 *   originPos world position of the object/instance origin (the "root")
 *   t         TOON_GLOBALS.time
 *   wind      TOON_GLOBALS.wind  (dirX, dirZ, strength, gust)
 *   amount    per-material multiplier (0 = off)
 *   scale     per-material spatial-frequency multiplier (small props > 1)
 * Returns a WORLD-SPACE offset to add to `worldPos`.
 */
export const WIND_GLSL = /* glsl */ `
// Two travelling sheets at incommensurate frequencies: a single sine pulses
// visibly, two do not, and this is two cheap sines instead of a noise fetch.
float toonWindSheet( vec2 p, float t ) {
  return sin( p.x + t ) * 0.62 + sin( p.y * 1.37 - t * 1.23 ) * 0.38;
}

vec3 toonWind( vec3 wp, vec3 origin, float t, vec4 wind, float amount, float scale ) {
  if ( amount <= 0.0 ) return vec3( 0.0 );

  vec2 dir = normalize( wind.xy + vec2( 1e-5, 0.0 ) );
  float strength = wind.z;
  float gustEnv = wind.w;

  // Height above the root drives a cantilever response. Real stems bend as
  // roughly h^1.5 under uniform load; ^1.6 reads slightly springier on screen.
  float hy = max( wp.y - origin.y, 0.0 );
  float bend = pow( min( hy * 0.24, 1.0 ), 1.6 ) * ( 0.34 + hy * 0.055 );

  // Phase from the ORIGIN, not the vertex — every vertex of one plant must
  // sway in lockstep or the mesh shears apart.
  float along = dot( origin.xz, dir );
  float sway = toonWindSheet( vec2( along * 0.055, origin.x * 0.021 + origin.z * 0.017 ), t * 0.55 );

  // Big slow gust cells rolling downwind: the thing that makes a hillside of
  // grass read as weather rather than as an animation.
  float gust = ( 0.62 + 0.38 * sin( along * 0.011 - t * 0.33 ) ) * gustEnv;

  vec3 offset = vec3( dir.x, 0.0, dir.y ) * sway * bend * gust;

  // Leaf flutter: high spatial AND temporal frequency on all three axes, so a
  // canopy shimmers in place instead of sliding sideways as one blob.
  float f = t * 3.1;
  vec3 flutter = vec3(
    sin( wp.x * 2.6 * scale + f ),
    sin( wp.y * 2.9 * scale + f * 1.31 ),
    sin( wp.z * 2.4 * scale + f * 0.87 )
  );
  offset += flutter * ( 0.05 * min( hy, 3.0 ) ) * gust;

  // Bending shortens the reach: without this the canopy looks railed to a rod.
  offset.y -= abs( sway ) * bend * 0.14;

  return offset * strength * amount;
}
`;

// ---------------------------------------------------------------------------
// GLSL: shared helpers (banding, shadow hue shift, paper, haze)
// ---------------------------------------------------------------------------

const TOON_HELPERS_GLSL = /* glsl */ `
const vec3 TOON_LUMA = vec3( 0.2126, 0.7152, 0.0722 );

float toonLuma( vec3 c ) { return dot( c, TOON_LUMA ); }

// Saturation scale around luminance. Used to make shadows and distance MORE
// colourful, never washed to grey. Clamped at zero: a chroma push past the
// gamut floor would otherwise clip one channel and swing the hue.
vec3 toonSat( vec3 c, float s ) {
  float l = toonLuma( c );
  return max( vec3( 0.0 ), mix( vec3( l ), c, s ) );
}

/** A colour rescaled to unit luminance — i.e. its pure hue+chroma, no value. */
vec3 toonUnitLuma( vec3 c ) {
  return c / max( toonLuma( c ), 1e-3 );
}

float toonHash12( vec2 p ) {
  vec3 p3 = fract( p.xyx * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

float toonValue2( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = toonHash12( i );
  float b = toonHash12( i + vec2( 1.0, 0.0 ) );
  float c = toonHash12( i + vec2( 0.0, 1.0 ) );
  float d = toonHash12( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

/**
 * Quantise 0..1 into 'steps' tone bands. Each band boundary is a smoothstep
 * whose total width is 'soft' expressed in units of the INPUT range, so the
 * transition stays the same perceptual thickness whether there are 2 bands or
 * 5. Wide enough not to alias on a curved surface, narrow enough to still read
 * as a painted edge rather than a gradient.
 *
 * The result is then redistributed (see below), which is what turns an even
 * staircase into a painter's light / half-light / shade.
 */
float toonBand( float x, float steps, float soft ) {
  // 'steps' means what it says: the number of distinct tones, INCLUDING both
  // ends. So the quantiser runs over steps-1 intervals, not steps. Getting this
  // off by one is subtle and expensive — quantising into 'steps' cells and then
  // dividing by 'steps' yields steps+1 levels, which is why an earlier revision
  // rendered steps=2, 3 and 4 as near-identical four-tone ramps and made the
  // whole option look broken.
  float d = max( steps - 1.0, 1.0 );
  float v = clamp( x, 0.0, 1.0 ) * d;
  float i = floor( v );
  float f = v - i;
  // 'soft' is expressed in units of the INPUT range, so the transition keeps
  // the same perceptual thickness whether there are 2 bands or 5: wide enough
  // not to alias on a curved surface, narrow enough to still read as a painted
  // edge rather than as a gradient.
  float h = clamp( soft * d * 0.5, 0.02, 0.45 );
  float e = smoothstep( 0.5 - h, 0.5 + h, f );
  float b = clamp( ( i + e ) / d, 0.0, 1.0 );
  // Evenly spaced steps are what makes cel shading look like a posterise
  // filter. Painters do not place the half-tone halfway: it sits closer to the
  // light, so the lit mass reads as one broad shape with a narrow turn into
  // shade rather than as an even staircase. The gamma lifts the mid band, the
  // smoothstep then pushes both ends clear of it.
  b = pow( b, 0.85 );
  return b * b * ( 3.0 - 2.0 * b );
}

/**
 * The single most important function in the project: the colour a surface
 * takes when the key light does NOT reach it.
 *
 * A shadow is not "the albedo, but darker" — that is what makes CG look like
 * CG. Physically an unlit surface is lit by a small blue sky, so it loses
 * luminance, GAINS apparent chroma, and shifts hue toward the sky/indigo.
 *
 * Three separable decisions, in this order, so they can never fight:
 *   1. VALUE  — drop luminance,
 *   2. HUE    — rotate toward the tint at MATCHED luminance,
 *   3. CHROMA — restore what the rotation cost, bounded.
 */
vec3 toonShadeAlbedo( vec3 base, vec3 tint, float dark, float satBoost, float tintAmt ) {
  // 1. VALUE.
  vec3 c = base * dark;
  float lc = toonLuma( c );
  float have = length( c - vec3( lc ) );

  // 2. HUE. Mix toward the tint rescaled to the SAME luminance. Luma is linear
  //    in RGB, so a mix between two colours of equal luma is exactly
  //    luma-preserving — the hue can swing as hard as it likes without moving
  //    the surface off its band, which is what keeps the cel steps readable.
  //
  //    How hard to rotate is NOT one number. A surface with strong local colour
  //    keeps it in shade — its own reflectance still dominates whatever the sky
  //    is doing — while a neutral one has nothing to hold onto and takes the
  //    sky's hue almost entirely. Scaling the rotation by how little chroma the
  //    surface already carries is what lets a single constant serve both
  //    shadowed grass (must stay blue-GREEN, not blue) and a shadowed plaster
  //    wall (must go lilac, not merely grey).
  float grip = have / ( have + 0.55 * lc + 1e-4 );
  float t = clamp( tintAmt * mix( 1.25, 0.55, grip ), 0.0, 0.85 );
  vec3 shaded = mix( c, toonUnitLuma( tint ) * lc, t );

  // 3. CHROMA. Rotating one hue toward a near-opposite one passes close to
  //    grey, so step 2 costs colour — a warm cream against a cool indigo loses
  //    two thirds of its chroma at t = 0.35. Put it back.
  //
  //    This is where every naive version of the effect dies, and the failure is
  //    specifically RENORMALISATION: rescaling the residual chroma vector back
  //    to its original length. When the two hues nearly cancel, that residual
  //    is a short, ill-conditioned vector whose direction is mostly numerical
  //    accident, and stretching it back to full length turns a cream terrace's
  //    shadow into lurid magenta carrying MORE chroma than the sunlit side.
  //    (Measured: 0.153 → 0.059 → amplified 2.7× into #6d4b7a poster paint.)
  //
  //    So the restoration is a bounded SATURATION around the unchanged luma
  //    instead. 'lost' asks for exactly the chroma the rotation destroyed, the
  //    1.9 cap means the worst case is an under-saturated shadow rather than a
  //    wrong-hued one, and 'kMax' stops the boost driving any channel through
  //    the gamut floor — a clipped channel is a silent hue swing, and at low
  //    luminance it is a large one.
  vec3 ch = shaded - vec3( lc );
  float lost = have / max( length( ch ), 1e-4 );
  float minC = min( ch.r, min( ch.g, ch.b ) );
  float kMax = minC < -1e-5 ? ( 0.92 * lc ) / -minC : 8.0;
  float k = min( satBoost * min( lost, 1.9 ), kMax );
  return max( vec3( 0.0 ), vec3( lc ) + ch * k );
}

/**
 * The hemisphere fill, given a world normal.
 *
 * Two deliberate departures from a stock HemisphereLight, both aimed at the
 * same failure: a raw sky colour is a very blue light, and using it neat paints
 * every shadow in the frame cyan and every lit surface toward neutral.
 *   - 30% toward its own luma: stands in for the multi-bounce that a real
 *     landscape provides and that a two-colour hemisphere model has no way to
 *     express. Skylight reaching a shadow has already bounced off warm ground.
 *   - a pinch of the key's hue: the sun lights the whole sky, so even the
 *     "cool" fill carries some of the sun's colour. Cheap, and it is the
 *     difference between a lilac shadow and a swimming-pool one.
 */
vec3 toonAmbient( vec3 wN, vec3 sky, vec3 ground, vec3 sunHue ) {
  vec3 raw = mix( ground, sky, 0.5 + 0.30 * wN.y );
  vec3 a = mix( raw, vec3( toonLuma( raw ) ), 0.30 );
  return mix( a, toonUnitLuma( sunHue ) * toonLuma( a ), 0.16 );
}
`;

const TOON_UNIFORMS_GLSL = /* glsl */ `
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uShadowTint;
uniform vec3 uAmbSky;
uniform vec3 uAmbGround;
uniform float uAmbIntensity;
uniform vec3 uHazeColor;
uniform float uHazeDensity;
uniform float uHazeHeight;
uniform float uToonTime;
uniform vec4 uWind;

uniform float uToonSteps;
uniform float uToonBandSoft;
uniform float uToonWrap;
uniform float uToonWrapGlow;
uniform float uToonShadowDepth;
uniform float uToonShadeDark;
uniform float uToonShadeSat;
uniform float uToonShadeTint;
uniform float uToonScatter;
uniform float uToonBleach;
uniform vec3 uToonRimColor;
uniform float uToonRimPower;
uniform float uToonRimStrength;
uniform float uToonRimThreshold;
uniform float uToonSpecular;
uniform float uToonSpecPower;
uniform float uToonDither;
uniform float uToonHatch;
uniform float uToonHazeAmount;
uniform float uToonWindAmount;
uniform float uToonWindScale;
#ifdef TOON_SHADECOLOR
uniform vec3 uToonShadeColor;
#endif
#ifdef TOON_FOLIAGE
uniform float uToonTranslucency;
#endif
#ifdef TOON_WATER
uniform vec3 uToonWaterShallow;
uniform vec3 uToonWaterMid;
uniform vec3 uToonWaterDeep;
uniform vec3 uToonFoamColor;
uniform float uToonWaterScale;
uniform float uToonWaterSpeed;
uniform float uToonWaterChop;
#endif
`;

/**
 * Replaces `#include <project_vertex>`. Identical to three's chunk except the
 * world position is materialised so wind can displace it, and stashed in a
 * varying for haze. `viewMatrix * worldPos` === `modelViewMatrix * objPos`, so
 * nothing about instancing/batching changes.
 */
const TOON_PROJECT_GLSL = /* glsl */ `
vec4 mvPosition = vec4( transformed, 1.0 );
#ifdef USE_BATCHING
  mvPosition = batchingMatrix * mvPosition;
#endif
#ifdef USE_INSTANCING
  mvPosition = instanceMatrix * mvPosition;
#endif
vec4 toonWorld4 = modelMatrix * mvPosition;
#ifdef TOON_WIND
  {
    // The instance/object origin is the pivot the whole plant bends around.
    vec4 toonOrigin4 = vec4( 0.0, 0.0, 0.0, 1.0 );
    #ifdef USE_BATCHING
      toonOrigin4 = batchingMatrix * toonOrigin4;
    #endif
    #ifdef USE_INSTANCING
      toonOrigin4 = instanceMatrix * toonOrigin4;
    #endif
    toonOrigin4 = modelMatrix * toonOrigin4;
    toonWorld4.xyz += toonWind( toonWorld4.xyz, toonOrigin4.xyz, uToonTime, uWind,
                                uToonWindAmount, uToonWindScale );
  }
#endif
vToonWorld = toonWorld4.xyz;
mvPosition = viewMatrix * toonWorld4;
gl_Position = projectionMatrix * mvPosition;
`;

/** Shadow coordinates must be built from the WIND-DISPLACED world position. */
const TOON_WORLDPOS_GLSL = /* glsl */ `
#if defined( USE_ENVMAP ) || defined( DISTANCE ) || defined ( USE_SHADOWMAP ) || defined ( USE_TRANSMISSION ) || NUM_SPOT_LIGHT_COORDS > 0
  vec4 worldPosition = vec4( vToonWorld, 1.0 );
#endif
`;

/**
 * `lights_fragment_begin` is removed wholesale; these four locals are all that
 * later stock chunks (`aomap_fragment`, the clearcoat tail) still reference.
 */
const TOON_LIGHTS_STUB_GLSL = /* glsl */ `
vec3 geometryPosition = - vViewPosition;
vec3 geometryNormal = normal;
vec3 geometryViewDir = ( isOrthographic ) ? vec3( 0.0, 0.0, 1.0 ) : normalize( vViewPosition );
vec3 geometryClearcoatNormal = vec3( 0.0 );
`;

const TOON_SHADE_GLSL = /* glsl */ `
// ===== SUNSET RUNNERS cel shading =========================================
vec3 toonAlbedo = diffuseColor.rgb;

#ifdef TOON_DITHER
  {
    // Screen-space paper tooth. Anchored to the pixel grid rather than to the
    // surface, exactly like ink sitting on paper the camera is looking through;
    // it keeps big flat fills (sky-facing roofs, road, walls) from reading as
    // dead vector shapes. 2-3% only — visible as texture, not as noise.
    float paper = toonValue2( gl_FragCoord.xy * 0.83 ) * 0.58
                + toonValue2( gl_FragCoord.xy * 0.19 ) * 0.42;
    float weave = sin( gl_FragCoord.x * 1.93 ) * sin( gl_FragCoord.y * 1.87 );
    toonAlbedo *= 1.0 + ( paper - 0.5 ) * uToonDither * 2.0 + weave * uToonDither * 0.25;
  }
#endif

float toonAO = 1.0;
#ifdef USE_AOMAP
  toonAO = ( texture2D( aoMap, vAoMapUv ).r - 1.0 ) * aoMapIntensity + 1.0;
#endif

// 'normal' carries normal-map perturbation and is view-space; rotate it back to
// world by multiplying from the left (== transpose == inverse for a rotation),
// which is cheaper and more accurate than shipping a second varying.
vec3 wN = normalize( ( vec4( normal, 0.0 ) * viewMatrix ).xyz );
vec3 toCam = cameraPosition - vToonWorld;
float toonDist = length( toCam );
vec3 wV = toCam / max( toonDist, 1e-4 );
vec3 wL = normalize( uSunDir );
// Kept before any water perturbation: view-dependent terms have to use the
// smooth surface normal or the chop turns a fresnel sheet into blotches.
vec3 wNBase = wN;
// How far the CAMERA is looking into the sun. Backlighting is a property of the
// shot, not of the surface, and both the wrap glow and the rim scale with it —
// that is the difference between a rim light and a permanent white halo.
float toonIntoSun = smoothstep( -0.15, 0.85, dot( -wV, wL ) );

#ifdef TOON_WATER
  float toonWave = 0.0;
  {
    vec2 wq = vToonWorld.xz * uToonWaterScale;
    float t = uToonTime * uToonWaterSpeed;
    // Three travelling sheets ≈ a painted chop, with zero texture fetches.
    vec2 grad = vec2( 0.0 );
    grad += vec2( cos( wq.x + wq.y * 0.6 + t * 1.7 ), cos( wq.y - wq.x * 0.4 + t * 1.7 ) ) * 0.55;
    grad += vec2( cos( wq.x * 2.3 - wq.y * 1.7 - t * 2.4 ), cos( wq.y * 2.1 + wq.x * 1.3 - t * 2.4 ) ) * 0.30;
    grad += vec2( cos( wq.x * 5.1 + wq.y * 3.9 + t * 3.6 ), cos( wq.y * 4.7 - wq.x * 4.3 + t * 3.6 ) ) * 0.13;
    toonWave = sin( wq.x + wq.y * 0.6 + t * 1.7 ) * 0.55
             + sin( wq.x * 2.3 - wq.y * 1.7 - t * 2.4 ) * 0.30
             + sin( wq.x * 5.1 + wq.y * 3.9 + t * 3.6 ) * 0.15;
    wN = normalize( wN + vec3( grad.x, 0.0, grad.y ) * uToonWaterChop );

    // Colour is a slow, large-scale deep↔mid drift with thin painted CREST
    // LINES on top. Quantising the wave field into areas instead of lines is
    // the trap here: it turns open water into a dairy cow. A painter draws the
    // ridge of each swell, not a map of its regions.
    float drift = 0.5 + 0.5 * sin( wq.x * 0.19 + wq.y * 0.24 - t * 0.21 );
    vec3 waterCol = mix( uToonWaterDeep, uToonWaterMid, 0.35 + 0.55 * drift );
    float crestLine = smoothstep( 0.86, 0.995, toonWave * 0.42 + 0.58 );
    waterCol = mix( waterCol, uToonWaterShallow, crestLine * 0.6 );
    toonAlbedo = waterCol * toonAlbedo / max( diffuse, vec3( 0.04 ) );
  }
#endif

float ndl = dot( wN, wL );

float toonShadow = getShadowMask();
// Grazing geometry is the only place PCF acne shows, and it is already sitting
// in the darkest band, so forcing it lit kills the acne with no peter-panning.
toonShadow = mix( 1.0, toonShadow, smoothstep( 0.0, 0.24, ndl ) );
#ifdef TOON_SHADOWEDGE
  {
    // PAINTED SHADOW EDGE. A PCF penumbra is a perfectly smooth offset of the
    // caster's silhouette, which is exactly what a photograph looks like and
    // exactly what a brush does not: gouache lays a shadow as a shape with a
    // slightly ragged, hand-cut boundary. Two octaves of world-space noise
    // wobble the mask by a few centimetres before it is thresholded.
    //
    // World space, not screen space: a screen-space wobble crawls over the
    // geometry as the camera moves and reads as noise rather than as paint.
    // The amplitude is small and the threshold below is saturating, so the
    // shadow's INTERIOR is untouched — only the penumbra band moves.
    float e = toonValue2( vToonWorld.xz * 1.9 + vToonWorld.y * 1.3 ) - 0.5
            + ( toonValue2( vToonWorld.xz * 6.1 - vToonWorld.y * 2.7 ) - 0.5 ) * 0.45;
    toonShadow = clamp( toonShadow + e * uToonShadowEdge, 0.0, 1.0 );
  }
#endif
// Slight expansion of the penumbra: the quantiser downstream turns a razor
// shadow edge into stair-steps, a hair of softness turns it into a brush line.
toonShadow = smoothstep( 0.06, 0.88, toonShadow );

// Wrapped diffuse — the terminator is pushed past 90° so light "leaks" around
// the form the way gouache does, instead of stopping dead at the tangent.
float wrapped = clamp( ( ndl + uToonWrap ) / ( 1.0 + uToonWrap ), 0.0, 1.0 );
float key = wrapped * mix( uToonShadowDepth, 1.0, toonShadow );
float band = toonBand( key, uToonSteps, uToonBandSoft );

vec3 sunCol = uSunColor * uSunIntensity;

// A CAST shadow is cooler than a surface merely facing away: it sees only sky,
// where a self-shaded facet still catches warm bounce off whatever is next to
// it. Half a stop of extra hue rotation is enough to tell the two apart, and it
// is what stops a shadow lying across a lit field from reading as dirt.
float toonCast = 1.0 - toonShadow;
vec3 shadeAlb = toonShadeAlbedo( toonAlbedo, uShadowTint, uToonShadeDark,
                                 uToonShadeSat,
                                 uToonShadeTint * ( 1.0 + 0.30 * toonCast ) );
#ifdef TOON_SHADECOLOR
  // An authored shadow colour (car paints, banners) wins, but still lets a
  // texture modulate it — hence the ratio against the flat base colour.
  shadeAlb = mix( shadeAlb, uToonShadeColor * ( toonAlbedo / max( diffuse, vec3( 0.04 ) ) ), 0.85 );
#endif

#ifdef TOON_HATCH
  {
    // Cross-hatching only in the darkest band, screen-space so it reads as
    // drawn marks rather than as a decal stuck to the rock. Faded out with
    // distance: at 100 m the strokes are sub-pixel and would only shimmer.
    float darkest = 1.0 - smoothstep( 0.0, 0.62 / max( uToonSteps, 1.0 ), band );
    vec2 fc = gl_FragCoord.xy;
    float a = sin( ( fc.x + fc.y * 1.15 ) * 0.72 );
    float b = sin( ( fc.x * 1.1 - fc.y ) * 0.94 + 1.9 );
    float marks = smoothstep( 0.55, 0.98, max( a, b * 0.9 ) );
    float fade = 1.0 - smoothstep( 45.0, 130.0, toonDist );
    shadeAlb *= 1.0 - marks * darkest * uToonHatch * 0.22 * fade;
  }
#endif

// The brightest band bleaches toward the key light's own hue. Sunlit gouache
// does not just get brighter, it drifts toward the colour of the light — this
// is the cheapest single term that separates "warm afternoon" from "grey CG".
vec3 litAlb = toonAlbedo * mix( vec3( 1.0 ), toonUnitLuma( uSunColor ),
                                uToonBleach * smoothstep( 0.55, 1.0, band ) );

vec3 albedoBanded = mix( shadeAlb, litAlb, band );

// Hemisphere fill: cool from the sky above, warm bounce from the ground below,
// tempered by toonAmbient() so it reads as air rather than as a blue lamp.
vec3 ambShade = toonAmbient( wN, uAmbSky, uAmbGround, uSunColor ) * uAmbIntensity * toonAO;
// The lit mass gets a DIFFERENT fill: weaker, and pulled most of the way to the
// key's own hue. Adding neat skylight on top of sunlight is what quietly turns
// a golden hour into office lighting — the blue fill cancels the warm key and
// the picture lands on neutral. A sunlit surface has to be ONE warm colour.
vec3 ambLit = mix( ambShade, toonUnitLuma( uSunColor ) * toonLuma( ambShade ), 0.55 ) * 0.74;
vec3 amb = mix( ambShade, ambLit, band );

vec3 toonLit = albedoBanded * ( amb + sunCol * band );

// AIRLIGHT FLOOR. Every fill term above is a MULTIPLIER, so a dark albedo —
// bark, a tyre, ink on a sign — multiplies its way to black however generous
// the fill is, and black is forbidden by commandment 1. This adds a small
// absolute amount of scattered sky, which lifts the darks into indigo and is
// invisible against anything already bright. It is also the physically honest
// term: the shadow really is receiving light that never touched the surface.
toonLit += toonSat( uShadowTint, 1.05 ) * ( uAmbIntensity * uToonScatter )
         * ( 1.0 - 0.60 * band ) * toonAO;

// Wide warm WRAP glow riding the terminator — Ghibli backlighting. Peaks where
// NdotL crosses zero and dies both ways, so it draws a soft golden seam
// between the lit and shaded masses instead of brightening either. Half the
// glow carries the light's own colour rather than the albedo's, because an
// albedo-only term can only ever make a dark thing a slightly less dark thing,
// and the whole point is that a backlit trunk goes GOLD along its edge.
float leak = pow( clamp( 1.0 - abs( ndl ) * 1.25, 0.0, 1.0 ), 2.2 );
toonLit += mix( toonAlbedo, vec3( 1.0 ), 0.45 ) * sunCol * leak * uToonWrapGlow
         * ( 0.65 + 0.85 * toonIntoSun ) * mix( 0.30, 1.0, toonShadow );

// Fresnel RIM. Deliberately a thin DRAWN LINE, not a glow: the threshold sits
// high and the ramp across it is narrow, so only the last few degrees before
// the silhouette light up.
float fres = pow( clamp( 1.0 - abs( dot( wNBase, wV ) ), 0.0, 1.0 ), uToonRimPower );
// The gate has to survive BACKLIGHT, which is the case this term exists for.
// On the silhouette of a backlit form the normal is perpendicular to the view
// and very nearly perpendicular to the light too, so NdotL sits around zero:
// the obvious gate ("only where NdotL is comfortably positive") switches the
// rim off in precisely the shot it is supposed to carry. So the gate opens from
// slightly negative NdotL, and the strength instead keys off how far the CAMERA
// is looking into the sun.
//
// That second factor is the one that matters. A fresnel running all the way
// round a form at constant strength is not a rim light, it is a halo, and a
// halo on every object in a FRONT-lit frame is the loudest "this is a cheap
// toon shader" tell there is. Front-lit, the term is held to under a third of
// its strength; it only opens up when the camera is actually shooting into the
// sun and a real rim would be there to see.
float sunSide = smoothstep( -0.25, 0.34, ndl );
float rim = smoothstep( uToonRimThreshold, uToonRimThreshold + 0.10, fres )
          * sunSide * ( 0.26 + 0.80 * toonIntoSun );
toonLit += uToonRimColor * rim * uToonRimStrength * 0.5
         * ( 0.35 + 0.80 * toonLuma( sunCol ) ) * mix( 0.40, 1.0, toonShadow );

#ifdef TOON_SPEC
  {
    // ONE hard-edged quantised highlight. A Blinn-Phong falloff blob is the
    // single fastest way to make a car look like injection-moulded plastic.
    vec3 H = normalize( wL + wV );
    float sp = pow( clamp( dot( wN, H ), 0.0, 1.0 ), uToonSpecPower );
    sp = smoothstep( 0.34, 0.55, sp );
    toonLit += sunCol * sp * uToonSpecular * mix( 0.15, 1.0, toonShadow );
  }
#endif

#ifdef TOON_FOLIAGE
  {
    // Transmission through a thin leaf: the sun behind the canopy makes it
    // glow, which is 90% of why Ghibli trees feel alive. Broken up by a coarse
    // world-space noise and killed off in the lit band, so a canopy reads as
    // clumps of glowing leaves rather than as one uniformly emissive cone.
    float back = clamp( -dot( wV, wL ), 0.0, 1.0 );
    // Contrasty, not a gentle wobble: a backlit canopy is a mosaic of blazing
    // gaps and opaque clumps. A low-amplitude modulation just makes the whole
    // cone uniformly brighter, which is the "glowing green blob" failure.
    float n = toonValue2( vToonWorld.xz * 1.7 + vToonWorld.y * 0.9 );
    float clump = 0.22 + 1.05 * smoothstep( 0.30, 0.78, n );
    // Thickness stand-in. A canopy has no thickness channel, but the leaf layer
    // IS thinnest where the surface turns away from us, so a fresnel term is a
    // free and surprisingly convincing proxy. Without it the glow is uniform
    // over the whole cone and a backlit tree renders as one luminous green
    // blob — the mass has to stay dark for the burning edges to mean anything.
    float thin = mix( 0.30, 1.0, pow( clamp( 1.0 - abs( dot( wNBase, wV ) ), 0.0, 1.0 ), 1.4 ) );
    toonLit += toonAlbedo * sunCol * pow( back, 2.2 ) * uToonTranslucency * clump * thin
             * ( 1.0 - 0.55 * band ) * mix( 0.35, 1.0, toonShadow );
  }
#endif

#ifdef TOON_WATER
  {
    // Sky bounce at grazing angles: one flat painted sheet toward the horizon,
    // driven by the SMOOTH normal so it stays a single calm plane of colour.
    float fw = pow( 1.0 - clamp( dot( wNBase, wV ), 0.0, 1.0 ), 3.4 );
    vec3 skyRef = uAmbSky * uAmbIntensity * 1.55 + sunCol * 0.10;
    toonLit = mix( toonLit, skyRef, smoothstep( 0.18, 0.72, fw ) * 0.45 );
    // Painted crest foam: the very top of the chop only, and never opaque —
    // white blobs on open water read as a dairy cow, not as spray.
    float crest = smoothstep( 0.90, 0.998, toonWave * 0.5 + 0.5 );
    toonLit = mix( toonLit, uToonFoamColor * ( amb + sunCol * 0.85 ), crest * 0.26 );
  }
#endif

toonLit += totalEmissiveRadiance;

#ifdef TOON_HAZE
  {
    // Aerial perspective. Exponential in distance, with a height falloff so a
    // ridge line stays crisp against a hazy valley. Two deliberate deviations
    // from physical fog: the object's own colour is SATURATED as it recedes
    // before being blended (so distance goes rich, never grey), and the haze
    // itself warms toward the sun as a cheap in-scattering stand-in.
    vec3 viewRay = -wV;
    float hFall = exp( -max( vToonWorld.y, 0.0 ) / max( uHazeHeight, 1.0 ) );
    float f = 1.0 - exp( -uHazeDensity * toonDist * mix( 1.0, hFall, 0.45 ) );
    f = clamp( f * uToonHazeAmount, 0.0, 1.0 );

    float inscatter = pow( clamp( dot( viewRay, wL ) * 0.5 + 0.5, 0.0, 1.0 ), 2.2 );
    // Scaled so a fully hazed surface lands on the same value as the painted
    // sky's horizon band — distance dissolves INTO the sky rather than stopping
    // at a visible seam.
    float hazeGain = 0.35 + uAmbIntensity;
    vec3 hazeWarm = toonSat( uHazeColor, 1.16 ) * hazeGain * vec3( 1.10, 1.00, 0.86 )
                  + sunCol * 0.20;
    // AWAY from the sun, distance must go blue-violet, not cream. This is not
    // decoration: green hills blended toward a warm cream pass straight through
    // olive, and olive is the single ugliest colour a painted landscape can
    // produce. Steering the far haze cool keeps recession reading as air.
    vec3 hazeCool = mix( toonSat( uHazeColor, 1.16 ) * hazeGain,
                         toonSat( uAmbSky, 1.18 ) * hazeGain * 1.18, 0.46 );
    // Even the anti-sun side of the sky is warmed by the whole scattering
    // volume; keeping a third of the warm mix everywhere stops the far ground
    // from sliding through olive on its way to the cool end.
    vec3 haze = mix( hazeCool, hazeWarm, 0.32 + 0.68 * inscatter );

    toonLit = toonSat( toonLit, 1.0 + f * 0.9 );
    toonLit = mix( toonLit, haze, f );
  }
#endif

outgoingLight = toonLit;
// ===== end cel shading ====================================================
`;

// ---------------------------------------------------------------------------
// Material factory
// ---------------------------------------------------------------------------

const _materialCache = new Map();

const _lum = (c) => c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722;
const _tintScratch = new THREE.Color();

/**
 * Derive a dark, COOL, hue-preserving line colour. Three rules: the line keeps
 * a memory of the object's own hue (a red car gets a maroon line, not a grey
 * one), its chroma is pulled well down (a violet car must not get a electric
 * blue line — at low luminance a saturated hue needs a huge channel value and
 * that channel is what the eye sees), and it lands in the same colour family as
 * the shadows, because a black outline against warm gouache reads as clip-art.
 */
function outlineColorFor(base, tint, strength = 1.0) {
  const c = base.clone();
  const l = _lum(c);
  // A REFLECTANCE, not a final colour — the outline shader lights it with the
  // same ambient the surfaces get, so lines darken at dusk with everything else
  // and can never end up brighter than the shaded side they are drawn against.
  const target = 0.075 + 0.150 * l;
  c.multiplyScalar(target / Math.max(l, 0.004));
  // Pull the chroma halfway to neutral before tinting. Without this a strongly
  // coloured base survives the value drop as a single blazing channel.
  c.r = target + (c.r - target) * 0.5;
  c.g = target + (c.g - target) * 0.5;
  c.b = target + (c.b - target) * 0.5;
  _tintScratch.copy(tint).multiplyScalar(target / Math.max(_lum(tint), 0.004));
  c.lerp(_tintScratch, 0.5 * Math.min(Math.max(strength, 0), 1.5));
  // Floors: commandment 1 — nothing in this game is ever pure black.
  c.r = Math.max(c.r, 0.022);
  c.g = Math.max(c.g, 0.020);
  c.b = Math.max(c.b, 0.038);
  return c;
}

function texKey(t) {
  return t ? t.uuid : '-';
}

function optionKey(o) {
  return [
    'toon',
    o.color.getHexString(), o.shadeColor ? o.shadeColor.getHexString() : '-',
    o.rimColor.getHexString(),
    o.steps, o.rimPower, o.rimStrength, o.rimThreshold,
    o.specular, o.roughness, o.wrap, o.wrapGlow, o.shadowDepth,
    o.shadeDark, o.shadeSat, o.shadeTint, o.scatter, o.bandSoft, o.bleach,
    o.dither ? o.ditherAmount : 0, o.hatch ? o.hatchAmount : 0,
    o.receiveHaze ? o.hazeAmount : 0,
    o.wind, o.windScale,
    texKey(o.map), texKey(o.normalMap), texKey(o.aoMap), texKey(o.alphaMap),
    texKey(o.emissiveMap),
    o.emissive.getHexString(), o.emissiveIntensity,
    o.transparent ? 1 : 0, o.opacity, o.alphaTest,
    o.vertexColors ? 1 : 0, o.fog ? 1 : 0, o.side, o.flatShading ? 1 : 0,
    o.depthWrite ? 1 : 0, o.mode,
    o.water ? [o.waterShallow.getHexString(), o.waterMid.getHexString(),
      o.waterDeep.getHexString(), o.foamColor.getHexString(),
      o.waterScale, o.waterSpeed, o.waterChop].join(':') : '-',
    o.foliage ? o.translucency : '-',
  ].join('|');
}

function asColor(v, fallback) {
  if (v === undefined || v === null) return fallback ? fallback.clone() : new THREE.Color(1, 1, 1);
  if (v.isColor) return v.clone();
  return new THREE.Color(v);
}

/** Fill in every default so the cache key is total and the shader is stable. */
function normaliseOptions(opts = {}, mode = 'solid') {
  const o = {
    mode,
    color: asColor(opts.color, COL.wallCream),
    shadeColor: opts.shadeColor !== undefined && opts.shadeColor !== null
      ? asColor(opts.shadeColor) : null,
    rimColor: asColor(opts.rimColor, COL.sunLight),
    steps: opts.steps === undefined ? 3 : Math.max(1, Math.min(6, opts.steps)),
    bandSoft: opts.bandSoft === undefined ? 0.045 : opts.bandSoft,
    rimPower: opts.rimPower === undefined ? 2.4 : opts.rimPower,
    rimStrength: opts.rimStrength === undefined ? 0.6 : opts.rimStrength,
    /*
     * Where the rim line starts, measured on the POWERED fresnel — which is
     * why the number looks so much lower than it reads.
     *
     * The screen-space width of a rim is brutally non-linear near a silhouette.
     * On a sphere, the visible radius fraction at a given N·V is sin(acos(N·V)),
     * so the band from N·V = 0.22 inward (what a "10° rim" sounds like) covers
     * the outer 2.4% of the radius: on a 95-pixel sphere that is a two-pixel
     * line nobody will ever see, and the reason earlier revisions of this file
     * appeared to have no rim term at all. Getting a line around 8% of the
     * radius needs N·V up to ~0.39, i.e. a raw edge term of 0.61, i.e. 0.61^2.4
     * ≈ 0.30 once the default rimPower has been applied.
     */
    rimThreshold: opts.rimThreshold === undefined ? 0.30 : opts.rimThreshold,
    specular: opts.specular === undefined ? 0 : opts.specular,
    roughness: opts.roughness === undefined ? 0.72 : opts.roughness,
    // Keep the terminator near the geometric one. A very wide wrap is
    // flattering on a bald sphere and death to a cel ramp: it pushes every band
    // boundary into the top of the range where nothing can be seen.
    wrap: opts.wrap === undefined ? 0.26 : opts.wrap,
    wrapGlow: opts.wrapGlow === undefined ? 0.28 : opts.wrapGlow,
    // How dark the key light gets inside a cast shadow before banding. Not 0:
    // a fully-extinguished key plus banding makes shadows read as holes.
    shadowDepth: opts.shadowDepth === undefined ? 0.14 : opts.shadowDepth,
    // Value drop in shade. 0.56 lands the shadow at roughly 60% of the display
    // value of the lit side once the ambient fill is applied — the classic
    // two-value poster reading, and shallow enough to stay colourful.
    shadeDark: opts.shadeDark === undefined ? 0.42 : opts.shadeDark,
    shadeSat: opts.shadeSat === undefined ? 1.35 : opts.shadeSat,
    // Fraction of the shade chroma taken from the tint rather than the surface.
    // Reads high because `toonShadeAlbedo` now BOUNDS the borrowed chroma
    // instead of letting the tint's own saturation set the scale — under the
    // old unbounded mix anything past ~0.3 turned the frame into poster paint.
    shadeTint: opts.shadeTint === undefined ? 0.46 : opts.shadeTint,
    // Additive skylight floor, in linear units before the ambient scale. Tuned
    // so the darkest albedo in the palette (#2a2440 ink) still lands around 12%
    // display value in full shadow: legibly dark, never a hole.
    scatter: opts.scatter === undefined ? 0.055 : opts.scatter,
    bleach: opts.bleach === undefined ? 0.30 : opts.bleach,
    dither: opts.dither !== false,
    ditherAmount: opts.ditherAmount === undefined ? 0.028 : opts.ditherAmount,
    hatch: !!opts.hatch,
    hatchAmount: opts.hatchAmount === undefined ? 1.0 : opts.hatchAmount,
    receiveHaze: opts.receiveHaze !== false,
    hazeAmount: opts.hazeAmount === undefined ? 1.0 : opts.hazeAmount,
    wind: opts.wind === undefined ? 0 : opts.wind,
    windScale: opts.windScale === undefined ? 1 : opts.windScale,
    map: opts.map || null,
    normalMap: opts.normalMap || null,
    normalScale: opts.normalScale === undefined ? 1 : opts.normalScale,
    aoMap: opts.aoMap || null,
    alphaMap: opts.alphaMap || null,
    emissiveMap: opts.emissiveMap || null,
    emissive: asColor(opts.emissive, new THREE.Color(0, 0, 0)),
    emissiveIntensity: opts.emissiveIntensity === undefined ? 1 : opts.emissiveIntensity,
    transparent: !!opts.transparent,
    opacity: opts.opacity === undefined ? 1 : opts.opacity,
    alphaTest: opts.alphaTest === undefined ? 0 : opts.alphaTest,
    vertexColors: !!opts.vertexColors,
    fog: opts.fog !== false,
    side: opts.side === undefined ? THREE.FrontSide : opts.side,
    flatShading: !!opts.flatShading,
    depthWrite: opts.depthWrite !== false,
    cache: opts.cache !== false,
    // sub-modes
    water: mode === 'water',
    foliage: mode === 'foliage',
    waterShallow: asColor(opts.waterShallow, COL.waterShallow),
    waterMid: asColor(opts.waterMid, COL.waterMid),
    waterDeep: asColor(opts.waterDeep, COL.waterDeep),
    foamColor: asColor(opts.foamColor, COL.waterFoam),
    waterScale: opts.waterScale === undefined ? 0.16 : opts.waterScale,
    waterSpeed: opts.waterSpeed === undefined ? 0.55 : opts.waterSpeed,
    // Small: a strongly perturbed normal makes the banded ramp flip back and
    // forth per pixel, which reads as blotches rather than as a moving surface.
    waterChop: opts.waterChop === undefined ? 0.11 : opts.waterChop,
    translucency: opts.translucency === undefined ? 0.55 : opts.translucency,
  };
  if (mode === 'water') {
    if (opts.specular === undefined) o.specular = 1.9;
    if (opts.roughness === undefined) o.roughness = 0.045;
    if (opts.steps === undefined) o.steps = 3;
    if (opts.rimStrength === undefined) o.rimStrength = 0.25;
    if (opts.bleach === undefined) o.bleach = 0.12;
  }
  if (mode === 'foliage') {
    if (opts.steps === undefined) o.steps = 3;
    if (opts.wrap === undefined) o.wrap = 0.36;
    if (opts.wrapGlow === undefined) o.wrapGlow = 0.42;
    if (opts.rimStrength === undefined) o.rimStrength = 0.75;
    // Leaves in shade are the loudest advert for the whole look: they must go
    // deep viridian-teal, so they carry more chroma and more tint than stone.
    if (opts.shadeSat === undefined) o.shadeSat = 1.5;
    if (opts.shadeTint === undefined) o.shadeTint = 0.54;
    if (opts.wind === undefined) o.wind = 1.0;
  }
  return o;
}

function buildUniforms(o) {
  const g = TOON_GLOBALS;
  const u = {
    uSunDir: g.sunDir,
    uSunColor: g.sunColor,
    uSunIntensity: g.sunIntensity,
    uShadowTint: g.shadowTint,
    uAmbSky: g.ambSky,
    uAmbGround: g.ambGround,
    uAmbIntensity: g.ambIntensity,
    uHazeColor: g.hazeColor,
    uHazeDensity: g.hazeDensity,
    uHazeHeight: g.hazeHeight,
    uToonTime: g.time,
    uWind: g.wind,

    uToonSteps: { value: o.steps },
    uToonBandSoft: { value: o.bandSoft },
    uToonWrap: { value: o.wrap },
    uToonWrapGlow: { value: o.wrapGlow },
    uToonShadowDepth: { value: o.shadowDepth },
    uToonShadeDark: { value: o.shadeDark },
    uToonShadeSat: { value: o.shadeSat },
    uToonShadeTint: { value: o.shadeTint },
    uToonScatter: { value: o.scatter },
    uToonBleach: { value: o.bleach },
    uToonRimColor: { value: o.rimColor.clone() },
    uToonRimPower: { value: o.rimPower },
    uToonRimStrength: { value: o.rimStrength },
    uToonRimThreshold: { value: o.rimThreshold },
    uToonSpecular: { value: o.specular },
    // Roughness → a Blinn exponent, CAPPED. A physical exponent for car paint
    // is in the hundreds, which puts the highlight inside a couple of degrees
    // of the mirror direction — on a 2 m panel that is a speck that vanishes
    // between frames. A painted highlight is a deliberate SHAPE the artist
    // draws on the shoulder of the form, so the exponent is held where the spot
    // is around 9° wide and the hard threshold below does the styling.
    uToonSpecPower: { value: Math.min(Math.pow(2.0, 8.0 * (1.0 - o.roughness) + 1.0), 72) },
    uToonDither: { value: o.dither ? o.ditherAmount : 0 },
    uToonHatch: { value: o.hatch ? o.hatchAmount : 0 },
    uToonHazeAmount: { value: o.receiveHaze ? o.hazeAmount : 0 },
    uToonWindAmount: { value: o.wind },
    uToonWindScale: { value: o.windScale },
  };
  if (o.shadeColor) u.uToonShadeColor = { value: o.shadeColor.clone() };
  if (o.foliage) u.uToonTranslucency = { value: o.translucency };
  if (o.water) {
    u.uToonWaterShallow = { value: o.waterShallow.clone() };
    u.uToonWaterMid = { value: o.waterMid.clone() };
    u.uToonWaterDeep = { value: o.waterDeep.clone() };
    u.uToonFoamColor = { value: o.foamColor.clone() };
    u.uToonWaterScale = { value: o.waterScale };
    u.uToonWaterSpeed = { value: o.waterSpeed };
    u.uToonWaterChop = { value: o.waterChop };
  }
  return u;
}

function buildDefines(o) {
  const d = {};
  if (o.wind > 0) d.TOON_WIND = '';
  if (o.dither && o.ditherAmount > 0) d.TOON_DITHER = '';
  if (o.hatch) d.TOON_HATCH = '';
  if (o.receiveHaze && o.hazeAmount > 0) d.TOON_HAZE = '';
  if (o.specular > 0) d.TOON_SPEC = '';
  if (o.shadeColor) d.TOON_SHADECOLOR = '';
  if (o.foliage) d.TOON_FOLIAGE = '';
  if (o.water) d.TOON_WATER = '';
  return d;
}

/** Inject the toon vertex path (world position + wind) into any stock shader. */
function injectVertex(shader, needWind) {
  let v = shader.vertexShader;
  v = 'varying vec3 vToonWorld;\nuniform float uToonTime;\nuniform vec4 uWind;\n' +
    'uniform float uToonWindAmount;\nuniform float uToonWindScale;\n' +
    (needWind ? WIND_GLSL : '') + v;
  v = v.replace('#include <project_vertex>', TOON_PROJECT_GLSL);
  v = v.replace('#include <worldpos_vertex>', TOON_WORLDPOS_GLSL);
  shader.vertexShader = v;
}

function patchToonShader(shader, o) {
  injectVertex(shader, o.wind > 0);

  let f = shader.fragmentShader;
  f = 'varying vec3 vToonWorld;\n' + f;
  // Everything we add must land after shadowmap_pars_fragment so getShadow()
  // and vDirectionalShadowCoord exist; shadowmask_pars_fragment gives us the
  // single combined PCF factor that stock MeshStandardMaterial never exposes.
  f = f.replace(
    '#include <shadowmap_pars_fragment>',
    '#include <shadowmap_pars_fragment>\n#include <shadowmask_pars_fragment>\n' +
    TOON_UNIFORMS_GLSL + TOON_HELPERS_GLSL
  );
  f = f.replace('#include <lights_fragment_begin>', TOON_LIGHTS_STUB_GLSL);
  f = f.replace('#include <lights_fragment_maps>', '');
  f = f.replace('#include <lights_fragment_end>', '');
  f = f.replace('#include <opaque_fragment>',
    TOON_SHADE_GLSL + '\n#include <opaque_fragment>');
  shader.fragmentShader = f;
}

function makeMaterial(o, key) {
  const uniforms = buildUniforms(o);
  const defines = buildDefines(o);

  const mat = new THREE.MeshStandardMaterial({
    color: o.color,
    roughness: o.roughness,
    metalness: 0.0,
    map: o.map,
    normalMap: o.normalMap,
    aoMap: o.aoMap,
    alphaMap: o.alphaMap,
    emissive: o.emissive,
    emissiveMap: o.emissiveMap,
    emissiveIntensity: o.emissiveIntensity,
    transparent: o.transparent,
    opacity: o.opacity,
    alphaTest: o.alphaTest,
    vertexColors: o.vertexColors,
    fog: o.fog,
    side: o.side,
    flatShading: o.flatShading,
    depthWrite: o.depthWrite,
    // Env maps and clearcoat would drag in code paths we have deleted.
    envMapIntensity: 0,
  });
  if (o.normalMap) mat.normalScale.set(o.normalScale, o.normalScale);
  mat.name = 'toon:' + o.mode;
  Object.assign(mat.defines = mat.defines || {}, defines);
  mat.userData.toonUniforms = uniforms;
  mat.userData.toonOptions = o;
  mat.userData.toonKey = key;
  mat.userData.toonShared = o.cache;

  mat.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, uniforms);
    patchToonShader(shader, o);
  };
  // Without this, three's program cache would happily hand a material with
  // steps=2/hatch=off the program compiled for a different option signature.
  mat.customProgramCacheKey = () => key;

  // A matching depth material so wind-displaced geometry casts the shadow of
  // where it actually is, not of its rest pose.
  if (o.wind > 0) {
    const depth = new THREE.MeshDepthMaterial({
      depthPacking: THREE.RGBADepthPacking,
      alphaMap: o.alphaMap,
      alphaTest: o.alphaTest,
      side: o.side,
    });
    depth.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, {
        uToonTime: uniforms.uToonTime,
        uWind: uniforms.uWind,
        uToonWindAmount: uniforms.uToonWindAmount,
        uToonWindScale: uniforms.uToonWindScale,
      });
      injectVertex(shader, true);
    };
    depth.defines = { TOON_WIND: '' };
    depth.customProgramCacheKey = () => key + '|depth';
    mat.userData.toonDepthMaterial = depth;
  }

  return mat;
}

/**
 * Global cel-shading styles, applied to every material at creation.
 *
 * One knob restyles the whole island coherently — restyling per-material would
 * fracture the look. Values are relative to whatever each material authored,
 * so a car keeps reading differently from a cliff under every style.
 * Needs a reload: materials are created once at boot and cached.
 */
const CEL_STYLES = {
  classic: null,
  // Fewer, harder bands and a hotter rim — manga ink.
  ink: { stepsDelta: -1, bandSoftMul: 0.35, rimMul: 1.3, specMul: 0.8 },
  // More, softer bands and a quiet rim — watercolour wash.
  soft: { stepsDelta: 1, bandSoftMul: 2.4, rimMul: 0.6, specMul: 0.5 },
  // Two flat tones, no specular — screen-print poster.
  flat: { stepsForce: 2, bandSoftMul: 0.7, rimMul: 0.95, specMul: 0 },
};

function applyCelStyle(opts) {
  let styleName = 'classic';
  try { styleName = Settings.get('celStyle', 'classic'); } catch { /* boot order */ }
  const s = CEL_STYLES[styleName];
  if (!s) return opts;
  const o = Object.assign({}, opts);
  const steps = o.steps === undefined ? 3 : o.steps;
  o.steps = s.stepsForce !== undefined
    ? s.stepsForce
    : Math.max(2, Math.min(5, steps + (s.stepsDelta || 0)));
  if (typeof o.bandSoft === 'number') o.bandSoft *= s.bandSoftMul;
  if (typeof o.rimStrength === 'number') o.rimStrength *= s.rimMul;
  if (typeof o.specular === 'number') o.specular *= s.specMul;
  return o;
}

function create(opts, mode) {
  opts = applyCelStyle(opts);
  const o = normaliseOptions(opts, mode);
  const key = optionKey(o);
  if (o.cache) {
    const hit = _materialCache.get(key);
    if (hit) return hit;
  }
  const mat = makeMaterial(o, key);
  if (o.cache) _materialCache.set(key, mat);
  return mat;
}

/**
 * The workhorse. Returns a cel-shaded `MeshStandardMaterial`.
 *
 * Materials are cached by their full option signature, so scattering 6000
 * instanced crates costs one program and one material, not 6000. Pass
 * `cache:false` if you intend to mutate uniforms per object.
 */
export function createToonMaterial(opts = {}) {
  return create(opts, 'solid');
}

/**
 * Stylised water: banded depth colour from a procedural chop, a single hard
 * quantised sun glint, painted crest foam and a grazing-angle sky sheet.
 * `water.js` owns the meshes and the shoreline; this owns the look.
 */
export function createWaterToonMaterial(opts = {}) {
  return create(opts, 'water');
}

/**
 * Foliage: two-sided, wind-driven, and translucent so a backlit canopy glows.
 * Uses the same `WIND_GLSL` as everything else, which is what keeps trees,
 * grass and banners swaying as one weather system.
 */
export function createFoliageToonMaterial(opts = {}) {
  const o = Object.assign({
    side: THREE.DoubleSide,
    alphaTest: opts.alphaMap ? 0.42 : 0,
  }, opts);
  return create(o, 'foliage');
}

/** Free every cached material (and its depth twin). Call on world teardown. */
export function disposeToonCache() {
  for (const mat of _materialCache.values()) {
    if (mat.userData.toonDepthMaterial) mat.userData.toonDepthMaterial.dispose();
    mat.dispose();
  }
  _materialCache.clear();
  for (const mat of _outlineCache.values()) mat.dispose();
  _outlineCache.clear();
}

/** Number of distinct shader programs this module has asked for. */
export function toonMaterialCount() {
  return _materialCache.size + _outlineCache.size;
}

// ---------------------------------------------------------------------------
// Inverted-hull outlines
// ---------------------------------------------------------------------------

const _outlineCache = new Map();

const OUTLINE_VERT = /* glsl */ `
varying vec3 vToonWorld;
uniform float uToonTime;
uniform vec4 uWind;
uniform float uToonWindAmount;
uniform float uToonWindScale;
uniform float uOutlineWidth;
uniform float uOutlineMinWorld;
uniform float uOutlineMaxWorld;
uniform float uOutlineRel;

// The contract states the outlineWidth default as 0.012. That number is in
// "line units", and one line unit is a third of an NDC half-height — chosen so
// the documented default lands on a ~1.8 px stroke in a 900-line viewport. A
// hand-inked contour line, not a cartoon border; taking the raw NDC reading
// instead would give 5.4 px and every object would look shrink-wrapped.
#define TOON_OUTLINE_UNIT 0.33

${WIND_GLSL}
void main() {
  vec4 obj = vec4( position, 1.0 );
  mat3 nm = mat3( modelMatrix );
  #ifdef USE_INSTANCING
    obj = instanceMatrix * obj;
    nm = nm * mat3( instanceMatrix );
  #endif
  vec4 world = modelMatrix * obj;

  // Inverse-transpose of the model matrix, done by dividing out the squared
  // column lengths. Exact for the rotation*scale matrices Object3D.compose()
  // produces, and without it a non-uniformly scaled instance (a box stretched
  // into a post) pushes its hull sideways and the line thickness swims.
  vec3 invScale2 = vec3( 1.0 / max( dot( nm[ 0 ], nm[ 0 ] ), 1e-8 ),
                         1.0 / max( dot( nm[ 1 ], nm[ 1 ] ), 1e-8 ),
                         1.0 / max( dot( nm[ 2 ], nm[ 2 ] ), 1e-8 ) );
  vec3 worldN = normalize( nm * ( normal * invScale2 ) );

  vec4 origin4 = vec4( 0.0, 0.0, 0.0, 1.0 );
  #ifdef USE_INSTANCING
    origin4 = instanceMatrix * origin4;
  #endif
  origin4 = modelMatrix * origin4;

  #ifdef TOON_WIND
    world.xyz += toonWind( world.xyz, origin4.xyz, uToonTime, uWind,
                           uToonWindAmount, uToonWindScale );
  #endif

  vToonWorld = world.xyz;
  vec4 viewPos = viewMatrix * world;
  vec3 viewN = normalize( mat3( viewMatrix ) * worldN );

  // Constant SCREEN-space thickness. An NDC offset of w equals a view-space
  // offset of w * depth / P[1][1], so the line stays the same number of pixels
  // whether the object is 3 m or 300 m away — the single thing that separates a
  // hand-inked look from the usual scaled-hull wobble.
  float depth = max( -viewPos.z, 0.02 );
  float push = uOutlineWidth * TOON_OUTLINE_UNIT * depth
             / max( projectionMatrix[ 1 ][ 1 ], 1e-4 );

  // …but a constant pixel width eats a small object whole once it is far away:
  // at 60 m a 1 m crate is 25 px across and a hull pushed out 4 px on every
  // side is most of the crate. So the push is also capped as a fraction of the
  // vertex's own distance from the object origin, which is a free, reasonably
  // tight proxy for "how big is this thing". Objects shrink out of their own
  // outlines gracefully instead of turning into ink blots.
  float extent = length( world.xyz - origin4.xyz );
  push = min( push, max( extent, 0.02 ) * uOutlineRel );
  push = clamp( push, uOutlineMinWorld, uOutlineMaxWorld );

  viewPos.xyz += viewN * push;
  gl_Position = projectionMatrix * viewPos;
}
`;

const OUTLINE_FRAG = /* glsl */ `
varying vec3 vToonWorld;
uniform vec3 uOutlineColor;
uniform vec3 uSunDir;
uniform vec3 uSunColor;
uniform float uSunIntensity;
uniform vec3 uAmbSky;
uniform vec3 uAmbGround;
uniform float uAmbIntensity;
uniform vec3 uHazeColor;
uniform float uHazeDensity;
uniform float uHazeHeight;
uniform float uToonHazeAmount;
uniform float uOutlineOpacity;
${TOON_HELPERS_GLSL}
void main() {
  // Light the line with ambient only. It is ink lying in the shade of the form
  // it wraps, so it must move with the time of day exactly like the shadows do.
  // Same tempered fill the surfaces get, or the lines drift cyan against them.
  vec3 amb = toonAmbient( vec3( 0.0, 0.24, 0.0 ), uAmbSky, uAmbGround, uSunColor )
           * uAmbIntensity;
  vec3 col = uOutlineColor * ( amb + uSunColor * uSunIntensity * 0.07 );
  float alpha = uOutlineOpacity;
  #ifdef TOON_HAZE
    // Outlines must recede with the haze or distant hillsides turn into a
    // scribble of black wire.
    vec3 toCam = cameraPosition - vToonWorld;
    float dist = length( toCam );
    vec3 viewRay = -toCam / max( dist, 1e-4 );
    float hFall = exp( -max( vToonWorld.y, 0.0 ) / max( uHazeHeight, 1.0 ) );
    float f = clamp( ( 1.0 - exp( -uHazeDensity * dist * mix( 1.0, hFall, 0.45 ) ) )
                     * uToonHazeAmount, 0.0, 1.0 );
    float inscatter = pow( clamp( dot( viewRay, normalize( uSunDir ) ) * 0.5 + 0.5, 0.0, 1.0 ), 3.0 );
    float hazeGain = 0.35 + uAmbIntensity;
    vec3 hazeWarm = toonSat( uHazeColor, 1.16 ) * hazeGain * vec3( 1.10, 1.00, 0.86 )
                  + uSunColor * uSunIntensity * 0.20;
    vec3 hazeCool = mix( toonSat( uHazeColor, 1.16 ) * hazeGain,
                         toonSat( uAmbSky, 1.18 ) * hazeGain * 1.18, 0.46 );
    col = mix( col, mix( hazeCool, hazeWarm, inscatter ), f * 0.92 );
    alpha *= 1.0 - f * 0.55;
  #endif
  gl_FragColor = vec4( col, alpha );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

/**
 * Inverted-hull outline material. Back faces only, vertices pushed along the
 * normal by a distance chosen so the resulting line has constant width in
 * pixels. Colour is a dark COOL version of the base — never black.
 */
export function createOutlineMaterial(opts = {}) {
  const base = asColor(opts.color, COL.wallCream);
  const explicit = opts.outlineColor !== undefined && opts.outlineColor !== null;
  const col = explicit
    ? asColor(opts.outlineColor)
    : outlineColorFor(base, TOON_GLOBALS.shadowTint.value, opts.outlineTint === undefined ? 1 : opts.outlineTint);
  const width = opts.outlineWidth === undefined ? 0.012 : opts.outlineWidth;
  const wind = opts.wind === undefined ? 0 : opts.wind;
  const windScale = opts.windScale === undefined ? 1 : opts.windScale;
  const haze = opts.receiveHaze !== false;
  const opacity = opts.outlineOpacity === undefined ? 1 : opts.outlineOpacity;
  const minWorld = opts.outlineMinWorld === undefined ? 0.004 : opts.outlineMinWorld;
  const maxWorld = opts.outlineMaxWorld === undefined ? 0.35 : opts.outlineMaxWorld;
  // 7% of the object's radius. Enough for a confident brush line on a car door,
  // small enough that a distant crate never fills in solid.
  const rel = opts.outlineRel === undefined ? 0.07 : opts.outlineRel;
  const cache = opts.cache !== false;

  const key = ['outline', col.getHexString(), width, wind, windScale,
    haze ? 1 : 0, opacity, minWorld, maxWorld, rel].join('|');
  if (cache) {
    const hit = _outlineCache.get(key);
    if (hit) return hit;
  }

  const defines = {};
  if (wind > 0) defines.TOON_WIND = '';
  if (haze) defines.TOON_HAZE = '';

  const mat = new THREE.ShaderMaterial({
    name: 'toonOutline',
    defines,
    uniforms: {
      uOutlineColor: { value: col },
      uOutlineWidth: { value: width },
      uOutlineMinWorld: { value: minWorld },
      uOutlineMaxWorld: { value: maxWorld },
      uOutlineRel: { value: rel },
      uOutlineOpacity: { value: opacity },
      uToonHazeAmount: { value: haze ? 1 : 0 },
      uSunDir: TOON_GLOBALS.sunDir,
      uSunColor: TOON_GLOBALS.sunColor,
      uSunIntensity: TOON_GLOBALS.sunIntensity,
      uAmbSky: TOON_GLOBALS.ambSky,
      uAmbGround: TOON_GLOBALS.ambGround,
      uAmbIntensity: TOON_GLOBALS.ambIntensity,
      uHazeColor: TOON_GLOBALS.hazeColor,
      uHazeDensity: TOON_GLOBALS.hazeDensity,
      uHazeHeight: TOON_GLOBALS.hazeHeight,
      uToonTime: TOON_GLOBALS.time,
      uWind: TOON_GLOBALS.wind,
      uToonWindAmount: { value: wind },
      uToonWindScale: { value: windScale },
    },
    vertexShader: OUTLINE_VERT,
    fragmentShader: OUTLINE_FRAG,
    side: THREE.BackSide,
    transparent: opacity < 1,
    depthWrite: opacity >= 1,
    fog: false,
    toneMapped: true,
  });
  mat.userData.toonShared = cache;
  if (cache) _outlineCache.set(key, mat);
  return mat;
}

/**
 * Give `mesh` a painted outline. Returns the outline mesh, added as a child so
 * it follows the parent transform for free. Works for `Mesh` and
 * `InstancedMesh` (the instance matrix buffer is shared, not copied).
 *
 * Pass the same option object you gave `createToonMaterial` and the line
 * colour, wind and haze will match automatically.
 */
export function attachOutline(mesh, opts = {}) {
  if (!mesh || !mesh.geometry) return null;
  const mat = createOutlineMaterial(opts);

  let outline;
  if (mesh.isInstancedMesh) {
    outline = new THREE.InstancedMesh(mesh.geometry, mat, mesh.count);
    // Share the buffer rather than duplicating 400 matrices per outline.
    outline.instanceMatrix = mesh.instanceMatrix;
    outline.count = mesh.count;
    if (mesh.instanceColor) outline.instanceColor = mesh.instanceColor;
  } else {
    outline = new THREE.Mesh(mesh.geometry, mat);
  }

  outline.name = (mesh.name || 'mesh') + '_outline';
  outline.castShadow = false;
  outline.receiveShadow = false;
  outline.frustumCulled = mesh.frustumCulled;
  // Draw the hull first so the shaded surface z-tests over it cleanly.
  outline.renderOrder = (mesh.renderOrder || 0) - 1;
  outline.matrixAutoUpdate = false;
  outline.userData.isToonOutline = true;
  mesh.add(outline);
  return outline;
}

/**
 * Convenience for props that sway: wires the wind-aware depth material onto a
 * mesh so its shadow tracks the animated silhouette.
 */
export function applyToonShadowFix(mesh, material) {
  const m = material || mesh.material;
  if (m && m.userData && m.userData.toonDepthMaterial) {
    mesh.customDepthMaterial = m.userData.toonDepthMaterial;
  }
  return mesh;
}
