/**
 * Shared harness for per-module preview pages under tests/.
 *
 * Each subsystem author gets an isolated page that boots just their module,
 * with orbit controls for a human and a deterministic capture path for the
 * automated art review. Keep this file dumb — it must not import any game
 * system, or preview pages would stop being isolated.
 *
 *   const p = createPreview({
 *     title: 'Foliage',
 *     shots: { hero: { pos:[20,8,20], target:[0,3,0], fov:45 } },
 *     async init(ctx) { ...build things into ctx.scene... },
 *     update(dt, ctx) { ... },
 *   });
 *   p.start();
 */

import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { CAPTURE, runCaptureSequence, captureBanner } from './capture.js';
import { HEX } from '../art/palette.js';

export function createPreview(opts = {}) {
  const {
    title = 'preview',
    shots = {},
    init,
    update,
    background = HEX.skyMid,
    cameraPos = [24, 14, 28],
    cameraTarget = [0, 2, 0],
    fov = 55,
    near = 0.1,
    far = 4000,
    defaultLights = true,
    grid = false,
    prefix = '',
  } = opts;

  document.title = title + ' — preview';

  const canvas = document.createElement('canvas');
  canvas.style.cssText = 'display:block;width:100vw;height:100vh';
  document.body.style.cssText = 'margin:0;overflow:hidden;background:' + background;
  document.body.appendChild(canvas);

  const renderer = new THREE.WebGLRenderer({
    canvas,
    antialias: !CAPTURE.enabled,
    alpha: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: CAPTURE.enabled,
    stencil: false,
  });
  renderer.outputColorSpace = THREE.SRGBColorSpace;
  renderer.toneMapping = THREE.ACESFilmicToneMapping;
  renderer.toneMappingExposure = 1.05;
  renderer.shadowMap.enabled = true;
  renderer.shadowMap.type = THREE.PCFSoftShadowMap;

  const scene = new THREE.Scene();
  scene.background = new THREE.Color(background).convertSRGBToLinear();

  const camera = new THREE.PerspectiveCamera(fov, 1, near, far);
  camera.position.set(...cameraPos);
  camera.lookAt(...cameraTarget);

  const controls = new OrbitControls(camera, canvas);
  controls.target.set(...cameraTarget);
  controls.enableDamping = true;
  controls.dampingFactor = 0.08;
  controls.maxPolarAngle = Math.PI * 0.495;
  if (CAPTURE.enabled) controls.enabled = false;

  let sunLight = null;
  let hemiLight = null;
  if (defaultLights) {
    const sun = new THREE.DirectionalLight(
      new THREE.Color(HEX.sunLight).convertSRGBToLinear(), 3.0);
    sun.position.set(-60, 90, -80);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 400;
    sun.shadow.camera.left = -80;
    sun.shadow.camera.right = 80;
    sun.shadow.camera.top = 80;
    sun.shadow.camera.bottom = -80;
    sun.shadow.bias = -0.0006;
    sun.shadow.normalBias = 0.04;
    scene.add(sun);
    const hemi = new THREE.HemisphereLight(
      new THREE.Color(HEX.skyBounce).convertSRGBToLinear(),
      new THREE.Color(HEX.groundBounce).convertSRGBToLinear(), 1.0);
    scene.add(hemi);
    sunLight = sun;
    hemiLight = hemi;
  }

  if (grid) {
    const g = new THREE.GridHelper(200, 40,
      new THREE.Color(HEX.inkMid), new THREE.Color(HEX.paperShade));
    g.material.opacity = 0.35;
    g.material.transparent = true;
    scene.add(g);
  }

  const clock = new THREE.Clock();
  const ctx = {
    THREE, renderer, scene, camera, controls, canvas,
    sun: sunLight, hemi: hemiLight,
    elapsed: 0, frame: 0,
    /** Convenience for authors: dispose everything added under a group. */
    disposeTree(root) { disposeTree(root); },
  };

  function resize() {
    const w = CAPTURE.enabled ? CAPTURE.width : window.innerWidth;
    const h = CAPTURE.enabled ? CAPTURE.height : window.innerHeight;
    const dpr = CAPTURE.enabled ? 1 : Math.min(window.devicePixelRatio || 1, 2);
    renderer.setPixelRatio(dpr);
    renderer.setSize(w, h, !CAPTURE.enabled);
    if (CAPTURE.enabled) {
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
    }
    camera.aspect = w / h;
    camera.updateProjectionMatrix();
  }
  window.addEventListener('resize', resize);
  resize();

  const hud = document.createElement('div');
  hud.style.cssText =
    'position:fixed;right:8px;bottom:8px;z-index:50;font:11px ui-monospace,monospace;' +
    'color:#fdf6e6;background:#2a2440aa;padding:4px 8px;border-radius:4px;pointer-events:none';
  if (!CAPTURE.enabled) document.body.appendChild(hud);

  let running = false;
  let fpsAccum = 0, fpsFrames = 0, fps = 0;

  function step(dt) {
    ctx.elapsed += dt;
    ctx.frame++;
    if (update) update(dt, ctx);
  }

  function render() {
    renderer.render(scene, camera);
  }

  function loop() {
    if (!running) return;
    const dt = Math.min(clock.getDelta(), 0.05);
    controls.update();
    step(dt);
    render();
    fpsAccum += dt; fpsFrames++;
    if (fpsAccum > 0.5) {
      fps = Math.round(fpsFrames / fpsAccum);
      fpsAccum = 0; fpsFrames = 0;
      hud.textContent = `${title} · ${fps} fps · ${renderer.info.render.triangles.toLocaleString()} tris · ${renderer.info.memory.textures} tex`;
    }
    requestAnimationFrame(loop);
  }

  function poseCamera(shot) {
    if (shot.pos) camera.position.set(...shot.pos);
    if (shot.target) {
      controls.target.set(...shot.target);
      camera.lookAt(...shot.target);
    }
    if (shot.fov) { camera.fov = shot.fov; camera.updateProjectionMatrix(); }
    if (shot.up) camera.up.set(...shot.up);
  }

  async function start() {
    let banner = null;
    if (CAPTURE.enabled) banner = captureBanner(`capturing ${title}…`);
    try {
      if (init) await init(ctx);
    } catch (err) {
      console.error(`${title}: init() threw`, err);
      showError(err);
    }

    if (CAPTURE.enabled) {
      await runCaptureSequence({
        canvas,
        shots,
        prefix: prefix || (title.toLowerCase().replace(/[^a-z0-9]+/g, '') + '_'),
        setup: async (name, shot) => {
          poseCamera(shot);
          if (shot.setup) await shot.setup(ctx);
          // Reset the clock so each shot warms up from the same simulation time.
          ctx.elapsed = shot.at ?? 0;
        },
        step,
        render,
      });
      if (banner) banner.textContent = `done: ${title}`;
    } else {
      running = true;
      clock.getDelta();
      loop();
    }
  }

  function showError(err) {
    const box = document.createElement('pre');
    box.textContent = String((err && err.stack) || err);
    box.style.cssText =
      'position:fixed;left:0;right:0;bottom:0;max-height:45vh;overflow:auto;z-index:9999;' +
      'margin:0;padding:10px;font:11px ui-monospace,monospace;white-space:pre-wrap;' +
      'background:#3a1f2fee;color:#ffd7d7';
    document.body.appendChild(box);
  }

  return { ctx, renderer, scene, camera, controls, canvas, start, step, render, poseCamera, showError };
}

/** Recursively free GPU resources under an object. */
export function disposeTree(root) {
  root.traverse((o) => {
    if (o.geometry) o.geometry.dispose();
    const mats = Array.isArray(o.material) ? o.material : o.material ? [o.material] : [];
    for (const m of mats) {
      for (const k of Object.keys(m)) {
        const v = m[k];
        if (v && v.isTexture) v.dispose();
      }
      m.dispose();
    }
  });
}

/**
 * Boilerplate-free entry point for a preview page:
 *   <script type="module">
 *     import { previewPage } from '../src/dev/preview.js';
 *     previewPage({ title:'Sky', shots:{...}, async init(ctx){...} });
 *   </script>
 */
export function previewPage(opts) {
  const p = createPreview(opts);
  p.start();
  window.__PREVIEW__ = p;
  return p;
}
