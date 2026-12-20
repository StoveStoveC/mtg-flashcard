// Builds card text data for the Set Analyzer (public/analyzer/).
//
//   node build-cards.js             -> public/data/cards/<SET>.json for each set in sets.config.json
//   node build-cards.js FRA TLA     -> only these sets
//
// Source: Scryfall search API (https://scryfall.com/docs/api/cards/search), one query per set:
//   set:<code> -type:basic, unique=cards (one entry per card, no alternate-art variants)
// Every run refetches (2-3 requests per set). Files are rewritten only when their content changes, so weekly runs don't create empty commits.

const fs = require("fs");
const path = require("path");
const { compactCard } = require("./public/analyzer/engine");

const OUT = path.join(__dirname, "public", "data", "cards");
const HEADERS = { "User-Agent": "mtg-set-analyzer/1.0", Accept: "application/json" };
const config = JSON.parse(fs.readFileSync(path.join(__dirname, "sets.config.json"), "utf8"));
const args = process.argv.slice(2);
const only = args.filter((a) => !a.startsWith("--")).map((s) => s.toUpperCase());
const pause = (ms) => new Promise((r) => setTimeout(r, ms));

async function fetchSet(code) {
  let url = `https://api.scryfall.com/cards/search?q=${encodeURIComponent(`set:${code.toLowerCase()} -type:basic`)}&unique=cards&order=set`;
  const cards = [];
  while (url) {
    const r = await fetch(url, { headers: HEADERS });
    if (r.status === 404) return []; // Scryfall: no cards matched
    if (!r.ok) throw new Error(`Scryfall responded ${r.status}`);
    const d = await r.json();
    cards.push(...d.data);
    url = d.has_more ? d.next_page : null;
    await pause(120); // Scryfall asks for 50-100 ms between requests
  }
  return cards;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const sets = only.length ? only : config.sets;
  let written = 0, same = 0, failed = 0;
  for (const set of sets) {
    const file = path.join(OUT, `${set}.json`);
    try {
      const raw = await fetchSet(set);
      if (!raw.length) { console.log(`! ${set}: Scryfall has no cards for this code`); failed++; continue; }
      const body = JSON.stringify({ set, source: "scryfall", cards: raw.map(compactCard) });
      let old = null;
      try { old = fs.readFileSync(file, "utf8"); } catch {}
      if (old === body) { same++; console.log(`= ${set}: ${raw.length} cards, unchanged`); continue; }
      fs.writeFileSync(file, body);
      written++;
      console.log(`+ ${set}: ${raw.length} cards`);
    } catch (e) {
      failed++;
      console.log(`! ${set}: ${e.message}`);
    }
  }
  console.log(`Done: ${written} written, ${same} unchanged, ${failed} failed.`);
  if (failed && !written && !same) process.exit(1);
})();
