/**
 * THE FX DIRECTOR — the layer that turns gameplay into spectacle.
 *
 * Nothing here decides what *happens*; the vehicle, the props and the race
 * director do that and shout on the bus. This module listens, and answers with
 * smoke, rubber, sparks, fire, petals and light. It owns:
 *
 *   - per-wheel continuous FX keyed off slip and surface,
 *   - the DECAL POOL (skid ribbons, scorch, cracks) — the thing that makes a
 *     drift feel like it *happened* rather than merely occurred,
 *   - impact sparks / shockwaves / screen punch,
 *   - boost flame, heat shimmer, rings and speed lines,
 *   - takedown slow-motion + radial flash,
 *   - prop destruction dressing,
 *   - the environmental layer: blossom, leaf wake, dust devils, birds, spray,
 *   - the speed layer that makes a still frame at 300 km/h look fast.
 *
 * Design constraints that shaped nearly every decision in here:
 *
 *  1. **Every sibling is optional.** particles, audio, postfx, world, camera and
 *     water can each be absent (they land at different times during the build,
 *     and the unit-test page deliberately supplies fakes). Missing means the
 *     effect quietly does not happen — never a throw.
 *  2. **Zero allocation in update().** All scratch is at module scope; the one
 *     emit-options object is reset and reused; per-vehicle trackers are made
 *     once, the first time a vehicle is seen, and then recycled.
 *  3. **Spatial, not temporal, emission.** Trails are emitted every N metres of
 *     wheel travel, not every frame, so a smoke trail has the same density at
 *     30 fps and 144 fps and at 20 m/s and 80 m/s. A frame-rate-dependent
 *     rooster tail is the single most common tell of amateur vehicle FX.
 */

import * as THREE from 'three';
import {
  COL, SURFACE, TIME_OF_DAY, DEFAULT_TIME_OF_DAY,
} from '../art/palette.js';
import {
  makeRng, hash2, clamp, clamp01, lerp, smoothstep, damp,
} from '../core/rng.js';
import { Settings, budget } from '../core/settings.js';
import { bus, EV } from '../core/events.js';
import { Tex } from '../core/assets.js';

// ---------------------------------------------------------------------------
// Module scratch — nothing below this line allocates during play
// ---------------------------------------------------------------------------

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _v3 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _rgt = new THREE.Vector3();
const _up = new THREE.Vector3();
const _vel = new THREE.Vector3();
const _pos = new THREE.Vector3();
const _nrm = new THREE.Vector3(0, 1, 0);
const _camPos = new THREE.Vector3();
const _camFwd = new THREE.Vector3();
const _camRgt = new THREE.Vector3();
const _camUp = new THREE.Vector3();
const _quad0 = new THREE.Vector3();
const _quad1 = new THREE.Vector3();
const _quad2 = new THREE.Vector3();
const _quad3 = new THREE.Vector3();
const _sndPos = new THREE.Vector3();
const _proj = new THREE.Vector3();
const _quat = new THREE.Quaternion();
const _col = new THREE.Color();
const _col2 = new THREE.Color();
const UP = new THREE.Vector3(0, 1, 0);

/** Reusable ground-query record; mirrors the shape World.sampleGround fills. */
function makeLocalHit() {
  return {
    hit: false,
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    distance: Infinity,
    surface: SURFACE.ASPHALT,
    object: null,
  };
}
const _hit = makeLocalHit();
const _hit2 = makeLocalHit();

/**
 * The single emit-options object. `emit()` reads `o.foo !== undefined`, so every
 * field has to be cleared each time or a stale override leaks into the next
 * effect — that bug shows up as "why is the dust suddenly cyan".
 */
const _o = {
  position: new THREE.Vector3(),
  velocity: new THREE.Vector3(),
  direction: undefined,
  count: undefined, speed: undefined, spread: undefined, scale: undefined,
  color: undefined, colorEnd: undefined, life: undefined, gravity: undefined,
  drag: undefined, spin: undefined, fadeIn: undefined, opacity: undefined,
  radius: undefined, groundY: undefined,
};
const _oDir = new THREE.Vector3();

function eo(x, y, z) {
  _o.position.set(x, y, z);
  _o.velocity.set(0, 0, 0);
  _o.direction = undefined;
  _o.count = undefined; _o.speed = undefined; _o.spread = undefined;
  _o.scale = undefined; _o.color = undefined; _o.colorEnd = undefined;
  _o.life = undefined; _o.gravity = undefined; _o.drag = undefined;
  _o.spin = undefined; _o.fadeIn = undefined; _o.opacity = undefined;
  _o.radius = undefined; _o.groundY = undefined;
  return _o;
}

// ---------------------------------------------------------------------------
// Tunables
// ---------------------------------------------------------------------------

/** Below this normalised slip a tyre is gripping and makes no show of it. */
const SLIP_SMOKE = 0.20;
/** Slip at which a mark is laid on tarmac. Lower than smoke: rubber first. */
const SLIP_MARK = 0.13;
/** Metres of wheel travel between skid-ribbon cross-sections. */
const MARK_STEP = 0.55;
/** Metres of wheel travel between trail particle emissions. */
const TRAIL_STEP = 0.60;
/** A jump bigger than this means a teleport/respawn — break the ribbon. */
const MARK_BREAK = 3.5;
/** Half-width of a tyre mark, metres (tyre ~0.24 m wide). */
const MARK_HALF = 0.125;
/** Lift along the surface normal so a mark never z-fights the road. */
const MARK_LIFT = 0.035;

/** How much darker a mark gets, per surface. Cool on tarmac, warm on soil. */
const MARK_TINT = {
  [SURFACE.ASPHALT]: [0.30, 0.27, 0.37],
  [SURFACE.STONE]: [0.40, 0.37, 0.47],
  [SURFACE.METAL]: [0.45, 0.43, 0.53],
  [SURFACE.WOOD]: [0.48, 0.39, 0.34],
  [SURFACE.DIRT]: [0.62, 0.50, 0.39],
  [SURFACE.GRASS]: [0.46, 0.54, 0.37],
  [SURFACE.SAND]: [0.72, 0.64, 0.52],
  [SURFACE.RUMBLE]: [0.42, 0.38, 0.47],
};
const MARK_TINT_FALLBACK = [0.36, 0.33, 0.43];

/** Prop kind → the debris grammar it breaks into. */
const PROP_FX = {
  crate: { chips: 'woodSplinter', n: 10, dust: 0.8, sfx: 'woodBreak', ring: 0.55 },
  barrel: { chips: 'woodSplinter', n: 10, spray: 12, dust: 0.7, sfx: 'woodBreak', ring: 0.7 },
  fence: { chips: 'woodSplinter', n: 12, dust: 0.5, sfx: 'woodBreak', ring: 0.4 },
  marketStall: { chips: 'woodSplinter', n: 10, paper: 12, dust: 1.0, sfx: 'crunch', ring: 0.9 },
  fruitCart: { chips: 'debrisChunk', n: 12, produce: true, paper: 4, dust: 0.7, sfx: 'crunch', ring: 0.7 },
  hayBale: { chips: 'grassClipping', n: 22, dust: 1.4, sfx: 'crunch', ring: 0.8 },
  lantern: { chips: 'paperScrap', n: 8, embers: 10, dust: 0.2, sfx: 'woodBreak', ring: 0.25 },
  signBoard: { chips: 'woodSplinter', n: 8, paper: 8, dust: 0.4, sfx: 'woodBreak', ring: 0.45 },
  mailbox: { chips: 'debrisChunk', n: 6, paper: 10, dust: 0.4, sfx: 'crunch', ring: 0.4 },
  bench: { chips: 'woodSplinter', n: 10, dust: 0.6, sfx: 'woodBreak', ring: 0.5 },
  plantPot: { chips: 'debrisChunk', n: 9, leaves: 8, dust: 0.9, sfx: 'crunch', ring: 0.5 },
  vendingMachine: { chips: 'glassShard', n: 14, sparks: 12, paper: 6, dust: 0.7, sfx: 'glass', ring: 0.9 },
  bollard: { chips: 'debrisChunk', n: 8, sparks: 16, dust: 0.9, sfx: 'crunch', ring: 0.8 },
  scaffold: { chips: 'debrisChunk', n: 12, sparks: 20, dust: 1.3, sfx: 'crunch', ring: 1.1 },
  billboard: { chips: 'woodSplinter', n: 14, paper: 16, dust: 1.2, sfx: 'crunch', ring: 1.2 },
  waterTower: { chips: 'woodSplinter', n: 16, spray: 40, dust: 1.6, sfx: 'crunch', ring: 2.0 },
  phoneBox: { chips: 'glassShard', n: 18, sparks: 8, dust: 0.6, sfx: 'glass', ring: 0.8 },
  bamboo: { chips: 'woodSplinter', n: 8, leaves: 12, dust: 0.3, sfx: 'woodBreak', ring: 0.3 },
  snowmanStack: { chips: 'debrisChunk', n: 10, dust: 1.5, sfx: 'crunch', ring: 0.6 },
};
const PROP_FX_FALLBACK = { chips: 'debrisChunk', n: 8, dust: 0.7, sfx: 'crunch', ring: 0.6 };

/** Warm produce palette for the fruit cart — pop saturation, ember-side. */
const PRODUCE = [COL.popOrange, COL.popRed, COL.popYellow, COL.popLime, COL.popMagenta];

// ---------------------------------------------------------------------------
// DECAL POOL — pooled quads laid on the ground, recycled oldest-first
// ---------------------------------------------------------------------------

