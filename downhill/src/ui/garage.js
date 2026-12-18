/* OVERDRIVE HORIZON — the garage.
 *
 * A DOM overlay on top of the title scene. It owns no Three.js objects: it
 * edits a livery (src/car/livery.js) and calls `onChange(livery)`; main.js
 * rebuilds the player's car from it and turns the car on a turntable using
 * `yaw`. DOM rather than canvas because the rest of the shell is drawn on the
 * HUD canvas and a form made of colour pickers is far cheaper as elements.
 */
import {
  CAR_CHOICES, BODY_COLOURS, TRIM_COLOURS, ACCENT_COLOURS, WHEELS, STRIPES, DECALS, PRESETS,
  DEFAULT_LIVERY, sanitize, saveLivery, REQ,
} from '../car/livery.js';
import { Career } from './career.js';
import { MAPS, currentMap } from '../maps.js';

const CSS = `
.oh-btns{position:fixed;right:max(18px,var(--sai-right,0px));bottom:max(18px,var(--sai-bottom,0px));
  display:flex;gap:10px;z-index:20}
.oh-btns[hidden]{display:none}
.oh-btn{font:700 12px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.22em;text-transform:uppercase;
  color:#f4efe4;background:#1b1015e6;border:2px solid #f4efe4;padding:12px 16px;cursor:pointer;
  transform:skewX(-10deg);box-shadow:4px 4px 0 #ff5a24}
.oh-btn:hover,.oh-btn:focus-visible{background:#ff5a24;color:#1b1015;outline:none}
.oh-btn kbd{font:inherit;opacity:.65;margin-left:6px}
.oh-panel{position:fixed;top:0;right:0;bottom:0;width:min(380px,94vw);z-index:30;overflow:auto;
  box-sizing:border-box;padding:max(20px,var(--sai-top,0px)) 20px 24px;color:#f4efe4;
  background:linear-gradient(180deg,#1b1015f2,#2a1a24f2);border-left:3px solid #ff5a24;
  font:500 13px/1.4 ui-sans-serif,system-ui,sans-serif;touch-action:pan-y}
.oh-panel h2{margin:0 0 2px;font:800 26px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.08em}
.oh-panel .sub{letter-spacing:.34em;font-size:10px;text-transform:uppercase;color:#ff8a5c;margin-bottom:16px}
.oh-panel h3{margin:18px 0 8px;font-size:11px;letter-spacing:.28em;text-transform:uppercase;color:#b8a7b0}
.oh-row{display:flex;flex-wrap:wrap;gap:8px;align-items:center}
.oh-sw{width:30px;height:30px;border:2px solid #1b1015;outline:2px solid transparent;cursor:pointer;
  transform:skewX(-10deg);padding:0}
.oh-sw[aria-pressed=true]{outline-color:#f4efe4}
.oh-lock{opacity:.35;cursor:not-allowed;position:relative}
.oh-lock::after{content:'🔒';position:absolute;inset:0;display:grid;place-items:center;font-size:12px;transform:skewX(10deg)}
.oh-chip.oh-lock::after{content:none}
.oh-lv{font:800 12px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.2em;text-transform:uppercase;color:#f4efe4;
  background:#1b1015e6;border:2px solid #3fe0e8;padding:12px 14px;transform:skewX(-10deg)}
.oh-col{width:34px;height:30px;padding:0;border:2px solid #f4efe4;background:none;cursor:pointer}
.oh-chip{font:700 11px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.12em;text-transform:uppercase;
  color:#f4efe4;background:#ffffff12;border:2px solid #ffffff40;padding:9px 11px;cursor:pointer}
.oh-chip[aria-pressed=true]{background:#ff5a24;border-color:#ff5a24;color:#1b1015}
.oh-drag{position:fixed;inset:0;right:min(380px,94vw);z-index:25;cursor:grab;touch-action:none}
.oh-drag:active{cursor:grabbing}
.oh-hint{position:fixed;left:calc((100% - min(380px,94vw))/2);bottom:max(18px,var(--sai-bottom,0px));transform:translateX(-50%);z-index:26;
  font:600 11px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.3em;text-transform:uppercase;
  color:#f4efe4;text-shadow:0 1px 0 #1b1015,0 0 8px #1b1015;pointer-events:none}
@media (max-width:700px){
.oh-panel{top:auto;width:100%;height:48vh;border-left:0;border-top:3px solid #ff5a24}
.oh-drag{right:0;bottom:48vh}
.oh-hint{left:50%;bottom:calc(48vh + 10px)}
}
.oh-credits{position:fixed;inset:0;z-index:40;display:grid;place-items:center;background:#1b1015d9}
.oh-credits>div{max-width:min(620px,92vw);max-height:88vh;overflow:auto;box-sizing:border-box;padding:24px;
  color:#f4efe4;background:#2a1a24;border:3px solid #ff5a24;font:500 13px/1.55 ui-sans-serif,system-ui,sans-serif}
.oh-credits h2{margin:0 0 4px;font:800 24px/1 ui-sans-serif,system-ui,sans-serif;letter-spacing:.08em}
.oh-credits h3{margin:16px 0 4px;font-size:11px;letter-spacing:.28em;text-transform:uppercase;color:#ff8a5c}
.oh-credits p{margin:4px 0}
.oh-credits .oh-btn{margin-top:18px}
`;

