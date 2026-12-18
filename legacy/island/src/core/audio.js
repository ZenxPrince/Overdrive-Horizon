/**
 * SUNSET RUNNERS — audio.
 *
 * Everything you hear is synthesised at runtime: there is not a single sample
 * file in this project. That constraint is actually liberating for a racing
 * game, because an engine *is* a synthesiser — a periodic train of combustion
 * pulses whose spectrum opens up under load. Recorded engine loops always
 * betray themselves at the crossfade points; a modelled one never does.
 *
 * Architecture
 * ------------
 *   engine voices ─┐
 *   sfx voices ────┼─► category bus ─► mix ─► compressor ─► soft-clip ─► HP ─► out
 *   music voices ──┘                      ▲
 *                      reverb return ─────┘
 *
 * The soft-clip stage asymptotes below unit amplitude, so no matter how much
 * simultaneous carnage the game throws at the mix, the output never reaches
 * +/-1.0 and never hard-clips. The compressor in front of it is gentle and
 * exists to stop a single heavy impact from ducking the whole soundtrack.
 *
 * Offline rendering
 * -----------------
 * `tests/audio.html` renders this module through an OfflineAudioContext, which
 * has no wall clock: `ctx.currentTime` does not advance until you call
 * `startRendering()`. So every scheduling site asks a *virtual* clock that
 * `update()` advances by `dt`. In real time that clock is `ctx.currentTime`;
 * offline it is an accumulator. Same code path, testable headlessly with no
 * audio device.
 *
 * Allocation policy
 * -----------------
 * No node is created in the per-frame path. Every voice — engine layers, SFX
 * pools, music instruments, percussion — owns oscillators and buffer sources
 * that run for the lifetime of the context with their amp gains parked at 0.
 * "Triggering" a voice is an envelope on an existing AudioParam. That is why
 * the pools below look over-engineered for what is nominally a beep.
 */

import { Settings } from './settings.js';
import { bus, EV } from './events.js';
import { makeRng, clamp, clamp01, lerp, damp } from './rng.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Speed of sound, m/s. Only used for Doppler on rival cars. */
const SPEED_OF_SOUND = 343;

/** MIDI note -> Hz. */
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

/** Smallest legal timeConstant for setTargetAtTime (0 throws). */
const TC_MIN = 0.004;

/** Exponential ramps cannot reach zero; this is our practical silence. */
const EPS = 1e-4;

export const SFX_NAMES = [
  'skid', 'gravel', 'impactLight', 'impactMedium', 'impactHeavy', 'crunch',
  'glass', 'woodBreak', 'metalScrape', 'boostIgnite', 'boostLoop', 'landing',
  'whoosh', 'airTime', 'countdownBeep', 'countdownGo', 'checkpoint',
  'lapChime', 'takedown', 'powerplayArm', 'powerplayFire', 'uiMove',
  'uiConfirm', 'uiBack', 'horn', 'crowdCheer', 'seagull', 'windLoop',
  'waterLap',
];

/** Names that are continuous beds rather than one-shots. */
export const LOOP_NAMES = new Set([
  'skid', 'gravel', 'metalScrape', 'boostLoop', 'airTime', 'windLoop',
  'waterLap', 'crowdCheer',
]);

/**
 * Concurrency caps. Without these, a car ploughing through a market stall
 * fires forty impacts in three frames and the mix turns to mush — the classic
 * "machine gun" artefact. Four overlapping copies reads as one big crash.
 */
const VOICE_LIMITS = {
  impactLight: 4, impactMedium: 4, impactHeavy: 3, crunch: 3, glass: 3,
  woodBreak: 3, landing: 3, whoosh: 4, uiMove: 2, uiConfirm: 2, uiBack: 2,
  checkpoint: 2, lapChime: 2, countdownBeep: 2, seagull: 2, takedown: 2,
  powerplayArm: 1, powerplayFire: 2, boostIgnite: 2, horn: 2,
};
const DEFAULT_LIMIT = 4;

/**
 * Normalisation trims, measured from tests/audio.html. Every sound is authored
 * to sit within a couple of dB of every other when auditioned in isolation, so
 * that a caller passing `volume: 0.5` gets a predictable result no matter which
 * name it picked. Game-time balance is the caller's job; this is mastering.
 */
const SFX_LEVEL = {
  skid: 0.74, gravel: 0.68, metalScrape: 0.30, boostLoop: 0.24,
  airTime: 0.46, windLoop: 0.31, waterLap: 0.29, crowdCheer: 0.45,
  impactLight: 2.45, impactMedium: 1.25, impactHeavy: 0.86, crunch: 1.06,
  glass: 0.80, woodBreak: 0.82, landing: 1.35, whoosh: 1.25,
  boostIgnite: 1.5, countdownBeep: 1.0, countdownGo: 0.79, checkpoint: 0.70,
  lapChime: 0.50, takedown: 0.53, powerplayArm: 0.62, powerplayFire: 0.72,
  uiMove: 2.9, uiConfirm: 0.88, uiBack: 1.45, horn: 0.44, seagull: 2.8,
};

// ---------------------------------------------------------------------------
// Buffer synthesis (built once per context)
// ---------------------------------------------------------------------------

/**
 * Noise beds. Three flavours because they are perceptually different tools:
 * white for transients and hats, pink for wind/tyre/road (natural spectra fall
 * off with frequency), brown for sub-rumble and distant thunder-ish weight.
 */
function noiseBuffer(ctx, seconds, kind, rng) {
  const n = Math.max(1, Math.floor(ctx.sampleRate * seconds));
  const buf = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    if (kind === 'white') {
      for (let i = 0; i < n; i++) d[i] = rng.next() * 2 - 1;
    } else if (kind === 'pink') {
      // Paul Kellett's economical pink filter — flat to within ~0.5 dB.
      let b0 = 0, b1 = 0, b2 = 0, b3 = 0, b4 = 0, b5 = 0, b6 = 0;
      for (let i = 0; i < n; i++) {
        const w = rng.next() * 2 - 1;
        b0 = 0.99886 * b0 + w * 0.0555179;
        b1 = 0.99332 * b1 + w * 0.0750759;
        b2 = 0.96900 * b2 + w * 0.1538520;
        b3 = 0.86650 * b3 + w * 0.3104856;
        b4 = 0.55000 * b4 + w * 0.5329522;
        b5 = -0.7616 * b5 - w * 0.0168980;
        d[i] = (b0 + b1 + b2 + b3 + b4 + b5 + b6 + w * 0.5362) * 0.11;
        b6 = w * 0.115926;
      }
    } else {
      let last = 0;
      for (let i = 0; i < n; i++) {
        const w = rng.next() * 2 - 1;
        last = (last + 0.02 * w) / 1.02;
        d[i] = last * 3.5;
      }
    }
    // Guarantee the loop point is silent-ish so a looping source cannot click.
    const fade = Math.min(512, n >> 2);
    for (let i = 0; i < fade; i++) {
      const g = i / fade;
      d[i] *= g;
      d[n - 1 - i] *= g;
    }
  }
  return buf;
}

/**
 * A synthetic room. Exponentially decaying noise with a sparse early-reflection
 * cluster and a progressive low-pass (energy above ~4 kHz dies first in any
 * real space). Gives the chimes and the music bed somewhere to sit; without it
 * everything sounds like it was recorded in a cupboard.
 */
function reverbBuffer(ctx, seconds, decay, rng) {
  const n = Math.floor(ctx.sampleRate * seconds);
  const buf = ctx.createBuffer(2, n, ctx.sampleRate);
  for (let ch = 0; ch < 2; ch++) {
    const d = buf.getChannelData(ch);
    let lp = 0;
    for (let i = 0; i < n; i++) {
      const t = i / n;
      const env = Math.pow(1 - t, decay);
      const w = (rng.next() * 2 - 1) * env;
      // Cutoff slides from ~8 kHz down to ~1.2 kHz across the tail.
      const a = lerp(0.55, 0.12, t);
      lp += a * (w - lp);
      d[i] = lp;
    }
    // Early reflections: a handful of discrete taps in the first 90 ms.
    const taps = 11;
    for (let k = 0; k < taps; k++) {
      const idx = Math.floor(rng.range(0.004, 0.09) * ctx.sampleRate);
      if (idx < n) d[idx] += rng.range(-0.62, 0.62) * (1 - k / taps);
    }
    // Kill the very first sample so the wet signal never pre-empts the dry.
    d[0] *= 0.05;
  }
  return buf;
}

/**
 * Soft-clip transfer curve: tanh, scaled so that x=1 already sits on the
 * asymptote. Anything beyond +/-1 clamps to the curve endpoint, which by then
 * is flat, so overdriving degrades into gentle saturation rather than the
 * buzzsaw you get from a linear-then-clip curve.
 */
function tanhCurve(k, ceiling, asym = 0) {
  const n = 2049;
  const c = new Float32Array(n);
  const norm = Math.tanh(k);
  for (let i = 0; i < n; i++) {
    const x = (i / (n - 1)) * 2 - 1;
    // A touch of asymmetry buys even-order harmonics — that is the difference
    // between "distorted" and "an exhaust".
    const xa = x + asym * x * x;
    c[i] = (Math.tanh(k * xa) / norm) * ceiling;
  }
  return c;
}

// --- small in-place array DSP, used when rendering buffers by hand ---------

/**
 * One-pole low-pass over a buffer that will be played as a *loop*. The priming
 * pass exists so the filter state at sample 0 is the state it would have had
 * coming round from the end — otherwise the seam clicks on every revolution.
 */
function onePoleLPLoop(d, sr, fc) {
  const a = 1 - Math.exp((-2 * Math.PI * fc) / sr);
  let y = 0;
  for (let i = 0; i < d.length; i++) y += a * (d[i] - y);
  for (let i = 0; i < d.length; i++) { y += a * (d[i] - y); d[i] = y; }
}

/** Subtract the mean. A looping buffer with DC in it is a click generator. */
function dcBlockArray(d) {
  let m = 0;
  for (let i = 0; i < d.length; i++) m += d[i];
  m /= d.length || 1;
  for (let i = 0; i < d.length; i++) d[i] -= m;
}

function normalizeArray(d, peak) {
  let p = 0;
  for (let i = 0; i < d.length; i++) { const a = Math.abs(d[i]); if (a > p) p = a; }
  if (p > 1e-9) { const s = peak / p; for (let i = 0; i < d.length; i++) d[i] *= s; }
}

/**
 * Base rate of the rendered firing-cycle buffer: 25 complete four-stroke cycles
 * per second, i.e. 3000 rpm. Sitting the neutral point in the middle of the rev
 * range keeps `playbackRate` inside roughly 0.3x…3x, where linear resampling is
 * still clean.
 */
const BASE_CYCLE_HZ = 25;

/**
 * Render ONE complete engine cycle (two crank revolutions) of combustion
 * pulses into a buffer, which is then looped at a playback rate proportional
 * to rpm.
 *
 * Why bother, when there is already a PeriodicWave doing the tonal work? Two
 * reasons that you hear immediately:
 *
 *  - A band-limited PeriodicWave has *smooth* pulses. A cylinder firing is a
 *    step change in exhaust pressure — broadband, and audible as a distinct
 *    "chuff" at idle where the pulses have not yet fused into a note. Without
 *    this layer an idling engine sounds like an organ.
 *  - Firing intervals are not perfectly even. A cross-plane V8's banks fire in
 *    an uneven pattern; a boxer with unequal-length headers arrives late on two
 *    of four. That irregularity is baked into the pulse *positions* here, which
 *    is far more convincing than trying to fake it with detuned oscillators.
 *
 * Pulses are written with wraparound, so the tail of the last pulse lands on
 * the head of the buffer and the loop is seamless by construction.
 */
function firingBuffer(ctx, spec, rng) {
  const sr = ctx.sampleRate;
  const n = Math.round(sr / BASE_CYCLE_HZ);
  const buf = ctx.createBuffer(1, n, sr);
  const d = buf.getChannelData(0);
  const cyl = spec.cylinders;
  const mix = spec.pulseRingMix ?? 0.42;
  for (let i = 0; i < cyl; i++) {
    const frac = spec.firing ? spec.firing[i] : i / cyl;
    // Cycle-to-cycle scatter of a few tenths of a degree of crank angle.
    const jitter = (rng.next() - 0.5) * (spec.firingJitter ?? 0.005);
    const start = Math.round((((frac + jitter) % 1) + 1) % 1 * n);
    const bank = spec.banks ? spec.banks[i] : 0;
    const tau = (spec.pulseTau ?? 0.0045) * (bank ? 1.3 : 1) * sr;
    const ring = (spec.pulseRing ?? 300) * (bank ? 0.84 : 1);
    const amp = (0.84 + rng.next() * 0.32) * (bank ? 0.9 : 1);
    const len = Math.min(n, Math.ceil(tau * 8));
    const w = (2 * Math.PI * ring) / sr;
    for (let k = 0; k < len; k++) {
      const e = Math.exp(-k / tau);
      // ~0.3 ms raised-cosine attack: sharp enough to read as a crack, soft
      // enough that resampling it at 3x does not manufacture a click.
      const a = k < 14 ? 0.5 - 0.5 * Math.cos((Math.PI * k) / 14) : 1;
      const s = Math.sin(w * k) * mix + (rng.next() * 2 - 1) * (1 - mix);
      d[(start + k) % n] += s * e * a * amp;
    }
  }
  // Band-limit hard. At redline this buffer is resampled at ~3x, and anything
  // above sr/6 folds back down as the metallic fizz that gives cheap engine
  // synthesis away.
  onePoleLPLoop(d, sr, 5200);
  onePoleLPLoop(d, sr, 5200);
  dcBlockArray(d);
  normalizeArray(d, 0.95);
  return buf;
}

/** Harmonic amplitude table -> cosine-phase PeriodicWave (a pulse train). */
function pulseWave(ctx, amps) {
  const n = amps.length;
  const real = new Float32Array(n);
  const imag = new Float32Array(n);
  for (let i = 1; i < n; i++) real[i] = amps[i];
  return ctx.createPeriodicWave(real, imag, { disableNormalization: false });
}

function harmTable(count, fn) {
  const a = new Float32Array(count + 1);
  for (let i = 1; i <= count; i++) a[i] = fn(i);
  return a;
}

// ---------------------------------------------------------------------------
// Envelope helper
// ---------------------------------------------------------------------------

/**
 * Percussive AD envelope on a gain param. Always starts from an explicit tiny
 * value so the ramp shape is deterministic, and always lands on a hard 0 so a
 * stolen voice cannot leak a tail into its next trigger.
 */
function env(param, t, peak, attack, decay, hold = 0) {
  const a = Math.max(0.0008, attack);
  const d = Math.max(0.004, decay);
  param.cancelScheduledValues(t);
  param.setValueAtTime(EPS, t);
  param.linearRampToValueAtTime(Math.max(EPS * 2, peak), t + a);
  if (hold > 0) param.setValueAtTime(Math.max(EPS * 2, peak), t + a + hold);
  param.exponentialRampToValueAtTime(EPS, t + a + hold + d);
  param.setValueAtTime(0, t + a + hold + d + 0.002);
  return t + a + hold + d + 0.002;
}

/** Frequency sweep on a param: f0 at t, glide to f1 over `time`. */
function sweep(param, t, f0, f1, time, exp = true) {
  param.cancelScheduledValues(t);
  param.setValueAtTime(Math.max(1, f0), t);
  if (exp) param.exponentialRampToValueAtTime(Math.max(1, f1), t + Math.max(0.004, time));
  else param.linearRampToValueAtTime(Math.max(1, f1), t + Math.max(0.004, time));
}

// ---------------------------------------------------------------------------
// SFX voice pools
// ---------------------------------------------------------------------------

/**
 * A filtered-noise voice. Two cascaded biquads is the minimum needed to shape
 * noise into something that reads as a material: one to place the band, one to
 * add a resonant "body" peak. Impacts, skids, wind, glass shatter, hats — most
 * of the SFX set is this node graph with different numbers in it.
 */
