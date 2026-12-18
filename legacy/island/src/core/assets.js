/**
 * PROCEDURAL TEXTURE LIBRARY — every surface detail in the game comes from here.
 *
 * There are zero image files in this project, so each texture is *painted* on a
 * 2D canvas with a seeded RNG. The rule that keeps this from looking like
 * generated noise: we never write per-pixel randomness. We lay down a base
 * wash, block in mid-tones, drag a few hundred tapered brush strokes along a
 * deliberate grain axis, darken the crevices, then scumble a handful of warm
 * highlights on top — the order a gouache painter actually works in.
 *
 * Tiling: `Painter` draws every primitive nine times, at every (-w,0,+w) x
 * (-h,0,+h) offset, with a bounding-box cull so the cost is ~1.2x rather than
 * 9x. Anything drawn through the Painter API therefore wraps seamlessly, so a
 * stroke that runs off the right edge continues on the left.
 *
 * Colour: canvases are authored in sRGB using HEX.* from the palette, and the
 * resulting texture is tagged SRGBColorSpace. Normal maps and data ramps are
 * tagged NoColorSpace. Never `#000` and never `#fff` — the palette's deep
 * indigo and warm cream stand in for both.
 */

import * as THREE from 'three';
import { makeRng, fbm2, ridged2, worley2, warpedFbm2, clamp, clamp01, smoothstep } from './rng.js';
import { HEX } from '../art/palette.js';
import { budget } from './settings.js';

const { sin, cos, PI, hypot, abs, min, max, floor, round, pow, sqrt, atan2 } = Math;
const TAU = PI * 2;

// ---------------------------------------------------------------------------
// Colour maths. Done in plain sRGB on purpose: THREE.Color would convert to the
// linear working space, and mixing paint in linear space produces washed-out
// mid-tones that read as "computer graphics" rather than "pigment".
// ---------------------------------------------------------------------------

function hexToRgb(hex) {
  const h = hex.charCodeAt(0) === 35 ? hex.slice(1) : hex;
  const n = parseInt(h.length === 3
    ? h[0] + h[0] + h[1] + h[1] + h[2] + h[2]
    : h, 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r, g, b) {
  const c = (v) => {
    const i = clamp(round(v), 0, 255);
    return (i < 16 ? '0' : '') + i.toString(16);
  };
  return '#' + c(r) + c(g) + c(b);
}

function rgbToHsl(r, g, b) {
  r /= 255; g /= 255; b /= 255;
  const mx = max(r, g, b), mn = min(r, g, b);
  const l = (mx + mn) * 0.5;
  if (mx === mn) return [0, 0, l];
  const d = mx - mn;
  const s = l > 0.5 ? d / (2 - mx - mn) : d / (mx + mn);
  let h;
  if (mx === r) h = ((g - b) / d + (g < b ? 6 : 0)) / 6;
  else if (mx === g) h = ((b - r) / d + 2) / 6;
  else h = ((r - g) / d + 4) / 6;
  return [h, s, l];
}

function hslToRgb(h, s, l) {
  h = ((h % 1) + 1) % 1;
  if (s <= 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    t = ((t % 1) + 1) % 1;
    if (t < 1 / 6) return p + (q - p) * 6 * t;
    if (t < 0.5) return q;
    if (t < 2 / 3) return p + (q - p) * (2 / 3 - t) * 6;
    return p;
  };
  return [f(h + 1 / 3) * 255, f(h) * 255, f(h - 1 / 3) * 255];
}

/** Blend two hex colours. `t=0` → a. */
export function mixHex(a, b, t) {
  const A = hexToRgb(a), B = hexToRgb(b);
  return rgbToHex(A[0] + (B[0] - A[0]) * t, A[1] + (B[1] - A[1]) * t, A[2] + (B[2] - A[2]) * t);
}

/**
 * Shift a colour in HSL. `dh` in turns (1/360 per degree), `ds` multiplies
 * saturation, `dl` adds lightness. This is how we get the warm-light/cool-shadow
 * hue rotation the art direction demands: a shadow is `shift(base, -0.04, 1.15, -0.2)`
 * (rotated toward violet AND more saturated), never just `base * 0.6`.
 */
export function shiftHex(hex, dh = 0, ds = 1, dl = 0) {
  const [r, g, b] = hexToRgb(hex);
  const [h, s, l] = rgbToHsl(r, g, b);
  const out = hslToRgb(h + dh, clamp01(s * ds), clamp01(l + dl));
  return rgbToHex(out[0], out[1], out[2]);
}

/** `rgba()` string for a hex + alpha — canvas needs this form for glazing. */
export function rgba(hex, a) {
  const [r, g, b] = hexToRgb(hex);
  return `rgba(${round(r)},${round(g)},${round(b)},${a})`;
}

/**
 * The two directions a painted surface can be pushed.
 *
 * These blend toward the palette's light and shadow anchors rather than
 * rotating hue by a fixed amount. A fixed rotation is wrong for half the
 * spectrum — rotating a cream wall "warmer" by +hue walks it toward green, and
 * rotating violet asphalt "warmer" walks it further into violet. Blending
 * toward `sunWarm` / `shadowTint` gives the correct hue shift for *any* base
 * colour, which is the whole point of commandment two: the hue moves, it does
 * not merely brighten or darken.
 */
const warmer = (hex, amt = 1) => (amt < 0 ? cooler(hex, -amt)
  : shiftHex(mixHex(hex, HEX.sunWarm, clamp01(0.105 * amt)), 0, 1.03, 0.035 * amt));
const cooler = (hex, amt = 1) => (amt < 0 ? warmer(hex, -amt)
  : shiftHex(mixHex(hex, HEX.shadowTint, clamp01(0.13 * amt)), 0, 1.04, -0.05 * amt));

// ---------------------------------------------------------------------------
// Canvas plumbing
// ---------------------------------------------------------------------------

function makeCanvas(w, h) {
  if (typeof document !== 'undefined' && document.createElement) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    return c;
  }
  return new OffscreenCanvas(w, h);
}

function get2d(canvas) {
  const g = canvas.getContext('2d', { willReadFrequently: false });
  g.lineJoin = 'round';
  g.lineCap = 'round';
  return g;
}

/**
 * Trace a closed path through points (flat [x,y,x,y,…]). Smooth by default —
 * `sharp` keeps hard corners, which is what a rock facet or a broken chip of
 * aggregate needs; smoothing those turns every stone into a pebble.
 */
function tracePath(g, p, sharp) {
  const n = p.length >> 1;
  if (n < 2) return;
  g.beginPath();
  g.moveTo(p[0], p[1]);
  if (sharp) {
    for (let i = 1; i < n; i++) g.lineTo(p[i * 2], p[i * 2 + 1]);
    g.closePath();
    return;
  }
  for (let i = 1; i < n - 1; i++) {
    const x = p[i * 2], y = p[i * 2 + 1];
    const nx = p[i * 2 + 2], ny = p[i * 2 + 3];
    g.quadraticCurveTo(x, y, (x + nx) * 0.5, (y + ny) * 0.5);
  }
  g.lineTo(p[(n - 1) * 2], p[(n - 1) * 2 + 1]);
  g.closePath();
}

/** Brush width profiles along a stroke, t ∈ [0,1]. */
const PROFILES = {
  brush: (t) => pow(sin(PI * t), 0.42),          // tapered both ends, fat middle
  chisel: (t) => 0.4 + 0.6 * sin(PI * t),        // broad, softly tapered
  tail: (t) => pow(1 - t, 0.72),                 // loaded start, dry tail
  head: (t) => pow(t, 0.72),
  leaf: (t) => pow(sin(PI * t), 0.85),
  flat: () => 1,
  nib: (t) => pow(sin(PI * t), 0.22),            // almost constant, soft caps
};

/**
 * The painting surface. Every primitive is drawn nine times so the tile wraps;
 * the bbox cull means off-canvas repeats cost nothing.
 */
class Painter {
  constructor(w, h, rng) {
    this.cv = makeCanvas(w, h);
    this.g = get2d(this.cv);
    this.w = w;
    this.h = h;
    this.rng = rng;
    /** Pixels per metre — recipes use this so detail scale is physical. */
    this.ppm = 1;
  }

  /** Run `fn(g)` at all nine wrap offsets whose bbox touches the canvas. */
  wrapDraw(x0, y0, x1, y1, fn) {
    const { g, w, h } = this;
    for (let oy = -1; oy <= 1; oy++) {
      const ty = oy * h;
      if (y0 + ty > h || y1 + ty < 0) continue;
      for (let ox = -1; ox <= 1; ox++) {
        const tx = ox * w;
        if (x0 + tx > w || x1 + tx < 0) continue;
        g.save();
        g.translate(tx, ty);
        fn(g);
        g.restore();
      }
    }
  }

  base(color) {
    this.g.fillStyle = color;
    this.g.fillRect(0, 0, this.w, this.h);
  }

  clear() {
    this.g.clearRect(0, 0, this.w, this.h);
  }

  /** Soft-edged radial mass — the painter's "wash blob". */
  blob(x, y, r, color, o = {}) {
    const { alpha = 0.12, mode = 'source-over', sy = 1, ang = 0, core = 0.15 } = o;
    const rr = r * max(1, sy);
    this.wrapDraw(x - rr, y - rr, x + rr, y + rr, (g) => {
      g.globalCompositeOperation = mode;
      g.globalAlpha = alpha;
      g.translate(x, y);
      g.rotate(ang);
      g.scale(1, sy);
      const grad = g.createRadialGradient(0, 0, r * core, 0, 0, r);
      grad.addColorStop(0, rgba(color, 1));
      grad.addColorStop(0.55, rgba(color, 0.55));
      grad.addColorStop(1, rgba(color, 0));
      g.fillStyle = grad;
      g.beginPath();
      g.arc(0, 0, r, 0, TAU);
      g.fill();
    });
  }

  /** Filled polygon from a flat point list, with optional soft halo. */
  poly(p, o = {}) {
    const { color = HEX.inkMid, alpha = 1, mode = 'source-over', soft = 0, blur = 0, sharp = false } = o;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 2) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
    }
    const pad = blur * 3 + soft * 2;
    this.wrapDraw(x0 - pad, y0 - pad, x1 + pad, y1 + pad, (g) => {
      g.globalCompositeOperation = mode;
      g.fillStyle = color;
      if (blur > 0) g.filter = `blur(${blur}px)`;
      if (soft > 0) {
        // Cheap feather: concentric strokes of the same path, fading outward.
        const cx = (x0 + x1) * 0.5, cy = (y0 + y1) * 0.5;
        for (let k = 3; k >= 1; k--) {
          g.globalAlpha = alpha * (0.3 / k);
          g.save();
          g.translate(cx, cy);
          const s = 1 + (soft * k) / max(4, hypot(x1 - x0, y1 - y0));
          g.scale(s, s);
          g.translate(-cx, -cy);
          tracePath(g, p, sharp);
          g.fill();
          g.restore();
        }
      }
      g.globalAlpha = alpha;
      tracePath(g, p, sharp);
      g.fill();
    });
  }

  /** Fill a wrapped polygon with a caller-built gradient (lit-to-shadow cells). */
  polyGrad(p, makeGrad, o = {}) {
    const { alpha = 1, mode = 'source-over', sharp = false } = o;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < p.length; i += 2) {
      if (p[i] < x0) x0 = p[i];
      if (p[i] > x1) x1 = p[i];
      if (p[i + 1] < y0) y0 = p[i + 1];
      if (p[i + 1] > y1) y1 = p[i + 1];
    }
    this.wrapDraw(x0, y0, x1, y1, (g) => {
      g.globalCompositeOperation = mode;
      g.globalAlpha = alpha;
      g.fillStyle = makeGrad(g, x0, y0, x1, y1);
      tracePath(g, p, sharp);
      g.fill();
    });
  }

  /** Convert a centreline into a tapered brush polygon and fill it. */
  ribbon(pts, wid, o = {}) {
    const prof = PROFILES[o.profile || 'brush'] || PROFILES.brush;
    // A two-point centreline would collapse under a tapered profile (width is
    // zero at both ends), so subdivide short paths before offsetting.
    if (pts.length === 4) {
      const sub = [];
      for (let i = 0; i <= 8; i++) {
        const t = i / 8;
        sub.push(pts[0] + (pts[2] - pts[0]) * t, pts[1] + (pts[3] - pts[1]) * t);
      }
      pts = sub;
    }
    const n = pts.length >> 1;
    if (n < 2) return;
    const L = [], R = [];
    for (let i = 0; i < n; i++) {
      const x = pts[i * 2], y = pts[i * 2 + 1];
      const ip = max(0, i - 1) * 2, inx = min(n - 1, i + 1) * 2;
      let tx = pts[inx] - pts[ip], ty = pts[inx + 1] - pts[ip + 1];
      const m = hypot(tx, ty) || 1;
      tx /= m; ty /= m;
      const t = n > 1 ? i / (n - 1) : 0;
      const half = wid * 0.5 * prof(t);
      L.push(x - ty * half, y + tx * half);
      R.unshift(x + ty * half, y - tx * half);
    }
    // R was built reversed pair-wise by unshift; fix the x/y order.
    const rev = [];
    for (let i = 0; i < R.length; i += 2) rev.push(R[i], R[i + 1]);
    this.poly(L.concat(rev), o);
  }

  /**
   * A single brush stroke: start point, heading, length, width. `curve` bends it
   * over the whole length, `wobble` adds hand tremor. This is the primitive that
   * does 80% of the work in this file.
   */
  stroke(x0, y0, ang, len, wid, o = {}) {
    const segs = o.segs || (len > 200 ? 16 : 9);
    const curve = o.curve || 0;
    const wobble = o.wobble || 0;
    const pts = [];
    let x = x0, y = y0, a = ang;
    const step = len / segs;
    for (let i = 0; i <= segs; i++) {
      pts.push(x, y);
      a += curve / segs + (wobble ? (this.rng.next() - 0.5) * wobble : 0);
      x += cos(a) * step;
      y += sin(a) * step;
    }
    this.ribbon(pts, wid, o);
  }

  /** Soft ellipse dab — foliage masses, pebbles, clouds of dust. */
  dab(x, y, rx, ry, ang, o = {}) {
    const { color = HEX.inkMid, alpha = 1, mode = 'source-over', jag = 0 } = o;
    const n = 12;
    const p = [];
    for (let i = 0; i < n; i++) {
      const t = (i / n) * TAU;
      const k = 1 + (jag ? (this.rng.next() - 0.5) * jag : 0);
      const lx = cos(t) * rx * k, ly = sin(t) * ry * k;
      p.push(x + lx * cos(ang) - ly * sin(ang), y + lx * sin(ang) + ly * cos(ang));
    }
    this.poly(p, { color, alpha, mode, soft: o.soft || 0, blur: o.blur || 0 });
  }

  /** Stroked (not filled) wrapped path — cracks, mortar lines, wires. */
  linePath(pts, wid, o = {}) {
    const { color = HEX.inkMid, alpha = 1, mode = 'source-over' } = o;
    let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
    for (let i = 0; i < pts.length; i += 2) {
      if (pts[i] < x0) x0 = pts[i];
      if (pts[i] > x1) x1 = pts[i];
      if (pts[i + 1] < y0) y0 = pts[i + 1];
      if (pts[i + 1] > y1) y1 = pts[i + 1];
    }
    this.wrapDraw(x0 - wid, y0 - wid, x1 + wid, y1 + wid, (g) => {
      g.globalCompositeOperation = mode;
      g.globalAlpha = alpha;
      g.strokeStyle = color;
      g.lineWidth = wid;
      const n = pts.length >> 1;
      g.beginPath();
      g.moveTo(pts[0], pts[1]);
      for (let i = 1; i < n - 1; i++) {
        const x = pts[i * 2], y = pts[i * 2 + 1];
        const nx = pts[i * 2 + 2], ny = pts[i * 2 + 3];
        g.quadraticCurveTo(x, y, (x + nx) * 0.5, (y + ny) * 0.5);
      }
      g.lineTo(pts[(n - 1) * 2], pts[(n - 1) * 2 + 1]);
      g.stroke();
    });
  }

  /** Full-canvas colour glaze — unifies a surface the way a final wash does. */
  glaze(color, alpha, mode = 'source-over') {
    const g = this.g;
    g.save();
    g.globalCompositeOperation = mode;
    g.globalAlpha = alpha;
    g.fillStyle = color;
    g.fillRect(0, 0, this.w, this.h);
    g.restore();
  }

  /** Vertical/any-axis gradient glaze. Safe on non-tiling sprites only. */
  gradGlaze(stops, x0, y0, x1, y1, alpha = 1, mode = 'source-over') {
    const g = this.g;
    const grad = g.createLinearGradient(x0, y0, x1, y1);
    for (const [t, c, a] of stops) grad.addColorStop(t, a === undefined ? c : rgba(c, a));
    g.save();
    g.globalCompositeOperation = mode;
    g.globalAlpha = alpha;
    g.fillStyle = grad;
    g.fillRect(0, 0, this.w, this.h);
    g.restore();
  }

  /**
   * Blur the whole tile toward itself, wrap-aware. Knocks the hard edges off the
   * blocking pass so strokes read as pigment rather than vector shapes.
   */
  soften(blurPx, alpha = 1) {
    const m = ceilPow(blurPx * 3 + 2);
    const tw = this.w + 2 * m, th = this.h + 2 * m;
    const padded = makeCanvas(tw, th);
    const pg = get2d(padded);
    for (let oy = -1; oy <= 1; oy++) {
      for (let ox = -1; ox <= 1; ox++) {
        pg.drawImage(this.cv, m + ox * this.w, m + oy * this.h);
      }
    }
    const blurred = makeCanvas(tw, th);
    const bg = get2d(blurred);
    bg.filter = `blur(${blurPx}px)`;
    bg.drawImage(padded, 0, 0);
    const g = this.g;
    g.save();
    g.globalAlpha = alpha;
    g.drawImage(blurred, m, m, this.w, this.h, 0, 0, this.w, this.h);
    g.restore();
  }

  /**
   * Posterise toward `levels` tone steps. Gouache does not have smooth ramps;
   * flattening the mid-tones is what makes a painted surface read as painted.
   */
  quantize(levels, amount = 1) {
    const g = this.g;
    const img = g.getImageData(0, 0, this.w, this.h);
    const d = img.data;
    const q = levels - 1;
    for (let i = 0; i < d.length; i += 4) {
      for (let k = 0; k < 3; k++) {
        const v = d[i + k];
        const qv = round((round((v / 255) * q) / q) * 255);
        d[i + k] = v + (qv - v) * amount;
      }
    }
    g.putImageData(img, 0, 0);
  }

  /** Multiply a wrapped shadow into crevices without touching alpha. */
  shade(x, y, r, color, alpha, sy = 1) {
    this.blob(x, y, r, color, { alpha, mode: 'multiply', sy });
  }

  /** Convenience: n strokes distributed over the tile along a grain axis. */
  grain(n, ang, o = {}) {
    const {
      lenMin = 20, lenMax = 90, widMin = 1.5, widMax = 6,
      colors = [HEX.inkMid], alphaMin = 0.05, alphaMax = 0.14,
      spread = 0.1, curve = 0.25, profile = 'brush', mode = 'source-over',
    } = o;
    const r = this.rng;
    for (let i = 0; i < n; i++) {
      this.stroke(
        r.range(0, this.w), r.range(0, this.h),
        ang + r.gauss(0, spread),
        r.range(lenMin, lenMax),
        r.range(widMin, widMax),
        {
          color: r.pick(colors),
          alpha: r.range(alphaMin, alphaMax),
          curve: r.gauss(0, curve),
          profile, mode,
        }
      );
    }
  }
}

function ceilPow(v) {
  return max(2, round(v));
}

// ---------------------------------------------------------------------------
// Shared surface routines. These are the "how do you paint X" recipes that more
// than one texture needs.
// ---------------------------------------------------------------------------

/**
 * Aggregate/granular surface: asphalt, gravel, sand, dirt. The grit is drawn as
 * little faceted polygons with a paired cool shadow, never as random pixels —
 * that pairing is what makes it read as chips of stone catching the sun.
 */
function granular(P, o) {
  const {
    count, rMin, rMax, lit, dark, alphaMin = 0.3, alphaMax = 0.7, sunAng = 0.9,
  } = o;
  const r = P.rng;
  for (let i = 0; i < count; i++) {
    const x = r.range(0, P.w), y = r.range(0, P.h);
    const rad = r.range(rMin, rMax);
    const n = r.int(3, 5);
    const rot = r.range(0, TAU);
    const p = [];
    for (let k = 0; k < n; k++) {
      const a = rot + (k / n) * TAU;
      const rr = rad * r.range(0.62, 1.15);
      p.push(x + cos(a) * rr, y + sin(a) * rr);
    }
    const a = r.range(alphaMin, alphaMax);
    // shadow first, offset away from the sun
    P.poly(p.map((v, k) => (k % 2 === 0 ? v + cos(sunAng + PI) * rad * 0.5 : v + sin(sunAng + PI) * rad * 0.5)),
      { color: r.pick(dark), alpha: a * 0.75, sharp: true });
    P.poly(p, { color: r.pick(lit), alpha: a, sharp: true });
  }
}

/**
 * Trowelled render / plaster. Long shallow arcs in alternating warm and cool
 * tints, then mottling, then hairline crazing.
 */
function plasterSurface(P, baseHex, o = {}) {
  const r = P.rng;
  const s = P.w / 512;
  // `wallCream` and `wallPink` are already near the top of the value scale, so
  // deriving the shade with `cooler()` alone (which only drops 5-7 points of
  // lightness) left a wall living entirely in the top eighth of the range: a
  // blank card. The shade rungs are now blended toward the shadow tint as well,
  // which both darkens them properly and rotates them into indigo — the hue
  // shift the art direction is built around.
  const lit = warmer(baseHex, 1.9);
  const shade = mixHex(cooler(baseHex, 1.5), HEX.shadowTint, 0.13);
  const deep = mixHex(cooler(baseHex, 2.6), HEX.shadowTint, 0.26);
  P.base(baseHex);

  // Broad tonal drift so a big wall never reads as one flat colour. These are
  // the largest marks on the surface and therefore the ones that survive to
  // the far mip levels — if they are too faint the wall goes flat at distance
  // no matter how much fine detail sits on top of it.
  for (let i = 0; i < 34; i++) {
    P.blob(r.range(0, P.w), r.range(0, P.h), r.range(60, 220) * s,
      r.chance(0.52) ? lit : shade, { alpha: r.range(0.16, 0.36), sy: r.range(0.6, 1.5), ang: r.range(0, PI) });
  }
  // Damp bloom and rain-wash staining: two or three cool, slightly green-grey
  // patches. Every rendered wall in a seaside town has these, and they are the
  // cheapest way to stop plaster reading as a fresh paint chip.
  for (let i = 0; i < 3; i++) {
    const cx = r.range(0, P.w), cy = r.range(0, P.h);
    const rad = r.range(70, 180) * s;
    const stain = mixHex(shade, r.chance(0.5) ? HEX.grassDeep : HEX.rockDeep, 0.28);
    P.blob(cx, cy, rad, stain, { alpha: r.range(0.12, 0.24), sy: r.range(0.8, 1.7), ang: r.range(0, PI) });
    // Streaks running down out of the patch — water has a direction.
    for (let k = 0; k < 14; k++) {
      P.stroke(cx + r.gauss(0, rad * 0.6), cy + r.gauss(0, rad * 0.3), PI / 2 + r.gauss(0, 0.07),
        r.range(40, 170) * s, r.range(4, 16) * s,
        { color: stain, alpha: r.range(0.05, 0.14), profile: 'tail', segs: 14 });
    }
  }

  // Trowel arcs. A plasterer sweeps in overlapping fans, so the strokes share a
  // heading but curve in alternating directions. These need to be *visible*:
  // a wall with no visible hand in it is the most obvious CG tell there is.
  for (let i = 0; i < 220; i++) {
    const ang = r.chance(0.5) ? r.gauss(0.35, 0.22) : r.gauss(PI - 0.35, 0.22);
    P.stroke(r.range(0, P.w), r.range(0, P.h), ang,
      r.range(60, 260) * s, r.range(8, 40) * s, {
        color: r.chance(0.5) ? lit : shade,
        alpha: r.range(0.07, 0.2),
        curve: r.gauss(0, 0.5),
        profile: 'chisel',
      });
  }
  // Skim-coat edges: the thin bright ridge left where one trowel pass overlapped
  // the last. This is the single most recognisable feature of hand-rendered wall.
  for (let i = 0; i < 40; i++) {
    const ang = r.chance(0.5) ? r.gauss(0.3, 0.18) : r.gauss(PI - 0.3, 0.18);
    const x = r.range(0, P.w), y = r.range(0, P.h);
    P.stroke(x, y, ang, r.range(80, 280) * s, r.range(2, 5) * s,
      { color: warmer(lit, 1.6), alpha: r.range(0.18, 0.4), curve: r.gauss(0, 0.4), profile: 'chisel' });
    P.stroke(x + 3 * s, y + 4 * s, ang, r.range(80, 280) * s, r.range(2.5, 6) * s,
      { color: deep, alpha: r.range(0.1, 0.24), curve: r.gauss(0, 0.4), profile: 'chisel' });
  }

  // Fine mottle — the sand in the render catching light.
  for (let i = 0; i < 700; i++) {
    const x = r.range(0, P.w), y = r.range(0, P.h);
    const rr = r.range(0.9, 3) * s;
    P.dab(x, y, rr, rr * r.range(0.6, 1.4), r.range(0, PI),
      { color: r.chance(0.5) ? warmer(lit, 1.8) : deep, alpha: r.range(0.1, 0.34), jag: 0.5 });
  }

  // Crazing: a few branching hairlines, brighter on one side (a real crack has
  // a lit lip and a dark interior).
  const cracks = o.cracks ?? 3;
  for (let i = 0; i < cracks; i++) {
    let x = r.range(0, P.w), y = r.range(0, P.h);
    let a = r.range(0, TAU);
    const pts = [x, y];
    const steps = r.int(9, 16);
    for (let k = 0; k < steps; k++) {
      a += r.gauss(0, 0.55);
      x += cos(a) * r.range(6, 20) * s;
      y += sin(a) * r.range(6, 20) * s;
      pts.push(x, y);
    }
    P.linePath(pts, r.range(0.9, 1.9) * s, { color: deep, alpha: r.range(0.35, 0.6) });
    P.linePath(pts.map((v, k) => (k % 2 === 0 ? v - 1.2 * s : v - 1.4 * s)),
      r.range(0.7, 1.3) * s, { color: warmer(lit, 2), alpha: 0.28 });
  }

  // One chipped patch showing the coarse coat beneath — the deliberate flaw.
  if (o.chip !== false) {
    const cx = r.range(0, P.w), cy = r.range(0, P.h);
    const rr = r.range(14, 40) * s;
    const p = [];
    for (let k = 0; k < 11; k++) {
      const a = (k / 11) * TAU;
      const q = rr * r.range(0.5, 1.25);
      p.push(cx + cos(a) * q, cy + sin(a) * q);
    }
    P.poly(p, { color: mixHex(deep, HEX.earth, 0.45), alpha: 0.7 });
    P.poly(p.map((v, k) => (k % 2 === 0 ? v + 1.5 * s : v + 2.5 * s)),
      { color: mixHex(baseHex, HEX.earthDeep, 0.3), alpha: 0.35 });
    for (let k = 0; k < 24; k++) {
      P.dab(cx + r.gauss(0, rr * 0.6), cy + r.gauss(0, rr * 0.6), r.range(1, 3) * s, r.range(1, 3) * s,
        r.range(0, PI), { color: r.chance(0.5) ? HEX.earth : deep, alpha: 0.4, jag: 0.6 });
    }
    // Lit lip along the top-left of the chip so it reads as depth.
    P.poly(p.map((v, k) => (k % 2 === 0 ? v - 1.2 * s : v - 1.8 * s)),
      { color: warmer(lit, 2.2), alpha: 0.3 });
  }
}

/**
 * A jittered lattice of cells (cobbles, bricks, tiles, plates). Calls
 * `cell(cx, cy, id, gx, gy, rW, rH)` for every cell of a periodic grid, so the
 * Painter's wrap makes it seamless.
 */
function latticeCells(P, cols, rows, cell, o = {}) {
  const { stagger = 0, jitter = 0.12 } = o;
  const cw = P.w / cols, ch = P.h / rows;
  for (let gy = 0; gy < rows; gy++) {
    const off = (gy % 2) * stagger * cw;
    for (let gx = 0; gx < cols; gx++) {
      const id = ((gx * 73856093) ^ (gy * 19349663)) >>> 0;
      const jx = (((id & 255) / 255) - 0.5) * jitter * cw;
      const jy = ((((id >> 8) & 255) / 255) - 0.5) * jitter * ch;
      cell(gx * cw + cw * 0.5 + off + jx, gy * ch + ch * 0.5 + jy, ((id >> 16) & 1023) / 1023, gx, gy, cw, ch);
    }
  }
}

