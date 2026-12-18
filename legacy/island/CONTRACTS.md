# MODULE CONTRACTS — read this before writing a single line

**Project**: `SUNSET RUNNERS` — a stylised arcade open-world racer in Three.js.
Forza Horizon's free-roam joy + Burnout Paradise's takedowns/crash energy +
Split/Second's world-destroying powerplays, drawn like a Kazuo Oga Ghibli
background that got hit by Satoshi Kon's *Paprika* colour palette.

> **These contracts are law.** Many agents work in parallel on disjoint files.
> If you need something not exported here, DO NOT invent a cross-module import —
> add it to your own module, or accept it as a constructor option. Never edit a
> file you do not own.

---

## 0. Hard technical rules

- **Three.js `0.185.1`, vendored at `vendor/three/`.** Import as bare specifiers
  (`import * as THREE from 'three'`, `import {EffectComposer} from 'three/addons/postprocessing/EffectComposer.js'`).
  The import map in `index.html` resolves these. **Never** import from a CDN,
  never add an npm dependency, never use a bundler. Plain ES modules only.
- **No build step. No TypeScript. No JSX.** Modern JS (ES2022) is fine.
- **Zero external assets.** No `.glb`, `.png`, `.mp3`, no fetches. Every texture
  is generated procedurally (2D canvas or shader), every mesh is generated in
  code, every sound is synthesised with WebAudio. This is non-negotiable — the
  game must run from a bare `file` tree with no downloads.
- **Colour management**: `renderer.outputColorSpace = THREE.SRGBColorSpace`,
  ACES-ish tonemapping is applied in post. Material colours are **linear**
  (use `COL.*` from `src/art/palette.js`). Canvas-authored textures are **sRGB**
  (`texture.colorSpace = THREE.SRGBColorSpace`; use `HEX.*`/`SRGB.*`).
- **Never allocate in the update path.** No `new THREE.Vector3()` inside
  `update()`. Hoist scratch vectors to module scope. This is a 60fps game.
- **Dispose properly.** Every system exposes `dispose()` that frees geometry,
  material and texture GPU handles.
- **Determinism.** Anything that generates world content MUST take an RNG from
  `src/core/rng.js` and never touch `Math.random()`. Same seed ⇒ same world,
  on every machine. Multiplayer and the screenshot harness depend on this.
- **Guard every optional dependency.** `if (this.foo) this.foo.bar()`. A missing
  sibling system must degrade, not throw — agents land at different times.

## 1. Art direction

`src/art/palette.js` is the art bible and **already exists**. Read it. Use
`HEX`, `COL`, `SRGB`, `TIME_OF_DAY`, `SURFACE`, `SURFACE_PROPS`, `CAR_PAINTS`,
`lerpTimeOfDay`. Do not hardcode a colour that is not derived from it.

The five commandments, repeated because they are the whole look:
1. No pure black, no pure white, ever.
2. Shadows are **cool** (indigo/violet), light is **warm** (cream/amber). The
   hue *shifts*; it does not merely darken.
3. Cel banding — 2-4 tone steps, narrow-but-soft transition, plus a wide warm
   wrap/rim term. Never raw smooth Lambert.
4. No hard polygon silhouette against the sky — outline or soften everything.
5. Distance goes warm cream/rose (aerial perspective), never grey fog.

## 2. World coordinate conventions

- **Y is up.** Metres. 1 unit = 1 metre.
- The playable island spans roughly **x,z ∈ [-900, 900]**, sea level at `y = 0`,
  highest peak ≈ `y = 210`.
- Cars are ~4.3 m long, ~1.9 m wide, ~1.25 m tall, wheelbase 2.6 m, track 1.6 m.
- Road default width **12 m** (two lanes + shoulder); alley shortcuts 5–7 m.
- Speeds in m/s internally. Display km/h (`* 3.6`). Top speed ≈ 92 m/s (330 km/h)
  with boost.

## 3. Shared object shapes (plain objects, no classes across module lines)

```js
// A surface hit, returned by World.raycastDown / World.sampleGround.
// Reused/mutated in place — never retain it.
Hit = {
  hit: boolean,
  point: THREE.Vector3,   // world position of the surface
  normal: THREE.Vector3,  // unit, points away from the surface
  distance: number,       // along the ray
  surface: number,        // SURFACE.* enum
  object: any|null,       // owning object, if any (destructible, road segment…)
}

// The per-frame simulation snapshot every system may read. Owned by main.js.
GameState = {
  dt: number, elapsed: number, frame: number,
  paused: boolean, mode: string,     // 'freeroam'|'race'|'menu'|'photo'
  players: Player[],                 // 1 in normal play, 2 in splitscreen
  timeOfDay: object,                 // a lerped TIME_OF_DAY preset
  quality: 'low'|'medium'|'high'|'ultra',
}

// One human-controlled entry.
Player = {
  index: number, vehicle: Vehicle, camera: ChaseCamera,
  input: InputState, hud: object, name: string,
}

// Produced by input.js each frame. Values already smoothed & deadzoned.
InputState = {
  throttle: number,   // 0..1
  brake: number,      // 0..1
  steer: number,      // -1..1  (-1 = left)
  handbrake: number,  // 0..1
  boost: number,      // 0..1
  lookBack: boolean,
  reset: boolean,     // tapped this frame
  horn: boolean,
  camToggle: boolean, // tapped this frame
  pause: boolean,     // tapped this frame
  ui: { up:bool, down:bool, left:bool, right:bool, confirm:bool, back:bool },
  device: 'keyboard'|'gamepad', gamepadIndex: number|null,
}
```

