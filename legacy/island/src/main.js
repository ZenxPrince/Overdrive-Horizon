/**
 * SUNSET RUNNERS — boot, wiring and the game loop.
 *
 * Every subsystem is imported defensively. During development the modules land
 * at different times, and a partially-built island that still boots and can be
 * screenshotted is far more useful than an all-or-nothing import list. Anything
 * missing is listed in the debug overlay and the game runs without it.
 *
 * Simulation runs on a fixed 120 Hz step (vehicle physics needs the stability);
 * presentation runs once per rendered frame off the interpolated state.
 */

import * as THREE from 'three';
import { bus, EV } from './core/events.js';
import { Settings, budget } from './core/settings.js';
import { clamp01, clamp, damp, makeRng } from './core/rng.js';
import { TIME_OF_DAY, DEFAULT_TIME_OF_DAY, CAR_PAINTS, SURFACE, HEX } from './art/palette.js';
import { spawnCivilians, maintainCivilians } from './gameplay/civilians.js';
import { Coins } from './gameplay/rings.js';
import { OverdriveHud } from './ui/overdriveHud.js';
import { Progress } from './gameplay/progress.js';
import { World, makeHit } from './world/world.js';
import { CAPTURE, runCaptureSequence, captureBanner, nextFrame } from './dev/capture.js';
import { GAME_SHOTS } from './dev/shots.js';

const FIXED_DT = 1 / 120;
const MAX_SUBSTEPS = 6;

const _v0 = new THREE.Vector3();
const _v1 = new THREE.Vector3();
const _fwd = new THREE.Vector3();
const _hit = makeHit();
const _euler = new THREE.Euler();
const _quat = new THREE.Quaternion();

/** Neutral input, used before the input manager exists and by AI cars. */
function makeInput() {
  return {
    throttle: 0, brake: 0, steer: 0, handbrake: 0, boost: 0,
    lookBack: false, reset: false, horn: false, camToggle: false, pause: false,
    ui: { up: false, down: false, left: false, right: false, confirm: false, back: false },
    device: 'keyboard', gamepadIndex: null,
  };
}

async function optional(path, label, missing) {
  try {
    return await import(path);
  } catch (err) {
    missing.push(label);
    console.warn(`[main] optional module "${label}" unavailable: ${err.message}`);
    return null;
  }
}

class Game {
  constructor({ canvas, hudLayer, menuLayer }) {
    this.canvas = canvas;
    this.hudLayer = hudLayer;
    this.menuLayer = menuLayer;

    this.missing = [];
    this.renderer = null;
    this.quality = null;
    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(
      Settings.get('fov'), 1, 0.25, 6000);
    this.camera.position.set(0, 12, 30);

    this.postfx = null;
    this.sky = null;
    this.world = null;
    this.input = null;
    this.audio = null;
    this.particles = null;
    this.fx = null;
    this.hud = null;
    this.menu = null;
    this.race = null;
    this.scoring = null;
    this.powerplay = null;
    this.net = null;
    this.splitscreen = null;
    this.aiDirector = null;

    /** @type {Array<{index:number, vehicle:any, camera:any, visual:any, input:any, hud:any, name:string}>} */
    this.players = [];
    /** Every vehicle in the sim, players first. */
    this.vehicles = [];
    this.aiDrivers = [];

    this.state = {
      dt: 0, elapsed: 0, frame: 0, paused: false, mode: 'freeroam',
      players: this.players, vehicles: this.vehicles,
      timeOfDay: { ...TIME_OF_DAY[Settings.get('timeOfDay')] || TIME_OF_DAY[DEFAULT_TIME_OF_DAY] },
      quality: Settings.qualityTier(),
      world: null, game: this,
    };

    this._accum = 0;
    this._running = false;
    this._lastTime = 0;
    this._fpsAccum = 0;
    this._fpsFrames = 0;
    this.fps = 0;
    this._debugEl = null;
    this._debugOn = false;
    this._rng = makeRng('game');
  }

  // -------------------------------------------------------------------------
  // Boot
  // -------------------------------------------------------------------------

