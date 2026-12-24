# Limited Insights

Two tools for MTG Limited, at https://limitedinsights.com/:
- **Set Analyzer** (the home page, `/`): how every creature does in combat and against the set's removal.
- **Flash cards** (`/flashcards/`): the card image is on the front; tap or click it to flip and see the card's letter grade.

Old addresses redirect: `/analyzer/` goes to `/`, and `/flashcard` goes to `/flashcards/`.

## Hosted version (GitHub Pages)
- Site address: https://limitedinsights.com/
- `build.js` turns 17lands' public data into small files in `public/data/`, for the sets listed in `sets.config.json`.
- `.github/workflows/deploy.yml` runs that build and publishes `public/` to GitHub Pages. It runs on every push, every Monday, and when you press "Run workflow" on the Actions tab. A set is only rebuilt when 17lands publishes a newer file.
- To add or remove sets, edit `sets.config.json` on GitHub and commit. The site updates a few minutes later.

## Run on your own computer
Requires Node 18 or newer. There are no other installs.

    node server.js
    # then open http://localhost:3000 (analyzer) or http://localhost:3000/flashcards/ in a browser

## Where the data comes from
- 17lands public datasets (https://www.17lands.com/public_datasets). 17lands says these are the only data permitted for outside use.
- The first time you load a set and format, the app downloads that set's game file and computes the stats. For FRA Premier Draft that's about 36 MB and 430,000 games, which takes roughly 15 seconds plus download time.
- The results are saved in `cache/`, so later loads are instant. The app rebuilds automatically when 17lands publishes an updated file.
- The public files are updated less often than the 17lands website, so the numbers can differ somewhat from what the site shows.
- Card images come from Scryfall, looked up by Arena ID.

## Grades
- GIH WR (Games-in-Hand Win Rate) is the win rate in games where the card was in the opening hand or drawn.
- Each card's grade comes from how far its GIH WR is from the set average, measured in standard deviations: C is the average and each step is 1/3 SD. These are the same cutoffs the 17lands card data page uses.
- Cards below the "Min. games in hand" threshold show "?".

## Known limits
- Colors are color identity, from 17lands' cards.csv. A card with a green activated ability counts as green.
- The pick-order stats (avg. last seen / avg. taken) aren't included. They would need 17lands' separate, larger draft-data file.

## Group study
- In Filters, turn on "Study in groups" and set the group size (default 20 cards).
- Next and Prev loop within the current group. Each time through is counted as a "pass", and with Shuffled order the cards are reordered on each pass.
- The app only changes group when you press "Next group" / "Prev group" (or the ] and [ keys).
- With Shuffled order, groups are mixed once in a fixed way, so each group keeps the same cards on later visits. Changing filters or the group size creates new groups.
- The app remembers which group you were on for each set and format.
- The self-check score and "Review missed" apply to the current group.

## Set Analyzer (`/`)
A second page that compares every creature in a set against every other card in that set, to show how strong a card is within its own Limited format.
- Hosted: https://limitedinsights.com/ · Local: `node server.js`, then http://localhost:3000/
- Per creature: creatures with lower mana value it dies to, creatures with higher mana value it kills, the cheapest removal in the set that answers it, the share of the set's removal that answers it, and evasion (how many creatures can block it).
- "How it stacks up": percentile against all creatures and against creatures with the same mana value. Charts: combat score vs. mana value for the whole set, one-on-one outcome shares, and a removal ladder by cost.
- Optional overlay of 17lands GIH WR (the only number on the page measured from real games).
- The "Removal in set" tab shows how the parser read every removal card, and lists cards with removal-like wording it didn't recognize, so mistakes are visible.
- Assumptions and definitions are on the "Method & options" tab. The main ones: combat is one creature vs. one creature with no tricks; removal is read from oracle text by pattern matching.

Files
- `public/analyzer/engine.js`: all analysis logic (pure functions, runs in the browser and in Node). New metrics go here.
- `public/index.html`: the page. (`public/analyzer/index.html` only redirects old links to `/`.)
- `build-cards.js`: writes `public/data/cards/<SET>.json` from Scryfall for the sets in `sets.config.json` (runs in the deploy workflow). A set with no prebuilt file is fetched live from Scryfall in the browser ("Other set code…" in the set menu).
- `test/engine.test.js`: run with `node --test`.

## Credits and legal

- **17lands**: win rates come from the [17lands public datasets](https://www.17lands.com/public_datasets), which 17lands licenses under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). That license allows commercial use if you give credit, link the license, and say when the data was changed. This site changes it: letter grades and every analyzer figure except GIH WR are calculated here, not by 17lands.
- **Scryfall**: card data and images come from the [Scryfall API](https://scryfall.com/docs/api). Images are shown whole, so the artist credit and copyright line stay visible. Scryfall's guidelines say not to put its data behind a paywall.
- **Wizards of the Coast**: card names, text, images and Magic: The Gathering belong to Wizards of the Coast. Both pages show the disclaimer from the Wizards [Fan Content Policy](https://company.wizards.com/en/legal/fancontentpolicy). That policy says fan content must stay free to access. Ads, sponsorships and donations are allowed; charging for access is not.
- This project is not affiliated with 17lands, Scryfall or Wizards of the Coast.
