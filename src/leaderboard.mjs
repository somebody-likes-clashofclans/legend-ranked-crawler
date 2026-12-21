// npm run leaderboard -- [--season recent|latest|all|<seasonId>]
// Runs AFTER `npm run analyze`: it reads data/stats/<season>/players/*.json.gz (every player's record + the ranks analyze already computed) and
// data/weeks/<season>/groups/*.json.gz, and adds what a player-lookup site needs:
//
//   data/stats/<season>/leaderboards/index.json            scopes, metrics, definitions, totals (the site reads this first)
//   data/stats/<season>/leaderboards/<scope>/<metric>.json  top LEADERBOARD_TOP (default 500) qualified players of one metric in one scope
//       scope  = all | <league code, e.g. L2, electro-33> | th<N>
//       metric = attack stars most3 defense zero offtr deftr global
//   data/stats/<season>/boards/index.json                   one full league board per town hall: which th<N> boards exist and how many players each has
//   data/stats/<season>/boards/th<N>.json.gz                the top BOARD_TOP (10,000) analysed players of town hall N, already sorted: higher league first, then trophies.
//                                                           { schema, season, th, generatedAt, total (rows kept), all (players analysed), top, cols, leagues: { code: name }, rows: [[tag, name, trophies, leagueCode, attacks, defenses, clan], ...] }
//                                                           This is what the website's town hall leaderboard pages read.
//   data/stats/<season>/leaderboards/<league>/groups.json   hardest and easiest ranked groups of the league (group difficulty)
//   data/stats/<season>/names/<key>.json.gz                 name search index: players whose name starts with the 2-character key
//   data/stats/<season>/players/<xx>.json.gz                the SAME player files, with a `group` field added to every record:
//                                                           { id, n, pos, avgTr, medTr, maxTr, avgTh, rank: [position, total] }  (rank 1 = hardest group of the league)
//
// Group difficulty = how strong the 100 players in a group are: the mean league trophies of its members (tie-break: mean town hall). Only groups with at
// least MIN_GROUP members are ranked, per league (trophies of different leagues are not comparable). During the week trophies move, so the value is a
// live strength estimate; it is final once the week is final.
import fs from 'node:fs';
import path from 'node:path';
import { env, DEFAULT_LEAGUES, DATA_DIR, paths, readGz, writeGz, writeJson } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const want = opt('season', 'recent');
const TOP = Number(env.LEADERBOARD_TOP || 500);
const BOARD_TOP = Number(env.BOARD_TOP || 10000);   // players kept on each town hall board (every town hall, TH18 and TH19 included)
const MIN_GROUP = 90;        // a group needs this many members with known trophies to be ranked for difficulty
const MIN_TH = 7;            // same town hall floor as analyze.mjs
const METRICS = ['attack', 'stars', 'most3', 'defense', 'zero', 'offtr', 'deftr', 'global'];
const METRIC_INFO = {
  attack: { title: '3★ rate', desc: '3-star rate of attacks (lower bound of the 95% Wilson interval, so small samples do not win). Minimum 10 attacks.' },
  stars: { title: 'Average stars', desc: 'Average stars per attack. Minimum 10 attacks.' },
  most3: { title: 'Most 3★ attacks', desc: 'Number of 3-star attacks.' },
  defense: { title: 'Defense', desc: 'Lowest average stars conceded per defense. Minimum 10 defenses.' },
  zero: { title: 'Most 0★ defenses', desc: 'Number of defenses the attacker got nothing from.' },
  offtr: { title: 'Offense trophies', desc: 'Trophies won attacking this week.' },
  deftr: { title: 'Defense trophies', desc: 'Trophies won defending this week.' },
  global: { title: 'League trophies', desc: 'Current league trophies (offense + defense). In the "all" and town hall scopes a higher league always ranks first.' },
};

