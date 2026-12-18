/**
 * The one and only WebGL context, plus the adaptive-resolution governor.
 *
 * Everything downstream depends on these flags being exactly right:
 *  - `antialias:false` because MSAA on the main framebuffer is wasted when the
 *    scene is rendered into a float target for post, and because MSAA edges
 *    fight the depth-aware outline pass (a resolved edge has no single depth).
 *  - `NoToneMapping` because `PostFX` owns the filmic curve. If the renderer
 *    tonemapped as well the highlights would be crushed twice and the warm
 *    shoulder would never appear.
 *  - `SRGBColorSpace` output, but note that the final post pass writes the sRGB
 *    transfer function itself (raw shader materials get no automatic encode),
 *    so this only matters for anything drawn straight to the default target.
 *  - `stencil:false` saves 8 bits per pixel of framebuffer bandwidth on every
 *    single fragment; nothing in this game uses the stencil buffer.
 */

import * as THREE from 'three';
import { CAPTURE } from '../dev/capture.js';
import { Settings, BUDGET } from './settings.js';
import { bus, EV } from './events.js';
import { HEX } from '../art/palette.js';
import { clamp } from './rng.js';

const _dbSize = new THREE.Vector2();

/**
 * Build the game renderer on an existing canvas.
 * @param {HTMLCanvasElement} canvas
 * @returns {THREE.WebGLRenderer}
 */
export function createRenderer(canvas) {
  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: false,
    alpha: false,
    depth: true,
    stencil: false,
    premultipliedAlpha: true,
    // toDataURL() only sees pixels if the drawing buffer survives the compositor
    // swap; we pay that cost exclusively for the screenshot harness.
    preserveDrawingBuffer: CAPTURE.enabled,
    powerPreference: 'high-performance',
    logarithmicDepthBuffer: false,
    failIfMajorPerformanceCaveat: false,
  });

  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.NoToneMapping;
  renderer.toneMappingExposure = 1.0;

  renderer.shadowMap.enabled = Settings.get('shadows', 'high') !== 'off';
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;
  renderer.shadowMap.autoUpdate = true;

  renderer.autoClear = true;
  renderer.sortObjects = true;
  // A warm horizon cream rather than black, so a dropped frame or a gap in the
  // sky dome never flashes a hole in the painting.
  renderer.setClearColor(new THREE.Color(HEX.skyHorizon).convertSRGBToLinear(), 1);

  const gl = renderer.getContext();
  const isWebGL2 =
    typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
  if (!isWebGL2) {
    // Not fatal — three will still run — but half-float targets and the timer
    // query are gone, so post quality drops. Warn, never error (the capture
    // harness treats console.error as a hard failure).
    console.warn('renderer: WebGL2 unavailable; post-processing quality will be reduced');
  }

  // Anisotropy is read by the texture agent; cache it here so nobody has to
  // reach into renderer.capabilities.
  renderer.userData = renderer.userData || {};
  renderer.userData.webgl2 = isWebGL2;
  renderer.userData.maxAnisotropy = renderer.capabilities.getMaxAnisotropy();
  renderer.userData.halfFloatLinear = !!gl.getExtension('OES_texture_float_linear') || isWebGL2;

  installContextLossHandling(renderer, canvas);

  // First-run GPU probe so every system can read a sane quality tier.
  Settings.autoDetect(renderer);

  return renderer;
}

/**
 * Context loss happens for real: laptop GPU switch, driver reset, tab evicted
 * on mobile. Losing it silently leaves a frozen canvas, which reads as a crash.
 */
function installContextLossHandling(renderer, canvas) {
  let overlay = null;

  const showMessage = (text, tone) => {
    if (typeof document === 'undefined') return;
    if (!overlay) {
      overlay = document.createElement('div');
      overlay.style.cssText =
        'position:fixed;left:50%;top:24px;transform:translateX(-50%);z-index:9000;' +
        'padding:10px 18px;border-radius:10px;pointer-events:none;' +
        'font:13px/1.5 "Avenir Next",system-ui,sans-serif;letter-spacing:.06em;' +
        `background:${HEX.inkDark}e6;color:${HEX.paper};` +
        `box-shadow:0 6px 24px ${HEX.inkDark}66;transition:opacity 500ms ease`;
      document.body.appendChild(overlay);
    }
    overlay.textContent = text;
    overlay.style.color = tone === 'ok' ? HEX.popLime : HEX.popYellow;
    overlay.style.opacity = '1';
    if (tone === 'ok') {
      setTimeout(() => {
        if (overlay) overlay.style.opacity = '0';
      }, 2200);
    }
  };

  canvas.addEventListener(
    'webglcontextlost',
    (event) => {
      // Without preventDefault the browser will never fire `restored`.
      event.preventDefault();
      showMessage('The island lost its graphics context — holding on…', 'warn');
      bus.emit('renderer:contextlost', {});
    },
    false
  );

  canvas.addEventListener(
    'webglcontextrestored',
    () => {
      showMessage('Graphics restored. Back to the sunset.', 'ok');
      // three re-uploads its own resources; downstream systems that cached raw
      // GL handles listen for this and rebuild.
      bus.emit('renderer:contextrestored', {});
    },
    false
  );
}

