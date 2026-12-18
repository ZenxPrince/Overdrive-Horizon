/**
 * GPU PARTICLE SYSTEM — every puff, spark, chip and streak in the game.
 *
 * ARCHITECTURE (and why)
 * ----------------------
 * Three draw calls total, one per BLEND BUCKET:
 *
 *   soft      premultiplied alpha, depthWrite off — smoke, dust, spray, mist
 *   chip      alpha-tested, depthWrite ON, no blending — debris, leaves, petals
 *   additive  ONE/ONE, depthWrite off — sparks, flames, rings, speed lines
 *
 * A bucket is an `InstancedBufferGeometry` + `Mesh` rather than an
 * `InstancedMesh`: the two are the same draw, but `InstancedMesh` forces a
 * 16-float-per-instance `instanceMatrix` we would never read (the transform is
 * derived on the GPU from position/velocity/age), so it would cost 64 bytes and
 * a pointless upload per particle.
 *
 * ALL animation happens in the vertex shader. Each instance carries its spawn
 * time, lifetime, position, velocity, acceleration, drag, spin, size ramp,
 * colour ramp and a behaviour packet; the shader integrates the (analytically
 * solvable) linear-drag ballistic equation, adds turbulence / flutter / bounce,
 * builds the billboard and picks the sprite. The CPU therefore never touches a
 * live particle: `emit()` writes ~31 floats into a free slot and bumps a
 * counter, `update()` reclaims expired slots and uploads one dirty range.
 * There is no per-frame array rebuild, no sort and no allocation anywhere.
 *
 * LIGHTING — the reason these are not grey circles.
 * Particles run the SAME cel-shading maths as `toon.js` (banded key, hue-shifted
 * cool shadow, warm terminator leak, fresnel rim, warm aerial haze) off the SAME
 * `TOON_GLOBALS` uniform objects, shared by reference — so one write in
 * `updateToonUniforms()` relights the smoke along with the world. Soft particles
 * are shaded as little SPHERES (the billboard carries a hemispherical normal),
 * which is what gives a puff a warm sunlit shoulder and a cool violet underside,
 * plus a forward-scatter term so a backlit plume glows at its thin edges. Debris
 * is shaded as a genuinely tumbling 3D card, so it flashes as it spins.
 *
 * SPRITES come from `Tex` (`smokePuff`, `dustPuff`, `waterFoam`, `blossomAlpha`,
 * `leafAlpha`, `inkBrush`, `sparkStreak`, `speedLine`) composited once into a
 * single 1024² atlas so the whole system stays at one texture bind per bucket.
 * The hard-edged shapes that have no texture equivalent (chips, shards, single
 * leaves and petals, rings, flames, embers) are drawn as signed-distance masks
 * in the fragment shader with a value-noise torn edge and a painted ink rim:
 * crisp at any zoom, free, and per-instance varied from the particle seed.
 */

import * as THREE from 'three';
import { COL } from '../art/palette.js';
import { TOON_GLOBALS } from '../art/toon.js';
import { Tex } from '../core/assets.js';
import { Settings, budget } from '../core/settings.js';
import { makeRng } from '../core/rng.js';

// ---------------------------------------------------------------------------
// Enumerations shared between JS and GLSL
// ---------------------------------------------------------------------------

const BUCKET_SOFT = 0;
const BUCKET_CHIP = 1;
const BUCKET_ADD = 2;
const BUCKET_NAMES = ['soft', 'chip', 'additive'];

/** Share of the particle budget each bucket gets. Smoke dominates in practice. */
const BUCKET_SHARE = [0.46, 0.24, 0.30];

/** Render/shade mode. Doubles as "how is the quad oriented". */
const MODE_SPHERE = 0;   // camera billboard, hemispherical normal, volumetric
const MODE_CARD = 1;     // free 3D tumbling quad with a true normal
const MODE_FLAT = 2;     // camera billboard, unlit emissive
const MODE_GROUND = 3;   // quad lying in the XZ plane (rings, ground smears)
const MODE_SCREEN = 4;   // world-anchored but sized and oriented in screen space

/** Sprite ids. 0..7 index the atlas; 8+ are procedural masks. */
const SPR_SMOKE = 0;
const SPR_DUST = 1;
const SPR_FOAM = 2;
const SPR_BLOSSOM = 3;
const SPR_LEAFCLUMP = 4;
const SPR_INK = 5;
const SPR_SPARK = 6;
const SPR_LINE = 7;
const SPR_CHIP = 8;
const SPR_SHARD = 9;
const SPR_LEAF = 10;
const SPR_PETAL = 11;
const SPR_RING = 12;
const SPR_FLAME = 13;
const SPR_GLOW = 14;
const SPR_SPLINTER = 15;

const NUM_SPRITES = 16;

/**
 * Atlas layout, in pixels of a 1024² sheet. Non-square recipes get a wide strip
 * so `sparkStreak` keeps its 4:1 pixel aspect exactly; `speedLine` is squashed
 * 2× horizontally and un-squashed by its quad aspect, which costs nothing
 * because a speed line is a smear with no high-frequency detail along its
 * length.
 */
const ATLAS_PX = 1024;
const ATLAS_LAYOUT = [
  { i: SPR_SMOKE, name: 'smokePuff', x: 0, y: 0, w: 256, h: 256, aspect: 1.0 },
  { i: SPR_DUST, name: 'dustPuff', x: 256, y: 0, w: 256, h: 256, aspect: 1.0 },
  { i: SPR_FOAM, name: 'waterFoam', x: 512, y: 0, w: 256, h: 256, aspect: 1.0 },
  { i: SPR_BLOSSOM, name: 'blossomAlpha', x: 768, y: 0, w: 256, h: 256, aspect: 1.0 },
  { i: SPR_LEAFCLUMP, name: 'leafAlpha', x: 0, y: 256, w: 256, h: 256, aspect: 1.0 },
  { i: SPR_INK, name: 'inkBrush', x: 256, y: 256, w: 256, h: 256, aspect: 1.0 },
  { i: SPR_SPARK, name: 'sparkStreak', x: 0, y: 512, w: 1024, h: 256, aspect: 4.0 },
  { i: SPR_LINE, name: 'speedLine', x: 0, y: 768, w: 1024, h: 256, aspect: 8.0 },
];

/** Quad width/height per sprite. Procedural shapes declare their own. */
const SPRITE_ASPECT = new Float32Array([
  1, 1, 1, 1, 1, 1, 4, 8,
  1.0,   // chip
  0.42,  // shard — a long splinter of glass
  0.58,  // leaf
  0.85,  // petal
  1.0,   // ring
  1.65,  // flame — a jet, long along its direction of travel
  1.0,   // glow
  3.2,   // splinter
]);

// ---------------------------------------------------------------------------
// Instance attribute layout
// ---------------------------------------------------------------------------

/**
 * 31 floats per particle. Named so the packing stays readable at the call site;
 * the two catch-all vec4s are documented on the shader side too.
 *
 *   aTime = (spawn, life, seed, drag)
 *   aRot  = (rot0, spin, sizeStart, sizeEnd)
 *   aPar  = (sprite, fadeCurve, velocityStretch, flutter)
 *   aPar2 = (opacity, mode, emissive, fadeIn)
 *   aExt  = (turbulence: +curl / -vortex, bounceY, restitution, depthSoftness)
 */
const ATTRS = [
  ['aPos', 3], ['aVel', 3], ['aAcc', 3], ['aCol0', 3], ['aCol1', 3],
  ['aTime', 4], ['aRot', 4], ['aPar', 4], ['aPar2', 4], ['aExt', 4],
];

// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------

const COMMON_GLSL = /* glsl */ `
const float PI = 3.14159265;

float pHash12( vec2 p ) {
  vec3 p3 = fract( p.xyx * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

float pValue2( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = pHash12( i );
  float b = pHash12( i + vec2( 1.0, 0.0 ) );
  float c = pHash12( i + vec2( 0.0, 1.0 ) );
  float d = pHash12( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

/** Rotate v about a unit axis. Rodrigues, cos/sin passed in. */
vec3 pRot( vec3 v, vec3 axis, float c, float s ) {
  return v * c + cross( axis, v ) * s + axis * dot( axis, v ) * ( 1.0 - c );
}

/**
 * Alpha over normalised age. Six curves, because "fade out linearly" is what
 * makes stock particle systems read as stock particle systems.
 */
float pFade( float curve, float t, float seed ) {
  if ( curve < 0.5 ) {
    // 0 — smoke: holds, then a long soft dissolve.
    return 1.0 - smoothstep( 0.30, 1.0, t );
  } else if ( curve < 1.5 ) {
    // 1 — spark: full on the first frame, sharp decay.
    return pow( max( 1.0 - t, 0.0 ), 2.3 );
  } else if ( curve < 2.5 ) {
    // 2 — flame: a pulse with combustion flicker riding on it.
    float p = pow( max( sin( PI * clamp( t, 0.0, 1.0 ) ), 0.0 ), 0.5 );
    return p * ( 0.76 + 0.24 * sin( t * 61.0 + seed * 40.0 ) );
  } else if ( curve < 3.5 ) {
    // 3 — ring: stays solid so the edge reads hard, then leaves fast.
    return ( 1.0 - 0.30 * t ) * ( 1.0 - smoothstep( 0.58, 1.0, t ) );
  } else if ( curve < 4.5 ) {
    // 4 — chunk: opaque for its whole life, sinks out at the very end.
    return 1.0 - smoothstep( 0.78, 1.0, t );
  }
  // 5 — ember: dying flicker.
  return ( 1.0 - t ) * ( 0.52 + 0.48 * sin( t * 33.0 + seed * 25.0 ) );
}
`;

