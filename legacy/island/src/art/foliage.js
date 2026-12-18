/**
 * FOLIAGE — the island's living surface.
 *
 * Silhouette is everything at 250 km/h, so the six tree species here are built
 * around *shape*, not around leaf detail: layered plates (pine), a narrow spire
 * (cedar), a billowing dome (oak), a wide flat umbrella (cherry), arching
 * fronds (palm), vertical lines (bamboo). You should be able to name the
 * species from a 40-pixel-tall black shape.
 *
 * Canopies are never a crossed billboard and never one sphere. Each canopy is a
 * handful of overlapping outward-facing "cluster shells" — low-poly domed discs
 * carrying a painted leaf-cluster texture with an alpha-cut ragged edge. The
 * mass reads as painted clumps with real gaps you can see the sky through, and
 * because every shell faces outward you almost never catch one edge-on.
 *
 * Everything sways on the shared `WIND_GLSL` from toon.js, so trees, grass,
 * banners and props agree about which way the wind is blowing. On top of that
 * shared base this module adds one thing of its own: a travelling GUST FRONT, a
 * ~900 m wave rolling downwind at ~38 m/s, so a whole hillside ripples in
 * sequence rather than shimmering uniformly. That sequencing is the single most
 * Ghibli thing in the frame and it is deliberately large and slow.
 */

import * as THREE from 'three';
import { COL, HEX, SURFACE } from './palette.js';
import { Tex } from '../core/assets.js';
import { createFoliageToonMaterial, createToonMaterial } from './toon.js';
import { Settings, BUDGET, budget } from '../core/settings.js';
import { ISLAND } from '../world/heightfield.js';
import {
  makeRng, hash2, fbm2, worley2, clamp, clamp01, lerp, smoothstep,
} from '../core/rng.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Recent car/impact disturbances the grass shader reacts to. */
const DISTURB_N = 12;

/** Resolution of the CPU-baked density field the petal layer samples. */
const DENSITY_RES = 96;

/** Metres of terrain height packed into the density map's blue channel. */
const TERRAIN_SCALE = 220;

const TAU = Math.PI * 2;
/** Golden angle — even, non-lattice distribution of shells over a canopy. */
const GOLDEN = 2.39996323;

// Module scratch. Nothing below allocates once the world is built.
const _v3a = new THREE.Vector3();
const _v3b = new THREE.Vector3();
const _camWorld = new THREE.Vector3();
const _camLocal = new THREE.Vector3();
const _invRoot = new THREE.Matrix4();
const _quat = new THREE.Quaternion();
const _up = new THREE.Vector3(0, 1, 0);
const _norm = new THREE.Vector3();
const _roadOut = {
  edgeId: 0, t: 0, lateral: 0, width: 12, onRoad: false,
  point: new THREE.Vector3(), tangent: new THREE.Vector3(),
};

// --- trunk-collider candidate scratch --------------------------------------
// The collider cap used to be spent in grid-scan order, so a tree 16 m ahead
// of the car could be a phantom while one 120 m away was solid. Candidates now
// go into these parallel arrays and are ordered by distance before the cap is
// applied. Module scope + grown once (from the constructor, to the tree count)
// so the streaming path never allocates.
let _candIdx = new Int32Array(1024);
let _candD2 = new Float32Array(1024);

function _candReserve(n) {
  if (n <= _candIdx.length) return;
  let cap = _candIdx.length;
  while (cap < n) cap *= 2;
  _candIdx = new Int32Array(cap);
  _candD2 = new Float32Array(cap);
}

function _candSwap(a, b) {
  const i = _candIdx[a]; _candIdx[a] = _candIdx[b]; _candIdx[b] = i;
  const d = _candD2[a]; _candD2[a] = _candD2[b]; _candD2[b] = d;
}

function _candSift(root, n) {
  for (;;) {
    let big = root;
    const l = root * 2 + 1, r = l + 1;
    if (l < n && _candD2[l] > _candD2[big]) big = l;
    if (r < n && _candD2[r] > _candD2[big]) big = r;
    if (big === root) return;
    _candSwap(root, big);
    root = big;
  }
}

/**
 * In-place heapsort of the candidate arrays by squared distance, nearest
 * first. Heapsort because it is O(n log n) worst case, allocates nothing and
 * is fully deterministic for a given input order (which the grid scan is).
 */
function _candSortByDistance(n) {
  for (let i = (n >> 1) - 1; i >= 0; i--) _candSift(i, n);
  for (let end = n - 1; end > 0; end--) { _candSwap(0, end); _candSift(0, end); }
}

// ---------------------------------------------------------------------------
// Shared foliage GLSL
// ---------------------------------------------------------------------------

const FOL_COMMON_GLSL = /* glsl */ `
uniform vec3 uFolCam;
uniform vec4 uFolDisturb[ ${DISTURB_N} ];
uniform float uFolGustAmt;
uniform float uFolHRef;
uniform vec2 uFolRadius;

/**
 * The travelling gust front. Two positive-only lobes at incommensurate
 * wavelengths (~920 m and ~330 m) sliding downwind at 38 and 29 m/s. Raising
 * each lobe to a power turns a sine into a FRONT: long calm, then a shove.
 * Phase depends only on distance along the wind, so every plant on a hillside
 * gets hit in sequence — that sequencing is the whole effect.
 */
float folGustAt( vec3 origin, float t, vec4 wind ) {
  vec2 dir = normalize( wind.xy + vec2( 1e-5, 0.0 ) );
  float along = dot( origin.xz, dir );
  float a = max( sin( along * 0.0068 - t * 0.26 ), 0.0 );
  float b = max( sin( along * 0.0190 - t * 0.55 + 2.1 ), 0.0 );
  return ( a * a * 0.90 + b * b * b * 0.45 ) * wind.w;
}

/**
 * Gust displacement for a vertex. hRef is the plant's nominal height, so one
 * function serves a 0.6 m grass blade and a 24 m cedar without either being
 * tuned into nonsense.
 */
vec3 folGustOffset( vec3 wp, vec3 origin, float t, vec4 wind, float amount, float hRef ) {
  if ( amount <= 0.0 ) return vec3( 0.0 );
  float g = folGustAt( origin, t, wind );
  vec2 dir = normalize( wind.xy + vec2( 1e-5, 0.0 ) );
  float f = clamp( ( wp.y - origin.y ) / max( hRef, 0.05 ), 0.0, 1.4 );
  float bend = pow( f, 1.5 ) * hRef * 0.22 * amount * wind.z;
  // Chatter rides the front so a tree shakes rather than tilting like a board.
  float chatter = 1.0 + 0.24 * sin( t * 4.7 + origin.x * 0.61 + origin.z * 0.43 );
  vec3 o = vec3( dir.x, 0.0, dir.y ) * ( g * bend * chatter );
  o.y -= g * bend * 0.24;
  return o;
}

/** Push away from recent car passes. hf is 0 at the root, 1 at the tip. */
vec3 folDisturbOffset( vec3 origin, float hf ) {
  vec3 acc = vec3( 0.0 );
  for ( int i = 0; i < ${DISTURB_N}; i++ ) {
    vec4 d = uFolDisturb[ i ];
    if ( d.w < 0.002 ) continue;
    vec2 delta = origin.xz - d.xy;
    float dist = length( delta );
    if ( dist > d.z ) continue;
    float f = 1.0 - smoothstep( d.z * 0.15, d.z, dist );
    vec2 push = delta / max( dist, 0.02 );
    acc.xz += push * ( f * d.w * hf * 1.35 );
    acc.y -= f * d.w * hf * 0.62;
  }
  return acc;
}

float folRadiusFade( vec3 origin ) {
  float d = distance( origin.xz, uFolCam.xz );
  return 1.0 - smoothstep( uFolRadius.x, uFolRadius.y, d );
}
`;

/**
 * Interleaved-gradient dither. Finer and less structured than a 4x4 Bayer
 * matrix, so a half-faded tree reads as tooth in the paper rather than as a
 * checkerboard crawling across the screen.
 */
const FOL_DITHER_GLSL = /* glsl */ `
float folDither( vec2 fc ) {
  return fract( 52.9829189 * fract( dot( fc, vec2( 0.06711056, 0.00583715 ) ) ) );
}
`;

/** Where toon.js finalises the world position — our hook into its vertex path. */
const WORLD_ANCHOR = 'vToonWorld = toonWorld4.xyz;';

const INSTANCE_ORIGIN_GLSL = /* glsl */ `
  vec4 folO = vec4( 0.0, 0.0, 0.0, 1.0 );
  #ifdef USE_INSTANCING
    folO = instanceMatrix * folO;
  #endif
  folO = modelMatrix * folO;
`;

/**
 * Wrap a toon material's shader hooks. The base patch from toon.js runs first,
 * then ours, so we are editing the already-injected toon source.
 */
function wrapMaterial(mat, tag, patch) {
  const prevCompile = mat.onBeforeCompile;
  const prevKey = mat.customProgramCacheKey;
  mat.onBeforeCompile = function (shader, renderer) {
    if (prevCompile) prevCompile.call(this, shader, renderer);
    patch(shader);
  };
  mat.customProgramCacheKey = () => (prevKey ? prevKey() : '') + '|' + tag;
}

function addUniforms(shader, U, extra) {
  shader.uniforms.uFolCam = U.cam;
  shader.uniforms.uFolDisturb = U.disturb;
  if (extra) Object.assign(shader.uniforms, extra);
}

/**
 * Dither-discard for a partially faded instance.
 *
 * The sign of `vFolFade` picks which HALF of the dither range the level owns:
 * positive levels take the low end, negative levels the high end. Two levels
 * whose magnitudes sum to 1 therefore tile the screen exactly, with no pixel
 * drawn twice and none left empty — a real cross-dissolve rather than two
 * independent fades that ghost through each other.
 */
function fadeFragment(shader) {
  shader.fragmentShader = 'varying float vFolFade;\n' + FOL_DITHER_GLSL +
    shader.fragmentShader.replace(
      'void main() {',
      'void main() {\n' +
      '\t{\n' +
      '\t\tfloat folD = folDither( gl_FragCoord.xy );\n' +
      '\t\tif ( vFolFade >= 0.0 ) { if ( vFolFade < 0.996 && folD > vFolFade ) discard; }\n' +
      '\t\telse { if ( -vFolFade < 0.996 && folD < 1.0 + vFolFade ) discard; }\n' +
      '\t}'
    );
}

/**
 * Chroma compression toward the species hue.
 *
 * Every foliage map in assets.js is a full-COLOUR painting with a deliberately
 * wide hue range — `leafCluster` runs from a near-blue #1d4a52 shadow dab to a
 * yellow-green highlight, `bark` from a violet-brown groove to a sand-warmed
 * ridge. That range is exactly right for a texture viewed on its own and
 * exactly wrong once the cel shader gets hold of it: `toonShadeAlbedo` boosts
 * chroma and rotates hue toward indigo, so the map's coolest pixels — which are
 * also the ones that dominate a shaded canopy or the underside of a grass mat —
 * arrive on screen as blue-violet, and a viridian tree turns into a grey-lilac
 * one. Compounded over a whole hillside that is the single loudest "this is a
 * game engine" tell in the frame.
 *
 * So the map is reinterpreted as mostly a LUMINANCE painting: its brightness
 * variation (every brush stroke, every leaf edge, every bark furrow) is kept
 * intact, while `keep` controls how much of its own hue survives on top of the
 * species' single authored hue. Note this runs BEFORE `<color_fragment>`, so
 * per-species and per-instance vertex tints still colour the result afterwards
 * — pine stays blue-green and oak stays yellow-green, they simply stop
 * inheriting the texture's internal hue noise as well.
 */
const FOL_CHROMA_GLSL = /* glsl */ `
  {
    float folL = dot( diffuseColor.rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
    diffuseColor.rgb = mix( uFolHue * folL, diffuseColor.rgb, uFolChroma );
  }
`;

// ---------------------------------------------------------------------------
// Geometry builder
// ---------------------------------------------------------------------------

class GeoBuilder {
  constructor() {
    this.pos = [];
    this.nor = [];
    this.uv = [];
    this.col = [];
    this.hgt = [];
    this.idx = [];
  }

  get count() { return this.pos.length / 3; }

  vert(x, y, z, nx, ny, nz, u, v, r, g, b, h) {
    this.pos.push(x, y, z);
    this.nor.push(nx, ny, nz);
    this.uv.push(u, v);
    this.col.push(r, g, b);
    this.hgt.push(h === undefined ? 0 : h);
    return this.count - 1;
  }

  tri(a, b, c) { this.idx.push(a, b, c); }

  quad(a, b, c, d) { this.idx.push(a, b, c, a, c, d); }

  /** @param {boolean} withHeight adds the `aFolH` attribute ground plants need. */
  build(withHeight = false) {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(this.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(this.col, 3));
    if (withHeight) g.setAttribute('aFolH', new THREE.Float32BufferAttribute(this.hgt, 1));
    g.setIndex(this.idx);
    g.computeBoundingSphere();
    return g;
  }
}

/** One of four 90-degree UV orientations, optionally mirrored. */
function uvVariant(i, j, sub, k) {
  const u = i / sub;
  const v = j / sub;
  let a = u, b = v;
  if (k & 1) { a = v; b = 1 - u; }
  if (k & 2) { a = 1 - a; b = 1 - b; }
  if (k & 4) a = 1 - a;
  return [a, b];
}

/**
 * A cluster shell: a domed disc facing `n`, carrying one whole leaf-cluster
 * texture. The square vertex grid is mapped onto a disc so no square corner can
 * poke out of the painted blob, while the UVs stay square so the texture's own
 * ragged alpha edge is what draws the silhouette.
 */
function addShell(B, opt) {
  const {
    cx, cy, cz, nx, ny, nz, radius, bulge = 0.55, sub = 3, squash = 1,
    hue, centre, seed = 0, tone = 1, wobble = 0.18,
  } = opt;

  const n = _v3a.set(nx, ny, nz).normalize();
  // Any stable tangent frame; the UV variant below hides the arbitrary roll.
  const t1 = _v3b.set(0, 1, 0);
  if (Math.abs(n.y) > 0.94) t1.set(1, 0, 0);
  t1.crossVectors(n, t1).normalize();
  const t2x = n.y * t1.z - n.z * t1.y;
  const t2y = n.z * t1.x - n.x * t1.z;
  const t2z = n.x * t1.y - n.y * t1.x;

  const uvK = seed & 7;
  const base = B.count;
  const bulgeAmt = bulge * radius;

  for (let j = 0; j <= sub; j++) {
    for (let i = 0; i <= sub; i++) {
      const u = (i / sub) * 2 - 1;
      const v = (j / sub) * 2 - 1;
      // Square -> disc (Fernandez-Guasti): keeps the inscribed circle intact.
      const du = u * Math.sqrt(Math.max(0, 1 - (v * v) / 2));
      const dv = v * Math.sqrt(Math.max(0, 1 - (u * u) / 2)) * squash;
      const r2 = du * du + dv * dv;
      const w = hash2((i + seed * 7) | 0, (j + seed * 13) | 0) - 0.5;
      const out = bulgeAmt * (1 - r2 * 0.82) + w * wobble * radius;

      const px = cx + t1.x * du * radius + t2x * dv * radius + n.x * out;
      const py = cy + t1.y * du * radius + t2y * dv * radius + n.y * out;
      const pz = cz + t1.z * du * radius + t2z * dv * radius + n.z * out;

      // Shade as one canopy volume, not as separate plates: the normal is
      // mostly the direction out of the canopy centre, only slightly the
      // shell's own dome. Without this a tree reads as a pile of dinner plates.
      let sx = px - centre[0], sy = py - centre[1], sz2 = pz - centre[2];
      const sl = Math.hypot(sx, sy, sz2) || 1;
      sx /= sl; sy /= sl; sz2 /= sl;
      let mx = n.x * 0.34 + sx * 0.66;
      let my = n.y * 0.34 + sy * 0.66;
      let mz = n.z * 0.34 + sz2 * 0.66;
      const ml = Math.hypot(mx, my, mz) || 1;

      // Vertical tone ramp inside the canopy: cool and deep underneath, warm
      // and open on top. Cel banding alone cannot invent this.
      //
      // Kept to a 1.4:1 range. Wider than that and the top shells, which are
      // ALSO the ones the cel shader puts in its brightest band and then
      // bleaches toward the sun's hue, land on cream — a summer oak that reads
      // as an autumn one, with the canopy split into two unrelated colours
      // instead of one mass with light falling across it.
      const vert = clamp01((py - centre[1]) / (radius * 3.2) + 0.5);
      const shade = (0.74 + 0.32 * vert) * tone;
      const [uu, vv] = uvVariant(i, j, sub, uvK);

      B.vert(px, py, pz, mx / ml, my / ml, mz / ml, uu, vv,
        hue[0] * shade, hue[1] * shade, hue[2] * shade, 1);
    }
  }

  const row = sub + 1;
  for (let j = 0; j < sub; j++) {
    for (let i = 0; i < sub; i++) {
      const a = base + j * row + i;
      B.quad(a, a + 1, a + row + 1, a + row);
    }
  }
}

/**
 * A tapered tube through a polyline. `path` is a flat array of
 * (x, y, z, radius) quads. Smooth radial normals, bark UVs, and a vertical
 * tone ramp so the base sits in its own shadow.
 */