class NoiseVoice {
  constructor(ctx, src, dryOut, panOut, sendOut) {
    this.ctx = ctx;
    this.f1 = ctx.createBiquadFilter();
    this.f1.type = 'bandpass';
    this.f2 = ctx.createBiquadFilter();
    this.f2.type = 'peaking';
    this.amp = ctx.createGain();
    this.amp.gain.value = 0;
    this.dry = ctx.createGain(); this.dry.gain.value = 1;
    this.pan = ctx.createGain(); this.pan.gain.value = 0;
    this.send = ctx.createGain(); this.send.gain.value = 0;
    this.panner = ctx.createPanner();
    configurePanner(this.panner);

    src.connect(this.f1);
    this.f1.connect(this.f2);
    this.f2.connect(this.amp);
    this.amp.connect(this.dry).connect(dryOut);
    this.amp.connect(this.pan).connect(this.panner).connect(panOut);
    this.amp.connect(this.send).connect(sendOut);

    this.freeAt = 0;
    this.name = '';
  }

  trigger(t, o) {
    const f1 = o.f1 ?? 1200;
    this.f1.type = o.type1 || 'bandpass';
    this.f1.Q.setValueAtTime(o.q1 ?? 1.1, t);
    if (o.f1b !== undefined) sweep(this.f1.frequency, t, f1, o.f1b, o.sweepTime ?? (o.decay ?? 0.1));
    else { this.f1.frequency.cancelScheduledValues(t); this.f1.frequency.setValueAtTime(f1, t); }

    this.f2.type = o.type2 || 'peaking';
    this.f2.frequency.setValueAtTime(o.f2 ?? 2400, t);
    this.f2.Q.setValueAtTime(o.q2 ?? 1.0, t);
    this.f2.gain.setValueAtTime(o.g2 ?? 0, t);

    this.freeAt = env(this.amp.gain, t, o.gain ?? 0.4, o.attack ?? 0.002,
      o.decay ?? 0.12, o.hold ?? 0);
    this.send.gain.setValueAtTime(o.send ?? 0, t);
    return this.freeAt;
  }
}

/**
 * A tonal voice: one oscillator, one filter, one amp. Used for impact body
 * resonances, glass grains, chimes, horn, sub booms. The oscillator runs
 * forever — retriggering only sets frequency and re-envelopes the amp, so
 * spawning a hundred glass shards costs zero allocations.
 */
class ToneVoice {
  constructor(ctx, dryOut, panOut, sendOut) {
    this.ctx = ctx;
    this.osc = ctx.createOscillator();
    this.osc.type = 'sine';
    this.flt = ctx.createBiquadFilter();
    this.flt.type = 'lowpass';
    this.flt.frequency.value = 20000;
    this.amp = ctx.createGain();
    this.amp.gain.value = 0;
    this.dry = ctx.createGain(); this.dry.gain.value = 1;
    this.pan = ctx.createGain(); this.pan.gain.value = 0;
    this.send = ctx.createGain(); this.send.gain.value = 0;
    this.panner = ctx.createPanner();
    configurePanner(this.panner);

    this.osc.connect(this.flt).connect(this.amp);
    this.amp.connect(this.dry).connect(dryOut);
    this.amp.connect(this.pan).connect(this.panner).connect(panOut);
    this.amp.connect(this.send).connect(sendOut);
    this.osc.start(0);

    this.freeAt = 0;
    this.name = '';
  }

  trigger(t, o) {
    if (o.wave) this.osc.setPeriodicWave(o.wave);
    else this.osc.type = o.type || 'sine';
    const f0 = o.f0 ?? 440;
    if (o.f1 !== undefined) sweep(this.osc.frequency, t, f0, o.f1, o.glide ?? (o.decay ?? 0.2));
    else { this.osc.frequency.cancelScheduledValues(t); this.osc.frequency.setValueAtTime(f0, t); }
    this.osc.detune.setValueAtTime(o.detune ?? 0, t);

    this.flt.type = o.fltType || 'lowpass';
    this.flt.frequency.setValueAtTime(o.flt ?? 18000, t);
    this.flt.Q.setValueAtTime(o.fltQ ?? 0.7, t);

    this.freeAt = env(this.amp.gain, t, o.gain ?? 0.3, o.attack ?? 0.003,
      o.decay ?? 0.2, o.hold ?? 0);
    this.send.gain.setValueAtTime(o.send ?? 0, t);
    return this.freeAt;
  }

  stop(t) { try { this.osc.stop(t); } catch { /* already stopped */ } }
}

function configurePanner(p) {
  p.panningModel = 'equalpower';
  p.distanceModel = 'inverse';
  p.refDistance = 7;
  p.maxDistance = 500;
  p.rolloffFactor = 1.2;
  p.coneInnerAngle = 360;
  p.coneOuterAngle = 360;
  p.coneOuterGain = 1;
}

/** Set a PannerNode/AudioListener position, tolerating the legacy API. */
function setPos(node, t, x, y, z, tc = 0.02) {
  if (node.positionX) {
    node.positionX.setTargetAtTime(x, t, tc);
    node.positionY.setTargetAtTime(y, t, tc);
    node.positionZ.setTargetAtTime(z, t, tc);
  } else if (node.setPosition) {
    node.setPosition(x, y, z);
  }
}

/**
 * A continuous bed: looping noise through two filters plus an optional tonal
 * partner (tyre squeal, boost roar). `level` is smoothed with setTargetAtTime
 * so it fades rather than clicks — the single most common mistake in game skid
 * loops is gating them on/off.
 */
class LoopVoice {
  constructor(ctx, src, out, sendOut, opts) {
    this.ctx = ctx;
    this.opts = opts;
    this.f1 = ctx.createBiquadFilter();
    this.f1.type = opts.type1 || 'bandpass';
    this.f1.frequency.value = opts.f1 || 1400;
    this.f1.Q.value = opts.q1 ?? 1.0;
    this.f2 = ctx.createBiquadFilter();
    this.f2.type = opts.type2 || 'peaking';
    this.f2.frequency.value = opts.f2 || 2600;
    this.f2.Q.value = opts.q2 ?? 1.0;
    this.f2.gain.value = opts.g2 ?? 0;
    this.amp = ctx.createGain();
    this.amp.gain.value = 0;

    src.connect(this.f1);
    this.f1.connect(this.f2);
    this.f2.connect(this.amp);

    // Optional tonal layer — a tyre squeal is noise *plus* a pitched whine.
    if (opts.tone) {
      this.tone = ctx.createOscillator();
      this.tone.type = opts.tone.type || 'sine';
      this.tone.frequency.value = opts.tone.f || 1200;
      this.toneFlt = ctx.createBiquadFilter();
      this.toneFlt.type = 'bandpass';
      this.toneFlt.frequency.value = opts.tone.f || 1200;
      this.toneFlt.Q.value = 3;
      this.toneAmp = ctx.createGain();
      this.toneAmp.gain.value = 0;
      this.tone.connect(this.toneFlt).connect(this.toneAmp).connect(this.amp);
      this.tone.start(0);
    }

    // A slow LFO gives ambient beds their breathing swell.
    if (opts.lfo) {
      this.lfo = ctx.createOscillator();
      this.lfo.type = 'sine';
      this.lfo.frequency.value = opts.lfo.rate;
      this.lfoGain = ctx.createGain();
      this.lfoGain.gain.value = opts.lfo.depth;
      this.lfoTarget = ctx.createGain();
      this.lfoTarget.gain.value = 1;
      this.lfo.connect(this.lfoGain).connect(this.lfoTarget.gain);
      this.amp.connect(this.lfoTarget);
      this.out = this.lfoTarget;
      this.lfo.start(0);
    } else {
      this.out = this.amp;
    }

    this.out.connect(out);
    if (sendOut && opts.send) {
      this.sendGain = ctx.createGain();
      this.sendGain.gain.value = opts.send;
      this.out.connect(this.sendGain).connect(sendOut);
    }

    this.level = 0;
    this.target = 0;
    this.sticky = false;
    this.param = 0;   // 0..1 extra shaping input (slip, speed, …)
  }
}

// ---------------------------------------------------------------------------
// Engine model
// ---------------------------------------------------------------------------

/**
 * Per-class engine character. The parameters that actually matter for
 * recognisability, in order:
 *
 *  1. `cylinders` — sets the firing frequency (rpm/60 * cyl/2 for a 4-stroke),
 *     so a triple at 6000 rpm hums at 150 Hz where a V8 barks at 400 Hz.
 *  2. `sub` — half-order content. A cross-plane V8's banks fire unevenly, which
 *     puts real energy at half the firing frequency. That subharmonic *is* the
 *     American V8 burble; an inline-4 has essentially none of it.
 *  3. `body` — the harmonic envelope. Odd/even balance and roll-off decide
 *     "nasal four-pot" vs "silky twelve" vs "agricultural diesel".
 *  4. `formants` — fixed resonances from the manifold and bodywork. These do
 *     not move with rpm, and that stationary colour is a huge part of the tell.
 */
const ENGINE_SPECS = {
  inline4: {
    cylinders: 4, idle: 850, redline: 7300,
    thump: harmTable(4, (n) => Math.exp(-(n - 1) * 0.6) * (n === 1 ? 1 : 0.6)),
    body: harmTable(20, (n) => Math.pow(n, -0.85) * (1 + 0.3 * Math.cos(n * 2.1)) * Math.exp(-n / 12)),
    sub: 0.03,
    formants: [[195, 1.0, 5.0], [1180, 1.2, 5.5]],
    drive: 1.0, turbo: 0.8, crackle: 0.5, intake: 1.0, top: 6900, level: 0.28, intakeBand: [330, 2300],
    // Even 180-degree firing, short bright pulses: the archetypal nasal four-pot.
    pulseRing: 300, pulseTau: 0.0042, pulseRingMix: 0.62, pulseLevel: 0.95, rough: 0.9,
  },
  v8: {
    cylinders: 8, idle: 720, redline: 6400,
    thump: harmTable(4, (n) => Math.exp(-(n - 1) * 0.42)),
    // Fat 2nd/3rd, hollow middle, quick roll-off: the classic muscle bark.
    body: harmTable(22, (n) => Math.pow(n, -1.05) * (1 + 0.55 * Math.cos(n * 1.15)) * Math.exp(-n / 9)),
    sub: 0.34,
    formants: [[135, 0.9, 5.5], [420, 1.4, 3.5]],
    drive: 1.35, turbo: 0.0, crackle: 0.85, intake: 0.75, top: 5600, level: 0.31, intakeBand: [200, 1350],
    // Cross-plane: the crank spacing is even, but consecutive fires alternate
    // between banks in the pattern L-R-L-R-R-L-R-L, and each bank exits down a
    // different pipe. Two pulse timbres interleaved unevenly IS the burble.
    banks: [0, 1, 0, 1, 1, 0, 1, 0],
    pulseRing: 210, pulseTau: 0.0058, pulseRingMix: 0.68, pulseLevel: 1.2, rough: 1.15,
  },
  kei3: {
    cylinders: 3, idle: 980, redline: 8600,
    thump: harmTable(4, (n) => Math.exp(-(n - 1) * 0.85) * (n === 1 ? 0.6 : 0.5)),
    // Odd-harmonic heavy and bright — three cylinders never sound smooth.
    body: harmTable(24, (n) => Math.pow(n, -0.62) * (n % 2 ? 1 : 0.42) * Math.exp(-n / 17)),
    sub: 0.07,
    formants: [[305, 1.35, 2.0], [2750, 1.7, 8.5]],
    drive: 0.85, turbo: 1.1, crackle: 0.65, intake: 1.4, top: 10800, level: 0.23, intakeBand: [560, 4600],
    // Three pulses per cycle at 240 degrees: sparse, so they stay individually
    // audible far higher up the rev range than a four or an eight.
    pulseRing: 380, pulseTau: 0.0036, pulseRingMix: 0.58, pulseLevel: 0.9, rough: 1.2,
  },
  flat4: {
    cylinders: 4, idle: 900, redline: 7600,
    thump: harmTable(4, (n) => Math.exp(-(n - 1) * 0.5) * (n === 2 ? 0.85 : 0.6) + (n === 1 ? 0.5 : 0)),
    // Unequal-length headers: the rally boxer rumble comes from strong
    // half-order plus a dip at the 4th.
    body: harmTable(20, (n) => Math.pow(n, -0.8) * (n === 4 ? 0.35 : 1) * Math.exp(-n / 11)),
    sub: 0.26,
    formants: [[165, 0.85, 5.0], [1150, 1.2, 4.0]],
    drive: 1.15, turbo: 1.3, crackle: 1.0, intake: 1.2, top: 7400, level: 0.31, intakeBand: [300, 2200],
    // Unequal-length headers: two of the four pulses arrive late down a longer
    // pipe. Genuinely uneven spacing, which is why a boxer rumbles.
    firing: [0, 0.25, 0.47, 0.75], banks: [0, 1, 0, 1],
    pulseRing: 250, pulseTau: 0.005, pulseRingMix: 0.64, pulseLevel: 1.05, rough: 1.05,
  },
  v10: {
    cylinders: 10, idle: 1050, redline: 8900,
    thump: harmTable(4, (n) => Math.exp(-(n - 1) * 0.9)),
    // Screamer: shallow roll-off so the top end keeps climbing to redline.
    body: harmTable(26, (n) => Math.pow(n, -0.5) * (1 + 0.2 * Math.cos(n * 0.7)) * Math.exp(-n / 22)),
    sub: 0.04,
    formants: [[310, 1.1, 3.0], [3100, 1.5, 6.5]],
    drive: 0.95, turbo: 0.0, crackle: 0.7, intake: 1.45, top: 11500, level: 0.30, intakeBand: [620, 5400],
    // Ten short, hard, perfectly even pulses. Nothing to hear as a separate
    // event above about 2000 rpm — it fuses straight into the scream.
    pulseRing: 470, pulseTau: 0.0027, pulseRingMix: 0.52, pulseLevel: 0.82, rough: 0.55,
    firingJitter: 0.002,
  },
  diesel6: {
    cylinders: 6, idle: 620, redline: 4200,
    thump: harmTable(4, (n) => Math.exp(-(n - 1) * 0.3)),
    // Clattery: broad mid energy, almost no shine, big low-order weight.
    body: harmTable(18, (n) => Math.pow(n, -1.25) * (1 + 0.65 * Math.cos(n * 2.7)) * Math.exp(-n / 8)),
    sub: 0.18,
    formants: [[110, 0.8, 6.0], [780, 1.8, 4.5]],
    drive: 1.5, turbo: 1.45, crackle: 0.25, intake: 0.9, top: 4200, level: 0.33, intakeBand: [175, 1150],
    // Compression ignition is abrupt and noisy rather than tonal — mix pushed
    // toward broadband, long tail, heavy irregularity. That is diesel clatter.
    pulseRing: 165, pulseTau: 0.0075, pulseRingMix: 0.38, pulseLevel: 1.3, rough: 1.55,
    firingJitter: 0.009,
  },
};

// Stamp each spec with its own name so a per-car clone (one that overrides the
// rev range) still resolves to the same cached firing buffer.
for (const k of Object.keys(ENGINE_SPECS)) ENGINE_SPECS[k].key = k;

/** Vehicle class (from tuning.js) -> engine model. */
const CLASS_ENGINE = {
  street: 'inline4', muscle: 'v8', rally: 'flat4',
  super: 'v10', kei: 'kei3', truck: 'diesel6',
};

let _voiceSeq = 0;

/**
 * One car's engine. Six layers, all running continuously, all driven from
 * (rpm, load, speed) through smoothed AudioParams.
 */