/**
 * A wobbly rounded cell outline — the hand-drawn version of a rectangle.
 * `k` is the super-ellipse exponent: 3 is a pebble, 8 is a brick with a
 * slightly worn arris. Sampling density is raised near the corners so the
 * silhouette does not get cut off by the polygon approximation.
 */
function cellShape(rng, cx, cy, hw, hh, wob = 0.1, n = 14, k = 3.2) {
  const p = [];
  for (let i = 0; i < n; i++) {
    const t = (i / n) * TAU;
    const c = cos(t), s = sin(t);
    const ex = Math.sign(c) * pow(abs(c), 2 / k);
    const ey = Math.sign(s) * pow(abs(s), 2 / k);
    const j = 1 + rng.gauss(0, wob);
    p.push(cx + ex * hw * j, cy + ey * hh * j);
  }
  return p;
}

/** Wood: long grain lines, cathedral figure around knots, end-split. */
function woodGrain(P, o) {
  const { baseHex, ang = 0, lines = 90, knots = 2, span } = o;
  const r = P.rng;
  const s = P.w / 512;
  const lit = warmer(baseHex, 1.4);
  const shade = cooler(baseHex, 1.2);
  const deep = shiftHex(baseHex, -0.02, 1.15, -0.24);

  for (let i = 0; i < 18; i++) {
    P.blob(r.range(0, P.w), r.range(0, P.h), r.range(50, 180) * s,
      r.chance(0.5) ? lit : shade, { alpha: r.range(0.06, 0.14), sy: 0.35, ang });
  }
  // Grain lines: many long, very thin, gently wandering strokes.
  for (let i = 0; i < lines; i++) {
    const dark = r.chance(0.62);
    P.stroke(r.range(-40, P.w), r.range(0, P.h), ang + r.gauss(0, 0.035),
      r.range(span * 0.5, span * 1.4), r.range(0.7, 3.4) * s, {
        color: dark ? (r.chance(0.3) ? deep : shade) : lit,
        alpha: r.range(0.12, 0.34),
        curve: r.gauss(0, 0.12),
        wobble: 0.012,
        profile: 'nib',
        segs: 22,
      });
  }
  // Knots pull the grain around them.
  for (let i = 0; i < knots; i++) {
    const kx = r.range(0, P.w), ky = r.range(0, P.h);
    const kr = r.range(5, 13) * s;
    for (let k = 6; k >= 1; k--) {
      P.dab(kx, ky, kr * (0.5 + k * 0.28), kr * (0.35 + k * 0.2), ang,
        { color: k > 3 ? shade : deep, alpha: 0.2, jag: 0.22 });
    }
    P.dab(kx, ky, kr * 0.45, kr * 0.32, ang, { color: cooler(deep, 0.6), alpha: 0.75, jag: 0.2 });
    P.dab(kx - kr * 0.2, ky - kr * 0.2, kr * 0.2, kr * 0.13, ang, { color: lit, alpha: 0.3, jag: 0.3 });
  }
}

// ---------------------------------------------------------------------------
// Normal maps, derived by Sobel from a height canvas we drew ourselves.
// ---------------------------------------------------------------------------

/**
 * Height (luminance) → tangent-space normal. Sampling wraps, so the normal map
 * of a seamless height map is itself seamless. OpenGL convention (+Y up).
 */
export function normalFromHeight(src, strength = 2.0) {
  const w = src.width, h = src.height;
  const data = get2d(src).getImageData(0, 0, w, h).data;
  const out = makeCanvas(w, h);
  const og = get2d(out);
  const img = og.createImageData(w, h);
  const od = img.data;
  const H = (x, y) => {
    const xi = x < 0 ? x + w : x >= w ? x - w : x;
    const yi = y < 0 ? y + h : y >= h ? y - h : y;
    const i = (yi * w + xi) * 4;
    return (data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114) * (data[i + 3] / 255) / 255;
  };
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const dx = (H(x + 1, y - 1) + 2 * H(x + 1, y) + H(x + 1, y + 1))
        - (H(x - 1, y - 1) + 2 * H(x - 1, y) + H(x - 1, y + 1));
      const dy = (H(x - 1, y + 1) + 2 * H(x, y + 1) + H(x + 1, y + 1))
        - (H(x - 1, y - 1) + 2 * H(x, y - 1) + H(x + 1, y - 1));
      let nx = -dx * strength, ny = -dy * strength, nz = 1;
      const m = hypot(nx, ny, nz) || 1;
      const i = (y * w + x) * 4;
      od[i] = (nx / m * 0.5 + 0.5) * 255;
      od[i + 1] = (ny / m * 0.5 + 0.5) * 255;
      od[i + 2] = (nz / m * 0.5 + 0.5) * 255;
      od[i + 3] = 255;
    }
  }
  og.putImageData(img, 0, 0);
  return out;
}

/** Desaturate a colour canvas into a usable height field (fallback path). */
function heightFromColor(src) {
  const w = src.width, h = src.height;
  const out = makeCanvas(w, h);
  const og = get2d(out);
  og.drawImage(src, 0, 0);
  const img = og.getImageData(0, 0, w, h);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const v = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
    d[i] = d[i + 1] = d[i + 2] = v;
    d[i + 3] = 255;
  }
  og.putImageData(img, 0, 0);
  return out;
}

// ---------------------------------------------------------------------------
// THE RECIPES
//
// Each entry declares:
//   px     reference pixel size at the `high` tier (number or [w,h])
//   tile   how many world metres one tile covers (or tileXY for anisotropic)
//   clamp  true for sprites/decals/ramps that must not wrap
//   alpha  true if the canvas keeps transparency
//   data   true for non-colour data (ramps, normal maps) → NoColorSpace
//   draw(P, opts)     paint the colour/alpha map
//   height(P, opts)   optional greyscale height, used for `{normal:true}`
// ---------------------------------------------------------------------------