function addTube(B, path, sides, hue, uvScale = 1, ringFn = null) {
  const nodes = path.length / 4;
  if (nodes < 2) return;
  const start = B.count;
  let run = 0;

  for (let k = 0; k < nodes; k++) {
    const x = path[k * 4], y = path[k * 4 + 1], z = path[k * 4 + 2];
    let r = path[k * 4 + 3];
    if (k > 0) {
      const px = path[(k - 1) * 4], py = path[(k - 1) * 4 + 1], pz = path[(k - 1) * 4 + 2];
      run += Math.hypot(x - px, y - py, z - pz);
    }
    // Axis from the neighbouring nodes; a leaning trunk must keep round rings.
    const i0 = Math.max(0, k - 1) * 4;
    const i1 = Math.min(nodes - 1, k + 1) * 4;
    let ax = path[i1] - path[i0];
    let ay = path[i1 + 1] - path[i0 + 1];
    let az = path[i1 + 2] - path[i0 + 2];
    const al = Math.hypot(ax, ay, az) || 1;
    ax /= al; ay /= al; az /= al;
    let ux = 0, uy = 0, uz = 1;
    if (Math.abs(az) > 0.9) { ux = 1; uz = 0; }
    let rx = ay * uz - az * uy, ry = az * ux - ax * uz, rz = ax * uy - ay * ux;
    const rl = Math.hypot(rx, ry, rz) || 1;
    rx /= rl; ry /= rl; rz /= rl;
    const bx = ay * rz - az * ry, by = az * rx - ax * rz, bz = ax * ry - ay * rx;

    const ring = ringFn ? ringFn(k, nodes) : null;
    if (ring) r *= ring.radius;
    const tone = ring ? ring.tone : 1;
    const vfrac = k / (nodes - 1);
    // Warm and open at the top, deeper at the buttress — but only mildly: a
    // trunk read against a bright sky is the first thing to crush to black.
    const shade = (0.86 + 0.30 * vfrac) * tone;

    for (let s = 0; s <= sides; s++) {
      const a = (s / sides) * TAU;
      const ca = Math.cos(a), sa = Math.sin(a);
      const nx = rx * ca + bx * sa, ny = ry * ca + by * sa, nz = rz * ca + bz * sa;
      // Bark shadow wraps around the trunk — a cheap ambient-occlusion band.
      const wrap = 0.86 + 0.30 * (0.5 + 0.5 * Math.cos(a - 2.2));
      const t = shade * wrap;
      B.vert(x + nx * r, y + ny * r, z + nz * r, nx, ny, nz,
        (s / sides) * uvScale * 2, run * uvScale * 0.5,
        hue[0] * t, hue[1] * t, hue[2] * t, vfrac);
    }
  }

  const row = sides + 1;
  for (let k = 0; k < nodes - 1; k++) {
    for (let s = 0; s < sides; s++) {
      const a = start + k * row + s;
      B.quad(a, a + 1, a + row + 1, a + row);
    }
  }

  // Cap the tip so a backlit trunk is not a straw you can see down.
  const tipK = nodes - 1;
  const tx = path[tipK * 4], ty = path[tipK * 4 + 1], tz = path[tipK * 4 + 2];
  const cIdx = B.vert(tx, ty, tz, 0, 1, 0, 0.5, 0.5,
    hue[0] * 1.1, hue[1] * 1.1, hue[2] * 1.1, 1);
  for (let s = 0; s < sides; s++) {
    B.tri(start + tipK * row + s, start + tipK * row + s + 1, cIdx);
  }
}

/** A flat quad in the XZ-facing card plane (x lateral, y up, z toward camera). */
function addCardQuad(B, x, y, hw, hh, z, hue, tone, uMin, uMax, vMin, vMax) {
  const nb = 0.9;
  const base = B.count;
  const mk = (sx, sy, u, v) => B.vert(
    x + sx * hw, y + sy * hh, z,
    (sx * nb), 0.38, 0.72,
    u, v,
    hue[0] * tone, hue[1] * tone, hue[2] * tone, clamp01((y + sy * hh) / 20)
  );
  const a = mk(-1, -1, uMin, vMin);
  const b = mk(1, -1, uMax, vMin);
  const c = mk(1, 1, uMax, vMax);
  const d = mk(-1, 1, uMin, vMax);
  B.quad(a, b, c, d);
  return base;
}

// ---------------------------------------------------------------------------
// Species palettes
// ---------------------------------------------------------------------------

const lin = (hex) => {
  const c = new THREE.Color(hex).convertSRGBToLinear();
  return [c.r, c.g, c.b];
};

/** Vertex-colour multipliers are authored around 1.0, not as absolute colour. */
function tintMul(hex, ref) {
  const a = lin(hex), b = lin(ref);
  return [a[0] / b[0], a[1] / b[1], a[2] / b[2]];
}

/**
 * The albedo each material is aiming for once map × colour × vertex colour have
 * all been multiplied together. Everything below is authored as a RATIO against
 * one of these, so a species' hue is stated once and cannot silently be applied
 * twice — which is exactly how a bamboo culm ends up radioactive.
 */
const LEAF_TARGET = '#6db24b';
const BARK_TARGET = '#a87954';
const CULM_TARGET = '#b6bd6e';
const BLOSSOM_TARGET = '#f6a8dc';
const GRASS_TARGET = '#74ac42';

const HUE = {
  pine: tintMul('#4d8a5f', LEAF_TARGET),
  cedar: tintMul('#3d7a5c', LEAF_TARGET),
  oak: tintMul('#78ba4f', LEAF_TARGET),
  cherry: [1.0, 1.0, 1.0],
  palm: tintMul('#84c256', LEAF_TARGET),
  bamboo: tintMul('#9ac457', LEAF_TARGET),
  shrub: tintMul('#68a94b', LEAF_TARGET),
  hedge: tintMul('#4f9553', LEAF_TARGET),
  moss: tintMul('#5f9f5c', LEAF_TARGET),
  bark: [1, 1, 1],
  barkDark: tintMul('#8f6a52', BARK_TARGET),
  culm: [1, 1, 1],
  palmTrunk: tintMul('#a89070', BARK_TARGET),
};

export { HUE as FOLIAGE_HUES };

// ---------------------------------------------------------------------------
// Albedo reconciliation
//
// Every foliage texture in assets.js is a full-COLOUR painting, not a greyscale
// mask: `leafCluster` is already viridian, `bark` is already brown. Handing such
// a map to a material whose `color` is also green/brown multiplies the hue by
// itself — a mid green becomes a near-black bottle green, a mid brown becomes
// tar — and then ACES crushes what is left. So the material colour is not a
// colour at all: it is the RATIO that lands map × colour on the intended
// albedo. Measuring the map instead of guessing its average keeps the two in
// agreement even when the texture is re-authored.
// ---------------------------------------------------------------------------

const _meanCache = new WeakMap();
const _srgbToLin = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

/**
 * Alpha-weighted mean of a texture in LINEAR space. Alpha weighting matters:
 * a leaf cluster is ~45% transparent, and averaging the empty pixels in would
 * report the mass as half as bright as it draws.
 */
function mapMeanLinear(tex) {
  if (!tex || !tex.image) return [1, 1, 1];
  const hit = _meanCache.get(tex);
  if (hit) return hit;
  let out = [1, 1, 1];
  try {
    const N = 64;
    const cv = typeof OffscreenCanvas !== 'undefined'
      ? new OffscreenCanvas(N, N)
      : Object.assign(document.createElement('canvas'), { width: N, height: N });
    const ctx = cv.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(tex.image, 0, 0, N, N);
    const d = ctx.getImageData(0, 0, N, N).data;
    let r = 0, g = 0, b = 0, w = 0;
    for (let i = 0; i < d.length; i += 4) {
      const a = d[i + 3] / 255;
      if (a < 0.02) continue;
      r += _srgbToLin(d[i] / 255) * a;
      g += _srgbToLin(d[i + 1] / 255) * a;
      b += _srgbToLin(d[i + 2] / 255) * a;
      w += a;
    }
    if (w > 0) out = [Math.max(r / w, 1e-3), Math.max(g / w, 1e-3), Math.max(b / w, 1e-3)];
  } catch (err) {
    // A tainted or not-yet-drawn canvas must not take the forest down; the
    // unity fallback simply means the map's own colour comes through.
    out = [1, 1, 1];
  }
  _meanCache.set(tex, out);
  return out;
}

/**
 * The material colour to pair with `tex` so the product reads as `targetHex`.
 * Clamped: a very dark map would otherwise demand a x40 multiplier and blow out
 * the few bright pixels it does have.
 */
function albedoOverMap(targetHex, tex, gain = 1) {
  const t = lin(targetHex);
  const m = tex ? mapMeanLinear(tex) : [1, 1, 1];
  const c = new THREE.Color(
    clamp((t[0] / m[0]) * gain, 0.02, 6),
    clamp((t[1] / m[1]) * gain, 0.02, 6),
    clamp((t[2] / m[2]) * gain, 0.02, 6)
  );
  return c;
}

// ---------------------------------------------------------------------------
// Species builders
//
// Each returns { trunk, canopy, card, height, trunkRadius } where trunk/canopy
// are per-LOD GeoBuilders. Everything is authored at a canonical size; the
// per-tree scale multiplies it.
// ---------------------------------------------------------------------------

function shellRing(B, opt) {
  const { y, radius, count, shellR, tilt, hue, centre, seed, squash = 1, bulge = 0.5, sub, tone = 1, phase = 0 } = opt;
  for (let i = 0; i < count; i++) {
    const a = phase + (i / count) * TAU + hash2(seed + i, 17) * 0.5;
    const rr = radius * (0.82 + hash2(seed + i, 31) * 0.32);
    const cx = Math.cos(a) * rr;
    const cz = Math.sin(a) * rr;
    const cy = y + (hash2(seed + i, 47) - 0.5) * shellR * 0.55;
    addShell(B, {
      cx, cy, cz,
      nx: Math.cos(a), ny: tilt, nz: Math.sin(a),
      radius: shellR * (0.82 + hash2(seed + i, 53) * 0.36),
      bulge, sub, squash, hue, centre, seed: seed + i * 3,
      tone: tone * (0.9 + hash2(seed + i, 61) * 0.22),
    });
  }
}

/** Japanese black pine: gnarled leaning trunk, flat horizontal plates. */
function buildPine(variant) {
  const s = variant === 1 ? 1.18 : 1.0;
  const lean = variant === 1 ? 0.16 : -0.09;
  const H = 11.4 * s;
  const out = { height: H, trunkRadius: 0.44 * s };

  const trunkPath = [];
  const N = 9;
  for (let k = 0; k < N; k++) {
    const t = k / (N - 1);
    const y = t * H * 0.96;
    // Gnarl: a slow S-bend plus a kink, the black-pine signature.
    const x = lean * y * 1.05 + Math.sin(t * 4.1 + variant) * 0.42 * s;
    const z = Math.sin(t * 2.7 + 1.3 + variant) * 0.34 * s;
    trunkPath.push(x, y, z, (0.44 - 0.34 * Math.pow(t, 0.75)) * s);
  }
  const T = new GeoBuilder();
  addTube(T, trunkPath, 7, HUE.bark, 1.1);

  const plateY = [0.46, 0.62, 0.76, 0.885, 0.98];
  const plateR = [3.5, 3.1, 2.4, 1.7, 0.95];
  const plateN = [11, 9, 8, 6, 4];

  // Short thick limbs reaching out to carry each plate.
  for (let p = 0; p < plateY.length - 1; p++) {
    const y = plateY[p] * H;
    const bx = lean * y * 1.05;
    const limbs = p < 2 ? 3 : 2;
    for (let i = 0; i < limbs; i++) {
      const a = (i / limbs) * TAU + p * 1.7;
      const r = plateR[p] * s * 0.74;
      addTube(T, [
        bx, y - 0.2 * s, 0, 0.20 * s,
        bx + Math.cos(a) * r * 0.4, y + 0.32 * s, Math.sin(a) * r * 0.4, 0.14 * s,
        bx + Math.cos(a) * r * 0.85, y + 0.42 * s, Math.sin(a) * r * 0.85, 0.07 * s,
      ], 5, HUE.barkDark, 1.4);
    }
  }

  const C = new GeoBuilder();
  const centre = [0, H * 0.74, 0];
  for (let p = 0; p < plateY.length; p++) {
    const y = plateY[p] * H;
    const bx = lean * y * 1.05;
    // A plate is a flat ring of squashed shells: read as a horizontal slab
    // with sky between it and the next slab.
    for (let i = 0; i < plateN[p]; i++) {
      const a = (i / plateN[p]) * TAU + p * 0.9;
      const rr = plateR[p] * s * (0.62 + hash2(p * 9 + i, 5) * 0.4);
      addShell(C, {
        cx: bx + Math.cos(a) * rr, cy: y + 0.35 * s, cz: Math.sin(a) * rr,
        nx: Math.cos(a) * 0.55, ny: 0.82, nz: Math.sin(a) * 0.55,
        radius: plateR[p] * s * 0.36, bulge: 0.34, sub: 3, squash: 0.62,
        hue: HUE.pine, centre, seed: p * 31 + i * 5,
        tone: 0.94 + hash2(p, i) * 0.2,
      });
    }
    // A couple of shells on the plate's underside so it has thickness.
    const under = Math.max(3, plateN[p] - 3);
    for (let i = 0; i < under; i++) {
      const a = (i / under) * TAU + 0.6 + p;
      const rr = plateR[p] * s * 0.6;
      addShell(C, {
        cx: bx + Math.cos(a) * rr, cy: y - 0.1 * s, cz: Math.sin(a) * rr,
        nx: Math.cos(a) * 0.7, ny: -0.5, nz: Math.sin(a) * 0.7,
        radius: plateR[p] * s * 0.30, bulge: 0.26, sub: 2, squash: 0.55,
        hue: HUE.pine, centre, seed: 200 + p * 13 + i, tone: 0.74,
      });
    }
  }
  out.trunk = T;
  out.canopy = C;

  // --- mid LOD -------------------------------------------------------------
  const TM = new GeoBuilder();
  addTube(TM, [
    0, 0, 0, 0.44 * s,
    lean * H * 0.5, H * 0.5, 0, 0.26 * s,
    lean * H * 0.96, H * 0.96, 0, 0.09 * s,
  ], 5, HUE.bark, 1.1);
  const CM = new GeoBuilder();
  for (let p = 0; p < plateY.length; p++) {
    const y = plateY[p] * H;
    shellRing(CM, {
      y: y + 0.3 * s, radius: plateR[p] * s * 0.6, count: p < 2 ? 4 : 3,
      shellR: plateR[p] * s * 0.72, tilt: 0.7, hue: HUE.pine, centre,
      seed: p * 17, squash: 0.6, bulge: 0.3, sub: 1, phase: p * 0.8,
    });
  }
  out.trunkMid = TM;
  out.canopyMid = CM;

  // --- far card ------------------------------------------------------------
  const K = new GeoBuilder();
  for (let p = 0; p < plateY.length; p++) {
    addCardQuad(K, lean * plateY[p] * H, plateY[p] * H + 0.3 * s,
      plateR[p] * s * 1.15, plateR[p] * s * 0.52, 0, HUE.pine,
      0.85 + p * 0.07, 0.06, 0.94, 0.2, 0.8);
  }
  out.card = K;
  return out;
}

/** Sugi cedar: a tall narrow cone. The vertical accent of the high ground. */
function buildCedar() {
  const H = 23.5;
  const out = { height: H, trunkRadius: 0.55 };
  const T = new GeoBuilder();
  const path = [];
  const N = 7;
  for (let k = 0; k < N; k++) {
    const t = k / (N - 1);
    path.push(Math.sin(t * 2.2) * 0.18, t * H * 0.99, Math.cos(t * 1.7) * 0.14,
      0.55 - 0.47 * Math.pow(t, 0.7));
  }
  addTube(T, path, 7, HUE.bark, 0.9);

  const C = new GeoBuilder();
  const centre = [0, H * 0.62, 0];
  const levels = 10;
  for (let l = 0; l < levels; l++) {
    const t = l / (levels - 1);
    const y = 3.6 + t * (H - 4.6);
    const r = 3.0 * Math.pow(1 - t, 0.62) + 0.35;
    const n = t > 0.78 ? 4 : 7;
    shellRing(C, {
      y, radius: r * 0.66, count: n, shellR: r * 0.46, tilt: -0.12,
      hue: HUE.cedar, centre, seed: l * 23, squash: 0.9, bulge: 0.55, sub: 3,
      phase: l * 1.1, tone: 0.86 + t * 0.3,
    });
  }
  // Spire — the thing that makes a cedar a cedar from 400 m.
  addShell(C, {
    cx: 0, cy: H + 0.4, cz: 0, nx: 0, ny: 1, nz: 0, radius: 0.7,
    bulge: 0.8, sub: 2, squash: 1.5, hue: HUE.cedar, centre, seed: 7, tone: 1.2,
  });
  out.trunk = T;
  out.canopy = C;

  const TM = new GeoBuilder();
  addTube(TM, [0, 0, 0, 0.55, 0, H * 0.5, 0, 0.3, 0, H * 0.99, 0, 0.08], 5, HUE.bark, 0.9);
  const CM = new GeoBuilder();
  for (let l = 0; l < 5; l++) {
    const t = l / 4;
    const y = 3.8 + t * (H - 4.8);
    const r = 3.0 * Math.pow(1 - t, 0.62) + 0.4;
    shellRing(CM, {
      y, radius: r * 0.62, count: 3, shellR: r * 1.05, tilt: -0.1,
      hue: HUE.cedar, centre, seed: l * 29, squash: 1.0, bulge: 0.5, sub: 1,
      phase: l * 1.3,
    });
  }
  out.trunkMid = TM;
  out.canopyMid = CM;

  const K = new GeoBuilder();
  for (let l = 0; l < 4; l++) {
    const t = l / 3;
    const y = 4.5 + t * (H - 5.5);
    const r = 3.0 * Math.pow(1 - t, 0.62) + 0.4;
    addCardQuad(K, 0, y, r * 1.1, (H - 4) * 0.16, 0, HUE.cedar,
      0.82 + t * 0.28, 0.08, 0.92, 0.08, 0.92);
  }
  out.card = K;
  return out;
}

