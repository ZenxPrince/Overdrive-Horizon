/**
 * INPUT — keyboard + gamepad, with the PS5 DualSense as a first-class citizen.
 *
 * Design notes that matter for FEEL (this file is 40% of how the car feels):
 *
 *  - Digital keys are never fed straight into the vehicle. A binary 0/1 throttle
 *    makes an arcade racer feel like a spreadsheet: the tyre model gets a step
 *    input, the suspension rings, and every corner is either understeer or a
 *    spin. So keys are integrated with SEPARATE attack and release rates —
 *    steering rises at ~6/s but centres at ~10/s, which is how a real driver
 *    behaves (you feed lock in and let the wheel unwind faster than you added
 *    it). Reversing lock uses attack+release so a left→right flick is snappy.
 *
 *  - The left stick gets a RADIAL deadzone, not a per-axis one. A per-axis
 *    deadzone is the classic amateur tell: it produces a plus-shaped dead
 *    region, so slow diagonal inputs snap to the cardinal axes and the car
 *    "clicks" into straight-ahead. We deadzone the magnitude and RESCALE, so
 *    the very first value outside the deadzone is ~0 rather than 0.14 — no
 *    dead jump at the boundary.
 *
 *  - Response curve `sign(x)*|x|^1.6`: expands the region near centre (where
 *    you make 2° trim corrections at 300 km/h) and compresses near full lock.
 *    Outer saturation at 0.96 because a worn stick and a square gate rarely
 *    reach 1.0 — without it, full lock is unreachable on old hardware.
 *
 *  - Triggers get a tiny 0.06 deadzone (DualSense triggers rest a hair above
 *    zero), a slight gamma, and a "snap" so that a fully-pulled trigger always
 *    reports exactly 1.0. Nothing feels worse than 0.98 throttle.
 *
 * Everything here is allocation-free per frame except `navigator.getGamepads()`,
 * which allocates its array by specification — nothing we can do about that.
 */

import { Settings as GlobalSettings } from '../core/settings.js';
import { clamp01, damp } from '../core/rng.js';

// ---------------------------------------------------------------------------
// Tunables — exported so the controls screen can draw the actual curve in use.
// ---------------------------------------------------------------------------

/** Radial deadzone on the thumbsticks (fraction of full deflection). */
export const STICK_DEADZONE = 0.14;
/** Magnitude treated as "full" — compensates worn sticks / square gates. */
export const STICK_SATURATION = 0.96;
/** >1 expands fine control near centre. */
export const STICK_EXPONENT = 1.6;

export const TRIGGER_DEADZONE = 0.06;
/** Normalised pull at/above which we snap to exactly 1.0. */
export const TRIGGER_SATURATION = 0.985;
export const TRIGGER_EXPONENT = 1.15;

/** Keyboard → analogue integration rates, in units per second. */
export const SMOOTH = {
  steerAttack: 6.0,
  steerRelease: 10.0,
  throttleAttack: 8.0,
  throttleRelease: 13.0,
  brakeAttack: 9.5,
  brakeRelease: 15.0,
  handbrakeAttack: 18.0,
  handbrakeRelease: 24.0,
  boostAttack: 14.0,
  boostRelease: 18.0,
  /** Below this distance we jump to the target so 1.0 and 0.0 are exact. */
  snap: 0.004,
};

/** UI key-repeat: first repeat after `uiRepeatDelay`, then every `uiRepeatRate`. */
export const UI_REPEAT_DELAY = 0.36;
export const UI_REPEAT_RATE = 0.11;

const MAX_PLAYERS = 4;
const RUMBLE_COALESCE_MS = 45;

// ---------------------------------------------------------------------------
// Pure maths — no state, unit-testable, used by tests/input.html for the graphs.
// ---------------------------------------------------------------------------

/**
 * Deadzone + rescale + response curve applied to a stick MAGNITUDE (0..~1.41).
 * Returns 0..1, continuous at the deadzone edge, monotonic, exactly 1 at/above
 * saturation.
 */
export function stickMagnitude(m) {
  if (!(m > STICK_DEADZONE)) return 0;               // also catches NaN
  const n = (m - STICK_DEADZONE) / (STICK_SATURATION - STICK_DEADZONE);
  return n >= 1 ? 1 : Math.pow(n, STICK_EXPONENT);
}

/** One-dimensional version, sign preserving. Used for steer-from-stick-X. */
export function stickAxis(v) {
  const m = stickMagnitude(Math.abs(v));
  return v < 0 ? -m : m;
}

const _stickOut = { x: 0, y: 0, magnitude: 0 };
/**
 * Two-dimensional radial deadzone. Direction is preserved exactly; only the
 * magnitude is remapped. `out` is mutated and returned (no allocation).
 */
export function stickVector(x, y, out = _stickOut) {
  const m = Math.sqrt(x * x + y * y);
  const s = stickMagnitude(m);
  if (s <= 0) {
    out.x = 0; out.y = 0; out.magnitude = 0;
    return out;
  }
  const inv = 1 / m;                                  // m > deadzone > 0 here
  out.x = x * inv * s;
  out.y = y * inv * s;
  out.magnitude = s;
  return out;
}

/** Analogue trigger conditioning: deadzone, gamma, and a full-pull snap to 1. */
export function triggerAxis(v) {
  const a = v < 0 ? 0 : v > 1 ? 1 : v || 0;
  if (a <= TRIGGER_DEADZONE) return 0;
  const n = (a - TRIGGER_DEADZONE) / (1 - TRIGGER_DEADZONE);
  if (n >= TRIGGER_SATURATION) return 1;
  return Math.pow(n, TRIGGER_EXPONENT);
}

/**
 * Frame-rate-independent approach with asymmetric attack/release, plus a snap
 * so digital keys can actually reach exactly 1.0 and exactly 0.0 (an
 * exponential alone never arrives, and `throttle === 1` is a real gameplay
 * predicate — boost gating, launch control, shift kick).
 */
