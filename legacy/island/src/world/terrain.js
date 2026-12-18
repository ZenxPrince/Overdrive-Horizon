/**
 * PAINTERLY TERRAIN — the island's skin.
 *
 * Two halves, and the second one is the job:
 *
 * 1. GEOMETRY. A skirted quadtree over the heightfield's whole domain. Every
 *    node is a fixed NxN grid, so a node's vertex spacing is `size / N` and
 *    refining one level halves it. Nodes are built lazily against a per-frame
 *    millisecond budget and cached; a parent is never hidden until all four of
 *    its children have real meshes, which is what makes streaming invisible
 *    (you get a coarser surface for a few frames, never a hole and never a
 *    hitch). Cracks between neighbouring levels are covered by skirts rather
 *    than by stitching, because stitching needs a restricted quadtree and a
 *    per-node index buffer, and skirts need neither.
 *
 * 2. THE MATERIAL, which is the whole job. It is built on `createToonMaterial`
 *    and then further injected, so the cel banding, the cool-shadow hue shift,
 *    the warm haze and the shadow maps all still come from `toon.js` — this
 *    module only replaces the *albedo*.
 *
 *    The governing idea: COLOUR IS AUTHORED, TEXTURE IS MODULATION. A ground
 *    shader that lets the texture sheets be the colour can only ever be as good
 *    as the average of two tiling images, which is mud. So every layer's colour
 *    is instead mixed from a three-stop palette ramp driven by a *painted tone
 *    field*, and the texture sheet is divided by its own average and applied as
 *    a ratio on top. Distance then costs grain and never colour, the detail
 *    cascade falls out for free, and the hillsides read as deliberate masses.
 *
 *    In order, per pixel:
 *      - a TONE FIELD: two warped fbm octaves (~86 m and ~256 m masses) plus
 *        altitude, slope, curvature and sun-facing, quantised into four bands
 *        with soft risers. This is the contour banding — the bands snake around
 *        the landform because the field is dominated by noise that is itself
 *        modulated by the terrain, not by ruled altitude contours;
 *      - five layers (grass / dirt / sand / rock / cliff), each a three-stop
 *        ramp evaluated at that tone, plus dry ochre on sun-facing slopes and
 *        cool viridian in the gullies;
 *      - a top-down projection for the soil layers and a genuine two-axis slope
 *        projection for the cliff layer, so vertical rock is never smeared;
 *      - a HEIGHT BLEND between the layers — each sheet's relative luminance is
 *        its height map, and the layer whose (weight + height) wins takes the
 *        pixel. Linear alpha blends average two pigments into mud; height
 *        blends interlock, which is what a painted edge actually looks like;
 *      - a thin warm ink line exactly where the winning MATERIAL changes, its
 *        width held constant in pixels with `fwidth`, measured off the smooth
 *        weights (never off the textured heights, or every boulder ends up in a
 *        spiderweb of spurious contour lines);
 *      - wetness near the waterline and along the river, then pale scree and
 *        warm-cream snow on the peak.
 *
 * Surface classification comes from `heightfield.surfaceAt`, baked once into a
 * small splat texture and then domain-warped per pixel — calling `surfaceAt`
 * per vertex would cost milliseconds per chunk and would make streaming visible.
 *
 * CURVATURE is a per-vertex attribute, not a screen-space derivative. dFdx of
 * an interpolated normal is constant across a triangle, so a gully tint driven
 * from it paints every triangle a slightly different colour and the whole
 * hillside facets. Sampling the heightfield's Laplacian at a FIXED 4 m stencil
 * (fixed, so every LOD level agrees and a level change cannot shift the tint)
 * gives a smooth interpolated field instead.
 *
 * Z-FIGHTING WITH THE ROAD: the road system lays tarmac on the corridor that
 * `carveRoad` flattened, and the terrain samples that same flattened field, so
 * the two surfaces are deliberately coincident to within interpolation error.
 * Rather than sink the corridor (which would open a visible lip at the road's
 * edge where the tarmac stops), the terrain material carries a polygon offset
 * that pushes it a hair further from the eye. The road always wins the depth
 * test, at every distance, with no geometry change and no gap.
 */

import * as THREE from 'three';
import { COL, SURFACE } from '../art/palette.js';
import { Tex } from '../core/assets.js';
import { createToonMaterial } from '../art/toon.js';
import { clamp, clamp01, smoothstep } from '../core/rng.js';

// ---------------------------------------------------------------------------
// Per-tier budgets
// ---------------------------------------------------------------------------

const TIER = {
  low: { grid: 12, maxDepth: 5, k: 1.5, maxNodes: 210, buildMs: 2.0, splat: 128, bump: 0.26 },
  medium: { grid: 16, maxDepth: 6, k: 1.8, maxNodes: 330, buildMs: 2.6, splat: 192, bump: 0.36 },
  high: { grid: 20, maxDepth: 7, k: 2.0, maxNodes: 470, buildMs: 3.2, splat: 256, bump: 0.44 },
  ultra: { grid: 24, maxDepth: 7, k: 2.4, maxNodes: 660, buildMs: 3.8, splat: 320, bump: 0.50 },
};

/** Below this the sea is opaque and the floor is never seen — do not mesh it. */
const DEEP_CULL_Y = -15;

/** Where the peak turns to pale scree and then to snow. */
const SNOW_LINE = 172;

/**
 * Stencil half-width for the curvature probe, in metres. Fixed rather than
 * derived from the node's vertex spacing so that a chunk at depth 4 and a chunk
 * at depth 7 report the same curvature for the same ground — otherwise an LOD
 * change would visibly repaint the gullies.
 */
const CURV_STEP = 4.0;

// ---------------------------------------------------------------------------
// GLSL
// ---------------------------------------------------------------------------