const el = (tag, props = {}, kids = []) => {
  const e = Object.assign(document.createElement(tag), props);
  for (const k of [].concat(kids)) e.append(k);
  return e;
};

export class Garage {
  /**
   * @param {{livery:object, onChange:(l:object)=>void}} opts
   */
  constructor({ livery, onChange }) {
    this.livery = sanitize(livery);
    this.onChange = onChange;
    this.open = false;
    this.yaw = 0;                  // radians, read by main.js each frame
    this._dock = null;
    this._drag = null;
    this._creditsOpen = false;

    document.head.append(el('style', { textContent: CSS }));
    const map = currentMap();
    this.btns = el('div', { className: 'oh-btns', hidden: true }, [
      el('div', { className: 'oh-lv', textContent: `Level ${Career.level} · ${Career.rep} rep` }),
      this._button(map.name, 'M', () => this._nextMap()),
      this._button('Garage', 'G', () => this.show()),
      this._button('Credits', 'C', () => this.showCredits()),
    ]);
    document.body.append(this.btns);

    this._onKey = e => this._key(e);
    addEventListener('keydown', this._onKey, true);
    // A tap on these controls must not reach touch.js's tap-to-start on window.
    for (const t of ['touchstart', 'touchend', 'touchmove', 'touchcancel']) {
      this.btns.addEventListener(t, e => e.stopPropagation(), { passive: true });
    }
  }

  /** Called every title frame; touches the DOM only when the state changes. */
  dock(titleActive) {
    const want = titleActive && !this.open && !this._creditsOpen;
    if (want !== this._dock) { this._dock = want; this.btns.hidden = !want; }
  }

  advance(dt) {
    if (this.open && !this._drag) this.yaw += dt * 0.35;    // idle turntable
  }

  show() {
    if (this.open) return;
    this.open = true;
    this.btns.hidden = true; this._dock = false;
    this.drag = el('div', { className: 'oh-drag' });
    this.hint = el('div', { className: 'oh-hint', textContent: 'Drag to rotate' });
    this.panel = this._buildPanel();
    for (const n of [this.drag, this.panel]) {
      for (const t of ['touchstart', 'touchend', 'touchmove', 'touchcancel']) {
        n.addEventListener(t, e => e.stopPropagation(), { passive: true });
      }
    }
    this.drag.addEventListener('pointerdown', e => {
      this._drag = { x: e.clientX, yaw: this.yaw };
      this.drag.setPointerCapture(e.pointerId);
    });
    this.drag.addEventListener('pointermove', e => {
      if (this._drag) this.yaw = this._drag.yaw + (e.clientX - this._drag.x) * 0.01;
    });
    const up = () => { this._drag = null; };
    this.drag.addEventListener('pointerup', up);
    this.drag.addEventListener('pointercancel', up);
    document.body.append(this.drag, this.hint, this.panel);
  }

