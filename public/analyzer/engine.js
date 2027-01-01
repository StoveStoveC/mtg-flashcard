// Set Analyzer engine: compares every creature in a set against every other card in that set.
// Pure functions, no dependencies. Runs in the browser (window.SetEngine) and in Node (require).
//
// Pipeline
//   Scryfall card JSON --compactCard--> compact card  (what build-cards.js stores in public/data/cards/)
//   compact cards     --prepareSet--->  { creatures, removal, unparsed }
//   prepared set      --analyzeSet--->  per-creature metrics vs. the whole set and vs. same mana value
//
// Everything here is a MODEL of the card text, not a rules engine. Assumptions are listed in
// ASSUMPTIONS below and shown on the page, so a reader knows what the numbers do and don't mean.

(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.SetEngine = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  const ASSUMPTIONS = [
    "Combat is one creature against one, with nothing else on the battlefield: no pump spells, auras or equipment.",
    "Modeled in combat: first strike, double strike, deathtouch, indestructible. Evasion (flying, reach, skulk, can't be blocked, can't be blocked by …, can't block, defender) affects only the attacking and blocking scores. Menace is ignored.",
    "Only a creature's own unconditional text counts. Abilities it grants to others, or only for a turn, or only under a condition, are ignored.",
    "Power and toughness are printed values plus +1/+1 counters it enters with. Conditional counters (Raid, \"if ...\") aren't added; Converge assumes two colors. Creatures with * in power or toughness are left out of combat.",
    "Keywords a creature has only on your turn (\"During your turn, this creature has first strike\") count in the attacking score; only on the opponent's turn, in the blocking score. Head-on ignores both. Other conditions (\"as long as you control a Goblin\", \"as long as it's untapped\") are ignored.",
    "Conditions are yours to judge: \"What if…\" on a creature's page sets its power, toughness and keywords (say, the 5 counters it gets if you met a condition) and reruns everything with that version.",
    "Grants to \"creatures you control\" apply to the creature itself when it fits (\"Artifact creatures you control get +1/+1\" on an artifact creature); \"other creatures you control\" don't. \"Attacking creatures you control\" grants count only in the attacking score.",
    "Removal is read from card text by pattern matching; the Removal tab shows how each card was read. Unrecognized wording isn't counted.",
    "Removal cost is the spell's mana value, or the ability's mana cost for abilities like \"{1}{W}, Discard this card\". X spells add the X needed.",
    "Hexproof and shroud stop targeted removal. Ward {N} adds N to the cost. Protection from a color stops targeted removal of that color.",
  ];

  const COLORS = ["W", "U", "B", "R", "G"];
  const COLOR_WORDS = { white: "W", blue: "U", black: "B", red: "R", green: "G" };
  const NUM_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

  // ---------------------------------------------------------------- Scryfall -> compact card
  // Keeps only what the analysis needs, per face, so two-faced cards (adventure, prepare,
  // transform, MDFC, split) keep each face's own cost and text.
  // Some printings carry another name than the oracle card, e.g. Through the Omenpaths (OM1) prints
  // Spider-Man cards under Omenpaths names (Scryfall: printed_name). 17lands and Arena use the printed
  // name, so that is the name kept here; the oracle text's self-references are renamed to match.
  function compactCard(c) {
    const renamed = (f) => (f.printed_name && f.printed_name !== f.name ? f.printed_name : null);
    const rename = (text, f) => {
      const to = renamed(f);
      if (!to || !text) return text;
      const short = f.name.split(",")[0], shortTo = to.split(",")[0];
      return text.split(f.name).join(to).split(short).join(shortTo);
    };
    const faces = (c.card_faces && c.card_faces.length ? c.card_faces : [c]).map((f) => ({
      name: renamed(f) || f.name,
      mana_cost: f.mana_cost != null ? f.mana_cost : c.mana_cost || "",
      type_line: f.type_line || c.type_line || "",
      oracle_text: rename(f.oracle_text || "", f),
      power: f.power != null ? f.power : null,
      toughness: f.toughness != null ? f.toughness : null,
      colors: f.colors || c.colors || [],
    }));
    const img = (c.image_uris && c.image_uris.normal) ||
      (c.card_faces && c.card_faces[0].image_uris && c.card_faces[0].image_uris.normal) || null;
    return {
      name: c.card_faces && c.card_faces.length ? faces.map((f) => f.name).join(" // ") : faces[0].name,
      oracle_name: renamed(c) || (c.card_faces || []).some(renamed) ? c.name : undefined,
      front: faces[0].name,
      cn: c.collector_number,
      cmc: c.cmc || 0,
      rarity: c.rarity,
      colors: c.colors || (c.card_faces ? [...new Set(c.card_faces.flatMap((f) => f.colors || []))] : []),
      color_identity: c.color_identity || [],
      keywords: c.keywords || [],
      layout: c.layout,
      arena_id: c.arena_id || null,
      img,
      faces,
    };
  }

  // ---------------------------------------------------------------- helpers
  function manaValueOf(cost) {
    // "{2}{W}{W}" -> 4, "{X}{R}" -> 1 (X counts 0), "{G/W}" -> 1, "{2/W}" -> 2
    if (!cost) return 0;
    let n = 0;
    for (const m of cost.matchAll(/\{([^}]+)\}/g)) {
      const s = m[1];
      if (/^\d+$/.test(s)) n += Number(s);
      else if (/^(X|Y|Z|T|Q|E)$/.test(s)) n += 0; // variable, tap, untap, energy
      else if (/^2\//.test(s)) n += 2;
      else n += 1;
    }
    return n;
  }
  const hasX = (cost) => /\{X\}/.test(cost || "");
  const num = (w) => (w == null ? null : /^\d+$/.test(w) ? Number(w) : NUM_WORDS[w.toLowerCase()] != null ? NUM_WORDS[w.toLowerCase()] : null);
  const statNum = (s) => (s != null && /^-?\d+$/.test(String(s)) ? Number(s) : null);
  const lc = (s) => (s || "").toLowerCase();
  // Remove reminder text: "(Each deals damage equal to its power to the other.)"
  const stripReminder = (t) => (t || "").replace(/\([^)]*\)/g, "");

  // ---------------------------------------------------------------- creatures
  function creatureFace(card) {
    return card.faces.find((f) => /\bCreature\b/.test(f.type_line) && f.power != null) || null;
  }

  function readCreature(card) {
    const f = creatureFace(card);
    if (!f) return null;
    const text = stripReminder(f.oracle_text);
    const t = lc(text);
    // A keyword counts only on a keyword line: a line of comma-separated keywords such as "Flying, vigilance".
    // Sentences end with a period, so "It gains your choice of trample, hexproof, or haste until end of turn."
    // and "This creature has flying as long as ..." don't count. "Ward—Pay 3 life." ends with a period but is a keyword.
    // Scryfall's keyword list is not used: it also lists keywords a card grants or gains conditionally.
    const keywordItems = new Set();
    for (const raw of t.split("\n")) {
      const line = raw.trim();
      if (!line || (/\.$/.test(line) && !/^ward\b/.test(line))) continue;
      for (const item of line.split(/,\s*/)) keywordItems.add(item.trim());
    }
    const has = (k) => keywordItems.has(k);

    let p = statNum(f.power), tough = statNum(f.toughness);
    let counters = 0;
    // "enters with N +1/+1 counters". Conditional ones (Raid "if you attacked", "unless") count as 0.
    // Converge ("for each color of mana spent") assumes a two-color deck: 2 counters.
    const cm = t.match(/[^.\n]*(?:enters|enters the battlefield) with (a|an|one|two|three|four|five|\d+) \+1\/\+1 counters?[^.\n]*/);
    if (cm && !/\bif\b|as long as|unless|kicked/.test(cm[0])) {
      if (/for each color/.test(cm[0])) counters = 2;
      else if (!/for each/.test(cm[0])) counters = num(cm[1]) || 0;
    }
    if (p != null) p += counters;
    if (tough != null) tough += counters;
    // Printed 0 toughness means the real size comes from somewhere else (X counters, copying, devour,
    // "+1/+1 for each ..."). Treat it as variable, like */*, instead of a creature that dies to everything.
    if (tough != null && tough <= 0) { p = null; tough = null; }

    // Ward and protection, like other keywords, count only on keyword lines (not "creatures you control have ward").
    const kwLines = text.split("\n").map((x) => x.trim()).filter((x) => x && (!/\.$/.test(x) || /^ward\b/i.test(x)));
    const ward = (() => {
      for (const line of kwLines) {
        const w = line.match(/^(?:.*,\s*)?Ward (\{[^}\n]+\}(?:\{[^}\n]+\})*)/i);
        if (w) return { mana: manaValueOf(w[1]), text: `Ward ${w[1]}` };
        const o = line.match(/^(?:.*,\s*)?Ward\s*[—-]\s*([^\n.]+)/i);
        if (o) return { mana: 0, text: `Ward—${o[1]}`, nonMana: true };
      }
      return null;
    })();
    // Unconditional sentences about this creature itself: "This creature can't be blocked by ...",
    // "Sygg can't be blocked." Subject is stripped. Sentences with "this turn", "if", "as long as" are skipped.
    const front = lc(card.front);
    const subjects = [...new Set(["this creature", front, front.split(",")[0], front.split(" ")[0]])]
      .filter((x) => x.length > 2).sort((a, b) => b.length - a.length)
      .map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const subjRe = new RegExp(`^(?:${subjects.join("|")}) `);
    const selfSentences = t.split(/\n|(?<=\.)\s+/).map((x) => x.trim().replace(/\.$/, "").replace(/^[a-z][a-z'’ ,!-]{1,40} — /, ""))
      .filter((x) => subjRe.test(x) && !/this turn|\bif\b|as long as|unless/.test(x))
      .map((x) => x.replace(subjRe, ""));
    // "can't be blocked by X": who may NOT block it (applies to one-on-one blocks)
    const blockedByNot = [];
    for (const x of selfSentences) {
      const m = x.match(/^can't be blocked by (.+)$/);
      if (!m || /more than one/.test(m[1])) continue; // "more than one creature" doesn't matter one-on-one
      const b = m[1];
      let r;
      if ((r = b.match(/^creatures with power (\d+) or (less|greater)$/))) blockedByNot.push({ text: b, power: { n: Number(r[1]), op: r[2] === "less" ? "<=" : ">=" } });
      else if (/^creatures with greater power$/.test(b)) blockedByNot.push({ text: b, greaterPower: true });
      else if (/^artifact creatures$/.test(b)) blockedByNot.push({ text: b, type: "Artifact" });
      else if (/^tokens$/.test(b)) blockedByNot.push({ text: b, token: true });
      else if ((r = b.match(/^creatures with (flying|reach|defender)$/))) blockedByNot.push({ text: b, kw: r[1] });
      else if ((r = b.match(/^(white|blue|black|red|green) creatures$/))) blockedByNot.push({ text: b, color: COLOR_WORDS[r[1]] });
      else if ((r = b.match(/^(white|blue|black|red|green|white or blue|.*) or (white|blue|black|red|green) creatures$/))) {
        for (const w of (r[1] + " " + r[2]).match(/white|blue|black|red|green/g) || []) blockedByNot.push({ text: b, color: COLOR_WORDS[w] });
      } else blockedByNot.push({ text: b, unknown: true });
    }
    const protFrom = [];
    for (const item of keywordItems) for (const pm of item.matchAll(/protection from (white|blue|black|red|green)/g)) protFrom.push(COLOR_WORDS[pm[1]]);
    // Keywords and +X/+Y that apply only on one player's turn: "During your turn, this creature has first strike."
    // "your" applies when it attacks (attacking score), "opp" when it blocks (blocking score). Head-on uses neither.
    const turn = { your: { kw: {}, p: 0, t: 0 }, opp: { kw: {}, p: 0, t: 0 } };
    const KW_NAMES = { flying: "flying", reach: "reach", "first strike": "firstStrike", "double strike": "doubleStrike", deathtouch: "deathtouch",
      indestructible: "indestructible", menace: "menace", trample: "trample", hexproof: "hexproof", vigilance: "vigilance", lifelink: "lifelink", haste: "haste", skulk: "skulk" };
    const subj = `(?:${subjects.join("|")})`;
    for (const sen of t.split(/\n|(?<=\.)\s+/).map((x) => x.trim().replace(/\.$/, ""))) {
      const TURN = { your: /during your turn|as long as it's your turn/, opp: /during (?:each )?(?:an )?opponents?'?s?'? turns?|as long as it's not your turn/ };
      for (const side of ["your", "opp"]) {
        const tm = sen.match(new RegExp(`^(?:${TURN[side].source}), ${subj} (.+)$`)) || sen.match(new RegExp(`^${subj} (.+?),? (?:${TURN[side].source})$`));
        if (!tm) continue;
        const rest = tm[1];
        const pt = rest.match(/gets ([+-]\d+)\/([+-]\d+)/);
        if (pt) { turn[side].p += Number(pt[1]); turn[side].t += Number(pt[2]); }
        const kws = rest.match(/\bha(?:s|ve) ([a-z ,]+?)$/);
        if (kws) for (const k of kws[1].split(/,\s*|\s+and\s+/)) if (KW_NAMES[k.trim()]) turn[side].kw[KW_NAMES[k.trim()]] = true;
      }
    }

    const res = {
      name: card.name,
      front: card.front,
      cn: card.cn,
      cmc: card.cmc,
      rarity: card.rarity,
      colors: card.colors,
      types: f.type_line,
      img: card.img,
      arena_id: card.arena_id,
      power: p,
      toughness: tough,
      printed: `${f.power}/${f.toughness}`,
      counters,
      kw: {
        flying: has("flying"),
        reach: has("reach"),
        firstStrike: has("first strike"),
        doubleStrike: has("double strike"),
        deathtouch: has("deathtouch"),
        indestructible: has("indestructible"),
        menace: has("menace"),
        trample: has("trample"),
        defender: has("defender"),
        hexproof: has("hexproof"),
        shroud: has("shroud"),
        vigilance: has("vigilance"),
        lifelink: has("lifelink"),
        haste: has("haste"),
        unblockable: selfSentences.some((x) => /^can't be blocked$/.test(x)),
        cantBlock: selfSentences.some((x) => /^can't block$/.test(x)),
        skulk: has("skulk"),
        shadow: has("shadow"),
        horsemanship: has("horsemanship"),
      },
      ward,
      protFrom,
      blockedByNot,
      turn: Object.keys(turn.your.kw).length || turn.your.p || turn.your.t || Object.keys(turn.opp.kw).length || turn.opp.p || turn.opp.t ? turn : null,
      oracle: card.faces.map((x) => x.oracle_text).join("\n—\n"),
    };
    applySelfGrants(res, t, f.type_line);
    return res;
  }

  // Grants to "creatures you control" include the creature itself; "other creatures you control" don't.
  // It counts when the creature fits the description: "Artifact creatures you control get +1/+1" needs it to be an
  // artifact, "Rhinos you control" a Rhino, "... with a +1/+1 counter on it" that it enters with counters.
  // "Attacking creatures you control have double strike" applies only when it attacks (attacking score).
  // Grants with conditions ("as long as", "if", "for each", "that ...this turn") are ignored.
  const GRANT_KW = { flying: "flying", reach: "reach", "first strike": "firstStrike", "double strike": "doubleStrike", deathtouch: "deathtouch",
    indestructible: "indestructible", menace: "menace", trample: "trample", hexproof: "hexproof", shroud: "shroud", vigilance: "vigilance", lifelink: "lifelink", haste: "haste", skulk: "skulk" };
  function applySelfGrants(cr, t, typeLine) {
    const types = lc(typeLine).replace(/[—-]/g, " ").split(/\s+/).filter(Boolean);
    const isType = (w) => types.includes(w) || types.includes(w.replace(/s$/, "")) || types.includes(w.replace(/es$/, ""));
    for (let sen of t.split(/\n|(?<=\.)\s+/)) {
      sen = sen.trim().replace(/\.$/, "").replace(/^[a-z][a-z'’ ,!-]{1,40} — /, "");
      const m = sen.match(/^(each )?(other )?(.+?) you control( with [^,]+?| that .+?)? (have|has|get|gets|can't be blocked|can't block)(?: (.+))?$/);
      if (!m || m[2] || /as long as|\bif\b|for each|until|this turn|\"/.test(sen)) continue;
      let subj = m[3].split(/\s+/), attacking = false;
      if (subj[0] === "attacking") { attacking = true; subj = subj.slice(1); }
      if (subj.some((w) => /^tokens?$/.test(w))) continue;
      const nouns = subj.filter((w) => !/^creatures?$/.test(w));
      const hasCreatureWord = subj.some((w) => /^creatures?$/.test(w));
      if (!hasCreatureWord && nouns.length !== 1) continue;
      const fits = nouns.every((w) => (w.startsWith("non") ? !isType(w.slice(3).replace(/^-/, "")) : isType(w)));
      if (!fits) continue;
      if (m[4]) {
        let q;
        if (/^ with (?:a |one or more )?(?:\+1\/\+1 )?counters? on (?:it|them)$/.test(m[4])) { if (!cr.counters) continue; }
        // "with power or toughness 1 or less", "with power 4 or greater": checked against its own stats
        else if ((q = m[4].match(/^ with (power or toughness|power|toughness) (\d+) or (less|greater)$/))) {
          if (cr.power == null || cr.toughness == null) continue;
          const n = Number(q[2]), ok = (v) => (q[3] === "less" ? v <= n : v >= n);
          const vals = q[1] === "power" ? [cr.power] : q[1] === "toughness" ? [cr.toughness] : [cr.power, cr.toughness];
          if (!vals.some(ok)) continue;
        } else if ((q = m[4].match(/^ with (flying|reach|deathtouch|first strike|double strike|defender|indestructible|trample|vigilance|lifelink|haste|menace|hexproof)$/))) {
          if (!cr.kw[GRANT_KW[q[1]]]) continue;
        } else continue;
      }
      const g = { kw: {}, p: 0, t: 0 };
      if (m[5] === "can't be blocked" || m[5] === "can't block") {
        if (m[6]) continue; // "can't be blocked except by …", "can't be blocked this turn": not modeled
        g.kw[m[5] === "can't block" ? "cantBlock" : "unblockable"] = true;
        m[6] = "";
      }
      const pt = m[6].match(/^([+-]\d+)\/([+-]\d+)/);
      if (pt) { g.p = Number(pt[1]); g.t = Number(pt[2]); }
      const kwPart = pt ? (m[6].match(/and ha(?:ve|s) (.+)$/) || [])[1] : m[6];
      if (kwPart) for (const k of kwPart.split(/,\s*(?:and\s+)?|\s+and\s+/)) if (GRANT_KW[k.trim()]) g.kw[GRANT_KW[k.trim()]] = true;
      const wm = m[6].match(/\bward (\{[^}]+\}(?:\{[^}]+\})*)/) || m[6].match(/\bward\s*[—-]\s*(.+)$/);
      if (wm && !attacking && !cr.ward) cr.ward = /^\{/.test(wm[1]) ? { mana: manaValueOf(wm[1]), text: `Ward ${wm[1]}` } : { mana: 0, text: `Ward—${wm[1]}`, nonMana: true };
      if (!g.p && !g.t && !Object.keys(g.kw).length) { if (wm && !attacking) cr.grants = (cr.grants || []).concat(sen); continue; }
      if (attacking) {
        cr.turn = cr.turn || { your: { kw: {}, p: 0, t: 0 }, opp: { kw: {}, p: 0, t: 0 } };
        Object.assign(cr.turn.your.kw, g.kw); cr.turn.your.p += g.p; cr.turn.your.t += g.t;
      } else {
        Object.assign(cr.kw, g.kw);
        if (cr.power != null) cr.power += g.p;
        if (cr.toughness != null) cr.toughness += g.t;
        cr.grants = (cr.grants || []).concat(sen);
      }
    }
  }

  // One-on-one damage exchange. Returns { aDies, bDies }.
  function fight(a, b) {
    if (a.power == null || b.power == null || a.toughness == null || b.toughness == null) return null;
    const fsA = a.kw.firstStrike || a.kw.doubleStrike, fsB = b.kw.firstStrike || b.kw.doubleStrike;
    const twoSteps = fsA || fsB;
    let dmgA = 0, dmgB = 0, deadA = false, deadB = false;
    const lethal = (victim, dmg, srcDeathtouch) =>
      !victim.kw.indestructible && dmg > 0 && (dmg >= victim.toughness || srcDeathtouch);
    const dealt = (src) => Math.max(0, src.power);
    if (twoSteps) {
      // First-strike step
      const s1A = fsA ? dealt(a) : 0, s1B = fsB ? dealt(b) : 0;
      dmgB += s1A; dmgA += s1B;
      deadB = lethal(b, dmgB, a.kw.deathtouch && s1A > 0);
      deadA = lethal(a, dmgA, b.kw.deathtouch && s1B > 0);
      // Regular step: creatures without first strike, and double strikers, deal damage if alive
      const s2A = !deadA && (!fsA || a.kw.doubleStrike) ? dealt(a) : 0;
      const s2B = !deadB && (!fsB || b.kw.doubleStrike) ? dealt(b) : 0;
      dmgB += s2A; dmgA += s2B;
      deadB = deadB || lethal(b, dmgB, a.kw.deathtouch && (s1A + s2A) > 0);
      deadA = deadA || lethal(a, dmgA, b.kw.deathtouch && (s1B + s2B) > 0);
    } else {
      dmgB = dealt(a); dmgA = dealt(b);
      deadB = lethal(b, dmgB, a.kw.deathtouch);
      deadA = lethal(a, dmgA, b.kw.deathtouch);
    }
    return { aDies: deadA, bDies: deadB };
  }

  // Can `blocker` legally block `attacker` by itself? (menace needs two blockers -> false)
  // opts.ignoreMenace: treat menace as blockable (the attack/block scores assume the defender can find a second blocker).
  function canBlock(blocker, attacker, opts = {}) {
    if (blocker.kw.cantBlock) return false;
    const A = attacker.kw;
    if (A.unblockable || A.shadow || A.horsemanship) return false;
    if (A.menace && !opts.ignoreMenace) return false;
    if (A.flying && !(blocker.kw.flying || blocker.kw.reach)) return false;
    if (A.skulk && blocker.power != null && attacker.power != null && blocker.power > attacker.power) return false;
    for (const r of attacker.blockedByNot || []) {
      if (r.power && blocker.power != null && (r.power.op === "<=" ? blocker.power <= r.power.n : blocker.power >= r.power.n)) return false;
      if (r.greaterPower && blocker.power != null && attacker.power != null && blocker.power > attacker.power) return false;
      if (r.type && new RegExp(r.type).test(blocker.types || "")) return false;
      if (r.kw && blocker.kw[r.kw]) return false;
      if (r.color && blocker.colors.includes(r.color)) return false;
      // tokens: no tokens in the set pool, so nothing to exclude
    }
    return true;
  }

  // ---------------------------------------------------------------- removal
  // A removal effect: { card, source, cost, costLabel, kind, amount, x, filter, conditional, sweeper, targeted, text }
  //   kind: destroy | exile | damage | minus | fight | bite | edict | pacify | bounce
  //   filter: restrictions on what it can hit (see matchesFilter)

  // Parse the noun phrase after "target" into a filter. Returns null if it can't hit creatures.
  function parseTargetPhrase(phrase) {
    const p = lc(phrase);
    const f = {};
    if (/^(any target|any other target)/.test(p)) return f;
    // What kind of object
    const objMatch = p.match(/^(.*?)\b(creature|permanent)s?\b/);
    if (!objMatch) return null;
    const pre = objMatch[1];
    if (/\bnoncreature\b/.test(pre)) return null;
    if (objMatch[2] === "permanent" && /\b(artifact|enchantment|land)\b/.test(pre) && !/\bnonland\b/.test(pre) && !/\bcreature\b/.test(pre)) return null;
    if (/\byou control\b/.test(p) && !/\bopponent\b/.test(p)) return null; // your own creature (fight source, protection)
    if (/\bartifact creature\b/.test(p)) f.type = "artifact";
    if (/\blegendary\b/.test(pre) && !/\bnonlegendary\b/.test(pre)) f.legendary = true;
    if (/\bnonlegendary\b/.test(pre)) f.nonlegendary = true;
    if (/\bnontoken\b/.test(pre)) f.nontoken = true;
    if (/\btapped\b/.test(pre)) f.situational = (f.situational || []).concat("tapped");
    if (/\buntapped\b/.test(pre)) f.situational = (f.situational || []).concat("untapped");
    if (/\battacking or blocking\b/.test(p)) f.situational = (f.situational || []).concat("attacking or blocking");
    else if (/\battacking\b/.test(p)) f.situational = (f.situational || []).concat("attacking");
    else if (/\bblocking\b/.test(p)) f.situational = (f.situational || []).concat("blocking");
    // Colors
    const non = [...p.matchAll(/\bnon(white|blue|black|red|green)\b/g)].map((m) => COLOR_WORDS[m[1]]);
    if (non.length) f.notColors = non;
    const colorClause = p.match(/\b((?:white|blue|black|red|green)(?:(?:,| or|, or) (?:white|blue|black|red|green))*)\b(?= creature| permanent| or planeswalker|$)/)
      || p.match(/that's ((?:white|blue|black|red|green)(?:(?:,| or|, or) (?:white|blue|black|red|green))*)/);
    if (colorClause) f.colors = [...colorClause[1].matchAll(/white|blue|black|red|green/g)].map((m) => COLOR_WORDS[m[0]]);
    if (/\bmulticolored\b/.test(p)) f.multicolored = true;
    if (/\bmonocolored\b/.test(p)) f.monocolored = true;
    if (/\bcolorless\b/.test(p)) f.colorless = true;
    // Keywords
    if (/\bwith flying\b/.test(p)) f.flying = true;
    if (/\bwithout flying\b/.test(p)) f.flying = false;
    // Stat comparisons
    const stat = (name, key) => {
      const g = p.match(new RegExp(`${name} (\\d+) or (greater|more|less|fewer)`));
      if (g) f[key] = { n: Number(g[1]), op: /greater|more/.test(g[2]) ? ">=" : "<=" };
    };
    stat("power", "power");
    stat("toughness", "toughness");
    stat("mana value", "mv");
    if (/with the greatest power/.test(p)) f.situational = (f.situational || []).concat("greatest power");
    return f;
  }

  function matchesFilter(f, cr) {
    if (!f) return false;
    if (f.flying === true && !cr.kw.flying) return false;
    if (f.flying === false && cr.kw.flying) return false;
    if (f.colors && !f.colors.some((c) => cr.colors.includes(c))) return false;
    if (f.notColors && f.notColors.some((c) => cr.colors.includes(c))) return false;
    if (f.multicolored && cr.colors.length < 2) return false;
    if (f.monocolored && cr.colors.length !== 1) return false;
    if (f.colorless && cr.colors.length !== 0) return false;
    if (f.legendary && !/Legendary/.test(cr.types)) return false;
    if (f.nonlegendary && /Legendary/.test(cr.types)) return false;
    if (f.type === "artifact" && !/Artifact/.test(cr.types)) return false;
    const cmp = (rule, v) => !rule || (v != null && (rule.op === ">=" ? v >= rule.n : v <= rule.n));
    if (!cmp(f.power, cr.power)) return false;
    if (!cmp(f.toughness, cr.toughness)) return false;
    if (!cmp(f.mv, cr.cmc)) return false;
    return true;
  }

  function describeFilter(f) {
    if (!f) return "";
    const out = [];
    if (f.colors) out.push(f.colors.join("/") + " only");
    if (f.notColors) out.push("non-" + f.notColors.join("/"));
    if (f.multicolored) out.push("multicolored");
    if (f.monocolored) out.push("monocolored");
    if (f.colorless) out.push("colorless");
    if (f.flying === true) out.push("with flying");
    if (f.flying === false) out.push("without flying");
    if (f.legendary) out.push("legendary");
    if (f.nonlegendary) out.push("nonlegendary");
    if (f.type) out.push(f.type);
    for (const [k, label] of [["power", "power"], ["toughness", "toughness"], ["mv", "mana value"]])
      if (f[k]) out.push(`${label} ${f[k].op === ">=" ? "≥" : "≤"} ${f[k].n}`);
    if (f.situational) out.push("only if " + f.situational.join(", "));
    return out.join("; ");
  }

  // Split oracle text into sentences/mode lines with the cost that pays for them.
  function clausesOf(face, card) {
    const out = [];
    const baseCost = face.mana_cost ? manaValueOf(face.mana_cost) : card.cmc;
    const isPermanent = /\b(Creature|Artifact|Enchantment|Planeswalker|Battle)\b/.test(face.type_line) && !/\b(Instant|Sorcery)\b/.test(face.type_line);
    const lines = stripReminder(face.oracle_text).split("\n");
    let parent = null; // the line a "• mode" belongs to
    for (const raw of lines) {
      const isMode = /^\s*•/.test(raw);
      let line = raw.replace(/^\s*•\s*/, "").trim();
      if (!line) continue;
      // Ability words / named modes: "Vivid — When ...", "Hail — Return ..." (not Saga chapters "I — ...")
      if (!/^[IVX]+(?:, [IVX]+)* — /.test(line)) line = line.replace(/^[A-Z][A-Za-z'’ ,!-]{1,40} — /, "");
      if (isMode && parent) {
        out.push(Object.assign({}, parent, { text: line, body: line, mode: true }));
        continue;
      }
      let cost = baseCost, costLabel = `${baseCost} (mana value)`, source = "spell";
      let body = line;
      // Activated ability "COST: EFFECT" (not loyalty abilities, which we price at the card's cost)
      const act = line.match(/^([^:"]*\{[^:"]*):\s*(.+)$/);
      const loyalty = line.match(/^([+−-]\d+|0):\s*(.+)$/);
      const chapter = line.match(/^([IVX]+(?:, [IVX]+)*) — (.+)$/);
      if (chapter) { body = chapter[2]; source = `saga chapter ${chapter[1]}`; }
      else if (loyalty) { body = loyalty[2]; source = `loyalty ${loyalty[1]}`; }
      else if (act) {
        const c = act[1];
        const mv = manaValueOf(c);
        const discardsItself = /discard this card|exile this card from your hand/i.test(c);
        // Cost from hand (cycling-style): just the ability. On the battlefield: card + ability.
        cost = discardsItself ? mv : baseCost + mv;
        costLabel = discardsItself ? `${mv} (ability from hand: ${c.trim()})` : `${baseCost} + ${mv} (cast, then activate ${c.trim()})`;
        source = discardsItself ? "from hand" : "activated";
        body = act[2];
      } else if (isPermanent && /^(when|whenever|at the beginning)\b/i.test(line)) {
        source = /enters/i.test(line) ? "enters trigger" : "trigger";
      } else if (isPermanent && !/^enchant /i.test(line) && !/^enchanted creature/i.test(line)) {
        // Static text on a permanent: only auras (handled below) matter
        source = "static";
      }
      // Reflexive extra payment: "you may pay {2}. When you do, destroy ..."
      const pay = body.match(/you may pay ((?:\{[^}]+\})+)\. when you do/i);
      if (pay) { const extra = manaValueOf(pay[1]); cost += extra; costLabel += ` + ${extra} (pay ${pay[1]})`; }
      // Intervening "if": "When X enters, if you control six or more lands, destroy ..."
      const cond = body.match(/^(?:when|whenever)[^,]*, if ([^,]+),/i);
      const entry = { text: line, body, cost, costLabel, source, chapter: chapter ? chapter[1].split(",")[0] : null, isPermanent, faceName: face.name, faceType: face.type_line, xCost: hasX(face.mana_cost), condition: cond ? cond[1] : null };
      out.push(entry);
      parent = entry;
    }
    return out;
  }

  const TARGET = String.raw`(?:up to one )?(?:another )?target ([^.;]*?)(?=$|\.|;| and | then|,(?! (?:or |and )?(?:an? )?(?:artifact|creature|enchantment|planeswalker|battle|nonland|permanent))| this turn| until)`;

  function parseRemovalFromCard(card) {
    const found = [];
    for (const face of card.faces) {
      const isAura = /\bAura\b/.test(face.type_line);
      const faceText = stripReminder(face.oracle_text);
      // Auras that neutralize a creature
      if (isAura && /enchant creature/i.test(faceText)) {
        const cost = manaValueOf(face.mana_cost) || card.cmc;
        const t = lc(faceText);
        const oppOnly = /enchant creature an opponent controls/.test(t);
        if (/enchanted creature can't attack or block|enchanted creature can't block, and its activated abilities|enchanted creature can't attack or block, and its/.test(t)
          || (/enchanted creature can't attack/.test(t) && /can't block/.test(t))) {
          found.push(mk(card, face, { kind: "pacify", cost, costLabel: `${cost} (mana value)`, source: "aura", filter: {}, text: faceText, targeted: true }));
          continue;
        }
        const mm = t.match(/enchanted creature gets -(\d+)\/-(\d+)/);
        if (mm && Number(mm[2]) === 0) continue; // -N/-0 lowers power only: not removal
        if (mm) {
          found.push(mk(card, face, { kind: "minus", amount: Number(mm[2]), pAmount: Number(mm[1]), cost, costLabel: `${cost} (mana value)`, source: "aura", filter: {}, text: faceText, targeted: true }));
          continue;
        }
        if (/exile enchanted creature|destroy enchanted creature/.test(t) && !oppOnly) { /* rare; fall through */ }
      }
      for (const cl of clausesOf(face, card)) {
        if (cl.source === "static") continue;
        const b = cl.body;
        const add = (o) => {
          if (cl.condition && !o.conditional) { o.conditional = true; o.note = `only if ${cl.condition}`; }
          if (o.x && !cl.xCost && !o.conditional) { o.conditional = true; o.note = "X is set by a condition, not paid with mana"; }
          if (cl.chapter && cl.chapter !== "I") o.note = [o.note, `chapter ${cl.chapter}: happens turns after casting`].filter(Boolean).join("; ");
          found.push(mk(card, face, Object.assign({ cost: cl.cost, costLabel: cl.costLabel, source: cl.source, text: cl.text }, o)));
        };
        const parseSentence = (t) => {
          let m;

          // Fight / bite (need your own creature)
          if (/\bfights?\b/.test(t) && /target creature/.test(t)) {
            const tg = t.match(/fights? (?:up to one )?(?:another )?target ([^.]*)/);
            add({ kind: "fight", filter: tg ? parseTargetPhrase(tg[1]) : {}, conditional: true, targeted: true });
            return;
          }
          if (/deals damage equal to its power to (?:up to one )?(?:another )?target/.test(t) && /creature you control/.test(t)) {
            const tg = t.match(/power to (?:up to one )?(?:another )?target ([^.]*)/);
            add({ kind: "bite", filter: tg ? parseTargetPhrase(tg[1]) : {}, conditional: true, targeted: true });
            return;
          }
          // Edicts
          if ((m = t.match(/(?:target opponent|each opponent|target player|each player) sacrifices? (?:a|an|one) (?:(?:attacking|nontoken|nonland) )?(creature|permanent|nonland permanent)/))) {
            add({ kind: "edict", filter: {}, conditional: true, targeted: false, note: "opponent chooses which creature" });
            return;
          }
          // Sweepers
          if ((m = t.match(/destroy all (?:other )?(.*?)creatures/)) && !/you control/.test(m[0])) {
            const f = parseTargetPhrase((m[1] || "") + "creature") || {};
            add({ kind: "destroy", filter: f, sweeper: true, targeted: false });
            return;
          }
          if ((m = t.match(/exile all (?:other )?(.*?)creatures/)) && !/you control/.test(m[0])) {
            add({ kind: "exile", filter: parseTargetPhrase((m[1] || "") + "creature") || {}, sweeper: true, targeted: false });
            return;
          }
          if ((m = t.match(/deals (\d+|x) damage to each (.*?)creature(?! you control)/)) && !/each creature you control/.test(t)) {
            const amt = m[1] === "x" ? null : Number(m[1]);
            const filt = parseTargetPhrase((m[2] || "") + "creature") || {};
            add({ kind: "damage", amount: amt, x: m[1] === "x", filter: filt, sweeper: true, targeted: false });
            return;
          }
          if ((m = t.match(/(?:all|each) (?:other )?(.*?)creatures? (?:your opponents control |an opponent controls )?gets? -(\d+|x)\/-(\d+|x)/))) {
            if (m[3] === "0") return; // -N/-0 doesn't kill
            add({ kind: "minus", amount: m[3] === "x" ? null : Number(m[3]), pAmount: m[2] === "x" ? null : Number(m[2]), x: m[3] === "x", filter: parseTargetPhrase((m[1] || "") + "creature") || {}, sweeper: true, targeted: false });
            return;
          }
          // Targeted destroy / exile
          if ((m = t.match(new RegExp(String.raw`\b(destroy|exile) ` + TARGET)))) {
            // Skip effects on cards in graveyards/hands/libraries/your own stuff
            if (/target card|from (?:a|your|their) graveyard|in a graveyard/.test(t)) return;
            const filt = parseTargetPhrase(m[2]);
            if (!filt) return;
            add({ kind: m[1], filter: filt, targeted: true, temporary: /until .* leaves the battlefield|return (?:it|that card|the exiled card) to the battlefield/.test(t) });
            return;
          }
          // Targeted damage
          if ((m = t.match(/deals (\d+|x) damage to (any (?:other )?target)/)) ||
              (m = t.match(new RegExp(String.raw`deals (\d+|x) damage to ` + TARGET)))) {
            const filt = parseTargetPhrase(m[2]);
            if (!filt) return;
            add({ kind: "damage", amount: m[1] === "x" ? null : Number(m[1]), x: m[1] === "x", filter: filt, targeted: true });
            return;
          }
          // Targeted -N/-N
          if ((m = t.match(new RegExp(String.raw`target ([^.]*?) gets? -(\d+|x)\/-(\d+|x)`)))) {
            const filt = parseTargetPhrase(m[1]);
            if (!filt) return;
            const tough = m[3];
            if (tough === "0") return;
            add({ kind: "minus", amount: tough === "x" ? null : Number(tough), pAmount: m[2] === "x" ? null : Number(m[2]), x: tough === "x", filter: filt, targeted: true });
            return;
          }
          // Bounce
          if ((m = t.match(/return (?:up to (?:one|two) )?(?:other |another )?target ([^.]*?) to (?:its|their) (?:owner's|owners') hands?/))) {
            const filt = parseTargetPhrase(m[1]);
            if (!filt) return;
            add({ kind: "bounce", filter: filt, targeted: true });
            return;
          }
        };
        // One effect per sentence: "Deals 6 damage to target creature. Destroy target land you control."
        for (const sentence of lc(b).split(/(?<=\.)\s+/)) parseSentence(sentence);
      }
    }
    return found;
  }

  function mk(card, face, o) {
    const fromOtherFace = face.name !== card.front;
    return Object.assign({
      card: card.name,
      face: face.name,
      faceType: face.type_line,
      rarity: card.rarity,
      colors: face.colors && face.colors.length ? face.colors : card.colors,
      img: card.img,
      sweeper: false,
      conditional: false,
      fromOtherFace,
    }, o);
  }

  function describeRemoval(r) {
    const base = {
      destroy: "Destroy", exile: r.temporary ? "Exile (temporary: until it leaves)" : "Exile",
      damage: r.x ? "X damage" : `${r.amount} damage`, minus: r.x ? `-${r.pAmount == null ? "X" : r.pAmount}/-X` : `-${r.pAmount == null ? r.amount : r.pAmount}/-${r.amount}`,
      fight: "Fight (uses your creature)", bite: "Bite (uses your creature)",
      edict: "Edict (opponent sacrifices)", pacify: "Can't attack or block (aura)", bounce: "Return to hand",
    }[r.kind];
    const parts = [base];
    if (r.sweeper) parts.push("all creatures");
    const fd = describeFilter(r.filter);
    if (fd) parts.push(fd);
    if (r.source && r.source !== "spell") parts.push(r.source);
    if (r.note) parts.push(r.note);
    return parts.join(" · ");
  }

  // Does removal effect `r` remove creature `cr`? Returns { kills, cost, why } or { kills:false, why }.
  // Fight/bite/edict are "conditional": reported but never counted as a kill.
  function removalVs(r, cr) {
    if (r.conditional) return { kills: false, why: "conditional" };
    if (r.kind === "bounce") return { kills: false, why: "bounce" };
    if (!matchesFilter(r.filter, cr)) return { kills: false, why: "restriction" };
    let cost = r.cost;
    if (r.targeted) {
      if (cr.kw.hexproof) return { kills: false, why: "hexproof" };
      if (cr.kw.shroud) return { kills: false, why: "shroud" };
      if (cr.protFrom.length && r.colors.some((c) => cr.protFrom.includes(c))) return { kills: false, why: "protection" };
      if (cr.ward) {
        if (!cr.ward.nonMana) cost += cr.ward.mana;
      }
    }
    const t = cr.toughness;
    switch (r.kind) {
      case "destroy":
        if (cr.kw.indestructible) return { kills: false, why: "indestructible" };
        return { kills: true, cost };
      case "exile":
      case "pacify":
        return { kills: true, cost };
      case "damage":
        if (cr.kw.indestructible) return { kills: false, why: "indestructible" };
        if (t == null) return { kills: false, why: "unknown toughness" };
        if (r.x) return { kills: true, cost: cost + t, xNeeded: t };
        return r.amount >= t ? { kills: true, cost } : { kills: false, why: "not enough damage" };
      case "minus":
        if (t == null) return { kills: false, why: "unknown toughness" };
        if (r.x) return { kills: true, cost: cost + t, xNeeded: t };
        return r.amount > 0 && r.amount >= t ? { kills: true, cost } : { kills: false, why: "not enough" };
    }
    return { kills: false, why: "?" };
  }

  // Candidates the parser did NOT turn into removal, for review on the page.
  function looksLikeRemoval(card) {
    const t = lc(card.faces.map((f) => stripReminder(f.oracle_text)).join("\n"));
    return /destroy target|exile target|damage to (?:any|target|each) (?:target|creature|other)|damage to any target|gets -\d+\/-[1-9]|fights|sacrifices a creature|can't attack or block|to its owner's hand/.test(t);
  }

  // ---------------------------------------------------------------- set-level
  function prepareSet(cards) {
    const creatures = [];
    const removal = [];
    const unparsed = [];
    for (const c of cards) {
      if (/\bBasic\b/.test(c.faces[0].type_line)) continue;
      const cr = readCreature(c);
      if (cr) creatures.push(cr);
      const rem = parseRemovalFromCard(c);
      removal.push(...rem);
      if (!rem.length && looksLikeRemoval(c)) unparsed.push({ card: c.name, text: c.faces.map((f) => f.oracle_text).join("\n—\n"), cmc: c.cmc });
    }
    return { creatures, removal, unparsed };
  }

  // Booster frequency weights (approximate, for "how often you'll face it"). Inferred, not official.
  const RARITY_WEIGHT = { common: 10, uncommon: 3, rare: 0.7, mythic: 0.15, special: 0.1, bonus: 0.1 };

  // Attacking: each other creature is a potential blocker. "noBlock" = it can't legally block this creature (gets past).
  // Blocking: each other creature (except defenders) is a potential attacker. "noBlock" = this creature can't legally block it.
  // Menace is ignored here (assumes the defender has a second blocker); it still shows in the Evasion section.
  // score = (noBlock + kills - dies) / n for attacking, (kills - dies - noBlock) / n for blocking; both run -1..+1.
  // The creature as it is on its controller's turn ("your") or the opponent's turn ("opp").
  const roleCache = new WeakMap();
  function inRole(cr, side) {
    if (!cr.turn) return cr;
    let c = roleCache.get(cr); if (!c) roleCache.set(cr, (c = {}));
    if (!c[side]) {
      const g = cr.turn[side];
      c[side] = Object.assign({}, cr, { kw: Object.assign({}, cr.kw, g.kw),
        power: cr.power == null ? null : cr.power + g.p, toughness: cr.toughness == null ? null : cr.toughness + g.t });
    }
    return c[side];
  }
  const outcomeOf = (f) => (!f ? null : { outcome: f.aDies && f.bDies ? "trade" : f.bDies ? "win" : f.aDies ? "lose" : "stall", kills: f.bDies, dies: f.aDies });

  function roleScores(cr, vs, role) {
    if (cr.power == null || cr.toughness == null) return null;
    if (role === "attack" && cr.kw.defender) return { n: 0, unable: "defender" };
    const list = role === "attack" ? vs : vs.filter((v) => !v.other.kw.defender);
    const c = { n: list.length, noBlock: 0, win: 0, trade: 0, stall: 0, lose: 0, kills: 0, dies: 0 };
    for (const v of list) {
      const legal = role === "attack" ? v.blockedByScore : v.canBlockItScore;
      if (!legal) { c.noBlock++; continue; }
      const o = role === "attack" ? v.atk : v.blk;
      c[o.outcome]++; if (o.kills) c.kills++; if (o.dies) c.dies++;
    }
    if (!c.n) return c;
    c.score = role === "attack" ? (c.noBlock + c.kills - c.dies) / c.n : (c.kills - c.dies - c.noBlock) / c.n;
    // attack: share of blockers that can't stop it profitably (can't block, or block and don't kill it)
    // block: share of attackers it can block and survive
    c.safePct = role === "attack" ? (c.noBlock + c.win + c.stall) / c.n : (c.win + c.stall) / c.n;
    return c;
  }

  function analyzeSet(prep, opts = {}) {
    const includeSweepers = opts.includeSweepers !== false;
    const includePacify = opts.includePacify !== false;
    const includeSituational = opts.includeSituational !== false;
    // Removal printed on a creature card (an enters trigger like "deals 2 damage", or an activated ability).
    // An adventure or other face that is itself an instant or sorcery still counts.
    const includeCreatureRemoval = opts.includeCreatureRemoval !== false;
    const { creatures } = prep;
    const removal = prep.removal.filter((r) =>
      (includeSweepers || !r.sweeper) && (includePacify || r.kind !== "pacify") &&
      (includeSituational || !(r.filter && r.filter.situational)) &&
      (includeCreatureRemoval || !/\bCreature\b/.test(r.faceType || "")));
    const counted = removal.filter((r) => !r.conditional && r.kind !== "bounce");

    const results = creatures.map((cr) => {
      const vs = [];
      for (const other of creatures) {
        if (other === cr) continue;
        const f = fight(cr, other);
        if (!f) continue;
        const outcome = f.aDies && f.bDies ? "trade" : f.bDies ? "win" : f.aDies ? "lose" : "stall";
        // Attacking happens on its controller's turn, blocking on the opponent's: turn-based keywords apply there.
        const meA = inRole(cr, "your"), themA = inRole(other, "opp"), meB = inRole(cr, "opp"), themB = inRole(other, "your");
        const atk = cr.turn || other.turn ? outcomeOf(fight(meA, themA)) : { outcome, kills: f.bDies, dies: f.aDies };
        const blk = cr.turn || other.turn ? outcomeOf(fight(meB, themB)) : { outcome, kills: f.bDies, dies: f.aDies };
        vs.push({ other, outcome, kills: f.bDies, dies: f.aDies, atk, blk, blockedBy: canBlock(themA, meA), canBlockIt: canBlock(meB, themB),
          blockedByScore: canBlock(themA, meA, { ignoreMenace: true }), canBlockItScore: canBlock(meB, themB, { ignoreMenace: true }) });
      }
      const summarize = (list) => {
        const n = list.length;
        const c = { n, win: 0, trade: 0, lose: 0, stall: 0, kills: 0, dies: 0 };
        for (const v of list) { c[v.outcome]++; if (v.kills) c.kills++; if (v.dies) c.dies++; }
        c.killPct = n ? c.kills / n : null;
        c.diePct = n ? c.dies / n : null;
        c.score = n ? (c.kills - c.dies) / n : null; // -1..1: share it kills minus share it dies to
        return c;
      };
      const combatOk = cr.power != null && cr.toughness != null;
      const all = summarize(vs);
      const same = summarize(vs.filter((v) => v.other.cmc === cr.cmc));
      const diesToCheaper = vs.filter((v) => v.dies && v.other.cmc < cr.cmc).sort((a, b) => a.other.cmc - b.other.cmc);
      const killsPricier = vs.filter((v) => v.kills && v.other.cmc > cr.cmc).sort((a, b) => b.other.cmc - a.other.cmc);
      const cheaperPool = vs.filter((v) => v.other.cmc < cr.cmc).length;
      const pricierPool = vs.filter((v) => v.other.cmc > cr.cmc).length;
      const blockers = vs.filter((v) => v.blockedBy);
      const goodBlocks = blockers.filter((v) => v.atk.kills && !v.atk.dies).length; // when it attacks, blockers it eats
      const badBlocks = blockers.filter((v) => v.atk.dies).length; // blockers that kill it

      const remHits = [];
      for (const r of counted) {
        const res = removalVs(r, cr);
        if (res.kills) remHits.push({ r, cost: res.cost, xNeeded: res.xNeeded, wardNote: r.targeted && cr.ward && cr.ward.nonMana ? cr.ward.text : null });
      }
      remHits.sort((a, b) => a.cost - b.cost || (RARITY_WEIGHT[b.r.rarity] || 0) - (RARITY_WEIGHT[a.r.rarity] || 0));
      const cheapest = remHits[0] || null;
      const w = (list) => list.reduce((s, x) => s + (RARITY_WEIGHT[x.r ? x.r.rarity : x.rarity] || 0.1), 0);
      const exposure = counted.length ? remHits.length / counted.length : null;
      const exposureW = counted.length ? w(remHits) / w(counted) : null;
      const commonHits = remHits.filter((h) => h.r.rarity === "common");
      const cheapestCommon = commonHits[0] || null;
      // Tempo: mana spent on the answer (X and ward included) vs. this creature's mana value
      const tempo = { cheaper: 0, same: 0, pricier: 0 };
      for (const h of remHits) tempo[h.cost < cr.cmc ? "cheaper" : h.cost === cr.cmc ? "same" : "pricier"]++;
      return {
        cr, combatOk, vs, all, same, attack: roleScores(cr, vs, "attack"), block: roleScores(cr, vs, "block"),
        attackSame: roleScores(cr, vs.filter((v) => v.other.cmc === cr.cmc), "attack"), blockSame: roleScores(cr, vs.filter((v) => v.other.cmc === cr.cmc), "block"), diesToCheaper, killsPricier, cheaperPool, pricierPool,
        evasion: { blockers: blockers.length, pool: vs.length, goodBlocks, badBlocks },
        removal: { hits: remHits, cheapest, cheapestCommon, exposure, exposureW, pool: counted.length, tempo },
      };
    });

    // Percentiles (within all creatures and within same mana value)
    const metrics = {
      score: (r) => (r.combatOk ? r.all.score : null),
      attack: (r) => (r.attack ? r.attack.score : null),
      block: (r) => (r.block ? r.block.score : null),
      // Fights against same-mana-value creatures only (ranked only within that mana value).
      scoreSame: (r) => (r.combatOk && r.same && r.same.n ? r.same.score : null),
      attackSame: (r) => (r.attackSame && r.attackSame.n && !r.attackSame.unable ? r.attackSame.score : null),
      blockSame: (r) => (r.blockSame && r.blockSame.n ? r.blockSame.score : null),
      killPct: (r) => (r.combatOk ? r.all.killPct : null),
      diePct: (r) => (r.combatOk ? r.all.diePct : null),
      exposure: (r) => r.removal.exposureW,
      power: (r) => r.cr.power,
      toughness: (r) => r.cr.toughness,
      stats: (r) => (r.combatOk ? r.cr.power + r.cr.toughness : null),
    };
    for (const r of results) {
      r.pct = {};
      for (const [k, get] of Object.entries(metrics)) {
        const v = get(r);
        r.pct[k] = { all: percentile(results.map(get), v), same: percentile(results.filter((o) => o.cr.cmc === r.cr.cmc).map(get), v) };
      }
    }
    return { results, removal, counted, opts: { includeSweepers, includePacify, includeSituational, includeCreatureRemoval } };
  }

  // What-if edits: the user sets power/toughness and the combat/removal keywords themselves.
  // edit = { p, t, kw: [names from EDIT_KW], ward: mana (0 = none), prot: ["W", ...] }.
  // Keywords that only apply on one player's turn (cr.turn) are kept as they are.
  const EDIT_KW = ["flying", "reach", "firstStrike", "doubleStrike", "deathtouch", "indestructible", "hexproof", "unblockable", "defender", "cantBlock"];
  function applyEdit(cr, e) {
    const kw = Object.assign({}, cr.kw);
    for (const k of EDIT_KW) kw[k] = e.kw.includes(k);
    if (kw.hexproof) kw.shroud = false;
    const keepOddWard = !e.ward && cr.ward && cr.ward.nonMana; // "Ward—Pay 3 life" has no mana number to edit
    return Object.assign({}, cr, {
      power: e.p, toughness: e.t, kw,
      ward: e.ward > 0 ? { mana: e.ward, text: `Ward {${e.ward}}` } : keepOddWard ? cr.ward : null,
      protFrom: e.prot.slice(), edited: e, base: cr,
    });
  }
  function editOf(cr) {
    return { p: cr.power, t: cr.toughness, kw: EDIT_KW.filter((k) => cr.kw[k]),
      ward: cr.ward && !cr.ward.nonMana ? cr.ward.mana : 0, prot: cr.protFrom.slice() };
  }
  function sameEdit(a, b) {
    return a.p === b.p && a.t === b.t && a.ward === b.ward && a.kw.slice().sort().join() === b.kw.slice().sort().join() && a.prot.slice().sort().join() === b.prot.slice().sort().join();
  }

  // Share of values strictly below v, plus half of ties, among non-null values (0..1). null if v is null.
  function percentile(values, v) {
    if (v == null) return null;
    const xs = values.filter((x) => x != null);
    if (xs.length < 2) return null;
    let below = 0, eq = 0;
    for (const x of xs) { if (x < v) below++; else if (x === v) eq++; }
    return (below + (eq - 1) / 2) / (xs.length - 1);
  }

  // ---------- Card value: "cardboard" and card advantage, read from card text ----------
  // cardboard: pieces of cardboard the card leaves you with: the card itself if it's a permanent,
  //   plus tokens it makes and cards it draws or returns.
  // cardAdv: net cards for you minus net cards for the opponent, from casting it once:
  //   permanent 0 (one card in, one permanent out), instant/sorcery -1, +1 per card drawn,
  //   creature token or Clue, card returned from the graveyard, opponent creature killed,
  //   spell countered or card discarded by the opponent; -1 per card you sacrifice or discard to cast it.
  // Effects that can happen more than once (whenever..., at the beginning of..., {T}: ...) count once
  // and are listed as repeatable. Resource tokens (Treasure, Food, ...) count as cardboard, not as cards.
  const VNUM = (w) => (w === "x" ? 2 : num(w));
  const RESOURCE_TOKENS = /\b(treasure|food|blood|map|powerstone|gold|junk|lander|incubator|shard|fish|role|rock)\b/;
  function sentenceKind(sent, isSpell) {
    // Drop an ability word ("landfall — whenever …", "magecraft — whenever …"); saga chapters ("i —") are kept.
    const t = sent.trim().replace(/^(?![ivx]+(?:, [ivx]+)* —)[a-z0-9' -]{3,40} — (?=when|whenever|at |each time|\{)/, "");
    if (/^(whenever|at the beginning of|at end of|each time)/.test(t)) return "repeat";
    // Activated abilities: any cost with a mana or tap symbol before the colon ("{3}{W}:", "{T}, Sacrifice …:", "Waterbend {5}:").
    if (/^[^:.]{0,80}?\{[^}]*\}[^:.]*:/.test(t)) return "repeat";
    if (/^when\b[^,]*\b(dies|is put into a graveyard|leaves the battlefield)/.test(t)) return "death";
    if (/^when\b/.test(t)) return "once";
    if (/^[ivx]+(?:, [ivx]+)* —/.test(t)) return "once"; // saga chapter
    if (/^(this|~|equipped|enchanted)\b[^.]*\b(gets?|has|have|can't|can)\b/.test(t)) return "static";
    return isSpell ? "once" : "static";
  }
  // Effects in one ability (one line of text) share its trigger: "When this enters, look at the top four
  // cards. Put one into your hand." is one enters effect.
  // Each part can carry `assume`: a plain-language note on any guess behind its count.
  function scanAbility(t, out, self) {
    const push = (kind, n, note, assume) => out.push({ kind, n, note: note || "", assume: assume || "", sent: t });
    // "When this enters, if you control an artifact, draw a card": the effect depends on a condition.
    const condBefore = (idx) => { const start = Math.max(t.lastIndexOf(". ", idx), 0); return /\bif\b|\bunless\b/.test(t.slice(start, idx)); };
    const COND = "only if its condition is met (counted as met)";
    const X2 = "X counted as 2";
    const CLUE = "a Clue counted as a card (you pay {2} later to draw it)";
    const isSelf = (phrase) => /\b(this card|this creature|this permanent|it)\b/.test(phrase) || (self && self.some((nm) => nm && phrase.includes(nm)));
    // tokens
    for (const m of t.matchAll(/create (a|an|one|two|three|four|five|six|x|\d+)\b([^.]*?)tokens?\b/g)) {
      const n = VNUM(m[1]) || 1, what = m[2];
      const kind = /\bcreature\b|\bcopy\b/.test(what) ? "token" : /\bclue\b/.test(what) ? "clue" : RESOURCE_TOKENS.test(what) ? "resource" : "otherToken";
      const variable = /for each|equal to/.test(t);
      push(kind, n, variable ? "variable" : "", variable ? `amount varies (counted as ${n})` : m[1] === "x" ? X2 : condBefore(m.index) ? COND : kind === "clue" ? CLUE : "");
    }
    if (/\binvestigate\b/.test(t)) push("clue", /investigate twice/.test(t) ? 2 : /three times/.test(t) ? 3 : 1, "", condBefore(t.search(/\binvestigate\b/)) ? COND : CLUE);
    if (/\bamass\b/.test(t)) push("token", 1, "amass", "makes a new Army token only if you don't already have one");
    // card draw (yours), and draws handed to the opponent
    const opp = /(?:its controller|that player|its owner|that creature's controller|each opponent|target opponent) draws? (a|an|one|two) cards?/.exec(t);
    if (opp && !/\bif\b|\bunless\b/.test(t)) push("oppDraw", -(VNUM(opp[1]) || 1));
    for (const m of t.matchAll(/(?:^|[^a-z])((?:you |target player |each player )?)draws? (a|an|one|two|three|four|five|x|\d+) (?:additional )?cards?/g)) {
      if (/each player/.test(m[1])) continue;
      if (/^ instead\b/.test(t.slice(m.index + m[0].length, m.index + m[0].length + 9))) continue; // "draw two cards instead" replaces the base draw
      if (/^ (?:for each|equal to)/.test(t.slice(m.index + m[0].length, m.index + m[0].length + 12))) continue; // handled as variable below
      if (/(?:controller|that player|its owner|opponent|they|each player) $/.test(t.slice(Math.max(0, m.index - 30), m.index + (m[0].match(/^[^a-z]?/)[0].length)))) continue;
      let n = VNUM(m[2]) || 1;
      const after = t.slice(m.index, m.index + 80), disc = after.match(/then discard (a|one|two|three|\d+) cards?/);
      if (disc) n -= VNUM(disc[1]) || 1;
      if (/discard (a|one) cards?, then draw/.test(t.slice(Math.max(0, m.index - 40), m.index + 10))) n -= 1;
      if (n) push("draw", n, disc ? "draw then discard" : "", m[2] === "x" ? X2 : condBefore(m.index) ? COND : "");
    }
    if (/\bdraw cards? equal to\b|draw a card for each\b/.test(t)) push("draw", 2, "variable", "number of cards varies (counted as 2)");
    // card selection that ends with cards in hand
    // "Look at the top N cards … put one (of a given type) into your hand / onto the battlefield"
    const digM = t.match(/(?:look at|reveal) the top (?:(\w+(?: plus one)?) )?cards? of your library/);
    const digRest = digM ? t.slice(digM.index) : "";
    const digTo = digM && (digRest.match(/(?:into|to) your hand/) || digRest.match(/from among them onto the battlefield|put (?:it|that card) onto the battlefield/));
    let dug = false;
    const piles = digM && /piles?\b/.test(digRest) && /(?:put|into) (?:that|one) pile into your hand|put (?:that|one) pile into your hand|pile into your hand/.test(digRest);
    if (piles) {
      const topN = digM[1] == null ? 1 : /^x/.test(digM[1]) ? 0 : num(digM[1]) || 0;
      const n = topN >= 2 ? Math.floor(topN / 2) : 2;
      push("draw", n, "piles", topN >= 2 ? `opponent splits the cards into piles (counted as ${n}, half of ${topN})` : "opponent splits X+1 cards into piles (counted as 2)");
    }
    if (!piles && digTo && !/into (?:an opponent's|its owner's) hand|opponent (?:chooses|separates)/.test(digRest)) {
      const upto = digRest.slice(0, digTo.index + digTo[0].length);
      const topN = digM[1] == null ? 1 : /^x/.test(digM[1]) ? "x" : num(digM[1]) || 1;
      const howMany = upto.match(/put (two|three|up to two|up to three)\b/);
      let n = howMany ? (/three/.test(howMany[1]) ? 3 : 2) : 1;
      if (typeof topN === "number") n = Math.min(n, topN);
      const always = topN === 1 && /otherwise, put (?:it|that card) into your hand|if you don't put (?:it|the card|that card) onto the battlefield, put (?:it|that card) into your hand/.test(digRest);
      const typed = !always && /(?:reveal|put|choose) (?:a|an|up to one|up to two|any number of) [a-z, -]*?\b(?:creature|land|artifact|enchantment|instant|sorcery|permanent|legendary|noncreature|nonland|planeswalker|equipment|aura|[a-z]+ or [a-z]+) cards?\b|\bif (?:it's|it is|that card is|you reveal)/.test(upto);
      const assume = topN === "x" ? "X counted as 2; assumes a card is found" :
        /any number of/.test(upto) ? "any number of matching cards (counted as 1)" :
        typed ? (topN === 1 ? "only if the top card is the right type (counted as found)" : "assumes one of the cards is the right type") :
        condBefore(digM.index) ? COND : "";
      push("draw", n, /battlefield/.test(digTo[0]) ? "top of library onto the battlefield" : "card selection into hand", assume);
      dug = true;
    }
    if (!dug && /exile the top (?:card|\w+ cards) of your library[^]*?you may (?:play|cast)/.test(t)) push("draw", /top two cards/.test(t) ? 2 : 1, "exile and play", "assumes you can play the card in time");
    if (/search your library for [^.]*?card[^.]*?(?:put (?:it|that card|them) into your hand|put (?:it|that card|them) onto the battlefield)/.test(t))
      push(/basic land|land card/.test(t) ? "land" : "draw", /two basic|up to two/.test(t) ? 2 : 1, "search your library",
        /card named|with the same name|cards? with that name/.test(t) ? "assumes another copy is in your library" : /\bx\b/.test(t) ? X2 : condBefore(t.search(/search your library/)) ? COND : "");
    // returning cards from the graveyard
    const rec = t.match(/(?:return|put) ([^.]*?)\bfrom your graveyard(?: or [^.]*?)? (?:to|into|onto) (your hand|the battlefield)/);
    if (rec && /\bcards?\b|\bpermanent\b/.test(rec[1]) && !isSelf(rec[1].replace(/another|other/g, ""))) {
      const what = rec[1];
      const many = /\ball\b|\bany number of\b/.test(what) || (/\beach\b/.test(what) && !/\b(?:one|two|three|x)\b/.test(what));
      const n = /\b(?:up to )?two\b/.test(what) ? 2 : /\b(?:up to )?three\b/.test(what) ? 3 : /\bx\b/.test(what) || many ? 2 : 1;
      const assume = /\bx\b/.test(what) ? X2 : many ? "returns every matching card (counted as 2)" : /at random/.test(what) ? "card returned at random" :
        condBefore(rec.index) ? COND : "assumes a matching card is in your graveyard";
      push("recursion", n, rec[2] === "the battlefield" ? "graveyard to battlefield" : "graveyard to hand", assume);
    } else if (rec && isSelf(rec[1])) {
      // A card returning itself: only counts when it isn't temporary (unearth-style).
      if (!/exile it at the beginning|sacrifice it at/.test(t)) push("selfReturn", 1, "returns itself", "needs it to be in the graveyard first");
    }
    // opponent loses cards
    const od = t.match(/(?:target (?:player|opponent)|each opponent|that player|controller) discards (a|one|two|three|x|\d+) cards?/);
    if (od) push("oppDiscard", VNUM(od[1]) || 1, "", od[1] === "x" ? X2 : condBefore(od.index) ? COND : "");
    else if (/reveals (?:their|his or her) hand[^]*discards (?:that|the chosen) card/.test(t)) push("oppDiscard", 1);
    if (/\bcounter target (?:[a-z ]*)spell\b/.test(t)) push("counter", 1);
    if (/gain control of target (?:creature|artifact|permanent|nonland permanent)/.test(t) && !/until end of turn/.test(t)) push("steal", 2, "takes it for good");
    // removal the removal parser doesn't read ("up to one target", artifacts/enchantments)
    if (/(?:destroy|exile) (?:up to one )?(?:other )?target (?:creature|nonland permanent|artifact or creature|creature or planeswalker)\b/.test(t) && !/you control\b(?! (?:with|for))/.test(t.replace(/an opponent controls|you don't control/g, "")))
      push("killText", 1);
    if (/destroy target (?:artifact|enchantment|artifact or enchantment)\b/.test(t)) push("killNoncreature", 1, "artifact/enchantment removal");
    // costs
    if (/as an additional cost to cast this spell, (?:sacrifice|exile) (a|an|another) (?:creature|artifact|permanent|nonland permanent)/.test(t) && !/or pay|you may/.test(t)) push("cost", -1, "sacrifice to cast");
    if (/as an additional cost to cast this spell, discard (a|one) cards?/.test(t) && !/you may/.test(t)) push("cost", -1, "discard to cast");
  }
  function faceValue(face, card) {
    const parts = [];
    const type = face.type_line || "";
    const isSpell = /\b(Instant|Sorcery)\b/.test(type);
    const isPerm = !isSpell && !/^Land\b/.test(type);
    const lines = lc(stripReminder(face.oracle_text)).split("\n").map((x) => x.trim()).filter(Boolean);
    const full = lc(face.name || ""), selfNames = [full, full.split(",")[0]].filter((x) => x.length > 3);
    const loyalty = /\bPlaneswalker\b/.test(type);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      const when = sentenceKind(line, isSpell);
      const header = line.match(/choose (one|two|one or more|one or both|any number)\b/);
      if (header && i + 1 < lines.length && lines[i + 1].startsWith("•")) {
        const modes = [];
        while (i + 1 < lines.length && lines[i + 1].startsWith("•")) modes.push(lines[++i].replace(/^•\s*/, ""));
        const pre = []; scanAbility(line.replace(/choose .*$/, ""), pre, selfNames);
        const scored = modes.map((m) => { const o = []; scanAbility(m, o, selfNames);
          if (/deals? \d+ damage to (?:target|any target|up to one target)|destroy (?:up to one )?target (?:creature|nonland permanent)|exile (?:up to one )?target (?:creature|nonland permanent)|target creature gets -\d+\/-\d+|sacrifices? a (?:creature|nonland permanent)/.test(m) && !o.some((x) => x.kind === "killText"))
            o.push({ kind: "modeKill", n: 1, note: "", assume: "" });
          return { o, v: o.reduce((t, x) => t + (["resource", "otherToken"].includes(x.kind) ? 0 : x.n), 0) }; }).sort((a, b) => b.v - a.v);
        const take = header[1] === "two" ? 2 : /more|both|any/.test(header[1]) ? scored.length : 1;
        for (const x of pre.concat(scored.slice(0, take).flatMap((y) => y.o))) parts.push({ kind: x.kind === "killText" ? "modeKill" : x.kind, n: x.n, when, text: line + " …", note: x.note, assume: x.assume || "" });
        parts.push({ kind: "modalText", n: 0, when: "static", text: modes.join("\n") });
        continue;
      }
      const o = []; scanAbility(line, o, selfNames);
      const loyal = loyalty && /^[+−-]?\d+:|^[+−-]x:/.test(line);
      const levelUp = /^when this class becomes level/.test(line) ? "needs the Class leveled up first (assumed)" : "";
      if (levelUp) for (const x of o) x.assume = x.assume ? levelUp + "; " + x.assume : levelUp;
      for (const x of o) parts.push({ kind: x.kind, n: x.n, when: x.kind === "selfReturn" ? "repeat" : loyal ? "once" : when, text: line, note: x.note, assume: x.assume || (loyal ? "planeswalker ability (counted as used once)" : "") });
    }
    return { parts, isPerm, isSpell };
  }
  function cardValue(card) {
    const faces = card.faces || [];
    const isLand = faces.length && /^Land\b|\/\/ Land|^Basic Land/.test(faces[0].type_line);
    // Which faces you get: both for adventure and prepare cards, the better one for other two-faced cards.
    const omen = faces.some((f) => /\bOmen\b/.test(f.type_line) || /shuffle this card into its owner's library/i.test(f.oracle_text || ""));
    // Prepare cards give you the spell only if the creature "enters prepared"; otherwise it's conditional.
    const both = (card.layout === "adventure" || card.layout === "prepare" && /enters prepared/i.test(faces[0].oracle_text || "")) && !omen;
    const evalFaces = (fs) => {
      const parts = [], removal = [];
      let perm = false;
      for (const f of fs) {
        const v = faceValue(f, card);
        parts.push(...v.parts.map((p) => Object.assign(p, { face: f.name })));
        if (v.isPerm) perm = true;
      }
      // opponent creatures killed, from the removal parser (bounce is tempo, not a card)
      for (const r of parseRemovalFromCard(Object.assign({}, card, { faces: fs }))) {
        if (r.kind === "bounce") continue;
        const sent = lc(stripReminder(r.text || ""));
        parts.push({ kind: "kill", n: r.sweeper ? 2 : 1, when: r.source === "activated" ? "repeat" : r.source === "trigger" ? sentenceKind(lc(stripReminder(r.text || "")), false) : "once", text: lc(stripReminder(r.text || "")).split("\n")[0], face: r.face, note: [r.sweeper ? "sweeper" : "", r.temporary ? "temporary" : ""].filter(Boolean).join(", "),
          assume: r.sweeper ? "hits several of their creatures (counted as 2)" : fs.some((f) => f.name === r.face && /\bPlaneswalker\b/.test(f.type_line)) ? "planeswalker ability (counted as used once)" : "" });
      }
      // Removal inside a modal choice was already weighed against the other modes.
      const modalText = parts.filter((q) => q.kind === "modalText").map((q) => q.text).join("\n");
      for (let i = parts.length - 1; i >= 0; i--) {
        const q = parts[i];
        if (q.kind === "kill" && modalText && q.text && modalText.includes(q.text.replace(/\.$/, "").slice(0, 40))) parts.splice(i, 1);
        else if (q.kind === "modalText") parts.splice(i, 1);
      }
      for (const q of parts) if (q.kind === "modeKill") q.kind = "kill";
      // Text-level removal only counts where the removal parser found nothing on that face.
      for (const p of parts.filter((q) => q.kind === "killText")) {
        if (parts.some((q) => q.kind === "kill" && q.face === p.face)) p.kind = "dup";
        else p.kind = "kill";
      }
      for (let i = parts.length - 1; i >= 0; i--) if (parts[i].kind === "dup") parts.splice(i, 1);
      for (const f of fs) if (/\b(Instant|Sorcery)\b/.test(f.type_line) && /\bflashback\b|\bjump-start\b|\bharmonize\b/i.test(f.oracle_text || ""))
        for (const p of parts.filter((q) => q.face === f.name && q.when === "once")) parts.push(Object.assign({}, p, { note: ((p.note ? p.note + ", " : "") + "second cast (flashback)"), assume: "assumes you cast it a second time from the graveyard" + (p.assume ? "; " + p.assume : "") }));
      const permCount = fs.filter((f) => !/\b(Instant|Sorcery)\b/.test(f.type_line)).length;
      // Adventure and prepare spells are cast without using up the card, so only a lone instant/sorcery costs one.
      // Auras, and noncreature permanents that exile something only until they leave, are used up on
      // what they hit (they're answered with a 1-for-1 later), so they cost a card like a spell does.
      const consumed = fs.some((f) => /\bAura\b/.test(f.type_line)) ||
        (!fs.some((f) => /\bCreature\b/.test(f.type_line)) && parts.some((p) => p.kind === "kill" && /temporary/.test(p.note || "")));
      return score(parts, perm, perm && !consumed ? 0 : 1, both ? permCount : perm ? 1 : 0);
    };
    const score = (parts, perm, spellsCast, perms) => {
      const counted = parts.filter((p) => p.when !== "static");
      const once = counted.filter((p) => p.when !== "repeat");
      const repeat = counted.filter((p) => p.when === "repeat");
      const cardsFrom = (ps) => ps.reduce((t, p) => t + (["token", "clue", "draw", "recursion", "kill", "oppDiscard", "counter", "cost", "oppDraw", "land", "steal", "killNoncreature"].includes(p.kind) ? p.n : 0), 0);
      const boardFrom = (ps) => ps.reduce((t, p) => t + (["token", "clue", "resource", "otherToken", "draw", "recursion", "land"].includes(p.kind) ? p.n : p.kind === "steal" ? 1 : 0), 0);
      return {
        cardboard: perms + boardFrom(once),
        cardAdv: -spellsCast + cardsFrom(once),
        bodies: (perm ? 1 : 0) + once.filter((p) => p.kind === "token").reduce((t, p) => t + p.n, 0),
        repeatable: repeat.length,
        parts: counted,
        spent: spellsCast, // 1 when casting it uses up the card (instant, sorcery, aura), else 0
        perms,             // permanents the card itself leaves (1, or 2 for an adventure/prepare card's faces)
      };
    };
    if (isLand && !both) return { cardboard: 1, cardAdv: 0, bodies: 0, repeatable: 0, parts: [], land: true };
    if (both || faces.length < 2) return evalFaces(both ? faces : faces.slice(0, 1));
    if (omen) {
      const opts = faces.map((f) => evalFaces([f])).sort((a, b) => b.cardAdv - a.cardAdv || b.cardboard - a.cardboard);
      return opts[0];
    }
    if (["transform", "meld", "saga", "class", "prepare"].includes(card.layout)) return evalFaces(faces.slice(0, 1));
    const opts = faces.map((f) => evalFaces([f])).sort((a, b) => b.cardAdv - a.cardAdv || b.cardboard - a.cardboard);
    return opts[0];
  }

  return {
    ASSUMPTIONS, RARITY_WEIGHT, COLORS,
    compactCard, manaValueOf, readCreature, fight, canBlock,
    parseTargetPhrase, matchesFilter, describeFilter, parseRemovalFromCard, describeRemoval, removalVs,
    prepareSet, analyzeSet, percentile, EDIT_KW, applyEdit, editOf, sameEdit, cardValue,
  };
});
