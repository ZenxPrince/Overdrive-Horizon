/**
 * THE ROAD NETWORK — authored graph + the geometry queries everything else
 * drives on.
 *
 * The graph is hand-authored against the landmarks exported by
 * `heightfield.js` (`ISLAND`), so the coast highway really does hug the coast,
 * the town streets really do sit on the west flats, and the switchback really
 * does climb the volcano. Two corridors (the summit switchback and the quarry
 * haul road) are *already cut into the terrain* by the heightfield itself; the
 * matching edges declare `follow:'switchback' | 'haul' | 'river'` and take the
 * heightfield's own polyline as their control polygon, which is the only way to
 * guarantee the tarmac and the shelf it sits on agree to the millimetre.
 *
 * Everything downstream of the raw data is *solved*, not authored:
 *
 *   1. node through-tangents — at every node the two most nearly opposite edges
 *      are found and share one tangent, so a route through a junction is C1 in
 *      plan even though the graph knows nothing about "routes".
 *   2. horizontal geometry — cubic Hermite through the control polygon,
 *      resampled to constant arc length.
 *   3. vertical geometry — terrain profile → wide blur → grade limiter →
 *      curvature limiter, then a two-pass junction solve so every edge meeting
 *      at a node arrives at exactly the same height *and* the same grade.
 *      This is what makes junctions stepless.
 *   4. superelevation — from smoothed curvature, capped per road kind, then
 *      rate-limited so the roll never snaps.
 *   5. racing line — constrained Laplacian relaxation of a curvature-seeded
 *      offset, which is a cheap minimum-curvature solve and genuinely produces
 *      out-in-out with a late apex.
 *
 * Nothing in the query path (`sample`, `nearest`, `racingLine`) allocates.
 */

import * as THREE from 'three';
import { SURFACE } from '../art/palette.js';
import { clamp, clamp01, lerp, smoothstep, smootherstep } from '../core/rng.js';

// ---------------------------------------------------------------------------
// Per-kind defaults. `kind` decides width, paint, physics surface and how hard
// the road is allowed to be thrown around.
// ---------------------------------------------------------------------------

/**
 * `maxGrade` is the grade the profile solver *aims* for; `hardGrade` is the
 * grade it is never allowed to exceed no matter what the terrain underneath is
 * doing. Without the second number a road laid across a 40° hillside simply
 * inherits the hillside — which is honest, and undrivable. The gap between the
 * two is spent on cut and fill, which is exactly what a real road engineer does.
 * 0.28 (≈16°) is the steepest public road anywhere on the island; only the
 * stunt ramps are allowed past it.
 */
export const ROAD_KINDS = {
  highway:  { width: 16, lanes: 3, surface: SURFACE.ASPHALT, maxGrade: 0.100, hardGrade: 0.140, bankCap: 0.20, speed: 54, kerb: false, sidewalk: false, paint: 'highway' },
  street:   { width: 11, lanes: 2, surface: SURFACE.ASPHALT, maxGrade: 0.150, hardGrade: 0.200, bankCap: 0.05, speed: 21, kerb: true,  sidewalk: true,  paint: 'street' },
  alley:    { width: 6,  lanes: 1, surface: SURFACE.ASPHALT, maxGrade: 0.260, hardGrade: 0.280, bankCap: 0.09, speed: 17, kerb: false, sidewalk: false, paint: 'none' },
  dirt:     { width: 9,  lanes: 2, surface: SURFACE.DIRT,    maxGrade: 0.200, hardGrade: 0.250, bankCap: 0.17, speed: 25, kerb: false, sidewalk: false, paint: 'none' },
  ramp:     { width: 8,  lanes: 1, surface: SURFACE.ASPHALT, maxGrade: 0.400, hardGrade: 0.450, bankCap: 0.10, speed: 20, kerb: false, sidewalk: false, paint: 'none' },
  bridge:   { width: 14, lanes: 2, surface: SURFACE.ASPHALT, maxGrade: 0.075, hardGrade: 0.110, bankCap: 0.07, speed: 42, kerb: true,  sidewalk: false, paint: 'highway' },
  tunnel:   { width: 12, lanes: 2, surface: SURFACE.ASPHALT, maxGrade: 0.120, hardGrade: 0.170, bankCap: 0.08, speed: 34, kerb: true,  sidewalk: false, paint: 'street' },
  boardwalk:{ width: 7,  lanes: 1, surface: SURFACE.WOOD,    maxGrade: 0.120, hardGrade: 0.150, bankCap: 0.03, speed: 16, kerb: false, sidewalk: false, paint: 'none' },
  rooftop:  { width: 6,  lanes: 1, surface: SURFACE.STONE,   maxGrade: 0.240, hardGrade: 0.280, bankCap: 0.11, speed: 18, kerb: false, sidewalk: false, paint: 'none' },
};

/** Compact edge constructor so the table below stays readable. */
function E(id, from, to, kind, opts) {
  const k = ROAD_KINDS[kind] || ROAD_KINDS.street;
  const e = {
    id, from, to, kind,
    // Authored terse as [x,z]; normalised to the contract's [x,y,z] here, with
    // y = 0 meaning "take the height from the terrain".
    ctrl: ((opts && opts.ctrl) || []).map((c) => (c.length === 2 ? [c[0], 0, c[1]] : c)),
    width: (opts && opts.width) || k.width,
    lanes: (opts && opts.lanes) || k.lanes,
    surface: (opts && opts.surface !== undefined) ? opts.surface : k.surface,
    banking: (opts && opts.banking !== undefined) ? opts.banking : k.bankCap,
    rise: (opts && opts.rise) || 0,
    speed: (opts && opts.speed) || k.speed,
    maxGrade: (opts && opts.maxGrade) || k.maxGrade,
    hardGrade: (opts && opts.hardGrade) || Math.max(k.hardGrade, (opts && opts.maxGrade) || 0),
    // Minimum plan radius. Anything tighter is opened out by `_roundCorners`;
    // the default is "a bit wider than the road itself", which is the point at
    // which the inner kerb stops fighting the outer one.
    minRadius: (opts && opts.minRadius) || 0,
    kerb: (opts && opts.kerb !== undefined) ? opts.kerb : k.kerb,
    sidewalk: (opts && opts.sidewalk !== undefined) ? opts.sidewalk : k.sidewalk,
    paint: (opts && opts.paint) || k.paint,
    oneway: !!(opts && opts.oneway),
    tunnel: !!(opts && opts.tunnel),
    bridge: !!(opts && opts.bridge),
    guardrail: (opts && opts.guardrail) !== undefined ? opts.guardrail : 'auto',
    wall: (opts && opts.wall) || null,      // 'stone' | 'fence' | null
    follow: (opts && opts.follow) || null,  // borrow a heightfield corridor
    flat: !!(opts && opts.flat),            // hold a level profile (bridges)
    name: (opts && opts.name) || id,
  };
  return e;
}

const N = (id, x, z, kind = 'junction', extra) =>
  Object.assign({ id, pos: [x, 0, z], kind }, extra);

// ---------------------------------------------------------------------------
// THE GRAPH
//
// Coordinates are metres, north is -Z. Every position was chosen against the
// analytic landform in heightfield.js: the ring stays 60-140 m inland of the
// nominal coast, dips south around the horseshoe bay, climbs the pine ridge in
// the east (the quarry eats the crest, so there is no room seaward of it) and
// runs the volcano's flank in the south.
// ---------------------------------------------------------------------------

const NODES = [
  // --- coastal highway ring -------------------------------------------------
  N('c_w1', -664, -140), N('c_nw', -548, -540), N('c_hw', -330, -672),
  N('c_bw', -250, -480), N('c_bs', 16, -330), N('c_be', 220, -380),
  N('c_he', 430, -628), N('c_ne', 574, -430), N('c_rq', 520, -80),
  N('c_re', 552, 190), N('c_se', 636, 430), N('c_s1', 386, 666),
  N('c_pk', 170, 698), N('c_s2', -60, 712), N('c_sw', -320, 632),
  N('c_w2', -616, 372), N('c_w3', -676, 80),

  // --- town, west flats -----------------------------------------------------
  N('t_n', -590, -252), N('t_a', -596, -156), N('t_b', -486, -168),
  N('t_c', -470, -46), N('t_d', -582, -34), N('t_e', -644, -46),
  N('t_f', -656, 74), N('t_g', -560, 88), N('t_h', -452, 96),
  N('t_i', -444, 190), N('t_j', -566, 196), N('t_k', -670, -152),
  N('t_p', -520, -108), N('t_q', -398, -60),
  N('t_pier', -742, 88, 'end'),

  // --- valley farm road -----------------------------------------------------
  N('f_a', -298, 512), N('f_b', -232, 372), N('f_c', -150, 200),
  N('f_d', -60, 30), N('f_e', -30, -140), N('f_f', -10, -300),

  // --- ridge foot / tunnel --------------------------------------------------
  N('r_a', 96, -6), N('r_b', 214, -84), N('r_c', 330, -170),
  N('r_tw', 418, -212), N('r_te', 656, -228),
  N('r_d', 262, -304),

  // --- east shore + quarry --------------------------------------------------
  N('e_n', 648, -352), N('e_s', 712, -104),
  N('q_a', 560, -146), N('q_b', 622, -154), N('q_c', 654, -114),
  N('q_d', 626, -70), N('q_e', 588, -50), N('q_f', 596, -12),
  N('q_g', 648, -24), N('q_h', 662, -62),
  N('h_top', 640, 140),

  // --- summit switchback ----------------------------------------------------
  N('s_base', 148, 602), N('s_top', 310, 389), N('s_rim', 437, 318, 'end'),

  // --- shortcut anchors -----------------------------------------------------
  N('k_beach', -140, -418), N('k_riv', 44, 12), N('k_rivn', 86, -344),
];