const TERRAIN_PARS = /* glsl */ `
uniform sampler2D uTGrass;
uniform sampler2D uTDirt;
uniform sampler2D uTSand;
uniform sampler2D uTRock;
uniform sampler2D uTCliff;
uniform sampler2D uSplat;

// True linear averages of the five sheets, measured off their canvases at
// build time. Dividing a sheet by its own average is what turns it from "the
// colour" into "a ratio", and the ratio is what we actually want.
uniform vec3 uAvgGrass;
uniform vec3 uAvgDirt;
uniform vec3 uAvgSand;
uniform vec3 uAvgRock;
uniform vec3 uAvgCliff;

// Three-stop palette ramps: shadow mass, body, light mass.
uniform vec3 uGrassDeep;
uniform vec3 uGrassMid;
uniform vec3 uGrassLit;
uniform vec3 uGrassDry;
uniform vec3 uGrassGully;
uniform vec3 uDirtDeep;
uniform vec3 uDirtMid;
uniform vec3 uDirtLit;
uniform vec3 uSandDeep;
uniform vec3 uSandMid;
uniform vec3 uSandLit;
uniform vec3 uRockDeep;
uniform vec3 uRockMid;
uniform vec3 uRockLit;
uniform vec3 uCliffDeep;
uniform vec3 uCliffMid;
uniform vec3 uCliffLit;

uniform vec3 uSnowColor;
uniform vec3 uScreeColor;
uniform vec3 uWetTint;
uniform vec3 uInkTint;

uniform vec4 uTileInv;        // 1/tileMeters for grass, dirt, sand, rock
uniform float uCliffTileInv;
uniform vec2 uSplatOrigin;
uniform float uSplatSpan;
uniform float uSeaLevel;
uniform float uSnowLine;
uniform float uDetailNear;
uniform float uDetailFar;
uniform float uDetailFloor;
uniform float uDetailTop;
uniform float uSatBoost;
uniform float uFarSat;
uniform float uBumpScale;
uniform float uInkStrength;
uniform float uBandAmount;
uniform float uBandSteps;
uniform float uMacroAmount;
uniform float uStrata;

varying vec3 vTerrN;
/**
 * x = TRUE surface altitude. Skirt vertices carry their grid height here, not
 *     their own dropped one, or every LOD seam would draw itself as a tone step
 *     and the cliff projection would streak down the skirt.
 * y = curvature, positive in a gully, negative on a spur.
 */
varying vec2 vTerrAux;

// Written by the albedo block, read by the normal block further down main().
float gTerrRelief;
float gTerrFar;

float terrHash12( vec2 p ) {
  vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
  p3 += dot( p3, p3.yzx + 33.33 );
  return fract( ( p3.x + p3.y ) * p3.z );
}

float terrValue( vec2 p ) {
  vec2 i = floor( p );
  vec2 f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  float a = terrHash12( i );
  float b = terrHash12( i + vec2( 1.0, 0.0 ) );
  float c = terrHash12( i + vec2( 0.0, 1.0 ) );
  float d = terrHash12( i + vec2( 1.0, 1.0 ) );
  return mix( mix( a, b, f.x ), mix( c, d, f.x ), f.y );
}

/** Three octaves. Only ever used to shape big painted masses. */
float terrFbm( vec2 p ) {
  return terrValue( p ) * 0.55
       + terrValue( p * 2.17 + 17.3 ) * 0.29
       + terrValue( p * 4.41 + 5.11 ) * 0.16;
}

/** Two octaves, for the fields where a third would not survive quantisation. */
float terrFbm2( vec2 p ) {
  return terrValue( p ) * 0.66 + terrValue( p * 2.31 + 8.7 ) * 0.34;
}

float terrLuma( vec3 c ) { return dot( c, vec3( 0.2126, 0.7152, 0.0722 ) ); }

/** Saturate around luminance. Distance must go richer, never grey. */
vec3 terrSat( vec3 c, float s ) {
  return max( vec3( 0.0 ), mix( vec3( terrLuma( c ) ), c, s ) );
}

/** Quantise into 'steps' tone bands with a narrow-but-soft riser. */
float terrBand( float x, float steps, float soft ) {
  float v = clamp( x, 0.0, 1.0 ) * steps;
  float i = floor( v );
  float f = v - i;
  float h = clamp( soft * steps * 0.5, 0.02, 0.45 );
  return clamp( ( i + smoothstep( 0.5 - h, 0.5 + h, f ) ) / steps, 0.0, 1.0 );
}

/** Shadow mass → body → light mass. The painter's three-value sketch. */
vec3 terrRamp3( vec3 a, vec3 b, vec3 c, float t ) {
  return t < 0.5 ? mix( a, b, t * 2.0 ) : mix( b, c, ( t - 0.5 ) * 2.0 );
}

/** Largest value strictly below 'm'. Used to find the contested boundary. */
float terrSecond( float a, float b, float c, float d, float m ) {
  float s = -1e9;
  s = max( s, a == m ? -1e9 : a );
  s = max( s, b == m ? -1e9 : b );
  s = max( s, c == m ? -1e9 : c );
  s = max( s, d == m ? -1e9 : d );
  return s;
}

/**
 * Two samples of one sheet, the second rotated 31 degrees and taken at an
 * incommensurate scale. Costs one extra fetch and removes the two things that
 * make a tiled ground texture obvious at a glance: the repeat period, and the
 * fact that every stroke in the sheet points the same way.
 */
const mat2 TERR_ROT = mat2( 0.857, -0.515, 0.515, 0.857 );
vec3 terrDual( sampler2D t, vec2 uv, float scale, float amount ) {
  vec3 a = texture2D( t, uv ).rgb;
  vec3 b = texture2D( t, TERR_ROT * uv * scale + 0.41 ).rgb;
  return mix( a, b, amount );
}

/**
 * A sheet expressed as a modulation around 1.0, faded toward flat with distance.
 *
 * VALUE is the honest part of a painted sheet — it is the relief — and
 * multiplying an authored colour by it leaves the hue exactly where the palette
 * put it. Only a trace of the sheet's own hue is added back, as a bounded
 * DIFFERENCE of unit-luminance colours.
 *
 * The obvious implementation, a per-channel ratio (tex / avg), is a trap: it
 * divides by the average's SMALLEST channel, and for a green sheet that channel
 * is blue. One faintly blue brush stroke then becomes a 4x multiplier and the
 * whole hillside turns to electric blue static. This function exists because
 * that is exactly what happened.
 */
vec3 terrMod( vec3 tex, vec3 avg, float amount ) {
  float lt = terrLuma( tex );
  float la = max( terrLuma( avg ), 1e-3 );
  // The window is deliberately narrow. A ground sheet contains near-black
  // crevices and near-white highlights; passed through at full range they
  // become per-pixel sparkle at 20 m and a grey mush at 200 m. Clamped to
  // roughly +/- 45% the sheet still reads as brushwork and never as noise.
  float v = clamp( lt / la, 0.56, 1.52 );
  vec3 hue = clamp( tex / max( lt, 1e-3 ) - avg / la, vec3( -0.35 ), vec3( 0.35 ) );
  return mix( vec3( 1.0 ), vec3( v ) + hue * 0.26, amount );
}
`;

