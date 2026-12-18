/**
 * The car you actually look at.
 *
 * Every car is generated in code — there are no model files in this project.
 * The body is LOFTED from a series of cross-sections along the length rather
 * than assembled from boxes: define the silhouette at the nose, over the front
 * axle, at the A-pillar, at the roof, over the rear haunch and at the tail, then
 * skin between them. That is what produces a shoulder crease, a tapering
 * greenhouse and haunches over the rear wheels — the things that make a shape
 * read as a car rather than as a wedge.
 *
 * Animation is driven entirely off the Vehicle telemetry surface: suspension
 * travel per corner, wheel spin and steer, body roll and pitch from the
 * measured g-forces, a landing squash, light states, boost flames and
 * progressive damage.
 */

import * as THREE from 'three';
import { createToonMaterial, attachOutline } from '../art/toon.js';
import { COL, HEX, CAR_PAINTS } from '../art/palette.js';
import { clamp, clamp01, lerp, damp, makeRng } from '../core/rng.js';
import { budget } from '../core/settings.js';

const _v = new THREE.Vector3();
const _v2 = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _up = new THREE.Vector3(0, 1, 0);
const _col = new THREE.Color();

// ---------------------------------------------------------------------------
// Body lofting
// ---------------------------------------------------------------------------

/**
 * A cross-section is six points describing the RIGHT half of the body, from the
 * floor centreline up and over to the roof centreline. Lofting six-point
 * sections keeps the topology trivial (every station connects 1:1) while still
 * giving enough control for a real automotive surface.
 *
 *   p0 floor centre .. p1 sill .. p2 widest/shoulder .. p3 beltline
 *   .. p4 roof edge .. p5 roof centre
 */
function section(z, floorY, sillW, sillY, shoulderW, shoulderY, beltW, beltY, roofW, roofY, roofCY) {
  return {
    z,
    pts: [
      [0, floorY],
      [sillW, sillY],
      [shoulderW, shoulderY],
      [beltW, beltY],
      [roofW, roofY],
      [0, roofCY],
    ],
  };
}

/**
 * Body profiles per class. Values are metres relative to the car's centre of
 * geometry; the loft is scaled to the tuning's real dimensions afterwards, so
 * these are authored on a nominal 4.5 x 1.9 x 1.3 m box.
 */
