// npm run stats : what the crawler knows and how far along the current week is
import { readGz, readJson, readPlayers, paths, SEASON_SECONDS, iso } from './lib.mjs';
const players = readPlayers(), clans = readGz(paths.clans, {}), groups = readGz(paths.groups, {}), meta = readJson(paths.meta, {});
const season = meta.season;
const by = {}; for (const p of Object.values(players)) by[p.l || 'unknown'] = (by[p.l || 'unknown'] || 0) + 1;
const logged = s => Object.values(players).filter(p => p.lt?.[s]).length;
const gs = s => Object.values(groups).filter(g => g.s === s);
console.log(`current season ${season} (${iso(season)})`);
console.log('players by league:', by);
console.log('clans:', Object.keys(clans).length, '| scanned:', Object.values(clans).filter(c => c.ts).length);
for (const s of [season, season - SEASON_SECONDS]) {
  const g = gs(s); const expected = g.reduce((n, x) => n + x.m.length, 0);
  console.log(`season ${s} (${iso(s)}): groups ${g.length}, players with logs ${logged(s)} / ${expected} in known groups`);
}
console.log('last run:', readJson(paths.lastRun, {}).finishedAt || 'never');