const RECIPES = {

  // === ROAD =================================================================

  /**
   * Fresh-ish asphalt. Cool violet-grey base (never neutral grey — neutral grey
   * is the fastest way to make a frame look like untextured CG), aggregate chips
   * with paired warm-lit / cool-shadow facets, sweeps of tyre polish along the
   * travel direction, and one tar repair patch as the deliberate irregularity.
   */
  asphalt: {
    px: 1024, tile: 4,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Slightly desaturated from the palette's asphalt: a whole road of the raw
      // value reads as purple. The violet stays in the shadows, not the base.
      const base = shiftHex(HEX.asphalt, 0.008, 0.72, -0.015);
      P.base(base);

      // Broad tonal patchwork: sun-bleached areas vs. shaded, oil-darkened ones.
      // Kept small and numerous — one big distinctive blotch is the fastest way
      // to make a tiled surface announce its tile size.
      for (let i = 0; i < 40; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(50, 170) * s,
          r.chance(0.5) ? warmer(HEX.asphaltWorn, 0.8) : cooler(HEX.asphaltDark, 0.5),
          { alpha: r.range(0.06, 0.16), sy: r.range(0.5, 1.6), ang: r.gauss(0, 0.3) });
      }

      // Directional polish from traffic — long, wide, almost invisible strokes.
      P.grain(200, 0, {
        lenMin: 90 * s, lenMax: 420 * s, widMin: 5 * s, widMax: 26 * s,
        colors: [HEX.asphaltWorn, cooler(HEX.asphalt, 1.1), warmer(HEX.asphaltWorn, 1.3)],
        alphaMin: 0.05, alphaMax: 0.13, spread: 0.06, curve: 0.12, profile: 'chisel',
      });

      // Aggregate. Density scales with area so grit stays the same physical size.
      granular(P, {
        count: round(1400 * s * s), rMin: 1.3 * s, rMax: 5.2 * s,
        lit: [mixHex(HEX.rock, HEX.asphaltWorn, 0.35), warmer(HEX.asphaltWorn, 1.6), mixHex(HEX.curb, HEX.asphaltWorn, 0.45)],
        dark: [HEX.asphaltDark, cooler(HEX.asphaltDark, 1.2), mixHex(HEX.asphaltDark, HEX.shadowTint, 0.5)],
        alphaMin: 0.3, alphaMax: 0.8,
      });

      // Tar-sealed repairs: several small, soft-edged, low-contrast ones rather
      // than a single hero patch, so nothing pops at 4 m intervals.
      for (let i = 0; i < 4; i++) {
        const px0 = r.range(0, P.w), py0 = r.range(0, P.h);
        const pw = r.range(34, 80) * s, ph = r.range(18, 42) * s;
        const patch = [];
        for (let k = 0; k < 16; k++) {
          const a = (k / 16) * TAU;
          patch.push(px0 + cos(a) * pw * r.range(0.7, 1.1), py0 + sin(a) * ph * r.range(0.65, 1.2));
        }
        P.poly(patch, { color: shiftHex(HEX.asphaltDark, -0.01, 0.9, -0.02), alpha: r.range(0.1, 0.18) });
        for (let k = 0; k < 26; k++) {
          P.stroke(px0 + r.gauss(0, pw * 0.5), py0 + r.gauss(0, ph * 0.5), r.gauss(0, 0.25),
            r.range(20, 80) * s, r.range(3, 11) * s,
            { color: r.chance(0.4) ? HEX.asphaltWorn : cooler(HEX.asphaltDark, 1.2), alpha: r.range(0.05, 0.12), profile: 'chisel' });
        }
      }
      // Ribbons of crack sealant — the black snakes every real road has.
      for (let i = 0; i < 3; i++) {
        let x = r.range(0, P.w), y = r.range(0, P.h), a = r.gauss(0, 1.4);
        const pts = [x, y];
        for (let k = 0; k < r.int(8, 14); k++) {
          a += r.gauss(0, 0.45);
          x += cos(a) * r.range(20, 50) * s;
          y += sin(a) * r.range(20, 50) * s;
          pts.push(x, y);
        }
        P.linePath(pts, r.range(4, 9) * s, { color: shiftHex(HEX.asphaltDark, -0.01, 1.0, -0.05), alpha: 0.4 });
      }

      // Cracks: dark interior, warm lit lip on the sun side.
      for (let i = 0; i < 5; i++) {
        let x = r.range(0, P.w), y = r.range(0, P.h), a = r.range(0, TAU);
        const pts = [x, y];
        for (let k = 0; k < r.int(10, 20); k++) {
          a += r.gauss(0, 0.6);
          x += cos(a) * r.range(10, 34) * s;
          y += sin(a) * r.range(10, 34) * s;
          pts.push(x, y);
        }
        P.linePath(pts, r.range(1.2, 3) * s, { color: mixHex(HEX.asphaltDark, HEX.shadowTint, 0.5), alpha: 0.6 });
        P.linePath(pts.map((v, k) => (k % 2 === 0 ? v - 1.6 * s : v - 2 * s)), 1.3 * s,
          { color: warmer(HEX.asphaltWorn, 1.8), alpha: 0.28 });
      }

      // Final unifying scumble + gouache flattening.
      P.grain(90, 0, {
        lenMin: 40 * s, lenMax: 150 * s, widMin: 2 * s, widMax: 9 * s,
        colors: [mixHex(HEX.asphaltWorn, HEX.curb, 0.4)],
        alphaMin: 0.04, alphaMax: 0.1, spread: 0.05, profile: 'brush',
      });
      P.soften(0.8 * s, 0.28);
      P.quantize(18, 0.3);
    },
    height(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#6f6f6f');
      granular(P, {
        count: round(1500 * s * s), rMin: 1.1 * s, rMax: 4.6 * s,
        lit: ['#a8a8a8', '#c0c0c0'], dark: ['#4e4e4e', '#5c5c5c'],
        alphaMin: 0.3, alphaMax: 0.8,
      });
      for (let i = 0; i < 4; i++) {
        let x = r.range(0, P.w), y = r.range(0, P.h), a = r.range(0, TAU);
        const pts = [x, y];
        for (let k = 0; k < 14; k++) {
          a += r.gauss(0, 0.6);
          x += cos(a) * r.range(10, 34) * s;
          y += sin(a) * r.range(10, 34) * s;
          pts.push(x, y);
        }
        P.linePath(pts, 2.4 * s, { color: '#303030', alpha: 0.8 });
      }
      P.soften(1.2 * s, 0.6);
    },
  },

  /**
   * Worn asphalt for the middle of old streets: lighter, two polished wheel
   * tracks, patch quilting, and an oil stain at the centre.
   */
  asphaltWorn: {
    px: 1024, tile: 4,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(shiftHex(mixHex(HEX.asphaltWorn, HEX.asphalt, 0.35), 0.008, 0.7, 0));

      for (let i = 0; i < 40; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(45, 160) * s,
          r.chance(0.55) ? warmer(HEX.asphaltWorn, 1.3) : cooler(HEX.asphalt, 0.8),
          { alpha: r.range(0.07, 0.17), sy: r.range(0.4, 1.4) });
      }

      // Two polished wheel bands: bleached and smoother than the rest.
      for (const band of [0.28, 0.72]) {
        const by = band * P.h;
        for (let i = 0; i < 110; i++) {
          P.stroke(r.range(0, P.w), by + r.gauss(0, P.h * 0.055), r.gauss(0, 0.03),
            r.range(120, 480) * s, r.range(8, 30) * s, {
              color: r.chance(0.6) ? mixHex(HEX.asphaltWorn, HEX.curb, 0.32) : warmer(HEX.asphaltWorn, 1.5),
              alpha: r.range(0.05, 0.13), profile: 'chisel', curve: r.gauss(0, 0.06),
            });
        }
      }

      granular(P, {
        count: round(1700 * s * s), rMin: 1 * s, rMax: 4.2 * s,
        lit: [mixHex(HEX.rock, HEX.curb, 0.45), warmer(HEX.asphaltWorn, 1.5), HEX.curb],
        dark: [HEX.asphaltDark, mixHex(HEX.asphaltDark, HEX.shadowTint, 0.4)],
        alphaMin: 0.2, alphaMax: 0.55,
      });

      // Quilt of old repairs. Real saw-cut patches have straight-ish edges and
      // only a slight tonal difference; the earlier version's outlined blobs read
      // as cells under a microscope.
      for (let i = 0; i < 4; i++) {
        const cx = r.range(0, P.w), cy = r.range(0, P.h);
        const pw = r.range(60, 150) * s, ph = r.range(40, 110) * s;
        const p = [];
        for (let k = 0; k < 4; k++) {
          const sx = k === 0 || k === 3 ? -1 : 1;
          const sy = k < 2 ? -1 : 1;
          p.push(cx + sx * pw * r.range(0.9, 1.05), cy + sy * ph * r.range(0.9, 1.05));
        }
        P.poly(p, { color: r.pick([cooler(HEX.asphalt, 1.1), warmer(HEX.asphalt, 0.6), HEX.asphaltDark]), alpha: r.range(0.08, 0.15) });
        // Sealed joint around the patch, drawn as a wandering ribbon not a rect.
        for (let e = 0; e < 4; e++) {
          const a1 = e * 2, a2 = ((e + 1) % 4) * 2;
          const pts = [];
          for (let k = 0; k <= 6; k++) {
            const t = k / 6;
            pts.push(p[a1] + (p[a2] - p[a1]) * t + r.gauss(0, 2 * s),
              p[a1 + 1] + (p[a2 + 1] - p[a1 + 1]) * t + r.gauss(0, 2 * s));
          }
          P.linePath(pts, r.range(2.5, 5) * s, { color: shiftHex(HEX.asphaltDark, 0, 0.95, -0.05), alpha: 0.16 });
        }
      }

      // Oil stain — cool, saturated, with a rainbow-ish violet edge.
      const ox = r.range(0, P.w), oy = r.range(0, P.h);
      P.blob(ox, oy, r.range(24, 50) * s, shiftHex(HEX.asphaltDark, -0.02, 1.3, -0.1), { alpha: 0.42, sy: 0.7 });
      P.blob(ox, oy, r.range(30, 66) * s, HEX.popViolet, { alpha: 0.08, sy: 0.7 });
      for (let k = 0; k < 22; k++) {
        P.dab(ox + r.gauss(0, 28 * s), oy + r.gauss(0, 20 * s), r.range(2, 6) * s, r.range(1.5, 4.5) * s,
          r.range(0, PI), { color: cooler(HEX.asphaltDark, 1.4), alpha: 0.2, jag: 0.5 });
      }

      P.grain(110, 0, {
        lenMin: 50 * s, lenMax: 200 * s, widMin: 2 * s, widMax: 8 * s,
        colors: [mixHex(HEX.curb, HEX.asphaltWorn, 0.5)], alphaMin: 0.04, alphaMax: 0.11, spread: 0.05,
      });
      P.soften(0.8 * s, 0.28);
      P.quantize(18, 0.3);
    },
  },

  /**
   * Dashed lane line. The tile is 1 m across × 8 m along the road: 3 m of paint
   * then 5 m of gap, so callers repeat it along V only. Painted, not printed —
   * chipped edges, thin spots, and a faint bleed where the paint soaked in.
   */
  roadLineDash: {
    px: [128, 1024], tileXY: [1, 8], alpha: true,
    draw(P) {
      const r = P.rng;
      const cx = P.w * 0.5;
      const halfW = P.w * 0.24;
      const y0 = P.h * 0.0625;   // 0.5 m
      const y1 = P.h * 0.4375;   // 3.5 m
      paintedStripe(P, cx, y0, y1, halfW, HEX.roadLine, r);
    },
  },

  /** Continuous edge/centre line. Tile is 1 m × 4 m. */
  roadLineSolid: {
    px: [128, 512], tileXY: [1, 4], alpha: true,
    draw(P, o) {
      const r = P.rng;
      paintedStripe(P, P.w * 0.5, -P.h * 0.1, P.h * 1.1, P.w * 0.24,
        o && o.warn ? HEX.roadLineWarn : HEX.roadLine, r);
    },
  },

  /**
   * Zebra crossing: four painted bars per 4 m tile, each one an independent
   * brush job with different wear so the crossing never looks stamped.
   */
  crosswalk: {
    px: 512, tile: 4, alpha: true,
    draw(P) {
      const r = P.rng;
      const bars = 4;
      for (let i = 0; i < bars; i++) {
        const cx = (i + 0.5) * (P.w / bars);
        paintedStripe(P, cx, -P.h * 0.08, P.h * 1.08, P.w / bars * 0.3, HEX.roadLine, r, 1.35);
      }
    },
  },

  /**
   * Compacted dirt/gravel road. Warm earth, two darker compacted ruts, loose
   * stones thrown to the crown, dried mud crazing.
   */
  dirtRoad: {
    px: 1024, tile: 5,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Sun-baked track: much lighter than raw earth. Dust bleaches everything.
      P.base(mixHex(HEX.dirtRoad, HEX.sand, 0.38));

      for (let i = 0; i < 36; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(55, 200) * s,
          r.pick([mixHex(HEX.sand, HEX.paper, 0.3), warmer(HEX.dirtRoad, 1.4), HEX.dirtRoad, cooler(HEX.earth, 0.6)]),
          { alpha: r.range(0.07, 0.18), sy: r.range(0.35, 1.2) });
      }

      // Ruts, drawn as many overlapping drags rather than one dark band.
      for (const band of [0.3, 0.7]) {
        const by = band * P.h;
        // Short, broken drags rather than tile-long strokes: continuous bands
        // turn the tile into corduroy the moment it repeats.
        for (let i = 0; i < 130; i++) {
          P.stroke(r.range(0, P.w), by + r.gauss(0, P.h * 0.07), r.gauss(0, 0.09),
            r.range(40, 190) * s, r.range(5, 18) * s, {
              color: r.chance(0.7) ? shiftHex(HEX.dirtRoad, -0.008, 1.02, -0.07) : mixHex(HEX.earth, HEX.dirtRoad, 0.5),
              alpha: r.range(0.05, 0.12), profile: 'brush', curve: r.gauss(0, 0.2),
            });
        }
        // A bright crown of dry dust between the ruts.
        for (let i = 0; i < 70; i++) {
          P.stroke(r.range(0, P.w), by + (band < 0.5 ? -1 : 1) * P.h * 0.12 + r.gauss(0, P.h * 0.05),
            r.gauss(0, 0.1), r.range(40, 170) * s, r.range(4, 15) * s,
            { color: r.chance(0.5) ? mixHex(HEX.sand, HEX.paper, 0.35) : mixHex(HEX.sand, HEX.dirtRoad, 0.3), alpha: r.range(0.06, 0.16), profile: 'brush', curve: r.gauss(0, 0.25) });
        }
      }

      granular(P, {
        count: round(800 * s * s), rMin: 1.6 * s, rMax: 6 * s,
        lit: [mixHex(HEX.sand, HEX.dirtRoad, 0.25), warmer(HEX.rock, 1.4), mixHex(HEX.sand, HEX.rock, 0.4)],
        dark: [mixHex(HEX.earthDeep, HEX.dirtRoad, 0.45), cooler(HEX.earth, 1.0), mixHex(HEX.earth, HEX.shadowTint, 0.25)],
        alphaMin: 0.18, alphaMax: 0.5,
      });

      // Dried mud crazing — polygonal, following a coarse cell pattern.
      for (let i = 0; i < 90; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const w2 = worley2(x / (46 * s), y / (46 * s));
        if (w2.f2 - w2.f1 > 0.22) continue;    // only draw near cell boundaries
        P.stroke(x, y, r.range(0, TAU), r.range(10, 40) * s, r.range(1, 2.4) * s,
          { color: mixHex(HEX.earthDeep, HEX.shadowTint, 0.3), alpha: r.range(0.2, 0.42), profile: 'nib', wobble: 0.05 });
      }

      // Tufts of dry grass surviving at the very edges of the wheel tracks.
      for (let i = 0; i < 26; i++) {
        const x = r.range(0, P.w);
        const y = r.chance(0.5) ? r.range(0, P.h * 0.14) : r.range(P.h * 0.86, P.h);
        for (let k = 0; k < 7; k++) {
          P.stroke(x + r.gauss(0, 4 * s), y + r.gauss(0, 4 * s), -PI / 2 + r.gauss(0, 0.7),
            r.range(6, 16) * s, r.range(1, 2.2) * s,
            { color: r.pick([HEX.grassDry, HEX.grassMid, warmer(HEX.grassDry, 1.2)]), alpha: r.range(0.35, 0.7), profile: 'tail', curve: r.gauss(0, 0.5) });
        }
      }

      P.soften(1.1 * s, 0.35);
      P.quantize(14, 0.45);
    },
    height(P) {
      const s = P.w / 512;
      P.base('#787878');
      granular(P, {
        count: round(900 * s * s), rMin: 1.4 * s, rMax: 5.5 * s,
        lit: ['#b4b4b4', '#cccccc'], dark: ['#4a4a4a'], alphaMin: 0.3, alphaMax: 0.85,
      });
      for (const band of [0.3, 0.7]) {
        for (let i = 0; i < 40; i++) {
          P.stroke(P.rng.range(0, P.w), band * P.h + P.rng.gauss(0, P.h * 0.05), 0,
            P.rng.range(200, 500) * s, P.rng.range(10, 30) * s, { color: '#5a5a5a', alpha: 0.1, profile: 'chisel' });
        }
      }
      P.soften(1.4 * s, 0.6);
    },
  },

  /**
   * Setts / cobbles. Each stone is an individually painted super-ellipse with
   * its own hue (some ochre, some violet-grey, some faintly green), lit from the
   * upper-left, with sandy mortar, moss in two joints, and one missing stone.
   */
  cobble: {
    px: 1024, tile: 3,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cols = 7, rows = 7;
      // Mortar bed first: cool, sandy, darker than any stone.
      P.base(mixHex(HEX.rockDeep, HEX.earthDeep, 0.18));
      for (let i = 0; i < 240; i++) {
        P.dab(r.range(0, P.w), r.range(0, P.h), r.range(1.5, 5) * s, r.range(1.5, 5) * s, r.range(0, PI),
          { color: r.pick([HEX.sand, HEX.earth, HEX.rock]), alpha: r.range(0.12, 0.3), jag: 0.6 });
      }

      const missing = { gx: r.int(0, cols - 1), gy: r.int(0, rows - 1) };
      const mossy = [{ gx: r.int(0, cols - 1), gy: r.int(0, rows - 1) }, { gx: r.int(0, cols - 1), gy: r.int(0, rows - 1) }];

      latticeCells(P, cols, rows, (cx, cy, id, gx, gy, cw, ch) => {
        if (gx === missing.gx && gy === missing.gy) {
          // The hole: earth, a couple of loose chips, a cool cast shadow.
          P.dab(cx, cy, cw * 0.42, ch * 0.42, 0, { color: mixHex(HEX.earthDeep, HEX.shadowTint, 0.35), alpha: 0.9, jag: 0.28 });
          P.dab(cx + cw * 0.05, cy + ch * 0.08, cw * 0.3, ch * 0.28, 0, { color: HEX.earth, alpha: 0.7, jag: 0.4 });
          for (let k = 0; k < 10; k++) {
            P.dab(cx + r.gauss(0, cw * 0.22), cy + r.gauss(0, ch * 0.22), r.range(1.5, 4) * s, r.range(1.5, 4) * s,
              r.range(0, PI), { color: r.pick([HEX.rock, HEX.sand]), alpha: 0.5, jag: 0.5 });
          }
          return;
        }
        // Stone body. Hue depends on the cell id so a stone is one colour but
        // the plaza as a whole has three or four families of stone in it.
        const family = id < 0.34 ? HEX.rock : id < 0.62 ? mixHex(HEX.rock, HEX.cliffWarm, 0.5)
          : id < 0.85 ? mixHex(HEX.rock, HEX.grassDeep, 0.22) : mixHex(HEX.rock, HEX.wallOchre, 0.45);
        const stone = shiftHex(family, r.gauss(0, 0.012), r.range(0.85, 1.2), r.gauss(0, 0.04));
        // Real setts are cut from what the quarry gave: some square, some long,
        // a few small squeezed in. Uniform ovals read as a bubble-wrap texture.
        const elong = id > 0.8 ? r.range(1.25, 1.6) : id < 0.14 ? r.range(0.65, 0.8) : r.range(0.9, 1.08);
        const scale = r.range(0.86, 1.0);
        const hw = cw * 0.46 * scale * elong, hh = ch * 0.46 * scale / elong;
        const shape = cellShape(r, cx, cy, hw, hh, 0.06, 16, r.range(3, 5));

        // Cast shadow into the joint, down-right.
        P.poly(shape.map((v, k) => (k % 2 === 0 ? v + 2.6 * s : v + 3.2 * s)),
          { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.5), alpha: 0.75 });

        P.polyGrad(shape, (g, x0, y0, x1, y1) => {
          const grad = g.createLinearGradient(x0, y0, x1, y1);
          grad.addColorStop(0, warmer(stone, 1.5));
          grad.addColorStop(0.45, stone);
          grad.addColorStop(1, cooler(stone, 1.5));
          return grad;
        });

        // Chisel/wear texture across the top face, all running one way per stone.
        const grainAng = r.range(0, TAU);
        for (let k = 0; k < 16; k++) {
          P.stroke(cx + r.gauss(0, hw * 0.5), cy + r.gauss(0, hh * 0.5), grainAng + r.gauss(0, 0.25),
            r.range(hw * 0.4, hw * 1.4), r.range(1.4, 4.5) * s,
            { color: r.chance(0.5) ? warmer(stone, 2.2) : cooler(stone, 1.8), alpha: r.range(0.1, 0.26), profile: 'brush' });
        }
        // Polished crown highlight — where boots and tyres wore the stone bright.
        P.dab(cx - hw * 0.15, cy - hh * 0.2, hw * 0.5, hh * 0.36, grainAng,
          { color: warmer(stone, 2.6), alpha: 0.2, jag: 0.25 });
        // Dark bevel on the lower-right edge.
        P.linePath(shape.slice(shape.length / 2).concat([shape[0], shape[1]]), 2.2 * s,
          { color: cooler(stone, 2.4), alpha: 0.4 });

        if (mossy.some((m) => m.gx === gx && m.gy === gy)) {
          for (let k = 0; k < 22; k++) {
            const a = r.range(0, TAU);
            P.dab(cx + cos(a) * hw * r.range(0.85, 1.15), cy + sin(a) * hh * r.range(0.85, 1.15),
              r.range(2, 6) * s, r.range(2, 5) * s, r.range(0, PI),
              { color: r.pick([HEX.grassDeep, HEX.leafDeep, HEX.grassMid]), alpha: r.range(0.3, 0.6), jag: 0.7 });
          }
        }
      }, { stagger: 0.5, jitter: 0.16 });

      // A wet-looking sheen sweeping across the plaza, and puddle staining.
      P.blob(P.w * r.range(0.2, 0.8), P.h * r.range(0.2, 0.8), P.w * 0.35,
        cooler(HEX.rockDeep, 1.2), { alpha: 0.1, sy: 0.6, ang: 0.4 });
      P.soften(0.9 * s, 0.3);
      P.quantize(18, 0.35);
    },
    height(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#2e2e2e');
      latticeCells(P, 7, 7, (cx, cy, id, gx, gy, cw, ch) => {
        const shape = cellShape(r, cx, cy, cw * 0.44, ch * 0.44, 0.05);
        P.polyGrad(shape, (g) => {
          const grad = g.createRadialGradient(cx, cy, cw * 0.05, cx, cy, cw * 0.5);
          grad.addColorStop(0, '#e8e8e8');
          grad.addColorStop(0.7, '#c0c0c0');
          grad.addColorStop(1, '#6a6a6a');
          return grad;
        });
      }, { stagger: 0.5, jitter: 0.16 });
      P.soften(1.6 * s, 0.7);
    },
    normalStrength: 2.6,
  },

  /** Loose gravel / quarry chippings. Bigger, sharper, more warm ochre. */
  gravel: {
    px: 512, tile: 2,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(mixHex(HEX.rockDeep, HEX.earthDeep, 0.5));
      for (let i = 0; i < 20; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(50, 170) * s,
          r.pick([HEX.earth, HEX.rock, HEX.sand, HEX.rockDeep]), { alpha: r.range(0.08, 0.18), sy: r.range(0.6, 1.4) });
      }
      // Three passes of stones, biggest first — so small chips settle between.
      // Density is high on purpose: loose chippings cover the ground completely,
      // and a sparse scatter reads as "pebbles on mud" instead.
      for (const pass of [{ n: 420, a: 11, b: 22, al: 1 }, { n: 700, a: 6, b: 12, al: 0.98 }, { n: 1000, a: 2.6, b: 6.5, al: 0.9 }]) {
        for (let i = 0; i < pass.n * s * s; i++) {
          const x = r.range(0, P.w), y = r.range(0, P.h);
          const rad = r.range(pass.a, pass.b) * s;
          const n = r.int(4, 6), rot = r.range(0, TAU);
          const p = [];
          for (let k = 0; k < n; k++) {
            const a = rot + (k / n) * TAU;
            const q = rad * r.range(0.6, 1.2);
            p.push(x + cos(a) * q, y + sin(a) * q * 0.82);
          }
          const stone = r.pick([HEX.rock, mixHex(HEX.rock, HEX.cliffWarm, 0.5), mixHex(HEX.rock, HEX.rockDeep, 0.5), warmer(HEX.sand, -0.4)]);
          P.poly(p.map((v, k) => (k % 2 === 0 ? v + rad * 0.3 : v + rad * 0.4)),
            { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.45), alpha: pass.al * 0.8, sharp: true });
          P.polyGrad(p, (g, x0, y0, x1, y1) => {
            const grad = g.createLinearGradient(x0, y0, x1, y1);
            grad.addColorStop(0, warmer(stone, 1.8));
            grad.addColorStop(1, cooler(stone, 1.6));
            return grad;
          }, { alpha: pass.al, sharp: true });
          // one bright facet
          P.poly([x - rad * 0.4, y - rad * 0.3, x + rad * 0.1, y - rad * 0.45, x + rad * 0.2, y - rad * 0.05, x - rad * 0.25, y + rad * 0.05],
            { color: warmer(stone, 3), alpha: 0.3, sharp: true });
        }
      }
      P.soften(0.8 * s, 0.3);
      P.quantize(16, 0.35);
    },
  },

  // === NATURAL GROUND ======================================================

  /**
   * Grass seen from above, painted the way Oga paints a meadow: clumps of short
   * radiating strokes in three greens, cool violet gaps between the clumps, dry
   * ochre patches, and a scatter of tiny flowers for the pop-colour accent.
   */
  grassPainted: {
    px: 1024, tile: 4,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(HEX.grassDeep);

      // Underpainting: cool shadow pools and warm sunlit sweeps.
      for (let i = 0; i < 36; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(60, 240) * s,
          r.pick([HEX.grassMid, HEX.grassLit, HEX.leafShadow, HEX.grassDry, HEX.leafDeep]),
          { alpha: r.range(0.08, 0.2), sy: r.range(0.5, 1.5), ang: r.range(0, PI) });
      }

      // Clumps. Each clump has a centre, its own green, and strokes fanning out.
      const clumps = round(190 * s * s);
      for (let i = 0; i < clumps; i++) {
        const cx = r.range(0, P.w), cy = r.range(0, P.h);
        const rad = r.range(14, 44) * s;
        const tone = r.next();
        const light = tone > 0.72;
        const dry = tone < 0.12;
        const cLit = dry ? HEX.grassDry : light ? HEX.grassLit : HEX.grassMid;
        const cShade = dry ? mixHex(HEX.grassDry, HEX.earth, 0.4) : light ? HEX.grassMid : HEX.grassDeep;
        // cool shadow under the clump first
        P.dab(cx + 2.5 * s, cy + 3.5 * s, rad * 0.9, rad * 0.7, 0,
          { color: mixHex(HEX.leafShadow, HEX.shadowTint, 0.3), alpha: 0.2, jag: 0.5 });
        const fan = r.range(0, TAU);
        const nb = r.int(9, 18);
        for (let k = 0; k < nb; k++) {
          const a = fan + r.gauss(0, 1.1);
          const len = rad * r.range(0.5, 1.25);
          P.stroke(cx + r.gauss(0, rad * 0.35), cy + r.gauss(0, rad * 0.35), a, len,
            r.range(1.6, 4.6) * s, {
              color: r.chance(0.42) ? cLit : cShade,
              alpha: r.range(0.45, 0.85), profile: 'tail', curve: r.gauss(0, 0.45),
            });
        }
        // A couple of bright tips catching the sun on the sun-facing side.
        for (let k = 0; k < 4; k++) {
          const a = fan + r.gauss(-0.9, 0.5);
          P.stroke(cx + r.gauss(0, rad * 0.3), cy + r.gauss(0, rad * 0.3), a, rad * r.range(0.35, 0.8),
            r.range(1.2, 2.8) * s, { color: warmer(HEX.grassLit, 1.4), alpha: r.range(0.3, 0.6), profile: 'tail', curve: r.gauss(0, 0.4) });
        }
      }

      // Bare earth showing through in two or three spots.
      for (let i = 0; i < 3; i++) {
        const cx = r.range(0, P.w), cy = r.range(0, P.h);
        const rad = r.range(20, 55) * s;
        P.dab(cx, cy, rad, rad * r.range(0.6, 1), r.range(0, PI),
          { color: mixHex(HEX.earth, HEX.grassDry, 0.35), alpha: 0.55, jag: 0.45 });
        for (let k = 0; k < 30; k++) {
          P.dab(cx + r.gauss(0, rad * 0.7), cy + r.gauss(0, rad * 0.7), r.range(1.5, 4) * s, r.range(1.5, 4) * s,
            r.range(0, PI), { color: r.pick([HEX.earthDeep, HEX.earth, HEX.grassDry]), alpha: 0.3, jag: 0.6 });
        }
      }

      // Flowers — three or four tiny pops of complementary colour. Restraint is
      // what keeps this from looking like confetti.
      for (let i = 0; i < round(26 * s * s); i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const c = r.pick([HEX.blossom, HEX.popYellow, HEX.paper, HEX.popMagenta]);
        const rad = r.range(1.6, 3.4) * s;
        P.dab(x + 1.2 * s, y + 1.4 * s, rad, rad, 0, { color: HEX.leafShadow, alpha: 0.25, jag: 0.3 });
        for (let k = 0; k < 5; k++) {
          const a = (k / 5) * TAU + r.range(0, 1);
          P.dab(x + cos(a) * rad * 0.7, y + sin(a) * rad * 0.7, rad * 0.6, rad * 0.5, a, { color: c, alpha: 0.85, jag: 0.3 });
        }
        P.dab(x, y, rad * 0.35, rad * 0.35, 0, { color: HEX.popYellow, alpha: 0.9 });
      }

      P.soften(0.9 * s, 0.28);
      P.quantize(14, 0.4);
    },
  },

  /**
   * A card of grass blades for instanced tall grass. Blades rise from the bottom
   * edge, tapering, with warm tips and cool bases — so a field of these already
   * has vertical light gradation before the shader does anything.
   */
  grassBlade: {
    px: 256, tile: 0.5, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng, s = P.w / 256;
      const n = 15;
      for (let i = 0; i < n; i++) {
        const x = ((i + 0.5) / n) * P.w + r.gauss(0, 4 * s);
        const h = P.h * r.range(0.55, 0.98);
        const lean = r.gauss(0, 0.4);
        const base = r.chance(0.35) ? HEX.grassDeep : r.chance(0.5) ? HEX.grassMid : HEX.leafDeep;
        const tip = r.chance(0.25) ? HEX.grassDry : HEX.grassLit;
        const pts = [];
        const segs = 10;
        for (let k = 0; k <= segs; k++) {
          const t = k / segs;
          pts.push(x + lean * t * t * P.w * 0.22, P.h - t * h);
        }
        // Dark side of the blade, offset a hair, then the lit face on top.
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v + 1.6 * s : v)), r.range(4, 9) * s,
          { color: cooler(base, 1.2), alpha: 0.95, profile: 'tail' });
        P.ribbon(pts, r.range(3, 7) * s, { color: base, alpha: 0.98, profile: 'tail' });
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v - 0.8 * s : v)), r.range(1.4, 3) * s,
          { color: tip, alpha: 0.7, profile: 'head' });
      }
      // A couple of seed heads for silhouette interest.
      for (let i = 0; i < 3; i++) {
        const x = r.range(P.w * 0.15, P.w * 0.85);
        const y = r.range(P.h * 0.08, P.h * 0.3);
        for (let k = 0; k < 9; k++) {
          P.dab(x + r.gauss(0, 3 * s), y + k * 2.2 * s, r.range(1.6, 3) * s, r.range(2.4, 4.2) * s,
            r.gauss(0, 0.4), { color: r.chance(0.5) ? HEX.grassDry : warmer(HEX.grassDry, 1.3), alpha: 0.85, jag: 0.3 });
        }
      }
    },
  },

  /** Beach sand: cream, wind ripples as long shallow arcs, shells, damp patch. */
  sand: {
    px: 512, tile: 4,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(HEX.sand);
      for (let i = 0; i < 24; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(60, 220) * s,
          r.pick([warmer(HEX.sand, 1.3), cooler(HEX.sand, 0.9), mixHex(HEX.sand, HEX.earth, 0.3), HEX.paper]),
          { alpha: r.range(0.07, 0.16), sy: r.range(0.4, 1.3) });
      }
      // Ripples: pairs of strokes, cool trough then warm crest just above it.
      const ripples = round(55 * s);
      for (let i = 0; i < ripples; i++) {
        const y = r.range(0, P.h);
        const x = r.range(-60, P.w);
        const ang = r.gauss(0.12, 0.14);
        const len = r.range(120, 420) * s;
        const w = r.range(6, 18) * s;
        // Trough then crest: sand ripples are only legible as a *pair* of a cool
        // shadow band and the warm lit lip immediately above it.
        P.stroke(x, y, ang, len, w, { color: cooler(HEX.sand, 1.6), alpha: r.range(0.14, 0.3), curve: r.gauss(0, 0.35), profile: 'chisel', segs: 18 });
        P.stroke(x, y - w * 0.85, ang, len * 0.95, w * 0.75, { color: warmer(HEX.sand, 2.2), alpha: r.range(0.16, 0.34), curve: r.gauss(0, 0.35), profile: 'chisel', segs: 18 });
      }
      // Grains: sparse, bright, tiny — sand sparkles, it isn't muddy.
      granular(P, {
        count: round(700 * s * s), rMin: 0.8 * s, rMax: 2.4 * s,
        lit: [HEX.paper, warmer(HEX.sand, 2), HEX.cloudLit],
        dark: [mixHex(HEX.earth, HEX.sand, 0.5), cooler(HEX.sand, 1.8)],
        alphaMin: 0.15, alphaMax: 0.4,
      });
      // Damp patch, cooler and more saturated.
      P.blob(r.range(0, P.w), r.range(0, P.h), r.range(90, 190) * s,
        mixHex(HEX.sand, HEX.waterMid, 0.28), { alpha: 0.2, sy: 0.65, ang: 0.3 });
      // Shells and pebbles.
      for (let i = 0; i < 16; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const rad = r.range(2.5, 6) * s;
        P.dab(x + 1.2 * s, y + 1.6 * s, rad, rad * 0.7, 0, { color: mixHex(HEX.earth, HEX.shadowTint, 0.3), alpha: 0.3, jag: 0.3 });
        P.dab(x, y, rad, rad * 0.7, r.range(0, PI), { color: r.pick([HEX.paper, HEX.blossom, HEX.cloudMid, warmer(HEX.rock, 1.5)]), alpha: 0.75, jag: 0.35 });
        for (let k = 0; k < 4; k++) {
          P.stroke(x - rad * 0.6, y, r.range(-0.4, 0.4), rad * 1.3, 0.9 * s,
            { color: cooler(HEX.sand, 1.6), alpha: 0.35, profile: 'nib' });
        }
      }
      P.soften(0.8 * s, 0.3);
      P.quantize(15, 0.4);
    },
  },

  /**
   * Boulder / outcrop rock.
   *
   * The read we want is *granite that has been sitting in the sun*: a handful
   * of big planes meeting at crisp arrises, each plane a single flat tone off a
   * four-step warm-to-cool ladder, with the fracture line between two planes
   * carrying a dark groove and a warm lit lip. The previous pass built the
   * surface out of hundreds of small marks with a narrow value range, which
   * averaged out to lilac mush at any distance — the exact failure mode this
   * whole file exists to avoid. Big shapes first, marks only on top of them.
   */
  rock: {
    px: 512, tile: 3,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Warm grey granite, biased with sand rather than with `cliffWarm`.
      // `cliffWarm` is an orange-brown; taking a lavender rock toward it lands
      // on mauve, and mauve is what turned the last pass into camouflage. Sand
      // is a desaturated warm ochre, so it neutralises the violet instead of
      // fighting it, and the hue only goes cool again at the bottom of the
      // ladder — which is exactly where the art direction wants the violet.
      const stone = mixHex(HEX.rock, HEX.sand, 0.30);
      // The tone ladder: two lit steps, a body tone, two shade steps — the same
      // band structure the toon shader uses, baked into the albedo so the rock
      // reads as faceted before any light touches it. The spread is wide on
      // purpose (about 42 points of lightness end to end). The previous ±16%
      // was too timid to survive mipping: at any distance the facets averaged
      // together and the boulder went back to being one flat lilac egg.
      const LADDER = [
        mixHex(stone, HEX.paper, 0.34),                                  // sun-struck
        mixHex(stone, HEX.sand, 0.28),                                   // 3/4 light
        stone,                                                           // body
        mixHex(stone, HEX.rockDeep, 0.46),                               // turning away
        mixHex(mixHex(stone, HEX.rockDeep, 0.72), HEX.shadowTint, 0.24), // crevice
      ];
      P.base(LADDER[2]);

      // --- planes -----------------------------------------------------------
      // Facet centres come off a jittered 4x4 lattice: roughly 75 cm across on
      // a 3 m tile, the scale of the fracture blocks on a real granite boulder.
      // Sixteen facets is the sweet spot — 25 (the last attempt) were small
      // enough that the tone ladder read as a pattern rather than as form.
      const planes = [];
      latticeCells(P, 4, 4, (cx, cy, id, gx, gy, cw, ch) => {
        // Which way this plane tips decides its tone. Mildly biased to the lit
        // end — a boulder seen from a car is mostly its sunlit top — but only
        // mildly: at a +0.20 bias almost every facet landed on the top two
        // rungs, the tile went uniformly pale, and the faceting stopped being
        // visible at all. The distribution has to actually use its range.
        const tilt = clamp01(0.5 + r.gauss(0.07, 0.34));
        const band = tilt > 0.80 ? 0 : tilt > 0.58 ? 1 : tilt > 0.36 ? 2 : tilt > 0.18 ? 3 : 4;
        const n = r.int(5, 7), rot = r.range(0, TAU);
        const p = [];
        for (let k = 0; k < n; k++) {
          const a = rot + (k / n) * TAU + r.gauss(0, 0.18);
          const q = cw * r.range(0.66, 1.02);
          p.push(cx + cos(a) * q, cy + sin(a) * q * r.range(0.75, 1.15));
        }
        P.poly(p, { color: LADDER[band], alpha: 1, sharp: true });
        planes.push({ p, band, cx, cy, rad: cw * 0.8 });
      }, { jitter: 0.5 });

      // --- arrises ----------------------------------------------------------
      // Every plane boundary gets the pair a painter would put there: a cool
      // groove on the shadow side and a warm chip of light on the sun side,
      // offset up-left because the key is up-left everywhere in this project.
      for (const f of planes) {
        const ring = f.p.concat([f.p[0], f.p[1]]);
        P.linePath(ring.map((v, k) => (k % 2 === 0 ? v + 1.6 * s : v + 2 * s)), r.range(1.8, 3.2) * s,
          { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.5), alpha: 0.34 });
        P.linePath(ring.map((v, k) => (k % 2 === 0 ? v - 1.4 * s : v - 1.7 * s)), r.range(1.2, 2.2) * s,
          { color: LADDER[0], alpha: 0.45 });
      }
      // Directional chisel texture *inside* each plane, in that plane's own
      // tone. Without this the facets stay as flat colour fields and the tile
      // reads as blocking-in that was never finished.
      for (const f of planes) {
        const ang = r.range(0, TAU);
        for (let k = 0; k < 14; k++) {
          P.stroke(f.cx + r.gauss(0, f.rad * 0.45), f.cy + r.gauss(0, f.rad * 0.45), ang + r.gauss(0, 0.22),
            f.rad * r.range(0.4, 1.2), r.range(2, 7) * s, {
              color: r.chance(0.5) ? LADDER[max(0, f.band - 1)] : LADDER[min(4, f.band + 1)],
              alpha: r.range(0.14, 0.34), profile: 'chisel', curve: r.gauss(0, 0.2),
            });
        }
      }

      // --- secondary planes -------------------------------------------------
      // A few smaller spalls sitting inside the big ones. They step one rung of
      // the ladder, never two, so the surface stays legible as one rock.
      for (const f of planes) {
        if (!r.chance(0.75)) continue;
        const step = r.chance(0.5) ? -1 : 1;
        const band = clamp(f.band + step, 0, 4);
        const q = f.p.map((v, k) => (k % 2 === 0
          ? f.cx + (v - f.cx) * r.range(0.4, 0.62) - f.rad * 0.12
          : f.cy + (v - f.cy) * r.range(0.4, 0.62) - f.rad * 0.14));
        P.poly(q, { color: LADDER[band], alpha: 0.9, sharp: true });
        P.linePath(q.concat([q[0], q[1]]).map((v, k) => (k % 2 === 0 ? v - 1.2 * s : v - 1.5 * s)),
          1.6 * s, { color: LADDER[max(0, band - 1)], alpha: 0.4 });
      }

      // --- feldspar / mica ---------------------------------------------------
      // Granite's crystal speckle: bright warm grains with a cool twin, kept
      // large enough to survive mipping and sparse enough not to be noise.
      granular(P, {
        count: round(300 * s * s), rMin: 1.8 * s, rMax: 5.4 * s,
        lit: [LADDER[0], mixHex(LADDER[0], HEX.paper, 0.4), warmer(HEX.sand, 0.6)],
        dark: [mixHex(HEX.rockDeep, HEX.shadowTint, 0.4), cooler(stone, 2.2)],
        alphaMin: 0.16, alphaMax: 0.42, sunAng: 0.9,
      });

      // Weathering: broad, low-contrast sweeps that follow one bedding heading
      // and unify the planes without erasing their edges.
      P.grain(150, 0.35, {
        lenMin: 40 * s, lenMax: 170 * s, widMin: 6 * s, widMax: 22 * s,
        colors: [warmer(stone, 1.6), cooler(stone, 1.4), mixHex(stone, HEX.sand, 0.35)],
        alphaMin: 0.05, alphaMax: 0.13, spread: 0.18, curve: 0.2, profile: 'chisel',
      });

      // --- fractures ---------------------------------------------------------
      // Long, nearly straight, occasionally kinked — rock splits, it does not
      // meander. Dark interior, warm lip on the up-sun side, and a dusting of
      // spalled grit at the widest point.
      for (let i = 0; i < 4; i++) {
        let x = r.range(0, P.w), y = r.range(0, P.h);
        let a = r.chance(0.5) ? r.gauss(0.3, 0.25) : r.gauss(PI / 2 + 0.3, 0.3);
        const pts = [x, y];
        for (let k = 0; k < r.int(5, 8); k++) {
          a += r.gauss(0, 0.22);
          const st = r.range(45, 100) * s;
          x += cos(a) * st; y += sin(a) * st;
          pts.push(x, y);
        }
        P.linePath(pts, r.range(2.4, 5) * s, { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.62), alpha: 0.6 });
        P.linePath(pts.map((v, k) => (k % 2 === 0 ? v - 2.4 * s : v - 2.8 * s)), r.range(1.4, 2.4) * s,
          { color: LADDER[0], alpha: 0.42 });
      }

      // --- lichen ------------------------------------------------------------
      // Two colonies only, and heavily greyed down. Lichen scattered evenly
      // reads as green noise; in two deliberate patches at low chroma it reads
      // as age. The pale crustose ring around each colony does more work than
      // the green does — it is the part the eye recognises.
      for (let i = 0; i < 2; i++) {
        const cx = r.range(0, P.w), cy = r.range(0, P.h);
        const rad = r.range(30, 62) * s;
        const c = mixHex(r.chance(0.5) ? HEX.grassDry : HEX.grassDeep, stone, 0.62);
        for (let k = 0; k < 40; k++) {
          const a = r.range(0, TAU), q = rad * pow(r.next(), 0.6);
          P.dab(cx + cos(a) * q, cy + sin(a) * q * 0.8, r.range(2.4, 7) * s, r.range(2, 6) * s, r.range(0, PI),
            { color: r.chance(0.3) ? warmer(c, 1.6) : c, alpha: r.range(0.1, 0.3), jag: 0.7 });
        }
        for (let k = 0; k < 22; k++) {
          const a = r.range(0, TAU), q = rad * r.range(0.75, 1.05);
          P.dab(cx + cos(a) * q, cy + sin(a) * q * 0.8, r.range(3, 8) * s, r.range(2.5, 6) * s, r.range(0, PI),
            { color: LADDER[0], alpha: r.range(0.12, 0.3), jag: 0.8 });
        }
      }

      P.soften(0.7 * s, 0.28);
      // Posterise toward gouache. Sixteen steps at 45% keeps the facet interiors
      // reading as flat pigment without banding them into lozenges — the failure
      // mode at eight hard steps, which turned the tile into a camouflage print.
      P.quantize(16, 0.45);
    },
  },

  /**
   * Cliff face. Strong vertical strata, warm ochre bands alternating with cool
   * violet-grey, deep crevices, spill of scree and a few tenacious tufts.
   */
  cliff: {
    px: 1024, tile: 8,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Stone first, ochre a long way second. At 0.26 toward `cliffWarm` every
      // bed still landed in the tan-to-chestnut range and the face read as a
      // stack of planks — `cliffWarm` is a wood colour, and horizontal bands of
      // it with grain running along them *are* a log wall. The ochre is now an
      // accent carried by roughly a third of the beds; the ground note is a
      // sand-warmed grey, and the beds separate by value, not by hue.
      const grey = mixHex(HEX.rock, HEX.sand, 0.24);
      const ochre = mixHex(HEX.cliffWarm, HEX.sand, 0.34);
      P.base(grey);

      // The previous pass laid down continuous full-width horizontal beds and
      // got a stack of wet planks. Real jointed rock is *blocky*: the bedding
      // gives you rows, but vertical joints chop each row into blocks that step
      // in and out of the face, and a few joints run through several rows at
      // once. Rows also undulate instead of running dead level — a perfectly
      // straight bed is the single strongest "this is a repeating texture" tell
      // there is. The undulation is a sum of harmonics of the tile width, so it
      // is exactly periodic and the horizontal seam still closes.
      const a1 = r.range(6, 16) * s, p1 = r.range(0, TAU);
      const a2 = r.range(3, 9) * s, p2 = r.range(0, TAU);
      const yAt = (x, y0) => y0
        + sin((x / P.w) * TAU + p1) * a1
        + sin((x / P.w) * TAU * 2 + p2) * a2;
      const slopeAt = (x) => (TAU / P.w) * (cos((x / P.w) * TAU + p1) * a1
        + 2 * cos((x / P.w) * TAU * 2 + p2) * a2);

      // Row heights are normalised to sum to exactly one tile height, so the bed
      // boundary at v=0 is the same boundary as at v=1 and the tile wraps.
      const rowH = [];
      for (let i = 0; i < r.int(5, 8); i++) rowH.push(r.range(0.6, 1.6));
      const rowSum = rowH.reduce((acc, v) => acc + v, 0);
      const rows = [];
      let y = 0;
      // Sedimentary rock is laid down bed by bed, so the *bed* is the unit that
      // carries a colour and a value — not the individual block. Giving each
      // block an independent tint (the last pass) destroys the horizontal
      // banding that makes a cliff read as a cliff and leaves a random quilt.
      // Every bed gets its own family and its own exposure; blocks then vary
      // only slightly around their bed's note.
      let ochreRun = 0;
      for (const hh of rowH) {
        const bh = (hh / rowSum) * P.h;
        // Warm beds cluster: real strata come in groups, and alternating
        // strictly grey/ochre/grey would read as deliberate stripes.
        const wantOchre = ochreRun > 0 ? r.chance(0.55) : r.chance(0.3);
        ochreRun = wantOchre ? ochreRun + 1 : 0;
        const family = wantOchre ? ochre : grey;
        // Bed exposure: hard bands stand proud and catch the sun, soft bands
        // erode back into shadow. This is the strongest depth cue on a cliff.
        const hard = r.next();
        const bedTone = hard > 0.66 ? warmer(family, 1.7)
          : hard > 0.33 ? family
            : mixHex(cooler(family, 1.5), HEX.rockDeep, 0.28);
        rows.push({ y, bh, bedTone, recessed: hard <= 0.33 });
        y += bh;
      }

      // --- blocks -----------------------------------------------------------
      const blocks = [];
      for (const row of rows) {
        // Block widths are normalised the same way, so the vertical joints line
        // up across the left/right seam.
        const widths = [];
        for (let i = 0; i < r.int(4, 8); i++) widths.push(r.range(0.55, 1.7));
        const wSum = widths.reduce((acc, v) => acc + v, 0);
        let x = 0;
        for (const ww of widths) {
          const bw = (ww / wSum) * P.w;
          // Blocks vary around their bed's note, never away from it: a small
          // shift in value and a whisper of hue, so the bed still reads as one
          // continuous layer of the same rock seen block by block.
          const c = shiftHex(row.bedTone, r.gauss(0, 0.006), r.range(0.88, 1.1), r.gauss(0, 0.035));
          // Block faces sit at slightly different depths in the wall, so each
          // gets its own exposure: proud blocks catch light, recessed ones sink.
          const proud = r.gauss(row.recessed ? -0.35 : 0.15, 0.9);
          const face = proud > 0.7 ? warmer(c, 1.5) : proud < -0.7 ? cooler(c, 1.4) : c;
          const p = [];
          const nx = 5;
          for (let k = 0; k <= nx; k++) {
            const bx = x + (bw * k) / nx;
            p.push(bx, yAt(bx, row.y) + r.gauss(0, 2.2 * s));
          }
          for (let k = nx; k >= 0; k--) {
            const bx = x + (bw * k) / nx;
            p.push(bx, yAt(bx, row.y + row.bh) + r.gauss(0, 2.2 * s));
          }
          P.poly(p, { color: face, alpha: 1, sharp: true });
          blocks.push({ x, y: row.y, bw, bh: row.bh, c: face, proud });
          x += bw;
        }
      }

      // --- block relief ------------------------------------------------------
      for (const b of blocks) {
        const top = yAt(b.x + b.bw * 0.5, b.y);
        // Face texture. Long strokes running the full width of a block, lying
        // in the bedding, are indistinguishable from wood grain — that single
        // choice is what made the last pass read as planking. Broken, stubby
        // marks at mixed angles read as spalled stone instead, so the strokes
        // are now at most a third of the block wide and half of them cut
        // across the bedding rather than along it.
        const n = round((b.bh * b.bw) / (620 * s * s)) + 5;
        for (let i = 0; i < n; i++) {
          const sx = b.x + r.range(0, b.bw * 0.75);
          const along = r.chance(0.55);
          P.stroke(sx, top + r.range(3 * s, b.bh - 3 * s),
            along ? slopeAt(sx) + r.gauss(0, 0.16) : r.gauss(PI / 2, 0.5),
            r.range(b.bw * 0.12, b.bw * 0.34), r.range(3, 10) * s, {
              color: r.chance(0.45) ? warmer(b.c, 1.9) : cooler(b.c, 1.3),
              alpha: r.range(0.1, 0.26), profile: 'chisel', curve: r.gauss(0, 0.18),
            });
        }
        // Conchoidal spall: one shallow dish flaked off a third of the blocks,
        // one rung brighter with a hairline dark rim. Real rock faces are
        // pocked with these and they break up any residual regularity.
        if (r.chance(0.34)) {
          const px0 = b.x + r.range(b.bw * 0.25, b.bw * 0.75);
          const py0 = top + r.range(b.bh * 0.25, b.bh * 0.75);
          const rad = min(b.bw, b.bh) * r.range(0.18, 0.34);
          const sp = cellShape(r, px0, py0, rad, rad * r.range(0.6, 1.0), 0.22, 11, 2.6);
          P.poly(sp.map((v, k) => (k % 2 === 0 ? v + 1.4 * s : v + 1.8 * s)),
            { color: cooler(mixHex(b.c, HEX.earthDeep, 0.45), 1.4), alpha: 0.45 });
          P.poly(sp, { color: warmer(b.c, 2.1), alpha: 0.7 });
        }
        // Shadow down the right-hand joint and along the underside, warm lit lip
        // on the left and along the top — the pair is the whole read.
        const rx = b.x + b.bw;
        P.ribbon([rx, top - 2 * s, rx + r.gauss(0, 2 * s), top + b.bh * 0.5, rx, top + b.bh + 2 * s],
          r.range(4, 8) * s, { color: cooler(mixHex(b.c, HEX.earthDeep, 0.55), 1.5), alpha: 0.62, profile: 'chisel' });
        P.ribbon([b.x + 3 * s, top, b.x + 3 * s + r.gauss(0, 2 * s), top + b.bh * 0.5, b.x + 3 * s, top + b.bh],
          r.range(2, 4) * s, { color: warmer(b.c, 2.4), alpha: 0.4, profile: 'chisel' });
        const under = [];
        for (let k = 0; k <= 6; k++) {
          const bx = b.x + (b.bw * k) / 6;
          under.push(bx, yAt(bx, b.y + b.bh) + r.gauss(0, 2.5 * s));
        }
        P.linePath(under, r.range(5, 10) * s,
          { color: cooler(mixHex(b.c, HEX.earthDeep, 0.6), 1.6), alpha: b.proud > 0 ? 0.72 : 0.45 });
        P.linePath(under.map((v, k) => (k % 2 === 1 ? v + 6 * s : v)), r.range(3, 6) * s,
          { color: warmer(mixHex(b.c, HEX.sand, 0.45), 2), alpha: 0.55 });
      }

      // --- master joints ------------------------------------------------------
      // Four fractures that cut clean through several rows. These are what stop
      // the eye from reading horizontal stripes, so they are wide and dark.
      for (let i = 0; i < 4; i++) {
        const jx = r.range(0, P.w);
        const y0 = r.range(-40 * s, P.h * 0.45);
        const y1 = y0 + r.range(P.h * 0.4, P.h * 1.1);
        const pts = [];
        for (let k = 0; k <= 9; k++) {
          const t = k / 9;
          pts.push(jx + r.gauss(0, 7 * s) + sin(t * 3.1) * 9 * s, y0 + (y1 - y0) * t);
        }
        P.ribbon(pts, r.range(9, 18) * s,
          { color: mixHex(cooler(HEX.earthDeep, 1.6), HEX.shadowTint, 0.35), alpha: 0.72, profile: 'brush' });
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v - 8 * s : v)), r.range(3, 7) * s,
          { color: mixHex(HEX.sand, HEX.cliffWarm, 0.4), alpha: 0.55, profile: 'brush' });
        // Rubble collecting at the foot of the fracture.
        for (let k = 0; k < 26; k++) {
          const t = r.range(0.6, 1);
          P.dab(jx + r.gauss(0, 16 * s), y0 + (y1 - y0) * t, r.range(2, 7) * s, r.range(2, 6) * s, r.range(0, PI),
            { color: r.pick([HEX.earthDeep, HEX.earth, cooler(HEX.cliffWarm, 1.4)]), alpha: r.range(0.2, 0.5), jag: 0.6 });
        }
      }

      // Weathering: soft vertical washes bleeding down the face. Low alpha and
      // wide, so they tint rather than draw.
      for (let i = 0; i < 46; i++) {
        P.stroke(r.range(0, P.w), r.range(-60, P.h), PI / 2 + r.gauss(0, 0.05),
          r.range(150, 520) * s, r.range(20, 70) * s, {
            color: r.chance(0.55) ? cooler(grey, 1.8) : warmer(HEX.sand, 1.2),
            alpha: r.range(0.05, 0.12), profile: 'chisel', segs: 20,
          });
      }
      // Vertical runnels: the channels rainwater has cut down the face over
      // centuries. Paired dark groove and bright lip, running top to bottom
      // regardless of the bedding, which is what finally kills any residual
      // horizontal-plank read left in the blocking.
      for (let i = 0; i < 9; i++) {
        const rx = r.range(0, P.w);
        const pts = [];
        for (let k = 0; k <= 10; k++) {
          const t = k / 10;
          pts.push(rx + sin(t * 4.6 + i) * 7 * s + r.gauss(0, 3 * s), -20 + t * (P.h + 40));
        }
        P.ribbon(pts, r.range(10, 26) * s,
          { color: cooler(mixHex(grey, HEX.earthDeep, 0.4), 1.5), alpha: r.range(0.1, 0.2), profile: 'flat' });
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v - 9 * s : v)), r.range(3, 7) * s,
          { color: warmer(mixHex(grey, HEX.sand, 0.5), 1.8), alpha: r.range(0.14, 0.3), profile: 'flat' });
      }
      // Scree/staining sweeping downward out of the joints.
      for (let i = 0; i < 160; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), PI / 2 + r.gauss(0, 0.08), r.range(20, 120) * s, r.range(2, 7) * s,
          { color: r.pick([HEX.earth, HEX.sand, mixHex(HEX.rockDeep, HEX.earthDeep, 0.5), warmer(HEX.cliffWarm, 1.4)]), alpha: r.range(0.05, 0.15), profile: 'tail' });
      }
      // Vegetation, and only where vegetation can actually live: on the top
      // surface of a bed, where wind-blown soil collects. Scattering tufts
      // evenly over the whole face (the last pass) gives a wall with weeds
      // growing out of it in mid-air, and the regular speckle was a large part
      // of why the face read as timber with moss rather than as rock.
      for (let i = 0; i < 12; i++) {
        const row = r.pick(rows);
        const cx = r.range(0, P.w);
        const cy = yAt(cx, row.y) + r.range(0, 5 * s);
        // A clump has a shadowed core and a warm lit crown, like any small mass.
        P.dab(cx, cy + 2 * s, r.range(9, 20) * s, r.range(4, 8) * s, 0,
          { color: mixHex(HEX.leafShadow, HEX.shadowTint, 0.3), alpha: 0.3, jag: 0.6 });
        for (let k = 0; k < 18; k++) {
          const lit = r.chance(0.35);
          P.stroke(cx + r.gauss(0, 11 * s), cy + r.gauss(0, 4 * s), -PI / 2 + r.gauss(0, 0.7),
            r.range(7, 22) * s, r.range(1.4, 3.4) * s, {
              color: lit ? HEX.grassLit : r.pick([HEX.leafDeep, HEX.grassDeep, HEX.leafShadow]),
              alpha: r.range(0.35, 0.7), profile: 'tail', curve: r.gauss(0, 0.6),
            });
        }
      }
      P.soften(1.2 * s, 0.3);
      P.quantize(14, 0.4);
    },
  },

  // === FOLIAGE =============================================================

  /** Tree bark: deep vertical furrows, warm ridges, moss on the shadow side. */
  bark: {
    px: 512, tile: 1.5,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(HEX.trunk);
      woodGrain(P, { baseHex: HEX.trunk, ang: PI / 2, lines: 60, knots: 2, span: P.h * 0.9 });

      // Ridges first, as broad warm plates, then the furrows carved between them.
      // (Painting the grooves onto flat brown gives scribbles; painting the
      // plates gives a trunk with volume.)
      for (let i = 0; i < 16; i++) {
        let x = r.range(0, P.w), y = -30, a = PI / 2 + r.gauss(0, 0.08);
        const pts = [x, y];
        while (y < P.h + 30) {
          a += r.gauss(0, 0.12);
          a = clamp(a, PI / 2 - 0.32, PI / 2 + 0.32);
          x += cos(a) * 22 * s;
          y += sin(a) * 22 * s;
          pts.push(x, y);
        }
        P.ribbon(pts, r.range(16, 34) * s, {
          color: r.chance(0.5) ? warmer(HEX.trunk, 1.3) : mixHex(HEX.trunk, HEX.wood, 0.45),
          alpha: r.range(0.35, 0.6), profile: 'flat',
        });
      }

      // Furrows: deep warm-brown grooves (not violet — violet cracks read as
      // painted-on lines) with a lit ridge lip on the sun side.
      const groove = mixHex(HEX.woodDark, HEX.inkDark, 0.4);
      for (let i = 0; i < 22; i++) {
        let x = r.range(0, P.w), y = -30;
        let a = PI / 2 + r.gauss(0, 0.1);
        const pts = [x, y];
        while (y < P.h + 30) {
          a += r.gauss(0, 0.16);
          a = clamp(a, PI / 2 - 0.4, PI / 2 + 0.4);
          x += cos(a) * 18 * s;
          y += sin(a) * 18 * s;
          pts.push(x, y);
        }
        const wd = r.range(5, 14) * s;
        P.ribbon(pts, wd, { color: groove, alpha: r.range(0.6, 0.9), profile: 'flat' });
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v - wd * 0.95 : v)), wd * 0.6,
          { color: mixHex(warmer(HEX.trunk, 2.4), HEX.sand, 0.25), alpha: r.range(0.4, 0.7), profile: 'flat' });
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v + wd * 0.85 : v)), wd * 0.45,
          { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.4), alpha: 0.4, profile: 'flat' });
      }
      // Lenticels / flaking plates.
      for (let i = 0; i < 90; i++) {
        P.dab(r.range(0, P.w), r.range(0, P.h), r.range(1.5, 5) * s, r.range(3, 12) * s, r.gauss(PI / 2, 0.2),
          { color: r.chance(0.5) ? warmer(HEX.trunk, 1.6) : HEX.woodDark, alpha: r.range(0.15, 0.4), jag: 0.5 });
      }
      // Moss creeping up from the base, cool green, sitting in the furrows.
      for (let i = 0; i < 34; i++) {
        const cx = r.range(0, P.w), cy = r.range(0, P.h);
        for (let k = 0; k < 12; k++) {
          P.dab(cx + r.gauss(0, 9 * s), cy + r.gauss(0, 14 * s), r.range(1.5, 4.5) * s, r.range(1.5, 4.5) * s,
            r.range(0, PI), { color: r.pick([HEX.grassDeep, HEX.leafDeep, HEX.leafShadow, HEX.grassMid]), alpha: r.range(0.1, 0.3), jag: 0.8 });
        }
      }
      P.soften(0.9 * s, 0.3);
      P.quantize(13, 0.4);
    },
    height(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#8a8a8a');
      for (let i = 0; i < 26; i++) {
        let x = r.range(0, P.w), y = -30, a = PI / 2 + r.gauss(0, 0.1);
        const pts = [x, y];
        while (y < P.h + 30) {
          a += r.gauss(0, 0.16);
          a = clamp(a, PI / 2 - 0.4, PI / 2 + 0.4);
          x += cos(a) * 18 * s; y += sin(a) * 18 * s;
          pts.push(x, y);
        }
        const wd = r.range(3, 11) * s;
        P.ribbon(pts, wd, { color: '#303030', alpha: 0.85, profile: 'flat' });
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v - wd * 0.9 : v)), wd * 0.6, { color: '#dcdcdc', alpha: 0.6, profile: 'flat' });
      }
      P.soften(1.4 * s, 0.65);
    },
    normalStrength: 2.4,
  },

  /**
   * A canopy cluster: the painted leaf mass used on tree cards and canopy shells.
   * Lit from the upper-left with warm yellow-green, falling to a cool blue-green
   * on the lower right, with individual leaf shapes only at the silhouette —
   * exactly how a background painter suggests thousands of leaves with dozens of
   * strokes.
   */
  leafCluster: {
    px: 512, tile: 2, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cx = P.w * 0.5, cy = P.h * 0.52;
      const R = P.w * 0.44;

      // Shadow-side mass first (biggest, darkest, offset down-right).
      for (let i = 0; i < 70; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.55) * R;
        P.dab(cx + cos(a) * q + R * 0.06, cy + sin(a) * q + R * 0.09,
          r.range(0.12, 0.3) * R, r.range(0.1, 0.24) * R, r.range(0, PI),
          { color: r.chance(0.5) ? HEX.leafShadow : HEX.leafDeep, alpha: r.range(0.55, 0.9), jag: 0.45 });
      }
      // Mid tone body.
      for (let i = 0; i < 90; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.62) * R * 0.95;
        P.dab(cx + cos(a) * q - R * 0.02, cy + sin(a) * q - R * 0.03,
          r.range(0.09, 0.24) * R, r.range(0.07, 0.19) * R, r.range(0, PI),
          { color: r.chance(0.35) ? HEX.leafDeep : HEX.leafMid, alpha: r.range(0.5, 0.9), jag: 0.5 });
      }
      // Sunlit crown: fewer, smaller, warmer, clustered up-left.
      for (let i = 0; i < 60; i++) {
        const a = r.gauss(-2.3, 1.0), q = pow(r.next(), 0.8) * R * 0.8;
        P.dab(cx + cos(a) * q, cy + sin(a) * q,
          r.range(0.06, 0.17) * R, r.range(0.05, 0.13) * R, r.range(0, PI),
          { color: r.chance(0.4) ? warmer(HEX.leafLit, 1.2) : HEX.leafLit, alpha: r.range(0.4, 0.85), jag: 0.55 });
      }
      // Individual leaves breaking the silhouette — the anti-blob detail.
      for (let i = 0; i < 60; i++) {
        const a = r.range(0, TAU);
        const q = R * r.range(0.82, 1.06);
        const lx = cx + cos(a) * q, ly = cy + sin(a) * q;
        const la = a + r.gauss(0, 0.6);
        const len = r.range(0.07, 0.16) * R;
        P.ribbon([lx, ly, lx + cos(la) * len * 0.5, ly + sin(la) * len * 0.5, lx + cos(la) * len, ly + sin(la) * len],
          r.range(0.03, 0.06) * R, {
            color: sin(a) < -0.1 ? r.pick([HEX.leafLit, warmer(HEX.leafMid, 1.5)]) : r.pick([HEX.leafMid, HEX.leafDeep]),
            alpha: r.range(0.6, 0.95), profile: 'leaf',
          });
      }
      // Sky holes punched through the mass so light reads as coming through.
      for (let i = 0; i < 14; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.5) * R * 0.85;
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(3, 11) * s, r.range(3, 9) * s, r.range(0, PI),
          { color: '#ffffff', alpha: r.range(0.4, 0.95), mode: 'destination-out', jag: 0.8 });
      }
      // Warm rim on the sun side, painted on last.
      for (let i = 0; i < 34; i++) {
        const a = r.gauss(-2.2, 0.75);
        const q = R * r.range(0.86, 1.0);
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(0.05, 0.1) * R, r.range(0.04, 0.08) * R,
          r.range(0, PI), { color: mixHex(HEX.leafLit, HEX.sunWarm, 0.45), alpha: r.range(0.3, 0.6), jag: 0.6 });
      }
    },
  },

  /** The same cluster silhouette as a pure alpha cut-out (for alphaMap use). */
  leafAlpha: {
    px: 512, tile: 2, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cx = P.w * 0.5, cy = P.h * 0.5, R = P.w * 0.45;
      // Core mass: smaller and looser than the silhouette, so the outline comes
      // from the individual leaves rather than from one round blob.
      for (let i = 0; i < 110; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.5) * R * 0.78;
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(0.08, 0.22) * R, r.range(0.06, 0.17) * R,
          r.range(0, PI), { color: HEX.paper, alpha: 1, jag: 0.6 });
      }
      // Fringe: a lot of leaves poking out past the mass in every direction.
      for (let i = 0; i < 200; i++) {
        const a = r.range(0, TAU), q = R * r.range(0.62, 1.02);
        const lx = cx + cos(a) * q, ly = cy + sin(a) * q;
        const la = a + r.gauss(0, 0.75), len = r.range(0.08, 0.2) * R;
        P.ribbon([lx, ly, lx + cos(la) * len, ly + sin(la) * len], r.range(0.035, 0.08) * R,
          { color: HEX.paper, alpha: 1, profile: 'leaf' });
      }
      // Bites taken out of the silhouette, and sky holes through the middle.
      for (let i = 0; i < 34; i++) {
        const a = r.range(0, TAU), q = R * r.range(0.55, 1.0);
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(8, 26) * s, r.range(6, 22) * s, r.range(0, PI),
          { color: '#ffffff', alpha: 1, mode: 'destination-out', jag: 0.9 });
      }
      for (let i = 0; i < 22; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.5) * R * 0.7;
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(4, 14) * s, r.range(4, 12) * s, r.range(0, PI),
          { color: '#ffffff', alpha: r.range(0.6, 1), mode: 'destination-out', jag: 0.8 });
      }
    },
  },

  /** Cherry blossom cluster — five-petal flowers, warm pink, cream stamens. */
  blossomAlpha: {
    px: 256, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng, s = P.w / 256;
      const flowers = 11;
      for (let f = 0; f < flowers; f++) {
        const fx = r.range(P.w * 0.16, P.w * 0.84), fy = r.range(P.h * 0.16, P.h * 0.84);
        const R = r.range(16, 34) * s;
        const rot = r.range(0, TAU);
        const deep = r.chance(0.4);
        for (let k = 0; k < 5; k++) {
          const a = rot + (k / 5) * TAU + r.gauss(0, 0.12);
          const px = fx + cos(a) * R * 0.55, py = fy + sin(a) * R * 0.55;
          // shadow petal, then lit petal offset up-left
          P.dab(px + 1.6 * s, py + 2 * s, R * 0.44, R * 0.34, a, { color: HEX.blossomDeep, alpha: 0.75, jag: 0.25 });
          P.dab(px, py, R * 0.42, R * 0.32, a,
            { color: deep ? HEX.blossomDeep : HEX.blossom, alpha: 0.95, jag: 0.3 });
          P.dab(px - R * 0.1, py - R * 0.12, R * 0.24, R * 0.17, a,
            { color: mixHex(HEX.blossom, HEX.paper, 0.65), alpha: 0.6, jag: 0.35 });
          // notch in the petal tip
          P.dab(px + cos(a) * R * 0.42, py + sin(a) * R * 0.42, R * 0.1, R * 0.13, a,
            { color: '#ffffff', alpha: 0.85, mode: 'destination-out', jag: 0.4 });
        }
        // centre + stamens
        P.dab(fx, fy, R * 0.16, R * 0.16, 0, { color: mixHex(HEX.popYellow, HEX.blossom, 0.35), alpha: 0.95 });
        for (let k = 0; k < 7; k++) {
          const a = r.range(0, TAU);
          P.ribbon([fx, fy, fx + cos(a) * R * 0.3, fy + sin(a) * R * 0.3], 1.6 * s,
            { color: mixHex(HEX.popYellow, HEX.paper, 0.3), alpha: 0.8, profile: 'nib' });
          P.dab(fx + cos(a) * R * 0.33, fy + sin(a) * R * 0.33, 1.8 * s, 1.8 * s, 0, { color: HEX.popYellow, alpha: 0.9 });
        }
      }
      // A few loose petals drifting off the cluster.
      for (let i = 0; i < 7; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h), a = r.range(0, TAU);
        P.dab(x, y, r.range(5, 10) * s, r.range(3.5, 7) * s, a, { color: r.chance(0.5) ? HEX.blossom : HEX.blossomDeep, alpha: 0.9, jag: 0.3 });
      }
    },
  },

  // === TOWN ================================================================

  /** Lime-washed cream render — the default old-town wall. */
  plaster: {
    px: 1024, tile: 2,
    draw(P) { plasterSurface(P, HEX.wallCream, { cracks: 3 }); P.soften(0.8 * (P.w / 512), 0.3); P.quantize(15, 0.4); },
    height(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#909090');
      for (let i = 0; i < 150; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.chance(0.5) ? 0.35 : PI - 0.35,
          r.range(60, 240) * s, r.range(10, 36) * s,
          { color: r.chance(0.5) ? '#b8b8b8' : '#6e6e6e', alpha: 0.12, curve: r.gauss(0, 0.5), profile: 'chisel' });
      }
      P.soften(1.6 * s, 0.6);
    },
    normalStrength: 1.1,
  },

  /** The pink-washed variant — every third house on the street. */
  plasterPink: {
    px: 1024, tile: 2,
    draw(P) { plasterSurface(P, HEX.wallPink, { cracks: 4 }); P.soften(0.8 * (P.w / 512), 0.3); P.quantize(15, 0.4); },
  },

  /**
   * Brick. Running bond, 210 x 65 mm bricks, every brick its own fired hue
   * (terracotta through rust through mottled purple), sandy mortar raked back so
   * it sits in shadow, with efflorescence and one course of soot.
   */
  brick: {
    px: 512, tile: 2,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cols = 9, rows = 30;
      // Mortar bed.
      P.base(mixHex(HEX.curb, HEX.rockDeep, 0.32));
      for (let i = 0; i < 200; i++) {
        P.dab(r.range(0, P.w), r.range(0, P.h), r.range(1, 4) * s, r.range(1, 4) * s, r.range(0, PI),
          { color: r.chance(0.5) ? HEX.curb : cooler(HEX.rockDeep, 0.6), alpha: r.range(0.1, 0.3), jag: 0.6 });
      }
      const sooty = r.int(0, rows - 1);
      latticeCells(P, cols, rows, (cx, cy, id, gx, gy, cw, ch) => {
        // Hue families stay close together: real brickwork varies in value far
        // more than in hue, and a rainbow wall reads as confetti.
        const family = id < 0.46 ? HEX.roofTerracotta
          : id < 0.74 ? mixHex(HEX.roofTerracotta, HEX.roofRust, 0.7)
            : id < 0.9 ? mixHex(HEX.roofTerracotta, HEX.wallOchre, 0.3)
              : mixHex(HEX.roofRust, HEX.rockDeep, 0.22);
        const brick = shiftHex(family, r.gauss(0, 0.006), r.range(0.85, 1.08), r.gauss(0, 0.05));
        const hw = cw * 0.455, hh = ch * 0.4;
        const shape = cellShape(r, cx, cy, hw, hh, 0.03, 22, 7);
        // Mortar shadow on the top-left of the recess.
        P.poly(shape.map((v, k) => (k % 2 === 0 ? v - 1.6 * s : v - 1.8 * s)),
          { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.55), alpha: 0.5 });
        P.polyGrad(shape, (g, x0, y0, x1, y1) => {
          const grad = g.createLinearGradient(x0, y0, x1, y1);
          grad.addColorStop(0, warmer(brick, 1.4));
          grad.addColorStop(0.55, brick);
          grad.addColorStop(1, cooler(brick, 1.3));
          return grad;
        });
        // Face texture: short horizontal drags plus a few sand pits.
        for (let k = 0; k < 7; k++) {
          P.stroke(cx + r.gauss(0, hw * 0.5), cy + r.gauss(0, hh * 0.5), r.gauss(0, 0.12),
            r.range(hw * 0.5, hw * 1.6), r.range(1.2, 3.2) * s,
            { color: r.chance(0.5) ? warmer(brick, 2.2) : cooler(brick, 2), alpha: r.range(0.1, 0.28), profile: 'chisel' });
        }
        // Bottom edge catches the light bouncing off the pavement.
        P.linePath([cx - hw, cy + hh * 0.95, cx, cy + hh, cx + hw, cy + hh * 0.95], 1.4 * s,
          { color: warmer(brick, 2.6), alpha: 0.35 });
        if (gy === sooty) P.poly(shape, { color: cooler(HEX.inkMid, 0.4), alpha: 0.22 });
        // A chipped corner on the occasional brick.
        if (id > 0.93) {
          P.poly([cx + hw * 0.4, cy - hh, cx + hw, cy - hh, cx + hw, cy - hh * 0.2],
            { color: mixHex(HEX.curb, HEX.roofTerracotta, 0.3), alpha: 0.8 });
        }
      }, { stagger: 0.5, jitter: 0.05 });

      // Efflorescence bloom and a damp cool stain — the deliberate irregularity.
      P.blob(r.range(0, P.w), r.range(0, P.h), r.range(50, 120) * s, HEX.curb, { alpha: 0.22, sy: 0.7 });
      P.blob(r.range(0, P.w), r.range(0, P.h), r.range(60, 140) * s, cooler(HEX.roofRust, 2), { alpha: 0.16, sy: 1.4 });
      P.soften(0.7 * s, 0.28);
      P.quantize(16, 0.35);
    },
    height(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#3c3c3c');
      latticeCells(P, 9, 30, (cx, cy, id, gx, gy, cw, ch) => {
        const shape = cellShape(r, cx, cy, cw * 0.455, ch * 0.4, 0.03, 22, 7);
        P.poly(shape, { color: '#d8d8d8', alpha: 1 });
        P.poly(cellShape(r, cx, cy, cw * 0.4, ch * 0.32, 0.05, 22, 7), { color: '#eaeaea', alpha: 0.8 });
      }, { stagger: 0.5, jitter: 0.05 });
      P.soften(1.3 * s, 0.6);
    },
    normalStrength: 2.2,
  },

  /**
   * Terracotta barrel roof tiles. Rows lap downhill, so each row casts a hard
   * cool shadow onto the row below — that shadow line is what makes a roof read
   * from 200 m away. Moss collects in the pan, lichen on the crest.
   */
  roofTile: {
    px: 512, tile: 1.5,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cols = 6, rows = 5;
      const cw = P.w / cols, ch = P.h / rows;
      P.base(shiftHex(HEX.roofRust, -0.01, 1.05, -0.16));

      // Draw bottom-to-top so upper rows overlap the tops of lower rows.
      for (let gy = rows - 1; gy >= 0; gy--) {
        for (let gx = 0; gx < cols; gx++) {
          const cx = (gx + 0.5) * cw;
          const top = gy * ch - ch * 0.34;
          const bot = (gy + 1) * ch + ch * 0.03;
          const id = (((gx * 92837111) ^ (gy * 689287499)) >>> 8 & 1023) / 1023;
          // Weathered clay: the palette terracotta at full chroma is a traffic
          // cone, so every tile is knocked back and the family spread is small.
          const tone = id < 0.45 ? HEX.roofTerracotta
            : id < 0.72 ? mixHex(HEX.roofRust, HEX.roofTerracotta, 0.5)
              : id < 0.88 ? mixHex(HEX.roofTerracotta, HEX.wallOchre, 0.4)
                : mixHex(HEX.roofRust, HEX.rockDeep, 0.35);
          const tile = shiftHex(tone, r.gauss(0, 0.007), r.range(0.62, 0.85), r.gauss(0, 0.035));

          // Tile body: a barrel, so the cross-section is a horizontal gradient.
          const hw = cw * 0.52;
          const body = [];
          const segs = 12;
          for (let k = 0; k <= segs; k++) {
            const t = k / segs;
            body.push(cx - hw + 2 * hw * t, top + (t < 0.02 || t > 0.98 ? 0 : r.gauss(0, 0.8 * s)));
          }
          // scalloped bottom lip
          for (let k = segs; k >= 0; k--) {
            const t = k / segs;
            body.push(cx - hw + 2 * hw * t, bot + sin(t * PI) * ch * 0.11 + r.gauss(0, 0.6 * s));
          }
          P.polyGrad(body, (g) => {
            const grad = g.createLinearGradient(cx - hw, 0, cx + hw, 0);
            grad.addColorStop(0, cooler(tile, 2.1));
            grad.addColorStop(0.18, cooler(tile, 0.7));
            grad.addColorStop(0.42, warmer(tile, 1.7));
            grad.addColorStop(0.62, tile);
            grad.addColorStop(0.88, cooler(tile, 1.5));
            grad.addColorStop(1, cooler(tile, 2.4));
            return grad;
          });
          // Brush marks running downhill along the barrel.
          for (let k = 0; k < 9; k++) {
            const px = cx + r.gauss(0, hw * 0.55);
            P.stroke(px, top + r.range(0, ch * 0.4), PI / 2 + r.gauss(0, 0.05), r.range(ch * 0.5, ch * 1.3),
              r.range(2, 6) * s, { color: r.chance(0.5) ? warmer(tile, 2) : cooler(tile, 1.8), alpha: r.range(0.1, 0.26), profile: 'chisel' });
          }
          // Crest highlight and the deep valley between tiles.
          P.stroke(cx - hw * 0.28, top, PI / 2, bot - top, hw * 0.42,
            { color: warmer(tile, 2.4), alpha: 0.22, profile: 'flat' });
          P.stroke(cx + hw, top, PI / 2, bot - top, hw * 0.2,
            { color: mixHex(cooler(tile, 3), HEX.shadowTint, 0.35), alpha: 0.5, profile: 'flat' });

          // Lap shadow onto the row below, plus the dark underside of the lip.
          // This band is what makes a roof legible from 200 m.
          P.stroke(cx - hw, bot + ch * 0.03, 0, cw * 1.06, ch * 0.22,
            { color: mixHex(HEX.roofRust, HEX.shadowTint, 0.68), alpha: 0.7, profile: 'flat', curve: 0.05 });
          P.stroke(cx - hw, bot - ch * 0.02, 0, cw * 1.06, ch * 0.07,
            { color: mixHex(warmer(tile, 2.2), HEX.sand, 0.3), alpha: 0.45, profile: 'flat', curve: 0.04 });

          // Moss in the pan, on a minority of tiles.
          if (id > 0.62) {
            for (let k = 0; k < 16; k++) {
              P.dab(cx + r.gauss(hw * 0.7, hw * 0.3), r.range(bot - ch * 0.5, bot), r.range(1.5, 5) * s, r.range(1.5, 4) * s,
                r.range(0, PI), { color: r.pick([HEX.grassDeep, HEX.leafDeep, HEX.grassMid]), alpha: r.range(0.15, 0.42), jag: 0.7 });
            }
          }
          // Chipped lip on the occasional tile.
          if (id > 0.9) {
            P.dab(cx + r.gauss(0, hw * 0.5), bot + ch * 0.05, r.range(4, 9) * s, r.range(3, 6) * s, 0,
              { color: mixHex(HEX.roofRust, HEX.shadowTint, 0.5), alpha: 0.6, jag: 0.5 });
          }
        }
      }
      // Overall sun sweep across the roof plane, plus a whitish lime wash streak.
      P.blob(P.w * 0.3, P.h * 0.25, P.w * 0.5, warmer(HEX.roofTerracotta, 1.5), { alpha: 0.1 });
      P.soften(0.7 * s, 0.3);
      P.quantize(16, 0.35);
    },
    height(P) {
      const s = P.w / 512;
      const cols = 6, rows = 5;
      const cw = P.w / cols, ch = P.h / rows;
      P.base('#2a2a2a');
      for (let gy = rows - 1; gy >= 0; gy--) {
        for (let gx = 0; gx < cols; gx++) {
          const cx = (gx + 0.5) * cw;
          const top = gy * ch - ch * 0.34, bot = (gy + 1) * ch + ch * 0.03;
          const hw = cw * 0.52;
          const body = [cx - hw, top, cx + hw, top, cx + hw, bot, cx - hw, bot];
          P.polyGrad(body, (g) => {
            const grad = g.createLinearGradient(cx - hw, 0, cx + hw, 0);
            grad.addColorStop(0, '#4a4a4a');
            grad.addColorStop(0.35, '#e6e6e6');
            grad.addColorStop(0.62, '#c8c8c8');
            grad.addColorStop(1, '#3c3c3c');
            return grad;
          });
          P.stroke(cx - hw, bot, 0, cw * 1.05, ch * 0.14, { color: '#1e1e1e', alpha: 0.7, profile: 'flat' });
        }
      }
      P.soften(1.2 * s, 0.55);
    },
    normalStrength: 2.8,
  },

  /** Corrugated metal roofing: ribbed, faded blue-grey, rust running downhill. */
  roofMetal: {
    px: 512, tile: 2,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Faded painted steel: the palette roof blue at full strength is a
      // swimming-pool colour, so it gets knocked toward stone and warmed.
      const base = shiftHex(mixHex(HEX.roofBlue, HEX.rock, 0.55), 0.01, 0.65, 0.04);
      P.base(base);
      const ribs = 10;
      const rw = P.w / ribs;
      for (let i = 0; i < ribs; i++) {
        const x = i * rw;
        // Each rib: cool trough, warm crest highlight, hard shadow on one side.
        P.wrapDraw(x - rw, -1, x + rw * 2, P.h + 1, (g) => {
          const grad = g.createLinearGradient(x, 0, x + rw, 0);
          grad.addColorStop(0, mixHex(cooler(base, 1.8), HEX.shadowTint, 0.25));
          grad.addColorStop(0.3, cooler(base, 0.8));
          grad.addColorStop(0.55, warmer(base, 1.6));
          grad.addColorStop(0.72, base);
          grad.addColorStop(1, mixHex(cooler(base, 2), HEX.shadowTint, 0.3));
          g.fillStyle = grad;
          g.fillRect(x, -1, rw, P.h + 2);
        });
        // Paint drag along the rib.
        for (let k = 0; k < 12; k++) {
          P.stroke(x + r.range(0, rw), r.range(-40, P.h), PI / 2 + r.gauss(0, 0.02),
            r.range(80, 340) * s, r.range(1.6, 5) * s,
            { color: r.chance(0.5) ? warmer(base, 2) : cooler(base, 1.6), alpha: r.range(0.08, 0.2), profile: 'chisel', segs: 16 });
        }
      }
      // Rust: warm orange bleeding downhill from the fixings.
      for (let i = 0; i < 12; i++) {
        const x = round(r.range(0, ribs)) * rw + rw * r.range(0.35, 0.75);
        const y = r.range(0, P.h);
        P.blob(x, y, r.range(8, 22) * s, HEX.roofRust, { alpha: 0.5, sy: 0.8 });
        P.stroke(x, y, PI / 2, r.range(40, 170) * s, r.range(5, 14) * s,
          { color: mixHex(HEX.roofRust, HEX.earth, 0.35), alpha: 0.35, profile: 'tail', segs: 14 });
        for (let k = 0; k < 14; k++) {
          P.dab(x + r.gauss(0, 7 * s), y + r.range(0, 90) * s, r.range(1.5, 4.5) * s, r.range(2, 7) * s,
            PI / 2, { color: r.pick([HEX.roofRust, HEX.earth, warmer(HEX.roofRust, 1.4)]), alpha: r.range(0.15, 0.45), jag: 0.6 });
        }
        // The fixing itself: a bright bolt head with a cool shadow.
        P.dab(x + 1.2 * s, y + 1.6 * s, 3.2 * s, 3.2 * s, 0, { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.4), alpha: 0.7 });
        P.dab(x, y, 3 * s, 3 * s, 0, { color: warmer(HEX.rock, 1.8), alpha: 0.9, jag: 0.25 });
      }
      // Dents and a lifted sheet edge.
      for (let i = 0; i < 8; i++) {
        P.dab(r.range(0, P.w), r.range(0, P.h), r.range(10, 30) * s, r.range(6, 18) * s, r.gauss(PI / 2, 0.3),
          { color: r.chance(0.5) ? cooler(base, 2) : warmer(base, 2), alpha: 0.16, jag: 0.4 });
      }
      P.soften(0.7 * s, 0.25);
      P.quantize(14, 0.4);
    },
    height(P) {
      const ribs = 10, rw = P.w / ribs;
      for (let i = 0; i < ribs; i++) {
        const x = i * rw;
        P.wrapDraw(x - 1, -1, x + rw + 1, P.h + 1, (g) => {
          const grad = g.createLinearGradient(x, 0, x + rw, 0);
          grad.addColorStop(0, '#2c2c2c');
          grad.addColorStop(0.5, '#f0f0f0');
          grad.addColorStop(1, '#2c2c2c');
          g.fillStyle = grad;
          g.fillRect(x, -1, rw, P.h + 2);
        });
      }
      P.soften(1.1 * (P.w / 512), 0.4);
    },
    normalStrength: 3.0,
  },

  /** Weathered timber decking / fence boards. Grain along X, gaps between boards. */
  woodPlank: {
    px: 512, tile: 2,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const boards = 6;
      const bh = P.h / boards;
      P.base(cooler(HEX.woodDark, 1.2));
      for (let i = 0; i < boards; i++) {
        const y0 = i * bh;
        const tint = r.next();
        const boardHex = shiftHex(
          tint < 0.3 ? HEX.wood : tint < 0.6 ? mixHex(HEX.wood, HEX.woodDark, 0.4) : mixHex(HEX.wood, HEX.sand, 0.3),
          r.gauss(0, 0.012), r.range(0.8, 1.15), r.gauss(0, 0.04));
        // Board face.
        P.wrapDraw(-1, y0 + 1, P.w + 1, y0 + bh - 1, (g) => {
          const grad = g.createLinearGradient(0, y0, 0, y0 + bh);
          grad.addColorStop(0, cooler(boardHex, 1.1));
          grad.addColorStop(0.25, warmer(boardHex, 1.5));
          grad.addColorStop(0.75, boardHex);
          grad.addColorStop(1, cooler(boardHex, 1.6));
          g.fillStyle = grad;
          g.fillRect(-1, y0 + 1.5 * s, P.w + 2, bh - 3 * s);
        });
        // Grain, clipped to this board by construction (strokes stay inside).
        for (let k = 0; k < 40; k++) {
          const yy = y0 + r.range(3 * s, bh - 3 * s);
          P.stroke(r.range(-60, P.w), yy, r.gauss(0, 0.02), r.range(120, 520) * s, r.range(0.8, 3.2) * s,
            { color: r.chance(0.6) ? shiftHex(boardHex, -0.01, 1.1, -0.14) : warmer(boardHex, 1.8), alpha: r.range(0.12, 0.32), profile: 'nib', curve: r.gauss(0, 0.05), segs: 20 });
        }
        // A knot or two.
        if (r.chance(0.7)) {
          const kx = r.range(0, P.w), ky = y0 + bh * r.range(0.3, 0.7);
          const kr = r.range(4, 9) * s;
          for (let q = 5; q >= 1; q--) {
            P.dab(kx, ky, kr * (0.4 + q * 0.3), kr * (0.3 + q * 0.16), 0,
              { color: q > 2 ? cooler(boardHex, 1.4) : shiftHex(boardHex, -0.02, 1.2, -0.24), alpha: 0.24, jag: 0.25 });
          }
        }
        // End split and nail heads.
        if (r.chance(0.55)) {
          const sx = r.range(0, P.w);
          P.stroke(sx, y0 + bh * 0.5, r.gauss(0, 0.06), r.range(40, 140) * s, r.range(1, 2.2) * s,
            { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.4), alpha: 0.5, profile: 'nib' });
        }
        for (let k = 0; k < 2; k++) {
          const nx = r.range(0, P.w), ny = y0 + bh * r.range(0.2, 0.8);
          P.dab(nx + 1 * s, ny + 1.2 * s, 2.6 * s, 2.6 * s, 0, { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.5), alpha: 0.6 });
          P.dab(nx, ny, 2.2 * s, 2.2 * s, 0, { color: mixHex(HEX.rock, HEX.roofRust, 0.35), alpha: 0.8, jag: 0.3 });
        }
        // Shadow in the gap below the board, warm bounce on the board's bottom.
        P.stroke(0, y0 + bh - 1.2 * s, 0, P.w, 3.2 * s,
          { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.55), alpha: 0.65, profile: 'flat' });
        P.stroke(0, y0 + 2.2 * s, 0, P.w, 2 * s, { color: warmer(boardHex, 2.4), alpha: 0.28, profile: 'flat' });
      }
      P.soften(0.7 * s, 0.28);
      P.quantize(15, 0.4);
    },
    height(P) {
      const boards = 6, bh = P.h / boards, s = P.w / 512;
      P.base('#181818');
      for (let i = 0; i < boards; i++) {
        const y0 = i * bh;
        P.wrapDraw(-1, y0, P.w + 1, y0 + bh, (g) => {
          const grad = g.createLinearGradient(0, y0, 0, y0 + bh);
          grad.addColorStop(0, '#8a8a8a');
          grad.addColorStop(0.2, '#e4e4e4');
          grad.addColorStop(0.8, '#d0d0d0');
          grad.addColorStop(1, '#6a6a6a');
          g.fillStyle = grad;
          g.fillRect(-1, y0 + 2 * s, P.w + 2, bh - 4 * s);
        });
        for (let k = 0; k < 30; k++) {
          P.stroke(P.rng.range(-40, P.w), y0 + P.rng.range(4 * s, bh - 4 * s), 0,
            P.rng.range(120, 400) * s, P.rng.range(1, 3) * s, { color: '#a0a0a0', alpha: 0.3, profile: 'nib' });
        }
      }
      P.soften(1.2 * s, 0.5);
    },
    normalStrength: 2.2,
  },

  /** Shoji screen: warm translucent paper over a timber lattice. */
  shoji: {
    px: 512, tile: 1.5,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(mixHex(HEX.paper, HEX.wallCream, 0.45));
      // Paper: long fibres, faint blotching, a warm glow from behind.
      for (let i = 0; i < 22; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(50, 180) * s,
          r.chance(0.6) ? warmer(HEX.paper, 0.8) : cooler(HEX.paperShade, 0.5), { alpha: r.range(0.05, 0.13), sy: r.range(0.5, 1.5) });
      }
      for (let i = 0; i < 260; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.chance(0.5) ? r.gauss(0, 0.12) : r.gauss(PI / 2, 0.12),
          r.range(20, 110) * s, r.range(0.7, 2) * s,
          { color: r.chance(0.5) ? HEX.paperShade : warmer(HEX.paper, 1.2), alpha: r.range(0.06, 0.16), profile: 'nib' });
      }
      // Lattice: 4 x 5 panes, timber with its own grain, cool shadow beneath.
      const vx = 4, hz = 5;
      const bar = 5 * s;
      for (let i = 0; i <= vx; i++) {
        const x = (i / vx) * P.w;
        P.stroke(x + 1.6 * s, -20, PI / 2, P.h + 40, bar * 1.2, { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.4), alpha: 0.28, profile: 'flat' });
        P.stroke(x, -20, PI / 2, P.h + 40, bar, { color: HEX.wood, alpha: 0.92, profile: 'flat' });
        P.stroke(x - bar * 0.28, -20, PI / 2, P.h + 40, bar * 0.32, { color: warmer(HEX.wood, 1.8), alpha: 0.55, profile: 'flat' });
      }
      for (let i = 0; i <= hz; i++) {
        const y = (i / hz) * P.h;
        P.stroke(-20, y + 1.6 * s, 0, P.w + 40, bar * 1.2, { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.4), alpha: 0.28, profile: 'flat' });
        P.stroke(-20, y, 0, P.w + 40, bar, { color: HEX.wood, alpha: 0.92, profile: 'flat' });
        P.stroke(-20, y - bar * 0.28, 0, P.w + 40, bar * 0.32, { color: warmer(HEX.wood, 1.8), alpha: 0.55, profile: 'flat' });
      }
      // One torn pane, patched — the deliberate irregularity.
      const tx = r.int(0, vx - 1), ty = r.int(0, hz - 1);
      const px0 = (tx + 0.5) * (P.w / vx), py0 = (ty + 0.5) * (P.h / hz);
      P.dab(px0, py0, r.range(10, 22) * s, r.range(8, 18) * s, r.range(0, PI),
        { color: cooler(HEX.inkMid, 0.3), alpha: 0.3, jag: 0.8 });
      P.dab(px0 + 3 * s, py0 - 2 * s, r.range(9, 18) * s, r.range(7, 14) * s, r.range(0, PI),
        { color: warmer(HEX.paper, 1.2), alpha: 0.7, jag: 0.6 });
      P.soften(0.6 * s, 0.25);
    },
  },

  /**
   * A lit window: recessed frame, warm interior glow, a curtain, a plant on the
   * sill. Every window in town gets depth from this rather than from geometry.
   */
  windowLit: {
    px: 512, tile: 2, clamp: true,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Reveal: the dark cool inside of the opening.
      P.base(mixHex(HEX.inkDark, HEX.shadowTint, 0.5));
      P.gradGlaze([[0, cooler(HEX.inkDark, 0.4)], [1, mixHex(HEX.inkMid, HEX.shadowTint, 0.6)]], 0, 0, 0, P.h, 0.7);

      // Interior glow — warm, off-centre, like a single lamp deeper in the room.
      const gx = P.w * r.range(0.35, 0.62), gy = P.h * r.range(0.42, 0.62);
      P.blob(gx, gy, P.w * 0.62, HEX.sunWarm, { alpha: 0.85, sy: 1.1 });
      P.blob(gx, gy, P.w * 0.3, HEX.sunCore, { alpha: 0.8 });
      P.blob(gx - P.w * 0.1, gy + P.h * 0.2, P.w * 0.4, HEX.popOrange, { alpha: 0.3 });

      // Curtain: a soft warm mass with vertical folds hanging on one side.
      const side = r.chance(0.5) ? 0 : 1;
      for (let i = 0; i < 12; i++) {
        const x = side ? P.w - i * (P.w * 0.035) : i * (P.w * 0.035);
        P.stroke(x, -10, PI / 2 + r.gauss(0, 0.03), P.h + 20, r.range(6, 20) * s,
          { color: i % 2 ? mixHex(HEX.wallCream, HEX.sunWarm, 0.4) : mixHex(HEX.wallPink, HEX.paperShade, 0.4), alpha: r.range(0.35, 0.7), profile: 'flat' });
      }
      // Objects in the room, read as silhouettes against the glow.
      P.poly([P.w * 0.08, P.h, P.w * 0.08, P.h * 0.66, P.w * 0.34, P.h * 0.6, P.w * 0.36, P.h],
        { color: mixHex(HEX.inkDark, HEX.woodDark, 0.4), alpha: 0.75 });
      // A plant on the sill.
      const plx = P.w * r.range(0.55, 0.8), ply = P.h * 0.9;
      P.poly([plx - 12 * s, ply, plx + 12 * s, ply, plx + 9 * s, ply + 22 * s, plx - 9 * s, ply + 22 * s],
        { color: mixHex(HEX.roofTerracotta, HEX.inkDark, 0.35), alpha: 0.9 });
      for (let k = 0; k < 14; k++) {
        const a = -PI / 2 + r.gauss(0, 0.9);
        P.stroke(plx + r.gauss(0, 5 * s), ply, a, r.range(14, 42) * s, r.range(2, 5) * s,
          { color: r.pick([HEX.leafDeep, HEX.leafShadow, HEX.leafMid]), alpha: 0.85, profile: 'tail', curve: r.gauss(0, 0.6) });
      }

      // Glass: cool reflected sky sliding down from the top-left, painted as
      // two or three hard-edged streaks (never a soft gloss ramp).
      for (let i = 0; i < 3; i++) {
        P.stroke(P.w * r.range(-0.1, 0.5), P.h * -0.1, r.range(1.0, 1.35), P.h * r.range(0.8, 1.5),
          P.w * r.range(0.04, 0.14), { color: HEX.skyBounce, alpha: r.range(0.1, 0.22), profile: 'chisel' });
      }
      // Mullions and the frame, on top of the glass.
      const frame = 12 * s;
      P.g.save();
      P.g.strokeStyle = mixHex(HEX.wallCream, HEX.wood, 0.35);
      P.g.lineWidth = frame;
      P.g.strokeRect(frame * 0.5, frame * 0.5, P.w - frame, P.h - frame);
      P.g.strokeStyle = mixHex(HEX.inkDark, HEX.shadowTint, 0.4);
      P.g.lineWidth = frame * 0.35;
      P.g.globalAlpha = 0.5;
      P.g.strokeRect(frame * 1.25, frame * 1.25, P.w - frame * 2.5, P.h - frame * 2.5);
      P.g.restore();
      P.stroke(P.w * 0.5, 0, PI / 2, P.h, frame * 0.5, { color: mixHex(HEX.wallCream, HEX.wood, 0.3), alpha: 0.95, profile: 'flat' });
      P.stroke(0, P.h * 0.45, 0, P.w, frame * 0.45, { color: mixHex(HEX.wallCream, HEX.wood, 0.3), alpha: 0.95, profile: 'flat' });
      // Warm top-lit edge on the frame, cool shadow under it.
      P.stroke(0, P.h * 0.45 - frame * 0.3, 0, P.w, frame * 0.18, { color: warmer(HEX.wallCream, 1.6), alpha: 0.6, profile: 'flat' });
      P.stroke(0, P.h * 0.45 + frame * 0.35, 0, P.w, frame * 0.22, { color: mixHex(HEX.inkMid, HEX.shadowTint, 0.5), alpha: 0.5, profile: 'flat' });
      // Grime in the corners.
      for (let i = 0; i < 4; i++) {
        P.blob((i % 2) * P.w, floor(i / 2) * P.h, P.w * 0.22, mixHex(HEX.inkMid, HEX.shadowTint, 0.6), { alpha: 0.3 });
      }
    },
  },

  /** Plain woven cloth — awnings, sails, market canvas, seat fabric. */
  fabric: {
    px: 512, tile: 1,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Undyed linen: neutral warm cream. Pushing hue per thread turned the
      // earlier version pink and made the weave read as chroma noise, so the
      // thread variation here is almost entirely in value.
      const base = mixHex(HEX.wallCream, HEX.paper, 0.3);
      // Value spread has to be wide enough to survive mipping: the earlier
      // ±4% swing washed out to a flat cream card at any distance. Linen has a
      // genuinely visible light/dark checker at the crossings.
      const litT = shiftHex(base, 0.004, 0.5, 0.055);
      const darkT = shiftHex(base, -0.012, 0.95, -0.155);
      P.base(base);
      // Cloth is a *rhythm*, and the previous pass destroyed it by picking each
      // thread's tone with a coin flip: a random light/dark value per thread is
      // by definition noise, and 26 columns of noise is indistinguishable from
      // static. Every thread now carries the same crown-and-channel shading —
      // lit along its centre, shadowed in the gap beside it — and the only
      // randomness left is a small per-thread jitter in width and alpha, which
      // is the amount of variation a hand loom actually produces.
      const threads = 22;
      const tw = P.w / threads;
      for (let i = 0; i < threads; i++) {
        const x = i * tw + tw * 0.5;
        // Channel shadow first, so the thread crown overlaps it cleanly.
        P.stroke(x + tw * 0.5, -10, PI / 2, P.h + 20, tw * 0.42,
          { color: darkT, alpha: 0.5, profile: 'flat' });
        P.stroke(x, -10, PI / 2, P.h + 20, tw * 0.8,
          { color: mixHex(base, litT, 0.55), alpha: r.range(0.62, 0.78), profile: 'flat' });
        P.stroke(x - tw * 0.12, -10, PI / 2, P.h + 20, tw * 0.26,
          { color: litT, alpha: r.range(0.4, 0.6), profile: 'flat' });
      }
      // Weft: every crossing passes over one warp and under the next, which is
      // what makes plain weave legible. The over-segments are drawn lit, the
      // under-segments are skipped entirely so the warp shows through.
      for (let i = 0; i < threads; i++) {
        const y = i * tw + tw * 0.5;
        for (let k = 0; k < threads; k += 2) {
          const x = (k + (i % 2)) * tw;
          P.stroke(x - tw * 0.1, y + tw * 0.42, 0, tw * 2.1, tw * 0.34,
            { color: darkT, alpha: 0.42, profile: 'chisel' });
          P.stroke(x, y, 0, tw * 2, tw * 0.76,
            { color: mixHex(base, litT, 0.7), alpha: r.range(0.66, 0.84), profile: 'chisel' });
          P.stroke(x, y - tw * 0.14, 0, tw * 1.8, tw * 0.22,
            { color: warmer(litT, 0.8), alpha: r.range(0.3, 0.5), profile: 'chisel' });
        }
      }
      // Slubs: thick irregular threads, the signature of hand-loomed cloth.
      for (let i = 0; i < 26; i++) {
        const vert = r.chance(0.5);
        P.stroke(r.range(0, P.w), r.range(0, P.h), vert ? PI / 2 : 0, r.range(30, 160) * s, r.range(2.4, 6) * s,
          { color: r.chance(0.5) ? warmer(base, 2) : mixHex(base, HEX.earth, 0.25), alpha: r.range(0.2, 0.45), profile: 'chisel' });
      }
      // Broad soft folds so the cloth doesn't look ironed flat.
      for (let i = 0; i < 8; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(60, 200) * s,
          r.chance(0.5) ? warmer(base, 1.4) : mixHex(cooler(base, 1.4), HEX.shadowTint, 0.2), { alpha: r.range(0.06, 0.14), sy: r.range(0.3, 1.2), ang: r.range(0, PI) });
      }
      P.soften(0.6 * s, 0.3);
    },
  },

  /**
   * A festival banner: bold horizontal bands in ember pop colours with a
   * hand-inked sun disc, painted onto woven cloth so the weave shows through.
   */
  banner: {
    px: 512, tile: 2, clamp: true,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cloth = mixHex(HEX.paper, HEX.wallCream, 0.5);
      P.base(cloth);
      // bands
      const bands = [
        { t: 0.0, h: 0.14, c: HEX.popRed },
        { t: 0.14, h: 0.06, c: HEX.popYellow },
        { t: 0.78, h: 0.08, c: HEX.popYellow },
        { t: 0.86, h: 0.14, c: HEX.popRed },
      ];
      for (const b of bands) {
        for (let i = 0; i < 26; i++) {
          P.stroke(-20, P.h * (b.t + r.range(0.01, b.h - 0.01)), r.gauss(0, 0.006), P.w + 40, P.h * b.h * r.range(0.18, 0.4),
            { color: r.chance(0.5) ? b.c : warmer(b.c, 0.8), alpha: r.range(0.25, 0.6), profile: 'chisel' });
        }
      }
      // Sun disc, brushed in with a visible loaded-brush edge.
      const cx = P.w * 0.5, cy = P.h * 0.5, R = P.w * 0.2;
      for (let i = 0; i < 34; i++) {
        const a = (i / 34) * TAU;
        P.dab(cx + cos(a) * R * 0.45, cy + sin(a) * R * 0.45, R * 0.48, R * 0.44, a,
          { color: i % 3 === 0 ? warmer(HEX.popMagenta, 1.2) : HEX.popMagenta, alpha: 0.5, jag: 0.2 });
      }
      P.dab(cx, cy, R * 0.82, R * 0.82, 0, { color: HEX.popMagenta, alpha: 0.85, jag: 0.09 });
      P.dab(cx - R * 0.2, cy - R * 0.22, R * 0.4, R * 0.34, 0, { color: warmer(HEX.popMagenta, 1.6), alpha: 0.4, jag: 0.3 });
      // Rays: short, chunky and well clear of the disc, so it reads as a printed
      // sun motif rather than a virus particle.
      for (let i = 0; i < 10; i++) {
        const a = (i / 10) * TAU + 0.13;
        P.stroke(cx + cos(a) * R * 1.16, cy + sin(a) * R * 1.16, a, R * r.range(0.16, 0.26), R * r.range(0.13, 0.2),
          { color: HEX.popMagenta, alpha: 0.8, profile: 'brush' });
      }
      // Cloth weave and folds over the top so the print sits *in* the fabric.
      for (let i = 0; i < 200; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.chance(0.5) ? 0 : PI / 2, r.range(15, 70) * s, r.range(1, 2.6) * s,
          { color: r.chance(0.5) ? HEX.paper : HEX.paperShade, alpha: r.range(0.05, 0.14), profile: 'nib' });
      }
      for (let i = 0; i < 7; i++) {
        P.stroke(r.range(0, P.w), -10, PI / 2 + r.gauss(0, 0.05), P.h + 20, r.range(14, 50) * s,
          { color: r.chance(0.5) ? mixHex(HEX.inkMid, HEX.shadowTint, 0.5) : HEX.paper, alpha: r.range(0.05, 0.11), profile: 'chisel' });
      }
      // Frayed bottom hem and stitching.
      P.stroke(-10, P.h * 0.985, 0, P.w + 20, 3 * s, { color: mixHex(HEX.inkMid, HEX.shadowTint, 0.4), alpha: 0.4, profile: 'flat' });
      for (let i = 0; i < 40; i++) {
        P.stroke(r.range(0, P.w), P.h * 0.995, PI / 2 + r.gauss(0, 0.4), r.range(3, 10) * s, r.range(1, 2) * s,
          { color: HEX.paperShade, alpha: 0.7, profile: 'tail' });
      }
      P.soften(0.5 * s, 0.25);
    },
  },

  /**
   * A shop sign board: aged timber, cream ground, and three brush-painted
   * character-like glyphs. The glyph forms are invented (stacked bars, stems and
   * flicks) — they read as calligraphy at speed without imitating real text.
   */
  signKanji: {
    px: 512, tile: 1.2,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      woodGrain(P, { baseHex: mixHex(HEX.wood, HEX.woodDark, 0.3), ang: PI / 2, lines: 60, knots: 1, span: P.h });
      // Cream ground panel with a hand-cut edge.
      const m = 26 * s;
      const panel = [];
      for (let i = 0; i < 20; i++) {
        const t = i / 20;
        // walk the rectangle perimeter with a wobble
        const per = t * 4;
        let x, y;
        if (per < 1) { x = m + (P.w - 2 * m) * per; y = m; }
        else if (per < 2) { x = P.w - m; y = m + (P.h - 2 * m) * (per - 1); }
        else if (per < 3) { x = P.w - m - (P.w - 2 * m) * (per - 2); y = P.h - m; }
        else { x = m; y = P.h - m - (P.h - 2 * m) * (per - 3); }
        panel.push(x + r.gauss(0, 2.5 * s), y + r.gauss(0, 2.5 * s));
      }
      P.poly(panel.map((v, k) => (k % 2 === 0 ? v + 4 * s : v + 5 * s)), { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.5), alpha: 0.5 });
      P.poly(panel, { color: mixHex(HEX.paper, HEX.wallCream, 0.35), alpha: 0.97 });
      for (let i = 0; i < 120; i++) {
        P.stroke(r.range(m, P.w - m), r.range(m, P.h - m), r.gauss(0, 0.2), r.range(20, 90) * s, r.range(2, 7) * s,
          { color: r.chance(0.5) ? HEX.paperShade : warmer(HEX.paper, 0.9), alpha: r.range(0.05, 0.13), profile: 'chisel' });
      }
      // Glyphs down the board.
      const ink = HEX.inkDark;
      const glyphs = 3;
      const cell = (P.h - 2 * m) / glyphs;
      for (let gi = 0; gi < glyphs; gi++) {
        const cx = P.w * 0.5, cy = m + cell * (gi + 0.5);
        const R = min(cell, P.w - 2 * m) * 0.36;
        const strokes = r.int(4, 7);
        for (let k = 0; k < strokes; k++) {
          const kind = r.next();
          if (kind < 0.38) {
            // horizontal bar, slight rise, pressed at the end
            const y = cy + r.range(-R, R) * 0.85;
            P.stroke(cx - R * r.range(0.7, 1), y, r.gauss(-0.05, 0.04), R * r.range(1.3, 1.9), R * r.range(0.13, 0.2),
              { color: ink, alpha: r.range(0.85, 1), profile: 'chisel', curve: -0.06 });
          } else if (kind < 0.72) {
            // vertical stem with a dry tail
            const x = cx + r.range(-R, R) * 0.7;
            P.stroke(x, cy - R * r.range(0.8, 1.05), PI / 2 + r.gauss(0, 0.04), R * r.range(1.4, 2), R * r.range(0.12, 0.2),
              { color: ink, alpha: r.range(0.85, 1), profile: 'tail', curve: r.gauss(0, 0.12) });
          } else if (kind < 0.88) {
            // diagonal flick
            const a = r.chance(0.5) ? r.range(0.6, 1.0) : r.range(PI - 1.0, PI - 0.6);
            P.stroke(cx + r.gauss(0, R * 0.4), cy + r.gauss(0, R * 0.4), a, R * r.range(0.7, 1.2), R * r.range(0.1, 0.16),
              { color: ink, alpha: r.range(0.8, 1), profile: 'tail' });
          } else {
            // a dot / short pressed mark
            P.dab(cx + r.gauss(0, R * 0.55), cy + r.gauss(0, R * 0.55), R * 0.16, R * 0.1, r.range(0, PI),
              { color: ink, alpha: 0.95, jag: 0.2 });
          }
        }
        // Ink bleed halo + a lighter second-pass so the ink looks absorbed.
        P.blob(cx, cy, R * 1.3, HEX.inkMid, { alpha: 0.05 });
      }
      // A red seal stamp in the corner — the pop accent.
      const sx = P.w - m - 26 * s, sy = P.h - m - 26 * s;
      P.poly([sx - 15 * s, sy - 15 * s, sx + 15 * s, sy - 16 * s, sx + 16 * s, sy + 15 * s, sx - 14 * s, sy + 16 * s],
        { color: HEX.popRed, alpha: 0.8 });
      for (let k = 0; k < 5; k++) {
        P.stroke(sx - 9 * s, sy - 8 * s + k * 4 * s, r.gauss(0, 0.08), 18 * s, 2 * s,
          { color: mixHex(HEX.paper, HEX.popRed, 0.2), alpha: 0.8, profile: 'chisel' });
      }
      // Sun-bleaching and a chipped corner on the board.
      P.blob(P.w * 0.3, P.h * 0.2, P.w * 0.5, warmer(HEX.paper, 1.2), { alpha: 0.1 });
      P.poly([0, 0, 30 * s, 0, 0, 34 * s], { color: mixHex(HEX.woodDark, HEX.shadowTint, 0.3), alpha: 0.55 });
    },
  },

  /**
   * A neon tube glyph for the night-time shopfronts: a looping magenta/cyan tube
   * with a cream-hot core and a wide soft halo, on transparent, ready for
   * additive blending.
   */
  neonGlyph: {
    px: 512, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      const hue = r.chance(0.5) ? HEX.popMagenta : r.chance(0.5) ? HEX.popCyan : HEX.popViolet;
      const cx = P.w * 0.5, cy = P.h * 0.5, R = P.w * 0.3;
      // Build the tube path: a loop plus a tail, like a script letter.
      const path = [];
      const turns = r.range(1.1, 1.6);
      const n = 60;
      for (let i = 0; i <= n; i++) {
        const t = i / n;
        const a = t * TAU * turns - PI * 0.4;
        const rad = R * (0.55 + 0.45 * sin(t * PI));
        path.push(cx + cos(a) * rad, cy + sin(a) * rad * 0.9);
      }
      const tail = [];
      for (let i = 0; i <= 16; i++) {
        const t = i / 16;
        tail.push(cx + R * (0.3 + t * 1.0), cy + R * (0.6 + sin(t * 2.4) * 0.35));
      }
      // Halo (widest, dimmest) → glow → tube → core.
      for (const layer of [
        { w: 0.30, c: hue, a: 0.10 },
        { w: 0.17, c: hue, a: 0.18 },
        { w: 0.095, c: warmer(hue, 1.4), a: 0.45 },
        { w: 0.05, c: mixHex(hue, HEX.paper, 0.45), a: 0.8 },
        { w: 0.022, c: mixHex(HEX.sunCore, hue, 0.15), a: 0.95 },
      ]) {
        P.ribbon(path, R * layer.w, { color: layer.c, alpha: layer.a, profile: 'flat' });
        P.ribbon(tail, R * layer.w * 0.85, { color: layer.c, alpha: layer.a, profile: 'flat' });
      }
      // Electrode ends and a couple of flicker-dim segments.
      P.dab(path[0], path[1], R * 0.06, R * 0.06, 0, { color: HEX.sunCore, alpha: 0.9 });
      P.dab(tail[tail.length - 2], tail[tail.length - 1], R * 0.055, R * 0.055, 0, { color: HEX.sunCore, alpha: 0.85 });
      for (let i = 0; i < 3; i++) {
        const k = r.int(4, n - 6) * 2;
        P.dab(path[k], path[k + 1], R * 0.07, R * 0.07, 0, { color: '#ffffff', alpha: r.range(0.15, 0.4), mode: 'destination-out', jag: 0.5 });
      }
    },
  },

  // === PARTICLE SPRITES ====================================================

  /**
   * Tyre smoke. A gouache puff: soft warm-cream lit shoulder up-left, cool violet
   * core down-right, torn edges, and interior wisps so it never reads as a
   * radial-gradient blob (the classic "grey circle" failure).
   */
  smokePuff: {
    px: 256, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      const cx = P.w * 0.5, cy = P.h * 0.5, R = P.w * 0.42;
      // Cool underside only — confined to the lower-right so the puff has a
      // clear light direction instead of being uniformly grey.
      for (let i = 0; i < 16; i++) {
        const a = r.gauss(0.85, 1.0), q = pow(r.next(), 0.55) * R * 0.72;
        P.dab(cx + cos(a) * q + R * 0.05, cy + sin(a) * q + R * 0.07,
          r.range(0.3, 0.52) * R, r.range(0.26, 0.46) * R, r.range(0, PI),
          { color: r.chance(0.45) ? HEX.smokeDark : mixHex(HEX.smokeMid, HEX.shadowTint, 0.3), alpha: r.range(0.3, 0.5), jag: 0.4, blur: 3 });
      }
      // Main body, light and slightly warm.
      for (let i = 0; i < 26; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.65) * R * 0.66;
        P.dab(cx + cos(a) * q, cy + sin(a) * q,
          r.range(0.26, 0.46) * R, r.range(0.22, 0.4) * R, r.range(0, PI),
          { color: r.chance(0.55) ? HEX.smokeLight : HEX.smokeMid, alpha: r.range(0.4, 0.7), jag: 0.45, blur: 2 });
      }
      // Warm lit shoulder — the sun catching the top of the puff.
      for (let i = 0; i < 18; i++) {
        const a = r.gauss(-2.2, 0.65), q = R * r.range(0.25, 0.6);
        P.dab(cx + cos(a) * q, cy + sin(a) * q, R * r.range(0.16, 0.3), R * r.range(0.14, 0.26),
          r.range(0, PI), { color: r.chance(0.5) ? mixHex(HEX.smokeLight, HEX.sunWarm, 0.45) : mixHex(HEX.cloudLit, HEX.sunCore, 0.3), alpha: r.range(0.4, 0.75), jag: 0.5, blur: 2 });
      }
      // Torn wisps trailing off the silhouette, curling with the airflow.
      for (let i = 0; i < 18; i++) {
        const a = r.range(0, TAU);
        const q = R * r.range(0.6, 0.9);
        P.stroke(cx + cos(a) * q, cy + sin(a) * q, a + r.gauss(0, 0.7), R * r.range(0.2, 0.55), R * r.range(0.05, 0.12),
          { color: r.chance(0.5) ? HEX.smokeMid : HEX.smokeDark, alpha: r.range(0.1, 0.25), profile: 'tail', curve: r.gauss(0, 0.9), blur: 2 });
      }
      // Holes so light reads through the puff.
      for (let i = 0; i < 10; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.5) * R * 0.7;
        P.dab(cx + cos(a) * q, cy + sin(a) * q, R * r.range(0.06, 0.16), R * r.range(0.05, 0.13), r.range(0, PI),
          { color: '#ffffff', alpha: r.range(0.25, 0.6), mode: 'destination-out', jag: 0.7, blur: 3 });
      }
      // Fade the very edge of the sprite so it can never show a hard square.
      P.wrapDraw(0, 0, P.w, P.h, (g) => {
        const grad = g.createRadialGradient(cx, cy, R * 0.82, cx, cy, R * 1.15);
        grad.addColorStop(0, 'rgba(255,255,255,0)');
        grad.addColorStop(1, 'rgba(255,255,255,1)');
        g.globalCompositeOperation = 'destination-out';
        g.fillStyle = grad;
        g.fillRect(0, 0, P.w, P.h);
      });
    },
  },

  /** Dust kicked off dirt/sand: warmer, grainier, more transparent than smoke. */
  dustPuff: {
    px: 256, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      const cx = P.w * 0.5, cy = P.h * 0.52, R = P.w * 0.44;
      for (let i = 0; i < 34; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.55) * R * 0.72;
        const lit = cos(a - 2.3) > 0;
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(0.24, 0.48) * R, r.range(0.2, 0.4) * R,
          r.range(0, PI), {
            color: lit ? mixHex(HEX.dust, HEX.sunCore, 0.45) : mixHex(HEX.dust, HEX.shadowTint, 0.28),
            alpha: r.range(0.35, 0.65), jag: 0.5, blur: 3,
          });
      }
      // Warm crown, so a dust cloud lit from behind glows the way it does at
      // golden hour rather than sitting there as a brown smudge.
      for (let i = 0; i < 14; i++) {
        const a = r.gauss(-2.2, 0.7), q = R * r.range(0.2, 0.55);
        P.dab(cx + cos(a) * q, cy + sin(a) * q, R * r.range(0.16, 0.3), R * r.range(0.13, 0.24), r.range(0, PI),
          { color: mixHex(HEX.sand, HEX.sunCore, 0.5), alpha: r.range(0.4, 0.7), jag: 0.5, blur: 2 });
      }
      // Grit thrown out of the cloud — the thing that sells it as *dirt* dust.
      for (let i = 0; i < 40; i++) {
        const a = r.range(0, TAU), q = R * r.range(0.4, 1.0);
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(1, 3.5) * (P.w / 256), r.range(1, 3) * (P.w / 256),
          r.range(0, PI), { color: r.pick([HEX.earth, HEX.sand, HEX.earthDeep]), alpha: r.range(0.3, 0.7), jag: 0.6 });
      }
      for (let i = 0; i < 14; i++) {
        const a = r.range(0, TAU), q = R * r.range(0.55, 0.9);
        P.stroke(cx + cos(a) * q, cy + sin(a) * q, a + r.gauss(0, 0.8), R * r.range(0.15, 0.45), R * r.range(0.04, 0.1),
          { color: mixHex(HEX.dust, HEX.paper, 0.3), alpha: r.range(0.1, 0.24), profile: 'tail', curve: r.gauss(0, 1), blur: 2 });
      }
      for (let i = 0; i < 12; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.5) * R * 0.65;
        P.dab(cx + cos(a) * q, cy + sin(a) * q, R * r.range(0.07, 0.17), R * r.range(0.05, 0.14), r.range(0, PI),
          { color: '#ffffff', alpha: r.range(0.3, 0.7), mode: 'destination-out', jag: 0.7, blur: 3 });
      }
      P.wrapDraw(0, 0, P.w, P.h, (g) => {
        const grad = g.createRadialGradient(cx, cy, R * 0.8, cx, cy, R * 1.12);
        grad.addColorStop(0, 'rgba(255,255,255,0)');
        grad.addColorStop(1, 'rgba(255,255,255,1)');
        g.globalCompositeOperation = 'destination-out';
        g.fillStyle = grad;
        g.fillRect(0, 0, P.w, P.h);
      });
    },
  },

  /** A single spark: hot cream core, amber body, cooling red tail. Additive. */
  sparkStreak: {
    px: [256, 64], tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      const cy = P.h * 0.5;
      const path = [];
      for (let i = 0; i <= 12; i++) {
        const t = i / 12;
        path.push(P.w * (0.04 + t * 0.92), cy + sin(t * 3.4) * P.h * 0.12 * (1 - t));
      }
      // A spark is a hot head dragging a cooling tail, so the profile has to
      // swell toward the leading edge (x=1), not away from it.
      for (const layer of [
        { w: 0.95, c: HEX.sparkCool, a: 0.35, b: 3 },
        { w: 0.6, c: HEX.sparkMid, a: 0.6, b: 2 },
        { w: 0.34, c: HEX.sparkHot, a: 0.9, b: 0 },
        { w: 0.16, c: mixHex(HEX.sunCore, HEX.paper, 0.3), a: 1, b: 0 },
      ]) {
        P.ribbon(path, P.h * layer.w, { color: layer.c, alpha: layer.a, profile: 'head', blur: layer.b });
      }
      // Bright head with a tiny burst of secondary sparks.
      const hx = P.w * 0.94, hy = cy;
      P.dab(hx, hy, P.h * 0.3, P.h * 0.3, 0, { color: HEX.sparkMid, alpha: 0.7, blur: 3 });
      P.dab(hx, hy, P.h * 0.16, P.h * 0.16, 0, { color: HEX.sparkHot, alpha: 0.95, blur: 1 });
      P.dab(hx, hy, P.h * 0.08, P.h * 0.08, 0, { color: mixHex(HEX.sunCore, HEX.paper, 0.4), alpha: 1 });
      for (let i = 0; i < 7; i++) {
        const a = r.range(0, TAU);
        P.stroke(hx, hy, a, P.h * r.range(0.18, 0.5), P.h * 0.06,
          { color: r.chance(0.5) ? HEX.sparkHot : HEX.sparkMid, alpha: r.range(0.5, 0.9), profile: 'tail' });
      }
    },
  },

  /** Screen-space speed streak: a long, soft, tapered warm-white smear. */
  speedLine: {
    px: [512, 64], tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      const cy = P.h * 0.5;
      for (let i = 0; i < 6; i++) {
        const pts = [];
        for (let k = 0; k <= 10; k++) {
          const t = k / 10;
          pts.push(P.w * t, cy + r.gauss(0, P.h * 0.05));
        }
        P.ribbon(pts, P.h * (i < 2 ? r.range(0.5, 0.8) : r.range(0.14, 0.4)), {
          color: i < 2 ? mixHex(HEX.cloudLit, HEX.sunWarm, 0.45) : i < 4 ? HEX.paper : HEX.boostCore,
          alpha: i < 2 ? 0.35 : 0.8, profile: 'brush', blur: i < 2 ? 4 : 0,
        });
      }
      // A single hot core so the streak has a bright spine.
      const core = [];
      for (let k = 0; k <= 10; k++) core.push(P.w * (k / 10), cy);
      P.ribbon(core, P.h * 0.24, { color: mixHex(HEX.sunCore, HEX.paper, 0.25), alpha: 1, profile: 'brush' });
      P.ribbon(core, P.h * 0.1, { color: HEX.paper, alpha: 1, profile: 'brush' });
      // Dry-brush breakup so the streak looks drawn, not blitted.
      for (let i = 0; i < 22; i++) {
        P.stroke(r.range(0, P.w), cy + r.gauss(0, P.h * 0.16), r.gauss(0, 0.02), r.range(20, 120), r.range(1, 4),
          { color: '#ffffff', alpha: r.range(0.2, 0.6), mode: 'destination-out', profile: 'brush' });
      }
      // Fade both ends to nothing.
      P.wrapDraw(0, 0, P.w, P.h, (g) => {
        const grad = g.createLinearGradient(0, 0, P.w, 0);
        grad.addColorStop(0, 'rgba(255,255,255,1)');
        grad.addColorStop(0.12, 'rgba(255,255,255,0)');
        grad.addColorStop(0.88, 'rgba(255,255,255,0)');
        grad.addColorStop(1, 'rgba(255,255,255,1)');
        g.globalCompositeOperation = 'destination-out';
        g.fillStyle = grad;
        g.fillRect(0, 0, P.w, P.h);
      });
    },
  },

  // === WATER ===============================================================

  /**
   * Stylised water normal. Rather than an FFT ocean, this is a painted ripple
   * field: two dominant crest directions, cross-chop, and a few concentric
   * rings. Reads as hand-drawn water when the specular slides over it.
   */
  waterNormal: {
    px: 512, tile: 8, normal: true, normalStrength: 1.5,
    draw(P) { RECIPES.waterNormal.height(P); },
    height(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#808080');
      // Long swell crests. Few, wide and smooth: a normal map built from many
      // thin strokes turns into visual noise the moment a specular slides over it.
      for (let i = 0; i < 34; i++) {
        const y = r.range(0, P.h);
        const x = r.range(-100, P.w);
        const ang = r.gauss(0.16, 0.08);
        const len = r.range(300, 700) * s;
        const wid = r.range(26, 62) * s;
        P.stroke(x, y, ang, len, wid, { color: '#d2d2d2', alpha: 0.5, curve: r.gauss(0, 0.25), profile: 'chisel', segs: 20 });
        P.stroke(x, y + wid * 0.95, ang, len, wid * 0.85, { color: '#3e3e3e', alpha: 0.42, curve: r.gauss(0, 0.25), profile: 'chisel', segs: 20 });
      }
      // Cross chop at a different heading.
      for (let i = 0; i < 46; i++) {
        const ang = r.gauss(-1.05, 0.18);
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const len = r.range(90, 260) * s, wid = r.range(12, 34) * s;
        P.stroke(x, y, ang, len, wid, { color: '#c0c0c0', alpha: 0.28, curve: r.gauss(0, 0.35), profile: 'chisel' });
        P.stroke(x + sin(ang) * wid, y - cos(ang) * wid, ang, len, wid * 0.75, { color: '#4e4e4e', alpha: 0.26, curve: r.gauss(0, 0.35), profile: 'chisel' });
      }
      // Concentric rings, as if something dropped in.
      for (let i = 0; i < 7; i++) {
        const cx = r.range(0, P.w), cy = r.range(0, P.h);
        for (let k = 1; k <= r.int(3, 6); k++) {
          const rad = k * r.range(9, 16) * s;
          P.wrapDraw(cx - rad - 6, cy - rad - 6, cx + rad + 6, cy + rad + 6, (g) => {
            g.globalAlpha = 0.22 / k;
            g.strokeStyle = '#dcdcdc';
            g.lineWidth = 3.2 * s;
            g.beginPath();
            g.ellipse(cx, cy, rad, rad * 0.85, 0, 0, TAU);
            g.stroke();
            g.globalAlpha = 0.18 / k;
            g.strokeStyle = '#505050';
            g.beginPath();
            g.ellipse(cx, cy, rad + 3 * s, (rad + 3 * s) * 0.85, 0, 0, TAU);
            g.stroke();
          });
        }
      }
      // Fine glitter chop, driven by fbm so it clusters into patches of ruffled
      // water rather than dusting the whole surface evenly.
      for (let i = 0; i < 220; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const f = fbm2(x / (90 * s), y / (90 * s), 3);
        if (f < 0.55) continue;
        P.stroke(x, y, r.gauss(0.18, 0.25), r.range(14, 44) * s, r.range(3, 8) * s,
          { color: f > 0.63 ? '#e6e6e6' : '#9a9a9a', alpha: 0.22, profile: 'brush' });
      }
      P.soften(3.2 * s, 0.8);
    },
  },

  /** Shoreline foam lace: cream-white, holed, with bubble clusters. */
  waterFoam: {
    px: 512, tile: 6, alpha: true,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // The read we want is *lace*: thick connected ropes of foam with clean
      // open water inside the cells. The previous pass covered nearly the whole
      // tile in small foam dabs and then punched several hundred random holes
      // back out, which is a recipe for television static — the holes landed on
      // top of the ropes as often as inside the cells, so no structure
      // survived. Now the worley boundary decides everything: foam is only ever
      // laid *on* the boundary, and the cell interiors are simply left empty.
      const CELL = 74 * s;              // ≈ 85 cm foam cells on a 6 m tile
      const onEdge = (x, y) => {
        const w2 = worley2(x / CELL, y / CELL);
        return 1 - clamp01((w2.f2 - w2.f1) * 3.1);
      };

      // Rope bodies: few, large, high-alpha dabs walking the cell walls.
      for (let i = 0; i < 2400; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const edge = onEdge(x, y);
        if (edge < 0.62) continue;
        const rad = r.range(9, 26) * s * (0.55 + edge * 0.6);
        P.dab(x, y, rad, rad * r.range(0.55, 0.95), r.range(0, PI),
          { color: r.chance(0.72) ? HEX.waterFoam : mixHex(HEX.waterFoam, HEX.cloudMid, 0.35),
            alpha: r.range(0.55, 0.95), jag: 0.55 });
      }
      // Cool underside: a violet-blue shadow offset down-right from each rope,
      // painted *under* the crest so the foam has thickness rather than being a
      // white sticker. Drawn with `destination-over` so it can only appear in
      // pixels the ropes have not already claimed.
      for (let i = 0; i < 1600; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        if (onEdge(x - 3 * s, y - 4 * s) < 0.66) continue;
        P.dab(x, y, r.range(7, 18) * s, r.range(5, 13) * s, r.range(0, PI),
          { color: mixHex(HEX.waterShallow, HEX.shadowTint, 0.42), alpha: r.range(0.35, 0.7),
            jag: 0.6, mode: 'destination-over' });
      }
      // Streaky drag where the wave pulled back — the only marks allowed to
      // cross a cell, because that is exactly what receding water does.
      for (let i = 0; i < 90; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.gauss(0.25, 0.28), r.range(60, 220) * s, r.range(4, 13) * s,
          { color: r.chance(0.5) ? HEX.waterFoam : HEX.cloudLit, alpha: r.range(0.18, 0.45), profile: 'tail', curve: r.gauss(0, 0.5) });
      }
      // Bubbles: rings clustered on the ropes, not dots scattered everywhere,
      // so they read as surface film rather than as speckle.
      for (let i = 0; i < 700; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        if (onEdge(x, y) < 0.6) continue;
        const rad = r.range(2, 6) * s;
        // Randoms are drawn *outside* the wrap callback: the callback runs up to
        // nine times and every copy must be identical or the tile seams.
        const al = r.range(0.3, 0.7);
        P.wrapDraw(x - rad - 3, y - rad - 3, x + rad + 3, y + rad + 3, (g) => {
          g.globalAlpha = al;
          g.strokeStyle = mixHex(HEX.waterFoam, HEX.waterShallow, 0.3);
          g.lineWidth = 1.5 * s;
          g.beginPath();
          g.arc(x, y, rad, 0, TAU);
          g.stroke();
        });
      }
      // A handful of torn gaps in the ropes themselves, so the lace is not a
      // perfectly closed net. Deliberately few — this is the *irregularity*
      // pass, not the structure pass.
      for (let i = 0; i < 26; i++) {
        P.dab(r.range(0, P.w), r.range(0, P.h), r.range(14, 34) * s, r.range(10, 26) * s, r.range(0, PI),
          { color: '#ffffff', alpha: r.range(0.5, 0.95), mode: 'destination-out', jag: 0.7 });
      }
    },
  },

  /**
   * Caustic net for shallow water and pool floors: bright cell borders in
   * turquoise-cream, doubled at two scales so it shimmers when scrolled.
   */
  causticRamp: {
    px: 512, tile: 6,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(mixHex(HEX.waterDeep, HEX.inkDark, 0.25));
      // Big cells only. Caustics are a *net* of thick bright threads; dusting
      // small bright dots everywhere just produces television static.
      for (const scale of [128, 190]) {
        for (let i = 0; i < 2600; i++) {
          const x = r.range(0, P.w), y = r.range(0, P.h);
          const w2 = worley2(x / (scale * s), y / (scale * s));
          const edge = 1 - clamp01((w2.f2 - w2.f1) * 4.5);
          if (edge < 0.5) continue;
          const bright = pow(edge, 1.4);
          P.dab(x, y, r.range(5, 15) * s, r.range(4, 13) * s, r.range(0, PI), {
            color: bright > 0.78 ? mixHex(HEX.waterFoam, HEX.sunCore, 0.45)
              : bright > 0.55 ? HEX.waterShallow : HEX.waterMid,
            alpha: bright * r.range(0.14, 0.34), jag: 0.4, mode: 'lighter',
          });
        }
      }
      // A ridged-noise pass adds the sinuous secondary caustic threads.
      for (let i = 0; i < 400; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const v = ridged2(x / (110 * s), y / (110 * s), 3);
        if (v < 0.6) continue;
        P.stroke(x, y, r.range(0, TAU), r.range(20, 70) * s, r.range(4, 10) * s,
          { color: mixHex(HEX.waterShallow, HEX.sunCore, 0.35), alpha: (v - 0.58) * 0.6, profile: 'brush', mode: 'lighter', curve: r.gauss(0, 0.6) });
      }
      P.soften(2.6 * s, 0.6);
    },
  },

  // === POST / PAPER ========================================================

  /** Watercolour paper: cold-pressed tooth. Near-neutral so it can multiply. */
  paperGrain: {
    px: 512, tile: 1, role: 'overlay',
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#8c8880');
      // Broad cloudiness from warped fbm — the "sizing" unevenness of real paper.
      // Drawn as big soft washes rather than a dab per sample point: a dab field
      // averages to flat grey, which is exactly what the last pass produced.
      for (let i = 0; i < 90; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const v = warpedFbm2(x / (110 * s), y / (110 * s), 4, 0.7);
        P.blob(x, y, r.range(30, 110) * s, v > 0.5 ? '#a8a298' : '#726e68',
          { alpha: r.range(0.1, 0.24), sy: r.range(0.5, 1.6), ang: r.range(0, PI) });
      }
      // Deckle laid-lines: the widely spaced chain lines of hand-made paper. A
      // very faint rhythm, but it is the thing that says "paper" rather than
      // "noise" once this is multiplied over the whole frame.
      const chain = 7;
      for (let i = 0; i < chain; i++) {
        const x = ((i + 0.5) / chain) * P.w;
        P.stroke(x, -10, PI / 2, P.h + 20, 3.5 * s, { color: '#a6a096', alpha: 0.16, profile: 'flat' });
        P.stroke(x + 4 * s, -10, PI / 2, P.h + 20, 2.5 * s, { color: '#787369', alpha: 0.12, profile: 'flat' });
      }
      // Fibres: long, thin, two crossing directions, with a clear dominant one.
      for (let i = 0; i < 1300; i++) {
        const cross = r.chance(0.3);
        P.stroke(r.range(0, P.w), r.range(0, P.h),
          cross ? r.gauss(PI / 2 + 0.1, 0.4) : r.gauss(0.08, 0.22),
          r.range(18, 110) * s, r.range(0.9, 3.2) * s,
          { color: r.chance(0.5) ? '#b6b0a4' : '#635f59', alpha: r.range(0.12, 0.32), profile: 'nib' });
      }
      // Tooth: tiny bright peaks and their paired shadows.
      granular(P, {
        count: round(1800 * s * s), rMin: 1.1 * s, rMax: 3.2 * s,
        lit: ['#bdb7ac', '#c6c0b5'], dark: ['#5e5a54', '#6a665f'],
        alphaMin: 0.14, alphaMax: 0.34,
      });
      P.soften(0.6 * s, 0.3);
    },
  },

  /**
   * Canvas weave, for the postfx "painted on canvas" pass.
   *
   * The point of a weave overlay is the *rhythm*, so this is drawn as an actual
   * plain weave: every warp passes over one weft and under the next, and each
   * crossing gets a lit crown and a shadow where it dips. Drawing the two thread
   * sets as independent stripe layers (the previous approach) produces a grey
   * hash with no structure — visually indistinguishable from static.
   */
  canvasWeave: {
    px: 512, tile: 1, role: 'overlay',
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#8a8680');
      const threads = 32;                 // ~32 threads per metre of screen
      const tw = P.w / threads;
      const lit = '#a49e94', mid = '#8e8981', dark = '#6c6861';

      // Warp (vertical) laid down first, whole-length, so it reads continuous.
      for (let i = 0; i < threads; i++) {
        const x = (i + 0.5) * tw;
        P.stroke(x + 0.35 * tw, -10, PI / 2, P.h + 20, tw * 0.34, { color: dark, alpha: 0.5, profile: 'flat' });
        P.stroke(x, -10, PI / 2, P.h + 20, tw * 0.72, { color: r.chance(0.5) ? mid : lit, alpha: 0.55, profile: 'flat' });
        P.stroke(x - 0.16 * tw, -10, PI / 2, P.h + 20, tw * 0.2, { color: lit, alpha: 0.4, profile: 'flat' });
      }
      // Weft (horizontal), but only the segments that pass *over* the warp —
      // alternating per row. The skipped segments leave the warp showing, which
      // is what makes the checker of a plain weave appear.
      for (let j = 0; j < threads; j++) {
        const y = (j + 0.5) * tw;
        for (let i = (j & 1); i < threads; i += 2) {
          const x = (i + 0.5) * tw;
          P.stroke(x - tw * 0.62, y + 0.34 * tw, 0, tw * 1.24, tw * 0.3, { color: dark, alpha: 0.45, profile: 'chisel' });
          P.stroke(x - tw * 0.62, y, 0, tw * 1.24, tw * 0.68,
            { color: r.chance(0.5) ? mid : lit, alpha: 0.6, profile: 'chisel' });
          P.stroke(x - tw * 0.5, y - 0.16 * tw, 0, tw * 1.0, tw * 0.18, { color: lit, alpha: 0.45, profile: 'chisel' });
        }
      }
      // Slubs and a couple of pulled threads, so the cloth is not machine-perfect.
      for (let i = 0; i < 26; i++) {
        const vert = r.chance(0.5);
        P.stroke(r.range(0, P.w), r.range(0, P.h), vert ? PI / 2 : 0, r.range(40, 220) * s, r.range(1.6, 4) * s,
          { color: r.chance(0.5) ? '#b0aaa0' : '#615d57', alpha: r.range(0.15, 0.3), profile: 'chisel' });
      }
      // Broad tonal drift, so a full-screen overlay never reads as a flat grid.
      for (let i = 0; i < 16; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(50, 180) * s,
          r.chance(0.5) ? '#9c968c' : '#7a766f', { alpha: r.range(0.08, 0.18), sy: r.range(0.5, 1.5) });
      }
      P.soften(0.45 * s, 0.3);
    },
  },

  /** One expressive ink stroke, for UI panels, underlines and menu wipes. */
  inkBrush: {
    px: 512, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      // A single horizontal sweep, the shape you would underline a menu heading
      // with. Two constraints matter and the previous version broke both: the
      // stroke must stay roughly level (a steep diagonal on a square canvas
      // reads as a blade, not a brush mark), and it must be *wide* relative to
      // its length or the taper collapses into a point.
      //
      // Pressure profile of a real sweep: press on entry, ride light through the
      // middle, then accelerate and lift so the exit frays into dry bristle
      // trails. We build that by hand rather than using a PROFILES entry.
      const x0 = P.w * 0.05, x1 = P.w * 0.95;
      const yAt = (t) => P.h * (0.5 + sin(t * PI * 0.9 + 0.4) * 0.045 - t * 0.03);
      const xAt = (t) => x0 + (x1 - x0) * t;
      // Half-width in pixels. A monotonic taper (the previous `pow(1-t,0.55)`)
      // is a *wedge*, not a brush mark — it reads as a blade or a paper cone.
      // A real sweep has three phases: the tucked head where the brush is set
      // down, a body that swells slightly as the hairs splay, and a lift that
      // drops away fast. So: a small constant core, a sine swell peaking just
      // past the middle, and an overall lift multiplier. Peak thickness lands
      // around a seventh of the length, which is where a loaded round brush
      // actually sits.
      const halfAt = (t) => P.h * (0.052 + 0.046 * sin(PI * pow(clamp01(t), 0.82)))
        * (1 - 0.55 * pow(t, 1.4));

      const body = [];
      const N = 40;
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        body.push(xAt(t), yAt(t) - halfAt(t));
      }
      for (let i = N; i >= 0; i--) {
        const t = i / N;
        // The underside carries the tremor: a brush wobbles more where it drags.
        body.push(xAt(t), yAt(t) + halfAt(t) * r.range(0.85, 1.06));
      }
      // Wet halo where the ink bled into the paper.
      P.poly(body, { color: HEX.inkMid, alpha: 0.14, blur: 10 });
      P.poly(body, { color: HEX.inkDark, alpha: 0.97 });

      // A violet-blue second tone pooling along the lower edge — ink dries with
      // a darker rim and a warmer core, and it is never flat black.
      const pool = [];
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        pool.push(xAt(t), yAt(t) + halfAt(t) * 0.42);
      }
      P.ribbon(pool, P.h * 0.03, { color: mixHex(HEX.inkMid, HEX.popViolet, 0.5), alpha: 0.55, profile: 'chisel' });
      const glint = [];
      for (let i = 0; i <= N; i++) {
        const t = i / N;
        glint.push(xAt(t), yAt(t) - halfAt(t) * 0.45);
      }
      P.ribbon(glint, P.h * 0.016, { color: mixHex(HEX.inkMid, HEX.skyBounce, 0.35), alpha: 0.3, profile: 'chisel' });

      // Dry-brush split: bristle gaps torn out of the second half, each running
      // parallel to the stroke and widening toward the exit.
      for (let i = 0; i < 7; i++) {
        const lane = (i - 3) / 3;                     // -1..1 across the width
        const gap = [];
        for (let k = 0; k <= 16; k++) {
          const t = 0.38 + (k / 16) * 0.62;
          gap.push(xAt(t), yAt(t) + lane * halfAt(t) * 0.8 + r.gauss(0, P.h * 0.004));
        }
        P.ribbon(gap, P.h * r.range(0.006, 0.017), {
          color: '#ffffff', alpha: r.range(0.45, 0.9), mode: 'destination-out', profile: 'head',
        });
      }
      // Ragged bite out of the very tail so it does not end on a clean taper.
      for (let i = 0; i < 18; i++) {
        const t = r.range(0.62, 1.02);
        P.dab(xAt(t), yAt(t) + r.gauss(0, halfAt(t) * 0.9), P.w * r.range(0.006, 0.022), P.h * r.range(0.004, 0.014),
          r.gauss(0, 0.25), { color: '#ffffff', alpha: r.range(0.35, 0.85), mode: 'destination-out', jag: 0.7 });
      }
      // Bristle hairs escaping past the end of the mark.
      for (let i = 0; i < 9; i++) {
        const t = r.range(0.86, 1);
        P.stroke(xAt(t), yAt(t) + r.gauss(0, halfAt(t)), r.gauss(0.02, 0.09),
          P.w * r.range(0.03, 0.11), P.h * r.range(0.004, 0.011),
          { color: HEX.inkDark, alpha: r.range(0.5, 0.85), profile: 'tail' });
      }
      // Splatter — a few flicks thrown off the lift.
      for (let i = 0; i < 5; i++) {
        const x = P.w * r.range(0.9, 1.0), y = yAt(1) + P.h * r.gauss(0, 0.05);
        P.dab(x, y, P.w * r.range(0.004, 0.014), P.h * r.range(0.004, 0.011), r.range(0, PI),
          { color: HEX.inkDark, alpha: 0.8, jag: 0.5 });
      }
    },
  },

  // === DATA RAMPS ==========================================================

  /**
   * Three-step toon ramp. Cool indigo shadow → warm violet-tan mid → cream light,
   * with narrow-but-soft transitions and a warm sliver at each terminator. The
   * hue rotation across the ramp is the whole point; a greyscale ramp would give
   * the plastic look we are avoiding.
   */
  toonRamp3: {
    px: [256, 16], tile: 1, clamp: true, role: 'ramp',
    // The mid rung must be *warm*. Halfway between the indigo shadow and the
    // warm ground bounce is a desaturated mauve-grey — the muddy middle the art
    // direction explicitly forbids, and it made every surface lit by this ramp
    // look like unpainted clay. The mid now sits in the ochre family, so the
    // ramp rotates indigo → amber → cream and the hue does the work.
    draw(P) { toneRamp(P, [
      mixHex(HEX.shadowTint, HEX.inkDark, 0.35),
      mixHex(HEX.groundBounce, HEX.sunWarm, 0.45),
      HEX.sunLight,
    ], [0.34, 0.66]); },
  },

  /** Four-step ramp for hero surfaces (car paint, foliage canopies). */
  toonRamp4: {
    px: [256, 16], tile: 1, clamp: true, role: 'ramp',
    draw(P) { toneRamp(P, [
      mixHex(HEX.shadowTint, HEX.inkDark, 0.45),
      mixHex(HEX.shadowTint, HEX.skyBounce, 0.3),
      mixHex(HEX.groundBounce, HEX.sunWarm, 0.35),
      HEX.sunLight,
    ], [0.28, 0.52, 0.78]); },
  },

  // === VEHICLE & LIGHTING ==================================================

  /**
   * Car paint detail: metallic flake plus faint orange-peel sheen and swirl
   * marks from polishing. Deliberately low contrast — it modulates the paint,
   * it does not colour it.
   */
  carPaintFlake: {
    px: 512, tile: 1,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base('#8a8a90');
      // Orange peel: broad soft undulation. Bigger and fewer than before — this
      // is the only thing in the texture with any real scale to it, and at 3200
      // flakes on top the previous mix averaged out to television static.
      for (let i = 0; i < 70; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(26, 90) * s,
          r.chance(0.5) ? '#9a9aa2' : '#7a7a84', { alpha: 0.2, sy: r.range(0.6, 1.5), ang: r.range(0, PI) });
      }
      // Sheen bands: the soft lozenges of reflected sky that slide over a curved
      // panel. Without these a metallic looks like sandpaper.
      for (let i = 0; i < 14; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.gauss(0.5, 0.25), r.range(120, 420) * s, r.range(30, 90) * s,
          { color: r.chance(0.5) ? '#a6a6ae' : '#72727c', alpha: r.range(0.08, 0.18), profile: 'chisel', curve: r.gauss(0, 0.25) });
      }
      // Flake: sparse, larger, high-contrast facets. Metallic flake reads as
      // discrete glints catching the sun, not as an even dusting of noise, so
      // there are a tenth as many of them and each one is worth seeing.
      for (let i = 0; i < round(340 * s * s); i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const rad = r.range(1.4, 4.2) * s;
        P.dab(x + rad * 0.8, y + rad * 0.9, rad * 1.1, rad * 0.9, 0, { color: '#5e5e68', alpha: 0.35 });
        P.dab(x, y, rad, rad * 0.75, r.range(0, PI),
          { color: r.chance(0.3) ? '#eaeaf2' : '#b8b8c2', alpha: r.range(0.5, 0.95), jag: 0.45 });
      }
      // Polishing swirls — concentric arcs, very faint.
      for (let i = 0; i < 18; i++) {
        const cx = r.range(0, P.w), cy = r.range(0, P.h);
        for (let k = 0; k < 6; k++) {
          const rad = (k + 1) * r.range(5, 12) * s;
          const a0 = r.range(0, TAU), a1 = a0 + r.range(1, 3);
          P.wrapDraw(cx - rad - 4, cy - rad - 4, cx + rad + 4, cy + rad + 4, (g) => {
            g.globalAlpha = 0.07;
            g.strokeStyle = '#b4b4be';
            g.lineWidth = 1.2 * s;
            g.beginPath();
            g.arc(cx, cy, rad, a0, a1);
            g.stroke();
          });
        }
      }
      P.soften(0.5 * s, 0.3);
    },
  },

  /** Headlight beam cookie: warm core, hard-ish cutoff, painted filament flare. */
  headlightCookie: {
    px: 256, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      const cx = P.w * 0.5, cy = P.h * 0.52;
      // Outer soft spill → hot core, all concentric so the pool of light is
      // centred in the sprite and the caller can just scale it.
      P.blob(cx, cy, P.w * 0.5, HEX.sunWarm, { alpha: 0.5, sy: 0.66, core: 0.02 });
      P.blob(cx, cy, P.w * 0.34, mixHex(HEX.sunCore, HEX.sunWarm, 0.4), { alpha: 0.8, sy: 0.62, core: 0.06 });
      P.blob(cx, cy, P.w * 0.18, mixHex(HEX.sunCore, HEX.paper, 0.4), { alpha: 0.95, sy: 0.6, core: 0.15 });
      // The flat top of a dipped beam: cut sharply above the hot spot.
      P.wrapDraw(0, 0, P.w, P.h, (g) => {
        const grad = g.createLinearGradient(0, cy - P.h * 0.3, 0, cy - P.h * 0.14);
        grad.addColorStop(0, 'rgba(255,255,255,1)');
        grad.addColorStop(1, 'rgba(255,255,255,0)');
        g.globalCompositeOperation = 'destination-out';
        g.fillStyle = grad;
        g.fillRect(0, 0, P.w, cy - P.h * 0.12);
      });
      // A couple of painted streaks so the pool of light has structure.
      for (let i = 0; i < 7; i++) {
        const a = r.gauss(0, 0.5);
        P.stroke(cx, cy, a, P.w * r.range(0.2, 0.45), P.w * r.range(0.03, 0.09),
          { color: mixHex(HEX.sunCore, HEX.paper, 0.3), alpha: r.range(0.1, 0.25), profile: 'tail', blur: 2 });
      }
      P.dab(cx, cy, P.w * 0.05, P.w * 0.035, 0, { color: HEX.sunCore, alpha: 0.9, blur: 2 });
    },
  },

  /**
   * Contact shadow blob. Indigo-violet, never black, denser at the core, with a
   * painted irregular edge so it does not look like an airbrushed ellipse.
   */
  shadowBlob: {
    px: 256, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng;
      const cx = P.w * 0.5, cy = P.h * 0.5, R = P.w * 0.44;
      const deep = mixHex(HEX.shadowTint, HEX.inkDark, 0.35);
      P.blob(cx, cy, R, HEX.shadowTint, { alpha: 0.5, sy: 0.7, core: 0.05 });
      P.blob(cx, cy, R * 0.62, deep, { alpha: 0.55, sy: 0.7, core: 0.25 });
      P.blob(cx, cy, R * 0.3, deep, { alpha: 0.5, sy: 0.7, core: 0.5 });
      // Painted edge irregularity — kept inside the ellipse and heavily blurred,
      // so the blob stays a blob. Spiky edge dabs made it read as a splat.
      for (let i = 0; i < 20; i++) {
        const a = r.range(0, TAU);
        const q = R * r.range(0.3, 0.62);
        P.dab(cx + cos(a) * q, cy + sin(a) * q * 0.7, R * r.range(0.14, 0.3), R * r.range(0.09, 0.2),
          a, { color: r.chance(0.5) ? HEX.shadowTint : deep, alpha: r.range(0.1, 0.22), jag: 0.35, blur: 9 });
      }
      for (let i = 0; i < 8; i++) {
        const a = r.range(0, TAU);
        const q = R * r.range(0.45, 0.72);
        P.dab(cx + cos(a) * q, cy + sin(a) * q * 0.7, R * r.range(0.1, 0.2), R * r.range(0.07, 0.14),
          a, { color: '#ffffff', alpha: r.range(0.1, 0.25), mode: 'destination-out', jag: 0.4, blur: 9 });
      }
      // Guarantee a clean fade at the sprite border.
      P.wrapDraw(0, 0, P.w, P.h, (g) => {
        const grad = g.createRadialGradient(cx, cy, R * 0.85, cx, cy, R * 1.12);
        grad.addColorStop(0, 'rgba(255,255,255,0)');
        grad.addColorStop(1, 'rgba(255,255,255,1)');
        g.globalCompositeOperation = 'destination-out';
        g.fillStyle = grad;
        g.fillRect(0, 0, P.w, P.h);
      });
    },
  },

  /** Impact crack decal: radial fractures plus concentric rings and dust. */
  crackDecal: {
    px: 512, tile: 1, alpha: true, clamp: true,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cx = P.w * 0.5, cy = P.h * 0.5;
      const ink = mixHex(HEX.inkDark, HEX.shadowTint, 0.45);
      // Radials are long and nearly straight. The previous pass wandered each
      // spoke by a third of a radian per step, which curled them into legs and
      // made the decal read as a dead spider rather than as broken material.
      const spokes = r.int(6, 9);
      const ends = [];
      for (let i = 0; i < spokes; i++) {
        let a = (i / spokes) * TAU + r.gauss(0, 0.18);
        let x = cx, y = cy;
        const pts = [x, y];
        const steps = r.int(4, 6);
        for (let k = 0; k < steps; k++) {
          // A fracture propagates straight and occasionally kinks; it does not
          // meander. Small per-step deflection, big per-step length.
          a += r.gauss(0, 0.11);
          const st = r.range(34, 56) * s;
          x += cos(a) * st; y += sin(a) * st;
          if (hypot(x - cx, y - cy) > P.w * 0.46) break;
          pts.push(x, y);
        }
        ends.push(pts);
        P.ribbon(pts, r.range(3.5, 7) * s, { color: ink, alpha: 0.85, profile: 'tail' });
        // bright dust lip along one side
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v - 2.2 * s : v - 2.6 * s)), r.range(1.6, 3) * s,
          { color: HEX.curb, alpha: 0.4, profile: 'tail' });
        // branch
        if (pts.length > 8 && r.chance(0.7)) {
          const bi = r.int(2, (pts.length >> 1) - 2) * 2;
          let ba = atan2(pts[bi + 1] - pts[bi - 1], pts[bi] - pts[bi - 2]) + r.range(0.35, 0.75) * r.sign();
          let bx = pts[bi], by = pts[bi + 1];
          const bp = [bx, by];
          for (let k = 0; k < r.int(2, 4); k++) {
            ba += r.gauss(0, 0.12);
            bx += cos(ba) * r.range(22, 44) * s;
            by += sin(ba) * r.range(22, 44) * s;
            bp.push(bx, by);
          }
          P.ribbon(bp, r.range(2, 4) * s, { color: ink, alpha: 0.7, profile: 'tail' });
        }
      }
      // Secondary fractures: short radials starting part-way out, plus a few
      // straight cross-links between neighbouring spokes. Concentric rings look
      // like a doodle; real impact glass fractures in chords and forks.
      for (let i = 0; i < spokes; i++) {
        const src = ends[i];
        if (src.length < 8) continue;
        const bi = r.int(1, (src.length >> 1) - 2) * 2;
        const tgt = ends[(i + 1) % spokes];
        if (tgt.length < 8) continue;
        const ti = r.int(1, (tgt.length >> 1) - 2) * 2;
        const link = [src[bi], src[bi + 1]];
        for (let k = 1; k <= 3; k++) {
          const t = k / 4;
          link.push(src[bi] + (tgt[ti] - src[bi]) * t + r.gauss(0, 5 * s),
            src[bi + 1] + (tgt[ti + 1] - src[bi + 1]) * t + r.gauss(0, 5 * s));
        }
        link.push(tgt[ti], tgt[ti + 1]);
        P.ribbon(link, r.range(2, 4.5) * s, { color: ink, alpha: 0.55, profile: 'brush' });
      }
      // Pulverised centre.
      P.dab(cx, cy, 16 * s, 14 * s, 0, { color: ink, alpha: 0.75, jag: 0.5 });
      for (let i = 0; i < 60; i++) {
        const a = r.range(0, TAU), q = pow(r.next(), 0.6) * P.w * 0.2;
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(1.5, 5) * s, r.range(1.5, 5) * s, r.range(0, PI),
          { color: r.chance(0.5) ? HEX.curb : ink, alpha: r.range(0.2, 0.6), jag: 0.6 });
      }
      // Dust halo, so the decal blends into the surface instead of stopping dead.
      for (let i = 0; i < 40; i++) {
        const a = r.range(0, TAU), q = P.w * r.range(0.18, 0.44);
        P.dab(cx + cos(a) * q, cy + sin(a) * q, r.range(6, 22) * s, r.range(5, 18) * s, a,
          { color: r.chance(0.6) ? HEX.curb : mixHex(HEX.curb, HEX.shadowTint, 0.3), alpha: r.range(0.04, 0.12), jag: 0.7, blur: 5 });
      }
    },
  },

  /**
   * Tyre skid mark. One tyre's width in a 0.4 m tile, 3 m long, tiling along V
   * so the FX decal pool can extrude it to any length. Dark cool violet with
   * tread chevrons and edge feathering — never a black rectangle.
   */
  skidDecal: {
    px: [256, 512], tileXY: [0.4, 3], alpha: true,
    draw(P) {
      const r = P.rng, s = P.w / 256;
      const cx = P.w * 0.5;
      const rubber = mixHex(HEX.inkDark, HEX.shadowTint, 0.4);
      // Body: three overlapping passes with wandering edges, heaviest in the middle.
      for (let pass = 0; pass < 3; pass++) {
        const pts = [];
        for (let k = 0; k <= 14; k++) {
          const t = k / 14;
          pts.push(cx + r.gauss(0, 3 * s) + sin(t * 5 + pass * 2) * 4 * s, -10 + t * (P.h + 20));
        }
        P.ribbon(pts, P.w * (pass === 0 ? 0.62 : pass === 1 ? 0.5 : 0.34), {
          color: pass === 2 ? mixHex(rubber, HEX.popViolet, 0.2) : rubber,
          alpha: pass === 0 ? 0.4 : 0.35, profile: 'flat',
        });
      }
      // Tread grooves, NOT chevrons. A locked tyre lays down the ribs of its
      // tread as continuous longitudinal bands — the previous ladder of Vs read
      // as a conveyor belt because a chevron only prints when the tyre is
      // *rolling*, and a skid by definition is not.
      for (const lane of [-0.30, -0.10, 0.10, 0.30]) {
        const pts = [];
        for (let k = 0; k <= 14; k++) {
          const t = k / 14;
          pts.push(cx + lane * P.w + r.gauss(0, 1.6 * s) + sin(t * 4.2 + lane * 9) * 2.4 * s, -10 + t * (P.h + 20));
        }
        // Groove floor is lighter (less rubber transfers into the void), the rib
        // either side is darker — so we cut the groove back out of the smear.
        P.ribbon(pts, P.w * 0.05, { color: '#ffffff', alpha: 0.28, mode: 'destination-out', profile: 'flat' });
        P.ribbon(pts.map((v, k) => (k % 2 === 0 ? v - P.w * 0.045 : v)), P.w * 0.035,
          { color: cooler(rubber, 0.8), alpha: 0.3, profile: 'flat' });
      }
      // Hot-scrub streaks along the length — the dominant read.
      for (let i = 0; i < 90; i++) {
        P.stroke(cx + r.gauss(0, P.w * 0.2), r.range(0, P.h), PI / 2 + r.gauss(0, 0.03),
          r.range(40, 200) * s, r.range(2, 8) * s,
          { color: r.chance(0.6) ? rubber : mixHex(rubber, HEX.asphaltDark, 0.5), alpha: r.range(0.1, 0.3), profile: 'brush' });
      }
      // Two hot bands where the shoulder of the tyre bit hardest.
      for (const lane of [-0.2, 0.2]) {
        const pts = [];
        for (let k = 0; k <= 12; k++) {
          const t = k / 12;
          pts.push(cx + lane * P.w + r.gauss(0, 2 * s), -10 + t * (P.h + 20));
        }
        P.ribbon(pts, P.w * 0.12, { color: mixHex(rubber, HEX.inkDark, 0.35), alpha: 0.22, profile: 'flat' });
      }
      // Feather the edges and punch gaps where the tyre lost contact.
      for (let i = 0; i < 40; i++) {
        P.dab(cx + r.sign() * P.w * r.range(0.22, 0.36), r.range(0, P.h), r.range(3, 10) * s, r.range(4, 16) * s,
          PI / 2, { color: '#ffffff', alpha: r.range(0.3, 0.8), mode: 'destination-out', jag: 0.8 });
      }
      for (let i = 0; i < 6; i++) {
        P.dab(cx + r.gauss(0, P.w * 0.15), r.range(0, P.h), P.w * r.range(0.3, 0.5), r.range(6, 20) * s,
          0, { color: '#ffffff', alpha: r.range(0.25, 0.6), mode: 'destination-out', jag: 0.6 });
      }
      // Rubber crumbs thrown to the sides.
      for (let i = 0; i < 70; i++) {
        P.dab(cx + r.gauss(0, P.w * 0.28), r.range(0, P.h), r.range(1, 3) * s, r.range(1, 3) * s, 0,
          { color: rubber, alpha: r.range(0.2, 0.55), jag: 0.5 });
      }
    },
  },

  /** Fallen leaves scattered on the ground, for verges and courtyards. */
  leafScatter: {
    px: 512, tile: 3, alpha: true,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      for (let i = 0; i < 130; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h);
        const a = r.range(0, TAU);
        const L = r.range(11, 26) * s;
        const tone = r.next();
        const c = tone < 0.3 ? HEX.leafMid : tone < 0.5 ? HEX.grassDry
          : tone < 0.7 ? mixHex(HEX.grassDry, HEX.popOrange, 0.4)
            : tone < 0.88 ? mixHex(HEX.roofRust, HEX.grassDry, 0.4) : HEX.blossom;
        // cast shadow, leaf body, then the midrib and a lit edge
        P.dab(x + 2 * s, y + 2.6 * s, L * 0.5, L * 0.3, a, { color: mixHex(HEX.leafShadow, HEX.shadowTint, 0.3), alpha: 0.3, jag: 0.3 });
        P.ribbon([x - cos(a) * L * 0.5, y - sin(a) * L * 0.5, x, y, x + cos(a) * L * 0.5, y + sin(a) * L * 0.5],
          L * 0.5, { color: c, alpha: 0.92, profile: 'leaf' });
        P.ribbon([x - cos(a) * L * 0.5, y - sin(a) * L * 0.5, x + cos(a) * L * 0.5, y + sin(a) * L * 0.5],
          1.3 * s, { color: cooler(c, 1.4), alpha: 0.5, profile: 'nib' });
        P.ribbon([x - cos(a) * L * 0.4 - sin(a) * L * 0.16, y - sin(a) * L * 0.4 + cos(a) * L * 0.16,
          x + cos(a) * L * 0.35 - sin(a) * L * 0.14, y + sin(a) * L * 0.35 + cos(a) * L * 0.14],
        1.6 * s, { color: warmer(c, 1.8), alpha: 0.4, profile: 'brush' });
        // a couple of side veins
        for (let k = 0; k < 3; k++) {
          const t = (k - 1) * 0.22;
          P.ribbon([x + cos(a) * L * t, y + sin(a) * L * t,
            x + cos(a) * L * (t + 0.16) - sin(a) * L * 0.2, y + sin(a) * L * (t + 0.16) + cos(a) * L * 0.2],
          0.9 * s, { color: cooler(c, 1.2), alpha: 0.35, profile: 'nib' });
        }
      }
      // A few dry curled leaves standing on edge, plus twigs.
      for (let i = 0; i < 14; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h), a = r.range(0, TAU);
        P.stroke(x, y, a, r.range(14, 40) * s, r.range(1.4, 3) * s,
          { color: r.chance(0.5) ? HEX.woodDark : HEX.trunk, alpha: 0.75, profile: 'brush', curve: r.gauss(0, 0.4) });
      }
    },
  },

  // === INDUSTRIAL / TOWN DRESSING ==========================================

  /** Riveted steel plate: panel lines, brushed grain, warm scuffs, cool shadow. */
  metalPlate: {
    px: 512, tile: 2,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Galvanised steel weathered warm. A straight blue-grey panel is the one
      // material in the palette that can still read as "default engine grey",
      // so the base carries a little ochre and the blue lives in the shadows.
      const base = mixHex(mixHex(HEX.rock, HEX.roofBlue, 0.16), HEX.cliffWarm, 0.16);
      P.base(base);
      // Brushed grain, strongly directional and clearly visible: brushed steel
      // is *all* grain, and a smooth blue-grey panel just reads as untextured.
      P.grain(520, 0, {
        lenMin: 60 * s, lenMax: 380 * s, widMin: 1 * s, widMax: 5 * s,
        colors: [warmer(base, 2.2), cooler(base, 2), base, mixHex(base, HEX.curb, 0.6), mixHex(base, HEX.rockDeep, 0.5)],
        alphaMin: 0.08, alphaMax: 0.26, spread: 0.02, curve: 0.03,
      });
      // Broad tonal panels.
      for (let i = 0; i < 18; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(50, 180) * s,
          r.chance(0.5) ? warmer(base, 1.6) : cooler(base, 1.6), { alpha: 0.16, sy: r.range(0.4, 1.2) });
      }
      // Panel seams: a dark groove with a bright lip above.
      for (const y of [P.h * 0.5]) {
        P.stroke(-10, y, 0, P.w + 20, 6 * s, { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.62), alpha: 0.9, profile: 'flat' });
        P.stroke(-10, y - 4.5 * s, 0, P.w + 20, 3 * s, { color: warmer(base, 2.8), alpha: 0.7, profile: 'flat' });
      }
      for (const x of [P.w * 0.25, P.w * 0.75]) {
        P.stroke(x, -10, PI / 2, P.h + 20, 5.5 * s, { color: mixHex(HEX.rockDeep, HEX.shadowTint, 0.62), alpha: 0.85, profile: 'flat' });
        P.stroke(x - 4 * s, -10, PI / 2, P.h + 20, 2.6 * s, { color: warmer(base, 2.8), alpha: 0.6, profile: 'flat' });
      }
      // Rivets along the seams — each a lit dome with a cool cast shadow.
      const rivet = (x, y) => {
        const rad = 7.5 * s;
        // Cast shadow, dome body, hot top-left highlight, cool bottom-right
        // terminator. Without all four a rivet is just a smudge at any distance.
        P.dab(x + rad * 0.5, y + rad * 0.6, rad * 1.05, rad * 1.05, 0, { color: cooler(mixHex(HEX.rockDeep, HEX.shadowTint, 0.5), 1.2), alpha: 0.85 });
        P.dab(x, y, rad, rad, 0, { color: base, alpha: 1, jag: 0.12 });
        P.dab(x + rad * 0.34, y + rad * 0.36, rad * 0.6, rad * 0.52, 0, { color: cooler(base, 2.4), alpha: 0.85, jag: 0.18 });
        P.dab(x - rad * 0.3, y - rad * 0.32, rad * 0.55, rad * 0.5, 0, { color: warmer(base, 2.8), alpha: 0.95, jag: 0.18 });
        P.dab(x - rad * 0.4, y - rad * 0.42, rad * 0.24, rad * 0.2, 0, { color: mixHex(HEX.paper, HEX.sunCore, 0.4), alpha: 0.8 });
      };
      for (let i = 0; i < 16; i++) rivet((i + 0.5) * (P.w / 16), P.h * 0.5);
      for (let i = 0; i < 16; i++) { rivet(P.w * 0.25, (i + 0.5) * (P.h / 16)); rivet(P.w * 0.75, (i + 0.5) * (P.h / 16)); }
      // Scuffs, scratches and one paint scrape.
      for (let i = 0; i < 30; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.gauss(0, 0.5), r.range(20, 120) * s, r.range(0.8, 2.4) * s,
          { color: r.chance(0.5) ? warmer(HEX.curb, 0.6) : mixHex(HEX.rockDeep, HEX.shadowTint, 0.4), alpha: r.range(0.15, 0.4), profile: 'nib' });
      }
      P.blob(r.range(0, P.w), r.range(0, P.h), r.range(30, 70) * s, HEX.popCyan, { alpha: 0.14, sy: 0.5, ang: 0.3 });
      P.soften(0.5 * s, 0.25);
      P.quantize(15, 0.35);
    },
    height(P) {
      const s = P.w / 512;
      P.base('#a0a0a0');
      P.stroke(-10, P.h * 0.5, 0, P.w + 20, 4 * s, { color: '#303030', alpha: 0.9, profile: 'flat' });
      for (const x of [P.w * 0.25, P.w * 0.75]) {
        P.stroke(x, -10, PI / 2, P.h + 20, 4 * s, { color: '#303030', alpha: 0.9, profile: 'flat' });
      }
      const rv = (x, y) => {
        P.dab(x, y, 4.4 * s, 4.4 * s, 0, { color: '#f0f0f0', alpha: 1, jag: 0.1 });
        P.dab(x, y, 2.4 * s, 2.4 * s, 0, { color: '#ffffff', alpha: 1 });
      };
      for (let i = 0; i < 16; i++) rv((i + 0.5) * (P.w / 16), P.h * 0.5);
      for (let i = 0; i < 16; i++) { rv(P.w * 0.25, (i + 0.5) * (P.h / 16)); rv(P.w * 0.75, (i + 0.5) * (P.h / 16)); }
      P.soften(1.1 * s, 0.5);
    },
    normalStrength: 2.4,
  },

  /**
   * Rust overlay for the top edge of metal panels — heavy at v=0, gone by v=1.
   * Clamped, so callers can lay it over metalPlate at any panel height.
   */
  rustEdge: {
    px: 512, tile: 2, alpha: true, clamp: true, role: 'overlay',
    draw(P) {
      const r = P.rng, s = P.w / 512;
      for (let i = 0; i < 1500; i++) {
        const x = r.range(0, P.w), y = pow(r.next(), 2.1) * P.h;
        const density = warpedFbm2(x / (70 * s), y / (70 * s), 4, 0.8);
        if (density < 0.42) continue;
        const c = r.next();
        P.dab(x, y, r.range(2, 9) * s, r.range(2, 8) * s, r.range(0, PI), {
          color: c < 0.4 ? HEX.roofRust : c < 0.7 ? mixHex(HEX.roofRust, HEX.popOrange, 0.4)
            : c < 0.88 ? HEX.earthDeep : mixHex(HEX.roofRust, HEX.shadowTint, 0.4),
          alpha: (density - 0.4) * r.range(0.6, 1.6), jag: 0.7,
        });
      }
      // Bleed runs dripping downward out of the rust field.
      for (let i = 0; i < 46; i++) {
        const x = r.range(0, P.w), y = r.range(0, P.h * 0.4);
        P.stroke(x, y, PI / 2 + r.gauss(0, 0.06), r.range(30, 180) * s, r.range(2, 8) * s,
          { color: r.chance(0.5) ? mixHex(HEX.roofRust, HEX.earth, 0.4) : HEX.roofRust, alpha: r.range(0.15, 0.4), profile: 'tail', segs: 14 });
      }
      // Flaking scabs with lifted bright edges.
      for (let i = 0; i < 60; i++) {
        const x = r.range(0, P.w), y = pow(r.next(), 2.4) * P.h;
        const rad = r.range(4, 12) * s;
        P.dab(x, y, rad, rad * 0.8, r.range(0, PI), { color: HEX.earthDeep, alpha: 0.6, jag: 0.6 });
        P.dab(x - rad * 0.2, y - rad * 0.25, rad * 0.6, rad * 0.45, 0, { color: warmer(HEX.roofRust, 1.6), alpha: 0.5, jag: 0.5 });
      }
      // Guarantee the bottom edge is clean.
      P.wrapDraw(0, 0, P.w, P.h, (g) => {
        const grad = g.createLinearGradient(0, P.h * 0.55, 0, P.h);
        grad.addColorStop(0, 'rgba(255,255,255,0)');
        grad.addColorStop(1, 'rgba(255,255,255,1)');
        g.globalCompositeOperation = 'destination-out';
        g.fillStyle = grad;
        g.fillRect(0, P.h * 0.5, P.w, P.h * 0.5);
      });
    },
  },

  /** Paper lantern: warm glowing washi, bamboo ribs, a brushed red character. */
  lanternPaper: {
    px: 512, tile: 1,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      P.base(mixHex(HEX.paper, HEX.sunWarm, 0.28));
      // Glow from within: brightest at the middle band, cooler toward the ends.
      P.gradGlaze([
        [0, mixHex(HEX.wallOchre, HEX.roofRust, 0.25)],
        [0.2, mixHex(HEX.paper, HEX.sunWarm, 0.35)],
        [0.5, mixHex(HEX.sunCore, HEX.paper, 0.35)],
        [0.8, mixHex(HEX.paper, HEX.sunWarm, 0.35)],
        [1, mixHex(HEX.wallOchre, HEX.roofRust, 0.25)],
      ], 0, 0, 0, P.h, 0.85);
      // Washi fibres.
      for (let i = 0; i < 400; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.chance(0.5) ? r.gauss(0, 0.2) : r.gauss(PI / 2, 0.2),
          r.range(15, 70) * s, r.range(0.8, 2.4) * s,
          { color: r.chance(0.5) ? warmer(HEX.paper, 1.2) : HEX.paperShade, alpha: r.range(0.06, 0.16), profile: 'nib' });
      }
      // Bamboo hoops: horizontal, each with a shadow below and a highlight above.
      const hoops = 9;
      for (let i = 0; i < hoops; i++) {
        const y = ((i + 0.5) / hoops) * P.h;
        P.stroke(-10, y + 1.6 * s, 0, P.w + 20, 3.6 * s, { color: mixHex(HEX.wood, HEX.roofRust, 0.35), alpha: 0.32, profile: 'flat' });
        P.stroke(-10, y, 0, P.w + 20, 2.4 * s, { color: mixHex(HEX.wood, HEX.paperShade, 0.4), alpha: 0.45, profile: 'flat' });
      }
      // A brushed glyph and a red band.
      const ink = mixHex(HEX.popRed, HEX.inkDark, 0.2);
      const cx = P.w * 0.5, cy = P.h * 0.5, R = P.w * 0.17;
      for (let k = 0; k < 5; k++) {
        if (r.chance(0.5)) {
          P.stroke(cx - R, cy + r.range(-R, R) * 0.8, r.gauss(-0.04, 0.04), R * 2, R * r.range(0.14, 0.22),
            { color: ink, alpha: 0.85, profile: 'chisel' });
        } else {
          P.stroke(cx + r.range(-R, R) * 0.7, cy - R, PI / 2 + r.gauss(0, 0.04), R * 2, R * r.range(0.13, 0.2),
            { color: ink, alpha: 0.85, profile: 'tail' });
        }
      }
      P.stroke(-10, P.h * 0.12, 0, P.w + 20, P.h * 0.035, { color: HEX.popRed, alpha: 0.55, profile: 'flat' });
      P.stroke(-10, P.h * 0.88, 0, P.w + 20, P.h * 0.035, { color: HEX.popRed, alpha: 0.55, profile: 'flat' });
      // Creases and a small tear.
      for (let i = 0; i < 12; i++) {
        P.stroke(r.range(0, P.w), -10, PI / 2 + r.gauss(0, 0.04), P.h + 20, r.range(4, 16) * s,
          { color: r.chance(0.5) ? HEX.paperShade : warmer(HEX.paper, 1.4), alpha: r.range(0.06, 0.14), profile: 'chisel' });
      }
      P.dab(r.range(0, P.w), r.range(P.h * 0.3, P.h * 0.7), r.range(5, 12) * s, r.range(2, 5) * s, r.gauss(0, 0.5),
        { color: mixHex(HEX.earth, HEX.roofRust, 0.4), alpha: 0.35, jag: 0.7 });
      P.soften(0.5 * s, 0.25);
    },
  },

  /** Tatami: woven rush surface with a dark cloth border at each mat edge. */
  tatami: {
    px: 512, tile: 1,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      // Aged igusa rush, not fresh: a new mat is acid green-yellow, and a whole
      // floor of that reads as radioactive. Pulled well toward sand so it sits
      // in the same warm family as the plaster and paper around it.
      const straw = mixHex(mixHex(HEX.grassDry, HEX.sand, 0.62), HEX.paper, 0.12);
      P.base(straw);
      // Weft rows: many fine horizontal rush strands, alternating tone.
      const rows = 90;
      for (let i = 0; i < rows; i++) {
        const y = (i / rows) * P.h;
        const tone = shiftHex(straw, r.gauss(0, 0.01), r.range(0.85, 1.15), r.gauss(0, 0.05));
        P.stroke(-10, y, 0, P.w + 20, (P.h / rows) * 0.9,
          { color: i % 2 ? tone : warmer(tone, 1.1), alpha: r.range(0.4, 0.75), profile: 'flat' });
        // fine shadow between strands
        P.stroke(-10, y + (P.h / rows) * 0.55, 0, P.w + 20, (P.h / rows) * 0.3,
          { color: mixHex(HEX.earth, HEX.grassDeep, 0.3), alpha: 0.22, profile: 'flat' });
      }
      // Warp binding: vertical stitches every few centimetres.
      for (let i = 0; i < 14; i++) {
        const x = ((i + 0.5) / 14) * P.w;
        for (let k = 0; k < rows; k += 2) {
          P.stroke(x, (k / rows) * P.h, PI / 2, (P.h / rows) * 2, (P.w / 14) * 0.16,
            { color: r.chance(0.5) ? warmer(straw, 1.6) : mixHex(straw, HEX.earth, 0.3), alpha: 0.3, profile: 'chisel' });
        }
      }
      // Sun-bleached and worn areas.
      for (let i = 0; i < 14; i++) {
        P.blob(r.range(0, P.w), r.range(0, P.h), r.range(40, 150) * s,
          r.chance(0.5) ? warmer(HEX.paper, 0.6) : mixHex(straw, HEX.grassDeep, 0.28), { alpha: r.range(0.07, 0.16), sy: r.range(0.3, 1) });
      }
      // Sun-bleaching runs along the rush, so bright bands are elongated in x.
      for (let i = 0; i < 10; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.gauss(0, 0.02), r.range(180, 500) * s, r.range(20, 70) * s,
          { color: r.chance(0.55) ? warmer(HEX.paper, 0.5) : mixHex(straw, HEX.earth, 0.22),
            alpha: r.range(0.06, 0.15), profile: 'chisel' });
      }
      // Cloth border (heri) along the top and bottom edge of the mat. Deep
      // indigo with a violet cast — the traditional colour, and it keeps the
      // shadow-is-cool rule even on a piece of trim.
      for (const y of [0, P.h]) {
        P.stroke(-10, y, 0, P.w + 20, P.h * 0.075,
          { color: mixHex(mixHex(HEX.inkMid, HEX.leafShadow, 0.35), HEX.shadowTint, 0.25), alpha: 0.95, profile: 'flat' });
        for (let i = 0; i < 60; i++) {
          P.stroke(r.range(0, P.w), y + r.gauss(0, P.h * 0.022), r.gauss(0, 0.1), r.range(10, 50) * s, r.range(1, 3) * s,
            { color: r.chance(0.5) ? mixHex(HEX.leafShadow, HEX.popViolet, 0.3) : HEX.inkMid, alpha: r.range(0.15, 0.4), profile: 'nib' });
        }
        P.stroke(-10, y + P.h * 0.042, 0, P.w + 20, P.h * 0.008, { color: mixHex(HEX.popYellow, HEX.grassDry, 0.5), alpha: 0.5, profile: 'flat' });
        P.stroke(-10, y - P.h * 0.042, 0, P.w + 20, P.h * 0.008, { color: mixHex(HEX.popYellow, HEX.grassDry, 0.5), alpha: 0.5, profile: 'flat' });
      }
      P.soften(0.4 * s, 0.25);
    },
  },

  /** Shopfront awning: bold vertical stripes on canvas, with fold shading. */
  awningStripe: {
    px: 512, tile: 2,
    draw(P) {
      const r = P.rng, s = P.w / 512;
      const cream = mixHex(HEX.paper, HEX.wallCream, 0.4);
      const accent = r.pick([HEX.popRed, HEX.roofTerracotta, HEX.popMagenta, HEX.roofBlue, HEX.grassDeep]);
      P.base(cream);
      const stripes = 6;
      const sw = P.w / stripes;
      for (let i = 0; i < stripes; i++) {
        if (i % 2) continue;
        const x = i * sw;
        // Painted stripe: several passes so the edge is a brush edge.
        for (let k = 0; k < 8; k++) {
          P.stroke(x + sw * 0.5 + r.gauss(0, 1.4 * s), -10, PI / 2 + r.gauss(0, 0.004), P.h + 20, sw * r.range(0.86, 1.0),
            { color: k === 0 ? accent : r.chance(0.5) ? warmer(accent, 0.9) : cooler(accent, 0.7), alpha: k === 0 ? 0.92 : 0.22, profile: 'flat' });
        }
      }
      // Canvas weave over the whole thing.
      for (let i = 0; i < 700; i++) {
        P.stroke(r.range(0, P.w), r.range(0, P.h), r.chance(0.5) ? 0 : PI / 2, r.range(10, 46) * s, r.range(1, 2.6) * s,
          { color: r.chance(0.5) ? warmer(HEX.paper, 0.9) : HEX.paperShade, alpha: r.range(0.05, 0.13), profile: 'nib' });
      }
      // Folds: the awning sags between its ribs, so cool troughs and warm crests.
      const ribs = 4;
      for (let i = 0; i < ribs; i++) {
        const x = ((i + 0.5) / ribs) * P.w;
        P.stroke(x, -10, PI / 2, P.h + 20, P.w * 0.05, { color: mixHex(HEX.inkMid, HEX.shadowTint, 0.5), alpha: 0.13, profile: 'flat' });
        P.stroke(x + P.w / ribs * 0.5, -10, PI / 2, P.h + 20, P.w * 0.07, { color: warmer(HEX.paper, 1.4), alpha: 0.13, profile: 'flat' });
      }
      // Water staining along one edge and a mended tear.
      for (let i = 0; i < 30; i++) {
        P.dab(r.range(0, P.w), r.range(0, P.h * 0.2), r.range(6, 22) * s, r.range(4, 14) * s, r.range(0, PI),
          { color: mixHex(HEX.earth, HEX.paperShade, 0.5), alpha: r.range(0.06, 0.18), jag: 0.7 });
      }
      const tx = r.range(0, P.w), ty = r.range(P.h * 0.3, P.h * 0.7);
      P.stroke(tx, ty, r.gauss(PI / 2, 0.4), r.range(20, 50) * s, 2 * s,
        { color: mixHex(HEX.inkMid, HEX.shadowTint, 0.4), alpha: 0.5, profile: 'nib' });
      for (let i = 0; i < 8; i++) {
        P.stroke(tx + r.gauss(0, 8 * s), ty + r.gauss(0, 14 * s), r.gauss(0, 0.6), r.range(5, 12) * s, 1.6 * s,
          { color: HEX.paperShade, alpha: 0.6, profile: 'nib' });
      }
      P.soften(0.5 * s, 0.25);
    },
  },
};

