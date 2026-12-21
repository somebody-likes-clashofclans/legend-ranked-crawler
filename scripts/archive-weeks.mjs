// node scripts/archive-weeks.mjs      (analyze workflow, after analyze + leaderboards + bot lists, before the stats are published)
//
// Once a ranked week is over and its stats are final, the week is ARCHIVED: its stats JSONs stay forever, its raw data goes away.
//   kept forever   stats/<season>/ summary.json, meta.json, report.md, scopes/, armies/, boards/, bot/, leaderboards/, promotions-l1.json/.md, archived.json
//   deleted here   stats/<season>/players/ (every player's record) and stats/<season>/names/ (name search index)
//   deleted by the crawl workflows, which own weeks/ (they see archived.json after the next restore)   weeks/<season>/ (the raw group files)
// Eligible: a week that has ended AND (is the week the crawler finalized and analyze ran from that final data, OR is older than that week: nothing will ever update it).
// The Legend II -> Legend I promotion list of the week is made first (from the raw data, which is about to disappear); the newest final week waits for it.
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, paths, readJson, writeJson, SEASON_SECONDS, archivedMarker } from '../src/lib.mjs';
import { publishPromotions } from '../src/promotions.mjs';

const PROMO_GRACE_HOURS = Number(process.env.ARCHIVE_PROMO_GRACE_HOURS || 72); // the final week waits this long for a complete promotion list
const statsRoot = path.join(DATA_DIR, 'stats'), sdir = s => path.join(statsRoot, String(s));
const state = readJson(paths.meta, {}) || {}, now = Date.now() / 1000, log = m => console.log(`[archive] ${m}`);
const need = ['summary.json', 'meta.json', 'report.md', 'scopes', 'armies'];
const needFinal = ['leaderboards', 'bot', 'boards'];   // written by the steps that run after analyze: the final week must have them

const seasons = fs.existsSync(statsRoot) ? fs.readdirSync(statsRoot).filter(d => /^\d+$/.test(d)).map(Number).sort((a, b) => a - b) : [];
let done = 0;
for (const s of seasons) {
  if (fs.existsSync(archivedMarker(s))) continue;
  const end = s + SEASON_SECONDS;
  if (end > now) continue;                                        // still running
  const meta = readJson(path.join(sdir(s), 'meta.json'));
  if (!meta) continue;
  const finalWeek = Number(state.finalSeason) === s, older = !!state.finalSeason && s < Number(state.finalSeason);
  if (!finalWeek && !older) { log(`${s}: ended, not final yet (still being finalized)`); continue; }
  if (finalWeek) {
    const stamp = readJson(path.join(sdir(s), 'analyze-stamp.json'));
    if (!(meta.final && meta.finalizedAt === state.finalAt && stamp && stamp.finalAt === state.finalAt)) { log(`${s}: final, but the stats are not built from the final data yet`); continue; }
  }
  const missing = (finalWeek ? need.concat(needFinal) : need).filter(f => !fs.existsSync(path.join(sdir(s), f)));
  if (missing.length) { log(`${s}: not archived, missing ${missing.join(', ')}`); continue; }
  // the promotion list comes first: it is built from the raw group files
  let promo = readJson(path.join(sdir(s), 'promotions-l1.json'));
  if (!promo || promo.season !== s) {
    try { publishPromotions(now, s); } catch (e) { log(`${s}: promotions failed: ${e.message}`); }
    promo = readJson(path.join(sdir(s), 'promotions-l1.json'));
    if (promo && promo.season !== s) promo = null;
  }
  if (!promo && finalWeek && now < end + PROMO_GRACE_HOURS * 3600) { log(`${s}: waiting for the Legend I promotion list (needs 98% of Legend II groups re-read after the week ended)`); continue; }
  if (!promo) log(`${s}: archived WITHOUT a promotion list (${finalWeek ? 'grace period over' : 'older week whose groups were never re-read after it ended'})`);
  const removed = [];
  for (const d of ['players', 'names']) if (fs.existsSync(path.join(sdir(s), d))) { fs.rmSync(path.join(sdir(s), d), { recursive: true, force: true }); removed.push(d); }
  writeJson(archivedMarker(s), { schema: 1, season: s, week: meta.week?.startIso || null, archivedAt: new Date().toISOString(), reason: finalWeek ? 'final' : 'older than the final week', final: !!meta.final,
    promotedToLegend1: promo ? { count: promo.count, groups: promo.groups, groupsTotal: promo.groupsTotal } : null, removedFromStats: removed, rawData: 'weeks/' + s + ' is deleted by the crawl workflows' }, true);
  log(`${s}: archived (${promo ? promo.count + ' promoted to Legend I' : 'no promotion list'}; removed stats/${s}/{${removed}})`);
  done++;
}
log(done ? `${done} week(s) archived` : 'nothing to archive');