  hide() {
    if (!this.open) return;
    this.open = false; this._drag = null;
    this.drag.remove(); this.hint.remove(); this.panel.remove();
    saveLivery(this.livery);
  }

  _key(e) {
    if (this._creditsOpen) {
      if (e.key === 'Escape' || e.key === 'Enter') { this.hideCredits(); }
      e.stopImmediatePropagation(); e.preventDefault(); return;
    }
    if (this.open) {
      if (e.key === 'Escape' || (e.key.toLowerCase() === 'g' && e.target.tagName !== 'INPUT')) this.hide();
      // The game must not see keystrokes while a form is up (Enter would start the race).
      e.stopImmediatePropagation();
      if (e.key !== 'Tab' && e.target.tagName !== 'INPUT') e.preventDefault();
      return;
    }
    if (this._dock) {
      const k = e.key.toLowerCase();
      if (k === 'g') { this.show(); e.stopImmediatePropagation(); e.preventDefault(); }
      else if (k === 'c') { this.showCredits(); e.stopImmediatePropagation(); e.preventDefault(); }
      else if (k === 'm') { this._nextMap(); e.stopImmediatePropagation(); e.preventDefault(); }
    }
  }

  _nextMap() {
    const i = MAPS.findIndex(m => m.id === currentMap().id);
    location.hash = `#map=${MAPS[(i + 1) % MAPS.length].id}`;
    location.reload();
  }

  _locked(kind, id) { const need = (REQ[kind] || {})[id]; return need && Career.level < need ? need : 0; }

  _set(patch) {
    this.livery = sanitize({ ...this.livery, ...patch });
    saveLivery(this.livery);
    this.onChange(this.livery);
    this._refresh();
  }

  _button(label, key, fn) {
    const b = el('button', { className: 'oh-btn', type: 'button' }, [label, el('kbd', { textContent: key })]);
    b.addEventListener('click', fn);
    return b;
  }

  _buildPanel() {
    this._refreshers = [];
    const p = el('div', { className: 'oh-panel', role: 'dialog', ariaLabel: 'Garage' });
    p.append(el('h2', { textContent: 'GARAGE' }), el('div', { className: 'sub', textContent: 'Overdrive Horizon' }));

    p.append(this._chipSection('Car', 'car', CAR_CHOICES));
    p.append(el('h3', { textContent: 'Presets' }));
    const pre = el('div', { className: 'oh-row' });
    for (const [name, l] of PRESETS) {
      const need = this._locked('preset', name);
      const b = el('button', { className: 'oh-chip' + (need ? ' oh-lock' : ''), type: 'button', textContent: need ? `${name} · LV${need}` : name });
      b.addEventListener('click', () => { if (!need) this._set(l); });
      pre.append(b);
    }
    p.append(pre);

    p.append(this._colourSection('Body paint', 'body', BODY_COLOURS));
    p.append(this._colourSection('Trim', 'trim', TRIM_COLOURS));
    p.append(this._colourSection('Accent', 'accent', ACCENT_COLOURS));
    p.append(this._colourSection('Decal colour', 'mark', [['Bone', '#f4f0e6'], ['White', '#ffffff'],
      ['Cyan', '#35e0ff'], ['Pink', '#ff4d8d'], ['Amber', '#ffc63d']]));
    p.append(this._colourSection('Rim colour', 'rim', ACCENT_COLOURS));
    p.append(this._chipSection('Wheels', 'wheel', WHEELS));
    p.append(this._chipSection('Stripe', 'stripe', STRIPES));
    p.append(this._chipSection('Decal', 'decal', DECALS));

    p.append(el('h3', { textContent: 'Bodywork' }));
    const mods = el('div', { className: 'oh-row' });
    for (const [k, label] of [['wing', 'Rear wing'], ['lamps', 'Spot lamps'], ['bullbar', 'Bull bar'], ['scoop', 'Roof scoop']]) {
      const b = el('button', { className: 'oh-chip', type: 'button', textContent: label });
      b.addEventListener('click', () => this._set({ [k]: !this.livery[k] }));
      this._refreshers.push(() => b.setAttribute('aria-pressed', String(this.livery[k])));
      mods.append(b);
    }
    p.append(mods);

    const foot = el('div', { className: 'oh-row' });
    foot.style.marginTop = '22px';
    const reset = el('button', { className: 'oh-chip', type: 'button', textContent: 'Reset' });
    reset.addEventListener('click', () => this._set(DEFAULT_LIVERY));
    const done = el('button', { className: 'oh-chip', type: 'button', textContent: 'Done  (Esc)' });
    done.addEventListener('click', () => this.hide());
    foot.append(reset, done);
    p.append(foot);
    this._refresh();
    return p;
  }

