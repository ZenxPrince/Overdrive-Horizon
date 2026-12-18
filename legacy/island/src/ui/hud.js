/**
 * The heads-up display.
 *
 * Canvas2D over the WebGL view. Everything is drawn as strokes and fills rather
 * than composed from DOM boxes, so it can carry the hand-inked look the rest of
 * the game has: wobbling needles, torn paper discs, brush-edged panels. No web
 * fonts — the big numerals are drawn as vector paths so they have the same
 * character on every machine and can never fall back to Helvetica.
 *
 * Layout rule: nothing may sit in the middle third of the screen, where the
 * road is. Corners only.
 */

import { HEX } from '../art/palette.js';
import { clamp, clamp01, lerp, damp } from '../core/rng.js';
import { bus, EV } from '../core/events.js';
import { Settings } from '../core/settings.js';

/**
 * Seven-segment-ish numerals drawn as polygons. Chunky, slightly irregular,
 * and legible at a glance against both bright sky and dark tunnels.
 */
const SEGMENTS = {
  //      a     b      c      d      e      f      g
  0: [1, 1, 1, 1, 1, 1, 0], 1: [0, 1, 1, 0, 0, 0, 0],
  2: [1, 1, 0, 1, 1, 0, 1], 3: [1, 1, 1, 1, 0, 0, 1],
  4: [0, 1, 1, 0, 0, 1, 1], 5: [1, 0, 1, 1, 0, 1, 1],
  6: [1, 0, 1, 1, 1, 1, 1], 7: [1, 1, 1, 0, 0, 0, 0],
  8: [1, 1, 1, 1, 1, 1, 1], 9: [1, 1, 1, 1, 0, 1, 1],
};

function drawDigit(g, d, x, y, w, h, thick) {
  const seg = SEGMENTS[d];
  if (!seg) return;
  const t = thick;
  const bar = (px, py, pw, ph) => {
    g.beginPath();
    // Chamfered ends, like a cut brush stroke.
    const c = Math.min(t * 0.5, Math.min(pw, ph) * 0.45);
    g.moveTo(px + c, py);
    g.lineTo(px + pw - c, py);
    g.lineTo(px + pw, py + ph * 0.5);
    g.lineTo(px + pw - c, py + ph);
    g.lineTo(px + c, py + ph);
    g.lineTo(px, py + ph * 0.5);
    g.closePath();
    g.fill();
  };
  const vbar = (px, py, pw, ph) => {
    g.beginPath();
    const c = Math.min(t * 0.5, Math.min(pw, ph) * 0.45);
    g.moveTo(px, py + c);
    g.lineTo(px + pw * 0.5, py);
    g.lineTo(px + pw, py + c);
    g.lineTo(px + pw, py + ph - c);
    g.lineTo(px + pw * 0.5, py + ph);
    g.lineTo(px, py + ph - c);
    g.closePath();
    g.fill();
  };
  const midY = y + h * 0.5 - t * 0.5;
  if (seg[0]) bar(x + t, y, w - t * 2, t);                       // a  top
  if (seg[1]) vbar(x + w - t, y + t, t, h * 0.5 - t * 1.5);      // b  top right
  if (seg[2]) vbar(x + w - t, midY + t, t, h * 0.5 - t * 1.5);   // c  bot right
  if (seg[3]) bar(x + t, y + h - t, w - t * 2, t);               // d  bottom
  if (seg[4]) vbar(x, midY + t, t, h * 0.5 - t * 1.5);           // e  bot left
  if (seg[5]) vbar(x, y + t, t, h * 0.5 - t * 1.5);              // f  top left
  if (seg[6]) bar(x + t, midY, w - t * 2, t);                    // g  middle
}

function drawNumber(g, value, x, y, h, opts = {}) {
  const { align = 'left', color = HEX.paper, pad = 0 } = opts;
  const w = h * 0.56;
  const gap = h * 0.10;
  let s = String(Math.max(0, Math.round(value)));
  while (s.length < pad) s = '0' + s;
  const total = s.length * w + (s.length - 1) * gap;
  let cx = align === 'right' ? x - total : align === 'center' ? x - total / 2 : x;
  g.fillStyle = color;
  for (const ch of s) {
    drawDigit(g, +ch, cx, y, w, h, h * 0.15);
    cx += w + gap;
  }
  return total;
}

