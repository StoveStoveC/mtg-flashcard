// Run: node --test
const test = require("node:test");
const assert = require("node:assert/strict");
const E = require("../public/analyzer/engine.js");

// Minimal compact card builder
function card(name, { cost = "", type = "Creature — Test", text = "", p = null, t = null, colors = [], keywords = [], rarity = "common" } = {}) {
  return { name, front: name, cmc: E.manaValueOf(cost), rarity, colors, keywords, faces: [{ name, mana_cost: cost, type_line: type, oracle_text: text, power: p, toughness: t, colors }] };
}
const cr = (name, o) => E.readCreature(card(name, o));

test("mana value ignores tap, X and handles hybrid", () => {
  assert.equal(E.manaValueOf("{2}{W}{W}"), 4);
  assert.equal(E.manaValueOf("{X}{R}"), 1);
  assert.equal(E.manaValueOf("{5}, {T}"), 5);
  assert.equal(E.manaValueOf("{G/W}{2/U}"), 3);
});

test("combat: trades, wins, first strike, deathtouch, indestructible", () => {
  const bear = cr("Bear", { cost: "{1}{G}", p: "2", t: "2" });
  const bear2 = cr("Bear2", { cost: "{1}{G}", p: "2", t: "2" });
  const ogre = cr("Ogre", { cost: "{2}{R}", p: "3", t: "3" });
  const knight = cr("Knight", { cost: "{1}{W}", p: "2", t: "2", text: "First strike", keywords: ["First strike"] });
  const rat = cr("Rat", { cost: "{B}", p: "1", t: "1", text: "Deathtouch", keywords: ["Deathtouch"] });
  const wall = cr("Wall", { cost: "{2}", p: "0", t: "4", text: "Indestructible", keywords: ["Indestructible"] });
  assert.deepEqual(E.fight(bear, bear2), { aDies: true, bDies: true });
  assert.deepEqual(E.fight(bear, ogre), { aDies: true, bDies: false });
  assert.deepEqual(E.fight(knight, bear), { aDies: false, bDies: true });
  assert.deepEqual(E.fight(rat, ogre), { aDies: true, bDies: true });
  assert.deepEqual(E.fight(knight, rat), { aDies: false, bDies: true }); // first strike kills the deathtoucher first
  assert.deepEqual(E.fight(ogre, wall), { aDies: false, bDies: false });
});

test("enters with +1/+1 counters adds to stats", () => {
  const c = cr("Grower", { cost: "{2}{G}", p: "1", t: "1", text: "This creature enters with two +1/+1 counters on it." });
  assert.equal(c.power, 3); assert.equal(c.toughness, 3);
});

test("removal parsing: kinds, filters, costs", () => {
  const parse = (o) => E.parseRemovalFromCard(card(o.name || "X", o));
  const [shock] = parse({ cost: "{R}", type: "Instant", text: "Shock deals 2 damage to any target." });
  assert.equal(shock.kind, "damage"); assert.equal(shock.amount, 2); assert.equal(shock.cost, 1);
  const [murder] = parse({ cost: "{1}{B}{B}", type: "Instant", text: "Destroy target nonblack creature." });
  assert.equal(murder.kind, "destroy"); assert.deepEqual(murder.filter.notColors, ["B"]);
  const [move] = parse({ cost: "{2}{W}", type: "Instant", text: "Destroy target artifact, enchantment, or creature with power 4 or greater." });
  assert.deepEqual(move.filter.power, { n: 4, op: ">=" });
  const [gasp] = parse({ cost: "{1}{B}", type: "Instant", text: "Target creature gets -3/-3 until end of turn." });
  assert.equal(gasp.kind, "minus"); assert.equal(gasp.amount, 3);
  const [cycling] = parse({ cost: "{2}{W}", type: "Artifact", text: "{1}{W}, Discard this card: It deals 4 damage to target attacking or blocking creature." });
  assert.equal(cycling.cost, 2); assert.deepEqual(cycling.filter.situational, ["attacking or blocking"]);
  const [fight] = parse({ cost: "{G}", type: "Sorcery", text: "Target creature you control fights target creature you don't control." });
  assert.equal(fight.kind, "fight"); assert.equal(fight.conditional, true);
  const [pacify] = parse({ cost: "{1}{W}", type: "Enchantment — Aura", text: "Enchant creature\nEnchanted creature can't attack or block." });
  assert.equal(pacify.kind, "pacify");
  const twoSentences = parse({ cost: "{4}{R}", type: "Sorcery", text: "This deals 6 damage to target creature. Destroy target land you control." });
  assert.equal(twoSentences.length, 1); assert.equal(twoSentences[0].amount, 6);
  const own = parse({ cost: "{W}", type: "Instant", text: "Exile target creature you control, then return it to the battlefield." });
  assert.equal(own.length, 0);
  const saga = parse({ cost: "{2}{R}", type: "Enchantment — Saga", text: "I — This Saga deals 4 damage to target creature an opponent controls.\nII — Draw a card." });
  assert.equal(saga[0].amount, 4);
});