class EngineVoice {
  constructor(eng, vehicle, spec, isPlayer) {
    const ctx = eng.ctx;
    this.eng = eng;
    this.ctx = ctx;
    this.vehicle = vehicle || null;
    this.spec = spec;
    this.isPlayer = !!isPlayer;
    this.rng = makeRng('engine' + (_voiceSeq++));
    this.alive = true;

    this._t = 0;                // offline virtual clock
    this.rpm = spec.idle;
    this.load = 0;
    this.speed = 0;
    this.boost = 0;
    this.shiftPitch = 1;
    this.gear = 1;
    this.dist = 8;
    this.doppler = 1;
    this._crackleBudget = 0;
    this._nextCrackle = 0;
    this._crackleIdx = 0;
    this._liftLatch = false;
    this._prevRpm = spec.idle;

    // ---- output chain ----------------------------------------------------
    this.sum = ctx.createGain();
    this.sum.gain.value = spec.level;
    this.duck = ctx.createGain();            // gear-shift dip + global duck
    this.duck.gain.value = 1;
    this.modeFilter = ctx.createBiquadFilter();
    this.modeFilter.type = 'lowpass';
    this.modeFilter.frequency.value = 12000;
    this.modeFilter.Q.value = 0.6;
    this.modeGain = ctx.createGain();
    this.modeGain.gain.value = 1;
    this.sum.connect(this.duck).connect(this.modeFilter).connect(this.modeGain);

    if (this.isPlayer) {
      // The player's own engine is not spatialised — it is "in" the camera.
      this.modeGain.connect(eng.engineBus);
    } else {
      this.panner = ctx.createPanner();
      configurePanner(this.panner);
      this.panner.refDistance = 9;
      this.panner.rolloffFactor = 1.35;
      this.modeGain.connect(this.panner).connect(eng.engineBus);
    }

    // ---- (1) firing thump ------------------------------------------------
    // The combustion pulse itself: fundamental at the firing frequency plus
    // three harmonics, low-passed so it stays weight rather than tone.
    this.thumpWave = pulseWave(ctx, spec.thump);
    this.thumpOsc = ctx.createOscillator();
    this.thumpOsc.setPeriodicWave(this.thumpWave);
    this.thumpLP = ctx.createBiquadFilter();
    this.thumpLP.type = 'lowpass';
    this.thumpLP.frequency.value = 240;
    this.thumpLP.Q.value = 0.9;
    this.thumpGain = ctx.createGain();
    this.thumpGain.gain.value = 0.001;

    // ---- (2) mid body ----------------------------------------------------
    this.bodyWave = pulseWave(ctx, spec.body);
    this.bodyA = ctx.createOscillator();
    this.bodyB = ctx.createOscillator();
    this.bodyA.setPeriodicWave(this.bodyWave);
    this.bodyB.setPeriodicWave(this.bodyWave);
    this.bodyA.detune.value = 6;      // a few cents apart: two banks, never
    this.bodyB.detune.value = -7;     // perfectly in phase in a real engine
    this.bodyGain = ctx.createGain();
    this.bodyGain.gain.value = 0.001;

    // ---- half-order subharmonic (the V8 burble) --------------------------
    this.subOsc = ctx.createOscillator();
    this.subOsc.setPeriodicWave(pulseWave(ctx, harmTable(6, (n) => Math.pow(n, -1.4))));
    this.subGain = ctx.createGain();
    this.subGain.gain.value = 0.001;

    // ---- (2b) rendered firing pulses -------------------------------------
    // The transient half of the engine. Looped at a rate proportional to rpm,
    // it supplies the individual combustion events that a band-limited
    // oscillator physically cannot produce.
    this.pulseSrc = ctx.createBufferSource();
    this.pulseSrc.buffer = eng.firingBuffer(spec);
    this.pulseSrc.loop = true;
    this.pulseGain = ctx.createGain();
    this.pulseGain.gain.value = 0.001;
    // Resampling the buffer upward at redline drags its band limit up with it,
    // so the layer needs its own tracking low-pass or the top end turns into
    // ticking white noise. Physically this is the exhaust system: a cold engine
    // at idle goes "chuff", the same engine at 7000 rpm goes "crack", and the
    // difference is almost entirely how much high-frequency content the pipe
    // lets past at pressure.
    this.pulseLP = ctx.createBiquadFilter();
    this.pulseLP.type = 'lowpass';
    this.pulseLP.frequency.value = 800;
    this.pulseLP.Q.value = 0.7;
    this.pulseSrc.connect(this.pulseLP).connect(this.pulseGain);

    // ---- combustion irregularity ------------------------------------------
    // No engine burns two consecutive charges identically, and the variation is
    // worst at idle where there is least momentum to smooth it out. A slow
    // bounded noise amplitude-modulates the whole combustion path and nudges
    // the pulse-train playback rate, which is what a cammy idle lope actually
    // is. Take this out and the voice immediately reads as a synthesiser.
    this.rough = ctx.createGain();
    this.rough.gain.value = 1;
    this.roughSrc = ctx.createBufferSource();
    this.roughSrc.buffer = eng.brownBuf;
    this.roughSrc.loop = true;
    this.roughLP = ctx.createBiquadFilter();
    this.roughLP.type = 'lowpass';
    this.roughLP.frequency.value = 18;
    this.roughLP.Q.value = 0.6;
    this.roughBoost = ctx.createGain();
    this.roughBoost.gain.value = 34;
    // Hard bound on the modulator. If it ever exceeded 1 the AM cell would go
    // negative and flip phase, which sounds like a fault rather than an engine.
    this.roughClip = ctx.createWaveShaper();
    this.roughClip.curve = eng.roughCurve;
    this.roughClip.oversample = 'none';
    this.roughAmp = ctx.createGain();
    this.roughAmp.gain.value = 0.12;
    this.roughSrc.connect(this.roughLP).connect(this.roughBoost).connect(this.roughClip);
    this.roughClip.connect(this.roughAmp).connect(this.rough.gain);
    this.pulseJit = ctx.createGain();
    this.pulseJit.gain.value = 0.006;
    this.roughClip.connect(this.pulseJit).connect(this.pulseSrc.playbackRate);

    // ---- shared pre-distortion sum + fixed formants ----------------------
    this.pre = ctx.createGain();
    this.pre.gain.value = 1;
    this.form1 = ctx.createBiquadFilter();
    this.form1.type = 'peaking';
    this.form1.frequency.value = spec.formants[0][0];
    this.form1.Q.value = spec.formants[0][1];
    this.form1.gain.value = spec.formants[0][2];
    this.form2 = ctx.createBiquadFilter();
    this.form2.type = 'peaking';
    this.form2.frequency.value = spec.formants[1][0];
    this.form2.Q.value = spec.formants[1][1];
    this.form2.gain.value = spec.formants[1][2];

    this.thumpOsc.connect(this.thumpLP).connect(this.thumpGain).connect(this.pre);
    this.bodyA.connect(this.bodyGain);
    this.bodyB.connect(this.bodyGain);
    this.bodyGain.connect(this.pre);
    this.subOsc.connect(this.subGain).connect(this.pre);
    this.pulseGain.connect(this.pre);
    this.pre.connect(this.rough).connect(this.form1).connect(this.form2);

    // ---- (4) exhaust: waveshaper whose drive opens with load -------------
    this.drive = ctx.createGain();
    this.drive.gain.value = 0.6;
    this.shaper = ctx.createWaveShaper();
    this.shaper.curve = eng.exhaustCurve;
    this.shaper.oversample = '2x';
    this.postDrive = ctx.createGain();
    this.postDrive.gain.value = 0.8;
    this.exhaustHP = ctx.createBiquadFilter();   // kills waveshaper DC
    this.exhaustHP.type = 'highpass';
    this.exhaustHP.frequency.value = 30;
    this.exhaustLP = ctx.createBiquadFilter();
    this.exhaustLP.type = 'lowpass';
    this.exhaustLP.frequency.value = 2600;
    this.exhaustLP.Q.value = 0.75;
    this.exhaustGain = ctx.createGain();
    this.exhaustGain.gain.value = 0.7;
    this.exhaustPan = ctx.createStereoPanner();
    this.exhaustPan.pan.value = -0.18;

    this.form2.connect(this.drive).connect(this.shaper).connect(this.postDrive)
      .connect(this.exhaustHP).connect(this.exhaustLP).connect(this.exhaustGain)
      .connect(this.exhaustPan).connect(this.sum);

    // A clean parallel path keeps the musical note legible under the grit.
    this.dryGain = ctx.createGain();
    this.dryGain.gain.value = 0.34;
    this.form2.connect(this.dryGain).connect(this.sum);

    // ---- (3) intake whoosh ----------------------------------------------
    this.intakeSrc = ctx.createBufferSource();
    this.intakeSrc.buffer = eng.pinkBuf;
    this.intakeSrc.loop = true;
    this.intakeBP = ctx.createBiquadFilter();
    this.intakeBP.type = 'bandpass';
    this.intakeBP.frequency.value = 500;
    this.intakeBP.Q.value = 1.15;
    this.intakePeak = ctx.createBiquadFilter();
    this.intakePeak.type = 'peaking';
    this.intakePeak.frequency.value = 900;
    this.intakePeak.Q.value = 1.4;
    this.intakePeak.gain.value = 5;
    this.intakeGain = ctx.createGain();
    this.intakeGain.gain.value = 0.0001;
    this.intakePan = ctx.createStereoPanner();
    this.intakePan.pan.value = 0.22;
    this.intakeSrc.connect(this.intakeBP).connect(this.intakePeak)
      .connect(this.intakeGain).connect(this.intakePan).connect(this.sum);

    // ---- (5) turbo: spool whistle + blow-off ----------------------------
    this.turboOsc = ctx.createOscillator();
    this.turboOsc.type = 'sine';
    this.turboOsc.frequency.value = 2000;
    this.turboOsc2 = ctx.createOscillator();
    this.turboOsc2.type = 'sine';
    this.turboOsc2.frequency.value = 2960;      // 1.48x — deliberately inharmonic
    this.turboSizzle = ctx.createBufferSource();
    this.turboSizzle.buffer = eng.whiteBuf;
    this.turboSizzle.loop = true;
    this.turboSizzleBP = ctx.createBiquadFilter();
    this.turboSizzleBP.type = 'bandpass';
    this.turboSizzleBP.frequency.value = 5200;
    this.turboSizzleBP.Q.value = 2.2;
    this.turboSizzleGain = ctx.createGain();
    this.turboSizzleGain.gain.value = 0.16;
    this.turboGain = ctx.createGain();
    this.turboGain.gain.value = 0.0001;
    this.turboLP = ctx.createBiquadFilter();
    this.turboLP.type = 'lowpass';
    this.turboLP.frequency.value = 9000;
    this.turboOsc.connect(this.turboGain);
    this.turboOsc2.connect(this.turboGain);
    this.turboSizzle.connect(this.turboSizzleBP).connect(this.turboSizzleGain).connect(this.turboGain);
    this.turboGain.connect(this.turboLP).connect(this.sum);

    this.bovSrc = ctx.createBufferSource();
    this.bovSrc.buffer = eng.whiteBuf;
    this.bovSrc.loop = true;
    this.bovHP = ctx.createBiquadFilter();
    this.bovHP.type = 'highpass';
    this.bovHP.frequency.value = 900;
    this.bovBP = ctx.createBiquadFilter();
    this.bovBP.type = 'bandpass';
    this.bovBP.frequency.value = 2600;
    this.bovBP.Q.value = 0.8;
    this.bovGain = ctx.createGain();
    this.bovGain.gain.value = 0;
    this.bovSrc.connect(this.bovHP).connect(this.bovBP).connect(this.bovGain).connect(this.sum);

    // ---- (6) overrun crackle: three round-robin gates -------------------
    this.crackSrc = ctx.createBufferSource();
    this.crackSrc.buffer = eng.whiteBuf;
    this.crackSrc.loop = true;
    this.crackle = [];
    for (let i = 0; i < 3; i++) {
      const bp = ctx.createBiquadFilter();
      bp.type = 'bandpass';
      bp.frequency.value = 1400 + i * 700;
      bp.Q.value = 1.1;
      const pk = ctx.createBiquadFilter();
      pk.type = 'peaking';
      pk.frequency.value = 420;
      pk.Q.value = 1.2;
      pk.gain.value = 7;
      const g = ctx.createGain();
      g.gain.value = 0;
      this.crackSrc.connect(bp).connect(pk).connect(g).connect(this.sum);
      this.crackle.push({ bp, g });
    }

    // ---- gear-shift clunk ------------------------------------------------
    this.clunkSrc = ctx.createBufferSource();
    this.clunkSrc.buffer = eng.whiteBuf;
    this.clunkSrc.loop = true;
    this.clunkBP = ctx.createBiquadFilter();
    this.clunkBP.type = 'bandpass';
    this.clunkBP.frequency.value = 260;
    this.clunkBP.Q.value = 3.4;
    this.clunkGain = ctx.createGain();
    this.clunkGain.gain.value = 0;
    this.clunkSrc.connect(this.clunkBP).connect(this.clunkGain).connect(this.sum);
    this.clunkTone = ctx.createOscillator();
    this.clunkTone.type = 'triangle';
    this.clunkTone.frequency.value = 92;
    this.clunkToneGain = ctx.createGain();
    this.clunkToneGain.gain.value = 0;
    this.clunkTone.connect(this.clunkToneGain).connect(this.sum);

    // Stagger buffer read offsets so N cars are not phase-locked noise clones.
    const off = (o) => this.rng.range(0, Math.max(0.01, o.buffer.duration - 0.05));
    for (const s of [this.intakeSrc, this.turboSizzle, this.bovSrc, this.crackSrc,
      this.clunkSrc, this.roughSrc, this.pulseSrc]) {
      try { s.start(0, off(s)); } catch { s.start(0); }
    }
    for (const o of [this.thumpOsc, this.bodyA, this.bodyB, this.subOsc,
      this.turboOsc, this.turboOsc2, this.clunkTone]) o.start(0);

    // Cars appear mid-race, mid-frame. Fading the voice in over ~180 ms
    // guarantees no click when one spawns, and it also lets all the biquads
    // settle before anything is audible.
    const t0 = eng.offline ? 0 : ctx.currentTime;
    this.sum.gain.setValueAtTime(0.0001, t0);
    this.sum.gain.setTargetAtTime(spec.level, t0 + 0.01, 0.06);

    this.setCameraMode(eng.cameraMode);
  }

  /** Virtual clock. Offline it advances by dt; live it is the context clock. */
  _now(dt) {
    if (this.eng.offline) { this._t += dt; return this._t; }
    return this.ctx.currentTime;
  }

  setCameraMode(mode) {
    const t = this.eng.offline ? this._t : this.ctx.currentTime;
    if (!this.isPlayer) return;
    // Inside the car you hear muffled exhaust; from the chase cam you hear the
    // whole thing. Interior views also duck slightly so tyres/wind can breathe.
    let cut = 12000, lvl = 1.0;
    if (mode === 'hood' || mode === 'bumper') { cut = 3600; lvl = 0.9; }
    else if (mode === 'cinematic' || mode === 'orbit') { cut = 6500; lvl = 0.72; }
    else if (mode === 'photo') { cut = 5000; lvl = 0.4; }
    this.modeFilter.frequency.setTargetAtTime(cut, t, 0.12);
    this.modeGain.gain.setTargetAtTime(lvl, t, 0.12);
  }

  /** Gear change: rpm dip, mechanical clunk, exhaust bark on the way out. */
  shift(up = true) {
    const t = this.eng.offline ? this._t : this.ctx.currentTime;
    this.shiftPitch = up ? 0.9 : 1.06;
    // Drivetrain lash: a short, dry knock with a low body thud under it.
    env(this.clunkGain.gain, t, 0.5, 0.001, 0.05);
    env(this.clunkToneGain.gain, t, 0.28, 0.002, 0.09);
    // Torque interruption reads as a duck, then the bark as the throttle
    // slams back open.
    this.duck.gain.cancelScheduledValues(t);
    this.duck.gain.setValueAtTime(1, t);
    this.duck.gain.linearRampToValueAtTime(0.42, t + 0.03);
    this.duck.gain.linearRampToValueAtTime(1.14, t + 0.1);
    this.duck.gain.linearRampToValueAtTime(1, t + 0.24);
    if (up) {
      this.bovGain.gain.cancelScheduledValues(t);
      env(this.bovGain.gain, t + 0.02, 0.1 * (0.4 + this.boost), 0.004, 0.1);
    }
  }