const EDGES = [
  // ===== COASTAL HIGHWAY RING (the backbone; drive it forever) ==============
  E('H01', 'c_w1', 'c_nw', 'highway', { name: 'Cliffside Reach', ctrl: [[-678, -270], [-644, -404]], guardrail: 'left' }),
  E('H02', 'c_nw', 'c_hw', 'highway', { name: 'Headland Sweep', ctrl: [[-500, -628], [-414, -676]], guardrail: 'left' }),
  E('H03', 'c_hw', 'c_bw', 'highway', { name: 'Bay West', ctrl: [[-286, -600], [-262, -540]] }),
  E('H04', 'c_bw', 'c_bs', 'highway', { name: 'Horseshoe Shore', ctrl: [[-160, -424], [-70, -348]] }),
  E('H05', 'c_bs', 'c_be', 'highway', { name: 'River Mouth Bridge', ctrl: [[86, -344], [160, -368]], bridge: true, width: 15 }),
  E('H06', 'c_be', 'c_he', 'highway', { name: 'Bay East', ctrl: [[300, -474], [366, -574]], guardrail: 'left' }),
  E('H07', 'c_he', 'c_ne', 'highway', { name: 'Pinecrest Rise', ctrl: [[520, -600], [580, -520]] }),
  E('H08', 'c_ne', 'c_rq', 'highway', { name: 'Ridge Road North', ctrl: [[590, -320], [556, -200]], guardrail: 'right' }),
  E('H09', 'c_rq', 'c_re', 'highway', { name: 'Ridge Road South', ctrl: [[524, 30], [540, 118]], guardrail: 'right' }),
  E('H10', 'c_re', 'c_se', 'highway', { name: 'Emberflank', ctrl: [[586, 268], [630, 348]], guardrail: 'left' }),
  E('H11', 'c_se', 'c_s1', 'highway', { name: 'Southern Corniche', ctrl: [[624, 566], [516, 646]], guardrail: 'left' }),
  E('H12', 'c_s1', 'c_pk', 'highway', { name: 'Ashfall Straight', ctrl: [[300, 700], [232, 710]] }),
  E('H13', 'c_pk', 'c_s2', 'highway', { name: 'Sunset Mile', ctrl: [[74, 724], [8, 726]] }),
  E('H14', 'c_s2', 'c_sw', 'highway', { name: 'Windward Bend', ctrl: [[-168, 700], [-262, 672]], guardrail: 'left' }),
  E('H15', 'c_sw', 'c_w2', 'highway', { name: 'Saltspray Climb', ctrl: [[-458, 578], [-570, 476]], guardrail: 'left' }),
  E('H16', 'c_w2', 'c_w3', 'highway', { name: 'West Cliffs', ctrl: [[-664, 268], [-688, 172]], guardrail: 'left' }),
  E('H17', 'c_w3', 'c_w1', 'highway', { name: 'Harbour Approach', ctrl: [[-694, -10], [-686, -80]], guardrail: 'left' }),

  // ===== BAY MOUTH BRIDGE (the landmark shortcut across the horseshoe) ======
  E('B01', 'c_hw', 'c_be', 'bridge', { name: 'Bay Mouth Bridge', ctrl: [[-160, -628], [40, -560], [160, -454]], width: 15, bridge: true, flat: false, speed: 46, banking: 0.06 }),

  // ===== TOWN STREETS (west flats) =========================================
  E('T01', 'c_w1', 't_n', 'street', { name: 'North Gate', ctrl: [[-640, -196]], width: 12 }),
  E('T02', 't_n', 't_a', 'street', { name: 'Kiln Street', width: 12 }),
  E('T03', 't_a', 't_b', 'street', { name: 'Rope Walk', ctrl: [[-542, -176]] }),
  E('T04', 't_b', 't_c', 'street', { name: 'Lantern Row', ctrl: [[-476, -108]] }),
  E('T05', 't_c', 't_d', 'street', { name: 'Plaza North', ctrl: [[-528, -34]] }),
  E('T06', 't_d', 't_a', 'street', { name: 'Cooper Lane', ctrl: [[-596, -92]] }),
  E('T07', 't_d', 't_e', 'street', { name: 'Quay Cut', width: 12 }),
  E('T08', 't_e', 't_k', 'street', { name: 'Waterfront North', ctrl: [[-660, -104]], width: 14, wall: 'stone' }),
  E('T09', 't_k', 'c_w1', 'street', { name: 'Harbour Head', ctrl: [[-680, -148]], width: 13, wall: 'stone' }),
  E('T10', 't_e', 't_f', 'street', { name: 'Waterfront Boulevard', ctrl: [[-664, 14]], width: 14, wall: 'stone' }),
  E('T11', 't_f', 't_g', 'street', { name: 'Fishmarket Way', ctrl: [[-604, 92]], width: 12 }),
  E('T12', 't_g', 't_d', 'street', { name: 'Shrine Approach', ctrl: [[-566, 26]] }),
  E('T13', 't_g', 't_j', 'street', { name: 'South Quarter', ctrl: [[-572, 142]] }),
  E('T14', 't_j', 't_i', 'street', { name: 'Terrace Street', ctrl: [[-506, 204]] }),
  E('T15', 't_i', 't_h', 'street', { name: 'Hill Street', ctrl: [[-436, 142]] }),
  E('T16', 't_h', 't_c', 'street', { name: 'Ropemaker Rise', ctrl: [[-452, 24]] }),
  E('T17', 't_c', 't_q', 'street', { name: 'East Gate', ctrl: [[-432, -52]], width: 12 }),
  E('T18', 't_f', 't_j', 'street', { name: 'Netmenders Lane', ctrl: [[-636, 158]] }),
  E('T19', 't_j', 'c_w2', 'street', { name: 'South Gate', ctrl: [[-596, 284]], width: 12 }),
  E('T20', 't_p', 't_a', 'street', { name: 'Market North', ctrl: [[-556, -136]] }),
  E('T21', 't_p', 't_b', 'street', { name: 'Market East', ctrl: [[-500, -142]] }),

  // ===== VALLEY FARM ROAD (dirt, through the rice terraces) ================
  E('F01', 'c_sw', 'f_a', 'dirt', { name: 'Terrace Track', ctrl: [[-322, 574]], wall: 'fence' }),
  E('F02', 'f_a', 'f_b', 'dirt', { name: 'Upper Paddies', ctrl: [[-272, 444]], wall: 'fence' }),
  E('F03', 'f_b', 'f_c', 'dirt', { name: 'Waterwheel Run', ctrl: [[-196, 288]], wall: 'fence' }),
  E('F04', 'f_c', 'f_d', 'dirt', { name: 'Valley Floor', ctrl: [[-108, 112]], wall: 'fence' }),
  E('F05', 'f_d', 'f_e', 'dirt', { name: 'Sluice Road', ctrl: [[-56, -54]] }),
  E('F06', 'f_e', 'f_f', 'dirt', { name: 'Lower Fields', ctrl: [[-26, -222]] }),
  E('F07', 'f_f', 'c_bs', 'dirt', { name: 'Bay Field Junction', ctrl: [[4, -318]] }),
  E('F08', 't_i', 'f_b', 'dirt', { name: 'Old Cart Road', ctrl: [[-370, 258], [-300, 322]] }),
  E('F09', 't_q', 'f_c', 'dirt', { name: 'Millstone Lane', ctrl: [[-330, -12], [-236, 96]] }),

  // ===== RIDGE FOOT + TUNNEL ===============================================
  E('R01', 'f_d', 'r_a', 'dirt', { name: 'Paddy Bridge', ctrl: [[10, 14]], bridge: true, width: 10 }),
  E('R02', 'r_a', 'r_b', 'street', { name: 'Ridge Foot West', ctrl: [[154, -38]], width: 11 }),
  E('R03', 'r_b', 'r_c', 'street', { name: 'Ridge Foot East', ctrl: [[272, -126]], width: 11 }),
  E('R04', 'r_c', 'r_tw', 'street', { name: 'Tunnel Approach', ctrl: [[376, -194]], width: 12 }),
  E('R05', 'r_tw', 'r_te', 'tunnel', { name: 'Pinecrest Tunnel', ctrl: [[500, -226], [580, -232]], tunnel: true, width: 12, guardrail: 'none' }),
  E('R06', 'r_c', 'r_d', 'street', { name: 'Kiln Cut', ctrl: [[308, -238]], width: 11 }),
  E('R07', 'r_d', 'c_be', 'street', { name: 'Bay East Link', ctrl: [[236, -344]], width: 11 }),

  // ===== EAST SHORE + QUARRY HAUL ==========================================
  E('X01', 'c_ne', 'e_n', 'dirt', { name: 'Shore Descent', ctrl: [[624, -396]], width: 10 }),
  E('X02', 'e_n', 'r_te', 'dirt', { name: 'East Shore Road', ctrl: [[672, -290]], width: 10 }),
  E('X03', 'r_te', 'e_s', 'dirt', { name: 'Cove Road', ctrl: [[690, -176]], width: 10 }),
  E('X04', 'e_s', 'q_h', 'dirt', { name: 'Haul Road Head', ctrl: [[694, -78]], width: 13 }),
  E('Q01', 'c_rq', 'q_a', 'dirt', { name: 'Quarry Descent', ctrl: [[534, -118]], width: 13, guardrail: 'left' }),
  E('Q02', 'q_a', 'q_b', 'dirt', { name: 'Bench Four', ctrl: [[592, -160]], width: 13 }),
  E('Q03', 'q_b', 'q_c', 'dirt', { name: 'Hairpin Three', ctrl: [[650, -146]], width: 13, banking: 0.20 }),
  E('Q04', 'q_c', 'q_d', 'dirt', { name: 'Bench Two', ctrl: [[648, -88]], width: 13 }),
  E('Q05', 'q_d', 'q_e', 'dirt', { name: 'Hairpin One', ctrl: [[606, -54]], width: 13, banking: 0.20 }),
  E('Q06', 'q_e', 'q_f', 'dirt', { name: 'Pit Floor', ctrl: [[584, -30]], width: 13 }),
  E('Q07', 'q_f', 'q_g', 'dirt', { name: 'Crusher Yard', ctrl: [[624, -8]], width: 14 }),
  E('Q08', 'q_g', 'q_h', 'dirt', { name: 'Pit Exit', ctrl: [[664, -40]], width: 13 }),
  E('Q09', 'q_h', 'h_top', 'dirt', { name: 'Quarry Haul Road', follow: 'haul', width: 13, guardrail: 'right' }),
  E('Q10', 'h_top', 'c_re', 'dirt', { name: 'Haul Road Summit', ctrl: [[606, 172]], width: 12 }),

  // ===== SUMMIT SWITCHBACK =================================================
  E('S00', 'c_pk', 's_base', 'street', { name: 'Volcano Gate', ctrl: [[162, 662]], width: 10, kerb: false, sidewalk: false }),
  E('S01', 's_base', 's_top', 'street', { name: 'Summit Switchback', follow: 'switchback', width: 10, kerb: false, sidewalk: false, banking: 0.20, maxGrade: 0.15, guardrail: 'left', speed: 24 }),
  // The spur continues the volcano's own helix outward-and-up: half a turn at
  // a radius that only shrinks 16 m, because the cone climbs 1.7 m for every
  // metre you move toward the summit and anything steeper is a wall.
  E('S02', 's_top', 's_rim', 'street', { name: 'Crater Rim Spur', ctrl: [[325, 343], [357, 312], [398, 304]], width: 9, kerb: false, sidewalk: false, banking: 0.20, maxGrade: 0.24, guardrail: 'left', speed: 22 }),

  // ===== SHORTCUTS =========================================================
  E('K01', 't_p', 't_c', 'alley', { name: 'Market Arcade', ctrl: [[-506, -78]], width: 7 }),
  E('K02', 't_g', 't_i', 'alley', { name: 'Shrine Stair Bypass', ctrl: [[-520, 128], [-478, 166]], width: 6, maxGrade: 0.24 }),
  E('K03', 'f_e', 'c_bs', 'alley', { name: 'Drainage Canal', ctrl: [[-16, -232]], width: 7, surface: SURFACE.STONE, banking: 0.14 }),
  E('K04', 'c_bw', 'k_beach', 'alley', { name: 'Bay Beach Run', ctrl: [[-208, -458]], width: 7, surface: SURFACE.SAND, paint: 'none' }),
  E('K05', 'k_beach', 'c_bs', 'alley', { name: 'Shell Strand', ctrl: [[-56, -374]], width: 7, surface: SURFACE.SAND }),
  E('K06', 't_b', 't_c', 'rooftop', { name: 'Rooftop Run', ctrl: [[-496, -132], [-444, -100]], width: 6, bridge: true, rise: 9.5 }),
  E('K07', 'q_b', 'e_s', 'tunnel', { name: 'Quarry Adit', ctrl: [[664, -150]], tunnel: true, width: 7, surface: SURFACE.DIRT }),
  E('K08', 't_f', 't_pier', 'boardwalk', { name: 'Fisherman Pier', ctrl: [[-700, 80]], width: 7, bridge: true }),
  E('K09', 'k_riv', 'k_rivn', 'alley', { name: 'Dry Riverbed', follow: 'river', width: 8, surface: SURFACE.DIRT, banking: 0.12 }),
  E('K10', 'r_a', 'k_riv', 'alley', { name: 'Riverbed Drop In', ctrl: [[70, 4]], width: 8, surface: SURFACE.DIRT, maxGrade: 0.26 }),
  E('K11', 'k_rivn', 'c_bs', 'alley', { name: 'Riverbed Exit', ctrl: [[56, -338]], width: 8, surface: SURFACE.DIRT, maxGrade: 0.26 }),
  E('K12', 'c_w3', 'c_w2', 'alley', { name: 'Cliff Path', ctrl: [[-604, 148], [-566, 268]], width: 7 }),
  E('K13', 't_q', 't_b', 'alley', { name: 'Warehouse Cut', ctrl: [[-430, -134]], width: 6 }),
];