export function approach(current, target, attack, release, dt) {
  let rate;
  if (target === 0) rate = release;
  else if (current !== 0 && (target < 0) !== (current < 0)) rate = attack + release;
  else rate = Math.abs(target) > Math.abs(current) ? attack : release;
  const v = damp(current, target, rate, dt);
  return Math.abs(target - v) < SMOOTH.snap ? target : v;
}

// ---------------------------------------------------------------------------
// Layout detection & button naming
// ---------------------------------------------------------------------------

/**
 * Sony vendor id is 054c; 0ce6 is the DualSense (CFI-ZCT1) and 0df2 the
 * DualSense Edge. Browsers vary wildly in how they name pads — Chrome gives
 * "DualSense Wireless Controller (STANDARD GAMEPAD Vendor: 054c Product: 0ce6)"
 * while Safari gives "DualSense Wireless Controller Extended Gamepad" — so we
 * match on both ids and names.
 */
export function detectLayout(id) {
  const s = String(id || '').toLowerCase();
  // Xbox is tested FIRST: Microsoft ships pads literally named "Xbox Wireless
  // Controller", and "wireless controller" is also how Chrome names a bare
  // DualShock 4 — checking PlayStation first mislabels every Xbox pad.
  if (/045e|0b12|0b13|xbox|x-box|xinput/.test(s)) return 'xbox';
  if (/054c|0ce6|0df2|09cc|05c4|dualsense|dualshock|wireless controller|playstation/.test(s)) {
    return 'dualsense';
  }
  return 'standard';
}

/**
 * Per-action glyph names, so the HUD and controls screen can print the right
 * symbol without knowing anything about button indices.
 */
export const GLYPHS = {
  dualsense: {
    name: 'DualSense',
    throttle: 'R2', brake: 'L2', throttleAlt: 'R2', handbrake: '◻', boost: '◯', jump: '✕',
    lookBack: 'L3', reset: 'L1', horn: '—', pause: 'Options', camToggle: '△',
    map: 'Touchpad',
    steer: 'L-Stick', camera: 'R-Stick', dpad: 'D-Pad', confirm: '✕', back: '◯', photo: 'R3',
  },
  xbox: {
    name: 'Xbox',
    throttle: 'RT', brake: 'LT', throttleAlt: 'RT', handbrake: 'X', boost: 'B', jump: 'A',
    lookBack: 'LS', reset: 'LB', horn: '—', pause: 'Menu', camToggle: 'Y',
    map: 'View',
    steer: 'L-Stick', camera: 'R-Stick', dpad: 'D-Pad', confirm: 'A', back: 'B', photo: 'RS',
  },
  standard: {
    name: 'Gamepad',
    throttle: 'R2', brake: 'L2', throttleAlt: 'R2', handbrake: 'Btn 3', boost: 'Btn 2', jump: 'Btn 1',
    lookBack: 'L3', reset: 'L1', horn: '—', pause: 'Start', camToggle: 'Btn 4',
    map: 'Select',
    steer: 'L-Stick', camera: 'R-Stick', dpad: 'D-Pad', confirm: 'Btn 1', back: 'Btn 2',
    photo: 'R-Stick',
  },
  keyboard: {
    name: 'Keyboard',
    throttle: 'W', brake: 'S', throttleAlt: '↑', handbrake: 'Ctrl', boost: 'Shift', jump: 'Space',
    lookBack: 'Tab', reset: 'R', horn: 'H', pause: 'Esc', camToggle: 'C', map: 'M',
    steer: 'A / D', camera: 'Mouse', dpad: 'Arrows', confirm: 'Enter', back: 'Esc',
    photo: 'F',
  },
};

/** Glyph for one action under one layout, with a safe fallback. */
export function glyphFor(action, layout = 'dualsense') {
  const set = GLYPHS[layout] || GLYPHS.standard;
  return set[action] || GLYPHS.standard[action] || '?';
}

/**
 * Semantic name → button index, W3C "standard gamepad" mapping. Both DualSense
 * and Xbox pads report this mapping in Chromium and modern Safari.
 */
export const PAD_MAP_STANDARD = {
  cross: 0, circle: 1, square: 2, triangle: 3,
  l1: 4, r1: 5, l2: 6, r2: 7,
  share: 8, options: 9, l3: 10, r3: 11,
  up: 12, down: 13, left: 14, right: 15,
  home: 16, touchpad: 17,
};

/**
 * Firefox (and older Safari) expose PlayStation pads with `mapping === ''` and
 * the raw HID order, in which the face buttons come out ◻ ✕ ◯ △ — so a naive
 * reader thinks you pressed square when you pressed cross. The d-pad arrives as
 * buttons 14-17 rather than 12-15.
 */
export const PAD_MAP_PS_RAW = {
  square: 0, cross: 1, circle: 2, triangle: 3,
  l1: 4, r1: 5, l2: 6, r2: 7,
  share: 8, options: 9, l3: 10, r3: 11,
  home: 12, touchpad: 13,
  up: 14, down: 15, left: 16, right: 17,
};

// ---------------------------------------------------------------------------
// Keyboard bindings
// ---------------------------------------------------------------------------

/**
 * Actions that only exist while you are driving, and actions that only exist
 * while a menu is up. They are separate GROUPS because the two contexts are
 * mutually exclusive: ArrowUp can be both "accelerate" and "menu up" without
 * ambiguity, and a rebind inside one group must not silently unbind the other.
 * (Rebinding throttle to W and thereby losing menu navigation is the kind of
 * bug that only shows up after a player has already ruined their controls.)
 */
export const DRIVE_ACTIONS = [
  'throttle', 'brake', 'steerLeft', 'steerRight', 'boost', 'handbrake', 'jump',
  'lookBack', 'reset', 'camToggle', 'horn', 'pause', 'photo',
];
export const UI_ACTIONS = ['uiUp', 'uiDown', 'uiLeft', 'uiRight', 'confirm', 'back'];

/** Every rebindable action. The controls screen iterates this list in order. */
export const ACTIONS = DRIVE_ACTIONS.concat(UI_ACTIONS);

/** Which exclusivity group an action belongs to. */
export function bindingGroup(action) {
  return UI_ACTIONS.indexOf(action) >= 0 ? 'ui' : 'drive';
}

