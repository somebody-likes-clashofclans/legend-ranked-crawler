// Who promoted from Legend II to Legend I in a ranked week (the week ends Monday 05:00 UTC).
// Writes data/stats/<season>/promotions-l1.json (+ .md) for that week, and a copy at data/stats/promotions-l1.json when it is the newest week with a list.
// coc-leaderboard reads the root .json to track these players. The per-week copies are kept forever (a week's raw data is deleted once the week is archived).
// The top 3 of every 100-player Legend II group promote. Only groups re-read AFTER the week ended are used, and nothing is published
// until at least 98% of them have been (a later run fills in the rest). A list that already covers every group is not rebuilt.
//   publishPromotions()              newest week that has ended (called by analyze)
//   publishPromotions(now, season)   that week (called by scripts/archive-weeks.mjs just before the week's data goes away)
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, paths, readGz, readJson, writeJson, SEASON_SECONDS, isArchived } from './lib.mjs';

const PROMOTE = 3, MIN_COVERAGE = 0.98;
const statsDir = season => path.join(DATA_DIR, 'stats', String(season));

// the week's own copy always; the root copy only when no NEWER week already owns it (never overwrite a newer list with an older one)
function put(out, md) {
  const root = path.join(DATA_DIR, 'stats'), existing = readJson(path.join(root, 'promotions-l1.json'));
  const dirs = [statsDir(out.season)];
  if (!existing || !(existing.season > out.season)) dirs.push(root);
  for (const d of dirs) {
    writeJson(path.join(d, 'promotions-l1.json'), out);
    fs.writeFileSync(path.join(d, 'promotions-l1.md'), md);
  }
}

export function publishPromotions(now = Date.now() / 1000, forSeason = null) {
  const weeks = fs.existsSync(paths.weeksDir) ? fs.readdirSync(paths.weeksDir).filter(d => /^\d+$/.test(d)).map(Number) : [];
  const season = forSeason ?? weeks.filter(s => s + SEASON_SECONDS <= now).sort((a, b) => b - a)[0];
  if (!season || season + SEASON_SECONDS > now || isArchived(season)) return null;
  const end = season + SEASON_SECONDS, dir = path.join(paths.weeksDir, String(season), 'groups');
  if (!fs.existsSync(dir)) return null;
  const mdFile = path.join(statsDir(season), 'promotions-l1.md');
  const have = readJson(path.join(statsDir(season), 'promotions-l1.json'));
  if (have && have.season === season && have.groupsTotal > 0 && have.groups === have.groupsTotal && fs.existsSync(mdFile)) { // already complete: don't read 35k group files again
    put(have, fs.readFileSync(mdFile, 'utf8'));
    return have;
  }
  let total = 0, read = 0; const players = [];
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json.gz'))) {
    const g = readGz(path.join(dir, file)); if (!g || g.league !== 'L2') continue;
    total++;
    if ((g.fetched || 0) < end) continue;
    read++;
    const top = Object.entries(g.p).sort(([, a], [, b]) => (b.tr || 0) - (a.tr || 0) || (a.r || 999) - (b.r || 999)).slice(0, PROMOTE);
    top.forEach(([tag, r], i) => { if (r.tr > 0) players.push({ tag, name: r.n, rank: i + 1, trophies: r.tr, group: g.group, clanTag: r.c || null, clanName: r.cn || null, th: r.th || null }); });
  }
  if (!total || read < total * MIN_COVERAGE) { console.log(`promotions: waiting, ${read}/${total} Legend II groups re-read since week ${season} ended`); return null; }
  players.sort((a, b) => b.trophies - a.trophies);
  const out = { schema: 1, season, weekEnded: new Date(end * 1000).toISOString(), generatedAt: new Date(now * 1000).toISOString(), groups: read, groupsTotal: total, count: players.length, players };
  const esc = s => String(s ?? '').replace(/[|\r\n<>[\]`*_]/g, ' ');
  const md = [`# Promoted to Legend League I (week ended ${out.weekEnded.slice(0, 10)})`, '', `${players.length} players from ${read} of ${total} Legend II groups.`, '',
    '| Player | Tag | Trophies | Group rank | Clan |', '|---|---|---|---|---|', ...players.map(p => `| ${esc(p.name)} | ${p.tag} | ${p.trophies} | ${p.rank} | ${esc(p.clanName)} |`), ''].join('\n');
  put(out, md);
  console.log(`promotions: ${players.length} players promoted to Legend I (${read}/${total} groups, week ${season})`);
  return out;
}