test("removalVs respects toughness, indestructible, hexproof, ward", () => {
  const bolt = E.parseRemovalFromCard(card("Bolt", { cost: "{R}", type: "Instant", text: "Bolt deals 3 damage to any target." }))[0];
  const kill = E.parseRemovalFromCard(card("Kill", { cost: "{1}{B}", type: "Instant", text: "Destroy target creature." }))[0];
  const big = cr("Big", { cost: "{4}", p: "4", t: "4" });
  const small = cr("Small", { cost: "{1}", p: "1", t: "3" });
  const hex = cr("Hex", { cost: "{1}", p: "1", t: "1", text: "Hexproof", keywords: ["Hexproof"] });
  const warded = cr("Ward", { cost: "{2}", p: "2", t: "2", text: "Ward {2}", keywords: ["Ward"] });
  assert.equal(E.removalVs(bolt, big).kills, false);
  assert.equal(E.removalVs(bolt, small).kills, true);
  assert.equal(E.removalVs(kill, hex).kills, false);
  assert.deepEqual([E.removalVs(kill, warded).kills, E.removalVs(kill, warded).cost], [true, 4]);
});

test("analyzeSet: trades down / up and cheapest removal", () => {
  const cards = [
    card("Two Drop", { cost: "{1}{G}", p: "3", t: "2", colors: ["G"] }),
    card("Four Drop", { cost: "{3}{G}", p: "2", t: "3", colors: ["G"] }),
    card("Six Drop", { cost: "{5}{G}", p: "6", t: "6", colors: ["G"] }),
    card("Shock", { cost: "{R}", type: "Instant", text: "Shock deals 2 damage to any target.", colors: ["R"] }),
    card("Murder", { cost: "{1}{B}{B}", type: "Instant", text: "Destroy target creature.", colors: ["B"] }),
  ];
  const a = E.analyzeSet(E.prepareSet(cards));
  const four = a.results.find((r) => r.cr.name === "Four Drop");
  assert.deepEqual(four.diesToCheaper.map((v) => v.other.name), ["Two Drop"]);
  const two = a.results.find((r) => r.cr.name === "Two Drop");
  assert.deepEqual(two.killsPricier.map((v) => v.other.name), ["Four Drop"]);
  assert.equal(two.removal.cheapest.r.card, "Shock");
  const six = a.results.find((r) => r.cr.name === "Six Drop");
  assert.equal(six.removal.cheapest.r.card, "Murder");
});