/**
 * Paint a cel-shading tone ramp: hard steps with a narrow soft shoulder, plus a
 * warm sliver at every terminator (the "glow" a painter puts where light dies).
 */
function toneRamp(P, tones, boundaries) {
  const g = P.g;
  const soft = 0.016;      // transition half-width in ramp units
  for (let x = 0; x < P.w; x++) {
    const t = x / (P.w - 1);
    // Find which band we are in, and blend across the boundary.
    let idx = 0;
    while (idx < boundaries.length && t > boundaries[idx]) idx++;
    let color = tones[idx];
    if (idx > 0 && t - boundaries[idx - 1] < soft) {
      const k = smoothstep(-soft, soft, t - boundaries[idx - 1]);
      color = mixHex(tones[idx - 1], tones[idx], k);
    } else if (idx < boundaries.length && boundaries[idx] - t < soft) {
      const k = smoothstep(-soft, soft, t - boundaries[idx]);
      color = mixHex(tones[idx], tones[idx + 1], k);
    }
    // Warm terminator sliver just below each step.
    for (const b of boundaries) {
      const d = abs(t - (b - soft * 1.6));
      if (d < soft * 1.3) {
        color = mixHex(color, mixHex(HEX.sunWarm, HEX.sunsetRose, 0.35), (1 - d / (soft * 1.3)) * 0.35);
      }
    }
    g.fillStyle = color;
    g.fillRect(x, 0, 1, P.h);
  }
  // Keep the extreme ends honest: never black, never white.
  g.fillStyle = mixHex(tones[0], HEX.shadowTint, 0.25);
  g.fillRect(0, 0, 1, P.h);
  g.fillStyle = mixHex(tones[tones.length - 1], HEX.sunCore, 0.3);
  g.fillRect(P.w - 1, 0, 1, P.h);
}