## 4. Module registry — exact exports, one owner each

Every system follows the same lifecycle shape unless noted:

```js
export class XSystem {
  constructor(opts)      // never touches the DOM/GL beyond what it owns
  update(dt, state)      // called every frame; MUST NOT allocate
  dispose()
}
```

### `src/core/rng.js` — OWNER: foundation
```js
export function makeRng(seed: number|string): {
  next(): number,                      // [0,1)
  int(min, max): number,               // inclusive
  range(min, max): number,
  pick<T>(arr: T[]): T,
  chance(p: number): boolean,
  gauss(mean?, sd?): number,
  fork(salt: string|number): Rng,      // independent stream, deterministic
}
export function hash2(x: number, y: number): number   // [0,1) lattice hash
export function valueNoise2(x, y): number             // [0,1) smooth
export function fbm2(x, y, octaves?, lacunarity?, gain?): number  // [0,1)
export function ridged2(x, y, octaves?): number       // [0,1)
```

### `src/core/events.js` — OWNER: foundation
```js
export class EventBus {
  on(name, fn): () => void
  once(name, fn): () => void
  off(name, fn): void
  emit(name, payload?): void   // must not throw if a listener throws — catch+console.error
}
export const bus: EventBus       // the global singleton everyone uses
```
Canonical event names (emit/listen exactly these):
`'car:impact' {vehicle, other, speed, point, normal, severity}`,
`'car:landed' {vehicle, airTime, speed, point, hard:boolean}`,
`'car:airborne' {vehicle, speed}`,
`'car:drift' {vehicle, angle, speed, active}`,
`'car:reset' {vehicle}`,
`'prop:destroyed' {prop, kind, point, impulse, mass}`,
`'takedown' {attacker, victim, point}`,
`'boost:start'|'boost:end' {vehicle}`,
`'powerplay:armed' {id, name}`, `'powerplay:fired' {id, point}`,
`'checkpoint' {vehicle, index, total, time}`,
`'lap' {vehicle, lap, laps, time, best}`,
`'race:start'`, `'race:finish' {results}`, `'countdown' {n}`,
`'score' {vehicle, kind, amount, combo, point}`,
`'ui:toast' {text, icon?, color?, ms?}`,
`'quality:changed' {tier}`.

### `src/core/settings.js` — OWNER: foundation
```js
export const Settings = {
  get(key, fallback), set(key, value), all(),
  qualityTier(): 'low'|'medium'|'high'|'ultra',   // auto-detected first run
  autoDetect(renderer): string,
}
```
Persist to `localStorage` under `sunsetrunners.settings`. Keys include
`quality`, `renderScale`, `bloom`, `motionBlur`, `outlines`, `shadows`,
`masterVolume`, `musicVolume`, `sfxVolume`, `fov`, `invertY`, `rumble`,
`showFps`, `timeOfDay`, `steerAssist`.

### `src/core/renderer.js` — OWNER: renderer agent
```js
export function createRenderer(canvas): THREE.WebGLRenderer
export class RenderQuality {                 // owns resolution scaling
  constructor(renderer, composer|null)
  setTier(tier): void
  resize(width, height, dpr): void
  update(dt): void                           // adaptive res to hold 60fps
  get scale(): number
}
```
Requirements: WebGL2, `antialias:false` (post handles AA), `powerPreference:'high-performance'`,
`logarithmicDepthBuffer:false`, shadow map `PCFSoftShadowMap`,
`toneMapping: THREE.NoToneMapping` on the renderer (tonemap happens in post),
`outputColorSpace: SRGBColorSpace`. Handle context-loss gracefully.

### `src/core/postfx.js` — OWNER: postfx agent
```js
export class PostFX {
  constructor(renderer, scene, camera, opts)
  render(dt, state): void                    // replaces renderer.render
  resize(w, h): void
  setTier(tier): void
  setCamera(camera): void                    // splitscreen re-target
  // driven by gameplay:
  speed: number        // 0..1 → radial blur + chromatic + speedline strength
  impact: number       // 0..1 → one-shot chromatic/shake punch, decays
  boost: number        // 0..1 → warm push + vignette bloom
  setTimeOfDay(preset): void
  dispose(): void
}
```
Chain (in order): render → depth-aware **painted outline** → SSAO-lite (ultra
only) → god rays from the sun → bloom (soft, wide, low threshold) → radial
speed blur + chromatic aberration → **watercolour edge-darkening + paper grain +
subtle canvas weave** → filmic tonemap (custom, warm shoulder) → vignette →
FXAA/SMAA → output. Everything must be a single fullscreen pass where possible;
budget ≤ 6 passes on `high`.

