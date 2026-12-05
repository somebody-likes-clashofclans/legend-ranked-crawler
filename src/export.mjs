// npm run export -- [--season latest|all|<seasonId>] [--ndjson]
// Writes data/export/<season>/players.csv: one row per player-week (offense, defense, army, town hall).
//   --ndjson  additionally writes players.ndjson with the same fields as JSON objects.
import fs from 'node:fs';
import path from 'node:path';
import { paths, readGz, iso } from './lib.mjs';

const args = process.argv.slice(2);
const sIdx = args.indexOf('--season');
const want = sIdx >= 0 ? args[sIdx + 1] : 'latest';
const ndjson = args.includes('--ndjson');
const weeks = fs.existsSync(paths.weeksDir) ? fs.readdirSync(paths.weeksDir).filter(d => /^\d+$/.test(d)).sort() : [];
if (!weeks.length) { console.error(`no data in ${paths.weeksDir}: run the crawler first`); process.exit(1); }
const seasons = want === 'all' ? weeks : [want === 'latest' ? weeks.at(-1) : String(want)];

const q = v => { if (v == null) return ''; const s = String(v); return /[",\n\r]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s; };
const avg = (n, d) => (d ? +(n / d).toFixed(2) : '');
const COLS = ['season', 'group', 'league', 'rank', 'tag', 'name', 'clan_tag', 'clan_name', 'town_hall', 'army', 'army_time', 'league_trophies',
  'attack_wins', 'attack_losses', 'defense_wins', 'defense_losses',
  'attacks', 'atk_3star', 'atk_2star', 'atk_1star', 'atk_0star', 'avg_stars', 'avg_destruction', 'offense_trophies',
  'defenses', 'def_3star_conceded', 'def_2star_conceded', 'def_1star_conceded', 'def_0star_conceded', 'avg_stars_conceded', 'avg_destruction_conceded', 'defense_trophies',
  'total_trophies', 'log_complete', 'fetched'];

for (const season of seasons) {
  const dir = path.join(paths.weeksDir, season, 'groups');
  if (!fs.existsSync(dir)) continue;
  const out = paths.exportDir(season); fs.mkdirSync(out, { recursive: true });
  const f = fs.openSync(path.join(out, 'players.csv'), 'w'), nf = ndjson ? fs.openSync(path.join(out, 'players.ndjson'), 'w') : null;
  fs.writeSync(f, COLS.join(',') + '\n');
  let n = 0, groups = 0;
  for (const file of fs.readdirSync(dir).filter(x => x.endsWith('.json.gz'))) {
    const g = readGz(path.join(dir, file)); if (!g) continue; groups++;
    for (const [tag, r] of Object.entries(g.p).sort((a, b) => (a[1].r || 999) - (b[1].r || 999))) {
      const o = r.o, d = r.d; // o=[n,3,2,1,0,sumPct,sumTrophies]  d=[n,3,2,1,0,sumPct,sumTrophies]
      const row = {
        season, group: g.group, league: g.league, rank: r.r, tag, name: r.n, clan_tag: r.c, clan_name: r.cn, town_hall: r.th, army: r.a, army_time: iso(r.at), league_trophies: r.tr,
        attack_wins: r.aw, attack_losses: r.al, defense_wins: r.dw, defense_losses: r.dl,
        attacks: o?.[0], atk_3star: o?.[1], atk_2star: o?.[2], atk_1star: o?.[3], atk_0star: o?.[4],
        avg_stars: o ? avg(3 * o[1] + 2 * o[2] + o[3], o[0]) : '', avg_destruction: o ? avg(o[5], o[0]) : '', offense_trophies: o?.[6],
        defenses: d?.[0], def_3star_conceded: d?.[1], def_2star_conceded: d?.[2], def_1star_conceded: d?.[3], def_0star_conceded: d?.[4],
        avg_stars_conceded: d ? avg(3 * d[1] + 2 * d[2] + d[3], d[0]) : '', avg_destruction_conceded: d ? avg(d[5], d[0]) : '', defense_trophies: d?.[6],
        total_trophies: o && d ? o[6] + d[6] : '', log_complete: r.ok, fetched: iso(r.ts),
      };
      fs.writeSync(f, COLS.map(k => q(row[k])).join(',') + '\n');
      if (nf) fs.writeSync(nf, JSON.stringify(row) + '\n');
      n++;
    }
  }
  fs.closeSync(f); if (nf) fs.closeSync(nf);
  console.log(`season ${season} (${iso(+season)}): ${groups} groups, ${n} players -> ${out}`);
}