const DECAL_VERT = /* glsl */ `
attribute vec3 aTint;
attribute vec2 aLife;      // x = birth time, y = lifetime
attribute float aStrength;
uniform float uTime;
varying vec2 vUv;
varying vec3 vTint;
varying float vAlpha;
void main() {
  vUv = uv;
  vTint = aTint;
  float age = uTime - aLife.x;
  float t = clamp( age / max( aLife.y, 0.001 ), 0.0, 1.0 );
  // A tyre mark does not start fading the instant it is laid. It sits at full
  // value while the rubber is fresh and only lifts in the last two thirds of
  // its life — a linear fade from frame zero reads as a dissolving sticker.
  float fade = 1.0 - smoothstep( 0.34, 1.0, t );
  vAlpha = aStrength * fade;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

const DECAL_FRAG = /* glsl */ `
uniform sampler2D uMap;
varying vec2 vUv;
varying vec3 vTint;
varying float vAlpha;
void main() {
  vec4 tex = texture2D( uMap, vUv );
  float cov = tex.a * vAlpha;
  if ( cov <= 0.003 ) discard;
  // The painted decal carries its own value structure (tread grooves are pale,
  // the hot-scrub ribs are dark). Use its luminance to *modulate* how far the
  // road is pulled down rather than stamping one flat value, so the mark keeps
  // its internal drawing instead of becoming a grey noodle.
  float lum = dot( tex.rgb, vec3( 0.299, 0.587, 0.114 ) );
  vec3 mark = mix( vTint, vTint + vec3( 0.26 ), clamp( lum * 1.7, 0.0, 1.0 ) );
  // Commandment 1: multiply toward a cool dark, never toward black.
  mark = clamp( mark, vec3( 0.09, 0.08, 0.12 ), vec3( 1.0 ) );
  gl_FragColor = vec4( mix( vec3( 1.0 ), mark, cov ), 1.0 );
}
`;

/**
 * A ring buffer of ground quads drawn with multiply blending.
 *
 * Multiply, not alpha: a tyre mark is the road *darkened*, so it inherits the
 * road's own lighting, haze and painted texture for free and can never look
 * like a decal sticker floating in its own little pool of colour. It also means
 * a fully faded mark is mathematically a no-op (multiply by white).
 *
 * Expiry is FIFO because every quad in one pool shares a lifetime, so reaping
 * is a pointer walk rather than a scan.
 */
class DecalPool {
  constructor({ capacity, texture, life, name, renderOrder = -4 }) {
    this.capacity = Math.max(8, capacity | 0);
    this.life = life;
    const cap = this.capacity;

    this.pos = new Float32Array(cap * 4 * 3);
    this.uv = new Float32Array(cap * 4 * 2);
    this.tint = new Float32Array(cap * 4 * 3);
    this.lifeAttr = new Float32Array(cap * 4 * 2);
    this.strength = new Float32Array(cap * 4);
    this.expiry = new Float64Array(cap);

    const index = cap * 4 > 65535
      ? new Uint32Array(cap * 6)
      : new Uint16Array(cap * 6);
    for (let q = 0; q < cap; q++) {
      const v = q * 4, i = q * 6;
      index[i] = v; index[i + 1] = v + 1; index[i + 2] = v + 2;
      index[i + 3] = v; index[i + 4] = v + 2; index[i + 5] = v + 3;
    }

    const geo = new THREE.BufferGeometry();
    this.aPos = new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aUv = new THREE.BufferAttribute(this.uv, 2).setUsage(THREE.DynamicDrawUsage);
    this.aTint = new THREE.BufferAttribute(this.tint, 3).setUsage(THREE.DynamicDrawUsage);
    this.aLife = new THREE.BufferAttribute(this.lifeAttr, 2).setUsage(THREE.DynamicDrawUsage);
    this.aStr = new THREE.BufferAttribute(this.strength, 1).setUsage(THREE.DynamicDrawUsage);
    geo.setAttribute('position', this.aPos);
    geo.setAttribute('uv', this.aUv);
    geo.setAttribute('aTint', this.aTint);
    geo.setAttribute('aLife', this.aLife);
    geo.setAttribute('aStrength', this.aStr);
    geo.setIndex(new THREE.BufferAttribute(index, 1));
    this.geo = geo;

    this.uniforms = { uTime: { value: 0 }, uMap: { value: texture || null } };
    this.material = new THREE.ShaderMaterial({
      uniforms: this.uniforms,
      vertexShader: DECAL_VERT,
      fragmentShader: DECAL_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      blending: THREE.MultiplyBlending,
      // three warns (once per draw) unless multiply blending is told the
      // fragment colour is already premultiplied; the decal shader outputs
      // colour * alpha, so this is simply declaring what it already does.
      premultipliedAlpha: true,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -3,
      polygonOffsetUnits: -6,
      toneMapped: false,
    });
    this.material.name = 'fx:decal:' + name;

    this.mesh = new THREE.Mesh(geo, this.material);
    this.mesh.name = 'fx:decals:' + name;
    this.mesh.frustumCulled = false;   // positions churn; a stale sphere pops
    this.mesh.matrixAutoUpdate = false;
    this.mesh.renderOrder = renderOrder;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;

    this.head = 0;      // next slot to write
    this.tail = 0;      // oldest live slot
    this.live = 0;
    this.dirty = false;
  }

  /** Claim the next slot, evicting the oldest if the ring is full. */
  _claim(now) {
    const slot = this.head;
    this.head = (this.head + 1) % this.capacity;
    if (this.live === this.capacity) {
      // Full: the slot we just took *was* the oldest, so the tail follows.
      this.tail = this.head;
    } else {
      this.live++;
    }
    this.expiry[slot] = now + this.life;
    return slot;
  }

  /**
   * Write one quad. Corners must be given in winding order (0,1,2,3) so the
   * two triangles do not fold; `u0..v1` is the UV rect to sample.
   */
  write(slot, p0, p1, p2, p3, u0, v0, u1, v1, tr, tg, tb, birth, strength) {
    const i = slot * 12, j = slot * 8, k = slot * 4;
    const P = this.pos;
    P[i] = p0.x; P[i + 1] = p0.y; P[i + 2] = p0.z;
    P[i + 3] = p1.x; P[i + 4] = p1.y; P[i + 5] = p1.z;
    P[i + 6] = p2.x; P[i + 7] = p2.y; P[i + 8] = p2.z;
    P[i + 9] = p3.x; P[i + 10] = p3.y; P[i + 11] = p3.z;

    const U = this.uv;
    U[j] = u0; U[j + 1] = v0;
    U[j + 2] = u1; U[j + 3] = v0;
    U[j + 4] = u1; U[j + 5] = v1;
    U[j + 6] = u0; U[j + 7] = v1;

    const T = this.tint, L = this.lifeAttr, S = this.strength;
    for (let n = 0; n < 4; n++) {
      T[i + n * 3] = tr; T[i + n * 3 + 1] = tg; T[i + n * 3 + 2] = tb;
      L[j + n * 2] = birth; L[j + n * 2 + 1] = this.life;
      S[k + n] = strength;
    }
    this.dirty = true;
  }

  /** Collapse a quad to zero area so it costs no fill once it has faded. */
  _collapse(slot) {
    const i = slot * 12, P = this.pos;
    const x = P[i], y = P[i + 1], z = P[i + 2];
    for (let n = 1; n < 4; n++) {
      P[i + n * 3] = x; P[i + n * 3 + 1] = y; P[i + n * 3 + 2] = z;
    }
    this.strength[slot * 4] = 0;
    this.strength[slot * 4 + 1] = 0;
    this.strength[slot * 4 + 2] = 0;
    this.strength[slot * 4 + 3] = 0;
    this.dirty = true;
  }

  update(now) {
    this.uniforms.uTime.value = now;
    // Uniform lifetime ⇒ the ring is already sorted by expiry.
    let guard = this.capacity;
    while (this.live > 0 && this.expiry[this.tail] <= now && guard-- > 0) {
      this._collapse(this.tail);
      this.tail = (this.tail + 1) % this.capacity;
      this.live--;
    }
    if (this.dirty) {
      this.aPos.needsUpdate = true;
      this.aUv.needsUpdate = true;
      this.aTint.needsUpdate = true;
      this.aLife.needsUpdate = true;
      this.aStr.needsUpdate = true;
      this.dirty = false;
    }
  }

  clear() {
    for (let q = 0; q < this.capacity; q++) this._collapse(q);
    this.head = 0; this.tail = 0; this.live = 0;
  }

  dispose() {
    this.geo.dispose();
    this.material.dispose();
    if (this.mesh.parent) this.mesh.parent.remove(this.mesh);
  }
}

// ---------------------------------------------------------------------------
// HEAT SHIMMER — a warm ripple card that sits in the exhaust wake
// ---------------------------------------------------------------------------

const HEAT_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}
`;

const HEAT_FRAG = /* glsl */ `
uniform float uTime;
uniform float uStrength;
uniform vec3 uWarm;
uniform vec3 uCool;
varying vec2 vUv;

// Two counter-drifting wave trains beaten against each other. A single sine is
// a curtain; two at incommensurate speeds is convection.
float band( vec2 p, float t ) {
  float a = sin( p.y * 15.0 - t * 8.5 + sin( p.x * 7.0 + t * 2.2 ) * 1.5 );
  float b = sin( p.y * 23.0 - t * 12.0 - sin( p.x * 4.3 - t * 1.7 ) * 1.1 );
  return a * 0.6 + b * 0.4;
}

void main() {
  vec2 p = vUv * 2.0 - 1.0;
  float r = length( vec2( p.x * 0.82, p.y ) );
  float mask = smoothstep( 1.05, 0.10, r );
  // Rising column: hotter and tighter at the bottom, spreading as it climbs.
  float rise = smoothstep( -1.0, 0.9, p.y );
  float w = band( vec2( p.x, vUv.y - uTime * 0.35 ), uTime );
  float a = mask * ( 0.5 + 0.5 * w ) * uStrength * mix( 0.30, 0.09, rise );
  vec3 col = mix( uWarm, uCool, rise * 0.8 );
  gl_FragColor = vec4( col * a, a );
}
`;

// ---------------------------------------------------------------------------
// RADIAL FLASH — the takedown / powerplay whiteout, warm and never pure white
// ---------------------------------------------------------------------------

const FLASH_VERT = /* glsl */ `
varying vec2 vUv;
void main() {
  vUv = uv;
  gl_Position = vec4( position.xy, 0.0, 1.0 );
}
`;

const FLASH_FRAG = /* glsl */ `
uniform float uStrength;
uniform float uAspect;
uniform vec2 uCenter;
uniform vec3 uHot;
uniform vec3 uEdge;
varying vec2 vUv;

void main() {
  vec2 p = ( vUv * 2.0 - 1.0 );
  vec2 d = vec2( ( p.x - uCenter.x ) * uAspect, p.y - uCenter.y );
  float r = length( d );
  // Core bloom.
  float core = exp( -r * r * 2.2 );
  // Radial spokes: 22 of them, softened toward the centre so it reads as a
  // burst of light rather than a bicycle wheel.
  float ang = atan( d.y, d.x );
  float spokes = 0.5 + 0.5 * sin( ang * 22.0 );
  spokes = pow( spokes, 2.5 ) * smoothstep( 0.06, 0.7, r ) * exp( -r * 1.5 );
  float wash = 0.34 * smoothstep( 1.7, 0.0, r );
  float a = clamp( ( core * 1.15 + spokes * 0.55 + wash ) * uStrength, 0.0, 1.0 );
  vec3 col = mix( uEdge, uHot, clamp( core + spokes * 0.5, 0.0, 1.0 ) );
  gl_FragColor = vec4( col * a, a );
}
`;

// ---------------------------------------------------------------------------
// BIRDS — a scatter flock, pooled, flapping in the vertex shader
// ---------------------------------------------------------------------------

const BIRD_VERT = /* glsl */ `
attribute float aPhase;
attribute float aFlapAmp;
uniform float uTime;
varying float vShade;
void main() {
  vec3 p = position;
  // |x| is the normalised distance out along the wing; squaring it makes the
  // tip travel far while the shoulder barely moves, which is what a wingbeat
  // actually looks like.
  float span = abs( p.x );
  float beat = sin( uTime * 11.0 + aPhase );
  p.y += span * span * beat * aFlapAmp;
  p.z -= span * span * abs( beat ) * aFlapAmp * 0.22;
  // Shade the up-stroke darker: the underside turns away from the sky.
  vShade = 0.5 + 0.5 * beat;
  vec4 world = instanceMatrix * vec4( p, 1.0 );
  gl_Position = projectionMatrix * modelViewMatrix * world;
}
`;

const BIRD_FRAG = /* glsl */ `
uniform vec3 uInk;
uniform vec3 uWarm;
varying float vShade;
void main() {
  // Never a black cut-out against the sky: the lit stroke goes warm.
  vec3 col = mix( uInk, uWarm, vShade * 0.45 );
  gl_FragColor = vec4( col, 1.0 );
}
`;

/** Two triangles meeting at the body — the classic painted-bird glyph. */
function makeBirdGeometry() {
  const g = new THREE.BufferGeometry();
  const s = 0.30;
  const pos = new Float32Array([
    // left wing
    0, 0, 0.10 * s, -1.55 * s, 0.05 * s, -0.10 * s, 0, 0, -0.34 * s,
    // right wing
    0, 0, 0.10 * s, 0, 0, -0.34 * s, 1.55 * s, 0.05 * s, -0.10 * s,
  ]);
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  return g;
}

// ---------------------------------------------------------------------------
// Per-vehicle tracking state
// ---------------------------------------------------------------------------

function makeWheelState() {
  return {
    valid: false,
    px: 0, py: 0, pz: 0,           // last contact point
    trailAcc: 0,                    // metres since last trail particle
    markAcc: 0,                     // metres since last ribbon cross-section
    stripOn: false,                 // is a ribbon currently being extruded
    ribbonV: 0,                     // running UV distance along the ribbon
    lx: 0, ly: 0, lz: 0,            // previous ribbon left corner
    rx: 0, ry: 0, rz: 0,            // previous ribbon right corner
    burnAcc: 0,                     // seconds of stationary spin
    splashAcc: 0,
    surface: SURFACE.ASPHALT,
  };
}

function makeTracker(vehicle) {
  const wheels = [];
  for (let i = 0; i < 4; i++) wheels.push(makeWheelState());
  return {
    vehicle,
    wheels,
    seen: 0,
    prevX: 0, prevY: 0, prevZ: 0, prevValid: false,
    boosting: false,
    boostT: 0,
    ringAcc: 0,
    flameAcc: 0,
    heat: 0,                       // 0..1 shimmer strength
    heatSlot: -1,
    wakeAcc: 0,
    devilAcc: 0,
    canopyCool: 0,
    birdCell: -1,
    scrapeT: 0,
    skidLevel: 0,
    gravelLevel: 0,
    sprayLevel: 0,
    airTime: 0,
    wasAir: false,
  };
}

// ---------------------------------------------------------------------------

export class FXDirector {
  /**
   * @param {object} o
   * @param {THREE.Scene}  o.scene
   * @param {object}      [o.particles]  ParticleSystem
   * @param {object}      [o.audio]      AudioEngine
   * @param {object}      [o.postfx]     PostFX
   * @param {object}      [o.world]      World (ground queries + water + props)
   * @param {THREE.Camera|object} [o.camera]  render camera, or a ChaseCamera
   * @param {string}      [o.quality]
   * @param {string|number} [o.seed]
   */
  constructor({
    scene, particles, audio, postfx, world, camera,
    quality, seed = 'fx-director',
  } = {}) {
    this.scene = scene || null;
    this.particles = particles || null;
    this.audio = audio || null;
    this.postfx = postfx || null;
    this.world = world || null;
    this.camera = camera || null;
    this.quality = quality || Settings.qualityTier();

    this.rng = makeRng(seed);
    this.enabled = true;

    /** Real (unscaled) seconds since construction — drives decal fades. */
    this.time = 0;
    /**
     * Slow-motion factor the director is requesting. `main.js` owns dt, so this
     * is published rather than imposed: it is written to `state.timeScale` and
     * broadcast on the bus, and any host that honours it gets the takedown
     * slow-mo for free.
     */
    this.timeScale = 1;
    this._slowTarget = 1;
    this._slowHold = 0;
    this._slowRelease = 0;

    this._flashStrength = 0;
    this._flashDecay = 3.4;
    this._shakeAmp = 0;
    this._shakeTime = 0;
    this._shakeFreq = 26;
    this._impactPush = 0;
    this._boostPush = 0;
    this._speedPush = 0;

    this._trackers = [];
    this._vehicles = [];
    this._extraVehicles = [];

    this._density = clamp(Number(Settings.get('particleDensity', 1)) || 1, 0.05, 2);
    this._shakeScale = clamp(Number(Settings.get('cameraShake', 1)) || 0, 0, 2);
    this._applyBudget();

    this.root = new THREE.Group();
    this.root.name = 'FXDirector';
    this.root.matrixAutoUpdate = false;
    if (this.scene) this.scene.add(this.root);

    this._buildDecals();
    this._buildHeat();
    this._buildFlash();
    this._buildBirds();

    // Fallback camera shake bookkeeping — see _applyShake().
    this._shakeOff = new THREE.Vector3();
    this._shakeLast = new THREE.Vector3();
    this._shakeCamMark = new THREE.Vector3();
    this._shakeOwned = false;

    this._unsub = [];
    this._bind();
  }