/**
 * A hand-painted road stripe running vertically down the tile. Used by the lane
 * lines and the crosswalk so all road paint shares one look: slightly wobbly
 * edges, thin and thick spots, chipped-away wear, and a warm bleed halo.
 */
function paintedStripe(P, cx, y0, y1, halfW, colorHex, r, wearScale = 1) {
  const s = P.w / 128;
  const len = y1 - y0;
  const segs = max(6, round(len / (18 * s)));

  // Bleed halo: paint soaks into the aggregate at the edges.
  const halo = [];
  for (let k = 0; k <= segs; k++) {
    const t = k / segs;
    halo.push(cx + r.gauss(0, 1.2 * s), y0 + t * len);
  }
  P.ribbon(halo, halfW * 2.5, { color: colorHex, alpha: 0.1, profile: 'flat' });

  // Body: three overlapping passes with wandering edges.
  for (let pass = 0; pass < 3; pass++) {
    const pts = [];
    for (let k = 0; k <= segs; k++) {
      const t = k / segs;
      pts.push(cx + r.gauss(0, 1.6 * s) + sin(t * 7 + pass) * 0.8 * s, y0 + t * len);
    }
    P.ribbon(pts, halfW * 2 * r.range(0.9, 1.02), {
      color: pass === 0 ? colorHex : pass === 1 ? warmer(colorHex, 0.8) : cooler(colorHex, 0.5),
      alpha: pass === 0 ? 0.95 : 0.38, profile: 'flat',
    });
  }

  // Brush direction *along* the stripe: a roller leaves streaks.
  for (let i = 0; i < 34; i++) {
    P.stroke(cx + r.gauss(0, halfW * 0.55), y0 + r.range(0, len), PI / 2 + r.gauss(0, 0.04),
      r.range(20, 90) * s, r.range(1.5, 5) * s,
      { color: r.chance(0.5) ? warmer(colorHex, 1.4) : cooler(colorHex, 0.8), alpha: r.range(0.15, 0.4), profile: 'chisel' });
  }

  // Wear: bite chunks out with destination-out so the asphalt shows through.
  const bites = round(16 * wearScale);
  for (let i = 0; i < bites; i++) {
    const bx = cx + r.gauss(0, halfW * 0.85);
    const by = y0 + r.range(-len * 0.02, len * 1.02);
    P.dab(bx, by, r.range(1.2, 4.5) * s, r.range(1.2, 4) * s, r.range(0, PI),
      { color: '#ffffff', alpha: r.range(0.2, 0.6), mode: 'destination-out', jag: 0.8 });
  }
  // Scuffs at the very edge where tyres clip the line.
  for (let i = 0; i < 12; i++) {
    P.stroke(cx + r.sign() * halfW * r.range(0.9, 1.1), y0 + r.range(0, len), PI / 2 + r.gauss(0, 0.2),
      r.range(10, 45) * s, r.range(1.2, 3) * s,
      { color: '#ffffff', alpha: r.range(0.15, 0.45), mode: 'destination-out', profile: 'brush' });
  }
  // Fresh highlight scumbles on top, so it still looks like paint with body.
  for (let i = 0; i < 12; i++) {
    P.stroke(cx + r.gauss(0, halfW * 0.4), y0 + r.range(0, len), PI / 2 + r.gauss(0, 0.06),
      r.range(15, 60) * s, r.range(1.2, 3.4) * s,
      { color: warmer(colorHex, 2), alpha: r.range(0.2, 0.5), profile: 'brush' });
  }
}

