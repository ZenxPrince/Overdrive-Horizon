/**
 * Menus: pause, settings, controls, and the full island map.
 *
 * DOM + CSS (not WebGL) so text stays crisp and the mouse works for free,
 * skinned to match the HUD's warm-paper-and-ink look. Fully navigable three
 * ways: mouse, keyboard (arrows/enter/esc) and gamepad (d-pad or stick via the
 * InputState.ui edges, ✕ confirm, ◯ back).
 *
 * The world keeps rendering behind the menu — pausing the simulation but not
 * the painting is very much the point of a zen driving game.
 */

import { HEX, TIME_OF_DAY, CAR_PAINTS } from '../art/palette.js';
import { Settings } from '../core/settings.js';
import { Progress } from '../gameplay/progress.js';
import { bus, EV } from '../core/events.js';
import { clamp, clamp01 } from '../core/rng.js';

const CSS = `
.sr-menu-root {
  position: absolute; inset: 0; display: none;
  font-family: "Avenir Next", "Segoe UI", system-ui, sans-serif;
  color: ${HEX.paper}; z-index: 30;
}
.sr-menu-root.visible { display: block; }
.sr-menu-scrim {
  position: absolute; inset: 0;
  background:
    radial-gradient(120% 100% at 50% 100%, rgba(42,36,64,0.20) 0%, rgba(42,36,64,0.66) 100%);
  backdrop-filter: blur(2px) saturate(1.05);
}
/* A live overlay sits over a game that is still being driven: keep the world
   readable underneath, and never swallow a pointer event. */
.sr-menu-root.sr-live { pointer-events: none; }
.sr-menu-root.sr-live .sr-menu-scrim {
  background:
    radial-gradient(120% 100% at 50% 100%, rgba(42,36,64,0.04) 0%, rgba(42,36,64,0.28) 100%);
  backdrop-filter: blur(1px) saturate(1.02);
}
.sr-panel {
  position: absolute; left: 50%; top: 50%;
  transform: translate(-50%, -50%) rotate(-0.4deg);
  min-width: 340px; max-width: min(860px, 92vw);
  max-height: 86vh; overflow: hidden auto;
  background: linear-gradient(178deg, #fdf6e6 0%, #f4e8cd 100%);
  color: ${HEX.inkDark};
  border-radius: 10px;
  box-shadow: 0 24px 70px rgba(26,23,48,0.55), 0 3px 0 #d8c9a8 inset;
  padding: 26px 34px 30px;
}
.sr-panel::before {
  content: ""; position: absolute; inset: 0; pointer-events: none; opacity: .5;
  background-image:
    radial-gradient(1px 1px at 12% 24%, rgba(90,74,50,.14), transparent 55%),
    radial-gradient(1.5px 1.5px at 64% 71%, rgba(90,74,50,.10), transparent 55%),
    radial-gradient(1px 1px at 83% 18%, rgba(90,74,50,.12), transparent 55%);
}
.sr-title {
  font-size: 24px; font-weight: 800; letter-spacing: .14em; text-transform: uppercase;
  margin: 0 0 4px; color: ${HEX.inkDark};
}
.sr-title::after {
  content: ""; display: block; height: 4px; width: 64%; margin-top: 6px;
  border-radius: 99px;
  background: linear-gradient(90deg, ${HEX.popMagenta}, ${HEX.popOrange} 60%, transparent);
}
.sr-sub { font-size: 12px; letter-spacing: .18em; text-transform: uppercase;
  color: ${HEX.inkMid}; opacity: .8; margin-bottom: 18px; }
.sr-items { display: flex; flex-direction: column; gap: 6px; margin-top: 12px; }
.sr-item {
  position: relative; display: flex; align-items: center; justify-content: space-between;
  gap: 26px; padding: 10px 16px; border-radius: 7px; cursor: pointer;
  font-size: 16px; font-weight: 600; letter-spacing: .04em;
  color: ${HEX.inkDark}; user-select: none; border: 2px solid transparent;
}
.sr-item .sr-label { pointer-events: none; }
.sr-item .sr-value { pointer-events: none; font-weight: 700; color: #7a5a2f;
  font-variant-numeric: tabular-nums; letter-spacing: .06em; }
.sr-item.focus {
  background: rgba(224,86,140,0.10);
  border-color: ${HEX.popMagenta};
}
.sr-item.focus::before {
  content: "✒"; position: absolute; left: -6px; top: 50%;
  transform: translate(-100%, -50%) rotate(-12deg);
  font-size: 15px; color: ${HEX.popMagenta};
}
.sr-item.disabled { opacity: .45; cursor: default; }
.sr-slider {
  position: relative; width: 190px; height: 10px; border-radius: 99px;
  background: #e0d2b2; box-shadow: inset 0 1px 2px rgba(90,74,50,.4);
  overflow: hidden; pointer-events: none;
}
.sr-slider > i {
  position: absolute; inset: 0 auto 0 0; display: block;
  background: linear-gradient(90deg, ${HEX.popOrange}, ${HEX.popMagenta});
  border-radius: 99px;
}
.sr-foot {
  margin-top: 20px; padding-top: 12px; border-top: 1px dashed #cbb98f;
  display: flex; gap: 22px; flex-wrap: wrap;
  font-size: 11px; letter-spacing: .14em; text-transform: uppercase; color: ${HEX.inkMid};
}
.sr-foot b { color: ${HEX.inkDark}; font-weight: 800; }
.sr-map-wrap { position: relative; margin-top: 10px; }
.sr-map-wrap canvas {
  display: block; width: min(72vh, 78vw); height: min(72vh, 78vw);
  border-radius: 8px; box-shadow: 0 4px 18px rgba(26,23,48,.35);
}
.sr-pad-status {
  display: flex; flex-direction: column; gap: 10px; margin-top: 14px; font-size: 14px;
}
.sr-pad-card {
  padding: 12px 16px; border-radius: 8px; background: rgba(90,74,50,.08);
  border: 1.5px solid rgba(90,74,50,.25); line-height: 1.55;
}
.sr-pad-card b { letter-spacing: .04em; }
.sr-pad-ok { color: #2f7a3f; font-weight: 800; }
.sr-pad-wait { color: #a06a20; font-weight: 700; }
.sr-glyphrow { display: flex; flex-wrap: wrap; gap: 8px 18px; margin-top: 8px; font-size: 13px; }
.sr-glyphrow span { white-space: nowrap; color: ${HEX.inkMid}; }
.sr-glyphrow b { color: ${HEX.inkDark}; margin-right: 5px; }
`;