/** Broadleaf oak: a broad billowing dome on a heavy forking trunk. */
function buildOak(variant) {
  const s = variant === 1 ? 1.15 : 1.0;
  const H = 12.6 * s;
  const out = { height: H, trunkRadius: 0.68 * s };
  const T = new GeoBuilder();
  addTube(T, [
    0, 0, 0, 0.72 * s,
    0.1 * s, 1.6 * s, 0.05 * s, 0.56 * s,
    -0.05 * s, 3.4 * s, -0.1 * s, 0.44 * s,
    0.08 * s, 4.8 * s, 0.06 * s, 0.36 * s,
  ], 8, HUE.bark, 1.0);

  const forks = variant === 1 ? 4 : 3;
  for (let i = 0; i < forks; i++) {
    const a = (i / forks) * TAU + 0.4 + variant;
    const r = 2.9 * s;
    addTube(T, [
      0.08 * s, 4.6 * s, 0.06 * s, 0.30 * s,
      Math.cos(a) * r * 0.4, 6.2 * s, Math.sin(a) * r * 0.4, 0.22 * s,
      Math.cos(a) * r * 0.82, 7.6 * s, Math.sin(a) * r * 0.82, 0.14 * s,
      Math.cos(a) * r, 8.6 * s, Math.sin(a) * r, 0.07 * s,
    ], 6, HUE.bark, 1.3);
  }

  const C = new GeoBuilder();
  const cy = 9.6 * s;
  const centre = [0, cy, 0];
  const shells = 34;
  for (let i = 0; i < shells; i++) {
    // Fibonacci sphere, squashed: a dome, wider than tall, open underneath.
    const yy = 1 - ((i + 0.5) / shells) * 1.72;
    const rr = Math.sqrt(Math.max(0, 1 - yy * yy));
    const th = i * GOLDEN;
    const jitter = 0.82 + hash2(i, variant * 11) * 0.34;
    const px = Math.cos(th) * rr * 4.5 * s * jitter;
    const pz = Math.sin(th) * rr * 4.5 * s * jitter;
    const py = cy + yy * 2.9 * s * jitter;
    addShell(C, {
      cx: px, cy: py, cz: pz,
      nx: px, ny: (py - cy) * 1.9 + 0.6, nz: pz,
      radius: (1.15 + hash2(i, 5) * 0.5) * s, bulge: 0.68, sub: 3,
      squash: 0.88, hue: HUE.oak, centre, seed: i * 7 + variant,
      tone: 0.9 + hash2(i, 13) * 0.24,
    });
  }
  // Interior backdrop shells: stop the canopy reading as a hollow shell when
  // the camera is under it.
  for (let i = 0; i < 10; i++) {
    const th = i * GOLDEN * 2;
    addShell(C, {
      cx: Math.cos(th) * 2.1 * s, cy: cy + (hash2(i, 3) - 0.5) * 2.2 * s,
      cz: Math.sin(th) * 2.1 * s,
      nx: Math.cos(th), ny: 0.2, nz: Math.sin(th),
      radius: 1.5 * s, bulge: 0.5, sub: 2, squash: 0.9,
      hue: HUE.oak, centre, seed: 90 + i, tone: 0.66,
    });
  }
  out.trunk = T;
  out.canopy = C;

  const TM = new GeoBuilder();
  addTube(TM, [0, 0, 0, 0.72 * s, 0, 2.8 * s, 0, 0.48 * s, 0, 5.6 * s, 0, 0.26 * s], 5, HUE.bark, 1.0);
  const CM = new GeoBuilder();
  for (let i = 0; i < 13; i++) {
    const yy = 1 - ((i + 0.5) / 13) * 1.6;
    const rr = Math.sqrt(Math.max(0, 1 - yy * yy));
    const th = i * GOLDEN;
    addShell(CM, {
      cx: Math.cos(th) * rr * 3.7 * s, cy: cy + yy * 2.5 * s, cz: Math.sin(th) * rr * 3.7 * s,
      nx: Math.cos(th) * rr, ny: yy * 1.6 + 0.5, nz: Math.sin(th) * rr,
      radius: 2.1 * s, bulge: 0.6, sub: 1, squash: 0.9,
      hue: HUE.oak, centre, seed: i * 11,
    });
  }
  out.trunkMid = TM;
  out.canopyMid = CM;

  const K = new GeoBuilder();
  addCardQuad(K, 0, cy + 0.2 * s, 5.1 * s, 3.3 * s, 0, HUE.oak, 1.0, 0.03, 0.97, 0.05, 0.95);
  addCardQuad(K, -2.4 * s, cy + 1.8 * s, 2.6 * s, 2.0 * s, 0.2, HUE.oak, 1.14, 0.1, 0.9, 0.1, 0.9);
  addCardQuad(K, 2.6 * s, cy - 0.9 * s, 2.4 * s, 1.9 * s, -0.2, HUE.oak, 0.82, 0.1, 0.9, 0.1, 0.9);
  out.card = K;
  return out;
}

/** Sakura: a wide low umbrella of blossom on a dark slender trunk. */
function buildCherry() {
  const H = 7.4;
  const out = { height: H, trunkRadius: 0.36, blossom: true };
  const T = new GeoBuilder();
  addTube(T, [
    0.0, 0, 0.0, 0.40,
    0.14, 1.1, -0.08, 0.31,
    0.05, 2.3, 0.10, 0.26,
    0.18, 3.3, 0.04, 0.21,
  ], 7, HUE.barkDark, 4.6);
  const forks = 5;
  for (let i = 0; i < forks; i++) {
    const a = (i / forks) * TAU + 0.7;
    const r = 3.6;
    addTube(T, [
      0.18, 3.2, 0.04, 0.19,
      Math.cos(a) * r * 0.35, 4.3, Math.sin(a) * r * 0.35, 0.14,
      Math.cos(a) * r * 0.75, 5.1, Math.sin(a) * r * 0.75, 0.09,
      Math.cos(a) * r, 5.4, Math.sin(a) * r, 0.05,
    ], 5, HUE.barkDark, 1.5);
  }

  const C = new GeoBuilder();
  const cy = 5.9;
  const centre = [0, cy, 0];
  // Very oblate: the umbrella silhouette is 3x wider than it is tall.
  for (let i = 0; i < 58; i++) {
    const yy = 1 - ((i + 0.5) / 58) * 1.85;
    const rr = Math.sqrt(Math.max(0, 1 - yy * yy));
    const th = i * GOLDEN;
    const j = 0.8 + hash2(i, 3) * 0.4;
    const px = Math.cos(th) * rr * 4.9 * j;
    const pz = Math.sin(th) * rr * 4.9 * j;
    const py = cy + yy * 1.35 * j;
    addShell(C, {
      cx: px, cy: py, cz: pz,
      nx: px * 0.7, ny: (py - cy) * 3.2 + 0.55, nz: pz * 0.7,
      radius: 0.66 + hash2(i, 9) * 0.26, bulge: 0.55, sub: 2, squash: 0.72,
      hue: HUE.cherry, centre, seed: i * 5, tone: 0.94 + hash2(i, 17) * 0.22,
    });
  }
  // Underside blossom — you drive *under* these, so the ceiling has to read.
  for (let i = 0; i < 20; i++) {
    const th = i * GOLDEN * 1.4;
    addShell(C, {
      cx: Math.cos(th) * (1.4 + (i % 3) * 1.2), cy: cy - 0.95,
      cz: Math.sin(th) * (1.4 + (i % 3) * 1.2),
      nx: Math.cos(th) * 0.5, ny: -0.85, nz: Math.sin(th) * 0.5,
      radius: 0.76, bulge: 0.45, sub: 2, squash: 0.8,
      hue: HUE.cherry, centre, seed: 60 + i, tone: 0.8,
    });
  }
  out.trunk = T;
  out.canopy = C;

  const TM = new GeoBuilder();
  addTube(TM, [0, 0, 0, 0.40, 0.1, 1.8, 0, 0.28, 0.18, 3.4, 0.04, 0.18], 5, HUE.barkDark, 4.6);
  const CM = new GeoBuilder();
  for (let i = 0; i < 14; i++) {
    const th = i * GOLDEN;
    const rr = i === 0 ? 0 : 1.4 + (i % 3) * 1.5;
    addShell(CM, {
      cx: Math.cos(th) * rr, cy: cy + (i === 0 ? 0.5 : 0) + (hash2(i, 5) - 0.5) * 0.9,
      cz: Math.sin(th) * rr,
      nx: Math.cos(th) * 0.6, ny: 0.9, nz: Math.sin(th) * 0.6,
      radius: 1.55, bulge: 0.45, sub: 1, squash: 0.7,
      hue: HUE.cherry, centre, seed: i * 13,
    });
  }
  out.trunkMid = TM;
  out.canopyMid = CM;

  const K = new GeoBuilder();
  addCardQuad(K, 0, cy, 5.4, 1.85, 0, HUE.cherry, 1.0, 0.03, 0.97, 0.2, 0.8);
  addCardQuad(K, -2.4, cy + 1.0, 2.6, 1.3, 0.2, HUE.cherry, 1.15, 0.1, 0.9, 0.2, 0.8);
  addCardQuad(K, 2.5, cy - 0.6, 2.4, 1.2, -0.2, HUE.cherry, 0.85, 0.1, 0.9, 0.2, 0.8);
  out.card = K;
  return out;
}

/** Palm: a curved trunk and arching fronds. Beaches only. */
function buildPalm() {
  const H = 9.2;
  const out = { height: H, trunkRadius: 0.30 };
  const bend = 0.10;
  const trunkAt = (t) => [bend * H * t * t, t * H, bend * 0.4 * H * t * t * 0.6];

  const T = new GeoBuilder();
  const path = [];
  for (let k = 0; k <= 9; k++) {
    const t = k / 9;
    const p = trunkAt(t);
    path.push(p[0], p[1], p[2], 0.32 - 0.13 * t);
  }
  // Leaf-scar rings: the palm trunk's whole texture is its stepped rings.
  addTube(T, path, 7, HUE.palmTrunk, 1.6, (k) => ({
    radius: k % 2 === 0 ? 1.06 : 0.93,
    tone: k % 2 === 0 ? 1.08 : 0.82,
  }));

  const crown = trunkAt(1);
  const C = new GeoBuilder();
  const centre = [crown[0], crown[1] + 0.4, crown[2]];
  const fronds = 11;
  for (let f = 0; f < fronds; f++) {
    const a = (f / fronds) * TAU + hash2(f, 3) * 0.3;
    const droop = 0.5 + hash2(f, 7) * 0.9;
    const len = 4.1 + hash2(f, 11) * 1.2;
    const segs = 7;
    for (let k = 1; k <= segs; k++) {
      const t = k / segs;
      // Arc up then over: rises for the first third, falls after.
      const rise = Math.sin(t * 1.9) * 1.5 - droop * t * t * 2.6;
      const px = crown[0] + Math.cos(a) * len * t;
      const pz = crown[2] + Math.sin(a) * len * t;
      const py = crown[1] + 0.35 + rise;
      const wid = 0.62 * Math.sin(Math.min(1, t * 1.35) * Math.PI * 0.85) + 0.12;
      // Leaflets left and right of the rachis, swept back.
      for (let sgn = -1; sgn <= 1; sgn += 2) {
        const lx = -Math.sin(a) * sgn * wid * 0.75;
        const lz = Math.cos(a) * sgn * wid * 0.75;
        addShell(C, {
          cx: px + lx, cy: py - wid * 0.2, cz: pz + lz,
          nx: lx * 0.5 + Math.cos(a) * 0.2, ny: 0.72, nz: lz * 0.5 + Math.sin(a) * 0.2,
          radius: wid * 1.35, bulge: 0.25, sub: 2, squash: 0.5,
          hue: HUE.palm, centre, seed: f * 17 + k * 3 + (sgn > 0 ? 1 : 0),
          tone: 0.86 + t * 0.3,
        });
      }
    }
  }
  out.trunk = T;
  out.canopy = C;

  const TM = new GeoBuilder();
  const pm = [];
  for (let k = 0; k <= 4; k++) {
    const t = k / 4;
    const p = trunkAt(t);
    pm.push(p[0], p[1], p[2], 0.32 - 0.13 * t);
  }
  addTube(TM, pm, 5, HUE.palmTrunk, 1.6);
  const CM = new GeoBuilder();
  for (let f = 0; f < 7; f++) {
    const a = (f / 7) * TAU;
    for (let k = 1; k <= 2; k++) {
      const t = k / 2;
      addShell(CM, {
        cx: crown[0] + Math.cos(a) * 3.6 * t, cy: crown[1] + 0.6 - t * t * 1.9,
        cz: crown[2] + Math.sin(a) * 3.6 * t,
        nx: Math.cos(a) * 0.35, ny: 0.9, nz: Math.sin(a) * 0.35,
        radius: 1.5, bulge: 0.3, sub: 1, squash: 0.45,
        hue: HUE.palm, centre, seed: f * 7 + k,
      });
    }
  }
  out.trunkMid = TM;
  out.canopyMid = CM;

  const K = new GeoBuilder();
  for (let f = 0; f < 5; f++) {
    const t = (f / 4) * 2 - 1;
    addCardQuad(K, crown[0] + t * 2.9, crown[1] + 0.5 - Math.abs(t) * 1.5,
      2.0, 0.95, f * 0.05 - 0.1, HUE.palm, 0.9 + f * 0.06, 0.12, 0.88, 0.25, 0.75);
  }
  // The trunk matters to a palm's silhouette even far away: two dark slivers
  // drawn with the densest part of the cluster texture.
  addCardQuad(K, crown[0] * 0.5, crown[1] * 0.5, 0.34, crown[1] * 0.52, 0.05,
    HUE.palmTrunk, 0.7, 0.47, 0.53, 0.45, 0.55);
  out.card = K;
  return out;
}