const TERRAIN_ALBEDO = /* glsl */ `
{
  vec3 P = vToonWorld;
  // Everything that keys off altitude uses the true surface height, so the
  // skirt hanging below a chunk shades exactly like the ground it hides behind.
  float sy = vTerrAux.x;
  float curv = vTerrAux.y;
  vec3 N = normalize( vTerrN );
  float camDist = length( P - cameraPosition );

  // Detail cascade: 1 = far, where the fine sheets have mipped away to mush and
  // the authored colour must carry the painting on its own.
  float far = smoothstep( uDetailNear, uDetailFar, camDist );
  gTerrFar = far;
  float detail = mix( uDetailFloor, uDetailTop, 1.0 - far );

  // ---- the fields ---------------------------------------------------------
  // ~120 m painted patches with a ~38 m secondary. Analytic, so it costs no
  // texture bandwidth and, crucially, never tiles.
  float macro = terrFbm( P.xz * 0.0083 );
  float meso  = terrFbm2( P.xz * 0.0263 + 31.7 );
  float mac   = clamp( macro * 0.64 + meso * 0.36, 0.0, 1.0 );

  // 23 to 63 degrees: the range over which ground stops being soil and starts
  // being a face. Deliberately shallower than surfaceAt's own rock threshold,
  // because a top-down projection begins to smear long before the ground is
  // steep enough to call rock.
  float steep = smoothstep( 0.92, 0.45, N.y );
  float gully = clamp( curv, 0.0, 1.0 );
  float spur  = clamp( -curv, 0.0, 1.0 );
  float sunFace = dot( N, normalize( uSunDir ) );

  // ---- surface weights ----------------------------------------------------
  // The splat bake is coarse on purpose; warping the lookup by two octaves of
  // noise turns its grid into a crenellated, hand-torn boundary.
  vec2 warp = vec2( terrFbm2( P.xz * 0.055 + 3.10 ), terrFbm2( P.xz * 0.055 + 9.70 ) ) - 0.5;
  warp += ( vec2( terrValue( P.xz * 0.23 + 2.0 ), terrValue( P.xz * 0.23 + 8.0 ) ) - 0.5 ) * 0.42;
  vec2 suv = ( P.xz + warp * 21.0 - uSplatOrigin ) / uSplatSpan;
  vec4 S = texture2D( uSplat, clamp( suv, 0.002, 0.998 ) );
  float wGrass = S.r;
  float wDirt  = S.g;
  float wSand  = S.b;
  float wetMask = S.a;
  // The three soil channels are a blurred one-hot vector, so they sum to 1 and
  // rock is exactly what is left over. One free channel for the wetness mask.
  float wRock = clamp( 1.0 - wGrass - wDirt - wSand, 0.0, 1.0 );

  // ---- THE TONE FIELD: the painted masses ---------------------------------
  // Dominated by two noise octaves so the bands are SHAPES, then pushed around
  // by the landform so those shapes hug the terrain: they climb with altitude,
  // darken into gullies and onto steep faces, and lift on ground that turns to
  // the sun. Quantised into a handful of steps with soft risers — Oga's
  // hillsides are three or four flat masses with a drawn edge between them,
  // never a gradient.
  float toneA = terrFbm( P.xz * 0.0116 + 71.0 );
  float toneB = terrFbm2( P.xz * 0.0039 + 12.5 );
  // ~33 m. Without this a foreground field 200 m deep falls entirely inside one
  // band and reads as a single dead slab of colour, which is what the valley
  // shot was: 60% of the frame in one flat brown. The two coarse octaves give
  // the composition, this one gives the near ground something to do.
  float toneC = terrFbm2( P.xz * 0.0301 + 53.0 );
  float tnoise = toneA * 0.42 + toneB * 0.34 + toneC * 0.24;
  // Summed value noise regresses hard to its own mean: this field spans about
  // 0.35 of the range, and a quarter of the range is ONE band. Un-stretched,
  // the quantiser therefore returns a single flat tone across any one hillside
  // and every hill in the game is one colour with a texture on it — which is
  // exactly what it was. Stretching about the mean is the whole difference
  // between painted masses and a green slope.
  tnoise = clamp( ( tnoise - 0.5 ) * 2.35 + 0.5, 0.0, 1.0 );
  float tone = 0.09
             + 0.62 * tnoise
             + clamp( sy * 0.0110, -0.11, 0.40 )
             + sunFace * 0.19
             - steep * 0.23
             - gully * 0.27
             + spur * 0.09;
  tone = clamp( tone, 0.0, 1.0 );
  // A sliver of the continuous field survives the quantiser: pure steps read as
  // sheet vinyl, a 12% gradient inside each mass reads as a loaded brush.
  float tv = mix( tone, terrBand( tone, uBandSteps, 0.055 ), uBandAmount );

  // ---- authored layer colours ---------------------------------------------
  vec3 pGrass = terrRamp3( uGrassDeep, uGrassMid, uGrassLit, tv );
  // Dry ochre on sun-facing slopes, deep cool green in the gullies. Nothing
  // else in this shader sells "hand painted" as hard as these two lines.
  // Two causes, one look. Slopes that turn to the sun bleach; so do the crowns
  // of the broad macro masses regardless of aspect, because that is where the
  // soil is thinnest. With only the first cause a hillside that happens to face
  // away from the sun stays a single unbroken green, which is the one thing a
  // painted landscape never is.
  float dry = clamp( smoothstep( 0.02, 0.72, sunFace ) * 0.72
                   + smoothstep( 0.56, 0.94, mac ) * 0.52, 0.0, 1.0 )
            * ( 1.0 - gully * 0.8 );
  pGrass = mix( pGrass, uGrassDry, dry * 0.62 );
  pGrass = mix( pGrass, uGrassGully, gully * 0.55 );

  vec3 pDirt  = terrRamp3( uDirtDeep,  uDirtMid,  uDirtLit,  clamp( tv * 0.92 + 0.07, 0.0, 1.0 ) );
  vec3 pSand  = terrRamp3( uSandDeep,  uSandMid,  uSandLit,  clamp( tv * 0.84 + 0.14, 0.0, 1.0 ) );
  vec3 pRock  = terrRamp3( uRockDeep,  uRockMid,  uRockLit,  tv );
  vec3 pCliff = terrRamp3( uCliffDeep, uCliffMid, uCliffLit, clamp( tv * 0.90 + 0.06, 0.0, 1.0 ) );

  // A broad warm/cool wash on top of the bands, so two neighbouring masses at
  // the same tone still differ in temperature over ~120 m.
  vec3 macroTint = mix( vec3( 0.88, 0.94, 1.06 ), vec3( 1.12, 1.03, 0.86 ),
                        smoothstep( 0.26, 0.80, mac ) );
  macroTint = mix( vec3( 1.0 ), macroTint, uMacroAmount );
  pGrass *= macroTint;
  pDirt  *= macroTint;
  pRock  *= mix( vec3( 1.0 ), macroTint, 0.70 );
  pCliff *= mix( vec3( 1.0 ), macroTint, 0.55 );
  pSand  *= mix( vec3( 1.0 ), macroTint, 0.45 );

  // ---- the sheets, as ratios ----------------------------------------------
  vec3 tGrass = terrDual( uTGrass, P.xz * uTileInv.x, 0.166, 0.40 );
  // dirtRoad is drawn with compacted wheel ruts running down the sheet; used as
  // bare earth over a whole hillside those ruts read as corduroy, so the
  // rotated second tap matters more here than anywhere else.
  vec3 tDirt  = terrDual( uTDirt, P.xz * uTileInv.y, 0.31, 0.48 );
  vec3 tRock  = terrDual( uTRock, P.xz * uTileInv.w, 0.27, 0.42 );
  // Wind ripples in the sand sheet all run one way; a wide-scale second tap at
  // a different rotation is the only thing that stops a beach reading as
  // corrugated iron.
  vec3 tSand  = terrDual( uTSand, P.xz * uTileInv.z, 0.19, 0.46 );

  // Cliff gets a real two-axis slope projection. Blending the X- and Z-facing
  // projections by a fourth power of the horizontal normal keeps it continuous
  // while holding the cross-fade zone narrow — a linear blend ghosts two
  // strata patterns over each other across a 45 degree arc, which is exactly
  // the pale vertical smearing a naive triplanar is famous for.
  vec2 uvCx = vec2( P.z, -sy ) * uCliffTileInv;
  vec2 uvCz = vec2( P.x, -sy ) * uCliffTileInv;
  float bx = N.x * N.x, bz = N.z * N.z;
  bx *= bx; bz *= bz;
  float axisMix = bx / max( bx + bz, 1e-6 );
  vec3 tCliff = mix( texture2D( uTCliff, uvCz ).rgb,
                     texture2D( uTCliff, uvCx ).rgb, axisMix );

  vec3 cGrass = pGrass * terrMod( tGrass, uAvgGrass, detail );
  vec3 cDirt  = pDirt  * terrMod( tDirt,  uAvgDirt,  detail );
  vec3 cSand  = pSand  * terrMod( tSand,  uAvgSand,  detail * 0.85 );
  vec3 cRock  = pRock  * terrMod( tRock,  uAvgRock,  detail );
  vec3 cCliff = pCliff * terrMod( tCliff, uAvgCliff, mix( 0.55, 1.0, 1.0 - far ) );

  // ---- painted relief, the thing the height blend actually contests --------
  // Emphatically NOT the sheet's own luminance. A 1024px sheet at a 4 m tile
  // varies at pixel frequency, so a winner-takes-most contest decided by it
  // flips material from one pixel to the next and every boundary in the game
  // dissolves into green-and-brown confetti. That is precisely what the earlier
  // passes of this shader did, and no amount of tuning the window fixed it,
  // because the defect is in the *frequency* of the deciding field, not its
  // amplitude.
  //
  // Three shared octaves — roughly 7 m, 2.4 m and 0.9 m — recombined with a
  // different mixture per layer instead. Smooth, so it can never alias; coarse
  // enough that the interlock reads as a torn brush edge underfoot and as a
  // ragged, deliberate boundary from a hilltop; and analytic, so the ink line
  // measured off it downstream stays a single clean stroke.
  float nA = terrValue( P.xz * 0.42 + 5.0 );
  float nB = terrValue( P.xz * 1.15 + 19.0 );
  float nC = terrValue( P.xz * 0.14 + 41.0 );
  // Grass runs to fine clumps, sand and rock to broad tongues — the mixtures
  // differ so no two boundaries in the frame tear along the same shape.
  //
  // The fine octaves are faded out with distance and only the ~7 m one is left.
  // A 0.9 m tear is a torn brush edge underfoot and a dither pattern at 300 m;
  // the cliff-top grass in the coast shot was stippling for exactly this reason.
  // Interlocking must always happen at a scale the screen can resolve.
  float fk = 1.0 - far;
  float hGrass = mix( nC, nA * 0.56 + nB * 0.44, fk );
  float hDirt  = mix( nC, nC * 0.52 + nA * 0.48, fk );
  float hSand  = mix( nC, nC * 0.68 + nB * 0.32, fk );
  float hRock  = mix( nC, nC * 0.60 + nA * 0.40, fk );
  float hCliff = mix( nC, nA * 0.52 + nB * 0.48, fk );

  // ---- layer weights ------------------------------------------------------
  // Jitter at two scales large enough to read as SHAPES. A high-frequency
  // jitter here is what produced the confetti fringe along every boundary in
  // the first pass: it dithers the winner per pixel instead of drawing a torn
  // edge.
  float jit = ( terrFbm2( P.xz * 0.030 + 44.0 ) - 0.5 ) * 0.62
            + ( terrFbm2( P.xz * 0.098 + 9.0 ) - 0.5 ) * 0.30;
  float soil = 1.0 - steep * 0.80;

  // Grass reclaims big patches of bare earth and earth scuffs through grass, in
  // ~120 m shapes. Without this the valley's dirt classification paints one
  // enormous, dead, uniform brown field.
  // Driven off 'mac' rather than 'macro' alone so the reclaim happens at TWO
  // scales — ~120 m fields and ~38 m plots inside them. The farm valley is
  // classified DIRT over hundreds of metres; taken literally that paints a
  // single dead brown slab across most of a low frame. Broken up this way the
  // same classification reads as cultivated plots at different times of year,
  // which is what the valley is supposed to be.
  float reclaim = smoothstep( 0.36, 0.72, mac );
  float scuff   = smoothstep( 0.58, 0.92, 1.0 - mac );

  float aG = wGrass * soil + wDirt * reclaim * 0.82 + jit * 0.30;
  float aD = wDirt * soil * ( 1.0 - reclaim * 0.82 ) + wGrass * scuff * 0.16
           + steep * 0.05 - jit * 0.16;
  float aS = wSand * soil - jit * 0.13;
  float aR = wRock * soil + steep * 0.26 + jit * 0.11;
  float aC = steep * ( 0.28 + 0.72 * wRock ) * 1.06;

  float kG = aG + ( hGrass - 0.5 ) * 0.44;
  float kD = aD + ( hDirt  - 0.5 ) * 0.52;
  float kS = aS + ( hSand  - 0.5 ) * 0.36;
  float kR = aR + ( hRock  - 0.5 ) * 0.58;
  float kC = aC + ( hCliff - 0.5 ) * 0.58;

  // ---- HEIGHT BLEND -------------------------------------------------------
  // Keep only what falls inside a narrow window below the winner, squared.
  // Grass then sits down in the crevices of the rock instead of being averaged
  // with it, and the boundary interlocks along the texture's own relief.
  float kMax = max( max( kG, kD ), max( max( kS, kR ), kC ) );
  const float WINDOW = 0.16;
  float bG = max( kG - kMax + WINDOW, 0.0 ); bG *= bG;
  float bD = max( kD - kMax + WINDOW, 0.0 ); bD *= bD;
  float bS = max( kS - kMax + WINDOW, 0.0 ); bS *= bS;
  float bR = max( kR - kMax + WINDOW, 0.0 ); bR *= bR;
  float bC = max( kC - kMax + WINDOW, 0.0 ); bC *= bC;
  float bSum = bG + bD + bS + bR + bC + 1e-5;

  vec3 col = ( cGrass * bG + cDirt * bD + cSand * bS + cRock * bR + cCliff * bC ) / bSum;

  // The BUMP, by contrast, does want the sheet's own micro-relief — that is
  // where the pebbles and the brush ridges live. It is safe to take it from the
  // texture now that the blend weights above are smooth, because the blend no
  // longer injects a discontinuity into it at every boundary.
  gTerrRelief = ( terrLuma( tGrass ) / max( terrLuma( uAvgGrass ), 1e-3 ) * bG
                + terrLuma( tDirt )  / max( terrLuma( uAvgDirt ),  1e-3 ) * bD
                + terrLuma( tSand )  / max( terrLuma( uAvgSand ),  1e-3 ) * bS
                + terrLuma( tRock )  / max( terrLuma( uAvgRock ),  1e-3 ) * bR
                + terrLuma( tCliff ) / max( terrLuma( uAvgCliff ), 1e-3 ) * bC ) / bSum;

  // ---- scree, then snow ---------------------------------------------------
  float alt = sy + ( mac - 0.5 ) * 26.0;
  float scree = smoothstep( uSnowLine - 54.0, uSnowLine - 4.0, alt );
  col = mix( col, uScreeColor * ( 0.84 + 0.34 * tv ), scree * 0.45 );
  float snow = smoothstep( uSnowLine, uSnowLine + 30.0, alt ) * smoothstep( 0.30, 0.70, N.y );
  col = mix( col, uSnowColor * ( 0.88 + 0.24 * tv ), snow * 0.92 );

  // ---- wetness ------------------------------------------------------------
  // A tight band only: damp sand is the last metre and a half before the water,
  // not the whole beach. Widening it past that turns every shore in the game
  // lavender, which is the fastest way to lose the warm cream the beach needs
  // to sit against a blue sea.
  float shore = 1.0 - smoothstep( 0.0, 1.6, sy - uSeaLevel );
  float wet = clamp( max( wetMask, shore ), 0.0, 1.0 ) * ( 1.0 - snow );
  col *= mix( vec3( 1.0 ), uWetTint, wet * 0.72 );

  // ---- the ink line where one MATERIAL gives way to the next --------------
  // Measured on the SMOOTH weights, never on the textured heights. Rock and
  // cliff are the same substance seen from two projections, so they are merged
  // before the contest — otherwise every boulder gets covered in a web of lines
  // where the two sheets trade places. 'delta' is the margin by which the
  // winning material wins and goes to zero exactly on the boundary; fwidth
  // holds the mark at a constant pixel width, so it reads as a drawn line at
  // 3 m and still reads at 300 m.
  float aStone = max( aR, aC );
  float mMax = max( max( aG, aD ), max( aS, aStone ) );
  float delta = mMax - terrSecond( aG, aD, aS, aStone, mMax );
  float lw = fwidth( delta ) * 3.4;
  float ink = ( 1.0 - smoothstep( 0.0, max( lw, 1e-5 ), delta ) )
            * uInkStrength * ( 1.0 - far * 0.35 ) * ( 1.0 - snow );
  col = mix( col, col * uInkTint, ink );

  // Gouache is more chromatic than a photograph and the cel ramp downstream
  // only ever pulls value, never chroma, so the pigment has to be laid on
  // richer here or the island lands in the desaturated middle the art bible
  // forbids.
  //
  // The distance term is commandment five made literal. Every atmospheric model
  // that is physically honest — including the haze toon.js applies after this —
  // washes a far hillside toward one flat colour, and one flat colour is by
  // definition unsaturated. Pre-compensating here means the island *gains*
  // chroma as it recedes into the warm cream instead of turning to fog-grey.
  col = terrSat( col, uSatBoost + far * uFarSat );

  diffuseColor.rgb = max( col, vec3( 0.004 ) );
}
`;