  async boot(progress = () => {}) {
    const missing = this.missing;

    progress(0.02, 'starting the engine');
    const rendMod = await optional('./core/renderer.js', 'renderer', missing);
    if (rendMod && rendMod.createRenderer) {
      this.renderer = rendMod.createRenderer(this.canvas);
    } else {
      this.renderer = new THREE.WebGLRenderer({
        canvas: this.canvas, antialias: true, alpha: false,
        powerPreference: 'high-performance',
        preserveDrawingBuffer: CAPTURE.enabled, stencil: false,
      });
      this.renderer.outputColorSpace = THREE.SRGBColorSpace;
      this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
      this.renderer.toneMappingExposure = 1.05;
      this.renderer.shadowMap.enabled = true;
      this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    }
    Settings.autoDetect(this.renderer);
    this.state.quality = Settings.qualityTier();

    progress(0.06, 'painting the sky');
    const skyMod = await optional('./art/sky.js', 'sky', missing);
    if (skyMod && skyMod.SkySystem) {
      this.sky = new skyMod.SkySystem({
        scene: this.scene, renderer: this.renderer,
        quality: this.state.quality, camera: this.camera,
      });
      if (this.sky.setTimeOfDay) {
        this.sky.setTimeOfDay(Settings.get('timeOfDay') || DEFAULT_TIME_OF_DAY, 0);
      }
    } else {
      // Without the sky system we still need light, or every review shot is black.
      this._fallbackLighting();
    }

    progress(0.1, 'mixing the paints');
    const postMod = await optional('./core/postfx.js', 'postfx', missing);
    if (postMod && postMod.PostFX) {
      this.postfx = new postMod.PostFX(
        this.renderer, this.scene, this.camera, { quality: this.state.quality });
    }
    if (rendMod && rendMod.RenderQuality) {
      this.quality = new rendMod.RenderQuality(this.renderer, this.postfx);
      this.quality.setTier(this.state.quality);
    }

    progress(0.14, 'waking the island');
    this.world = new World({
      scene: this.scene, renderer: this.renderer, camera: this.camera,
      seed: 'sunset-runners', quality: this.state.quality,
    });
    this.state.world = this.world;
    await this.world.build((f, label) => progress(0.14 + f * 0.5, label));
    for (const m of this.world.missing) missing.push(m);

    progress(0.66, 'tuning the controls');
    const inputMod = await optional('./input/input.js', 'input', missing);
    if (inputMod && inputMod.InputManager) {
      this.input = new inputMod.InputManager({ element: window, settings: Settings });
    }

    progress(0.7, 'warming up the engines');
    const audioMod = await optional('./core/audio.js', 'audio', missing);
    if (audioMod && audioMod.AudioEngine) {
      this.audio = new audioMod.AudioEngine();
      if (this.audio.setListener) this.audio.setListener(this.camera);
      this.audio.setVolumes({
        master: Settings.get('masterVolume'),
        music: Settings.get('musicVolume'),
        sfx: Settings.get('sfxVolume'),
      });
    }

    progress(0.74, 'lighting the sparks');
    const partMod = await optional('./fx/particles.js', 'particles', missing);
    if (partMod && partMod.ParticleSystem) {
      this.particles = new partMod.ParticleSystem({
        scene: this.scene, quality: this.state.quality, camera: this.camera,
      });
    }

    progress(0.78, 'building the cars');
    await this._createVehicles(progress);

    progress(0.88, 'hiring the stunt team');
    const fxMod = await optional('./fx/fx.js', 'fx', missing);
    if (fxMod && fxMod.FXDirector) {
      this.fx = new fxMod.FXDirector({
        scene: this.scene, particles: this.particles, audio: this.audio,
        postfx: this.postfx, world: this.world, camera: this.camera,
      });
    }

    progress(0.9, 'printing the road signs');
    const scoreMod = await optional('./gameplay/scoring.js', 'scoring', missing);
    if (scoreMod && scoreMod.ScoreSystem) this.scoring = new scoreMod.ScoreSystem({ bus });

    // Events are OFF in the zen build. The RaceDirector is what puts the glowing
    // start rings and pin markers on the island and fires the event toasts, so
    // it is not constructed at all rather than merely hidden — nothing to
    // update, nothing to draw. Flip Settings.events to bring it all back.
    if (Settings.get('events', false)) {
      const raceMod = await optional('./gameplay/race.js', 'race', missing);
      if (raceMod && raceMod.RaceDirector) {
        this.race = new raceMod.RaceDirector({
          world: this.world, network: this.world.network,
          vehicles: this.vehicles, bus,
        });
        this.events = raceMod.EVENTS || [];
      }
    }

    const ppMod = await optional('./gameplay/powerplay.js', 'powerplay', missing);
    if (ppMod && ppMod.PowerplaySystem) {
      this.powerplay = new ppMod.PowerplaySystem({
        world: this.world, scene: this.scene,
        collision: { tri: this.world.tri, colliders: this.world.colliders },
        bus, particles: this.particles, physics: this.physics,
      });
    }

    progress(0.94, 'inking the dials');
    const hudMod = await optional('./ui/hud.js', 'hud', missing);
    if (hudMod && hudMod.HUD) {
      for (const p of this.players) {
        p.hud = new hudMod.HUD({
          container: this.hudLayer, playerIndex: p.index, settings: Settings, bus,
        });
      }
      this.hud = this.players[0] ? this.players[0].hud : null;
    }

    const menuMod = await optional('./ui/menu.js', 'menu', missing);
    if (menuMod && menuMod.MenuSystem) {
      this.menu = new menuMod.MenuSystem({
        container: this.menuLayer, settings: Settings, bus, input: this.input, game: this,
      });
    }

    progress(0.97, 'opening the lobby');
    const netMod = await optional('./net/net.js', 'net', missing);
    if (netMod && netMod.NetSession) {
      this.net = new netMod.NetSession({ bus, world: this.world, game: this });
    }
    const ssMod = await optional('./net/splitscreen.js', 'splitscreen', missing);
    if (ssMod && ssMod.Splitscreen) {
      this.splitscreen = new ssMod.Splitscreen({ game: this });
    }

    this._installResize();
    this._installDebugOverlay();
    this._installGlobalKeys();
    progress(1, 'ready');

    if (missing.length) {
      console.warn('[main] booted without:', [...new Set(missing)].join(', '));
    }
    window.__GAME__ = this;
    return this;
  }

