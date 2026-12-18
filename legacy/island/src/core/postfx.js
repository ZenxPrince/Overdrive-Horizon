/**
 * POST-PROCESSING — the pass stack that turns a Three.js render into a painting.
 *
 * Design notes worth knowing before you touch anything here:
 *
 *  - **Few, fat passes.** Every fullscreen pass at 1600x900 costs ~1.4M
 *    fragments; an EffectComposer with a dozen thin passes is how a stylised
 *    renderer quietly loses 8 ms. The chain is: scene → paint → (bloom pyramid,
 *    all at ≤1/2 res) → composite → grade → FXAA. Only four of those touch the
 *    full-resolution buffer.
 *
 *  - **No normal buffer.** View-space normals are reconstructed from depth with
 *    the closer-neighbour trick, which costs four taps we already need for the
 *    outline instead of a whole extra scene draw.
 *
 *  - **Colour management.** Everything up to the grade pass is scene-linear in
 *    half-float targets. Raw shader materials get no automatic output encode
 *    from three, so the grade pass writes the sRGB transfer function itself and
 *    everything after it is display-referred.
 *
 *  - **The five commandments live in the last two passes.** The tonemap's
 *    per-channel white points make highlights roll to cream/amber instead of
 *    clipping white; the toe lifts into indigo; the final clamp is [0.012,
 *    0.988] so no pixel in the game is ever pure black or pure white.
 */

import * as THREE from 'three';
import { COL, TIME_OF_DAY, DEFAULT_TIME_OF_DAY } from '../art/palette.js';
import { makeRng, fbm2, hash2, clamp, clamp01, smoothstep as sstep } from './rng.js';
import { Settings } from './settings.js';

// --- module-scope scratch: nothing in the render path allocates ------------
const _v3 = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _col = new THREE.Color();
const _col2 = new THREE.Color();
const _WHITE = new THREE.Color(1, 1, 1);

/**
 * three assigns `render` as an own property inside the WebGLRenderer
 * constructor, not on the prototype, so there is no class-level function to
 * call through. Instead we snapshot the renderer's own bound `render` the first
 * time we see it and stash it on the instance: a dev harness that later wraps
 * `renderer.render` to route frames through PostFX therefore cannot turn our
 * internal scene draw into infinite recursion.
 */
function nativeRenderOf(renderer) {
  if (!renderer.__postfxNativeRender) {
    renderer.__postfxNativeRender = renderer.render.bind(renderer);
  }
  return renderer.__postfxNativeRender;
}

/** Seconds an `impact` one-shot takes to decay to nothing. */
const IMPACT_DECAY = 0.25;

/**
 * Turn a colour into a **split-tone multiplier**: same hue, unit luminance, then
 * pulled `softness` of the way back to neutral.
 *
 * The grade multiplies shadows by one of these and highlights by another, which
 * rotates the hue of each end of the range without moving its level — that is
 * the whole cool-shadow / warm-light commandment in two instructions.
 *
 * Unit luminance is not cosmetic. An earlier version reached for a
 * "2*c - white" style contrast vector, which for a warm colour makes the blue
 * channel negative; `mix(vec3(1.0), tone, 0.5)` then drove a saturated highlight
 * to exactly zero in one channel and the sun photographed *cyan*. Dividing by
 * luminance and lerping toward white keeps every component provably positive.
 */
function toneVector(color, softness, out) {
  _col.copy(color);
  const l = Math.max(1e-4, 0.2126 * _col.r + 0.7152 * _col.g + 0.0722 * _col.b);
  out.setRGB(_col.r / l, _col.g / l, _col.b / l).lerp(_WHITE, softness);
  return out;
}

// ---------------------------------------------------------------------------
// Tier table. Each entry is a complete description of the chain; `setTier`
// only ever writes defines and uniform scalars from here.
// ---------------------------------------------------------------------------

const TIERS = {
  low: {
    outline: 0, ao: 0, bloomLevels: 0, godrays: 0, godTaps: 0,
    speed: 0, blurTaps: 0, watercolour: 0.0, chromaQuant: 0.0, fxaa: 1,
  },
  medium: {
    outline: 1, ao: 0, bloomLevels: 3, godrays: 0, godTaps: 0,
    speed: 0, blurTaps: 0, watercolour: 0.35, chromaQuant: 0.35, fxaa: 1,
  },
  high: {
    outline: 1, ao: 0, bloomLevels: 5, godrays: 1, godTaps: 24,
    speed: 1, blurTaps: 9, watercolour: 1.0, chromaQuant: 1.0, fxaa: 1,
  },
  ultra: {
    outline: 1, ao: 12, bloomLevels: 5, godrays: 1, godTaps: 32,
    speed: 1, blurTaps: 13, watercolour: 1.0, chromaQuant: 1.0, fxaa: 1,
  },
};

// ---------------------------------------------------------------------------
// Shared GLSL
// ---------------------------------------------------------------------------

const VERT = /* glsl */ `
precision highp float;
attribute vec3 position;
varying vec2 vUv;
void main() {
  // Fullscreen triangle: the geometry is (-1,-1) (3,-1) (-1,3) so uv falls out
  // of the clip position and no attribute upload is needed beyond it.
  vUv = position.xy * 0.5 + 0.5;
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

const PRELUDE = /* glsl */ `
precision highp float;
precision highp sampler2D;
varying vec2 vUv;

float luma(vec3 c) { return dot(c, vec3(0.2126, 0.7152, 0.0722)); }
float sat(float x) { return clamp(x, 0.0, 1.0); }
vec3  sat3(vec3 x) { return clamp(x, 0.0, 1.0); }

/**
 * Scrub a scene-linear sample before any curve touches it.
 *
 * One material anywhere in the game emitting an Inf (a pow() blowing up, an
 * emissive scaled past the half-float ceiling of 65504) poisons the whole
 * frame: Inf/Inf inside the tone curve is NaN, min/max propagate it or zero it
 * depending on the driver, and the result is a channel that vanishes while its
 * neighbours saturate — a cyan hole where the sun should be. A self-inequality
 * test is true only for NaN, and clamp() is well defined for Inf, so three
 * selects and a clamp make every downstream pass total.
 */
vec3 hdrSafe(vec3 c) {
  // NaN must be *selected away*, not multiplied away: NaN * 0.0 is still NaN,
  // which is how the first version of this guard silently did nothing at all.
  // A ternary compiles to a select, so no arithmetic ever touches the poison.
  c = vec3(c.x == c.x ? c.x : 0.0,
           c.y == c.y ? c.y : 0.0,
           c.z == c.z ? c.z : 0.0);
  return clamp(c, vec3(0.0), vec3(96.0));
}