/** Screen definitions are built lazily so live values are read at open time. */
export class MenuSystem {
  constructor({ container, settings = Settings, bus: eventBus = bus, input = null, game = null } = {}) {
    this.container = container;
    this.settings = settings;
    this.bus = eventBus;
    this.input = input;
    this.game = game;

    this.root = document.createElement('div');
    this.root.className = 'sr-menu-root';
    const style = document.createElement('style');
    style.textContent = CSS;
    this.root.appendChild(style);
    this.scrim = document.createElement('div');
    this.scrim.className = 'sr-menu-scrim';
    this.root.appendChild(this.scrim);
    this.panel = document.createElement('div');
    this.panel.className = 'sr-panel';
    this.root.appendChild(this.panel);
    if (container) {
      container.appendChild(this.root);
    }

    this.screen = null;
    this.focus = 0;
    this._items = [];
    this._mapCanvas = null;
    this._mapBase = null;      // cached island rendering
    this._didPause = false;    // did WE pause, or was it already paused?
    this._uiPrev = { up: false, down: false, left: false, right: false, confirm: false, back: false };
    this._keyHandler = (e) => this._onKey(e);
    window.addEventListener('keydown', this._keyHandler);
  }

  get visible() { return this.screen !== null; }

  // -------------------------------------------------------------------------

  /**
   * Screens that overlay the running game instead of stopping it.
   *
   * The map is one: you open it to check where you are while still rolling, so
   * pausing would defeat the point. Anything not listed here pauses.
   */
  static LIVE_SCREENS = { map: true };