  _fallbackLighting() {
    const tod = TIME_OF_DAY[DEFAULT_TIME_OF_DAY];
    const sun = new THREE.DirectionalLight(tod.sunColor, tod.sunIntensity);
    sun.position.copy(tod.sunDirection).multiplyScalar(400);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = 900;
    const s = 260;
    sun.shadow.camera.left = -s; sun.shadow.camera.right = s;
    sun.shadow.camera.top = s; sun.shadow.camera.bottom = -s;
    sun.shadow.normalBias = 0.05;
    this.scene.add(sun);
    this.scene.add(new THREE.HemisphereLight(
      tod.ambientSky, tod.ambientGround, tod.ambientIntensity));
    this.scene.background = tod.skyMid.clone();
    this.scene.fog = new THREE.FogExp2(tod.hazeColor.clone(), tod.hazeDensity);
    this._fallbackSun = sun;
  }

  async _createVehicles(progress) {
    const missing = this.missing;
    const physMod = await optional('./core/physics.js', 'physics', missing);
    if (physMod && physMod.PhysicsWorld) {
      this.physics = new physMod.PhysicsWorld({ world: this.world, gravity: -22 });
    }

    const tuneMod = await optional('./vehicle/tuning.js', 'tuning', missing);
    const vehMod = await optional('./vehicle/vehicle.js', 'vehicle', missing);
    const visMod = await optional('./vehicle/vehicleVisual.js', 'vehicleVisual', missing);
    const camMod = await optional('./vehicle/camera.js', 'chaseCamera', missing);
    if (!vehMod || !vehMod.Vehicle) return;

    const carIds = tuneMod && tuneMod.CAR_LIST ? tuneMod.CAR_LIST : ['default'];
    const tuningFor = tuneMod && tuneMod.tuningFor ? tuneMod.tuningFor : () => ({});

    // Start everyone on the road, spaced along it, facing the right way.
    const start = this.world.respawnPointNear(-480, 40);
    const spawn = (i) => {
      const p = this.world.respawnPointNear(
        start.position.x + Math.cos(start.heading) * i * 7,
        start.position.z - Math.sin(start.heading) * i * 7);
      return p;
    };

    // Which car the player drives. Every entry in CAR_LIST is a genuinely
    // different machine — different mass, wheelbase, track, torque curve, grip
    // and body class — but the player was hard-wired to carIds[0], which is the
    // kei trolley whose own description warns that it tips. Pick from Settings,
    // and fall back to the tuned all-rounder rather than to index 0.
    const savedCar = Settings.get('car', '');
    const playerCar = carIds.indexOf(savedCar) >= 0
      ? savedCar
      : (carIds.indexOf('thunderhead') >= 0 ? 'thunderhead' : carIds[0]);
    this.playerCar = playerCar;
    // Surfaced for the pause menu's car picker: id, display name and class.
    this.carList = carIds.map((id) => {
      const t = tuningFor(id) || {};
      return { id, name: t.name || id, className: t.class || '' };
    });

    const playerCount = 1;
    for (let i = 0; i < playerCount; i++) {
      const at = spawn(i);
      const vehicle = new vehMod.Vehicle({
        world: this.world, physics: this.physics,
        tuning: tuningFor(playerCar), tuningId: playerCar,
        position: at.position, heading: at.heading,
        index: i, isPlayer: true,
      });
      this.vehicles.push(vehicle);
      const player = {
        index: i, vehicle, camera: null, visual: null,
        input: makeInput(), hud: null, name: Settings.get('playerName'),
      };
      if (visMod && visMod.VehicleVisual) {
        player.visual = new visMod.VehicleVisual({
          scene: this.scene, vehicle,
          paintIndex: Settings.get('carPaint', 3),
          quality: this.state.quality,
        });
      }
      if (camMod && camMod.ChaseCamera) {
        player.camera = new camMod.ChaseCamera({
          vehicle, camera: this.camera, settings: Settings, world: this.world,
        });
      }
      this.players.push(player);
    }

    // Keep the factories around so the car can be swapped live (see setCar).
    this._vehMod = vehMod;
    this._visMod = visMod;
    this._tuningFor = tuningFor;

    // Opponents. Zen mode ships with an empty road — the whole AI pathway
    // stays intact behind this setting for the day racing comes back.
    const wantOpponents = Settings.get('aiOpponents', false);
    const aiMod = wantOpponents ? await optional('./gameplay/ai.js', 'ai', missing) : null;
    const opponentCount = !wantOpponents ? 0 : Settings.atLeast('medium') ? 7 : 4;
    const personalities = ['clean', 'aggressive', 'drifter', 'shortcutter', 'blocker'];
    for (let i = 0; i < opponentCount; i++) {
      const at = spawn(i + 1);
      const id = carIds[(i + 1) % carIds.length];
      const vehicle = new vehMod.Vehicle({
        world: this.world, physics: this.physics,
        tuning: tuningFor(id), tuningId: id,
        position: at.position, heading: at.heading,
        index: this.vehicles.length, isPlayer: false,
      });
      this.vehicles.push(vehicle);
      if (visMod && visMod.VehicleVisual) {
        new visMod.VehicleVisual({
          scene: this.scene, vehicle,
          paintIndex: (i + 2) % CAR_PAINTS.length, quality: this.state.quality,
        });
      }
      if (aiMod && aiMod.AIDriver) {
        this.aiDrivers.push(new aiMod.AIDriver({
          vehicle, network: this.world.network, world: this.world,
          skill: Math.min(1, 0.86 + i * 0.02 + ({ rookie: -0.12, pro: 0, legend: 0.08 }[Settings.get('difficulty', 'pro')] || 0)),
          personality: personalities[i % personalities.length],
        }));
      }
    }
    if (aiMod && aiMod.AIDirector) {
      this.aiDirector = new aiMod.AIDirector({
        vehicles: this.vehicles, network: this.world.network,
        world: this.world, drivers: this.aiDrivers,
      });
    }
    /* OVERDRIVE HORIZON: civilian traffic, coins, minimap + quest HUD. */
    this.trafficDrivers = [];
    if (Settings.get('traffic', true)) {
      try {
        const n = ({ low: 10, medium: 16, high: 22, ultra: 26 }[this.state.quality] || 16);
        this.trafficDrivers = spawnCivilians({
          game: this, vehMod, visMod, aiMod, carIds, tuningFor, count: n });
      } catch (err) { console.error('[main] civilians failed', err); }
    }
    try {
      this.coins = new Coins({ scene: this.scene, world: this.world, bus, EV });
      this.ohHud = new OverdriveHud({ world: this.world });
      Progress.on((type, q) => {
        if (type !== 'quest') return;
        bus.emit(EV.UI_TOAST, { text: `QUEST DONE  ${q.name.toUpperCase()}  +${q.reward}`, icon: '', color: HEX.popYellow, ms: 3200 });
        if (q.unlock != null) bus.emit(EV.UI_TOAST, { text: `NEW SKIN  ${(CAR_PAINTS[q.unlock] || {}).name}`, icon: '', color: HEX.popMagenta, ms: 3600 });
      });
      this._questTimers = { drift: 0 };
      bus.on(EV.NEAR_MISS, (e) => { if (!e || !e.vehicle || e.vehicle.isPlayer) Progress.add('nearMiss'); });
      bus.on(EV.CAR_DRIFT, (e) => {
        if (e && e.vehicle && !e.vehicle.isPlayer) return;
        const now = performance.now();
        if (now - (this._lastDriftQ || 0) > 1500) { this._lastDriftQ = now; Progress.add('drifts'); }
      });
      bus.on(EV.RACE_FINISH, (r) => {
        const place = r && (r.playerPlace || (r.player && r.player.place) || 0);
        if (place >= 1 && place <= 3) Progress.add('podiums');
        if (place === 1) Progress.add('wins');
      });
    } catch (err) { console.error('[main] overdrive systems failed', err); }
    if (progress) progress(0.86, 'lining up on the grid');
  }