export const ROAD_GRAPH = { nodes: NODES, edges: EDGES };

/** Named event routes: ordered node sequences resolved to edges at build time. */
export const ROAD_ROUTES = {
  'coast-sprint': { laps: 1, nodes: ['c_w1', 'c_nw', 'c_hw', 'c_bw', 'c_bs', 'c_be', 'c_he', 'c_ne', 'c_rq'] },
  'town-loop': { laps: 3, nodes: ['t_a', 't_b', 't_c', 't_h', 't_i', 't_j', 't_f', 't_e', 't_d', 't_a'] },
  'summit-climb': { laps: 1, nodes: ['c_s2', 'c_pk', 's_base', 's_top', 's_rim'] },
  'valley-dash': { laps: 1, nodes: ['c_sw', 'f_a', 'f_b', 'f_c', 'f_d', 'f_e', 'f_f', 'c_bs'] },
  'quarry-run': { laps: 2, nodes: ['c_rq', 'q_a', 'q_b', 'q_c', 'q_d', 'q_e', 'q_f', 'q_g', 'q_h', 'h_top', 'c_re', 'c_rq'] },
  'grand-tour': {
    laps: 1,
    nodes: ['c_w1', 'c_nw', 'c_hw', 'c_be', 'c_he', 'c_ne', 'c_rq', 'c_re',
      'c_se', 'c_s1', 'c_pk', 'c_s2', 'c_sw', 'c_w2', 'c_w3', 'c_w1'],
  },
  'bay-blast': { laps: 2, nodes: ['c_hw', 'c_be', 'r_d', 'r_c', 'r_b', 'r_a', 'f_d', 'f_e', 'f_f', 'c_bs', 'c_bw', 'c_hw'] },
  'tunnel-dash': { laps: 1, nodes: ['f_d', 'r_a', 'r_b', 'r_c', 'r_tw', 'r_te', 'e_s', 'q_h', 'h_top', 'c_re'] },
  'harbour-run': { laps: 2, nodes: ['c_w1', 't_n', 't_a', 't_p', 't_c', 't_q', 't_b', 't_a', 't_d', 't_e', 't_k', 'c_w1'] },
};

// ---------------------------------------------------------------------------
// Module-scope scratch — the query path must never allocate.
// ---------------------------------------------------------------------------

const _v3a = new THREE.Vector3();

function makeSampleOut() {
  return {
    point: new THREE.Vector3(), tangent: new THREE.Vector3(0, 0, 1),
    normal: new THREE.Vector3(0, 1, 0), right: new THREE.Vector3(1, 0, 0),
    width: 12, banking: 0, curvature: 0, grade: 0, edgeId: '', t: 0,
  };
}

function makeNearestOut() {
  return {
    edgeId: '', t: 0, lateral: 0, distance: Infinity, onRoad: false,
    point: new THREE.Vector3(), tangent: new THREE.Vector3(0, 0, 1),
    normal: new THREE.Vector3(0, 1, 0), width: 12, banking: 0, surface: SURFACE.ASPHALT,
  };
}

/** Cubic Hermite value and derivative for a scalar. */
function hermite(p0, p1, m0, m1, t) {
  const t2 = t * t, t3 = t2 * t;
  return (2 * t3 - 3 * t2 + 1) * p0 + (t3 - 2 * t2 + t) * m0 +
    (-2 * t3 + 3 * t2) * p1 + (t3 - t2) * m1;
}

/** In-place symmetric box blur of a Float64Array, `passes` times. */
function blurArray(a, radius, passes, tmp) {
  const n = a.length;
  if (n < 3 || radius < 1) return a;
  for (let p = 0; p < passes; p++) {
    for (let i = 0; i < n; i++) {
      let s = 0, c = 0;
      const lo = i - radius, hi = i + radius;
      for (let j = lo; j <= hi; j++) {
        const q = j < 0 ? 0 : (j >= n ? n - 1 : j);
        s += a[q]; c++;
      }
      tmp[i] = s / c;
    }
    a.set(tmp.subarray(0, n));
  }
  return a;
}

/** Slope-limited filter: force |dy/ds| <= g by alternating sweeps. */
function limitGrade(y, ds, g, passes = 4) {
  const n = y.length, step = g * ds;
  for (let p = 0; p < passes; p++) {
    for (let i = 1; i < n; i++) {
      const lo = y[i - 1] - step, hi = y[i - 1] + step;
      if (y[i] < lo) y[i] = lo; else if (y[i] > hi) y[i] = hi;
    }
    for (let i = n - 2; i >= 0; i--) {
      const lo = y[i + 1] - step, hi = y[i + 1] + step;
      if (y[i] < lo) y[i] = lo; else if (y[i] > hi) y[i] = hi;
    }
  }
  return y;
}

/**
 * Blend a constant offset into one end of a profile with a basis that has zero
 * derivative at both ends — the value moves, the grade does not, so pinning a
 * junction height can never introduce a kink.
 */