  _colourSection(title, key, list) {
    const box = el('div');
    box.append(el('h3', { textContent: title }));
    const row = el('div', { className: 'oh-row' });
    for (const [name, hex] of list) {
      const b = el('button', { className: 'oh-sw', type: 'button', title: name, ariaLabel: name });
      b.style.background = hex;
      const need = key === 'body' ? this._locked('body', hex) : 0;
      if (need) { b.classList.add('oh-lock'); b.title = `${name} · unlocks at level ${need}`; }
      b.addEventListener('click', () => { if (!need) this._set({ [key]: hex }); });
      this._refreshers.push(() => b.setAttribute('aria-pressed', String(this.livery[key].toLowerCase() === hex)));
      row.append(b);
    }
    const custom = el('input', { type: 'color', className: 'oh-col', title: 'Custom colour', ariaLabel: title + ' custom' });
    custom.addEventListener('input', () => this._set({ [key]: custom.value }));
    this._refreshers.push(() => { custom.value = this.livery[key]; });
    row.append(custom);
    box.append(row);
    return box;
  }

  _chipSection(title, key, list) {
    const box = el('div');
    box.append(el('h3', { textContent: title }));
    const row = el('div', { className: 'oh-row' });
    for (const [id, label] of list) {
      const need = this._locked(key, id);
      const b = el('button', { className: 'oh-chip' + (need ? ' oh-lock' : ''), type: 'button', textContent: need ? `${label} · LV${need}` : label });
      b.addEventListener('click', () => { if (!need) this._set({ [key]: id }); });
      this._refreshers.push(() => b.setAttribute('aria-pressed', String(this.livery[key] === id)));
      row.append(b);
    }
    box.append(row);
    return box;
  }

  _refresh() { for (const f of this._refreshers || []) f(); }

  showCredits() {
    if (this._creditsOpen) return;
    this._creditsOpen = true; this.btns.hidden = true; this._dock = false;
    const done = el('button', { className: 'oh-btn', type: 'button', textContent: 'Close' });
    done.addEventListener('click', () => this.hideCredits());
    const box = el('div', { className: 'oh-credits' }, el('div', {}, [
      el('h2', { textContent: 'OVERDRIVE HORIZON' }),
      el('h3', { textContent: 'CREATED BY PRINCE VYAS' }),
      el('h3', { textContent: 'An Independent Solo Project' }),
      el('p', { textContent: 'Conceived, designed, engineered, and developed independently by Prince Vyas.' }),
      el('p', { textContent: 'Built from the ground up through independent creative vision, technical execution, and original development.' }),
      el('p', { textContent: 'One developer. One vision. One complete racing experience.' }),
      el('h3', { textContent: 'INDEPENDENTLY BUILT.' }),
      el('p', { textContent: '© 2026 Prince Vyas. All rights reserved.' }),
      done,
    ]));    box.addEventListener('click', e => { if (e.target === box) this.hideCredits(); });
    for (const t of ['touchstart', 'touchend', 'touchmove', 'touchcancel']) {
      box.addEventListener(t, e => e.stopPropagation(), { passive: true });
    }
    this._credits = box; document.body.append(box);
  }

  hideCredits() {
    if (!this._creditsOpen) return;
    this._creditsOpen = false; this._credits.remove();
  }
}
