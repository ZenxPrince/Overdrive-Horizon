/* OVERDRIVE HORIZON — nitrous gauge. A small DOM bar; touches the DOM only when
   the value changes by a visible amount. */
export class NitroMeter {
  constructor() {
    this.box = Object.assign(document.createElement('div'), {});
    Object.assign(this.box.style, {
      position: 'fixed', left: '50%', bottom: 'max(14px, env(safe-area-inset-bottom, 0px))',
      transform: 'translateX(-50%) skewX(-12deg)', width: 'min(240px, 50vw)', height: '10px',
      background: '#1b1015cc', border: '2px solid #f4efe4', pointerEvents: 'none', zIndex: 5,
    });
    this.fill = document.createElement('div');
    Object.assign(this.fill.style, { height: '100%', width: '100%', background: '#35e0ff', transformOrigin: 'left' });
    this.box.append(this.fill);
    document.body.append(this.box);
    this._v = -1; this._a = null;
  }
  set(v, active) {
    const q = Math.round(v * 100);
    if (q !== this._v) { this._v = q; this.fill.style.transform = `scaleX(${q / 100})`; }
    if (active !== this._a) { this._a = active; this.fill.style.background = active ? '#ff4d8d' : '#35e0ff'; }
  }
}