  // -------------------------------------------------------------------------
  // Loop
  // -------------------------------------------------------------------------

  start() {
    if (this._running) return;
    this._running = true;
    this._lastTime = performance.now();
    const tick = (now) => {
      if (!this._running) return;
      this._frame(now);
      this._raf = requestAnimationFrame(tick);
    };
    this._raf = requestAnimationFrame(tick);
  }

  stop() {
    this._running = false;
    if (this._raf) cancelAnimationFrame(this._raf);
  }

  _frame(now) {
    // Clamp so an alt-tab or a long GC pause cannot fling the simulation.
    const wall = Math.min((now - this._lastTime) / 1000, 0.25);
    this._lastTime = now;
    this.simulate(wall);
    this.render();

    this._fpsAccum += wall;
    this._fpsFrames++;
    if (this._fpsAccum >= 0.4) {
      this.fps = Math.round(this._fpsFrames / this._fpsAccum);
      this._fpsAccum = 0;
      this._fpsFrames = 0;
      if (this._debugOn) this._updateDebug();
    }
  }

  /** Advance the world by `wall` seconds using fixed sub-steps. */
  simulate(wall) {
    const st = this.state;
    st.dt = wall;

    if (this.input) {
      try {
        this.input.update(wall);
        for (const p of this.players) {
          const s = this.input.stateFor(p.index);
          if (s) p.input = s;
        }
      } catch (err) { console.error('[main] input update threw', err); this.input = null; }
    }

    const p0 = this.players[0];
    if (p0 && p0.input) {
      // Only OPEN the menu from here. While it is visible the menu owns every
      // input (its own Esc handler, ui.back, the Options tap below) — toggling
      // from both places double-fires on the same keypress.
      if (p0.input.pause && this.menu && !this.menu.visible) {
        this.menu.show('pause');
      }
      if (p0.input.camToggle && p0.camera && p0.camera.cycleMode) p0.camera.cycleMode();
      // The map is a live overlay, so unlike the pause menu it toggles from
      // here whether or not the menu is currently visible.
      if (p0.input.mapToggle && this.menu && this.menu.toggleMap) {
        this.menu.toggleMap();
      }
    }

    if (st.paused) return;

    this._accum += wall;
    let steps = 0;
    while (this._accum >= FIXED_DT && steps < MAX_SUBSTEPS) {
      this._accum -= FIXED_DT;
      steps++;
      this._fixedStep(FIXED_DT);
    }
    // If we blew the substep budget, drop the backlog rather than fall behind.
    if (this._accum > FIXED_DT * MAX_SUBSTEPS) this._accum = 0;

    st.elapsed += wall;
    st.frame++;
  }