// ---------------------------------------------------------------------------

/**
 * Adaptive resolution governor.
 *
 * Frame time is measured with `EXT_disjoint_timer_query_webgl2` when the driver
 * exposes it — CPU deltas are useless for this job because on a GPU-bound frame
 * the CPU finishes early and reports 4 ms while the GPU is drowning at 30. The
 * query brackets the span between two consecutive `update()` calls, i.e. one
 * whole frame of GPU work, without needing anyone to wrap their draw calls.
 *
 * The controller uses a *median* of the last 32 frames (a mean is dragged
 * around by a single 90 ms shader-compile hitch), asymmetric step sizes (fall
 * fast, climb slowly) and a dead band, so the resolution never visibly pumps.
 */
export class RenderQuality {
  /**
   * @param {THREE.WebGLRenderer} renderer
   * @param {{setRenderScale?:Function,setSize?:Function,resize?:Function}|null} composer
   */
  constructor(renderer, composer = null) {
    this.renderer = renderer;
    this.composer = composer;

    /** Master switch — photo mode and the capture harness pin the resolution. */
    this.adaptive = Settings.get('adaptiveRes', true) !== false;

    this.minScale = 0.62;
    this.maxScale = 1.0;
    /** Seconds of GPU time we are aiming to stay under (60 fps with headroom). */
    this.targetFrame = 1 / 60;

    this._userScale = clamp(Settings.get('renderScale', 1.0) || 1.0, 0.5, 1.0);
    this._scale = this.maxScale;
    this._applied = -1;

    this._w = 1;
    this._h = 1;
    this._dpr = 1;

    // Rolling window of frame times in milliseconds.
    this._samples = new Float64Array(32);
    this._sorted = new Float64Array(32);
    this._sampleCount = 0;
    this._sampleHead = 0;
    this._median = 16.6;

    this._cooldown = 0;      // seconds until we may change scale again
    this._goodTime = 0;      // seconds we have been comfortably under budget
    this._lastCpu = 0;

    this._initTimerQuery(renderer);

    this._onQuality = ({ tier }) => this.setTier(tier);
    bus.on(EV.QUALITY_CHANGED, this._onQuality);
    this.setTier(Settings.qualityTier());
  }

  get scale() {
    return this._scale * this._userScale;
  }

  /** Median GPU (or CPU fallback) frame time in milliseconds. */
  get frameMs() {
    return this._median;
  }

  get usingGpuTimer() {
    return !!this._timer;
  }

  setTier(tier) {
    const b = BUDGET[tier] || BUDGET.high;
    this.maxScale = b.targetScale;
    // Low tiers are allowed to drop further before we give up on 60.
    this.minScale = tier === 'low' ? 0.5 : 0.62;
    if (this._scale > this.maxScale) this._scale = this.maxScale;
    if (this._scale < this.minScale) this._scale = this.minScale;
    this._push();
  }

  /**
   * @param {number} width   CSS pixels
   * @param {number} height  CSS pixels
   * @param {number} dpr     device pixel ratio to render at
   * @param {boolean} updateStyle  let three write canvas.style (off when the
   *                               host page already sizes the canvas itself)
   */
  resize(width, height, dpr = 1, updateStyle = true) {
    this._w = Math.max(2, Math.floor(width));
    this._h = Math.max(2, Math.floor(height));
    this._dpr = clamp(dpr || 1, 0.5, 3);
    this.renderer.setPixelRatio(this._dpr);
    this.renderer.setSize(this._w, this._h, updateStyle);
    this._applied = -1;
    this._push();
  }

  /** Force a scale and stop adapting (photo mode, deterministic captures). */
  setScale(scale) {
    this._scale = clamp(scale, 0.4, 1.0);
    this._push();
  }

  update(dt) {
    this._sampleFrame(dt);

    if (this.adaptive && this._sampleCount >= 12) {
      const budgetMs = this.targetFrame * 1000;
      this._cooldown -= dt;

      if (this._median > budgetMs * 1.12) {
        // Overloaded. Drop hard and immediately — a stutter you fix in one
        // frame is far less noticeable than three frames of slow decay.
        this._goodTime = 0;
        if (this._cooldown <= 0 && this._scale > this.minScale) {
          const overload = this._median / budgetMs;
          const step = overload > 1.5 ? 0.08 : 0.04;
          this._scale = Math.max(this.minScale, this._scale - step);
          this._cooldown = 0.45;
          this._push();
        }
      } else if (this._median < budgetMs * 0.80) {
        // Comfortable. Only climb after a sustained calm stretch, and in half
        // steps, so a brief lull in the action cannot start an oscillation.
        this._goodTime += dt;
        if (this._goodTime > 1.4 && this._cooldown <= 0 && this._scale < this.maxScale) {
          this._scale = Math.min(this.maxScale, this._scale + 0.02);
          this._cooldown = 0.9;
          this._goodTime = 0.7;
          this._push();
        }
      } else {
        // Dead band: right where we want to be. Bleed the "good" timer so a
        // frame that flirts with the budget cannot accumulate a promotion.
        this._goodTime = Math.max(0, this._goodTime - dt * 0.5);
      }
    }

    this._cycleTimerQuery();
  }