const VERTEX_GLSL = /* glsl */ `
precision highp float;

attribute vec3 aPos;
attribute vec3 aVel;
attribute vec3 aAcc;
attribute vec3 aCol0;
attribute vec3 aCol1;
attribute vec4 aTime;
attribute vec4 aRot;
attribute vec4 aPar;
attribute vec4 aPar2;
attribute vec4 aExt;

uniform float uTime;
uniform vec4 uRect[ ${NUM_SPRITES} ];
uniform float uAspect[ ${NUM_SPRITES} ];
uniform vec2 uScreenPx;

varying vec2 vUv;
varying vec4 vRect;
varying vec4 vColA;      // rgb = albedo, a = alpha
varying vec4 vMisc;      // mode, seed, ageT, emissive
varying vec4 vMisc2;     // sprite, depthSoftness, viewZ, unused
varying vec3 vWorld;
varying vec3 vBillR;
varying vec3 vBillU;

${COMMON_GLSL}

void main() {
  float age  = uTime - aTime.x;
  float life = max( aTime.y, 1e-3 );
  float seed = aTime.z;
  float t    = age / life;

  // Mirror the sprite per instance. One puff texture repeated across sixty
  // overlapping billboards reads as a bunch of grapes; four mirrored variants
  // for free is the cheapest fix there is. Only for volumetric sprites —
  // flipping a velocity-stretched streak would reverse its head and tail.
  vUv = uv;
  if ( aPar2.y < 0.5 ) {
    if ( fract( aTime.z * 4.0 ) > 0.5 ) vUv.x = 1.0 - vUv.x;
    if ( fract( aTime.z * 8.0 ) > 0.5 ) vUv.y = 1.0 - vUv.y;
  }
  int spr = int( aPar.x + 0.5 );
  vRect = uRect[ spr ];
  vMisc = vec4( aPar2.y, seed, t, aPar2.z );
  vMisc2 = vec4( aPar.x, aExt.w, 0.0, 0.0 );

  if ( age < 0.0 || t >= 1.0 ) {
    // Retired slot: collapse behind the far plane. Costs one clipped triangle.
    vColA = vec4( 0.0 );
    vWorld = vec3( 0.0 );
    vBillR = vec3( 1.0, 0.0, 0.0 );
    vBillU = vec3( 0.0, 1.0, 0.0 );
    gl_Position = vec4( 0.0, 0.0, 2.0, 1.0 );
    return;
  }

  // --- motion: dv/dt = accel - drag * v, solved in closed form -------------
  float k = aTime.w;
  float e = exp( -k * age );
  float f = ( k > 1e-3 ) ? ( 1.0 - e ) / k : age * ( 1.0 - 0.5 * k * age );
  float g = ( k > 1e-3 ) ? ( age - f ) / k : 0.5 * age * age * ( 1.0 - k * age * 0.3333 );
  vec3 p = aPos + aVel * f + aAcc * g;
  vec3 v = aVel * e + aAcc * f;

  // --- turbulence ----------------------------------------------------------
  float turb = aExt.x;
  if ( turb > 0.0 ) {
    // Divergence-light swirl: three sines sampled off each OTHER axis, which
    // is a curl in all but name. This is what makes a smoke plume roll and
    // tear instead of expanding like a balloon.
    vec3 q = p * 0.34 + vec3( seed * 31.0, uTime * 0.22, seed * 17.0 );
    vec3 sw = vec3(
      sin( q.y * 1.13 ) + cos( q.z * 0.87 ),
      sin( q.z * 1.07 ) * 0.45 + cos( q.x * 0.93 ) * 0.45,
      sin( q.x * 0.97 ) + cos( q.y * 1.21 )
    );
    p += sw * turb * age * 0.42;
    v += sw * turb * 0.25;
  } else if ( turb < 0.0 ) {
    // Vortex: spin the offset-from-origin about Y and pull it inward as the
    // particle climbs, which is exactly the taper of a real dust devil.
    float w = -turb;
    vec3 d = p - aPos;
    d.y = 0.0;
    float r = length( d ) + 1e-3;
    float ang = w * age * ( 2.4 / ( 0.6 + r * 0.28 ) );
    float c = cos( ang ), s = sin( ang );
    vec2 rot = vec2( d.x * c - d.z * s, d.x * s + d.z * c );
    float pull = 0.55 + 0.45 / ( 1.0 + age * 0.7 );
    p.xz = aPos.xz + rot * pull;
    v.xz = vec2( -rot.y, rot.x ) * w * 0.9;
  }

  // --- flutter: the sideways scissoring of a falling leaf ------------------
  float fl = aPar.w;
  if ( fl > 0.0 ) {
    float ph = seed * 42.0;
    float w1 = 1.9 + seed * 2.1;
    vec3 side = vec3( sin( age * w1 + ph ), 0.0, cos( age * w1 * 0.83 + ph * 1.3 ) );
    float env = 0.62 + 0.38 * sin( age * 0.71 + ph );
    p += side * fl * env;
    p.y += sin( age * w1 * 1.9 + ph ) * fl * 0.14;
    v += side * fl * w1 * 0.5;
  }

  // --- bounce --------------------------------------------------------------
  float rest = aExt.z;
  if ( rest > 0.0 ) {
    float below = aExt.y - p.y;
    if ( below > 0.0 ) {
      // Mirror about the floor with an exponential settle. A raw reflection of
      // a ballistic arc would launch the particle upward forever; the decay
      // makes it kick once and skitter back down, which is what a spark or a
      // wood chip actually does.
      float d = exp( -below * 1.35 );
      p.y = aExt.y + rest * below * d;
      v.y = -v.y * rest * d;
      v.xz *= 0.82;
    }
  }

  vWorld = p;

  // --- size / colour / alpha ----------------------------------------------
  // Fast then slow: a puff does most of its expansion in the first third.
  float sz = mix( aRot.z, aRot.w, pow( clamp( t, 0.0, 1.0 ), 0.62 ) );
  float asp = uAspect[ spr ];

  float fadeIn = aPar2.w;
  float fin = ( fadeIn > 1e-4 ) ? smoothstep( 0.0, fadeIn, t ) : 1.0;
  float alpha = pFade( aPar.y, t, seed ) * fin * aPar2.x;

  vColA = vec4( mix( aCol0, aCol1, smoothstep( 0.0, 0.78, t ) ), clamp( alpha, 0.0, 1.0 ) );

  float mode = aPar2.y;
  float ang = aRot.x + aRot.y * age;
  float ca = cos( ang ), sa = sin( ang );

  vec3 camR = vec3( viewMatrix[ 0 ][ 0 ], viewMatrix[ 1 ][ 0 ], viewMatrix[ 2 ][ 0 ] );
  vec3 camU = vec3( viewMatrix[ 0 ][ 1 ], viewMatrix[ 1 ][ 1 ], viewMatrix[ 2 ][ 1 ] );
  vec3 camF = vec3( viewMatrix[ 0 ][ 2 ], viewMatrix[ 1 ][ 2 ], viewMatrix[ 2 ][ 2 ] );

  vec3 R, U;
  float stretch = 1.0;

  if ( mode > 3.5 ) {
    // ---- screen space: anchored to a world point, sized in NDC, oriented
    // radially away from screen centre. This is the only honest way to draw a
    // speed line — it must not shrink with distance.
    vec4 clip = projectionMatrix * viewMatrix * vec4( p, 1.0 );
    float wclip = max( abs( clip.w ), 1e-4 );
    vec2 ndc = clip.xy / wclip;
    float screenAspect = projectionMatrix[ 1 ][ 1 ] / max( projectionMatrix[ 0 ][ 0 ], 1e-5 );
    vec2 rad = vec2( ndc.x * screenAspect, ndc.y );
    float rl = length( rad );
    vec2 dir = ( rl > 1e-3 ) ? rad / rl : vec2( 1.0, 0.0 );
    vec2 perp = vec2( -dir.y, dir.x );
    vec2 off = dir * ( position.x * sz * asp ) + perp * ( position.y * sz );
    off.x /= screenAspect;
    clip.xy += off * wclip;
    // Only the periphery streaks; the centre of frame must stay readable.
    // Held well out toward the corners — a lone speed line crossing open sky
    // near the middle of frame does not read as motion, it reads as a scratch
    // on the lens.
    vColA.a *= smoothstep( 0.58, 1.10, rl );
    vBillR = camR; vBillU = camU;
    vMisc2.z = -wclip;
    gl_Position = clip;
    return;
  }

  if ( mode > 2.5 ) {
    // ---- ground plane (rings, ink smears lying on the road)
    if ( aPar.z > 0.0 && dot( v.xz, v.xz ) > 1e-4 ) {
      vec2 fwd = normalize( v.xz );
      R = vec3( fwd.x, 0.0, fwd.y );
      stretch = 1.0 + aPar.z * length( v.xz );
    } else {
      R = vec3( ca, 0.0, sa );
    }
    U = vec3( -R.z, 0.0, R.x );
    // Lift proportional to size so a big ring never z-fights the road.
    p.y += 0.03 + sz * 0.012;
    vWorld = p;
  } else if ( mode > 0.5 && mode < 1.5 ) {
    // ---- tumbling card. The rotation axis must NOT be the card normal or the
    // lighting never changes; we rotate a full frame whose normal is oblique
    // to the axis, so the chip flashes light/dark as it spins.
    vec3 axis = normalize( vec3( sin( seed * 17.3 ) + 0.31, cos( seed * 9.7 ), sin( seed * 23.1 ) - 0.19 ) );
    vec3 n0 = normalize( vec3( cos( seed * 11.0 ), sin( seed * 5.0 ) * 0.6 + 0.35, sin( seed * 11.0 ) ) );
    vec3 r0 = normalize( cross( n0, axis ) + vec3( 1e-4, 0.0, 0.0 ) );
    vec3 u0 = cross( n0, r0 );
    R = pRot( r0, axis, ca, sa );
    U = pRot( u0, axis, ca, sa );
  } else {
    // ---- camera billboard, optionally stretched along screen-space velocity
    vec3 vp = v - camF * dot( v, camF );
    float vl = length( vp );
    if ( aPar.z > 0.0 && vl > 0.05 ) {
      R = vp / vl;
      U = normalize( cross( camF, R ) );
      stretch = 1.0 + aPar.z * vl;
    } else {
      R = camR * ca + camU * sa;
      U = -camR * sa + camU * ca;
    }
  }

  vBillR = R;
  vBillU = U;

  vec3 world = p + R * ( position.x * sz * asp * stretch ) + U * ( position.y * sz );
  vec4 mv = viewMatrix * vec4( world, 1.0 );
  vMisc2.z = mv.z;
  gl_Position = projectionMatrix * mv;
}
`;