const TERRAIN_BUMP = /* glsl */ `
{
  // Derivative bump (Mikkelsen): turn the screen-space gradient of the blended
  // layer height into a surface-gradient perturbation of the shading normal.
  // No extra taps, no tangent attribute, and it fades out with distance so the
  // per-pixel relief can never alias into a shimmer on a far hillside.
  vec3 bn = normalize( vTerrN );
  vec3 bpx = dFdx( vToonWorld ), bpy = dFdy( vToonWorld );
  vec3 r1 = cross( bpy, bn );
  vec3 r2 = cross( bn, bpx );
  float det = dot( bpx, r1 );
  if ( abs( det ) > 1e-9 ) {
    vec3 grad = sign( det ) * ( dFdx( gTerrRelief ) * r1 + dFdy( gTerrRelief ) * r2 );
    vec3 bumped = normalize( abs( det ) * bn - uBumpScale * ( 1.0 - gTerrFar ) * grad );
    normal = normalize( ( viewMatrix * vec4( bumped, 0.0 ) ).xyz );
  }
}
`;

// ---------------------------------------------------------------------------
// Module scratch — nothing in update() allocates.
// ---------------------------------------------------------------------------

const _camPos = new THREE.Vector3();
const _nrm = new THREE.Vector3();
const byLastUsed = (a, b) => a.used - b.used;
/** Fixed-size build request set. Nearest node wins the next build slot. */
const REQ_MAX = 48;

function polyNearest2D(P, x, z, out) {
  const segs = P.length / 3 - 1;
  let bd = Infinity, by = 0, bt = 0, bs = 0;
  for (let s = 0; s < segs; s++) {
    const i = s * 3;
    const ax = P[i], az = P[i + 2];
    const ex = P[i + 3] - ax, ez = P[i + 5] - az;
    const l2 = ex * ex + ez * ez;
    let t = l2 > 1e-9 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0;
    if (t < 0) t = 0; else if (t > 1) t = 1;
    const dx = x - (ax + ex * t), dz = z - (az + ez * t);
    const d2 = dx * dx + dz * dz;
    if (d2 < bd) { bd = d2; by = P[i + 1] + (P[i + 4] - P[i + 1]) * t; bs = s; bt = t; }
  }
  out.d = Math.sqrt(bd);
  out.y = by;
  out.u = (bs + bt) / Math.max(segs, 1);
  return out;
}

const _pn = { d: 0, y: 0, u: 0 };

/**
 * The true LINEAR average colour of a canvas-authored texture.
 *
 * The GPU decodes an sRGB sheet to linear before we ever see it, so the ratio
 * `sheet / average` only averages to 1 if the average was taken in linear space
 * too. Downsampling to 16x16 first is not a shortcut — it is a box filter, and
 * it makes the 256 conversions below exact enough for a normalisation constant.
 */
function srgbToLinear(c) {
  return c < 0.04045 ? c * 0.0773993808 : Math.pow(c * 0.9478672986 + 0.0521327014, 2.4);
}

function averageLinear(tex, out) {
  out.setRGB(0.5, 0.5, 0.5);
  const img = tex && tex.image;
  if (!img || !img.width) return out;
  try {
    const R = 16;
    const cv = document.createElement('canvas');
    cv.width = R; cv.height = R;
    const g = cv.getContext('2d', { willReadFrequently: true });
    g.drawImage(img, 0, 0, R, R);
    const d = g.getImageData(0, 0, R, R).data;
    let r = 0, gg = 0, b = 0;
    const inv = 1 / 255;
    for (let i = 0; i < R * R; i++) {
      r += srgbToLinear(d[i * 4] * inv);
      gg += srgbToLinear(d[i * 4 + 1] * inv);
      b += srgbToLinear(d[i * 4 + 2] * inv);
    }
    const n = R * R;
    out.setRGB(Math.max(r / n, 0.01), Math.max(gg / n, 0.01), Math.max(b / n, 0.01));
  } catch (err) {
    console.warn('[terrain] could not measure sheet average, using mid grey', err);
  }
  return out;
}

