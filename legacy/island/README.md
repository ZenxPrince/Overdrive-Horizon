# Dream Driver

A stylised open-world driving game in Three.js. No game engine, and **no asset
files of any kind** — every texture is painted procedurally onto a 2D canvas,
every mesh is generated in code, and every sound is synthesised with WebAudio.
Nothing is fetched at runtime; Three.js is vendored into `vendor/`.

The island is 1.8 km across: a seaside town on the west flats, a horseshoe bay
to the north, a terraced farm valley through the middle, a pine ridge and
quarry to the east, and a volcano with a switchback climb to the south-east.
85 road segments, 9 named routes.

## Running it

No build step, no npm, no dependencies. Just serve the folder:

```bash
python3 tools/serve.py 8099
```

Then open <http://localhost:8099>.

Any static server works — the dev server here additionally accepts screenshot
uploads from the in-page capture harness (see below), which is only used by the
automated visual tests.

## Controls

| Action | Keyboard | DualSense |
| --- | --- | --- |
| Accelerate | `W` / `↑` | `R2` |
| Brake / reverse | `S` / `↓` | `L2` |
| Steer | `A` `D` / `←` `→` | Left stick |
| Look around | — | Right stick |
| Boost | `Shift` | `◯` (or `R1`) |
| Bunny hop | `Space` | `✕` |
| Handbrake | `Ctrl` / `Z` | `◻` |
| Back to road | `R` | `L1` |
| Look back | `Tab` | `L3` |
| Camera | `C` | `△` |
| Map | `M` | Touchpad |
| Time of day | `F2` | — |
| Debug overlay | `F3` | — |
| Pause | `Esc` | `Options` |

Xbox pads and generic gamepads are supported too, with the correct glyphs shown
in the controls screen.

The map is an overlay, not a pause — the world keeps running behind it, and you
can keep driving while it is open. The camera cycles between three third-person
views; the cockpit rigs are deliberately not in the rotation.

## Layout

```
src/art/        palette (the art bible), cel shader, sky, water, foliage
src/core/       renderer, post-processing, procedural textures, collision,
                rigid-body physics, audio synthesis, settings, RNG/noise
src/world/      heightfield island, road graph + road meshes, terrain, town,
                destructible props
src/vehicle/    car tuning, raycast vehicle physics, car meshes, chase camera
src/fx/         GPU particles, FX director (smoke, sparks, skid decals)
src/ui/         HUD, menus and the island map
src/dev/        screenshot capture harness used by the automated tests
tests/          per-module preview pages plus the seam auditor and the
                headless driving stress test
tools/          dev server and the headless-Chrome screenshot runner
```

`CONTRACTS.md` documents the interface every module implements, and
`AGENT_BRIEF.md` is the brief the build agents worked from.

## Tests

The test pages render headlessly in Chrome and write a PNG report to
`captures/`:

```bash
python3 tools/shot.py tests/imports.html --expect imports_report_v1 --report imports_ --label v1
python3 tools/shot.py tests/seams.html   --expect seams_report_v1   --report seams_   --label v1
python3 tools/shot.py tests/drive.html   --expect drive_report_v1   --report drive_   --label v1 \
    --extra 'sim=180&cars=3&chaos=0.6'
```

- `imports.html` — every module loads and exports what `CONTRACTS.md` promises.
- `seams.html` — raycasts the drivable surface along every road looking for
  holes, lips, drops and mis-tagged surfaces, and checks that ground roads join
  bridge and tunnel decks continuously.
- `drive.html` — simulates minutes of deliberately abusive driving and maps
  every stuck / inverted / below-terrain / teleport incident onto the island.

## Known issues

- The chase camera can clip terrain in tight cuttings.
- `K07` ("Quarry Adit") is drivable but far steeper than any real road — its
  endpoints are 46 m apart vertically over 109 m of ground.
- The river and rice paddies are disabled (their generators place water over
  open ground); the `riverWater` / `paddyWater` settings keys remain for
  development but are not exposed in the menu.
- Multiplayer, powerplays and race modes are not implemented.