  // -- setup ----------------------------------------------------------------

  _applyBudget() {
    const b = budget();
    this._decalMax = Math.max(24, b.decalMax || 96);
    // A drift lays roughly two metres of ribbon per metre travelled (two to
    // four wheels marking at once), so the pool has to be many times the
    // nominal "decal" count or a single corner eats the whole budget.
    this._skidQuads = Math.round(this._decalMax * 14);
    this._stampQuads = Math.max(16, this._decalMax >> 1);
    this._decalLife = Settings.atLeast('high') ? 26 : 15;
    // Rate scaling is gentler than the particle system's own density scaling,
    // because that already thins each burst — thinning twice empties the frame.
    this._rate = 0.55 + 0.45 * Math.min(1, this._density);
    this._maxTracked = Settings.atLeast('medium') ? 8 : 4;
  }

  _tex(name) {
    try {
      const t = Tex.get(name);
      return t || null;
    } catch (err) {
      console.warn('[fx] texture "' + name + '" unavailable:', err.message);
      return null;
    }
  }

  _buildDecals() {
    this.skidPool = new DecalPool({
      capacity: this._skidQuads,
      texture: this._tex('skidDecal'),
      life: this._decalLife,
      name: 'skid',
      renderOrder: -4,
    });
    this.stampPool = new DecalPool({
      capacity: this._stampQuads,
      texture: this._tex('crackDecal'),
      life: this._decalLife * 1.5,
      name: 'stamp',
      renderOrder: -3,
    });
    this.root.add(this.skidPool.mesh);
    this.root.add(this.stampPool.mesh);
  }

  _buildHeat() {
    const preset = TIME_OF_DAY[DEFAULT_TIME_OF_DAY];
    this._heatUniforms = {
      uTime: { value: 0 },
      uStrength: { value: 0 },
      uWarm: { value: COL.sunWarm.clone().lerp(preset.hazeColor, 0.3) },
      uCool: { value: COL.boostMid.clone().lerp(COL.smokeLight, 0.55) },
    };
    this._heatMat = new THREE.ShaderMaterial({
      uniforms: this._heatUniforms,
      vertexShader: HEAT_VERT,
      fragmentShader: HEAT_FRAG,
      transparent: true,
      depthTest: true,
      depthWrite: false,
      side: THREE.DoubleSide,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      toneMapped: true,
    });
    this._heatMat.name = 'fx:heatShimmer';
    this._heatGeo = new THREE.PlaneGeometry(1, 1, 1, 1);

    this._heatCards = [];
    const n = Settings.atLeast('medium') ? 4 : 2;
    for (let i = 0; i < n; i++) {
      const m = new THREE.Mesh(this._heatGeo, this._heatMat);
      m.name = 'fx:heat' + i;
      m.frustumCulled = false;
      m.visible = false;
      m.renderOrder = 5;
      this.root.add(m);
      this._heatCards.push({ mesh: m, owner: null, strength: 0 });
    }
  }

  _buildFlash() {
    this._flashUniforms = {
      uStrength: { value: 0 },
      uAspect: { value: 1.78 },
      uCenter: { value: new THREE.Vector2(0, 0) },
      // Warm cream, never #fff — commandment 1 applies to a flash most of all,
      // because a full-frame pure white is the one place the eye can measure it.
      uHot: { value: COL.sunCore.clone().lerp(COL.paper, 0.25) },
      uEdge: { value: COL.sunsetRose.clone().lerp(COL.sunWarm, 0.5) },
    };
    this._flashMat = new THREE.ShaderMaterial({
      uniforms: this._flashUniforms,
      vertexShader: FLASH_VERT,
      fragmentShader: FLASH_FRAG,
      transparent: true,
      depthTest: false,
      depthWrite: false,
      blending: THREE.CustomBlending,
      blendSrc: THREE.OneFactor,
      blendDst: THREE.OneMinusSrcAlphaFactor,
      toneMapped: true,
    });
    this._flashMat.name = 'fx:flash';
    this._flashGeo = new THREE.PlaneGeometry(2, 2);
    this._flashMesh = new THREE.Mesh(this._flashGeo, this._flashMat);
    this._flashMesh.name = 'fx:flashQuad';
    this._flashMesh.frustumCulled = false;
    this._flashMesh.matrixAutoUpdate = false;
    this._flashMesh.renderOrder = 9000;
    this._flashMesh.visible = false;
    this.root.add(this._flashMesh);
  }

  _buildBirds() {
    this._birdCount = Settings.atLeast('medium') ? 28 : 12;
    this._birdGeo = makeBirdGeometry();
    this._birdUniforms = {
      uTime: { value: 0 },
      uInk: { value: COL.inkMid.clone().lerp(COL.shadowTint, 0.35) },
      uWarm: { value: COL.sunWarm.clone().lerp(COL.wallOchre, 0.35) },
    };
    this._birdMat = new THREE.ShaderMaterial({
      uniforms: this._birdUniforms,
      vertexShader: BIRD_VERT,
      fragmentShader: BIRD_FRAG,
      side: THREE.DoubleSide,
      transparent: false,
      toneMapped: true,
    });
    this._birdMat.name = 'fx:birds';

    this._birds = new THREE.InstancedMesh(this._birdGeo, this._birdMat, this._birdCount);
    this._birds.name = 'fx:birdFlock';
    this._birds.frustumCulled = false;
    this._birds.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this._birds.count = this._birdCount;

    const phase = new Float32Array(this._birdCount);
    const amp = new Float32Array(this._birdCount);
    for (let i = 0; i < this._birdCount; i++) {
      phase[i] = this.rng.range(0, Math.PI * 2);
      amp[i] = this.rng.range(0.42, 0.72);
    }
    this._birdGeo.setAttribute('aPhase', new THREE.InstancedBufferAttribute(phase, 1));
    this._birdGeo.setAttribute('aFlapAmp', new THREE.InstancedBufferAttribute(amp, 1));

    // Pre-sized flat state arrays: pos(3), vel(3), life, age.
    this._birdState = new Float32Array(this._birdCount * 8);
    this._birdAlive = new Uint8Array(this._birdCount);
    this._birdNext = 0;
    this._birdMat4 = new THREE.Matrix4();
    this._birdQuat = new THREE.Quaternion();
    this._birdScale = new THREE.Vector3(1, 1, 1);
    // Park every instance at zero scale so nothing shows before a scatter.
    this._birdMat4.makeScale(0, 0, 0);
    for (let i = 0; i < this._birdCount; i++) this._birds.setMatrixAt(i, this._birdMat4);
    this._birds.instanceMatrix.needsUpdate = true;
    this.root.add(this._birds);
  }

  _bind() {
    const on = (name, fn) => this._unsub.push(bus.on(name, fn));
    on(EV.CAR_IMPACT, (p) => this.onImpact(p));
    on(EV.CAR_SCRAPE, (p) => this.onScrape(p));
    on(EV.CAR_LANDED, (p) => this.onLanded(p));
    on(EV.CAR_AIRBORNE, (p) => this.onAirborne(p));
    on(EV.CAR_RESET, (p) => this.onReset(p));
    on(EV.CAR_WRECKED, (p) => this.onWrecked(p));
    on(EV.PROP_DESTROYED, (p) => this.onPropDestroyed(p));
    on(EV.TAKEDOWN, (p) => this.onTakedown(p));
    on(EV.NEAR_MISS, (p) => this.onNearMiss(p));
    on(EV.BOOST_START, (p) => this.onBoostStart(p));
    on(EV.BOOST_END, (p) => this.onBoostEnd(p));
    on(EV.POWERPLAY_FIRED, (p) => this.onPowerplayFired(p));
    on(EV.SPLASH, (p) => this.onSplash(p));
    on(EV.QUALITY_CHANGED, () => {
      this.quality = Settings.qualityTier();
      this._density = clamp(Number(Settings.get('particleDensity', 1)) || 1, 0.05, 2);
      this._shakeScale = clamp(Number(Settings.get('cameraShake', 1)) || 0, 0, 2);
      this._applyBudget();
    });
  }

  // -- small guarded helpers ------------------------------------------------

  _emit(kind, o) {
    // Impact shockwave rings are OFF. They punch an orange halo over the world
    // every time you clip a prop, which reads as a HUD element that escaped
    // into the scene rather than as painted FX, and it is pure noise in a game
    // about pottering round an island. Gated here rather than at the six call
    // sites so it cannot come back one emitter at a time; every other impact
    // effect — chips, dust, sparks, embers, screen punch — is untouched.
    if (kind === 'shockwave') return;
    const p = this.particles;
    if (!p || !p.emit) return;
    try { p.emit(kind, o); } catch (err) { console.error('[fx] emit failed', err); }
  }

  _play(name, x, y, z, volume, rate) {
    const a = this.audio;
    if (!a || !a.play) return;
    _sndPos.set(x, y, z);
    try {
      a.play(name, { position: _sndPos, volume: volume === undefined ? 1 : volume, rate });
    } catch (err) { console.error('[fx] audio failed', err); }
  }

  _loop(name, level, param) {
    const a = this.audio;
    if (!a || !a.setLoop) return;
    try { a.setLoop(name, level, param === undefined ? undefined : { param }); } catch { /* voice absent */ }
  }

  /** Ground under a point. Always fills `_hit`; never fails. */
  _ground(x, z, out) {
    const w = this.world;
    if (w && w.sampleGround) {
      try {
        w.sampleGround(x, z, out);
        return out;
      } catch (err) { console.error('[fx] sampleGround threw', err); }
    }
    out.hit = true;
    out.point.set(x, 0, z);
    out.normal.set(0, 1, 0);
    out.surface = SURFACE.ASPHALT;
    return out;
  }

  _surfaceProps(surface) {
    const w = this.world;
    if (w && w.surfaceProps) {
      const p = w.surfaceProps(surface);
      if (p) return p;
    }
    return null;
  }

  _waterY(x, z) {
    const w = this.world;
    if (w && w.waterHeightAt) {
      const y = w.waterHeightAt(x, z);
      return Number.isFinite(y) ? y : -Infinity;
    }
    return -Infinity;
  }

  // -- public triggers ------------------------------------------------------

  /** Ask for camera shake. Routed to a ChaseCamera when one exists. */
  shake(strength, seconds = 0.35) {
    const s = clamp(strength, 0, 3) * this._shakeScale;
    if (s <= 0) return;
    this._shakeAmp = Math.max(this._shakeAmp, s);
    this._shakeTime = Math.max(this._shakeTime, seconds);
    const cam = this._chase;
    if (cam && cam.shake) {
      try { cam.shake(s, seconds * 1000); } catch { /* camera busy */ }
    }
  }

  /** Ask the host for slow motion. `hold` at `scale`, then ease back. */
  slowmo(scale, hold = 0.4, release = 0.35) {
    this._slowTarget = clamp(scale, 0.02, 1);
    this._slowHold = Math.max(this._slowHold, hold);
    this._slowRelease = Math.max(0.05, release);
    this.timeScale = this._slowTarget;
  }

  /** Fire the radial flash, optionally centred on a world point. */
  flash(strength, worldPoint, decay = 3.4) {
    this._flashStrength = Math.max(this._flashStrength, clamp01(strength));
    this._flashDecay = decay;
    if (worldPoint) {
      this._flashAt = this._flashAt || new THREE.Vector3();
      this._flashAt.copy(worldPoint);
      this._flashHasPoint = true;
    } else {
      this._flashHasPoint = false;
    }
  }

  /** Punch the post chain. Survives main.js's own damping for a few frames. */
  punch(amount) {
    this._impactPush = Math.max(this._impactPush, clamp01(amount));
  }

  /** Register a vehicle the host does not expose through `state`. */
  addVehicle(v) {
    if (v && this._extraVehicles.indexOf(v) < 0) this._extraVehicles.push(v);
  }

  removeVehicle(v) {
    const i = this._extraVehicles.indexOf(v);
    if (i >= 0) this._extraVehicles.splice(i, 1);
    const t = this._trackers.findIndex((x) => x.vehicle === v);
    if (t >= 0) this._trackers.splice(t, 1);
  }

  /** Scatter a flock away from a point. */
  scatterBirds(x, y, z, dx, dz, n = 7) {
    if (!this._birds) return;
    const S = this._birdState;
    const len = Math.hypot(dx, dz) || 1;
    const ax = dx / len, az = dz / len;
    const count = Math.min(n, this._birdCount);
    for (let i = 0; i < count; i++) {
      const slot = this._birdNext;
      this._birdNext = (this._birdNext + 1) % this._birdCount;
      const k = slot * 8;
      const spread = this.rng.range(-2.4, 2.4);
      S[k] = x + ax * this.rng.range(-1.5, 1.5) - az * spread;
      S[k + 1] = y + this.rng.range(0.3, 1.8);
      S[k + 2] = z + az * this.rng.range(-1.5, 1.5) + ax * spread;
      // Away from the disturbance, climbing hard at first.
      const sp = this.rng.range(7.5, 12.5);
      S[k + 3] = ax * sp + this.rng.gauss(0, 2.4);
      S[k + 4] = this.rng.range(4.5, 8.0);
      S[k + 5] = az * sp + this.rng.gauss(0, 2.4);
      S[k + 6] = this.rng.range(4.2, 6.4);
      S[k + 7] = 0;
      this._birdAlive[slot] = 1;
    }
    if (this.audio && this.audio.play) this._play('seagull', x, y + 2, z, 0.5);
  }