  show(screen) {
    if (screen === null || screen === undefined) { this.hide(); return; }
    // The title screen is just "start driving" in a zen build.
    if (screen === 'title') screen = 'pause';
    this.screen = screen;
    this.focus = 0;
    this._openedAt = performance.now();
    this.root.classList.add('visible');
    const live = !!MenuSystem.LIVE_SCREENS[screen];
    // A live overlay must not eat pointer events either — the world is still
    // being driven underneath it.
    if (this.container) this.container.classList.toggle('interactive', !live);
    this.root.classList.toggle('sr-live', live);
    if (!live && this.game && this.game.state) {
      this.game.state.paused = true;
      this._didPause = true;
    }
    this._build();
    this._sfx('uiConfirm');
  }

  hide() {
    if (this.screen === null) return;
    this.screen = null;
    this.root.classList.remove('visible');
    this.root.classList.remove('sr-live');
    if (this.container) this.container.classList.remove('interactive');
    // Only lift a pause we actually applied, so closing the map can never
    // un-pause a game that something else paused.
    if (this._didPause && this.game && this.game.state) this.game.state.paused = false;
    this._didPause = false;
    this._sfx('uiBack');
  }

  toggleMap() {
    if (this.screen === 'map') this.hide();
    else this.show('map');
  }

  // -------------------------------------------------------------------------
  // Screen construction
  // -------------------------------------------------------------------------

  _build() {
    const p = this.panel;
    p.innerHTML = '';
    this._items = [];

    const title = (text, sub) => {
      const h = document.createElement('h1');
      h.className = 'sr-title';
      h.textContent = text;
      p.appendChild(h);
      if (sub) {
        const s = document.createElement('div');
        s.className = 'sr-sub';
        s.textContent = sub;
        p.appendChild(s);
      }
    };

    const foot = (pairs) => {
      const f = document.createElement('div');
      f.className = 'sr-foot';
      f.innerHTML = pairs.map(([k, v]) => `<span><b>${k}</b>&nbsp;${v}</span>`).join('');
      p.appendChild(f);
    };

    switch (this.screen) {
      case 'pause': this._buildPause(title, foot); break;
      case 'car': this._buildCar(title, foot); break;
      case 'settings': this._buildSettings(title, foot); break;
      case 'controls': this._buildControls(title, foot); break;
      case 'map': this._buildMap(title, foot); break;
      default: this._buildPause(title, foot);
    }
    this._refreshFocus();
  }

  _list() {
    const wrap = document.createElement('div');
    wrap.className = 'sr-items';
    this.panel.appendChild(wrap);
    return wrap;
  }

  /**
   * Register one interactive row.
   * spec: {label, value?():string, fraction?():number, action?(), adjust?(dir),
   *        disabled?:boolean}
   */
  _item(listEl, spec) {
    const el = document.createElement('div');
    el.className = 'sr-item' + (spec.disabled ? ' disabled' : '');
    const label = document.createElement('span');
    label.className = 'sr-label';
    label.textContent = spec.label;
    el.appendChild(label);

    let valueEl = null, sliderFill = null;
    if (spec.fraction) {
      const slider = document.createElement('span');
      slider.className = 'sr-slider';
      sliderFill = document.createElement('i');
      slider.appendChild(sliderFill);
      el.appendChild(slider);
    } else if (spec.value) {
      valueEl = document.createElement('span');
      valueEl.className = 'sr-value';
      el.appendChild(valueEl);
    }

    const idx = this._items.length;
    el.addEventListener('mouseenter', () => { this.focus = idx; this._refreshFocus(); });
    el.addEventListener('click', (e) => {
      if (spec.disabled) return;
      if (spec.adjust && spec.fraction) {
        // Click position on a slider maps straight to the value.
        const r = el.querySelector('.sr-slider').getBoundingClientRect();
        const t = clamp01((e.clientX - r.left) / r.width);
        spec.adjust(0, t);
      } else if (spec.adjust) {
        spec.adjust(+1);
      } else if (spec.action) {
        spec.action();
      }
      this._refreshRow(idx);
      this._sfx('uiConfirm');
    });

    listEl.appendChild(el);
    this._items.push({ el, spec, valueEl, sliderFill });
    this._refreshRow(idx);
    return el;
  }

  _refreshRow(i) {
    const it = this._items[i];
    if (!it) return;
    if (it.valueEl && it.spec.value) it.valueEl.textContent = it.spec.value();
    if (it.sliderFill && it.spec.fraction) {
      it.sliderFill.style.width = Math.round(clamp01(it.spec.fraction()) * 100) + '%';
    }
  }