// Leagues in the analysis: the same ANALYZE_LEAGUES filter analyze.mjs uses.
const ANALYZE_LIST = String(env.ANALYZE_LEAGUES || DEFAULT_LEAGUES).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const analyzeLeague = l => !l || ANALYZE_LIST.includes('all') || ANALYZE_LIST.includes(String(l).toLowerCase());
const leagueId = c => ({ L1: 103, L2: 102, L3: 101 })[c] || +((/(\d+)$/.exec(c || '') || [])[1]) || 0;
const r1 = v => Math.round(v * 10) / 10, r2 = v => Math.round(v * 100) / 100;

// Name search key: the first two letters/digits of the lower-cased name without accents, spaces and symbols. Latin letters and digits stand for themselves,
// every other character for its Unicode block of 256 ('u4f' = CJK). KEEP IN SYNC with nameKey() in docs/leaderboard.html.
export function nameNorm(name) { return String(name || '').toLowerCase().normalize('NFKD').replace(/[^\p{L}\p{N}]/gu, ''); }
const tok = ch => (ch === undefined ? '_' : /[a-z0-9]/.test(ch) ? ch : 'u' + (ch.codePointAt(0) >> 8).toString(16));
export function nameKey(name) { const c = [...nameNorm(name)]; return tok(c[0]) + '-' + tok(c[1]); }

function seasonsToDo() {
  const dir = path.join(DATA_DIR, 'stats');
  const have = fs.existsSync(dir) ? fs.readdirSync(dir).filter(d => /^\d+$/.test(d) && fs.existsSync(path.join(dir, d, 'players'))).map(Number).sort() : [];
  if (!have.length) { console.log(`no weeks with per-player stats in ${dir} (archived weeks keep only their summary JSONs): nothing to do`); process.exit(0); }
  return want === 'all' ? have : want === 'recent' ? have.slice(-2) : [want === 'latest' ? have.at(-1) : Number(want)];
}

// ---------- pass 1: groups -> difficulty ----------
function readGroups(season) {
  const dir = path.join(paths.weeksDir, String(season), 'groups');
  const groups = [];                 // { id, league, n, avgTr, medTr, maxTr, avgTh, thKnown }
  const memberOf = new Map();        // tag -> groupIndex * 128 + position in group
  if (!fs.existsSync(dir)) return { groups, memberOf };
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json.gz'))) {
    const g = readGz(path.join(dir, file)); if (!g || !analyzeLeague(g.league) || !g.p) continue;
    const entries = Object.entries(g.p);
    const league = g.league || (entries.find(([, r]) => r.l) || [])[1]?.l || null;
    const trs = [], ths = [];
    for (const [, r] of entries) { if (r.tr > 0) trs.push(r.tr); if (r.th >= MIN_TH) ths.push(r.th); }
    const gi = groups.length;
    trs.sort((a, b) => a - b);
    groups.push({
      id: g.group, league, n: trs.length,
      avgTr: trs.length ? r1(trs.reduce((a, b) => a + b, 0) / trs.length) : 0, medTr: trs.length ? trs[trs.length >> 1] : 0, maxTr: trs.length ? trs.at(-1) : 0,
      avgTh: ths.length ? r2(ths.reduce((a, b) => a + b, 0) / ths.length) : 0, thKnown: ths.length,
    });
    for (const [tag, r] of entries) if (!memberOf.has(tag)) memberOf.set(tag, gi * 128 + Math.min(127, r.r || 0));
  }
  return { groups, memberOf };
}
// per league: groups sorted hardest first; g.rank = [position, total]
function rankGroups(groups) {
  const byLeague = new Map();
  groups.forEach((g, i) => { if (g.league && g.n >= MIN_GROUP) (byLeague.get(g.league) || byLeague.set(g.league, []).get(g.league)).push(i); });
  const sorted = new Map();
  for (const [lg, idx] of byLeague) {
    idx.sort((a, b) => groups[b].avgTr - groups[a].avgTr || groups[b].avgTh - groups[a].avgTh || (groups[a].id < groups[b].id ? -1 : 1));
    idx.forEach((gi, k) => { groups[gi].rank = [k + 1, idx.length]; });
    sorted.set(lg, idx);
  }
  return sorted;
}

