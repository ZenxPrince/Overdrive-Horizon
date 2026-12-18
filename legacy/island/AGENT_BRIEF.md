# AGENT BRIEF — read this first, every time

You are one of several agents building **SUNSET RUNNERS**, a AAA-quality
stylised arcade open-world racing game in Three.js.
Project root: `/Users/evansmac/Downloads/eprojects/first-game`

## Read before writing anything
1. `CONTRACTS.md` — **in full**. It is law. Your exact export signatures are there.
2. `src/art/palette.js` — **in full**. The art bible.
3. `src/core/rng.js` — your maths toolkit: `makeRng`, `hash2`, `valueNoise2`,
   `gradNoise2`, `fbm2`, `ridged2`, `billow2`, `worley2`, `warpedFbm2`, `clamp`,
   `clamp01`, `lerp`, `smoothstep`, `smootherstep`, `damp`.
4. `src/core/events.js` — `bus`, `EV` (canonical event names).
5. `src/core/settings.js` — `Settings`, `BUDGET`, `budget()`.
6. `src/dev/preview.js` and `src/dev/capture.js` — how to build your preview page.
7. Any sibling module you depend on, if it already exists (check first — several
   land while you work).

## Absolute rules
- **Three.js 0.185.1**, vendored at `vendor/three/`. Import bare specifiers:
  `import * as THREE from 'three'`, `import { X } from 'three/addons/…'`.
  Never a CDN. Never npm. Never a bundler. There is no node/npm on this machine.
  Plain ES modules, loaded straight from disk.
- **Zero external assets.** No `.glb`/`.png`/`.jpg`/`.mp3`/`.wav`/`.hdr`, no
  fetching anything. Every texture is drawn procedurally on a 2D canvas or made
  in a shader. Every mesh is built in code. Every sound is synthesised with
  WebAudio. The game must run from a bare file tree.
- **Determinism.** Never call `Math.random()`. Use `makeRng(seed)`. Same seed ⇒
  same world on every machine; multiplayer and the screenshot review depend on it.
- **No allocation in the update path.** Hoist scratch `Vector3`/`Quaternion`/
  `Matrix4` to module scope. 60 fps is a requirement, not a target.
- **Colour management.** Material colours are LINEAR — use `COL.*`. Colours
  written into a 2D canvas are sRGB — use `HEX.*`, then set
  `texture.colorSpace = THREE.SRGBColorSpace`.
- **Own only your files.** Other agents work in parallel on other files. If a
  sibling module does not exist yet, code against its signature in `CONTRACTS.md`
  and stub it *inside your own preview page* for testing. Never edit a file you
  do not own. Never edit `CONTRACTS.md`, `AGENT_BRIEF.md`, `palette.js`,
  `rng.js`, `events.js`, `settings.js`, `preview.js`, `capture.js`, `shots.js`,
  `world.js`, `main.js`, `index.html`, or anything under `tools/`.
- **Guard optional siblings**: `if (this.foo) this.foo.bar()`. Systems land at
  different times; a missing neighbour must degrade, never throw.
- **`dispose()` on every system**, freeing geometry, material and texture handles.
- **Real code only.** No TODOs, no stubs, no "simplified for brevity", no
  placeholder comments standing in for logic. If it is in your contract, it is
  fully implemented.
- **Comments** explain *why* — physical constants, perceptual choices, non-obvious
  constraints. Never narrate what the next line does.

## The art direction
Kazuo Oga / Studio Ghibli painted backgrounds crossed with Satoshi Kon's
*Paprika* pop-saturation. Feel: Forza Horizon's golden-hour warmth, Burnout
Paradise's speed and violence, Split/Second's spectacle — every frame a painting.

The five commandments:
1. **No pure black, no pure white**, anywhere, ever.
2. **Shadows are cool** (indigo/violet), **light is warm** (cream/amber). The hue
   *shifts* between lit and unlit — it does not merely get darker. This is the
   single biggest tell of hand-painted art.
3. **Cel banding**: 2–4 tone steps, narrow-but-soft transitions, plus a wide warm
   wrap/rim term. Never raw smooth Lambert. Never a plastic Phong highlight.
4. **No hard polygon silhouette against the sky** — outline or soften every edge.
5. **Distance goes warm cream/rose** (aerial perspective), never grey fog, and
   saturation *rises* with distance rather than washing out.

## How you verify — mandatory
A dev server is **already running** on `http://127.0.0.1:8099` serving the project
root. Do **not** kill or restart it. If it is genuinely down:
`cd <root> && (python3 tools/serve.py 8099 &)`

Write your own preview page under `tests/` using `previewPage({…})` from
`src/dev/preview.js`, with several named camera **shots**. Then run:

```
python3 tools/shot.py tests/<yourpage>.html --shots a,b,c --prefix <uniq_> --report <uniq_> --label v1 --warm 90
```

It renders headlessly in Chrome, POSTs each PNG to
`captures/<prefix><shot>_<label>.png`, and **exits non-zero if the page logged
any JS error**. Zero console errors is a hard gate.

Then **Read the PNGs you produced and actually look at them.** Judge them
against the art direction above and against your memory of shipped AAA racers and
Ghibli film stills. Fix what is weak. Re-capture with an incremented label
(`v2`, `v3`, …). **Minimum three capture → read → fix cycles.** Do not stop at
"it renders"; stop when it is beautiful.

Use a unique `--prefix` and `--label` so you never collide with another agent's
captures. Never delete another agent's captures.

To review the whole integrated game (once enough systems exist):
```
python3 tools/shot.py index.html --shots heroTown,coastRoad --prefix game_ --report game_ --label mine --warm 130
```
Shot names come from `src/dev/shots.js`.

## Honesty
A harsher critic agent will look at the same images afterwards. Claiming
something is finished when it is not wastes everyone's time and will be caught.
Say plainly what is weak in your `selfCritique`.
