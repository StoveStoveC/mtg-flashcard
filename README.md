# Limited Grade Flash Cards (v8)

Flash cards for MTG Limited: the card image is on the front; tap or click it to flip and see the card's letter grade.

## Hosted version (GitHub Pages)
- Site address: https://stovestovec.github.io/mtg-flashcard/
- `build.js` turns 17lands' public data into small files in `public/data/`, for the sets listed in `sets.config.json`.
- `.github/workflows/deploy.yml` runs that build and publishes `public/` to GitHub Pages. It runs on every push, every Monday, and when you press "Run workflow" on the Actions tab. A set is only rebuilt when 17lands publishes a newer file.
- To add or remove sets, edit `sets.config.json` on GitHub and commit. The site updates a few minutes later.

## Run on your own computer
Requires Node 18 or newer. There are no other installs.

    node server.js
    # then open http://localhost:3000 in a browser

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
- In Filters, turn on "Study in groups" and set "Cards per group" (default 20).
- Next and Prev loop within the current group. Each time through is counted as a "pass", and with Shuffled order the cards are reordered on each pass.
- The app only changes group when you press "Next group" / "Prev group" (or the ] and [ keys).
- With Shuffled order, groups are mixed once in a fixed way, so each group keeps the same cards on later visits. Changing filters or the group size creates new groups.
- The app remembers which group you were on for each set and format.
- The self-check score and "Review missed" apply to the current group.