// ===========================================================================

export class TerrainSystem {
  /**
   * @param {object} o
   * @param {import('./heightfield.js').Heightfield} o.heightfield
   * @param {THREE.Object3D} o.scene       parent to add the terrain root to
   * @param {string} [o.quality]           'low'|'medium'|'high'|'ultra'
   * @param {THREE.Camera} [o.camera]      LOD centre
   * @param {object} [o.collision]         { tri: TriGrid, colliders: ColliderSet }
   */
  constructor({ heightfield, scene, quality = 'high', camera = null, collision = null, network = null } = {}) {
    this.heightfield = heightfield;
    this.scene = scene;
    this.camera = camera;
    this.quality = TIER[quality] ? quality : 'high';

    const T = TIER[this.quality];
    this.gridN = T.grid;
    this.maxDepth = T.maxDepth;
    this.lodK = T.k;
    this.maxNodes = T.maxNodes;
    this.buildMs = T.buildMs;

    this.size = heightfield ? heightfield.size : 1800;
    this.half = this.size * 0.5;
    this.seaLevel = heightfield ? (heightfield.seaLevel || 0) : 0;
    this.peakHeight = heightfield ? Math.max(80, heightfield.maxHeight) : 214;

    this.root = new THREE.Group();
    this.root.name = 'terrain';
    this.root.matrixAutoUpdate = false;
    if (scene) scene.add(this.root);

    this._nodes = new Map();
    /** Nodes that currently own a mesh, for LRU eviction without Map iteration. */
    this._built = [];
    this._visible = [];
    this._reqNodes = new Array(REQ_MAX).fill(null);
    this._reqPri = new Float64Array(REQ_MAX).fill(Infinity);
    this._reqCount = 0;
    this._tick = 0;
    this._frame = 0;
    this._triangles = 0;
    this._collisionGroup = -1;
    // Optional: lets collision generation keep clear of road corridors.
    this._network = network;
    this._roadProbe = {};
    this._disposed = false;

    // Shared per-gridN index + perimeter tables. Every node has identical
    // topology, so one index buffer serves the whole quadtree.
    this._topology = this._buildTopology(this.gridN);

    this._splatMs = 0;
    this._splatTex = this._bakeSplat(T.splat);
    this._material = this._makeMaterial(T.bump);

    // The root always exists, so `update()` can always draw *something* while
    // the finer levels stream in behind it.
    this._rootNode = this._node(0, 0, 0);
    this._build(this._rootNode);

    if (collision) this._registerCollision(collision);
  }

  // -------------------------------------------------------------------------
  // Splat bake
  // -------------------------------------------------------------------------

  /**
   * Bake `surfaceAt` into an RGBA texture: (grass, dirt, sand) as a blurred
   * one-hot vector — so rock is exactly `1 - r - g - b` and the alpha channel
   * comes free for the wetness mask.
   *
   * Resolution is deliberately coarse (7 m/texel at `high`). Calling surfaceAt
   * densely is expensive — it walks the 168-segment switchback polyline — and
   * the per-pixel domain warp plus the height blend recover far more apparent
   * resolution than a finer bake would buy.
   */
  _bakeSplat(res) {
    const t0 = (typeof performance !== 'undefined' ? performance.now() : 0);
    const hf = this.heightfield;
    const size = this.size, half = this.half;
    const N = res * res;
    const ch = new Float32Array(N * 3);
    const tmp = new Float32Array(N * 3);
    const wet = new Float32Array(N);

    // River geometry, re-derived to match the channel the heightfield stamped.
    const river = hf && hf.riverPath ? hf.riverPath : null;

    for (let k = 0; k < res; k++) {
      const z = -half + ((k + 0.5) / res) * size;
      for (let i = 0; i < res; i++) {
        const x = -half + ((i + 0.5) / res) * size;
        const o = (k * res + i) * 3;
        let s = SURFACE.STONE;
        if (hf && hf.surfaceAt) s = hf.surfaceAt(x, z);
        if (s === SURFACE.GRASS) ch[o] = 1;
        else if (s === SURFACE.DIRT) ch[o + 1] = 1;
        else if (s === SURFACE.SAND || s === SURFACE.WATER) ch[o + 2] = 1;
        // STONE and anything unexpected fall through to the rock remainder.

        const y = hf ? hf.height(x, z) : 0;
        let w = 1 - smoothstep(0, 2.8, y - this.seaLevel);
        if (river) {
          polyNearest2D(river, x, z, _pn);
          // Same widening profile the heightfield used when it cut the channel.
          const hw = 5.0 + 16.0 * Math.pow(clamp01(_pn.u), 0.75);
          const near = smoothstep(hw * 2.3, hw * 0.8, _pn.d);
          // Only the channel floor and its banks are damp, not the hillside above.
          const low = smoothstep(7.5, 0.5, y - _pn.y);
          w = Math.max(w, near * low * 0.95);
        }
        wet[k * res + i] = clamp01(w);
      }
    }

    // One separable 1-2-1 pass. Enough to soften the bake grid without
    // dissolving the coastline; the height blend re-sharpens every boundary.
    for (let k = 0; k < res; k++) {
      for (let i = 0; i < res; i++) {
        const im = i > 0 ? i - 1 : 0, ip = i < res - 1 ? i + 1 : res - 1;
        const o = (k * res + i) * 3, a = (k * res + im) * 3, b = (k * res + ip) * 3;
        for (let c = 0; c < 3; c++) tmp[o + c] = (ch[a + c] + ch[o + c] * 2 + ch[b + c]) * 0.25;
      }
    }
    for (let k = 0; k < res; k++) {
      const km = k > 0 ? k - 1 : 0, kp = k < res - 1 ? k + 1 : res - 1;
      for (let i = 0; i < res; i++) {
        const o = (k * res + i) * 3, a = (km * res + i) * 3, b = (kp * res + i) * 3;
        for (let c = 0; c < 3; c++) ch[o + c] = (tmp[a + c] + tmp[o + c] * 2 + tmp[b + c]) * 0.25;
      }
    }

    const data = new Uint8Array(N * 4);
    for (let p = 0; p < N; p++) {
      data[p * 4] = clamp(ch[p * 3] * 255, 0, 255) | 0;
      data[p * 4 + 1] = clamp(ch[p * 3 + 1] * 255, 0, 255) | 0;
      data[p * 4 + 2] = clamp(ch[p * 3 + 2] * 255, 0, 255) | 0;
      data[p * 4 + 3] = clamp(wet[p] * 255, 0, 255) | 0;
    }

    const tex = new THREE.DataTexture(data, res, res, THREE.RGBAFormat);
    tex.name = 'terrainSplat';
    tex.colorSpace = THREE.NoColorSpace;
    tex.wrapS = tex.wrapT = THREE.ClampToEdgeWrapping;
    tex.minFilter = THREE.LinearFilter;
    tex.magFilter = THREE.LinearFilter;
    tex.generateMipmaps = false;
    tex.needsUpdate = true;
    this._splatMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
    return tex;
  }

  // -------------------------------------------------------------------------
  // Material
  // -------------------------------------------------------------------------