  _fixedStep(dt) {
    const st = this.state;

    for (let i = 0; i < this.aiDrivers.length; i++) {
      const d = this.aiDrivers[i];
      if (d && d.update) {
        try { d.update(dt, st); } catch (err) { console.error('[main] ai threw', err); this.aiDrivers[i] = null; }
      }
    }
    if (this.aiDirector && this.aiDirector.update) {
      try { this.aiDirector.update(dt, st); } catch (err) { console.error('[main] aiDirector threw', err); this.aiDirector = null; }
    }

    for (const d of this.trafficDrivers || []) {
      try { d.update(dt, st); } catch (err) { console.error('[main] civilian threw', err); d.update = null; }
    }
    this._civTick = (this._civTick || 0) + dt;
    if (this._civTick >= 1 && this.trafficDrivers && this.trafficDrivers.length) {
      maintainCivilians(this.trafficDrivers, this, this._civRng || (this._civRng = makeRng('civ-maint')), this._civTick);
      this._civTick = 0;
    }
    if (this.coins && this.players[0] && this.players[0].vehicle) {
      const pv = this.players[0].vehicle;
      this.coins.update(dt, pv, pv.damage);
      Progress.max('topSpeed', Math.floor((pv.speed != null ? pv.speed : pv.velocity.length()) * 3.6));
    }
    for (const p of this.players) {
      if (p.vehicle && p.vehicle.setInput) p.vehicle.setInput(p.input);
    }
    for (let i = 0; i < this.vehicles.length; i++) {
      const v = this.vehicles[i];
      if (!v || !v.update) continue;
      try { v.update(dt, st); } catch (err) {
        console.error('[main] vehicle update threw', err);
        this.vehicles[i] = null;
      }
    }
    if (this.physics && this.physics.step) {
      try { this.physics.step(dt); } catch (err) { console.error('[main] physics threw', err); this.physics = null; }
    }
    if (this.race && this.race.update) {
      try { this.race.update(dt, st); } catch (err) { console.error('[main] race threw', err); this.race = null; }
    }
    if (this.powerplay && this.powerplay.update) {
      try { this.powerplay.update(dt, st); } catch (err) { console.error('[main] powerplay threw', err); this.powerplay = null; }
    }
    if (this.scoring && this.scoring.update) {
      try { this.scoring.update(dt, st); } catch (err) { console.error('[main] scoring threw', err); this.scoring = null; }
    }
    if (this.net && this.net.update) {
      try { this.net.update(dt, st); } catch (err) { console.error('[main] net threw', err); this.net = null; }
    }
  }

  /**
   * Swap the player's car (and/or its paint) in place, without a reload.
   *
   * The whole vehicle is rebuilt rather than mutated: tuning feeds derived
   * values all over the Vehicle constructor (inertia tensor, spring rates,
   * final drive, wheel mounts), and the visual's geometry is lofted once from
   * the class and dimensions. Reusing either would leave half the car on the
   * old spec. The pose is carried across so you resume exactly where you were.
   */
  setCar(id, paintIndex) {
    const p = this.players && this.players[0];
    if (!p || !this._vehMod || !this._vehMod.Vehicle) return false;
    const carId = (this.carList || []).some((c) => c.id === id) ? id : this.playerCar;
    const paint = paintIndex === undefined
      ? Settings.get('carPaint', 3) : paintIndex;

    const old = p.vehicle;
    const pos = old.position.clone();
    const heading = Math.atan2(old.forward.x, old.forward.z);
    const speed = old.velocity.length();

    if (p.visual && p.visual.dispose) {
      try { p.visual.dispose(); } catch (err) { console.error('[main] visual dispose', err); }
    }
    const i = this.vehicles.indexOf(old);
    if (i >= 0) this.vehicles.splice(i, 1);

    const vehicle = new this._vehMod.Vehicle({
      world: this.world, physics: this.physics,
      tuning: this._tuningFor(carId), tuningId: carId,
      position: pos, heading,
      index: p.index, isPlayer: true,
    });
    // Hand back the momentum, so a swap at speed is not a dead stop.
    vehicle.velocity.copy(vehicle.forward).multiplyScalar(speed);
    this.vehicles.push(vehicle);
    p.vehicle = vehicle;

    if (this._visMod && this._visMod.VehicleVisual) {
      p.visual = new this._visMod.VehicleVisual({
        scene: this.scene, vehicle, paintIndex: paint, quality: this.state.quality,
      });
    }
    if (p.camera) { p.camera.vehicle = vehicle; p.camera._snapNext = true; }
    if (p.hud) p.hud.vehicle = vehicle;
    this.playerCar = carId;
    return true;
  }