// ---------- pass 2: player shards -> leaderboards, names, group field ----------
const scopesOf = rec => {
  const out = [];
  if (rec.rank?.all) out.push(['all', rec.rank.all]);
  if (rec.l && rec.rank?.league) out.push([rec.l, rec.rank.league]);
  if (rec.th >= MIN_TH && rec.rank?.th) out.push(['th' + rec.th, rec.rank.th]);
  return out;
};
const rowOf = (pos, rec) => ({ r: pos, tag: rec.tag, name: rec.name, th: rec.th || 0, lg: rec.l || null, cn: rec.cn || null, na: rec.na, nd: rec.nd, la: rec.la, ld: rec.ld,
  st: rec.st, s3: rec.s3, dst: rec.dst, dz: rec.dz, ot: rec.ot, dt: rec.dt, tr: rec.tr, army: rec.strategy || null });

function processSeason(season) {
  const out = path.join(DATA_DIR, 'stats', String(season));
  const lbDir = path.join(out, 'leaderboards');
  fs.rmSync(lbDir, { recursive: true, force: true }); fs.rmSync(path.join(out, 'names'), { recursive: true, force: true }); fs.rmSync(path.join(out, 'boards'), { recursive: true, force: true });
  const { groups, memberOf } = readGroups(season);
  const sortedGroups = rankGroups(groups);
  console.log(`[leaderboard] ${season}: ${groups.length} groups (${[...sortedGroups].map(([l, a]) => `${l} ${a.length}`).join(', ')})`);

  const lists = new Map();           // "scope|metric" -> { total, rows: [[pos, row]] }
  const names = new Map();           // name key -> entries
  const leagues = new Map();         // league code -> { name, lid, players }
  const boards = new Map();          // town hall -> [[tag, name, trophies, league code, attacks, defenses, clan]]  (every analysed player, see boards/th<N>.json.gz)
  const boardLeagues = {};           // league code -> display name, for the leagues that appear on a board
  let players = 0, withGroup = 0;
  const pdir = path.join(out, 'players');
  for (const f of fs.readdirSync(pdir).filter(f => f.endsWith('.json.gz'))) {
    const file = path.join(pdir, f), shard = readGz(file, null); if (!shard) continue;
    for (const [tag, rec] of Object.entries(shard)) {
      players++;
      rec.tag ||= tag;
      const m = memberOf.get(tag);
      if (m !== undefined) {
        const g = groups[m >> 7]; withGroup++;
        rec.group = { id: g.id, n: g.n, pos: m & 127 || null, avgTr: g.avgTr, medTr: g.medTr, maxTr: g.maxTr, avgTh: g.avgTh, rank: g.rank || null };
      } else delete rec.group;
      for (const [scope, ranks] of scopesOf(rec)) for (const metric of METRICS) {
        const r = ranks[metric];
        if (!r || r[2] !== 1 || r[0] > TOP) continue;
        const key = scope + '|' + metric;
        const L = lists.get(key) || lists.set(key, { total: r[1], rows: [] }).get(key);
        L.rows.push(rowOf(r[0], rec));
      }
      if (rec.l && rec.th >= MIN_TH && analyzeLeague(rec.l)) {
        (boards.get(rec.th) || boards.set(rec.th, []).get(rec.th)).push([tag, rec.name, rec.tr || 0, rec.l, rec.na || 0, rec.nd || 0, rec.cn || null]);
        boardLeagues[rec.l] ||= rec.ln || rec.l;
      }
      if (rec.l) {
        const k = nameKey(rec.name);
        (names.get(k) || names.set(k, []).get(k)).push([rec.name, tag, rec.l, rec.th || 0, rec.tr || 0]);
        const e = leagues.get(rec.l) || leagues.set(rec.l, { code: rec.l, name: rec.ln, lid: leagueId(rec.l), players: 0 }).get(rec.l); e.players++;
      }
    }
    writeGz(file, shard);   // same file, `group` added
  }

  // leaderboards
  const scopes = {};
  for (const [key, L] of lists) {
    const [scope, metric] = key.split('|');
    L.rows.sort((a, b) => a.r - b.r || (a.tag < b.tag ? -1 : 1));
    writeJson(path.join(lbDir, scope, `${metric}.json`), { schema: 1, season, scope, metric, total: L.total, top: TOP, rows: L.rows });
    (scopes[scope] ||= { metrics: [] }).metrics.push(metric);
  }
  // one full board per town hall: higher league first, then trophies (the website pages through it and searches it)
  const bdir = path.join(out, 'boards'), bnow = new Date().toISOString(), BOARD_COLS = ['tag', 'name', 'trophies', 'league', 'attacks', 'defenses', 'clan'], boardScopes = {};
  for (const [th, rows] of boards) {
    rows.sort((a, b) => leagueId(b[3]) - leagueId(a[3]) || b[2] - a[2] || (a[0] < b[0] ? -1 : 1));
    const all = rows.length; rows.length = Math.min(all, BOARD_TOP);
    const used = {}; for (const r of rows) used[r[3]] = boardLeagues[r[3]];
    writeGz(path.join(bdir, 'th' + th + '.json.gz'), { schema: 1, season, th, generatedAt: bnow, total: rows.length, all, top: BOARD_TOP, cols: BOARD_COLS, leagues: used, rows });
    boardScopes['th' + th] = rows.length;
  }
  if (boards.size) writeJson(path.join(bdir, 'index.json'), { schema: 1, season, generatedAt: bnow, cols: BOARD_COLS, scopes: boardScopes });
  // group difficulty per league
  const slim = (g, i) => ({ r: g.rank[0], id: g.id, n: g.n, avgTr: g.avgTr, medTr: g.medTr, maxTr: g.maxTr, avgTh: g.avgTh, thKnown: g.thKnown });
  for (const [lg, idx] of sortedGroups) {
    const hardest = idx.slice(0, TOP).map(gi => slim(groups[gi])), easiest = idx.slice(-TOP).reverse().map(gi => slim(groups[gi]));
    writeJson(path.join(lbDir, lg, 'groups.json'), { schema: 1, season, league: lg, total: idx.length, top: TOP, hardest, easiest });
    (scopes[lg] ||= { metrics: [] }).groups = idx.length;
  }
  for (const s of Object.values(scopes)) s.metrics.sort((a, b) => METRICS.indexOf(a) - METRICS.indexOf(b));
  writeJson(path.join(lbDir, 'index.json'), {
    schema: 1, season, generatedAt: new Date().toISOString(), top: TOP, players, playersWithGroup: withGroup, metrics: METRIC_INFO, scopes,
    leagues: [...leagues.values()].sort((a, b) => b.lid - a.lid),
    groupDifficulty: `Mean league trophies of the group's members (tie-break: mean town hall). Rank 1 = hardest group of the league; only groups with at least ${MIN_GROUP} members are ranked. A live estimate until the week is final.`,
    nameSearch: 'names/<key>.json.gz holds [name, tag, league, townHall, trophies] of every player whose normalised name starts with the 2-character key (see nameKey()).',
  });
  // name index
  for (const [k, arr] of names) {
    arr.sort((a, b) => leagueId(b[2]) - leagueId(a[2]) || b[4] - a[4] || (a[1] < b[1] ? -1 : 1));
    writeGz(path.join(out, 'names', `${k}.json.gz`), arr);
  }
  console.log(`[leaderboard] ${season}: ${players} players, ${lists.size} leaderboards, ${boards.size} town hall boards, ${names.size} name buckets -> ${lbDir}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === path.resolve(new URL(import.meta.url).pathname)) for (const s of seasonsToDo()) processSeason(s);