// ---------------------------------------------------------------------------
// The registry
// ---------------------------------------------------------------------------

const _cache = new Map();

function sizeFor(px) {
  // budget().texSize is the *hero* size; recipes declare their reference size at
  // the `high` tier (1024) and scale from there.
  const scale = (budget().texSize || 1024) / 1024;
  const one = (v) => {
    let s = round(v * scale);
    s = clamp(1 << round(Math.log2(max(8, s))), 32, 2048);
    return s;
  };
  return Array.isArray(px) ? [one(px[0]), one(px[1])] : [one(px), one(px)];
}

function optsKey(opts) {
  if (!opts) return '';
  const keys = Object.keys(opts).sort();
  let s = '';
  for (const k of keys) s += k + ':' + JSON.stringify(opts[k]) + ',';
  return s;
}

function buildTexture(name, opts) {
  const recipe = RECIPES[name];
  if (!recipe) {
    console.error(`Tex.get: unknown texture "${name}"`);
    return fallbackTexture(name);
  }
  const [w, h] = opts.size
    ? (Array.isArray(opts.size) ? opts.size : [opts.size, opts.size])
    : sizeFor(recipe.px || 512);

  const rng = makeRng(name + '|' + optsKey(opts));
  const P = new Painter(w, h, rng);
  const tileM = recipe.tileXY || [recipe.tile || 1, recipe.tile || 1];
  P.ppm = w / tileM[0];
  // A recipe that only ever produces a normal map paints its height field once;
  // painting the (discarded) colour pass as well would be pure waste.
  const heightOnly = recipe.normal && recipe.height;
  if (!heightOnly) recipe.draw(P, opts);

  let canvas = P.cv;
  let colorSpace = recipe.data ? THREE.NoColorSpace : THREE.SRGBColorSpace;

  if (opts.normal || recipe.normal) {
    // Prefer a purpose-drawn height field; fall back to the colour luminance.
    let hcv;
    if (recipe.height) {
      const HP = new Painter(w, h, makeRng(name + '|height|' + optsKey(opts)));
      HP.ppm = P.ppm;
      recipe.height(HP, opts);
      hcv = HP.cv;
    } else {
      hcv = heightFromColor(P.cv);
    }
    canvas = normalFromHeight(hcv, opts.normalStrength ?? recipe.normalStrength ?? 2.0);
    colorSpace = THREE.NoColorSpace;
  }

  const tex = new THREE.CanvasTexture(canvas);
  tex.name = name + (opts.normal ? ':normal' : '');
  tex.colorSpace = colorSpace;
  const wrap = recipe.clamp ? THREE.ClampToEdgeWrapping : THREE.RepeatWrapping;
  tex.wrapS = tex.wrapT = wrap;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.anisotropy = budget().anisotropy || 4;
  tex.premultiplyAlpha = false;
  if (opts.repeat) tex.repeat.set(opts.repeat[0], opts.repeat[1]);
  tex.needsUpdate = true;

  /**
   * How big one tile is in world metres. Callers set UV repeat from this:
   *   mesh.material.map.repeat.set(lenM / tileMeters, widM / tileMeters)
   * so texel density is consistent across the whole game.
   */
  tex.userData.tileMeters = tileM[0];
  tex.userData.tileMetersXY = tileM;
  tex.userData.role = recipe.role || (recipe.alpha ? 'alpha' : 'color');
  tex.userData.recipe = name;
  return tex;
}

