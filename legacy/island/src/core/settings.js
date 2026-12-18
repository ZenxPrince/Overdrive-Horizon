/**
 * Player settings + graphics quality tier, persisted to localStorage.
 *
 * The tier is auto-detected on first run from the GPU renderer string and a
 * quick capability probe; `RenderQuality` then nudges resolution scale at
 * runtime to hold frame rate. Tiers are coarse on purpose — every system reads
 * one of four words and picks its own budgets.
 */

import { bus, EV } from './events.js';

const KEY = 'sunsetrunners.settings';

const DEFAULTS = {
  quality: 'auto',          // 'auto'|'low'|'medium'|'high'|'ultra'
  renderScale: 1.0,         // manual multiplier on top of adaptive scaling
  adaptiveRes: true,
  /**
   * Multiplier on every view-distance budget: shadow reach, foliage and prop
   * streaming radii, and tree count. 1.0 is the tuned default; drop it if the
   * frame rate suffers, raise it for screenshots.
   */
  renderDistance: 1.0,
  bloom: 1.0,
  motionBlur: 1.0,
  outlines: true,
  watercolour: 1.0,         // paper grain + edge darkening strength
  chromatic: 1.0,
  godRays: true,
  shadows: 'high',          // 'off'|'low'|'medium'|'high'
  foliageDensity: 1.0,
  particleDensity: 1.0,
  fov: 74,
  cameraShake: 1.0,
  masterVolume: 0.85,
  musicVolume: 0.55,
  sfxVolume: 1.0,
  engineVolume: 0.9,
  rumble: 1.0,
  invertY: false,
  steerAssist: 0.5,         // 0 = raw, 1 = generous counter-steer help
  driftAssist: 0.5,
  autoBrake: false,
  units: 'kmh',             // 'kmh'|'mph'
  showFps: false,
  showDebug: false,
  timeOfDay: 'goldenAfternoon',
  hudScale: 1.0,
  photoModeGrid: false,
  splitscreen: 'horizontal',// 'horizontal'|'vertical'
  playerName: 'Runner',
  // Zen mode: the island to yourself. AI opponents stay in the codebase and
  // return the day this is flipped (or racing modes land in the menu).
  difficulty: 'pro',     // 'rookie' | 'pro' | 'legend' (AI skill)
  traffic: true,
  aiOpponents: true,     // OVERDRIVE HORIZON: rivals on
  // (original note) Events OFF: no start rings, no pin markers, no event toasts. This is a
  // driving game about the island, not a checklist laid over it. The
  // RaceDirector is simply not constructed when this is false.
  events: true,          // OVERDRIVE HORIZON: race events on
  /** Chosen car id from tuning.js CAR_LIST. Empty = the default all-rounder. */
  car: '',
  /** Index into CAR_PAINTS. 3 is Skyline Blue — index 0 is the red everyone had. */
  carPaint: 10,   // OVERDRIVE HORIZON: Panda White, the tofu-shop hachiroku
  /** Global cel-shading style: 'classic' | 'ink' | 'soft' | 'flat'. */
  celStyle: 'classic',
  // The rice-paddy water sheets are OFF: they were generating far beyond the
  // valley terraces and rendering as a near-black green liquid across open
  // country and over carriageways. Sea and river are unaffected.
  paddyWater: false,
  // The river is off for the same reason: its surface is generated up to 20 m
  // either side of the centreline and sits above the valley floor, so it reads
  // as a sheet of green liquid lying over open ground and across roads rather
  // than water in a channel. Turn back on once the channel carve matches the
  // generated width. The sea is unaffected.
  riverWater: false,
};

const TIER_ORDER = ['low', 'medium', 'high', 'ultra'];

function load() {
  try {
    const raw = localStorage.getItem(KEY);
    if (!raw) return { ...DEFAULTS };
    const parsed = JSON.parse(raw);
    // Only accept keys we know, so a stale blob can't inject junk.
    const out = { ...DEFAULTS };
    for (const k of Object.keys(DEFAULTS)) {
      if (parsed[k] !== undefined) out[k] = parsed[k];
    }
    // The sunset preset was renamed; carry old saves across.
    if (out.timeOfDay === 'paprikaSunset') out.timeOfDay = 'emberSunset';
    return out;
  } catch {
    return { ...DEFAULTS };
  }
}

let _values = load();
let _detected = null;
let _saveTimer = 0;

function scheduleSave() {
  if (_saveTimer) return;
  _saveTimer = setTimeout(() => {
    _saveTimer = 0;
    try {
      localStorage.setItem(KEY, JSON.stringify(_values));
    } catch {
      /* private browsing / quota — settings just won't persist */
    }
  }, 250);
}

