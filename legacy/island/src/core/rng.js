/**
 * Deterministic randomness. Nothing in this project may call Math.random():
 * the world must generate identically on every machine so that multiplayer and
 * the screenshot harness agree.
 */

/** FNV-1a-ish string/number hash → uint32 seed. */
function seedToInt(seed) {
  if (typeof seed === 'number') return (seed | 0) >>> 0 || 0x9e3779b9;
  let h = 0x811c9dc5;
  const s = String(seed);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0 || 0x9e3779b9;
}

/** mulberry32 — small, fast, good enough distribution for content gen. */
export function makeRng(seed) {
  let a = seedToInt(seed);
  const rng = {
    seed: a,
    next() {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    },
    int(min, max) {
      return min + Math.floor(rng.next() * (max - min + 1));
    },
    range(min, max) {
      return min + rng.next() * (max - min);
    },
    pick(arr) {
      return arr[Math.floor(rng.next() * arr.length) % arr.length];
    },
    chance(p) {
      return rng.next() < p;
    },
    sign() {
      return rng.next() < 0.5 ? -1 : 1;
    },
    /** Box-Muller, cached second sample. */
    gauss(mean = 0, sd = 1) {
      if (rng._spare !== undefined) {
        const v = rng._spare;
        rng._spare = undefined;
        return mean + v * sd;
      }
      let u = 0, v = 0, s = 0;
      do {
        u = rng.next() * 2 - 1;
        v = rng.next() * 2 - 1;
        s = u * u + v * v;
      } while (s >= 1 || s === 0);
      const mul = Math.sqrt((-2 * Math.log(s)) / s);
      rng._spare = v * mul;
      return mean + u * mul * sd;
    },
    /** Shuffle in place (Fisher-Yates) and return the array. */
    shuffle(arr) {
      for (let i = arr.length - 1; i > 0; i--) {
        const j = Math.floor(rng.next() * (i + 1));
        const t = arr[i];
        arr[i] = arr[j];
        arr[j] = t;
      }
      return arr;
    },
    /** Weighted pick. `weights[i]` corresponds to `arr[i]`. */
    weighted(arr, weights) {
      let total = 0;
      for (let i = 0; i < weights.length; i++) total += weights[i];
      let r = rng.next() * total;
      for (let i = 0; i < arr.length; i++) {
        r -= weights[i];
        if (r <= 0) return arr[i];
      }
      return arr[arr.length - 1];
    },
    /** A new independent, reproducible stream. */
    fork(salt) {
      return makeRng((a ^ seedToInt(salt)) >>> 0);
    },
  };
  return rng;
}

// ---------------------------------------------------------------------------
// Lattice noise. All pure functions of position — safe to call from anywhere,
// no state, identical results everywhere.
// ---------------------------------------------------------------------------

/** Integer lattice hash → [0,1). */
export function hash2(x, y) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1);
  h ^= h >>> 15;
  h = Math.imul(h, 0x2c1b3c6d);
  h ^= h >>> 12;
  h = Math.imul(h, 0x297a2d39);
  h ^= h >>> 15;
  return (h >>> 0) / 4294967296;
}