  /**
   * @param {number} dt    seconds
   * @param {number} rpm   engine speed
   * @param {number} load  0..1 throttle/torque demand
   * @param {number} speed m/s (drives wind-coupled brightness + Doppler)
   * @param {number} [gear] optional; a change triggers shift() automatically
   */
  update(dt, rpm, load, speed, gear) {
    if (!this.alive) return;
    const v = this.vehicle;
    if (rpm === undefined || rpm === null) rpm = v ? v.rpm : this.spec.idle;
    if (load === undefined || load === null) load = v ? (v.throttle ?? 0) : 0;
    if (speed === undefined || speed === null) speed = v ? (v.speed ?? 0) : 0;
    if (gear === undefined && v) gear = v.gear;

    const spec = this.spec;
    const t = this._now(dt);
    const tc = 0.03;

    if (gear !== undefined && gear !== null && gear !== this.gear) {
      const up = gear > this.gear;
      this.gear = gear;
      this.shift(up);
    }

    this.rpm = clamp(rpm, spec.idle * 0.45, spec.redline * 1.06);
    this.load = clamp01(load);
    this.speed = Math.max(0, speed);
    const rn = clamp01((this.rpm - spec.idle) / (spec.redline - spec.idle));
    const rise = (this.rpm - this._prevRpm) / Math.max(1e-4, dt);
    this._prevRpm = this.rpm;

    // Shift pitch dip recovers over ~0.2 s; it is the sell for the gear change.
    this.shiftPitch = damp(this.shiftPitch, 1, 7, dt);

    // ---- Doppler + distance for rivals ---------------------------------
    if (this.panner && v && v.position) {
      const lp = this.eng.listenerPos;
      const dx = v.position.x - lp.x, dy = v.position.y - lp.y, dz = v.position.z - lp.z;
      const d = Math.sqrt(dx * dx + dy * dy + dz * dz) || 1e-3;
      this.dist = d;
      setPos(this.panner, t, v.position.x, v.position.y, v.position.z, 0.025);
      // Radial closing rate: positive when separating. f' = f * c/(c + rate).
      const vv = v.velocity, lv = this.eng.listenerVel;
      if (vv) {
        const rate = ((vv.x - lv.x) * dx + (vv.y - lv.y) * dy + (vv.z - lv.z) * dz) / d;
        this.doppler = clamp(SPEED_OF_SOUND / (SPEED_OF_SOUND + rate), 0.8, 1.25);
      }
      // Air absorption: distant engines lose their top end long before their
      // level drops enough to matter.
      this.modeFilter.frequency.setTargetAtTime(
        lerp(9000, 1500, clamp01((d - 20) / 160)), t, 0.12);
    }

    // ---- layer 1/2: firing pulses -------------------------------------
    // 4-stroke: each cylinder fires once per two revolutions.
    const fFire = (this.rpm / 60) * (spec.cylinders / 2) * this.shiftPitch * this.doppler;
    this.thumpOsc.frequency.setTargetAtTime(fFire, t, tc);
    this.bodyA.frequency.setTargetAtTime(fFire, t, tc);
    this.bodyB.frequency.setTargetAtTime(fFire, t, tc);
    this.subOsc.frequency.setTargetAtTime(fFire * 0.5, t, tc);
    this.thumpLP.frequency.setTargetAtTime(clamp(fFire * 4.5, 90, 1400), t, tc);

    // Thump is the load channel: on a closed throttle the cylinders are just
    // pumping air, and the low end all but vanishes.
    // The rendered firing cycle runs at (rpm/120) cycles per second against a
    // buffer authored at BASE_CYCLE_HZ. Pulse weight falls off with revs: past
    // about half throttle at 6000 rpm the individual events have fused into the
    // note and pushing them further only makes the voice grainy.
    const pulseRate = clamp(
      ((this.rpm / 120) / BASE_CYCLE_HZ) * this.shiftPitch * this.doppler, 0.12, 4.5);
    this.pulseSrc.playbackRate.setTargetAtTime(pulseRate, t, tc);
    this.pulseLP.frequency.setTargetAtTime(
      clamp(lerp(620, spec.top * 0.5, Math.pow(rn, 0.75)) * (0.6 + 0.4 * this.load),
        380, 9000), t, tc);
    this.pulseGain.gain.setTargetAtTime(
      0.21 * (spec.pulseLevel ?? 1) * (0.3 + 0.7 * this.load) * lerp(1.25, 0.58, rn), t, tc);
    // Timing scatter has to scale with the base rate or it changes character
    // across the rev range instead of staying a constant fraction of a cycle.
    this.pulseJit.gain.setTargetAtTime(pulseRate * 0.022, t, 0.08);

    // Irregularity: strong and slow at idle, almost gone at the limiter, and
    // partly masked by throttle because a loaded engine runs more evenly.
    this.roughAmp.gain.setTargetAtTime(
      lerp(0.30, 0.05, rn) * (1 - 0.3 * this.load) * (spec.rough ?? 1), t, 0.1);
    this.roughLP.frequency.setTargetAtTime(lerp(13, 58, rn), t, 0.1);

    this.thumpGain.gain.setTargetAtTime(
      0.34 * (0.22 + 0.78 * this.load) * lerp(0.85, 0.7, rn), t, tc);
    this.bodyGain.gain.setTargetAtTime(
      0.17 * (0.42 + 0.58 * this.load) * lerp(0.85, 1.15, rn), t, tc);
    this.subGain.gain.setTargetAtTime(
      spec.sub * 0.4 * (0.3 + 0.7 * this.load) * lerp(1.0, 0.5, rn), t, tc);

    // Overall loudness tracks revs and throttle. An engine at 7000 rpm on the
    // limiter is roughly 12 dB louder than the same engine idling, and getting
    // that ramp right is most of what makes acceleration feel like effort.
    this.sum.gain.setTargetAtTime(
      spec.level * (0.4 + 0.78 * rn) * (0.62 + 0.38 * this.load), t, 0.06);

    // ---- layer 4: exhaust distortion ----------------------------------
    const drive = (0.55 + 2.5 * this.load * (0.5 + 0.5 * rn)) * spec.drive;
    this.drive.gain.setTargetAtTime(drive, t, 0.05);
    // Compensate so the loudness stays put while the *harmonics* multiply —
    // otherwise "more drive" just reads as "louder", which is not the effect.
    this.postDrive.gain.setTargetAtTime(0.95 / (0.55 + 0.55 * drive), t, 0.05);
    this.exhaustLP.frequency.setTargetAtTime(
      clamp(700 + rn * (spec.top - 700) * (0.45 + 0.55 * this.load), 320, spec.top), t, 0.05);
    this.exhaustGain.gain.setTargetAtTime(0.62 + 0.3 * this.load, t, tc);

    // ---- layer 3: intake ----------------------------------------------
    // Helmholtz-ish: the band tracks rpm, the gain is almost pure throttle.
    const ib = spec.intakeBand;
    this.intakeBP.frequency.setTargetAtTime(
      lerp(ib[0], ib[1], Math.pow(rn, 0.85)), t, tc);
    this.intakePeak.frequency.setTargetAtTime(lerp(ib[0] * 2.1, ib[1] * 1.7, rn), t, tc);
    this.intakeGain.gain.setTargetAtTime(
      Math.max(0.0001, 0.32 * spec.intake * this.load * Math.pow(0.2 + 0.8 * rn, 0.8)), t, tc);

    // ---- layer 5: turbo ------------------------------------------------
    if (spec.turbo > 0) {
      // Boost is a lagged, load- and rpm-gated pressure. Spool up is slow,
      // bleed-down on lift is fast — that asymmetry is the whole character.
      const target = this.load * Math.pow(rn, 1.25) * spec.turbo;
      const lifting = this.load < 0.16;
      this.boost = damp(this.boost, lifting ? 0 : target, lifting ? 7.5 : 1.9, dt);
      // Compressor whine climbs roughly linearly with shaft speed.
      const fT = lerp(1500, 7200, clamp01(this.boost / Math.max(0.2, spec.turbo)));
      this.turboOsc.frequency.setTargetAtTime(fT, t, 0.06);
      this.turboOsc2.frequency.setTargetAtTime(fT * 1.48, t, 0.06);
      this.turboSizzleBP.frequency.setTargetAtTime(fT * 1.9, t, 0.06);
      this.turboGain.gain.setTargetAtTime(
        Math.max(0.0001, 0.055 * Math.pow(this.boost, 1.4)), t, 0.05);

      // Blow-off: pressure has to actually be there for the valve to dump.
      if (lifting && !this._liftLatch && this.boost > 0.3) {
        env(this.bovGain.gain, t, 0.14 * this.boost, 0.006, 0.19);
        sweep(this.bovBP.frequency, t, 3400, 1300, 0.22);
      }
      this._liftLatch = lifting;
    } else {
      this._liftLatch = this.load < 0.16;
    }

    // ---- layer 6: overrun crackle -------------------------------------
    // Unburnt fuel igniting in a hot exhaust: only on a closed throttle, only
    // above about half revs, and gated so it pops rather than machine-guns.
    const canCrackle = spec.crackle > 0 && this.load < 0.1 && rn > 0.42;
    if (canCrackle) {
      if (this._crackleBudget <= 0 && rise < -400) this._crackleBudget = this.rng.int(4, 11);
      if (this._crackleBudget > 0 && t >= this._nextCrackle) {
        const c = this.crackle[this._crackleIdx++ % this.crackle.length];
        const amp = 0.16 * spec.crackle * this.rng.range(0.45, 1) * (0.4 + 0.6 * rn);
        c.bp.frequency.setValueAtTime(this.rng.range(900, 3200), t);
        env(c.g.gain, t, amp, 0.0012, this.rng.range(0.018, 0.055));
        this._crackleBudget--;
        // Minimum 45 ms spacing: below that the ear fuses them into a buzz.
        this._nextCrackle = t + this.rng.range(0.045, 0.16);
      }
    } else {
      this._crackleBudget = 0;
      this._nextCrackle = t;
    }
  }

  stop() {
    if (!this.alive) return;
    this.alive = false;
    const t = (this.eng.offline ? this._t : this.ctx.currentTime);
    this.sum.gain.cancelScheduledValues(t);
    this.sum.gain.setTargetAtTime(0, t, 0.04);
    const at = t + 0.3;
    for (const o of [this.thumpOsc, this.bodyA, this.bodyB, this.subOsc,
      this.turboOsc, this.turboOsc2, this.clunkTone]) {
      try { o.stop(at); } catch { /* ignore */ }
    }
    for (const s of [this.intakeSrc, this.turboSizzle, this.bovSrc,
      this.crackSrc, this.clunkSrc, this.roughSrc, this.pulseSrc]) {
      try { s.stop(at); } catch { /* ignore */ }
    }
    // Only tear the graph down once the tail has actually played out.
    if (!this.eng.offline) {
      setTimeout(() => { try { this.sum.disconnect(); this.modeGain.disconnect(); } catch { /* gone */ } }, 400);
    }
  }
}

export { ENGINE_SPECS };

// ---------------------------------------------------------------------------
// Music
// ---------------------------------------------------------------------------

// Modal scales as semitone offsets. Lydian's raised 4th is the "wonder"
// interval — it is all over Joe Hisaishi, and it is why the freeroam bed feels
// like looking at a valley rather than driving through one. Dorian's major 6th
// over a minor 3rd keeps the race music urgent without turning it grim.
const LYDIAN = [0, 2, 4, 6, 7, 9, 11];
const DORIAN = [0, 2, 3, 5, 7, 9, 10];
const MIXO = [0, 2, 4, 5, 7, 9, 10];

/**
 * Harmonic rhythm is deliberately slow in the exploration modes (two bars per
 * chord) and twice as fast in a race. `prog` entries are scale degrees; chords
 * are built by stacking scale thirds on top, so every voicing stays in mode.
 */
const MUSIC_MODES = {
  menu: {
    root: 62, scale: LYDIAN, tempo: 66, beatsPerChord: 8,
    prog: [0, 3, 5, 1], padOct: 0, arpOct: 2, swing: 0.06,
  },
  freeroam: {
    root: 62, scale: LYDIAN, tempo: 84, beatsPerChord: 8,
    prog: [0, 4, 1, 5, 3, 0], padOct: 0, arpOct: 2, swing: 0.08,
  },
  race: {
    root: 57, scale: DORIAN, tempo: 132, beatsPerChord: 4,
    prog: [0, 5, 3, 4, 0, 6, 3, 4], padOct: 0, arpOct: 1, swing: 0,
  },
  results: {
    root: 65, scale: MIXO, tempo: 98, beatsPerChord: 4,
    prog: [0, 3, 4, 0, 5, 3, 4, 0], padOct: 0, arpOct: 2, swing: 0.04,
  },
};

/**
 * Arpeggio shapes, as indices into the four-note chord (-1 is a rest). One is
 * chosen per four-bar phrase from the deterministic RNG. A single fixed shape
 * is what makes generative music sound like a loop after ninety seconds; six
 * shapes plus a moving harmony is enough that the ear stops predicting it.
 */
const ARP_SHAPES = [
  [0, 1, 2, 3, 2, 1],
  [0, 2, 1, 3, -1, 2],
  [0, 1, 3, 2, 3, 1, -1, 2],
  [3, 2, 1, 0, 1, 2],
  [0, -1, 2, 3, 1, -1],
  [0, 2, 3, 2, 1, 3, 2, -1],
];

/**
 * Sixteenth-note rhythm masks for the lead. Deliberately sparse: the melody is
 * meant to be a comment over the landscape, not a tune you have to listen to
 * for four hours of free-roam.
 */
const LEAD_RHYTHMS = [
  [0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0],
  [1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0],
  [0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0],
  [1, 0, 0, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 0, 0, 0],
  [0, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 1, 0],
];

/**
 * Melodic contours as scale-degree offsets above the current chord root. Every
 * value stays inside the mode, so in Lydian the line finds the raised fourth on
 * its own — which is exactly the interval doing the emotional work.
 */
const LEAD_CONTOURS = [
  [0, 2, 4, 2, 6, 4, 2, 0],
  [4, 2, 0, 2, 4, 6, 4, 2],
  [0, 4, 2, 6, 4, 2, 0, 2],
  [2, 4, 6, 4, 2, 0, 2, 4],
];

/** Scale degree -> MIDI note, wrapping octaves. */
function degToMidi(root, scale, deg) {
  const oct = Math.floor(deg / scale.length);
  const idx = ((deg % scale.length) + scale.length) % scale.length;
  return root + scale[idx] + oct * 12;
}

/**
 * A 2-operator FM voice. Ratio 3 with a fast-decaying modulation index is the
 * cheapest convincing celesta/glockenspiel there is: inharmonic-ish attack,
 * pure sine tail.
 */
class FMVoice {
  constructor(ctx, out, ratio, sendOut) {
    this.ctx = ctx;
    this.ratio = ratio;
    this.car = ctx.createOscillator();
    this.car.type = 'sine';
    this.mod = ctx.createOscillator();
    this.mod.type = 'sine';
    this.modGain = ctx.createGain();
    this.modGain.gain.value = 0;
    this.amp = ctx.createGain();
    this.amp.gain.value = 0;
    this.mod.connect(this.modGain).connect(this.car.frequency);
    this.car.connect(this.amp).connect(out);
    if (sendOut) {
      this.send = ctx.createGain();
      this.send.gain.value = 0.3;
      this.amp.connect(this.send).connect(sendOut);
    }
    this.car.start(0); this.mod.start(0);
    this.freeAt = 0;
  }

  trigger(t, freq, gain, decay, index) {
    this.car.frequency.setValueAtTime(freq, t);
    this.mod.frequency.setValueAtTime(freq * this.ratio, t);
    // Modulation index collapses in the first ~12% of the note: bright strike,
    // clean sustain.
    this.modGain.gain.cancelScheduledValues(t);
    this.modGain.gain.setValueAtTime(freq * index, t);
    this.modGain.gain.exponentialRampToValueAtTime(Math.max(1, freq * index * 0.02), t + decay * 0.35);
    this.freeAt = env(this.amp.gain, t, gain, 0.004, decay);
    return this.freeAt;
  }
}

