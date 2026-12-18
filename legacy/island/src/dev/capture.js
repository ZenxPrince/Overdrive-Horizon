/**
 * Screenshot harness. Lets an automated reviewer drive the renderer to a set of
 * fixed, deterministic framings and pull real PNGs off disk.
 *
 *   index.html?capture=1&shots=hero,town&w=1600&h=900&warm=90
 *
 * Writes captures/<name>.png via POST /capture (see tools/serve.py), then sets
 * `window.__CAPTURE_DONE__ = true` and `window.__CAPTURE_RESULT__`.
 *
 * Because the reviewer compares frames across iterations, everything here is
 * deterministic: fixed resolution, fixed elapsed-time value fed to the
 * simulation, fixed warm-up frame count.
 */

const params = new URLSearchParams(location.search);

export const CAPTURE = {
  get enabled() {
    return params.get('capture') === '1' || params.get('capture') === 'true';
  },
  get requestedShots() {
    const s = params.get('shots');
    return s ? s.split(',').map((x) => x.trim()).filter(Boolean) : null;
  },
  get width() {
    return parseInt(params.get('w') || '1600', 10);
  },
  get height() {
    return parseInt(params.get('h') || '900', 10);
  },
  /** Frames to render before each shot, so LOD/streaming/particles settle. */
  get warmup() {
    return parseInt(params.get('warm') || '80', 10);
  },
  /** Fixed dt in seconds used during warm-up so motion is reproducible. */
  get step() {
    return parseFloat(params.get('step') || '0.016666');
  },
  get label() {
    return params.get('label') || '';
  },
};

const errors = [];
if (typeof window !== 'undefined') {
  window.__CAPTURE_DONE__ = false;
  window.__CAPTURE_ERRORS__ = errors;
  window.addEventListener('error', (e) => {
    errors.push(String((e.error && e.error.stack) || e.message || e));
  });
  window.addEventListener('unhandledrejection', (e) => {
    errors.push('unhandledrejection: ' + String((e.reason && e.reason.stack) || e.reason));
  });
  const origError = console.error;
  console.error = function (...args) {
    errors.push(args.map((a) => (a && a.stack) || String(a)).join(' '));
    return origError.apply(console, args);
  };
}

/** POST the current canvas contents as captures/<name>.png. */
export async function postCanvas(canvas, name) {
  let data;
  try {
    data = canvas.toDataURL('image/png');
  } catch (err) {
    console.error('capture: toDataURL failed', err);
    return false;
  }
  try {
    const res = await fetch('/capture', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, data }),
    });
    const json = await res.json();
    if (!json.ok) console.error('capture: server rejected', json);
    return !!json.ok;
  } catch (err) {
    console.error('capture: POST failed', err);
    return false;
  }
}

export async function postReport(obj) {
  try {
    await fetch('/report', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(obj),
    });
  } catch { /* server not running — fine */ }
}

/**
 * Run a capture sequence.
 *
 * @param {object}   o
 * @param {HTMLCanvasElement} o.canvas
 * @param {Record<string, object>} o.shots  named framing descriptors
 * @param {(name:string, shot:object)=>void|Promise} o.setup  pose the camera/world
 * @param {(dt:number)=>void} o.step     advance the simulation one fixed step
 * @param {()=>void} o.render            draw one frame
 * @param {string}  [o.prefix]           filename prefix
 */
export async function runCaptureSequence({ canvas, shots, setup, step, render, prefix = '' }) {
  const want = CAPTURE.requestedShots;
  const names = Object.keys(shots).filter((n) => !want || want.includes(n));
  const written = [];
  const label = CAPTURE.label ? `_${CAPTURE.label}` : '';

  for (const name of names) {
    try {
      await setup(name, shots[name]);
    } catch (err) {
      console.error(`capture: setup("${name}") threw`, err);
    }
    const warm = shots[name].warmup ?? CAPTURE.warmup;
    for (let i = 0; i < warm; i++) {
      try {
        step(CAPTURE.step);
      } catch (err) {
        console.error(`capture: step during "${name}" threw`, err);
        break;
      }
      // Render every frame during warm-up: some effects (TAA, adaptive
      // resolution, particle history) only converge across drawn frames.
      render();
      if ((i & 15) === 15) await nextFrame();
    }
    render();
    const ok = await postCanvas(canvas, `${prefix}${name}${label}`);
    if (ok) written.push(`${prefix}${name}${label}`);
    await nextFrame();
  }

  const result = {
    // `name` decides the report filename so parallel runs never collide.
    name: (prefix || 'run').replace(/[^a-zA-Z0-9_.-]+/g, '') + (CAPTURE.label || ''),
    shots: written,
    errors: errors.slice(0, 60),
    errorCount: errors.length,
    label: CAPTURE.label,
    ua: navigator.userAgent,
  };
  window.__CAPTURE_RESULT__ = result;
  window.__CAPTURE_DONE__ = true;
  await postReport(result);
  return result;
}

export function nextFrame() {
  return new Promise((r) => requestAnimationFrame(() => r()));
}

/** Small on-screen banner so a human watching knows a capture run is happening. */
export function captureBanner(text) {
  const el = document.createElement('div');
  el.textContent = text;
  el.style.cssText =
    'position:fixed;left:8px;top:8px;z-index:9999;font:12px ui-monospace,monospace;' +
    'background:#2a2440cc;color:#fdf6e6;padding:4px 8px;border-radius:4px;pointer-events:none';
  document.body.appendChild(el);
  return el;
}
