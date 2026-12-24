// Builds static data files for the hosted (GitHub Pages) version.
//
//   node build.js            -> writes public/data/index.json and public/data/<SET>_<FORMAT>.json
//
// Sets come from sets.config.json. A set/format is only rebuilt when 17lands publishes
// a newer file (compared by the dataset's last_updated date), so reruns are fast.

const fs = require("fs");
const path = require("path");
const { parseCardsCsv, computeStats, toRatings, fetchSetNames } = require("./stats");

const SITE = "https://www.17lands.com";
const DATA = "https://data.17landscapes.com";
const OUT = path.join(__dirname, "public", "data");
const UA = { "User-Agent": "mtg-flashcards (personal study tool)" };
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "sets.config.json"), "utf8"));
const force = process.argv.includes("--force");

const FORMAT_ORDER = ["PremierDraft", "PremierDraftCombined", "PickTwoDraft", "TradDraft", "PickTwoTradDraft", "Sealed", "SealedCombined", "TradSealed"];
const fmtRank = (f) => (FORMAT_ORDER.includes(f) ? FORMAT_ORDER.indexOf(f) : FORMAT_ORDER.length);

async function getJson(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${url} responded ${r.status}`);
  return r.json();
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const datasets = await getJson(`${SITE}/api/public_datasets`);
  let cards = null;
  const index = [];
  let built = 0, kept = 0, failed = 0;

  for (const set of config.sets) {
    const available = datasets.filter((d) => d.expansion === set && d.urls && d.urls.game);
    const chosen = config.formats === "all" ? available : available.filter((d) => config.formats.includes(d.event_type));
    if (!chosen.length) { console.log(`! ${set}: no public datasets found`); continue; }
    const entry = { set, formats: [], last_updated: null };

    for (const ds of chosen) {
      const file = path.join(OUT, `${set}_${ds.event_type}.json`);
      let existing = null;
      try { existing = JSON.parse(fs.readFileSync(file, "utf8")); } catch {}
      if (!force && existing && existing.last_updated === ds.last_updated) {
        kept++;
      } else {
        try {
          const t0 = Date.now();
          const r = await fetch(ds.urls.game, { headers: UA });
          if (!r.ok) throw new Error(`game file responded ${r.status}`);
          const tally = await computeStats(r.body);
          if (!cards) {
            const cr = await fetch(`${DATA}/analysis_data/cards/cards.csv`, { headers: UA });
            if (!cr.ok) throw new Error(`cards.csv responded ${cr.status}`);
            cards = parseCardsCsv(await cr.text());
          }
          fs.writeFileSync(file, JSON.stringify({
            set, format: ds.event_type, last_updated: ds.last_updated, games: tally.rows,
            cards: toRatings(tally, cards, set),
          }));
          built++;
          console.log(`+ ${set} ${ds.event_type}: ${tally.rows.toLocaleString()} games (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
        } catch (e) {
          failed++;
          console.log(`! ${set} ${ds.event_type}: ${e.message}`);
          if (!existing) continue; // keep an older good file if there is one
        }
      }
      entry.formats.push(ds.event_type);
      if (!entry.last_updated || ds.last_updated > entry.last_updated) entry.last_updated = ds.last_updated;
    }
    // Biggest, most common formats first: the pages default to the first one when Premier Draft is missing.
    entry.formats.sort((a, b) => fmtRank(a) - fmtRank(b));
    if (entry.formats.length) index.push(entry);
  }

  // Add set names and release dates (keeps earlier lookups from the previous index).
  let previous = [];
  try { previous = JSON.parse(fs.readFileSync(path.join(OUT, "index.json"), "utf8")); } catch {}
  const known = {};
  for (const x of previous) if (x.name) known[x.set] = { name: x.name, released: x.released || null };
  const names = await fetchSetNames(index.map((x) => x.set), known);
  for (const x of index) Object.assign(x, names[x.set] || { name: null, released: null });
  index.sort((a, b) => (b.released || b.last_updated || "").localeCompare(a.released || a.last_updated || ""));

  fs.writeFileSync(path.join(OUT, "index.json"), JSON.stringify(index, null, 1));

  // 17lands' card list misses some sets' cards (e.g. most of OM1), which leaves them without rarity,
  // color and type, so the flash cards hide them. Fill those from the Scryfall card file (build-cards.js).
  let filled = 0;
  for (const x of index) {
    let sc = null;
    try { sc = JSON.parse(fs.readFileSync(path.join(OUT, "cards", `${x.set}.json`), "utf8")).cards; } catch { continue; }
    const byName = new Map();
    for (const c of sc) { byName.set(c.name, c); byName.set(c.front, c); }
    for (const fmt of x.formats) {
      const file = path.join(OUT, `${x.set}_${fmt}.json`);
      const d = JSON.parse(fs.readFileSync(file, "utf8"));
      let changed = false;
      for (const card of d.cards) {
        if (card.rarity) continue;
        const c = byName.get(card.name) || byName.get(String(card.name).split(" // ")[0]);
        if (!c) continue;
        card.rarity = c.rarity;
        card.color = [...(c.color_identity || [])].sort().join("");
        card.types = (c.faces[0].type_line || "").replace(/\s+—\s+/g, " - ");
        if (c.img) card.url = c.img;
        changed = true; filled++;
      }
      if (changed) fs.writeFileSync(file, JSON.stringify(d));
    }
  }
  if (filled) console.log(`Filled card details from Scryfall for ${filled} entries.`);
  console.log(`Done: ${built} built, ${kept} unchanged, ${failed} failed.`);
  if (failed && !built && !kept) process.exit(1);
})();