function profileFor(cls) {
  const P = [];
  const push = (...a) => P.push(section(...a));
  switch (cls) {
    case 'muscle':
      // Long flat bonnet, high shoulders, fastback roof, wide rear haunches.
      push(-2.25, 0.30, 0.62, 0.36, 0.80, 0.52, 0.74, 0.60, 0.30, 0.62, 0.63);
      push(-1.95, 0.24, 0.80, 0.30, 0.92, 0.54, 0.86, 0.66, 0.42, 0.68, 0.70);
      push(-1.35, 0.20, 0.90, 0.28, 0.95, 0.58, 0.90, 0.72, 0.50, 0.74, 0.76);
      push(-0.55, 0.20, 0.92, 0.28, 0.96, 0.60, 0.88, 0.80, 0.66, 1.16, 1.22);
      push(0.25, 0.20, 0.92, 0.28, 0.96, 0.60, 0.86, 0.82, 0.68, 1.22, 1.28);
      push(1.05, 0.20, 0.90, 0.28, 0.97, 0.58, 0.86, 0.78, 0.58, 1.06, 1.12);
      push(1.75, 0.22, 0.84, 0.30, 0.94, 0.54, 0.84, 0.68, 0.40, 0.78, 0.82);
      push(2.25, 0.30, 0.66, 0.38, 0.82, 0.52, 0.74, 0.62, 0.26, 0.66, 0.68);
      break;
    case 'super':
      // Extreme wedge: low nose, cab-forward, huge rear arches.
      push(-2.20, 0.22, 0.58, 0.26, 0.78, 0.34, 0.70, 0.40, 0.24, 0.42, 0.44);
      push(-1.80, 0.16, 0.80, 0.20, 0.94, 0.38, 0.86, 0.48, 0.40, 0.52, 0.54);
      push(-1.10, 0.14, 0.92, 0.18, 0.99, 0.44, 0.92, 0.62, 0.60, 0.86, 0.92);
      push(-0.30, 0.14, 0.94, 0.18, 1.00, 0.46, 0.88, 0.70, 0.62, 1.06, 1.10);
      push(0.50, 0.14, 0.96, 0.18, 1.02, 0.46, 0.86, 0.68, 0.56, 1.00, 1.04);
      push(1.25, 0.16, 0.96, 0.20, 1.04, 0.44, 0.88, 0.58, 0.44, 0.78, 0.80);
      push(1.90, 0.20, 0.86, 0.26, 0.98, 0.42, 0.84, 0.52, 0.34, 0.62, 0.64);
      push(2.20, 0.28, 0.62, 0.34, 0.80, 0.42, 0.72, 0.48, 0.24, 0.54, 0.56);
      break;
    case 'rally':
      // Tall hatch: short overhangs, upright greenhouse, boxy arches.
      push(-2.05, 0.28, 0.66, 0.34, 0.84, 0.54, 0.78, 0.68, 0.36, 0.76, 0.80);
      push(-1.70, 0.22, 0.84, 0.28, 0.96, 0.58, 0.90, 0.78, 0.56, 0.96, 1.02);
      push(-1.05, 0.20, 0.92, 0.26, 0.98, 0.60, 0.86, 0.86, 0.70, 1.28, 1.34);
      push(-0.20, 0.20, 0.92, 0.26, 0.98, 0.62, 0.84, 0.90, 0.72, 1.36, 1.42);
      push(0.60, 0.20, 0.92, 0.26, 0.99, 0.62, 0.84, 0.90, 0.72, 1.36, 1.42);
      push(1.35, 0.22, 0.90, 0.28, 0.98, 0.60, 0.86, 0.86, 0.68, 1.30, 1.36);
      push(1.85, 0.26, 0.82, 0.32, 0.92, 0.56, 0.82, 0.74, 0.48, 1.02, 1.06);
      push(2.05, 0.32, 0.62, 0.40, 0.80, 0.54, 0.72, 0.64, 0.30, 0.80, 0.82);
      break;
    case 'kei':
      // Tiny upright van: almost a cube on wheels, huge glasshouse.
      push(-1.65, 0.30, 0.62, 0.36, 0.80, 0.56, 0.78, 0.74, 0.52, 0.92, 0.96);
      push(-1.35, 0.24, 0.80, 0.30, 0.90, 0.60, 0.86, 0.90, 0.72, 1.34, 1.40);
      push(-0.75, 0.22, 0.86, 0.28, 0.92, 0.62, 0.88, 1.00, 0.78, 1.56, 1.62);
      push(0.00, 0.22, 0.88, 0.28, 0.92, 0.64, 0.88, 1.04, 0.80, 1.62, 1.68);
      push(0.75, 0.22, 0.88, 0.28, 0.92, 0.64, 0.88, 1.04, 0.80, 1.62, 1.68);
      push(1.35, 0.24, 0.86, 0.30, 0.90, 0.62, 0.86, 1.00, 0.78, 1.56, 1.60);
      push(1.65, 0.30, 0.68, 0.36, 0.82, 0.58, 0.78, 0.86, 0.58, 1.30, 1.34);
      push(1.80, 0.36, 0.50, 0.42, 0.70, 0.56, 0.66, 0.74, 0.36, 1.02, 1.04);
      break;
    case 'truck':
      // Pickup: tall cab forward, flat load bed behind.
      push(-2.35, 0.34, 0.68, 0.42, 0.88, 0.62, 0.84, 0.78, 0.44, 0.86, 0.90);
      push(-1.95, 0.28, 0.86, 0.36, 0.98, 0.66, 0.92, 0.86, 0.64, 1.02, 1.08);
      push(-1.25, 0.26, 0.94, 0.32, 1.00, 0.70, 0.94, 0.98, 0.80, 1.46, 1.54);
      push(-0.45, 0.26, 0.94, 0.32, 1.00, 0.72, 0.92, 1.02, 0.80, 1.56, 1.62);
      push(0.30, 0.26, 0.94, 0.32, 1.00, 0.72, 0.94, 0.92, 0.86, 0.96, 0.98);
      push(1.20, 0.26, 0.94, 0.32, 1.00, 0.72, 0.96, 0.90, 0.90, 0.94, 0.94),
      push(2.05, 0.28, 0.92, 0.34, 0.98, 0.70, 0.94, 0.88, 0.88, 0.92, 0.92);
      push(2.35, 0.34, 0.72, 0.42, 0.86, 0.66, 0.82, 0.80, 0.50, 0.84, 0.86);
      break;
    case 'street':
    default:
      // Balanced coupe: the reference shape.
      push(-2.20, 0.26, 0.60, 0.32, 0.80, 0.46, 0.72, 0.54, 0.28, 0.56, 0.58);
      push(-1.85, 0.20, 0.80, 0.26, 0.92, 0.50, 0.86, 0.62, 0.44, 0.66, 0.70);
      push(-1.20, 0.18, 0.90, 0.24, 0.96, 0.54, 0.90, 0.70, 0.58, 0.92, 0.98);
      push(-0.40, 0.18, 0.92, 0.24, 0.97, 0.56, 0.86, 0.78, 0.66, 1.18, 1.24);
      push(0.40, 0.18, 0.92, 0.24, 0.98, 0.56, 0.85, 0.78, 0.64, 1.18, 1.24);
      push(1.15, 0.18, 0.90, 0.24, 0.99, 0.54, 0.86, 0.72, 0.52, 0.98, 1.02);
      push(1.80, 0.22, 0.84, 0.28, 0.94, 0.50, 0.84, 0.62, 0.36, 0.72, 0.76);
      push(2.20, 0.28, 0.64, 0.36, 0.80, 0.48, 0.74, 0.56, 0.24, 0.60, 0.62);
      break;
  }
  return shapeGreenhouse(P);
}

/**
 * Force a readable car anatomy onto the hand-authored stations.
 *
 * Authored station-by-station, the profiles taper smoothly from sill to roof
 * centre, and the loft of that is a rounded loaf: there is no beltline for the
 * eye to catch, and no cabin sitting distinctly ON the body — which is exactly
 * how it read in play, at every class and every time of day.
 *
 * What makes a shape say "car" is one relationship: the glasshouse is NARROWER
 * than the bodywork under it, and it meets that bodywork at a hard horizontal
 * line. So rather than retune 528 hand numbers, derive how much of a cabin each
 * station has (from how far its roof centre stands above its beltline) and push
 * that station toward the anatomy — hard over the cabin, not at all over the
 * bonnet and boot, where the "roof" is really just the top of the wing.
 */
