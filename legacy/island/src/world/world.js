/**
 * The World: owns the island and every system that lives on it, and is the
 * single collision/ground-query interface the vehicles talk to.
 *
 * Systems are loaded DEFENSIVELY, one dynamic import at a time. During the
 * build many of them land at different moments, and a half-built island that
 * still boots and can be screenshotted is worth far more than an all-or-nothing
 * import list. Anything that fails to load is recorded in `world.missing` and
 * the game carries on without it.
 */

import * as THREE from 'three';
import { makeRng, clamp01, damp } from '../core/rng.js';
import { SURFACE, SURFACE_PROPS } from '../art/palette.js';
import { budget, Settings } from '../core/settings.js';
import { bus, EV } from '../core/events.js';

/** Reusable hit record. Systems fill these; callers must not retain them. */
export function makeHit() {
  return {
    hit: false,
    point: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 1, 0),
    distance: Infinity,
    surface: SURFACE.GRASS,
    object: null,
  };
}

const _hitA = makeHit();
const _hitB = makeHit();
const _hitC = makeHit();
const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _down = new THREE.Vector3(0, -1, 0);
const _contactScratch = [];

function copyHit(dst, src) {
  dst.hit = src.hit;
  dst.point.copy(src.point);
  dst.normal.copy(src.normal);
  dst.distance = src.distance;
  dst.surface = src.surface;
  dst.object = src.object;
  return dst;
}

/** Try to import a module; return null (and log once) if it is not there yet. */
async function tryImport(path, missing, label) {
  try {
    return await import(path);
  } catch (err) {
    missing.push(label);
    console.warn(`[world] optional system "${label}" unavailable:`, err.message);
    return null;
  }
}

export class World {
  constructor({ scene, renderer, camera, seed = 'sunset-runners', quality } = {}) {
    this.scene = scene;
    this.renderer = renderer;
    this.camera = camera;
    this.seed = seed;
    this.rng = makeRng(seed);
    this.quality = quality || Settings.qualityTier();

    /** Names of systems that failed to load. Surfaced in the debug overlay. */
    this.missing = [];

    // Filled in by build().
    this.heightfield = null;
    this.network = null;
    this.tri = null;
    this.colliders = null;
    this.terrain = null;
    this.roads = null;
    this.town = null;
    this.props = null;
    this.foliage = null;
    this.water = null;
    this.sky = null;

    this.root = new THREE.Group();
    this.root.name = 'world';
    if (scene) scene.add(this.root);

    this._systems = [];
    this._built = false;
  }

