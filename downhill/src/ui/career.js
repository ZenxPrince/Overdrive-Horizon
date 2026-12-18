/* OVERDRIVE HORIZON — the career: rep, levels, unlocks and the finish card.
 *
 * Design intent, in order:
 *  1. Every race pays something, even a last place, so no race is wasted.
 *  2. Winning pays a lot, and beating the BOSS pays a memorable amount, once per level.
 *  3. Each level gives a small real power bonus (+2.5% torque) and one visible unlock, so
 *     progress is felt in the car as well as in a number.
 *  4. The finish card always ends on a concrete next goal ("beat KURO by 1.8 s") so the
 *     player leaves a race wanting the next one.
 */
const KEY = 'overdrivehorizon.career.v1';
export const LEVEL_REP = [0, 120, 300, 550, 900, 1400, 2000, 2800];     // rep needed for level 1..8
export const POWER_PER_LEVEL = 0.025;

export const UNLOCKS = {
  2: ['Rally Hatch 4x4', 'Panda White paint'],
  3: ['Tri-spoke wheels', 'Sakura Drift preset'],
  4: ['Stratos Sprint RWD', 'Touge Black paint'],
  5: ['Disc wheels', 'Midnight Touge preset'],
  6: ['Sakura Pink paint'],
  7: ['Neon Street preset', 'Silver Streak paint'],
  8: ['Gilded Dawn paint'],
};

const fresh = () => ({ rep: 0, wins: 0, podiums: 0, races: 0, bossBeats: 0, best: {} });
let S = fresh();
try { const raw = JSON.parse(localStorage.getItem(KEY)); if (raw && typeof raw === 'object') S = { ...fresh(), ...raw }; } catch { /* first run */ }
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(S)); } catch { /* session only */ } };

export const Career = {
  get rep() { return S.rep; },
  get level() { let l = 1; for (let i = 1; i < LEVEL_REP.length; i++) if (S.rep >= LEVEL_REP[i]) l = i + 1; return l; },
  get power() { return 1 + POWER_PER_LEVEL * (Career.level - 1); },
  get stats() { return S; },
  /** Progress inside the current level, 0..1, and what the next level needs. */
  progress() {
    const l = Career.level;
    if (l >= LEVEL_REP.length) return { frac: 1, need: 0, into: 0 };
    const a = LEVEL_REP[l - 1], b = LEVEL_REP[l];
    return { frac: (S.rep - a) / (b - a), need: b - S.rep, into: S.rep - a };
  },
  has(minLevel) { return Career.level >= minLevel; },

  /** Pay out a finished race. Returns the card data. */
  finish({ place, field, time, mapId, bossAhead, bossGap, overtakes, rams }) {
    const before = Career.level;
    const lines = [];
    const base = [200, 130, 90, 60, 40, 25][Math.min(place, 6) - 1] || 25;
    lines.push([place === 1 ? 'Victory' : `Finished ${place}${['st', 'nd', 'rd'][place - 1] || 'th'}`, base]);
    if (overtakes > 0) lines.push([`${overtakes} place${overtakes > 1 ? 's' : ''} gained`, overtakes * 15]);
    if (!bossAhead) { lines.push(['Beat KURO', 150]); S.bossBeats++; }
    if (rams <= 1 && place <= 3) lines.push(['Kept it clean', 40]);
    const pb = S.best[mapId];
    if (!pb || time < pb) { S.best[mapId] = time; if (pb) lines.push(['Personal best', 30]); }
    const gain = lines.reduce((a, [, v]) => a + v, 0);
    S.rep += gain; S.races++;
    if (place === 1) S.wins++;
    if (place <= 3) S.podiums++;
    save();
    const after = Career.level;
    const ups = [];
    for (let l = before + 1; l <= after; l++) ups.push({ level: l, items: UNLOCKS[l] || [] });
    return { lines, gain, level: after, leveledUp: ups, bossAhead, bossGap, place, time, pb };
  },
};