test("evasion: only unconditional self text counts as can't be blocked", () => {
  const self = cr("Sygg, River Guide", { cost: "{2}{U}", p: "2", t: "2", text: "Sygg can't be blocked." });
  const ability = cr("Ghost", { cost: "{2}{U}", p: "2", t: "2", text: "Intangibility — Ghost can't be blocked." });
  const turnOnly = cr("Mage", { cost: "{2}{U}", p: "2", t: "2", text: "Whenever you cast a spell, this creature can't be blocked this turn." });
  const grants = cr("Harper", { cost: "{2}{U}", p: "2", t: "2", text: "{4}{U}: Target creature can't be blocked this turn." });
  const conditional = cr("Droid", { cost: "{2}", p: "2", t: "2", text: "This creature can't be blocked if an artifact entered the battlefield under your control this turn." });
  assert.equal(self.kw.unblockable, true);
  assert.equal(ability.kw.unblockable, true);
  assert.equal(turnOnly.kw.unblockable, false);
  assert.equal(grants.kw.unblockable, false);
  assert.equal(conditional.kw.unblockable, false);
});

test("evasion: can't be blocked by X limits who can block", () => {
  const sneaky = cr("Crew", { cost: "{1}{B}", p: "2", t: "1", text: "This creature can't be blocked by creatures with power 2 or less." });
  const small = cr("Small", { cost: "{1}", p: "2", t: "2" });
  const big = cr("Big", { cost: "{3}", p: "3", t: "3" });
  const flyer = cr("Bird", { cost: "{1}{W}", p: "1", t: "1", text: "Flying", keywords: ["Flying"] });
  const menace = cr("Brute", { cost: "{2}{R}", p: "3", t: "2", text: "Menace", keywords: ["Menace"] });
  assert.equal(E.canBlock(small, sneaky), false);
  assert.equal(E.canBlock(big, sneaky), true);
  assert.equal(E.canBlock(small, flyer), false);
  assert.equal(E.canBlock(small, menace), false); // menace: no single blocker
});

test("shroud blocks targeted removal", () => {
  const kill = E.parseRemovalFromCard(card("Kill", { cost: "{1}{B}", type: "Instant", text: "Destroy target creature." }))[0];
  const shrouded = cr("Shrouded", { cost: "{2}", p: "2", t: "2", text: "Shroud", keywords: ["Shroud"] });
  assert.equal(E.removalVs(kill, shrouded).kills, false);
});

test("attacking/blocking scores use evasion; head-on does not", () => {
  const cards = [
    card("Bird", { cost: "{1}{W}", p: "2", t: "2", text: "Flying", keywords: ["Flying"] }),
    card("Bear", { cost: "{1}{G}", p: "2", t: "2" }),
    card("Wall", { cost: "{1}{W}", type: "Creature — Wall", p: "0", t: "4", text: "Defender", keywords: ["Defender"] }),
  ];
  const a = E.analyzeSet(E.prepareSet(cards));
  const bird = a.results.find((r) => r.cr.name === "Bird");
  const bear = a.results.find((r) => r.cr.name === "Bear");
  const wall = a.results.find((r) => r.cr.name === "Wall");
  assert.equal(bird.all.score, bear.all.score); // head-on identical
  assert.equal(bird.attack.noBlock, 2);          // neither Bear nor Wall can block a flyer
  assert.equal(bird.attack.score, 1);
  assert.equal(bear.attack.noBlock, 0);
  assert.equal(wall.attack.unable, "defender");
  assert.equal(bear.block.n, 1);                 // the Wall never attacks, so it's left out
  assert.equal(bear.block.noBlock, 1);           // Bear can't block the Bird
  assert.equal(bear.block.score, -1);
});

test("keywords count only on keyword lines, not in granted or conditional text", () => {
  const beast = cr("Beast", { cost: "{4}", p: "5", t: "5", keywords: [],
    text: "{1}, Sacrifice another artifact: Put a +1/+1 counter on this creature. It gains your choice of trample, hexproof, or haste until end of turn." });
  assert.equal(beast.kw.hexproof, false); assert.equal(beast.kw.trample, false);
  const lined = cr("Lined", { cost: "{3}", p: "3", t: "3", text: "Flying, hexproof\nWard—Pay 3 life." });
  assert.equal(lined.kw.flying, true); assert.equal(lined.kw.hexproof, true); assert.ok(lined.ward);
});

