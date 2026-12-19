# Bot lists: compare a player against their league (no website)

Published on the `crawl-data` branch by the analyze workflow, for this week and last week. Plain JSON, no gzip.

```
RAW=https://raw.githubusercontent.com/somebody-likes-clashofclans/legend-ranked-crawler/crawl-data/stats
$RAW/current.json                     -> { season }              newest week (final.json = newest finished week)
$RAW/<season>/bot/index.json          -> leagues, metric definitions, thresholds
$RAW/<season>/bot/<league>.json       -> benchmarks + top boards + group boards of ONE league  (~60 KB)
$RAW/<season>/bot/<league>-groups.json -> every ranked group of the league, rank 1 = hardest   (~250 KB)
$RAW/<season>/players/<xx>.json.gz    -> one player's full record + ranks, <xx> = last 2 characters of the tag (already existed)
```
League codes: `L2`, `L3`, `electro-31..33`, `dragon-28..30`.

## `<league>.json`

| Field | What |
|---|---|
| `thresholds` | `minAttacks` / `minDefenses`: league-relative minimum (half of the most battles anyone in the league made, min 3, max 10). Dragon / Electro never reach 10 defenses, which is why they had no defense board before. |
| `benchmarks[metric]` | `{ better, unit, n, mean, q[101] }`. `q` ascending: `q[0]` lowest, `q[50]` median, `q[100]` highest, over the league's qualified players. |
| `boards.attack / stars / defense / hold / trophies` | top 50 rows each. Row = `r, tag, name, th, cn, tr, la, s3, threeRate, avgStars, ot, ld, dz, holdRate, avgStarsConc, dt`. |
| `groups.benchmarks` | quantiles of group strength (`avgTr`), group `threeRate`, group `avgStars`. |
| `groups.hardest / easiest` | top 50 groups: `r, id, members, avgTr, maxTr, avgTh, threeRate, avgStars, attacks`. |

Metrics: attack `threeRate avgStars avgDestr offTr`; defense `holdRate threeConc avgStarsConc avgDestrConc defTr`; `trophies`.
Group strength = mean league trophies of the 100 members (tie-break mean town hall), same as `leaderboards/<league>/groups.json`.

## Comparing a player

```js
// share of the league at or below v; q = benchmarks[metric].q
const share = (q, v) => Math.max(0, (q.filter(x => x <= v).length - 1) / 100);
const beats = (b, v) => (b.better === 'high' ? share(b.q, v) : 1 - share(b.q, v));   // 0.82 = better than 82% of the league

// from a log: threeRate = s3 / attacks, avgStars = (3*s3 + 2*s2 + s1) / attacks, holdRate = zeroStarDefenses / defenses, avgStarsConc = starsConceded / defenses
const lg = await (await fetch(`${RAW}/${season}/bot/${league}.json`)).json();
const you = { threeRate: 0.52, avgStarsConc: 1.1 };
for (const k in you) console.log(k, Math.round(100 * beats(lg.benchmarks[k], you[k])) + '%');
```
Two players: compute `beats` for both on the same metrics and show the two columns. A player below `thresholds.minAttacks` / `minDefenses` has too small a sample, say so instead of ranking them.
Group: take `group.id` from the player record, find it in `<league>-groups.json` (`cols` gives the column order), and compare its `avgTr` with `groups.benchmarks.avgTr.q`.

Regenerate locally: `npm run analyze && npm run bot-lists -- --season latest`.