const FRAGMENT_GLSL = /* glsl */ `
precision highp float;

#include <packing>

uniform sampler2D uAtlas;
uniform vec2 uScreenPx;
uniform vec2 uCamNearFar;
#ifdef PARTICLE_DEPTH
  uniform sampler2D uDepthTex;
#endif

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
uniform vec3 uInkColor;

varying vec2 vUv;
varying vec4 vRect;
varying vec4 vColA;
varying vec4 vMisc;
varying vec4 vMisc2;
varying vec3 vWorld;
varying vec3 vBillR;
varying vec3 vBillU;

${COMMON_GLSL}

const vec3 P_LUMA = vec3( 0.2126, 0.7152, 0.0722 );
float pLuma( vec3 c ) { return dot( c, P_LUMA ); }

vec3 pSat( vec3 c, float s ) {
  float l = pLuma( c );
  return max( vec3( 0.0 ), mix( vec3( l ), c, s ) );
}

float pBand( float x, float steps, float soft ) {
  float s = max( steps, 1.0 );
  float v = clamp( x, 0.0, 1.0 ) * s;
  float i = floor( v );
  float fr = v - i;
  float h = clamp( soft * s * 0.5, 0.02, 0.45 );
  return clamp( ( i + smoothstep( 0.5 - h, 0.5 + h, fr ) ) / s, 0.0, 1.0 );
}

/**
 * Identical in spirit to toon.js: an unlit surface loses luminance, GAINS
 * chroma, and rotates toward the indigo shadow tint. Copied rather than
 * imported because toon.js keeps its helpers private to its own injector.
 */
vec3 pShadeAlbedo( vec3 base, vec3 tint, float dark, float satBoost, float tintAmt ) {
  float l = pLuma( base );
  vec3 chroma = base - vec3( l );
  vec3 o = vec3( l * dark ) + chroma * ( dark * satBoost );
  float tl = pLuma( tint );
  o += ( tint - vec3( tl ) ) * ( ( 0.25 + l ) * tintAmt * 2.2 );
  return max( o, vec3( 0.0 ) );
}

// --- procedural silhouettes -------------------------------------------------
// Each returns a soft coverage field in roughly 0..1 over q in [-1,1]²; the
// caller tears the edge with value noise and inks the rim, so none of them can
// present a clean vector outline.

float pPolyChip( vec2 q, float seed ) {
  float a = atan( q.y, q.x );
  float r = length( q );
  float k = PI / 5.0;
  float aa = mod( a + k, 2.0 * k ) - k;
  float d = r * cos( aa );
  // Per-facet wobble so no two chips are the same broken shape.
  float wob = 0.74 + 0.13 * sin( a * 3.0 + seed * 21.0 ) + 0.08 * sin( a * 7.0 - seed * 13.0 );
  return ( wob - d ) / 0.20 + 0.5;
}

float pShard( vec2 q, float seed ) {
  float taper = clamp( 0.5 - q.y * 0.5, 0.0, 1.0 );
  float lean = 0.30 * ( fract( seed * 7.31 ) - 0.5 );
  float halfW = ( 0.20 + 0.55 * fract( seed * 3.17 ) ) * pow( taper, 0.85 );
  float inX = ( halfW - abs( q.x + q.y * lean ) ) / 0.14 + 0.5;
  float inY = ( 0.96 - abs( q.y ) ) / 0.10 + 0.5;
  return min( inX, inY );
}

float pLeafShape( vec2 q, float seed ) {
  float w = max( 1.0 - q.y * q.y, 0.0 );
  float bend = 0.16 * sin( seed * 9.0 ) * ( 1.0 - q.y * q.y );
  float halfW = 0.74 * pow( w, 0.62 );
  return ( halfW - abs( q.x - bend ) ) / 0.16 + 0.5;
}

float pPetal( vec2 q, float seed ) {
  vec2 pq = vec2( q.x / 0.80, ( q.y + 0.10 ) / 0.92 );
  float r = length( pq );
  float body = ( 0.90 - r ) / 0.22 + 0.5;
  // The notch at the tip is what makes a blob read as a cherry petal.
  float notch = length( vec2( pq.x / 0.55, ( pq.y - 1.02 ) / 0.42 ) );
  body = min( body, ( notch - 0.72 ) / 0.20 + 0.5 );
  return body;
}

float pRing( vec2 q, float seed ) {
  float r = length( q );
  float a = atan( q.y, q.x );
  // A hand-drawn ring is never a perfect circle.
  float wob = 1.0 + 0.035 * sin( a * 3.0 + seed * 19.0 ) + 0.022 * sin( a * 7.0 - seed * 7.0 );
  float outer = ( wob * 0.97 - r ) / 0.050 + 0.5;   // hard outside edge
  float inner = ( r - wob * 0.82 ) / 0.13 + 0.5;    // narrow band, soft inside
  return min( outer, inner );
}

/**
 * A flame tongue: fat at the nozzle, tapering to a licking tip. It runs along
 * LOCAL X because the velocity-stretch path aligns local X with the particle's
 * motion — a flame that tapered across the jet would read as a torn rag.
 */
float pFlame( vec2 q, float seed ) {
  float t = clamp( q.x * 0.5 + 0.5, 0.0, 1.0 );      // 0 nozzle, 1 tip
  float wob = 0.13 * sin( t * 8.0 + seed * 30.0 ) * t;
  float w = pow( 1.0 - t, 0.52 ) * ( 0.90 - 0.20 * t );
  // Wide transitions on both axes. Steep ramps (0.16 / 0.09) saturate the
  // coverage field almost immediately, so the torn-edge noise added by the
  // caller lands on an already-hard boundary and chips it into facets instead
  // of dissolving it — which is how a flame tongue ends up looking like glass.
  float m = ( w - abs( q.y - wob ) ) / 0.36 + 0.5;
  return min( m, ( 1.0 - abs( q.x ) ) / 0.24 + 0.5 );
}

float pGlow( vec2 q ) {
  return ( 0.98 - length( q ) ) / 0.62 + 0.5;
}

void main() {
  float mode = vMisc.x;
  float seed = vMisc.y;
  float t = vMisc.z;
  float emissive = vMisc.w;
  int spr = int( vMisc2.x + 0.5 );

  vec2 q = vUv * 2.0 - 1.0;

  // Atlas fetch first and unconditionally so the mip derivative stays valid.
  vec2 auv = vRect.xy + vUv * vRect.zw;
  vec4 tex = texture2D( uAtlas, auv );

  float alpha = vColA.a;
  vec3 albedo = vColA.rgb;
  float inkEdge = 0.0;
  // Optical depth through the particle, 1 = opaque core, 0 = wispy edge.
  float thickness = 1.0;

  if ( spr < 8 ) {
    // Painted sprite: its own luminance modulates the tint so the brushwork
    // inside the puff survives being recoloured.
    alpha *= tex.a;
    float shape = mix( 0.72, 1.28, pLuma( tex.rgb ) );
    albedo *= shape;
    // Sprite RGB carries hand-painted hue variation; keep a little of it.
    albedo = mix( albedo, albedo * ( 0.55 + tex.rgb * 1.1 ), 0.34 );
    // Depth comes from the SPRITE's coverage, not from the quad's geometry:
    // a puff's painted silhouette (holes, torn wisps and all) is where it is
    // actually thin, and that is where the sun must burn through it. Deriving
    // it from the billboard circle instead puts the glow outside the visible
    // sprite, which is why so many particle systems have no backlight at all.
    thickness = clamp( tex.a * 1.45, 0.0, 1.0 );
  } else {
    float field;
    if ( spr == 8 || spr == 15 )      field = pPolyChip( q, seed );
    else if ( spr == 9 )              field = pShard( q, seed );
    else if ( spr == 10 )             field = pLeafShape( q, seed );
    else if ( spr == 11 )             field = pPetal( q, seed );
    else if ( spr == 12 )             field = pRing( q, seed );
    else if ( spr == 13 )             field = pFlame( q, seed );
    else                              field = pGlow( q );

    // Torn, gouache-ish edge. Two octaves so it is neither a clean vector nor
    // obvious noise.
    float n = pValue2( vUv * 8.0 + seed * 37.0 ) * 0.66
            + pValue2( vUv * 19.0 - seed * 11.0 ) * 0.34 - 0.5;
    // Flame needs a MORE torn edge than a broken solid, not less. At 0.05 the
    // mask kept its clean analytic taper and a stretched tongue read as a
    // paper dart; combustion has no straight edges.
    float ragged = ( spr == 13 ) ? 0.26 : ( spr == 12 || spr == 14 ) ? 0.14 : 0.30;
    float cov = clamp( field + n * ragged, 0.0, 1.0 );
    // Flame and ember edges are gas, not a broken solid: they need a much
    // wider transition or the mask reads as chipped glass.
    float soft0 = ( spr == 13 || spr == 14 ) ? 0.16 : 0.34;
    float soft1 = ( spr == 13 || spr == 14 ) ? 0.82 : 0.62;
    float a = smoothstep( soft0, soft1, cov );
    alpha *= a;
    inkEdge = ( 1.0 - smoothstep( 0.55, 0.86, cov ) ) * a;

    // Interior painting: a lit corner and a darker belly, so even a 6-pixel
    // chip is two-tone rather than a flat colour blob.
    float face = dot( normalize( q + vec2( 1e-4 ) ), vec2( -0.62, 0.79 ) );
    albedo *= mix( 0.74, 1.22, smoothstep( -0.9, 0.9, face ) );
    if ( spr == 10 ) {
      // Leaf midrib.
      albedo *= mix( 0.66, 1.0, smoothstep( 0.0, 0.075, abs( q.x ) ) );
    }
    if ( spr == 13 ) {
      // Flame: banded hot core, not a gradient.
      float core = 1.0 - clamp( abs( q.y ) / 0.40 + max( q.x, 0.0 ) * 0.8, 0.0, 1.0 );
      albedo = mix( albedo, albedo * 1.45, pBand( core, 3.0, 0.10 ) );
    }
    if ( spr == 14 ) {
      float core = 1.0 - clamp( length( q ) / 0.55, 0.0, 1.0 );
      albedo = mix( albedo, albedo * 2.1, pBand( core, 2.0, 0.14 ) );
    }
  }

  if ( alpha < 0.004 ) discard;

  vec3 V = normalize( cameraPosition - vWorld );
  vec3 L = normalize( uSunDir );
  vec3 sunCol = uSunColor * uSunIntensity;

  vec3 lit;

  bool unlitMode = ( mode > 1.5 && mode < 2.5 ) || ( mode > 3.5 );

  if ( unlitMode ) {
    // FLAT / SCREEN — self-emitting. Still not raw colour: the haze and a
    // gentle warm-cool split against the sun keep it in the same world.
    lit = albedo * ( 1.0 + emissive );
  } else {
    vec3 N;
    vec3 Ntrue;
    if ( mode < 0.5 ) {
      // SPHERE — the billboard carries a hemispherical normal so a puff has a
      // real form to catch the key on: warm shoulder, cool underside.
      //
      // The view-axis component is deliberately squashed to 0.3. A full
      // hemisphere makes every billboard shade like an isolated ball, and with
      // the sun behind the plume that gives each one its own bright ring —
      // which is exactly what makes CG smoke read as a bunch of grapes.
      // Flattened, the key falls across all of them in the same screen-space
      // direction, so sixty billboards light as one mass with a warm top and a
      // cool underside. Depth still comes through, but via the optical-depth
      // term instead of the normal.
      float rr = clamp( dot( q, q ), 0.0, 1.0 );
      vec3 camF = normalize( cross( vBillR, vBillU ) );
      N = normalize( vBillR * q.x + vBillU * q.y + camF * sqrt( max( 1.0 - rr, 0.0 ) ) * 0.30 );
      Ntrue = N;
    } else if ( mode > 2.5 ) {
      N = vec3( 0.0, 1.0, 0.0 );
      Ntrue = N;
    } else {
      Ntrue = normalize( cross( vBillR, vBillU ) );
      N = ( dot( Ntrue, V ) < 0.0 ) ? -Ntrue : Ntrue;
    }

    float ndl = dot( N, L );
    vec3 shade = pShadeAlbedo( albedo, uShadowTint, 0.52, 1.45, 0.46 );

    // Wrapped, banded key — the same shape of ramp the world uses.
    float wrapped = clamp( ( ndl + 0.55 ) / 1.55, 0.0, 1.0 );
    if ( mode < 0.5 ) {
      // Optical depth. The core of a puff is thick, so it sits a band darker
      // AND swings its hue into the violet shadow family while the rim keeps
      // the warm albedo. Doing BOTH — value and hue — is the whole trick.
      //
      // Restrained on purpose. Pushed harder (0.54/0.34) every puff grows a
      // dark middle, and since the scatter term below simultaneously brightens
      // the thin edge, a SMALL puff stops reading as a ball and starts reading
      // as a doughnut. The dark core has to stay a suggestion of volume, not a
      // hole punched through the sprite.
      wrapped *= mix( 1.0, 0.74, thickness * 0.85 );
      albedo = mix( albedo, shade * 1.4, thickness * 0.24 );
    }
    float band = pBand( wrapped, 3.0, 0.14 );

    // Thin cards catch bounce from every direction and light leaks round their
    // edge, so they never sit in the pit of the ramp the way a closed surface
    // does. Without this a tumbling chip spends half its spin as a black fleck.
    float ambGain = 1.0;
    if ( mode > 0.5 && mode < 1.5 ) { ambGain = 2.1; band = max( band, 0.14 ); }
    vec3 amb = mix( uAmbGround, uAmbSky, 0.5 + 0.5 * N.y ) * uAmbIntensity * ambGain;
    lit = mix( shade, albedo, band ) * ( amb + sunCol * band );

    // Warm terminator leak — the golden seam between the lit and shaded mass.
    // Weighted up for smoke: on a closed surface the terminator is a thin line,
    // but a puff is translucent, so light bleeds a long way round the curve and
    // the seam becomes a broad golden band. That band is the single most
    // recognisable thing about painted cloud, and on a plume shot toward the
    // sun it is most of what stops the mass reading as one flat violet blob.
    float leak = pow( clamp( 1.0 - abs( ndl ) * 1.12, 0.0, 1.0 ), 2.4 );
    lit += albedo * sunCol * leak * ( mode < 0.5 ? 1.30 : 0.7 );

    if ( mode < 0.5 ) {
      // Forward scatter. A backlit plume must GLOW where it is thin — this is
      // the single term that separates painted smoke from a grey circle.
      float back = clamp( dot( -V, L ), 0.0, 1.0 );
      float thin = 1.0 - thickness;
      // Gated almost entirely on the backlight term. It used to be 0.16 flat,
      // which lit the thin edge of every puff in the scene whatever direction
      // the sun was in — so a FRONT-lit dust burst grew the same bright rim a
      // backlit one gets, and a bright rim around a dark core is a doughnut.
      // Scatter is a backlighting phenomenon; it should be near zero when the
      // key is behind the camera and take over completely when it is behind
      // the plume.
      // Reaches deeper into the plume than a pure rim would (the 0.48 floor on
      // the thin-weighting): with the key behind it, the shaded face of a puff
      // is the ONLY face the camera sees, so band is ~0 across the whole mass
      // and scatter is carrying the entire read. Confine it to the outer 20%
      // and a backlit plume is a violet lump with a bright hairline.
      lit += albedo * sunCol * ( 0.03 + 1.55 * pow( back, 1.55 ) )
           * thin * ( 0.48 + 0.52 * thin ) * 1.75;
      // A narrow sunlit lip on the silhouette: the drawn line a painter puts
      // round the top of a backlit cloud. Deliberately restrained — pushed
      // harder it outlines every individual billboard instead of the mass.
      float lip = smoothstep( 0.78, 0.99, thin );
      lit += sunCol * lip * ( 0.015 + 0.55 * back );
    } else {
      float fres = pow( 1.0 - clamp( abs( dot( N, V ) ), 0.0, 1.0 ), 2.2 );
      lit += sunCol * smoothstep( 0.42, 0.85, fres ) * 0.55 * smoothstep( -0.35, 0.55, ndl );
      // Backlit translucency for leaves and petals held against the sun.
      float trans = clamp( -dot( Ntrue, L ), 0.0, 1.0 );
      lit += albedo * sunCol * pow( trans, 1.6 ) * 0.55;
    }

    lit += albedo * emissive;
  }

  // Painted ink rim on the procedural shapes: commandment 4, no bare polygon.
  lit = mix( lit, uInkColor * ( 0.35 + pLuma( lit ) * 0.9 ), inkEdge * 0.55 );

  // --- soft depth fade ------------------------------------------------------
  float viewZ = vMisc2.z;
  #ifdef PARTICLE_DEPTH
    float sceneDepth = texture2D( uDepthTex, gl_FragCoord.xy / uScreenPx ).x;
    float sceneZ = perspectiveDepthToViewZ( sceneDepth, uCamNearFar.x, uCamNearFar.y );
    // Both are negative in front of the camera; the particle is in front when
    // its viewZ is the larger (less negative) of the two.
    alpha *= clamp( ( viewZ - sceneZ ) / max( vMisc2.y, 0.02 ), 0.0, 1.0 );
  #endif
  // Always fade out of the near plane so the camera can drive through a plume
  // without a full-screen flash.
  alpha *= smoothstep( uCamNearFar.x, uCamNearFar.x + 1.1, -viewZ );

  // --- aerial perspective, identical model to toon.js ----------------------
  {
    float dist = length( vWorld - cameraPosition );
    float hFall = exp( -max( vWorld.y, 0.0 ) / max( uHazeHeight, 1.0 ) );
    float fog = clamp( 1.0 - exp( -uHazeDensity * dist * mix( 1.0, hFall, 0.7 ) ), 0.0, 1.0 );
    float inscatter = pow( clamp( dot( -V, L ) * 0.5 + 0.5, 0.0, 1.0 ), 3.0 );
    // Byte-for-byte the same aerial-perspective model as toon.js, so a plume
    // recedes into exactly the same air as the hillside behind it.
    float hazeGain = 0.35 + uAmbIntensity;
    vec3 hazeWarm = pSat( uHazeColor, 1.16 ) * hazeGain * vec3( 1.10, 1.00, 0.86 ) + sunCol * 0.20;
    vec3 hazeCool = mix( pSat( uHazeColor, 1.16 ) * hazeGain,
                         pSat( uAmbSky, 1.18 ) * hazeGain * 1.18, 0.46 );
    vec3 haze = mix( hazeCool, hazeWarm, inscatter );
    lit = pSat( lit, 1.0 + fog * 0.9 );
    lit = mix( lit, haze, fog * ( unlitMode ? 0.55 : 1.0 ) );
  }

  #ifdef PARTICLE_CUTOUT
    // Painterly dissolve rather than a razor alpha test: a chip breaks up into
    // flecks as it ages instead of vanishing between two frames.
    if ( alpha < mix( 0.30, 0.78, pValue2( gl_FragCoord.xy * 0.63 ) ) ) discard;
    gl_FragColor = vec4( lit, 1.0 );
  #else
    alpha = clamp( alpha, 0.0, 1.0 );
    gl_FragColor = vec4( lit, 1.0 );
  #endif

  // Tone-map and encode BEFORE premultiplying, because the framebuffer blend
  // works on encoded values. In-game the post chain sets NoToneMapping and a
  // linear target, so both of these collapse to a no-op automatically.
  #include <tonemapping_fragment>
  #include <colorspace_fragment>

  #ifndef PARTICLE_CUTOUT
    gl_FragColor = vec4( gl_FragColor.rgb * alpha, alpha );
  #endif
}
`;

