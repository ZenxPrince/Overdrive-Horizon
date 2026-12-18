/* OVERDRIVE HORIZON — coins.
 *
 * Placed by design, not scattered: short lines, arcs and swerve-trails along
 * the road every few hundred metres, so a coin cluster reads as "the line to
 * take". You carry what you pick up in a BAG. The bag banks into your wallet
 * after a stretch of clean driving; a hard crash scatters 40% of it. That is
 * the whole risk/reward loop — pick up coins in traffic, and don't hit it.
 */
import * as THREE from 'three';
import { ROAD_GRAPH } from '../world/roadgraph.js';
import { makeRng } from '../core/rng.js';
import { Progress } from './progress.js';
import { HEX } from '../art/palette.js';

const BANK_AFTER = 20;       // seconds of clean driving before the bag banks
const R2 = 2.6 * 2.6;

export class Coins {
  constructor({ scene, world, bus, EV }) {
    this.scene = scene; this.world = world; this.bus = bus; this.EV = EV;
    this.bag = 0; this.bankTimer = 0; this.listeners = new Set();
    const pts = this._place();
    this.n = pts.length;
    this.pos = pts;
    this.alive = new Uint8Array(this.n).fill(1);
    this.phase = pts.map((_, i) => i * 0.7);

    const face = new THREE.CylinderGeometry(0.56, 0.56, 0.14, 16); face.rotateZ(Math.PI / 2);
    const rim = new THREE.CylinderGeometry(0.68, 0.68, 0.07, 16); rim.rotateZ(Math.PI / 2);
    this.face = new THREE.InstancedMesh(face, new THREE.MeshBasicMaterial({ color: 0xffd23f }), this.n);
    this.rim = new THREE.InstancedMesh(rim, new THREE.MeshBasicMaterial({ color: 0xc2561f }), this.n);
    for (const m of [this.face, this.rim]) { m.frustumCulled = false; scene.add(m); }
    this._m = new THREE.Matrix4(); this._q = new THREE.Quaternion(); this._s = new THREE.Vector3(1, 1, 1);
    this._p = new THREE.Vector3(); this._e = new THREE.Euler(); this._hide = new THREE.Matrix4().makeScale(0, 0, 0);
    this.t = 0;
    this._lastDamage = 0;
    if (bus && EV) {
      bus.on(EV.CAR_WRECKED, (e) => { if (e.vehicle && e.vehicle.isPlayer) this.crash(); });
    }
  }

  _toast(text, color, ms) {
    if (this.bus && this.EV) this.bus.emit(this.EV.UI_TOAST, { text, icon: '', color, ms });
  }

  onChange(fn) { this.listeners.add(fn); }
  _notify() { for (const f of this.listeners) f(this); }

  _place() {
    const net = this.world.network, rng = makeRng('coins'), out = [];
    const tmp = {};
    let cluster = 0;
    for (const e of ROAD_GRAPH.edges) {
      if (e.kind === 'dirt') continue;
      let len = 0;
      const a = net.sample(e.id, 0, tmp).point.clone(), b = net.sample(e.id, 1, tmp).point;
      len = a.distanceTo(b) * 1.15;
      const clusters = Math.max(1, Math.floor(len / 300));
      for (let c = 0; c < clusters; c++) {
        const t0 = (c + 0.5 + rng.range(-0.2, 0.2)) / clusters;
        const type = cluster++ % 3;                    // line, arc, swerve
        const count = type === 0 ? 6 : 7;
        const gold = cluster % 5 === 0;
        for (let k = 0; k < count; k++) {
          const t = Math.min(0.99, Math.max(0.01, t0 + (k - count / 2) * (6 / Math.max(len, 60))));
          const s = net.sample(e.id, t, tmp);
          const side = type === 0 ? 0 : type === 1 ? Math.sin((k / (count - 1)) * Math.PI) * 3.2 - 1.6
            : Math.sin(k * 1.1) * 3.0;
          const x = s.point.x + s.right.x * side, z = s.point.z + s.right.z * side;
          out.push({ x, y: s.point.y + 1.15, z, v: gold ? 3 : 1 });
        }
      }
    }
    return out;
  }

  crash() {
    if (this.bag <= 0) return;
    const lost = Math.max(1, Math.floor(this.bag * 0.4));
    this.bag -= lost; this.bankTimer = 0;
    this.lastLoss = lost; this._notify();
    this._toast(`CRASH  -${lost} COINS`, HEX.popMagenta, 1800);
  }

  update(dt, player, damageNow) {
    this.t += dt;
    // Hard hit = a jump in accumulated damage since last step.
    if (damageNow != null) {
      if (damageNow - this._lastDamage > 0.04) this.crash();
      this._lastDamage = damageNow;
    }
    const px = player.position.x, pz = player.position.z, py = player.position.y;
    let picked = 0;
    for (let i = 0; i < this.n; i++) {
      const c = this.pos[i];
      const dx = c.x - px, dz = c.z - pz;
      const d2 = dx * dx + dz * dz;
      if (this.alive[i]) {
        if (d2 < R2 && Math.abs(c.y - py) < 3.2) {
          this.alive[i] = 0; this.bag += c.v; picked += c.v; this.bankTimer = 0;
          this.face.setMatrixAt(i, this._hide); this.rim.setMatrixAt(i, this._hide);
        } else if (d2 < 140 * 140) {
          const sp = this.t * 3 + this.phase[i];
          this._e.set(0, sp, 0); this._q.setFromEuler(this._e);
          const sc = c.v > 1 ? 1.35 : 1;
          this._s.set(sc, sc, sc);
          this._p.set(c.x, c.y + Math.sin(this.t * 2 + this.phase[i]) * 0.12, c.z);
          this._m.compose(this._p, this._q, this._s);
          this.face.setMatrixAt(i, this._m); this.rim.setMatrixAt(i, this._m);
        } else {
          this.face.setMatrixAt(i, this._hide); this.rim.setMatrixAt(i, this._hide);
        }
      }
    }
    this.face.instanceMatrix.needsUpdate = true; this.rim.instanceMatrix.needsUpdate = true;
    if (this.bag > 0) {
      this.bankTimer += dt;
      if (this.bankTimer >= BANK_AFTER) this.bankNow();
    }
    if (picked) this._notify();
  }

  bankNow() {
    if (this.bag <= 0) return;
    const n = this.bag; this.bag = 0; this.bankTimer = 0;
    Progress.add('coins', n);
    this._toast(`BANKED  +${n}`, HEX.popYellow, 1600);
    this._notify();
  }
}
