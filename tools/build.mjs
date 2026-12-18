/* Static build for itch.io. No dependencies: Three.js r185 is vendored in island/vendor.
 * Usage: node tools/build.mjs   → zip the CONTENTS of dist/ and upload as an HTML5 game. */
import { cp, mkdir, rm } from 'node:fs/promises';
const out = 'dist';
await rm(out, { recursive: true, force: true });
await mkdir(out, { recursive: true });
const copy = (a, b = a) => cp(a, `${out}/${b}`, { recursive: true });
await copy('index.html'); await copy('CREDITS.md'); await copy('README.md'); await copy('LICENSES');
await copy('vendor/three/build');
await copy('downhill/index.html'); await copy('downhill/src');
console.log('dist/ ready');