### `src/art/toon.js` — OWNER: shader agent
```js
export function createToonMaterial(opts): THREE.Material
// opts: {color, shadeColor?, rimColor?, steps?=3, rimPower?=2.4, rimStrength?=0.6,
//        specular?=0, map?, normalMap?, roughness?, outline?=true,
//        outlineWidth?=0.012, outlineColor?, wind?=0, windScale?=1,
//        emissive?, emissiveIntensity?, transparent?, opacity?, vertexColors?,
//        fog?=true, dither?=true, hatch?=false, receiveHaze?=true}
export function createOutlineMaterial(opts): THREE.Material  // inverted-hull
export function attachOutline(mesh, opts): THREE.Mesh
export function updateToonUniforms(preset, elapsed, camera): void  // global, once/frame
export const TOON_GLOBALS: { sunDir, sunColor, shadowTint, ambSky, ambGround,
  hazeColor, hazeDensity, time, wind, cameraPos }   // shared uniform objects
export function createWaterToonMaterial(opts)
export function createFoliageToonMaterial(opts)
```
Implementation: build on `THREE.MeshStandardMaterial`/`ShaderMaterial` with
`onBeforeCompile` injection so shadows, fog and instancing keep working. All
materials created here share `TOON_GLOBALS` uniform objects by reference so one
write relights the world. Must support `InstancedMesh` and skinning-free
vertex wind.

### `src/core/assets.js` — OWNER: texture agent
```js
export const Tex = {
  get(name, opts?): THREE.Texture     // cached, lazy, deterministic
  list(): string[]
  dispose(): void
}
```
Named procedural textures, all drawn on `OffscreenCanvas`/`canvas` with a
seeded RNG, tileable, with mip + anisotropy set, `colorSpace` correct:
`asphalt`, `asphaltWorn`, `roadLineDash`, `roadLineSolid`, `crosswalk`,
`dirtRoad`, `cobble`, `grassPainted`, `grassBlade`, `sand`, `rock`, `cliff`,
`bark`, `leafCluster`, `leafAlpha`, `blossomAlpha`, `plaster`, `plasterPink`,
`brick`, `roofTile`, `roofMetal`, `woodPlank`, `shoji`, `windowLit`, `fabric`,
`banner`, `signKanji`, `neonGlyph`, `smokePuff`, `dustPuff`, `sparkStreak`,
`speedLine`, `waterNormal`, `waterFoam`, `causticRamp`, `paperGrain`,
`canvasWeave`, `inkBrush`, `toonRamp3`, `toonRamp4`, `carPaintFlake`,
`headlightCookie`, `shadowBlob`, `crackDecal`, `skidDecal`, `leafScatter`,
`gravel`, `metalPlate`, `rustEdge`, `lanternPaper`, `tatami`, `awningStripe`.
Every one must look **hand-painted**: visible brush direction, colour variation,
NO procedural-noise-mush. Draw with layered strokes, not `Math.random()` pixels.

### `src/core/trimesh.js` — OWNER: collision agent
```js
export class TriGrid {                 // uniform-grid triangle soup, no BVH
  constructor(cellSize = 8)
  addGeometry(geometry, matrix, surface, object?): number  // returns groupId
  addTriangles(positions: Float32Array, surface, object?): number
  removeGroup(groupId): void
  build(): void                        // finalise buckets
  raycast(origin, dir, maxDist, out: Hit): boolean
  sphereContacts(center, radius, out: Contact[]): number  // Contact{normal,depth,surface,object}
  closestPoint(p, radius, out): boolean
  get triangleCount(): number
}
export class ColliderSet {             // analytic boxes/cylinders/spheres
  addBox(center, halfExtents, quaternion, surface, object?): number
  addSphere(center, radius, surface, object?): number
  addCylinder(center, radius, height, quaternion, surface, object?): number
  setEnabled(id, on): void
  remove(id): void
  raycast(origin, dir, maxDist, out: Hit): boolean
  sphereContacts(center, radius, out): number
  boxContacts(center, halfExtents, quaternion, out): number
}
```
Correctness bar: must be watertight against **tunnelling** and must never
produce a contact that pushes a car *into* geometry. Include a unit-test page
`tests/trimesh.html` that prints PASS/FAIL for ≥25 cases.

### `src/world/heightfield.js` — OWNER: terrain agent
```js
export class Heightfield {
  constructor({seed, size, resolution})
  height(x, z): number
  normal(x, z, out: THREE.Vector3): THREE.Vector3
  surfaceAt(x, z): number              // SURFACE.*
  slope(x, z): number                  // 0..1
  carveRoad(centerline: Vector3[], width, blend): void  // flatten under roads
  carveFlat(x, z, radius, y, blend): void               // building pads/plazas
  raycast(origin, dir, maxDist, out: Hit): boolean       // analytic, robust
  finalize(): void                     // bake after all carving
}
```
The island shape: a horseshoe bay to the north, a town on the west flats, a
terraced farm valley in the middle, a pine ridge and quarry to the east, one
big volcano-ish peak south-east with a switchback road. Beaches, cliffs, a
river from the peak to the bay. All from `fbm2`/`ridged2`, no assets.