  _makeMaterial(bumpScale) {
    const grass = Tex.get('grassPainted');
    const dirt = Tex.get('dirtRoad');
    const sand = Tex.get('sand');
    const rock = Tex.get('rock');
    const cliff = Tex.get('cliff');

    const tileInv = new THREE.Vector4(
      1 / (grass.userData.tileMeters || 4),
      1 / (dirt.userData.tileMeters || 5),
      1 / (sand.userData.tileMeters || 4),
      1 / (rock.userData.tileMeters || 3));

    const mix2 = (a, b, t) => a.clone().lerp(b, t);

    const uniforms = {
      uTGrass: { value: grass },
      uTDirt: { value: dirt },
      uTSand: { value: sand },
      uTRock: { value: rock },
      uTCliff: { value: cliff },
      uSplat: { value: this._splatTex },

      uAvgGrass: { value: averageLinear(grass, new THREE.Color()) },
      uAvgDirt: { value: averageLinear(dirt, new THREE.Color()) },
      uAvgSand: { value: averageLinear(sand, new THREE.Color()) },
      uAvgRock: { value: averageLinear(rock, new THREE.Color()) },
      uAvgCliff: { value: averageLinear(cliff, new THREE.Color()) },

      // Three-value sketch per material. The shadow mass of every ramp leans
      // COOL and the light mass leans WARM, so even before the cel lighting runs
      // the terrain already carries the temperature split the art bible wants.
      uGrassDeep: { value: mix2(COL.grassDeep, COL.leafShadow, 0.34) },
      uGrassMid: { value: COL.grassMid.clone() },
      uGrassLit: { value: mix2(COL.grassLit, COL.leafLit, 0.30) },
      uGrassDry: { value: COL.grassDry.clone() },
      uGrassGully: { value: mix2(COL.grassDeep, COL.leafShadow, 0.72) },

      uDirtDeep: { value: COL.earthDeep.clone() },
      uDirtMid: { value: COL.earth.clone() },
      uDirtLit: { value: mix2(COL.dirtRoad, COL.sand, 0.42) },

      uSandDeep: { value: mix2(COL.sand, COL.earth, 0.40) },
      uSandMid: { value: COL.sand.clone() },
      uSandLit: { value: mix2(COL.sand, COL.paper, 0.55) },

      uRockDeep: { value: COL.rockDeep.clone() },
      uRockMid: { value: mix2(COL.rock, COL.cliffWarm, 0.22) },
      uRockLit: { value: mix2(COL.rock, COL.paperShade, 0.55) },

      uCliffDeep: { value: mix2(COL.cliffWarm, COL.rockDeep, 0.55) },
      uCliffMid: { value: COL.cliffWarm.clone() },
      uCliffLit: { value: mix2(COL.cliffWarm, COL.sand, 0.50) },

      // Snow is warm cream, never white — commandment one.
      uSnowColor: { value: mix2(COL.cloudMid, COL.paper, 0.35) },
      uScreeColor: { value: mix2(COL.rock, COL.paperShade, 0.42) },
      // Multiplicative tints: they bend the hue without flattening the texture.
      uWetTint: { value: new THREE.Vector3(0.58, 0.68, 0.80) },
      // The mark a brush leaves where a stroke ends: darker AND warmer, so it
      // reads as pigment pooling rather than as a black outline.
      uInkTint: { value: new THREE.Vector3(0.52, 0.40, 0.35) },

      uTileInv: { value: tileInv },
      uCliffTileInv: { value: 1 / (cliff.userData.tileMeters || 8) },
      uSplatOrigin: { value: new THREE.Vector2(-this.half, -this.half) },
      uSplatSpan: { value: this.size },
      uSeaLevel: { value: this.seaLevel },
      uSnowLine: { value: SNOW_LINE },
      uDetailNear: { value: 40 },
      uDetailFar: { value: 260 },
      // Distance keeps a quarter of the sheet's contrast: enough that a far
      // hillside is not a flat vinyl shape, little enough that it cannot alias.
      uDetailFloor: { value: 0.26 },
      // Full strength is never reached even underfoot. A ground sheet at 1.0 is
      // a photograph of dirt; the painting wants the pigment to stay authored
      // and the sheet to be the brush marks on top of it.
      uDetailTop: { value: 0.72 },
      // Gouache is more chromatic than a photograph and the cel ramp downstream
      // only pulls value, never chroma.
      uSatBoost: { value: 1.16 },
      uFarSat: { value: 0.42 },
      uBumpScale: { value: bumpScale },
      uInkStrength: { value: 0.62 },
      uBandAmount: { value: 0.92 },
      uBandSteps: { value: 4 },
      uMacroAmount: { value: 0.85 },
    };
    this.uniforms = uniforms;

    const mat = createToonMaterial({
      color: COL.grassMid,
      steps: 3,
      bandSoft: 0.05,
      wrap: 0.42,
      wrapGlow: 0.34,
      // A ridge line against the sky must not be a hard polygon edge; an
      // inverted hull on 150 chunks would be absurd, so the rim term does it.
      rimColor: COL.sunLight,
      rimPower: 3.0,
      rimStrength: 0.34,
      rimThreshold: 0.52,
      shadeDark: 0.46,
      shadeSat: 1.55,
      shadeTint: 0.58,
      roughness: 0.92,
      specular: 0,
      dither: true,
      ditherAmount: 0.020,
      // Ground is a far denser medium than sky. At full strength the shared
      // haze — which is authored bright enough to hold its own against a sunlit
      // cloud — drowns a hillside at 600 m and dissolves the whole island at
      // 2 km. Held back to a third, the island keeps its colour and still
      // recedes into warm cream exactly as the art direction asks.
      hazeAmount: 0.33,
      cache: false,
    });
    mat.name = 'terrainPainted';
    // See the file header: the road wins every coincident depth test.
    mat.polygonOffset = true;
    mat.polygonOffsetFactor = 1.0;
    mat.polygonOffsetUnits = 2.0;

    const baseCompile = mat.onBeforeCompile;
    mat.onBeforeCompile = (shader, renderer) => {
      baseCompile(shader, renderer);
      Object.assign(shader.uniforms, uniforms);

      shader.vertexShader =
        'attribute vec2 terrAux;\nvarying vec3 vTerrN;\nvarying vec2 vTerrAux;\n' +
        shader.vertexShader.replace(
          '#include <begin_vertex>',
          '#include <begin_vertex>\n' +
          'vTerrN = normalize( mat3( modelMatrix ) * objectNormal );\n' +
          'vTerrAux = terrAux;');

      let f = shader.fragmentShader;
      // Anchored on the include the toon patch itself inserts, so these
      // declarations land after every helper toon.js brings in.
      f = f.replace('#include <shadowmask_pars_fragment>',
        '#include <shadowmask_pars_fragment>\n' + TERRAIN_PARS);
      f = f.replace('#include <map_fragment>', TERRAIN_ALBEDO);
      f = f.replace('#include <normal_fragment_maps>',
        '#include <normal_fragment_maps>\n' + TERRAIN_BUMP);
      shader.fragmentShader = f;
    };
    mat.customProgramCacheKey = () => 'terrainPainted|' + this.quality;
    return mat;
  }

  // -------------------------------------------------------------------------
  // Topology (shared across every node of the same grid size)
  // -------------------------------------------------------------------------

  _buildTopology(N) {
    const gridVerts = (N + 1) * (N + 1);
    const skirtVerts = 4 * N;
    const total = gridVerts + skirtVerts;

    // Perimeter walk, counter-clockwise seen from above, closing on itself.
    const perim = new Uint32Array(skirtVerts);
    let p = 0;
    for (let i = 0; i < N; i++) perim[p++] = i;                                 // z = min, +x
    for (let k = 0; k < N; k++) perim[p++] = k * (N + 1) + N;                   // x = max, +z
    for (let i = N; i > 0; i--) perim[p++] = N * (N + 1) + i;                   // z = max, -x
    for (let k = N; k > 0; k--) perim[p++] = k * (N + 1);                       // x = min, -z

    const triCount = N * N * 2 + skirtVerts * 2;
    const idx = total > 65535 ? new Uint32Array(triCount * 3) : new Uint16Array(triCount * 3);
    let o = 0;
    for (let k = 0; k < N; k++) {
      for (let i = 0; i < N; i++) {
        const a = k * (N + 1) + i;
        const b = a + 1;
        const c = a + (N + 1);
        const d = c + 1;
        idx[o++] = a; idx[o++] = c; idx[o++] = b;
        idx[o++] = b; idx[o++] = c; idx[o++] = d;
      }
    }
    for (let s = 0; s < skirtVerts; s++) {
      const s2 = (s + 1) % skirtVerts;
      const g0 = perim[s], g1 = perim[s2];
      const k0 = gridVerts + s, k1 = gridVerts + s2;
      idx[o++] = g0; idx[o++] = g1; idx[o++] = k0;
      idx[o++] = g1; idx[o++] = k1; idx[o++] = k0;
    }

    // The typed array is shared by every node; each node still gets its own
    // BufferAttribute wrapper, because three frees an attribute's GL buffer
    // when *any* geometry holding it is disposed — sharing the attribute
    // object itself would yank the index buffer out from under 400 live chunks.
    return { N, gridVerts, total, perim, indexArray: idx, triCount };
  }

  // -------------------------------------------------------------------------
  // Quadtree
  // -------------------------------------------------------------------------

  _key(depth, ix, iz) { return depth * 65536 + iz * 256 + ix; }

  _node(depth, ix, iz) {
    const key = this._key(depth, ix, iz);
    let n = this._nodes.get(key);
    if (n) return n;
    const size = this.size / (1 << depth);
    const x0 = -this.half + ix * size;
    const z0 = -this.half + iz * size;
    n = {
      key, depth, ix, iz, size,
      x0, z0, cx: x0 + size * 0.5, cz: z0 + size * 0.5,
      minY: 0, maxY: 0, exact: false,
      mesh: null, children: null, used: 0, wanted: false,
    };
    this._coarseBounds(n);
    this._nodes.set(key, n);
    return n;
  }