/** A bamboo clump: 8 culms, node rings, feathery sprays at the top. */
function buildBamboo() {
  const H = 12.0;
  const out = { height: H, trunkRadius: 0.6, clump: true };
  const T = new GeoBuilder();
  const C = new GeoBuilder();
  const culms = 8;
  const centre = [0, H * 0.8, 0];

  for (let c = 0; c < culms; c++) {
    const a = (c / culms) * TAU + hash2(c, 5) * 0.6;
    const rad = 0.15 + hash2(c, 9) * 0.85;
    const bx = Math.cos(a) * rad;
    const bz = Math.sin(a) * rad;
    const hh = H * (0.62 + hash2(c, 13) * 0.44);
    const leanX = Math.cos(a) * (0.05 + hash2(c, 17) * 0.10);
    const leanZ = Math.sin(a) * (0.05 + hash2(c, 19) * 0.10);
    const nodes = 11;
    const path = [];
    for (let k = 0; k < nodes; k++) {
      const t = k / (nodes - 1);
      path.push(bx + leanX * hh * t * t, t * hh, bz + leanZ * hh * t * t,
        0.062 - 0.024 * t);
    }
    // Culms bulge at the nodes and go pale between them.
    addTube(T, path, 5, HUE.culm, 2.2, (k) => ({
      radius: k % 2 === 0 ? 1.22 : 0.95,
      tone: k % 2 === 0 ? 0.78 : 1.06,
    }));

    const tipX = bx + leanX * hh, tipZ = bz + leanZ * hh;
    for (let sp = 0; sp < 4; sp++) {
      const t = 0.62 + sp * 0.12;
      const sa = a + sp * 1.9 + hash2(c * 7 + sp, 3) * 1.2;
      const sy = t * hh;
      const sx = bx + leanX * hh * t * t;
      const sz = bz + leanZ * hh * t * t;
      const reach = 0.55 + hash2(c + sp, 23) * 0.55;
      for (let l = 0; l < 3; l++) {
        const lt = (l + 1) / 3;
        addShell(C, {
          cx: sx + Math.cos(sa) * reach * lt,
          cy: sy + 0.18 - lt * lt * 0.55,
          cz: sz + Math.sin(sa) * reach * lt,
          nx: Math.cos(sa) * 0.4, ny: 0.85, nz: Math.sin(sa) * 0.4,
          radius: 0.62 - lt * 0.14, bulge: 0.24, sub: 2, squash: 0.38,
          hue: HUE.bamboo, centre, seed: c * 31 + sp * 5 + l,
          tone: 0.92 + lt * 0.26,
        });
      }
    }
    // Tip tuft so the culm does not end in a blunt cut.
    addShell(C, {
      cx: tipX, cy: hh + 0.18, cz: tipZ, nx: leanX * 6, ny: 1, nz: leanZ * 6,
      radius: 0.55, bulge: 0.35, sub: 2, squash: 0.7,
      hue: HUE.bamboo, centre, seed: 300 + c, tone: 1.18,
    });
  }
  out.trunk = T;
  out.canopy = C;

  const TM = new GeoBuilder();
  const CM = new GeoBuilder();
  for (let c = 0; c < 6; c++) {
    const a = (c / 6) * TAU;
    const rad = 0.2 + hash2(c, 9) * 0.75;
    const bx = Math.cos(a) * rad, bz = Math.sin(a) * rad;
    const hh = H * (0.66 + hash2(c, 13) * 0.4);
    addTube(TM, [bx, 0, bz, 0.062, bx, hh * 0.5, bz, 0.05, bx, hh, bz, 0.036], 4, HUE.culm, 2.2);
    addShell(CM, {
      cx: bx, cy: hh * 0.86, cz: bz, nx: Math.cos(a) * 0.4, ny: 0.9, nz: Math.sin(a) * 0.4,
      radius: 0.9, bulge: 0.3, sub: 1, squash: 0.55,
      hue: HUE.bamboo, centre, seed: c * 9,
    });
  }
  out.trunkMid = TM;
  out.canopyMid = CM;

  const K = new GeoBuilder();
  // Bamboo far away is vertical strokes under one soft green mass. The mass
  // goes down FIRST and carries most of the area: a clump drawn as bare culm
  // strokes alone becomes a row of pale sticks on the skyline once alpha-test
  // starts eating sub-pixel geometry, which is exactly what a distant bamboo
  // stand must not look like.
  addCardQuad(K, 0, H * 0.80, 1.75, H * 0.26, 0, HUE.bamboo, 0.94, 0.04, 0.96, 0.12, 0.88);
  for (let c = 0; c < 5; c++) {
    const t = (c / 4) * 2 - 1;
    const hh = H * (0.7 + hash2(c, 13) * 0.34);
    addCardQuad(K, t * 0.85, hh * 0.44, 0.15, hh * 0.44, c * 0.04 + 0.05,
      HUE.culm, 0.9 + c * 0.05, 0.44, 0.56, 0.45, 0.55);
    addCardQuad(K, t * 0.95, hh * 0.86, 0.95, hh * 0.20, c * 0.04 + 0.12,
      HUE.bamboo, 1.0 + c * 0.05, 0.12, 0.88, 0.2, 0.8);
  }
  out.card = K;
  return out;
}

const SPECIES_BUILDERS = [
  { name: 'pine', build: () => buildPine(0), blossom: false, windRef: 11.4, wind: 0.62, gust: 0.42 },
  { name: 'pineB', build: () => buildPine(1), blossom: false, windRef: 13.5, wind: 0.62, gust: 0.42 },
  { name: 'cedar', build: buildCedar, blossom: false, windRef: 23.5, wind: 0.5, gust: 0.3 },
  { name: 'oak', build: () => buildOak(0), blossom: false, windRef: 12.6, wind: 0.8, gust: 0.5 },
  { name: 'oakB', build: () => buildOak(1), blossom: false, windRef: 14.5, wind: 0.8, gust: 0.5 },
  { name: 'cherry', build: buildCherry, blossom: true, windRef: 7.4, wind: 0.95, gust: 0.6 },
  { name: 'palm', build: buildPalm, blossom: false, windRef: 9.2, wind: 1.25, gust: 0.85 },
  { name: 'bamboo', build: buildBamboo, blossom: false, windRef: 12.0, wind: 1.15, gust: 0.8 },
];

/** Which builder each logical species maps to, and its variants. */
const SPECIES_KINDS = {
  pine: [0, 1],
  cedar: [2],
  oak: [3, 4],
  cherry: [5],
  palm: [6],
  bamboo: [7],
};

// ---------------------------------------------------------------------------
// Ground-cover geometry
// ---------------------------------------------------------------------------

/**
 * A grass tuft: three painted blade cards at 60 degrees, each split into three
 * vertical segments so the wind can actually curve it rather than shear it.
 * The root-to-tip colour ramp lives in the vertex colours, so a field reads as
 * dark at the mat and bright at the seed heads with no extra texture fetch.
 */
function buildTuft(cards, height, halfWidth, segs, rootHue, tipHue, uWindow = 0.36) {
  const B = new GeoBuilder();
  for (let c = 0; c < cards; c++) {
    const a = (c / cards) * Math.PI + hash2(c, 3) * 0.4;
    const dx = Math.cos(a), dz = Math.sin(a);
    const nx = -dz, nz = dx;
    const lean = (hash2(c, 11) - 0.5) * 0.35;
    // Each card reads a narrow WINDOW of the 15-blade texture rather than the
    // whole thing. The painted blades therefore land on screen 1/uWindow times
    // wider, which is the difference between a mat of grass and a shimmer of
    // sub-pixel alpha-tested speckle at 20 m — the classic instanced-grass
    // failure, and the reason a field can read as frost rather than as green.
    const u0 = hash2(c, 23) * (1 - uWindow);
    const u1 = u0 + uWindow;
    const row = [];
    for (let k = 0; k <= segs; k++) {
      const t = k / segs;
      const y = t * height;
      // Blades arc over: a straight card reads as a fence picket.
      const bx = lean * t * t * halfWidth * 1.6;
      const bz = lean * 0.4 * t * t * halfWidth;
      const hw = halfWidth * (1 - t * 0.22);
      const tone = lerp(1, 1, t);
      const r = lerp(rootHue[0], tipHue[0], t) * tone;
      const g = lerp(rootHue[1], tipHue[1], t) * tone;
      const b = lerp(rootHue[2], tipHue[2], t) * tone;
      const i0 = B.vert(bx - dx * hw, y, bz - dz * hw, nx * 0.5, 0.86, nz * 0.5,
        u0, t, r, g, b, t);
      const i1 = B.vert(bx + dx * hw, y, bz + dz * hw, nx * 0.5, 0.86, nz * 0.5,
        u1, t, r, g, b, t);
      row.push(i0, i1);
    }
    for (let k = 0; k < segs; k++) {
      B.quad(row[k * 2], row[k * 2 + 1], row[k * 2 + 3], row[k * 2 + 2]);
    }
  }
  return B;
}

/** A low dome of cluster shells — the generic shrub / hedge unit. */
function buildBush(rx, ry, rz, shells, hue, shellR, seedBase) {
  const B = new GeoBuilder();
  const centre = [0, ry * 0.85, 0];
  for (let i = 0; i < shells; i++) {
    const yy = 1 - ((i + 0.5) / shells) * 1.55;
    const rr = Math.sqrt(Math.max(0, 1 - yy * yy));
    const th = i * GOLDEN;
    const px = Math.cos(th) * rr * rx;
    const pz = Math.sin(th) * rr * rz;
    const py = ry * 0.85 + yy * ry * 0.8;
    addShell(B, {
      cx: px, cy: py, cz: pz,
      nx: px, ny: yy * 1.6 + 0.55, nz: pz,
      radius: shellR * (0.85 + hash2(i, seedBase) * 0.4),
      bulge: 0.55, sub: 2, squash: 0.9, hue, centre, seed: seedBase + i * 3,
      tone: 0.82 + hash2(i, seedBase + 5) * 0.36,
    });
  }
  // Rewrite aFolH from actual height so the wind pivots at the ground.
  const h = B.pos;
  for (let i = 0; i < B.hgt.length; i++) B.hgt[i] = clamp01(h[i * 3 + 1] / (ry * 1.7));
  return B;
}

/** A flat painted patch laid on the ground: moss, or a clump of flowers. */
function buildGroundPatch(radius, blades, hue, lift) {
  const B = new GeoBuilder();
  const centre = [0, 0, 0];
  for (let i = 0; i < blades; i++) {
    const th = i * GOLDEN;
    const rr = Math.sqrt((i + 0.4) / blades) * radius * 0.7;
    addShell(B, {
      cx: Math.cos(th) * rr, cy: lift + hash2(i, 7) * lift * 0.6, cz: Math.sin(th) * rr,
      nx: Math.cos(th) * 0.22, ny: 1, nz: Math.sin(th) * 0.22,
      radius: radius * (0.5 + hash2(i, 3) * 0.35), bulge: 0.28, sub: 1,
      squash: 1, hue, centre, seed: i * 5, tone: 0.86 + hash2(i, 11) * 0.34,
    });
  }
  for (let i = 0; i < B.hgt.length; i++) B.hgt[i] = 0.6;
  return B;
}

/**
 * One petal. No texture: at 0.15 m a painted alpha cut-out is mush, whereas a
 * folded lens of geometry catches the key light on one face and the cool
 * bounce on the other as it tumbles, which is what makes a blossom storm read.
 */
function buildPetal() {
  const B = new GeoBuilder();
  const L = 0.19, W = 0.085, fold = 0.045;
  const segs = 4;
  const rows = [];
  for (let k = 0; k <= segs; k++) {
    const t = k / segs;
    const y = (t - 0.5) * L;
    const w = Math.pow(Math.sin(t * Math.PI), 0.6) * W + 0.004;
    const z = fold * (w / W) * (w / W);
    const warm = 0.82 + t * 0.5;
    const a = B.vert(-w, y, z, -0.5, 0, 0.86, 0, t, warm, warm * 0.94, warm * 0.98, t);
    const b = B.vert(0, y, 0, 0, 0, 1, 0.5, t, warm * 1.08, warm, warm * 1.02, t);
    const c = B.vert(w, y, z, 0.5, 0, 0.86, 1, t, warm * 0.9, warm * 0.86, warm * 0.92, t);
    rows.push(a, b, c);
  }
  for (let k = 0; k < segs; k++) {
    const r0 = k * 3, r1 = (k + 1) * 3;
    B.quad(rows[r0], rows[r0 + 1], rows[r1 + 1], rows[r1]);
    B.quad(rows[r0 + 1], rows[r0 + 2], rows[r1 + 2], rows[r1 + 1]);
  }
  return B;
}

// ---------------------------------------------------------------------------
// Biome helpers (mirrors the authored geography in heightfield.js)
// ---------------------------------------------------------------------------

function distToSegment(x, z, ax, az, bx, bz) {
  const ex = bx - ax, ez = bz - az;
  const l2 = ex * ex + ez * ez;
  let t = l2 > 1e-9 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0;
  t = clamp01(t);
  return Math.hypot(x - (ax + ex * t), z - (az + ez * t));
}

export class FoliageSystem {
  constructor({ scene, heightfield, network, rng, quality, collision, camera } = {}) {
    this.scene = scene || null;
    this.heightfield = heightfield || null;
    this.network = network || null;
    this.rng = rng || makeRng('foliage');
    this.quality = quality || Settings.qualityTier();
    this.collision = collision || null;
    this.camera = camera || null;

    const B = BUDGET[this.quality] || budget();
    this.budget = B;
    const density = clamp(Settings.get('foliageDensity', 1), 0.1, 2);

    this.root = new THREE.Group();
    this.root.name = 'foliage';
    if (this.scene) this.scene.add(this.root);

    // --- radii ---------------------------------------------------------------
    // These hard caps, not foliageRadius, were what actually decided how far
    // real geometry survived. midRadius topped out at 280 m, so every tree past
    // that distance was already a flat camera-facing card — which is what read
    // as "blobs in the distance" however high the tier went. The caps are now
    // set well beyond the tier budgets so foliageRadius is the real control.
    this.nearRadius = Math.min(B.foliageRadius * 0.22, 165);
    this.midRadius = Math.min(B.foliageRadius * 0.62, 620);
    this.cardRadius = Math.max(B.foliageRadius * 2.2, 1400);
    // Near and mid are the SAME tree at two densities, so they can swap over a
    // short distance and the dither is never on screen long enough to read as
    // stipple. Mid→card is a real change of representation and needs the long
    // dissolve. One band for both was showing a crawling screen-door on every
    // hillside at ~80 m.
    this.fadeBand = 11;
    // Mid->card is a change of representation, so it needs a long dissolve or
    // the swap reads as a pop. Widened along with the radii.
    this.cardBand = 64;
    this.grassRadius = Math.min(B.foliageRadius * 0.16, 95);
    this.groundRadius = Math.min(B.foliageRadius * 0.9, 640);
    this.colliderRadius = 130;
    this.colliderCap = 260;

    // --- shared uniforms -----------------------------------------------------
    const disturb = [];
    for (let i = 0; i < DISTURB_N; i++) disturb.push(new THREE.Vector4(0, 0, 1, 0));
    this.U = {
      cam: { value: new THREE.Vector3() },
      disturb: { value: disturb },
    };
    this._disturbSlot = 0;
    this._disturbLife = new Float32Array(DISTURB_N);

    this._materials = [];
    this._geometries = [];
    this._textures = [];

    this._targetTrees = Math.round(B.treeCount * density);
    this._petalCount = Math.round(clamp(B.maxParticles * 0.075, 0, 780) * density);

    this._time = 0;
    this._refreshTimer = 0;
    this._lastRefresh = new THREE.Vector3(1e9, 1e9, 1e9);
    this._activeColliders = new Map();
    // Membership mask over treeCount, sized once in _buildColliderTable().
    this._wantMask = null;
    // 1 = this tree is thick enough that _syncColliders would register it.
    this._treeSolid = null;
    this._roadOk = !!this.network;

    this._buildTextures();
    this._buildMaterials();
    this._placeTrees();
    this._buildDensityMap();
    this._buildTreeMeshes();
    this._buildGround();
    this._buildPetals();
    this._buildColliderTable();

    if (this.camera) this.update(0, null);
  }

  // -------------------------------------------------------------------------
  // Setup
  // -------------------------------------------------------------------------

  _buildTextures() {
    this.texLeaf = Tex.get('leafCluster');
    this.texBlossom = Tex.get('blossomAlpha');
    this.texBark = Tex.get('bark');
    this.texBlade = Tex.get('grassBlade');
  }

  /** Register a material for disposal and give it the wind-aware depth twin. */
  _own(mat, map, alphaTest) {
    this._materials.push(mat);
    const depth = mat.userData && mat.userData.toonDepthMaterial;
    if (depth && map) {
      // toon.js only wires alphaMap into the depth pass; our cut-outs live in
      // the colour map's alpha, so hand the depth shader the same texture.
      depth.map = map;
      depth.alphaTest = alphaTest;
      depth.needsUpdate = true;
    }
    return mat;
  }

  /**
   * Reinterpret this material's map as a luminance painting of `targetHex`,
   * keeping `keep` of the map's own chroma. See FOL_CHROMA_GLSL.
   */
  _patchChroma(mat, targetHex, keep) {
    const c = new THREE.Color(targetHex).convertSRGBToLinear();
    const l = Math.max(c.r * 0.2126 + c.g * 0.7152 + c.b * 0.0722, 1e-4);
    const own = {
      uFolHue: { value: new THREE.Vector3(c.r / l, c.g / l, c.b / l) },
      uFolChroma: { value: keep },
    };
    wrapMaterial(mat, 'folChroma:' + targetHex + ':' + keep.toFixed(2), (shader) => {
      Object.assign(shader.uniforms, own);
      shader.fragmentShader = 'uniform vec3 uFolHue;\nuniform float uFolChroma;\n' +
        shader.fragmentShader.replace('#include <map_fragment>',
          '#include <map_fragment>' + FOL_CHROMA_GLSL);
    });
    return mat;
  }

  _folUniforms(gust, hRef, radius) {
    return {
      uFolGustAmt: { value: gust },
      uFolHRef: { value: hRef },
      uFolRadius: { value: new THREE.Vector2(radius[0], radius[1]) },
    };
  }

  /** Trees: shared-wind base + travelling gust + per-instance LOD cross-fade. */
  _patchTree(mat, gust, hRef) {
    const U = this.U;
    const own = this._folUniforms(gust, hRef, [1e6, 1e6 + 1]);
    const inject = (shader, withFade) => {
      addUniforms(shader, U, own);
      let v = shader.vertexShader;
      v = FOL_COMMON_GLSL + (withFade ? 'attribute float aFolFade;\nvarying float vFolFade;\n' : '') + v;
      if (v.indexOf(WORLD_ANCHOR) >= 0) {
        v = v.replace(WORLD_ANCHOR,
          '{' + INSTANCE_ORIGIN_GLSL +
          '  toonWorld4.xyz += folGustOffset( toonWorld4.xyz, folO.xyz, uToonTime, uWind, uFolGustAmt, uFolHRef );\n' +
          '}\n' + (withFade ? '\tvFolFade = aFolFade;\n' : '') + WORLD_ANCHOR);
      }
      shader.vertexShader = v;
    };
    wrapMaterial(mat, 'folTree', (shader) => {
      inject(shader, true);
      fadeFragment(shader);
    });
    const depth = mat.userData && mat.userData.toonDepthMaterial;
    if (depth) {
      wrapMaterial(depth, 'folTreeD', (shader) => {
        inject(shader, true);
        fadeFragment(shader);
      });
    }
    return mat;
  }

