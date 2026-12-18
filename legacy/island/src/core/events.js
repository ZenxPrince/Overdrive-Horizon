/**
 * Tiny synchronous event bus. Gameplay systems stay decoupled: the vehicle
 * emits `car:impact` and doesn't know or care that FX, audio, scoring, HUD and
 * netcode are all listening.
 *
 * A throwing listener must never break the emitter — we catch and log.
 */

export class EventBus {
  constructor(name = 'bus') {
    this._name = name;
    this._map = new Map();
    this._depth = 0;
    /** Set true to trace every emit to the console (dev aid). */
    this.debug = false;
  }

  on(name, fn) {
    let set = this._map.get(name);
    if (!set) this._map.set(name, (set = new Set()));
    set.add(fn);
    return () => this.off(name, fn);
  }

  once(name, fn) {
    const wrap = (payload) => {
      this.off(name, wrap);
      fn(payload);
    };
    return this.on(name, wrap);
  }

  off(name, fn) {
    const set = this._map.get(name);
    if (set) {
      set.delete(fn);
      if (set.size === 0) this._map.delete(name);
    }
  }

  /** Remove every listener for `name`, or all listeners if omitted. */
  clear(name) {
    if (name === undefined) this._map.clear();
    else this._map.delete(name);
  }

  listenerCount(name) {
    const set = this._map.get(name);
    return set ? set.size : 0;
  }

  emit(name, payload) {
    if (this.debug) console.debug(`[${this._name}] ${name}`, payload);
    const set = this._map.get(name);
    if (!set || set.size === 0) return;
    if (this._depth > 24) {
      console.error(`[${this._name}] emit recursion too deep at "${name}" — dropping`);
      return;
    }
    this._depth++;
    // Copy so a listener may safely unsubscribe (or subscribe) during dispatch.
    const list = this._scratch || (this._scratch = []);
    list.length = 0;
    for (const fn of set) list.push(fn);
    for (let i = 0; i < list.length; i++) {
      try {
        list[i](payload);
      } catch (err) {
        console.error(`[${this._name}] listener for "${name}" threw:`, err);
      }
    }
    list.length = 0;
    this._depth--;
  }
}

/** The global bus. Import this, don't make your own. */
export const bus = new EventBus('game');

/**
 * Canonical event names. Use these constants rather than raw strings so a typo
 * is a reference error instead of a silently dead listener.
 */
export const EV = {
  CAR_IMPACT: 'car:impact',
  CAR_LANDED: 'car:landed',
  CAR_AIRBORNE: 'car:airborne',
  CAR_DRIFT: 'car:drift',
  CAR_RESET: 'car:reset',
  CAR_SCRAPE: 'car:scrape',
  CAR_WRECKED: 'car:wrecked',
  PROP_DESTROYED: 'prop:destroyed',
  TAKEDOWN: 'takedown',
  NEAR_MISS: 'nearmiss',
  BOOST_START: 'boost:start',
  BOOST_END: 'boost:end',
  POWERPLAY_ARMED: 'powerplay:armed',
  POWERPLAY_FIRED: 'powerplay:fired',
  POWERPLAY_CHANGED_ROUTE: 'powerplay:route',
  CHECKPOINT: 'checkpoint',
  LAP: 'lap',
  RACE_START: 'race:start',
  RACE_FINISH: 'race:finish',
  COUNTDOWN: 'countdown',
  SCORE: 'score',
  UI_TOAST: 'ui:toast',
  QUALITY_CHANGED: 'quality:changed',
  TIME_OF_DAY: 'timeofday:changed',
  SPLASH: 'water:splash',
  NET_JOIN: 'net:join',
  NET_LEAVE: 'net:leave',
  NET_EVENT: 'net:event',
};
