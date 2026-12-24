// npm run analyze -- [--season latest|recent|all|<seasonId>] [--src vendor]
// Turns weeks/<season>/groups/*.json.gz into the same kind of stats coc-leaderboard's analyze-ranked.js produces:
//   data/stats/<season>/
//     report.md                 readable summary: star split, town hall mix, top offense / defense, armies, heroes, strategies ...
//     meta.json, summary.json   definitions + the G totals of every scope
//     scopes/<scope>.json       G totals, leagues, town hall mix, top-10 lists          (scope = all | <league code, e.g. L2 / electro-33> | th<N>)
//     armies/<scope>.json       army groups (+ variants), heroes + equipment, openers, strategies (+ top performers), Dragon Duke,
//                               siege, troop / spell / pet / equipment usage
//     players/<xx>.json.gz      one file per last two characters of the tag: full record + ranks (all / town hall / league)
//   data/stats/current.json     pointer to the newest analysed season
// Armies are decoded with the website's own armyids.js / army.js / stats.js (vendor/, refreshed by `npm run sync-site`).
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import crypto from 'node:crypto';
import { env, DEFAULT_LEAGUES, DATA_DIR, paths, readGz, readJson, writeJson, writeGz, iso, SEASON_SECONDS, isArchived } from './lib.mjs';
import { CLASSIFIER_PATCH } from './classifier-patch.mjs';
import { publishPromotions } from './promotions.mjs';

const args = process.argv.slice(2);
const opt = (n, d) => { const i = args.indexOf('--' + n); return i >= 0 ? args[i + 1] : d; };
const want = opt('season', 'latest');
const SRC = opt('src', env.SITE_DIR || 'vendor');

const SCHEMA = 1;
const MIN_ATK = 10, MIN_DEF = 10, TOP_N = 10, MIN_TH = 7, MAX_TH = 99;
const MAX_GROUPS = 100, MAX_BEST_GROUPS = 40, MAX_VARIANTS = 10, STRAT_SHOW = 12, STRAT_ROWS = 10, MIN_STRAT_ATK = 10;
// Stats / dashboard cover the same leagues the crawler targets by default (Dragon 28-30, Electro 31-33, Legend II/III); ANALYZE_LEAGUES overrides it (e.g. L1,L2,L3 or ALL).
// Cutoff (promote / demote) numbers exist for the leagues listed in ZONE_PCT below (Legend II / III, Electro, Dragon).
const ANALYZE_LIST = String(env.ANALYZE_LEAGUES || DEFAULT_LEAGUES).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const analyzeLeague = l => !l || ANALYZE_LIST.includes('all') || ANALYZE_LIST.includes(String(l).toLowerCase());
// Ordering (higher league first) and display name for any league code: Legend I/II/III (L1-L3) sit above every numbered league ('electro-33' = 33, 'dragon-28' = 28).
const cap = s => s.replace(/\b\w/g, c => c.toUpperCase());
const leagueId = c => ({ L1: 103, L2: 102, L3: 101 })[c] || +((/(\d+)$/.exec(c || '') || [])[1]) || 0;
const leagueName = c => (!c ? null : c === 'L1' ? 'Legend League I' : c === 'L2' ? 'Legend League II' : c === 'L3' ? 'Legend League III' : /^(.*)-(\d+)$/.test(c) ? c.replace(/^(.*)-(\d+)$/, (_, n, k) => cap(n.replace(/-/g, ' ')) + ' League ' + k) : cap(c.replace(/-/g, ' ')) + ' League');
const isLeagueScope = k => k !== 'all' && !/^th\d+$/.test(k);