const CSS = `
#oh-card{position:fixed;right:max(24px,env(safe-area-inset-right));top:50%;transform:translateY(-50%);z-index:12;
  width:min(340px,86vw);color:#fdf6e6;font:600 14px/1.35 "Avenir Next","Segoe UI",system-ui,sans-serif;
  background:#2a2440ee;border:3px solid #fdf6e6;box-shadow:8px 8px 0 #ff4f9a;padding:18px 20px;
  animation:ohIn .45s cubic-bezier(.2,.9,.2,1.1) both;pointer-events:none}
@keyframes ohIn{from{opacity:0;transform:translate(40px,-50%)}to{opacity:1;transform:translate(0,-50%)}}
#oh-card h2{margin:0;font:900 30px/1 "Avenir Next","Segoe UI",system-ui,sans-serif;letter-spacing:.1em;text-transform:uppercase}
#oh-card .sub{letter-spacing:.3em;font-size:11px;text-transform:uppercase;color:#3fe0e8;margin:4px 0 12px}
#oh-card .row{display:flex;justify-content:space-between;padding:3px 0;opacity:0;animation:ohRow .3s ease-out forwards}
#oh-card .row b{color:#ffd23f}
@keyframes ohRow{to{opacity:1}}
#oh-card .bar{height:8px;background:#ffffff30;margin:12px 0 4px}#oh-card .bar>i{display:block;height:100%;background:#3fe0e8;width:0;transition:width 1.2s ease-out}
#oh-card .lv{font-size:12px;letter-spacing:.14em;text-transform:uppercase;display:flex;justify-content:space-between}
#oh-card .up{margin-top:10px;padding:8px 10px;background:#ff4f9a;color:#2a2440;font-weight:800;letter-spacing:.06em}
#oh-card .next{margin-top:12px;font-size:12px;letter-spacing:.08em;opacity:.9}
#oh-card .hint{margin-top:10px;font-size:11px;letter-spacing:.24em;text-transform:uppercase;opacity:.7}
`;

export class FinishCard {
  constructor() {
    document.head.append(Object.assign(document.createElement('style'), { textContent: CSS }));
    this.el = null;
  }
  show(r, nextGoal) {
    this.hide();
    const title = r.place === 1 ? 'Victory' : r.place <= 3 ? 'Podium' : 'Finished';
    const p = Career.progress();
    const rows = r.lines.map(([t, v], i) => `<div class="row" style="animation-delay:${0.35 + i * 0.28}s"><span>${t}</span><b>+${v}</b></div>`).join('');
    const ups = r.leveledUp.map(u => `<div class="up">LEVEL ${u.level}  ·  +2.5% POWER${u.items.length ? '  ·  ' + u.items.join(' · ') : ''}</div>`).join('');
    const timeStr = `${Math.floor(r.time / 60)}:${(r.time % 60).toFixed(2).padStart(5, '0')}`;
    this.el = Object.assign(document.createElement('div'), { id: 'oh-card', innerHTML:
      `<h2>${title}</h2><div class="sub">P${r.place} · ${timeStr}${r.pb ? ' · new best' : ''}</div>${rows}
       <div class="row" style="animation-delay:${0.35 + r.lines.length * 0.28}s"><span><b style="color:#fdf6e6">TOTAL</b></span><b>+${r.gain} REP</b></div>
       <div class="bar"><i></i></div><div class="lv"><span>Level ${r.level}</span><span>${p.need ? p.need + ' rep to next' : 'MAX'}</span></div>${ups}
       <div class="next">${nextGoal}</div><div class="hint">R · race again</div>` });
    document.body.append(this.el);
    requestAnimationFrame(() => requestAnimationFrame(() => { const i = this.el && this.el.querySelector('.bar>i'); if (i) i.style.width = (p.frac * 100).toFixed(1) + '%'; }));
  }
  hide() { if (this.el) { this.el.remove(); this.el = null; } }
}