### `src/world/terrain.js` — OWNER: terrain agent
```js
export class TerrainSystem {
  constructor({heightfield, scene, quality})
  update(dt, state): void              // LOD/chunk streaming around the camera
  dispose(): void
}
```
Chunked (LOD via skirted quadtree or 3 concentric rings), painterly triangle-
planar-blended material, contour-following colour bands, hand-painted edge where
grass meets sand/rock.

### `src/world/roadgraph.js` — OWNER: road agent
```js
export const ROAD_GRAPH = {            // authored data, deterministic
  nodes: [{id, pos:[x,y,z], kind}],
  edges: [{id, from, to, ctrl:[[x,y,z],…], width, kind, surface,
           banking?, oneway?, tunnel?, bridge?, guardrail?, name?}],
}
export class RoadNetwork {
  constructor(graph, heightfield)
  sample(edgeId, t, out): {point, tangent, normal, right, width, banking}
  edgeLength(edgeId): number
  nearest(x, z, out): {edgeId, t, lateral, point, tangent, width, onRoad:boolean}
  racingLine(edgeId, t, out): THREE.Vector3   // AI ideal line, banked & apexed
  buildRoute(name): {edges:[{edgeId, reversed}], length, checkpoints:[…]}
  routes(): string[]                    // 'coast-sprint','town-loop','summit-climb',…
}
```
`kind` ∈ `'highway'|'street'|'alley'|'dirt'|'ramp'|'bridge'|'tunnel'|'boardwalk'|'rooftop'`.
Roads must form a genuinely **loopable** network — you can drive forever without
dead ends — with 3-lane highway, tight town streets, cliff-edge coast road, a
switchback climb, and shortcut alleys that reconnect.

### `src/world/roads.js` — OWNER: road agent
```js
export class RoadSystem {
  constructor({network, heightfield, scene, collision})   // collision: {tri: TriGrid, colliders: ColliderSet}
  update(dt, state): void
  dispose(): void
}
```
Generates: road surface with correct banking + smooth vertical curvature, curbs,
painted lines (dashed/solid/crosswalk), worn tyre tracks, kerb rumble strips,
guardrails, tunnel shells, bridge decks with railings, sidewalk, drain grates,
street furniture anchors. **Surface continuity is a hard requirement**: no
seams, no steps at junctions, no gaps between road and terrain — cars must never
catch an edge. Junctions get proper fan geometry.

### `src/world/props.js` — OWNER: destructibles agent
```js
export class PropSystem {
  constructor({scene, collision, rng, heightfield, network})
  place(): void                          // deterministic scatter
  update(dt, state): void
  damageAt(point, radius, impulse, source): number  // returns props destroyed
  reset(): void                          // respawn everything (race restart)
  dispose(): void
}
```
Destructible kinds (each with a break animation, debris, sound event, score):
`crate`, `barrel`, `fence`, `marketStall`, `fruitCart`, `hayBale`, `lantern`,
`signBoard`, `mailbox`, `bench`, `plantPot`, `vendingMachine`, `bollard`,
`scaffold`, `billboard`, `waterTower`, `phoneBox`, `bamboo`, `snowmanStack`.
Use **instanced** rendering for intact props; swap to a small pool of
individually simulated debris chunks on break. Cap active debris (~220 pieces),
recycle oldest. Chunks are real rigid bodies (see physics contract) with
lifetime + sink-out fade.

### `src/world/town.js` — OWNER: town agent
```js
export class TownSystem {
  constructor({scene, collision, heightfield, network, rng, quality})
  update(dt, state): void
  dispose(): void
}
```
Procedural but *composed*: a seaside old town of 2-4 storey plaster+terracotta
buildings along the streets, shopfronts with awnings and hanging signs, a
covered market arcade you can drive through, a shrine with a torii gate and
stone steps, a lighthouse, a windmill, a rail viaduct, docks with cranes and
containers, a funfair with a ferris wheel, greenhouses, rice terraces with
wooden waterwheels, a hilltop observatory. Buildings must **read** at speed:
strong silhouettes, varied roof lines, warm window light, laundry lines,
bunting, vines, AC units, rooftop tanks, cats on walls. Interiors not needed but
every window gets depth (recessed frame) — no flat decal windows.

### `src/art/sky.js` — OWNER: sky agent
```js
export class SkySystem {
  constructor({scene, renderer, quality})
  setTimeOfDay(presetOrName, blendSeconds = 0): void
  get preset(): object                 // current lerped preset
  update(dt, state): void
  get sunLight(): THREE.DirectionalLight
  get sunScreenPos(): THREE.Vector2    // for god rays, NDC
  dispose(): void
}
```
Painted gradient dome + **volumetric-looking layered cumulus** (billboard-free:
use raymarched-lite shells or a curl-noise cloud shader on nested domes) with
hard-ish gouache edges and warm rim, drifting slowly. Plus: sun disc with
painted flare, distant rain veil, birds, a lens-warm horizon band. Owns the
directional light + shadow cascade config and the hemisphere ambient.

