/* OVERDRIVE HORIZON — civilian traffic.
 *
 * Real vehicles, real collisions: a civilian is an ordinary Vehicle driven by a
 * slow, timid AIDriver in free-roam. They are NOT in the race director's
 * driver list, so events never rubber-band them, and they are appended after
 * the opponents so they can never be mistaken for entrants. Hitting one at
 * speed wrecks you the same way hitting a rival does.
 */
import { ROAD_GRAPH } from '../world/roadgraph.js';
import { makeRng } from '../core/rng.js';

const CIVILIAN_CARS = ['kappa', 'daruma', 'komorebi', 'hauler', 'zephyr'];
const CIVILIAN_PAINTS = [0, 4, 7, 9, 2, 5, 8, 10];

export function spawnCivilians({ game, vehMod, visMod, aiMod, carIds, tuningFor, count }) {
  const out = [];
  if (!aiMod || !aiMod.AIDriver || count <= 0) return out;
  const net = game.world.network;
  const rng = makeRng('civilians');
  const ids = CIVILIAN_CARS.filter((id) => carIds.includes(id));
  if (!ids.length) ids.push(carIds[carIds.length - 1]);
  const edges = ROAD_GRAPH.edges.filter((e) => e.kind !== 'dirt');
  const tmp = {};
  for (let i = 0; i < count; i++) {
    const e = edges[Math.floor(rng.range(0, edges.length)) % edges.length];
    const s = net.sample(e.id, rng.range(0.08, 0.92), tmp);
    const heading = Math.atan2(s.tangent.x, s.tangent.z);     // along a→b, the way the wander plan runs
    const lane = (i % 2 ? 1 : -1) * Math.min(1.3, (s.width || 8) * 0.12);
    const id = ids[i % ids.length];
    const position = s.point.clone();
    position.x += s.right.x * lane; position.z += s.right.z * lane;
    position.y += 0.6;
    const vehicle = new vehMod.Vehicle({
      world: game.world, physics: game.physics,
      tuning: tuningFor(id), tuningId: id,
      position, heading, index: game.vehicles.length, isPlayer: false,
    });
    game.vehicles.push(vehicle);
    if (visMod && visMod.VehicleVisual) {
      new visMod.VehicleVisual({
        scene: game.scene, vehicle,
        paintIndex: CIVILIAN_PAINTS[i % CIVILIAN_PAINTS.length], quality: game.state.quality,
      });
    }
    const d = new aiMod.AIDriver({
      vehicle, network: game.world.network, world: game.world,
      skill: 0.4, personality: 'clean',
    });
    d.speedCap = 16 + (i % 5) * 2.2;          // 58..79 km/h: slow enough to be an obstacle
    d.laneBias = 0;
    d.homeEdge = e.id; d.stuckFor = 0; d.dmgSeen = 0;
    out.push(d);
  }
  return out;
}

/** Called ~1 Hz: a civilian that has been stuck (or wrecked) for a while is put back
 *  on a fresh stretch of road well away from the player, so traffic never silts up. */
export function maintainCivilians(drivers, game, rng, dt) {
  const net = game.world.network, tmp = {};
  const pv = game.players[0] && game.players[0].vehicle;
  for (const d of drivers) {
    const v = d.v;
    if (!v) continue;
    d.stuckFor = (v.speed < 1.0 || v.damage > 0.85) ? d.stuckFor + dt : 0;
    if (d.stuckFor < 7) continue;
    const e = ROAD_GRAPH.edges[Math.floor(rng.range(0, ROAD_GRAPH.edges.length)) % ROAD_GRAPH.edges.length];
    if (e.kind === 'dirt') continue;
    const s = net.sample(e.id, rng.range(0.1, 0.9), tmp);
    if (pv && s.point.distanceTo(pv.position) < 90) continue;   // never pop in view
    const pos = s.point.clone(); pos.y += 0.6;
    v.reset(pos, Math.atan2(s.tangent.x, s.tangent.z));
    v.damage = 0; d.stuckFor = 0;
    if (d._relocalise) d._relocalise(true);
  }
}
