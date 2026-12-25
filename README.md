# legend-ranked-crawler

Crawls the ranked groups of **Dragon 28 - Electro 33 and Legend League II / III** (configurable, any league can be added: see `TARGET_LEAGUES`) from the Clash of Clans API and stores, for every player it can find,
a compact record: **offensive performance, defensive performance, current army and town hall level**.

## How it finds players

```
seeds (players + Legend I clans)
  └─ /players/<tag>                                   league + currentLeagueGroupTag / currentLeagueSeasonId
       └─ /leaguegroup/<group>/<season>?playerTag=<tag>   the 100 group members + THIS player's attack/defense log
            ├─ repeat for the other 99 members (same group, so no profile call needed)
            └─ each member's clan ─ /clans/<tag>/members ─ new Legend II/III players ─ their groups ─ ...
```

* `leaguegroup` only returns the attack/defense log of the player in `?playerTag=`, so each player costs one call; the 100-member list comes back every time and is not stored again.
* Opponents are always inside the same group (verified on the sample in `docs/`), so groups are the unit of storage.
* Work is picked by priority so every call is as productive as possible: **new logs for this week's groups → finalize last week's logs → profiles (find new groups) → clan scans (find new players) → live refresh**.
* A profile call is only spent on a player who is **not already in a known group** this week, so profile calls ≈ number of groups, not number of players.
* Only the target leagues are crawled (default: Dragon 28-30, Electro 31-33, Legend II, Legend III); players in other leagues are only noted, and their clans are scanned (clan-mates are often in a target league).

## Seeding

| What | Where |
|---|---|
| Player seeds (starts with `#RUYJGJ9Q` L2, `#GG2RQ9UPY` L3) | `seeds/players.txt`, or `npm run seed -- #TAG #TAG2`, or the `extra_seeds` workflow input, or `SEED_PLAYERS="#A #B"` |
| Extra clan seeds | `seeds/clans.txt`, or `npm run seed -- --clan #CLANTAG` |
| **Current Legend I clans** | `LEGEND1_ROSTER_URL` (or `LEGEND1_ROSTER_FILE`): the `leaderboard.json` your old repo publishes (`{ players: [{ clanTag, ... }] }`). Every distinct `clanTag` becomes a first-priority clan seed. |

Seeds are remembered in the saved state, so a one-off `extra_seeds` input is enough. Extra `#` characters in tags are ignored (`##RUYJGJ9Q` works).

## Running

```bash
export COC_API_KEY=...                       # key whitelisted for the proxy IP 45.79.218.79 (same setup as the old repo)
export LEGEND1_ROSTER_URL=https://raw.githubusercontent.com/<you>/coc-leaderboard/data/leaderboard.json
npm run crawl                                # one 30-minute crawl (MAX_MINUTES); resumable: stop any time, Ctrl-C saves
npm run loop                                 # forever: crawl 30 min, analyze, break 30 min (RUN_MINUTES / BREAK_MINUTES)
npm run stats                                # progress
npm run analyze                              # coc-leaderboard style stats + report.md in data/stats/<season>/
npm run export -- --season latest --ndjson   # one CSV row per player in data/export/<season>/
npm run sync-site                            # refresh vendor/ army decoder from the live site
```

**Pacing:** every run crawls for 30 minutes and stops. `npm run loop` adds a 30-minute break after each run (after the analysis finishes). On GitHub Actions the workflow starts one run per hour (:05), so the break is the rest of the hour: about 25 minutes after a 30-minute crawl plus analyze/publish. Runs never overlap.

GitHub Actions: add the repository secret **`COC_API_KEY`** (Settings > Secrets and variables > Actions; `COC_API_KEY_RANKED` also works and is preferred if set; the workflow fails early with a clear message if neither exists) and the variable `LEGEND1_ROSTER_URL`, then run **crawl-legend-ranked** (also scheduled once an hour).
State and data live on the orphan branch `crawl-data` (one commit, force-pushed, so history never grows). Finished weeks are archived (see **Archiving a finished week**): only their small stats JSONs stay. `KEEP_WEEKS` (default 6 in the workflow) is only a safety net for raw `weeks/` data and never deletes stats.

`scripts/test-local.sh` runs the whole loop against a mock API (`scripts/mock-api.mjs`) with no key needed.

## GitHub Actions (all started by the Discord bot)

One workflow per job. The bot starts each one with `workflow_dispatch` on its own schedule. It works out what is due from GitHub's run list, so it survives restarts and also sees runs started by hand. Each workflow also has a cron fallback that skips itself while the bot is alive.