float hash11(float p) {
  p = fract(p * 0.1031);
  p *= p + 33.33;
  p *= p + p;
  return fract(p);
}
float hash12(vec2 p) {
  vec3 p3 = fract(vec3(p.xyx) * 0.1031);
  p3 += dot(p3, p3.yzx + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}
`;

/** Depth helpers — shared by the paint and composite passes. */
const DEPTH_GLSL = /* glsl */ `
uniform sampler2D tDepth;
uniform float uNear;
uniform float uFar;
uniform float uTanHalf;
uniform float uAspect;

float rawDepth(vec2 uv) { return texture2D(tDepth, uv).x; }

/** Window depth -> view-space z (negative, metres). */
float viewZ(float d) { return (uNear * uFar) / ((uFar - uNear) * d - uFar); }

/** Reconstruct the view-space position of a pixel from its view z. */
vec3 viewPos(vec2 uv, float vz) {
  vec2 ndc = uv * 2.0 - 1.0;
  return vec3(ndc.x * uTanHalf * uAspect * (-vz), ndc.y * uTanHalf * (-vz), vz);
}
`;

// ---------------------------------------------------------------------------
// PASS 1 — painted outline (+ optional contact darkening on ultra)
// ---------------------------------------------------------------------------

const PAINT_FRAG = PRELUDE + DEPTH_GLSL + /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tInk;
uniform vec2 uTexel;
uniform vec2 uResolution;
uniform float uTime;
uniform float uStrength;
uniform vec3 uInk;
uniform float uAoStrength;
uniform vec3 uAoTint;

void main() {
  vec3 col = hdrSafe(texture2D(tDiffuse, vUv).rgb);
  float dC = rawDepth(vUv);

  // The sky owns no outline. A silhouette still gets one, drawn on the
  // geometry side of the edge, which is exactly how an inker would do it.
  if (dC >= 0.999995) {
    gl_FragColor = vec4(col, 1.0);
    return;
  }

  float vzC = viewZ(dC);
  float dist = -vzC;

  // Constant-ish screen width with a 1/depth term, so a distant roofline gets a
  // hairline and the car in front of you gets a confident stroke. Normalised
  // against a 900px-tall reference so the look survives resolution scaling.
  float baseR = clamp(1.45 + 34.0 / dist, 1.0, 3.1) * (uResolution.y / 900.0);

  // -- first evaluation: find the edge direction -----------------------------
  vec2 px = uTexel * baseR;
  float dL0 = rawDepth(vUv - vec2(px.x, 0.0));
  float dR0 = rawDepth(vUv + vec2(px.x, 0.0));
  float dD0 = rawDepth(vUv - vec2(0.0, px.y));
  float dU0 = rawDepth(vUv + vec2(0.0, px.y));
  vec2 grad = vec2(viewZ(dR0) - viewZ(dL0), viewZ(dU0) - viewZ(dD0));
  float gm = length(grad);
  vec2 edgeDir = gm > 1e-6 ? vec2(-grad.y, grad.x) / gm : vec2(1.0, 0.0);

  // -- brush wobble ----------------------------------------------------------
  // Two octaves of low-frequency noise, offset ALONG the edge, so the stroke
  // swells and thins the way a loaded brush does. Without this the line is an
  // aliased Sobel and reads as a filter, not as ink.
  vec2 wuv = vUv * vec2(uAspect, 1.0) * 3.1 + edgeDir * 0.13
           + vec2(uTime * 0.011, uTime * -0.008);
  float wob = texture2D(tInk, wuv).b * 2.0 - 1.0;
  float wob2 = texture2D(tInk, wuv * 2.9 + 0.37).a * 2.0 - 1.0;
  float rad = max(0.6, baseR * (1.0 + 0.45 * wob + 0.18 * wob2));
  px = uTexel * rad;

  // -- second evaluation at the wobbled radius -------------------------------
  float dL = rawDepth(vUv - vec2(px.x, 0.0));
  float dR = rawDepth(vUv + vec2(px.x, 0.0));
  float dD = rawDepth(vUv - vec2(0.0, px.y));
  float dU = rawDepth(vUv + vec2(0.0, px.y));
  float zL = viewZ(dL), zR = viewZ(dR), zD = viewZ(dD), zU = viewZ(dU);

  // Second derivative of view depth: a plane, however steep, gives zero. Scaled
  // by distance so the test is a *relative* discontinuity.
  float curve = abs(zL + zR - 2.0 * vzC) + abs(zD + zU - 2.0 * vzC);
  float depthEdge = curve / (dist * 0.055 + 0.30);

  vec3 pC = viewPos(vUv, vzC);
  vec3 pL = viewPos(vUv - vec2(px.x, 0.0), zL);
  vec3 pR = viewPos(vUv + vec2(px.x, 0.0), zR);
  vec3 pD = viewPos(vUv - vec2(0.0, px.y), zD);
  vec3 pU = viewPos(vUv + vec2(0.0, px.y), zU);
  vec3 nA = normalize(cross(pR - pC, pU - pC));
  vec3 nB = normalize(cross(pC - pL, pC - pD));
  // The two half-normals only disagree across a crease; on a smooth sphere the
  // disagreement is second order and stays below the smoothstep floor.
  float normalEdge = smoothstep(0.06, 0.55, 1.0 - sat(dot(nA, nB)));

  float edge = sat(depthEdge + normalEdge * 0.95);
  // Narrow but soft: the transition band is what separates ink from jaggies.
  edge = smoothstep(0.10, 0.40, edge);
  // Aerial perspective — the far town must stay a wash of colour, not a mesh.
  // These are metres: a whole cityscape lives between 100 m and 500 m, so
  // fading out at 100 m (my first guess) simply deleted the effect.
  edge *= 1.0 - smoothstep(300.0, 900.0, dist);
  edge *= uStrength;

  float l = luma(col);
  // A cool, dark *tint of the pixel underneath*, brighter where the surface is
  // brighter. Never a constant, never black.
  vec3 ink = mix(uInk, col, 0.24) * (0.32 + 0.44 * sat(l * 1.5));
  col = mix(col, ink, edge);

#if AO_SAMPLES > 0
  // Contact darkening. Not a real SSAO — a cheap depth-only occlusion estimate
  // whose only job is to seat objects on the ground and deepen the crevices
  // between buildings, tinted cool because shadows in this world are indigo.
  float aoRad = clamp(70.0 / dist, 3.0, 26.0) * (uResolution.y / 900.0);
  float jitter = hash12(vUv * uResolution) * 6.28318;
  float ao = 0.0;
  for (int i = 0; i < AO_SAMPLES; i++) {
    float fi = float(i);
    float ang = fi * 2.39996 + jitter;                     // golden-angle spiral
    float rr = sqrt((fi + 0.5) / float(AO_SAMPLES)) * aoRad;
    vec2 o = vec2(cos(ang), sin(ang)) * rr * uTexel;
    float dz = viewZ(rawDepth(vUv + o)) - vzC;             // >0 : neighbour nearer
    float range = 0.45 + dist * 0.014;
    ao += sat(dz / range) * (1.0 - sat(abs(dz) / (4.0 + dist * 0.06)));
  }
  ao = sat(ao / float(AO_SAMPLES) * 1.35);
  col *= mix(vec3(1.0), uAoTint, ao * uAoStrength);
#endif

  gl_FragColor = vec4(col, 1.0);
}
`;

// ---------------------------------------------------------------------------
// PASS 2 — bright prefilter + god-ray source, at half resolution
// ---------------------------------------------------------------------------

const PREFILTER_FRAG = PRELUDE + /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tDepth;
uniform vec2 uTexel;          // texel size of the SOURCE
uniform float uThreshold;
uniform float uKnee;
uniform vec3 uTint;

void main() {
  // Four-tap box: a free 2x downsample that kills the single-pixel fireflies
  // which otherwise strobe through the whole bloom pyramid.
  vec3 c = texture2D(tDiffuse, vUv + uTexel * vec2(-0.5, -0.5)).rgb;
  c += texture2D(tDiffuse, vUv + uTexel * vec2(0.5, -0.5)).rgb;
  c += texture2D(tDiffuse, vUv + uTexel * vec2(-0.5, 0.5)).rgb;
  c += texture2D(tDiffuse, vUv + uTexel * vec2(0.5, 0.5)).rgb;
  c = hdrSafe(c * 0.25);

  float l = max(max(c.r, c.g), c.b);
  // Quadratic soft knee. A hard threshold leaves a visible contour crawling
  // across gradients as the camera moves.
  float k = max(uKnee, 1e-4);
  float soft = clamp(l - uThreshold + k, 0.0, 2.0 * k);
  soft = soft * soft / (4.0 * k);
  float w = max(soft, l - uThreshold) / max(l, 1e-4);

  // The sky mask rides in alpha: god rays are the sun's light *not* blocked by
  // geometry, so an occluder must contribute exactly nothing.
  float sky = step(0.999995, texture2D(tDepth, vUv).x);
  gl_FragColor = vec4(c * w * uTint, sky);
}
`;

const DOWN_FRAG = PRELUDE + /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uTexel;
void main() {
  vec2 t = uTexel;
  vec4 a = texture2D(tSrc, vUv + t * vec2(-2.0,  2.0));
  vec4 b = texture2D(tSrc, vUv + t * vec2( 0.0,  2.0));
  vec4 c = texture2D(tSrc, vUv + t * vec2( 2.0,  2.0));
  vec4 d = texture2D(tSrc, vUv + t * vec2(-2.0,  0.0));
  vec4 e = texture2D(tSrc, vUv);
  vec4 f = texture2D(tSrc, vUv + t * vec2( 2.0,  0.0));
  vec4 g = texture2D(tSrc, vUv + t * vec2(-2.0, -2.0));
  vec4 h = texture2D(tSrc, vUv + t * vec2( 0.0, -2.0));
  vec4 i = texture2D(tSrc, vUv + t * vec2( 2.0, -2.0));
  vec4 j = texture2D(tSrc, vUv + t * vec2(-1.0,  1.0));
  vec4 k = texture2D(tSrc, vUv + t * vec2( 1.0,  1.0));
  vec4 l = texture2D(tSrc, vUv + t * vec2(-1.0, -1.0));
  vec4 m = texture2D(tSrc, vUv + t * vec2( 1.0, -1.0));
  // Jimenez's 13-tap kernel: partitioned so the four inner quads carry half the
  // weight, which is what keeps a 5-level pyramid from shimmering.
  gl_FragColor = e * 0.125 + (a + c + g + i) * 0.03125
               + (b + d + f + h) * 0.0625 + (j + k + l + m) * 0.125;
}
`;

const UP_FRAG = PRELUDE + /* glsl */ `
uniform sampler2D tLow;
uniform sampler2D tHigh;
uniform vec2 uTexel;
uniform float uRadius;
uniform float uBlend;
void main() {
  vec2 o = uTexel * uRadius;
  vec4 s = texture2D(tLow, vUv + vec2(-o.x, -o.y));
  s += texture2D(tLow, vUv + vec2(0.0, -o.y)) * 2.0;
  s += texture2D(tLow, vUv + vec2(o.x, -o.y));
  s += texture2D(tLow, vUv + vec2(-o.x, 0.0)) * 2.0;
  s += texture2D(tLow, vUv) * 4.0;
  s += texture2D(tLow, vUv + vec2(o.x, 0.0)) * 2.0;
  s += texture2D(tLow, vUv + vec2(-o.x, o.y));
  s += texture2D(tLow, vUv + vec2(0.0, o.y)) * 2.0;
  s += texture2D(tLow, vUv + vec2(o.x, o.y));
  s *= 0.0625;
  // Convex blend rather than a sum: total energy is preserved, so raising the
  // level count widens the bloom without also brightening it.
  gl_FragColor = mix(texture2D(tHigh, vUv), s, uBlend);
}
`;

// ---------------------------------------------------------------------------
// PASS 3 — god rays: radial gather of the sky-masked bright buffer
// ---------------------------------------------------------------------------

const GODRAY_FRAG = PRELUDE + /* glsl */ `
uniform sampler2D tSrc;
uniform vec2 uSun;
uniform vec2 uResolution;
uniform float uAspect;
uniform float uDensity;
uniform float uDecay;
uniform float uWeight;
uniform float uFalloff;
uniform float uSrcFalloff;
uniform float uTime;

void main() {
  vec2 delta = (vUv - uSun) * (uDensity / float(GOD_TAPS));
  // Dithered start kills the concentric banding that a fixed step ladder makes
  // in a low-frequency sky.
  float jitter = hash12(vUv * uResolution + uTime * 11.0);
  vec2 uv = vUv - delta * jitter;
  vec3 acc = vec3(0.0);
  float illum = 1.0;
  for (int i = 0; i < GOD_TAPS; i++) {
    uv -= delta;
    vec4 s = texture2D(tSrc, clamp(uv, vec2(0.0), vec2(1.0)));
    // Source-side proximity weight — the single most important line in the
    // pass. Without it every tap of bright sky counts equally, so the gather
    // returns roughly "how bright is the sky along this ray", which for a
    // sunset is *the same large number everywhere* and lands on the frame as a
    // flat warm veil. Weighting each tap by its own distance from the disc
    // means only air genuinely close to the sun can emit, and what reaches the
    // far corners of the frame is a shaft rather than a wash.
    float wsun = exp(-length((uv - uSun) * vec2(uAspect, 1.0)) * uSrcFalloff);
    acc += s.rgb * s.a * illum * wsun;
    illum *= uDecay;
  }

  // Receiver-side falloff on top of that: airlight scattered toward the eye
  // thins out with angle from the source.
  float dSun = length((vUv - uSun) * vec2(uAspect, 1.0));
  float att = exp(-dSun * uFalloff);

  gl_FragColor = vec4(acc * (uWeight * att / float(GOD_TAPS)), 1.0);
}
`;

// ---------------------------------------------------------------------------
// PASS 4 — composite: speed blur, chromatic aberration, bloom, rays, streaks
// ---------------------------------------------------------------------------

const COMPOSITE_FRAG = PRELUDE + /* glsl */ `
uniform sampler2D tPaint;
uniform sampler2D tBloom;
uniform sampler2D tGod;
uniform sampler2D tDepth;
uniform sampler2D tInk;
uniform vec2 uResolution;
uniform float uAspect;
uniform float uTime;
uniform float uSpeed;
uniform float uBoost;
uniform float uImpact;
uniform float uBloomStrength;
uniform float uGodStrength;
uniform float uChroma;
uniform float uMotion;
uniform vec2 uSun;
uniform float uSunVis;
uniform float uSpeedLineThresh;
uniform vec3 uGodColor;
uniform vec3 uStreakColor;
uniform vec3 uBoostColor;

void main() {
  vec2 cen = vec2(0.5);
  vec2 d = vUv - cen;
  vec2 da = vec2(d.x * uAspect, d.y);
  // Normalised so r is exactly 0 at the centre and 1 in the corners, whatever
  // the aspect ratio. Getting this wrong silently saturates every radial term
  // in the frame, which is exactly what it did the first time.
  float r = length(da) / (0.5 * sqrt(uAspect * uAspect + 1.0));

  vec3 col;

#if SPEED > 0
  // Radial motion blur. Strength ramps from nothing at the centre of the frame
  // so the thing you are actually looking at stays readable — that is the whole
  // difference between Burnout's boost and a cheap full-screen smear.
  float ramp = smoothstep(0.08, 1.0, r);
  float amount = (uSpeed * 1.05 + uImpact * 0.35) * ramp * uMotion;
  float ca = uChroma * (uSpeed * 0.55 + uImpact * 2.6 + 0.07) * r * r * 0.013;
  vec2 caO = d * ca;
  float j = hash12(vUv * uResolution + fract(uTime) * 311.0);
  vec3 acc = vec3(0.0);
  float wsum = 0.0;
  for (int i = 0; i < BLUR_TAPS; i++) {
    float t = (float(i) + j) / float(BLUR_TAPS);
    float w = 1.0 - t * 0.70;
    vec2 base = vUv - d * (t * amount * 0.075);
    acc.r += texture2D(tPaint, base + caO).r * w;
    acc.g += texture2D(tPaint, base).g * w;
    acc.b += texture2D(tPaint, base - caO).b * w;
    wsum += w;
  }
  col = acc / wsum;
#else
  col = texture2D(tPaint, vUv).rgb;
#endif

  // Bloom. Boost lifts it, impact flares it.
  col += texture2D(tBloom, vUv).rgb *
         (uBloomStrength * (1.0 + uBoost * 0.6 + uImpact * 0.45));

#if GODRAYS > 0
  // Occlusion of the disc itself, soft-radius: five depth taps around the sun's
  // screen position. A tree in front of the sun should snuff the shafts, and it
  // should do so over a few frames of driving, not in one.
  float vis = step(0.999995, texture2D(tDepth, uSun).x);
  vis += step(0.999995, texture2D(tDepth, uSun + vec2(0.016, 0.0)).x);
  vis += step(0.999995, texture2D(tDepth, uSun - vec2(0.016, 0.0)).x);
  vis += step(0.999995, texture2D(tDepth, uSun + vec2(0.0, 0.026)).x);
  vis += step(0.999995, texture2D(tDepth, uSun - vec2(0.0, 0.026)).x);
  vis *= 0.2;
  // Airlight grows with the depth of the receiving pixel: a shaft crossing the
  // far skyline is a hundred metres of lit dust, the same shaft in front of the
  // bonnet is two. Ramping on window depth rather than a binary sky test also
  // stops the rays from cutting a hard edge along every silhouette.
  float recv = mix(0.42, 1.0, smoothstep(0.9985, 0.999995, texture2D(tDepth, vUv).x));
  vec3 rays = texture2D(tGod, vUv).rgb;
  col += rays * uGodColor *
         (uGodStrength * uSunVis * recv * mix(0.18, 1.0, vis) * (1.0 + uBoost * 0.35));
#endif

#if SPEED > 0
  // Screen-edge speed lines. Procedural angular strokes that stream outward,
  // with soft brush ends at both tips and a wobbling spine, so they read as
  // painted marks rather than as a radial zoom blur.
  float gate = smoothstep(uSpeedLineThresh, uSpeedLineThresh + 0.20, uSpeed);
  if (gate > 0.002) {
    float au = atan(da.y, da.x) * 0.15915494 + 0.5;   // 0..1 around the frame
    float streak = 0.0;
    for (int k = 0; k < 3; k++) {
      float fk = float(k);
      // Fewer, fatter strokes than the first attempt: 47 lanes at 1600px gave
      // 8-pixel hairlines that photographed as scratches on a film print.
      float N = 26.0 + 19.0 * fk;                      // integer => seamless wrap
      float a = au * N + fk * 7.31;
      float cell = floor(a);
      float f = fract(a);
      float h1 = hash11(cell * 1.031 + fk * 19.7);
      float h2 = hash11(cell * 2.117 + fk * 5.11 + 3.7);
      float alive = step(0.46, h1);                    // sparse: the gaps matter
      float len = 0.18 + 0.34 * h2;
      float head = mix(0.54, 1.34, fract(uTime * (0.6 + 1.8 * h2) + h1));
      float tail = head - len;
      // Soft brush ends: a long tapered entry and a shorter, blunter tip, the
      // way a stroke lifts off the paper.
      float radial = smoothstep(tail, tail + len * 0.58, r) *
                     (1.0 - smoothstep(head - len * 0.30, head, r));
      // A shallow wobble along the spine, at a *low* spatial frequency. The
      // first version sampled the ink field at 3.4 cycles per turn and the
      // strokes came out as zig-zag lightning; the wobble has to be slower than
      // the stroke is long or it reads as a scribble instead of a brush.
      float wob = (texture2D(tInk, vec2(au * 1.15 + fk * 0.17,
                                        r * 0.35 - uTime * 0.03)).r - 0.5) * 0.10;
      // Width follows the length taper, so both ends come to a point. A stroke
      // of constant width with faded ends reads as a tube, not as a mark.
      float halfWidth = (0.15 + 0.19 * h2) * (0.30 + 0.70 * radial);
      float across = 1.0 - sat(abs(f - 0.5 + wob) / max(halfWidth, 1e-3));
      across = across * across * (3.0 - 2.0 * across);
      streak += radial * across * (0.45 + 0.55 * h1) * alive;
    }
    // Squared: the soft shoulder of the profile stays soft while the spine
    // keeps its punch, which is what a loaded brush leaves behind.
    streak = sat(streak);
    streak = streak * streak * smoothstep(0.46, 1.04, r) * gate;
    vec3 slc = mix(uStreakColor, uBoostColor, uBoost * 0.75);
    col += streak * slc * 1.55;
    // A touch of desaturation under the strokes so they sit in the image
    // instead of floating on top of it like sparks.
    col = mix(col, mix(col, vec3(luma(col)), 0.4), streak * 0.16);
  }
#endif

  gl_FragColor = vec4(col, 1.0);
}
`;

// ---------------------------------------------------------------------------
// PASS 5 — watercolour + filmic grade + vignette (writes sRGB, 8-bit)
// ---------------------------------------------------------------------------

const GRADE_FRAG = PRELUDE + /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tInk;
uniform vec2 uTexel;
uniform float uAspect;
uniform float uTime;
uniform float uExposure;
uniform float uVignette;
uniform float uEdgeDark;
uniform float uBleed;
uniform float uWatercolour;
uniform float uImpact;
uniform float uBoost;
uniform float uSaturation;
uniform vec3 uWhite;
uniform vec3 uCream;
uniform vec3 uViolet;
uniform vec3 uShadowTone;
uniform vec3 uLightTone;
uniform vec3 uPigment;
uniform vec3 uVignetteTint;
uniform vec3 uBoostWarm;
uniform vec3 uImpactFlash;

vec3 lin2srgb(vec3 c) {
  c = max(c, vec3(0.0));
  return mix(c * 12.92,
             1.055 * pow(c, vec3(1.0 / 2.4)) - 0.055,
             step(vec3(0.0031308), c));
}

/**
 * The house curve.
 *
 * ACES is designed to be neutral; we want the opposite. Five deliberate lies:
 *  1. The body of the curve is an *extended* Reinhard, x(1 + x/W^2)/(1 + x),
 *     which is very nearly linear through the midtones. A plain x/(x+W)
 *     shoulder — the first thing I tried — flattens 0.18 grey down to 0.15 and
 *     the whole painting goes to mud.
 *  2. W is the exact white point per channel and they are ordered
 *     R < G < B, so red saturates first and the shoulder drifts gold.
 *  3. A hard S on top of that near-linear body. This is doing the work ACES's
 *     contrast normally does: at 0.20 mix the frame photographed like a faded
 *     print, because a curve that is honest through the midtones has no bite.
 *  4. Split tone: unlit values are multiplied by a cool indigo, lit values by a
 *     warm cream. Multiplying rather than mixing shifts the hue without lifting
 *     the level, which is the difference between "painted" and "hazy". The
 *     additive violet on top of that is the black floor — nothing reaches zero.
 *  5. Above the white point colour is dragged toward cream, so a blown
 *     highlight reads as sunlit paper rather than as a hole. It has to start
 *     well above the sky's own value or the whole sky goes to milk.
 */
vec3 tonemap(vec3 x) {
  x = hdrSafe(x) * uExposure;
  float l = luma(x);
  x = mix(x, uCream * l, smoothstep(2.6, 9.0, l) * 0.50);
  vec3 W2 = uWhite * uWhite;
  // Extended Reinhard is only unit-bounded AT the white point; past it the
  // curve keeps climbing, so it has to be clamped before the S-curve below.
  // y*y*(3-2y) evaluated at y=4 is -80, and a channel that swings hugely
  // negative while its neighbours do not turns the sun cyan. Ask me how I know.
  vec3 y = clamp((x * (1.0 + x / W2)) / (1.0 + x), 0.0, 1.0);
  y = mix(y, y * y * (3.0 - 2.0 * y), 0.40);

  float ly = luma(y);
  float shadow = 1.0 - smoothstep(0.0, 0.42, ly);
  float light = smoothstep(0.50, 1.0, ly);
  y *= mix(vec3(1.0), uShadowTone, shadow * 0.60);
  y *= mix(vec3(1.0), uLightTone, light * 0.50);
  y += uViolet * shadow;
  return clamp(y, 0.0, 0.985);
}

void main() {
  vec2 uv = vUv;
  vec2 c0 = vUv - 0.5;
  float r = length(vec2(c0.x * uAspect, c0.y)) / (0.5 * sqrt(uAspect * uAspect + 1.0));

  // Impact: a brief barrel punch. A couple of percent at the corners is enough
  // to feel like the lens got hit, and small enough that nothing tears.
  uv = 0.5 + c0 * (1.0 + uImpact * 0.032 * r * r);

  // Colour bleed: two octaves of a smooth noise field displace the read by a
  // pixel or two, so no edge in the finished frame is mathematically straight.
  vec2 flowUv = uv * vec2(uAspect, 1.0);
  vec2 flow = texture2D(tInk, flowUv * 2.1 + vec2(uTime * 0.006, uTime * 0.004)).rg - 0.5;
  vec2 flow2 = texture2D(tInk, flowUv * 6.7 - vec2(uTime * 0.003, 0.0)).rg - 0.5;
  uv += (flow * 1.3 + flow2 * 0.5) * uTexel * uBleed * uWatercolour;

  vec3 col = texture2D(tDiffuse, uv).rgb;

  // Pigment pooling: wet colour collects and darkens where a wash meets its
  // boundary. Accumulating a fraction of the luminance gradient into a cool
  // multiplier reproduces that rim almost exactly.
  vec2 e = uTexel * (1.3 + 1.1 * uWatercolour);
  float lL = luma(texture2D(tDiffuse, uv - vec2(e.x, 0.0)).rgb);
  float lR = luma(texture2D(tDiffuse, uv + vec2(e.x, 0.0)).rgb);
  float lD = luma(texture2D(tDiffuse, uv - vec2(0.0, e.y)).rgb);
  float lU = luma(texture2D(tDiffuse, uv + vec2(0.0, e.y)).rgb);
  // Capped: full pigment strength on a hard edge turns every silhouette into a
  // black outline, which is the one thing the art direction forbids.
  float pool = min(0.62, sat(length(vec2(lR - lL, lU - lD)) * uEdgeDark) * uWatercolour);
  col = mix(col, col * uPigment, pool);

  // Gameplay modulation, applied in scene-linear so the tonemap can still roll
  // the extra energy off gracefully instead of clipping it. The impact flash is
  // weighted toward the frame edge so the punch reads as a shock travelling
  // inward rather than as a full-screen white-out.
  col *= 1.0 + uImpact * 0.10;
  col += uImpactFlash * uImpact * uImpact * 0.085 * (0.20 + 1.2 * r);
  col = mix(col, col * uBoostWarm, uBoost * 0.65);

  vec3 outc = tonemap(col);

  // Gouache is more saturated than life. The tonemap desaturates on the way
  // up; this puts the pigment back without touching the highlight roll-off.
  float lg = luma(outc);
  outc = clamp(mix(vec3(lg), outc, uSaturation), 0.0, 0.985);

  // Vignette. Corners lose light AND go cool — a neutral darkening looks like a
  // Photoshop filter, a hue shift looks like a lens.
  // Impact tightens it hard: a lens that just took a hit loses its corners for
  // a couple of frames, and the crush is what sells the punch far better than
  // a brightness spike, which only ever reads as a milky wash.
  float vg = sat(1.0 - uVignette * (1.0 + uBoost * 0.55 + uImpact * 1.90)
                       * pow(sat(r), 2.1));
  outc = mix(outc * uVignetteTint, outc, vg);
  outc *= mix(1.0, vg, 0.55);

  gl_FragColor = vec4(lin2srgb(outc), 1.0);
}
`;

// ---------------------------------------------------------------------------
// PASS 6 — FXAA + paper grain + canvas weave + chroma quantisation
// ---------------------------------------------------------------------------

const FINAL_FRAG = PRELUDE + /* glsl */ `
uniform sampler2D tDiffuse;
uniform sampler2D tPaper;
uniform vec2 uTexel;
uniform vec2 uResolution;
uniform float uTime;
uniform float uGrain;
uniform float uWeave;
uniform float uQuant;
uniform float uChromaSteps;
uniform float uFxaa;

/** FXAA 3.11 console variant — cheap, and it runs on display-referred pixels. */
vec3 fxaa(vec2 uv, vec2 rcp) {
  vec3 rgbM = texture2D(tDiffuse, uv).rgb;
  float lM = luma(rgbM);
  float lNW = luma(texture2D(tDiffuse, uv + vec2(-1.0, -1.0) * rcp).rgb);
  float lNE = luma(texture2D(tDiffuse, uv + vec2( 1.0, -1.0) * rcp).rgb);
  float lSW = luma(texture2D(tDiffuse, uv + vec2(-1.0,  1.0) * rcp).rgb);
  float lSE = luma(texture2D(tDiffuse, uv + vec2( 1.0,  1.0) * rcp).rgb);

  float lMin = min(lM, min(min(lNW, lNE), min(lSW, lSE)));
  float lMax = max(lM, max(max(lNW, lNE), max(lSW, lSE)));
  if (lMax - lMin < max(0.045, lMax * 0.125)) return rgbM;

  vec2 dir = vec2(-((lNW + lNE) - (lSW + lSE)), ((lNW + lSW) - (lNE + lSE)));
  float reduce = max((lNW + lNE + lSW + lSE) * 0.03125, 1.0 / 128.0);
  float rcpMin = 1.0 / (min(abs(dir.x), abs(dir.y)) + reduce);
  dir = clamp(dir * rcpMin, vec2(-8.0), vec2(8.0)) * rcp;

  vec3 rgbA = 0.5 * (texture2D(tDiffuse, uv + dir * (1.0 / 3.0 - 0.5)).rgb +
                     texture2D(tDiffuse, uv + dir * (2.0 / 3.0 - 0.5)).rgb);
  vec3 rgbB = rgbA * 0.5 + 0.25 * (texture2D(tDiffuse, uv - dir * 0.5).rgb +
                                   texture2D(tDiffuse, uv + dir * 0.5).rgb);
  float lB = luma(rgbB);
  return (lB < lMin || lB > lMax) ? rgbA : rgbB;
}

void main() {
  vec3 col = uFxaa > 0.5 ? fxaa(vUv, uTexel) : texture2D(tDiffuse, vUv).rgb;

  // Paper. Anchored to screen space at 1:1 so the fibres stay crisp, plus a
  // very slow drift — enough that the grain is alive, far too slow to crawl
  // when the car is doing 300 km/h.
  vec2 puv = vUv * uResolution / 512.0 + vec2(uTime * 0.0035, uTime * 0.0022);
  vec4 paper = texture2D(tPaper, puv);
  float grain = paper.r * 2.0 - 1.0;
  float weave = texture2D(tPaper, vUv * uResolution / 1024.0 + 0.317).g * 2.0 - 1.0;
  float blotch = texture2D(tPaper, vUv * 0.55 + vec2(uTime * 0.0008, 0.0)).b * 2.0 - 1.0;
  // Tooth is tone-weighted. Pigment pools in the washes and the paper shows
  // through the darks; a lit surface is where the paint is thickest and the
  // fibre disappears. Uniform grain over the whole frame reads as sensor noise,
  // which is the exact opposite of the intended effect.
  float tooth = 0.30 + 1.00 * (1.0 - smoothstep(0.22, 0.90, luma(col)));
  col *= 1.0 + (grain * uGrain + weave * uWeave + blotch * uGrain * 0.55) * tooth;

  // Chroma quantisation in YCoCg: luma stays perfectly smooth, chroma steps to
  // a limited number of levels. That is what gives gouache its flat washes
  // without posterising the light.
  if (uQuant > 0.001) {
    float Y = dot(col, vec3(0.25, 0.5, 0.25));
    float Co = 0.5 * (col.r - col.b);
    float Cg = -0.25 * col.r + 0.5 * col.g - 0.25 * col.b;
    float dth = (paper.a - 0.5) * 0.7;
    float q = uChromaSteps;
    float Co2 = floor(Co * q + 0.5 + dth) / q;
    float Cg2 = floor(Cg * q + 0.5 + dth) / q;
    float t = Y - Cg2;
    vec3 quant = vec3(t + Co2, Y + Cg2, t - Co2);
    col = mix(col, quant, uQuant);
  }

  // Commandment one, enforced at the very last instruction in the frame.
  gl_FragColor = vec4(clamp(col, vec3(0.012), vec3(0.988)), 1.0);
}
`;

// ---------------------------------------------------------------------------
// Procedural data textures
// ---------------------------------------------------------------------------

/** Tileable fbm over a square period, by the standard four-way wrap blend. */
function tileFbm(x, y, period, octaves) {
  const p = period;
  const fx = x / p;
  const fy = y / p;
  const a = fbm2(x, y, octaves);
  const b = fbm2(x - p, y, octaves);
  const c = fbm2(x, y - p, octaves);
  const d = fbm2(x - p, y - p, octaves);
  return (
    a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy
  );
}

/**
 * Paper stock: R fibre grain, G linen weave, B uneven wash density, A dither.
 * All four channels are centred on 0.5 so the shader can use them as signed
 * multipliers without another mad.
 */
function makePaperTexture(size = 512) {
  const cvs = document.createElement('canvas');
  cvs.width = cvs.height = size;
  const g2 = cvs.getContext('2d');
  const img = g2.createImageData(size, size);
  const data = img.data;
  const rng = makeRng('sunset-paper');

  // Fibre clumps: a 128² lattice bilinearly stretched over the sheet.
  const CN = 128;
  const clump = new Float32Array(CN * CN);
  for (let i = 0; i < CN * CN; i++) clump[i] = rng.next();

  // Wash density: a low-frequency tileable field, so the paper drinks unevenly.
  const BN = 32;
  const blotch = new Float32Array(BN * BN);
  for (let y = 0; y < BN; y++) {
    for (let x = 0; x < BN; x++) {
      blotch[y * BN + x] = tileFbm((x / BN) * 3, (y / BN) * 3, 3, 4);
    }
  }

  const sampleLattice = (arr, n, u, v) => {
    const x = u * n, y = v * n;
    const x0 = Math.floor(x), y0 = Math.floor(y);
    const tx = x - x0, ty = y - y0;
    const i0 = ((y0 % n) + n) % n, i1 = (i0 + 1) % n;
    const j0 = ((x0 % n) + n) % n, j1 = (j0 + 1) % n;
    const a = arr[i0 * n + j0], b = arr[i0 * n + j1];
    const c = arr[i1 * n + j0], d = arr[i1 * n + j1];
    const sx = tx * tx * (3 - 2 * tx);
    const sy = ty * ty * (3 - 2 * ty);
    return (a + (b - a) * sx) * (1 - sy) + (c + (d - c) * sx) * sy;
  };

  // The weave: warp and weft threads alternating over-under on a 4 px pitch,
  // which at 1:1 on a 1600px frame is a believable canvas tooth.
  const PITCH = 4;
  const TAU = Math.PI * 2;

  let p = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = x / size, v = y / size;

      const fine = hash2(x * 7 + 13, y * 11 + 5);
      const mid = sampleLattice(clump, CN, u, v);
      // Mostly clumped fibre, only a whisper of per-pixel hash. Weight these the
      // other way round and the "paper" is television snow.
      const grain = clamp01(0.5 + (fine - 0.5) * 0.26 + (mid - 0.5) * 1.05);

      const tx = Math.sin(((x + 0.5) / PITCH) * TAU);
      const ty = Math.sin(((y + 0.5) / PITCH) * TAU);
      const over = ((Math.floor(x / PITCH) + Math.floor(y / PITCH)) & 1) === 0;
      const thread = over ? tx : ty;
      // Thread-level irregularity: a real canvas has no two identical fibres.
      const jitter = hash2(Math.floor(x / PITCH) * 31, Math.floor(y / PITCH) * 17) - 0.5;
      const weave = clamp01(0.5 + thread * 0.34 + jitter * 0.16);

      const wash = clamp01(0.5 + (sampleLattice(blotch, BN, u, v) - 0.5) * 1.6);

      data[p++] = (grain * 255) | 0;
      data[p++] = (weave * 255) | 0;
      data[p++] = (wash * 255) | 0;
      data[p++] = (hash2(x * 3 + 7, y * 5 + 3) * 255) | 0;
    }
  }
  g2.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(cvs);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;   // this is data, not colour
  tex.needsUpdate = true;
  return tex;
}

/**
 * Ink field: RG a smooth 2D flow used for the watercolour warp, B and A two
 * frequencies of wobble for the outline stroke and the speed lines.
 */
function makeInkTexture(size = 128) {
  const cvs = document.createElement('canvas');
  cvs.width = cvs.height = size;
  const g2 = cvs.getContext('2d');
  const img = g2.createImageData(size, size);
  const data = img.data;

  let p = 0;
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const u = (x / size) * 4, v = (y / size) * 4;
      const r = tileFbm(u + 11.3, v + 3.7, 4, 3);
      const g = tileFbm(u + 41.9, v + 27.1, 4, 3);
      const b = tileFbm(u * 2 + 5.5, v * 2 + 9.2, 8, 4);
      const a = tileFbm(u * 4 + 61.2, v * 4 + 17.8, 16, 3);
      data[p++] = clamp01(0.5 + (r - 0.5) * 1.7) * 255;
      data[p++] = clamp01(0.5 + (g - 0.5) * 1.7) * 255;
      data[p++] = clamp01(0.5 + (b - 0.5) * 1.9) * 255;
      data[p++] = clamp01(0.5 + (a - 0.5) * 1.9) * 255;
    }
  }
  g2.putImageData(img, 0, 0);

  const tex = new THREE.CanvasTexture(cvs);
  tex.wrapS = tex.wrapT = THREE.RepeatWrapping;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.generateMipmaps = true;
  tex.colorSpace = THREE.NoColorSpace;
  tex.needsUpdate = true;
  return tex;
}

/**
 * Paper and ink cost ~150 ms of canvas work to generate and are identical for
 * every instance, so splitscreen (two PostFX) and the tier-comparison harness
 * (four) share one refcounted copy rather than paying for it again.
 */
let _sharedTex = null;
function acquireTextures() {
  if (!_sharedTex) {
    _sharedTex = { paper: makePaperTexture(512), ink: makeInkTexture(128), refs: 0 };
  }
  _sharedTex.refs++;
  return _sharedTex;
}
function releaseTextures() {
  if (!_sharedTex) return;
  _sharedTex.refs--;
  if (_sharedTex.refs <= 0) {
    _sharedTex.paper.dispose();
    _sharedTex.ink.dispose();
    _sharedTex = null;
  }
}

// ---------------------------------------------------------------------------

/** Minimal fullscreen-triangle blitter. Cheaper and clearer than a Pass graph. */
class Blitter {
  constructor() {
    const geo = new THREE.BufferGeometry();
    geo.setAttribute(
      'position',
      new THREE.BufferAttribute(new Float32Array([-1, -1, 0, 3, -1, 0, -1, 3, 0]), 3)
    );
    this.geometry = geo;
    this.mesh = new THREE.Mesh(geo, null);
    this.mesh.frustumCulled = false;
    this.scene = new THREE.Scene();
    this.scene.add(this.mesh);
    this.camera = new THREE.Camera();
  }

  draw(renderer, material, target) {
    this.mesh.material = material;
    renderer.setRenderTarget(target || null);
    nativeRenderOf(renderer)(this.scene, this.camera);
  }

  dispose() {
    this.geometry.dispose();
  }
}

function makeMaterial(fragment, uniforms, defines) {
  return new THREE.RawShaderMaterial({
    vertexShader: VERT,
    fragmentShader: fragment,
    uniforms,
    defines: defines || {},
    depthTest: false,
    depthWrite: false,
    transparent: false,
    blending: THREE.NoBlending,
  });
}

function makeTarget(w, h, opts = {}) {
  const rt = new THREE.WebGLRenderTarget(Math.max(2, w | 0), Math.max(2, h | 0), {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    wrapS: THREE.ClampToEdgeWrapping,
    wrapT: THREE.ClampToEdgeWrapping,
    format: THREE.RGBAFormat,
    type: opts.type || THREE.HalfFloatType,
    depthBuffer: !!opts.depth,
    stencilBuffer: false,
    generateMipmaps: false,
    colorSpace: THREE.NoColorSpace,
    samples: 0,
  });
  rt.texture.colorSpace = THREE.NoColorSpace;
  return rt;
}

// ---------------------------------------------------------------------------

export class PostFX {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {THREE.Scene} scene
   * @param {THREE.Camera} camera
   * @param {object} [opts] {tier, width, height, timeOfDay}
   */
  constructor(renderer, scene, camera, opts = {}) {
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this._native = nativeRenderOf(renderer);

    /** Master bypass — photo mode's "no filter" and the A/B capture use it. */
    this.enabled = opts.enabled !== false;

    // --- gameplay-driven state (public, written by FX / vehicle / camera) ---
    /** 0..1 normalised road speed → blur, chromatic, speed lines. */
    this.speed = 0;
    /** 0..1 one-shot crash punch; decays to zero over IMPACT_DECAY seconds. */
    this.impact = 0;
    /** 0..1 boost held → warm push, bloom lift, vignette tighten. */
    this.boost = 0;
    /** Below this normalised speed no streaks are drawn (≈55 m/s of 92 top). */
    this.speedLineThreshold = 0.58;

    this._elapsed = 0;
    this._tierName = '';          // empty so the first setTier() always applies
    this._tier = TIERS.high;
    this._outputTarget = null;

    this._outW = Math.max(2, opts.width || 1600);
    this._outH = Math.max(2, opts.height || 900);
    this._scale = 1;
    this._inW = this._outW;
    this._inH = this._outH;

    this._sunUv = new THREE.Vector2(0.5, 0.72);
    this._sunVis = 0;
    this._sunDir = new THREE.Vector3().copy(TIME_OF_DAY[DEFAULT_TIME_OF_DAY].sunDirection);

    const shared = acquireTextures();
    this.paperTexture = shared.paper;
    this.inkTexture = shared.ink;
    this.blitter = new Blitter();

    this._targets = [];
    this._bloom = [];
    this._bloomUp = [];

    this._buildUniforms();
    this._buildMaterials();

    this.setTimeOfDay(opts.timeOfDay || TIME_OF_DAY[DEFAULT_TIME_OF_DAY]);
    this.setTier(opts.tier || Settings.qualityTier());
    this.resize(this._outW, this._outH);
  }

  // -- public API -----------------------------------------------------------

  setCamera(camera) {
    if (!camera || camera === this.camera) return;
    this.camera = camera;
    this._syncCameraUniforms();
  }

  setTier(tier) {
    const t = TIERS[tier] || TIERS.high;
    if (this._tierName === tier && this._targets.length) return;
    this._tierName = TIERS[tier] ? tier : 'high';
    this._tier = t;

    const wc = t.watercolour * (Settings.get('watercolour', 1) ?? 1);
    const u = this.u;

    u.paint.uStrength.value = t.outline ? (Settings.get('outlines', true) ? 1 : 0) : 0;
    u.paint.uAoStrength.value = t.ao ? 0.85 : 0;
    this.mat.paint.defines.AO_SAMPLES = t.ao | 0;
    this.mat.paint.needsUpdate = true;

    this.mat.composite.defines.BLUR_TAPS = Math.max(1, t.blurTaps | 0);
    this.mat.composite.defines.SPEED = t.speed | 0;
    this.mat.composite.defines.GODRAYS = t.godrays | 0;
    this.mat.composite.needsUpdate = true;

    this.mat.godray.defines.GOD_TAPS = Math.max(1, t.godTaps | 0);
    this.mat.godray.needsUpdate = true;

    u.composite.uMotion.value = Settings.get('motionBlur', 1) ?? 1;
    u.composite.uChroma.value = Settings.get('chromatic', 1) ?? 1;
    u.composite.uGodStrength.value =
      t.godrays && Settings.get('godRays', true) ? this._godBase : 0;

    u.grade.uWatercolour.value = wc;
    u.grade.uEdgeDark.value = 3.0 * (wc > 0 ? 1 : 0);
    u.grade.uBleed.value = 1.15;

    u.final.uGrain.value = 0.024 * wc;
    u.final.uWeave.value = 0.011 * wc;
    u.final.uQuant.value = t.chromaQuant;
    u.final.uFxaa.value = t.fxaa;

    this._rebuildTargets();
  }

  get tier() {
    return this._tierName;
  }

  /** Internal render scale, 0.62..1. Driven by `RenderQuality`. */
  setRenderScale(scale) {
    const s = clamp(scale || 1, 0.4, 1);
    if (Math.abs(s - this._scale) < 0.004) return;
    this._scale = s;
    this._rebuildTargets();
  }

  get renderScale() {
    return this._scale;
  }

  /** Draw the finished frame into `rt` instead of the canvas (mosaics, VR). */
  setOutputTarget(rt) {
    this._outputTarget = rt || null;
  }

  resize(w, h) {
    const nw = Math.max(2, Math.round(w));
    const nh = Math.max(2, Math.round(h));
    if (nw === this._outW && nh === this._outH && this._targets.length) return;
    this._outW = nw;
    this._outH = nh;
    this._rebuildTargets();
  }

  /**
   * Relight the grade from a time-of-day preset. Every colour the post stack
   * introduces is derived from the preset so the whole frame stays coherent
   * when the sky agent crossfades from golden afternoon into ember sunset.
   */
  setTimeOfDay(preset) {
    if (!preset) return;
    this._preset = preset;
    if (preset.sunDirection) this._sunDir.copy(preset.sunDirection).normalize();

    const u = this.u;
    const exposure = preset.exposure ?? 1.05;
    const bloom = preset.bloom ?? 0.45;

    u.grade.uExposure.value = exposure;

    // Bloom rides the preset: a low sun blooms hard, high noon barely at all.
    // The threshold sits *above* 1.0 on purpose — only genuinely over-bright
    // things (the disc, lit windows, lanterns, specular glints) are allowed to
    // bloom. Threshold below the sky's own value turns the whole frame into a
    // milky veil, which is what killed the first pass.
    this._bloomBase = 0.30 + bloom * 0.40;
    u.composite.uBloomStrength.value =
      this._bloomBase * (Settings.get('bloom', 1) ?? 1);
    u.prefilter.uThreshold.value = this._bloomThreshold();
    u.prefilter.uKnee.value = 0.55;

    // Bloom tint: pull toward the sun colour so highlights bloom golden.
    _col.copy(preset.sunColor || COL.sunLight);
    _col2.copy(COL.sunCore);
    u.prefilter.uTint.value.copy(_col).lerp(_col2, 0.35).multiplyScalar(1.02);

    // God rays take the sun's own colour, warmed a touch further. The base is
    // deliberately small: the pass is additive on top of a sky that is already
    // over 1.0, and anything above ~0.3 stops being shafts and becomes a wash.
    this._godBase = 0.20 + bloom * 0.38;
    u.godray.uWeight.value = 1.15;
    u.composite.uGodColor.value.copy(_col).lerp(COL.sunWarm, 0.35);
    u.composite.uGodStrength.value =
      this._tier.godrays && Settings.get('godRays', true) ? this._godBase : 0;

    // Streaks are the haze colour, pushed bright — they are lit air, not paint.
    u.composite.uStreakColor.value.copy(preset.hazeColor || COL.skyHaze)
      .lerp(COL.cloudLit, 0.45).multiplyScalar(0.85);
    u.composite.uBoostColor.value.copy(COL.boostMid).lerp(COL.boostCore, 0.4);

    // Outline ink: the preset's own shadow tint, deepened. Cool, never black.
    u.paint.uInk.value.copy(preset.shadowTint || COL.shadowTint)
      .lerp(COL.inkDark, 0.45);
    u.paint.uAoTint.value.copy(preset.shadowTint || COL.shadowTint)
      .lerp(COL.paper, 0.30);

    // Grade colours.
    u.grade.uCream.value.copy(preset.hazeColor || COL.skyHaze).lerp(COL.sunCore, 0.5);
    // Split tone. Both are unit-luminance so they rotate hue without changing
    // exposure; the softness constant is how far back toward neutral they are
    // pulled before use.
    toneVector(preset.shadowTint || COL.shadowTint, 0.76, u.grade.uShadowTone.value);
    _col2.copy(preset.sunColor || COL.sunLight).lerp(COL.sunCore, 0.3);
    toneVector(_col2, 0.70, u.grade.uLightTone.value);
    // Exact per-channel white points for the extended-Reinhard shoulder. Red
    // reaches display white at 2.9x scene white, blue not until 4.4x, so
    // everything above the knee drifts through amber into cream.
    u.grade.uWhite.value.set(2.9, 3.4, 4.5);
    _col.copy(preset.shadowTint || COL.shadowTint);
    u.grade.uViolet.value.copy(_col).multiplyScalar(0.13);
    u.grade.uPigment.value.copy(_col).lerp(_WHITE, 0.55);
    u.grade.uVignetteTint.value.copy(_col).lerp(_WHITE, 0.35);
    u.grade.uBoostWarm.value.copy(COL.sunWarm).lerp(_WHITE, 0.35).multiplyScalar(1.18);
    u.grade.uImpactFlash.value.copy(COL.sparkHot).lerp(COL.sunsetRose, 0.35);
  }

  /** Explicit sun override for systems that already know its screen position. */
  setSunScreenPos(ndcOrNull) {
    this._sunOverride = ndcOrNull || null;
  }

  render(dt, state) {
    const renderer = this.renderer;
    const step = Math.min(dt || 0, 0.1);
    this._elapsed += step;

    if (state) {
      if (state.quality && state.quality !== this._tierName) this.setTier(state.quality);
      // Preset objects are lerped in place by the sky system, so an identity
      // check would never fire. setTimeOfDay is allocation-free; just re-run it.
      if (state.timeOfDay) this.setTimeOfDay(state.timeOfDay);
      if (state.sunScreenPos) this._sunOverride = state.sunScreenPos;
    }

    if (!this.enabled) {
      renderer.setRenderTarget(this._outputTarget);
      this._native(this.scene, this.camera);
      renderer.setRenderTarget(null);
      this._decay(step);
      return;
    }

    this._syncCameraUniforms();
    this._updateSun();
    this._updateDynamicUniforms();

    const t = this._tier;
    const b = this.blitter;

    // 1. Scene into a half-float target with a depth attachment we can read.
    renderer.setRenderTarget(this.rtScene);
    renderer.clear();
    this._native(this.scene, this.camera);

    let src = this.rtScene.texture;

    // 2. Painted outline (+ contact darkening on ultra).
    if (t.outline || t.ao) {
      this.u.paint.tDiffuse.value = src;
      b.draw(renderer, this.mat.paint, this.rtPaint);
      src = this.rtPaint.texture;
    }

    // 3. Bloom pyramid + god rays, everything at half resolution or below.
    let bloomTex = this._blackTexture();
    let godTex = this._blackTexture();
    if (t.bloomLevels > 0) {
      this.u.prefilter.tDiffuse.value = src;
      this.u.prefilter.uTexel.value.set(1 / this._inW, 1 / this._inH);
      b.draw(renderer, this.mat.prefilter, this._bloom[0]);

      for (let i = 1; i < this._bloom.length; i++) {
        const from = this._bloom[i - 1];
        this.u.down.tSrc.value = from.texture;
        this.u.down.uTexel.value.set(1 / from.width, 1 / from.height);
        b.draw(renderer, this.mat.down, this._bloom[i]);
      }

      // God rays gather from a mid pyramid level: already soft, still cheap,
      // and crucially still carrying the untouched sky mask in alpha.
      if (t.godrays && this.rtGod) {
        const gi = Math.min(1, this._bloom.length - 1);
        this.u.godray.tSrc.value = this._bloom[gi].texture;
        this.u.godray.uResolution.value.set(this.rtGod.width, this.rtGod.height);
        b.draw(renderer, this.mat.godray, this.rtGod);
        godTex = this.rtGod.texture;
      }

      // Tent upsample back up the pyramid.
      const n = this._bloom.length;
      if (n > 1) {
        for (let i = n - 2; i >= 0; i--) {
          const low = i === n - 2 ? this._bloom[n - 1] : this._bloomUp[i + 1];
          const dst = this._bloomUp[i];
          this.u.up.tLow.value = low.texture;
          this.u.up.tHigh.value = this._bloom[i].texture;
          this.u.up.uTexel.value.set(1 / dst.width, 1 / dst.height);
          b.draw(renderer, this.mat.up, dst);
        }
        bloomTex = this._bloomUp[0].texture;
      } else {
        bloomTex = this._bloom[0].texture;
      }
    }

    // 4. Composite: speed blur + chromatic + bloom + rays + streaks.
    if (t.bloomLevels > 0 || t.speed || t.godrays) {
      this.u.composite.tPaint.value = src;
      this.u.composite.tBloom.value = bloomTex;
      this.u.composite.tGod.value = godTex;
      b.draw(renderer, this.mat.composite, this.rtComp);
      src = this.rtComp.texture;
    }

    // 5. Watercolour + filmic grade + vignette, upsampled to output resolution.
    this.u.grade.tDiffuse.value = src;
    this.u.grade.uTexel.value.set(1 / this._inW, 1 / this._inH);
    b.draw(renderer, this.mat.grade, this.rtGrade);

    // 6. FXAA + paper + chroma quantisation, straight to the screen.
    this.u.final.tDiffuse.value = this.rtGrade.texture;
    b.draw(renderer, this.mat.final, this._outputTarget);

    renderer.setRenderTarget(null);
    this._decay(step);
  }

  dispose() {
    for (const rt of this._targets) rt.dispose();
    this._targets.length = 0;
    this._bloom.length = 0;
    this._bloomUp.length = 0;
    if (this._depthTexture) {
      this._depthTexture.dispose();
      this._depthTexture = null;
    }
    for (const key of Object.keys(this.mat)) this.mat[key].dispose();
    if (this._black) this._black.dispose();
    releaseTextures();
    this.paperTexture = null;
    this.inkTexture = null;
    this.blitter.dispose();
  }

  // -- internals ------------------------------------------------------------

  _decay(dt) {
    if (this.impact > 0) {
      this.impact = Math.max(0, this.impact - dt / IMPACT_DECAY);
    }
  }

  _blackTexture() {
    if (!this._black) {
      const d = new Uint8Array(4);
      this._black = new THREE.DataTexture(d, 1, 1, THREE.RGBAFormat);
      this._black.colorSpace = THREE.NoColorSpace;
      this._black.needsUpdate = true;
    }
    return this._black;
  }

  _buildUniforms() {
    const V2 = (x = 0, y = 0) => ({ value: new THREE.Vector2(x, y) });
    const C = (c) => ({ value: new THREE.Color().copy(c) });

    this.u = {
      paint: {
        tDiffuse: { value: null },
        tDepth: { value: null },
        tInk: { value: this.inkTexture },
        uTexel: V2(),
        uResolution: V2(),
        uNear: { value: 0.1 },
        uFar: { value: 2000 },
        uTanHalf: { value: 0.5 },
        uAspect: { value: 1.777 },
        uTime: { value: 0 },
        uStrength: { value: 1 },
        uInk: C(COL.shadowTint),
        uAoStrength: { value: 0 },
        uAoTint: C(COL.shadowTint),
      },
      prefilter: {
        tDiffuse: { value: null },
        tDepth: { value: null },
        uTexel: V2(),
        uThreshold: { value: 0.5 },
        uKnee: { value: 0.34 },
        uTint: C(COL.sunLight),
      },
      down: { tSrc: { value: null }, uTexel: V2() },
      up: {
        tLow: { value: null },
        tHigh: { value: null },
        uTexel: V2(),
        // A wide tent is what separates a soft painterly glow from the boxy
        // starburst a tight 3x3 leaves around a small, very hot sun disc.
        uRadius: { value: 2.1 },
        uBlend: { value: 0.55 },
      },
      godray: {
        tSrc: { value: null },
        uSun: V2(0.5, 0.7),
        uResolution: V2(),
        uAspect: { value: 1.777 },
        uDensity: { value: 0.92 },
        uDecay: { value: 0.972 },
        uWeight: { value: 2.6 },
        // Metres-free: `dSun` is measured in aspect-corrected screen halves, so
        // e^-2.2 ≈ 11% of the source strength one half-frame away from the disc.
        // Leaving this at zero (which an unbound uniform silently does) turns
        // the pass into a flat warm veil over the whole image.
        uFalloff: { value: 2.2 },
        /** Per-tap weight falloff — see the comment in GODRAY_FRAG. */
        uSrcFalloff: { value: 3.2 },
        uTime: { value: 0 },
      },
      composite: {
        tPaint: { value: null },
        tBloom: { value: null },
        tGod: { value: null },
        tDepth: { value: null },
        tInk: { value: this.inkTexture },
        uResolution: V2(),
        uAspect: { value: 1.777 },
        uTime: { value: 0 },
        uSpeed: { value: 0 },
        uBoost: { value: 0 },
        uImpact: { value: 0 },
        uBloomStrength: { value: 0.9 },
        uGodStrength: { value: 0.8 },
        uChroma: { value: 1 },
        uMotion: { value: 1 },
        uSun: V2(0.5, 0.7),
        uSunVis: { value: 0 },
        uSpeedLineThresh: { value: 0.58 },
        uGodColor: C(COL.sunWarm),
        uStreakColor: C(COL.cloudLit),
        uBoostColor: C(COL.boostMid),
      },
      grade: {
        tDiffuse: { value: null },
        tInk: { value: this.inkTexture },
        uTexel: V2(),
        uAspect: { value: 1.777 },
        uTime: { value: 0 },
        uExposure: { value: 1.06 },
        uVignette: { value: 0.26 },
        uEdgeDark: { value: 3.4 },
        uBleed: { value: 1.15 },
        uWatercolour: { value: 1 },
        uImpact: { value: 0 },
        uBoost: { value: 0 },
        uSaturation: { value: 1.20 },
        uWhite: { value: new THREE.Vector3(2.9, 3.4, 4.5) },
        // Split-tone multipliers, written by toneVector() from the preset.
        uShadowTone: C(_WHITE),
        uLightTone: C(_WHITE),
        uCream: C(COL.skyHaze),
        uViolet: C(COL.shadowTint),
        uPigment: C(COL.shadowTint),
        uVignetteTint: C(COL.shadowTint),
        uBoostWarm: C(COL.sunWarm),
        uImpactFlash: C(COL.sparkHot),
      },
      final: {
        tDiffuse: { value: null },
        tPaper: { value: this.paperTexture },
        uTexel: V2(),
        uResolution: V2(),
        uTime: { value: 0 },
        uGrain: { value: 0.050 },
        uWeave: { value: 0.026 },
        uQuant: { value: 1 },
        uChromaSteps: { value: 34 },
        uFxaa: { value: 1 },
      },
    };
  }

  _buildMaterials() {
    const u = this.u;
    this.mat = {
      paint: makeMaterial(PAINT_FRAG, u.paint, { AO_SAMPLES: 0 }),
      prefilter: makeMaterial(PREFILTER_FRAG, u.prefilter),
      down: makeMaterial(DOWN_FRAG, u.down),
      up: makeMaterial(UP_FRAG, u.up),
      godray: makeMaterial(GODRAY_FRAG, u.godray, { GOD_TAPS: 24 }),
      composite: makeMaterial(COMPOSITE_FRAG, u.composite, {
        BLUR_TAPS: 9, SPEED: 1, GODRAYS: 1,
      }),
      grade: makeMaterial(GRADE_FRAG, u.grade),
      final: makeMaterial(FINAL_FRAG, u.final),
    };
  }

  _rebuildTargets() {
    for (const rt of this._targets) rt.dispose();
    this._targets.length = 0;
    this._bloom.length = 0;
    this._bloomUp.length = 0;
    if (this._depthTexture) this._depthTexture.dispose();

    // Round the internal size to an even number of pixels: an odd width makes
    // the half-resolution pyramid land off-centre and the bloom drifts.
    const inW = Math.max(4, Math.round((this._outW * this._scale) / 2) * 2);
    const inH = Math.max(4, Math.round((this._outH * this._scale) / 2) * 2);
    this._inW = inW;
    this._inH = inH;

    const track = (rt) => {
      this._targets.push(rt);
      return rt;
    };

    const depth = new THREE.DepthTexture(inW, inH);
    depth.type = THREE.UnsignedIntType;
    depth.format = THREE.DepthFormat;
    depth.minFilter = THREE.NearestFilter;
    depth.magFilter = THREE.NearestFilter;
    this._depthTexture = depth;

    this.rtScene = track(makeTarget(inW, inH, { depth: true }));
    this.rtScene.depthTexture = depth;

    const t = this._tier;
    this.rtPaint = t.outline || t.ao ? track(makeTarget(inW, inH)) : null;
    this.rtComp =
      t.bloomLevels > 0 || t.speed || t.godrays ? track(makeTarget(inW, inH)) : null;

    // The grade pass is the resolution boundary: it reads the (possibly scaled)
    // internal buffer and writes at native output size in 8-bit sRGB, so the
    // grain and the FXAA that follow always run at true screen resolution.
    this.rtGrade = track(
      makeTarget(this._outW, this._outH, { type: THREE.UnsignedByteType })
    );

    if (t.bloomLevels > 0) {
      let w = inW, h = inH;
      for (let i = 0; i < t.bloomLevels; i++) {
        w = Math.max(2, Math.floor(w / 2));
        h = Math.max(2, Math.floor(h / 2));
        this._bloom.push(track(makeTarget(w, h)));
        if (w <= 4 || h <= 4) break;
      }
      for (let i = 0; i < this._bloom.length - 1; i++) {
        this._bloomUp.push(
          track(makeTarget(this._bloom[i].width, this._bloom[i].height))
        );
      }
      if (t.godrays) {
        const gi = Math.min(1, this._bloom.length - 1);
        this.rtGod = track(
          makeTarget(this._bloom[gi].width, this._bloom[gi].height)
        );
      } else {
        this.rtGod = null;
      }
    } else {
      this.rtGod = null;
    }

    // Static per-size uniforms.
    const u = this.u;
    u.paint.tDepth.value = depth;
    u.paint.uTexel.value.set(1 / inW, 1 / inH);
    u.paint.uResolution.value.set(inW, inH);
    u.prefilter.tDepth.value = depth;
    u.composite.tDepth.value = depth;
    u.composite.uResolution.value.set(inW, inH);
    u.grade.uTexel.value.set(1 / inW, 1 / inH);
    u.final.uTexel.value.set(1 / this._outW, 1 / this._outH);
    u.final.uResolution.value.set(this._outW, this._outH);

    this._syncCameraUniforms();
  }

  _syncCameraUniforms() {
    const cam = this.camera;
    const u = this.u;
    const aspect = this._inW / this._inH;
    u.paint.uAspect.value = aspect;
    u.composite.uAspect.value = aspect;
    u.godray.uAspect.value = aspect;
    u.grade.uAspect.value = this._outW / this._outH;
    if (cam && cam.isPerspectiveCamera) {
      u.paint.uNear.value = cam.near;
      u.paint.uFar.value = cam.far;
      u.paint.uTanHalf.value = Math.tan((cam.fov * Math.PI) / 360);
    }
  }

  _updateSun() {
    const cam = this.camera;
    let vis = 0;
    if (this._sunOverride) {
      // NDC in, uv out.
      const x = this._sunOverride.x * 0.5 + 0.5;
      const y = this._sunOverride.y * 0.5 + 0.5;
      this._sunUv.set(x, y);
      const m = Math.max(Math.abs(x - 0.5), Math.abs(y - 0.5));
      vis = 1 - sstep(0.5, 0.95, m);
    } else if (cam) {
      cam.updateMatrixWorld();
      _v3b.copy(this._sunDir).transformDirection(cam.matrixWorldInverse);
      const front = -_v3b.z;
      if (front > 0.02) {
        _v3.copy(this._sunDir).multiplyScalar(1e5).add(cam.position);
        _v3.project(cam);
        const x = _v3.x * 0.5 + 0.5;
        const y = _v3.y * 0.5 + 0.5;
        this._sunUv.set(x, y);
        const m = Math.max(Math.abs(x - 0.5), Math.abs(y - 0.5));
        // Fade as the disc leaves the frame; a hard cut looks like a bug.
        vis = (1 - sstep(0.5, 1.05, m)) * sstep(0.02, 0.28, front);
      } else {
        this._sunUv.set(0.5, 1.6);
        vis = 0;
      }
    }
    // Temporal damping: a shaft that pops on when the sun clears a rooftop
    // reads as a light leak. Approaching over a few frames reads as light.
    this._sunVis += (vis - this._sunVis) * 0.25;
    this.u.godray.uSun.value.copy(this._sunUv);
    this.u.composite.uSun.value.copy(this._sunUv);
    this.u.composite.uSunVis.value = this._sunVis;
  }

  _updateDynamicUniforms() {
    const u = this.u;
    const t = this._elapsed;
    const speed = clamp01(this.speed);
    const boost = clamp01(this.boost);
    // A little curve on impact so the punch lands hard and lets go fast.
    const impact = Math.pow(clamp01(this.impact), 0.72);

    u.paint.uTime.value = t;
    u.godray.uTime.value = t;
    u.composite.uTime.value = t;
    u.grade.uTime.value = t;
    u.final.uTime.value = t;

    u.composite.uSpeed.value = speed;
    u.composite.uBoost.value = boost;
    u.composite.uImpact.value = impact;
    u.composite.uSpeedLineThresh.value = this.speedLineThreshold;
    u.grade.uImpact.value = impact;
    u.grade.uBoost.value = boost;

    // Bloom threshold dips under boost so the world starts to glow when you
    // are on the gas — the cheapest possible "everything is going faster" cue.
    u.prefilter.uThreshold.value = this._bloomThreshold() * (1 - boost * 0.26);
  }

  /**
   * Bloom threshold, in scene-linear.
   *
   * This number decides whether the frame is a painting or a milkshake. A
   * sunset sky is *legitimately* above 1.0 across most of its area — the haze
   * band, the lit crowns of the clouds, the whole quarter of the dome around
   * the disc. Threshold anywhere near 1.0 therefore admits the entire sky into
   * a five-level pyramid, and what comes back down is a full-frame warm wash
   * that erases the cool shadows, the local colour of the roofs and every bit
   * of contrast underneath it. At 1.6 the sky is *below* the knee and only the
   * things that are actually emitting — the disc, lit windows, the lanterns,
   * the lighthouse lamp, specular glints — are allowed to glow.
   */
  _bloomThreshold() {
    return 1.75 - (this._preset ? this._preset.bloom ?? 0.45 : 0.45) * 0.35;
  }
}

export default PostFX;