  // -- event handlers -------------------------------------------------------

  onImpact(p) {
    if (!p || !this.enabled) return;
    const pt = p.point;
    if (!pt) return;
    const sev = clamp01(p.severity !== undefined
      ? p.severity
      : (p.speed || 0) / 34);
    const spd = p.speed || 0;
    const n = p.normal;
    const nx = n ? n.x : 0, ny = n ? n.y : 0.2, nz = n ? n.z : 1;

    // --- sparks: thrown ALONG the wall, not out of it. A scrape flings its
    // shower down the tangent of contact; spraying along the normal is the
    // classic wrong-looking firework.
    _oDir.set(nx, ny, nz).normalize();
    const vv = p.vehicle && p.vehicle.velocity;
    if (vv) {
      _vel.copy(vv);
      const dot = _vel.dot(_oDir);
      _vel.addScaledVector(_oDir, -dot);        // tangent component
      if (_vel.lengthSq() > 0.5) _oDir.copy(_vel).normalize().addScaledVector(UP, 0.35).normalize();
    }
    const sparkN = Math.round((6 + sev * 26) * this._rate);
    if (sparkN > 0) {
      const o = eo(pt.x, pt.y, pt.z);
      o.direction = _oDir;
      o.count = sparkN;
      o.speed = 6 + spd * 0.55;
      o.spread = 0.55 + sev * 0.4;
      o.groundY = pt.y - 1.1;
      this._emit(sev > 0.5 ? 'hotSparks' : 'sparks', o);
    }

    // --- the body of the hit
    if (sev > 0.16) {
      const o = eo(pt.x, pt.y, pt.z);
      o.count = Math.round((4 + sev * 12) * this._rate);
      o.direction = _oDir;
      o.speed = 5 + sev * 12;
      o.scale = 0.8 + sev * 0.9;
      this._emit('impactPuff', o);
    }
    if (sev > 0.34) {
      this._ground(pt.x, pt.z, _hit);
      const o = eo(pt.x, _hit.point.y + 0.06, pt.z);
      o.count = 1;
      o.scale = 0.35 + sev * 0.85;
      o.color = COL.sunWarm;
      this._emit('shockwave', o);

      const d = eo(pt.x, pt.y, pt.z);
      d.count = Math.round((3 + sev * 9) * this._rate);
      d.direction = _oDir;
      d.speed = 4 + sev * 11;
      this._emit('debrisChunk', d);

      // A hard hit leaves a mark on the ground under it.
      this._stamp(pt.x, _hit.point.y, pt.z, _hit.normal,
        1.4 + sev * 2.6, 0.34 + sev * 0.3, 0.52, 0.46, 0.52);
    }

    this.punch(0.22 + sev * 0.78);
    this.shake(0.25 + sev * 1.35, 0.20 + sev * 0.42);
    if (sev > 0.72) this.flash(0.20 + (sev - 0.72) * 0.8, pt, 5.0);

    const name = sev > 0.62 ? 'impactHeavy' : sev > 0.3 ? 'impactMedium' : 'impactLight';
    this._play(name, pt.x, pt.y, pt.z, clamp01(0.35 + sev * 0.65));
    if (sev > 0.55) this._play('crunch', pt.x, pt.y, pt.z, clamp01(sev));
  }

  onScrape(p) {
    if (!p || !this.enabled) return;
    const pt = p.point;
    if (!pt) return;
    const t = this._trackerFor(p.vehicle);
    if (t) t.scrapeT = 0.16;
    const strength = clamp01(p.severity !== undefined ? p.severity : (p.speed || 0) / 40);

    _oDir.set(0, 0.25, 0);
    const vv = p.vehicle && p.vehicle.velocity;
    if (vv && vv.lengthSq() > 1) _oDir.copy(vv).normalize().multiplyScalar(-1).addScaledVector(UP, 0.45).normalize();
    const o = eo(pt.x, pt.y, pt.z);
    o.direction = _oDir;
    o.count = Math.round((3 + strength * 9) * this._rate);
    o.speed = 5 + strength * 16;
    o.spread = 0.5;
    o.groundY = pt.y - 1.2;
    this._emit('sparks', o);
    this._impactPush = Math.max(this._impactPush, 0.06 + strength * 0.14);
  }

  onLanded(p) {
    if (!p || !this.enabled) return;
    const v = p.vehicle;
    const pt = p.point || (v && v.position);
    if (!pt) return;
    const air = p.airTime || 0;
    const hard = p.hard || air > 0.85;
    const mag = clamp01(air / 1.8) * (hard ? 1 : 0.5);

    this._ground(pt.x, pt.z, _hit);
    const gy = _hit.point.y;
    const sp = this._surfaceProps(_hit.surface);
    const dust = sp ? sp.dustColor : COL.dust;

    const o = eo(pt.x, gy + 0.12, pt.z);
    o.count = Math.round((6 + mag * 16) * this._rate);
    o.direction = UP;
    o.speed = 3.5 + mag * 8;
    o.spread = 1.5;
    o.scale = 0.85 + mag * 0.8;
    o.color = dust;
    this._emit('impactPuff', o);

    // Ring only on genuinely big air, and quietly. At the old 0.25 threshold
    // every kerb hop and spawn drop stamped a huge warm ring on the road —
    // they read as glowing arcs painted on the asphalt, exactly the kind of
    // shout a zen drive does not want.
    if (mag > 0.55) {
      const r = eo(pt.x, gy + 0.05, pt.z);
      r.count = 1;
      r.scale = 0.2 + mag * 0.35;
      r.color = dust;
      this._emit('shockwave', r);
    }
    if (_hit.surface === SURFACE.DIRT || _hit.surface === SURFACE.SAND ||
        _hit.surface === SURFACE.GRASS) {
      const d = eo(pt.x, gy + 0.1, pt.z);
      d.count = Math.round((5 + mag * 14) * this._rate);
      d.direction = UP;
      d.speed = 4 + mag * 8;
      d.spread = 1.3;
      d.color = dust;
      this._emit(_hit.surface === SURFACE.GRASS ? 'grassClipping' : 'dirtSpray', d);
    }

    this.punch(0.10 + mag * 0.5);
    this.shake(0.25 + mag * 1.0, 0.18 + mag * 0.25);
    this._play('landing', pt.x, gy, pt.z, clamp01(0.3 + mag * 0.7));

    // Landing on the nose gouges the surface — a short, wide, faint mark.
    if (mag > 0.3 && v && v.wheels) this._landingScuff(v, gy, mag);
  }

  onAirborne(p) {
    if (!p || !this.enabled) return;
    const v = p.vehicle;
    if (!v || !v.position) return;
    const sp = p.speed || v.speed || 0;
    if (sp > 16) this._play('whoosh', v.position.x, v.position.y, v.position.z, clamp01(sp / 60));
  }

  onReset(p) {
    const t = p && this._trackerFor(p.vehicle);
    if (!t) return;
    for (let i = 0; i < t.wheels.length; i++) {
      const w = t.wheels[i];
      w.valid = false; w.stripOn = false; w.trailAcc = 0; w.markAcc = 0;
    }
    t.prevValid = false;
    t.boosting = false;
    t.heat = 0;
  }

  onWrecked(p) {
    if (!p || !this.enabled) return;
    const v = p.vehicle;
    const pt = (p.point) || (v && v.position);
    if (!pt) return;
    const o = eo(pt.x, pt.y + 0.6, pt.z);
    o.count = Math.round(22 * this._rate);
    o.direction = UP;
    o.speed = 6;
    o.spread = 1.3;
    o.scale = 1.6;
    this._emit('impactPuff', o);
    const s = eo(pt.x, pt.y + 0.5, pt.z);
    s.count = Math.round(26 * this._rate);
    s.speed = 13;
    s.spread = 1.5;
    this._emit('hotSparks', s);
    const e = eo(pt.x, pt.y + 0.9, pt.z);
    e.count = Math.round(14 * this._rate);
    e.radius = 1.4;
    this._emit('emberRise', e);
    this.punch(0.85);
    this.shake(1.5, 0.7);
    this.flash(0.4, pt, 4.2);
    this._play('impactHeavy', pt.x, pt.y, pt.z, 1);
  }

  onPropDestroyed(p) {
    if (!p || !this.enabled) return;
    const pt = p.point;
    if (!pt) return;
    const def = PROP_FX[p.kind] || PROP_FX_FALLBACK;
    const mass = p.mass || 40;
    const power = clamp(Math.sqrt(mass / 40), 0.55, 3.2);
    const rate = this._rate;

    this._ground(pt.x, pt.z, _hit);
    const gy = _hit.point.y;
    const sp = this._surfaceProps(_hit.surface);

    // --- the family debris
    let o = eo(pt.x, pt.y, pt.z);
    o.count = Math.round(def.n * rate * power);
    o.direction = UP;
    o.speed = 4.5 + power * 3.5;
    o.spread = 1.45;
    o.scale = 0.85 + power * 0.25;
    this._emit(def.chips, o);

    // --- the kind-specific accent
    if (def.produce) {
      for (let i = 0; i < 5; i++) {
        const c = eo(pt.x, pt.y + 0.2, pt.z);
        c.count = Math.round(3 * rate);
        c.direction = UP;
        c.speed = 5.5 + i * 0.7;
        c.spread = 1.4;
        c.scale = 1.5;
        c.color = PRODUCE[i % PRODUCE.length];
        c.gravity = 19;
        this._emit('debrisChunk', c);
      }
    }
    if (def.paper) {
      o = eo(pt.x, pt.y + 0.4, pt.z);
      o.count = Math.round(def.paper * rate);
      o.direction = UP;
      o.speed = 3.5 + power;
      o.spread = 1.5;
      this._emit('paperScrap', o);
    }
    if (def.spray) {
      o = eo(pt.x, pt.y + 0.2, pt.z);
      o.count = Math.round(def.spray * rate);
      o.direction = UP;
      o.speed = 5 + power * 3;
      o.spread = 1.35;
      this._emit('waterSpray', o);
      o = eo(pt.x, gy + 0.04, pt.z);
      o.count = 1;
      o.scale = 0.7 + power * 0.5;
      this._emit('splashRing', o);
    }
    if (def.sparks) {
      o = eo(pt.x, pt.y + 0.3, pt.z);
      o.count = Math.round(def.sparks * rate);
      o.speed = 9 + power * 3;
      o.spread = 1.3;
      o.groundY = gy;
      this._emit('hotSparks', o);
    }
    if (def.leaves) {
      o = eo(pt.x, pt.y + 0.4, pt.z);
      o.count = Math.round(def.leaves * rate);
      o.direction = UP;
      o.speed = 2.6;
      o.spread = 1.5;
      this._emit('leaf', o);
    }
    if (def.embers) {
      o = eo(pt.x, pt.y + 0.3, pt.z);
      o.count = Math.round(def.embers * rate);
      o.radius = 0.5;
      this._emit('emberRise', o);
    }

    // --- dust: the thing that sells a break as WEIGHT rather than confetti
    if (def.dust > 0) {
      o = eo(pt.x, gy + 0.15, pt.z);
      o.count = Math.round(6 * def.dust * rate * power);
      o.direction = UP;
      o.speed = 3.2 + power * 2;
      o.spread = 1.5;
      o.scale = 0.9 + def.dust * 0.5;
      if (sp) o.color = sp.dustColor;
      this._emit('impactPuff', o);
    }
    // --- and a ground ring, so the break has a footprint on the road
    if (def.ring > 0) {
      o = eo(pt.x, gy + 0.05, pt.z);
      o.count = 1;
      o.scale = def.ring * (0.5 + power * 0.35);
      o.color = COL.sunWarm;
      this._emit('shockwave', o);
    }

    this._stamp(pt.x, gy, pt.z, _hit.normal,
      1.1 + power * 1.5, 0.22 + power * 0.12, 0.58, 0.52, 0.56);

    this.punch(clamp01(0.08 + power * 0.16));
    this.shake(0.2 + power * 0.5, 0.16 + power * 0.1);
    if (def.sfx) this._play(def.sfx, pt.x, pt.y, pt.z, clamp01(0.4 + power * 0.25));
  }

  onTakedown(p) {
    if (!p || !this.enabled) return;
    const pt = p.point || (p.victim && p.victim.position);
    if (!pt) return;

    // Freeze-frame first, then slow-mo, then release. The hard stop is what
    // gives the moment its punctuation; without it a slow-mo just feels laggy.
    this.slowmo(0.06, 0.14, 0.10);
    this._slowQueue = 1;
    this._slowQueueAt = 0.14;

    this.flash(1.0, pt, 2.6);
    this.punch(1.0);
    this.shake(2.0, 0.65);

    let o = eo(pt.x, pt.y, pt.z);
    o.count = 1;
    o.scale = 1.5;
    o.color = COL.sunCore;
    this._emit('shockwave', o);

    this._ground(pt.x, pt.z, _hit);
    o = eo(pt.x, _hit.point.y + 0.06, pt.z);
    o.count = 1;
    o.scale = 2.4;
    o.color = COL.sunsetRose;
    this._emit('shockwave', o);

    o = eo(pt.x, pt.y, pt.z);
    o.count = Math.round(34 * this._rate);
    o.speed = 17;
    o.spread = 1.5;
    o.groundY = _hit.point.y;
    this._emit('hotSparks', o);

    o = eo(pt.x, pt.y, pt.z);
    o.count = Math.round(16 * this._rate);
    o.direction = UP;
    o.speed = 9;
    o.spread = 1.5;
    o.scale = 1.5;
    this._emit('impactPuff', o);

    o = eo(pt.x, pt.y + 0.2, pt.z);
    o.count = Math.round(18 * this._rate);
    o.speed = 10;
    o.spread = 1.5;
    this._emit('debrisChunk', o);

    o = eo(pt.x, pt.y + 0.5, pt.z);
    o.count = Math.round(24 * this._rate);
    o.radius = 2.0;
    this._emit('confetti', o);

    this._stamp(pt.x, _hit.point.y, pt.z, _hit.normal, 5.0, 0.5, 0.42, 0.36, 0.44);

    const cam = this._chase;
    if (cam && cam.focusOn) {
      try { cam.focusOn(p.victim || pt, 1.15); } catch { /* camera busy */ }
    }
    this._play('takedown', pt.x, pt.y, pt.z, 1);
  }