  /** Cheap 5x5 probe: enough for the distance test and the deep-water cull. */
  _coarseBounds(n) {
    const hf = this.heightfield;
    if (!hf) { n.minY = 0; n.maxY = 0; return; }
    let lo = Infinity, hi = -Infinity;
    for (let k = 0; k <= 4; k++) {
      const z = n.z0 + (k / 4) * n.size;
      for (let i = 0; i <= 4; i++) {
        const y = hf.height(n.x0 + (i / 4) * n.size, z);
        if (y < lo) lo = y;
        if (y > hi) hi = y;
      }
    }
    const pad = (hi - lo) * 0.35 + 3;
    n.minY = lo - pad;
    n.maxY = hi + pad;
  }

  _children(n) {
    if (n.children) return n.children;
    const d = n.depth + 1;
    const ix = n.ix * 2, iz = n.iz * 2;
    n.children = [
      this._node(d, ix, iz), this._node(d, ix + 1, iz),
      this._node(d, ix, iz + 1), this._node(d, ix + 1, iz + 1),
    ];
    return n.children;
  }

  /** Distance from the camera to the node's AABB (0 when inside). */
  _aabbDist(n) {
    const px = _camPos.x, py = _camPos.y, pz = _camPos.z;
    const dx = px < n.x0 ? n.x0 - px : (px > n.x0 + n.size ? px - n.x0 - n.size : 0);
    const dz = pz < n.z0 ? n.z0 - pz : (pz > n.z0 + n.size ? pz - n.z0 - n.size : 0);
    const dy = py < n.minY ? n.minY - py : (py > n.maxY ? py - n.maxY : 0);
    return Math.sqrt(dx * dx + dy * dy + dz * dz);
  }

  // -------------------------------------------------------------------------
  // Mesh build
  // -------------------------------------------------------------------------

  _build(n) {
    if (n.mesh || this._disposed) return;
    const hf = this.heightfield;
    const T = this._topology;
    const N = T.N;
    const step = n.size / N;
    const half = n.size * 0.5;
    // The skirt must reach below the coarser neighbour's linear surface. Its
    // worst-case error scales with that neighbour's cell size; capped, because
    // a level-0 skirt would otherwise be hundreds of metres of wasted geometry
    // and those cracks are sub-pixel anyway.
    const skirt = clamp(step * 2.6, 1.4, 26);

    const pos = new Float32Array(T.total * 3);
    const nrm = new Float32Array(T.total * 3);
    const aux = new Float32Array(T.total * 2);
    let lo = Infinity, hi = -Infinity;

    // Curvature normaliser: a hillside whose radius is ~45 m saturates the
    // gully/spur tint. Chosen so the valley's terrace risers and the volcano's
    // erosion gullies both read, without every 2 m dimple flashing green.
    const CURV_GAIN = 22.0;
    const invD2 = 1 / (CURV_STEP * CURV_STEP);

    for (let k = 0; k <= N; k++) {
      const wz = n.z0 + k * step;
      const lz = wz - n.cz;
      for (let i = 0; i <= N; i++) {
        const wx = n.x0 + i * step;
        const v = (k * (N + 1) + i) * 3;
        const y = hf ? hf.height(wx, wz) : 0;
        pos[v] = wx - n.cx;
        pos[v + 1] = y;
        pos[v + 2] = lz;
        if (hf && hf.normal) {
          hf.normal(wx, wz, _nrm);
          nrm[v] = _nrm.x; nrm[v + 1] = _nrm.y; nrm[v + 2] = _nrm.z;
        } else {
          nrm[v + 1] = 1;
        }
        const a = (k * (N + 1) + i) * 2;
        aux[a] = y;
        if (hf) {
          const lap = (hf.height(wx + CURV_STEP, wz) + hf.height(wx - CURV_STEP, wz) +
            hf.height(wx, wz + CURV_STEP) + hf.height(wx, wz - CURV_STEP) - 4 * y) * invD2;
          aux[a + 1] = clamp(lap * CURV_GAIN, -1, 1);
        }
        if (y < lo) lo = y;
        if (y > hi) hi = y;
      }
    }

    for (let s = 0; s < T.perim.length; s++) {
      const g = T.perim[s] * 3;
      const v = (T.gridVerts + s) * 3;
      pos[v] = pos[g];
      pos[v + 1] = pos[g + 1] - skirt;
      pos[v + 2] = pos[g + 2];
      nrm[v] = nrm[g]; nrm[v + 1] = nrm[g + 1]; nrm[v + 2] = nrm[g + 2];
      // The skirt inherits its parent's TRUE height and curvature, so it shades
      // as a continuation of the ground rather than as a dark hanging ribbon.
      const ga = T.perim[s] * 2, va = (T.gridVerts + s) * 2;
      aux[va] = aux[ga]; aux[va + 1] = aux[ga + 1];
    }

    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
    geo.setAttribute('terrAux', new THREE.BufferAttribute(aux, 2));
    geo.setIndex(new THREE.BufferAttribute(T.indexArray, 1));
    // Computed by hand: `computeBoundingSphere` would walk 500+ vertices and
    // land on a looser sphere than the exact box gives us.
    const midY = (lo + hi - skirt) * 0.5;
    const halfY = (hi - lo + skirt) * 0.5;
    geo.boundingBox = new THREE.Box3(
      new THREE.Vector3(-half, lo - skirt, -half),
      new THREE.Vector3(half, hi, half));
    geo.boundingSphere = new THREE.Sphere(
      new THREE.Vector3(0, midY, 0),
      Math.sqrt(half * half * 2 + halfY * halfY));

    const mesh = new THREE.Mesh(geo, this._material);
    mesh.name = `terrain_${n.depth}_${n.ix}_${n.iz}`;
    mesh.position.set(n.cx, 0, n.cz);
    mesh.castShadow = true;
    mesh.receiveShadow = true;
    mesh.visible = false;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    this.root.add(mesh);

    n.mesh = mesh;
    n.minY = lo - skirt;
    n.maxY = hi;
    n.exact = true;
    n.used = this._tick;
    n.wanted = false;
    this._built.push(n);
    this._triangles += T.triCount;
  }

  _release(n) {
    if (!n.mesh) return;
    this.root.remove(n.mesh);
    n.mesh.geometry.dispose();
    n.mesh = null;
    n.exact = false;
    this._triangles -= this._topology.triCount;
  }

  // -------------------------------------------------------------------------
  // Selection
  // -------------------------------------------------------------------------

  _want(n, priority) {
    if (n.mesh || n.wanted) return;
    if (this._reqCount < REQ_MAX) {
      this._reqNodes[this._reqCount] = n;
      this._reqPri[this._reqCount] = priority;
      this._reqCount++;
      n.wanted = true;
      return;
    }
    // Full: displace the worst entry if this one is nearer.
    let worst = 0;
    for (let i = 1; i < REQ_MAX; i++) if (this._reqPri[i] > this._reqPri[worst]) worst = i;
    if (this._reqPri[worst] <= priority) return;
    this._reqNodes[worst].wanted = false;
    this._reqNodes[worst] = n;
    this._reqPri[worst] = priority;
    n.wanted = true;
  }

  _select(n) {
    // The sea is opaque below this; meshing the abyssal plain buys nothing.
    if (n.maxY < DEEP_CULL_Y) return;

    const d = this._aabbDist(n);
    if (n.depth < this.maxDepth && d < n.size * this.lodK) {
      const ch = this._children(n);
      let ready = true;
      for (let i = 0; i < 4; i++) {
        if (ch[i].maxY < DEEP_CULL_Y) continue;
        if (!ch[i].mesh) { ready = false; this._want(ch[i], d + ch[i].size * 0.25); }
      }
      if (ready) {
        // Keep the whole ancestor chain warm: if a parent were evicted while
        // its children were drawn, losing one child would open a real hole.
        n.used = this._tick;
        for (let i = 0; i < 4; i++) this._select(ch[i]);
        return;
      }
    }

    if (!n.mesh) {
      // A gap we can actually see: jump the queue.
      this._want(n, -1e6 + d);
      return;
    }
    n.mesh.visible = true;
    n.used = this._tick;
    this._visible.push(n);
  }

  // -------------------------------------------------------------------------
  // Frame
  // -------------------------------------------------------------------------