test("removal tempo: answers cheaper, equal to and pricier than the creature's mana value", () => {
  const cards = [
    card("Three Drop", { cost: "{2}{G}", p: "2", t: "2", colors: ["G"] }),
    card("Warded Three", { cost: "{2}{G}", p: "2", t: "2", text: "Ward {2}", keywords: ["Ward"], colors: ["G"] }),
    card("Shock", { cost: "{R}", type: "Instant", text: "Shock deals 2 damage to any target.", colors: ["R"] }),
    card("Murder", { cost: "{1}{B}{B}", type: "Instant", text: "Destroy target creature.", colors: ["B"] }),
    card("Doom", { cost: "{3}{B}{B}", type: "Sorcery", text: "Destroy target creature.", colors: ["B"] }),
  ];
  const a = E.analyzeSet(E.prepareSet(cards));
  const get = (n) => a.results.find((r) => r.cr.name === n).removal.tempo;
  assert.deepEqual(get("Three Drop"), { cheaper: 1, same: 1, pricier: 1 });
  // Ward {2} makes Shock cost 3 (same) and Murder cost 5 (pricier)
  assert.deepEqual(get("Warded Three"), { cheaper: 0, same: 1, pricier: 2 });
});

test("turn-based keywords: count when attacking (your turn) or blocking (opponent's turn) only", () => {
  const cards = [
    card("Carver", { cost: "{1}{R}", p: "2", t: "1", text: "During your turn, this creature has first strike.\n{1}{R}: This creature gets +1/+0 until end of turn." }),
    card("Ace", { cost: "{3}{W}", p: "2", t: "2", text: "During your turn, this creature has flying." }),
    card("Guard", { cost: "{1}{W}", p: "1", t: "3", text: "During each opponent's turn, this creature gets +0/+2." }),
    card("Bear", { cost: "{1}{G}", p: "2", t: "2" }),
  ];
  const c = cr("Carver", { p: "2", t: "1", text: cards[0].faces[0].oracle_text });
  assert.equal(c.kw.firstStrike, false); // not a printed keyword
  assert.equal(c.turn.your.kw.firstStrike, true);
  const a = E.analyzeSet(E.prepareSet(cards));
  const get = (n) => a.results.find((r) => r.cr.name === n);
  const carverVsBear = (role) => get("Carver").vs.find((v) => v.other.name === "Bear")[role];
  assert.equal(carverVsBear("atk").outcome, "win");   // first strike on its turn: kills the Bear first
  assert.equal(carverVsBear("blk").outcome, "trade"); // no first strike on the opponent's turn
  assert.equal(get("Carver").vs.find((v) => v.other.name === "Bear").outcome, "trade"); // head-on ignores it
  assert.equal(get("Ace").evasion.blockers, 0);       // flying when it attacks; nothing else flies
  const guardVsBear = get("Guard").vs.find((v) => v.other.name === "Bear");
  assert.equal(guardVsBear.blk.dies, false);          // 1/5 when blocking survives the Bear
  assert.equal(guardVsBear.atk.dies, false);          // 1/3 when attacking also survives 2 damage
});

test("ward and protection only from keyword lines; conditional counters not added", () => {
  assert.equal(cr("A", { p: "2", t: "2", text: "Flying, ward {2}" }).ward.mana, 2);
  assert.equal(cr("B", { p: "2", t: "2", text: "Other creatures you control have ward {1}." }).ward, null);
  assert.deepEqual(cr("C", { p: "2", t: "2", text: "Target creature gains protection from red until end of turn." }).protFrom, []);
  assert.equal(cr("D", { p: "5", t: "4", text: "Raid — This creature enters with a +1/+1 counter on it if you attacked this turn." }).power, 5);
  assert.equal(cr("E", { p: "0", t: "0", text: "Converge — This creature enters with a +1/+1 counter on it for each color of mana spent to cast it." }).power, 2);
  assert.equal(cr("F", { p: "2", t: "2", text: "This creature enters with two +1/+1 counters on it." }).power, 4);
});

