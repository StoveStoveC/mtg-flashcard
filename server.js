// Local server: serves the flash card UI and builds card stats from 17lands' PUBLIC datasets.
// No dependencies. Requires Node 18+.
//
//   node server.js            -> http://localhost:3000
//   PORT=8080 node server.js
//
// Data sources (17lands states these are the only data permitted for outside use):
//   https://www.17lands.com/api/public_datasets          list of available sets/formats
//   https://data.17landscapes.com/analysis_data/...      game data files + cards.csv
// Card images are loaded by the browser from Scryfall (api.scryfall.com), by Arena ID.

const http = require("http");
const fs = require("fs");
const path = require("path");
const { parseCardsCsv, computeStats, toRatings, fetchSetNames } = require("./stats");

const VERSION = "v10";
const PORT = Number(process.env.PORT) || 3000;
const SITE = process.env.SITE || "https://www.17lands.com";
const DATA = process.env.DATA || "https://data.17landscapes.com";
const CACHE_DIR = path.join(__dirname, "cache");
const PUBLIC_DIR = path.join(__dirname, "public");
const UA = { "User-Agent": "mtg-flashcards (personal study tool)" };

fs.mkdirSync(CACHE_DIR, { recursive: true });

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
};

function send(res, status, body, type = "application/json; charset=utf-8") {
  res.writeHead(status, { "Content-Type": type, "Cache-Control": "no-store" });
  res.end(body);
}

const cachePath = (name) => path.join(CACHE_DIR, name.replace(/[^a-zA-Z0-9_.-]/g, "_"));
function freshCache(name, hours) {
  try {
    const p = cachePath(name);
    if (Date.now() - fs.statSync(p).mtimeMs < hours * 3600e3) return fs.readFileSync(p, "utf8");
  } catch {}
  return null;
}
function staleCache(name) {
  try { return fs.readFileSync(cachePath(name), "utf8"); } catch { return null; }
}

async function getText(url) {
  const r = await fetch(url, { headers: UA });
  if (!r.ok) throw new Error(`${new URL(url).host} responded ${r.status}`);
  return r.text();
}

// List of public datasets: [{expansion, event_type, last_updated, urls:{game, draft}}]
async function getDatasets() {
  const hit = freshCache("datasets.json", 12);
  if (hit) return JSON.parse(hit);
  try {
    const text = await getText(`${SITE}/api/public_datasets`);
    const list = JSON.parse(text);
    if (!Array.isArray(list)) throw new Error("unexpected dataset list");
    fs.writeFileSync(cachePath("datasets.json"), text);
    return list;
  } catch (e) {
    const old = staleCache("datasets.json");
    if (old) return JSON.parse(old);
    throw e;
  }
}

async function getCards() {
  const hit = freshCache("cards.csv", 24 * 7);
  if (hit) return parseCardsCsv(hit);
  try {
    const text = await getText(`${DATA}/analysis_data/cards/cards.csv`);
    fs.writeFileSync(cachePath("cards.csv"), text);
    return parseCardsCsv(text);
  } catch (e) {
    const old = staleCache("cards.csv");
    if (old) return parseCardsCsv(old);
    throw e;
  }
}

// Only one build per set/format at a time, even if the page asks twice.
const building = new Map();

async function getRatings(set, format) {
  const list = await getDatasets();
  const ds = list.find((d) => d.expansion === set && d.event_type === format);
  if (!ds || !ds.urls || !ds.urls.game) {
    const formats = list.filter((d) => d.expansion === set).map((d) => d.event_type);
    throw new Error(formats.length
      ? `17lands has no public ${format} data for ${set}. Available: ${formats.join(", ")}.`
      : `17lands has no public data for set "${set}".`);
  }
  // Keyed by the dataset's update date, so a new 17lands release triggers a rebuild.
  const key = `stats_${set}_${format}_${ds.last_updated || "unknown"}.json`;
  const hit = staleCache(key);
  if (hit) return hit;

  if (!building.has(key)) {
    building.set(key, (async () => {
      const t0 = Date.now();
      console.log(`[build] ${set} ${format}: downloading ${ds.urls.game}`);
      const r = await fetch(ds.urls.game, { headers: UA });
      if (!r.ok) throw new Error(`17lands data file responded ${r.status}`);
      const tally = await computeStats(r.body, (n) => console.log(`[build] ${set} ${format}: ${n.toLocaleString()} games read`));
      const cards = await getCards();
      const out = JSON.stringify({
        set, format, last_updated: ds.last_updated, games: tally.rows,
        cards: toRatings(tally, cards, set),
      });
      fs.writeFileSync(cachePath(key), out);
      console.log(`[build] ${set} ${format}: done, ${tally.rows.toLocaleString()} games in ${((Date.now() - t0) / 1000).toFixed(0)}s`);
      return out;
    })().finally(() => building.delete(key)));
  }
  return building.get(key);
}

async function handleApi(req, res, url) {
  try {
    if (url.pathname === "/api/sets") {
      const list = await getDatasets();
      const sets = new Map();
      for (const d of list) {
        if (!d.urls || !d.urls.game) continue;
        if (!sets.has(d.expansion)) sets.set(d.expansion, { set: d.expansion, formats: [], last_updated: d.last_updated });
        sets.get(d.expansion).formats.push(d.event_type);
      }
      // Set names from Scryfall, remembered in cache/setnames.json.
      let known = {};
      try { known = JSON.parse(staleCache("setnames.json") || "{}"); } catch {}
      const names = await fetchSetNames([...sets.keys()], known);
      fs.writeFileSync(cachePath("setnames.json"), JSON.stringify(names));
      for (const x of sets.values()) Object.assign(x, names[x.set] || {});
      return send(res, 200, JSON.stringify([...sets.values()]));
    }
    if (url.pathname === "/api/ratings") {
      const set = (url.searchParams.get("set") || "").toUpperCase();
      const format = url.searchParams.get("format") || "PremierDraft";
      if (!/^[A-Z0-9_]{2,10}$/.test(set)) return send(res, 400, '{"error":"bad set code"}');
      if (!/^[A-Za-z]{3,40}$/.test(format)) return send(res, 400, '{"error":"bad format"}');
      return send(res, 200, await getRatings(set, format));
    }
    send(res, 404, '{"error":"not found"}');
  } catch (e) {
    console.log(`[error] ${e.message || e}`);
    send(res, 502, JSON.stringify({ error: String(e.message || e) }));
  }
}

function serveStatic(req, res, url) {
  let p = decodeURIComponent(url.pathname);
  if (p.endsWith("/")) p += "index.html";
  if (p === "/analyzer" || p === "/flashcards" || p === "/flashcard") { res.writeHead(301, { Location: p + "/" }); return res.end(); }
  const file = path.normalize(path.join(PUBLIC_DIR, p));
  if (!file.startsWith(PUBLIC_DIR)) return send(res, 403, "forbidden", "text/plain");
  fs.readFile(file, (err, data) => {
    if (err) return send(res, 404, "not found", "text/plain");
    res.writeHead(200, { "Content-Type": MIME[path.extname(file)] || "application/octet-stream", "Cache-Control": "no-store" });
    res.end(data);
  });
}

http
  .createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    if (url.pathname.startsWith("/api/")) return handleApi(req, res, url);
    serveStatic(req, res, url);
  })
  .listen(PORT, () => {
    console.log(`Flash cards ${VERSION} running at http://localhost:${PORT}`);
    console.log(`Data: 17lands public datasets. Cache folder: ${CACHE_DIR}`);
  });