// ---------------------------------------------------------------------------
// Kind table
// ---------------------------------------------------------------------------

const c = (hex) => new THREE.Color(hex).convertSRGBToLinear();

/** Warmed / cooled palette variants used only by FX, derived from the bible. */
const FX = {
  // Deliberately NOT white: a cream that still has somewhere to go when the sun
  // hits its rim, and a violet tail so the plume shifts hue as it cools.
  smokeHot: c('#f6e8d6'),
  smokeWarm: c('#e3d3ce'),
  smokeCool: c('#8d84b2'),
  smokeDeep: c('#6f6796'),
  dustWarm: c('#f2dcae'),
  // Not brown mud: dust in shade keeps a violet cast off the sky, exactly the
  // hue shift toon.js applies to every other shadowed surface in the world.
  dustDeep: c('#a4805f'),
  earthLit: c('#cf9a6a'),
  grassBright: c('#b6e06a'),
  sprayLight: c('#f2ffff'),
  sprayDeep: c('#8ecfdc'),
  glassLit: c('#e6fbff'),
  glassDeep: c('#4f9ec4'),
  paperLit: c('#fdf6e6'),
  // Saturated, NOT near-white. A boost jet whose start colour is already
  // 95% white has nowhere left to go when the emissive and the banded hot core
  // multiply it, so it clips flat and reads as pale glass rather than flame.
  // Keep the albedo firmly cyan and let the core band do the whitening.
  boostCyan: c('#3fbdf0'),
  boostDeep: c('#2b6fd8'),
  emberHot: c('#ffcf87'),
};

/**
 * Every entry is pure numbers so `emit()` can run from a wheel loop without
 * touching the allocator. Ranges are `[lo, hi]` and sampled with the module RNG.
 */