test("grants to creatures you control include itself when it fits; 'other' excludes it", () => {
  const lord = cr("Lord", { type: "Artifact Creature — Borg", p: "1", t: "1", text: "Artifact creatures you control get +1/+1." });
  assert.deepEqual([lord.power, lord.toughness], [2, 2]);
  const other = cr("Other Lord", { type: "Artifact Creature — Borg", p: "1", t: "1", text: "Other artifact creatures you control get +1/+1." });
  assert.deepEqual([other.power, other.toughness], [1, 1]);
  assert.equal(cr("Not Artifact", { type: "Creature — Gorgon", p: "2", t: "2", text: "Artifact creatures you control have vigilance." }).kw.vigilance, false);
  assert.equal(cr("Warder", { p: "2", t: "2", text: "Creatures you control have ward {1}." }).ward.mana, 1);
  assert.equal(cr("Other Warder", { p: "2", t: "2", text: "Other creatures you control have ward {1}." }).ward, null);
  const ninja = cr("Ninja", { type: "Creature — Mutant Ninja Turtle", p: "2", t: "3", text: "Attacking creatures you control have double strike." });
  assert.equal(ninja.kw.doubleStrike, false);
  assert.equal(ninja.turn.your.kw.doubleStrike, true);
  assert.equal(cr("Rhino lord", { type: "Creature — Boar", p: "2", t: "2", text: "Rhinos you control have menace." }).kw.menace, false);
  assert.equal(cr("Cond", { p: "2", t: "2", text: "Creatures you control get +1/+0 and have trample as long as you gained life this turn." }).power, 2);
});

test("what-if edits replace stats and keywords and change the results", () => {
  const base = cr("Small", { p: "1", t: "1", text: "" });
  const ed = E.applyEdit(base, { p: 6, t: 6, kw: ["flying", "deathtouch"], ward: 2, prot: ["R"] });
  assert.deepEqual([ed.power, ed.toughness, ed.kw.flying, ed.kw.deathtouch, ed.ward.mana, ed.protFrom[0]], [6, 6, true, true, 2, "R"]);
  assert.equal(ed.base, base);
  assert.ok(E.sameEdit(E.editOf(base), { p: 1, t: 1, kw: [], ward: 0, prot: [] }));
  const flier = cr("Flier", { p: "1", t: "1", text: "Flying" });
  assert.equal(E.applyEdit(flier, { p: 1, t: 1, kw: [], ward: 0, prot: [] }).kw.flying, false);
  const bear = cr("Bear", { p: "2", t: "2", text: "" });
  const before = E.analyzeSet({ creatures: [base, bear], removal: [], unparsed: [] }).results[0];
  const after = E.analyzeSet({ creatures: [ed, bear], removal: [], unparsed: [] }).results[0];
  assert.equal(before.vs[0].outcome, "lose");
  assert.equal(after.vs[0].outcome, "win");
});

test("grants limited by power/toughness or keyword apply when the creature itself qualifies", () => {
  const tet = cr("Tetsuko", { p: "1", t: "3", text: "Creatures you control with power or toughness 1 or less can't be blocked." });
  assert.equal(tet.kw.unblockable, true);
  assert.equal(cr("Big", { p: "3", t: "3", text: "Creatures you control with power or toughness 1 or less can't be blocked." }).kw.unblockable, false);
  assert.equal(cr("Power4", { p: "4", t: "2", text: "Creatures you control with power 4 or greater have trample." }).kw.trample, true);
  assert.equal(cr("Flier", { p: "2", t: "2", text: "Flying\nCreatures you control with flying get +1/+1." }).power, 3);
  assert.equal(cr("Except", { p: "1", t: "1", text: "Creatures you control can't be blocked except by creatures with flying." }).kw.unblockable, false);
});