/**
 * Detuned two-oscillator voice behind a low-pass. Doubles as the piano
 * (triangle, fast attack), the bass (sawtooth, dark cutoff) and the arpeggio
 * pluck depending on how it is triggered.
 */
class DuoVoice {
  constructor(ctx, out, type, sendOut) {
    this.ctx = ctx;
    this.a = ctx.createOscillator(); this.a.type = type;
    this.b = ctx.createOscillator(); this.b.type = type;
    this.a.detune.value = 5; this.b.detune.value = -6;
    this.sub = ctx.createOscillator(); this.sub.type = 'sine';
    this.subGain = ctx.createGain(); this.subGain.gain.value = 0.5;
    this.flt = ctx.createBiquadFilter();
    this.flt.type = 'lowpass';
    this.flt.frequency.value = 2200;
    this.flt.Q.value = 0.8;
    this.amp = ctx.createGain(); this.amp.gain.value = 0;
    this.a.connect(this.flt); this.b.connect(this.flt);
    this.sub.connect(this.subGain).connect(this.flt);
    this.flt.connect(this.amp).connect(out);
    if (sendOut) {
      this.send = ctx.createGain(); this.send.gain.value = 0.22;
      this.amp.connect(this.send).connect(sendOut);
    }
    this.a.start(0); this.b.start(0); this.sub.start(0);
    this.freeAt = 0;
  }

  trigger(t, freq, gain, attack, decay, cutoff, subLevel = 0.5) {
    this.a.frequency.setValueAtTime(freq, t);
    this.b.frequency.setValueAtTime(freq, t);
    this.sub.frequency.setValueAtTime(freq * 0.5, t);
    this.subGain.gain.setValueAtTime(subLevel, t);
    // Filter follows the amp envelope: a plucked string gets dull as it dies.
    this.flt.frequency.cancelScheduledValues(t);
    this.flt.frequency.setValueAtTime(cutoff, t);
    this.flt.frequency.exponentialRampToValueAtTime(Math.max(140, cutoff * 0.28), t + decay);
    this.freeAt = env(this.amp.gain, t, gain, attack, decay);
    return this.freeAt;
  }
}

/**
 * Four sustained detuned saws behind a slow filter — the string pad. Two banks
 * alternate and crossfade so chord changes glide instead of stepping, which is
 * what makes the bed feel orchestral rather than sequenced.
 */
class PadBank {
  constructor(ctx, out, n, sendOut) {
    this.ctx = ctx;
    this.oscs = [];
    this.flt = ctx.createBiquadFilter();
    this.flt.type = 'lowpass';
    this.flt.frequency.value = 1150;
    this.flt.Q.value = 0.55;
    this.amp = ctx.createGain();
    this.amp.gain.value = 0;
    for (let i = 0; i < n; i++) {
      const a = ctx.createOscillator(); a.type = 'sawtooth';
      const b = ctx.createOscillator(); b.type = 'sawtooth';
      a.detune.value = 4 + i; b.detune.value = -5 - i;
      const g = ctx.createGain(); g.gain.value = 0;
      a.connect(g); b.connect(g); g.connect(this.flt);
      a.start(0); b.start(0);
      this.oscs.push({ a, b, g });
    }
    this.flt.connect(this.amp).connect(out);
    if (sendOut) {
      this.send = ctx.createGain(); this.send.gain.value = 0.42;
      this.amp.connect(this.send).connect(sendOut);
    }
    // Slow filter drift keeps a sustained pad from going static.
    this.lfo = ctx.createOscillator();
    this.lfo.type = 'sine';
    this.lfo.frequency.value = 0.07;
    this.lfoGain = ctx.createGain();
    this.lfoGain.gain.value = 230;
    this.lfo.connect(this.lfoGain).connect(this.flt.frequency);
    this.lfo.start(0);
  }

  setChord(t, freqs) {
    for (let i = 0; i < this.oscs.length; i++) {
      const o = this.oscs[i];
      const f = freqs[i % freqs.length] * (i >= freqs.length ? 2 : 1);
      o.a.frequency.setValueAtTime(f, t);
      o.b.frequency.setValueAtTime(f, t);
      o.g.gain.setTargetAtTime(0.19, t, 0.05);
    }
  }

  fade(t, to, seconds) {
    this.amp.gain.cancelScheduledValues(t);
    this.amp.gain.setTargetAtTime(to, t, Math.max(0.05, seconds / 3));
  }
}

/** Kick: pitch-swept sine plus a click. Nothing else is needed. */
class Kick {
  constructor(ctx, out) {
    this.osc = ctx.createOscillator(); this.osc.type = 'sine';
    this.amp = ctx.createGain(); this.amp.gain.value = 0;
    this.osc.connect(this.amp).connect(out);
    this.osc.start(0);
    this.click = ctx.createOscillator(); this.click.type = 'triangle';
    this.click.frequency.value = 1400;
    this.clickAmp = ctx.createGain(); this.clickAmp.gain.value = 0;
    this.click.connect(this.clickAmp).connect(out);
    this.click.start(0);
  }
  trigger(t, g) {
    sweep(this.osc.frequency, t, 132, 44, 0.075);
    env(this.amp.gain, t, g, 0.003, 0.24);
    env(this.clickAmp.gain, t, g * 0.10, 0.0008, 0.012);
  }
}

class Snare {
  constructor(ctx, src, out) {
    this.bp = ctx.createBiquadFilter(); this.bp.type = 'bandpass';
    this.bp.frequency.value = 1850; this.bp.Q.value = 0.9;
    this.hp = ctx.createBiquadFilter(); this.hp.type = 'highpass';
    this.hp.frequency.value = 420;
    this.amp = ctx.createGain(); this.amp.gain.value = 0;
    src.connect(this.bp).connect(this.hp).connect(this.amp).connect(out);
    // The shell tone is what stops a snare sounding like a burst of static.
    this.tone = ctx.createOscillator(); this.tone.type = 'triangle';
    this.tone.frequency.value = 196;
    this.toneAmp = ctx.createGain(); this.toneAmp.gain.value = 0;
    this.tone.connect(this.toneAmp).connect(out);
    this.tone.start(0);
  }
  trigger(t, g) {
    env(this.amp.gain, t, g, 0.002, 0.135);
    sweep(this.tone.frequency, t, 235, 165, 0.06);
    env(this.toneAmp.gain, t, g * 0.32, 0.002, 0.075);
  }
}

class Hat {
  constructor(ctx, src, out) {
    this.hp = ctx.createBiquadFilter(); this.hp.type = 'highpass';
    this.hp.frequency.value = 7200;
    this.bp = ctx.createBiquadFilter(); this.bp.type = 'bandpass';
    this.bp.frequency.value = 10500; this.bp.Q.value = 0.8;
    this.amp = ctx.createGain(); this.amp.gain.value = 0;
    src.connect(this.hp).connect(this.bp).connect(this.amp).connect(out);
  }
  trigger(t, g, open) {
    env(this.amp.gain, t, g, 0.0012, open ? 0.16 : 0.032);
  }
}

/**
 * The generative bed. A lookahead scheduler walks a 16th-note grid and hands
 * absolute AudioContext times to the voices, so timing is sample-accurate and
 * completely immune to frame-rate hitches — which matters, because this game
 * will hitch when a building falls over.
 */
class MusicDirector {
  constructor(eng) {
    const ctx = eng.ctx;
    this.eng = eng;
    this.ctx = ctx;
    this.rng = makeRng('sunsetrunners-music');
    this.playing = false;
    this.intensity = 0;
    this._intensityTarget = 0;
    this.modeName = 'freeroam';
    this.mode = MUSIC_MODES.freeroam;
    this._next = 0;
    this._step = 0;
    this._chordIdx = -1;
    this._padFlip = 0;
    this._arpPos = 0;
    this._chord = [0, 2, 4, 6];

    const out = eng.musicBus;
    const send = eng.reverbSend;

    // Layer gains — `setIntensity` crossfades these, it never restarts anything.
    this.gPad = ctx.createGain(); this.gPad.gain.value = 1;
    this.gArp = ctx.createGain(); this.gArp.gain.value = 1;
    this.gLead = ctx.createGain(); this.gLead.gain.value = 1;
    this.gPiano = ctx.createGain(); this.gPiano.gain.value = 1;
    this.gBass = ctx.createGain(); this.gBass.gain.value = 0;
    this.gDrums = ctx.createGain(); this.gDrums.gain.value = 0;
    this.layers = [this.gPad, this.gArp, this.gLead, this.gPiano, this.gBass, this.gDrums];
    for (const g of this.layers) g.connect(out);

    this.padA = new PadBank(ctx, this.gPad, 4, send);
    this.padB = new PadBank(ctx, this.gPad, 4, send);
    this.celesta = [];
    for (let i = 0; i < 6; i++) this.celesta.push(new FMVoice(ctx, this.gArp, 3.0, send));
    // Ratio 2 with a long tail is a glassy, almost-vibraphone tone — it sits an
    // octave above the arpeggio without fighting it for the same timbral space.
    this.lead = [];
    for (let i = 0; i < 3; i++) this.lead.push(new FMVoice(ctx, this.gLead, 2.0, send));
    this.piano = [];
    for (let i = 0; i < 5; i++) this.piano.push(new DuoVoice(ctx, this.gPiano, 'triangle', send));
    this.bass = new DuoVoice(ctx, this.gBass, 'sawtooth', null);
    this.kick = new Kick(ctx, this.gDrums);
    this.snare = [new Snare(ctx, eng.whiteSrcB, this.gDrums), new Snare(ctx, eng.whiteSrcB, this.gDrums)];
    this.hat = [new Hat(ctx, eng.whiteSrcB, this.gDrums), new Hat(ctx, eng.whiteSrcB, this.gDrums),
      new Hat(ctx, eng.whiteSrcB, this.gDrums)];
    this._celIdx = 0; this._pianoIdx = 0; this._snIdx = 0; this._hatIdx = 0;
    this._leadIdx = 0;
    this._arpShape = ARP_SHAPES[0];
    this._leadRhythm = LEAD_RHYTHMS[0];
    this._leadContour = LEAD_CONTOURS[0];
    this._leadPos = 0;
    this._leadOct = 1;

    this.masterFade = ctx.createGain();
    this.masterFade.gain.value = 0;
    // Programme normalisation for the bed, measured the same way as the SFX
    // trims. It is also intensity-dependent: adding a kick, a bass line and
    // 16th-note arpeggios makes the arrangement ~7 dB hotter, and if you let
    // that through, "more intense" just means "louder" and the whole mix
    // ducks around it. Intensity should buy density and motion, not volume,
    // so the bed pulls back as the groove arrives.
    this.trim = ctx.createGain();
    this.trim.gain.value = 0.39;
    // Route the layer gains through the fade by reconnecting: simpler to fade
    // the music bus input than to insert a node per layer.
    for (const g of this.layers) {
      try { g.disconnect(out); } catch { /* not connected yet */ }
      g.connect(this.masterFade);
    }
    this.masterFade.connect(this.trim).connect(out);
  }

  get _now() { return this.eng.offline ? this.eng._clock : this.ctx.currentTime; }

  start() {
    if (this.playing) return;
    this.playing = true;
    const t = this._now;
    this._next = t + 0.06;
    this._step = 0;
    this._chordIdx = -1;
    this.masterFade.gain.cancelScheduledValues(t);
    this.masterFade.gain.setValueAtTime(Math.max(EPS, this.masterFade.gain.value), t);
    this.masterFade.gain.setTargetAtTime(1, t, 0.5);
  }

  stop() {
    if (!this.playing) return;
    const t = this._now;
    this.masterFade.gain.cancelScheduledValues(t);
    this.masterFade.gain.setTargetAtTime(0, t, 0.35);
    this.playing = false;
    this.padA.fade(t, 0, 1.2);
    this.padB.fade(t, 0, 1.2);
  }

  setIntensity(v) {
    this._intensityTarget = clamp01(v);
  }

  /** Switch modes on the next chord boundary if we can, immediately if not. */
  setMode(name) {
    const m = MUSIC_MODES[name];
    if (!m || name === this.modeName) return;
    this.modeName = name;
    this.mode = m;
    const t = this._now;
    this._step = 0;
    this._chordIdx = -1;
    this._next = Math.max(this._next, t + 0.05);
    // Results and menu want the pads to breathe; race wants them out of the way.
    this.gPad.gain.setTargetAtTime(name === 'race' ? 0.62 : 1.0, t, 0.6);
  }

  update(dt) {
    if (!this.playing) return;
    const t = this._now;
    this.intensity = damp(this.intensity, this._intensityTarget, 1.4, dt);

    const i = this.intensity;
    this.trim.gain.setTargetAtTime(0.39 * lerp(1.0, 0.45, i), t, 0.4);
    // Layer gates. Each has a soft knee so a layer creeps in rather than
    // punching in at a threshold.
    this.gBass.gain.setTargetAtTime(clamp01((i - 0.22) / 0.3) * 0.44, t, 0.35);
    this.gDrums.gain.setTargetAtTime(clamp01((i - 0.3) / 0.32) * 0.47, t, 0.35);
    this.gArp.gain.setTargetAtTime(0.55 + 0.45 * i, t, 0.35);
    this.gPiano.gain.setTargetAtTime(lerp(1.0, 0.55, i), t, 0.35);
    // The melody is the wistful layer. It survives into a race — pulling it out
    // entirely would make the two modes sound like different soundtracks — but
    // it steps back so the groove has the front of the mix.
    this.gLead.gain.setTargetAtTime(lerp(1.0, 0.42, i), t, 0.35);

    const stepDur = 60 / this.mode.tempo / 4;
    // Schedule ~0.22 s ahead. Long enough to survive a dropped frame, short
    // enough that setIntensity still feels responsive.
    let guard = 0;
    while (this._next < t + 0.22 && guard++ < 256) {
      this._schedule(this._next, this._step, stepDur);
      this._step++;
      this._next += stepDur;
    }
  }

  _chordFreqs(deg, baseOct) {
    const m = this.mode;
    const out = this._chord;
    // Stack scale thirds: root, third, fifth, seventh — always diatonic.
    for (let k = 0; k < 4; k++) {
      out[k] = mtof(degToMidi(m.root + baseOct * 12, m.scale, deg + k * 2));
    }
    return out;
  }

