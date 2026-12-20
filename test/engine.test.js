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

test("multiBlock: double blocks with damage split and first strike", () => {
  const brute = cr("Brute", { cost: "{3}", p: "4", t: "3" });
  const twoTwo = cr("A", { cost: "{2}", p: "2", t: "2" });
  const twoTwoB = cr("B", { cost: "{2}", p: "2", t: "2" });
  const oneOne = cr("C", { cost: "{1}", p: "1", t: "1" });
  assert.deepEqual(E.multiBlock(brute, [twoTwo, twoTwoB]), { attDies: true, killed: 2 });   // 4 damage kills both, takes 4
  assert.deepEqual(E.multiBlock(brute, [twoTwo, oneOne]), { attDies: true, killed: 2 });    // takes 3 = toughness 3
  const fsBrute = cr("FS", { cost: "{3}", p: "4", t: "3", text: "First strike", keywords: ["First strike"] });
  assert.deepEqual(E.multiBlock(fsBrute, [twoTwo, twoTwoB]), { attDies: false, killed: 2 }); // kills both first
  const big = cr("Big", { cost: "{5}", p: "1", t: "5" });
  assert.deepEqual(E.multiBlock(oneOne, [big, twoTwo]), { attDies: true, killed: 0 });
});

test("menace attacking score runs over pairs of blockers", () => {
  const cards = [
    card("Menacer", { cost: "{2}{R}", p: "3", t: "2", text: "Menace", keywords: ["Menace"] }),
    card("Bear", { cost: "{1}{G}", p: "2", t: "2" }),
    card("Elf", { cost: "{G}", p: "1", t: "1" }),
    card("Bird", { cost: "{1}{W}", p: "1", t: "1", text: "Flying", keywords: ["Flying"] }),
  ];
  const a = E.analyzeSet(E.prepareSet(cards));
  const m = a.results.find((r) => r.cr.name === "Menacer").attack;
  assert.equal(m.pairs, true);
  assert.equal(m.n, 3);                 // Bear+Elf, Bear+Bird, Elf+Bird
  assert.equal(m.noBlock, 0);           // all can block a non-flyer
  assert.equal(m.dies, 3);              // every pair deals >= 2 damage
  assert.equal(m.kills, 3);             // 3 power always kills at least one
});

test("menace pair score = (pairs that don't kill - pairs that kill) / pairs; single mode ignores menace", () => {
  const cards = [
    card("Menacer", { cost: "{2}{R}", p: "3", t: "3", text: "Menace", keywords: ["Menace"] }),
    card("Bear", { cost: "{1}{G}", p: "2", t: "2" }),
    card("Elf", { cost: "{G}", p: "1", t: "1" }),
    card("Bird", { cost: "{1}{W}", p: "1", t: "1", text: "Flying", keywords: ["Flying"] }),
  ];
  // Pairs: Bear+Elf (3 dmg, kills), Bear+Bird (3, kills), Elf+Bird (2, doesn't)
  const pairs = E.analyzeSet(E.prepareSet(cards)).results.find((r) => r.cr.name === "Menacer").attack;
  assert.equal(pairs.dies, 2); assert.equal(pairs.survive, 1);
  assert.equal(pairs.score, (1 - 2) / 3);
  const single = E.analyzeSet(E.prepareSet(cards), { menaceMode: "single" }).results.find((r) => r.cr.name === "Menacer").attack;
  assert.equal(single.pairs, undefined); assert.equal(single.n, 3); assert.equal(single.dies, 0);
});
