// npm run bot-lists -- [--season recent|latest|all|<seasonId>]
// Runs AFTER `npm run analyze`. Publishes ONE small json per league that a Discord bot can read and compare a player against, no website needed:
//
//   data/stats/<season>/bot/index.json           leagues, metric definitions, thresholds, how to compare (read this first)
//   data/stats/<season>/bot/<league>.json         benchmarks (101 quantiles per metric), top boards (attack / defense / group) of the league
//   data/stats/<season>/bot/<league>-groups.json  EVERY ranked group of the league with its strength + results (rank = position, 1 = hardest)
//
// Everything is computed straight from weeks/<season>/groups/*.json.gz, so it does not depend on the shard / rank files of analyze.
//
// Why a separate step: the ranked boards of analyze / leaderboard.mjs need 10 attacks AND 10 defenses, and a player in Dragon / Electro never has
// 10 defenses, so those leagues had no defense board at all. Here the minimum is relative to the league: half of the most battles anybody in the
// league made this week (at least 3, at most 10), once for attacks and once for defenses. The numbers used are written into every file.
//
// Group strength = mean league trophies of the group's members (tie-break: mean town hall), same definition as leaderboard.mjs, so ranks agree.
// Everything inside one group is zero-sum, so a group's 3-star rate is both "how well its members attack" and "how badly they defend".
import fs from 'node:fs';
import path from 'node:path';
import { env, DEFAULT_LEAGUES, DATA_DIR, paths, readGz, readJson, writeJson, iso } from './lib.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const want = opt('season', 'recent');
const TOP = Number(env.BOT_TOP || 50);
const MIN_GROUP = 90;                 // a group needs this many members with known trophies to be ranked
const MIN_TH = 7;
const MIN_FLOOR = 3, MIN_CAP = 10;    // league-relative minimum battles: half of the league's maximum, between these two numbers