  _schedule(t, step, stepDur) {
    const m = this.mode;
    const s16 = step % 16;
    const beat = Math.floor(step / 4);
    const chordIdx = Math.floor(beat / m.beatsPerChord) % m.prog.length;
    const i = this.intensity;
    // Swing: push the off-8ths late. Subtle here — this is not a jazz record.
    const swung = t + (s16 % 2 === 1 ? stepDur * m.swing : 0);

    if (chordIdx !== this._chordIdx) {
      this._chordIdx = chordIdx;
      const deg = m.prog[chordIdx];
      const freqs = this._chordFreqs(deg, m.padOct);
      const front = this._padFlip ? this.padB : this.padA;
      const back = this._padFlip ? this.padA : this.padB;
      front.setChord(t, freqs);
      front.fade(t, 0.34, 1.4);
      back.fade(t, 0, 1.4);
      this._padFlip ^= 1;

      // Piano states the chord softly on the change — root, fifth, tenth.
      const pf = this._chordFreqs(deg, m.padOct);
      const notes = [pf[0] * 0.5, pf[2] * 0.5, pf[1]];
      for (let k = 0; k < notes.length; k++) {
        const v = this.piano[this._pianoIdx++ % this.piano.length];
        v.trigger(t + k * 0.028, notes[k], 0.17 - k * 0.02, 0.01,
          1.9 - k * 0.25, 2300, 0.35);
      }
      this._arpPos = 0;
    }

    const deg = m.prog[chordIdx];
    const chord = this._chordFreqs(deg, m.arpOct);

    // ---- four-bar phrase: re-draw the figuration ---------------------------
    // Everything above this line is harmony, which moves slowly; everything
    // below is figuration, which has to keep changing or the bed turns into
    // wallpaper. Re-picking on a musical boundary means it never sounds like a
    // glitch — it sounds like the next phrase.
    if (step % 64 === 0) {
      this._arpShape = this.rng.pick(ARP_SHAPES);
      this._leadRhythm = this.rng.pick(LEAD_RHYTHMS);
      this._leadContour = this.rng.pick(LEAD_CONTOURS);
      this._leadOct = this.rng.chance(0.3) ? 2 : 1;
    }

    // ---- celesta arpeggio: 8ths at rest, 16ths when the race is on --------
    const arpEvery = i > 0.6 ? 1 : 2;
    if (step % arpEvery === 0) {
      const shape = this._arpShape;
      const p = shape[this._arpPos % shape.length];
      this._arpPos++;
      if (p >= 0) {
        const oct = (this._arpPos % 12 >= 6) ? 2 : 1;
        const v = this.celesta[this._celIdx++ % this.celesta.length];
        const g = (0.075 + 0.055 * i) * (p === 0 ? 1.25 : 1);
        v.trigger(swung, chord[p] * oct, g, 1.05, 1.9 + 0.9 * i);
      }
    }

    // ---- lead line ---------------------------------------------------------
    // Contour degrees are measured from the chord root and resolved through the
    // mode, so the melody is diatonic by construction and cannot collide with
    // the harmony no matter which shape the phrase drew.
    if (this._leadRhythm[s16]) {
      const off = this._leadContour[this._leadPos % this._leadContour.length];
      this._leadPos++;
      // One octave above the arpeggio, occasionally two. Any higher and the
      // bell partials sit on top of the hi-hats, which both muddles the race
      // mix and makes the exploration bed sound like a music box.
      const midi = degToMidi(m.root + (m.arpOct + this._leadOct - 1) * 12, m.scale, deg + off);
      const v = this.lead[this._leadIdx++ % this.lead.length];
      // Slight humanisation: a lead played dead on the grid sounds sequenced.
      const nudge = (this._leadPos % 3 === 0) ? stepDur * 0.05 : 0;
      v.trigger(swung + nudge, mtof(midi), 0.085, 2.6, 1.4);
    }

    // ---- bass -------------------------------------------------------------
    if (i > 0.2) {
      const hit = (s16 === 0) || (s16 === 6) || (s16 === 10 && i > 0.6) || (s16 === 14 && i > 0.8);
      if (hit) {
        const rootF = mtof(degToMidi(m.root - 24, m.scale, deg));
        const f = s16 === 10 ? rootF * 1.5 : rootF;
        this.bass.trigger(t, f, 0.44, 0.008, s16 === 0 ? 0.42 : 0.2, 620, 0.8);
      }
    }

    // ---- drums ------------------------------------------------------------
    if (i > 0.28) {
      if (s16 === 0 || s16 === 8) this.kick.trigger(t, 0.44);
      if (s16 === 11 && i > 0.66) this.kick.trigger(t, 0.33);
      if (s16 === 4 || s16 === 12) {
        this.snare[this._snIdx++ % 2].trigger(t, 0.36 * (0.6 + 0.4 * i));
      }
      if (s16 === 14 && i > 0.82) this.snare[this._snIdx++ % 2].trigger(t, 0.2);
      const hatEvery = i > 0.76 ? 1 : 2;
      if (s16 % hatEvery === 0) {
        const accent = s16 % 4 === 0 ? 1 : 0.55;
        // Hats carry the top end of the groove. They have to scale harder than
        // the kick with intensity, or "more intense" just means "more bass" and
        // the whole arrangement gets duller as the race gets faster.
        this.hat[this._hatIdx++ % 3].trigger(swung, 0.15 * accent * (0.35 + 0.85 * i), s16 === 6);
      }
      // A wide open hat on the last 16th of the bar: the lift into the next bar.
      if (s16 === 15 && i > 0.7) {
        this.hat[this._hatIdx++ % 3].trigger(swung, 0.13 * i, true);
      }
    }
  }
}

// ---------------------------------------------------------------------------
// SFX compositions
// ---------------------------------------------------------------------------

/**
 * Every one-shot is assembled from the two pooled primitives. The recurring
 * recipe for anything physical is three parts:
 *
 *   transient  — a very short bright noise click that tells you *when*
 *   body       — a pitched resonance that tells you *what* (mass and material)
 *   air        — a decaying filtered noise tail that tells you *where*
 *
 * Drop any one of the three and the sound stops reading as an object.
 * Target peak for each entry is roughly 0.6–1.3 so that the master soft-clip
 * lands everything in the same −6…−1 dBFS window without further mixing.
 */
const SFX = {
  // --- collisions --------------------------------------------------------
  impactLight(A, t, o) {
    const s = o.severity ?? 0.45;
    A.nv(t, { f1: 2600, f1b: 700, q1: 0.9, f2: 1800, q2: 1.2, g2: 6,
      gain: 0.55 * (0.7 + s), attack: 0.001, decay: 0.075, send: 0.05 }, o);
    A.tv(t, { type: 'triangle', f0: 205, f1: 138, glide: 0.1,
      gain: 0.36, attack: 0.002, decay: 0.14, flt: 1600 }, o);
    A.nv(t, { f1: 6200, q1: 0.7, type1: 'highpass', f2: 8000, g2: 3,
      gain: 0.3, attack: 0.0008, decay: 0.018 }, o);
  },
  impactMedium(A, t, o) {
    A.nv(t, { f1: 2100, f1b: 380, q1: 0.8, f2: 900, q2: 1.1, g2: 8,
      gain: 0.72, attack: 0.0012, decay: 0.16, send: 0.09 }, o);
    A.tv(t, { type: 'triangle', f0: 132, f1: 82, glide: 0.2,
      gain: 0.5, attack: 0.002, decay: 0.3, flt: 1100 }, o);
    A.tv(t, { type: 'sine', f0: 300, f1: 214, glide: 0.12,
      gain: 0.2, attack: 0.002, decay: 0.17 }, o);
    A.nv(t, { f1: 5200, q1: 0.6, type1: 'highpass', gain: 0.34,
      attack: 0.0008, decay: 0.026 }, o);
  },
  impactHeavy(A, t, o) {
    A.nv(t, { f1: 1500, f1b: 190, q1: 0.7, f2: 520, q2: 0.9, g2: 10,
      gain: 0.82, attack: 0.0015, decay: 0.34, send: 0.16 }, o);
    // Two body modes an octave-ish apart: big things ring in more than one way.
    A.tv(t, { type: 'sine', f0: 88, f1: 46, glide: 0.35,
      gain: 0.62, attack: 0.003, decay: 0.55, flt: 700 }, o);
    A.tv(t, { type: 'triangle', f0: 196, f1: 124, glide: 0.2,
      gain: 0.3, attack: 0.002, decay: 0.28, flt: 1300 }, o);
    A.nv(t, { f1: 4200, q1: 0.5, type1: 'highpass', gain: 0.42,
      attack: 0.001, decay: 0.04 }, o);
    A.nv(t + 0.05, { f1: 700, q1: 0.6, f2: 260, q2: 1.4, g2: 7,
      gain: 0.3, attack: 0.008, decay: 0.4, send: 0.2 }, o);
  },
  crunch(A, t, o) {
    // Three staggered metallic impacts read as folding sheet metal; one does
    // not. The stagger is deliberately uneven.
    const off = [0, 0.026, 0.071];
    const amp = [1, 0.72, 0.55];
    for (let i = 0; i < 3; i++) {
      A.nv(t + off[i], { f1: 2300 - i * 500, f1b: 480, q1: 1.4,
        f2: 1250 + i * 620, q2: 4.5, g2: 11,
        gain: 0.6 * amp[i], attack: 0.0012, decay: 0.11 + i * 0.05, send: 0.1 }, o);
      A.tv(t + off[i], { type: 'square', f0: 172 + i * 61, f1: 118 + i * 40,
        glide: 0.13, gain: 0.16 * amp[i], attack: 0.002, decay: 0.16, flt: 2400 }, o);
    }
    A.tv(t, { type: 'sine', f0: 74, f1: 44, glide: 0.24, gain: 0.4,
      attack: 0.003, decay: 0.34, flt: 600 }, o);
  },
  glass(A, t, o) {
    // A pane failing is dozens of tiny partials, each a short high sine, with
    // one broadband crack underneath. Random detune keeps it from sounding
    // like a chord.
    const r = A.rng;
    A.nv(t, { f1: 3600, q1: 0.5, type1: 'highpass', f2: 5200, q2: 0.8, g2: 5,
      gain: 0.5, attack: 0.0008, decay: 0.12, send: 0.18 }, o);
    for (let i = 0; i < 12; i++) {
      const d = r.range(0, 0.17);
      A.tv(t + d, { type: 'sine', f0: r.range(2400, 7600),
        f1: r.range(2200, 7000), glide: 0.06,
        gain: r.range(0.06, 0.15) * (1 - d * 2.6),
        attack: 0.0008, decay: r.range(0.05, 0.19), send: 0.25 }, o);
    }
    A.nv(t + 0.09, { f1: 2400, q1: 0.4, type1: 'highpass',
      gain: 0.2, attack: 0.01, decay: 0.4, send: 0.3 }, o);
    // The frame the pane was mounted in: without it, breaking glass floats
    // with no sense of scale.
    A.tv(t, { type: 'triangle', f0: 155, f1: 104, glide: 0.13, gain: 0.24,
      attack: 0.002, decay: 0.19, flt: 1100 }, o);
    A.nv(t + 0.02, { f1: 620, q1: 1.3, f2: 300, q2: 2.0, g2: 7,
      gain: 0.2, attack: 0.004, decay: 0.14 }, o);
  },
  woodBreak(A, t, o) {
    // A cluster of detuned decaying square blips — the sound of fibres letting
    // go one after another over about 90 ms.
    const r = A.rng;
    for (let i = 0; i < 5; i++) {
      A.tv(t + r.range(0, 0.09), { type: 'square', f0: r.range(150, 360),
        f1: r.range(90, 200), glide: 0.08, gain: r.range(0.14, 0.26),
        attack: 0.0012, decay: r.range(0.055, 0.15), flt: r.range(1400, 3200),
        fltQ: 2.4 }, o);
    }
    A.nv(t, { f1: 820, q1: 1.1, f2: 380, q2: 2.0, g2: 9,
      gain: 0.55, attack: 0.001, decay: 0.13, send: 0.08 }, o);
    A.nv(t + 0.11, { f1: 2600, q1: 0.6, type1: 'highpass',
      gain: 0.16, attack: 0.006, decay: 0.22 }, o);
  },
  landing(A, t, o) {
    const hard = o.hard ?? 0.7;
    // Suspension bottoming out, tyre chirp, then a body creak.
    A.tv(t, { type: 'triangle', f0: 76, f1: 41, glide: 0.16,
      gain: 0.6 * (0.5 + hard), attack: 0.004, decay: 0.28, flt: 620 }, o);
    A.nv(t, { f1: 1500, f1b: 620, q1: 1.6, f2: 2600, q2: 1.4, g2: 5,
      gain: 0.4 * (0.4 + hard), attack: 0.003, decay: 0.13 }, o);
    A.nv(t + 0.03, { f1: 420, q1: 2.2, f2: 260, q2: 3.2, g2: 8,
      gain: 0.22, attack: 0.01, decay: 0.26, send: 0.1 }, o);
  },

  // --- motion ------------------------------------------------------------
  whoosh(A, t, o) {
    // Bell-shaped band sweep: rises as the object approaches, falls as it goes.
    A.nv(t, { f1: 320, f1b: 2300, q1: 1.5, sweepTime: 0.2,
      f2: 1400, q2: 0.9, g2: 5, gain: 0.5, attack: 0.09, decay: 0.16 }, o);
    A.nv(t + 0.18, { f1: 2300, f1b: 420, q1: 1.3, sweepTime: 0.3,
      f2: 900, q2: 0.9, g2: 4, gain: 0.34, attack: 0.02, decay: 0.28, send: 0.1 }, o);
  },
  boostIgnite(A, t, o) {
    // Ignition thump, then an upward-sweeping roar, then the metal tail.
    A.tv(t, { type: 'sine', f0: 140, f1: 52, glide: 0.18, gain: 0.5,
      attack: 0.002, decay: 0.26, flt: 900 }, o);
    A.nv(t, { f1: 420, f1b: 5200, q1: 0.7, sweepTime: 0.34,
      f2: 2400, q2: 0.8, g2: 6, gain: 0.62, attack: 0.012, decay: 0.4, send: 0.14 }, o);
    A.tv(t + 0.02, { type: 'sawtooth', f0: 220, f1: 900, glide: 0.3,
      gain: 0.16, attack: 0.01, decay: 0.34, flt: 3200, fltQ: 3 }, o);
  },
  seagull(A, t, o) {
    // Two descending cries with a fast pitch wobble, through a vocal-ish
    // formant peak.
    for (let k = 0; k < 2; k++) {
      const d = k * 0.34;
      A.tv(t + d, { type: 'sawtooth', f0: 1450 - k * 90, f1: 830 - k * 60,
        glide: 0.2, gain: 0.24, attack: 0.02, decay: 0.24,
        fltType: 'bandpass', flt: 1800, fltQ: 3.5, send: 0.3 }, o);
      A.nv(t + d, { f1: 2600, q1: 2.4, f2: 3800, q2: 2, g2: 4,
        gain: 0.09, attack: 0.03, decay: 0.2 }, o);
    }
  },

  // --- UI / events -------------------------------------------------------
  countdownBeep(A, t, o) {
    A.tv(t, { type: 'sine', f0: 660, gain: 0.42, attack: 0.008,
      decay: 0.16, hold: 0.05, send: 0.2 }, o);
    A.tv(t, { type: 'sine', f0: 1320, gain: 0.12, attack: 0.008,
      decay: 0.12, send: 0.2 }, o);
    A.tv(t, { type: 'sine', f0: 3300, gain: 0.045, attack: 0.004, decay: 0.07 }, o);
    // Body mode two octaves down gives the beep weight on small speakers.
    A.tv(t, { type: 'triangle', f0: 165, gain: 0.13, attack: 0.006,
      decay: 0.13, flt: 900 }, o);
    // Mallet contact.
    A.nv(t, { f1: 3800, q1: 0.6, type1: 'highpass', f2: 6400, q2: 1.2, g2: 4,
      gain: 0.11, attack: 0.0008, decay: 0.012 }, o);
  },
  countdownGo(A, t, o) {
    A.tv(t, { type: 'sine', f0: 880, gain: 0.42, attack: 0.006,
      decay: 0.34, hold: 0.05, send: 0.3 }, o);
    A.tv(t, { type: 'sine', f0: 1320, gain: 0.26, attack: 0.006,
      decay: 0.42, send: 0.3 }, o);
    A.tv(t, { type: 'triangle', f0: 1760, gain: 0.14, attack: 0.006,
      decay: 0.5, send: 0.35 }, o);
    A.tv(t, { type: 'sine', f0: 110, f1: 62, glide: 0.2, gain: 0.4,
      attack: 0.004, decay: 0.3, flt: 700 }, o);
    A.nv(t, { f1: 5200, q1: 0.5, type1: 'highpass', gain: 0.28,
      attack: 0.002, decay: 0.22, send: 0.3 }, o);
  },
  checkpoint(A, t, o) {
    // Perfect fifth, struck twice. Reads as "yes" in any language.
    const f = 784;
    A.tv(t, { type: 'sine', f0: f, gain: 0.34, attack: 0.004, decay: 0.42, send: 0.35 }, o);
    A.tv(t, { type: 'sine', f0: f * 2.005, gain: 0.1, attack: 0.004, decay: 0.3, send: 0.35 }, o);
    A.tv(t, { type: 'sine', f0: f * 4.02, gain: 0.035, attack: 0.003, decay: 0.14 }, o);
    A.tv(t + 0.1, { type: 'sine', f0: f * 1.5, gain: 0.3, attack: 0.004, decay: 0.6, send: 0.4 }, o);
    A.tv(t + 0.1, { type: 'sine', f0: f * 3.01, gain: 0.07, attack: 0.004, decay: 0.4, send: 0.4 }, o);
    // Low body + strike so the gate reads as a physical object being passed.
    A.tv(t, { type: 'triangle', f0: 196, gain: 0.14, attack: 0.005,
      decay: 0.26, flt: 900 }, o);
    A.nv(t, { f1: 4200, q1: 0.55, type1: 'highpass', f2: 7000, q2: 1.1, g2: 4,
      gain: 0.13, attack: 0.0008, decay: 0.016 }, o);
  },
  lapChime(A, t, o) {
    // A major triad arpeggiated upward with long, bell-like decays.
    const base = 659.25;
    const mul = [1, 1.26, 1.5, 2];
    for (let i = 0; i < 4; i++) {
      A.tv(t + i * 0.085, { type: 'sine', f0: base * mul[i],
        gain: 0.3 - i * 0.03, attack: 0.005, decay: 1.0 + i * 0.25, send: 0.45 }, o);
      // 2.76 is the first inharmonic mode of a struck bar — it is what makes a
      // bell a bell rather than a flute.
      A.tv(t + i * 0.085, { type: 'sine', f0: base * mul[i] * 2.76,
        gain: 0.05, attack: 0.004, decay: 0.35, send: 0.45 }, o);
      A.nv(t + i * 0.085, { f1: 5000, q1: 0.6, type1: 'highpass', f2: 8000,
        q2: 1.1, g2: 3, gain: 0.085, attack: 0.0008, decay: 0.014 }, o);
    }
    // A low resonance under the arpeggio so the lap bell has a body.
    A.tv(t, { type: 'triangle', f0: base * 0.25, gain: 0.14, attack: 0.006,
      decay: 0.7, flt: 800, send: 0.35 }, o);
  },
  takedown(A, t, o) {
    // Sub drop for the weight, metal for the violence, a stab for the drama.
    A.tv(t, { type: 'sine', f0: 96, f1: 34, glide: 0.5, gain: 0.72,
      attack: 0.004, decay: 0.75, flt: 600 }, o);
    A.nv(t, { f1: 1800, f1b: 300, q1: 0.9, f2: 760, q2: 3.2, g2: 12,
      gain: 0.6, attack: 0.0015, decay: 0.4, send: 0.24 }, o);
    for (let i = 0; i < 2; i++) {
      A.tv(t + 0.01 * i, { type: 'sawtooth', f0: 233 * (i ? 1.5 : 1),
        f1: 216 * (i ? 1.5 : 1), glide: 0.4, gain: 0.2, attack: 0.006,
        decay: 0.42, flt: 2600, fltQ: 2, send: 0.3 }, o);
    }
    A.nv(t + 0.12, { f1: 3200, q1: 0.5, type1: 'highpass', gain: 0.18,
      attack: 0.02, decay: 0.55, send: 0.4 }, o);
  },
  powerplayArm(A, t, o) {
    // A slow riser with tremolo — the telegraph. Deliberately uneasy.
    A.tv(t, { type: 'sine', f0: 196, f1: 880, glide: 0.75, gain: 0.3,
      attack: 0.14, decay: 0.55, hold: 0.1, send: 0.35 }, o);
    A.tv(t, { type: 'triangle', f0: 294, f1: 1320, glide: 0.75, gain: 0.12,
      attack: 0.2, decay: 0.5, send: 0.35 }, o);
    A.nv(t, { f1: 900, f1b: 4600, q1: 1.2, sweepTime: 0.8,
      gain: 0.22, attack: 0.25, decay: 0.4, send: 0.3 }, o);
  },
  powerplayFire(A, t, o) {
    const r = A.rng;
    A.tv(t, { type: 'sine', f0: 128, f1: 28, glide: 0.7, gain: 0.8,
      attack: 0.004, decay: 1.0, flt: 500 }, o);
    A.nv(t, { f1: 3400, f1b: 180, q1: 0.5, sweepTime: 0.6,
      f2: 640, q2: 1.1, g2: 9, gain: 0.7, attack: 0.003, decay: 0.85, send: 0.3 }, o);
    // Debris: pitched metal fragments scattered over half a second.
    for (let i = 0; i < 6; i++) {
      A.tv(t + r.range(0.06, 0.5), { type: 'square', f0: r.range(320, 1400),
        f1: r.range(220, 900), glide: 0.1, gain: r.range(0.07, 0.15),
        attack: 0.001, decay: r.range(0.07, 0.2), flt: 4200, fltQ: 3, send: 0.3 }, o);
    }
  },
  uiMove(A, t, o) {
    A.tv(t, { type: 'sine', f0: 1180, gain: 0.3, attack: 0.003, decay: 0.055 }, o);
    A.tv(t, { type: 'sine', f0: 2360, gain: 0.08, attack: 0.002, decay: 0.03 }, o);
    // A paper-tap body and a tiny tick: the difference between a menu cursor
    // that feels like an object and one that feels like a test tone.
    A.tv(t, { type: 'triangle', f0: 295, gain: 0.1, attack: 0.002,
      decay: 0.05, flt: 1200 }, o);
    A.nv(t, { f1: 5200, q1: 0.6, type1: 'highpass', f2: 8800, q2: 1.0, g2: 3,
      gain: 0.1, attack: 0.0006, decay: 0.009 }, o);
  },
  uiConfirm(A, t, o) {
    A.tv(t, { type: 'sine', f0: 880, gain: 0.34, attack: 0.004, decay: 0.11, send: 0.15 }, o);
    A.tv(t + 0.055, { type: 'sine', f0: 1320, gain: 0.3, attack: 0.004, decay: 0.24, send: 0.2 }, o);
    A.tv(t + 0.055, { type: 'sine', f0: 2640, gain: 0.07, attack: 0.004, decay: 0.16 }, o);
    A.tv(t + 0.055, { type: 'sine', f0: 5280, gain: 0.03, attack: 0.003, decay: 0.08 }, o);
    A.tv(t, { type: 'triangle', f0: 220, gain: 0.13, attack: 0.005,
      decay: 0.2, flt: 1000 }, o);
    A.nv(t, { f1: 4600, q1: 0.6, type1: 'highpass', f2: 7600, q2: 1.1, g2: 4,
      gain: 0.12, attack: 0.0008, decay: 0.014 }, o);
  },
  uiBack(A, t, o) {
    A.tv(t, { type: 'sine', f0: 740, gain: 0.32, attack: 0.004, decay: 0.1 }, o);
    A.tv(t + 0.05, { type: 'sine', f0: 494, gain: 0.28, attack: 0.004, decay: 0.2, send: 0.15 }, o);
    A.tv(t + 0.05, { type: 'sine', f0: 1482, gain: 0.05, attack: 0.003, decay: 0.1 }, o);
    A.tv(t, { type: 'triangle', f0: 185, gain: 0.11, attack: 0.005, decay: 0.16, flt: 900 }, o);
    A.nv(t, { f1: 4000, q1: 0.6, type1: 'highpass', gain: 0.1, attack: 0.0008, decay: 0.012 }, o);
  },
  horn(A, t, o) {
    // Two pipes a major third apart, slightly detuned and low-passed: a warm
    // town-car horn rather than an air raid.
    const dur = o.duration ?? 0.42;
    for (const [f, g] of [[392, 0.3], [494, 0.26], [784, 0.09], [988, 0.07]]) {
      A.tv(t, { type: 'sawtooth', f0: f, f1: f * 0.995, glide: dur,
        gain: g, attack: 0.02, decay: 0.12, hold: dur,
        flt: 2600, fltQ: 1.2, send: 0.12 }, o);
    }
  },
};