  onNearMiss(p) {
    if (!p || !this.enabled) return;
    const pt = p.point || (p.vehicle && p.vehicle.position);
    if (!pt) return;
    this._speedPush = Math.max(this._speedPush, 0.35);
    const o = eo(pt.x, pt.y + 1.0, pt.z);
    o.count = Math.round(6 * this._rate);
    o.radius = 3.5;
    this._emit('speedLine', o);
    this._play('whoosh', pt.x, pt.y, pt.z, 0.55);
  }

  onBoostStart(p) {
    if (!p || !this.enabled) return;
    const t = this._trackerFor(p.vehicle);
    const v = p.vehicle;
    if (!v || !v.position) return;
    if (t) { t.boosting = true; t.boostT = 0; }

    this._frame(v);
    // Three rings straight out of the back, staggered in scale so the burst
    // reads as one expanding shell rather than three concentric hoops.
    for (let i = 0; i < 3; i++) {
      _v0.copy(v.position).addScaledVector(_fwd, -1.9 - i * 0.55).addScaledVector(_up, 0.42);
      const o = eo(_v0.x, _v0.y, _v0.z);
      o.count = 1;
      o.direction = _oDir.copy(_fwd).multiplyScalar(-1);
      o.scale = 1.1 + i * 0.65;
      o.life = 0.34 + i * 0.06;
      this._emit('boostRing', o);
    }
    _v0.copy(v.position).addScaledVector(_fwd, -2.1);
    let o = eo(_v0.x, _v0.y + 0.4, _v0.z);
    o.count = Math.round(16 * this._rate);
    o.direction = _oDir.copy(_fwd).multiplyScalar(-1);
    o.speed = 13;
    o.spread = 0.6;
    this._emit('boostFlame', o);

    o = eo(_v0.x, _v0.y + 0.4, _v0.z);
    o.count = Math.round(10 * this._rate);
    o.direction = _oDir.copy(_fwd).multiplyScalar(-1);
    o.speed = 5;
    o.spread = 0.9;
    o.scale = 1.3;
    this._emit('exhaustPuff', o);

    o = eo(v.position.x, v.position.y + 1.1, v.position.z);
    o.count = Math.round(14 * this._rate);
    o.radius = 5.0;
    this._emit('speedLine', o);

    this._boostPush = 1;
    this._speedPush = Math.max(this._speedPush, 0.55);
    this.punch(0.34);
    this.shake(0.7, 0.30);
    this._play('boostIgnite', v.position.x, v.position.y, v.position.z, 0.9);
  }

  onBoostEnd(p) {
    const t = p && this._trackerFor(p.vehicle);
    if (t) t.boosting = false;
    const v = p && p.vehicle;
    if (!v || !v.position) return;
    this._frame(v);
    _v0.copy(v.position).addScaledVector(_fwd, -2.1).addScaledVector(_up, 0.4);
    const o = eo(_v0.x, _v0.y, _v0.z);
    o.count = Math.round(6 * this._rate);
    o.direction = _oDir.copy(_fwd).multiplyScalar(-1);
    o.speed = 3.5;
    o.scale = 1.5;
    this._emit('exhaustPuff', o);
  }

  onPowerplayFired(p) {
    if (!p || !this.enabled) return;
    const pt = p.point;
    if (!pt) return;
    this._ground(pt.x, pt.z, _hit);
    const gy = _hit.point.y;

    for (let i = 0; i < 2; i++) {
      const o = eo(pt.x, gy + 0.05 + i * 0.02, pt.z);
      o.count = 1;
      o.scale = 1.6 + i * 1.4;
      o.life = 0.5 + i * 0.2;
      o.color = i === 0 ? COL.sunCore : COL.sunsetRose;
      this._emit('shockwave', o);
    }
    let o = eo(pt.x, pt.y, pt.z);
    o.count = Math.round(30 * this._rate);
    o.direction = UP;
    o.speed = 11;
    o.spread = 1.5;
    o.scale = 2.0;
    this._emit('impactPuff', o);
    o = eo(pt.x, pt.y, pt.z);
    o.count = Math.round(26 * this._rate);
    o.direction = UP;
    o.speed = 13;
    o.spread = 1.4;
    o.scale = 1.4;
    this._emit('debrisChunk', o);
    o = eo(pt.x, pt.y + 1.5, pt.z);
    o.count = Math.round(20 * this._rate);
    o.radius = 3.0;
    this._emit('emberRise', o);

    this.flash(0.55, pt, 3.0);
    this.punch(0.9);
    this.shake(1.8, 0.9);
    this.scatterBirds(pt.x, gy + 3, pt.z, 1, 0.3, 9);
    this._play('powerplayFire', pt.x, pt.y, pt.z, 1);
  }

  onSplash(p) {
    if (!p || !this.enabled) return;
    const pt = p.point;
    if (!pt) return;
    const s = clamp(p.strength || 1, 0.1, 3);
    let o = eo(pt.x, pt.y, pt.z);
    o.count = Math.round(10 * s * this._rate);
    o.direction = UP;
    o.speed = 4 + s * 4;
    o.spread = 1.2;
    this._emit('waterSpray', o);
    o = eo(pt.x, pt.y + 0.03, pt.z);
    o.count = 1;
    o.scale = 0.6 + s * 0.5;
    this._emit('splashRing', o);
  }

  // -- decal writing --------------------------------------------------------

  /**
   * Extend (or start) a wheel's skid ribbon. The cross-section is built from
   * the *ground normal* at the contact and the wheel's travel direction, so the
   * ribbon lies on a crowned road, a banked kerb or a ramp face without any of
   * it floating.
   */
  _extendRibbon(ws, cx, cy, cz, nx, ny, nz, dx, dz, strength, surface) {
    const pool = this.skidPool;
    // Right vector = travel × normal. On a bank this leans the ribbon with the
    // camber instead of keeping it horizontal and half-buried.
    _v0.set(dx, 0, dz);
    if (_v0.lengthSq() < 1e-6) _v0.set(0, 0, 1);
    _v0.normalize();
    _v1.set(nx, ny, nz);
    if (_v1.lengthSq() < 1e-6) _v1.set(0, 1, 0);
    _v1.normalize();
    _v2.crossVectors(_v0, _v1).normalize();
    if (_v2.lengthSq() < 1e-6) _v2.set(1, 0, 0);

    const ox = _v1.x * MARK_LIFT, oy = _v1.y * MARK_LIFT, oz = _v1.z * MARK_LIFT;
    const lx = cx - _v2.x * MARK_HALF + ox;
    const ly = cy - _v2.y * MARK_HALF + oy;
    const lz = cz - _v2.z * MARK_HALF + oz;
    const rx = cx + _v2.x * MARK_HALF + ox;
    const ry = cy + _v2.y * MARK_HALF + oy;
    const rz = cz + _v2.z * MARK_HALF + oz;

    if (!ws.stripOn) {
      ws.stripOn = true;
      ws.ribbonV = 0;
      ws.lx = lx; ws.ly = ly; ws.lz = lz;
      ws.rx = rx; ws.ry = ry; ws.rz = rz;
      return;
    }

    const segLen = Math.hypot(cx - (ws.lx + ws.rx) * 0.5, cz - (ws.lz + ws.rz) * 0.5);
    const v0 = ws.ribbonV;
    // skidDecal tiles over 3 m along its length; keep texel density world-true.
    const v1 = v0 + segLen / 3.0;

    const tint = MARK_TINT[surface] || MARK_TINT_FALLBACK;
    const slot = pool._claim(this.time);
    _quad0.set(ws.lx, ws.ly, ws.lz);
    _quad1.set(ws.rx, ws.ry, ws.rz);
    _quad2.set(rx, ry, rz);
    _quad3.set(lx, ly, lz);
    pool.write(slot, _quad0, _quad1, _quad2, _quad3,
      0, v0, 1, v1, tint[0], tint[1], tint[2], this.time, strength);

    ws.ribbonV = v1;
    ws.lx = lx; ws.ly = ly; ws.lz = lz;
    ws.rx = rx; ws.ry = ry; ws.rz = rz;
  }

  /** A one-off ground stamp (scorch, crack, gouge) oriented to the surface. */
  _stamp(x, y, z, normal, size, strength, tr, tg, tb) {
    const pool = this.stampPool;
    _v1.copy(normal || UP);
    if (_v1.lengthSq() < 1e-6) _v1.set(0, 1, 0);
    _v1.normalize();
    // Any tangent will do for a blob; derive one deterministically from the
    // position so the same impact point always stamps the same way.
    const a = hash2(Math.round(x * 4), Math.round(z * 4)) * Math.PI * 2;
    _v0.set(Math.cos(a), 0, Math.sin(a));
    _v2.crossVectors(_v0, _v1).normalize();
    if (_v2.lengthSq() < 1e-6) _v2.set(1, 0, 0);
    _v0.crossVectors(_v1, _v2).normalize();

    const h = size * 0.5;
    const ox = _v1.x * MARK_LIFT, oy = _v1.y * MARK_LIFT, oz = _v1.z * MARK_LIFT;
    _quad0.set(x - _v2.x * h - _v0.x * h + ox, y - _v2.y * h - _v0.y * h + oy, z - _v2.z * h - _v0.z * h + oz);
    _quad1.set(x + _v2.x * h - _v0.x * h + ox, y + _v2.y * h - _v0.y * h + oy, z + _v2.z * h - _v0.z * h + oz);
    _quad2.set(x + _v2.x * h + _v0.x * h + ox, y + _v2.y * h + _v0.y * h + oy, z + _v2.z * h + _v0.z * h + oz);
    _quad3.set(x - _v2.x * h + _v0.x * h + ox, y - _v2.y * h + _v0.y * h + oy, z - _v2.z * h + _v0.z * h + oz);

    const slot = pool._claim(this.time);
    pool.write(slot, _quad0, _quad1, _quad2, _quad3,
      0, 0, 1, 1, tr, tg, tb, this.time, strength);
  }

  /** Four short wide scuffs where the wheels bit on a hard landing. */
  _landingScuff(v, gy, mag) {
    const wheels = v.wheels;
    for (let i = 0; i < wheels.length && i < 4; i++) {
      const w = wheels[i];
      const p = this._wheelPoint(w, v, i);
      if (!p) continue;
      this._ground(p.x, p.z, _hit2);
      this._stamp(p.x, _hit2.point.y, p.z, _hit2.normal,
        0.9 + mag * 0.7, 0.18 + mag * 0.22, 0.40, 0.36, 0.46);
    }
  }

  // -- per-frame ------------------------------------------------------------

  update(dt, state) {
    if (!Number.isFinite(dt) || dt <= 0) dt = 1 / 60;
    if (dt > 0.1) dt = 0.1;
    this.time += dt;

    const cam = this._resolveCamera(state);
    this._chase = this._resolveChase(state);

    this._updateSlowmo(dt, state);
    this._collectVehicles(state);

    // Continuous audio beds are a per-frame MAX across every car, weighted by
    // how close it is to the listener. Summing them turns a four-car pack into
    // white noise.
    let skid = 0, gravel = 0, spray = 0, skidParam = 0;

    const heroV = this._hero();
    for (let i = 0; i < this._vehicles.length && i < this._maxTracked; i++) {
      const v = this._vehicles[i];
      if (!v) continue;
      const t = this._trackerFor(v);
      if (!t) continue;
      const near = this._nearWeight(v, cam);
      this._updateVehicle(dt, v, t, cam, near, v === heroV);
      if (t.skidLevel > skid) { skid = t.skidLevel; skidParam = t.skidParam || 0.5; }
      if (t.gravelLevel > gravel) gravel = t.gravelLevel;
      if (t.sprayLevel > spray) spray = t.sprayLevel;
    }

    this._loop('skid', skid, skidParam);
    this._loop('gravel', gravel);
    this._loop('waterLap', spray * 0.6);

    if (heroV) this._updateSpeedLayer(dt, heroV, cam);
    this._updateHeat(dt, cam);
    this._updateBirds(dt);
    this._updateFlash(dt, cam);
    this._updatePost(dt);
    this._applyShake(dt, cam);

    this.skidPool.update(this.time);
    this.stampPool.update(this.time);
  }