/** A torn-edged paper panel — the base of every HUD element. */
function paperPanel(g, x, y, w, h, seed = 1, alpha = 0.82) {
  g.save();
  g.beginPath();
  const steps = 26;
  const wob = Math.min(w, h) * 0.035;
  const n = (i) => Math.sin(i * 12.9898 + seed * 78.233) * 43758.5453;
  const noise = (i) => (n(i) - Math.floor(n(i))) - 0.5;
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const p = t * 4;
    let px, py;
    if (p < 1) { px = x + p * w; py = y; }
    else if (p < 2) { px = x + w; py = y + (p - 1) * h; }
    else if (p < 3) { px = x + w - (p - 2) * w; py = y + h; }
    else { px = x; py = y + h - (p - 3) * h; }
    px += noise(i) * wob;
    py += noise(i + 91) * wob;
    if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
  }
  g.closePath();
  g.fillStyle = `rgba(42,36,64,${alpha})`;
  g.fill();
  g.strokeStyle = `rgba(253,246,230,0.22)`;
  g.lineWidth = Math.max(1, h * 0.012);
  g.stroke();
  g.restore();
}

export class HUD {
  constructor({ container, playerIndex = 0, settings = Settings, bus: eventBus = bus } = {}) {
    this.playerIndex = playerIndex;
    this.settings = settings;
    this.bus = eventBus;

    this.canvas = document.createElement('canvas');
    this.canvas.style.cssText =
      'position:absolute;inset:0;width:100%;height:100%;pointer-events:none;';
    this.ctx = this.canvas.getContext('2d');
    if (container) container.appendChild(this.canvas);
    this.container = container;

    this.viewport = { x: 0, y: 0, w: 1600, h: 900 };
    this._dpr = Math.min(window.devicePixelRatio || 1, 2);

    // Smoothed display values — nothing on the HUD may ever jump.
    this.dSpeed = 0;
    this.dRpm = 0;
    this.dBoost = 0;
    this.needleWobble = 0;
    this._time = 0;

    /** Transient popups: score awards, toasts. */
    this.popups = [];
    this.toasts = [];
    this._combo = 0;
    this._comboPunch = 0;

    this._unsub = [];
    this._unsub.push(this.bus.on(EV.SCORE, (p) => {
      if (!p) return;
      this.popups.push({
        text: (p.kind || 'SCORE').toUpperCase(),
        amount: p.amount || 0, life: 0, ttl: 1.9,
        color: p.color || HEX.popYellow,
      });
      if (this.popups.length > 6) this.popups.shift();
      if (p.combo) { this._combo = p.combo; this._comboPunch = 1; }
    }));
    this._unsub.push(this.bus.on(EV.UI_TOAST, (p) => {
      if (!p) return;
      this.toasts.push({ text: p.text || '', life: 0, ttl: (p.ms || 2600) / 1000, color: p.color || HEX.paper });
      if (this.toasts.length > 4) this.toasts.shift();
    }));

    this.resizeToViewport();
  }

  setViewport(x, y, w, h) {
    this.viewport = { x, y, w, h };
    this.resizeToViewport();
  }

  resizeToViewport() {
    const { w, h } = this.viewport;
    const dpr = this._dpr;
    this.canvas.width = Math.max(2, Math.round(w * dpr));
    this.canvas.height = Math.max(2, Math.round(h * dpr));
    this.canvas.style.left = this.viewport.x + 'px';
    this.canvas.style.top = this.viewport.y + 'px';
    this.canvas.style.width = w + 'px';
    this.canvas.style.height = h + 'px';
  }

  toast(text, opts = {}) {
    this.toasts.push({ text, life: 0, ttl: (opts.ms || 2600) / 1000, color: opts.color || HEX.paper });
  }

  update(dt, state, player) {
    const d = Math.max(dt, 1e-4);
    this._time += d;

    const w = window.innerWidth, h = window.innerHeight;
    if (this.viewport.w !== w || this.viewport.h !== h) {
      // Single-player: track the window. Splitscreen calls setViewport instead.
      if (this.viewport.x === 0 && this.viewport.y === 0) {
        this.viewport.w = w; this.viewport.h = h;
        this.resizeToViewport();
      }
    }

    const g = this.ctx;
    const W = this.viewport.w, H = this.viewport.h;
    g.setTransform(this._dpr, 0, 0, this._dpr, 0, 0);
    g.clearRect(0, 0, W, H);

    const v = player && player.vehicle;
    if (!v) return;

    const scale = clamp(Math.min(W / 1600, H / 900), 0.55, 1.4) *
      (this.settings.get ? this.settings.get('hudScale', 1) : 1);

    const mph = (this.settings.get ? this.settings.get('units') : 'kmh') === 'mph';
    const speedVal = (v.speedKmh || 0) * (mph ? 0.621371 : 1);
    this.dSpeed = damp(this.dSpeed, speedVal, 14, d);
    this.dRpm = damp(this.dRpm, v.rpm || 0, 12, d);
    this.dBoost = damp(this.dBoost, clamp01(v.boostAmount || 0), 9, d);

    // A tiny needle tremor keeps the dial feeling hand-made and alive.
    this.needleWobble = Math.sin(this._time * 7.3) * 0.006 +
      Math.sin(this._time * 23.1) * 0.002;

    this._drawSpeedo(g, W, H, scale, v, mph);
    this._drawBoostLantern(g, W, H, scale, v);
    this._drawRaceInfo(g, W, H, scale, state);
    this._drawCombo(g, W, H, scale, d);
    this._drawPopups(g, W, H, scale, d);
    this._drawToasts(g, W, H, scale, d);
    // The damage bar is gone: the boost lantern took its corner, and a damage
    // readout is a race-mode idea in a game with nothing to lose. `_drawDamage`
    // is kept below for whenever damage means something again.
  }