| Workflow | What it does | Bot starts it | Publishes |
| --- | --- | --- | --- |
| `crawl.yml` | discovery: profiles, clan scans, first logs of new groups, final sweep of a finished week (`MODE=crawl`, 25 min) | about every 45 min | `state/`, `weeks/` |
| `refresh.yml` | re-reads this week's logs: top-250 priority lane, then stalest first (`MODE=refresh`, 10 min) | every 15 min | `state/`, `weeks/` |
| `finalize.yml` | final sweep of the week that just ended (`MODE=finalize`); Monday 05:00 UTC for about a day, until `stats/final.json` has that week | every 15 min in that window | `state/`, `weeks/` |
| `analyze.yml` | stats + `report.md` for this and last week | after every crawl / refresh / finalize run, and at least every 30 min | `stats/` |
| `sync-site.yml` | refreshes `vendor/` (army decoder) from the live site; commits to `main` only when it changed | hourly | `main` |

- crawl, refresh and finalize share one crawl state, so they never overlap: the bot waits for the previous one and the workflows share the concurrency group `crawl-legend-ranked` as a backstop. analyze runs alongside them.
- Every job publishes only the folders it owns onto `crawl-data`, on top of the branch head at that moment (`scripts/data-publish.sh`, force-with-lease, retried), so a crawl and an analyze finishing together cannot overwrite each other. `scripts/data-restore.sh` refuses to start from an empty state when the branch exists but could not be downloaded.
- A run that gets stuck can no longer sit until the job limit: every API call has a hard 30 s limit, workers still running 2 min after the budget are abandoned, and a watchdog saves and exits 5 min after the budget. Each crawl step also has its own timeout and the publish step runs regardless.

## Data layout (`data/`)

```
state/*.json.gz, meta.json, last-run.json     crawl frontier (players, clans, groups) and the last run's summary
weeks/<seasonId>/groups/<groupTag>.json.gz    the data: one compact record per player, ~100 per file
```

Per player (`p["#TAG"]`):

```
l league tier (L2 / L3), n name, c clanTag, cn clanName, r rank in group, tr leagueTrophies, th town hall,
aw al dw dl   attack wins/losses, defense wins/losses (the game's exact totals),
o  [attacks, 3-star, 2-star, 1-star, 0-star, sum destruction %, sum trophies won attacking]                    offense
d  [defenses, 3-star conceded, 2-star, 1-star, 0-star (held), sum destruction % conceded, sum trophies won defending] defense
a  current army (armyShareCode of the latest ranked attack), at its unix time
ok 1 when the log's attack/defense counts equal the game's totals, ts when read
```

Individual battles are **not** stored: the full league-group log is read once per player and reduced to `o` / `d`.
`npm run export` turns this into `data/export/<season>/players.csv` (one row per player-week; `--ndjson` for JSON lines).

## Analysis (`npm run analyze`, also run by the workflow after every crawl)

Same outputs as coc-leaderboard's `analyze-ranked.js`, written to `data/stats/<season>/` (the workflow analyzes this week and last week):

| File | Contents |
|---|---|
| `report.md` | **read this first**: star split (3/2/1/0★ for attacks and defenses), town hall composition per league, top offense, top defense, most 3★, offense and defense trophies, top trophies, most used armies, strategies, openers, heroes, troops, spells, pets, equipment, siege, Dragon Duke |
| `scopes/<scope>.json` | totals (G), players per league, town hall mix with per-TH results, top-10 lists (attack, stars, most3, defense, zero, offtr, deftr, trophies) |
| `armies/<scope>.json` | army groups with variants, heroes + equipment, openers, strategies with top performers, Dragon Duke, siege, troop / spell / pet / equipment usage |
| `players/<xx>.json.gz` | every player's full record plus ranks among everyone, their town hall and their league (`[position, qualifiedTotal, qualified]`) |
| `summary.json`, `meta.json`, `current.json` | all totals, definitions, pointer to the newest week |

Scopes: `all`, `L2`, `L3` and one per town hall (`th17`, ...). Ranking metrics and minimums (10 attacks / 10 defenses) are the same as the old repo: 3★ rate uses the Wilson lower bound so small samples don't win.
### Town hall leaderboards (`npm run leaderboard`, runs after analyze)

Besides the top-500 metric lists in `stats/<season>/leaderboards/`, `src/leaderboard.mjs` publishes one **full league board per town hall** that the website reads:

* `stats/<season>/boards/index.json`: `{ season, generatedAt, cols, scopes: { th17: <players>, ... } }`, the boards that exist for that week.
* `stats/<season>/boards/th<N>.json.gz`: the top 10,000 (`BOARD_TOP`) analysed players of town hall N, sorted higher league first, then trophies; `all` is how many players were analysed. `rows` are `[tag, name, trophies, leagueCode, attacks, defenses, clan]` (see `cols`); `leagues` maps each league code to its display name.

**Town hall check** (`verify-th.yml`, every 2 hours, `npm run verify-th`): players upgrade their town hall mid-week but the crawl reads a profile once, so this re-reads the profile of every player on the boards (stalest first, `VERIFY_HOURS` 4, 25 min budget, `MAX_RPS` 10) and stores the result in `verify/th.json` on `crawl-data`. `npm run analyze` takes the higher of the crawled and the verified town hall for the week in progress, so an upgraded player moves to the right board on the next analyze run.

Only the leagues the crawler targets (`TARGET_LEAGUES` / `ANALYZE_LEAGUES`) and town halls from TH7 up appear, so the boards are exactly as wide as the crawl: with the default Dragon 28 - Legend II/III targets that is TH13 and up. Widen `TARGET_LEAGUES` (or use `ALL`) to get boards for the lower town halls.

Armies are decoded with the website's own `armyids.js` / `army.js` / `stats.js` (copies in `vendor/`, refreshed from `https://legendstats.pages.dev/` by `npm run sync-site`, override with `SITE_BASE_URL`).

**Army statistics are an approximation.** Each player has one army (their newest ranked attack), so a player counts once for usage, and their whole-week offense (attacks, stars, 3★) is credited to that army.
Players who switch armies during the week blur this. Not available because the league-group log has no durations: the old "fastest 3★" ranking.

## Things to know

* **Current army** comes from `/players/<tag>/battlelog` (the league-group log has no army): the share code of the player's newest entry with `battleType: "ranked"` **and** `attack: true` (defenses, friendly/legend/other battle types are ignored). Costs one call per player; `ARMIES=0` skips it.
* **Town hall** is free when a clan scan saw the player, otherwise one `/players/<tag>` call, once per player.
* So a player costs 1 call (log) + up to 1 (army) + up to 1 (town hall, once).
* **League of a group** is taken from the profile of the player that led to it. Previous-week groups (`CRAWL_PREVIOUS=1`) have an unknown league (`null`).
* **Finalizing:** once the season id advances, last week's logs are re-read once (`FINALIZE=1`) so the stored week is complete (no army for old weeks; the army from the last live read is kept).
* League trophies = offense trophies + defense trophies (defense log entries carry what the *defender* earned); checked on your sample: 916 + 48 = 964.
* The current season id is read from the game (one profile call), with "anchor + n x 7 days" (`SEASON_ANCHOR`) only as a fallback.
* If clan member entries carry no league field the crawler has to profile every clan member; the run summary counts these in `clanMembersNoLeague`.

## Final stats of a week

When the ranked week ends (Monday 05:00 UTC, i.e. Sunday 9 pm PST / 10 pm PDT in Los Angeles) the next crawl run switches to **finalizing** before it does anything else:

1. every group of the finished week is re-read once (**one call per group**: all 100 members' final trophies, which is all the cutoff stats need);
2. only the **top `FINAL_TOP_N` (5000) players per league** (`FINAL_TOP_LEAGUES`, default L2,L3), ranked by offense trophies and by defense trophies of that week, get their own log re-read so their attacks / defenses are final. Everyone else keeps the logs of the live crawl. Of those players, **everyone who still has no army** gets a last look at their battle log. Only ranked attacks made *inside the finished week* count, because the log already holds attacks of the new week (the sweep runs for `FINAL_WINDOW_HOURS`, default 24, after the week ended; after that the old battle logs no longer hold that week);
3. when nothing is left (and nothing failed) the crawler writes `finalSeason` / `finalAt` to `state/meta.json`. The analysis then marks that week `final: true` in `stats/<season>/meta.json` and `report.md`, writes `stats/final.json` (pointer to the newest final week) and the workflow publishes the week once as the branch `final-<season>`.

The hourly runs continue the sweep until it is complete, so a big week simply finishes over a few runs. The new week's logs start right after.

## Archiving a finished week

The data branch used to hold every week twice (raw group files + per-player stats), about 800 MB per week. Once a week is over and its stats are final, it is **archived**:

1. the crawler finalizes the week (see above) and the analyze workflow builds its stats from the final data (`stats/<season>/`);
2. **who promoted to Legend I**: `stats/<season>/promotions-l1.json` / `.md` (top 3 of every Legend II group, built from the groups re-read after the week ended) is made *before* anything is deleted, and `stats/promotions-l1.json` always holds the newest week's list. The final week waits for a complete list (`ARCHIVE_PROMO_GRACE_HOURS`);
3. `scripts/archive-weeks.mjs` (last step of analyze) writes `stats/<season>/archived.json` and deletes the per-player data of that week (`stats/<season>/players/`, `names/`);
4. the next crawl / refresh / finalize run sees `archived.json`, deletes `weeks/<season>/` and forgets the week's groups, and the publish step removes it from the branch.

**Kept forever (never deleted):** `summary.json`, `meta.json`, `report.md`, `scopes/`, `armies/`, `boards/`, `bot/`, `leaderboards/`, `promotions-l1.json`, `archived.json` of every week (about 15-20 MB per week). Archived weeks are never analysed again. Weeks older than the last final week are archived as they are, since nothing will update them.

## Settings (environment variables)

| Variable | Default | |
|---|---|---|
| `COC_API_KEY` (or `COC_API_KEY_RANKED`) | required | same secret names as the coc-leaderboard repo |
| `COC_API_BASE` | RoyaleAPI proxy `https://cocproxy.royaleapi.dev/v1` | |
| `MAX_RPS` / `CONCURRENCY` | 20 / 20 | request rate / parallel workers (`MAX_RPS=0` = unthrottled) |
| `MAX_MINUTES` | 30 | time budget of one run |
| `RUN_MINUTES` / `BREAK_MINUTES` | 30 / 30 | used by `npm run loop` |
| `TARGET_LEAGUES` | `dragon-28,dragon-29,dragon-30,electro-31,electro-32,electro-33,L2,L3` | which leagues to crawl: `L1`/`L2`/`L3` = Legend I/II/III, otherwise the league name as a slug (`electro-33`, `dragon-28`), or `ALL` |
| `ANALYZE_LEAGUES` | same as `TARGET_LEAGUES` | which leagues the stats and dashboard include (`ALL` allowed) |
| `ARMIES` | 1 | read each player's battle log for their current army |
| `REFRESH_HOURS` | 24 | re-read this week's logs when older (0 = never) |
| `CLAN_TTL_HOURS` | 168 | re-scan clans after this long |
| `CRAWL_PREVIOUS` | 0 | also crawl previous-week groups |
| `FINALIZE` | 1 | final re-read of last week after rollover |
| `FINAL_TOP_N` | 5000 | finalize: per-player log re-reads for the top N per league by offense and by defense trophies (0 = everyone, the old slow behavior) |
| `FINAL_TOP_LEAGUES` | `FINAL_LEAGUES` (L2,L3) | leagues that get the top-N player re-reads |
| `FINAL_WINDOW_HOURS` | 24 | how long after a week ended the no-army sweep still runs |
| `KEEP_WEEKS` | 0 (all) | safety net: delete raw `weeks/` data of older weeks (stats JSONs are never deleted) |
| `ARCHIVE_PROMO_GRACE_HOURS` | 72 | analyze workflow: how long the final week waits for its complete Legend I promotion list before it is archived without one |
| `MAX_CALLS` | 0 | stop after N calls (test runs) |
| `DATA_DIR` | `data` | |

Tag note: the crawler normalizes tags (`##ruyjgj9q` → `#RUYJGJ9Q`; the letter O becomes 0).

## Catch-up lane (all leagues)

A `leaguegroup` response holds the game's own battle totals for all 100 members, so the crawler knows whose stored log is missing or behind, and who has a log but no army. Those players are read in their own lane (missing first, then no army, then behind), with Legend II / III getting more turns. The run log prints `catch-up backlog` per league. When finalizing, every Legend II / III player with an incomplete log gets a last read.

| Variable | Default | |
|---|---|---|
| `CATCH_SHARE` | 0.8 | share of tasks for this lane while it has work |
| `CATCH_MAX` | 60000 | most players queued per run |
| `CATCH_STALE_HOURS` | 3 | a log that is only behind is re-read at most this often |
| `CATCH_WEIGHT` | 4 | turns for Legend II / III per turn of each other league |
