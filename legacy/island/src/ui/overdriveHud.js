/* OVERDRIVE HORIZON — top-left overlay: GTA-style minimap, coin bag, active quest.
 * DOM + one small canvas. The map layer is drawn ONCE to an offscreen canvas;
 * each frame only blits a rotated window of it. */
import { ROAD_GRAPH } from '../world/roadgraph.js';
import { Progress, QUESTS } from '../gameplay/progress.js';

const CSS = `
#oh-tl{position:fixed;left:max(14px,env(safe-area-inset-left));top:max(14px,env(safe-area-inset-top));z-index:6;
  width:176px;pointer-events:none;font:700 12px/1.2 "Avenir Next","Segoe UI",system-ui,sans-serif;color:#fdf6e6}
#oh-map{display:block;width:176px;height:176px;border-radius:50%;border:3px solid #fdf6e6;
  box-shadow:4px 4px 0 #ff4f9a;background:#1d2147}
.oh-chip{margin-top:10px;padding:7px 10px;background:#2a2440d9;border:2px solid #fdf6e6;transform:skewX(-8deg)}
.oh-chip i{font-style:normal;color:#ffd23f}
.oh-chip small{display:block;opacity:.75;font-weight:600;letter-spacing:.08em}
.oh-bar{height:5px;margin-top:5px;background:#ffffff33}.oh-bar>b{display:block;height:100%;background:#3fe0e8;width:0}
`;

export class OverdriveHud {
  constructor({ world, container = document.body }) {
    document.head.append(Object.assign(document.createElement('style'), { textContent: CSS }));
    this.root = Object.assign(document.createElement('div'), { id: 'oh-tl' });
    this.cv = Object.assign(document.createElement('canvas'), { id: 'oh-map', width: 352, height: 352 });
    this.ctx = this.cv.getContext('2d');
    this.coins = Object.assign(document.createElement('div'), { className: 'oh-chip' });
    this.quest = Object.assign(document.createElement('div'), { className: 'oh-chip' });
    this.root.append(this.cv, this.coins, this.quest);
    container.append(this.root);
    this._buildMap(world);
    this._lastCoins = '';
    this._lastQuest = '';
  }

  /* World → 2048px image. Land is shaded from the heightfield, roads from the graph. */
  _buildMap(world) {
    const N = 2048, R = 1000, k = N / (2 * R);
    this.k = k; this.R = R;
    const c = document.createElement('canvas'); c.width = c.height = N;
    const g = c.getContext('2d');
    g.fillStyle = '#1d2147'; g.fillRect(0, 0, N, N);
    const step = 12;                                         // metres per land sample
    const hf = world.heightfield || world.terrain || null;
    const hAt = (x, z) => {
      try { return (world.groundHeight ? world.groundHeight(x, z) : hf.height(x, z)); } catch { return 1; }
    };
    for (let z = -R; z < R; z += step) {
      for (let x = -R; x < R; x += step) {
        const h = hAt(x, z);
        if (h > 0.4) {
          g.fillStyle = h > 60 ? '#6a5a9a' : h > 25 ? '#4d4a86' : '#3b3f6b';
          g.fillRect((x + R) * k, (z + R) * k, step * k + 1, step * k + 1);
        }
      }
    }
    const net = world.network, tmp = {};
    const stroke = (w, col, filter) => {
      g.lineCap = 'round'; g.lineJoin = 'round'; g.lineWidth = w; g.strokeStyle = col;
      for (const e of ROAD_GRAPH.edges) {
        if (filter && !filter(e)) continue;
        g.beginPath();
        for (let i = 0; i <= 28; i++) {
          const p = net.sample(e.id, i / 28, tmp).point;
          const X = (p.x + R) * k, Y = (p.z + R) * k;
          i ? g.lineTo(X, Y) : g.moveTo(X, Y);
        }
        g.stroke();
      }
    };
    stroke(11, '#14102a');                                   // casing
    stroke(7, '#fdf6e6', (e) => e.kind !== 'street');         // highways
    stroke(5, '#b9b4d6', (e) => e.kind === 'street');
    this.map = c;
  }

  /** @param {object} p {x,z,heading,rivals:[{x,z}], coins:Coins} */
  update(p) {
    const { ctx, cv, k, R } = this;
    const S = cv.width, half = S / 2, zoom = 0.9;            // px per metre on screen
    ctx.save();
    ctx.clearRect(0, 0, S, S);
    ctx.beginPath(); ctx.arc(half, half, half, 0, 6.2832); ctx.clip();
    ctx.fillStyle = '#1d2147'; ctx.fillRect(0, 0, S, S);
    ctx.translate(half, half * 1.18);                        // player sits a little below centre
    ctx.rotate(p.heading + Math.PI);                         // forward = up
    const sc = zoom / k;
    ctx.scale(sc, sc);
    ctx.drawImage(this.map, -(p.x + R) * k, -(p.z + R) * k);
    ctx.fillStyle = '#ff4f9a';
    for (const r of p.rivals) {
      ctx.beginPath(); ctx.arc((r.x - p.x) * k, (r.z - p.z) * k, 5 / sc, 0, 6.2832); ctx.fill();
    }
    ctx.fillStyle = '#ffd23f';
    if (p.coins) {
      for (let i = 0; i < p.coins.n; i += 3) {
        if (!p.coins.alive[i]) continue;
        const c = p.coins.pos[i];
        if (Math.abs(c.x - p.x) > 190 || Math.abs(c.z - p.z) > 190) continue;
        ctx.fillRect((c.x - p.x) * k - 1.5 / sc, (c.z - p.z) * k - 1.5 / sc, 3 / sc, 3 / sc);
      }
    }
    ctx.restore();
    ctx.save();                                              // player arrow, fixed, pointing up
    ctx.translate(half, half * 1.18);
    ctx.fillStyle = '#3fe0e8'; ctx.strokeStyle = '#14102a'; ctx.lineWidth = 3;
    ctx.beginPath(); ctx.moveTo(0, -15); ctx.lineTo(10, 12); ctx.lineTo(0, 6); ctx.lineTo(-10, 12); ctx.closePath();
    ctx.stroke(); ctx.fill();
    ctx.restore();
    ctx.fillStyle = '#fdf6e6'; ctx.font = '700 22px sans-serif'; ctx.textAlign = 'center';
    ctx.fillText('N', half + Math.sin(-p.heading) * (half - 20), half * 1.0 - Math.cos(-p.heading) * (half - 20) + 8);

    // coin bag + wallet
    const c = p.coins;
    const ct = c ? `<i>●</i> ${c.bag}  <small>bag · banks ${Math.max(0, Math.ceil(20 - c.bankTimer))}s · wallet ${Progress.wallet}</small>` : '';
    if (ct !== this._lastCoins) { this.coins.innerHTML = ct; this._lastCoins = ct; }
    const q = Progress.activeQuest();
    const qt = q
      ? `${q.name}<small>${q.text} — ${Math.floor(Progress.questValue(q))}/${q.goal}${q.unlock != null ? ' · unlocks a skin' : ''}</small>`
      : 'All quests complete';
    if (qt !== this._lastQuest) {
      this.quest.innerHTML = qt
        + (q ? `<div class="oh-bar"><b style="width:${(Progress.questValue(q) / q.goal) * 100}%"></b></div>` : '');
      this._lastQuest = qt;
    }
  }
}
