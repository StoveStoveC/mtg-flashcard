// Run: node tools/eval-gihwr-model.js
// Checks how well pre-release information (rarity, card advantage, stats vs mana value, removal
// quality, ...) predicts each card's 17lands GIH WR, fitting on all sets but one and testing on that one.
// Predict GIH WR (as standard deviations from the set average) from pre-release information only.
// Leave-one-set-out: fit on every set but one, predict that one.
const E = require("../public/analyzer/engine.js");
const fs = require("fs"), path = require("path"), D = path.join(__dirname, "../public/data/");
const idx = JSON.parse(fs.readFileSync(D + "index.json"));
const rank = (a) => { const o = a.map((v, i) => [v, i]).sort((x, y) => x[0] - y[0]); const r = Array(a.length); for (let i = 0; i < o.length;) { let j = i; while (j + 1 < o.length && o[j + 1][0] === o[i][0]) j++; for (let k = i; k <= j; k++) r[o[k][1]] = (i + j) / 2; i = j + 1; } return r; };
const pear = (x, y) => { const n = x.length, mx = x.reduce((a, b) => a + b) / n, my = y.reduce((a, b) => a + b) / n; let sxy = 0, sx = 0, sy = 0; for (let i = 0; i < n; i++) { sxy += (x[i] - mx) * (y[i] - my); sx += (x[i] - mx) ** 2; sy += (y[i] - my) ** 2; } return sxy / Math.sqrt(sx * sy); };
const sp = (x, y) => pear(rank(x), rank(y));
const KW = ["flying", "menace", "trample", "deathtouch", "lifelink", "firstStrike", "doubleStrike", "vigilance", "reach", "haste", "hexproof", "indestructible", "unblockable"];
const rows = [];
for (const s of idx) {
  const fmt = s.formats.includes("PremierDraft") ? "PremierDraft" : s.formats[0];
  const rat = JSON.parse(fs.readFileSync(`${D}${s.set}_${fmt}.json`));
  const byName = new Map(rat.cards.map((c) => [c.name, c]));
  const cards = JSON.parse(fs.readFileSync(`${D}cards/${s.set}.json`)).cards;
  const prep = E.prepareSet(cards), an = E.analyzeSet(prep);
  const crRes = new Map(an.results.map((r) => [r.cr.name, r]));
  // removal quality: share of the set's creatures each counted removal effect kills
  const killShare = new Map();
  for (const rm of an.counted) { const n = an.results.filter((x) => E.removalVs(rm, x.cr).kills).length / an.results.length; killShare.set(rm.card, Math.max(killShare.get(rm.card) || 0, n)); }
  const got = [];
  for (const c of cards) {
    if (/\bLand\b/.test(c.faces[0].type_line) && !/Creature/.test(c.faces[0].type_line)) continue;
    const r = byName.get(c.name) || byName.get(c.front); if (!r || !(r.ever_drawn_game_count >= 500)) continue;
    const v = E.cardValue(c), cr = crRes.get(c.name);
    const isCr = !!cr, mv = c.cmc;
    const P = isCr && cr.combatOk ? cr.cr.power : null, T = isCr && cr.combatOk ? cr.cr.toughness : null;
    const f = {
      rarityU: c.rarity === "uncommon" ? 1 : 0, rarityR: c.rarity === "rare" ? 1 : 0, rarityM: c.rarity === "mythic" ? 1 : 0,
      cardAdv: Math.max(-2, Math.min(3, v.cardAdv)), cardboard: Math.min(4, v.cardboard), repeatable: Math.min(3, v.repeatable),
      isCreature: isCr ? 1 : 0, isSpell: /\b(Instant|Sorcery)\b/.test(c.faces[0].type_line) ? 1 : 0,
      mv, mv2: mv * mv, colors: Math.min(3, (c.colors || []).length),
      statsVsMv: P != null ? (P + T) / 2 - mv : 0, powVsMv: P != null ? P - mv : 0, touVsMv: P != null ? T - mv : 0, statsKnown: P != null ? 1 : 0,
      kwCount: isCr ? KW.filter((k) => cr.cr.kw[k]).length : 0,
      flying: isCr && cr.cr.kw.flying ? 1 : 0,
      removalShare: killShare.get(c.name) || 0,
      hasRemoval: killShare.has(c.name) ? 1 : 0,
      headOnSame: isCr && cr.combatOk && cr.same && cr.same.n ? cr.same.score : 0,
      removalExposure: isCr ? cr.removal.exposureW || 0 : 0,
    };
    got.push({ set: s.set, name: c.name, rarity: c.rarity, isCr, g: r.ever_drawn_win_rate, f });
  }
  const gm = got.reduce((t, x) => t + x.g, 0) / got.length, gs = Math.sqrt(got.reduce((t, x) => t + (x.g - gm) ** 2, 0) / got.length);
  for (const x of got) { x.z = (x.g - gm) / gs; rows.push(x); }
}
// ridge regression with standardized features
function fit(X, y, lambda = 5) {
  const k = X[0].length, mu = Array(k).fill(0), sd = Array(k).fill(0);
  for (const r of X) r.forEach((v, j) => (mu[j] += v / X.length));
  for (const r of X) r.forEach((v, j) => (sd[j] += (v - mu[j]) ** 2 / X.length));
  sd.forEach((v, j) => (sd[j] = Math.sqrt(v) || 1));
  const Z = X.map((r) => r.map((v, j) => (v - mu[j]) / sd[j]));
  const ym = y.reduce((a, b) => a + b) / y.length;
  const A = Array.from({ length: k }, (_, a) => Array.from({ length: k + 1 }, (_, b) => (b === a ? lambda : 0)));
  for (let i = 0; i < Z.length; i++) for (let a = 0; a < k; a++) { for (let b = 0; b < k; b++) A[a][b] += Z[i][a] * Z[i][b]; A[a][k] += Z[i][a] * (y[i] - ym); }
  for (let c = 0; c < k; c++) { let p = c; for (let r = c + 1; r < k; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r; [A[c], A[p]] = [A[p], A[c]]; for (let r = 0; r < k; r++) if (r !== c) { const q = A[r][c] / A[c][c]; for (let j = c; j <= k; j++) A[r][j] -= q * A[c][j]; } }
  const w = A.map((row, i) => row[k] / row[i]);
  return { predict: (x) => ym + x.reduce((t, v, j) => t + w[j] * (v - mu[j]) / sd[j], 0), w };
}
const FEATS = {
  "Rarity only": ["rarityU", "rarityR", "rarityM"],
  "Rarity + card advantage": ["rarityU", "rarityR", "rarityM", "cardAdv"],
  "Rarity + stats vs mana value": ["rarityU", "rarityR", "rarityM", "statsVsMv", "statsKnown", "isCreature"],
  "Everything": ["rarityU", "rarityR", "rarityM", "cardAdv", "cardboard", "repeatable", "isCreature", "isSpell", "mv", "mv2", "colors", "statsVsMv", "powVsMv", "touVsMv", "statsKnown", "kwCount", "flying", "removalShare", "hasRemoval", "headOnSame", "removalExposure"],
  "Everything except rarity": ["cardAdv", "cardboard", "repeatable", "isCreature", "isSpell", "mv", "mv2", "colors", "statsVsMv", "powVsMv", "touVsMv", "statsKnown", "kwCount", "flying", "removalShare", "hasRemoval", "headOnSame", "removalExposure"],
};
const fmt = (v) => (v >= 0 ? "+" : "") + v.toFixed(2);
console.log(`cards ${rows.length}, sets ${idx.length}. Held-out-set rank correlation between predicted and actual GIH WR:`);
console.log(`model | median over ${new Set(rows.map((r) => r.set)).size} held-out sets [worst..best] | commons | uncommons | rares+mythics`);
const preds = {};
for (const [name, keys] of Object.entries(FEATS)) {
  const per = []; const all = [];
  for (const s of idx) {
    const tr = rows.filter((r) => r.set !== s.set), te = rows.filter((r) => r.set === s.set);
    if (!te.length) continue;
    const m = fit(tr.map((r) => keys.map((k) => r.f[k])), tr.map((r) => r.z));
    const p = te.map((r) => m.predict(keys.map((k) => r.f[k])));
    const rho = sp(p, te.map((r) => r.z)); if (Number.isFinite(rho)) per.push(rho); te.forEach((r, i) => all.push([r, p[i]]));
  }
  preds[name] = all;
  per.sort((a, b) => a - b);
  const byR = (fl) => { const q = all.filter(([r]) => fl(r)); return fmt(sp(q.map((x) => x[1]), q.map((x) => x[0].z))); };
  console.log(`${name} | ${fmt(per.length % 2 ? per[(per.length - 1) / 2] : (per[per.length / 2 - 1] + per[per.length / 2]) / 2)} [${fmt(per[0])}..${fmt(per[per.length - 1])}] | ${byR((r) => r.rarity === "common")} | ${byR((r) => r.rarity === "uncommon")} | ${byR((r) => /rare|mythic/.test(r.rarity))}`);
}
// stats vs mana value on its own (creatures only)
const crs = rows.filter((r) => r.f.statsKnown);
console.log(`\nStats vs mana value, creatures with fixed stats (n=${crs.length}):`);
for (const k of ["statsVsMv", "powVsMv", "touVsMv"]) {
  const line = ["common", "uncommon", "rare", "mythic"].map((rr) => { const q = crs.filter((r) => r.rarity === rr); return `${rr} ${fmt(sp(q.map((r) => r.f[k]), q.map((r) => r.z)))}`; }).join(", ");
  console.log(`  ${k}: all ${fmt(sp(crs.map((r) => r.f[k]), crs.map((r) => r.z)))} | ${line}`);
}
const sm = {}; for (const r of rows) (sm[r.set] = sm[r.set] || []).push(r.g); for (const k in sm) sm[k] = sm[k].reduce((a, b) => a + b) / sm[k].length;
console.log("  average GIH WR vs set average by (P+T)/2 − MV:");
for (const b of [-2, -1.5, -1, -0.5, 0, 0.5, 1, 1.5, 2]) { const q = crs.filter((r) => (b === -2 ? r.f.statsVsMv <= -2 : b === 2 ? r.f.statsVsMv >= 2 : r.f.statsVsMv === b)); if (q.length < 10) continue;
  const com = q.filter((r) => r.rarity === "common"); console.log(`    ${b === -2 ? "≤−2" : b === 2 ? "≥+2" : fmt(b).replace(".00", "")}: ${(100 * q.reduce((t, r) => t + r.g - sm[r.set], 0) / q.length).toFixed(1)} pts (n=${q.length}) | commons ${com.length ? (100 * com.reduce((t, r) => t + r.g - sm[r.set], 0) / com.length).toFixed(1) : "–"} (n=${com.length})`); }
// weights of the full model fitted on all sets
const keys = FEATS["Everything"]; const m = fit(rows.map((r) => keys.map((k) => r.f[k])), rows.map((r) => r.z));
console.log("\nFull-model weights (standardized; bigger = more influence):\n  " + keys.map((k, j) => [k, m.w[j]]).sort((a, b) => Math.abs(b[1]) - Math.abs(a[1])).map(([k, w]) => `${k} ${fmt(w)}`).join(", "));
module.exports = { rows, preds };
