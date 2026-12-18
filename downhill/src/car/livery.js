/* OVERDRIVE HORIZON — the player's livery: data, presets and persistence.
 *
 * A livery is a plain object consumed by buildCar(0, livery) in ./mesh.js. It
 * is saved to localStorage under one key; every read and write is guarded
 * because storage can be disabled (private mode, sandboxed iframes on itch.io)
 * and the game must carry on with the default in that case.
 */
export const DEFAULT_LIVERY = Object.freeze({
  car: 'classic',
  body: '#ff5a24', trim: '#2b2833', accent: '#ffc63d', mark: '#f4f0e6', rim: '#ffc63d',
  wheel: 'five', stripe: 'none', decal: 'none',
  wing: true, lamps: true, scoop: true, bullbar: true,
});

export const BODY_COLOURS = [
  ['Rally Orange', '#ff5a24'], ['Sakura Pink', '#f28fb0'], ['Midnight Blue', '#2f5fd0'],
  ['Neo Mint', '#3fd1b0'], ['Sunset Gold', '#f5b82e'], ['Crimson', '#d6243a'],
  ['Violet', '#7a4fd8'], ['Pearl', '#eeeae0'], ['Graphite', '#3a3d46'], ['Lime', '#9be03a'],
  ['Panda White', '#f6f2ea'], ['Touge Black', '#2b2740'], ['Sakura Pink', '#f7a8c4'],
  ['Silver Streak', '#c3cbdc'], ['Gilded Dawn', '#e8c35a'],
];

/* Career level needed for each unlockable option (see ui/career.js). */
export const REQ = {
  car: { hatch: 2, stratos: 4 },
  wheel: { tri: 3, disc: 5 },
  preset: { 'Sakura Drift': 3, 'Midnight Touge': 5, 'Neon Street': 7 },
  body: { '#f6f2ea': 2, '#2b2740': 4, '#f7a8c4': 6, '#c3cbdc': 7, '#e8c35a': 8 },
};
export const TRIM_COLOURS = [
  ['Ink', '#2b2833'], ['Black', '#101216'], ['Bone', '#e8e4da'], ['Plum', '#3b2a4a'],
];
export const ACCENT_COLOURS = [
  ['Amber', '#ffc63d'], ['Hot Pink', '#ff4d8d'], ['Cyan', '#35e0ff'],
  ['Bone', '#f4f0e6'], ['Orange', '#ff5a24'], ['Lime', '#9be03a'],
];

export const CAR_CHOICES = [['hatch', 'Rally Hatch 4x4'], ['stratos', 'Stratos RWD'], ['classic', 'Classic']];
export const WHEELS = [['five', 'Five-spoke'], ['mesh', 'Mesh'], ['tri', 'Tri-spoke'], ['disc', 'Disc']];
export const STRIPES = [['none', 'None'], ['center', 'Centre'], ['twin', 'Twin'], ['flash', 'Side flash']];
export const DECALS = [['none', 'None'], ['roundel', 'Roundel'], ['sakura', 'Sakura']];

export const PRESETS = [
  ['Classic', { ...DEFAULT_LIVERY }],
  ['Sakura Drift', { ...DEFAULT_LIVERY, body: '#f28fb0', trim: '#3b2a4a', accent: '#f4f0e6',
    mark: '#ffffff', rim: '#ff4d8d', wheel: 'mesh', stripe: 'twin', decal: 'sakura', scoop: false }],
  ['Midnight Touge', { ...DEFAULT_LIVERY, body: '#2f5fd0', trim: '#101216', accent: '#35e0ff',
    mark: '#eeeae0', rim: '#35e0ff', wheel: 'tri', stripe: 'center', decal: 'roundel' }],
  ['Neon Street', { ...DEFAULT_LIVERY, body: '#3a3d46', trim: '#101216', accent: '#ff4d8d',
    mark: '#35e0ff', rim: '#ff4d8d', wheel: 'disc', stripe: 'flash', decal: 'none', bullbar: false }],
];

const KEY = 'overdrive-horizon:livery:v1';
const HEX = /^#[0-9a-f]{6}$/i;
const pick = (v, list, fb) => (list.some(([k]) => k === v) ? v : fb);

/** Validate untrusted input (storage can hold anything) into a full livery. */
export function sanitize(src) {
  const d = DEFAULT_LIVERY, s = src && typeof src === 'object' ? src : {};
  const col = k => (typeof s[k] === 'string' && HEX.test(s[k]) ? s[k] : d[k]);
  const flag = k => (typeof s[k] === 'boolean' ? s[k] : d[k]);
  return {
    car: pick(s.car, CAR_CHOICES, d.car),
    body: col('body'), trim: col('trim'), accent: col('accent'), mark: col('mark'), rim: col('rim'),
    wheel: pick(s.wheel, WHEELS, d.wheel), stripe: pick(s.stripe, STRIPES, d.stripe),
    decal: pick(s.decal, DECALS, d.decal),
    wing: flag('wing'), lamps: flag('lamps'), scoop: flag('scoop'), bullbar: flag('bullbar'),
  };
}

/** Drop anything the player's career level has not unlocked yet. */
export function enforceLocks(l, level) {
  const out = { ...l };
  if ((REQ.car[out.car] || 0) > level) out.car = DEFAULT_LIVERY.car;
  if ((REQ.wheel[out.wheel] || 0) > level) out.wheel = DEFAULT_LIVERY.wheel;
  if ((REQ.body[String(out.body).toLowerCase()] || 0) > level) out.body = DEFAULT_LIVERY.body;
  return out;
}

export function loadLivery() {
  try { return sanitize(JSON.parse(localStorage.getItem(KEY))); } catch { return sanitize(null); }
}
export function saveLivery(l) {
  try { localStorage.setItem(KEY, JSON.stringify(l)); } catch { /* storage unavailable: session only */ }
}