  _refreshFocus() {
    this._items.forEach((it, i) => it.el.classList.toggle('focus', i === this.focus));
  }

  // --- pause ---------------------------------------------------------------

  _buildPause(title, foot) {
    title('Overdrive Horizon', 'one island, one sun, no brakes');
    const l = this._list();
    this._item(l, { label: 'Keep Driving', action: () => this.hide() });
    this._item(l, { label: 'Choose Car', action: () => this.show('car') });
    this._item(l, { label: 'Island Map', action: () => this.show('map') });
    this._item(l, { label: 'Settings', action: () => this.show('settings') });
    this._item(l, { label: 'Controls & Controller', action: () => this.show('controls') });
    this._item(l, {
      label: 'Back To The Road',
      action: () => {
        const v = this.game && this.game.players[0] && this.game.players[0].vehicle;
        if (v && v.respawnOnRoad) v.respawnOnRoad(true);
        this.hide();
      },
    });
    this._item(l, {
      label: 'Time Of Day',
      value: () => (TIME_OF_DAY[this.settings.get('timeOfDay')] || {}).name || '—',
      adjust: (dir) => {
        const keys = Object.keys(TIME_OF_DAY);
        const i = keys.indexOf(this.settings.get('timeOfDay'));
        const next = keys[(i + (dir >= 0 ? 1 : keys.length - 1)) % keys.length];
        this.settings.set('timeOfDay', next);
        const sky = this.game && this.game.sky;
        if (sky && sky.setTimeOfDay) sky.setTimeOfDay(next, 1.0);
      },
    });
    foot([['Esc / ◯', 'resume'], ['↑↓ / D-Pad', 'move'], ['Enter / ✕', 'select'], ['M', 'map']]);
  }

  // --- settings ------------------------------------------------------------

  _slider(l, label, key, lo, hi, step, apply) {
    this._item(l, {
      label,
      fraction: () => (this.settings.get(key) - lo) / (hi - lo),
      value: () => String(this.settings.get(key)),
      adjust: (dir, absolute) => {
        let v = this.settings.get(key);
        if (absolute !== undefined) v = lo + (hi - lo) * absolute;
        else v = v + dir * step;
        v = clamp(Math.round(v / step) * step, lo, hi);
        // Fight float dust so the stored value stays tidy.
        v = +v.toFixed(3);
        this.settings.set(key, v);
        if (apply) apply(v);
      },
    });
  }

  /**
   * Car picker. Swaps live — no reload — so you can feel the difference
   * immediately instead of taking the stat line on trust.
   */
  _buildCar(title, foot) {
    const g = this.game;
    const cars = (g && g.carList) || [];
    title('Choose Car', 'swaps straight away · keeps your place on the road');
    const l = this._list();

    if (!cars.length) {
      this._item(l, { label: 'No cars available', disabled: true });
      this._item(l, { label: '← Back', action: () => this.show('pause') });
      foot([['Esc / ◯', 'back']]);
      return;
    }

    const curId = () => (g && g.playerCar) || cars[0].id;
    const idx = () => Math.max(0, cars.findIndex((c) => c.id === curId()));
    const apply = (id, paint) => {
      this.settings.set('car', id);
      if (paint !== undefined) this.settings.set('carPaint', paint);
      if (g && g.setCar) g.setCar(id, this.settings.get('carPaint', 3));
      this._build();
    };

    this._item(l, {
      label: 'Car',
      value: () => cars[idx()].name,
      adjust: (dir) => {
        const n = cars.length;
        apply(cars[(idx() + (dir >= 0 ? 1 : n - 1)) % n].id);
      },
    });
    this._item(l, {
      label: 'Class',
      value: () => cars[idx()].className || '—',
      disabled: true,
    });
    this._item(l, {
      label: 'Colour',
      value: () => {
        const nUnlocked = CAR_PAINTS.filter((_, i) => Progress.isPaintUnlocked(i)).length;
        return ((CAR_PAINTS[this.settings.get('carPaint', 3) % CAR_PAINTS.length] || {}).name || '—')
          + `  (${nUnlocked}/${CAR_PAINTS.length} skins)`;
      },
      adjust: (dir) => {
        // OVERDRIVE HORIZON: locked skins are skipped; quests unlock them.
        const n = CAR_PAINTS.length;
        const cur = this.settings.get('carPaint', 3);
        apply(curId(), Progress.nextPaint(cur, dir >= 0 ? 1 : -1, n));
      },
    });

    // Every car in the roster, so the whole choice is visible at once rather
    // than discovered by cycling one field.
    for (const c of cars) {
      this._item(l, {
        label: (c.id === curId() ? '▸ ' : '   ') + c.name,
        value: () => c.className || '',
        action: () => apply(c.id),
      });
    }
    this._item(l, { label: '← Back', action: () => this.show('pause') });
    foot([['← →', 'change'], ['Enter', 'pick'], ['Esc / ◯', 'back']]);
  }