function shapeGreenhouse(P) {
  let yTop = 0;
  for (const s of P) yTop = Math.max(yTop, s.pts[5][1]);
  if (yTop <= 0) return P;
  for (const s of P) {
    const shoulder = s.pts[2], belt = s.pts[3], roofE = s.pts[4], roofC = s.pts[5];
    const rise = roofC[1] - belt[1];
    // 0 over the bonnet/boot, 1 in the middle of the cabin.
    const cabin = clamp01(rise / (yTop * 0.26));
    // Tuck the roof in. Over the cabin this is the difference between a
    // greenhouse and a dome.
    roofE[0] = Math.min(roofE[0], belt[0] * (0.88 - 0.34 * cabin));
    // Drop the beltline so the glass has height to read against, and pull the
    // shoulder out a touch so the flank gains a crease under it.
    belt[1] -= rise * 0.30 * cabin;
    shoulder[0] = Math.max(shoulder[0], belt[0] * (1.0 + 0.06 * cabin));
    // Keep the roof edge high so the pillar reads as near-vertical rather than
    // as a slow fillet from the belt.
    roofE[1] = Math.max(roofE[1], belt[1] + (roofC[1] - belt[1]) * 0.74);
  }
  return P;
}

/**
 * Skin a list of cross-sections into a closed body shell.
 * Sections are mirrored across x=0, so the ring for each station is
 * [right p0..p5, left p4..p1] — 10 unique vertices, wrapping.
 */
function loftBody(sections, scale) {
  const rings = [];
  for (const s of sections) {
    const ring = [];
    // Right side, floor -> roof centre.
    for (let i = 0; i < 6; i++) ring.push([s.pts[i][0], s.pts[i][1]]);
    // Left side, roof edge -> sill (skip the two centreline points).
    for (let i = 4; i >= 1; i--) ring.push([-s.pts[i][0], s.pts[i][1]]);
    rings.push({ z: s.z, ring });
  }

  const N = rings[0].ring.length;   // 10
  const pos = [];
  const nrm = [];
  const uv = [];
  const idx = [];

  const vert = (r, i) => {
    const p = rings[r].ring[i];
    return [p[0] * scale.x, p[1] * scale.y, rings[r].z * scale.z];
  };

  // Side surface.
  for (let r = 0; r < rings.length; r++) {
    for (let i = 0; i < N; i++) {
      const p = vert(r, i);
      pos.push(p[0], p[1], p[2]);
      nrm.push(0, 0, 0);
      uv.push(i / (N - 1), r / (rings.length - 1));
    }
  }
  for (let r = 0; r < rings.length - 1; r++) {
    for (let i = 0; i < N; i++) {
      const a = r * N + i;
      const b = r * N + ((i + 1) % N);
      const c = (r + 1) * N + ((i + 1) % N);
      const d = (r + 1) * N + i;
      idx.push(a, b, c, a, c, d);
    }
  }

  // Front and rear caps: fan to a point slightly beyond the end station, so the
  // nose and tail are rounded rather than open.
  const capFan = (r, dir) => {
    const centre = [0, 0, 0];
    for (let i = 0; i < N; i++) {
      const p = vert(r, i);
      centre[0] += p[0] / N; centre[1] += p[1] / N; centre[2] += p[2] / N;
    }
    centre[2] += dir * 0.06 * scale.z;
    const ci = pos.length / 3;
    pos.push(centre[0], centre[1], centre[2]);
    nrm.push(0, 0, 0);
    uv.push(0.5, dir < 0 ? 0 : 1);
    for (let i = 0; i < N; i++) {
      const a = r * N + i;
      const b = r * N + ((i + 1) % N);
      if (dir < 0) idx.push(ci, b, a);
      else idx.push(ci, a, b);
    }
  };
  capFan(0, -1);
  capFan(rings.length - 1, 1);

  const geo = new THREE.BufferGeometry();
  geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  geo.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  geo.setIndex(idx);
  geo.computeVertexNormals();
  geo.computeBoundingBox();
  geo.computeBoundingSphere();
  return geo;
}

/** The greenhouse: a smaller loft using only the upper part of the sections. */
function loftGlass(sections, scale) {
  const glassSections = [];
  for (const s of sections) {
    const belt = s.pts[3];
    const roof = s.pts[4];
    const roofC = s.pts[5];
    // Only stations where there is a meaningful roof above the beltline.
    if (roofC[1] - belt[1] < 0.16) continue;
    glassSections.push({
      z: s.z,
      pts: [
        [0, belt[1] + 0.012],
        [belt[0] * 0.97, belt[1] + 0.012],
        [(belt[0] + roof[0]) * 0.5 * 0.99, (belt[1] + roof[1]) * 0.5],
        [roof[0] * 0.98, roof[1] - 0.004],
        [roof[0] * 0.62, roofC[1] - 0.012],
        [0, roofC[1] - 0.012],
      ],
    });
  }
  if (glassSections.length < 2) return null;
  return loftBody(glassSections, scale);
}

// ---------------------------------------------------------------------------
// Wheels
// ---------------------------------------------------------------------------