  /** Presentation: cameras, visuals, FX, world streaming, post, HUD. */
  render() {
    const st = this.state;
    const dt = st.dt;

    for (const p of this.players) {
      if (p.camera && p.camera.update) {
        try { p.camera.update(dt, st); } catch (err) { console.error('[main] camera threw', err); p.camera = null; }
      }
    }
    if (!this.players.length || !this.players[0].camera) this._freeCamera(dt);

    for (const v of this.vehicles) {
      if (v && v.visual && v.visual.update) {
        try { v.visual.update(dt, st); } catch (err) { console.error('[main] visual threw', err); v.visual = null; }
      }
    }

    if (this.sky && this.sky.update) {
      try {
        this.sky.update(dt, st);
        if (this.sky.preset) st.timeOfDay = this.sky.preset;
      } catch (err) { console.error('[main] sky threw', err); this.sky = null; }
    }
    /* OVERDRIVE HORIZON: a slow, real-sun drift. The session opens in golden
       afternoon and, after three minutes of play, eases into ember sunset over
       a minute, so the light a player remembers has actually moved. */
    if (!this._sunDrift && this.state.elapsed > 180 && this.sky && this.sky.setTimeOfDay
        && Settings.get('timeOfDay') === 'goldenAfternoon') {
      this._sunDrift = true;
      this.sky.setTimeOfDay('emberSunset', 60);
    }
    if (this.ohHud && this.players[0] && this.players[0].vehicle) {
      const pv = this.players[0].vehicle;
      const f = _fwd.set(0, 0, 1).applyQuaternion(pv.quaternion);
      this.ohHud.update({
        x: pv.position.x, z: pv.position.z, heading: Math.atan2(f.x, f.z),
        rivals: this.aiDrivers.filter((d) => d && d.v).map((d) => d.v.position),
        coins: this.coins,
      });
    }
    if (this.world) this.world.update(dt, st);
    if (this.particles && this.particles.update) {
      try { this.particles.update(dt, st); } catch (err) { console.error('[main] particles threw', err); this.particles = null; }
    }
    if (this.fx && this.fx.update) {
      try { this.fx.update(dt, st); } catch (err) { console.error('[main] fx threw', err); this.fx = null; }
    }

    // Drive the post-processing from what the car is doing.
    const v0 = this.players[0] && this.players[0].vehicle;
    if (this.postfx && v0) {
      const sp = clamp01(((v0.speed || 0) - 22) / 62);
      this.postfx.speed = damp(this.postfx.speed || 0, sp, 6, Math.max(dt, 1e-4));
      this.postfx.boost = damp(this.postfx.boost || 0,
        v0.boosting ? 1 : 0, 8, Math.max(dt, 1e-4));
      if (this.postfx.setTimeOfDay && st.timeOfDay) this.postfx.setTimeOfDay(st.timeOfDay);
    }

    if (this.quality && this.quality.update) this.quality.update(dt);

    if (this.postfx && this.postfx.render) {
      try { this.postfx.render(dt, st); } catch (err) {
        console.error('[main] postfx render threw, falling back to direct render', err);
        this.postfx = null;
      }
    }
    if (!this.postfx) this.renderer.render(this.scene, this.camera);

    for (const p of this.players) {
      if (p.hud && p.hud.update) {
        try { p.hud.update(dt, st, p); } catch (err) { console.error('[main] hud threw', err); p.hud = null; }
      }
    }
    if (this.menu && this.menu.update) {
      try { this.menu.update(dt, st); } catch (err) { console.error('[main] menu threw', err); this.menu = null; }
    }
    if (this.audio && this.audio.update) {
      try { this.audio.update(dt, st); } catch (err) { console.error('[main] audio threw', err); this.audio = null; }
    }
  }

  /** Slow orbit used when no chase camera exists, so shots are never blank. */
  _freeCamera(dt) {
    const t = this.state.elapsed * 0.06;
    const r = 340;
    this.camera.position.set(Math.cos(t) * r, 160, Math.sin(t) * r);
    this.camera.lookAt(0, 30, 0);
  }

  // -------------------------------------------------------------------------
  // Plumbing
  // -------------------------------------------------------------------------

  _installResize() {
    const resize = () => {
      const w = CAPTURE.enabled ? CAPTURE.width : window.innerWidth;
      const h = CAPTURE.enabled ? CAPTURE.height : window.innerHeight;
      const dpr = CAPTURE.enabled ? 1 : Math.min(window.devicePixelRatio || 1, 2);
      if (this.quality && this.quality.resize) this.quality.resize(w, h, dpr);
      else {
        this.renderer.setPixelRatio(dpr);
        this.renderer.setSize(w, h, !CAPTURE.enabled);
      }
      if (CAPTURE.enabled) {
        this.canvas.style.width = w + 'px';
        this.canvas.style.height = h + 'px';
      }
      this.camera.aspect = w / h;
      this.camera.updateProjectionMatrix();
      if (this.postfx && this.postfx.resize) this.postfx.resize(w, h);
      for (const p of this.players) {
        if (p.hud && p.hud.setViewport) p.hud.setViewport(0, 0, w, h);
      }
    };
    window.addEventListener('resize', resize);
    this._resize = resize;
    resize();
  }