const ANALYZE_LIST = String(env.ANALYZE_LEAGUES || DEFAULT_LEAGUES).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const analyzeLeague = l => !!l && (ANALYZE_LIST.includes('all') || ANALYZE_LIST.includes(String(l).toLowerCase()));
const cap = s => s.replace(/\b\w/g, c => c.toUpperCase());
const leagueId = c => ({ L1: 103, L2: 102, L3: 101 })[c] || +((/(\d+)$/.exec(c || '') || [])[1]) || 0;
const leagueName = c => (c === 'L1' ? 'Legend League I' : c === 'L2' ? 'Legend League II' : c === 'L3' ? 'Legend League III' : /^(.*)-(\d+)$/.test(c) ? c.replace(/^(.*)-(\d+)$/, (_, n, k) => cap(n.replace(/-/g, ' ')) + ' League ' + k) : cap(c.replace(/-/g, ' ')) + ' League');
const cleanName = (s, fb) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, '').replace(/\s+/g, ' ').trim() || fb;
const rd = (v, d) => { const f = 10 ** d; return Math.round(v * f) / f; };
function wilson(k, n) { // lower bound of the 95% Wilson interval: a rate that accounts for sample size
  if (!n) return 0;
  const z = 1.96, p = k / n;
  return (p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / (1 + z * z / n);
}

// ---------- metrics ----------
// better: which direction wins. unit: how to read the number. The quantile table q has 101 values: q[k] = the value of the player at percentile k
// (q[0] = lowest, q[50] = median, q[100] = highest) among the league's QUALIFIED players of that side (attack / defense) or of all players (trophies).
const METRICS = {
  threeRate:    { side: 'attack',  better: 'high', unit: 'fraction', title: '3★ rate', desc: '3-star attacks / attacks (0.43 = 43%).', hist: [1001, 1000, 3] },
  avgStars:     { side: 'attack',  better: 'high', unit: 'stars', title: 'Average stars', desc: 'Stars per attack.', hist: [1501, 500, 3] },
  avgDestr:     { side: 'attack',  better: 'high', unit: 'percent', title: 'Average destruction', desc: 'Destruction % per attack (0-100).', hist: [1001, 10, 1] },
  offTr:        { side: 'attack',  better: 'high', unit: 'trophies', title: 'Offense trophies', desc: 'Trophies won attacking this week.', hist: [2048, 1, 0] },
  holdRate:     { side: 'defense', better: 'high', unit: 'fraction', title: 'Hold rate (0★ defenses)', desc: 'Defenses where the attacker got 0 stars / defenses.', hist: [1001, 1000, 3] },
  threeConc:    { side: 'defense', better: 'low',  unit: 'fraction', title: '3★ conceded', desc: 'Defenses lost with 3 stars / defenses.', hist: [1001, 1000, 3] },
  avgStarsConc: { side: 'defense', better: 'low',  unit: 'stars', title: 'Average stars conceded', desc: 'Stars the attackers got per defense.', hist: [1501, 500, 3] },
  avgDestrConc: { side: 'defense', better: 'low',  unit: 'percent', title: 'Average destruction conceded', desc: 'Destruction % per defense (0-100).', hist: [1001, 10, 1] },
  defTr:        { side: 'defense', better: 'high', unit: 'trophies', title: 'Defense trophies', desc: 'Trophies won defending this week.', hist: [2048, 1, 0] },
  trophies:     { side: 'all',     better: 'high', unit: 'trophies', title: 'League trophies', desc: 'Current league trophies (offense + defense).', hist: [8192, 1, 0] },
};
const GROUP_METRICS = {
  avgTr:     { better: 'high', unit: 'trophies', title: 'Group strength', desc: 'Mean league trophies of the group (higher = harder group).', hist: [8192, 1, 0] },
  threeRate: { better: 'high', unit: 'fraction', title: 'Group 3★ rate', desc: '3-star attacks / attacks inside the group (high = strong attackers or weak defenses).', hist: [1001, 1000, 3] },
  avgStars:  { better: 'high', unit: 'stars', title: 'Group average stars', desc: 'Stars per attack inside the group.', hist: [1501, 500, 3] },
};
class Hist {
  constructor([size, scale, digits]) { this.b = new Uint32Array(size); this.scale = scale; this.digits = digits; this.n = 0; this.sum = 0; }
  add(v) { if (!Number.isFinite(v)) return; this.b[Math.min(this.b.length - 1, Math.max(0, Math.round(v * this.scale)))]++; this.n++; this.sum += v; }
  out(info) {
    if (!this.n) return { ...info, n: 0, mean: null, q: null };
    const q = []; let acc = 0;
    for (let i = 0; i < this.b.length && q.length <= 100; i++) {
      acc += this.b[i];
      while (q.length <= 100 && acc >= Math.max(1, Math.ceil(this.n * q.length / 100))) q.push(rd(i / this.scale, this.digits));
    }
    return { ...info, n: this.n, mean: rd(this.sum / this.n, this.digits), q };
  }
}
const histsOf = defs => Object.fromEntries(Object.entries(defs).map(([k, m]) => [k, new Hist(m.hist)]));
const infoOf = m => ({ title: m.title, desc: m.desc, better: m.better, unit: m.unit, ...(m.side ? { side: m.side } : {}) });

// ---------- boards ----------
// score(p, lim) -> [primary, secondary] (bigger = better) or null when the player does not qualify for the board
const BOARDS = {
  attack:   { title: '3★ rate', desc: 'Best 3-star rate (95% Wilson lower bound, so small samples do not win).', score: (p, l) => (p.la >= l.minAtk ? [wilson(p.s3, p.la), p.la] : null) },
  stars:    { title: 'Average stars', desc: 'Most stars per attack.', score: (p, l) => (p.la >= l.minAtk ? [p.st / p.la, p.la] : null) },
  defense:  { title: 'Defense', desc: 'Fewest stars conceded per defense.', score: (p, l) => (p.ld >= l.minDef ? [-p.dst / p.ld, p.ld] : null) },
  hold:     { title: 'Hold rate', desc: 'Most 0-star defenses (95% Wilson lower bound).', score: (p, l) => (p.ld >= l.minDef ? [wilson(p.dz, p.ld), p.ld] : null) },
  trophies: { title: 'League trophies', desc: 'Most league trophies.', score: p => (p.tr > 0 ? [p.tr, p.la] : null) },
};
const better = (x, y) => (y.a - x.a || y.b - x.b || (x.tag < y.tag ? -1 : x.tag > y.tag ? 1 : 0)); // < 0 when x ranks above y
function offer(list, item, K) {
  if (list.length >= K && better(item, list[K - 1]) > 0) return;
  let lo = 0, hi = list.length;
  while (lo < hi) { const mid = (lo + hi) >> 1; if (better(list[mid], item) < 0) lo = mid + 1; else hi = mid; }
  list.splice(lo, 0, item); if (list.length > K) list.pop();
}
const rowOf = (pos, p) => ({
  r: pos, tag: p.tag, name: p.name, th: p.th, cn: p.cn, tr: p.tr,
  la: p.la, s3: p.s3, threeRate: p.la ? rd(p.s3 / p.la, 3) : null, avgStars: p.la ? rd(p.st / p.la, 2) : null, ot: p.ot,
  ld: p.ld, dz: p.dz, holdRate: p.ld ? rd(p.dz / p.ld, 3) : null, avgStarsConc: p.ld ? rd(p.dst / p.ld, 2) : null, dt: p.dt,
});

// ---------- data ----------
function seasonsToDo() {
  const dir = path.join(DATA_DIR, 'stats');
  const have = fs.existsSync(dir) ? fs.readdirSync(dir).filter(d => /^\d+$/.test(d) && fs.existsSync(path.join(dir, d, 'meta.json')) && fs.existsSync(path.join(paths.weeksDir, d, 'groups')) && !fs.existsSync(path.join(dir, d, 'archived.json'))).map(Number).sort((a, b) => a - b) : [];
  if (!have.length) { console.log(`no analysed weeks with raw data in ${dir} (archived weeks keep only their JSONs): nothing to do`); process.exit(0); }
  return want === 'all' ? have : want === 'recent' ? have.slice(-2) : [want === 'latest' ? have.at(-1) : Number(want)];
}
// calls visit(group, league, entries) for every group file whose league is analysed
function eachGroup(season, visit) {
  const dir = path.join(paths.weeksDir, String(season), 'groups');
  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json.gz'))) {
    const g = readGz(path.join(dir, file)); if (!g || !g.p) continue;
    const entries = Object.entries(g.p);
    const league = g.league || (entries.find(([, r]) => r.l) || [])[1]?.l || null;
    visit(g, league, entries);
  }
}