test("-N/-0 auras aren't removal; printed 0 toughness is variable", () => {
  const aura = (text) => E.parseRemovalFromCard(card("Aura", { type: "Enchantment — Aura", cost: "{1}{U}", text }));
  assert.equal(aura("Flash\nEnchant creature\nEnchanted creature gets -5/-0 and loses all abilities.").length, 0);
  const shrink = aura("Enchant creature\nEnchanted creature gets -2/-2.");
  assert.equal(shrink.length, 1);
  assert.equal(E.describeRemoval(shrink[0]).startsWith("-2/-2"), true);
  const clone = cr("Clone", { p: "0", t: "0", text: "You may have this creature enter as a copy of any creature on the battlefield." });
  assert.equal(clone.toughness, null);
  const hydra = cr("Hydra", { p: "0", t: "0", text: "This creature enters with X +1/+1 counters on it." });
  assert.equal(hydra.power, null);
  assert.equal(cr("Counters", { p: "0", t: "0", text: "This creature enters with two +1/+1 counters on it." }).toughness, 2);
});

test("removal on creatures can be switched off; instant faces of creature cards still count", () => {
  const pinger = { name: "Pinger", front: "Pinger", cmc: 3, rarity: "common", colors: ["R"], keywords: [], faces: [{ name: "Pinger", mana_cost: "{2}{R}", type_line: "Creature — Goblin", oracle_text: "When this creature enters, it deals 2 damage to target creature.", power: "2", toughness: "2", colors: ["R"] }] };
  const bolt = { name: "Knight // Bolt", front: "Knight", cmc: 2, rarity: "common", colors: ["R"], keywords: [], faces: [
    { name: "Knight", mana_cost: "{1}{R}", type_line: "Creature — Human Knight", oracle_text: "", power: "2", toughness: "1", colors: ["R"] },
    { name: "Bolt", mana_cost: "{R}", type_line: "Instant — Adventure", oracle_text: "Bolt deals 3 damage to any target.", power: null, toughness: null, colors: ["R"] }] };
  const prep = E.prepareSet([pinger, bolt]);
  assert.equal(E.analyzeSet(prep).counted.length, 2);
  const off = E.analyzeSet(prep, { includeCreatureRemoval: false });
  assert.deepEqual(off.counted.map((r) => r.face), ["Bolt"]);
});

test("card value: cardboard and card advantage", () => {
  const v = (o) => E.cardValue(card(o.name || "X", o));
  const draw3 = v({ type: "Sorcery", cost: "{2}{U}{U}", text: "Draw three cards." });
  assert.equal(draw3.cardAdv, 2); assert.equal(draw3.cardboard, 3);
  assert.equal(v({ type: "Creature — Bear", cost: "{1}{G}", p: "2", t: "2" }).cardAdv, 0);
  const tokenMaker = v({ type: "Creature — Soldier", cost: "{2}{W}", p: "1", t: "1", text: "When this creature enters, create a 1/1 white Soldier creature token." });
  assert.equal(tokenMaker.cardboard, 2); assert.equal(tokenMaker.cardAdv, 1);
  assert.equal(v({ type: "Instant", cost: "{1}{B}", text: "Destroy target creature." }).cardAdv, 0);
  assert.equal(v({ type: "Instant", cost: "{B}", text: "As an additional cost to cast this spell, sacrifice a creature.\nDestroy target creature." }).cardAdv, -1);
  const loot = v({ type: "Instant", cost: "{U}", text: "Draw a card, then discard a card." });
  assert.equal(loot.cardAdv, -1);
  const pacify = v({ type: "Enchantment — Aura", cost: "{1}{W}", text: "Enchant creature\nEnchanted creature can't attack or block." });
  assert.equal(pacify.cardAdv, 0);
  const pinger = v({ type: "Creature — Goblin", cost: "{2}{R}", p: "2", t: "2", text: "Whenever this creature attacks, create a 1/1 red Goblin creature token." });
  assert.equal(pinger.cardAdv, 0); assert.equal(pinger.repeatable, 1);
});