  /**
   * Build the island. `onProgress(fraction, label)` drives the boot screen.
   * Ordered so that each system can depend on the ones before it.
   */
  async build(onProgress = () => {}) {
    const missing = this.missing;
    const step = (f, label) => onProgress(clamp01(f), label);

    // --- collision primitives ------------------------------------------------
    step(0.02, 'shaping the collision grid');
    const tm = await tryImport('../core/trimesh.js', missing, 'trimesh');
    if (tm) {
      this.tri = new tm.TriGrid(8);
      this.colliders = new tm.ColliderSet();
    }

    // --- the island shape ----------------------------------------------------
    step(0.06, 'raising the island');
    const hfMod = await tryImport('./heightfield.js', missing, 'heightfield');
    if (hfMod) {
      this.heightfield = new hfMod.Heightfield({
        seed: this.seed, size: 1800, resolution: 513,
      });
    }

    // --- roads (must carve the heightfield before terrain meshes) ------------
    step(0.14, 'laying the roads');
    const rgMod = await tryImport('./roadgraph.js', missing, 'roadgraph');
    if (rgMod && this.heightfield) {
      this.network = new rgMod.RoadNetwork(rgMod.ROAD_GRAPH, this.heightfield);
    }
    const roadMod = await tryImport('./roads.js', missing, 'roads');
    if (roadMod && this.network) {
      this.roads = this._add(new roadMod.RoadSystem({
        network: this.network,
        heightfield: this.heightfield,
        scene: this.root,
        collision: { tri: this.tri, colliders: this.colliders },
        quality: this.quality,
      }));
    }

    step(0.34, 'settling the ground');
    if (this.heightfield && this.heightfield.finalize) this.heightfield.finalize();

    // --- terrain mesh --------------------------------------------------------
    step(0.42, 'painting the hills');
    const terrMod = await tryImport('./terrain.js', missing, 'terrain');
    if (terrMod && this.heightfield) {
      this.terrain = this._add(new terrMod.TerrainSystem({
        heightfield: this.heightfield,
        scene: this.root,
        quality: this.quality,
        camera: this.camera,
        collision: { tri: this.tri, colliders: this.colliders },
        // So cliff-collision generation can keep clear of carriageways.
        network: this.network,
      }));
    }

    // --- town ----------------------------------------------------------------
    step(0.54, 'raising the town');
    const townMod = await tryImport('./town.js', missing, 'town');
    if (townMod) {
      this.town = this._add(new townMod.TownSystem({
        scene: this.root,
        collision: { tri: this.tri, colliders: this.colliders },
        heightfield: this.heightfield,
        network: this.network,
        rng: this.rng.fork('town'),
        quality: this.quality,
      }));
    }

    // --- destructibles -------------------------------------------------------
    step(0.64, 'scattering things to smash');
    const propMod = await tryImport('./props.js', missing, 'props');
    if (propMod) {
      this.props = this._add(new propMod.PropSystem({
        scene: this.root,
        collision: { tri: this.tri, colliders: this.colliders },
        rng: this.rng.fork('props'),
        heightfield: this.heightfield,
        network: this.network,
        quality: this.quality,
      }));
      if (this.props.place) this.props.place();
    }

    // --- foliage -------------------------------------------------------------
    step(0.76, 'growing the forest');
    const folMod = await tryImport('../art/foliage.js', missing, 'foliage');
    if (folMod) {
      this.foliage = this._add(new folMod.FoliageSystem({
        scene: this.root,
        heightfield: this.heightfield,
        network: this.network,
        rng: this.rng.fork('foliage'),
        quality: this.quality,
        collision: { tri: this.tri, colliders: this.colliders },
        camera: this.camera,
      }));
    }

    // --- water ---------------------------------------------------------------
    step(0.86, 'filling the sea');
    const waterMod = await tryImport('../art/water.js', missing, 'water');
    if (waterMod) {
      this.water = this._add(new waterMod.WaterSystem({
        scene: this.root,
        renderer: this.renderer,
        heightfield: this.heightfield,
        quality: this.quality,
        camera: this.camera,
        // So paddies and the river never flood a carriageway.
        network: this.network,
      }));
    }

    step(0.94, 'finishing the collision grid');
    if (this.tri && this.tri.build) this.tri.build();

    this._built = true;
    step(1.0, 'ready');
    if (this.missing.length) {
      console.warn('[world] built without:', this.missing.join(', '));
    }
    return this;
  }

  _add(system) {
    if (system) this._systems.push(system);
    return system;
  }