  _buildSettings(title, foot) {
    title('Settings', 'takes effect immediately · saved automatically');
    const l = this._list();
    const g = this.game;

    this._item(l, {
      label: 'Quality',
      value: () => this.settings.get('quality'),
      adjust: (dir) => {
        const opts = ['auto', 'low', 'medium', 'high', 'ultra'];
        const i = opts.indexOf(this.settings.get('quality'));
        this.settings.set('quality', opts[(i + (dir >= 0 ? 1 : opts.length - 1)) % opts.length]);
      },
    });
    this._slider(l, 'Master Volume', 'masterVolume', 0, 1, 0.05, () => this._applyVolumes());
    this._slider(l, 'Music Volume', 'musicVolume', 0, 1, 0.05, () => this._applyVolumes());
    this._slider(l, 'Effects Volume', 'sfxVolume', 0, 1, 0.05, () => this._applyVolumes());
    this._slider(l, 'Steering Assist', 'steerAssist', 0, 1, 0.1);
    this._slider(l, 'Camera Shake', 'cameraShake', 0, 1, 0.1);
    this._slider(l, 'Field Of View', 'fov', 58, 92, 2, (v) => {
      if (g && g.camera) { g.camera.fov = v; g.camera.updateProjectionMatrix(); }
    });
    this._slider(l, 'Controller Rumble', 'rumble', 0, 1, 0.1);
    this._slider(l, 'HUD Scale', 'hudScale', 0.7, 1.3, 0.05);
    this._item(l, {
      label: 'Speed Units',
      value: () => (this.settings.get('units') === 'mph' ? 'mph' : 'km/h'),
      adjust: () => this.settings.set('units', this.settings.get('units') === 'mph' ? 'kmh' : 'mph'),
    });
    this._item(l, {
      label: 'Show FPS',
      value: () => (this.settings.get('showFps') ? 'on' : 'off'),
      adjust: () => this.settings.set('showFps', !this.settings.get('showFps')),
    });
    this._item(l, {
      label: 'Other Cars (needs reload)',
      value: () => (this.settings.get('aiOpponents') ? 'on' : 'off'),
      adjust: () => this.settings.set('aiOpponents', !this.settings.get('aiOpponents')),
    });
    this._item(l, {
      label: 'Cel Style (needs reload)',
      value: () => this.settings.get('celStyle', 'classic'),
      adjust: (dir) => {
        const opts = ['classic', 'ink', 'soft', 'flat'];
        const i = opts.indexOf(this.settings.get('celStyle', 'classic'));
        this.settings.set('celStyle', opts[(i + (dir >= 0 ? 1 : opts.length - 1)) % opts.length]);
      },
    });
    this._item(l, {
      label: 'Render Distance (needs reload)',
      value: () => `${Math.round(this.settings.get('renderDistance', 1) * 100)}%`,
      adjust: (dir) => {
        const cur = this.settings.get('renderDistance', 1);
        this.settings.set('renderDistance',
          Math.min(2.0, Math.max(0.5, Math.round((cur + dir * 0.1) * 10) / 10)));
      },
    });
    // River and rice-paddy toggles are deliberately NOT exposed: their
    // generators still place water over open ground, so the settings keys stay
    // (off) but players don't get handed a footgun in the release build.
    this._item(l, { label: '← Back', action: () => this.show('pause') });
    foot([['←→', 'change'], ['click slider', 'set'], ['Esc / ◯', 'back']]);
  }