  _installGlobalKeys() {
    // Audio needs a user gesture; wake it on the first real interaction.
    const wake = () => {
      if (this.audio && this.audio.resume) this.audio.resume().catch(() => {});
      window.removeEventListener('keydown', wake);
      window.removeEventListener('pointerdown', wake);
      window.removeEventListener('gamepadconnected', wake);
    };
    window.addEventListener('keydown', wake);
    window.addEventListener('pointerdown', wake);
    window.addEventListener('gamepadconnected', wake);

    window.addEventListener('keydown', (e) => {
      if (e.code === 'F3') { e.preventDefault(); this.toggleDebug(); }
      if (e.code === 'F2') { e.preventDefault(); this.cycleTimeOfDay(); }
    });
  }

  cycleTimeOfDay() {
    const keys = Object.keys(TIME_OF_DAY);
    const cur = Settings.get('timeOfDay');
    const next = keys[(keys.indexOf(cur) + 1) % keys.length];
    Settings.set('timeOfDay', next);
    if (this.sky && this.sky.setTimeOfDay) this.sky.setTimeOfDay(next, 1.2);
    else this.state.timeOfDay = { ...TIME_OF_DAY[next] };
    bus.emit(EV.UI_TOAST, { text: TIME_OF_DAY[next].name });
  }

  toggleDebug() {
    this._debugOn = !this._debugOn;
    this._debugEl.style.display = this._debugOn ? 'block' : 'none';
    if (this._debugOn) this._updateDebug();
  }

  _installDebugOverlay() {
    const el = document.createElement('div');
    el.style.cssText =
      'position:fixed;left:8px;top:8px;z-index:60;display:none;pointer-events:none;' +
      'font:11px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;color:#fdf6e6;' +
      'background:#2a2440cc;padding:8px 10px;border-radius:6px;white-space:pre;';
    document.body.appendChild(el);
    this._debugEl = el;
  }

  _updateDebug() {
    const v = this.players[0] && this.players[0].vehicle;
    const info = this.renderer.info;
    const lines = [
      `SUNSET RUNNERS  ${this.fps} fps  tier=${this.state.quality}` +
      (this.quality ? `  scale=${(this.quality.scale || 1).toFixed(2)}` : ''),
      `draw ${info.render.calls}  tris ${info.render.triangles.toLocaleString()}  tex ${info.memory.textures}  geo ${info.memory.geometries}`,
      `tod ${this.state.timeOfDay && this.state.timeOfDay.name}  t=${this.state.elapsed.toFixed(1)}s`,
    ];
    if (v) {
      lines.push(
        `car  ${(v.speedKmh || 0).toFixed(0)} km/h  gear ${v.gear ?? '-'}  rpm ${(v.rpm || 0).toFixed(0)}`,
        `pos  ${v.position.x.toFixed(1)} ${v.position.y.toFixed(1)} ${v.position.z.toFixed(1)}`,
        `grnd ${v.groundedWheels ?? '?'}/4  air ${(v.airTime || 0).toFixed(2)}s  surf ${v.surface ?? '-'}` +
        `  drift ${v.drifting ? (v.driftAngle || 0).toFixed(2) : 'no'}`,
        `boost ${((v.boostAmount || 0) * 100).toFixed(0)}%  dmg ${((v.damage || 0) * 100).toFixed(0)}%`);
    }
    if (this.world) {
      lines.push(`tris(coll) ${this.world.tri ? (this.world.tri.triangleCount || 0).toLocaleString() : '-'}` +
        `  parts ${this.particles ? (this.particles.activeCount || 0) : '-'}`);
    }
    if (this.missing.length) lines.push(`missing: ${[...new Set(this.missing)].join(', ')}`);
    this._debugEl.textContent = lines.join('\n');
  }

  // -------------------------------------------------------------------------
  // Capture support: pose the world for a named review shot.
  // -------------------------------------------------------------------------