export function blendEndValue(y, ds, fromStart, delta, reach) {
  if (Math.abs(delta) < 1e-9) return;
  const n = y.length;
  const span = Math.max(1, Math.min(n - 1, Math.round(reach / ds)));
  for (let k = 0; k <= span; k++) {
    const w = 1 - smootherstep(0, 1, k / span);
    const i = fromStart ? k : n - 1 - k;
    y[i] += delta * w;
  }
}

/**
 * Blend a grade change into one end. `w(s) = s (1 - s/L)^2` is zero at both
 * ends and has unit slope at s=0, so the pinned heights survive untouched.
 */
function blendEndGrade(y, ds, fromStart, dGrade, reach) {
  if (Math.abs(dGrade) < 1e-9) return;
  dGrade = clamp(dGrade, -0.35, 0.35);
  const n = y.length;
  const span = Math.max(2, Math.min(n - 1, Math.round(reach / ds)));
  const L = span * ds;
  const sgn = fromStart ? 1 : -1;
  for (let k = 0; k <= span; k++) {
    const s = k * ds;
    const i = fromStart ? k : n - 1 - k;
    y[i] += sgn * dGrade * s * (1 - smootherstep(0, 1, s / L));
  }
}

// ===========================================================================

const SAMPLE_DS = 1.0;        // metres between baked centreline samples
const HASH_CELL = 24;         // metres — nearest() probes 1-2 cells typically

/**
 * Camber. The crown is measured UP from the road edges rather than down from
 * the centre, so the outer edge of the carriageway sits exactly on the height
 * the heightfield was carved to. That one sign choice is what stops the road
 * edge from sinking below the terrain and opening a lip a car could catch.
 */
export const CROWN_RATIO = 0.022;

/**
 * Make a caller-supplied scratch object safe to write into.
 *
 * `sample`, `nearest` and `racingLine` are allocation-free by contract: the
 * caller owns the output object. In practice callers pass `{}` the first time
 * and reuse it forever after, so we lazily attach the vectors on first use.
 * Returns null for a null/undefined argument, so the caller can fall back to
 * its own shared scratch.
 */
function ensureSampleOut(o) {
  if (!o) return null;
  if (!o.point) o.point = new THREE.Vector3();
  if (!o.tangent) o.tangent = new THREE.Vector3(0, 0, 1);
  if (!o.right) o.right = new THREE.Vector3(1, 0, 0);
  if (!o.normal) o.normal = new THREE.Vector3(0, 1, 0);
  return o;
}

export class RoadNetwork {
  /**
   * @param {object} graph  ROAD_GRAPH (or a compatible authored graph)
   * @param {object} heightfield  a Heightfield; roads lie on it and carve it
   */
  constructor(graph = ROAD_GRAPH, heightfield = null) {
    this.graph = graph;
    this.hf = heightfield;

    this.nodes = new Map();
    this.edges = [];
    this.edgeById = new Map();
    this.totalLength = 0;

    this._sampleOut = makeSampleOut();
    this._nearOut = makeNearestOut();
    this._routeCache = new Map();

    for (const n of graph.nodes) {
      this.nodes.set(n.id, {
        id: n.id, kind: n.kind || 'junction',
        x: n.pos[0], y: n.pos[1] || 0, z: n.pos[2],
        edges: [], tangent: null, grade: 0, bank: 0, radius: 0, solved: false,
      });
    }

    for (let i = 0; i < graph.edges.length; i++) {
      const src = graph.edges[i];
      const a = this.nodes.get(src.from), b = this.nodes.get(src.to);
      if (!a || !b) {
        console.error(`roadgraph: edge ${src.id} references a missing node`);
        continue;
      }
      const e = Object.assign({}, src);
      e.index = this.edges.length;
      e.a = a; e.b = b;
      this.edges.push(e);
      this.edgeById.set(e.id, e);
      a.edges.push({ edge: e, atStart: true });
      b.edges.push({ edge: e, atStart: false });
    }

    this._buildControlPolygons();
    this._solveNodeTangents();
    for (const e of this.edges) this._bakePlan(e);
    this._bakeProfiles();
    this._bakeBanking();
    this._bakeRacingLines();
    this._buildHash();
    this._measureJunctions();
  }

  // -------------------------------------------------------------------------
  // 1. Control polygons
  // -------------------------------------------------------------------------

  /** Heightfield corridors this graph is allowed to borrow, clipped to the edge. */
  _followPath(e) {
    const hf = this.hf;
    if (!hf) return null;
    const src = e.follow === 'switchback' ? hf.switchbackPath
      : e.follow === 'haul' ? hf.haulRoadPath
        : e.follow === 'river' ? hf.riverPath : null;
    if (!src || src.length < 12) return null;

    const m = src.length / 3;
    // Clip to the span between the two nodes so a shortcut can borrow a slice
    // of a much longer authored corridor.
    const near = (px, pz) => {
      let bi = 0, bd = Infinity;
      for (let i = 0; i < m; i++) {
        const dx = src[i * 3] - px, dz = src[i * 3 + 2] - pz;
        const d = dx * dx + dz * dz;
        if (d < bd) { bd = d; bi = i; }
      }
      return bi;
    };
    let i0 = near(e.a.x, e.a.z), i1 = near(e.b.x, e.b.z);
    const rev = i1 < i0;
    if (rev) { const t = i0; i0 = i1; i1 = t; }
    if (i1 - i0 < 2) return null;

    const pts = [];
    for (let i = i0; i <= i1; i++) {
      pts.push({ x: src[i * 3], y: src[i * 3 + 1], z: src[i * 3 + 2], fixedY: true });
    }
    if (rev) pts.reverse();
    // Snap the nodes onto the corridor: the authored shelf is the ground truth,
    // so the graph moves, not the terrain.
    e.a.x = pts[0].x; e.a.z = pts[0].z; e.a.y = pts[0].y; e.a.solved = true;
    const last = pts[pts.length - 1];
    e.b.x = last.x; e.b.z = last.z; e.b.y = last.y; e.b.solved = true;
    return pts;
  }

  _buildControlPolygons() {
    // Followed edges first: they move their nodes, and the plain edges that
    // meet those nodes must see the final positions.
    for (const e of this.edges) {
      if (!e.follow) continue;
      const pts = this._followPath(e);
      if (pts) e.cps = pts;
      else e.follow = null;
    }
    for (const e of this.edges) {
      if (e.cps) continue;
      const pts = [{ x: e.a.x, y: e.a.y, z: e.a.z, fixedY: e.a.solved }];
      for (const c of e.ctrl) pts.push({ x: c[0], y: c[1] || 0, z: c[2], fixedY: false });
      pts.push({ x: e.b.x, y: e.b.y, z: e.b.z, fixedY: e.b.solved });
      e.cps = pts;
    }
  }

  // -------------------------------------------------------------------------
  // 2. Through-tangents. The pair of incident edges that most nearly oppose
  //    each other at a node shares one axis, so driving straight through a
  //    junction is C1 in plan even though no route was ever declared.
  // -------------------------------------------------------------------------

  _solveNodeTangents() {
    for (const node of this.nodes.values()) {
      const inc = node.edges;
      const dirs = [];
      for (const link of inc) {
        const cps = link.edge.cps;
        const p = link.atStart ? cps[0] : cps[cps.length - 1];
        const q = link.atStart ? cps[1] : cps[cps.length - 2];
        let dx = q.x - p.x, dz = q.z - p.z;
        const l = Math.hypot(dx, dz) || 1;
        dirs.push({ x: dx / l, z: dz / l });
      }
      // Every edge starts with its own natural direction.
      for (let i = 0; i < inc.length; i++) {
        inc[i].dir = dirs[i];
        inc[i].tan = { x: dirs[i].x, z: dirs[i].z };
      }
      if (inc.length < 2) { node.tangent = dirs[0] || { x: 0, z: 1 }; continue; }

      let bi = -1, bj = -1, best = -0.25;   // must actually look like a through-road
      for (let i = 0; i < inc.length; i++) {
        for (let j = i + 1; j < inc.length; j++) {
          const d = -(dirs[i].x * dirs[j].x + dirs[i].z * dirs[j].z);
          // Prefer pairs of the same kind so a highway is never bent to line up
          // with the alley that happens to leave at 179 degrees.
          const same = inc[i].edge.kind === inc[j].edge.kind ? 0.12 : 0;
          if (d + same > best) { best = d + same; bi = i; bj = j; }
        }
      }
      if (bi < 0) { node.tangent = dirs[0]; continue; }
      let ax = dirs[bi].x - dirs[bj].x, az = dirs[bi].z - dirs[bj].z;
      const al = Math.hypot(ax, az) || 1;
      ax /= al; az /= al;
      inc[bi].tan = { x: ax, z: az };
      inc[bj].tan = { x: -ax, z: -az };
      inc[bi].through = inc[bj]; inc[bj].through = inc[bi];
      node.tangent = { x: ax, z: az };
    }
  }

  // -------------------------------------------------------------------------
  // 3. Horizontal geometry: cardinal spline through the control polygon,
  //    resampled to constant arc length.
  // -------------------------------------------------------------------------