  dispose() {
    bus.off(EV.QUALITY_CHANGED, this._onQuality);
    const t = this._timer;
    if (t) {
      try {
        if (t.active) t.gl.endQuery(t.ext.TIME_ELAPSED_EXT);
        for (const q of t.pool) t.gl.deleteQuery(q);
        for (const q of t.inflight) t.gl.deleteQuery(q);
      } catch {
        /* context already gone */
      }
      this._timer = null;
    }
  }

  // -- internals ------------------------------------------------------------

  _push() {
    const s = this.scale;
    if (Math.abs(s - this._applied) < 0.001) return;
    this._applied = s;
    const c = this.composer;
    if (!c) return;
    if (typeof c.setRenderScale === 'function') {
      c.setRenderScale(s);
    } else if (typeof c.setSize === 'function') {
      this.renderer.getDrawingBufferSize(_dbSize);
      c.setSize(Math.round(_dbSize.x * s), Math.round(_dbSize.y * s));
    }
  }

  _sampleFrame(dt) {
    let ms = -1;
    const t = this._timer;
    if (t) ms = this._drainTimerQueries();
    if (ms < 0) {
      // CPU fallback. dt already includes vsync wait, so it over-reports on an
      // idle machine; clamp it to something the controller can reason about.
      ms = Math.min(dt * 1000, 120);
    }
    const i = this._sampleHead;
    this._samples[i] = ms;
    this._sampleHead = (i + 1) % this._samples.length;
    if (this._sampleCount < this._samples.length) this._sampleCount++;
    this._median = this._computeMedian();
  }

  /** Insertion sort over ≤32 doubles into a preallocated buffer — no garbage. */
  _computeMedian() {
    const n = this._sampleCount;
    if (n === 0) return 16.6;
    const s = this._sorted;
    for (let i = 0; i < n; i++) {
      const v = this._samples[i];
      let j = i - 1;
      while (j >= 0 && s[j] > v) {
        s[j + 1] = s[j];
        j--;
      }
      s[j + 1] = v;
    }
    return n & 1 ? s[(n - 1) >> 1] : (s[n / 2 - 1] + s[n / 2]) * 0.5;
  }

  _initTimerQuery(renderer) {
    this._timer = null;
    let gl;
    try {
      gl = renderer.getContext();
    } catch {
      return;
    }
    if (!gl || typeof gl.createQuery !== 'function') return;
    // three itself may be running timestamp queries; sharing TIME_ELAPSED_EXT
    // with it would produce INVALID_OPERATION on every frame.
    if (renderer.timestampQueriesEnabled) return;
    let ext = null;
    try {
      ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
    } catch {
      ext = null;
    }
    if (!ext || !ext.TIME_ELAPSED_EXT) return;
    this._timer = {
      gl,
      ext,
      pool: [],
      inflight: [],
      active: null,
      failures: 0,
    };
  }

  /** @returns {number} the oldest resolved GPU frame time in ms, or -1. */
  _drainTimerQueries() {
    const t = this._timer;
    const { gl, ext } = t;
    let result = -1;
    try {
      if (gl.getParameter(ext.GPU_DISJOINT_EXT)) {
        // The GPU was interrupted (power state change, another context); every
        // outstanding measurement is meaningless.
        for (const q of t.inflight) t.pool.push(q);
        t.inflight.length = 0;
        return -1;
      }
      while (t.inflight.length) {
        const q = t.inflight[0];
        if (!gl.getQueryParameter(q, gl.QUERY_RESULT_AVAILABLE)) break;
        t.inflight.shift();
        result = gl.getQueryParameter(q, gl.QUERY_RESULT) / 1e6;
        t.pool.push(q);
      }
    } catch {
      this._killTimer();
      return -1;
    }
    return result;
  }

  _cycleTimerQuery() {
    const t = this._timer;
    if (!t) return;
    const { gl, ext } = t;
    try {
      if (t.active) {
        gl.endQuery(ext.TIME_ELAPSED_EXT);
        t.inflight.push(t.active);
        t.active = null;
      }
      // More than a handful in flight means results are never coming back.
      if (t.inflight.length > 8) {
        this._killTimer();
        return;
      }
      const q = t.pool.pop() || gl.createQuery();
      gl.beginQuery(ext.TIME_ELAPSED_EXT, q);
      if (gl.getError() !== gl.NO_ERROR) {
        t.failures++;
        if (t.failures > 3) this._killTimer();
        return;
      }
      t.active = q;
    } catch {
      this._killTimer();
    }
  }

  _killTimer() {
    const t = this._timer;
    if (!t) return;
    try {
      for (const q of t.pool) t.gl.deleteQuery(q);
      for (const q of t.inflight) t.gl.deleteQuery(q);
    } catch {
      /* nothing we can do */
    }
    this._timer = null;
  }
}