function processSeason(season) {
  const out = path.join(DATA_DIR, 'stats', String(season), 'bot');
  fs.rmSync(out, { recursive: true, force: true });

  // pass 1: the most battles anybody made per league -> league-relative minimums
  const mx = new Map();
  eachGroup(season, (g, league, entries) => {
    for (const [, r] of entries) {
      const l = r.l || league; if (!analyzeLeague(l) || !r.o) continue;
      const m = mx.get(l) || mx.set(l, { att: 0, def: 0 }).get(l);
      if (r.o[0] > m.att) m.att = r.o[0];
      if (r.d && r.d[0] > m.def) m.def = r.d[0];
    }
  });
  const minOf = m => Math.min(MIN_CAP, Math.max(MIN_FLOOR, Math.ceil(m / 2)));

  // pass 2: histograms, boards, groups
  const L = new Map();
  const lg = code => L.get(code) || L.set(code, {
    code, name: leagueName(code), lid: leagueId(code), players: 0, qa: 0, qd: 0,
    minAtk: minOf(mx.get(code)?.att || 0), minDef: minOf(mx.get(code)?.def || 0), maxAtk: mx.get(code)?.att || 0, maxDef: mx.get(code)?.def || 0,
    h: histsOf(METRICS), gh: histsOf(GROUP_METRICS), boards: Object.fromEntries(Object.keys(BOARDS).map(b => [b, []])), groups: [],
    tr: { offTr: new Map(), defTr: new Map() },   // trophy value -> players, EVERYONE who attacked / defended (no minimum)
  }).get(code);
  const seen = new Set();
  eachGroup(season, (g, league, entries) => {
    const trs = [], ths = [];
    let gla = 0, gs3 = 0, gst = 0, gLeague = null;
    for (const [tag, r] of entries) {
      const l = r.l || league; if (!analyzeLeague(l)) continue;
      gLeague ||= l;
      if (r.tr > 0) trs.push(r.tr);
      if (r.th >= MIN_TH) ths.push(r.th);
      if (r.o) { gla += r.o[0]; gs3 += r.o[1]; gst += 3 * r.o[1] + 2 * r.o[2] + r.o[3]; }
      if (seen.has(tag)) continue; seen.add(tag);
      const S = lg(l); S.players++;
      const o = r.o || [0, 0, 0, 0, 0, 0, 0], d = r.d || [0, 0, 0, 0, 0, 0, 0];
      const p = {
        tag, name: cleanName(r.n, tag), th: r.th || 0, cn: r.cn || null, tr: r.tr || 0,
        la: o[0], s3: o[1], st: 3 * o[1] + 2 * o[2] + o[3], pct: o[5], ot: o[6],
        ld: d[0], d3: d[1], dz: d[4], dst: 3 * d[1] + 2 * d[2] + d[3], dpct: d[5], dt: d[6],
      };
      if (p.tr > 0) S.h.trophies.add(p.tr);
      if (p.la > 0) S.tr.offTr.set(p.ot, (S.tr.offTr.get(p.ot) || 0) + 1);
      if (p.ld > 0) S.tr.defTr.set(p.dt, (S.tr.defTr.get(p.dt) || 0) + 1);
      if (r.o && p.la >= S.minAtk) {
        S.qa++;
        S.h.threeRate.add(p.s3 / p.la); S.h.avgStars.add(p.st / p.la); S.h.avgDestr.add(p.pct / p.la); S.h.offTr.add(p.ot);
      }
      if (r.d && p.ld >= S.minDef) {
        S.qd++;
        S.h.holdRate.add(p.dz / p.ld); S.h.threeConc.add(p.d3 / p.ld); S.h.avgStarsConc.add(p.dst / p.ld); S.h.avgDestrConc.add(p.dpct / p.ld); S.h.defTr.add(p.dt);
      }
      if (r.o) for (const [b, B] of Object.entries(BOARDS)) { const s = B.score(p, S); if (s) offer(S.boards[b], { a: s[0], b: s[1], tag, p }, TOP); }
    }
    if (!gLeague) return;
    trs.sort((a, b) => a - b);
    const S = lg(gLeague);
    const row = [g.group, trs.length, trs.length ? rd(trs.reduce((a, b) => a + b, 0) / trs.length, 1) : 0, trs.length ? trs.at(-1) : 0,
      ths.length ? rd(ths.reduce((a, b) => a + b, 0) / ths.length, 2) : 0, gla ? rd(gs3 / gla, 3) : null, gla ? rd(gst / gla, 3) : null, gla];
    S.groups.push(row);
  });

  // write per league
  const GROUP_COLS = ['id', 'members', 'avgTr', 'maxTr', 'avgTh', 'threeRate', 'avgStars', 'attacks'];
  const index = [];
  for (const S of [...L.values()].sort((a, b) => b.lid - a.lid)) {
    const ranked = S.groups.filter(g => g[1] >= MIN_GROUP).sort((a, b) => b[2] - a[2] || b[4] - a[4] || (a[0] < b[0] ? -1 : 1));
    for (const g of ranked) { if (g[5] !== null) { S.gh.threeRate.add(g[5]); S.gh.avgStars.add(g[6]); } S.gh.avgTr.add(g[2]); }
    const groupRow = (pos, g) => Object.fromEntries([['r', pos], ...GROUP_COLS.map((c, i) => [c, g[i]])]);
    const boards = {};
    for (const [b, B] of Object.entries(BOARDS)) boards[b] = { title: B.title, desc: B.desc, rows: S.boards[b].map((x, i) => rowOf(i + 1, x.p)) };
    const benchmarks = Object.fromEntries(Object.entries(METRICS).map(([k, m]) => [k, S.h[k].out(infoOf(m))]));
    const groupBench = Object.fromEntries(Object.entries(GROUP_METRICS).map(([k, m]) => [k, S.gh[k].out(infoOf(m))]));
    const file = `${S.code}.json`, gfile = `${S.code}-groups.json`;
    writeJson(path.join(out, file), {
      schema: 1, season, league: S.code, name: S.name, generatedAt: new Date().toISOString(),
      players: S.players, qualified: { attack: S.qa, defense: S.qd },
      thresholds: { minAttacks: S.minAtk, minDefenses: S.minDef, maxAttacks: S.maxAtk, maxDefenses: S.maxDef },
      benchmarks,
      // [trophies, players] pairs, best first: places a player the crawler has not seen next to the players with the closest totals
      trophyRanks: Object.fromEntries(Object.entries(S.tr).map(([k, m]) => [k, [...m].sort((a, b) => b[0] - a[0])])),
      boards,
      groups: {
        total: ranked.length, minMembers: MIN_GROUP, benchmarks: groupBench, file: gfile,
        hardest: ranked.slice(0, TOP).map((g, i) => groupRow(i + 1, g)),
        easiest: ranked.slice(-TOP).reverse().map((g, i) => groupRow(ranked.length - i, g)),
      },
    });
    writeJson(path.join(out, gfile), { schema: 1, season, league: S.code, minMembers: MIN_GROUP, cols: GROUP_COLS, total: ranked.length, rows: ranked });
    index.push({ code: S.code, name: S.name, lid: S.lid, players: S.players, qualifiedAttack: S.qa, qualifiedDefense: S.qd, groups: ranked.length, minAttacks: S.minAtk, minDefenses: S.minDef, file, groupsFile: gfile });
  }
  const meta = readJson(path.join(DATA_DIR, 'stats', String(season), 'meta.json'), {}) || {};
  writeJson(path.join(out, 'index.json'), {
    schema: 1, season, weekStart: iso(season), final: !!meta.final, generatedAt: new Date().toISOString(), top: TOP,
    leagues: index,
    metrics: Object.fromEntries(Object.entries(METRICS).map(([k, m]) => [k, infoOf(m)])),
    groupMetrics: Object.fromEntries(Object.entries(GROUP_METRICS).map(([k, m]) => [k, infoOf(m)])),
    boards: Object.fromEntries(Object.entries(BOARDS).map(([k, B]) => [k, { title: B.title, desc: B.desc }])),
    howToCompare: 'For a metric, benchmarks[metric].q is ascending (q[0] lowest, q[50] median, q[100] highest) over the qualified players of the league. share = how many q[k] are <= the value, divided by 100; "you beat" = share when better is "high", 1 - share when better is "low". The group of a player is in players/<last 2 tag characters>.json.gz (field group.id); look it up in <league>-groups.json (rank 1 = hardest).',
    note: 'Minimum battles are league-relative (thresholds.minAttacks / minDefenses): half of the most battles anybody in the league made, at least 3, at most 10. Early in a week they are low and the numbers still move.',
  });
  console.log(`[bot-lists] ${season}: ${[...L.values()].map(S => `${S.code} ${S.players} players / ${S.qa} att / ${S.qd} def / ${S.groups.length} groups`).join('; ')} -> ${out}`);
}

for (const s of seasonsToDo()) processSeason(s);
