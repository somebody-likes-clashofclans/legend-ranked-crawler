// Who promoted from Legend II to Legend I in the ranked week that just ended (Monday 05:00 UTC).
// Writes data/stats/promotions-l1.json (+ .md), and a copy in data/stats/<season>/. coc-leaderboard reads the .json to track these players.
// The top 3 of every 100-player Legend II group promote. Only groups re-read AFTER the week ended are used, and nothing is published
// until at least 98% of them have been (a later run fills in the rest).
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR, paths, readGz, writeJson, SEASON_SECONDS } from './lib.mjs';

const PROMOTE = 3, MIN_COVERAGE = 0.98;

export function publishPromotions(now = Date.now() / 1000) {
  const weeks = fs.existsSync(paths.weeksDir) ? fs.readdirSync(paths.weeksDir).filter(d => /^\d+$/.test(d)).map(Number) : [];
  const season = weeks.filter(s => s + SEASON_SECONDS <= now).sort((a, b) => b - a)[0];
  if (!season) return null;
  const end = season + SEASON_SECONDS, dir = path.join(paths.weeksDir, String(season), 'groups');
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
  for (const d of [path.join(DATA_DIR, 'stats'), path.join(DATA_DIR, 'stats', String(season))]) {
    writeJson(path.join(d, 'promotions-l1.json'), out);
    fs.writeFileSync(path.join(d, 'promotions-l1.md'), md);
  }
  console.log(`promotions: ${players.length} players promoted to Legend I (${read}/${total} groups)`);
  return out;
}