export function hash3(x, y, z) {
  let h = Math.imul(x | 0, 0x27d4eb2d) ^ Math.imul(y | 0, 0x165667b1) ^ Math.imul(z | 0, 0x9e3779b9);
  h ^= h >>> 13;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

const smooth = (t) => t * t * t * (t * (t * 6 - 15) + 10);

/** Smooth value noise, period 1 per unit. Returns [0,1). */
export function valueNoise2(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = smooth(xf), v = smooth(yf);
  const a = hash2(xi, yi);
  const b = hash2(xi + 1, yi);
  const c = hash2(xi, yi + 1);
  const d = hash2(xi + 1, yi + 1);
  return (a + (b - a) * u) * (1 - v) + (c + (d - c) * u) * v;
}

/** Gradient (Perlin-style) noise, [-1,1] — better for terrain than value noise. */
export function gradNoise2(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  const xf = x - xi, yf = y - yi;
  const u = smooth(xf), v = smooth(yf);
  const g = (ix, iy, dx, dy) => {
    const a = hash2(ix, iy) * 6.28318530718;
    return Math.cos(a) * dx + Math.sin(a) * dy;
  };
  const n00 = g(xi, yi, xf, yf);
  const n10 = g(xi + 1, yi, xf - 1, yf);
  const n01 = g(xi, yi + 1, xf, yf - 1);
  const n11 = g(xi + 1, yi + 1, xf - 1, yf - 1);
  const nx0 = n00 + (n10 - n00) * u;
  const nx1 = n01 + (n11 - n01) * u;
  return nx0 + (nx1 - nx0) * v;
}

/** Fractional Brownian motion over gradNoise2. Returns [0,1). */
export function fbm2(x, y, octaves = 5, lacunarity = 2.0, gain = 0.5) {
  let sum = 0, amp = 0.5, norm = 0, fx = x, fy = y;
  for (let i = 0; i < octaves; i++) {
    sum += gradNoise2(fx, fy) * amp;
    norm += amp;
    amp *= gain;
    fx *= lacunarity;
    fy *= lacunarity;
    // Rotate each octave to break up axis-aligned artefacts.
    const t = fx * 0.8660254 - fy * 0.5;
    fy = fx * 0.5 + fy * 0.8660254;
    fx = t;
  }
  return sum / (norm * 2) + 0.5;
}

/** Ridged multifractal — sharp mountain crests. Returns [0,1). */
export function ridged2(x, y, octaves = 5) {
  let sum = 0, amp = 0.5, norm = 0, fx = x, fy = y, prev = 1;
  for (let i = 0; i < octaves; i++) {
    let n = 1 - Math.abs(gradNoise2(fx, fy));
    n *= n;
    sum += n * amp * prev;
    prev = n;
    norm += amp;
    amp *= 0.5;
    fx *= 2.04;
    fy *= 2.04;
  }
  return Math.min(1, sum / norm);
}

/** Billowy noise — good for clouds and canopy volume. Returns [0,1). */
export function billow2(x, y, octaves = 4) {
  let sum = 0, amp = 0.5, norm = 0, fx = x, fy = y;
  for (let i = 0; i < octaves; i++) {
    sum += Math.abs(gradNoise2(fx, fy)) * amp;
    norm += amp;
    amp *= 0.5;
    fx *= 2.03;
    fy *= 2.03;
  }
  return sum / norm;
}

/**
 * Worley / cellular noise. Returns {f1, f2, id} — f1 is distance to the nearest
 * feature point (0..~1), `id` is a stable per-cell random value. Great for
 * cobbles, cracked earth, roof tiles and cloud cells.
 */
const _worley = { f1: 0, f2: 0, id: 0, cx: 0, cy: 0 };
export function worley2(x, y) {
  const xi = Math.floor(x), yi = Math.floor(y);
  let f1 = 1e9, f2 = 1e9, id = 0, cx = 0, cy = 0;
  for (let oy = -1; oy <= 1; oy++) {
    for (let ox = -1; ox <= 1; ox++) {
      const gx = xi + ox, gy = yi + oy;
      const px = gx + hash2(gx, gy);
      const py = gy + hash2(gy, gx * 31 + 7);
      const dx = px - x, dy = py - y;
      const d = Math.sqrt(dx * dx + dy * dy);
      if (d < f1) {
        f2 = f1; f1 = d;
        id = hash2(gx * 7919, gy * 104729);
        cx = px; cy = py;
      } else if (d < f2) {
        f2 = d;
      }
    }
  }
  _worley.f1 = f1; _worley.f2 = f2; _worley.id = id;
  _worley.cx = cx; _worley.cy = cy;
  return _worley;
}

/** Domain-warped fbm — the trick that makes noise look hand-drawn, not digital. */
export function warpedFbm2(x, y, octaves = 5, warp = 0.6) {
  const wx = fbm2(x + 5.2, y + 1.3, 3) - 0.5;
  const wy = fbm2(x + 9.7, y + 4.1, 3) - 0.5;
  return fbm2(x + wx * warp * 4, y + wy * warp * 4, octaves);
}

export const clamp = (v, lo, hi) => (v < lo ? lo : v > hi ? hi : v);
export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const smoothstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-9));
  return t * t * (3 - 2 * t);
};
export const smootherstep = (e0, e1, x) => {
  const t = clamp01((x - e0) / (e1 - e0 || 1e-9));
  return t * t * t * (t * (t * 6 - 15) + 10);
};
/** Frame-rate independent exponential approach. `rate` ≈ 1/seconds. */
export const damp = (current, target, rate, dt) =>
  current + (target - current) * (1 - Math.exp(-rate * dt));