  _drawSpeedo(g, W, H, s, v, mph) {
    const r = 108 * s;
    const cx = W - r - 46 * s;
    const cy = H - r - 34 * s;

    // Dial face: torn paper disc.
    g.save();
    g.beginPath();
    const steps = 44;
    for (let i = 0; i <= steps; i++) {
      const a = (i / steps) * Math.PI * 2;
      const wob = 1 + Math.sin(i * 3.7) * 0.012 + Math.sin(i * 11.3) * 0.006;
      const px = cx + Math.cos(a) * r * wob;
      const py = cy + Math.sin(a) * r * wob;
      if (i === 0) g.moveTo(px, py); else g.lineTo(px, py);
    }
    g.closePath();
    g.fillStyle = 'rgba(42,36,64,0.80)';
    g.fill();
    g.strokeStyle = 'rgba(253,246,230,0.30)';
    g.lineWidth = 2.2 * s;
    g.stroke();
    g.restore();

    // Ticks: hand-drawn, irregular length.
    const maxKmh = mph ? 210 : 340;
    const a0 = Math.PI * 0.78, a1 = Math.PI * 2.22;
    const major = 8;
    for (let i = 0; i <= major * 2; i++) {
      const t = i / (major * 2);
      const a = lerp(a0, a1, t);
      const isMajor = i % 2 === 0;
      const jitter = (Math.sin(i * 51.3) * 0.5 + 0.5) * 0.06;
      const len = (isMajor ? 0.17 : 0.09) * r * (1 + jitter);
      const redline = t > 0.80;
      g.beginPath();
      g.moveTo(cx + Math.cos(a) * (r - 6 * s), cy + Math.sin(a) * (r - 6 * s));
      g.lineTo(cx + Math.cos(a) * (r - 6 * s - len), cy + Math.sin(a) * (r - 6 * s - len));
      g.strokeStyle = redline ? HEX.popRed : 'rgba(253,246,230,0.85)';
      g.lineWidth = (isMajor ? 3.0 : 1.6) * s;
      g.lineCap = 'round';
      g.stroke();

      if (isMajor) {
        const label = Math.round(t * maxKmh / 10) * 10;
        const lr = r - 6 * s - len - 12 * s;
        g.save();
        g.globalAlpha = 0.75;
        drawNumber(g, label, cx + Math.cos(a) * lr, cy + Math.sin(a) * lr - 6 * s,
          12 * s, { align: 'center', color: HEX.paperShade });
        g.restore();
      }
    }

    // Needle.
    const frac = clamp01(this.dSpeed / maxKmh);
    const na = lerp(a0, a1, frac) + this.needleWobble;
    g.save();
    g.translate(cx, cy);
    g.rotate(na);
    g.beginPath();
    g.moveTo(-r * 0.16, 0);
    g.lineTo(0, -r * 0.045);
    g.lineTo(r * 0.80, -r * 0.012);
    g.lineTo(r * 0.84, 0);
    g.lineTo(r * 0.80, r * 0.012);
    g.lineTo(0, r * 0.045);
    g.closePath();
    g.fillStyle = frac > 0.8 ? HEX.popRed : HEX.popYellow;
    g.fill();
    g.restore();

    g.beginPath();
    g.arc(cx, cy, r * 0.075, 0, Math.PI * 2);
    g.fillStyle = HEX.paper;
    g.fill();

    // Digital readout + unit + gear.
    drawNumber(g, this.dSpeed, cx, cy + r * 0.30, 42 * s,
      { align: 'center', color: HEX.paper });
    g.font = `${Math.round(11 * s)}px ui-monospace, monospace`;
    g.fillStyle = HEX.paperShade;
    g.textAlign = 'center';
    g.fillText(mph ? 'MPH' : 'KM/H', cx, cy + r * 0.30 + 58 * s);

    const gear = v.gear === 0 ? 'N' : v.gear < 0 ? 'R' : String(v.gear);
    g.save();
    g.translate(cx - r * 0.58, cy - r * 0.40);
    g.font = `bold ${Math.round(30 * s)}px ui-monospace, monospace`;
    g.textAlign = 'center';
    g.fillStyle = v.shifting ? HEX.popCyan : HEX.paper;
    g.fillText(gear, 0, 0);
    g.restore();
  }