const KINDS = {
  // ---- smoke & dust -------------------------------------------------------
  tyreSmoke: {
    bucket: BUCKET_SOFT, sprite: SPR_SMOKE, mode: MODE_SPHERE, fade: 0,
    count: 3, life: [1.8, 3.0], size0: [0.28, 0.90], size1: [1.3, 4.0],
    speed: [1.4, 3.4], spread: 0.78, dir: [0, 1, 0.25], radius: 0.22,
    // Hot rubber smoke is strongly buoyant against low drag, so it CLIMBS into
    // a column instead of ballooning into a sphere at the contact patch.
    grav: [0, 3.4, 0], drag: [0.85, 1.15], spin: [-0.85, 0.85],
    col0: FX.smokeHot, col1: FX.smokeCool, colAlt: FX.smokeWarm,
    opacity: 0.26, emissive: 0, stretch: 0, flutter: 0, turb: 0.95,
    rest: 0, fadeIn: 0.10, soft: 1.6,
  },
  exhaustPuff: {
    bucket: BUCKET_SOFT, sprite: SPR_SMOKE, mode: MODE_SPHERE, fade: 0,
    count: 1, life: [0.8, 1.4], size0: [0.14, 0.24], size1: [0.85, 1.35],
    speed: [1.4, 2.8], spread: 0.30, dir: [0, 0, -1], radius: 0.05,
    grav: [0, 0.9, 0], drag: [2.1, 2.8], spin: [-1.6, 1.6],
    col0: FX.smokeWarm, col1: FX.smokeDeep, colAlt: COL.smokeMid,
    opacity: 0.26, emissive: 0, stretch: 0, flutter: 0, turb: 0.45,
    rest: 0, fadeIn: 0.12, soft: 0.8,
  },
  impactPuff: {
    bucket: BUCKET_SOFT, sprite: SPR_DUST, mode: MODE_SPHERE, fade: 0,
    count: 8, life: [0.45, 0.85], size0: [0.30, 0.55], size1: [1.9, 3.0],
    // Punches outward and stops dead — high drag is the whole read.
    speed: [6.0, 13.0], spread: 1.55, dir: [0, 0.3, 0], radius: 0.25,
    grav: [0, 0.6, 0], drag: [5.5, 7.5], spin: [-3.0, 3.0],
    col0: FX.smokeHot, col1: FX.dustWarm, colAlt: COL.smokeLight,
    opacity: 0.62, emissive: 0, stretch: 0, flutter: 0, turb: 0.9,
    rest: 0, fadeIn: 0.05, soft: 1.0,
  },
  dustDevil: {
    bucket: BUCKET_SOFT, sprite: SPR_DUST, mode: MODE_SPHERE, fade: 0,
    count: 2, life: [2.0, 3.4], size0: [0.35, 0.7], size1: [1.2, 2.0],
    speed: [1.2, 2.6], spread: 0.42, dir: [0, 1, 0], radius: 1.5,
    grav: [0, 2.2, 0], drag: [0.9, 1.2], spin: [-1.2, 1.2],
    col0: FX.dustWarm, col1: FX.dustDeep, colAlt: COL.sand,
    // Negative turbulence selects the vortex integrator.
    opacity: 0.26, emissive: 0, stretch: 0, flutter: 0, turb: -1.6,
    rest: 0, fadeIn: 0.14, soft: 1.4,
  },
  dirtSpray: {
    bucket: BUCKET_SOFT, sprite: SPR_DUST, mode: MODE_SPHERE, fade: 4,
    // Smaller and more numerous than instinct suggests. Big soft spheres read
    // as cocoa puffs; a rooster tail is made of many small clods whose
    // SILHOUETTE as a group is the effect, not any one puff.
    count: 6, life: [0.5, 0.95], size0: [0.10, 0.19], size1: [0.30, 0.54],
    // Heavy: thrown hard, pulled down hard, gone before the next corner.
    speed: [5.0, 11.0], spread: 0.72, dir: [0, 0.55, -1], radius: 0.12,
    grav: [0, -17.0, 0], drag: [1.0, 1.5], spin: [-4.0, 4.0],
    col0: FX.dustWarm, col1: FX.dustDeep, colAlt: FX.earthLit,
    opacity: 0.70, emissive: 0, stretch: 0.06, flutter: 0, turb: 0.2,
    rest: 0, fadeIn: 0.04, soft: 0.6,
  },
  sandPlume: {
    bucket: BUCKET_SOFT, sprite: SPR_DUST, mode: MODE_SPHERE, fade: 0,
    count: 3, life: [1.1, 2.0], size0: [0.26, 0.48], size1: [1.0, 1.6],
    speed: [2.0, 5.0], spread: 0.85, dir: [0, 0.5, -1], radius: 0.2,
    grav: [0, 0.4, 0], drag: [1.7, 2.3], spin: [-1.1, 1.1],
    col0: COL.sand, col1: FX.dustDeep, colAlt: FX.dustWarm,
    opacity: 0.24, emissive: 0, stretch: 0, flutter: 0, turb: 0.55,
    rest: 0, fadeIn: 0.09, soft: 1.2,
  },
  waterSpray: {
    bucket: BUCKET_SOFT, sprite: SPR_SMOKE, mode: MODE_SPHERE, fade: 0,
    count: 5, life: [0.6, 1.15], size0: [0.12, 0.26], size1: [0.55, 1.05],
    speed: [4.0, 9.0], spread: 0.75, dir: [0, 0.75, -1], radius: 0.15,
    grav: [0, -11.5, 0], drag: [1.2, 1.8], spin: [-2.2, 2.2],
    col0: FX.sprayLight, col1: FX.sprayDeep, colAlt: COL.waterFoam,
    opacity: 0.55, emissive: 0.10, stretch: 0.05, flutter: 0, turb: 0.35,
    rest: 0, fadeIn: 0.05, soft: 0.8,
  },
  splashRing: {
    bucket: BUCKET_SOFT, sprite: SPR_RING, mode: MODE_GROUND, fade: 3,
    count: 1, life: [0.7, 1.1], size0: [0.5, 0.8], size1: [3.2, 4.6],
    speed: [0, 0], spread: 0, dir: [0, 1, 0], radius: 0.05,
    grav: [0, 0, 0], drag: [0, 0], spin: [-0.4, 0.4],
    col0: COL.waterFoam, col1: FX.sprayDeep, colAlt: FX.sprayLight,
    opacity: 0.72, emissive: 0.15, stretch: 0, flutter: 0, turb: 0,
    rest: 0, fadeIn: 0.05, soft: 0.5,
  },
  driftRibbon: {
    bucket: BUCKET_SOFT, sprite: SPR_INK, mode: MODE_GROUND, fade: 0,
    count: 1, life: [1.0, 1.7], size0: [1.2, 1.9], size1: [2.2, 3.4],
    speed: [0.2, 0.8], spread: 0.2, dir: [0, 0, -1], radius: 0.1,
    grav: [0, 0, 0], drag: [1.6, 2.2], spin: [-0.15, 0.15],
    col0: COL.smokeDark, col1: COL.shadowTint, colAlt: COL.smokeMid,
    opacity: 0.30, emissive: 0, stretch: 0.10, flutter: 0, turb: 0,
    rest: 0, fadeIn: 0.08, soft: 0.4,
  },

  // ---- sparks & fire ------------------------------------------------------
  sparks: {
    bucket: BUCKET_ADD, sprite: SPR_SPARK, mode: MODE_FLAT, fade: 1,
    count: 10, life: [0.35, 0.85], size0: [0.055, 0.10], size1: [0.02, 0.04],
    speed: [5.0, 14.0], spread: 0.85, dir: [0, 0.35, -1], radius: 0.06,
    grav: [0, -23.0, 0], drag: [0.35, 0.7], spin: [0, 0],
    col0: COL.sparkHot, col1: COL.sparkCool, colAlt: COL.sparkMid,
    // Additive streaks cross each other constantly at the emitter. Emissive
    // high enough to look hot in isolation sums to clipped pure white the
    // moment three overlap — and pure white is commandment 1. Keep the single
    // spark warm cream and let bloom, not saturation, do the glowing.
    opacity: 1.0, emissive: 1.75, stretch: 0.055, flutter: 0, turb: 0,
    rest: 0.42, fadeIn: 0, soft: 0.3,
  },
  hotSparks: {
    bucket: BUCKET_ADD, sprite: SPR_SPARK, mode: MODE_FLAT, fade: 1,
    count: 16, life: [0.6, 1.4], size0: [0.07, 0.13], size1: [0.025, 0.05],
    speed: [7.0, 19.0], spread: 1.15, dir: [0, 0.55, 0], radius: 0.10,
    grav: [0, -19.0, 0], drag: [0.25, 0.55], spin: [0, 0],
    col0: COL.sparkHot, col1: COL.sparkCool, colAlt: COL.sparkMid,
    opacity: 1.0, emissive: 2.15, stretch: 0.075, flutter: 0, turb: 0.25,
    rest: 0.55, fadeIn: 0, soft: 0.3,
  },
  emberRise: {
    bucket: BUCKET_ADD, sprite: SPR_GLOW, mode: MODE_FLAT, fade: 5,
    count: 2, life: [2.2, 4.2], size0: [0.035, 0.085], size1: [0.014, 0.04],
    speed: [0.5, 1.8], spread: 1.0, dir: [0, 1, 0], radius: 1.1,
    grav: [0, 1.3, 0], drag: [0.55, 0.9], spin: [0, 0],
    col0: FX.emberHot, col1: COL.sparkCool, colAlt: COL.sparkMid,
    opacity: 0.9, emissive: 2.0, stretch: 0.02, flutter: 0.34, turb: 0.18,
    rest: 0, fadeIn: 0.06, soft: 0.3,
  },
  boostFlame: {
    // Alpha-blended, not additive. Forty overlapping flame tongues in a
    // half-metre volume saturate an additive buffer to a flat white blob in
    // about three frames; compositing them keeps the value bounded and lets
    // the emissive push only the core past 1.0 for the bloom to find.
    bucket: BUCKET_SOFT, sprite: SPR_FLAME, mode: MODE_FLAT, fade: 2,
    // Several short-lived tongues of DIFFERING length overlapping, rather than
    // two identical ones tracing the same outline — a jet is a stack of
    // flickers, and equal-length tongues just redraw one hard silhouette.
    count: 4, life: [0.11, 0.30], size0: [0.34, 0.92], size1: [0.09, 0.24],
    // A tight cone: a jet is a jet. Spread wide and the tongues stop sharing
    // an axis, and once they disagree the velocity-stretch points each quad a
    // different way and the whole thing reads as scattered shards, not fire.
    // Modest stretch and a real spawn radius. A large stretch turned every
    // tongue into a long thin dart, and darts that all share one axis and one
    // origin superimpose into a single hard arrow rather than a plume.
    speed: [5.5, 11.0], spread: 0.26, dir: [0, 0.06, -1], radius: 0.11,
    grav: [0, 2.0, 0], drag: [3.5, 5.0], spin: [-0.35, 0.35],
    col0: FX.boostCyan, col1: COL.boostEdge, colAlt: FX.boostDeep,
    opacity: 0.92, emissive: 1.05, stretch: 0.038, flutter: 0, turb: 0,
    rest: 0, fadeIn: 0, soft: 0.3,
  },
  boostRing: {
    bucket: BUCKET_ADD, sprite: SPR_RING, mode: MODE_FLAT, fade: 3,
    count: 1, life: [0.26, 0.40], size0: [0.3, 0.5], size1: [1.5, 2.2],
    speed: [0, 0], spread: 0, dir: [0, 0, -1], radius: 0.02,
    grav: [0, 0, 0], drag: [0, 0], spin: [-0.6, 0.6],
    col0: COL.boostCore, col1: COL.boostEdge, colAlt: COL.boostMid,
    opacity: 1.0, emissive: 2.9, stretch: 0, flutter: 0, turb: 0,
    rest: 0, fadeIn: 0, soft: 0.3,
  },
  shockwave: {
    bucket: BUCKET_ADD, sprite: SPR_RING, mode: MODE_GROUND, fade: 3,
    count: 1, life: [0.40, 0.55], size0: [0.8, 1.2], size1: [12.0, 17.0],
    speed: [0, 0], spread: 0, dir: [0, 1, 0], radius: 0.02,
    grav: [0, 0, 0], drag: [0, 0], spin: [-0.25, 0.25],
    col0: COL.sunCore, col1: COL.sunsetRose, colAlt: COL.sunWarm,
    opacity: 1.0, emissive: 2.6, stretch: 0, flutter: 0, turb: 0,
    rest: 0, fadeIn: 0, soft: 0.4,
  },
  speedLine: {
    bucket: BUCKET_ADD, sprite: SPR_LINE, mode: MODE_SCREEN, fade: 1,
    count: 3, life: [0.20, 0.42], size0: [0.035, 0.075], size1: [0.014, 0.032],
    speed: [0, 0], spread: 0, dir: [0, 0, -1], radius: 6.0,
    grav: [0, 0, 0], drag: [0, 0], spin: [0, 0],
    col0: COL.paper, col1: COL.boostCore, colAlt: COL.sunWarm,
    opacity: 0.20, emissive: 0.55, stretch: 0, flutter: 0, turb: 0,
    rest: 0, fadeIn: 0.10, soft: 0.3,
  },

  // ---- solid debris -------------------------------------------------------
  debrisChunk: {
    bucket: BUCKET_CHIP, sprite: SPR_CHIP, mode: MODE_CARD, fade: 4,
    count: 8, life: [1.8, 3.4], size0: [0.17, 0.40], size1: [0.16, 0.38],
    speed: [3.0, 9.5], spread: 1.35, dir: [0, 0.7, 0], radius: 0.25,
    grav: [0, -21.0, 0], drag: [0.25, 0.5], spin: [-9.0, 9.0],
    col0: FX.earthLit, col1: COL.earth, colAlt: COL.cliffWarm,
    opacity: 1.0, emissive: 0, stretch: 0, flutter: 0, turb: 0,
    rest: 0.40, fadeIn: 0, soft: 0.2,
  },
  glassShard: {
    bucket: BUCKET_CHIP, sprite: SPR_SHARD, mode: MODE_CARD, fade: 4,
    count: 14, life: [1.2, 2.2], size0: [0.11, 0.26], size1: [0.10, 0.25],
    speed: [4.0, 11.0], spread: 1.5, dir: [0, 0.6, 0], radius: 0.2,
    grav: [0, -20.0, 0], drag: [0.2, 0.45], spin: [-14.0, 14.0],
    col0: FX.glassLit, col1: FX.glassDeep, colAlt: COL.waterShallow,
    // A shard is mostly reflection; the emissive gives it a flash as it flips.
    opacity: 1.0, emissive: 0.55, stretch: 0, flutter: 0, turb: 0,
    rest: 0.5, fadeIn: 0, soft: 0.2,
  },
  woodSplinter: {
    bucket: BUCKET_CHIP, sprite: SPR_SPLINTER, mode: MODE_CARD, fade: 4,
    count: 10, life: [1.6, 2.8], size0: [0.075, 0.16], size1: [0.075, 0.16],
    speed: [3.5, 10.0], spread: 1.25, dir: [0, 0.65, 0], radius: 0.2,
    grav: [0, -19.0, 0], drag: [0.5, 0.9], spin: [-16.0, 16.0],
    col0: COL.wallOchre, col1: COL.wood, colAlt: COL.trunk,
    opacity: 1.0, emissive: 0, stretch: 0, flutter: 0.12, turb: 0,
    rest: 0.3, fadeIn: 0, soft: 0.2,
  },
  paperScrap: {
    bucket: BUCKET_CHIP, sprite: SPR_CHIP, mode: MODE_CARD, fade: 4,
    count: 8, life: [2.4, 4.5], size0: [0.15, 0.30], size1: [0.15, 0.30],
    speed: [2.0, 6.0], spread: 1.5, dir: [0, 0.8, 0], radius: 0.3,
    grav: [0, -3.6, 0], drag: [1.4, 2.1], spin: [-7.0, 7.0],
    col0: FX.paperLit, col1: COL.paperShade, colAlt: COL.wallCream,
    opacity: 1.0, emissive: 0, stretch: 0, flutter: 0.55, turb: 0.1,
    rest: 0.15, fadeIn: 0, soft: 0.2,
  },
  grassClipping: {
    bucket: BUCKET_CHIP, sprite: SPR_SPLINTER, mode: MODE_CARD, fade: 4,
    count: 8, life: [0.8, 1.6], size0: [0.055, 0.11], size1: [0.055, 0.11],
    speed: [3.0, 8.5], spread: 1.0, dir: [0, 0.6, -1], radius: 0.15,
    grav: [0, -17.0, 0], drag: [1.1, 1.8], spin: [-18.0, 18.0],
    col0: FX.grassBright, col1: COL.grassDeep, colAlt: COL.grassMid,
    opacity: 1.0, emissive: 0, stretch: 0, flutter: 0.18, turb: 0,
    rest: 0.2, fadeIn: 0, soft: 0.2,
  },
  leaf: {
    bucket: BUCKET_CHIP, sprite: SPR_LEAF, mode: MODE_CARD, fade: 4,
    count: 3, life: [3.0, 5.5], size0: [0.18, 0.34], size1: [0.18, 0.34],
    speed: [0.8, 2.4], spread: 1.4, dir: [0, 0.4, 0], radius: 0.8,
    grav: [0, -3.0, 0], drag: [1.3, 1.9], spin: [-3.2, 3.2],
    col0: COL.leafLit, col1: COL.leafMid, colAlt: COL.grassDry,
    opacity: 1.0, emissive: 0, stretch: 0, flutter: 0.62, turb: 0.12,
    rest: 0, fadeIn: 0, soft: 0.2,
  },
  blossom: {
    bucket: BUCKET_CHIP, sprite: SPR_PETAL, mode: MODE_CARD, fade: 4,
    count: 4, life: [3.5, 6.5], size0: [0.11, 0.21], size1: [0.11, 0.21],
    speed: [0.6, 2.0], spread: 1.5, dir: [0, 0.35, 0], radius: 1.0,
    grav: [0, -2.3, 0], drag: [1.5, 2.2], spin: [-4.5, 4.5],
    col0: COL.blossom, col1: COL.blossomDeep, colAlt: COL.wallPink,
    opacity: 1.0, emissive: 0, stretch: 0, flutter: 0.78, turb: 0.14,
    rest: 0, fadeIn: 0, soft: 0.2,
  },
  confetti: {
    bucket: BUCKET_CHIP, sprite: SPR_CHIP, mode: MODE_CARD, fade: 4,
    count: 14, life: [2.6, 5.0], size0: [0.11, 0.22], size1: [0.11, 0.22],
    speed: [3.0, 9.0], spread: 1.5, dir: [0, 0.9, 0], radius: 0.4,
    grav: [0, -4.2, 0], drag: [1.3, 2.0], spin: [-11.0, 11.0],
    col0: COL.popMagenta, col1: COL.popViolet, colAlt: COL.popCyan,
    palette: [
      [COL.popMagenta, COL.popViolet],
      [COL.popCyan, COL.waterDeep],
      [COL.popYellow, COL.popOrange],
      [COL.popLime, COL.grassDeep],
      [COL.popOrange, COL.popRed],
      [COL.popViolet, COL.inkMid],
    ],
    opacity: 1.0, emissive: 0.12, stretch: 0, flutter: 0.5, turb: 0.1,
    rest: 0.25, fadeIn: 0, soft: 0.2,
  },
};