test("game parser treats 0.0 as zero (some 17lands files write floats)", async () => {
  const zlib = require("zlib"), { Readable } = require("stream");
  const { computeStats } = require("../stats.js");
  const csv = "won,opening_hand_A,drawn_A,deck_A,opening_hand_B,drawn_B,deck_B\nTrue,1.0,0.0,2.0,0.0,0.0,0.0\nFalse,0,1,1,0.0,0.0,1.0\n";
  const { cards } = await computeStats(Readable.from([zlib.gzipSync(csv)]));
  const a = cards.find((c) => c.name === "A"), b = cards.find((c) => c.name === "B");
  assert.deepStrictEqual([a.gp, a.gpW, a.gih, a.gihW, a.oh, a.gd], [2, 1, 2, 1, 1, 1]);
  assert.deepStrictEqual([b.gp, b.gih], [1, 0]);
});

test("card value: digging, graveyard returns, and assumptions", () => {
  const card = (type, text, extra = {}) => ({ name: extra.name || "Test Card", layout: "normal", rarity: "common", cmc: 3, colors: [], faces: [{ name: extra.name || "Test Card", mana_cost: "{2}{U}", type_line: type, oracle_text: text, power: extra.p, toughness: extra.t }] });
  const v = (c) => E.cardValue(c);
  // plain dig: exact, no assumption
  let r = v(card("Sorcery", "Look at the top three cards of your library. Put one of them into your hand and the rest into your graveyard."));
  assert.equal(r.cardAdv, 0); assert.equal(r.parts.find((p) => p.kind === "draw").assume, "");
  // typed dig: counted, marked
  r = v(card("Creature — Human", "When this creature enters, look at the top four cards of your library. You may reveal a creature card from among them and put it into your hand.", { p: "2", t: "2" }));
  assert.equal(r.cardAdv, 1); assert.match(r.parts.find((p) => p.kind === "draw").assume, /right type/);
  // multi-symbol activated ability is repeatable
  r = v(card("Creature — Human", "{3}{W}: Look at the top four cards of your library. Put one of them into your hand.", { p: "2", t: "2" }));
  assert.equal(r.cardAdv, 0); assert.equal(r.repeatable, 1);
  // graveyard to battlefield, with words between "card" and "from your graveyard"
  r = v(card("Sorcery", "Return target artifact or creature card with mana value 3 or less from your graveyard to the battlefield."));
  assert.equal(r.cardAdv, 0); assert.equal(r.parts.find((p) => p.kind === "recursion").n, 1);
  // up to two … each with …: two, not "every"
  r = v(card("Sorcery", "Return up to two target creature cards each with mana value 2 or less from your graveyard to the battlefield."));
  assert.equal(r.cardAdv, 1);
  // ability word with a number, conditional: counted and marked
  r = v(card("Creature — Raccoon", "Descend 4 — When this creature enters, if there are four or more permanent cards in your graveyard, return target permanent card from your graveyard to your hand.", { p: "2", t: "2" }));
  assert.equal(r.cardAdv, 1); assert.match(r.parts.find((p) => p.kind === "recursion").assume, /condition/);
  // same-name search is an assumption
  r = v(card("Creature — Rat", "When this creature enters, you may search your library for a card named Test Card, reveal it, put it into your hand, then shuffle.", { p: "1", t: "1" }));
  assert.match(r.parts.find((p) => p.kind === "draw").assume, /another copy/);
  // returning itself is listed, not added
  r = v(card("Creature — Rat", "{2}{B}: Return this card from your graveyard to your hand. Activate only as a sorcery.", { p: "1", t: "1" }));
  assert.equal(r.cardAdv, 0); assert.ok(r.parts.some((p) => p.kind === "selfReturn" && p.when === "repeat"));
});