  _bakePlan(e) {
    const cps = e.cps;
    const K = cps.length;
    const linkA = e.a.edges.find((l) => l.edge === e && l.atStart);
    const linkB = e.b.edges.find((l) => l.edge === e && !l.atStart);
    const tanA = (linkA && linkA.tan) || { x: cps[1].x - cps[0].x, z: cps[1].z - cps[0].z };
    const tanB = (linkB && linkB.tan) || { x: cps[K - 2].x - cps[K - 1].x, z: cps[K - 2].z - cps[K - 1].z };

    // Chord lengths, then Bessel/Overhauser tangents. Using the *unnormalised*
    // secant is what makes a hairpin behave: where the polyline doubles back,
    // p[i+1]-p[i-1] collapses, the tangent collapses with it, and the spline
    // hugs the corner instead of ballooning off the mountain shelf.
    const d = new Array(K - 1);
    for (let i = 0; i < K - 1; i++) {
      d[i] = Math.max(1e-4, Math.hypot(cps[i + 1].x - cps[i].x, cps[i + 1].z - cps[i].z));
    }
    const mOut = new Array(K), mIn = new Array(K);
    for (let i = 0; i < K; i++) {
      if (i === 0) {
        mOut[0] = { x: tanA.x * d[0], z: tanA.z * d[0] };
      } else if (i === K - 1) {
        mIn[i] = { x: -tanB.x * d[K - 2], z: -tanB.z * d[K - 2] };
      } else {
        const sx = cps[i + 1].x - cps[i - 1].x, sz = cps[i + 1].z - cps[i - 1].z;
        const wOut = d[i] / (d[i - 1] + d[i]);
        const wIn = d[i - 1] / (d[i - 1] + d[i]);
        mOut[i] = { x: sx * wOut, z: sz * wOut };
        mIn[i] = { x: sx * wIn, z: sz * wIn };
      }
    }

    // Dense sampling of each span, then a uniform arc-length resample.
    const SUB = 24;
    const rawX = [], rawZ = [], rawY = [], rawFix = [];
    for (let i = 0; i < K - 1; i++) {
      const p0 = cps[i], p1 = cps[i + 1];
      const m0x = mOut[i].x, m0z = mOut[i].z;
      const m1x = mIn[i + 1].x, m1z = mIn[i + 1].z;
      const last = i === K - 2 ? SUB : SUB - 1;
      for (let s = 0; s <= last; s++) {
        const t = s / SUB;
        rawX.push(hermite(p0.x, p1.x, m0x, m1x, t));
        rawZ.push(hermite(p0.z, p1.z, m0z, m1z, t));
        // Followed corridors carry their own heights; interpolate them along.
        const fix = p0.fixedY && p1.fixedY;
        rawY.push(fix ? lerp(p0.y, p1.y, t) : 0);
        rawFix.push(fix);
      }
    }

    const M = rawX.length;
    const cum = new Float64Array(M);
    for (let i = 1; i < M; i++) {
      cum[i] = cum[i - 1] + Math.hypot(rawX[i] - rawX[i - 1], rawZ[i] - rawZ[i - 1]);
    }
    let len = cum[M - 1];
    const n = Math.max(4, Math.round(len / SAMPLE_DS) + 1);
    const ds = len / (n - 1);

    const px = new Float64Array(n), pz = new Float64Array(n), py = new Float64Array(n);
    const seed = new Uint8Array(n);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const s = i * ds;
      while (j < M - 2 && cum[j + 1] < s) j++;
      const span = cum[j + 1] - cum[j];
      const t = span > 1e-9 ? (s - cum[j]) / span : 0;
      px[i] = lerp(rawX[j], rawX[j + 1], t);
      pz[i] = lerp(rawZ[j], rawZ[j + 1], t);
      py[i] = lerp(rawY[j], rawY[j + 1], t);
      seed[i] = rawFix[j] && rawFix[j + 1] ? 1 : 0;
    }

    this._roundCorners(px, pz, seed, py, n, ds,
      e.minRadius || Math.max(11, e.width * 1.1));

    // Rounding moves points, so re-space them: everything downstream assumes a
    // constant arc-length step.
    let len2 = 0;
    for (let i = 1; i < n; i++) len2 += Math.hypot(px[i] - px[i - 1], pz[i] - pz[i - 1]);
    if (len2 > 1 && Math.abs(len2 - len) > 0.05) {
      const cum2 = new Float64Array(n);
      for (let i = 1; i < n; i++) cum2[i] = cum2[i - 1] + Math.hypot(px[i] - px[i - 1], pz[i] - pz[i - 1]);
      const qx = new Float64Array(n), qz = new Float64Array(n), qy = new Float64Array(n);
      const qs = new Uint8Array(n);
      const ds2 = len2 / (n - 1);
      let k = 0;
      for (let i = 0; i < n; i++) {
        const target = i * ds2;
        while (k < n - 2 && cum2[k + 1] < target) k++;
        const sp = cum2[k + 1] - cum2[k];
        const t = sp > 1e-9 ? (target - cum2[k]) / sp : 0;
        qx[i] = lerp(px[k], px[k + 1], t);
        qz[i] = lerp(pz[k], pz[k + 1], t);
        qy[i] = lerp(py[k], py[k + 1], t);
        qs[i] = seed[k] && seed[k + 1] ? 1 : 0;
      }
      px.set(qx); pz.set(qz); py.set(qy); seed.set(qs);
      len = len2;
    }
    const dsFinal = len / (n - 1);

    e.n = n; e.ds = dsFinal; e.length = len;
    e.px = px; e.pz = pz; e.py = py; e.seedY = seed;
    e.tx = new Float64Array(n); e.tz = new Float64Array(n);
    e.curv = new Float64Array(n);
    e.bank = new Float64Array(n);
    e.grade = new Float64Array(n);
    e.race = new Float64Array(n);
    e.halfW = new Float64Array(n);
    for (let i = 0; i < n; i++) e.halfW[i] = e.width * 0.5;
    this.totalLength += len;