/** Canonical order, exactly the set named in CONTRACTS.md. */
export const PARTICLE_KINDS = [
  'tyreSmoke', 'dirtSpray', 'grassClipping', 'sandPlume', 'waterSpray',
  'sparks', 'hotSparks', 'debrisChunk', 'glassShard', 'woodSplinter',
  'paperScrap', 'leaf', 'blossom', 'boostFlame', 'boostRing', 'exhaustPuff',
  'impactPuff', 'shockwave', 'speedLine', 'driftRibbon', 'emberRise',
  'dustDevil', 'splashRing', 'confetti',
];

// ---------------------------------------------------------------------------
// Module-scope scratch — nothing below allocates during play
// ---------------------------------------------------------------------------

const _dir = new THREE.Vector3();
const _tan = new THREE.Vector3();
const _bit = new THREE.Vector3();
const _tmp = new THREE.Vector3();
const _col0 = new THREE.Color();
const _col1 = new THREE.Color();
const _size = new THREE.Vector2();
const UP = new THREE.Vector3(0, 1, 0);
const SIDE = new THREE.Vector3(1, 0, 0);
const TAU = Math.PI * 2;
const HAS = Object.prototype.hasOwnProperty;

/** Read x/y/z off a Vector3, a plain object or a 3-array without allocating. */
function vx(v, i, fb) {
  if (v === undefined || v === null) return fb;
  if (Array.isArray(v)) return v[i] !== undefined ? v[i] : fb;
  const k = i === 0 ? 'x' : i === 1 ? 'y' : 'z';
  return v[k] !== undefined ? v[k] : fb;
}

// ---------------------------------------------------------------------------
// One blend bucket
// ---------------------------------------------------------------------------

class Bucket {
  constructor(name, capacity, material) {
    this.name = name;
    this.capacity = Math.max(16, capacity | 0);
    const cap = this.capacity;

    this.arrays = Object.create(null);
    this.attribs = Object.create(null);
    this.ranges = Object.create(null);

    const geo = new THREE.InstancedBufferGeometry();
    // Unit quad, positions in [-0.5,0.5]. No normals: the shader derives them.
    geo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([
      -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0,
    ]), 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(new Float32Array([
      0, 0, 1, 0, 1, 1, 0, 1,
    ]), 2));
    geo.setIndex([0, 1, 2, 0, 2, 3]);

    for (const [key, size] of ATTRS) {
      const arr = new Float32Array(cap * size);
      const attr = new THREE.InstancedBufferAttribute(arr, size);
      attr.setUsage(THREE.DynamicDrawUsage);
      geo.setAttribute(key, attr);
      this.arrays[key] = arr;
      this.attribs[key] = attr;
      // One reusable range object per attribute: three empties `updateRanges`
      // after every upload, so pushing a cached object keeps the hot path at
      // literally zero allocations.
      this.ranges[key] = { start: 0, count: 0 };
    }
    geo.instanceCount = 0;
    // The instance positions live in the buffer, so three's bounding sphere is
    // meaningless — culling it would pop the whole system off screen.
    geo.boundingSphere = new THREE.Sphere(new THREE.Vector3(), 1e6);

    this.geometry = geo;
    this.material = material;
    this.mesh = new THREE.Mesh(geo, material);
    this.mesh.frustumCulled = false;
    this.mesh.name = 'particles:' + name;
    this.mesh.matrixAutoUpdate = false;

    // --- slot bookkeeping ---------------------------------------------------
    this.alive = new Uint8Array(cap);
    this.gen = new Uint32Array(cap);
    this.death = new Float32Array(cap);
    this.free = new Int32Array(cap);
    for (let i = 0; i < cap; i++) this.free[i] = cap - 1 - i;
    this.freeTop = cap;
    this.aliveList = new Int32Array(cap);
    this.aliveAt = new Int32Array(cap).fill(-1);
    this.aliveCount = 0;
    this.high = 0;

    // Spawn-order ring, so "oldest dies first" is O(1) amortised.
    this.order = new Int32Array(cap + 4);
    this.orderStamp = new Float32Array(cap + 4);
    this.orderHead = 0;
    this.orderTail = 0;
    this.orderCount = 0;