  applyShot(name, shot) {
    const st = this.state;
    const player = this.players[0];

    if (shot.tod) {
      if (this.sky && this.sky.setTimeOfDay) this.sky.setTimeOfDay(shot.tod, 0);
      else st.timeOfDay = { ...TIME_OF_DAY[shot.tod] };
    }
    if (shot.fov) {
      this.camera.fov = shot.fov;
      this.camera.updateProjectionMatrix();
    }

    // Where does the car go?
    let x = shot.at && shot.at.x, z = shot.at && shot.at.z, heading = shot.heading;
    if (shot.at && shot.at.route && this.world.network && this.world.network.buildRoute) {
      try {
        const route = this.world.network.buildRoute(shot.at.route);
        if (route && route.edges && route.edges.length) {
          const t = clamp01(shot.at.t ?? 0.3);
          const idx = Math.min(route.edges.length - 1,
            Math.floor(t * route.edges.length));
          const seg = route.edges[idx];
          const local = clamp01(t * route.edges.length - idx);
          const s = this.world.network.sample(seg.edgeId,
            seg.reversed ? 1 - local : local, this._sampleOut || (this._sampleOut = {}));
          if (s && s.point) {
            x = s.point.x; z = s.point.z;
            if (heading === undefined && s.tangent) {
              const dir = seg.reversed ? -1 : 1;
              heading = Math.atan2(s.tangent.x * dir, s.tangent.z * dir);
            }
          }
        }
      } catch (err) {
        console.warn(`[shot ${name}] route lookup failed, using coordinates`, err.message);
      }
    }
    if (x === undefined || z === undefined) { x = 0; z = 0; }

    if (player && player.vehicle) {
      const at = this.world.respawnPointNear(x, z);
      if (heading === undefined) heading = at.heading;
      // Prefer the exact requested spot when it was given as coordinates.
      if (shot.at && shot.at.x !== undefined) {
        this.world.sampleGround(x, z, _hit);
        at.position.set(x, _hit.point.y + 1.1, z);
      }
      player.vehicle.reset(at.position, heading);
      if (shot.speed) {
        _v0.set(Math.sin(heading), 0, Math.cos(heading)).multiplyScalar(shot.speed);
        if (player.vehicle.velocity) player.vehicle.velocity.copy(_v0);
      }
      if (shot.air && player.vehicle.velocity) player.vehicle.velocity.y = shot.air;

      const input = player.input;
      input.throttle = shot.speed ? 1 : 0;
      input.brake = 0;
      input.steer = shot.steer || 0;
      input.handbrake = shot.handbrake || 0;
      input.boost = shot.boost ? 1 : 0;
      // Freeze AI/player input handling so the pose does not drift.
      this._shotInputLock = input;

      if (player.camera) {
        if (shot.cam && player.camera.setMode) player.camera.setMode(shot.cam);
        if (player.camera.snap) player.camera.snap();
      }
    }

    if (this.postfx) {
      this.postfx.speed = shot.speed ? clamp01((shot.speed - 22) / 62) : 0;
      this.postfx.boost = shot.boost || 0;
      this.postfx.impact = 0;
    }

    // Explicit camera overrides win over the chase camera.
    this._shotEye = shot.eye || null;
    this._shotLook = shot.look || null;

    // Hide the HUD unless the shot is specifically reviewing it.
    const showHud = !!shot.hud;
    if (this.hudLayer) this.hudLayer.style.opacity = showHud ? '1' : '0';
    if (this.menuLayer) this.menuLayer.style.opacity = '0';
    if (this.menu && this.menu.hide) this.menu.hide();
  }

  captureStep(dt) {
    this.state.dt = dt;
    if (this._shotInputLock) {
      for (const p of this.players) p.input = this._shotInputLock;
    }
    if (this.state.paused) this.state.paused = false;
    this._accum += dt;
    let steps = 0;
    while (this._accum >= FIXED_DT && steps < MAX_SUBSTEPS) {
      this._accum -= FIXED_DT;
      steps++;
      this._fixedStep(FIXED_DT);
    }
    this.state.elapsed += dt;
    this.state.frame++;
  }

  captureRender() {
    this.render();
    if (this._shotEye) {
      this.camera.position.set(...this._shotEye);
      if (this._shotLook) this.camera.lookAt(...this._shotLook);
      this.camera.updateMatrixWorld();
      if (this.postfx && this.postfx.render) this.postfx.render(this.state.dt, this.state);
      else this.renderer.render(this.scene, this.camera);
    }
  }
}

// ---------------------------------------------------------------------------
// Entry point called by index.html
// ---------------------------------------------------------------------------

export async function boot({ canvas, hudLayer, menuLayer, boot: bootUI }) {
  const setProgress = (f, label) => {
    if (!bootUI) return;
    if (bootUI.fill) bootUI.fill.style.width = Math.round(clamp01(f) * 100) + '%';
    if (bootUI.status && label) bootUI.status.textContent = label;
  };

  const game = new Game({ canvas, hudLayer, menuLayer });
  await game.boot(setProgress);

  if (CAPTURE.enabled) {
    const banner = captureBanner('capturing…');
    if (bootUI && bootUI.el) bootUI.el.classList.add('gone');
    // One frame so every system has run once before we start posing shots.
    game.render();
    await nextFrame();
    const result = await runCaptureSequence({
      canvas,
      shots: GAME_SHOTS,
      prefix: 'game_',
      setup: (name, shot) => game.applyShot(name, shot),
      step: (dt) => game.captureStep(dt),
      render: () => game.captureRender(),
    });
    banner.textContent = `captured ${result.shots.length} shot(s), ${result.errorCount} error(s)`;
    return game;
  }

  // Normal play: hold the boot screen until the player asks to start, so the
  // first thing they hear is the audio context legally resumed by a gesture.
  const begin = () => {
    window.removeEventListener('keydown', begin);
    window.removeEventListener('pointerdown', begin);
    window.removeEventListener('gamepadconnected', begin);
    if (bootUI && bootUI.el) bootUI.el.classList.add('gone');
    if (game.audio && game.audio.resume) {
      game.audio.resume().then(() => {
        if (game.audio.music && game.audio.music.start) game.audio.music.start();
      }).catch(() => {});
    }
    // Zen flow: the first keypress puts you straight on the road. The menu is
    // one Esc away, not a gate in front of the driving.
  };
  window.addEventListener('keydown', begin);
  window.addEventListener('pointerdown', begin);
  window.addEventListener('gamepadconnected', begin);

  game.start();
  return game;
}