  update(dt, state) {
    if (this._disposed || !this.heightfield) return;
    const cam = (state && state.camera) || this.camera;
    if (cam) _camPos.setFromMatrixPosition(cam.matrixWorld);

    this._tick++;
    this._frame++;

    for (let i = 0; i < this._visible.length; i++) {
      const m = this._visible[i].mesh;
      if (m) m.visible = false;
    }
    this._visible.length = 0;

    for (let i = 0; i < this._reqCount; i++) {
      if (this._reqNodes[i]) this._reqNodes[i].wanted = false;
      this._reqNodes[i] = null;
      this._reqPri[i] = Infinity;
    }
    this._reqCount = 0;

    this._select(this._rootNode);

    // Amortised streaming: nearest-first, capped by wall-clock so a fast car
    // crossing several chunk boundaries in one frame can never stall the frame.
    // The first few frames get a fat budget because there is nothing on screen
    // yet and the loading screen is still up.
    const now = (typeof performance !== 'undefined' ? performance.now() : 0);
    const budgetMs = this._frame <= 3 ? 140 : this.buildMs;
    let done = 0;
    while (done < this._reqCount) {
      let best = -1, bestPri = Infinity;
      for (let i = 0; i < this._reqCount; i++) {
        const n = this._reqNodes[i];
        if (!n || n.mesh) continue;
        if (this._reqPri[i] < bestPri) { bestPri = this._reqPri[i]; best = i; }
      }
      if (best < 0) break;
      this._build(this._reqNodes[best]);
      this._reqNodes[best] = null;
      done++;
      if ((typeof performance !== 'undefined' ? performance.now() : 0) - now > budgetMs) break;
    }

    if ((this._frame & 31) === 0) this._evict();
  }

  /** Drop the least recently drawn meshes once the cache is over budget. */
  _evict() {
    if (this._built.length <= this.maxNodes) return;
    this._built.sort(byLastUsed);
    let over = this._built.length - this.maxNodes;
    let w = 0;
    for (let i = 0; i < this._built.length; i++) {
      const n = this._built[i];
      if (over > 0 && n.used !== this._tick && n !== this._rootNode) {
        this._release(n);
        over--;
        continue;
      }
      this._built[w++] = n;
    }
    this._built.length = w;
  }

  // -------------------------------------------------------------------------
  // Collision
  // -------------------------------------------------------------------------

  /**
   * The heightfield's analytic raycast is exact, allocation-free and already
   * the first thing `World.raycast` consults, so dumping a triangulation of the
   * whole island into the TriGrid would add hundreds of thousands of triangles
   * that only ever produce a *worse* answer than the bicubic surface, and would
   * make every wheel ray pay for both.
   *
   * There is exactly one gap: `World.sphereContacts` never asks the heightfield,
   * so a car body sliding into a cliff face has nothing to push against. So we
   * register a coarse shell over STEEP ground only — the quarry benches, the sea
   * cliffs, the volcano's flanks, the cut banks along the coast road. Flat
   * drivable ground is deliberately absent: the wheel rays own it, and a 9 m
   * triangulation there would fight them.
   *
   * Every corner is lifted to the local maximum of the field, so the shell is
   * conservatively OUTSIDE the true surface. A contact therefore fires slightly
   * early and can never push a car *into* the rock.
   */
  _registerCollision(collision) {
    const tri = collision && collision.tri;
    const hf = this.heightfield;
    if (!tri || !tri.addTriangles || !hf) return;

    const t0 = (typeof performance !== 'undefined' ? performance.now() : 0);
    const CELL = 9;
    const FINE = CELL * 0.5;
    const fn = Math.round(this.size / FINE) + 1;
    const fine = new Float32Array(fn * fn);
    for (let k = 0; k < fn; k++) {
      const z = -this.half + k * FINE;
      for (let i = 0; i < fn; i++) fine[k * fn + i] = hf.height(-this.half + i * FINE, z);
    }

    // Corner grid at CELL, sampling the REAL height at each corner.
    //
    // This used to raise every corner to the maximum of its 3x3 fine
    // neighbourhood, on the theory that a collision surface should never dip
    // below the true ground. In practice that inflated each 9 m cell up to the
    // tallest bump anywhere near it, and since these triangles are invisible
    // the result was a field of invisible walls that stopped a car dead on
    // ordinary off-road ground. It is also unnecessary: World.raycast consults
    // the analytic heightfield as well, and THAT is the exact floor. These
    // triangles exist only to stop a car driving through a genuine cliff face,
    // so they should trace the cliff, not a swollen envelope of it.
    const cn = Math.floor((fn - 1) / 2) + 1;
    const corner = new Float32Array(cn * cn);
    for (let k = 0; k < cn; k++) {
      for (let i = 0; i < cn; i++) {
        const kk = clamp(k * 2, 0, fn - 1);
        const ii = clamp(i * 2, 0, fn - 1);
        corner[k * cn + i] = fine[kk * fn + ii];
      }
    }

    const MAX_TRIS = 44000;
    const out = new Float32Array(MAX_TRIS * 9);
    let t = 0;
    for (let k = 0; k + 1 < cn && t < MAX_TRIS - 2; k++) {
      const z0 = -this.half + k * CELL, z1 = z0 + CELL;
      for (let i = 0; i + 1 < cn && t < MAX_TRIS - 2; i++) {
        const a = corner[k * cn + i], b = corner[k * cn + i + 1];
        const c = corner[(k + 1) * cn + i], d = corner[(k + 1) * cn + i + 1];
        const hiY = Math.max(Math.max(a, b), Math.max(c, d));
        if (hiY < -4) continue;                      // under water: never hit
        const loY = Math.min(Math.min(a, b), Math.min(c, d));
        // 6.5 m of relief across 9 m is a ~36 degree face. Below that a car
        // can and should drive the slope, so putting a collider there only
        // creates an invisible obstacle; the analytic heightfield already
        // carries the surface itself.
        if (hiY - loY < 6.5) continue;
        const x0 = -this.half + i * CELL, x1 = x0 + CELL;
        // Never lay a cliff triangle across a carriageway. These cells are
        // 9 m wide with every corner raised to its 3x3 MAXIMUM, so on a road
        // cut into a steep bank — the cliff highway, the quarry haul road, the
        // switchbacks — the inflated corner stands proud of the tarmac and
        // becomes an invisible wall the player drives into. The road system
        // owns collision inside its own corridor; the analytic heightfield
        // still backs the surface underneath it.
        if (this._network) {
          const cxm = x0 + CELL * 0.5, czm = z0 + CELL * 0.5;
          const nr = this._network.nearest(cxm, czm, this._roadProbe);
          if (nr && nr.distance !== undefined) {
            const clear = (nr.width || 12) * 0.5 + CELL * 0.75;
            if (nr.distance < clear) continue;
          }
        }
        let o = t * 9;
        out[o] = x0; out[o + 1] = a; out[o + 2] = z0;
        out[o + 3] = x0; out[o + 4] = c; out[o + 5] = z1;
        out[o + 6] = x1; out[o + 7] = b; out[o + 8] = z0;
        o += 9;
        out[o] = x1; out[o + 1] = b; out[o + 2] = z0;
        out[o + 3] = x0; out[o + 4] = c; out[o + 5] = z1;
        out[o + 6] = x1; out[o + 7] = d; out[o + 8] = z1;
        t += 2;
      }
    }

    if (t > 0) {
      this._collisionGroup = tri.addTriangles(out.subarray(0, t * 9), SURFACE.STONE, this);
    }
    this._collision = tri;
    this.collisionTriangles = t;
    this.collisionMs = (typeof performance !== 'undefined' ? performance.now() : 0) - t0;
  }

  // -------------------------------------------------------------------------

  /** Triangles currently resident in GPU memory (drawn or cached). */
  get triangleCount() { return this._triangles; }
  get nodeCount() { return this._built.length; }
  get visibleCount() { return this._visible.length; }
  /** Milliseconds the one-off splat bake cost. Surfaced for the debug overlay. */
  get bakeMs() { return this._splatMs; }

  dispose() {
    this._disposed = true;
    for (let i = 0; i < this._built.length; i++) {
      const n = this._built[i];
      if (n.mesh) {
        this.root.remove(n.mesh);
        n.mesh.geometry.dispose();
        n.mesh = null;
      }
    }
    this._built.length = 0;
    this._visible.length = 0;
    this._nodes.clear();
    if (this._material) this._material.dispose();
    if (this._splatTex) this._splatTex.dispose();
    if (this._collision && this._collisionGroup >= 0 && this._collision.removeGroup) {
      this._collision.removeGroup(this._collisionGroup);
      this._collisionGroup = -1;
    }
    if (this.root.parent) this.root.parent.remove(this.root);
    // The layer sheets come from the shared Tex cache; assets.js owns them.
  }
}
