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
  console.log(`Done: ${built} built, ${kept} unchanged, ${failed} failed.`);
  if (failed && !built && !kept) process.exit(1);
})();
