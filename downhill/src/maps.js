/* OVERDRIVE HORIZON — the maps.
 *
 * One engine, one set of cars, one visual language; a map is a stage seed plus a
 * LIGHT. That is what makes them feel like the same world at different hours
 * rather than two different games. `grade` feeds the post pass (gain/gamma are
 * per-channel multipliers), `sun` and `fog` the scene lights. */
export const MAPS = [
  { id: 'coast', name: 'Sunset Coast', seed: 22, blurb: 'Golden hour down the sea cliffs',
    grade: null, sun: null, fog: null },
  { id: 'ridge', name: 'Dawn Ridge', seed: 7, blurb: 'Cold pink light over the ridgeline',
    grade: { gain: [0.92, 0.97, 1.14], gamma: [1.05, 1.0, 0.93], saturation: 1.0 },
    sun: { color: 0xffc9c0, intensity: 2.15 }, fog: 0xc3bddc },
];

export function currentMap() {
  const q = new URLSearchParams(location.hash.slice(1));
  return MAPS.find(m => m.id === q.get('map')) || MAPS[0];
}