function buildWheel(radius, width, spokes, rng) {
  const g = new THREE.Group();

  // Tyre: a cylinder with a slightly barrelled sidewall so it does not read as
  // a hockey puck.
  const tyreGeo = new THREE.CylinderGeometry(radius, radius, width, 22, 3, false);
  const tp = tyreGeo.attributes.position;
  for (let i = 0; i < tp.count; i++) {
    const y = tp.getY(i);
    const bulge = 1 + 0.035 * (1 - Math.abs(y / (width * 0.5)));
    tp.setX(i, tp.getX(i) * bulge);
    tp.setZ(i, tp.getZ(i) * bulge);
  }
  tyreGeo.computeVertexNormals();
  tyreGeo.rotateZ(Math.PI / 2);
  const tyre = new THREE.Mesh(tyreGeo, createToonMaterial({
    color: 0x24222e, shadeColor: COL.shadowTint, steps: 3,
    roughness: 0.95, rimStrength: 0.5, specular: 0.05,
  }));
  tyre.castShadow = true;
  g.add(tyre);

  // Rim face, inset so the tyre sidewall stands proud.
  const rimGeo = new THREE.CylinderGeometry(radius * 0.66, radius * 0.66, width * 0.62, 20);
  rimGeo.rotateZ(Math.PI / 2);
  const rimMat = createToonMaterial({
    color: 0xd8d4cc, shadeColor: 0x6a6880, steps: 3,
    roughness: 0.32, specular: 0.7, rimStrength: 0.9,
  });
  const rim = new THREE.Mesh(rimGeo, rimMat);
  rim.castShadow = true;
  g.add(rim);

  // Spokes.
  const spokeGeo = new THREE.BoxGeometry(width * 0.30, radius * 0.60, radius * 0.15);
  for (let i = 0; i < spokes; i++) {
    const s = new THREE.Mesh(spokeGeo, rimMat);
    const a = (i / spokes) * Math.PI * 2;
    s.position.set(0, Math.sin(a) * radius * 0.32, Math.cos(a) * radius * 0.32);
    s.rotation.x = -a;
    g.add(s);
  }

  // Hub cap.
  const hubGeo = new THREE.CylinderGeometry(radius * 0.20, radius * 0.20, width * 0.72, 12);
  hubGeo.rotateZ(Math.PI / 2);
  g.add(new THREE.Mesh(hubGeo, rimMat));

  // Brake disc + caliper, visible through the spokes.
  const discGeo = new THREE.CylinderGeometry(radius * 0.56, radius * 0.56, width * 0.14, 18);
  discGeo.rotateZ(Math.PI / 2);
  const disc = new THREE.Mesh(discGeo, createToonMaterial({
    color: 0x5d5a68, shadeColor: 0x33314a, steps: 2, roughness: 0.5, specular: 0.3,
  }));
  disc.position.x = -width * 0.20;
  g.add(disc);

  const caliper = new THREE.Mesh(
    new THREE.BoxGeometry(width * 0.18, radius * 0.40, radius * 0.20),
    createToonMaterial({ color: HEX.popRed, shadeColor: 0x6a1f3a, steps: 2, specular: 0.4 }));
  caliper.position.set(-width * 0.22, radius * 0.34, 0);
  g.add(caliper);

  return { group: g, tyre, rim };
}

// ---------------------------------------------------------------------------