/** Human labels for the controls screen. */
export const ACTION_LABELS = {
  throttle: 'Accelerate', brake: 'Brake / Reverse', steerLeft: 'Steer left',
  steerRight: 'Steer right', boost: 'Boost', handbrake: 'Handbrake',
  lookBack: 'Look back', reset: 'Reset car', camToggle: 'Change camera',
  horn: 'Horn', pause: 'Pause', photo: 'Photo mode', jump: 'Bunny hop',
  uiUp: 'Menu up', uiDown: 'Menu down', uiLeft: 'Menu left',
  uiRight: 'Menu right', confirm: 'Confirm', back: 'Back',
};

export const DEFAULT_BINDINGS = {
  throttle: ['KeyW', 'ArrowUp'],
  brake: ['KeyS', 'ArrowDown'],
  steerLeft: ['KeyA', 'ArrowLeft'],
  steerRight: ['KeyD', 'ArrowRight'],
  boost: ['ShiftLeft', 'ShiftRight'],
  handbrake: ['ControlLeft', 'KeyZ'],
  jump: ['Space'],
  lookBack: ['Tab'],
  reset: ['KeyR'],
  camToggle: ['KeyC'],
  horn: ['KeyH'],
  pause: ['Escape'],
  photo: ['KeyF'],
  uiUp: ['ArrowUp', 'KeyW'],
  uiDown: ['ArrowDown', 'KeyS'],
  uiLeft: ['ArrowLeft', 'KeyA'],
  uiRight: ['ArrowRight', 'KeyD'],
  confirm: ['Enter', 'NumpadEnter'],
  back: ['Backspace', 'Escape'],
};

/** Codes we swallow so the page never scrolls / tabs away mid-corner. */
const SWALLOW = new Set([
  'Space', 'Tab', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Enter', 'NumpadEnter', 'Backspace', 'Slash', 'Quote',
]);

/** Pretty-print a KeyboardEvent.code for the controls screen. */
export function keyLabel(code) {
  if (!code) return '—';
  if (code.startsWith('Key')) return code.slice(3);
  if (code.startsWith('Digit')) return code.slice(5);
  if (code.startsWith('Numpad')) return 'Num ' + code.slice(6);
  const named = {
    ArrowUp: '↑', ArrowDown: '↓', ArrowLeft: '←', ArrowRight: '→',
    Space: 'Space', ShiftLeft: 'L-Shift', ShiftRight: 'R-Shift',
    ControlLeft: 'L-Ctrl', ControlRight: 'R-Ctrl', AltLeft: 'L-Alt',
    AltRight: 'R-Alt', Escape: 'Esc', Enter: 'Enter', Tab: 'Tab',
    Backspace: 'Backspace', Comma: ',', Period: '.', Semicolon: ';',
  };
  return named[code] || code;
}

// ---------------------------------------------------------------------------
// InputState factory
// ---------------------------------------------------------------------------

function makeState(index) {
  return {
    playerIndex: index,
    throttle: 0, brake: 0, steer: 0, handbrake: 0, boost: 0,
    lookBack: false,
    reset: false,
    horn: false,
    camToggle: false,
    pause: false,
    // Additive (not in the shared contract, but every consumer guards reads):
    photo: false,
    jump: false,
    mapToggle: false,
    camX: 0, camY: 0,
    anyPress: false,
    layout: 'keyboard',
    ui: { up: false, down: false, left: false, right: false, confirm: false, back: false },
    device: 'keyboard',
    gamepadIndex: null,
  };
}

function zeroState(s) {
  s.throttle = 0; s.brake = 0; s.steer = 0; s.handbrake = 0; s.boost = 0;
  s.lookBack = false; s.reset = false; s.horn = false;
  s.camToggle = false; s.pause = false; s.photo = false; s.jump = false;
  s.mapToggle = false;
  s.camX = 0; s.camY = 0; s.anyPress = false;
  const u = s.ui;
  u.up = false; u.down = false; u.left = false; u.right = false;
  u.confirm = false; u.back = false;
}

/** Per-player smoothing + edge-detection memory. */
function makeMemory() {
  return {
    steer: 0, throttle: 0, brake: 0, handbrake: 0, boost: 0,
    prevReset: false, prevPause: false, prevCam: false, prevPhoto: false,
    prevConfirm: false, prevBack: false,
    prevUp: false, prevDown: false, prevLeft: false, prevRight: false,
    repUp: 0, repDown: 0, repLeft: 0, repRight: 0,
    /**
     * Which device this seat is currently being driven by. Latched per player,
     * not global: in splitscreen, seat 1 has a pad and no keyboard, and telling
     * its HUD to draw W/A/S/D because seat 0 last touched a key is wrong.
     */
    device: 'keyboard',
    /**
     * Set by clear(). On the next update we seed the edge-detector from the
     * CURRENT button state instead of from `false`, and emit no taps. Without
     * it, alt-tabbing back to the game while ✕ is held fires a confirm — which
     * in a menu means the player just picked whatever was under the cursor.
     */
    suppressEdges: false,
  };
}

/** Per-gamepad-slot state: which pad, how it is mapped, rumble bookkeeping. */
function makeSlot() {
  return {
    index: -1,
    id: '',
    mapping: '',
    layout: 'standard',
    map: PAD_MAP_STANDARD,
    /** Axis indices for L2/R2 on non-standard pads, or -1 when unused. */
    triggerAxes: [-1, -1],
    /** Axis indices for the right stick (differs on non-standard pads). */
    rightAxes: [2, 3],
    calibrated: false,
    rumble: { strong: 0, weak: 0, start: -1e9, end: -1e9 },
  };
}

// Module-scope scratch: update() must not allocate.
const _left = { x: 0, y: 0, magnitude: 0 };
const _right = { x: 0, y: 0, magnitude: 0 };

// ---------------------------------------------------------------------------