  _applyVolumes() {
    const a = this.game && this.game.audio;
    if (a && a.setVolumes) {
      a.setVolumes({
        master: this.settings.get('masterVolume'),
        music: this.settings.get('musicVolume'),
        sfx: this.settings.get('sfxVolume'),
      });
    }
  }

  // --- controls ------------------------------------------------------------

  _buildControls(title, foot) {
    title('Controls', 'plug in or press a button on your controller — it connects by itself');
    const p = this.panel;

    const status = document.createElement('div');
    status.className = 'sr-pad-status';
    p.appendChild(status);
    this._padStatusEl = status;
    this._renderPadStatus();

    const l = this._list();
    this._item(l, {
      label: 'Test Rumble',
      action: () => {
        if (this.input && this.input.rumble) this.input.rumble(0, 0.9, 0.6, 450);
      },
    });
    this._item(l, { label: '← Back', action: () => this.show('pause') });

    const kb = document.createElement('div');
    kb.className = 'sr-pad-card';
    kb.innerHTML =
      '<b>Keyboard</b><div class="sr-glyphrow">' +
      [['W / ↑', 'accelerate'], ['S / ↓', 'brake · reverse'], ['A D / ← →', 'steer'],
       ['Space', 'bunny hop'], ['Shift', 'boost'], ['Ctrl / Z', 'handbrake'],
       ['R', 'back to road'], ['Tab', 'look back'], ['C', 'camera'], ['M', 'map'],
       ['F2', 'time of day'], ['Esc', 'pause']]
        .map(([k, v]) => `<span><b>${k}</b>${v}</span>`).join('') +
      '</div>';
    p.appendChild(kb);

    const ds = document.createElement('div');
    ds.className = 'sr-pad-card';
    ds.innerHTML =
      '<b>DualSense / Gamepad</b><div class="sr-glyphrow">' +
      [['R2', 'accelerate'], ['L2', 'brake · reverse'], ['Left Stick', 'steer'],
       ['Right Stick', 'look around'], ['◯', 'boost'], ['✕', 'bunny hop'],
       ['△', 'camera'], ['◻', 'handbrake'], ['R1', 'boost (alt)'],
       ['L1', 'back to road'], ['L3', 'look back'], ['Touchpad', 'map'],
       ['Options', 'pause']]
        .map(([k, v]) => `<span><b>${k}</b>${v}</span>`).join('') +
      '</div>';
    p.appendChild(ds);

    foot([['Esc / ◯', 'back']]);
  }

  _renderPadStatus() {
    if (!this._padStatusEl) return;
    const pads = (navigator.getGamepads ? Array.from(navigator.getGamepads()) : [])
      .filter(Boolean);
    let html = '';
    if (!pads.length) {
      html = `<div class="sr-pad-card"><span class="sr-pad-wait">Waiting for a controller…</span>
        Connect over USB or Bluetooth, then press any button so the browser wakes it up.</div>`;
    } else {
      for (const pad of pads) {
        const isDS = /054c|0ce6|0df2|dualsense|wireless controller/i.test(pad.id);
        html += `<div class="sr-pad-card"><span class="sr-pad-ok">Connected</span> —
          <b>${isDS ? 'PlayStation DualSense' : pad.id.slice(0, 48)}</b><br>
          ${pad.buttons.length} buttons · ${pad.axes.length} axes · mapping “${pad.mapping || 'raw'}”
          ${pad.vibrationActuator ? ' · rumble ready' : ''}</div>`;
      }
    }
    this._padStatusEl.innerHTML = html;
  }

  // --- map -----------------------------------------------------------------

  _buildMap(title, foot) {
    title('The Island', 'you are the arrow');
    const wrap = document.createElement('div');
    wrap.className = 'sr-map-wrap';
    const cv = document.createElement('canvas');
    cv.width = 1024; cv.height = 1024;
    wrap.appendChild(cv);
    this.panel.appendChild(wrap);
    this._mapCanvas = cv;
    this._ensureMapBase();
    this._drawMap();
    const l = this._list();
    this._item(l, { label: '← Back', action: () => this.show('pause') });
    foot([['M / Esc / ◯', 'close']]);
  }