  /** Far cards: camera-facing in the vertex shader, distance-faded on the GPU. */
  _patchCard(mat, hRef) {
    const U = this.U;
    const own = this._folUniforms(0, hRef, [1e6, 1e6 + 1]);
    own.uFolCardRange = {
      value: new THREE.Vector4(
        this.midRadius - this.cardBand, this.midRadius,
        this.cardRadius - this.cardRadius * 0.22, this.cardRadius
      ),
    };
    this._cardRange = own.uFolCardRange;
    wrapMaterial(mat, 'folCard', (shader) => {
      addUniforms(shader, U, own);
      let v = shader.vertexShader;
      v = FOL_COMMON_GLSL + 'uniform vec4 uFolCardRange;\nvarying float vFolFade;\n' + v;
      v = v.replace('#include <beginnormal_vertex>', /* glsl */`
        vec3 folIOrg = vec3( 0.0 );
        #ifdef USE_INSTANCING
          folIOrg = instanceMatrix[ 3 ].xyz;
        #endif
        vec3 folToCam = uFolCam - folIOrg;
        folToCam.y = 0.0;
        float folCamDist = length( folToCam );
        vec3 folFwd = folCamDist > 1e-3 ? folToCam / folCamDist : vec3( 0.0, 0.0, 1.0 );
        vec3 folRgt = vec3( folFwd.z, 0.0, -folFwd.x );
        // The card's authored normal is (lateral, up, toward-viewer): rebuilding
        // it in the billboard frame keeps a distant tree shading like a mass.
        vec3 objectNormal = normalize( folRgt * normal.x + vec3( 0.0, normal.y, 0.0 ) + folFwd * normal.z );
      `);
      v = v.replace('#include <begin_vertex>', /* glsl */`
        vec3 transformed = folRgt * position.x + vec3( 0.0, position.y, 0.0 ) + folFwd * position.z;
        float folIn = smoothstep( uFolCardRange.x, uFolCardRange.y, folCamDist );
        float folOut = 1.0 - smoothstep( uFolCardRange.z, uFolCardRange.w, folCamDist );
        vFolFade = folIn * folOut;
        if ( vFolFade <= 0.002 ) {
          transformed = vec3( 0.0 );
        } else {
          vec2 folWD = normalize( uWind.xy + vec2( 1e-5, 0.0 ) );
          float folG = folGustAt( folIOrg, uToonTime, uWind );
          float folSway = ( folG * 0.6 + 0.15 * sin( uToonTime * 0.7 + folIOrg.x * 0.06 + folIOrg.z * 0.05 ) ) * uWind.z;
          float folHH = max( position.y, 0.0 ) / max( uFolHRef, 0.1 );
          transformed += vec3( folWD.x, 0.0, folWD.y ) * ( folSway * folHH * folHH * uFolHRef * 0.14 );
        }
      `);
      shader.vertexShader = v;
      fadeFragment(shader);
    });
    return mat;
  }

  /** Ground cover: shared wind, gust, car disturbance and a soft radius edge. */
  _patchGround(mat, gust, hRef, radius) {
    const U = this.U;
    const own = this._folUniforms(gust, hRef, radius);
    mat.userData.folRadius = own.uFolRadius;
    const inject = (shader) => {
      addUniforms(shader, U, own);
      let v = shader.vertexShader;
      v = FOL_COMMON_GLSL + 'attribute float aFolH;\n' + v;
      if (v.indexOf(WORLD_ANCHOR) >= 0) {
        v = v.replace(WORLD_ANCHOR, /* glsl */`
        {${INSTANCE_ORIGIN_GLSL}
          vec3 folOrg = folO.xyz;
          float folFade = folRadiusFade( folOrg );
          // Sinking a tuft into its own root rather than popping it out of
          // existence is the only edge treatment that survives a fast camera.
          toonWorld4.xyz = mix( folOrg, toonWorld4.xyz, folFade );
          toonWorld4.xyz += folGustOffset( toonWorld4.xyz, folOrg, uToonTime, uWind, uFolGustAmt, uFolHRef );
          toonWorld4.xyz += folDisturbOffset( folOrg, aFolH * aFolH ) * folFade;
        }
        ` + WORLD_ANCHOR);
      }
      shader.vertexShader = v;
    };
    wrapMaterial(mat, 'folGround', inject);
    const depth = mat.userData && mat.userData.toonDepthMaterial;
    if (depth) wrapMaterial(depth, 'folGroundD', inject);
    return mat;
  }

  /** Petals: position, orbit and visibility are all computed in the shader. */
  _patchPetal(mat) {
    const U = this.U;
    const own = {
      uFolGustAmt: { value: 0 },
      uFolHRef: { value: 1 },
      uFolRadius: { value: new THREE.Vector2(1e6, 1e6 + 1) },
      uFolPetalBox: { value: new THREE.Vector2(52, 26) },
      uFolDensity: { value: this.densityTex },
      uFolMapHalf: { value: ISLAND.size * 0.5 },
      uFolTerrain: { value: TERRAIN_SCALE },
    };
    wrapMaterial(mat, 'folPetal', (shader) => {
      addUniforms(shader, U, own);
      let v = shader.vertexShader;
      v = FOL_COMMON_GLSL +
        'attribute vec4 aPetal;\nvarying float vFolFade;\n' +
        'uniform vec2 uFolPetalBox;\nuniform sampler2D uFolDensity;\n' +
        'uniform float uFolMapHalf;\nuniform float uFolTerrain;\n' +
        'vec3 folBase; mat3 folRot; float folSize;\n' + v;
      v = v.replace('#include <beginnormal_vertex>', /* glsl */`
        {
          float s0 = aPetal.x, s1 = aPetal.y, s2 = aPetal.z;
          float t = uToonTime;
          vec2 wd = normalize( uWind.xy + vec2( 1e-5, 0.0 ) );
          float R = uFolPetalBox.x, Hh = uFolPetalBox.y;
          float ang = s0 * 6.2831853;
          float rad = sqrt( s1 ) * R;
          vec2 home = vec2( cos( ang ), sin( ang ) ) * rad;
          float drift = ( 1.8 + s2 * 3.4 ) * uWind.z;
          vec2 p = home + wd * ( t * drift );
          vec2 c = uFolCam.xz;
          // Toroidal wrap around the camera: a few hundred petals cover an
          // unbounded world with no spawning and no allocation.
          p = mod( p - c + R, 2.0 * R ) - R + c;
          float fall = 0.5 + s1 * 1.0;
          float y = uFolCam.y + Hh * 0.42 - mod( t * fall + s2 * Hh, Hh );
          folBase = vec3( p.x, y, p.y );

          // Two incommensurate circles: the path loops and never repeats, so
          // petals swirl instead of raining.
          float sw = 0.75 + s1 * 0.9;
          folBase.x += sin( t * sw + s0 * 11.0 ) * 1.1 + sin( t * sw * 0.41 + s2 * 7.0 ) * 2.2;
          folBase.z += cos( t * sw * 1.13 + s1 * 9.0 ) * 1.1 + cos( t * sw * 0.37 + s0 * 5.0 ) * 2.2;
          folBase.y += sin( t * sw * 0.63 + s2 * 13.0 ) * 0.8;
          folBase.xz += wd * ( folGustAt( folBase, t, uWind ) * 5.0 );

          vec2 duv = clamp( ( folBase.xz + uFolMapHalf ) / ( uFolMapHalf * 2.0 ), 0.002, 0.998 );
          vec4 dens = texture2D( uFolDensity, duv );
          folBase.y = max( folBase.y, dens.b * uFolTerrain + 0.35 );

          float dsel = aPetal.w < 0.5 ? dens.r : dens.g;
          float near = 1.0 - smoothstep( R * 0.70, R * 0.96, distance( folBase.xz, c ) );
          vFolFade = smoothstep( 0.05, 0.34, dsel ) * near;

          float ra = t * ( 1.3 + s0 * 2.4 ) + s1 * 6.28;
          float rb = t * ( 0.8 + s2 * 1.8 ) + s0 * 6.28;
          float ca = cos( ra ), sa = sin( ra ), cb = cos( rb ), sb = sin( rb );
          folRot = mat3( ca, 0.0, -sa, 0.0, 1.0, 0.0, sa, 0.0, ca )
                 * mat3( 1.0, 0.0, 0.0, 0.0, cb, -sb, 0.0, sb, cb );
          folSize = 0.7 + s2 * 0.7;
        }
        vec3 objectNormal = folRot * normal;
      `);
      v = v.replace('#include <begin_vertex>', /* glsl */`
        vec3 transformed = vFolFade <= 0.002 ? vec3( 0.0 )
          : folBase + folRot * ( position * folSize );
      `);
      shader.vertexShader = v;
      fadeFragment(shader);
    });
    return mat;
  }

  _buildMaterials() {
    // Two things govern every number below.
    //
    // (1) `color` is a RATIO against the map (see albedoOverMap) — the maps are
    //     painted in full colour, so an absolute colour here would square the
    //     hue and land the canopy on bottle-black.
    // (2) `shadeTint` is the fraction of the shaded albedo replaced by the
    //     shadow hue, and toon.js multiplies it by up to 1.3 inside a CAST
    //     shadow before clamping. Anything above ~0.72 therefore saturates to a
    //     total hue replacement, and a shadowed trunk stops being a brown thing
    //     in cool light and becomes a violet cut-out. Everything here stays well
    //     under that ceiling: enough rotation to read cool, never enough to lose
    //     the local colour.
    //
    // (3) `shadeTint`/`shadeSat` are held much lower than a stone or plaster
    //     material would take them. Foliage maps already contain their own cool
    //     blue-green darks; rotating those darks another 40% toward indigo
    //     stacks two cool shifts on top of each other and the canopy arrives
    //     grey-lilac. The hue rotation still has to be *visible* — Ghibli shade
    //     is teal, not brown — so the rotation stays and the map's contribution
    //     to it is what gets removed, by `_patchChroma`.
    const leafOpts = {
      color: albedoOverMap(LEAF_TARGET, this.texLeaf),
      map: this.texLeaf, alphaTest: 0.36,
      vertexColors: true, wind: 0.7, windScale: 0.9,
      translucency: 1.9, steps: 3,
      rimStrength: 0.26, rimPower: 3.2, rimThreshold: 0.64,
      wrap: 0.82, wrapGlow: 0.30,
      shadowDepth: 0.36, shadeDark: 0.80, shadeSat: 1.20, shadeTint: 0.30,
      // Low. The default 0.24 drift toward the key's cream is calibrated for
      // plaster and stone; on a yellow-green it walks straight out of green
      // into khaki, and a khaki canopy under a blue sky reads as dying.
      bleach: 0.09,
      emissive: new THREE.Color('#1e4038').convertSRGBToLinear(),
      emissiveIntensity: 0.22,
      side: THREE.DoubleSide, cache: false,
    };
    this.matLeaf = this._own(createFoliageToonMaterial(leafOpts), this.texLeaf, 0.44);
    this._patchTree(this.matLeaf, 0.5, 13);
    this._patchChroma(this.matLeaf, LEAF_TARGET, 0.56);

    const blossomOpts = {
      color: albedoOverMap(BLOSSOM_TARGET, this.texBlossom),
      map: this.texBlossom, alphaTest: 0.34,
      translucency: 0.95, rimStrength: 0.22, rimPower: 3.2, rimThreshold: 0.68,
      shadowDepth: 0.44, shadeDark: 0.88, shadeSat: 1.02, shadeTint: 0.28,
      wrapGlow: 0.24,
      // Effectively off. Sakura pink is only about 12° of hue away from the
      // key light's cream, so ANY drift toward the light turns the grove
      // salmon-coral — the one colour a cherry orchard must not be.
      bleach: 0.03,
      emissive: new THREE.Color('#5a3f56').convertSRGBToLinear(),
      emissiveIntensity: 0.18,
    };
    this.matBlossom = this._own(createFoliageToonMaterial(
      Object.assign({}, leafOpts, blossomOpts)), this.texBlossom, 0.34);
    this._patchTree(this.matBlossom, 0.62, 7.4);
    this._patchChroma(this.matBlossom, BLOSSOM_TARGET, 0.44);

    this.matBark = this._own(createToonMaterial({
      color: albedoOverMap(BARK_TARGET, this.texBark),
      map: this.texBark, normalMap: Tex.get('bark', { normal: true }),
      // Small. The furrow normals are a metre-scale relief on a texture that is
      // being read from 2 m away in the canopy shot; at full strength each
      // furrow flips a whole cel band and the trunk becomes a barber's pole.
      normalScale: 0.34, vertexColors: true, wind: 0.55, windScale: 0.55,
      steps: 3, roughness: 0.9,
      // A trunk is a cylinder against the sky: it lives or dies on its rim.
      rimStrength: 0.70, rimPower: 2.0, rimThreshold: 0.38,
      wrap: 0.90, wrapGlow: 0.36, shadeDark: 0.90,
      // Bark is the one surface where a chroma boost is actively harmful: mid
      // brown sits right beside red on the hue circle, so 1.2x saturation plus
      // an indigo rotation lands a shaded trunk on plum. Held at ~1.0 the trunk
      // stays a brown thing standing in cool light, which is the whole point.
      shadeSat: 1.02, shadeTint: 0.24,
      // Trunks stand under their own canopy, so they are in cast shadow almost
      // all the time. A deep shadow here is not moody, it is a black stick.
      shadowDepth: 0.46, hatch: true, hatchAmount: 0.24,
      // Warm, and barely there. The violet lift this used to carry was adding
      // more blue to a shaded trunk than the ambient itself did.
      emissive: new THREE.Color('#3a2a24').convertSRGBToLinear(),
      emissiveIntensity: 0.30,
      cache: false,
    }), null, 0);
    this._patchTree(this.matBark, 0.42, 13);
    this._patchChroma(this.matBark, BARK_TARGET, 0.34);

    this.matCulm = this._own(createToonMaterial({
      // Bamboo is a matte yellow-green, closer to dry straw than to a leaf.
      color: albedoOverMap(CULM_TARGET, this.texBark),
      map: this.texBark, vertexColors: true, wind: 0.95, windScale: 1.2,
      steps: 3, roughness: 0.82,
      rimStrength: 0.50, rimPower: 2.4, rimThreshold: 0.50,
      wrap: 0.88, wrapGlow: 0.30, shadeDark: 0.88, shadeSat: 1.04, shadeTint: 0.26,
      shadowDepth: 0.42,
      emissive: new THREE.Color('#3c3a22').convertSRGBToLinear(),
      emissiveIntensity: 0.22, cache: false,
    }), null, 0);
    this._patchTree(this.matCulm, 0.85, 12);
    // A culm is 6 cm across: the bark map's furrows are pure high-frequency
    // hue noise at that size, so almost none of its own colour is wanted.
    this._patchChroma(this.matCulm, CULM_TARGET, 0.20);

    this.matCard = this._own(createFoliageToonMaterial(Object.assign({}, leafOpts, {
      wind: 0, steps: 3, rimStrength: 0.20,
    })), this.texLeaf, 0.36);
    this._patchCard(this.matCard, 13);
    this._patchChroma(this.matCard, LEAF_TARGET, 0.56);

    this.matCardBlossom = this._own(createFoliageToonMaterial(
      Object.assign({}, leafOpts, blossomOpts, { wind: 0, rimStrength: 0.18 })),
      this.texBlossom, 0.34);
    this._patchCard(this.matCardBlossom, 7.4);
    this._patchChroma(this.matCardBlossom, BLOSSOM_TARGET, 0.44);

    this.matGrass = this._own(createFoliageToonMaterial({
      color: albedoOverMap(GRASS_TARGET, this.texBlade),
      map: this.texBlade, alphaTest: 0.32,
      vertexColors: true, wind: 3.0, windScale: 0.55,
      translucency: 0.82, steps: 3, rimStrength: 0.16, rimPower: 3.0,
      rimThreshold: 0.70, wrap: 0.88, wrapGlow: 0.20,
      shadowDepth: 0.40, shadeDark: 0.82, shadeSat: 1.18, shadeTint: 0.28,
      bleach: 0.07,
      emissive: new THREE.Color('#264a2c').convertSRGBToLinear(),
      emissiveIntensity: 0.26,
      side: THREE.DoubleSide, cache: false,
    }), this.texBlade, 0.32);
    this._patchGround(this.matGrass, 1.15, 0.56, [this.grassRadius * 0.68, this.grassRadius]);
    // The lowest of the lot. A grass mat is thousands of overlapping alpha-cut
    // blades, so any hue spread in the map averages out to noise at 3 m and to
    // a lilac haze at 30 — a field has to be ONE green with a value range.
    this._patchChroma(this.matGrass, GRASS_TARGET, 0.30);

    this.matReed = this._own(createFoliageToonMaterial({
      color: albedoOverMap('#a3ba63', this.texBlade),
      map: this.texBlade, alphaTest: 0.32, vertexColors: true,
      wind: 2.2, windScale: 0.4, translucency: 1.5, steps: 3,
      rimStrength: 0.28, rimThreshold: 0.66, wrap: 0.88, wrapGlow: 0.32,
      shadeDark: 0.84, shadeSat: 1.16, shadeTint: 0.28, shadowDepth: 0.40,
      emissive: new THREE.Color('#2c4630').convertSRGBToLinear(),
      emissiveIntensity: 0.24,
      side: THREE.DoubleSide, cache: false,
    }), this.texBlade, 0.32);
    this._patchGround(this.matReed, 1.0, 1.7, [this.groundRadius * 0.55, this.groundRadius * 0.8]);
    this._patchChroma(this.matReed, '#a3ba63', 0.32);

    this.matShrub = this._own(createFoliageToonMaterial({
      color: albedoOverMap('#69ab4b', this.texLeaf),
      map: this.texLeaf, alphaTest: 0.36, vertexColors: true,
      wind: 1.3, windScale: 1.3, translucency: 1.3, steps: 3,
      rimStrength: 0.24, rimPower: 3.2, rimThreshold: 0.64,
      wrap: 0.82, wrapGlow: 0.28, shadowDepth: 0.36,
      shadeDark: 0.82, shadeSat: 1.20, shadeTint: 0.30,
      emissive: new THREE.Color('#1e4038').convertSRGBToLinear(),
      emissiveIntensity: 0.22,
      side: THREE.DoubleSide, cache: false,
    }), this.texLeaf, 0.36);
    this._patchGround(this.matShrub, 0.9, 1.3, [this.groundRadius * 0.65, this.groundRadius]);
    this._patchChroma(this.matShrub, '#69ab4b', 0.50);

    this.matHedge = this._own(createFoliageToonMaterial({
      color: albedoOverMap('#529a56', this.texLeaf),
      map: this.texLeaf, alphaTest: 0.36, vertexColors: true,
      wind: 0.7, windScale: 1.5, translucency: 1.0, steps: 3,
      rimStrength: 0.24, rimPower: 3.2, rimThreshold: 0.64,
      wrap: 0.82, wrapGlow: 0.26, shadowDepth: 0.34,
      shadeDark: 0.80, shadeSat: 1.20, shadeTint: 0.30,
      emissive: new THREE.Color('#1e4038').convertSRGBToLinear(),
      emissiveIntensity: 0.22,
      side: THREE.DoubleSide, cache: false,
    }), this.texLeaf, 0.36);
    this._patchGround(this.matHedge, 0.4, 1.4, [this.groundRadius * 0.65, this.groundRadius]);
    this._patchChroma(this.matHedge, '#529a56', 0.50);

    this.matFlower = this._own(createFoliageToonMaterial({
      color: albedoOverMap(BLOSSOM_TARGET, this.texBlossom, 1.06),
      map: this.texBlossom, alphaTest: 0.3, vertexColors: true,
      wind: 1.6, windScale: 2.0, translucency: 1.3, steps: 2,
      rimStrength: 0.26, rimThreshold: 0.66, wrap: 0.8, wrapGlow: 0.28,
      shadeDark: 0.90, shadeSat: 1.08, shadeTint: 0.26, shadowDepth: 0.46,
      side: THREE.DoubleSide, cache: false,
    }), this.texBlossom, 0.3);
    this._patchGround(this.matFlower, 1.1, 0.4, [this.groundRadius * 0.35, this.groundRadius * 0.55]);
    this._patchChroma(this.matFlower, BLOSSOM_TARGET, 0.72);

    this.matMoss = this._own(createFoliageToonMaterial({
      color: albedoOverMap('#63a55f', this.texLeaf),
      map: this.texLeaf, alphaTest: 0.36, vertexColors: true,
      wind: 0.15, windScale: 2.2, translucency: 0.9, steps: 3,
      rimStrength: 0.22, rimThreshold: 0.66, wrap: 0.8,
      shadeDark: 0.84, shadeSat: 1.16, shadeTint: 0.28, shadowDepth: 0.36,
      side: THREE.DoubleSide, cache: false,
    }), this.texLeaf, 0.36);
    this._patchGround(this.matMoss, 0.1, 0.5, [this.groundRadius * 0.28, this.groundRadius * 0.45]);
    this._patchChroma(this.matMoss, '#63a55f', 0.40);
  }