  _resolveCamera(state) {
    let cam = (state && state.camera) || null;
    if (!cam && this.camera && this.camera.isCamera) cam = this.camera;
    if (!cam && this.camera && this.camera.camera && this.camera.camera.isCamera) {
      cam = this.camera.camera;
    }
    if (!cam && state && state.players && state.players.length) {
      const c = state.players[0].camera;
      if (c && c.camera && c.camera.isCamera) cam = c.camera;
    }
    return cam || null;
  }

  /** The object that can shake and cut away — a ChaseCamera, if there is one. */
  _resolveChase(state) {
    if (this.camera && (this.camera.shake || this.camera.focusOn)) return this.camera;
    if (state && state.players) {
      for (let i = 0; i < state.players.length; i++) {
        const c = state.players[i] && state.players[i].camera;
        if (c && (c.shake || c.focusOn)) return c;
      }
    }
    return null;
  }

  _collectVehicles(state) {
    const list = this._vehicles;
    list.length = 0;
    if (state && Array.isArray(state.vehicles)) {
      for (let i = 0; i < state.vehicles.length; i++) {
        const v = state.vehicles[i];
        if (v && v.position) list.push(v);
      }
    }
    if (state && Array.isArray(state.players)) {
      for (let i = 0; i < state.players.length; i++) {
        const v = state.players[i] && state.players[i].vehicle;
        if (v && v.position && list.indexOf(v) < 0) list.push(v);
      }
    }
    for (let i = 0; i < this._extraVehicles.length; i++) {
      const v = this._extraVehicles[i];
      if (v && v.position && list.indexOf(v) < 0) list.push(v);
    }
  }

  _hero() {
    return this._vehicles.length ? this._vehicles[0] : null;
  }

  _trackerFor(vehicle) {
    if (!vehicle) return null;
    const list = this._trackers;
    for (let i = 0; i < list.length; i++) {
      if (list[i].vehicle === vehicle) return list[i];
    }
    if (list.length >= 16) return null;
    const t = makeTracker(vehicle);
    list.push(t);
    return t;
  }

  /** 1 close to the listener, tapering to 0 by 90 m. */
  _nearWeight(v, cam) {
    if (!cam) return 1;
    cam.getWorldPosition(_camPos);
    const d = _camPos.distanceTo(v.position);
    return clamp01(1 - (d - 12) / 78);
  }

  /** Fill _fwd/_rgt/_up from a vehicle, however it exposes its basis. */
  _frame(v) {
    if (v.forward && v.right && v.up) {
      _fwd.copy(v.forward); _rgt.copy(v.right); _up.copy(v.up);
    } else if (v.quaternion) {
      _fwd.set(0, 0, 1).applyQuaternion(v.quaternion);
      _rgt.set(1, 0, 0).applyQuaternion(v.quaternion);
      _up.set(0, 1, 0).applyQuaternion(v.quaternion);
    } else {
      _fwd.set(0, 0, 1); _rgt.set(1, 0, 0); _up.set(0, 1, 0);
    }
    if (_fwd.lengthSq() < 1e-6) _fwd.set(0, 0, 1);
    if (_up.lengthSq() < 1e-6) _up.set(0, 1, 0);
    if (_rgt.lengthSq() < 1e-6) _rgt.crossVectors(_up, _fwd).normalize();
  }

  /**
   * A wheel's contact point in world space. The vehicle contract leaves
   * `contact` deliberately loose (a Hit, a Vector3 or a boolean), so accept all
   * three rather than guessing and silently drawing the effect in the air.
   */
  _wheelPoint(w, v, i) {
    if (!w) return null;
    const c = w.contact;
    if (c) {
      if (c.point && c.point.isVector3) return c.point;
      if (c.isVector3) return c;
    }
    if (w.contactPoint && w.contactPoint.isVector3) return w.contactPoint;
    if (w.worldPos && w.worldPos.isVector3) {
      _pos.copy(w.worldPos);
      _pos.y -= (w.radius || 0.34);
      return _pos;
    }
    if (v && v.position) {
      this._frame(v);
      const front = i < 2 ? 1.3 : -1.3;
      const side = (i % 2 === 0) ? -0.8 : 0.8;
      _pos.copy(v.position).addScaledVector(_fwd, front).addScaledVector(_rgt, side);
      _pos.y -= 0.55;
      return _pos;
    }
    return null;
  }

  _wheelGrounded(w) {
    if (!w) return false;
    if (typeof w.grounded === 'boolean') return w.grounded;
    const c = w.contact;
    if (c === false || c === null || c === undefined) return false;
    if (c === true) return true;
    if (typeof c.hit === 'boolean') return c.hit;
    return true;
  }

  // -- the per-vehicle workhorse -------------------------------------------

  _updateVehicle(dt, v, t, cam, near, isHero) {
    t.skidLevel = 0;
    t.gravelLevel = 0;
    t.sprayLevel = 0;
    t.skidParam = 0;

    const speed = v.speed !== undefined ? v.speed : (v.velocity ? v.velocity.length() : 0);
    this._frame(v);
    if (v.velocity) _vel.copy(v.velocity); else _vel.set(0, 0, 0);

    const drift = clamp01(v.driftIntensity !== undefined
      ? v.driftIntensity
      : (v.drifting ? 0.7 : 0));

    const wheels = v.wheels;
    const nWheels = wheels ? Math.min(wheels.length, 4) : 0;
    for (let i = 0; i < nWheels; i++) {
      this._updateWheel(dt, v, t, wheels[i], t.wheels[i], i, speed, drift, near);
    }
    if (!nWheels) {
      // No wheel telemetry: still lay the drift trail off the body so the car
      // is never silently effect-less.
      this._bodyFallback(dt, v, t, speed, drift, near);
    }

    this._updateBoost(dt, v, t, near);
    this._updateWake(dt, v, t, speed, cam, isHero);
    this._updateScrape(dt, t);

    t.prevX = v.position.x; t.prevY = v.position.y; t.prevZ = v.position.z;
    t.prevValid = true;
    t.seen++;
  }

  _updateWheel(dt, v, t, w, ws, i, speed, drift, near) {
    const pt = this._wheelPoint(w, v, i);
    const grounded = this._wheelGrounded(w);
    if (!pt || !grounded) {
      ws.stripOn = false;
      ws.valid = false;
      return;
    }
    const cx = pt.x, cy = pt.y, cz = pt.z;

    // Surface: prefer what the vehicle already resolved, else ask the world.
    let surface = w.surface;
    if (surface === undefined || surface === null) {
      this._ground(cx, cz, _hit);
      surface = _hit.surface;
      _nrm.copy(_hit.normal);
    } else {
      this._ground(cx, cz, _hit);
      _nrm.copy(_hit.normal);
    }
    ws.surface = surface;
    const sp = this._surfaceProps(surface);
    const dustColor = sp ? sp.dustColor : COL.dust;
    const dustRate = sp ? sp.dustRate : 0;
    const skidability = sp ? sp.skid : 1;

    // Distance travelled by this contact patch since last frame.
    let moved = 0;
    if (ws.valid) {
      const mdx = cx - ws.px, mdy = cy - ws.py, mdz = cz - ws.pz;
      moved = Math.sqrt(mdx * mdx + mdy * mdy + mdz * mdz);
      if (moved > MARK_BREAK) { ws.stripOn = false; moved = 0; }
    }
    ws.px = cx; ws.py = cy; ws.pz = cz;
    ws.valid = true;

    const slip = clamp01(Math.abs(w.slip !== undefined ? w.slip : drift));
    const spinning = Math.abs(w.spin || 0) > 6 && speed < 3;

    // --- water first: a wheel in the shallows does nothing else -------------
    const wy = this._waterY(cx, cz);
    if (Number.isFinite(wy) && cy < wy - 0.02) {
      ws.stripOn = false;
      const depth = clamp01((wy - cy) / 0.6);
      ws.splashAcc += moved;
      const step = 0.55;
      let guard = 6;
      while (ws.splashAcc >= step && guard-- > 0) {
        ws.splashAcc -= step;
        _oDir.copy(_vel).setY(0);
        if (_oDir.lengthSq() < 1e-4) _oDir.set(0, 0, 1);
        _oDir.normalize().multiplyScalar(-1).addScaledVector(UP, 1.1).normalize();
        const o = eo(cx, wy + 0.05, cz);
        o.direction = _oDir;
        o.count = Math.round((2 + depth * 4) * this._rate);
        o.speed = 3 + speed * 0.30;
        o.spread = 0.85;
        o.scale = 0.8 + depth * 0.7;
        o.velocity.copy(_vel).multiplyScalar(0.22);
        this._emit('waterSpray', o);
      }
      // The ring is the thing that says "shallow water" rather than "rain".
      ws.burnAcc += dt;
      if (ws.burnAcc > 0.11 && speed > 3) {
        ws.burnAcc = 0;
        const o = eo(cx, wy + 0.03, cz);
        o.count = 1;
        o.scale = 0.34 + depth * 0.4;
        this._emit('splashRing', o);
        const water = this.world && this.world.water;
        if (water && water.splash) {
          _v3.set(cx, wy, cz);
          try { water.splash(_v3, clamp01(0.3 + speed * 0.02)); } catch { /* water busy */ }
        }
      }
      t.sprayLevel = Math.max(t.sprayLevel, clamp01(speed / 24) * near);
      return;
    }

    // --- rubber on the ground ------------------------------------------------
    const marking = (slip > SLIP_MARK || spinning) && skidability > 0.15;
    if (marking && (moved > 0 || spinning)) {
      ws.markAcc += Math.max(moved, spinning ? dt * 0.9 : 0);
      let guard = 8;
      while (ws.markAcc >= MARK_STEP && guard-- > 0) {
        ws.markAcc -= MARK_STEP;
        // Strength: the slip curve, the surface's willingness to take rubber,
        // and a floor so a light scrub still leaves *something*.
        const strength = clamp01(0.20 + slip * 0.85) * clamp01(skidability) *
          (0.55 + 0.45 * clamp01(speed / 22));
        let dx = _vel.x, dz = _vel.z;
        if (dx * dx + dz * dz < 1e-4) { dx = _fwd.x; dz = _fwd.z; }
        this._extendRibbon(ws, cx, cy, cz, _nrm.x, _nrm.y, _nrm.z, dx, dz, strength, surface);
      }
    } else if (ws.markAcc !== 0 || ws.stripOn) {
      ws.stripOn = false;
      ws.markAcc = 0;
    }

    // --- the trail of particles ----------------------------------------------
    const wantSmoke = slip > SLIP_SMOKE || spinning ||
      (dustRate > 0 && speed > 6);
    if (!wantSmoke) {
      ws.trailAcc = 0;
      return;
    }

    const intensity = clamp01(Math.max(slip, spinning ? 0.9 : 0) *
      (0.5 + 0.5 * clamp01(speed / 26)) + (dustRate > 0 ? clamp01(speed / 40) * dustRate * 0.5 : 0));

    // Spatial stepping keeps the trail's density independent of frame rate and
    // of speed; the time term is what keeps a stationary burnout alive.
    ws.trailAcc += moved + dt * (spinning ? 14 : slip * 5);
    const step = TRAIL_STEP / clamp(0.6 + intensity, 0.6, 2.2);
    let guard = 8;
    while (ws.trailAcc >= step && guard-- > 0) {
      ws.trailAcc -= step;
      this._emitWheelTrail(v, cx, cy, cz, surface, dustColor, dustRate,
        intensity, slip, speed);
    }

    if (surface === SURFACE.ASPHALT || surface === SURFACE.STONE ||
        surface === SURFACE.METAL || surface === SURFACE.RUMBLE) {
      t.skidLevel = Math.max(t.skidLevel, clamp01(slip * 1.3) * near);
      t.skidParam = clamp01(slip);
    } else {
      t.gravelLevel = Math.max(t.gravelLevel,
        clamp01(Math.max(slip, speed / 34) * (0.4 + dustRate * 0.6)) * near);
    }
  }