/** Continuous beds, described declaratively; built once in the constructor. */
const LOOP_SPECS = {
  skid: {
    src: 'pink', type1: 'bandpass', f1: 1250, q1: 1.15,
    type2: 'peaking', f2: 2900, q2: 1.6, g2: 8, send: 0.05,
    tone: { type: 'sawtooth', f: 1250 },
    // Slip angle brightens the band and brings the squeal tone up with it.
    shape: (v, t, p) => {
      v.f1.frequency.setTargetAtTime(lerp(820, 2500, p), t, 0.09);
      v.f2.frequency.setTargetAtTime(lerp(2100, 4200, p), t, 0.09);
      v.tone.frequency.setTargetAtTime(lerp(900, 2000, p), t, 0.09);
      v.toneFlt.frequency.setTargetAtTime(lerp(900, 2000, p), t, 0.09);
      v.toneAmp.gain.setTargetAtTime(0.1 * p * p, t, 0.12);
    },
  },
  gravel: {
    src: 'brown', type1: 'bandpass', f1: 900, q1: 0.65,
    type2: 'peaking', f2: 2200, q2: 0.9, g2: 5, send: 0.04,
    shape: (v, t, p) => {
      v.f1.frequency.setTargetAtTime(lerp(560, 1700, p), t, 0.1);
    },
  },
  metalScrape: {
    src: 'white', type1: 'bandpass', f1: 3200, q1: 5.5,
    type2: 'peaking', f2: 5200, q2: 4.0, g2: 12, send: 0.12,
    tone: { type: 'sawtooth', f: 2400 },
    shape: (v, t, p) => {
      v.f1.frequency.setTargetAtTime(lerp(1900, 5600, p), t, 0.05);
      v.tone.frequency.setTargetAtTime(lerp(1500, 3400, p), t, 0.05);
      v.toneFlt.frequency.setTargetAtTime(lerp(1500, 3400, p), t, 0.05);
      v.toneAmp.gain.setTargetAtTime(0.07 * p, t, 0.08);
    },
  },
  boostLoop: {
    src: 'brown', type1: 'lowpass', f1: 420, q1: 0.9,
    type2: 'peaking', f2: 140, q2: 1.1, g2: 10, send: 0.06,
    tone: { type: 'triangle', f: 58 },
    shape: (v, t, p) => {
      v.f1.frequency.setTargetAtTime(lerp(320, 900, p), t, 0.12);
      v.toneAmp.gain.setTargetAtTime(0.22 * p, t, 0.12);
    },
  },
  airTime: {
    src: 'pink', type1: 'lowpass', f1: 1100, q1: 0.7,
    type2: 'highpass', f2: 220, q2: 0.6, send: 0.05,
    shape: (v, t, p) => {
      v.f1.frequency.setTargetAtTime(lerp(700, 2600, p), t, 0.15);
    },
  },
  windLoop: {
    src: 'pink', type1: 'lowpass', f1: 700, q1: 0.6,
    type2: 'peaking', f2: 320, q2: 0.8, g2: 4,
    lfo: { rate: 0.09, depth: 0.34 }, send: 0.08,
    shape: (v, t, p) => {
      v.f1.frequency.setTargetAtTime(lerp(420, 1900, p), t, 0.3);
    },
  },
  waterLap: {
    src: 'pink', type1: 'lowpass', f1: 780, q1: 0.7,
    type2: 'peaking', f2: 2100, q2: 0.9, g2: 3,
    lfo: { rate: 0.23, depth: 0.55 }, send: 0.14,
    shape: (v, t, p) => {
      v.f1.frequency.setTargetAtTime(lerp(560, 1400, p), t, 0.3);
    },
  },
  crowdCheer: {
    src: 'pink', type1: 'bandpass', f1: 1250, q1: 0.55,
    type2: 'peaking', f2: 2600, q2: 0.8, g2: 6,
    lfo: { rate: 0.17, depth: 0.42 }, send: 0.3,
    shape: (v, t, p) => {
      v.f2.gain.setTargetAtTime(lerp(3, 11, p), t, 0.4);
    },
  },
};

// ---------------------------------------------------------------------------
// AudioEngine
// ---------------------------------------------------------------------------

const _zero = { x: 0, y: 0, z: 0 };

export class AudioEngine {
  /**
   * @param {object} [opts]
   * @param {BaseAudioContext} [opts.context] inject an OfflineAudioContext to
   *        render deterministically with no audio device (see tests/audio.html)
   * @param {{master,music,sfx,engine}} [opts.volumes] bypass Settings; the test
   *        harness renders at unity so measurements are of the synthesis, not
   *        of the player's mix preferences
   */
  constructor(opts = {}) {
    this.ok = false;
    this.offline = false;
    this._clock = 0;
    this.cameraMode = 'chase';
    this.rng = makeRng('sunsetrunners-sfx');
    this.voices = new Map();       // vehicle -> EngineVoice
    this.loops = new Map();
    this._nvPool = [];
    this._tvPool = [];
    this._nvIdx = 0;
    this._tvIdx = 0;
    this._lvl = 1;
    this._active = new Map();      // sfx name -> count of in-flight voices
    this._activeUntil = new Map(); // sfx name -> array of end times
    this.listenerPos = { x: 0, y: 0, z: 0 };
    this.listenerVel = { x: 0, y: 0, z: 0 };
    this._prevListener = { x: 0, y: 0, z: 0, valid: false };
    this._ownsContext = false;
    this._disposed = false;

    try {
      if (opts.context) {
        this.ctx = opts.context;
      } else {
        const Ctor = (typeof AudioContext !== 'undefined') ? AudioContext
          : (typeof webkitAudioContext !== 'undefined') ? webkitAudioContext : null;
        if (!Ctor) throw new Error('WebAudio unavailable');
        this.ctx = new Ctor({ latencyHint: 'interactive' });
        this._ownsContext = true;
      }
    } catch (err) {
      // A missing/blocked AudioContext must degrade to silence, never throw:
      // the game has to boot on a locked-down browser.
      console.warn('AudioEngine: no audio context —', err && err.message);
      this._stub();
      return;
    }

    const ctx = this.ctx;
    this.offline = typeof OfflineAudioContext !== 'undefined' &&
      ctx instanceof OfflineAudioContext;

    // ---- shared buffers ---------------------------------------------------
    const brng = makeRng('sunsetrunners-noise');
    this.whiteBuf = noiseBuffer(ctx, 2.0, 'white', brng.fork('w'));
    this.pinkBuf = noiseBuffer(ctx, 2.7, 'pink', brng.fork('p'));
    this.brownBuf = noiseBuffer(ctx, 3.1, 'brown', brng.fork('b'));
    this.exhaustCurve = tanhCurve(3.0, 1.0, 0.11);
    this.limiterCurve = tanhCurve(1.0, 0.86, 0);
    // Bounds the combustion-irregularity modulator to +/-1 before it is scaled
    // by depth, so the AM cell can never invert.
    this.roughCurve = tanhCurve(1.4, 1.0, 0);
    // Firing-cycle buffers are per engine model, not per car: twelve rivals on
    // screen share six buffers between them.
    this._firingBufs = new Map();

    // ---- master chain -----------------------------------------------------
    // Category busses so the player can turn music down without gutting the
    // tyre squeal that tells them they are about to spin.
    this.musicBus = ctx.createGain();
    this.sfxBus = ctx.createGain();
    this.engineBus = ctx.createGain();
    this.mix = ctx.createGain();
    this.mix.gain.value = 1;

    this.comp = ctx.createDynamicsCompressor();
    this.comp.threshold.value = -16;
    this.comp.knee.value = 10;
    this.comp.ratio.value = 2.6;
    this.comp.attack.value = 0.004;
    this.comp.release.value = 0.19;

    this.makeup = ctx.createGain();
    this.makeup.gain.value = 1.9;

    // DC/subsonic trap. The exhaust waveshaper is deliberately asymmetric,
    // which generates DC, and a biquad can overshoot on transients — so it
    // has to sit BEFORE the limiter, never after it.
    this.dcTrap = ctx.createBiquadFilter();
    this.dcTrap.type = 'highpass';
    this.dcTrap.frequency.value = 24;
    this.dcTrap.Q.value = 0.5;

    // Last node before the volume fader. `oversample: 'none'` is deliberate:
    // the 2x resamplers ring on saturated material and can push the output
    // back over the ceiling, which defeats the entire point of a limiter.
    // The curve is gentle enough that in-band aliasing is inaudible.
    this.limiter = ctx.createWaveShaper();
    this.limiter.curve = this.limiterCurve;
    this.limiter.oversample = 'none';

    this.master = ctx.createGain();

    this.musicBus.connect(this.mix);
    this.sfxBus.connect(this.mix);
    this.engineBus.connect(this.mix);
    this.mix.connect(this.comp).connect(this.makeup).connect(this.dcTrap)
      .connect(this.limiter).connect(this.master).connect(ctx.destination);

    // ---- shared reverb ----------------------------------------------------
    this.reverbSend = ctx.createGain();
    this.reverbSend.gain.value = 1;
    this.convolver = ctx.createConvolver();
    this.convolver.buffer = reverbBuffer(ctx, 1.9, 2.6, makeRng('sunsetrunners-verb'));
    this.reverbReturn = ctx.createGain();
    this.reverbReturn.gain.value = 0.5;
    this.reverbSend.connect(this.convolver).connect(this.reverbReturn).connect(this.mix);

    // ---- spatial routing for SFX -----------------------------------------
    this.sfxDry = ctx.createGain();
    this.sfxPan = ctx.createGain();
    this.sfxDry.connect(this.sfxBus);
    this.sfxPan.connect(this.sfxBus);

    // ---- persistent noise sources ----------------------------------------
    // One source per buffer, fanned out to every voice that needs it. Starting
    // dozens of BufferSourceNodes would be wasteful and, worse, correlated.
    this.whiteSrc = this._loopSrc(this.whiteBuf, 0.0);
    this.whiteSrcB = this._loopSrc(this.whiteBuf, 0.83);
    this.pinkSrc = this._loopSrc(this.pinkBuf, 0.31);
    this.brownSrc = this._loopSrc(this.brownBuf, 1.11);

    // ---- SFX voice pools --------------------------------------------------
    for (let i = 0; i < 14; i++) {
      // Alternate the noise flavour so a burst of impacts is not one timbre.
      const src = (i % 3 === 0) ? this.pinkSrc : this.whiteSrc;
      this._nvPool.push(new NoiseVoice(ctx, src, this.sfxDry, this.sfxPan, this.reverbSend));
    }
    for (let i = 0; i < 26; i++) {
      this._tvPool.push(new ToneVoice(ctx, this.sfxDry, this.sfxPan, this.reverbSend));
    }

    // ---- loops -------------------------------------------------------------
    for (const name of Object.keys(LOOP_SPECS)) {
      const spec = LOOP_SPECS[name];
      const src = spec.src === 'white' ? this.whiteSrc
        : spec.src === 'brown' ? this.brownSrc : this.pinkSrc;
      const v = new LoopVoice(ctx, src, this.sfxBus, this.reverbSend, spec);
      v.spec = spec;
      v.trim = SFX_LEVEL[name] ?? 1;
      this.loops.set(name, v);
    }

    // ---- music -------------------------------------------------------------
    this.music = new MusicDirector(this);

    // ---- volumes -----------------------------------------------------------
    const v = opts.volumes || {};
    this.volumes = {
      master: v.master ?? Settings.get('masterVolume', 0.85),
      music: v.music ?? Settings.get('musicVolume', 0.55),
      sfx: v.sfx ?? Settings.get('sfxVolume', 1.0),
      engine: v.engine ?? Settings.get('engineVolume', 0.9),
    };
    this._applyVolumes(0);

    if (!opts.volumes) {
      this._unsub = bus.on('settings:changed', (e) => {
        if (!e) return;
        const map = { masterVolume: 'master', musicVolume: 'music', sfxVolume: 'sfx', engineVolume: 'engine' };
        const key = map[e.key];
        if (key) { this.volumes[key] = e.value; this._applyVolumes(0.08); }
        else if (e.key === '*') {
          this.volumes.master = Settings.get('masterVolume');
          this.volumes.music = Settings.get('musicVolume');
          this.volumes.sfx = Settings.get('sfxVolume');
          this.volumes.engine = Settings.get('engineVolume');
          this._applyVolumes(0.08);
        }
      });
    }

    this.ok = true;
  }