    this.dirtyMin = cap;
    this.dirtyMax = -1;
  }

  _kill(slot) {
    if (!this.alive[slot]) return;
    this.alive[slot] = 0;
    this.gen[slot] = (this.gen[slot] + 1) >>> 0;
    const at = this.aliveAt[slot];
    const last = --this.aliveCount;
    const moved = this.aliveList[last];
    this.aliveList[at] = moved;
    this.aliveAt[moved] = at;
    this.aliveAt[slot] = -1;
    this.free[this.freeTop++] = slot;
    // Retire the instance immediately: zero the lifetime so the vertex shader
    // collapses it this frame even if nothing else touches the slot.
    this.arrays.aTime[slot * 4 + 1] = 1e-4;
    this.arrays.aTime[slot * 4] = -1e6;
    this._touch(slot);
  }

  /** Free the longest-lived particle. Only ever called at full capacity. */
  _evictOldest() {
    const ring = this.order.length;
    while (this.orderCount > 0) {
      const slot = this.order[this.orderHead];
      const stamp = this.orderStamp[this.orderHead];
      this.orderHead = (this.orderHead + 1) % ring;
      this.orderCount--;
      if (this.alive[slot] && this.arrays.aTime[slot * 4] === stamp) {
        this._kill(slot);
        return;
      }
    }
    // Ring exhausted (only reachable if every record was stale): fall back to
    // the head of the alive list, which is by construction a live slot.
    if (this.aliveCount > 0) this._kill(this.aliveList[0]);
  }

  _pushOrder(slot, spawn) {
    const ring = this.order.length;
    while (this.orderCount >= ring - 1) {
      // Drain stale records; there is always at least one, because the slot we
      // are recording was dead a moment ago and therefore left one behind.
      const s = this.order[this.orderHead];
      const stamp = this.orderStamp[this.orderHead];
      this.orderHead = (this.orderHead + 1) % ring;
      this.orderCount--;
      // `s !== slot` guards the case where a slot is freed and re-emitted
      // inside a single frame: its stale record would otherwise look live and
      // we would kill the particle we just spawned.
      if (s !== slot && this.alive[s] && this.arrays.aTime[s * 4] === stamp) {
        // Genuinely live and genuinely the oldest — retire it rather than lose
        // its place in the queue.
        this._kill(s);
        break;
      }
    }
    this.order[this.orderTail] = slot;
    this.orderStamp[this.orderTail] = spawn;
    this.orderTail = (this.orderTail + 1) % ring;
    this.orderCount++;
  }

  alloc(now, life) {
    if (this.freeTop === 0) this._evictOldest();
    if (this.freeTop === 0) return -1;
    const slot = this.free[--this.freeTop];
    this.alive[slot] = 1;
    this.aliveAt[slot] = this.aliveCount;
    this.aliveList[this.aliveCount++] = slot;
    this.death[slot] = now + life;
    if (slot >= this.high) this.high = slot + 1;
    this._touch(slot);
    return slot;
  }

  _touch(slot) {
    if (slot < this.dirtyMin) this.dirtyMin = slot;
    if (slot > this.dirtyMax) this.dirtyMax = slot;
  }

  reap(now) {
    for (let i = this.aliveCount - 1; i >= 0; i--) {
      const slot = this.aliveList[i];
      if (now >= this.death[slot]) this._kill(slot);
    }
    if (this.aliveCount === 0) this.high = 0;
  }

  flush() {
    if (this.dirtyMax >= this.dirtyMin) {
      const first = this.dirtyMin;
      const n = this.dirtyMax - this.dirtyMin + 1;
      for (const [key, size] of ATTRS) {
        const attr = this.attribs[key];
        const r = this.ranges[key];
        r.start = first * size;
        r.count = n * size;
        attr.updateRanges.push(r);
        attr.needsUpdate = true;
      }
      this.dirtyMin = this.capacity;
      this.dirtyMax = -1;
    }
    this.geometry.instanceCount = this.high;
  }

  clear() {
    const cap = this.capacity;
    for (let i = this.aliveCount - 1; i >= 0; i--) this._kill(this.aliveList[i]);
    this.aliveCount = 0;
    this.freeTop = cap;
    for (let i = 0; i < cap; i++) {
      this.free[i] = cap - 1 - i;
      this.aliveAt[i] = -1;
      this.alive[i] = 0;
    }
    this.orderHead = this.orderTail = this.orderCount = 0;
    this.arrays.aTime.fill(0);
    this.dirtyMin = 0;
    this.dirtyMax = cap - 1;
    this.high = 0;
  }

  dispose() {
    this.geometry.dispose();
  }
}

// ---------------------------------------------------------------------------
// The system
// ---------------------------------------------------------------------------

export class ParticleSystem {
  /**
   * @param {object} o
   * @param {THREE.Scene}  o.scene
   * @param {string}      [o.quality]   unused directly — budgets come from Settings
   * @param {THREE.Camera}[o.camera]    only for the near/far of the soft depth fade
   * @param {THREE.WebGLRenderer}[o.renderer]  only to size the depth lookup
   * @param {number}      [o.seed]
   */
  constructor({ scene, quality, camera = null, renderer = null, seed = 'particles' } = {}) {
    this.scene = scene || null;
    this.camera = camera;
    this.renderer = renderer;
    this.quality = quality || Settings.qualityTier();

    this._rng = makeRng(seed);
    this._time = 0;
    this._enabled = true;

    const density = Math.max(0.05, Number(Settings.get('particleDensity', 1)) || 1);
    const total = Math.max(120, Math.round((budget().maxParticles || 6000) * density));
    this._budget = total;
    this._density = Math.min(1, density);

    this.root = new THREE.Group();
    this.root.name = 'ParticleSystem';
    this.root.frustumCulled = false;
    this.root.matrixAutoUpdate = false;

    this._atlas = buildAtlas();
    this._shared = this._makeSharedUniforms();
    this._materials = [];
    this._buckets = [];

    for (let b = 0; b < 3; b++) {
      const mat = this._makeMaterial(b);
      this._materials.push(mat);
      const bucket = new Bucket(BUCKET_NAMES[b], Math.round(total * BUCKET_SHARE[b]), mat);
      this._buckets.push(bucket);
      this.root.add(bucket.mesh);
    }
    // Smoke last: additive and cutout do not care about order, but soft alpha
    // reads better drawn after the solid chips it might sit behind.
    this._buckets[BUCKET_CHIP].mesh.renderOrder = 0;
    this._buckets[BUCKET_SOFT].mesh.renderOrder = 4;
    this._buckets[BUCKET_ADD].mesh.renderOrder = 6;

    if (this.scene) this.scene.add(this.root);
  }

  // -- setup ---------------------------------------------------------------

  _makeSharedUniforms() {
    const g = TOON_GLOBALS;
    return {
      uAtlas: { value: this._atlas },
      uTime: { value: 0 },
      uScreenPx: { value: new THREE.Vector2(1600, 900) },
      uCamNearFar: { value: new THREE.Vector2(0.1, 4000) },
      uDepthTex: { value: null },
      uInkColor: { value: COL.inkMid.clone() },
      uRect: { value: makeRectArray() },
      uAspect: { value: Array.from(SPRITE_ASPECT) },
      // Shared BY REFERENCE with toon.js: one write in updateToonUniforms()
      // relights the particles along with the rest of the world.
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
    };
  }

  _makeMaterial(bucket) {
    const mat = new THREE.ShaderMaterial({
      uniforms: this._shared,
      vertexShader: VERTEX_GLSL,
      fragmentShader: FRAGMENT_GLSL,
      defines: bucket === BUCKET_CHIP ? { PARTICLE_CUTOUT: '' } : {},
      transparent: bucket !== BUCKET_CHIP,
      depthTest: true,
      depthWrite: bucket === BUCKET_CHIP,
      side: THREE.DoubleSide,
      toneMapped: true,
    });
    mat.name = 'particles:' + BUCKET_NAMES[bucket];

    if (bucket === BUCKET_SOFT) {
      // Premultiplied alpha. Lets the backlit rim add light to the frame
      // without the puff also occluding more of what is behind it.
      mat.blending = THREE.CustomBlending;
      mat.blendSrc = THREE.OneFactor;
      mat.blendDst = THREE.OneMinusSrcAlphaFactor;
      mat.blendSrcAlpha = THREE.OneFactor;
      mat.blendDstAlpha = THREE.OneMinusSrcAlphaFactor;
    } else if (bucket === BUCKET_ADD) {
      mat.blending = THREE.CustomBlending;
      mat.blendSrc = THREE.OneFactor;
      mat.blendDst = THREE.OneFactor;
      mat.blendSrcAlpha = THREE.OneFactor;
      mat.blendDstAlpha = THREE.OneFactor;
    } else {
      mat.blending = THREE.NoBlending;
    }
    return mat;
  }

  /**
   * Give the system the scene depth buffer so smoke dissolves into geometry
   * instead of slicing it. Without one it still fades out of the near plane,
   * which is the only artefact you cannot live with.
   */
  setDepthTexture(depthTexture, camera = null) {
    const had = !!this._shared.uDepthTex.value;
    this._shared.uDepthTex.value = depthTexture || null;
    if (camera) this.camera = camera;
    if (!!depthTexture !== had) {
      for (const m of this._materials) {
        if (depthTexture) m.defines.PARTICLE_DEPTH = '';
        else delete m.defines.PARTICLE_DEPTH;
        m.needsUpdate = true;
      }
    }
  }

  setEnabled(on) {
    this._enabled = !!on;
    this.root.visible = !!on;
  }

  // -- emission -------------------------------------------------------------

