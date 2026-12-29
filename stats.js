// Builds card stats from 17lands' PUBLIC datasets (the only 17lands data permitted for outside use;
// see https://www.17lands.com/public_datasets and https://www.17lands.com/usage_guidelines).
//
// Inputs:
//   game_data_public.<SET>.<FORMAT>.csv.gz  one row per game: won, and per card
//                                           opening_hand_X, drawn_X, tutored_X, deck_X, sideboard_X
//   cards.csv                               id, expansion, name, rarity, color_identity, ...
//
// Definitions (mirroring 17lands' column meanings):
//   GP  (game played)   : card in the main deck            deck_X > 0
//   OH  (opening hand)  : card in the opening hand         opening_hand_X > 0
//   GD  (game drawn)    : drawn after the opening hand     drawn_X > 0
//   GIH (games in hand) : OH or GD
//   GNS (not seen)      : GP but not GIH
//   IWD                 : GIH WR - GNS WR

const zlib = require("zlib");
const readline = require("readline");
const { Readable } = require("stream");

// Minimal CSV line parser (handles quoted fields containing commas / doubled quotes).
function parseCsvLine(line) {
  const out = [];
  let cur = "", q = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (q) {
      if (ch === '"') { if (line[i + 1] === '"') { cur += '"'; i++; } else q = false; }
      else cur += ch;
    } else if (ch === '"') q = true;
    else if (ch === ",") { out.push(cur); cur = ""; }
    else cur += ch;
  }
  out.push(cur);
  return out;
}

function parseCardsCsv(text) {
  const lines = text.split(/\r?\n/).filter(Boolean);
  const head = parseCsvLine(lines[0]);
  const ix = (k) => head.indexOf(k);
  return lines.slice(1).map((l) => {
    const f = parseCsvLine(l);
    return {
      id: Number(f[ix("id")]),
      expansion: f[ix("expansion")],
      name: f[ix("name")],
      rarity: f[ix("rarity")],
      color: f[ix("color_identity")] || "",
      types: f[ix("types")],
      booster: f[ix("is_booster")] === "True",
    };
  });
}

// A count field is positive. Some 17lands files write counts as "0.0" / "1.0" rather than "0" / "1".
const pos = (v) => v !== undefined && v !== "" && v !== "0" && (v.length === 1 || Number(v) > 0);

// Stream a gzipped game CSV (Web ReadableStream or Node stream) and tally per-card results.
async function computeStats(bodyStream, onProgress) {
  const input = typeof bodyStream.getReader === "function" ? Readable.fromWeb(bodyStream) : bodyStream;
  const rl = readline.createInterface({ input: input.pipe(zlib.createGunzip()), crlfDelay: Infinity });

  let cols = null, wonIx = -1, cards = null, rows = 0;
  for await (const line of rl) {
    if (!cols) {
      cols = parseCsvLine(line);
      wonIx = cols.indexOf("won");
      const byName = new Map();
      cols.forEach((c, i) => {
        const m = c.match(/^(opening_hand|drawn|deck)_(.+)$/);
        if (!m) return;
        if (!byName.has(m[2])) byName.set(m[2], { name: m[2] });
        byName.get(m[2])[m[1]] = i;
      });
      cards = [...byName.values()].filter((c) => c.deck != null);
      for (const c of cards) Object.assign(c, { gp: 0, gpW: 0, oh: 0, ohW: 0, gd: 0, gdW: 0, gih: 0, gihW: 0 });
      continue;
    }
    // Data rows contain no quoted fields; fall back to the full parser if one ever does.
    const f = line.indexOf('"') === -1 ? line.split(",") : parseCsvLine(line);
    const won = f[wonIx] === "True" || pos(f[wonIx]);
    for (const c of cards) {
      if (!pos(f[c.deck])) continue;
      c.gp++; if (won) c.gpW++;
      const inOh = pos(f[c.opening_hand]);
      const inGd = pos(f[c.drawn]);
      if (inOh) { c.oh++; if (won) c.ohW++; }
      if (inGd) { c.gd++; if (won) c.gdW++; }
      if (inOh || inGd) { c.gih++; if (won) c.gihW++; }
    }
    if (++rows % 50000 === 0 && onProgress) onProgress(rows);
  }
  return { rows, cards };
}

// Shape results like the fields the page already understands.
function toRatings(tally, cardList, set) {
  const inSet = new Map(), anySet = new Map();
  for (const c of cardList) {
    if (c.expansion === set && (!inSet.has(c.name) || c.booster)) inSet.set(c.name, c);
    if (!anySet.has(c.name)) anySet.set(c.name, c);
  }
  const wr = (w, n) => (n > 0 ? w / n : null);
  return tally.cards.map((c) => {
    const meta = inSet.get(c.name) || anySet.get(c.name) || {};
    const gns = c.gp - c.gih, gnsW = c.gpW - c.gihW;
    const gihWr = wr(c.gihW, c.gih), gnsWr = wr(gnsW, gns);
    return {
      name: c.name,
      mtga_id: meta.id || null,
      color: meta.color || "",
      rarity: meta.rarity || "",
      types: meta.types || "",
      game_count: c.gp,
      win_rate: wr(c.gpW, c.gp),
      opening_hand_game_count: c.oh,
      opening_hand_win_rate: wr(c.ohW, c.oh),
      drawn_game_count: c.gd,
      drawn_win_rate: wr(c.gdW, c.gd),
      ever_drawn_game_count: c.gih,
      ever_drawn_win_rate: gihWr,
      never_drawn_game_count: gns,
      never_drawn_win_rate: gnsWr,
      drawn_improvement_win_rate: gihWr != null && gnsWr != null ? gihWr - gnsWr : null,
      avg_seen: null, // pick-order stats need the separate (larger) draft dataset
      avg_pick: null,
    };
  });
}

// Set names and release dates from Scryfall (https://scryfall.com/docs/api/sets).
// `known` is an object of earlier results ({CODE: {name, released}}); only missing codes are looked up.
// Codes Scryfall doesn't know (17lands sometimes uses its own, e.g. cubes) are stored with name null.
async function fetchSetNames(codes, known = {}) {
  const out = { ...known };
  for (const code of codes) {
    if (out[code] !== undefined) continue;
    try {
      const r = await fetch(`https://api.scryfall.com/sets/${encodeURIComponent(code.toLowerCase())}`, {
        headers: { "User-Agent": "mtg-flashcards/1.0", Accept: "application/json" },
      });
      if (r.status === 404) { out[code] = { name: null, released: null }; continue; }
      if (!r.ok) continue; // temporary problem: try again next time
      const d = await r.json();
      out[code] = { name: d.name || null, released: d.released_at || null };
    } catch {}
    await new Promise((res) => setTimeout(res, 120)); // stay well under Scryfall's rate limit
  }
  return out;
}

module.exports = { parseCsvLine, parseCardsCsv, computeStats, toRatings, fetchSetNames };