let _fallback = null;
function fallbackTexture() {
  if (_fallback) return _fallback;
  const P = new Painter(64, 64, makeRng('fallback'));
  P.base(HEX.popMagenta);
  P.grain(30, 0.8, { colors: [HEX.inkDark], alphaMin: 0.4, alphaMax: 0.8, lenMin: 10, lenMax: 40 });
  _fallback = new THREE.CanvasTexture(P.cv);
  _fallback.colorSpace = THREE.SRGBColorSpace;
  _fallback.wrapS = _fallback.wrapT = THREE.RepeatWrapping;
  _fallback.userData.tileMeters = 1;
  _fallback.userData.tileMetersXY = [1, 1];
  return _fallback;
}

export const Tex = {
  /**
   * Fetch (and lazily paint) a named texture. Cached on name + options, so two
   * callers asking for the same thing share one GPU upload. Pass `{normal:true}`
   * for the derived normal map, `{repeat:[x,y]}` to get a private instance with
   * its own UV scale, `{size:n}` to override resolution.
   */
  get(name, opts = {}) {
    const key = name + '#' + optsKey(opts);
    let tex = _cache.get(key);
    if (!tex) {
      tex = buildTexture(name, opts);
      _cache.set(key, tex);
    }
    return tex;
  },

  /** Every texture name this module can paint. */
  list() {
    return Object.keys(RECIPES);
  },

  /** Metadata without building the texture (tile size, role, hero-ness). */
  info(name) {
    const r = RECIPES[name];
    if (!r) return null;
    const tileM = r.tileXY || [r.tile || 1, r.tile || 1];
    return {
      name,
      px: r.px || 512,
      tileMeters: tileM[0],
      tileMetersXY: tileM,
      role: r.role || (r.alpha ? 'alpha' : 'color'),
      hasHeight: !!r.height,
      clamp: !!r.clamp,
    };
  },

  /** Build a set up front (loading screen) so nothing hitches mid-race. */
  warm(names) {
    for (const n of names || Object.keys(RECIPES)) Tex.get(n);
  },

  /** True if the texture has already been painted. */
  has(name, opts = {}) {
    return _cache.has(name + '#' + optsKey(opts));
  },

  dispose() {
    for (const tex of _cache.values()) tex.dispose();
    _cache.clear();
    if (_fallback) {
      _fallback.dispose();
      _fallback = null;
    }
  },
};

export const TEX_NAMES = Object.keys(RECIPES);
export { Painter, makeCanvas };