export class InputManager {
  /**
   * @param {object}  opts
   * @param {HTMLElement} [opts.element]  element that owns pointer focus
   * @param {object}  [opts.settings]     Settings-shaped {get,set}
   * @param {Function} [opts.gamepadSource] returns the pad list; injectable so
   *        replays, network ghosts and the diagnostic page can feed synthetic
   *        pads without patching `navigator`.
   */
  constructor(opts = {}) {
    this.element = opts.element || (typeof document !== 'undefined' ? document.body : null);
    this.settings = opts.settings || GlobalSettings;
    this._padSource = opts.gamepadSource || defaultGamepadSource;

    this._states = [];
    this._memory = [];
    this._slots = [];
    for (let i = 0; i < MAX_PLAYERS; i++) {
      this._states.push(makeState(i));
      this._memory.push(makeMemory());
      this._slots.push(makeSlot());
    }

    this._bindings = this._loadBindings();
    this._codeMap = new Map();
    this._held = new Set();
    this._actionHeld = Object.create(null);
    this._rebuildCodeMap();

    this._padCount = 0;
    this._rescan = 0;
    this._pads = null;

    // Kept as bound fields so dispose() can actually detach them.
    this._onKeyDown = (e) => this._handleKey(e, true);
    this._onKeyUp = (e) => this._handleKey(e, false);
    this._onBlur = () => this.clear();
    this._onVisibility = () => { if (document.hidden) this.clear(); };
    this._onPointerLock = () => { if (!document.pointerLockElement) this.clear(); };
    // Plugging a pad in mid-session should flip player 0's on-screen glyphs
    // straight away — they have just told us what they intend to use. Only when
    // the connect actually FILLED seat 0, though: a second pad arriving for
    // splitscreen must not yank seat 0 off the keyboard.
    this._onPadConnected = () => {
      const wasEmpty = this._slots[0].index < 0;
      this._scanPads();
      if (wasEmpty && this._slots[0].index >= 0) this._memory[0].device = 'gamepad';
    };
    this._onPadDisconnected = () => this._scanPads();

    if (typeof window !== 'undefined') {
      // Keys are taken on window: a <canvas> only receives them when focused,
      // and losing a keyup because focus moved is how throttle sticks on.
      window.addEventListener('keydown', this._onKeyDown, { passive: false });
      window.addEventListener('keyup', this._onKeyUp, { passive: false });
      window.addEventListener('blur', this._onBlur);
      window.addEventListener('gamepadconnected', this._onPadConnected);
      window.addEventListener('gamepaddisconnected', this._onPadDisconnected);
      document.addEventListener('visibilitychange', this._onVisibility);
      document.addEventListener('pointerlockchange', this._onPointerLock);
    }

    this._scanPads();
  }

  // -- lifecycle ------------------------------------------------------------

  /**
   * Poll hardware and produce this frame's InputState for every player.
   * Order matters: gamepad first (it is the authority on analogue values),
   * then keyboard is folded in by magnitude so a player can mix the two.
   */
  update(dt) {
    const step = dt > 0 && dt < 0.5 ? dt : 1 / 60;   // guard tab-switch spikes

    // Chrome sometimes never fires `gamepadconnected` until a button is
    // pressed, so a periodic rescan is not optional.
    this._rescan += step;
    if (this._rescan >= 1.0) {
      this._rescan = 0;
      this._scanPads();
    }

    this._pads = this._padSource();

    for (let i = 0; i < MAX_PLAYERS; i++) {
      this._updatePlayer(i, step);
    }
  }

  stateFor(playerIndex = 0) {
    const i = playerIndex < 0 ? 0 : playerIndex >= MAX_PLAYERS ? MAX_PLAYERS - 1 : playerIndex | 0;
    return this._states[i];
  }

  /** What player 0 is actually driving with right now. */
  get primaryDevice() {
    return this._memory[0].device;
  }

  /** Per-seat device, for splitscreen HUDs. */
  deviceFor(playerIndex = 0) {
    const m = this._memory[playerIndex | 0];
    return m ? m.device : 'keyboard';
  }

  get gamepadCount() {
    return this._padCount;
  }

  /** Layout of the pad driving player 0, or 'keyboard' when none is active. */
  get layout() {
    return this.layoutFor(0);
  }

  /**
   * Glyph layout for one seat: 'keyboard' until that seat actually touches its
   * pad, so a player on the keys never sees ✕/◻ prompts they cannot press.
   */
  layoutFor(playerIndex = 0) {
    const i = playerIndex | 0;
    const slot = this._slots[i];
    if (!slot || slot.index < 0) return 'keyboard';
    return this.deviceFor(i) === 'gamepad' ? slot.layout : 'keyboard';
  }

  /** Glyph set matching `layout` — the HUD reads this every frame. */
  get glyphs() {
    return GLYPHS[this.layout] || GLYPHS.standard;
  }

  /** Glyph set for one seat. */
  glyphsFor(playerIndex = 0) {
    return GLYPHS[this.layoutFor(playerIndex)] || GLYPHS.standard;
  }

  /** Raw pad description for the controls screen / diagnostics. */
  padInfo(playerIndex = 0) {
    const slot = this._slots[playerIndex] || this._slots[0];
    return slot;
  }

  dispose() {
    if (typeof window !== 'undefined') {
      window.removeEventListener('keydown', this._onKeyDown);
      window.removeEventListener('keyup', this._onKeyUp);
      window.removeEventListener('blur', this._onBlur);
      window.removeEventListener('gamepadconnected', this._onPadConnected);
      window.removeEventListener('gamepaddisconnected', this._onPadDisconnected);
      document.removeEventListener('visibilitychange', this._onVisibility);
      document.removeEventListener('pointerlockchange', this._onPointerLock);
    }
    this.clear();
    this._pads = null;
  }

  /**
   * Drop every held key and zero every output. Called on blur, tab hide and
   * pointer-lock loss: a key whose keyup landed in another window would
   * otherwise stay held forever, which reads to the player as "the game broke".
   */
  clear() {
    this._held.clear();
    for (const k in this._actionHeld) this._actionHeld[k] = false;
    for (let i = 0; i < MAX_PLAYERS; i++) {
      zeroState(this._states[i]);
      const m = this._memory[i];
      m.steer = 0; m.throttle = 0; m.brake = 0; m.handbrake = 0; m.boost = 0;
      m.prevReset = false; m.prevPause = false; m.prevCam = false;
      m.prevPhoto = false; m.prevConfirm = false; m.prevBack = false;
      m.prevUp = false; m.prevDown = false; m.prevLeft = false; m.prevRight = false;
      m.repUp = 0; m.repDown = 0; m.repLeft = 0; m.repRight = 0;
      // A pad button may still be physically held; re-arm rather than re-fire.
      m.suppressEdges = true;
      // A motor left running through a tab-switch buzzes on the player's desk
      // until they come back. Silence anything in flight.
      this.stopRumble(i);
    }
  }