  /** Boost as a paper lantern filling with warm light. */
  _drawBoostLantern(g, W, H, s, v) {
    const lw = 46 * s, lh = 132 * s;
    // Bottom LEFT, where the damage bar used to live. On the right it sat at
    // W - 250s against a speedo whose dial starts at about W - 262s, so the
    // lantern was drawn over the rim of the dial at every HUD scale.
    const x = 40 * s, y = H - lh - 40 * s;
    const fill = this.dBoost;

    g.save();
    // Lantern body: a rounded barrel with ribs.
    g.beginPath();
    g.moveTo(x + lw * 0.18, y);
    g.quadraticCurveTo(x - lw * 0.12, y + lh * 0.5, x + lw * 0.18, y + lh);
    g.lineTo(x + lw * 0.82, y + lh);
    g.quadraticCurveTo(x + lw * 1.12, y + lh * 0.5, x + lw * 0.82, y);
    g.closePath();
    g.fillStyle = 'rgba(42,36,64,0.78)';
    g.fill();

    // Warm fill rising from the bottom.
    g.save();
    g.clip();
    const fy = y + lh * (1 - fill);
    const grad = g.createLinearGradient(0, y + lh, 0, fy);
    grad.addColorStop(0, HEX.popOrange);
    grad.addColorStop(0.6, HEX.popYellow);
    grad.addColorStop(1, '#fff6e2');
    g.fillStyle = grad;
    g.fillRect(x - lw * 0.2, fy, lw * 1.5, lh);
    if (v.boosting) {
      g.globalAlpha = 0.35 + 0.25 * Math.sin(this._time * 26);
      g.fillStyle = '#ffffff';
      g.fillRect(x - lw * 0.2, fy, lw * 1.5, lh);
    }
    g.restore();

    // Ribs.
    g.strokeStyle = 'rgba(253,246,230,0.30)';
    g.lineWidth = 1.4 * s;
    for (let i = 1; i < 5; i++) {
      const ry = y + (i / 5) * lh;
      g.beginPath();
      g.moveTo(x + lw * 0.14, ry);
      g.lineTo(x + lw * 0.86, ry);
      g.stroke();
    }
    g.strokeStyle = 'rgba(253,246,230,0.42)';
    g.lineWidth = 2 * s;
    g.beginPath();
    g.moveTo(x + lw * 0.18, y);
    g.quadraticCurveTo(x - lw * 0.12, y + lh * 0.5, x + lw * 0.18, y + lh);
    g.lineTo(x + lw * 0.82, y + lh);
    g.quadraticCurveTo(x + lw * 1.12, y + lh * 0.5, x + lw * 0.82, y);
    g.closePath();
    g.stroke();
    g.restore();

    g.font = `${Math.round(10 * s)}px ui-monospace, monospace`;
    g.fillStyle = HEX.paperShade;
    g.textAlign = 'center';
    g.fillText('BOOST', x + lw * 0.5, y + lh + 18 * s);
  }

  _drawRaceInfo(g, W, H, s, state) {
    const race = state && state.game && state.game.race;
    if (!race || !race.active) return;
    const standings = race.standings || [];
    const me = standings.find((r) => r.vehicle && r.vehicle.isPlayer);
    if (!me) return;

    paperPanel(g, 30 * s, 26 * s, 190 * s, 96 * s, 3);
    g.textAlign = 'left';
    g.font = `${Math.round(11 * s)}px ui-monospace, monospace`;
    g.fillStyle = HEX.paperShade;
    g.fillText('POSITION', 48 * s, 52 * s);
    drawNumber(g, me.position || 1, 48 * s, 58 * s, 40 * s, { color: HEX.popYellow });
    const suffix = ['ST', 'ND', 'RD'][(me.position || 1) - 1] || 'TH';
    g.font = `bold ${Math.round(15 * s)}px ui-monospace, monospace`;
    g.fillStyle = HEX.paper;
    g.fillText(suffix, 82 * s, 76 * s);
    g.font = `${Math.round(12 * s)}px ui-monospace, monospace`;
    g.fillStyle = HEX.paperShade;
    g.fillText(`/${standings.length}`, 118 * s, 76 * s);
    if (me.laps !== undefined) {
      g.fillText(`LAP ${(me.lap || 0) + 1}/${me.laps}`, 48 * s, 100 * s);
    }
  }