  // -------------------------------------------------------------------------
  // Placement
  // -------------------------------------------------------------------------

  _ground(x, z) {
    return this.heightfield ? this.heightfield.height(x, z) : 0;
  }

  _slope(x, z) {
    return this.heightfield ? this.heightfield.slope(x, z) : 0;
  }

  _surface(x, z) {
    return this.heightfield ? this.heightfield.surfaceAt(x, z) : SURFACE.GRASS;
  }

  /**
   * Clearance from the road centreline. A tree standing in the road is a hard
   * failure, so the margin is half the carriageway plus 2.5 m plus whatever the
   * canopy itself needs.
   */
  _roadClear(x, z, margin) {
    if (!this._roadOk) return true;
    try {
      const r = this.network.nearest(x, z, _roadOut) || _roadOut;
      const w = (r.width || 12) * 0.5 + 2.5 + margin;
      const lat = Math.abs(r.lateral === undefined ? 1e6 : r.lateral);
      return lat > w;
    } catch (err) {
      // A sibling that is not ready yet must degrade, not take the forest down.
      this._roadOk = false;
      return true;
    }
  }

  /**
   * Grove field. Worley cells give centres and clearings; a second, finer cell
   * layer breaks each grove into clumps; and a band term keyed off *altitude*
   * makes the tree lines follow the contours, because a line of constant height
   * is exactly a contour.
   */
  _groveField(x, z, h) {
    const w1 = worley2(x * 0.0062 + 11.3, z * 0.0062 - 4.7);
    const grove = smoothstep(0.68, 0.10, w1.f1);
    const id = w1.id;
    const w2 = worley2(x * 0.0225 - 3.1, z * 0.0225 + 8.9);
    const clump = 0.42 + 0.58 * smoothstep(0.9, 0.22, w2.f1);
    const band = 0.5 + 0.5 * Math.sin(h * 0.20 + fbm2(x * 0.0032, z * 0.0032, 3) * 11);
    return { d: grove * clump * (0.52 + 0.48 * band), id };
  }

  _pickSpecies(x, z, h, slope, surf, groveId, rng) {
    const beach = surf === SURFACE.SAND || h < 5.2;
    if (beach) return h < 6.5 && slope < 0.3 ? 'palm' : null;

    const ridge = x > 320 && h > 34 && h < 152;
    const alpine = h > 118;
    const valley = distToSegment(x, z, ISLAND.valley.ax, ISLAND.valley.az,
      ISLAND.valley.bx, ISLAND.valley.bz) < 210 && h < 78 && slope < 0.34;
    const town = Math.hypot(x - ISLAND.townCenter.x, z - ISLAND.townCenter.z) < 340 && h < 70;

    let list, weights;
    if (alpine) { list = ['cedar', 'pine']; weights = [0.72, 0.28]; }
    else if (ridge) { list = ['pine', 'cedar', 'oak']; weights = [0.68, 0.2, 0.12]; }
    else if (valley) { list = ['bamboo', 'cherry', 'oak']; weights = [0.42, 0.24, 0.34]; }
    else if (town) { list = ['cherry', 'oak', 'pine']; weights = [0.44, 0.36, 0.2]; }
    else { list = ['oak', 'pine', 'cedar', 'cherry']; weights = [0.42, 0.32, 0.16, 0.10]; }

    // A grove is one species: mixed scatter is the classic procedural tell.
    // 16% of individuals ignore the grove so the edges stay believable.
    if (rng.next() < 0.16) return rng.weighted(list, weights);
    let acc = 0, total = 0;
    for (const w of weights) total += w;
    const pick = groveId * total;
    for (let i = 0; i < list.length; i++) {
      acc += weights[i];
      if (pick <= acc) return list[i];
    }
    return list[list.length - 1];
  }

  _placeTrees() {
    const rng = this.rng.fork('trees');
    const half = ISLAND.size * 0.5 - 30;
    const target = this._targetTrees;
    const attempts = target * 6;

    const kinds = SPECIES_BUILDERS.map((s, i) => ({
      index: i, name: s.name, spec: s, trees: [],
    }));
    this.kinds = kinds;

    const px = [], pz = [], py = [], pk = [];
    let placed = 0;

    for (let a = 0; a < attempts && placed < target; a++) {
      const x = rng.range(-half, half);
      const z = rng.range(-half, half);
      const h = this._ground(x, z);
      if (h < 1.0) continue;
      const slope = this._slope(x, z);
      if (slope > 0.62) continue;
      const surf = this._surface(x, z);

      const g = this._groveField(x, z, h);
      let d = g.d * (1 - smoothstep(0.34, 0.62, slope));
      if (surf === SURFACE.STONE) d *= 0.10;
      if (surf === SURFACE.SAND) d *= 0.55;
      if (h > 150) d *= 1 - smoothstep(150, 190, h);
      if (d <= 0.02 || rng.next() > d) continue;

      const species = this._pickSpecies(x, z, h, slope, surf, g.id, rng);
      if (!species) continue;
      const variants = SPECIES_KINDS[species];
      const kindIdx = variants[rng.int(0, variants.length - 1)];
      const spec = SPECIES_BUILDERS[kindIdx];

      const scale = Math.exp(rng.gauss(0, 0.19)) * (species === 'bamboo' ? 0.9 : 1.0);
      const canopyR = spec.windRef * 0.34 * scale;
      if (!this._roadClear(x, z, canopyR * 0.5 + 0.5)) continue;

      kinds[kindIdx].trees.push(placed);
      px.push(x); py.push(h - 0.25); pz.push(z);
      pk.push(kindIdx);
      placed++;
    }

    const n = placed;
    this.treeCount = n;
    this.treePos = new Float32Array(n * 3);
    this.treeKind = new Uint8Array(n);
    this.treeScale = new Float32Array(n);
    this.treeRot = new Float32Array(n);
    this.treeTint = new Float32Array(n * 3);
    this.treeSlot = new Int32Array(n);

    const jr = this.rng.fork('jitter');
    for (let i = 0; i < n; i++) {
      this.treePos[i * 3] = px[i];
      this.treePos[i * 3 + 1] = py[i];
      this.treePos[i * 3 + 2] = pz[i];
      this.treeKind[i] = pk[i];
      this.treeScale[i] = Math.exp(jr.gauss(0, 0.27));
      this.treeRot[i] = jr.range(0, TAU);
      // Hue jitter: a forest of one colour is dead. Warm/cool, not light/dark.
      const warm = jr.gauss(0, 0.085);
      const val = 1 + jr.gauss(0, 0.075);
      this.treeTint[i * 3] = clamp(val * (1 + warm * 1.4), 0.6, 1.45);
      this.treeTint[i * 3 + 1] = clamp(val * (1 + warm * 0.25), 0.6, 1.45);
      this.treeTint[i * 3 + 2] = clamp(val * (1 - warm * 1.5), 0.6, 1.45);
    }

    // Per-kind local index, so a kind's instance slots are contiguous.
    for (const k of kinds) {
      for (let i = 0; i < k.trees.length; i++) this.treeSlot[k.trees[i]] = i;
    }

    this._buildTreeGrid();
  }

  /** CSR uniform grid so an LOD refresh touches only nearby trees. */
  _buildTreeGrid() {
    const cell = 44;
    const size = ISLAND.size;
    const dim = Math.ceil(size / cell);
    const half = size * 0.5;
    const counts = new Int32Array(dim * dim + 1);
    const n = this.treeCount;
    const cellOf = new Int32Array(n);
    for (let i = 0; i < n; i++) {
      const cx = clamp(Math.floor((this.treePos[i * 3] + half) / cell), 0, dim - 1);
      const cz = clamp(Math.floor((this.treePos[i * 3 + 2] + half) / cell), 0, dim - 1);
      const c = cz * dim + cx;
      cellOf[i] = c;
      counts[c + 1]++;
    }
    for (let i = 0; i < dim * dim; i++) counts[i + 1] += counts[i];
    const items = new Int32Array(n);
    const cursor = counts.slice(0, dim * dim);
    for (let i = 0; i < n; i++) items[cursor[cellOf[i]]++] = i;
    this._grid = { cell, dim, half, start: counts, items };
  }

  /**
   * A coarse field the petal layer samples: R = cherry density, G = all-tree
   * density, B = terrain height. Baking it once means a few hundred petals can
   * know where the blossom is with a single vertex texture fetch.
   */
  _buildDensityMap() {
    const R = DENSITY_RES;
    const data = new Uint8Array(R * R * 4);
    const size = ISLAND.size;
    const half = size * 0.5;
    const cherry = new Float32Array(R * R);
    const all = new Float32Array(R * R);

    for (let i = 0; i < this.treeCount; i++) {
      const x = this.treePos[i * 3], z = this.treePos[i * 3 + 2];
      const gx = (x + half) / size * R;
      const gz = (z + half) / size * R;
      const isCherry = SPECIES_BUILDERS[this.treeKind[i]].blossom;
      const x0 = clamp(Math.floor(gx) - 1, 0, R - 1);
      const x1 = clamp(Math.floor(gx) + 1, 0, R - 1);
      const z0 = clamp(Math.floor(gz) - 1, 0, R - 1);
      const z1 = clamp(Math.floor(gz) + 1, 0, R - 1);
      for (let j = z0; j <= z1; j++) {
        for (let k = x0; k <= x1; k++) {
          const w = 1 / (1 + (k + 0.5 - gx) ** 2 + (j + 0.5 - gz) ** 2);
          all[j * R + k] += w;
          if (isCherry) cherry[j * R + k] += w * 1.9;
        }
      }
    }

    for (let j = 0; j < R; j++) {
      for (let k = 0; k < R; k++) {
        const o = (j * R + k) * 4;
        const wx = (k + 0.5) / R * size - half;
        const wz = (j + 0.5) / R * size - half;
        data[o] = Math.min(255, Math.round(cherry[j * R + k] * 150));
        data[o + 1] = Math.min(255, Math.round(all[j * R + k] * 62));
        data[o + 2] = Math.round(clamp01(this._ground(wx, wz) / TERRAIN_SCALE) * 255);
        data[o + 3] = 255;
      }
    }

    const tex = new THREE.DataTexture(data, R, R, THREE.RGBAFormat);
    tex.name = 'foliageDensity';
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.needsUpdate = true;
    this.densityTex = tex;
    this._textures.push(tex);
  }

  // -------------------------------------------------------------------------
  // Meshes
  // -------------------------------------------------------------------------

  _mkInstanced(geo, mat, count, name, cast) {
    const m = new THREE.InstancedMesh(geo, mat, Math.max(count, 1));
    m.name = name;
    m.frustumCulled = false;
    m.castShadow = !!cast;
    m.receiveShadow = true;
    m.matrixAutoUpdate = false;
    m.updateMatrix();
    if (mat.userData && mat.userData.toonDepthMaterial) {
      m.customDepthMaterial = mat.userData.toonDepthMaterial;
    }
    this.root.add(m);
    return m;
  }