  /** Render the static island once: terrain tint, water, then every road. */
  _ensureMapBase() {
    if (this._mapBase) return;
    const world = this.game && this.game.world;
    const size = 1024;
    const base = document.createElement('canvas');
    base.width = base.height = size;
    const g = base.getContext('2d');
    const extent = 950;
    const toX = (x) => ((x + extent) / (extent * 2)) * size;
    const toY = (z) => ((z + extent) / (extent * 2)) * size;

    // Sea.
    g.fillStyle = '#8fc7d8';
    g.fillRect(0, 0, size, size);

    const hf = world && world.heightfield;
    if (hf && hf.height) {
      const N = 256;
      const cell = size / N;
      for (let j = 0; j < N; j++) {
        for (let i = 0; i < N; i++) {
          const wx = -extent + ((i + 0.5) / N) * extent * 2;
          const wz = -extent + ((j + 0.5) / N) * extent * 2;
          const h = hf.height(wx, wz);
          if (h <= 0.15) continue;
          const t = clamp01(h / 210);
          // Paper-map tinting: sand rim, warm lowland green, rocky top.
          let r, gr, b;
          if (h < 2.5) { r = 232; gr = 214; b = 168; }
          else if (t < 0.45) {
            r = 158 - t * 60; gr = 196 - t * 40; b = 118 - t * 30;
          } else {
            r = 168 + (t - 0.45) * 120; gr = 150 + (t - 0.45) * 60; b = 108 + (t - 0.45) * 60;
          }
          g.fillStyle = `rgb(${r | 0},${gr | 0},${b | 0})`;
          g.fillRect(i * cell, j * cell, cell + 1, cell + 1);
        }
      }
    }

    // Roads, weighted by kind.
    const net = world && world.network;
    if (net && net.sample && net.graph && net.graph.edges) {
      const out = {};
      for (const e of net.graph.edges) {
        const kind = e.kind || 'street';
        g.strokeStyle = kind === 'highway' ? '#6a5a48'
          : kind === 'dirt' ? '#a38355' : '#7a6a55';
        g.lineWidth = kind === 'highway' ? 5 : kind === 'alley' ? 2 : 3.2;
        g.lineCap = 'round';
        g.beginPath();
        let started = false;
        for (let k = 0; k <= 30; k++) {
          const s = net.sample(e.id, k / 30, out);
          if (!s || !s.point) break;
          const px = toX(s.point.x), py = toY(s.point.z);
          if (!started) { g.moveTo(px, py); started = true; } else g.lineTo(px, py);
        }
        g.stroke();
      }
    }

    // A soft paper vignette pulls it together.
    const vg = g.createRadialGradient(size / 2, size / 2, size * 0.42, size / 2, size / 2, size * 0.72);
    vg.addColorStop(0, 'rgba(90,74,50,0)');
    vg.addColorStop(1, 'rgba(90,74,50,0.28)');
    g.fillStyle = vg;
    g.fillRect(0, 0, size, size);

    this._mapBase = base;
    this._mapToX = toX;
    this._mapToY = toY;
  }

  _drawMap() {
    if (!this._mapCanvas || !this._mapBase) return;
    const g = this._mapCanvas.getContext('2d');
    g.clearRect(0, 0, 1024, 1024);
    g.drawImage(this._mapBase, 0, 0);

    const v = this.game && this.game.players[0] && this.game.players[0].vehicle;
    if (v) {
      const x = this._mapToX(v.position.x);
      const y = this._mapToY(v.position.z);
      const a = Math.atan2(v.forward.x, v.forward.z);
      g.save();
      g.translate(x, y);
      // Map +Y is world +Z; heading angle is measured from +Z toward +X.
      g.rotate(-a + Math.PI);
      g.fillStyle = HEX.popMagenta;
      g.strokeStyle = '#fdf6e6';
      g.lineWidth = 3;
      g.beginPath();
      g.moveTo(0, -16);
      g.lineTo(11, 12);
      g.lineTo(0, 6);
      g.lineTo(-11, 12);
      g.closePath();
      g.fill();
      g.stroke();
      g.restore();
    }
  }

  // -------------------------------------------------------------------------
  // Input
  // -------------------------------------------------------------------------