  _drawCombo(g, W, H, s, d) {
    this._comboPunch = damp(this._comboPunch, 0, 5, d);
    if (this._combo < 2) return;
    const x = W * 0.5, y = 86 * s;
    const pop = 1 + this._comboPunch * 0.35;
    g.save();
    g.translate(x, y);
    g.scale(pop, pop);
    g.rotate(Math.sin(this._time * 3) * 0.02);
    g.font = `bold ${Math.round(34 * s)}px ui-monospace, monospace`;
    g.textAlign = 'center';
    g.lineWidth = 5 * s;
    g.strokeStyle = 'rgba(42,36,64,0.85)';
    g.strokeText(`x${this._combo}`, 0, 0);
    g.fillStyle = HEX.popMagenta;
    g.fillText(`x${this._combo}`, 0, 0);
    g.restore();
  }

  _drawPopups(g, W, H, s, d) {
    const x = W * 0.5;
    for (let i = this.popups.length - 1; i >= 0; i--) {
      const p = this.popups[i];
      p.life += d;
      if (p.life > p.ttl) { this.popups.splice(i, 1); continue; }
      const t = p.life / p.ttl;
      const rise = 26 * s * t;
      const alpha = t < 0.12 ? t / 0.12 : clamp01((1 - t) / 0.35);
      // Squash-and-stretch on entry.
      const pop = t < 0.16 ? 1 + (1 - t / 0.16) * 0.5 : 1;
      const y = 150 * s + i * 40 * s - rise;
      g.save();
      g.globalAlpha = alpha;
      g.translate(x, y);
      g.scale(pop, 2 - pop);
      g.font = `bold ${Math.round(20 * s)}px ui-monospace, monospace`;
      g.textAlign = 'center';
      g.lineWidth = 4.5 * s;
      g.strokeStyle = 'rgba(42,36,64,0.9)';
      g.strokeText(p.text, 0, 0);
      g.fillStyle = p.color;
      g.fillText(p.text, 0, 0);
      if (p.amount) {
        g.font = `bold ${Math.round(15 * s)}px ui-monospace, monospace`;
        g.strokeText(`+${Math.round(p.amount)}`, 0, 20 * s);
        g.fillStyle = HEX.paper;
        g.fillText(`+${Math.round(p.amount)}`, 0, 20 * s);
      }
      g.restore();
    }
  }

  _drawToasts(g, W, H, s, d) {
    for (let i = this.toasts.length - 1; i >= 0; i--) {
      const t = this.toasts[i];
      t.life += d;
      if (t.life > t.ttl) { this.toasts.splice(i, 1); continue; }
      const k = t.life / t.ttl;
      const alpha = k < 0.1 ? k / 0.1 : clamp01((1 - k) / 0.3);
      const y = H - 150 * s - i * 32 * s;
      g.save();
      g.globalAlpha = alpha;
      g.font = `${Math.round(16 * s)}px ui-monospace, monospace`;
      g.textAlign = 'left';
      const tw = g.measureText(t.text).width;
      paperPanel(g, 34 * s, y - 20 * s, tw + 30 * s, 30 * s, i + 7, 0.72);
      g.fillStyle = t.color;
      g.fillText(t.text, 49 * s, y);
      g.restore();
    }
  }

  _drawDamage(g, W, H, s, v) {
    const dmg = clamp01(v.damage);
    const w = 130 * s, h = 8 * s;
    const x = 34 * s, y = H - 46 * s;
    g.fillStyle = 'rgba(42,36,64,0.7)';
    g.fillRect(x, y, w, h);
    g.fillStyle = dmg > 0.7 ? HEX.popRed : dmg > 0.4 ? HEX.popOrange : HEX.popYellow;
    g.fillRect(x, y, w * dmg, h);
    g.font = `${Math.round(10 * s)}px ui-monospace, monospace`;
    g.textAlign = 'left';
    g.fillStyle = HEX.paperShade;
    g.fillText('DAMAGE', x, y - 6 * s);
  }

  dispose() {
    for (const u of this._unsub) { try { u(); } catch { /* already gone */ } }
    this._unsub.length = 0;
    if (this.canvas && this.canvas.parentNode) this.canvas.parentNode.removeChild(this.canvas);
  }
}

export default HUD;