export const Settings = {
  DEFAULTS,
  TIER_ORDER,

  get(key, fallback) {
    const v = _values[key];
    return v === undefined ? (fallback !== undefined ? fallback : DEFAULTS[key]) : v;
  },

  set(key, value) {
    if (_values[key] === value) return value;
    _values[key] = value;
    if (key === 'renderDistance' || key === 'quality') _budgetCache = null;
    scheduleSave();
    bus.emit('settings:changed', { key, value });
    if (key === 'quality') bus.emit(EV.QUALITY_CHANGED, { tier: Settings.qualityTier() });
    return value;
  },

  all() {
    return { ..._values };
  },

  reset() {
    _values = { ...DEFAULTS };
    scheduleSave();
    bus.emit('settings:changed', { key: '*', value: null });
  },

  /** Resolved tier — never returns 'auto'. */
  qualityTier() {
    const q = _values.quality;
    if (q && q !== 'auto' && TIER_ORDER.includes(q)) return q;
    return _detected || 'high';
  },

  tierIndex() {
    return TIER_ORDER.indexOf(Settings.qualityTier());
  },

  /** True when the resolved tier is at least `tier`. */
  atLeast(tier) {
    return Settings.tierIndex() >= TIER_ORDER.indexOf(tier);
  },

  /**
   * Probe the GPU once and pick a starting tier. Apple silicon and modern
   * discrete GPUs get 'ultra'; software/Swift renderers and mobile get 'low'.
   */
  autoDetect(renderer) {
    if (_detected) return _detected;
    let tier = 'high';
    let info = '';
    try {
      const gl = renderer && renderer.getContext ? renderer.getContext() : null;
      if (gl) {
        const ext = gl.getExtension('WEBGL_debug_renderer_info');
        info = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
      }
    } catch { /* extension blocked — fall through to heuristics */ }

    const s = info.toLowerCase();
    const mobile = /android|iphone|ipad|mobile/i.test(navigator.userAgent);
    const cores = navigator.hardwareConcurrency || 4;
    const mem = navigator.deviceMemory || 8;

    if (/swiftshader|software|basic render|llvmpipe|angle \(google/.test(s)) tier = 'low';
    else if (mobile) tier = 'low';
    else if (/apple m[1-9]|apple gpu/.test(s)) tier = 'ultra';
    else if (/rtx (30|40|50)|rx 6[89]|rx 7\d|arc a7/.test(s)) tier = 'ultra';
    else if (/rtx 20|gtx 16|rx 5[67]|radeon pro|quadro/.test(s)) tier = 'high';
    else if (/intel|uhd|iris|vega \d/.test(s)) tier = 'medium';
    else if (cores <= 4 || mem <= 4) tier = 'medium';

    _detected = tier;
    if (_values.quality === 'auto') {
      bus.emit(EV.QUALITY_CHANGED, { tier });
    }
    return tier;
  },

  get detectedTier() {
    return _detected;
  },
};

/**
 * Per-tier budgets. Systems should read from here instead of writing their own
 * `if (tier === 'low')` ladders, so quality stays coherent across the game.
 */
export const BUDGET = {
  low: {
    shadowMapSize: 1024, shadowCascades: 1, shadowDistance: 165,
    maxParticles: 1200, foliageRadius: 320, treeCount: 2000, grassCount: 0,
    postPasses: 2, outlineMode: 'none', cloudLayers: 2, waterReflect: false,
    debrisMax: 60, decalMax: 48, msaaSamples: 0, targetScale: 0.75,
    propRadius: 360, anisotropy: 2, texSize: 256,
  },
  medium: {
    shadowMapSize: 2048, shadowCascades: 2, shadowDistance: 270,
    maxParticles: 2600, foliageRadius: 480, treeCount: 4600, grassCount: 20000,
    postPasses: 4, outlineMode: 'hull', cloudLayers: 3, waterReflect: false,
    debrisMax: 120, decalMax: 96, msaaSamples: 0, targetScale: 0.9,
    propRadius: 540, anisotropy: 4, texSize: 512,
  },
  high: {
    shadowMapSize: 3072, shadowCascades: 3, shadowDistance: 400,
    maxParticles: 6000, foliageRadius: 720, treeCount: 9500, grassCount: 60000,
    postPasses: 6, outlineMode: 'depth', cloudLayers: 4, waterReflect: true,
    debrisMax: 220, decalMax: 192, msaaSamples: 0, targetScale: 1.0,
    propRadius: 780, anisotropy: 8, texSize: 1024,
  },
  ultra: {
    shadowMapSize: 4096, shadowCascades: 4, shadowDistance: 560,
    maxParticles: 11000, foliageRadius: 980, treeCount: 16000, grassCount: 140000,
    postPasses: 8, outlineMode: 'depth', cloudLayers: 5, waterReflect: true,
    debrisMax: 340, decalMax: 288, msaaSamples: 0, targetScale: 1.0,
    propRadius: 1050, anisotropy: 16, texSize: 1024,
  },
};

/** Budget keys that are distances (or counts that scale with area). */
const DISTANCE_KEYS = ['shadowDistance', 'foliageRadius', 'propRadius'];

let _budgetCache = null;
let _budgetKey = '';

/**
 * The budget object for the current tier, with `renderDistance` applied.
 *
 * Cached and invalidated by (tier, renderDistance), because this is called
 * from constructors and per-frame streaming code and must not allocate on
 * every call. Tree count scales with the SQUARE of the radius, since it is
 * covering an area rather than a line.
 */
export function budget() {
  const tier = Settings.qualityTier();
  const scale = clampDistance(Settings.get('renderDistance', 1));
  const key = tier + ':' + scale;
  if (_budgetCache && _budgetKey === key) return _budgetCache;
  const base = BUDGET[tier] || BUDGET.high;
  if (scale === 1) {
    _budgetCache = base;
    _budgetKey = key;
    return base;
  }
  const out = { ...base };
  for (const k of DISTANCE_KEYS) {
    if (typeof out[k] === 'number') out[k] = Math.round(out[k] * scale);
  }
  out.treeCount = Math.round(base.treeCount * scale * scale);
  _budgetCache = out;
  _budgetKey = key;
  return out;
}

function clampDistance(v) {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : 1;
  return Math.round(Math.min(Math.max(n, 0.5), 2.0) * 100) / 100;
}