  /** Replace every public method with a no-op when audio is unavailable. */
  _stub() {
    const noop = () => {};
    this.resume = async () => {};
    this.setListener = noop;
    this.setVolumes = noop;
    this.setCameraMode = noop;
    this.play = noop;
    this.setLoop = noop;
    this.update = noop;
    this.dispose = noop;
    this.engine = () => ({ update: noop, stop: noop, shift: noop });
    this.music = { start: noop, stop: noop, setIntensity: noop, setMode: noop, playing: false };
  }

  /** Cached one-cycle firing buffer for an engine model. */
  firingBuffer(spec) {
    const key = spec.key || `${spec.cylinders}:${spec.pulseRing}:${spec.pulseTau}`;
    let buf = this._firingBufs.get(key);
    if (!buf) {
      buf = firingBuffer(this.ctx, spec, makeRng('firing:' + key));
      this._firingBufs.set(key, buf);
    }
    return buf;
  }

  _loopSrc(buffer, offset) {
    const s = this.ctx.createBufferSource();
    s.buffer = buffer;
    s.loop = true;
    try { s.start(0, offset % buffer.duration); } catch { s.start(0); }
    return s;
  }

  /** Scheduling clock — real time live, an accumulator when rendering offline. */
  now() {
    return this.offline ? this._clock : this.ctx.currentTime;
  }

  _applyVolumes(tc) {
    const t = this.now();
    const v = this.volumes;
    const set = (p, val) => {
      if (tc > 0) p.setTargetAtTime(val, t, Math.max(TC_MIN, tc));
      else p.setValueAtTime(val, t);
    };
    set(this.master.gain, clamp01(v.master));
    set(this.musicBus.gain, clamp01(v.music));
    set(this.sfxBus.gain, clamp01(v.sfx));
    set(this.engineBus.gain, clamp01(v.engine));
  }

  setVolumes(v = {}) {
    if (!this.ok) return;
    if (v.master !== undefined) this.volumes.master = v.master;
    if (v.music !== undefined) this.volumes.music = v.music;
    if (v.sfx !== undefined) this.volumes.sfx = v.sfx;
    if (v.engine !== undefined) this.volumes.engine = v.engine;
    this._applyVolumes(0.08);
  }

  /** Browsers require a user gesture before a context may produce sound. */
  async resume() {
    if (!this.ok || this.offline) return;
    if (this.ctx.state === 'suspended') {
      try { await this.ctx.resume(); } catch { /* still gated — try again later */ }
    }
  }

  setListener(camera) {
    this.camera = camera || null;
    this._prevListener.valid = false;
  }

  setCameraMode(mode) {
    if (!this.ok) return;
    this.cameraMode = mode || 'chase';
    for (const v of this.voices.values()) v.setCameraMode(this.cameraMode);
  }

  // -- engine voices --------------------------------------------------------

  /**
   * Get (or create) the engine voice for a vehicle. Safe to call every frame;
   * it returns the same voice.
   */
  engine(vehicle) {
    if (!this.ok) return { update: () => {}, stop: () => {}, shift: () => {} };
    const existing = this.voices.get(vehicle);
    if (existing && existing.alive) return existing;
    const t = vehicle && vehicle.tuning ? vehicle.tuning : null;
    const key = (t && t.engine) || CLASS_ENGINE[(t && t.class) || (vehicle && vehicle.class)] || 'inline4';
    const base = ENGINE_SPECS[key] || ENGINE_SPECS.inline4;
    // Let a car's tuning override the rev range without redefining a spec.
    const spec = (t && (t.idleRpm || t.redline))
      ? { ...base, idle: t.idleRpm || base.idle, redline: t.redline || base.redline }
      : base;
    const isPlayer = vehicle ? (vehicle.isPlayer ?? vehicle.index === 0) : true;
    const voice = new EngineVoice(this, vehicle, spec, isPlayer);
    if (vehicle) this.voices.set(vehicle, voice);
    return voice;
  }

  // -- SFX ------------------------------------------------------------------

  /** Grab the least-recently-finished noise voice (steal the oldest if busy). */
  _grabNoise(t) {
    const pool = this._nvPool;
    let best = null, bestFree = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const v = pool[(this._nvIdx + i) % pool.length];
      if (v.freeAt <= t) { this._nvIdx = (this._nvIdx + i + 1) % pool.length; return v; }
      if (v.freeAt < bestFree) { bestFree = v.freeAt; best = v; }
    }
    return best;
  }

  _grabTone(t) {
    const pool = this._tvPool;
    let best = null, bestFree = Infinity;
    for (let i = 0; i < pool.length; i++) {
      const v = pool[(this._tvIdx + i) % pool.length];
      if (v.freeAt <= t) { this._tvIdx = (this._tvIdx + i + 1) % pool.length; return v; }
      if (v.freeAt < bestFree) { bestFree = v.freeAt; best = v; }
    }
    return best;
  }

  /** Route a pooled voice either dry (2D) or through its panner (3D). */
  _route(voice, o) {
    const t = this.now();
    if (o && o.position) {
      voice.dry.gain.setValueAtTime(0, t);
      voice.pan.gain.setValueAtTime(1, t);
      const p = o.position;
      setPos(voice.panner, t, p.x, p.y, p.z, 0.005);
    } else {
      voice.dry.gain.setValueAtTime(1, t);
      voice.pan.gain.setValueAtTime(0, t);
    }
  }

  /** Internal: trigger a pooled noise voice. Used by the SFX table. */
  nv(t, params, o) {
    const v = this._grabNoise(t);
    if (!v) return;
    this._route(v, o);
    const vol = ((o && o.volume !== undefined) ? o.volume : 1) * this._lvl;
    const p = params;
    const gain = (p.gain ?? 0.4) * vol;
    const rate = (o && o.rate) ? o.rate : 1;
    v.trigger(t, rate === 1 ? { ...p, gain } : {
      ...p, gain,
      f1: (p.f1 ?? 1200) * rate,
      f1b: p.f1b !== undefined ? p.f1b * rate : undefined,
      f2: (p.f2 ?? 2400) * rate,
    });
  }

  /** Internal: trigger a pooled tonal voice. Used by the SFX table. */
  tv(t, params, o) {
    const v = this._grabTone(t);
    if (!v) return;
    this._route(v, o);
    const vol = ((o && o.volume !== undefined) ? o.volume : 1) * this._lvl;
    const rate = (o && o.rate) ? o.rate : 1;
    const det = (o && o.detune) ? o.detune : 0;
    const p = params;
    v.trigger(t, {
      ...p,
      gain: (p.gain ?? 0.3) * vol,
      f0: (p.f0 ?? 440) * rate,
      f1: p.f1 !== undefined ? p.f1 * rate : undefined,
      detune: (p.detune ?? 0) + det,
    });
  }

  /** Voice-limit gate: true if this name may fire another instance now. */
  _allow(name, t) {
    let arr = this._activeUntil.get(name);
    if (!arr) { arr = []; this._activeUntil.set(name, arr); }
    let n = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
      if (arr[i] <= t) arr.splice(i, 1); else n++;
    }
    const limit = VOICE_LIMITS[name] ?? DEFAULT_LIMIT;
    if (n >= limit) return false;
    // Assume ~0.5 s occupancy; the exact figure only affects how eagerly the
    // gate re-opens, and every entry is pruned by time anyway.
    arr.push(t + 0.5);
    return true;
  }

  /**
   * Fire a named sound.
   * @param {string} name  one of SFX_NAMES
   * @param {object} [opts] {position:{x,y,z}, volume, rate, detune, severity}
   */
  play(name, opts) {
    if (!this.ok || this._disposed) return;
    const t = this.now();
    if (LOOP_NAMES.has(name)) {
      // A one-shot request on a bed name is a nudge: swell it, then let it fall
      // away. Lets callers that only know play() still trigger a skid chirp.
      const v = this.loops.get(name);
      if (v) {
        v.target = Math.max(v.target, (opts && opts.volume) ?? 0.7);
        if (opts && opts.param !== undefined) v.param = clamp01(opts.param);
        v.sticky = false;
      }
      return;
    }
    const fn = SFX[name];
    if (!fn) return;
    if (!this._allow(name, t)) return;
    const delay = (opts && opts.delay) || 0;
    // Set on the engine rather than merged into `opts`, so play() stays
    // allocation-free even when it is called from a collision burst.
    this._lvl = SFX_LEVEL[name] ?? 1;
    fn(this, t + delay, opts || {});
    this._lvl = 1;
  }

  /**
   * Drive a continuous bed. `level` 0..1 is the volume target, `param` 0..1
   * shapes it (slip angle for skid, speed for wind, …). Called every frame by
   * fx.js; the smoothing lives in update(), not here.
   */
  setLoop(name, level, opts) {
    if (!this.ok) return;
    const v = this.loops.get(name);
    if (!v) return;
    v.target = clamp01(level);
    v.sticky = true;
    if (opts) {
      if (opts.param !== undefined) v.param = clamp01(opts.param);
      if (opts.rate !== undefined) v.rate = opts.rate;
    }
  }

  // -- per-frame ------------------------------------------------------------

  update(dt, state) {
    if (!this.ok || this._disposed) return;
    if (!(dt > 0)) dt = 1 / 60;
    if (dt > 0.25) dt = 0.25;      // a long stall must not fling the clock
    if (this.offline) this._clock += dt;
    const t = this.now();

    // ---- listener ---------------------------------------------------------
    const cam = this.camera;
    if (cam && cam.matrixWorld) {
      const e = cam.matrixWorld.elements;
      const px = e[12], py = e[13], pz = e[14];
      const pl = this._prevListener;
      if (pl.valid) {
        this.listenerVel.x = (px - pl.x) / dt;
        this.listenerVel.y = (py - pl.y) / dt;
        this.listenerVel.z = (pz - pl.z) / dt;
      }
      pl.x = px; pl.y = py; pl.z = pz; pl.valid = true;
      this.listenerPos.x = px; this.listenerPos.y = py; this.listenerPos.z = pz;

      const L = this.ctx.listener;
      setPos(L, t, px, py, pz, 0.02);
      // Three's camera looks down -Z; the WebAudio listener wants that as its
      // forward vector, with +Y up from the same basis.
      const fx = -e[8], fy = -e[9], fz = -e[10];
      const ux = e[4], uy = e[5], uz = e[6];
      if (L.forwardX) {
        L.forwardX.setTargetAtTime(fx, t, 0.02);
        L.forwardY.setTargetAtTime(fy, t, 0.02);
        L.forwardZ.setTargetAtTime(fz, t, 0.02);
        L.upX.setTargetAtTime(ux, t, 0.02);
        L.upY.setTargetAtTime(uy, t, 0.02);
        L.upZ.setTargetAtTime(uz, t, 0.02);
      } else if (L.setOrientation) {
        L.setOrientation(fx, fy, fz, ux, uy, uz);
      }
    } else {
      this.listenerVel.x = this.listenerVel.y = this.listenerVel.z = 0;
    }

    // ---- loop beds --------------------------------------------------------
    for (const v of this.loops.values()) {
      // Non-sticky (play()-triggered) beds bleed away on their own so a caller
      // that never calls setLoop again cannot leave a bed droning forever.
      if (!v.sticky) v.target = Math.max(0, v.target - dt * 2.2);
      if (Math.abs(v.target - v.level) > 1e-4) {
        v.level = damp(v.level, v.target, 9, dt);
        // Square-law fade: perceptually linear, and it keeps the bed from
        // popping into existence at the bottom of its range.
        v.amp.gain.setTargetAtTime(v.level * v.level * v.trim, t, 0.05);
      }
      if (v.level > 0.002 && v.spec.shape) v.spec.shape(v, t, v.param);
      v.sticky = false;      // must be re-asserted each frame by the owner
    }

    // ---- music ------------------------------------------------------------
    if (this.music && this.music.update) this.music.update(dt);
  }

  dispose() {
    if (!this.ok || this._disposed) return;
    this._disposed = true;
    if (this._unsub) this._unsub();
    for (const v of this.voices.values()) v.stop();
    this.voices.clear();
    if (this.music) this.music.stop();
    for (const v of this._tvPool) v.stop(this.now() + 0.05);
    try {
      for (const s of [this.whiteSrc, this.whiteSrcB, this.pinkSrc, this.brownSrc]) {
        s.stop(this.now() + 0.05);
      }
    } catch { /* already stopped */ }
    try { this.master.disconnect(); } catch { /* gone */ }
    if (this._ownsContext && this.ctx.close) {
      this.ctx.close().catch(() => {});
    }
  }
}

export default AudioEngine;