// ---------- helpers ----------
const sha1 = b => crypto.createHash('sha1').update(b).digest('hex');
const cleanName = (s, fb) => String(s ?? '').replace(/[\p{Cc}\p{Cf}\p{Co}\p{Cn}\p{Cs}]/gu, '').replace(/\s+/g, ' ').trim() || fb;
function wilson(k, n) { // lower bound of the 95% Wilson interval: a 3-star rate that accounts for sample size
  if (!n) return 0;
  const z = 1.96, p = k / n;
  return (p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / (1 + z * z / n);
}
const r2 = v => Math.round(v * 100) / 100, r6 = v => Math.round(v * 1e6) / 1e6;
const pct = (a, b) => (b ? +(100 * a / b).toFixed(1) : 0);

// ---------- promotion / demotion cutoffs ----------
// Every tournament group has 100 players: the top promote% go up, the bottom demote% go down (same numbers as the bot's ranked_leagues.json).
//   promotion cutoff = trophies of the LAST promoted spot (what you need to promote)
//   demotion cutoff  = trophies of the LAST SAFE spot (what you need to stay out of the demotion zone)
// Only full groups with every player's trophies known are counted, so a half-crawled group can't skew the numbers.
// Dragon / Electro percentages come from the bot's ranked_leagues.json (Supercell support + wiki table). The 'all' scope stays Legend II + III only,
// because trophy cutoffs of different league tiers can't be averaged together.
const ZONE_PCT = {
  L2: { promote: 3, demote: 15 }, L3: { promote: 5, demote: 15 },
  'electro-33': { promote: 15, demote: 15 }, 'electro-32': { promote: 20, demote: 20 }, 'electro-31': { promote: 20, demote: 20 },
  'dragon-30': { promote: 20, demote: 20 }, 'dragon-29': { promote: 20, demote: 20 }, 'dragon-28': { promote: 25, demote: 20 },
};
const LEGEND_LEAGUES = new Set(['L2', 'L3']);
const GROUP_SIZE = 100;
const mkCutSide = () => ({ n: 0, sum: 0, min: Infinity, max: -Infinity });
const mkCut = () => ({ groups: 0, promote: mkCutSide(), demote: mkCutSide() });
const addCut = (s, v) => { s.n++; s.sum += v; if (v < s.min) s.min = v; if (v > s.max) s.max = v; };
/** Adds one group's cutoffs to the league's accumulator and to the combined one. */
function noteGroupCutoffs(cuts, g) {
  const zone = ZONE_PCT[g.league];
  const tr = Object.values(g.p || {}).map(r => r.tr || 0);
  if (!zone || tr.length < GROUP_SIZE || tr.some(t => t <= 0)) return;
  tr.sort((a, b) => b - a);
  const spots = Math.round(zone.promote / 100 * tr.length), down = Math.round(zone.demote / 100 * tr.length);
  for (const c of [cuts[g.league] ||= mkCut(), LEGEND_LEAGUES.has(g.league) ? cuts.all : null]) {
    if (!c) continue;
    c.groups++;
    if (spots > 0) addCut(c.promote, tr[spots - 1]);
    if (down > 0) addCut(c.demote, tr[tr.length - down - 1]);
  }
}
const finishSide = (s, extra = {}) => (s.n ? { ...extra, min: s.min, max: s.max, avg: r2(s.sum / s.n) } : null);
function finishCuts(cuts, scope) {
  const c = cuts[scope]; if (!c || !c.groups) return undefined;
  const z = ZONE_PCT[scope]; // undefined for the combined scope, whose two leagues have different zone sizes
  const spots = (pctOf) => (z ? { pct: pctOf, spots: Math.round(pctOf / 100 * GROUP_SIZE) } : {});
  return { groups: c.groups, promote: finishSide(c.promote, spots(z?.promote)), demote: finishSide(c.demote, spots(z?.demote)) };
}

// ---------- the website's own army decoder ----------
function loadSite(dir) {
  const names = ['armyids.js', 'army.js', 'stats.js'];
  const files = names.map(n => path.join(dir, n));
  const miss = files.filter(f => !fs.existsSync(f));
  if (miss.length) throw new Error(`army decoder files missing: ${miss.join(', ')} (expected in ${dir}; run "npm run sync-site" or set SITE_DIR)`);
  const stub = () => new Proxy(function () {}, { get: (t, k) => (k === Symbol.toPrimitive ? () => 0 : stub()), apply: () => stub(), construct: () => stub(), set: () => true });
  const ctx = vm.createContext({ console, document: stub(), window: stub(), navigator: stub(), location: stub(), localStorage: stub(), sessionStorage: stub(), innerWidth: 1000, setTimeout, clearTimeout, URL });
  for (const f of files) vm.runInContext(fs.readFileSync(f, 'utf8'), ctx, { filename: f, timeout: 10000 });
  vm.runInContext(CLASSIFIER_PATCH, ctx, { filename: 'classifier-patch.mjs', timeout: 10000 });
  // Equipment the website's table doesn't know yet (vendor/ is re-synced from the site, so they are added here, only when still missing):
  // 61 Portal Pendant (Minion Prince), 63 Blizzard Axe (Barbarian King, the first Legendary equipment, Craft Event from 9 Dec 2026).
  vm.runInContext("(function () { const eq = ARMY_IDS && ARMY_IDS.equip; if (!eq) return; if (!eq[61]) eq[61] = ['Portal Pendant', 'equipment/portal_pendant.webp']; if (!eq[63]) eq[63] = ['Blizzard Axe', 'equipment/blizzard_axe.webp']; })();", ctx);
  const api = vm.runInContext('({ canonCode, infoOf, tallyArmyStats, noteStratPlayer, ARMY_IDS, topCode, OPENER_PARTS, partIcon })', ctx);
  return { ...api, hash: sha1(Buffer.concat(files.map(f => fs.readFileSync(f)))) };
}
const ckRel = p => String(p || '').replace(/^https?:\/\/assets\.clashk\.ing\//, '').replace(/^\/+/, '');
function openerIconPaths(SITE, raw, code) {
  let inf = null; try { inf = code ? SITE.infoOf(code) : null; } catch { inf = null; }
  const petOf = hero => inf?.heroes.find(h => h.name === hero)?.pet || null;
  const out = [];
  for (const [cat, name0] of SITE.OPENER_PARTS[raw] || []) {
    let name = name0;
    if (name0 === '@duke') name = petOf('Dragon Duke'); else if (name0 === '@queen') name = petOf('Archer Queen'); else if (name0 === '@rc') name = petOf('Royal Champion');
    else if (name0 === '@revenge') name = inf?.heroes.find(h => h.name === 'Dragon Duke')?.equip.find(g => /revenge/i.test(g)) || null;
    if (!name) continue;
    let icon = ''; try { icon = SITE.partIcon(cat, name); } catch {}
    if (icon) out.push(ckRel(icon));
  }
  return out;
}

// ---------- accumulators ----------
// Hit rate = 3-star rate. The distribution only counts players who made at least half of the battles available in their league (lower leagues
// have fewer, so a fixed minimum left them empty): 20 five-percent buckets (0-4.9% ... 95-99.9%) plus b[20] = exactly 100%.
// min / mixed are filled in after all players are read (see "hit rate distribution" in processSeason).
// maxAtt = the most attacks any counted player made. Below 20 attacks a rate of 95-99.9% is impossible (19/20 is the first one), so b[19] stays empty:
// readers should merge b[18] + b[19] into one "90-99%" bar when maxAtt < 20.
const mkHit = () => ({ min: 0, mixed: false, n: 0, perfect: 0, maxAtt: 0, b: new Array(21).fill(0), t: [] });
// t[k] = number of counted players with exactly k 3-star attacks. With only 14-18 battles a week the percent buckets are lumpy (every rate is a multiple of 1/n),
// so Dragon / Electro readers should plot t instead (t.length - 1 <= maxAtt).
const mkG = () => ({ tracked: 0, players: 0, active: 0, attGame: 0, defGame: 0, att: 0, st: 0, s3: 0, pct: 0, def: 0, dst: 0, dpct: 0, ot: 0, dt: 0, complete: 0, astars: [0, 0, 0, 0], dstars: [0, 0, 0, 0] });
const mkScope = () => ({
  G: mkG(), hit: mkHit(), withCode: 0, noCode: 0, groups: new Map(), siege: new Map(), noSiege: { n: 0, p: 0, st: 0, s3: 0, pct: 0 }, leagues: new Map(), thMix: new Map(),
  hero: new Map(), opener: new Map(), strat: new Map(),                 // filled by the site's tallyArmyStats / noteStratPlayer
  duke: [0, 1].map(() => ({ n: 0, p: 0, st: 0, s3: 0, pct: 0 })),
  comp: { troop: new Map(), spell: new Map(), pet: new Map(), equip: new Map() },
});
const cnt = (m, k, w, st, s3, pc) => { let c = m.get(k); if (!c) m.set(k, (c = { n: 0, p: 0, st: 0, s3: 0, pct: 0 })); c.n += w; c.p++; c.st += st; c.s3 += s3; c.pct += pc; };

// ---------- ranking (same metrics as coc-leaderboard, minus "fastest": the league-group log has no durations) ----------
// has = player has the data at all, qual = enough games to be ranked officially, cmp = better first. Unqualified players still get a
// position (where they would land) flagged q = 0.
const METRICS = {
  global:  { has: r => r.hasLg, qual: r => r.hasLg, cmp: (a, b) => b.lid - a.lid || b.tr - a.tr },
  league:  { has: r => r.hasLg, qual: r => r.hasLg, cmp: (a, b) => b.tr - a.tr, sub: r => r.lid },
  attack:  { has: r => r.la > 0, qual: r => r.na >= MIN_ATK && r.la > 0, cmp: (a, b) => b.w3 - a.w3 || b.na - a.na },
  stars:   { has: r => r.la > 0, qual: r => r.na >= MIN_ATK && r.la > 0, cmp: (a, b) => b.st / b.la - a.st / a.la || b.na - a.na },
  most3:   { has: r => r.la > 0, qual: r => r.la > 0, cmp: (a, b) => b.s3 - a.s3 || b.na - a.na },
  defense: { has: r => r.ld > 0, qual: r => r.nd >= MIN_DEF && r.ld > 0, cmp: (a, b) => a.dst / a.ld - b.dst / b.ld || b.nd - a.nd },
  zero:    { has: r => r.ld > 0, qual: r => r.ld > 0, cmp: (a, b) => b.dz - a.dz || b.nd - a.nd },
  offtr:   { has: r => r.la > 0, qual: r => r.la > 0, cmp: (a, b) => b.ot - a.ot || b.na - a.na },
  deftr:   { has: r => r.ld > 0, qual: r => r.ld > 0, cmp: (a, b) => b.dt - a.dt || b.nd - a.nd },
};
const tieCmp = (a, b) => (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0);
// Ranks are kept as one Int32Array per player and pool ([rank, total, qualified] per metric, -1 = no such metric) instead of an object holding
// an array per metric: with ~1M players x 3 pools that is the difference between a few hundred MB and several GB of heap.
const METRIC_NAMES = Object.keys(METRICS);
// One flat Int32Array per grouping (all / town hall / league), indexed by the row's position r.i: 3.3M players x 3 groupings used to be ~10M tiny typed
// arrays in Maps (several GB of heap, the cause of the "heap out of memory" aborts); the flat arrays are ~350 MB each.
const NM3 = METRIC_NAMES.length * 3;
const unpackRanks = (flat, i) => { if (i == null) return undefined; const b = i * NM3, o = {}; let any = false; METRIC_NAMES.forEach((n, k) => { if (flat[b + k * 3] >= 0) { o[n] = [flat[b + k * 3], flat[b + k * 3 + 1], flat[b + k * 3 + 2]]; any = true; } }); return any ? o : undefined; };
function rankPools(rows, groupFn) {
  const pools = new Map();
  for (const r of rows) { const g = groupFn(r); if (g == null) continue; (pools.get(g) || pools.set(g, []).get(g)).push(r); }
  const ranks = new Int32Array(rows.length * NM3).fill(-1), lists = new Map();
  const pos = new Int32Array(rows.length).fill(-1);   // position among the qualified players of the metric being ranked (reset after each one)
  for (const [g, pool] of pools) {
    const L = {};
    for (const [mi, [name, M]] of Object.entries(METRICS).entries()) {
      const subs = new Map();
      for (const r of pool) { if (!M.has(r)) continue; const k = M.sub ? M.sub(r) : 0; (subs.get(k) || subs.set(k, []).get(k)).push(r); }
      for (const [, members] of subs) {
        const qual = members.filter(M.qual).sort((a, b) => M.cmp(a, b) || tieCmp(a, b));
        for (let i = 0; i < qual.length; i++) pos[qual[i].i] = i;
        for (const r of members) {
          let rank, q = 1;
          if (pos[r.i] >= 0) rank = pos[r.i] + 1;
          else { q = 0; let lo = 0, hi = qual.length; while (lo < hi) { const mid = (lo + hi) >> 1; if (M.cmp(qual[mid], r) < 0) lo = mid + 1; else hi = mid; } rank = lo + 1; }
          const o = r.i * NM3 + mi * 3; ranks[o] = rank; ranks[o + 1] = qual.length; ranks[o + 2] = q;
        }
        for (const r of qual) pos[r.i] = -1;
        if (!M.sub) L[name] = qual;
      }
    }
    lists.set(g, L);
  }
  return { ranks, lists };
}
const topRow = r => ({ tag: r.tag, name: r.name, th: r.th, lg: r.l, clan: r.cn, na: r.na, nd: r.nd, la: r.la, ld: r.ld, st: r.st, s3: r.s3, pct: r.pct, dz: r.dz, d3: r.d3, dst: r.dst, tr: r.tr, ot: r.ot, dt: r.dt, army: r.strategy || null });
const tops = L => Object.fromEntries([['attack', 'attack'], ['stars', 'stars'], ['most3', 'most3'], ['defense', 'defense'], ['zero', 'zero'], ['offtr', 'offtr'], ['deftr', 'deftr'], ['trophies', 'global']]
  .map(([k, m]) => [k, (L[m] || []).slice(0, TOP_N).map(topRow)]));

// ---------- one season ----------
// Town halls re-read by `npm run verify-th`: players upgrade mid-week, the crawl reads a profile once. Only applies to the week still in progress.
const VERIFIED_TH = readJson(path.join(DATA_DIR, 'verify', 'th.json'), null)?.players || {};
function processSeason(season, SITE) {
  const liveWeek = Date.now() / 1000 < season + SEASON_SECONDS;
  const dir = path.join(paths.weeksDir, String(season), 'groups');
  if (!fs.existsSync(dir)) { console.log(`[analyze] ${season}: no data`); return null; }
  const out = path.join(DATA_DIR, 'stats', String(season));
  fs.rmSync(out, { recursive: true, force: true });

  const SC = { all: mkScope() };   // league scopes (L2, electro-33, ...) are added as leagues turn up in the data
  const CUTS = { all: mkCut(), L2: mkCut(), L3: mkCut() };
  // Trophies move all week, so a group read hours ago reads far too low and drags the lowest cutoffs down. Only recently read groups count
  // (live week: last CUTOFF_MAX_AGE_HOURS; ended week: read after it ended), unless a league has too few of those.
  const FRESH = { all: mkCut(), L2: mkCut(), L3: mkCut() };
  const freshAfter = liveWeek ? Date.now() / 1000 - (Number(env.CUTOFF_MAX_AGE_HOURS) || 3) * 3600 : season + SEASON_SECONDS;
  // Ended week: mid-week reads are far too low, so groups read after it ended win once there are 50 of them.
  const pickCuts = k => { const f = FRESH[k]?.groups || 0; return f && (f >= (CUTS[k]?.groups || 0) * 0.25 || (!liveWeek && f >= 50)) ? FRESH : CUTS; };
  const getTh = n => SC['th' + n] || (SC['th' + n] = mkScope());
  const rows = [], seen = new Set();
  const infoCache = new Map();
  const infoOf = code => { let h = infoCache.get(code); if (!h) { const cd = SITE.canonCode(code); h = { cd, inf: SITE.infoOf(cd) }; infoCache.set(code, h); } return h; };
  const idName = (cat, id) => (SITE.ARMY_IDS[cat][id] || [`#${id}`])[0];
  const groupLabel = key => (!key ? 'No troops' : key.startsWith('family:') ? key.slice(7).replace(/\b\w/g, c => c.toUpperCase()) : key.split(',').map(id => idName('troop', id)).join(' + '));
  let nGroups = 0;

  for (const file of fs.readdirSync(dir).filter(f => f.endsWith('.json.gz'))) {
    const g = readGz(path.join(dir, file)); if (!g || !analyzeLeague(g.league)) continue; nGroups++;
    noteGroupCutoffs(CUTS, g);
    if ((g.fetched || 0) >= freshAfter) noteGroupCutoffs(FRESH, g);
    for (const [tag, rec] of Object.entries(g.p)) {
      if (seen.has(tag)) continue; seen.add(tag);
      const l = rec.l || g.league || null;
      const th = liveWeek ? Math.max(rec.th || 0, VERIFIED_TH[tag]?.[0] || 0) : rec.th || 0;
      const targets = [SC.all]; if (l) targets.push(SC[l] ||= mkScope()); if (th >= MIN_TH) targets.push(getTh(th));
      const o = rec.o || [0, 0, 0, 0, 0, 0, 0], d = rec.d || [0, 0, 0, 0, 0, 0, 0];
      const row = {
        i: rows.length, tag, name: cleanName(rec.n, tag), th, l, lid: leagueId(l), ln: leagueName(l), cn: rec.cn || null, clan: rec.c || null, hasLg: !!l, tr: rec.tr || 0, rank: rec.r || 0,
        na: (rec.aw || 0) + (rec.al || 0), nd: (rec.dw || 0) + (rec.dl || 0),
        aw: rec.aw || 0, al: rec.al || 0, dw: rec.dw || 0, dl: rec.dl || 0,
        la: o[0], ld: d[0], s3: o[1], st: 3 * o[1] + 2 * o[2] + o[3], pct: o[5], ot: o[6],
        dst: 3 * d[1] + 2 * d[2] + d[3], d3: d[1], dz: d[4], dpct: d[5], dt: d[6], ah: [o[4], o[3], o[2], o[1]], dh: [d[4], d[3], d[2], d[1]], ok: rec.ok ? 1 : 0, logged: !!rec.o,
      };
      row.w3 = wilson(row.s3, row.la);
      for (const t of targets) {
        const G = t.G; G.tracked++; G.attGame += row.na; G.defGame += row.nd;
        const tm = t.thMix.get(th) || t.thMix.set(th, { th, n: 0, la: 0, st: 0, s3: 0, pct: 0, ot: 0, ld: 0, dst: 0, dt: 0 }).get(th);
        tm.n++;
        if (row.logged) {
          G.att += row.la; G.st += row.st; G.s3 += row.s3; G.pct += row.pct; G.ot += row.ot; for (let i = 0; i < 4; i++) G.astars[i] += row.ah[i];
          G.def += row.ld; G.dst += row.dst; G.dpct += row.dpct; G.dt += row.dt; for (let i = 0; i < 4; i++) G.dstars[i] += row.dh[i];
          G.complete += row.ok; if (row.la || row.ld) G.players++; if (row.na >= MIN_ATK) G.active++;
          tm.la += row.la; tm.st += row.st; tm.s3 += row.s3; tm.pct += row.pct; tm.ot += row.ot; tm.ld += row.ld; tm.dst += row.dst; tm.dt += row.dt;
        }
        if (l) { const e = t.leagues.get(l) || t.leagues.set(l, { league: l, name: leagueName(l), lid: leagueId(l), n: 0 }).get(l); e.n++; }
      }

      // ----- army: each player has ONE current army; their whole-week offense is attributed to it -----
      if (rec.a && row.la) {
        let dec = null; try { dec = infoOf(rec.a); } catch { dec = null; }
        if (!dec) { for (const t of targets) t.noCode++; rows.push(row); continue; }
        const { cd, inf } = dec;
        row.army = cd; row.strategy = inf.cls.strategy; row.opener = inf.cls.openerRaw; row.armyGroup = groupLabel(inf.group);
        const w = row.la, st = row.st, s3 = row.s3, pc = row.pct;
        for (const t of targets) {
          t.withCode++;
          const x = t.duke[inf.duke ? 1 : 0]; x.n += w; x.p++; x.st += st; x.s3 += s3; x.pct += pc;
          SITE.tallyArmyStats(t, inf, cd, w, st, s3); SITE.noteStratPlayer(t, inf, tag, row.name, 0, w, st, s3, row.ot);
          if (inf.siege.length) for (const id of inf.siege) cnt(t.siege, id, w, st, s3, pc);
          else { const n = t.noSiege; n.n += w; n.p++; n.st += st; n.s3 += s3; n.pct += pc; }
          const parts = inf.key.split('|').map(x => (x ? x.split(',').map(Number) : []));
          for (const id of parts[0]) cnt(t.comp.troop, id, w, st, s3, pc);
          for (const id of parts[1]) cnt(t.comp.spell, id, w, st, s3, pc);
          for (const nme of inf.pets) cnt(t.comp.pet, nme, w, st, s3, pc);
          for (const nme of inf.eq) cnt(t.comp.equip, nme, w, st, s3, pc);
          const k = inf.group;
          let ag = t.groups.get(k); if (!ag) t.groups.set(k, (ag = { key: k, players: 0, uses: 0, st: 0, s3: 0, pc: 0, vars: new Map() }));
          ag.players++; ag.uses += w; ag.st += st; ag.s3 += s3; ag.pc += pc;
          let v = ag.vars.get(cd); if (!v) ag.vars.set(cd, (v = { code: cd, players: 0, uses: 0, st: 0, s3: 0, pc: 0 }));
          v.players++; v.uses += w; v.st += st; v.s3 += s3; v.pc += pc;
        }
      } else for (const t of targets) t.noCode++;
      rows.push(row);
    }
  }
  if (!rows.length) { console.log(`[analyze] ${season}: no players`); return null; }

  // ----- hit rate distribution: players with at least half of the battles available in THEIR league -----
  // "Available battles" of a league = the most attacks any player in it made this week. Each player is held to half of their own league's number,
  // so Legend II needs far more attacks than Dragon, and "all" / town hall scopes (which mix leagues) stay fair to every league in them.
  const leagueMax = new Map(); let overallMax = 0;
  for (const r of rows) { overallMax = Math.max(overallMax, r.na); if (r.l) leagueMax.set(r.l, Math.max(leagueMax.get(r.l) || 0, r.na)); }
  const hitNeed = l => Math.max(1, Math.ceil((leagueMax.get(l) ?? overallMax) / 2));
  for (const r of rows) {
    if (!r.logged || !r.la || r.la < hitNeed(r.l)) continue;
    for (const t of [SC.all, r.l && SC[r.l], r.th >= MIN_TH && SC['th' + r.th]]) {
      if (!t) continue;
      const h = t.hit; h.n++; if (r.la > h.maxAtt) h.maxAtt = r.la; while (h.t.length <= r.s3) h.t.push(0); h.t[r.s3]++;
      if (r.s3 >= r.la) { h.perfect++; h.b[20]++; } else h.b[Math.min(19, Math.floor(100 * r.s3 / r.la / 5))]++;
    }
  }
  for (const t of Object.values(SC)) {   // the threshold shown: the league's own, or the lowest one when several leagues share the scope
    const needs = [...t.leagues.keys()].map(hitNeed);
    t.hit.min = needs.length ? Math.min(...needs) : hitNeed(null);
    t.hit.mixed = new Set(needs).size > 1;
  }

  // ----- ranks (everyone / per town hall / per league) -----
  const allPool = rankPools(rows, () => 'all');
  const thPool = rankPools(rows, r => (r.th >= MIN_TH ? r.th : null));
  const lgPool = rankPools(rows, r => r.l || null);
  const poolFor = k => (k === 'all' ? allPool.lists.get('all') : isLeagueScope(k) ? lgPool.lists.get(k) : thPool.lists.get(+k.slice(2)));

  const generatedAt = new Date().toISOString();
  const week = { season, start: season, end: season + SEASON_SECONDS, startIso: iso(season) };

  // ----- ranks/th<N>.json: sorted value lists (best first) so the bot can rank a player by hand, e.g. from current totals only -----
  const byTh = new Map();
  for (const r of rows) if (r.th >= MIN_TH) (byTh.get(r.th) || byTh.set(r.th, []).get(r.th)).push(r);
  for (const [th, pool] of byTh) {
    const vecs = (has, vec, asc = -1) => pool.filter(has).map(vec).sort((a, b) => asc * (a[0] - b[0]) || b[1] - a[1]);
    const league = {};
    for (const r of pool) if (r.hasLg) (league[r.lid] ||= []).push(r.tr);
    for (const l of Object.values(league)) l.sort((a, b) => b - a);
    writeJson(path.join(out, 'ranks', `th${th}.json`), {
      league,
      global: vecs(r => r.hasLg, r => [r.lid, r.tr]),
      wins: vecs(r => r.na > 0, r => [r.aw, -r.al]),
      dwins: vecs(r => r.nd > 0, r => [r.dw, -r.dl]),
      attack: vecs(METRICS.attack.qual, r => [r6(r.w3), r.na]),
      stars: vecs(METRICS.stars.qual, r => [r6(r.st / r.la), r.na]),
      most3: vecs(METRICS.most3.qual, r => [r.s3, r.na]),
      defense: vecs(METRICS.defense.qual, r => [r6(r.dst / r.ld), r.nd], 1),
      zero: vecs(METRICS.zero.qual, r => [r.dz, r.nd]),
      offtr: vecs(METRICS.offtr.qual, r => [r.ot, r.na]),
      deftr: vecs(METRICS.deftr.qual, r => [r.dt, r.nd]),
    });
  }
  const pack = x => ({ n: x.n, players: x.p, st: x.st, s3: x.s3, pct: x.pct });
  const list = (m, labeler, key) => [...m].map(([id, x]) => ({ [key]: id, label: labeler(id), ...pack(x) })).sort((a, b) => b.n - a.n);
  const summary = {};
  for (const [k, t] of Object.entries(SC)) {
    if (!t.G.tracked) continue;
    const G = t.G;
    summary[k] = { ...G, rates: { avgStars: r2(G.st / (G.att || 1)), avg3: pct(G.s3, G.att), avgDestruction: r2(G.pct / (G.att || 1)), defAvgStars: r2(G.dst / (G.def || 1)), def3: pct(G.dstars[3], G.def), def0: pct(G.dstars[0], G.def) } };
    const L = poolFor(k);
    writeJson(path.join(out, 'scopes', `${k}.json`), {
      schema: SCHEMA, scope: k, week, generatedAt, G: summary[k], hitrate: t.hit, cutoffs: finishCuts(pickCuts(k), k), leagues: [...t.leagues.values()].sort((a, b) => b.lid - a.lid),
      thMix: [...t.thMix.values()].sort((a, b) => b.th - a.th).map(x => ({ ...x, share: pct(x.n, G.tracked) })), tops: L ? tops(L) : tops({}),
    });

    // armies: most used by players + best 3-star rate, so "best armies" lists have material too
    const minP = Math.max(2, Math.min(5, Math.round(t.withCode / 100)));
    const all = [...t.groups.values()];
    const byUse = [...all].sort((a, b) => b.players - a.players || b.uses - a.uses).slice(0, MAX_GROUPS);
    const byRate = all.filter(g => g.players >= minP && g.uses >= 10).sort((a, b) => wilson(b.s3, b.uses) - wilson(a.s3, a.uses) || b.uses - a.uses).slice(0, MAX_BEST_GROUPS);
    const grp = g => {
      const vs = [...g.vars.values()].sort((a, b) => b.players - a.players || b.uses - a.uses);
      return { key: g.key, label: groupLabel(g.key), ids: g.key && !g.key.startsWith('family:') ? g.key.split(',').map(Number) : [], icons: g.key && !g.key.startsWith('family:') ? g.key.split(',').map(id => (SITE.ARMY_IDS.troop[id] || [])[1] || null) : [],
        players: g.players, uses: g.uses, st: g.st, s3: g.s3, pct: g.pc, code: vs[0].code, variations: vs.length,
        variants: vs.slice(0, MAX_VARIANTS).map(v => ({ code: v.code, players: v.players, uses: v.uses, st: v.st, s3: v.s3, pct: v.pc })) };
    };
    const topFor = e => [...e.players.values()].filter(p => p.n >= MIN_STRAT_ATK).sort((a, b) => wilson(b.s3, b.n) - wilson(a.s3, a.n) || b.st / b.n - a.st / a.n || b.n - a.n)
      .slice(0, STRAT_ROWS).map(p => ({ tag: p.tag, name: p.name, n: p.n, st: p.st, s3: p.s3, trophies: p.t }));
    const named = m => [...m].map(([name, e]) => { const code = SITE.topCode(e.codes); return { name, n: e.n, st: e.st, s3: e.s3, code, icons: openerIconPaths(SITE, name, code) }; }).sort((a, b) => b.n - a.n);
    writeJson(path.join(out, 'armies', `${k}.json`), {
      schema: SCHEMA, scope: k, week, generatedAt, withCode: t.withCode, noCode: t.noCode, groupsTotal: all.length, minPlayersForRate: minP,
      note: 'Every player has ONE army (the share code of their newest ranked attack). n/uses = that player\'s attacks this week, stars/3-stars = their whole-week offense, attributed to that army.',
      groups: [...new Set([...byUse, ...byRate])].map(grp),
      heroes: [...t.hero].map(([name, e]) => ({ name, n: e.n, st: e.st, s3: e.s3, equip: [...(e.eq || [])].map(([q, x]) => ({ name: q, n: x.n, st: x.st, s3: x.s3 })).sort((a, b) => b.n - a.n) })).sort((a, b) => b.n - a.n),
      openers: named(t.opener),
      strategies: [...t.strat].map(([name, e]) => ({ name, n: e.n, st: e.st, s3: e.s3, players: e.players ? e.players.size : 0, code: SITE.topCode(e.codes), top: e.players ? topFor(e) : [] })).sort((a, b) => b.n - a.n).slice(0, STRAT_SHOW),
      duke: { without: t.duke[0], with: t.duke[1] },
      siege: list(t.siege, id => idName('siege', id), 'id'), noSiege: pack(t.noSiege),
      comp: { troop: list(t.comp.troop, id => idName('troop', id), 'id'), spell: list(t.comp.spell, id => idName('spell', id), 'id'), pet: list(t.comp.pet, x => x, 'name'), equip: list(t.comp.equip, x => x, 'name') },
    });
  }
  writeJson(path.join(out, 'summary.json'), { schema: SCHEMA, week, generatedAt, scopes: summary });

  // ----- player files: one per last two characters of the tag -----
  const shardRows = new Map();   // shard key -> indexes into rows (a shard object is built, written and dropped one at a time)
  rows.forEach((r, i) => { const sk = r.tag.slice(1).slice(-2).padStart(2, '_'); (shardRows.get(sk) || shardRows.set(sk, []).get(sk)).push(i); });
  for (const [sk, idx] of shardRows) {
    const s = {};
    for (const i of idx) {
      const r = rows[i];
      const rk = {}; const a = unpackRanks(allPool.ranks, r.i); if (a) rk.all = a; const t = unpackRanks(thPool.ranks, r.i); if (t) rk.th = t; const lg = unpackRanks(lgPool.ranks, r.i); if (lg) rk.league = lg;
      const { w3, ah, dh, i: _i, ...rec } = r;
      s[r.tag] = { ...rec, attackStars: ah, defenseStars: dh, rank: rk };
    }
    writeGz(path.join(out, 'players', `${sk}.json.gz`), s);
  }

  writeJson(path.join(out, 'meta.json'), {
    schema: SCHEMA, week, generatedAt, final: isFinal(season), finalizedAt: isFinal(season) ? STATE_META.finalAt || null : null, groups: nGroups, players: rows.length, playerShards: shardRows.size, thresholds: { minAttacks: MIN_ATK, minDefenses: MIN_DEF }, siteDecoderHash: SITE.hash,
    scopes: Object.keys(SC),
    definitions: {
      o: 'offense: attacks, 3-star, 2-star, 1-star, 0-star, sum destruction %, sum trophies won attacking',
      d: 'defense: defenses, 3-star conceded, 2-star, 1-star, 0-star (attacker got nothing), sum destruction % conceded, sum trophies won defending',
      stars: 'astars / dstars / attackStars / defenseStars are indexed by stars: [0-star, 1-star, 2-star, 3-star]',
      ranks: 'rank = [position, qualifiedTotal, qualified(1|0)]. Unqualified players (fewer than the minimum attacks/defenses) get the position they would hold among the qualified ones, flagged 0.',
      metrics: 'attack = 3-star rate (Wilson lower bound), stars = avg stars/attack, most3 = 3-star count, defense = lowest avg stars conceded, zero = most 0-star defenses, offtr = offense trophies, deftr = defense trophies, global/league = league then trophies',
      army: 'one army per player (newest ranked attack); their whole-week offense is attributed to it',
      trophies: 'league trophies = offense trophies + defense trophies (defense log entries carry the trophies the defender earned)',
    },
  });
  fs.writeFileSync(path.join(out, 'report.md'), report(season, SC, summary, rows, SITE, idName, generatedAt, poolFor));
  console.log(`[analyze] ${season}: ${rows.length} players, ${nGroups} groups -> ${out}`);
  return { season, generatedAt, players: rows.length };
}

// ---------- readable report ----------
function report(season, SC, summary, rows, SITE, idName, generatedAt, poolFor) {
  const groupLabel = key => (!key ? 'No troops' : key.startsWith('family:') ? key.slice(7).replace(/\b\w/g, c => c.toUpperCase()) : key.split(',').map(id => idName('troop', id)).join(' + '));
  const md = [];
  const table = (head, body) => md.push(`| ${head.join(' | ')} |`, `|${head.map(() => '---').join('|')}|`, ...body.map(r => `| ${r.join(' | ')} |`), '');
  md.push(`# Legend ranked week ${iso(season).slice(0, 10)}${isFinal(season) ? ' (FINAL)' : ''}`, '', `Generated ${generatedAt}.${isFinal(season) ? ' This week is final: every log was re-read after it ended and everyone without an army got a last look.' : ''} ${rows.length.toLocaleString()} players. Season id \`${season}\`.`, '');

  const leagueScopes = Object.keys(SC).filter(isLeagueScope).sort((a, b) => leagueId(b) - leagueId(a)), lgScopes = ['all', ...leagueScopes];
  md.push('## Attack and defense results', '');
  table(['Scope', 'Players', 'Attacks', 'Avg ★', '3★', '2★', '1★', '0★', 'Avg destr.', 'Avg offense trophies/player'],
    lgScopes.filter(k => summary[k]).map(k => { const G = summary[k], a = G.astars; return [k, G.tracked, G.att, r2(G.st / (G.att || 1)), pct(a[3], G.att) + '%', pct(a[2], G.att) + '%', pct(a[1], G.att) + '%', pct(a[0], G.att) + '%', r2(G.pct / (G.att || 1)) + '%', r2(G.ot / (G.players || 1))]; }));
  table(['Scope', 'Defenses', 'Avg ★ conceded', '3★ conceded', '2★', '1★', '0★ (held)', 'Avg destr. conceded', 'Avg defense trophies/player'],
    lgScopes.filter(k => summary[k]).map(k => { const G = summary[k], a = G.dstars; return [k, G.def, r2(G.dst / (G.def || 1)), pct(a[3], G.def) + '%', pct(a[2], G.def) + '%', pct(a[1], G.def) + '%', pct(a[0], G.def) + '%', r2(G.dpct / (G.def || 1)) + '%', r2(G.dt / (G.players || 1))]; }));

  md.push('## Town hall composition', '');
  const ths = [...new Set(rows.map(r => r.th))].sort((a, b) => b - a);
  table(['Town hall', 'All', 'Share', ...leagueScopes, 'Avg ★', '3★ rate', 'Avg offense trophies', 'Avg stars conceded'],
    ths.map(th => {
      const g = k => SC[k]?.thMix.get(th); const a = g('all');
      return [th || '?', a.n, pct(a.n, summary.all.tracked) + '%', ...leagueScopes.map(k => g(k)?.n || 0), r2(a.st / (a.la || 1)), pct(a.s3, a.la) + '%', r2(a.ot / (a.n || 1)), r2(a.dst / (a.ld || 1))];
    }));

  const L = poolFor('all'); const T = tops(L || {});
  const who = r => `${r.name} (${r.tag}, TH${r.th || '?'}, ${r.lg || '?'})`;
  md.push('## Top offense (all Legend II + III)', '');
  table(['#', 'By 3★ rate (min 10 attacks)', '3★', 'Attacks', 'Avg ★'], T.attack.map((r, i) => [i + 1, who(r), pct(r.s3, r.la) + '%', r.la, r2(r.st / (r.la || 1))]));
  table(['#', 'By average stars', 'Avg ★', 'Attacks'], T.stars.map((r, i) => [i + 1, who(r), r2(r.st / (r.la || 1)), r.la]));
  table(['#', 'Most 3★ attacks', '3★'], T.most3.map((r, i) => [i + 1, who(r), r.s3]));
  table(['#', 'Most offense trophies', 'Trophies', 'Attacks'], T.offtr.map((r, i) => [i + 1, who(r), r.ot, r.la]));
  md.push('## Top defense', '');
  table(['#', 'By lowest avg stars conceded (min 10 defenses)', 'Avg ★ conceded', 'Defenses'], T.defense.map((r, i) => [i + 1, who(r), r2(r.dst / (r.ld || 1)), r.ld]));
  table(['#', 'Most 0★ defenses', '0★ held', 'Defenses'], T.zero.map((r, i) => [i + 1, who(r), r.dz, r.ld]));
  table(['#', 'Most defense trophies', 'Trophies', 'Defenses'], T.deftr.map((r, i) => [i + 1, who(r), r.dt, r.ld]));
  md.push('## Top trophies', '');
  table(['#', 'Player', 'League trophies', 'Offense + defense'], T.trophies.map((r, i) => [i + 1, who(r), r.tr, `${r.ot} + ${r.dt}`]));

  const t = SC.all;
  md.push('## Armies', '', `${t.withCode.toLocaleString()} players with a known army, ${t.noCode.toLocaleString()} without. Each player counts once, with their whole-week offense attributed to their current army.`, '');
  const groups = [...t.groups.values()].sort((a, b) => b.players - a.players).slice(0, 15);
  table(['Army (main troops)', 'Players', 'Share', 'Avg ★', '3★ rate'], groups.map(g => [groupLabel(g.key), g.players, pct(g.players, t.withCode) + '%', r2(g.st / (g.uses || 1)), pct(g.s3, g.uses) + '%']));
  const row3 = (m, f) => [...m].sort((a, b) => b[1].n - a[1].n).slice(0, 12).map(([k, x]) => [f(k), x.n, pct(x.n, t.G.att) + '%', r2(x.st / (x.n || 1)), pct(x.s3, x.n) + '%']);
  md.push('### Strategies', ''); table(['Strategy', 'Attacks', 'Share', 'Avg ★', '3★ rate'], row3(t.strat, k => k));
  md.push('### Openers', ''); table(['Opener', 'Attacks', 'Share', 'Avg ★', '3★ rate'], row3(t.opener, k => k));
  md.push('### Heroes', ''); table(['Hero', 'Attacks', 'Share', 'Avg ★', '3★ rate'], row3(t.hero, k => k));
  const cmp = (m, f) => [...m].sort((a, b) => b[1].p - a[1].p).slice(0, 12).map(([k, x]) => [f(k), x.p, pct(x.p, t.withCode) + '%', r2(x.st / (x.n || 1)), pct(x.s3, x.n) + '%']);
  md.push('### Troops', ''); table(['Troop', 'Players', 'Share', 'Avg ★', '3★ rate'], cmp(t.comp.troop, id => idName('troop', id)));
  md.push('### Spells', ''); table(['Spell', 'Players', 'Share', 'Avg ★', '3★ rate'], cmp(t.comp.spell, id => idName('spell', id)));
  md.push('### Pets', ''); table(['Pet', 'Players', 'Share', 'Avg ★', '3★ rate'], cmp(t.comp.pet, k => k));
  md.push('### Equipment', ''); table(['Equipment', 'Players', 'Share', 'Avg ★', '3★ rate'], cmp(t.comp.equip, k => k));
  md.push('### Siege machines', ''); table(['Siege', 'Players', 'Share', 'Avg ★', '3★ rate'], [...cmp(t.siege, id => idName('siege', id)), ['No siege', t.noSiege.p, pct(t.noSiege.p, t.withCode) + '%', r2(t.noSiege.st / (t.noSiege.n || 1)), pct(t.noSiege.s3, t.noSiege.n) + '%']]);
  md.push('### Dragon Duke', ''); table(['', 'Players', 'Avg ★', '3★ rate'], [['With Dragon Duke', t.duke[1].p, r2(t.duke[1].st / (t.duke[1].n || 1)), pct(t.duke[1].s3, t.duke[1].n) + '%'], ['Without', t.duke[0].p, r2(t.duke[0].st / (t.duke[0].n || 1)), pct(t.duke[0].s3, t.duke[0].n) + '%']]);
  md.push('Per-league and per-town-hall versions of everything above are in `scopes/` and `armies/` (one per league, e.g. `L2`, `electro-33`, and `th<N>`).', '');
  return md.join('\n');
}

// ---------- main ----------
const weeks = fs.existsSync(paths.weeksDir) ? fs.readdirSync(paths.weeksDir).filter(d => /^\d+$/.test(d)).map(Number).sort() : [];
if (!weeks.length) { console.log(`no raw week data in ${paths.weeksDir} (every finished week is archived and the new week has no group files yet): nothing to analyse`); process.exit(0); }
const todo = (want === 'all' ? weeks : want === 'recent' ? weeks.slice(-2) : [want === 'latest' ? weeks.at(-1) : Number(want)]).filter(s => !isArchived(s)); // archived weeks: stats are saved, raw data is gone
const STATE_META = (() => { try { return JSON.parse(fs.readFileSync(paths.meta, 'utf8')); } catch { return {}; } })();
const isFinal = season => STATE_META.finalSeason === season; // set by the crawler once the week's logs and armies are complete
const SITE = loadSite(SRC);
try { publishPromotions(); } catch (e) { console.warn(`promotions list not written: ${e.message}`); }
let last = null;
for (const s of todo) last = processSeason(s, SITE) || last;
if (last) writeJson(path.join(DATA_DIR, 'stats', 'current.json'), { schema: SCHEMA, season: last.season, generatedAt: last.generatedAt });
// pointer to the newest FINAL week (the one the crawler finished after the week ended)
if (STATE_META.finalSeason && fs.existsSync(path.join(DATA_DIR, 'stats', String(STATE_META.finalSeason)))) {
  writeJson(path.join(DATA_DIR, 'stats', 'final.json'), { schema: SCHEMA, season: STATE_META.finalSeason, finalizedAt: STATE_META.finalAt || null });
}