export class VehicleVisual {
  constructor({ scene, vehicle, paintIndex = 0, quality } = {}) {
    this.scene = scene;
    this.vehicle = vehicle;
    this.quality = quality;
    this.paint = CAR_PAINTS[paintIndex % CAR_PAINTS.length];
    this.rng = makeRng('carvis' + (vehicle ? vehicle.id : paintIndex));
    this._disposables = [];

    const t = (vehicle && vehicle.tuning) || {};
    const dims = t.dims || { length: 4.5, width: 1.9, height: 1.3 };
    this.dims = dims;
    const cls = t.class || 'street';

    this.root = new THREE.Group();
    this.root.name = 'car:' + (t.name || 'unknown');
    // `body` carries the cosmetic lean/squash so the wheels, which are placed
    // from real suspension positions, stay untouched by it.
    this.body = new THREE.Group();
    this.root.add(this.body);

    // Everything below is authored NOSE-AT-MINUS-Z: `profileFor` lists the
    // bonnet sections first at negative z, and `_buildDetails` puts the grille
    // and splitter at -hl, the diffuser at +hl. But the vehicle's forward is
    // local +Z (vehicle.js sets `forward` from (0,0,1)), so the shell was
    // mounted a half-turn out and the car drove tail-first — headlights at
    // z -1.60, tail lights at +1.60, against a +Z forward.
    //
    // The half-turn lives on its OWN group, below the animated roll/pitch and
    // above the authored geometry. Putting it on `body` instead would rotate
    // the axes that `body.rotation.x/z` are expressed in and silently invert
    // the lean and the squat.
    this.chassis = new THREE.Group();
    this.chassis.rotation.y = Math.PI;
    this.body.add(this.chassis);
    if (scene) scene.add(this.root);
    if (vehicle) vehicle.visual = this;

    // --- shell -------------------------------------------------------------
    const sections = profileFor(cls);
    let zMin = Infinity, zMax = -Infinity, xMax = 0, yMax = 0;
    for (const s of sections) {
      zMin = Math.min(zMin, s.z); zMax = Math.max(zMax, s.z);
      for (const p of s.pts) { xMax = Math.max(xMax, p[0]); yMax = Math.max(yMax, p[1]); }
    }
    const scale = {
      x: (dims.width * 0.5) / xMax,
      y: dims.height / yMax,
      z: dims.length / (zMax - zMin),
    };
    this._scale = scale;

    const bodyGeo = loftBody(sections, scale);
    this.paintMat = createToonMaterial({
      color: this.paint.base,
      shadeColor: this.paint.shade,
      steps: 2,                // OVERDRIVE HORIZON: two hard bands, manga panel look
      roughness: 0.28,
      specular: 0.95,          // one hard quantised sweep, not a Phong blob
      rimStrength: 1.0,
      rimColor: COL.sunLight,
      bandSoft: 0.012,
      hatch: true,             // screentone hatching in the shadow band
    });
    this.shell = new THREE.Mesh(bodyGeo, this.paintMat);
    this.shell.castShadow = true;
    this.shell.receiveShadow = true;
    this.chassis.add(this.shell);
    this._disposables.push(bodyGeo);
    try {
      /* Bold near-black ink with a violet cast, thicker than the world's line so the
         car is the sharpest thing on screen (cel-animation 'hero' rule). */
      attachOutline(this.shell, { width: 0.030, color: 0x1a1226 });
    } catch { /* outline is cosmetic; never fail construction over it */ }

    // --- glass -------------------------------------------------------------
    const glassGeo = loftGlass(sections, scale);
    if (glassGeo) {
      this.glassMat = createToonMaterial({
        color: 0x2f3a52, shadeColor: 0x1d2438, steps: 2,
        roughness: 0.08, specular: 1.0, rimStrength: 1.2, rimColor: 0xdff0ff,
        transparent: true, opacity: 0.82, shadeDark: 0.6,
      });
      this.glass = new THREE.Mesh(glassGeo, this.glassMat);
      this.glass.castShadow = false;
      this.chassis.add(this.glass);
      this._disposables.push(glassGeo);
    }

    // --- sit the shell down onto its wheels ---------------------------------
    // The loft is authored on a nominal box whose floor is at local y ~ +0.19,
    // but the wheels hang at y ~ -0.19 with a 0.285 m radius, so their TOPS
    // (+0.10) finished below the body's FLOOR: a loaf balanced on a trolley,
    // which is exactly why the wheels read as detached parts rather than as
    // part of the car.
    //
    // The car rests with its tyres on the ground and the origin at the centre
    // of mass, so ground is at y = -cgHeight and the hubs are one radius above
    // that. Dropping the shell until its floor is just under hub height makes
    // the wheels overlap the flank, which is what ties them to the body.
    const wr0 = t.wheelRadius || 0.34;
    const hubY = -t.cgHeight + wr0;
    bodyGeo.computeBoundingBox();
    this._chassisDropY = (hubY - wr0 * 0.07) - bodyGeo.boundingBox.min.y;
    this.chassis.position.y = this._chassisDropY;

    this._buildArches(t, dims);
    this._buildDetails(cls, dims);
    this._buildWheels(t, dims);
    this._buildShadow(dims);

    // --- animation state ---------------------------------------------------
    this.roll = 0;
    this.pitch = 0;
    this.squash = 1;
    this.squashVel = 0;
    this._wasAirborne = false;
    this._boostGlow = 0;
    this._brake = 0;
  }

