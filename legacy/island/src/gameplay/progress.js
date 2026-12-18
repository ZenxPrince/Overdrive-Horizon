/* OVERDRIVE HORIZON — persistent progression: wallet, quests, skin unlocks.
 *
 * Coins are Sonic-style in one respect only: what you are CARRYING can be lost
 * in a crash (see rings.js). What is banked is yours for good. Banked coins
 * are spent on nothing yet — they gate skins by lifetime total — so there is no
 * grind to buy things, only a steady reason to keep driving well.
 */
const KEY = 'overdrivehorizon.progress.v1';

/* Paint indices refer to CAR_PAINTS in art/palette.js. 0..10 are free. */
export const QUESTS = [
  { id: 'q1', name: 'Warm-up',        text: 'Bank 15 coins',                 stat: 'coins',     goal: 15,  reward: 30 },
  { id: 'q2', name: 'Thread the needle', text: 'Near-miss 8 cars',           stat: 'nearMiss',  goal: 8,   reward: 60,  unlock: 11 },
  { id: 'q3', name: 'Touge slide',    text: 'Drift 6 times',                 stat: 'drifts',    goal: 6,   reward: 80 },
  { id: 'q4', name: 'Top end',        text: 'Reach 220 km/h',                stat: 'topSpeed',  goal: 220, reward: 100, max: true },
  { id: 'q5', name: 'Podium',         text: 'Finish a race top 3',           stat: 'podiums',   goal: 1,   reward: 150, unlock: 12 },
  { id: 'q6', name: 'Winner',         text: 'Win a race',                    stat: 'wins',      goal: 1,   reward: 250, unlock: 13 },
  { id: 'q7', name: 'Razor traffic',  text: 'Near-miss 30 cars',             stat: 'nearMiss',  goal: 30,  reward: 200, unlock: 14 },
  { id: 'q8', name: 'Gold rush',      text: 'Bank 300 coins in total',       stat: 'coins',     goal: 300, reward: 300, unlock: 15 },
  { id: 'q9', name: 'Legend',         text: 'Win 3 races',                   stat: 'wins',      goal: 3,   reward: 500, unlock: 16 },
];

const fresh = () => ({ wallet: 0, stats: { coins: 0, nearMiss: 0, drifts: 0, topSpeed: 0, podiums: 0, wins: 0 },
  done: {}, unlocked: [] });

let state = fresh();
try {
  const raw = JSON.parse(localStorage.getItem(KEY));
  if (raw && typeof raw === 'object') {
    state = { ...fresh(), ...raw, stats: { ...fresh().stats, ...(raw.stats || {}) } };
  }
} catch { /* first run or storage blocked */ }

const listeners = new Set();
const save = () => { try { localStorage.setItem(KEY, JSON.stringify(state)); } catch { /* session only */ } };
const emit = (type, data) => { for (const f of listeners) f(type, data); };

export const Progress = {
  get wallet() { return state.wallet; },
  get stats() { return state.stats; },
  on(fn) { listeners.add(fn); return () => listeners.delete(fn); },

  isPaintUnlocked(i) {
    if (i <= 10) return true;
    return state.unlocked.includes(i);
  },
  /** Next unlocked paint index from `cur` in direction `dir` over `n` paints. */
  nextPaint(cur, dir, n) {
    for (let k = 1; k <= n; k++) {
      const j = ((cur + dir * k) % n + n) % n;
      if (Progress.isPaintUnlocked(j)) return j;
    }
    return cur;
  },
  /** First quest not yet completed, or null. */
  activeQuest() { return QUESTS.find((q) => !state.done[q.id]) || null; },
  questValue(q) { return Math.min(q.goal, state.stats[q.stat] || 0); },

  add(stat, n = 1) {
    const q0 = Progress.activeQuest();
    state.stats[stat] = (state.stats[stat] || 0) + n;
    if (stat === 'coins') state.wallet += n;
    Progress._check(q0);
    save();
    emit('stat', { stat });
  },
  max(stat, v) {
    if (v <= (state.stats[stat] || 0)) return;
    state.stats[stat] = v;
    Progress._check(Progress.activeQuest());
    save();
    emit('stat', { stat });
  },
  /* Completing a quest pays out and may unlock a skin; several can complete at once. */
  _check() {
    let q;
    while ((q = Progress.activeQuest()) && (state.stats[q.stat] || 0) >= q.goal) {
      state.done[q.id] = true;
      state.wallet += q.reward;
      if (q.unlock != null && !state.unlocked.includes(q.unlock)) state.unlocked.push(q.unlock);
      emit('quest', q);
    }
  },
};