  update(dt, state) {
    for (let i = 0; i < this._systems.length; i++) {
      const s = this._systems[i];
      if (s && s.update) {
        try {
          s.update(dt, state);
        } catch (err) {
          console.error('[world] system update threw, disabling it:', err);
          this._systems[i] = null;
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // Collision / ground queries. These are the hot path: four wheel rays plus a
  // body sweep per car per frame. Allocation-free — the caller supplies `out`.
  // -------------------------------------------------------------------------

  /**
   * Nearest surface along a ray, across the heightfield, the triangle soup and
   * the analytic colliders. Returns true and fills `out` on a hit.
   */
  raycast(origin, dir, maxDist, out) {
    out.hit = false;
    out.distance = Infinity;
    let found = false;

    if (this.heightfield && this.heightfield.raycast) {
      _hitA.hit = false;
      if (this.heightfield.raycast(origin, dir, maxDist, _hitA) && _hitA.hit) {
        copyHit(out, _hitA);
        found = true;
      }
    }
    if (this.tri && this.tri.raycast) {
      _hitB.hit = false;
      if (this.tri.raycast(origin, dir, maxDist, _hitB) && _hitB.hit &&
          _hitB.distance < out.distance) {
        copyHit(out, _hitB);
        found = true;
      }
    }
    if (this.colliders && this.colliders.raycast) {
      _hitC.hit = false;
      if (this.colliders.raycast(origin, dir, maxDist, _hitC) && _hitC.hit &&
          _hitC.distance < out.distance) {
        copyHit(out, _hitC);
        found = true;
      }
    }
    out.hit = found;
    return found;
  }

  /**
   * Straight-down convenience ray, started slightly above `y` so a wheel that
   * has sunk a little still finds the surface it is standing on.
   */
  raycastDown(x, y, z, maxDist, out, lift = 0.6) {
    _v0.set(x, y + lift, z);
    const ok = this.raycast(_v0, _down, maxDist + lift, out);
    if (ok) out.distance -= lift;
    return ok;
  }

  /**
   * Ground under a point: the drivable surface, whichever layer it belongs to.
   * Falls back to the analytic heightfield so this NEVER returns nothing —
   * a car can always find a floor, which is what keeps it from falling forever.
   */
  sampleGround(x, z, out, fromY = 400) {
    if (this.raycastDown(x, fromY, z, 900, out)) return out;
    out.hit = true;
    out.point.set(x, this.heightfield ? this.heightfield.height(x, z) : 0, z);
    if (this.heightfield && this.heightfield.normal) {
      this.heightfield.normal(x, z, out.normal);
    } else {
      out.normal.set(0, 1, 0);
    }
    out.distance = fromY - out.point.y;
    out.surface = this.heightfield && this.heightfield.surfaceAt
      ? this.heightfield.surfaceAt(x, z) : SURFACE.GRASS;
    out.object = null;
    return out;
  }

  /** Contacts for a sphere, across triangle soup and analytic colliders. */
  sphereContacts(center, radius, out) {
    let n = 0;
    if (this.tri && this.tri.sphereContacts) {
      n += this.tri.sphereContacts(center, radius, out);
    }
    if (this.colliders && this.colliders.sphereContacts) {
      _contactScratch.length = 0;
      const m = this.colliders.sphereContacts(center, radius, _contactScratch);
      for (let i = 0; i < m; i++) out[n++] = _contactScratch[i];
    }
    return n;
  }

  /** Physical response for a surface id. Never returns undefined. */
  surfaceProps(surface) {
    return SURFACE_PROPS[surface] || SURFACE_PROPS[SURFACE.ASPHALT];
  }

  /** Height of the water surface at a point (sea or river), or -Infinity. */
  waterHeightAt(x, z) {
    if (this.water && this.water.heightAt) return this.water.heightAt(x, z);
    return 0;
  }

  /**
   * A safe place to put a car: the nearest road centreline, facing along the
   * road. This is the last line of defence against getting stuck, so it must
   * always return something sane even with no road network loaded.
   */
  respawnPointNear(x, z, out = { position: new THREE.Vector3(), heading: 0 }) {
    if (this.network && this.network.nearest) {
      const near = this.network.nearest(x, z, this._nearScratch || (this._nearScratch = {}));
      if (near && near.point) {
        out.position.copy(near.point);
        out.position.y += 1.2;
        if (near.tangent) out.heading = Math.atan2(near.tangent.x, near.tangent.z);
        return out;
      }
    }
    const y = this.heightfield ? this.heightfield.height(x, z) : 0;
    out.position.set(x, Math.max(y, 0.5) + 1.2, z);
    out.heading = 0;
    return out;
  }

  /** Damage everything destructible in a radius. Returns how many broke. */
  damageAt(point, radius, impulse, source) {
    let n = 0;
    if (this.props && this.props.damageAt) {
      n += this.props.damageAt(point, radius, impulse, source) || 0;
    }
    if (this.foliage && this.foliage.disturb) {
      this.foliage.disturb(point, radius * 1.6, clamp01(impulse / 4000));
    }
    return n;
  }

  reset() {
    if (this.props && this.props.reset) this.props.reset();
    bus.emit('world:reset', {});
  }

  dispose() {
    for (const s of this._systems) {
      if (s && s.dispose) {
        try { s.dispose(); } catch (err) { console.error('[world] dispose threw', err); }
      }
    }
    this._systems.length = 0;
    if (this.scene && this.root.parent) this.scene.remove(this.root);
  }
}