  // -- rumble ---------------------------------------------------------------

  /**
   * Dual-rumble. `strong` is the low-frequency (left) motor, `weak` the
   * high-frequency (right) one. Silently no-ops where unsupported — Safari and
   * Firefox have no `vibrationActuator`, and a rejected playEffect promise must
   * never surface as an unhandled rejection.
   */
  rumble(playerIndex, strong = 0.6, weak = 0.4, ms = 140) {
    const gain = clamp01(this.settings.get('rumble', 1));
    if (gain <= 0.001 || ms <= 0) return;
    const slot = this._slots[playerIndex | 0];
    if (!slot || slot.index < 0) return;
    const pads = this._pads || this._padSource();
    const pad = pads && pads[slot.index];
    const act = pad && (pad.vibrationActuator || (pad.hapticActuators && pad.hapticActuators[0]));
    if (!act || typeof act.playEffect !== 'function') return;

    const s = clamp01(strong) * gain;
    const w = clamp01(weak) * gain;
    const now = nowMs();
    const r = slot.rumble;

    // Coalesce: gameplay can fire several small events in one frame (three
    // props smashed, wheels crossing a rumble strip). Restarting the actuator
    // dozens of times a second makes it buzz weakly instead of thumping, so a
    // new effect only interrupts a playing one if it is meaningfully stronger.
    if (now - r.start < RUMBLE_COALESCE_MS && now < r.end &&
        s <= r.strong * 1.15 && w <= r.weak * 1.15) {
      return;
    }

    r.strong = s; r.weak = w; r.start = now; r.end = now + ms;
    try {
      const p = act.playEffect('dual-rumble', {
        startDelay: 0,
        duration: ms,
        strongMagnitude: s,
        weakMagnitude: w,
      });
      if (p && typeof p.catch === 'function') p.catch(noop);
    } catch {
      /* actuator disappeared mid-call (pad unplugged) — nothing to do */
    }
  }

  /** Stop any playing effect on a pad (used when pausing). */
  stopRumble(playerIndex) {
    const slot = this._slots[playerIndex | 0];
    if (!slot || slot.index < 0) return;
    const now = nowMs();
    if (now >= slot.rumble.end) return;      // nothing is playing — don't poke it
    const pads = this._pads || this._padSource();
    const pad = pads && pads[slot.index];
    const act = pad && pad.vibrationActuator;
    if (!act) return;
    slot.rumble.end = now;
    try {
      if (typeof act.reset === 'function') {
        const p = act.reset();
        if (p && p.catch) p.catch(noop);
      } else if (typeof act.playEffect === 'function') {
        const p = act.playEffect('dual-rumble',
          { duration: 1, strongMagnitude: 0, weakMagnitude: 0 });
        if (p && p.catch) p.catch(noop);
      }
    } catch { /* ignore */ }
  }

  // -- bindings -------------------------------------------------------------

  /**
   * Rebind `action` to `code`, stealing the code from whichever action held it.
   * Held keys are dropped because the code we are rebinding may be down right
   * now and its keyup would be attributed to the wrong action.
   */
  bind(action, code) {
    if (!code || !Object.prototype.hasOwnProperty.call(this._bindings, action)) return;
    // Only steal the code from actions in the SAME context. Driving and menus
    // never run at once, so ArrowUp may legitimately be both "accelerate" and
    // "menu up"; stealing across the boundary quietly breaks menu navigation.
    const group = bindingGroup(action);
    for (const a of Object.keys(this._bindings)) {
      if (a === action || bindingGroup(a) !== group) continue;
      const list = this._bindings[a];
      const at = list.indexOf(code);
      // An action CAN end up with no key. That is the honest outcome — the
      // controls screen renders it as "—" and the player rebinds it. Leaving a
      // duplicate instead would silently make one key do two things at once.
      if (at >= 0) list.splice(at, 1);
    }
    this._bindings[action] = [code];
    this._rebuildCodeMap();
    this.clear();
    this._saveBindings();
  }

  /** Restore the shipped defaults. */
  resetBindings() {
    this._bindings = cloneBindings(DEFAULT_BINDINGS);
    this._rebuildCodeMap();
    this.clear();
    this._saveBindings();
  }

  /** A copy of the current map — the controls screen must not mutate ours. */
  bindings() {
    return cloneBindings(this._bindings);
  }

  // -- internals ------------------------------------------------------------

  _loadBindings() {
    let raw = null;
    try {
      raw = this.settings.get('keyBindings', null);
    } catch { raw = null; }
    // Settings only round-trips keys present in its DEFAULTS table, so a
    // localStorage mirror is what actually survives a reload. Settings remains
    // the read path of record so the controls screen sees one source of truth.
    if (!raw && typeof localStorage !== 'undefined') {
      try {
        const s = localStorage.getItem('sunsetrunners.bindings');
        if (s) raw = JSON.parse(s);
      } catch { /* private mode */ }
    }
    const out = cloneBindings(DEFAULT_BINDINGS);
    if (raw && typeof raw === 'object') {
      for (const a of Object.keys(out)) {
        const v = raw[a];
        if (Array.isArray(v) && v.length && v.every((c) => typeof c === 'string')) {
          out[a] = v.slice();
        }
      }
    }
    return out;
  }

  _saveBindings() {
    try { this.settings.set('keyBindings', cloneBindings(this._bindings)); } catch { /* ignore */ }
    if (typeof localStorage !== 'undefined') {
      try {
        localStorage.setItem('sunsetrunners.bindings', JSON.stringify(this._bindings));
      } catch { /* quota / private mode */ }
    }
  }