  _buildTreeMeshes() {
    const nearCap = Math.min(300, Math.max(24, Math.round(this._targetTrees * 0.10)));
    const midCap = Math.min(1100, Math.max(60, Math.round(this._targetTrees * 0.34)));

    for (const k of this.kinds) {
      const g = k.spec.build();
      k.geo = g;
      const total = k.trees.length;
      const leafMat = k.spec.blossom ? this.matBlossom : this.matLeaf;
      const cardMat = k.spec.blossom ? this.matCardBlossom : this.matCard;
      const barkMat = k.name === 'bamboo' ? this.matCulm : this.matBark;

      const nc = Math.min(nearCap, total);
      const mc = Math.min(midCap, total);
      k.nearCap = nc;
      k.midCap = mc;

      // Near and mid each carry one instance stream shared by trunk and canopy.
      k.nearMatrix = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(nc, 1) * 16), 16);
      k.nearColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(nc, 1) * 3), 3);
      k.nearFade = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(nc, 1)), 1);
      k.midMatrix = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(mc, 1) * 16), 16);
      k.midColor = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(mc, 1) * 3), 3);
      k.midFade = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(mc, 1)), 1);
      for (const a of [k.nearMatrix, k.nearColor, k.nearFade, k.midMatrix, k.midColor, k.midFade]) {
        a.setUsage(THREE.DynamicDrawUsage);
      }

      const geos = {
        nearTrunk: g.trunk.build(),
        nearCanopy: g.canopy.build(),
        midTrunk: g.trunkMid.build(),
        midCanopy: g.canopyMid.build(),
        card: g.card.build(),
      };
      for (const key of Object.keys(geos)) this._geometries.push(geos[key]);
      geos.nearTrunk.setAttribute('aFolFade', k.nearFade);
      geos.nearCanopy.setAttribute('aFolFade', k.nearFade);
      geos.midTrunk.setAttribute('aFolFade', k.midFade);
      geos.midCanopy.setAttribute('aFolFade', k.midFade);
      geos.card.setAttribute('aFolFade', k.nearFade);
      k.geos = geos;

      k.meshes = [];
      const bind = (mesh, mAttr, cAttr) => {
        mesh.instanceMatrix = mAttr;
        mesh.instanceColor = cAttr;
        mesh.count = 0;
        k.meshes.push(mesh);
        return mesh;
      };
      k.nearTrunkMesh = bind(this._mkInstanced(geos.nearTrunk, barkMat, nc, k.name + '_nearTrunk', true), k.nearMatrix, k.nearColor);
      k.nearCanopyMesh = bind(this._mkInstanced(geos.nearCanopy, leafMat, nc, k.name + '_nearCanopy', true), k.nearMatrix, k.nearColor);
      k.midTrunkMesh = bind(this._mkInstanced(geos.midTrunk, barkMat, mc, k.name + '_midTrunk', true), k.midMatrix, k.midColor);
      k.midCanopyMesh = bind(this._mkInstanced(geos.midCanopy, leafMat, mc, k.name + '_midCanopy', true), k.midMatrix, k.midColor);

      // Far cards are static: translation + uniform scale only, so the vertex
      // shader can billboard them in the instance's own frame for free.
      const cardMesh = this._mkInstanced(geos.card, cardMat, Math.max(total, 1), k.name + '_card', false);
      const cm = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(total, 1) * 16), 16);
      const cc = new THREE.InstancedBufferAttribute(new Float32Array(Math.max(total, 1) * 3), 3);
      const arr = cm.array, carr = cc.array;
      for (let i = 0; i < total; i++) {
        const t = k.trees[i];
        const s = this.treeScale[t];
        const o = i * 16;
        arr[o] = s; arr[o + 5] = s; arr[o + 10] = s; arr[o + 15] = 1;
        arr[o + 12] = this.treePos[t * 3];
        arr[o + 13] = this.treePos[t * 3 + 1];
        arr[o + 14] = this.treePos[t * 3 + 2];
        carr[i * 3] = this.treeTint[t * 3];
        carr[i * 3 + 1] = this.treeTint[t * 3 + 1];
        carr[i * 3 + 2] = this.treeTint[t * 3 + 2];
      }
      cardMesh.instanceMatrix = cm;
      cardMesh.instanceColor = cc;
      cardMesh.count = total;
      k.cardMesh = cardMesh;
      k.meshes.push(cardMesh);
    }
  }

  // -------------------------------------------------------------------------
  // Ground cover
  // -------------------------------------------------------------------------

  _staticScatter(name, geo, mat, count, accept, sizeFn) {
    const rng = this.rng.fork(name);
    const half = ISLAND.size * 0.5 - 40;
    const mArr = new Float32Array(Math.max(count, 1) * 16);
    const cArr = new Float32Array(Math.max(count, 1) * 3);
    let placed = 0;
    for (let a = 0; a < count * 12 && placed < count; a++) {
      const x = rng.range(-half, half);
      const z = rng.range(-half, half);
      const h = this._ground(x, z);
      const slope = this._slope(x, z);
      const surf = this._surface(x, z);
      if (!accept(x, z, h, slope, surf, rng)) continue;
      const s = sizeFn(x, z, h, rng);
      const rot = rng.range(0, TAU);
      const c = Math.cos(rot), si = Math.sin(rot);
      const o = placed * 16;
      mArr[o] = c * s; mArr[o + 2] = -si * s;
      mArr[o + 5] = s * rng.range(0.8, 1.25);
      mArr[o + 8] = si * s; mArr[o + 10] = c * s;
      mArr[o + 12] = x; mArr[o + 13] = h - 0.08; mArr[o + 14] = z;
      mArr[o + 15] = 1;
      const warm = rng.gauss(0, 0.09);
      const val = 1 + rng.gauss(0, 0.08);
      cArr[placed * 3] = clamp(val * (1 + warm * 1.4), 0.6, 1.5);
      cArr[placed * 3 + 1] = clamp(val * (1 + warm * 0.2), 0.6, 1.5);
      cArr[placed * 3 + 2] = clamp(val * (1 - warm * 1.5), 0.6, 1.5);
      placed++;
    }
    const mesh = this._mkInstanced(geo, mat, Math.max(placed, 1), name, false);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(mArr, 16);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(cArr, 3);
    mesh.count = placed;
    this._geometries.push(geo);
    return mesh;
  }

  _buildGround() {
    const T = this._targetTrees;

    // --- shrubs ---------------------------------------------------------------
    const shrubGeo = buildBush(1.15, 0.95, 1.15, 7, HUE.shrub, 0.66, 3).build(true);
    this.shrubMesh = this._staticScatter('shrub', shrubGeo, this.matShrub,
      Math.round(T * 0.34),
      (x, z, h, slope, surf, rng) => {
        if (h < 1.2 || slope > 0.72) return false;
        if (surf === SURFACE.WATER) return false;
        const g = this._groveField(x, z, h);
        // Shrubs like the edges of groves and the open scree the trees refuse.
        const d = surf === SURFACE.STONE ? 0.35 : 0.28 + g.d * 0.55;
        if (rng.next() > d) return false;
        return this._roadClear(x, z, 1.4);
      },
      (x, z, h, rng) => rng.range(0.7, 1.5));

    // --- hedges: rows following the contour ------------------------------------
    const hedgeGeo = buildBush(2.3, 1.05, 0.75, 9, HUE.hedge, 0.72, 21).build(true);
    this.hedgeMesh = this._buildHedges(hedgeGeo, Math.round(T * 0.10));

    // --- flowers ---------------------------------------------------------------
    const flowerGeo = buildGroundPatch(0.34, 4, [1, 1, 1], 0.12).build(true);
    this.flowerMesh = this._staticScatter('flower', flowerGeo, this.matFlower,
      Math.round(T * 0.30),
      (x, z, h, slope, surf) => {
        if (surf !== SURFACE.GRASS || h < 2 || slope > 0.28) return false;
        // Tight worley cells: flowers belong in a few blazing drifts, not as an
        // even confetti dusting. Evenly scattered highlights over an entire
        // meadow read as frost or litter and destroy the value structure of the
        // grass they are supposed to be sitting in.
        const w = worley2(x * 0.03 + 5.1, z * 0.03 - 2.2);
        if (w.f1 > 0.30) return false;
        return this._roadClear(x, z, 0.8);
      },
      (x, z, h, rng) => rng.range(0.5, 1.05));
    // Flower colour is the one place the ember palette gets to shout.
    this._recolourFlowers();

    // --- reeds at the waterline ------------------------------------------------
    const reedGeo = buildTuft(3, 1.9, 0.20, 4,
      tintMul('#4c7a46', GRASS_TARGET), tintMul('#c2b95f', GRASS_TARGET), 0.62).build(true);
    this.reedMesh = this._staticScatter('reed', reedGeo, this.matReed,
      Math.round(T * 0.22),
      (x, z, h, slope, surf) => {
        if (h < -0.25 || h > 1.5 || slope > 0.24) return false;
        return this._roadClear(x, z, 0.8);
      },
      (x, z, h, rng) => rng.range(0.75, 1.35));

    // --- moss on rock ----------------------------------------------------------
    const mossGeo = buildGroundPatch(1.1, 6, HUE.moss, 0.1).build(true);
    this.mossMesh = this._buildMoss(mossGeo, Math.round(T * 0.3));

    // --- rolling grass ---------------------------------------------------------
    this._buildGrass();
  }

  _recolourFlowers() {
    const mesh = this.flowerMesh;
    if (!mesh || !mesh.instanceColor) return;
    const rng = this.rng.fork('flowerHue');
    // No near-white and no violet. Both read as lavender speckle once they are
    // half a metre tall in a green field, and lavender speckle is the exact
    // signature of frost — the wrong season, in the wrong shot.
    const swatches = [HEX.blossom, HEX.popYellow, HEX.popMagenta,
      HEX.popOrange, HEX.blossomDeep, HEX.popYellow, HEX.sunsetRose];
    const arr = mesh.instanceColor.array;
    for (let i = 0; i < mesh.count; i++) {
      // Colour is a multiplier against the pink blossom texture, so pick the
      // ratio that lands on the swatch rather than the swatch itself.
      const c = tintMul(rng.pick(swatches), BLOSSOM_TARGET);
      const v = rng.range(0.85, 1.2);
      arr[i * 3] = clamp(c[0] * v, 0.3, 2.2);
      arr[i * 3 + 1] = clamp(c[1] * v, 0.3, 2.2);
      arr[i * 3 + 2] = clamp(c[2] * v, 0.3, 2.2);
    }
    mesh.instanceColor.needsUpdate = true;
  }

  _buildHedges(geo, count) {
    const rng = this.rng.fork('hedge');
    const half = ISLAND.size * 0.5 - 60;
    const mArr = new Float32Array(Math.max(count, 1) * 16);
    const cArr = new Float32Array(Math.max(count, 1) * 3);
    let placed = 0;
    let guard = 0;
    while (placed < count && guard++ < count * 30) {
      const sx = rng.range(-half, half);
      const sz = rng.range(-half, half);
      const h0 = this._ground(sx, sz);
      if (h0 < 3 || h0 > 90) continue;
      if (this._slope(sx, sz) > 0.26) continue;
      if (this._surface(sx, sz) !== SURFACE.GRASS) continue;
      // Contour direction: perpendicular to the surface gradient.
      if (this.heightfield && this.heightfield.normal) {
        this.heightfield.normal(sx, sz, _norm);
      } else {
        _norm.set(0, 1, 0);
      }
      let dx = -_norm.z, dz = _norm.x;
      const dl = Math.hypot(dx, dz);
      if (dl < 1e-3) { dx = 1; dz = 0; } else { dx /= dl; dz /= dl; }
      const run = rng.int(4, 9);
      for (let i = 0; i < run && placed < count; i++) {
        const x = sx + dx * i * 3.3;
        const z = sz + dz * i * 3.3;
        const h = this._ground(x, z);
        if (h < 2 || this._slope(x, z) > 0.34) break;
        if (!this._roadClear(x, z, 1.8)) continue;
        const rot = Math.atan2(dx, dz);
        const s = rng.range(0.85, 1.15);
        const c = Math.cos(rot), si = Math.sin(rot);
        const o = placed * 16;
        mArr[o] = c * s; mArr[o + 2] = -si * s;
        mArr[o + 5] = s * rng.range(0.85, 1.2);
        mArr[o + 8] = si * s; mArr[o + 10] = c * s;
        mArr[o + 12] = x; mArr[o + 13] = h - 0.12; mArr[o + 14] = z;
        mArr[o + 15] = 1;
        const v = 1 + rng.gauss(0, 0.07);
        cArr[placed * 3] = v; cArr[placed * 3 + 1] = v * 1.02; cArr[placed * 3 + 2] = v * 0.96;
        placed++;
      }
    }
    const mesh = this._mkInstanced(geo, this.matHedge, Math.max(placed, 1), 'hedge', true);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(mArr, 16);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(cArr, 3);
    mesh.count = placed;
    this._geometries.push(geo);
    return mesh;
  }

  /** Moss lies flat on rock, so it is oriented to the surface, not to gravity. */
  _buildMoss(geo, count) {
    const rng = this.rng.fork('moss');
    const half = ISLAND.size * 0.5 - 40;
    const mArr = new Float32Array(Math.max(count, 1) * 16);
    const cArr = new Float32Array(Math.max(count, 1) * 3);
    const m = new THREE.Matrix4();
    let placed = 0;
    for (let a = 0; a < count * 14 && placed < count; a++) {
      const x = rng.range(-half, half);
      const z = rng.range(-half, half);
      const h = this._ground(x, z);
      if (h < 0.8) continue;
      const surf = this._surface(x, z);
      const slope = this._slope(x, z);
      if (surf !== SURFACE.STONE && !(surf === SURFACE.DIRT && slope > 0.3)) continue;
      if (slope > 0.85) continue;
      if (!this._roadClear(x, z, 1.0)) continue;
      if (this.heightfield && this.heightfield.normal) this.heightfield.normal(x, z, _norm);
      else _norm.set(0, 1, 0);
      _quat.setFromUnitVectors(_up, _norm);
      const s = rng.range(0.7, 1.7);
      _v3a.set(s, s, s);
      _v3b.set(x, h + 0.04, z);
      m.compose(_v3b, _quat, _v3a);
      m.toArray(mArr, placed * 16);
      const v = rng.range(0.75, 1.2);
      cArr[placed * 3] = v * 0.92; cArr[placed * 3 + 1] = v; cArr[placed * 3 + 2] = v * 0.9;
      placed++;
    }
    const mesh = this._mkInstanced(geo, this.matMoss, Math.max(placed, 1), 'moss', false);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(mArr, 16);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(cArr, 3);
    mesh.count = placed;
    this._geometries.push(geo);
    return mesh;
  }

  /**
   * Tall grass as a toroidal rolling grid. Each cell owns a fixed slice of the
   * instance buffer; when the camera moves the cell that maps to a slot changes
   * and only that slice is rewritten. No reallocation, ever, and only a handful
   * of cells are refilled per frame so there is never a hitch.
   */
  _buildGrass() {
    const B = this.budget;
    const tufts = Math.round(clamp(B.grassCount / 2.1, 0, 44000)
      * clamp(Settings.get('foliageDensity', 1), 0.1, 2));
    this.grassTufts = tufts;
    if (tufts <= 0) { this.grassMesh = null; return; }

    const cellSize = 8;
    const dim = Math.max(3, Math.ceil((this.grassRadius * 2) / cellSize) | 1);
    const perCell = Math.max(4, Math.floor(tufts / (dim * dim)));
    const total = dim * dim * perCell;

    this.grass = {
      cellSize, dim, perCell, total,
      owner: new Int32Array(dim * dim).fill(0x7fffffff),
      ownerZ: new Int32Array(dim * dim).fill(0x7fffffff),
      cursor: 0,
    };

    // Root deep and cool, tip warm but still unmistakably GREEN. A cream tip
    // plus a rim light plus back-translucency stacks three near-white terms on
    // the one part of the blade that is always against the sky.
    const geo = buildTuft(5, 0.58, 0.40, 3,
      tintMul('#41703c', GRASS_TARGET), tintMul('#93bd4c', GRASS_TARGET), 0.80).build(true);
    this._geometries.push(geo);
    const mesh = this._mkInstanced(geo, this.matGrass, total, 'grass', false);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(new Float32Array(total * 16), 16);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(new Float32Array(total * 3), 3);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.instanceColor.setUsage(THREE.DynamicDrawUsage);
    mesh.count = total;
    this.grassMesh = mesh;
  }

  _buildPetals() {
    const n = this._petalCount;
    this.matPetal = this._own(createFoliageToonMaterial({
      color: new THREE.Color(BLOSSOM_TARGET).convertSRGBToLinear(),
      vertexColors: true, wind: 0, steps: 2,
      translucency: 1.9, rimStrength: 0.5, rimPower: 2.0, rimThreshold: 0.5,
      wrap: 0.7, wrapGlow: 0.34,
      // A petal is 2 mm of tissue: it never has a dark side, it has a slightly
      // cooler side. Almost no value drop and almost no hue rotation.
      shadeDark: 0.92, shadeSat: 1.05, shadeTint: 0.20, shadowDepth: 0.62,
      side: THREE.DoubleSide, dither: false, cache: false,
    }), null, 0);
    this._patchPetal(this.matPetal);
    if (n <= 0) { this.petalMesh = null; return; }

    const geo = buildPetal().build();
    this._geometries.push(geo);
    const rng = this.rng.fork('petals');
    const seeds = new Float32Array(n * 4);
    const cols = new Float32Array(n * 3);
    const mats = new Float32Array(n * 16);
    for (let i = 0; i < n; i++) {
      seeds[i * 4] = rng.next();
      seeds[i * 4 + 1] = rng.next();
      seeds[i * 4 + 2] = rng.next();
      // Two thirds blossom, one third autumn leaf; the leaves key off overall
      // tree density so they drift through any forest, not only the cherries.
      seeds[i * 4 + 3] = rng.next() < 0.66 ? 0 : 1;
      const leaf = seeds[i * 4 + 3] > 0.5;
      // Both sets stay inside one warm family. A cool "paper" white reads as
      // lavender litter against a blue sky and a leaf-green petal reads as a
      // bug, so neither is in the hat.
      const c = leaf
        ? tintMul(rng.pick(['#e8a24a', HEX.popOrange, HEX.grassDry, HEX.roofRust,
          HEX.sunWarm]), BLOSSOM_TARGET)
        : tintMul(rng.pick([HEX.blossom, HEX.blossomDeep, '#fff0e2', HEX.blossom,
          HEX.sunsetRose]), BLOSSOM_TARGET);
      const v = rng.range(0.9, 1.2);
      cols[i * 3] = c[0] * v; cols[i * 3 + 1] = c[1] * v; cols[i * 3 + 2] = c[2] * v;
      mats[i * 16] = 1; mats[i * 16 + 5] = 1; mats[i * 16 + 10] = 1; mats[i * 16 + 15] = 1;
    }
    geo.setAttribute('aPetal', new THREE.InstancedBufferAttribute(seeds, 4));
    const mesh = this._mkInstanced(geo, this.matPetal, n, 'petals', false);
    mesh.instanceMatrix = new THREE.InstancedBufferAttribute(mats, 16);
    mesh.instanceColor = new THREE.InstancedBufferAttribute(cols, 3);
    mesh.count = n;
    mesh.renderOrder = 2;
    this.petalMesh = mesh;
  }

  // -------------------------------------------------------------------------
  // Runtime
  // -------------------------------------------------------------------------

  setCamera(camera) { this.camera = camera; }

  update(dt, state) {
    const d = dt || 0;
    this._time += d;
    if (!this.camera) return;

    this.camera.updateMatrixWorld();
    _camWorld.setFromMatrixPosition(this.camera.matrixWorld);
    this.root.updateMatrixWorld();
    _invRoot.copy(this.root.matrixWorld).invert();
    _camLocal.copy(_camWorld).applyMatrix4(_invRoot);
    this.U.cam.value.copy(_camLocal);

    const D = this.U.disturb.value;
    for (let i = 0; i < DISTURB_N; i++) {
      const e = D[i];
      if (e.w > 0) {
        e.w *= Math.exp(-d * 1.9);
        if (e.w < 0.005) e.w = 0;
      }
    }

    this._refreshTimer += d;
    if (this._refreshTimer > 0.07 ||
        _camLocal.distanceToSquared(this._lastRefresh) > 16) {
      this._refreshTimer = 0;
      this._lastRefresh.copy(_camLocal);
      this._refreshLod(_camLocal);
    }
    this._updateGrass(_camLocal);
  }

  /** The car pushes grass, flowers and reeds aside as it goes through. */
  disturb(point, radius, strength) {
    if (!point) return;
    const s = clamp(strength === undefined ? 1 : strength, 0, 3);
    if (s <= 0.01) return;
    const D = this.U.disturb.value;
    // Reuse the entry closest to this point so a car driving in a straight line
    // does not consume the whole ring buffer in half a second.
    let slot = -1, best = 1e9;
    for (let i = 0; i < DISTURB_N; i++) {
      if (D[i].w <= 0) { slot = i; break; }
      const dx = D[i].x - point.x, dz = D[i].y - point.z;
      const dd = dx * dx + dz * dz;
      if (dd < best) { best = dd; slot = i; }
    }
    if (best < 9 && D[slot].w > 0) {
      D[slot].x = point.x; D[slot].y = point.z;
      D[slot].z = Math.max(D[slot].z, radius || 3);
      D[slot].w = Math.max(D[slot].w, s);
      return;
    }
    slot = this._disturbSlot;
    this._disturbSlot = (this._disturbSlot + 1) % DISTURB_N;
    D[slot].set(point.x, point.z, Math.max(radius || 3, 1.2), s);
  }

  /**
   * Assign every tree within the mid radius to a LOD bucket and write its
   * instance matrix. Only grid cells inside the radius are visited, so this
   * touches a few hundred trees rather than the whole island.
   */
  _refreshLod(cam) {
    const g = this._grid;
    if (!g) return;
    if (!this._treeSolid) this._buildColliderTable();
    for (const k of this.kinds) { k.nearN = 0; k.midN = 0; }

    const R = this.midRadius;
    const band = this.fadeBand;
    const nearR = this.nearRadius;
    const cell = g.cell, dim = g.dim, half = g.half;
    const i0 = clamp(Math.floor((cam.x - R + half) / cell), 0, dim - 1);
    const i1 = clamp(Math.floor((cam.x + R + half) / cell), 0, dim - 1);
    const j0 = clamp(Math.floor((cam.z - R + half) / cell), 0, dim - 1);
    const j1 = clamp(Math.floor((cam.z + R + half) / cell), 0, dim - 1);
    const R2 = R * R;
    const colR2 = this.colliderRadius * this.colliderRadius;

    const solid = this._treeSolid;
    const candMax = _candIdx.length;
    let candN = 0;

    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const c = j * dim + i;
        const s0 = g.start[c], s1 = g.start[c + 1];
        for (let p = s0; p < s1; p++) {
          const t = g.items[p];
          const dx = this.treePos[t * 3] - cam.x;
          const dz = this.treePos[t * 3 + 2] - cam.z;
          const d2 = dx * dx + dz * dz;
          if (d2 > R2) continue;
          const dist = Math.sqrt(d2);
          const k = this.kinds[this.treeKind[t]];

          const toMid = smoothstep(nearR - band, nearR, dist);
          const fNear = 1 - toMid;
          const fMid = toMid * (1 - smoothstep(R - this.cardBand, R, dist));

          if (fNear > 0.004 && k.nearN < k.nearCap) {
            this._writeInstance(k.nearMatrix.array, k.nearColor.array, k.nearN, t);
            k.nearFade.array[k.nearN] = fNear;
            k.nearN++;
          }
          if (fMid > 0.004 && k.midN < k.midCap) {
            this._writeInstance(k.midMatrix.array, k.midColor.array, k.midN, t);
            // Negative: the mid level owns the top half of the dither range.
            k.midFade.array[k.midN] = -fMid;
            k.midN++;
          }
          if (d2 < colR2 && solid[t] && candN < candMax) {
            _candIdx[candN] = t;
            _candD2[candN] = d2;
            candN++;
          }
        }
      }
    }

    // Spend the cap on the NEAREST candidates, not on whichever ones the grid
    // scan happened to reach first. Only pay for the ordering when it matters.
    const cap = this.colliderCap;
    const keep = candN > cap ? cap : candN;
    if (candN > cap) _candSortByDistance(candN);
    const mask = this._wantMask;
    mask.fill(0);
    for (let q = 0; q < keep; q++) mask[_candIdx[q]] = 1;

    for (const k of this.kinds) {
      k.nearTrunkMesh.count = k.nearN;
      k.nearCanopyMesh.count = k.nearN;
      k.midTrunkMesh.count = k.midN;
      k.midCanopyMesh.count = k.midN;
      k.nearMatrix.needsUpdate = true;
      k.nearColor.needsUpdate = true;
      k.nearFade.needsUpdate = true;
      k.midMatrix.needsUpdate = true;
      k.midColor.needsUpdate = true;
      k.midFade.needsUpdate = true;
    }

    this._syncColliders(keep);
  }

  _writeInstance(m, c, slot, t) {
    const o = slot * 16;
    const s = this.treeScale[t];
    const rot = this.treeRot[t];
    const ca = Math.cos(rot) * s, sa = Math.sin(rot) * s;
    m[o] = ca; m[o + 1] = 0; m[o + 2] = -sa; m[o + 3] = 0;
    m[o + 4] = 0; m[o + 5] = s; m[o + 6] = 0; m[o + 7] = 0;
    m[o + 8] = sa; m[o + 9] = 0; m[o + 10] = ca; m[o + 11] = 0;
    m[o + 12] = this.treePos[t * 3];
    m[o + 13] = this.treePos[t * 3 + 1];
    m[o + 14] = this.treePos[t * 3 + 2];
    m[o + 15] = 1;
    const co = slot * 3;
    c[co] = this.treeTint[t * 3];
    c[co + 1] = this.treeTint[t * 3 + 1];
    c[co + 2] = this.treeTint[t * 3 + 2];
  }

  /**
   * Precompute which trees are thick enough to earn a collider, and size the
   * streaming scratch. Saplings under 16 cm of trunk radius are driven through
   * either way, so letting them into the candidate list would spend cap slots
   * that never become colliders.
   */
  _buildColliderTable() {
    const n = this.treeCount || 0;
    this._wantMask = new Uint8Array(n);
    this._treeSolid = new Uint8Array(n);
    this._treeRadius = new Float32Array(n);
    this._treeColH = new Float32Array(n);
    for (let t = 0; t < n; t++) {
      const k = this.kinds[this.treeKind[t]];
      if (!k || !k.geo) continue;
      const s = this.treeScale[t];
      const r = k.geo.trunkRadius * s * (k.geo.clump ? 1.5 : 1.05);
      this._treeRadius[t] = r;
      this._treeColH[t] = k.geo.height * s * 0.9;
      this._treeSolid[t] = r >= 0.16 ? 1 : 0;
    }
    _candReserve(n);
  }

  /**
   * Trunk colliders are streamed. `ColliderSet` is a linear scan, so parking
   * 6500 permanent cylinders in it would tax every wheel query in the game;
   * only the trees you could actually hit are registered.
   *
   * `_candIdx[0..n)` holds this refresh's winners, nearest first, already
   * capped, and `_wantMask` is their membership set.
   */
  _syncColliders(n) {
    const set = this.collision && this.collision.colliders;
    if (!set || !set.addCylinder) return;
    const active = this._activeColliders;
    const mask = this._wantMask;

    for (const [t, id] of active) {
      if (!mask[t]) {
        set.remove(id);
        active.delete(t);
      }
    }
    for (let q = 0; q < n; q++) {
      const t = _candIdx[q];
      if (active.has(t)) continue;
      if (active.size >= this.colliderCap) break;
      const k = this.kinds[this.treeKind[t]];
      const r = this._treeRadius[t];
      const hgt = this._treeColH[t];
      _v3a.set(this.treePos[t * 3], this.treePos[t * 3 + 1] + hgt * 0.5,
        this.treePos[t * 3 + 2]);
      const id = set.addCylinder(_v3a, r, hgt, null, SURFACE.WOOD,
        { kind: 'tree', species: k.name, index: t });
      active.set(t, id);
    }
  }

  // -------------------------------------------------------------------------
  // Rolling grass grid
  // -------------------------------------------------------------------------

  _updateGrass(cam) {
    const G = this.grass;
    const mesh = this.grassMesh;
    if (!G || !mesh) return;

    const cs = G.cellSize, dim = G.dim;
    const h = (dim - 1) >> 1;
    const ccx = Math.floor(cam.x / cs);
    const ccz = Math.floor(cam.z / cs);
    const baseX = ccx - h, baseZ = ccz - h;

    const mAttr = mesh.instanceMatrix;
    const cAttr = mesh.instanceColor;
    if (mAttr.clearUpdateRanges) { mAttr.clearUpdateRanges(); cAttr.clearUpdateRanges(); }
    let dirty = false;
    let budgetLeft = 6;

    const cells = dim * dim;
    for (let scan = 0; scan < cells && budgetLeft > 0; scan++) {
      const slot = (G.cursor + scan) % cells;
      const si = slot % dim;
      const sj = (slot / dim) | 0;
      const cx = baseX + (((si - baseX) % dim) + dim) % dim;
      const cz = baseZ + (((sj - baseZ) % dim) + dim) % dim;
      if (G.owner[slot] === cx && G.ownerZ[slot] === cz) continue;
      G.owner[slot] = cx;
      G.ownerZ[slot] = cz;
      this._fillGrassCell(slot, cx, cz, mAttr.array, cAttr.array);
      if (mAttr.addUpdateRange) {
        mAttr.addUpdateRange(slot * G.perCell * 16, G.perCell * 16);
        cAttr.addUpdateRange(slot * G.perCell * 3, G.perCell * 3);
      }
      dirty = true;
      budgetLeft--;
      G.cursor = (slot + 1) % cells;
    }

    if (dirty) {
      mAttr.needsUpdate = true;
      cAttr.needsUpdate = true;
    }
  }

  _fillGrassCell(slot, cx, cz, m, c) {
    const G = this.grass;
    const cs = G.cellSize;
    const n = G.perCell;
    const ox = cx * cs, oz = cz * cs;
    // A tiny deterministic LCG seeded from the cell coordinate: the same cell
    // always regrows the same grass, and nothing allocates.
    let st = ((hash2(cx | 0, cz | 0) * 4294967296) | 0) >>> 0;
    const rnd = () => {
      st = (Math.imul(st, 1664525) + 1013904223) >>> 0;
      return st / 4294967296;
    };

    for (let i = 0; i < n; i++) {
      const o = (slot * n + i) * 16;
      const co = (slot * n + i) * 3;
      const x = ox + rnd() * cs;
      const z = oz + rnd() * cs;
      const gh = this._ground(x, z);
      const slope = this._slope(x, z);
      const surf = this._surface(x, z);
      let ok = gh > 0.6 && slope < 0.52 &&
        (surf === SURFACE.GRASS || (surf === SURFACE.DIRT && rnd() < 0.35));
      // Density thins out with slope and clusters into tussocks.
      if (ok) {
        const w = worley2(x * 0.055 + 1.7, z * 0.055 - 3.3);
        if (rnd() > 0.78 + 0.22 * smoothstep(0.95, 0.15, w.f1)) ok = false;
      }
      if (ok && !this._roadClear(x, z, 0.2)) ok = false;

      if (!ok) {
        m[o] = 0; m[o + 5] = 0; m[o + 10] = 0; m[o + 15] = 1;
        m[o + 1] = m[o + 2] = m[o + 3] = m[o + 4] = 0;
        m[o + 6] = m[o + 7] = m[o + 8] = m[o + 9] = 0;
        m[o + 11] = 0; m[o + 12] = x; m[o + 13] = gh; m[o + 14] = z;
        c[co] = c[co + 1] = c[co + 2] = 1;
        continue;
      }

      const s = 0.80 + rnd() * 0.55;
      const rot = rnd() * TAU;
      const ca = Math.cos(rot) * s, sa = Math.sin(rot) * s;
      const sy = s * (0.82 + rnd() * 0.55);
      m[o] = ca; m[o + 1] = 0; m[o + 2] = -sa; m[o + 3] = 0;
      m[o + 4] = 0; m[o + 5] = sy; m[o + 6] = 0; m[o + 7] = 0;
      m[o + 8] = sa; m[o + 9] = 0; m[o + 10] = ca; m[o + 11] = 0;
      m[o + 12] = x; m[o + 13] = gh - 0.06; m[o + 14] = z; m[o + 15] = 1;

      // Grass hue drifts across a field in slow patches; a uniform green lawn
      // is the fastest way to make an island look like a toy.
      const drift = fbm2(x * 0.011, z * 0.011, 3) - 0.5;
      const dry = clamp01(0.5 + drift * 2.2);
      c[co] = clamp(0.9 + dry * 0.42 + (rnd() - 0.5) * 0.14, 0.6, 1.6);
      c[co + 1] = clamp(1.02 + dry * 0.10 + (rnd() - 0.5) * 0.12, 0.6, 1.6);
      c[co + 2] = clamp(0.98 - dry * 0.30 + (rnd() - 0.5) * 0.12, 0.5, 1.6);
    }
  }

  // -------------------------------------------------------------------------
  // Introspection (used by the preview page to frame shots on real content)
  // -------------------------------------------------------------------------

  /** Nearest placed tree of a species, or null. `out` receives x/y/z/scale. */
  findNearest(species, x, z, out) {
    const kinds = SPECIES_KINDS[species];
    if (!kinds) return null;
    let best = -1, bestD = Infinity;
    for (let i = 0; i < this.treeCount; i++) {
      if (kinds.indexOf(this.treeKind[i]) < 0) continue;
      const dx = this.treePos[i * 3] - x;
      const dz = this.treePos[i * 3 + 2] - z;
      const d = dx * dx + dz * dz;
      if (d < bestD) { bestD = d; best = i; }
    }
    if (best < 0) return null;
    const o = out || {};
    o.x = this.treePos[best * 3];
    o.y = this.treePos[best * 3 + 1];
    o.z = this.treePos[best * 3 + 2];
    o.scale = this.treeScale[best];
    o.height = this.kinds[this.treeKind[best]].geo.height * o.scale;
    o.index = best;
    return o;
  }

  /**
   * The densest patch of a species inside a search box — how the preview page
   * finds a real grove to point a camera at instead of guessing coordinates.
   */
  findGrove(species, radius, out) {
    const kinds = SPECIES_KINDS[species];
    if (!kinds) return null;
    let bx = 0, bz = 0, bestN = -1;
    const r2 = radius * radius;
    for (let i = 0; i < this.treeCount; i += 1) {
      if (kinds.indexOf(this.treeKind[i]) < 0) continue;
      const x = this.treePos[i * 3], z = this.treePos[i * 3 + 2];
      let n = 0;
      for (let j = 0; j < this.treeCount; j++) {
        if (kinds.indexOf(this.treeKind[j]) < 0) continue;
        const dx = this.treePos[j * 3] - x, dz = this.treePos[j * 3 + 2] - z;
        if (dx * dx + dz * dz < r2) n++;
      }
      if (n > bestN) { bestN = n; bx = x; bz = z; }
    }
    if (bestN < 0) return null;
    const o = out || {};
    o.x = bx; o.z = bz; o.y = this._ground(bx, bz); o.count = bestN;
    return o;
  }

  get stats() {
    let near = 0, mid = 0;
    for (const k of this.kinds) { near += k.nearN || 0; mid += k.midN || 0; }
    return {
      trees: this.treeCount, near, mid,
      grass: this.grass ? this.grass.total : 0,
      petals: this.petalMesh ? this.petalMesh.count : 0,
      colliders: this._activeColliders.size,
    };
  }

  // -------------------------------------------------------------------------

  dispose() {
    const set = this.collision && this.collision.colliders;
    if (set && set.remove) {
      for (const id of this._activeColliders.values()) set.remove(id);
    }
    this._activeColliders.clear();

    if (this.root.parent) this.root.parent.remove(this.root);
    this.root.traverse((o) => {
      if (o.isInstancedMesh) {
        o.instanceMatrix = null;
        o.instanceColor = null;
      }
    });
    this.root.clear();

    for (const g of this._geometries) g.dispose();
    this._geometries.length = 0;
    for (const m of this._materials) {
      if (m.userData && m.userData.toonDepthMaterial) m.userData.toonDepthMaterial.dispose();
      m.dispose();
    }
    this._materials.length = 0;
    // Tex.get() results are owned by the asset cache; only our own textures die.
    for (const t of this._textures) t.dispose();
    this._textures.length = 0;
    this.kinds = [];
  }
}

