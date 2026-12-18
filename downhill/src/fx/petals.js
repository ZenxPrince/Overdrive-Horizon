/* OVERDRIVE HORIZON — drifting sakura petals.
 *
 * A 2D overlay canvas, not 3D geometry: the scene is run through a cel/outline
 * pipeline that would draw edges around thin planes, and petals only need to
 * read as a screen-space layer anyway. Larger petals are "nearer": they move
 * faster and blur less. Speed sets the wind, so the effect doubles as a sense
 * of velocity; nitro stretches them into streaks.
 */
export class Petals {
  /** @param {number} count  @param {HTMLElement=} parent  fixed to the viewport if omitted */
  constructor(count = 46, parent = null) {
    this.canvas = document.createElement('canvas');
    Object.assign(this.canvas.style, {
      position: 'fixed', inset: 0, width: '100vw', height: '100vh',
      pointerEvents: 'none', zIndex: 0,
    });
    if (parent) {
      this.canvas.style.position = 'absolute';
      parent.insertBefore(this.canvas, parent.firstChild);
    } else {
      const hud = document.getElementById('hud');
      document.body.insertBefore(this.canvas, hud || null);
    }
    this.ctx = this.canvas.getContext('2d');
    this.n = count;
    this.p = [];
    this.t = 0;
    this._resize();
    addEventListener('resize', () => this._resize());
    for (let i = 0; i < count; i++) this.p.push(this._spawn(true));
  }

  _resize() {
    this.dpr = Math.min(devicePixelRatio || 1, 2);
    this.w = this.canvas.width = Math.floor(innerWidth * this.dpr);
    this.h = this.canvas.height = Math.floor(innerHeight * this.dpr);
  }

  _spawn(anywhere) {
    const depth = Math.random();                       // 0 far .. 1 near
    return {
      x: anywhere ? Math.random() * this.w : this.w * (1 + Math.random() * 0.15),
      y: Math.random() * this.h,
      depth,
      size: (4 + depth * 12) * this.dpr,
      rot: Math.random() * 6.283, spin: (Math.random() - 0.5) * 3,
      sway: Math.random() * 6.283, hue: Math.random(),
    };
  }

  /** Title/garage only: gameplay keeps the road clear. */
  hide() {
    if (this._shown) { this.ctx.clearRect(0, 0, this.w, this.h); this._shown = false; }
  }

  /** @param {number} dt wall seconds @param {number} speed m/s @param {boolean} boost */
  update(dt, speed = 0, boost = false) {
    const { ctx, w, h } = this;
    this._shown = true;
    ctx.clearRect(0, 0, w, h);
    this.t += dt;
    const wind = (60 + speed * 11 * (boost ? 1.8 : 1)) * this.dpr;
    for (const q of this.p) {
      q.sway += dt * (1 + q.depth);
      q.x -= wind * (0.35 + q.depth) * dt;
      q.y += (22 + q.depth * 40) * this.dpr * dt + Math.sin(q.sway) * 14 * this.dpr * dt;
      q.rot += q.spin * dt;
      if (q.x < -40 || q.y > h + 40) Object.assign(q, this._spawn(false), { y: -20 });
      const stretch = 1 + Math.min(wind / (260 * this.dpr), 5) * q.depth;
      ctx.save();
      ctx.translate(q.x, q.y);
      ctx.rotate(Math.atan2(0.35, -1) * 0.4 + Math.sin(q.rot) * 0.5);
      ctx.scale(stretch, 1);
      ctx.globalAlpha = 0.25 + q.depth * 0.6;
      ctx.fillStyle = q.hue < 0.5 ? '#f7bfd3' : q.hue < 0.85 ? '#f0a0bd' : '#ffffff';
      ctx.beginPath();
      ctx.ellipse(0, 0, q.size, q.size * 0.55, 0, 0, 6.283);
      ctx.fill();
      ctx.restore();
    }
    ctx.globalAlpha = 1;
  }
}