  _rebuildCodeMap() {
    this._codeMap.clear();
    for (const action of Object.keys(this._bindings)) {
      this._actionHeld[action] = false;
      for (const code of this._bindings[action]) {
        let list = this._codeMap.get(code);
        if (!list) this._codeMap.set(code, (list = []));
        if (!list.includes(action)) list.push(action);
      }
    }
  }

  _handleKey(e, down) {
    // Never steal keys from a text field (rename lobby, seed entry, chat) —
    // but only on the way DOWN. A keyup must always be honoured: hold W, click
    // into the chat box, release W, and if we ignored that keyup the throttle
    // would be pinned open for the rest of the session.
    const t = e.target;
    if (down && t && (t.isContentEditable ||
        t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) {
      return;
    }
    if (e.repeat) { if (SWALLOW.has(e.code)) e.preventDefault(); return; }

    const actions = this._codeMap.get(e.code);
    if (!actions && !SWALLOW.has(e.code)) return;

    if (down) this._held.add(e.code); else this._held.delete(e.code);

    if (actions) {
      for (let i = 0; i < actions.length; i++) {
        const a = actions[i];
        // An action can be bound to several keys; it stays held while any is.
        this._actionHeld[a] = down ? true : this._anyCodeHeld(a);
      }
      // Only seat 0 has a keyboard, so only seat 0's glyphs follow it.
      if (down) this._memory[0].device = 'keyboard';
      // Ctrl/Cmd combos belong to the browser (reload, devtools, copy).
      if (SWALLOW.has(e.code) && !e.ctrlKey && !e.metaKey && !e.altKey) e.preventDefault();
    } else if (SWALLOW.has(e.code) && !e.ctrlKey && !e.metaKey && !e.altKey) {
      e.preventDefault();
    }
  }

  _anyCodeHeld(action) {
    const codes = this._bindings[action];
    if (!codes) return false;
    for (let i = 0; i < codes.length; i++) if (this._held.has(codes[i])) return true;
    return false;
  }

  /** Assign connected pads to player slots, keeping existing seats stable. */
  _scanPads() {
    const pads = this._padSource();
    let count = 0;
    if (pads) for (let i = 0; i < pads.length; i++) if (pads[i]) count++;
    this._padCount = count;

    // Drop slots whose pad went away.
    for (let s = 0; s < MAX_PLAYERS; s++) {
      const slot = this._slots[s];
      if (slot.index >= 0) {
        const pad = pads && pads[slot.index];
        if (!pad || pad.id !== slot.id) {
          slot.index = -1; slot.id = ''; slot.calibrated = false;
          slot.rumble.end = -1e9;
        }
      }
    }
    if (!pads) return;

    // Seat unclaimed pads in gamepad-index order → player 0, player 1, …
    for (let i = 0; i < pads.length; i++) {
      const pad = pads[i];
      if (!pad) continue;
      let seated = false;
      for (let s = 0; s < MAX_PLAYERS; s++) if (this._slots[s].index === i) { seated = true; break; }
      if (seated) continue;
      for (let s = 0; s < MAX_PLAYERS; s++) {
        const slot = this._slots[s];
        if (slot.index >= 0) continue;
        slot.index = i;
        slot.id = pad.id || '';
        slot.mapping = pad.mapping || '';
        slot.layout = detectLayout(pad.id);
        slot.calibrated = false;
        this._calibrate(pad, slot);
        break;
      }
    }
  }

  /**
   * Work out where the analogue triggers and the right stick actually live.
   *
   * With `mapping === 'standard'` the W3C layout is guaranteed. Without it
   * (Firefox, older Safari) we must guess, and guessing wrong is dangerous: if
   * we read a resting thumbstick as a trigger the car drives off at half
   * throttle on its own. The one reliable tell is the REST value — an idle
   * analogue trigger reported as an axis sits at -1, an idle stick sits near 0.
   * We therefore only adopt an axis as a trigger if it is resting at -1 on the
   * frame the pad first appears (pads are always seen released; the browser
   * doesn't surface a pad until it reports, and a held trigger at connect time
   * simply means we fall back to the button values, which is safe).
   */
  _calibrate(pad, slot) {
    slot.triggerAxes[0] = -1;
    slot.triggerAxes[1] = -1;
    slot.rightAxes[0] = 2;
    slot.rightAxes[1] = 3;
    slot.map = (slot.layout === 'dualsense' && pad.mapping !== 'standard')
      ? PAD_MAP_PS_RAW : PAD_MAP_STANDARD;
    slot.calibrated = true;
    if (pad.mapping === 'standard') return;

    const axes = pad.axes || [];
    const triggers = [];
    const sticks = [];
    for (let i = 2; i < axes.length; i++) {
      if (axes[i] < -0.7) triggers.push(i); else sticks.push(i);
    }
    if (triggers.length >= 2) {
      slot.triggerAxes[0] = triggers[0];   // lower index is L2 on every pad
      slot.triggerAxes[1] = triggers[1];   // we have ever seen
    }
    // Right stick = the first two non-trigger axes at or after index 2. On a
    // Firefox DualShock that is {2, 5}, not {2, 3}.
    if (sticks.length >= 2) {
      slot.rightAxes[0] = sticks[0];
      slot.rightAxes[1] = sticks[1];
    }
  }

  _updatePlayer(pi, dt) {
    const state = this._states[pi];
    const mem = this._memory[pi];
    const slot = this._slots[pi];
    const pads = this._pads;
    const pad = slot.index >= 0 && pads ? pads[slot.index] : null;

    // ---- gamepad ---------------------------------------------------------
    let gThrottle = 0, gBrake = 0, gSteer = 0, gHandbrake = 0, gBoost = 0;
    let gJump = false;
    let gReset = false, gPause = false, gCam = false, gHorn = false, gMap = false;
    let gLookBack = false, gPhoto = false, gConfirm = false, gBack = false;
    let gUp = false, gDown = false, gLeft = false, gRight = false;
    let gCamX = 0, gCamY = 0;
    let gActivity = 0;

    if (pad && pad.connected !== false) {
      if (!slot.calibrated) this._calibrate(pad, slot);
      const map = slot.map;
      const axes = pad.axes || [];
      const btns = pad.buttons || [];

      // Raw PS pads report their trigger axes as 0 until the trigger is first
      // touched, so calibration at seat time can fail to find them — and then
      // mis-files those axes as the right stick, which reads a half-pulled
      // phantom forever after. The moment any axis proves itself a trigger by
      // resting at -1, calibrate again against the now-honest values.
      if (pad.mapping !== 'standard' && slot.triggerAxes[0] < 0) {
        for (let ai = 2; ai < axes.length; ai++) {
          if (axes[ai] < -0.9) { this._calibrate(pad, slot); break; }
        }
      }

      // Triggers: prefer the standard button-with-value, fall back to a
      // calibrated axis. `max` is safe because a resting axis trigger reads -1
      // and therefore normalises to 0.
      const l2raw = Math.max(btnValue(btns, map.l2), axisTrigger(axes, slot.triggerAxes[0]));
      const r2raw = Math.max(btnValue(btns, map.r2), axisTrigger(axes, slot.triggerAxes[1]));
      const crossHeld = btnPressed(btns, map.cross);

      gThrottle = triggerAxis(r2raw);
      gBrake = triggerAxis(l2raw);

      stickVector(axes[0] || 0, axes[1] || 0, _left);
      gSteer = _left.x;

      const rx = axes[slot.rightAxes[0]] || 0;
      const ry = axes[slot.rightAxes[1]] || 0;
      stickVector(rx, ry, _right);
      gCamX = _right.x;
      gCamY = this.settings.get('invertY', false) ? -_right.y : _right.y;

      gHandbrake = btnPressed(btns, map.square) ? 1 : 0;
      // ◯ is boost, ✕ is the bunny hop and △ cycles the camera. R1 stays a
      // boost alias for anyone who already had it under their finger.
      const circleHeld = btnPressed(btns, map.circle);
      gBoost = (circleHeld || btnPressed(btns, map.r1))
        ? 1 : Math.max(0, btnValue(btns, map.r1));
      gJump = crossHeld;
      gCam = btnPressed(btns, map.triangle);
      // Reset moved to L1 when ◯ became boost; look-back took L1's old job on
      // the left stick click, where an accidental press costs nothing.
      gLookBack = btnPressed(btns, map.l3);
      gReset = btnPressed(btns, map.l1);
      gHorn = false;
      gPause = btnPressed(btns, map.options);
      // Touchpad click opens the map; pads without one fall back to Share/View,
      // which sits in the same place under the left thumb.
      const touch = map.touchpad;
      gMap = (touch !== undefined && touch < btns.length)
        ? btnPressed(btns, touch)
        : btnPressed(btns, map.share);
      gPhoto = btnPressed(btns, map.r3);
      gConfirm = crossHeld;
      gBack = circleHeld;

      gUp = btnPressed(btns, map.up) || _left.y < -0.6;
      gDown = btnPressed(btns, map.down) || _left.y > 0.6;
      gLeft = btnPressed(btns, map.left) || _left.x < -0.6;
      gRight = btnPressed(btns, map.right) || _left.x > 0.6;

      gActivity = Math.max(gThrottle, gBrake, Math.abs(gSteer), gHandbrake, gBoost,
        Math.abs(gCamX), Math.abs(gCamY),
        (gReset || gPause || gCam || gHorn || gLookBack || gPhoto || gMap ||
         gUp || gDown || gLeft || gRight) ? 1 : 0);
    }

    // ---- keyboard (player 0 only; splitscreen seat 2 is pad-only) --------
    const kb = pi === 0;
    const held = this._actionHeld;
    const kThrottleT = kb && held.throttle ? 1 : 0;
    const kBrakeT = kb && held.brake ? 1 : 0;
    const kHandbrakeT = kb && held.handbrake ? 1 : 0;
    const kBoostT = kb && held.boost ? 1 : 0;
    let kSteerT = 0;
    if (kb) {
      // Both directions held cancels — the alternative (last-pressed wins)
      // needs history and surprises players mid-corner.
      if (held.steerLeft && !held.steerRight) kSteerT = -1;
      else if (held.steerRight && !held.steerLeft) kSteerT = 1;
    }

    mem.throttle = approach(mem.throttle, kThrottleT,
      SMOOTH.throttleAttack, SMOOTH.throttleRelease, dt);
    mem.brake = approach(mem.brake, kBrakeT,
      SMOOTH.brakeAttack, SMOOTH.brakeRelease, dt);
    mem.handbrake = approach(mem.handbrake, kHandbrakeT,
      SMOOTH.handbrakeAttack, SMOOTH.handbrakeRelease, dt);
    mem.boost = approach(mem.boost, kBoostT,
      SMOOTH.boostAttack, SMOOTH.boostRelease, dt);
    mem.steer = approach(mem.steer, kSteerT,
      SMOOTH.steerAttack, SMOOTH.steerRelease, dt);

    // ---- combine ---------------------------------------------------------
    state.throttle = Math.max(gThrottle, mem.throttle);
    state.brake = Math.max(gBrake, mem.brake);
    state.handbrake = Math.max(gHandbrake, mem.handbrake);
    state.boost = Math.max(gBoost, mem.boost);
    state.steer = Math.abs(gSteer) >= Math.abs(mem.steer) ? gSteer : mem.steer;
    state.camX = gCamX;
    state.camY = gCamY;
    state.lookBack = gLookBack || (kb && !!held.lookBack);

    const pReset = gReset || (kb && !!held.reset);
    const pPause = gPause || (kb && !!held.pause);
    const pCam = gCam || (kb && !!held.camToggle);
    const pPhoto = gPhoto || (kb && !!held.photo);
    const pHorn = gHorn || (kb && !!held.horn);
    const pJump = gJump || (kb && !!held.jump);
    // Keyboard M is handled directly by the menu's own key listener, so the
    // pad is the only source here.
    const pMap = gMap;
    const pConfirm = gConfirm || (kb && !!held.confirm);
    const pBack = gBack || (kb && !!held.back);
    const pUp = gUp || (kb && !!held.uiUp);
    const pDown = gDown || (kb && !!held.uiDown);
    const pLeft = gLeft || (kb && !!held.uiLeft);
    const pRight = gRight || (kb && !!held.uiRight);
    const ui = state.ui;

    if (mem.suppressEdges) {
      // First frame after a focus loss or a rebind. Adopt whatever is held as
      // the "already seen" state and emit nothing, so a button that survived
      // the interruption does not read as a fresh press.
      mem.prevReset = pReset; mem.prevPause = pPause;
      mem.prevCam = pCam; mem.prevPhoto = pPhoto;
      mem.prevConfirm = pConfirm; mem.prevBack = pBack;
      mem.prevUp = pUp; mem.prevDown = pDown;
      mem.prevLeft = pLeft; mem.prevRight = pRight;
      mem.repUp = mem.repDown = mem.repLeft = mem.repRight = UI_REPEAT_DELAY;
      state.reset = false; state.pause = false;
      state.camToggle = false; state.photo = false; state.jump = false;
      state.mapToggle = false;
      mem.prevJump = pJump; mem.prevMap = pMap;
      ui.confirm = false; ui.back = false;
      ui.up = false; ui.down = false; ui.left = false; ui.right = false;
      mem.suppressEdges = false;
    } else {
      // Taps fire on the rising edge exactly once — reset/pause/camera must not
      // retrigger while the button is held.
      state.reset = pReset && !mem.prevReset;
      state.pause = pPause && !mem.prevPause;
      state.camToggle = pCam && !mem.prevCam;
      state.photo = pPhoto && !mem.prevPhoto;
      // Bunny hop is an edge: holding ✕ must not pogo the car.
      state.jump = pJump && !mem.prevJump;
      // Likewise the map: holding the touchpad must not strobe it open/closed.
      state.mapToggle = pMap && !mem.prevMap;
      mem.prevReset = pReset; mem.prevPause = pPause;
      mem.prevCam = pCam; mem.prevPhoto = pPhoto; mem.prevJump = pJump;
      mem.prevMap = pMap;

      ui.confirm = pConfirm && !mem.prevConfirm;
      ui.back = pBack && !mem.prevBack;
      mem.prevConfirm = pConfirm; mem.prevBack = pBack;

      // Menu directions repeat while held so long lists are navigable.
      ui.up = this._uiEdge(mem, 'Up', pUp, dt);
      ui.down = this._uiEdge(mem, 'Down', pDown, dt);
      ui.left = this._uiEdge(mem, 'Left', pLeft, dt);
      ui.right = this._uiEdge(mem, 'Right', pRight, dt);
    }

    // Horn is a hold, not a tap (you lean on it).
    state.horn = pHorn;

    state.anyPress = state.throttle > 0.02 || state.brake > 0.02 ||
      Math.abs(state.steer) > 0.02 || state.handbrake > 0.02 || state.boost > 0.02 ||
      pReset || pPause || pCam || pPhoto || pHorn || pJump || pMap || pConfirm || pBack ||
      pUp || pDown || pLeft || pRight || state.lookBack;

    // ---- which device is this seat on? -----------------------------------
    // Latched, and per seat. Whichever hardware last did something wins, so the
    // HUD glyphs follow the player's hands without flapping when they let go.
    const kbActive = kb && (kThrottleT || kBrakeT || kHandbrakeT || kBoostT ||
      kSteerT || held.lookBack || held.reset || held.pause || held.camToggle ||
      held.photo || held.horn || held.confirm || held.back ||
      held.uiUp || held.uiDown || held.uiLeft || held.uiRight);
    if (gActivity > 0.12) mem.device = 'gamepad';
    else if (kbActive) mem.device = 'keyboard';
    else if (!pad) mem.device = 'keyboard';
    else if (!kb) mem.device = 'gamepad';   // seat 2+ has no keyboard to fall back to
    state.device = mem.device;
    state.gamepadIndex = pad ? slot.index : null;
    state.layout = mem.device === 'gamepad' && pad ? slot.layout : 'keyboard';
  }

  /** Edge + key-repeat for one menu direction. */
  _uiEdge(mem, key, pressed, dt) {
    const prevKey = 'prev' + key;
    const repKey = 'rep' + key;
    if (!pressed) {
      mem[prevKey] = false;
      mem[repKey] = 0;
      return false;
    }
    if (!mem[prevKey]) {
      mem[prevKey] = true;
      mem[repKey] = UI_REPEAT_DELAY;
      return true;
    }
    mem[repKey] -= dt;
    if (mem[repKey] <= 0) {
      mem[repKey] += UI_REPEAT_RATE;
      return true;
    }
    return false;
  }
}

// ---------------------------------------------------------------------------
// small helpers
// ---------------------------------------------------------------------------

function noop() {}

function nowMs() {
  return (typeof performance !== 'undefined' && performance.now)
    ? performance.now() : Date.now();
}

function defaultGamepadSource() {
  if (typeof navigator === 'undefined' || !navigator.getGamepads) return null;
  try {
    return navigator.getGamepads();
  } catch {
    return null;
  }
}

function cloneBindings(src) {
  const out = {};
  for (const k of Object.keys(src)) out[k] = src[k].slice();
  return out;
}

function btnPressed(btns, i) {
  if (i === undefined || i < 0 || i >= btns.length) return false;
  const b = btns[i];
  if (!b) return false;
  // Some drivers report `pressed` but leave `value` at 0, others the reverse.
  return !!b.pressed || (typeof b.value === 'number' && b.value > 0.5);
}

function btnValue(btns, i) {
  if (i === undefined || i < 0 || i >= btns.length) return 0;
  const b = btns[i];
  if (!b) return 0;
  if (typeof b.value === 'number' && b.value > 0) return b.value > 1 ? 1 : b.value;
  return b.pressed ? 1 : 0;
}

/** A trigger reported as an axis: rests at -1, full pull at +1. */
function axisTrigger(axes, index) {
  if (index < 0 || index >= axes.length) return 0;
  const v = (axes[index] + 1) * 0.5;
  return v < 0 ? 0 : v > 1 ? 1 : v;
}