  /**
   * One puff of the wheel's trail. Emitted at the point the wheel *was*, drifting
   * backward relative to the car and climbing — so by the time it is a metre
   * tall the car is ten metres away and it reads as a trail, not a cloud stuck
   * to the arch.
   */
  _emitWheelTrail(v, cx, cy, cz, surface, dustColor, dustRate, intensity, slip, speed) {
    const rate = this._rate;
    // Backwards along travel: the smoke is deposited into the wake.
    _oDir.copy(_vel).setY(0);
    const vlen = _oDir.length();
    if (vlen < 1e-3) _oDir.copy(_fwd).setY(0).normalize().multiplyScalar(-1);
    else _oDir.multiplyScalar(-1 / vlen);

    // Lateral kick: a sliding tyre throws its plume out to the side it is
    // sliding toward, which is what makes a drift read as a drift from behind.
    const lateral = _vel.dot(_rgt);
    const latSign = lateral >= 0 ? 1 : -1;

    const px = cx - _oDir.x * -0.30 + _rgt.x * latSign * 0.12;
    const pz = cz - _oDir.z * -0.30 + _rgt.z * latSign * 0.12;
    const py = cy + 0.10;

    if (surface === SURFACE.DIRT || surface === SURFACE.SAND ||
        surface === SURFACE.GRASS || dustRate > 0.4) {
      const isSand = surface === SURFACE.SAND;
      const isGrass = surface === SURFACE.GRASS;

      let o = eo(px, py, pz);
      o.direction = _oDir;
      o.count = Math.round((isSand ? 3 : 4) * rate * (0.5 + intensity));
      o.speed = 4 + speed * 0.30 + intensity * 5;
      o.spread = 0.62 + intensity * 0.3;
      o.scale = 0.85 + intensity * 0.5;
      o.color = dustColor;
      o.velocity.copy(_vel).multiplyScalar(-0.10);
      this._emit('dirtSpray', o);

      // The hanging veil behind the rooster tail. Bigger, slower, buoyant.
      o = eo(px - _oDir.x * 0.6, py + 0.16, pz - _oDir.z * 0.6);
      o.direction = _oDir;
      o.count = Math.round(2 * rate * (0.4 + intensity));
      o.speed = 1.6 + speed * 0.12;
      o.spread = 0.9;
      o.scale = (isSand ? 1.15 : 0.95) * (0.8 + intensity * 0.6);
      o.color = dustColor;
      o.velocity.copy(_vel).multiplyScalar(-0.16);
      this._emit(isSand ? 'sandPlume' : 'dustDevil', o);

      if (isGrass) {
        o = eo(px, py, pz);
        o.direction = _oDir;
        o.count = Math.round(5 * rate * (0.4 + intensity));
        o.speed = 5 + speed * 0.3;
        o.spread = 0.85;
        this._emit('grassClipping', o);
      }
      return;
    }

    // --- tarmac: hot rubber smoke.
    const o = eo(px, py, pz);
    o.direction = _oDir;
    o.count = Math.round(2 * rate * (0.6 + intensity * 1.1));
    o.speed = 1.2 + intensity * 2.6 + speed * 0.06;
    o.spread = 0.55 + intensity * 0.35;
    o.scale = 0.75 + intensity * 0.85;
    o.opacity = 0.16 + intensity * 0.22;
    // Inherit a fraction of the car's motion: the plume is dragged along and
    // then left behind, which is what gives the trail its comma shape.
    o.velocity.copy(_vel).multiplyScalar(-0.16);
    o.velocity.y += 0.6 + intensity * 0.9;
    this._emit('tyreSmoke', o);

    // A low, dark ink smear right at the contact patch, lying on the road. It
    // is what visually anchors the column of smoke to the tyre.
    if (intensity > 0.45) {
      const g = eo(cx, cy + 0.02, cz);
      g.count = 1;
      g.scale = 0.6 + intensity * 0.6;
      g.opacity = 0.10 + intensity * 0.14;
      this._emit('driftRibbon', g);
    }
  }

  /** Telemetry-free fallback: drive the drift trail off the body transform. */
  _bodyFallback(dt, v, t, speed, drift, near) {
    if (drift < 0.15 || speed < 3) return;
    this._ground(v.position.x, v.position.z, _hit);
    for (let i = 0; i < 2; i++) {
      const side = i === 0 ? -0.78 : 0.78;
      _v0.copy(v.position).addScaledVector(_fwd, -1.25).addScaledVector(_rgt, side);
      this._ground(_v0.x, _v0.z, _hit2);
      const ws = t.wheels[i];
      let moved = 0;
      if (ws.valid) moved = Math.hypot(_v0.x - ws.px, _v0.z - ws.pz);
      ws.px = _v0.x; ws.py = _hit2.point.y; ws.pz = _v0.z;
      ws.valid = true;
      ws.markAcc += moved;
      let guard = 6;
      while (ws.markAcc >= MARK_STEP && guard-- > 0) {
        ws.markAcc -= MARK_STEP;
        this._extendRibbon(ws, _v0.x, _hit2.point.y, _v0.z,
          _hit2.normal.x, _hit2.normal.y, _hit2.normal.z,
          _vel.x, _vel.z, clamp01(0.3 + drift * 0.7), _hit2.surface);
      }
      ws.trailAcc += moved;
      let g2 = 6;
      while (ws.trailAcc >= TRAIL_STEP && g2-- > 0) {
        ws.trailAcc -= TRAIL_STEP;
        this._emitWheelTrail(v, _v0.x, _hit2.point.y, _v0.z, _hit2.surface,
          COL.smokeMid, 0, drift, drift, speed);
      }
    }
    t.skidLevel = Math.max(t.skidLevel, drift * near);
    t.skidParam = drift;
  }

  // -- boost ---------------------------------------------------------------

  _updateBoost(dt, v, t, near) {
    const on = !!(v.boosting || t.boosting);
    if (on && !t.boosting) t.boosting = true;
    if (!on && t.boosting) t.boosting = false;

    t.heat = damp(t.heat, on ? 1 : 0, on ? 9 : 3.5, dt);
    if (!on && t.heat < 0.02) {
      t.boostT = 0;
      return;
    }
    t.boostT += dt;
    const rate = this._rate;
    const amount = on ? 1 : t.heat;

    // Exhaust anchors. No car model to ask, so derive from the body frame with
    // the dimensions from the coordinate conventions (4.3 m long, 1.9 wide).
    for (let s = 0; s < 2; s++) {
      const side = s === 0 ? -0.42 : 0.42;
      _v0.copy(v.position)
        .addScaledVector(_fwd, -2.05)
        .addScaledVector(_rgt, side)
        .addScaledVector(_up, 0.30);
      if (!on) continue;

      const o = eo(_v0.x, _v0.y, _v0.z);
      o.direction = _oDir.copy(_fwd).multiplyScalar(-1).addScaledVector(_up, 0.05).normalize();
      o.count = Math.max(1, Math.round(3 * rate));
      o.speed = 7 + (v.speed || 0) * 0.10;
      o.velocity.copy(_vel).multiplyScalar(0.55);
      o.scale = 0.95;
      this._emit('boostFlame', o);

      if ((s === 0) && this.rng.next() < 0.45) {
        const e = eo(_v0.x, _v0.y, _v0.z);
        e.direction = _oDir;
        e.count = 1;
        e.speed = 3.5;
        e.velocity.copy(_vel).multiplyScalar(0.4);
        this._emit('emberRise', e);
      }
    }

    if (on) {
      // Rings shoot BACKWARD out of the car in world space — they must stay put
      // once born, or they look welded to the bumper.
      t.ringAcc += dt;
      const ringEvery = 0.085;
      let guard = 4;
      while (t.ringAcc >= ringEvery && guard-- > 0) {
        t.ringAcc -= ringEvery;
        _v0.copy(v.position).addScaledVector(_fwd, -2.4).addScaledVector(_up, 0.45);
        const o = eo(_v0.x, _v0.y, _v0.z);
        o.count = 1;
        o.direction = _oDir.copy(_fwd).multiplyScalar(-1);
        o.speed = 0;
        o.scale = 0.9;
        o.velocity.copy(_fwd).multiplyScalar(-14).addScaledVector(_vel, 0.25);
        this._emit('boostRing', o);
      }

      _v0.copy(v.position).addScaledVector(_fwd, -2.2).addScaledVector(_up, 0.35);
      const p = eo(_v0.x, _v0.y, _v0.z);
      p.direction = _oDir.copy(_fwd).multiplyScalar(-1);
      p.count = Math.max(1, Math.round(1 * rate));
      p.speed = 3.0;
      p.scale = 1.25;
      p.velocity.copy(_vel).multiplyScalar(0.35);
      this._emit('exhaustPuff', p);

      this._boostPush = Math.max(this._boostPush, 0.75 * near + 0.25);
      this._speedPush = Math.max(this._speedPush, 0.45);
      this._loop('boostLoop', clamp01(0.55 * near + 0.2));
    } else {
      this._loop('boostLoop', 0);
    }
    void amount;
  }

  _updateScrape(dt, t) {
    if (t.scrapeT <= 0) return;
    t.scrapeT -= dt;
    this._loop('metalScrape', clamp01(t.scrapeT * 6));
    if (t.scrapeT <= 0) this._loop('metalScrape', 0);
  }

  // -- wake, environment ----------------------------------------------------

  _updateWake(dt, v, t, speed, cam, isHero) {
    if (speed < 8) {
      t.wakeAcc = 0;
      return;
    }
    const rate = this._rate;
    const moved = t.prevValid
      ? Math.hypot(v.position.x - t.prevX, v.position.z - t.prevZ)
      : 0;

    // --- leaves and petals lifted out of the verge by the pressure wave
    t.wakeAcc += moved;
    const wakeStep = 7.5 / clamp(0.4 + speed / 34, 0.4, 2.2);
    let guard = 4;
    while (t.wakeAcc >= wakeStep && guard-- > 0) {
      t.wakeAcc -= wakeStep;
      _v0.copy(v.position).addScaledVector(_fwd, -3.4);
      this._ground(_v0.x, _v0.z, _hit);
      const s = _hit.surface;
      const leafy = s === SURFACE.GRASS || s === SURFACE.DIRT || s === SURFACE.WOOD;
      // On tarmac the road is still lined with trees, so a lighter scatter.
      const n = Math.round((leafy ? 3 : 1) * rate);
      if (n < 1) continue;
      _oDir.copy(_vel).setY(0);
      if (_oDir.lengthSq() < 1e-4) _oDir.copy(_fwd);
      _oDir.normalize().multiplyScalar(-1).addScaledVector(UP, 0.55).normalize();
      const o = eo(_v0.x, _hit.point.y + 0.5, _v0.z);
      o.direction = _oDir;
      o.count = n;
      o.speed = 2.5 + speed * 0.18;
      o.spread = 1.1;
      o.radius = 2.2;
      o.velocity.copy(_vel).multiplyScalar(-0.18);
      // Deterministic species mix so the same verge always throws the same
      // thing — a road that alternates leaves and petals at random reads noisy.
      const cell = hash2(Math.round(_v0.x / 18), Math.round(_v0.z / 18));
      this._emit(cell > 0.62 ? 'blossom' : 'leaf', o);
    }

    // --- dust devils spun up off a loose surface behind the car
    this._ground(v.position.x, v.position.z, _hit2);
    if ((_hit2.surface === SURFACE.DIRT || _hit2.surface === SURFACE.SAND) && speed > 15) {
      t.devilAcc += dt;
      if (t.devilAcc > 0.55) {
        t.devilAcc = 0;
        _v0.copy(v.position).addScaledVector(_fwd, -6.5);
        this._ground(_v0.x, _v0.z, _hit);
        const sp = this._surfaceProps(_hit.surface);
        const o = eo(_v0.x, _hit.point.y + 0.35, _v0.z);
        o.count = Math.max(1, Math.round(3 * rate));
        o.scale = 1.2 + clamp01(speed / 45) * 1.1;
        o.radius = 1.7;
        if (sp) o.color = sp.dustColor;
        this._emit('dustDevil', o);
      }
    }

    // --- canopy brush: a short ray up and forward finds the underside of a
    // tree the car is about to clip. Cheap, honest, and it fires exactly when
    // the car is actually inside the leaves.
    t.canopyCool -= dt;
    if (t.canopyCool <= 0 && speed > 12 && this.world && this.world.raycast) {
      t.canopyCool = 0.22;
      _v0.copy(v.position).addScaledVector(_up, 0.9);
      _oDir.copy(_fwd).addScaledVector(_up, 1.05).normalize();
      _hit.hit = false;
      let hitCanopy = false;
      try {
        hitCanopy = this.world.raycast(_v0, _oDir, 4.6, _hit) && _hit.hit;
      } catch { hitCanopy = false; }
      if (hitCanopy && _hit.point.y > v.position.y + 0.6) {
        t.canopyCool = 0.5;
        // The species is fixed per tree cell, so one particular tree is always
        // the cherry and the one beside it is always the oak.
        const cell = hash2(Math.round(_hit.point.x / 5), Math.round(_hit.point.z / 5));
        const cherry = cell > 0.45;
        _oDir.copy(_vel).setY(0);
        if (_oDir.lengthSq() < 1e-4) _oDir.copy(_fwd);
        _oDir.normalize().multiplyScalar(-1).addScaledVector(UP, 0.4).normalize();
        const o = eo(_hit.point.x, _hit.point.y, _hit.point.z);
        o.direction = _oDir;
        o.count = Math.round((cherry ? 20 : 14) * rate);
        o.speed = 2.2 + speed * 0.12;
        o.spread = 1.4;
        o.radius = 1.3;
        o.velocity.copy(_vel).multiplyScalar(-0.25);
        this._emit(cherry ? 'blossom' : 'leaf', o);
        if (cherry) {
          const o2 = eo(_hit.point.x, _hit.point.y, _hit.point.z);
          o2.direction = _oDir;
          o2.count = Math.round(5 * rate);
          o2.speed = 2.0;
          o2.spread = 1.5;
          o2.radius = 1.1;
          this._emit('leaf', o2);
        }
        const fol = this.world && this.world.foliage;
        if (fol && fol.disturb) {
          try { fol.disturb(_hit.point, 3.0, clamp01(speed / 40)); } catch { /* busy */ }
        }
        this._play('whoosh', _hit.point.x, _hit.point.y, _hit.point.z, 0.35);
      }
    }

    // --- birds. One roost per 64 m cell, gated on a hash so the island has
    // consistent places where birds live rather than random pop-ups.
    if (isHero && speed > 20) {
      const cx = Math.round(v.position.x / 64);
      const cz = Math.round(v.position.z / 64);
      const cell = cx * 7919 + cz;
      if (cell !== t.birdCell) {
        t.birdCell = cell;
        const h = hash2(cx, cz);
        if (h > 0.66) {
          const ax = (h - 0.66) * 3 - 0.5;
          _v0.copy(v.position)
            .addScaledVector(_fwd, 22 + h * 14)
            .addScaledVector(_rgt, ax * 16);
          this._ground(_v0.x, _v0.z, _hit);
          this.scatterBirds(_v0.x, _hit.point.y + 1.2, _v0.z,
            _rgt.x * (ax < 0 ? -1 : 1) + _fwd.x * 0.4,
            _rgt.z * (ax < 0 ? -1 : 1) + _fwd.z * 0.4,
            5 + Math.round(h * 5));
        }
      }
    }
  }