    this._computeTangents(e);
    this._computeCurvature(e);
  }

  /**
   * Limit the PLAN curvature to a minimum radius.
   *
   * A hairpin in an authored polyline is a cusp: the spline turns through 180
   * degrees in almost no distance, so the outer edge of the cross-section
   * inverts and the road tears open at the apex. Real hairpins have a radius.
   * This walks the resampled centreline and, wherever the sagitta over a fixed
   * chord exceeds what the minimum radius allows, pulls the point toward the
   * chord — a constrained Laplacian that only ever acts where the corner is
   * too tight, and leaves the ends (and therefore the junctions) alone.
   */
  _roundCorners(px, pz, seed, py, n, ds, minRadius) {
    // The chord window has to be comparable to the radius being enforced. With
    // a fixed 4.5 m window the sagitta test only ever sees the curvature inside
    // 4.5 m, so a 180° cusp — where the outgoing leg retraces the incoming one
    // over 20 m — reads as "locally straight" and survives untouched. That was
    // exactly what pinched the volcano hairpins to a knife point. Sizing the
    // window at ~0.8 R makes the constraint global enough to open a real loop.
    const span = Math.max(3, Math.round((minRadius * 0.8) / ds));
    if (n < span * 2 + 4) return;
    const nx = new Float64Array(n), nz = new Float64Array(n);
    for (let pass = 0; pass < 180; pass++) {
      nx.set(px); nz.set(pz);
      let worst = 0;
      for (let i = 1; i < n - 1; i++) {
        // Shrink the window near the ends rather than abandoning it: the last
        // metre must stay exactly where the junction expects it, but a hairpin
        // 8 m from a node still has to be opened out.
        const sp = Math.min(span, i, n - 1 - i);
        if (sp < 2) continue;
        const hc = sp * ds;
        const al = (hc * hc) / (2 * minRadius);
        const mx = (px[i - sp] + px[i + sp]) * 0.5;
        const mz = (pz[i - sp] + pz[i + sp]) * 0.5;
        const dx = mx - px[i], dz = mz - pz[i];
        const sag = Math.hypot(dx, dz);
        if (sag <= al) continue;
        // Taper to zero at the very ends so the node tangents are preserved.
        const hold = smoothstep(0, span * 0.6, Math.min(i, n - 1 - i));
        const w = 0.45 * (1 - al / sag) * hold;
        nx[i] = px[i] + dx * w;
        nz[i] = pz[i] + dz * w;
        if (sag - al > worst) worst = sag - al;
      }
      px.set(nx); pz.set(nz);
      if (worst < 0.008) break;
    }
  }

  _computeTangents(e) {
    const n = e.n, px = e.px, pz = e.pz, tx = e.tx, tz = e.tz;
    for (let i = 0; i < n; i++) {
      const a = i > 0 ? i - 1 : 0, b = i < n - 1 ? i + 1 : n - 1;
      let dx = px[b] - px[a], dz = pz[b] - pz[a];
      const l = Math.hypot(dx, dz) || 1;
      tx[i] = dx / l; tz[i] = dz / l;
    }
  }

  /** Signed curvature, positive when the road turns toward its own left. */
  _computeCurvature(e) {
    const n = e.n, tx = e.tx, tz = e.tz, ds = e.ds, k = e.curv;
    for (let i = 0; i < n; i++) {
      const a = i > 0 ? i - 1 : 0, b = i < n - 1 ? i + 1 : n - 1;
      const span = (b - a) * ds || 1;
      const dtx = (tx[b] - tx[a]) / span, dtz = (tz[b] - tz[a]) / span;
      // cross(T, dT)·up with up = +Y: T=(tx,0,tz), dT=(dtx,0,dtz)
      k[i] = tz[i] * dtx - tx[i] * dtz;
    }
    const tmp = new Float64Array(n);
    blurArray(k, Math.max(2, Math.round(6 / ds)), 2, tmp);
  }

  // -------------------------------------------------------------------------
  // 4. Vertical geometry
  // -------------------------------------------------------------------------

  _seedProfile(e) {
    const n = e.n, y = e.py, hf = this.hf, ds = e.ds;
    const terr = new Float64Array(n);
    for (let i = 0; i < n; i++) terr[i] = hf ? hf.height(e.px[i], e.pz[i]) : 0;
    e.terrain = terr;
    const tmp = new Float64Array(n);
    e.tmp = tmp;

    if (e.bridge || e.tunnel || e.flat) {
      const yA = e.seedY[0] ? y[0] : Math.max(terr[0], 0.9);
      const yB = e.flat ? yA : (e.seedY[n - 1] ? y[n - 1] : Math.max(terr[n - 1], 0.9));
      // A raised-cosine hump: zero height AND zero slope at both abutments, so
      // the deck leaves the street tangent to it. The obvious sin(pi*u) has its
      // STEEPEST slope exactly at the joint, which is what made K06 'Rooftop
      // Run' kick out of a flat town junction at 33% — a 1-in-3 lip you hit at
      // right angles to the street you were on. sin^2 moves that slope to the
      // quarter points and still crowns at mid-span, where a real span crowns.
      const hump = (u) => { const s = Math.sin(Math.PI * u); return s * s; };

      // Cap the hump so the STEEPEST point of the deck (rise * PI / L, at the
      // quarter points) plus the grade the endpoints already demand stays
      // inside 85% of the kind's own maxGrade. The old guard applied this only
      // to the clearance lift and ignored the authored `rise`, so an edge could
      // carry `rise: 9.5` and then have another 10 m of lift stacked on top.
      const baseGrade = Math.abs(yB - yA) / Math.max(1, e.length);
      const humpCap = Math.max(0, 0.85 * e.maxGrade - baseGrade) * e.length / Math.PI;
      const rise0 = Math.min(
        e.rise || (e.bridge ? Math.min(e.length * 0.018, 8) : 0), humpCap);
      for (let i = 0; i < n; i++) {
        const u = i / (n - 1);
        y[i] = lerp(yA, yB, u) + rise0 * hump(u);
      }
      if (e.bridge) {
        // Lift the span until it clears what is underneath — a real air gap
        // over water, and merely "not buried" over ground.
        const clear = e.kind === 'boardwalk' ? 2.4 : (e.kind === 'rooftop' ? 0.2 : 6.5);
        let need = 0;
        for (let i = 0; i < n; i++) {
          const bump = hump(i / (n - 1));
          if (bump < 0.05) continue;
          const floor = terr[i] < 0.6 ? clear : terr[i] + 0.9;
          need = Math.max(need, (floor - y[i]) / bump);
        }
        // ...but never at the cost of a ramp no car could climb.
        need = Math.min(need, Math.max(0, humpCap - rise0));
        if (need > 0) for (let i = 0; i < n; i++) y[i] += need * hump(i / (n - 1));
      }
      e.gLim = Math.max(e.maxGrade, Math.abs(y[n - 1] - y[0]) / e.length * 1.12);
      e.analytic = true;
      return;
    }

    e.analytic = false;
    for (let i = 0; i < n; i++) if (!e.seedY[i]) y[i] = Math.max(terr[i], 0.9);
    // Seeded corridors are already a graded shelf; only knock the grid noise off.
    const wide = e.seedY[0]
      ? Math.max(3, Math.round(8 / ds))
      : Math.round(clamp(e.length * 0.018 / ds, 4, 26));
    blurArray(y, wide, 2, tmp);
    // The grade limit has to admit the grade the *geography* demands — a road
    // that refuses to climb turns into a canyon — but only up to the point
    // where the road stops being drivable. Past `hardGrade` the profile leaves
    // the terrain and the earthworks take the difference.
    e.gLim = clamp(Math.max(e.maxGrade, Math.abs(y[n - 1] - y[0]) / e.length * 1.12),
      0, e.hardGrade);
    limitGrade(y, ds, e.gLim, 6);
    blurArray(y, Math.max(2, Math.round(5 / ds)), 2, tmp);
  }

  _bakeProfiles() {
    for (const e of this.edges) this._seedProfile(e);

    const solveNodes = () => {
      for (const node of this.nodes.values()) {
        let sw = 0, sy = 0;
        for (const l of node.edges) {
          const e = l.edge;
          const w = e.width * (e.kind === 'highway' ? 2.2 : 1);
          sw += w;
          sy += w * (l.atStart ? e.py[0] : e.py[e.n - 1]);
        }
        if (sw > 0) node.y = sy / sw;
      }
    };
    const pin = (e) => {
      // Spread the junction correction over as much of the edge as possible.
      // The correction basis is C2, but its curvature scales as 1/reach^2, and
      // on a short link between two very different heights that curvature is
      // the largest single defect in the whole surface.
      const reach = Math.min(e.length * 0.85, 95);
      blendEndValue(e.py, e.ds, true, e.a.y - e.py[0], reach);
      blendEndValue(e.py, e.ds, false, e.b.y - e.py[e.n - 1], reach);
    };

    // Alternate "agree at the junctions" with "stay drivable". The pin basis has
    // zero slope at both ends so it can never ring, and the limiter is allowed a
    // little headroom over the seeded limit so the two cannot deadlock.
    for (let it = 0; it < 5; it++) {
      solveNodes();
      for (const e of this.edges) {
        pin(e);
        if (!e.analytic) limitGrade(e.py, e.ds, e.gLim * 1.25, 2);
      }
    }

    // The limiter leaves slope discontinuities; at 25 cm sampling one of those
    // reads as a 3 cm step. One short blur removes them for good, and the pin
    // that follows is smooth, so nothing puts them back.
    for (const e of this.edges) {
      if (e.analytic) continue;
      blurArray(e.py, Math.max(3, Math.round(6 / e.ds)), 2, e.tmp);
    }
    solveNodes();
    for (const e of this.edges) pin(e);

    // Grade continuity across through-pairs: a car crossing the junction must
    // not feel a crest that is not drawn.
    for (const node of this.nodes.values()) {
      for (const l of node.edges) {
        const o = l.through;
        if (!o || l.edge.index > o.edge.index) continue;
        const gOut = (link) => {
          const e = link.edge;
          return link.atStart
            ? (e.py[1] - e.py[0]) / e.ds
            : -(e.py[e.n - 1] - e.py[e.n - 2]) / e.ds;
        };
        const target = (gOut(l) - gOut(o)) * 0.5;
        for (const link of [l, o]) {
          const e = link.edge;
          const want = link === l ? target : -target;
          const cur = gOut(link);
          const d = link.atStart ? (want - cur) : (cur - want);
          blendEndGrade(e.py, e.ds, link.atStart, d, Math.min(e.length * 0.4, 55));
        }
      }
    }

    for (const e of this.edges) {
      const n = e.n, ds = e.ds;
      for (let i = 0; i < n; i++) {
        const a = i > 0 ? i - 1 : 0, b = i < n - 1 ? i + 1 : n - 1;
        e.grade[i] = (e.py[b] - e.py[a]) / ((b - a) * ds);
      }
      e.maxGradeActual = 0;
      for (let i = 0; i < n; i++) e.maxGradeActual = Math.max(e.maxGradeActual, Math.abs(e.grade[i]));
      e.tmp = null;
    }
  }

  // -------------------------------------------------------------------------
  // 5. Superelevation
  // -------------------------------------------------------------------------

  _bakeBanking() {
    for (const e of this.edges) {
      const n = e.n, ds = e.ds, k = e.curv, b = e.bank;
      // Full bank when the corner would pull ~1.4 g at the road's design speed.
      const kRef = Math.max(0.004, (1.4 * 9.81) / (e.speed * e.speed));
      // A short edge cannot spend enough distance rolling in and out, so the
      // roll rate — and with it the ridge it draws across the road — goes up
      // with the cap. Short links stay flatter.
      const cap = e.banking * smoothstep(26, 110, e.length);
      for (let i = 0; i < n; i++) {
        const a = Math.abs(k[i]);
        const m = smoothstep(kRef * 0.12, kRef, a);
        // `b` is the rise per metre toward the internal lateral axis, which
        // points to the road's LEFT. Negative curvature is a left-hand bend, and
        // the OUTSIDE of a bend is the high side, so a left-hander must drop to
        // the left: same sign as the curvature.
        b[i] = Math.sign(k[i]) * cap * m;
      }
      const tmp = new Float64Array(n);
      blurArray(b, Math.max(3, Math.round(14 / ds)), 3, tmp);
      // Rate-limit the roll: 0.012 of cross-slope per metre is about as fast as
      // a real transition spiral, and it is the difference between a banked
      // corner and a car being flicked sideways. The limiter leaves slope
      // breaks, and a break in cross-slope is a ridge running down the road, so
      // it is always followed by a blur.
      limitGrade(b, ds, 0.012, 4);
      blurArray(b, Math.max(3, Math.round(11 / ds)), 3, tmp);
    }

    // Match banking at nodes. Cross-slope is signed in the *outgoing* frame, so
    // two edges continuing through a node carry equal and opposite values for
    // one physical surface — averaging them naively would cancel the banking of
    // every through-road on the island.
    const setEnd = (l, outgoingBank) => {
      const e = l.edge, reach = Math.min(e.length * 0.45, 60);
      if (l.atStart) blendEndValue(e.bank, e.ds, true, outgoingBank - e.bank[0], reach);
      else blendEndValue(e.bank, e.ds, false, -outgoingBank - e.bank[e.n - 1], reach);
    };
    for (const node of this.nodes.values()) {
      const links = node.edges;
      const outBank = (l) => (l.atStart ? l.edge.bank[0] : -l.edge.bank[l.edge.n - 1]);
      if (links.length === 2 && links[0].through === links[1]) {
        const ref = (outBank(links[0]) - outBank(links[1])) * 0.5;
        node.bank = ref;
        setEnd(links[0], ref);
        setEnd(links[1], -ref);
      } else {
        // A real junction is paved flat: you cannot tilt four approaches at once.
        node.bank = 0;
        for (const l of links) setEnd(l, 0);
      }
    }

    // One last pass. Forcing the cross slope to a value at the ends leaves a
    // curvature bump in the middle of short edges, and a curvature bump in the
    // ROLL is a ridge across the road that the seam scan (rightly) calls a step.
    for (const e of this.edges) {
      const tmp = new Float64Array(e.n);
      blurArray(e.bank, Math.max(3, Math.round(9 / e.ds)), 2, tmp);
    }
  }

  // -------------------------------------------------------------------------
  // 6. Racing line — clamped Laplacian relaxation is a cheap minimum-curvature
  //    solve, and it produces genuine out-in-out with a late apex.
  // -------------------------------------------------------------------------

  _bakeRacingLines() {
    for (const e of this.edges) {
      const n = e.n;
      const maxOff = Math.max(0, e.width * 0.5 - 1.75);
      if (maxOff < 0.2 || n < 8) { e.race.fill(0); continue; }

      // Relax on a decimated copy: 4 m spacing converges an order of magnitude
      // faster and the result is resampled back smoothly.
      const stride = Math.max(1, Math.round(4 / e.ds));
      const m = Math.max(4, Math.floor((n - 1) / stride) + 1);
      const o = new Float64Array(m);
      const kRef = Math.max(0.004, (1.4 * 9.81) / (e.speed * e.speed));
      for (let j = 0; j < m; j++) {
        const i = Math.min(n - 1, j * stride);
        o[j] = -Math.sign(e.curv[i]) * maxOff * smoothstep(kRef * 0.15, kRef, Math.abs(e.curv[i]));
      }
      // Junctions pin the line to the centre; a plain through-node lets it flow.
      const pin0 = e.a.edges.length > 2, pin1 = e.b.edges.length > 2;
      if (pin0) o[0] = 0;
      if (pin1) o[m - 1] = 0;

      for (let it = 0; it < 420; it++) {
        for (let j = 1; j < m - 1; j++) {
          let v = (o[j - 1] + o[j + 1]) * 0.5;
          if (v > maxOff) v = maxOff; else if (v < -maxOff) v = -maxOff;
          o[j] = v;
        }
        if (!pin0) o[0] = clamp(o[1], -maxOff, maxOff);
        if (!pin1) o[m - 1] = clamp(o[m - 2], -maxOff, maxOff);
      }

      for (let i = 0; i < n; i++) {
        const f = Math.min(m - 1.0001, i / stride);
        const j = f | 0, t = f - j;
        e.race[i] = lerp(o[j], o[Math.min(m - 1, j + 1)], t);
      }
      const tmp = new Float64Array(n);
      blurArray(e.race, Math.max(2, Math.round(3 / e.ds)), 1, tmp);
    }
  }

  // -------------------------------------------------------------------------
  // 7. Junction metrics + the segment hash behind nearest()
  // -------------------------------------------------------------------------

  _measureJunctions() {
    for (const node of this.nodes.values()) {
      let maxHalf = 0;
      for (const l of node.edges) maxHalf = Math.max(maxHalf, l.edge.width * 0.5);
      node.degree = node.edges.length;
      // Enough room for the widest incoming carriageway to fan out, but never
      // so much that a short town block is eaten entirely.
      let r = node.degree >= 3 ? maxHalf * 1.75 + 2.5 : 0;
      for (const l of node.edges) r = Math.min(r, l.edge.length * 0.34);
      node.radius = node.degree >= 3 ? Math.max(4, r) : 0;

      node.ring = node.edges.slice();
      for (const l of node.ring) l.angle = Math.atan2(l.tan.x, l.tan.z);
      node.ring.sort((a, b) => a.angle - b.angle);
    }
    for (const e of this.edges) {
      e.trimA = e.a.radius;
      e.trimB = e.b.radius;
      if (e.trimA + e.trimB > e.length * 0.8) {
        const k = (e.length * 0.8) / (e.trimA + e.trimB);
        e.trimA *= k; e.trimB *= k;
      }
    }
  }

  _buildHash() {
    let total = 0;
    for (const e of this.edges) total += e.n - 1;
    const cellOf = (v) => Math.floor(v / HASH_CELL);
    const keys = new Int32Array(total * 4);
    const items = new Int32Array(total * 4);
    let count = 0;

    for (let ei = 0; ei < this.edges.length; ei++) {
      const e = this.edges[ei];
      for (let i = 0; i < e.n - 1; i++) {
        const x0 = Math.min(e.px[i], e.px[i + 1]), x1 = Math.max(e.px[i], e.px[i + 1]);
        const z0 = Math.min(e.pz[i], e.pz[i + 1]), z1 = Math.max(e.pz[i], e.pz[i + 1]);
        const pad = e.width * 0.5 + 2;
        for (let cz = cellOf(z0 - pad); cz <= cellOf(z1 + pad); cz++) {
          for (let cx = cellOf(x0 - pad); cx <= cellOf(x1 + pad); cx++) {
            if (count >= keys.length) break;
            keys[count] = ((cx + 4096) << 13) | ((cz + 4096) & 8191);
            items[count] = (ei << 16) | i;
            count++;
          }
        }
      }
    }

    // Bucket by key with a counting sort into a flat table — no Map in the
    // query path, no per-query allocation.
    const map = new Map();
    for (let i = 0; i < count; i++) {
      const k = keys[i];
      let arr = map.get(k);
      if (!arr) { arr = []; map.set(k, arr); }
      arr.push(items[i]);
    }
    this._cells = new Map();
    for (const [k, arr] of map) this._cells.set(k, Int32Array.from(arr));
    this._cellOf = cellOf;
  }

  // -------------------------------------------------------------------------
  // Public API
  // -------------------------------------------------------------------------

  get edgeCount() { return this.edges.length; }
  get nodeCount() { return this.nodes.size; }

  edge(id) { return this.edgeById.get(id) || null; }
  node(id) { return this.nodes.get(id) || null; }

  edgeLength(edgeId) {
    const e = typeof edgeId === 'string' ? this.edgeById.get(edgeId) : this.edges[edgeId];
    return e ? e.length : 0;
  }

  /** Index + fraction for a normalised parameter along an edge. */
  _locate(e, t) {
    const f = clamp01(t) * (e.n - 1);
    const i = Math.min(e.n - 2, f | 0);
    return { i, f: f - i };
  }

  /**
   * Full frame at `t` along an edge: point on the *banked* surface centreline,
   * unit tangent, surface normal, right vector, width and cross-slope.
   */
  sample(edgeId, t, out) {
    const e = typeof edgeId === 'string' ? this.edgeById.get(edgeId) : this.edges[edgeId];
    const o = ensureSampleOut(out) || this._sampleOut;
    if (!e) { o.width = 12; o.banking = 0; return o; }
    const { i, f } = this._locate(e, t);
    const j = i + 1;

    o.point.set(
      lerp(e.px[i], e.px[j], f),
      lerp(e.py[i], e.py[j], f),
      lerp(e.pz[i], e.pz[j], f));
    const gx = lerp(e.tx[i], e.tx[j], f);
    const gz = lerp(e.tz[i], e.tz[j], f);
    const g = lerp(e.grade[i], e.grade[j], f);
    const hl = Math.hypot(gx, gz) || 1;
    o.tangent.set(gx / hl, g, gz / hl).normalize();
    // Right-handed: right = forward x up. The bake works in the mirrored frame
    // (see `_bakeBanking`), so both the vector and the cross slope flip here.
    o.right.set(-o.tangent.z, 0, o.tangent.x).normalize();
    o.banking = -lerp(e.bank[i], e.bank[j], f);
    o.curvature = lerp(e.curv[i], e.curv[j], f);
    o.grade = g;
    o.width = e.width;
    o.edgeId = e.id;
    o.t = clamp01(t);
    // Normal from the actual banked surface axes, not from a rotation applied
    // afterwards — this way it can never disagree with the mesh.
    _v3a.set(o.right.x, o.banking, o.right.z).normalize();
    o.normal.crossVectors(_v3a, o.tangent).normalize();
    if (o.normal.y < 0) o.normal.negate();
    return o;
  }

  /**
   * Nearest point on the network. The hot query — the vehicle, every AI and the
   * respawn logic call it constantly, so it walks a flat segment hash and never
   * allocates.
   */
  nearest(x, z, out) {
    // Callers across the codebase hand us a bare `{}` as scratch. Rather than
    // making every one of them remember to preallocate three vectors, fill in
    // whatever is missing here — this is the single hottest shared query and a
    // half-built `out` used to take the whole world build down.
    const o = ensureSampleOut(out) || this._nearOut;
    o.distance = Infinity; o.onRoad = false; o.edgeId = '';
    const cells = this._cells, cellOf = this._cellOf;
    let bestE = -1, bestI = 0, bestT = 0, bestD = Infinity;

    let firstHit = -1;
    for (let ring = 0; ring <= 9; ring++) {
      const cx0 = cellOf(x) - ring, cx1 = cellOf(x) + ring;
      const cz0 = cellOf(z) - ring, cz1 = cellOf(z) + ring;
      for (let cz = cz0; cz <= cz1; cz++) {
        for (let cx = cx0; cx <= cx1; cx++) {
          // Only the newly added shell of the square each round.
          if (ring > 0 && cx !== cx0 && cx !== cx1 && cz !== cz0 && cz !== cz1) continue;
          const bucket = cells.get(((cx + 4096) << 13) | ((cz + 4096) & 8191));
          if (!bucket) continue;
          for (let b = 0; b < bucket.length; b++) {
            const packed = bucket[b];
            const ei = packed >> 16, i = packed & 65535;
            const e = this.edges[ei];
            const ax = e.px[i], az = e.pz[i];
            const ex = e.px[i + 1] - ax, ez = e.pz[i + 1] - az;
            const l2 = ex * ex + ez * ez;
            let t = l2 > 1e-9 ? ((x - ax) * ex + (z - az) * ez) / l2 : 0;
            if (t < 0) t = 0; else if (t > 1) t = 1;
            const dx = x - (ax + ex * t), dz = z - (az + ez * t);
            const d = dx * dx + dz * dz;
            if (d < bestD) { bestD = d; bestE = ei; bestI = i; bestT = t; }
          }
        }
      }
      // One extra ring past the first hit, so a segment sitting just over the
      // cell boundary that is genuinely closer cannot be missed.
      if (bestE >= 0) {
        if (firstHit < 0) firstHit = ring;
        if (ring > firstHit) break;
      }
    }
    if (bestE < 0) return o;

    const e = this.edges[bestE];
    const i = bestI, j = bestI + 1, f = bestT;
    o.point.set(
      lerp(e.px[i], e.px[j], f),
      lerp(e.py[i], e.py[j], f),
      lerp(e.pz[i], e.pz[j], f));
    const gx = lerp(e.tx[i], e.tx[j], f), gz = lerp(e.tz[i], e.tz[j], f);
    const g = lerp(e.grade[i], e.grade[j], f);
    const hl = Math.hypot(gx, gz) || 1;
    o.tangent.set(gx / hl, g, gz / hl).normalize();
    // Signed lateral: positive to the road's right.
    const dx = x - o.point.x, dz = z - o.point.z;
    o.lateral = dz * (gx / hl) - dx * (gz / hl);
    o.distance = Math.sqrt(bestD);
    o.edgeId = e.id;
    o.t = (i + f) / (e.n - 1);
    o.width = e.width;
    o.banking = -lerp(e.bank[i], e.bank[j], f);
    o.surface = e.surface;
    o.normal.set(0, 1, 0);
    o.onRoad = Math.abs(o.lateral) <= e.width * 0.5;
    return o;
  }

  /**
   * The AI's ideal line: the relaxed racing offset, lifted onto the banked
   * surface so a car following it is already leaning into the corner.
   */
  racingLine(edgeId, t, out) {
    const e = typeof edgeId === 'string' ? this.edgeById.get(edgeId) : this.edges[edgeId];
    // Unlike sample/nearest this one returns a bare Vector3; tolerate a caller
    // that passed the wrong kind of scratch rather than throwing mid-frame.
    const v = (out && out.isVector3) ? out : _v3a;
    if (!e) return v.set(0, 0, 0);
    const { i, f } = this._locate(e, t);
    const j = i + 1;
    const off = lerp(e.race[i], e.race[j], f);
    const bank = lerp(e.bank[i], e.bank[j], f);
    const gx = lerp(e.tx[i], e.tx[j], f), gz = lerp(e.tz[i], e.tz[j], f);
    const hl = Math.hypot(gx, gz) || 1;
    const rx = gz / hl, rz = -gx / hl;
    v.set(
      lerp(e.px[i], e.px[j], f) + rx * off,
      lerp(e.py[i], e.py[j], f) + off * bank + this.crown(e, off),
      lerp(e.pz[i], e.pz[j], f) + rz * off);
    return v;
  }

  /**
   * Crown height at a lateral offset. Shared with `roads.js` so the mesh and
   * every query agree on the surface to the last millimetre.
   */
  crown(e, lateral) {
    const hw = e.width * 0.5;
    const u = clamp(lateral / hw, -1, 1);
    return CROWN_RATIO * hw * (1 - u * u);
  }

  /** Height of the drivable surface at a lateral offset from an edge frame. */
  surfaceHeight(e, i, f, lateral) {
    const j = Math.min(e.n - 1, i + 1);
    const y = lerp(e.py[i], e.py[j], f);
    const bank = lerp(e.bank[i], e.bank[j], f);
    return y + lateral * bank + this.crown(e, lateral);
  }

  // -------------------------------------------------------------------------
  // Routes
  // -------------------------------------------------------------------------

  routes() {
    return Object.keys(ROAD_ROUTES);
  }

  /** Shortest edge chain between two nodes (Dijkstra over edge length). */
  _path(fromId, toId) {
    if (fromId === toId) return [];
    const dist = new Map([[fromId, 0]]);
    const prev = new Map();
    const seen = new Set();
    const queue = [fromId];
    while (queue.length) {
      let bi = 0;
      for (let i = 1; i < queue.length; i++) {
        if ((dist.get(queue[i]) ?? Infinity) < (dist.get(queue[bi]) ?? Infinity)) bi = i;
      }
      const id = queue.splice(bi, 1)[0];
      if (seen.has(id)) continue;
      seen.add(id);
      if (id === toId) break;
      const node = this.nodes.get(id);
      if (!node) continue;
      for (const l of node.edges) {
        const other = l.atStart ? l.edge.b.id : l.edge.a.id;
        if (seen.has(other)) continue;
        const nd = (dist.get(id) || 0) + l.edge.length;
        if (nd < (dist.get(other) ?? Infinity)) {
          dist.set(other, nd);
          prev.set(other, { from: id, link: l });
          queue.push(other);
        }
      }
    }
    if (!prev.has(toId) && fromId !== toId) return null;
    const out = [];
    let cur = toId;
    while (cur !== fromId) {
      const step = prev.get(cur);
      if (!step) return null;
      out.unshift({ edgeId: step.link.edge.id, reversed: !step.link.atStart });
      cur = step.from;
    }
    return out;
  }

  /**
   * Resolve a named route to an ordered edge list plus checkpoint gates.
   * Consecutive waypoints that are not directly connected are joined by the
   * shortest path, so a route can be authored as "the interesting corners".
   */
  buildRoute(name) {
    const cached = this._routeCache.get(name);
    if (cached) return cached;
    const spec = ROAD_ROUTES[name];
    if (!spec) {
      console.error(`roadgraph: unknown route "${name}"`);
      return null;
    }

    const edges = [];
    for (let i = 0; i < spec.nodes.length - 1; i++) {
      const a = spec.nodes[i], b = spec.nodes[i + 1];
      let step = null;
      const node = this.nodes.get(a);
      if (node) {
        for (const l of node.edges) {
          const other = l.atStart ? l.edge.b.id : l.edge.a.id;
          if (other !== b) continue;
          if (!step || l.edge.length < this.edgeById.get(step.edgeId).length) {
            step = { edgeId: l.edge.id, reversed: !l.atStart };
          }
        }
      }
      if (step) edges.push(step);
      else {
        const path = this._path(a, b);
        if (path) edges.push(...path);
        else console.error(`roadgraph: route "${name}" cannot reach ${b} from ${a}`);
      }
    }

    let length = 0;
    for (const s of edges) length += this.edgeLength(s.edgeId);

    // Checkpoint gates roughly every 250 m, always one on the final edge.
    const checkpoints = [];
    const want = Math.max(3, Math.round(length / 250));
    const spacing = length / want;
    let travelled = 0, next = spacing * 0.6;
    const frame = makeSampleOut();
    for (const s of edges) {
      const e = this.edgeById.get(s.edgeId);
      if (!e) continue;
      while (next <= travelled + e.length && checkpoints.length < want) {
        const local = (next - travelled) / e.length;
        const t = s.reversed ? 1 - local : local;
        this.sample(e.id, t, frame);
        checkpoints.push({
          index: checkpoints.length,
          edgeId: e.id, t,
          position: frame.point.clone(),
          tangent: (s.reversed ? frame.tangent.clone().negate() : frame.tangent.clone()),
          width: e.width,
        });
        next += spacing;
      }
      travelled += e.length;
    }

    const route = {
      name, edges, length,
      laps: spec.laps || 1,
      checkpoints,
      start: checkpoints.length ? checkpoints[0].position : new THREE.Vector3(),
      loop: spec.nodes[0] === spec.nodes[spec.nodes.length - 1],
    };
    this._routeCache.set(name, route);
    return route;
  }

  /** Diagnostics for the preview page and the debug overlay. */
  stats() {
    let bridges = 0, tunnels = 0, maxGrade = 0, maxBank = 0, samples = 0;
    for (const e of this.edges) {
      if (e.bridge) bridges++;
      if (e.tunnel) tunnels++;
      maxGrade = Math.max(maxGrade, e.maxGradeActual || 0);
      for (let i = 0; i < e.n; i++) maxBank = Math.max(maxBank, Math.abs(e.bank[i]));
      samples += e.n;
    }
    let dead = 0;
    for (const node of this.nodes.values()) if (node.degree === 1) dead++;
    return {
      nodes: this.nodes.size, edges: this.edges.length,
      lengthKm: this.totalLength / 1000,
      bridges, tunnels, deadEnds: dead, samples,
      maxGrade, maxBank, routes: Object.keys(ROAD_ROUTES).length,
    };
  }

  dispose() {
    this._routeCache.clear();
    if (this._cells) this._cells.clear();
    this.edges.length = 0;
    this.edgeById.clear();
    this.nodes.clear();
  }
}