  _onKey(e) {
    if (e.code === 'KeyM' && !e.repeat) {
      e.preventDefault();
      this.toggleMap();
      return;
    }
    // With an InputManager present, ALL navigation comes through its ui.*
    // edges (it maps the same keys) — handling keydown here too would fire
    // every action twice per press. This path is the no-input-manager fallback.
    if (this.input || !this.visible) return;
    switch (e.code) {
      case 'ArrowUp': case 'KeyW': e.preventDefault(); this._move(-1); break;
      case 'ArrowDown': case 'KeyS': e.preventDefault(); this._move(1); break;
      case 'ArrowLeft': case 'KeyA': e.preventDefault(); this._adjust(-1); break;
      case 'ArrowRight': case 'KeyD': e.preventDefault(); this._adjust(1); break;
      case 'Enter': case 'Space': e.preventDefault(); this._activate(); break;
      case 'Escape':
        e.preventDefault();
        if (this.screen === 'pause' || this.screen === 'map') this.hide();
        else this.show('pause');
        break;
    }
  }

  _move(dir) {
    if (!this._items.length) return;
    this.focus = (this.focus + dir + this._items.length) % this._items.length;
    this._refreshFocus();
    this._sfx('uiMove');
  }

  _adjust(dir) {
    const it = this._items[this.focus];
    if (it && it.spec.adjust && !it.spec.disabled) {
      it.spec.adjust(dir);
      this._refreshRow(this.focus);
      this._sfx('uiMove');
    }
  }

  _activate() {
    const it = this._items[this.focus];
    if (!it || it.spec.disabled) return;
    if (it.spec.action) it.spec.action();
    else if (it.spec.adjust) { it.spec.adjust(1); this._refreshRow(this.focus); }
    this._sfx('uiConfirm');
  }

  _sfx(name) {
    const a = this.game && this.game.audio;
    if (a && a.play) { try { a.play(name); } catch { /* audio still locked */ } }
  }

  update(dt, state) {
    if (!this.visible) return;

    // A live overlay must NOT steal the driving buttons. ✕ is the bunny hop and
    // ◯ is boost, so feeding them into confirm/back would make the map useless
    // the moment you touched a control. Only the pause tap (Escape / Options)
    // closes it from here; the touchpad and M go through toggleMap().
    if (MenuSystem.LIVE_SCREENS[this.screen]) {
      if (this.input && this.input.stateFor) {
        const s = this.input.stateFor(0);
        const grace = performance.now() - (this._openedAt || 0) < 200;
        if (s && s.pause && !grace) this.hide();
      }
      this._drawMap();
      return;
    }

    // Gamepad navigation off the InputState.ui edges.
    if (this.input && this.input.stateFor) {
      const s = this.input.stateFor(0);
      const ui = s && s.ui;
      // The keypress that OPENED the menu is still flagged on the very frame
      // we first update — without a grace window it would immediately close us
      // again (Escape maps to both `pause` and `back`).
      const grace = performance.now() - (this._openedAt || 0) < 200;
      let steppedBack = false;
      if (ui) {
        const prev = this._uiPrev;
        if (ui.down && !prev.down) this._move(1);
        if (ui.up && !prev.up) this._move(-1);
        if (ui.left && !prev.left) this._adjust(-1);
        if (ui.right && !prev.right) this._adjust(1);
        if (ui.confirm && !prev.confirm) this._activate();
        if (ui.back && !prev.back && !grace) {
          steppedBack = true;
          if (this.screen === 'pause' || this.screen === 'map') this.hide();
          else this.show('pause');
        }
        prev.up = ui.up; prev.down = ui.down; prev.left = ui.left;
        prev.right = ui.right; prev.confirm = ui.confirm; prev.back = ui.back;
      }
      // Options arrives only as a pause tap (no back edge). Esc sets both —
      // `back` already handled it above, so skip the tap in that case.
      if (s && s.pause && !steppedBack && !grace) {
        if (this.screen === 'pause' || this.screen === 'map') this.hide();
        else this.show('pause');
      }
    }

    // Live redraws.
    if (this.screen === 'map') this._drawMap();
    if (this.screen === 'controls') {
      this._padPoll = (this._padPoll || 0) + dt;
      if (this._padPoll > 0.5) { this._padPoll = 0; this._renderPadStatus(); }
    }
  }

  dispose() {
    window.removeEventListener('keydown', this._keyHandler);
    if (this.root.parentNode) this.root.parentNode.removeChild(this.root);
  }
}

export default MenuSystem;
