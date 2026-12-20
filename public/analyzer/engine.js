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
    "Combat is one creature against one creature, with no pump spells, auras, equipment, or other cards on the battlefield.",
    "Head-on numbers (combat score, dies to cheaper, kills pricier) ignore who is attacking. The attacking and blocking scores add evasion: a creature that can't legally block or be blocked counts as getting past or failing to block. For a menace attacker (in pairs-of-blockers mode), the attacking score counts every pair of creatures in the set as a double block: (pairs that don't kill it - pairs that kill it) / all pairs. In single-blocker mode menace is ignored. When blocking a menace creature, it assumes this creature has a partner.",
    "Combat keywords modeled: first strike, double strike, deathtouch, indestructible. Evasion (flying, reach, skulk, \"can't be blocked\", \"can't be blocked by ...\", \"can't block\", defender) is read only from the creature's own text. It changes the attacking/blocking scores and the Evasion section, not the head-on numbers. Abilities that grant evasion to other creatures, or only for a turn, or only under a condition, are ignored.",
    "Power and toughness are printed values plus '+1/+1 counters it enters with'. Conditional bonuses (\"gets +1/+1 as long as...\") are ignored. Creatures with * in power or toughness are excluded from combat numbers.",
    "Removal is read from oracle text with pattern matching. Each removal effect's 'Parsed as' line shows what the parser understood. Unrecognized wording is not counted.",
    "Removal cost is the spell's mana value. For an activated ability (\"{1}{W}, Discard this card: ...\") it is the ability's mana cost. For X spells it is mana value + the X needed.",
    "Hexproof and shroud block targeted removal. Ward {N} adds N to the cost. Protection from a color blocks targeted removal of that color.",
  ];

  const COLORS = ["W", "U", "B", "R", "G"];
  const COLOR_WORDS = { white: "W", blue: "U", black: "B", red: "R", green: "G" };
  const NUM_WORDS = { a: 1, an: 1, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };

  // ---------------------------------------------------------------- Scryfall -> compact card
  // Keeps only what the analysis needs, per face, so two-faced cards (adventure, prepare,
  // transform, MDFC, split) keep each face's own cost and text.
  function compactCard(c) {
    const faces = (c.card_faces && c.card_faces.length ? c.card_faces : [c]).map((f) => ({
      name: f.name,
      mana_cost: f.mana_cost != null ? f.mana_cost : c.mana_cost || "",
      type_line: f.type_line || c.type_line || "",
      oracle_text: f.oracle_text || "",
      power: f.power != null ? f.power : null,
      toughness: f.toughness != null ? f.toughness : null,
      colors: f.colors || c.colors || [],
    }));
    const img = (c.image_uris && c.image_uris.normal) ||
      (c.card_faces && c.card_faces[0].image_uris && c.card_faces[0].image_uris.normal) || null;
    return {
      name: c.name,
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
    const kw = new Set(card.keywords.map(lc));
    // Keyword lines only (first line(s) with comma-separated keywords), plus Scryfall's keyword list.
    const has = (k) => kw.has(k) || new RegExp(`(^|\\n|, )${k}(,|\\n|$)`).test(t);

    let p = statNum(f.power), tough = statNum(f.toughness);
    let counters = 0;
    const m = t.match(/(?:enters|this creature enters|enters the battlefield) with (a|an|one|two|three|four|five|\d+) \+1\/\+1 counters?/);
    if (m) counters = num(m[1]) || 0;
    if (p != null) p += counters;
    if (tough != null) tough += counters;

    const ward = (() => {
      const w = text.match(/Ward (\{[^}\n]+\}(?:\{[^}\n]+\})*)/);
      if (w) return { mana: manaValueOf(w[1]), text: `Ward ${w[1]}` };
      const o = text.match(/Ward\s*[—-]\s*([^\n.]+)/);
      if (o) return { mana: 0, text: `Ward—${o[1]}`, nonMana: true };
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
    for (const pm of t.matchAll(/protection from (white|blue|black|red|green)/g)) protFrom.push(COLOR_WORDS[pm[1]]);

    return {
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
      oracle: card.faces.map((x) => x.oracle_text).join("\n—\n"),
    };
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

  // One attacker against several blockers (used for menace double blocks). Handles first strike, double strike,
  // deathtouch and indestructible. The attacker divides its damage among blockers freely (current rules: no damage
  // assignment order) and picks the split that is best for it: value = blockers killed - 1.5 if it dies.
  // Returns { attDies, killed } or null if any power/toughness is variable.
  function multiBlock(a, bs) {
    if (a.power == null || a.toughness == null || bs.some((b) => b.power == null || b.toughness == null)) return null;
    const fs = (c) => c.kw.firstStrike || c.kw.doubleStrike;
    const steps = fs(a) || bs.some(fs) ? [1, 2] : [0];
    const dealsIn = (c, step, alive) => alive && (step === 0 || (step === 1 ? fs(c) : !fs(c) || c.kw.doubleStrike));
    const lethal = (victim, dmg, dt) => !victim.kw.indestructible && dmg > 0 && (dmg >= victim.toughness || dt);
    const P = Math.max(0, a.power);
    let best = null;
    const run = (si, dmgA, deadA, dtA, dmgB, deadB) => {
      if (si === steps.length) {
        const killed = deadB.filter(Boolean).length;
        const out = { attDies: deadA, killed, value: killed - (deadA ? 1.5 : 0) };
        if (!best || out.value > best.value) best = out;
        return;
      }
      const step = steps[si];
      // Blockers' damage to the attacker this step
      let inA = 0, dtHit = dtA;
      bs.forEach((b, i) => { if (dealsIn(b, step, !deadB[i]) && b.power > 0) { inA += b.power; if (b.kw.deathtouch) dtHit = true; } });
      // Attacker's possible splits this step
      const alive = bs.map((_, i) => i).filter((i) => !deadB[i]);
      let splits = [bs.map(() => 0)];
      if (dealsIn(a, step, !deadA) && P > 0 && alive.length) {
        const need = (i) => (bs[i].kw.indestructible ? Infinity : a.kw.deathtouch ? 1 : Math.max(1, bs[i].toughness - dmgB[i]));
        splits = [];
        for (const i of alive) {
          const all = bs.map(() => 0); all[i] = P; splits.push(all);
          for (const j of alive) {
            if (j === i || need(i) > P) continue;
            const sp = bs.map(() => 0); sp[i] = need(i); sp[j] = P - need(i); splits.push(sp);
          }
        }
      }
      for (const sp of splits) {
        const nDmgB = dmgB.map((d, i) => d + sp[i]);
        const nDeadB = bs.map((b, i) => deadB[i] || lethal(b, nDmgB[i], a.kw.deathtouch && nDmgB[i] > 0));
        const nDmgA = dmgA + inA;
        run(si + 1, nDmgA, deadA || lethal(a, nDmgA, dtHit), dtHit, nDmgB, nDeadB);
      }
    };
    run(0, 0, false, false, bs.map(() => 0), bs.map(() => false));
    return { attDies: best.attDies, killed: best.killed };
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
        if (mm) {
          found.push(mk(card, face, { kind: "minus", amount: Number(mm[2]), cost, costLabel: `${cost} (mana value)`, source: "aura", filter: {}, text: faceText, targeted: true }));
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
            add({ kind: "minus", amount: m[3] === "x" ? null : Number(m[3]), x: m[3] === "x", filter: parseTargetPhrase((m[1] || "") + "creature") || {}, sweeper: true, targeted: false });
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
            add({ kind: "minus", amount: tough === "x" ? null : Number(tough), x: tough === "x", filter: filt, targeted: true });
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
      damage: r.x ? "X damage" : `${r.amount} damage`, minus: r.x ? "-X/-X" : `-${r.amount}/-${r.amount}`,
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
        return r.amount >= t ? { kills: true, cost } : { kills: false, why: "not enough" };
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
  // Menace attackers are scored against every PAIR of possible blockers (menaceAttack). When blocking, menace on the
  // attacker is ignored (assumes this creature has a partner).
  // score = (noBlock + kills - dies) / n for attacking, (kills - dies - noBlock) / n for blocking; both run -1..+1.
  // Menace attacker: every pair of other creatures is one possible block. A pair where either creature can't
  // legally block it (flying, skulk, ...) counts as "can't block it". Each legal pair is a double block (multiBlock).
  // win = kills at least one blocker and survives; trade = kills at least one and dies; stall = no kills, survives.
  // Score = (pairs that don't kill it - pairs that kill it) / all pairs. Kills are reported but not scored.
  function menaceAttack(cr, vs) {
    const others = vs.map((v) => ({ o: v.other, legal: v.blockedByScore }));
    const c = { n: 0, noBlock: 0, win: 0, trade: 0, stall: 0, lose: 0, kills: 0, dies: 0, killsBoth: 0, pairs: true };
    for (let i = 0; i < others.length; i++) for (let j = i + 1; j < others.length; j++) {
      c.n++;
      if (!others[i].legal || !others[j].legal) { c.noBlock++; continue; }
      const f = multiBlock(cr, [others[i].o, others[j].o]);
      if (!f) { c.n--; continue; }
      const outcome = f.killed && !f.attDies ? "win" : f.killed ? "trade" : f.attDies ? "lose" : "stall";
      c[outcome]++;
      if (f.killed) c.kills++;
      if (f.killed === 2) c.killsBoth++;
      if (f.attDies) c.dies++;
    }
    if (!c.n) return c;
    // Pair metric: pairs that don't kill it (including pairs that can't block it) vs pairs that do.
    c.survive = c.n - c.dies;
    c.score = (c.survive - c.dies) / c.n;
    c.safePct = c.survive / c.n;
    return c;
  }

  function roleScores(cr, vs, role, menaceMode) {
    if (cr.power == null || cr.toughness == null) return null;
    if (role === "attack" && cr.kw.defender) return { n: 0, unable: "defender" };
    if (role === "attack" && cr.kw.menace && menaceMode !== "single") return menaceAttack(cr, vs);
    const list = role === "attack" ? vs : vs.filter((v) => !v.other.kw.defender);
    const c = { n: list.length, noBlock: 0, win: 0, trade: 0, stall: 0, lose: 0, kills: 0, dies: 0 };
    for (const v of list) {
      const legal = role === "attack" ? v.blockedByScore : v.canBlockItScore;
      if (!legal) { c.noBlock++; continue; }
      c[v.outcome]++; if (v.kills) c.kills++; if (v.dies) c.dies++;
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
    const menaceMode = opts.menaceMode === "single" ? "single" : "pairs";
    const { creatures } = prep;
    const removal = prep.removal.filter((r) =>
      (includeSweepers || !r.sweeper) && (includePacify || r.kind !== "pacify") &&
      (includeSituational || !(r.filter && r.filter.situational)));
    const counted = removal.filter((r) => !r.conditional && r.kind !== "bounce");

    const results = creatures.map((cr) => {
      const vs = [];
      for (const other of creatures) {
        if (other === cr) continue;
        const f = fight(cr, other);
        if (!f) continue;
        const outcome = f.aDies && f.bDies ? "trade" : f.bDies ? "win" : f.aDies ? "lose" : "stall";
        vs.push({ other, outcome, kills: f.bDies, dies: f.aDies, blockedBy: canBlock(other, cr), canBlockIt: canBlock(cr, other),
          blockedByScore: canBlock(other, cr, { ignoreMenace: true }), canBlockItScore: canBlock(cr, other, { ignoreMenace: true }) });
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
      const goodBlocks = blockers.filter((v) => v.kills && !v.dies).length; // when it attacks, blockers it eats
      const badBlocks = blockers.filter((v) => v.dies).length; // blockers that kill it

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

      return {
        cr, combatOk, vs, all, same, attack: roleScores(cr, vs, "attack", menaceMode), block: roleScores(cr, vs, "block"),
        attackSame: roleScores(cr, vs.filter((v) => v.other.cmc === cr.cmc), "attack", menaceMode), blockSame: roleScores(cr, vs.filter((v) => v.other.cmc === cr.cmc), "block"), diesToCheaper, killsPricier, cheaperPool, pricierPool,
        evasion: { blockers: blockers.length, pool: vs.length, goodBlocks, badBlocks },
        removal: { hits: remHits, cheapest, cheapestCommon, exposure, exposureW, pool: counted.length },
      };
    });

    // Percentiles (within all creatures and within same mana value)
    const metrics = {
      score: (r) => (r.combatOk ? r.all.score : null),
      attack: (r) => (r.attack ? r.attack.score : null),
      block: (r) => (r.block ? r.block.score : null),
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
    return { results, removal, counted, opts: { includeSweepers, includePacify, includeSituational, menaceMode } };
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

  return {
    ASSUMPTIONS, RARITY_WEIGHT, COLORS,
    compactCard, manaValueOf, readCreature, fight, canBlock,
    parseTargetPhrase, matchesFilter, describeFilter, parseRemovalFromCard, describeRemoval, removalVs,
    prepareSet, analyzeSet, percentile, multiBlock,
  };
});