  /**
   * Spawn particles. Cheap enough to call once per wheel per frame.
   *
   * opts:
   *   position   Vector3 | [x,y,z]        required
   *   velocity   Vector3 | [x,y,z]        inherited velocity, added to every particle
   *   direction  Vector3 | [x,y,z]        cone axis (defaults to the kind's own)
   *   count      number                   overrides the kind default
   *   speed      number                   overrides the kind's ejection speed
   *   spread     number  (radians)        cone half-angle
   *   scale      number                   multiplies size
   *   color      THREE.Color              overrides the start colour
   *   colorEnd   THREE.Color              overrides the end colour
   *   life       number  (seconds)        overrides the mean lifetime
   *   gravity    number | Vector3         downward accel, or a full vector
   *   drag       number
   *   spin       number  (rad/s)
   *   fadeIn     number  (0..1 of life)
   *   opacity    number
   *   radius     number                   spawn jitter radius
   *   groundY    number                   floor used by the bouncing kinds
   */
  emit(kind, opts) {
    if (!this._enabled) return;
    const K = HAS.call(KINDS, kind) ? KINDS[kind] : null;
    if (!K) return;
    const o = opts || EMPTY;

    const bucket = this._buckets[K.bucket];
    const rng = this._rng;

    let count = o.count !== undefined ? o.count : K.count;
    if (count <= 0) return;
    if (this._density < 1) {
      const scaled = count * this._density;
      count = scaled < 1 ? (rng.next() < scaled ? 1 : 0) : Math.round(scaled);
      if (count < 1) return;
    }
    count = Math.min(count | 0 || 1, 256);

    const px = vx(o.position, 0, 0);
    const py = vx(o.position, 1, 0);
    const pz = vx(o.position, 2, 0);
    const ivx = vx(o.velocity, 0, 0);
    const ivy = vx(o.velocity, 1, 0);
    const ivz = vx(o.velocity, 2, 0);

    // Cone axis: an explicit direction wins, else the inherited velocity, else
    // whatever the kind was authored around.
    if (o.direction !== undefined) {
      _dir.set(vx(o.direction, 0, 0), vx(o.direction, 1, 1), vx(o.direction, 2, 0));
    } else {
      _dir.set(K.dir[0], K.dir[1], K.dir[2]);
    }
    if (_dir.lengthSq() < 1e-8) _dir.set(0, 1, 0);
    _dir.normalize();
    // Orthonormal frame around the cone axis.
    _tan.copy(Math.abs(_dir.y) > 0.94 ? SIDE : UP).cross(_dir);
    if (_tan.lengthSq() < 1e-8) _tan.set(1, 0, 0);
    _tan.normalize();
    _bit.copy(_dir).cross(_tan).normalize();

    const spread = o.spread !== undefined ? o.spread : K.spread;
    const cosMax = Math.cos(Math.min(Math.PI, Math.max(0, spread)));
    const radius = o.radius !== undefined ? o.radius : K.radius;
    const scale = o.scale !== undefined ? o.scale : 1;
    const spinScale = o.spin !== undefined ? o.spin : 0;
    const opacity = o.opacity !== undefined ? o.opacity : K.opacity;
    const fadeIn = o.fadeIn !== undefined ? o.fadeIn : K.fadeIn;
    const groundY = o.groundY !== undefined ? o.groundY : py;

    let gx = K.grav[0], gy = K.grav[1], gz = K.grav[2];
    if (o.gravity !== undefined) {
      if (typeof o.gravity === 'number') { gx = 0; gy = -o.gravity; gz = 0; }
      else { gx = vx(o.gravity, 0, 0); gy = vx(o.gravity, 1, 0); gz = vx(o.gravity, 2, 0); }
    }

    const dragBase = o.drag !== undefined ? o.drag : -1;
    const lifeBase = o.life !== undefined ? o.life : -1;

    if (o.color !== undefined) {
      if (o.color.isColor) _col0.copy(o.color); else _col0.set(o.color);
    }
    if (o.colorEnd !== undefined) {
      if (o.colorEnd.isColor) _col1.copy(o.colorEnd); else _col1.set(o.colorEnd);
    }

    const now = this._time;
    const A = bucket.arrays;

    for (let n = 0; n < count; n++) {
      const life = lifeBase > 0
        ? lifeBase * rng.range(0.86, 1.14)
        : rng.range(K.life[0], K.life[1]);

      const slot = bucket.alloc(now, life);
      if (slot < 0) return;

      const i3 = slot * 3;
      const i4 = slot * 4;

      // --- position: jittered inside a ball of `radius`
      let ox = 0, oy = 0, oz = 0;
      if (radius > 0) {
        const r = radius * Math.cbrt(rng.next());
        const ct = rng.range(-1, 1);
        const st = Math.sqrt(Math.max(0, 1 - ct * ct));
        const ph = rng.next() * TAU;
        ox = r * st * Math.cos(ph);
        oy = r * ct;
        oz = r * st * Math.sin(ph);
      }
      A.aPos[i3] = px + ox;
      A.aPos[i3 + 1] = py + oy;
      A.aPos[i3 + 2] = pz + oz;

      // --- velocity: a cone about the axis, plus the inherited motion
      const speed = o.speed !== undefined
        ? o.speed * rng.range(0.7, 1.3)
        : rng.range(K.speed[0], K.speed[1]);
      let vxx = ivx, vyy = ivy, vzz = ivz;
      if (speed !== 0) {
        const ct = cosMax >= 1 ? 1 : 1 - rng.next() * (1 - cosMax);
        const st = Math.sqrt(Math.max(0, 1 - ct * ct));
        const ph = rng.next() * TAU;
        _tmp.copy(_dir).multiplyScalar(ct)
          .addScaledVector(_tan, st * Math.cos(ph))
          .addScaledVector(_bit, st * Math.sin(ph));
        vxx += _tmp.x * speed;
        vyy += _tmp.y * speed;
        vzz += _tmp.z * speed;
      }
      A.aVel[i3] = vxx;
      A.aVel[i3 + 1] = vyy;
      A.aVel[i3 + 2] = vzz;

      A.aAcc[i3] = gx;
      A.aAcc[i3 + 1] = gy;
      A.aAcc[i3 + 2] = gz;

      // --- colour
      let c0r, c0g, c0b, c1r, c1g, c1b;
      if (o.color !== undefined) {
        c0r = _col0.r; c0g = _col0.g; c0b = _col0.b;
        if (o.colorEnd !== undefined) { c1r = _col1.r; c1g = _col1.g; c1b = _col1.b; }
        else {
          // Derive an end colour by pushing the given hue toward the kind's own
          // tail colour, so a caller-tinted puff still cools correctly.
          c1r = c0r * 0.45 + K.col1.r * 0.55;
          c1g = c0g * 0.45 + K.col1.g * 0.55;
          c1b = c0b * 0.45 + K.col1.b * 0.55;
        }
      } else if (K.palette !== undefined) {
        const pair = K.palette[(rng.next() * K.palette.length) | 0];
        c0r = pair[0].r; c0g = pair[0].g; c0b = pair[0].b;
        c1r = pair[1].r; c1g = pair[1].g; c1b = pair[1].b;
      } else {
        // Blend between the primary and the alternate start hue so a plume is
        // never one flat colour — the single biggest "CG smoke" tell.
        const m = rng.next();
        c0r = K.col0.r + (K.colAlt.r - K.col0.r) * m;
        c0g = K.col0.g + (K.colAlt.g - K.col0.g) * m;
        c0b = K.col0.b + (K.colAlt.b - K.col0.b) * m;
        c1r = K.col1.r; c1g = K.col1.g; c1b = K.col1.b;
      }
      const bright = rng.range(0.86, 1.16);
      A.aCol0[i3] = c0r * bright;
      A.aCol0[i3 + 1] = c0g * bright;
      A.aCol0[i3 + 2] = c0b * bright;
      A.aCol1[i3] = c1r;
      A.aCol1[i3 + 1] = c1g;
      A.aCol1[i3 + 2] = c1b;

      // --- timing
      A.aTime[i4] = now;
      A.aTime[i4 + 1] = life;
      A.aTime[i4 + 2] = rng.next();
      A.aTime[i4 + 3] = dragBase >= 0 ? dragBase : rng.range(K.drag[0], K.drag[1]);

      // --- rotation & size
      A.aRot[i4] = rng.next() * TAU;
      A.aRot[i4 + 1] = spinScale !== 0
        ? spinScale * rng.range(-1, 1)
        : rng.range(K.spin[0], K.spin[1]);
      A.aRot[i4 + 2] = rng.range(K.size0[0], K.size0[1]) * scale;
      A.aRot[i4 + 3] = rng.range(K.size1[0], K.size1[1]) * scale;

      // --- behaviour packets
      A.aPar[i4] = K.sprite;
      A.aPar[i4 + 1] = K.fade;
      A.aPar[i4 + 2] = K.stretch;
      A.aPar[i4 + 3] = K.flutter;

      A.aPar2[i4] = opacity;
      A.aPar2[i4 + 1] = K.mode;
      A.aPar2[i4 + 2] = K.emissive;
      A.aPar2[i4 + 3] = fadeIn;

      A.aExt[i4] = K.turb;
      A.aExt[i4 + 1] = groundY;
      A.aExt[i4 + 2] = K.rest;
      A.aExt[i4 + 3] = K.soft;

      bucket._pushOrder(slot, now);
    }
  }

  // -- frame ---------------------------------------------------------------

  update(dt, state) {
    if (!Number.isFinite(dt)) return;
    this._time += dt;
    this._shared.uTime.value = this._time;

    const cam = (state && state.camera) || this.camera;
    if (cam && cam.isPerspectiveCamera) {
      this._shared.uCamNearFar.value.set(cam.near, cam.far);
    }
    if (this.renderer) {
      this.renderer.getDrawingBufferSize(_size);
      this._shared.uScreenPx.value.copy(_size);
    }

    for (let b = 0; b < 3; b++) {
      const bucket = this._buckets[b];
      bucket.reap(this._time);
      bucket.flush();
    }
  }

  /** Tell the system the backing framebuffer changed size (depth lookup). */
  setSize(width, height) {
    this._shared.uScreenPx.value.set(width, height);
  }

  clear() {
    for (const b of this._buckets) b.clear();
  }

  get activeCount() {
    let n = 0;
    for (let i = 0; i < this._buckets.length; i++) n += this._buckets[i].aliveCount;
    return n;
  }

  /** Per-bucket occupancy, for debug overlays. Fills and returns `out`. */
  stats(out) {
    const o = out || {};
    o.soft = this._buckets[BUCKET_SOFT].aliveCount;
    o.chip = this._buckets[BUCKET_CHIP].aliveCount;
    o.additive = this._buckets[BUCKET_ADD].aliveCount;
    o.capacity = this._budget;
    o.total = o.soft + o.chip + o.additive;
    return o;
  }

  get capacity() {
    return this._budget;
  }

  dispose() {
    for (const b of this._buckets) b.dispose();
    for (const m of this._materials) m.dispose();
    if (this._atlas) this._atlas.dispose();
    if (this.root.parent) this.root.parent.remove(this.root);
    this._buckets.length = 0;
    this._materials.length = 0;
    this._atlas = null;
  }
}

const EMPTY = Object.freeze({});

// ---------------------------------------------------------------------------
// Atlas
// ---------------------------------------------------------------------------

function makeRectArray() {
  const rects = [];
  for (let i = 0; i < NUM_SPRITES; i++) rects.push(new THREE.Vector4(0, 0, 1, 1));
  for (const cell of ATLAS_LAYOUT) {
    // CanvasTexture flips V, so the row measured from the top of the canvas
    // becomes (1 - bottom) in UV space.
    const u = cell.x / ATLAS_PX;
    const v = 1 - (cell.y + cell.h) / ATLAS_PX;
    rects[cell.i].set(u, v, cell.w / ATLAS_PX, cell.h / ATLAS_PX);
  }
  return rects;
}

/**
 * Composite the painted sprite library into one sheet. Each cell is drawn with
 * a small gutter so a mip level cannot pull a neighbour's brushwork across the
 * seam; every source sprite already fades to zero alpha at its own border, so
 * the gutter only has to survive the first few levels.
 */
function buildAtlas() {
  const cv = document.createElement('canvas');
  cv.width = ATLAS_PX;
  cv.height = ATLAS_PX;
  const g = cv.getContext('2d');
  g.clearRect(0, 0, ATLAS_PX, ATLAS_PX);

  for (const cell of ATLAS_LAYOUT) {
    const tex = Tex.get(cell.name);
    const img = tex && tex.image;
    if (!img) continue;
    const pad = Math.max(2, Math.round(Math.min(cell.w, cell.h) * 0.03));
    g.drawImage(img, cell.x + pad, cell.y + pad, cell.w - pad * 2, cell.h - pad * 2);
  }

  const tex = new THREE.CanvasTexture(cv);
  tex.name = 'particleAtlas';
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.anisotropy = 4;
  tex.premultiplyAlpha = false;
  tex.needsUpdate = true;
  return tex;
}

export default ParticleSystem;