  _buildDetails(cls, dims) {
    const hw = dims.width * 0.5;
    const hl = dims.length * 0.5;
    const dark = createToonMaterial({
      color: 0x2c2838, shadeColor: 0x1b1828, steps: 2, roughness: 0.8,
    });
    const chrome = createToonMaterial({
      color: 0xcfd4dc, shadeColor: 0x6d7288, steps: 3, roughness: 0.2, specular: 0.9,
    });

    // Grille — an inset dark panel with slats, so the nose has depth.
    const grille = new THREE.Mesh(
      new THREE.BoxGeometry(hw * 1.05, dims.height * 0.16, 0.06), dark);
    grille.position.set(0, dims.height * 0.30, -hl * 0.985);
    this.chassis.add(grille);
    for (let i = 0; i < 4; i++) {
      const slat = new THREE.Mesh(
        new THREE.BoxGeometry(hw * 1.0, 0.018, 0.10), chrome);
      slat.position.set(0, dims.height * (0.245 + i * 0.037), -hl * 0.995);
      this.chassis.add(slat);
    }

    // Headlights: recessed housing + an emissive lens set back inside it.
    this.headlightMat = createToonMaterial({
      color: 0xfff4d8, emissive: 0xffe6b0, emissiveIntensity: 0.35,
      steps: 2, specular: 1.0, roughness: 0.1,
    });
    this.headlights = [];
    for (const sx of [-1, 1]) {
      const housing = new THREE.Mesh(
        new THREE.BoxGeometry(hw * 0.42, dims.height * 0.11, 0.10), dark);
      housing.position.set(sx * hw * 0.55, dims.height * 0.46, -hl * 0.94);
      this.chassis.add(housing);
      const lens = new THREE.Mesh(
        new THREE.BoxGeometry(hw * 0.34, dims.height * 0.075, 0.05), this.headlightMat);
      lens.position.set(sx * hw * 0.55, dims.height * 0.46, -hl * 0.965);
      this.chassis.add(lens);
      this.headlights.push(lens);
    }

    // Tail lights.
    this.tailMat = createToonMaterial({
      color: 0xc03040, emissive: 0xff3a4a, emissiveIntensity: 0.3,
      steps: 2, specular: 0.8, roughness: 0.2,
    });
    this.tailLights = [];
    for (const sx of [-1, 1]) {
      const lamp = new THREE.Mesh(
        new THREE.BoxGeometry(hw * 0.40, dims.height * 0.09, 0.06), this.tailMat);
      lamp.position.set(sx * hw * 0.58, dims.height * 0.48, hl * 0.965);
      this.chassis.add(lamp);
      this.tailLights.push(lamp);
    }

    // Mirrors on stalks.
    for (const sx of [-1, 1]) {
      const stalk = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.03, 0.03), dark);
      stalk.position.set(sx * (hw + 0.05), dims.height * 0.66, -hl * 0.18);
      this.chassis.add(stalk);
      const cap = new THREE.Mesh(new THREE.BoxGeometry(0.10, 0.07, 0.13), this.paintMat);
      cap.position.set(sx * (hw + 0.11), dims.height * 0.67, -hl * 0.18);
      this.chassis.add(cap);
    }

    // Front splitter and rear diffuser — they plant the car visually.
    const splitter = new THREE.Mesh(
      new THREE.BoxGeometry(dims.width * 0.94, 0.04, 0.26), dark);
    splitter.position.set(0, dims.height * 0.14, -hl * 0.93);
    this.chassis.add(splitter);
    const diffuser = new THREE.Mesh(
      new THREE.BoxGeometry(dims.width * 0.88, 0.05, 0.30), dark);
    diffuser.position.set(0, dims.height * 0.15, hl * 0.9);
    this.chassis.add(diffuser);

    // Exhaust tips — the anchor for the boost flames.
    this.exhausts = [];
    const tipGeo = new THREE.CylinderGeometry(0.055, 0.062, 0.14, 10);
    tipGeo.rotateX(Math.PI / 2);
    for (const sx of [-1, 1]) {
      const tip = new THREE.Mesh(tipGeo, chrome);
      tip.position.set(sx * hw * 0.5, dims.height * 0.17, hl * 0.98);
      this.chassis.add(tip);
      this.exhausts.push(tip);
    }

    // Class-specific signature: spoiler, light bar or load bed.
    if (cls === 'super' || cls === 'muscle') {
      const wing = new THREE.Mesh(
        new THREE.BoxGeometry(dims.width * 0.92, 0.045, 0.28), this.paintMat);
      wing.position.set(0, dims.height * (cls === 'super' ? 0.92 : 0.80), hl * 0.82);
      wing.rotation.x = -0.12;
      this.chassis.add(wing);
      for (const sx of [-1, 1]) {
        const stay = new THREE.Mesh(new THREE.BoxGeometry(0.05, 0.16, 0.10), dark);
        stay.position.set(sx * dims.width * 0.34, dims.height * (cls === 'super' ? 0.84 : 0.72), hl * 0.82);
        this.chassis.add(stay);
      }
    }
    if (cls === 'rally' || cls === 'truck') {
      const bar = new THREE.Mesh(
        new THREE.BoxGeometry(dims.width * 0.60, 0.07, 0.09), dark);
      bar.position.set(0, dims.height * 1.02, -hl * 0.35);
      this.chassis.add(bar);
      for (let i = -1; i <= 1; i++) {
        const pod = new THREE.Mesh(
          new THREE.CylinderGeometry(0.065, 0.065, 0.06, 10), this.headlightMat);
        pod.rotation.x = Math.PI / 2;
        pod.position.set(i * dims.width * 0.19, dims.height * 1.02, -hl * 0.40);
        this.chassis.add(pod);
      }
    }

    // Driver: a simple seated silhouette so the glasshouse is not an empty box.
    const skin = createToonMaterial({ color: 0xe8b48c, shadeColor: 0x9a5f52, steps: 2 });
    const suit = createToonMaterial({ color: this.paint.accent, shadeColor: 0x2f2a44, steps: 2 });
    this.driver = new THREE.Group();
    const torso = new THREE.Mesh(new THREE.CapsuleGeometry(0.15, 0.22, 4, 8), suit);
    torso.position.set(0, dims.height * 0.60, 0.10);
    torso.rotation.x = 0.28;
    this.driver.add(torso);
    this.driverHead = new THREE.Mesh(new THREE.SphereGeometry(0.115, 12, 10), skin);
    this.driverHead.position.set(0, dims.height * 0.86, 0.04);
    this.driver.add(this.driverHead);
    this.driver.position.x = -dims.width * 0.20;
    this.chassis.add(this.driver);

    this.steeringWheel = new THREE.Mesh(
      new THREE.TorusGeometry(0.13, 0.022, 8, 18), dark);
    this.steeringWheel.position.set(-dims.width * 0.20, dims.height * 0.62, -0.24);
    this.steeringWheel.rotation.x = 1.15;
    this.chassis.add(this.steeringWheel);

    // Boost flames, hidden until the player earns them.
    this.flames = [];
    const flameMat = new THREE.MeshBasicMaterial({
      color: new THREE.Color(HEX.boostMid).convertSRGBToLinear(),
      transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending,
      depthWrite: false,
    });
    this.flameMat = flameMat;
    for (const tip of this.exhausts) {
      const flame = new THREE.Mesh(new THREE.ConeGeometry(0.09, 0.55, 10), flameMat);
      flame.rotation.x = -Math.PI / 2;
      flame.position.copy(tip.position);
      flame.position.z += 0.32;
      flame.visible = false;
      this.chassis.add(flame);
      this.flames.push(flame);
    }
  }

  /**
   * Wheel arches.
   *
   * The lofted shell is a smooth tube with no opening cut for the wheels, so
   * every tyre used to hang beside a featureless flank with nothing tying the
   * two together — which is exactly why the rear wheels read as detached. A
   * flared lip that follows the wheel opening is what makes the eye group them:
   * it overlaps the top of the tyre, so body and wheel share a silhouette.
   *
   * Built here rather than in the section profiles because the wheels sit where
   * the PHYSICS puts them (track, cgToFront/cgToRear), which the hand-authored
   * cross-sections know nothing about — the arch has to be derived from the
   * same numbers or it will not line up on every car.
   */
  _buildArches(t, dims) {
    const wr = t.wheelRadius || 0.34;
    const halfTrack = t.track * 0.5;
    // Proud of the tyre all round, and a touch wider, so it reads as bodywork
    // wrapping the wheel rather than a hoop floating around it.
    const archR = wr * 1.30;
    const tube = wr * 0.30;
    // Upper half only: a full ring would hoop under the tyre and look like a
    // spare. Default TorusGeometry lies in XY with its hole down +Z, so the
    // half-turn about Y stands it up in the ZY plane, opening downward.
    const geo = new THREE.TorusGeometry(archR, tube, 5, 14, Math.PI)
      .rotateY(Math.PI * 0.5);
    this._disposables.push(geo);
    this.arches = [];
    for (let i = 0; i < 4; i++) {
      const front = i < 2;
      const left = (i & 1) === 0;
      const arch = new THREE.Mesh(geo, this.paintMat);
      // Vehicle space -> chassis space is the same half-turn the group carries,
      // so both x and z flip. Getting this wrong puts the front arches on the
      // back wheels, which is invisible on a symmetric car and obvious on a
      // truck.
      const vx = left ? -halfTrack : halfTrack;
      const vz = front ? t.cgToFront : -t.cgToRear;
      // Hub height in VEHICLE space, converted into the dropped chassis's own
      // space — the arch has to ring the wheel, not the body's midriff.
      const hubY = -t.cgHeight + wr;
      arch.position.set(-vx, hubY - (this._chassisDropY || 0), -vz);
      // Flatten across the car so the lip hugs the flank instead of ballooning,
      // and sit it just outboard of the tyre's outer face.
      arch.scale.set(0.55, 1.0, 1.0);
      arch.position.x += (left ? -1 : 1) * wr * 0.10;
      arch.castShadow = true;
      this.chassis.add(arch);
      this.arches.push(arch);
    }
  }

  _buildWheels(t, dims) {
    const radius = t.wheelRadius || 0.34;
    const width = radius * 0.72;
    const spokes = t.class === 'truck' ? 6 : t.class === 'kei' ? 5 : 7;
    this.wheelViews = [];
    for (let i = 0; i < 4; i++) {
      const w = buildWheel(radius, width, spokes, this.rng);
      // Steering is applied to a parent pivot so the spin axis stays local.
      const pivot = new THREE.Group();
      pivot.add(w.group);
      this.root.add(pivot);
      this.wheelViews.push({ pivot, spin: w.group, radius });
    }
  }

  _buildShadow(dims) {
    // A soft painted blob that keeps the car planted. Drawn once into a canvas
    // rather than using a shadow map, so it survives even at the lowest tier.
    const size = 128;
    const cvs = document.createElement('canvas');
    cvs.width = cvs.height = size;
    const g = cvs.getContext('2d');
    const grad = g.createRadialGradient(size / 2, size / 2, 4, size / 2, size / 2, size / 2);
    grad.addColorStop(0, 'rgba(58,52,96,0.62)');
    grad.addColorStop(0.55, 'rgba(58,52,96,0.34)');
    grad.addColorStop(1, 'rgba(58,52,96,0)');
    g.fillStyle = grad;
    g.beginPath();
    g.ellipse(size / 2, size / 2, size * 0.46, size * 0.34, 0, 0, Math.PI * 2);
    g.fill();
    const tex = new THREE.CanvasTexture(cvs);
    tex.colorSpace = THREE.SRGBColorSpace;
    this._disposables.push(tex);

    const geo = new THREE.PlaneGeometry(dims.length * 1.25, dims.width * 1.9);
    geo.rotateX(-Math.PI / 2);
    this.shadowBlob = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
      map: tex, transparent: true, depthWrite: false, opacity: 0.9,
      blending: THREE.NormalBlending,
    }));
    this.shadowBlob.renderOrder = -1;
    this._disposables.push(geo);
    if (this.scene) this.scene.add(this.shadowBlob);
  }

  update(dt, state) {
    const v = this.vehicle;
    if (!v) return;
    const d = Math.max(dt, 1e-4);

    this.root.position.copy(v.position);
    this.root.quaternion.copy(v.quaternion);
    this.root.updateMatrixWorld(true);

    // --- cosmetic body attitude -------------------------------------------
    // Lean is driven by measured g, not by steering input, so it stays honest
    // when the car is sliding or airborne.
    const targetRoll = clamp(-(v.lateralG || 0) * 0.030, -0.13, 0.13);
    const targetPitch = clamp((v.longitudinalG || 0) * 0.022, -0.09, 0.09);
    this.roll = damp(this.roll, targetRoll, 7, d);
    this.pitch = damp(this.pitch, targetPitch, 7, d);

    // Landing squash: a spring released on touchdown, scaled by impact speed.
    const airborne = !!v.airborne || (v.groundedWheels === 0);
    if (this._wasAirborne && !airborne) {
      const impact = clamp01(((v.lastImpactSpeed || Math.abs(v.velocity.y)) - 3) / 18);
      this.squashVel -= 3.2 * (0.25 + impact);
    }
    this._wasAirborne = airborne;
    // Critically-ish damped spring back to 1.
    this.squashVel += (1 - this.squash) * 190 * d;
    this.squashVel *= Math.exp(-13 * d);
    this.squash = clamp(this.squash + this.squashVel * d, 0.74, 1.14);

    this.body.rotation.z = this.roll;
    this.body.rotation.x = this.pitch;
    this.body.scale.set(
      lerp(1, 1 / this.squash, 0.35), this.squash, lerp(1, 1 / this.squash, 0.25));

    // --- wheels ------------------------------------------------------------
    for (let i = 0; i < this.wheelViews.length; i++) {
      const view = this.wheelViews[i];
      const w = v.wheels && v.wheels[i];
      if (!w) continue;
      // Convert the physics wheel centre into the car's local frame, so we do
      // not have to mirror the suspension maths and can never disagree with it.
      _v.copy(w.worldPos);
      this.root.worldToLocal(_v);
      view.pivot.position.copy(_v);
      view.pivot.rotation.y = w.steer || 0;
      view.spin.rotation.x = w.spinAngle || 0;
    }

    // --- driver ------------------------------------------------------------
    if (this.driver) {
      const lean = clamp(-(v.lateralG || 0) * 0.05, -0.22, 0.22);
      this.driver.rotation.z = damp(this.driver.rotation.z, lean, 8, d);
      if (this.driverHead) this.driverHead.rotation.y = lean * 1.4;
    }
    if (this.steeringWheel) {
      this.steeringWheel.rotation.z = -(v.steerNorm || 0) * 2.2;
    }

    // --- lights ------------------------------------------------------------
    this._brake = damp(this._brake, (v.brakeInput || 0) > 0.05 ? 1 : 0, 18, d);
    if (this.tailMat) {
      this.tailMat.emissiveIntensity = 0.25 + this._brake * 1.5;
    }
    const dusk = state && state.timeOfDay && state.timeOfDay.sunIntensity < 2.6;
    if (this.headlightMat) {
      this.headlightMat.emissiveIntensity = dusk ? 1.4 : 0.3;
    }

    // --- boost flames ------------------------------------------------------
    const boosting = !!v.boosting;
    this._boostGlow = damp(this._boostGlow, boosting ? 1 : 0, boosting ? 22 : 9, d);
    const flicker = 0.72 + 0.28 * Math.sin((state ? state.elapsed : 0) * 47);
    for (const f of this.flames) {
      const s = this._boostGlow * flicker;
      f.visible = s > 0.04;
      if (f.visible) f.scale.set(0.7 + s * 0.6, 0.7 + s * 0.6, 0.5 + s * 1.5);
    }
    if (this.flameMat) this.flameMat.opacity = 0.35 + this._boostGlow * 0.6;

    // --- damage ------------------------------------------------------------
    if (this.paintMat && v.damage !== undefined) {
      // Dirty and desaturate the paint as the car takes a beating. Real dent
      // displacement is a later refinement; this reads at a glance and costs
      // nothing.
      const dmg = clamp01(v.damage);
      _col.set(this.paint.base).convertSRGBToLinear();
      _col.lerp(new THREE.Color(0x4a4458).convertSRGBToLinear(), dmg * 0.45);
      this.paintMat.color.copy(_col);
    }

    // --- contact shadow ----------------------------------------------------
    if (this.shadowBlob) {
      const world = v.world;
      let gy = v.position.y - 0.6;
      if (world && world.sampleGround) {
        const hit = this._shadowHit || (this._shadowHit = {
          hit: false, point: new THREE.Vector3(), normal: new THREE.Vector3(0, 1, 0),
          distance: 0, surface: 0, object: null,
        });
        world.sampleGround(v.position.x, v.position.z, hit, v.position.y + 4);
        gy = hit.point.y;
        // Align to the ground so the shadow does not float off a banked road.
        _q.setFromUnitVectors(_up, hit.normal);
        this.shadowBlob.quaternion.copy(_q);
      }
      const height = clamp01((v.position.y - gy - 0.35) / 6);
      this.shadowBlob.position.set(v.position.x, gy + 0.045, v.position.z);
      this.shadowBlob.rotateY(Math.atan2(v.forward.x, v.forward.z));
      const spread = 1 + height * 1.5;
      this.shadowBlob.scale.set(spread, 1, spread);
      this.shadowBlob.material.opacity = 0.9 * (1 - height * 0.75);
      this.shadowBlob.visible = height < 0.98;
    }
  }

  get object3D() { return this.root; }

  dispose() {
    if (this.scene) {
      this.scene.remove(this.root);
      if (this.shadowBlob) this.scene.remove(this.shadowBlob);
    }
    this.root.traverse((o) => {
      if (o.geometry) o.geometry.dispose();
    });
    for (const r of this._disposables) {
      if (r && r.dispose) r.dispose();
    }
    this._disposables.length = 0;
    if (this.vehicle && this.vehicle.visual === this) this.vehicle.visual = null;
  }
}

export default VehicleVisual;