### `src/art/water.js` — OWNER: water agent
```js
export class WaterSystem {
  constructor({scene, renderer, heightfield, quality})
  update(dt, state): void
  splash(point, strength): void
  heightAt(x, z): number
  dispose(): void
}
```
Sea + river + rice-paddy surfaces. Stylised: flat-ish colour bands by depth,
animated white **outline foam** at the shoreline (distance-field, not a texture
scroll), painted ripple rings, cel-shaded specular glints, boat wakes, and a
car-driving-through-shallows spray hook.

### `src/art/foliage.js` — OWNER: foliage agent
```js
export class FoliageSystem {
  constructor({scene, heightfield, network, rng, quality, collision})
  update(dt, state): void
  disturb(point, radius, strength): void   // car pushes grass/leaves
  dispose(): void
}
```
Instanced: 6+ tree species (pine, cedar, broadleaf, cherry, palm, bamboo),
hedges, tall grass fields with wind waves, reeds, flowers, drifting blossom
petals and leaves as a global particle layer. Trees are cel-shaded canopies with
painted leaf-cluster silhouettes — **never** a flat billboard cross. Wind must
be a single global function shared with `toon.js` so everything sways coherently.

### `src/core/physics.js` — OWNER: physics agent
```js
export class PhysicsWorld {
  constructor({world, gravity = -22})
  addBody(opts): Body     // {mass, halfExtents|radius, position, quaternion,
                          //  restitution, friction, linearDamping, angularDamping,
                          //  ccd?:true, group, userData}
  removeBody(body): void
  step(dt): void          // fixed sub-steps internally, max 4
  raycast(origin, dir, maxDist, out: Hit, mask?): boolean
  sphereCast(origin, dir, radius, maxDist, out): boolean
  get bodies(): Body[]
}
export class Body { position, quaternion, velocity, angularVelocity, mass,
  applyImpulse(v, worldPoint?), applyForce(v), sleep(), wake(), asleep }
```
Used for debris, destructible chunks, cones, and the wrecked-car tumble. It is
NOT used for the player car (that's `vehicle.js`, a bespoke raycast vehicle).
Must be stable: no jitter at rest, sleeping bodies, sub-stepping, and speculative
contacts so fast debris never tunnels.

### `src/vehicle/tuning.js` — OWNER: vehicle agent
```js
export const CARS = { /* id: {name, class, mass, dims, wheelbase, track, … } */ }
export const CAR_LIST: string[]
export function tuningFor(id): object
```
≥ 8 cars across classes `'street'|'muscle'|'rally'|'super'|'kei'|'truck'`, each
with genuinely different feel (mass, power curve, grip balance, drift tendency,
boost yield, downforce, suspension travel, steer lock, brake bias).

### `src/vehicle/vehicle.js` — OWNER: vehicle agent
```js
export class Vehicle {
  constructor({world, physics, tuning, position, heading, index, isPlayer})
  setInput(input: InputState): void
  update(dt, state): void
  reset(position?, heading?): void
  respawnOnRoad(): void
  applyHit(impulse, point, other): void
  // read-only telemetry every other system reads:
  position, quaternion, velocity, forward, right, up,     // THREE objects
  speed, speedKmh, rpm, gear, throttle, steerAngle,
  onGround, groundedWheels, airTime, surface,
  drifting, driftAngle, driftIntensity, slipRatio,
  boostAmount, boosting, boostCharge,
  damage, wrecked, wheels: [{worldPos, contact, compression, spin, steer, slip, surface}]
  bodyBox: THREE.Box3
  dispose(): void
}
```
**Feel is the single most important thing in this codebase.** Requirements:
- 4-wheel raycast suspension (spring + damper, anti-roll bars), load-sensitive
  tyre friction with a proper **slip-curve** (peak then falloff) so drifts are
  controllable and catchable.
- Arcade-tuned: instant response, high grip, forgiving. Counter-steer assist,
  drift-hold, throttle-off rotation, weight transfer that you can *feel*.
- Airborne: pitch/roll air control, auto-level assist, landing normal-alignment
  so you never nose-dive into a wall on landing.
- **Anti-stuck, non-negotiable**: if the car is inverted, wedged, below terrain,
  or moving < 0.5 m/s with throttle held for > 1.2 s, self-right and nudge free.
  If still stuck after 2.5 s, respawn at the nearest road centreline facing
  along the road. Detect and escape geometry penetration every frame. It must be
  literally impossible to get permanently stuck.
- Speed-sensitive steering, ABS-ish brakes, e-brake drift initiation, boost with
  an earn/burn economy, downforce, top-speed drag, gearbox with shift kick.
- Collisions: swept body box vs `TriGrid`/`ColliderSet` with **slide** response
  (never a dead stop), wall-scrape sparks, and Burnout-style car-vs-car shunts.

### `src/vehicle/vehicleVisual.js` — OWNER: car-visual agent
```js
export class VehicleVisual {
  constructor({scene, vehicle, paintIndex, quality})
  update(dt, state): void
  dispose(): void
  get root(): THREE.Object3D
}
```
Procedurally built car mesh per class (no assets): body shell with real
character lines, greenhouse glass with painted reflection streaks, wheels with
spokes + brake discs + tyre sidewall lettering, exhaust, spoiler, lights.
Animated: suspension travel per wheel, wheel spin + steer, body squash on
landing, roll/pitch lean, brake-light/reverse-light/headlight state, boost
flames from the exhaust, progressive **damage** (dents via vertex displacement,
cracked glass, smoke at high damage, hanging bumper), driver head that leans
into corners, and a soft painted contact shadow.

### `src/vehicle/camera.js` — OWNER: camera agent
```js
export class ChaseCamera {
  constructor({vehicle, camera, settings})
  update(dt, state): void
  setMode(mode): void          // 'chase'|'close'|'hood'|'bumper'|'cinematic'|'orbit'|'photo'
  cycleMode(): void
  shake(strength, ms): void
  focusOn(target, seconds): void   // powerplay/takedown cutaway
  get mode(): string
}
```
Critically good camera: critically-damped spring follow, velocity look-ahead,
drift-aware yaw offset, speed FOV ramp (58° → 88°), roll on hard cornering,
ground-clearance raycast so it never clips terrain, landing dip, impact shake,
and a slow-motion takedown/crash cam.

### `src/fx/particles.js` — OWNER: particles agent
```js
export class ParticleSystem {
  constructor({scene, quality})
  emit(kind: string, opts): void   // {position, velocity?, count?, scale?, color?, life?, spread?, gravity?, drag?, spin?, fadeIn?}
  update(dt, state): void
  clear(): void
  dispose(): void
  get activeCount(): number
}
export const PARTICLE_KINDS: string[]
```
One `InstancedMesh` (or points) per blend-mode bucket, all animation on the GPU
from per-instance attributes; CPU only writes spawn data. Budget: 6000 live
particles at `high` with zero per-frame allocation. Kinds: `tyreSmoke`,
`dirtSpray`, `grassClipping`, `sandPlume`, `waterSpray`, `sparks`, `hotSparks`,
`debrisChunk`, `glassShard`, `woodSplinter`, `paperScrap`, `leaf`, `blossom`,
`boostFlame`, `boostRing`, `exhaustPuff`, `impactPuff`, `shockwave`,
`speedLine`, `driftRibbon`, `emberRise`, `dustDevil`, `splashRing`, `confetti`.
Each must look **painted**: soft brush-edge sprites from `Tex`, warm/cool
two-tone lighting, and NO grey circles.

### `src/fx/fx.js` — OWNER: fx-director agent
```js
export class FXDirector {
  constructor({scene, particles, audio, postfx, world, camera})
  update(dt, state): void
  dispose(): void
}
```
Listens on `bus` and turns gameplay into spectacle: per-wheel smoke/dust keyed
off slip + surface, skid decals on the road (pooled, fading), spark showers on
wall scrape, impact shockwaves, boost flames + heat shimmer + speedlines,
takedown slow-mo with a radial flash, prop destruction debris, blossom bursts
through trees, water spray in shallows, tyre-mark trails, and screen-space
speed streaks. Also owns the **decal pool** (skid marks, scorch, cracks).

### `src/core/audio.js` — OWNER: audio agent
```js
export class AudioEngine {
  constructor()
  resume(): Promise<void>        // must be called from a user gesture
  setListener(camera): void
  setVolumes({master, music, sfx}): void
  engine(vehicle): EngineVoice   // {update(dt, rpm, load, speed), stop()}
  play(name, opts?): void        // {position?, volume?, rate?, detune?}
  music: { start(), stop(), setIntensity(0..1), setMode(name) }
  update(dt, state): void
  dispose(): void
}
```
100% synthesised. Engine = layered sawtooth/pulse oscillators with per-cylinder
firing pulses, RPM-driven, plus intake whoosh, turbo spool + blow-off, exhaust
crackle on lift, and a distortion stage that opens under load. Named SFX:
`skid`, `gravel`, `impactLight/Medium/Heavy`, `crunch`, `glass`, `woodBreak`,
`metalScrape`, `boostIgnite`, `boostLoop`, `landing`, `whoosh`, `airTime`,
`countdownBeep`, `countdownGo`, `checkpoint`, `lapChime`, `takedown`,
`powerplayArm`, `powerplayFire`, `uiMove`, `uiConfirm`, `uiBack`, `horn`,
`crowdCheer`, `seagull`, `windLoop`, `waterLap`. Music: a warm, wistful Ghibli-
ish generative bed (piano/celesta/strings pads, modal) that layers up into a
driving percussive groove with race intensity. Never let it become a drone.

### `src/input/input.js` — OWNER: input agent
```js
export class InputManager {
  constructor({element, settings})
  update(dt): void
  stateFor(playerIndex): InputState
  get primaryDevice(): 'keyboard'|'gamepad'
  get gamepadCount(): number
  rumble(playerIndex, strong, weak, ms): void
  bind(action, code): void
  bindings(): object
  dispose(): void
}
```
Keyboard (WASD + arrows, Shift boost, Space handbrake, R reset, C camera, H horn,
Esc pause, F photo) **and** gamepad. **DualSense/PS5 must be first-class**: detect
by `gamepad.id` (`054c`/`0ce6`/`0df2`), map by the PS button layout with correct
face-button names shown in the UI (✕ = accelerate, ◻ = handbrake, R2 = throttle,
L2 = brake, R1 = boost, L1 = look back, touchpad = camera), analogue triggers,
proper radial deadzone + response curve on the left stick, and dual-rumble via
`vibrationActuator`. Also support Xbox pads and generic. Hot-plug. Two pads ⇒
splitscreen players. Never let a held key stick when the window loses focus.

### `src/gameplay/ai.js` — OWNER: ai agent
```js
export class AIDriver {
  constructor({vehicle, network, world, skill, personality})
  update(dt, state): void
  setRoute(route): void
  get progress(): number
}
export class AIDirector {
  constructor({vehicles, network, world})
  update(dt, state): void      // rubber-banding, aggression, catch-up
}
```
AI must drive the racing line convincingly: look-ahead cornering speed from
curvature, braking points, throttle modulation, drift through hairpins, use of
boost, obstacle avoidance, overtaking lines, recovery from a spin, and
Burnout-style aggression (they'll shunt you). Personalities: `'clean'`,
`'aggressive'`, `'drifter'`, `'shortcutter'`, `'blocker'`. Never cheat visibly.

### `src/gameplay/race.js` — OWNER: race agent
```js
export class RaceDirector {
  constructor({world, network, vehicles, bus})
  startEvent(eventId): void
  update(dt, state): void
  get standings(): Array<{vehicle, position, lap, progress, time, best}>
  get active(): boolean
  abandon(): void
}
export const EVENTS: Array<{id, name, type, route, laps, opponents, class, description}>
```
Types: `'circuit'`, `'sprint'`, `'timeAttack'`, `'eliminator'` (last place
explodes every 20 s), `'takedownDuel'`, `'stuntRun'`, `'speedTrapChain'`,
`'crashJunction'`. Plus free-roam **discoverables**: speed traps, drift zones,
jump distance records, smash-a-street-in-30 s, barn-find style hidden cars.
Countdown, checkpoints with big painted gates, wrong-way detection, DNF,
photo-finish, results screen data.

### `src/gameplay/powerplay.js` — OWNER: powerplay agent
```js
export class PowerplaySystem {
  constructor({world, scene, collision, bus, particles, physics})
  update(dt, state): void
  arm(id): void
  fire(id, byVehicle): void
  get armed(): string[]
  dispose(): void
}
```
Split/Second's signature: charged meter triggers world-altering set-pieces at
scripted locations — collapsing scaffold, a crane dropping a container, a
water-tower burst that floods a street, an exploding fuel truck, a ferris wheel
breaking loose and rolling, a bridge section dropping to open a **new route**, a
control-tower collapse. Each has telegraph → trigger → animated destruction →
persistent changed geometry (collision must update!) → optional new shortcut.

### `src/gameplay/scoring.js` — OWNER: scoring agent
```js
export class ScoreSystem {
  constructor({bus})
  update(dt, state): void
  get score(): number
  get combo(): number
  get multiplier(): number
  breakdown(): object
}
```
Drift (angle × speed × duration), air time & distance, near-miss, wall-ride,
takedown, prop smash chains, speed-trap peaks, clean-lap bonus. Escalating
combo with a decay timer, Burnout-style banked-vs-at-risk score, and juicy
event names for the HUD (`'BLOSSOM STORM'`, `'ROOFTOP RUNNER'`, …).

### `src/ui/hud.js` — OWNER: hud agent
```js
export class HUD {
  constructor({container, playerIndex, settings, bus})
  update(dt, state, player): void
  setViewport(x, y, w, h): void   // splitscreen
  toast(text, opts?): void
  dispose(): void
}
```
DOM + Canvas2D overlay (not WebGL). Hand-drawn Ghibli aesthetic: ink-brush
strokes, warm paper panels, watercolour bleeds, a wobbling hand-inked speedo
needle. Elements: analogue speedo + digital km/h, gear, boost meter that reads
like a paper lantern filling, drift/score popups with squash-stretch, combo
multiplier, minimap (rotated, painted), position/lap/time, checkpoint delta
(green/red), event objective banner, damage indicator, powerplay charge,
takedown flash, controller-glyph prompts that switch between keyboard and
DualSense automatically, and a photo-mode framing UI. Must stay legible at
speed and never cover the road.

### `src/ui/menu.js` — OWNER: menu agent
```js
export class MenuSystem {
  constructor({container, settings, bus, input})
  show(screen): void     // 'title'|'main'|'carSelect'|'events'|'settings'|'controls'|'multiplayer'|'results'|'pause'
  hide(): void
  update(dt, state): void
  get visible(): boolean
  dispose(): void
}
```
A gorgeous animated title (painted island vista, drifting clouds, the logo
brush-inked in), car select with a rotating showroom turntable and stat bars,
event board as a paper map with wax-seal pins, settings with live preview,
controls screen showing an actual drawn DualSense, and results with stamped
score cards. Fully navigable by keyboard AND gamepad. Animated transitions
(ink wipes, paper folds) — no instant DOM swaps.

### `src/net/net.js` — OWNER: netcode agent
```js
export class NetSession {
  constructor({bus, world, onRemoteJoin, onRemoteLeave})
  host(opts): Promise<{code: string}>
  join(code): Promise<void>
  leave(): void
  update(dt, state): void
  sendState(vehicle): void
  get peers(): Array<{id, name, vehicle, ping, car}>
  get status(): 'offline'|'connecting'|'hosting'|'joined'|'error'
  get isHost(): boolean
}
```
Authoritative-host, 20 Hz snapshots, client-side prediction + entity
interpolation with a 100 ms buffer, dead reckoning, snap-on-divergence, lag
compensation for takedowns, event replication (prop destruction, powerplays,
race start/finish). Transport: WebSocket to `server/relay.py` (a **stdlib-only**
Python RFC6455 relay you also write — no pip installs), with a graceful offline
fallback. Also `src/net/splitscreen.js` for 2-player local (two viewports, two
cameras, two HUDs, shared world) which must work with zero network.

### `src/world/world.js` — OWNER: integrator (already written — READ IT, don't edit)
The island and the one collision interface every vehicle talks to.
```js
export class World {
  heightfield, network, tri, colliders, terrain, roads, town, props, foliage, water
  missing: string[]                      // systems that failed to load
  async build(onProgress): Promise<World>
  update(dt, state): void

  // --- the queries you will actually use, all allocation-free -------------
  raycast(origin, dir, maxDist, out: Hit): boolean      // nearest across ALL layers
  raycastDown(x, y, z, maxDist, out: Hit, lift=0.6): boolean
  sampleGround(x, z, out: Hit, fromY=400): Hit          // never fails — always a floor
  sphereContacts(center, radius, out: Contact[]): number
  surfaceProps(surface): {grip, rollDrag, dustColor, dustRate, rumble, skid}
  waterHeightAt(x, z): number
  respawnPointNear(x, z, out?): {position: Vector3, heading: number}
  damageAt(point, radius, impulse, source): number
  reset(): void
}
export function makeHit(): Hit
```
`sampleGround` is the anti-stuck backstop: it always returns a surface, falling
back to the analytic heightfield, so a car can never fall through the world.

### `src/main.js`, `src/dev/shots.js`, `src/dev/capture.js`, `src/dev/preview.js`
OWNER: integrator. Read them, never edit them. `main.js` constructs every system
in dependency order and owns the fixed-timestep loop and the `GameState` object.

---

## 5. Definition of "AAA" for this project

A harsh art critic will compare screenshots of this against shipped AAA racers
and Ghibli film stills, blind. Your work is done when it wins. Specifically:

- **Silhouette & composition**: every shot has clear foreground/midground/
  background separation and a readable focal point. Depth is *drawn*, not fogged.
- **Colour**: a limited, deliberate palette with warm/cool contrast. No muddy
  desaturated middle. No "default Three.js grey-blue".
- **Detail cascade**: big shapes → medium props → fine texture. There must be
  something interesting at every distance. No empty flat ground, ever.
- **Light**: one dominant warm key, cool bounce fill, visible contact shadows,
  bloom only where it's earned, believable god rays.
- **Materials**: nothing looks like flat vertex colour or a plastic Phong ball.
  Every surface has painted texture direction and edge wear.
- **Motion**: at speed the frame is alive — dust, leaves, wobble, streaks,
  camera breathing. A static screenshot at 250 km/h should look *fast*.
- **No tells**: no visible tiling, no z-fighting, no shadow acne, no popping LOD,
  no flat-shaded terrain triangles, no untextured placeholder, no gaps at
  geometry seams, no floating objects, no intersecting geometry.

## 6. How to verify your work

```bash
python3 tools/serve.py 8099        # already running during the session
```
- `http://127.0.0.1:8099/index.html` — the game.
- `http://127.0.0.1:8099/index.html?capture=1&shots=<list>` — renders a fixed
  set of deterministic camera framings and POSTs each as
  `captures/<name>.png`, then sets `window.__CAPTURE_DONE__ = true`.
- `http://127.0.0.1:8099/tests/<name>.html` — module unit-test pages; each
  prints `PASS`/`FAIL` lines and sets `window.__TEST_RESULT__`.

Check the browser console for errors — **zero console errors is a hard gate**.