  // -- the speed layer ------------------------------------------------------

  /**
   * What makes a still frame look like 300 km/h: streaks in the periphery and
   * things blowing past the lens. Both are anchored in WORLD space around the
   * camera, so they parallax correctly instead of sitting on the glass.
   */
  _updateSpeedLayer(dt, v, cam) {
    const speed = v.speed !== undefined ? v.speed : 0;
    const norm = clamp01((speed - 26) / 56);
    this._speedPush = Math.max(this._speedPush, norm);
    if (norm <= 0.02 || !cam) {
      this._loop('windLoop', clamp01(speed / 70) * 0.5);
      return;
    }
    this._loop('windLoop', clamp01(0.25 + speed / 60));

    cam.getWorldPosition(_camPos);
    _camFwd.set(0, 0, -1).applyQuaternion(cam.getWorldQuaternion(_quat));
    _camRgt.set(1, 0, 0).applyQuaternion(_quat);
    _camUp.set(0, 1, 0).applyQuaternion(_quat);

    this._streakAcc = (this._streakAcc || 0) + dt * (10 + norm * 46) * this._rate;
    let guard = 6;
    while (this._streakAcc >= 1 && guard-- > 0) {
      this._streakAcc -= 1;
      // Spawn on a ring in front of the lens so the shader's radial cutoff
      // (which only draws past 58% of the frame radius) always has customers.
      const a = this.rng.next() * Math.PI * 2;
      const r = 5.5 + this.rng.next() * 5.0;
      _v0.copy(_camPos)
        .addScaledVector(_camFwd, 9 + this.rng.next() * 7)
        .addScaledVector(_camRgt, Math.cos(a) * r)
        .addScaledVector(_camUp, Math.sin(a) * r * 0.72);
      const o = eo(_v0.x, _v0.y, _v0.z);
      o.count = 1;
      o.radius = 0.4;
      o.opacity = 0.10 + norm * 0.24;
      o.scale = 0.8 + norm * 1.5;
      this._emit('speedLine', o);
    }

    // Wind-blown motes streaming past the camera. Kept sparse and warm — this
    // is aerial dust catching the low sun, not a snowstorm.
    this._moteAcc = (this._moteAcc || 0) + dt * (2 + norm * 16) * this._rate;
    let g2 = 4;
    while (this._moteAcc >= 1 && g2-- > 0) {
      this._moteAcc -= 1;
      const a = this.rng.next() * Math.PI * 2;
      const r = 2.5 + this.rng.next() * 7.0;
      _v0.copy(_camPos)
        .addScaledVector(_camFwd, 12 + this.rng.next() * 16)
        .addScaledVector(_camRgt, Math.cos(a) * r)
        .addScaledVector(_camUp, Math.sin(a) * r * 0.8 + 1.0);
      const o = eo(_v0.x, _v0.y, _v0.z);
      o.count = 1;
      o.scale = 0.55 + this.rng.next() * 0.6;
      if (v.velocity) o.velocity.copy(v.velocity).multiplyScalar(-0.9);
      o.speed = 1.5;
      o.spread = 1.5;
      this._emit(this.rng.next() < 0.34 ? 'blossom' : 'leaf', o);
    }
  }

  // -- shimmer, birds, flash, post, shake -----------------------------------

  _updateHeat(dt, cam) {
    this._heatUniforms.uTime.value = this.time;
    const cards = this._heatCards;
    for (let i = 0; i < cards.length; i++) cards[i].owner = null;

    let ci = 0;
    for (let i = 0; i < this._trackers.length && ci < cards.length; i++) {
      const t = this._trackers[i];
      if (t.heat < 0.03) continue;
      const v = t.vehicle;
      if (!v || !v.position) continue;
      const card = cards[ci++];
      card.owner = v;
      card.strength = t.heat;
    }

    let maxStrength = 0;
    for (let i = 0; i < cards.length; i++) {
      const card = cards[i];
      if (!card.owner) { card.mesh.visible = false; continue; }
      const v = card.owner;
      this._frame(v);
      _v0.copy(v.position).addScaledVector(_fwd, -3.1).addScaledVector(_up, 0.55);
      card.mesh.position.copy(_v0);
      if (cam) {
        cam.getWorldQuaternion(_quat);
        card.mesh.quaternion.copy(_quat);
      }
      const s = 1.0 + card.strength * 0.45;
      card.mesh.scale.set(3.0 * s, 2.1 * s, 1);
      card.mesh.visible = true;
      card.mesh.updateMatrix();
      card.mesh.matrixWorldNeedsUpdate = true;
      if (card.strength > maxStrength) maxStrength = card.strength;
    }
    // One shared material: the strongest card wins, which is right because the
    // player's car is tracker zero and therefore card zero.
    this._heatUniforms.uStrength.value = maxStrength;
  }

  _updateBirds(dt) {
    this._birdUniforms.uTime.value = this.time;
    const S = this._birdState;
    const alive = this._birdAlive;
    let any = false;
    for (let i = 0; i < this._birdCount; i++) {
      if (!alive[i]) continue;
      const k = i * 8;
      S[k + 7] += dt;
      const age = S[k + 7];
      const life = S[k + 6];
      if (age >= life) {
        alive[i] = 0;
        this._birdMat4.makeScale(0, 0, 0);
        this._birds.setMatrixAt(i, this._birdMat4);
        this._birds.instanceMatrix.needsUpdate = true;
        continue;
      }
      any = true;
      // Burst away, then level off into a glide: drag on the horizontal, and a
      // climb rate that decays to a gentle cruise.
      const drag = 1 - Math.min(0.9, 0.55 * dt);
      S[k + 3] *= drag;
      S[k + 5] *= drag;
      S[k + 4] = damp(S[k + 4], 1.4, 1.6, dt);
      S[k] += S[k + 3] * dt;
      S[k + 1] += S[k + 4] * dt;
      S[k + 2] += S[k + 5] * dt;

      _v0.set(S[k + 3], S[k + 4] * 0.35, S[k + 5]);
      if (_v0.lengthSq() < 1e-5) _v0.set(0, 0, 1);
      _v0.normalize();
      // The glyph's nose is -Z; bank slightly into the turn for life.
      _v1.set(0, 1, 0);
      _quat.setFromUnitVectors(_v2.set(0, 0, -1), _v0);
      const fadeIn = clamp01(age / 0.18);
      const fadeOut = clamp01((life - age) / 1.1);
      const sc = fadeIn * fadeOut;
      this._birdScale.set(sc, sc, sc);
      _v3.set(S[k], S[k + 1], S[k + 2]);
      this._birdMat4.compose(_v3, _quat, this._birdScale);
      this._birds.setMatrixAt(i, this._birdMat4);
      void _v1;
    }
    if (any) this._birds.instanceMatrix.needsUpdate = true;
  }

  _updateFlash(dt, cam) {
    if (this._flashStrength <= 0.001) {
      if (this._flashMesh.visible) this._flashMesh.visible = false;
      return;
    }
    this._flashStrength = Math.max(0, this._flashStrength - dt * this._flashDecay);
    const s = this._flashStrength;
    this._flashUniforms.uStrength.value = s * s;   // squared: a fast, hard falloff
    if (cam) {
      this._flashUniforms.uAspect.value = cam.aspect || 1.78;
      if (this._flashHasPoint && this._flashAt) {
        _proj.copy(this._flashAt).project(cam);
        this._flashUniforms.uCenter.value.set(
          clamp(_proj.x, -1.4, 1.4), clamp(_proj.y, -1.4, 1.4));
      } else {
        this._flashUniforms.uCenter.value.set(0, 0);
      }
    }
    this._flashMesh.visible = true;
  }

  _updatePost(dt) {
    const pf = this.postfx;
    // Decay our own push envelopes whether or not post exists, so a missing
    // postfx never leaves the values pinned when it arrives later.
    this._impactPush = Math.max(0, this._impactPush - dt * 2.6);
    this._boostPush = Math.max(0, this._boostPush - dt * 2.2);
    this._speedPush = Math.max(0, this._speedPush - dt * 1.6);
    if (!pf) return;
    if (this._impactPush > (pf.impact || 0)) pf.impact = this._impactPush;
    if (this._boostPush > (pf.boost || 0)) pf.boost = this._boostPush;
    if (this._speedPush > (pf.speed || 0)) pf.speed = this._speedPush;
  }

  /**
   * Camera shake. A ChaseCamera does it properly (it owns the transform); with
   * no chase camera we nudge the render camera ourselves, undoing last frame's
   * nudge only when nothing else has moved the camera since — which is the only
   * way to be additive without fighting whoever else writes to it.
   */
  _applyShake(dt, cam) {
    if (this._shakeTime > 0) {
      this._shakeTime -= dt;
      if (this._shakeTime <= 0) { this._shakeTime = 0; this._shakeAmp = 0; }
    } else {
      this._shakeAmp = damp(this._shakeAmp, 0, 9, dt);
    }
    if (!cam || this._chase) {
      this._shakeLast.set(0, 0, 0);
      return;
    }
    const amp = this._shakeAmp * clamp01(this._shakeTime * 3 + 0.15);
    if (amp < 1e-4 && this._shakeLast.lengthSq() < 1e-8) return;

    const t = this.time * this._shakeFreq;
    this._shakeOff.set(
      (Math.sin(t * 1.37) + Math.sin(t * 2.71) * 0.5) * amp * 0.10,
      (Math.sin(t * 1.91 + 1.3) + Math.sin(t * 3.17) * 0.5) * amp * 0.085,
      (Math.sin(t * 2.23 + 2.7)) * amp * 0.06);

    if (cam.position.distanceToSquared(this._shakeCamMark) < 1e-8) {
      cam.position.sub(this._shakeLast);
    }
    cam.position.add(this._shakeOff);
    this._shakeLast.copy(this._shakeOff);
    this._shakeCamMark.copy(cam.position);
    cam.updateMatrixWorld();
  }

  _updateSlowmo(dt, state) {
    if (this._slowQueue) {
      this._slowQueueAt -= dt;
      if (this._slowQueueAt <= 0) {
        this._slowQueue = 0;
        // Out of the freeze and into the slow-mo proper.
        this._slowTarget = 0.34;
        this._slowHold = 0.55;
        this._slowRelease = 0.42;
        this.timeScale = 0.34;
      }
    }
    if (this._slowHold > 0) {
      this._slowHold -= dt;
      this.timeScale = this._slowTarget;
    } else if (this.timeScale < 1) {
      this.timeScale = Math.min(1, this.timeScale +
        dt / Math.max(0.05, this._slowRelease));
      if (this.timeScale >= 0.999) {
        this.timeScale = 1;
        this._slowTarget = 1;
      }
    }
    if (state) state.timeScale = this.timeScale;
  }

  // -- housekeeping ---------------------------------------------------------

  /** Wipe every laid mark (race restart, teleport, photo mode). */
  clear() {
    this.skidPool.clear();
    this.stampPool.clear();
    for (let i = 0; i < this._trackers.length; i++) {
      const t = this._trackers[i];
      for (let w = 0; w < t.wheels.length; w++) {
        t.wheels[w].valid = false;
        t.wheels[w].stripOn = false;
      }
      t.prevValid = false;
    }
    for (let i = 0; i < this._birdCount; i++) {
      this._birdAlive[i] = 0;
      this._birdMat4.makeScale(0, 0, 0);
      this._birds.setMatrixAt(i, this._birdMat4);
    }
    this._birds.instanceMatrix.needsUpdate = true;
  }

  /** Live decal occupancy, for the debug overlay and the test page. */
  stats(out) {
    const o = out || {};
    o.skidQuads = this.skidPool.live;
    o.skidCapacity = this.skidPool.capacity;
    o.stampQuads = this.stampPool.live;
    o.stampCapacity = this.stampPool.capacity;
    o.birds = 0;
    for (let i = 0; i < this._birdCount; i++) o.birds += this._birdAlive[i];
    o.tracked = this._trackers.length;
    o.timeScale = this.timeScale;
    return o;
  }

  dispose() {
    for (let i = 0; i < this._unsub.length; i++) {
      try { this._unsub[i](); } catch { /* already gone */ }
    }
    this._unsub.length = 0;

    this.skidPool.dispose();
    this.stampPool.dispose();

    this._heatGeo.dispose();
    this._heatMat.dispose();
    for (const c of this._heatCards) {
      if (c.mesh.parent) c.mesh.parent.remove(c.mesh);
    }
    this._heatCards.length = 0;

    this._flashGeo.dispose();
    this._flashMat.dispose();
    if (this._flashMesh.parent) this._flashMesh.parent.remove(this._flashMesh);

    this._birdGeo.dispose();
    this._birdMat.dispose();
    this._birds.dispose();
    if (this._birds.parent) this._birds.parent.remove(this._birds);

    if (this.root.parent) this.root.parent.remove(this.root);

    this._trackers.length = 0;
    this._vehicles.length = 0;
    this._extraVehicles.length = 0;
    this.particles = null;
    this.audio = null;
    this.postfx = null;
    this.world = null;
  }
}

export default FXDirector;
