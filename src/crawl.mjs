// Ranked crawler for every league (Legend I/II/III and all the leagues below; TARGET_LEAGUES narrows it).
//
//   seeds (players + Legend I clans)
//     -> /players/<tag>                          league + this week's ranked group (currentLeagueGroupTag / SeasonId)
//     -> /leaguegroup/<group>/<season>?playerTag=<tag>
//                                                 the 100 group members + THAT player's complete attack & defense log
//     -> repeat for all 100 members (they share the group, so no profile call is needed for them)
//     -> every member's clan -> /clans/<tag>/members -> new Legend II/III players -> their groups -> ...
//
// Work is picked in priority order, so each call is as productive as possible:
//   1 new logs for this week's groups   2 finalize last week's logs   3 profiles (finds new groups)
//   4 clan scans (finds new players)    5 live refresh of this week's logs / old clans
import fs from 'node:fs';
import v8 from 'node:v8';
import { env, nowSec, norm, enc, sleep, leagueCode, isLegendTier, DEFAULT_LEAGUES, leagueOf, readTagFile, parseTags, readJson, writeJson, readGz, paths, SEASON_SECONDS, DATA_DIR, isArchived } from './lib.mjs';
import { api, apiStats, API_KEY, API_BASE } from './api.mjs';
import { Store } from './store.mjs';

if (!API_KEY) { console.error('COC_API_KEY (or COC_API_KEY_RANKED) is not set: add it as a repository secret (Settings > Secrets and variables > Actions)'); process.exit(1); }

// ---------- config ----------
// What this run does. Each GitHub workflow runs one mode:  crawl = discovery (profiles, clan scans, first logs of new groups) + the final sweep of a finished week;
// refresh = only re-read this week's logs (priority lane, then stalest first);  finalize = only the final sweep of last week;  all = everything in one run (local use).
const MODE = String(env.MODE || 'all').toLowerCase();
if (!['all', 'crawl', 'refresh', 'finalize'].includes(MODE)) { console.error(`MODE must be all, crawl, refresh or finalize (got "${env.MODE}")`); process.exit(1); }
const DO_DISCOVER = MODE === 'all' || MODE === 'crawl';
const DO_REFRESH = MODE === 'all' || MODE === 'refresh';
const DO_FINAL = MODE !== 'refresh';
const MAX_MINUTES = Number(env.MAX_MINUTES) || 30;   // one run crawls for 30 minutes, then stops (the scheduler / run-loop adds the break)
const CONCURRENCY = Number(env.CONCURRENCY) || 20;
// Default: Dragon 28-30, Electro 31-33, Legend II and III. Override with TARGET_LEAGUES = 'ALL' (every league) or a comma list of tier codes, e.g. TARGET_LEAGUES=L1,L2,L3 or L2,L3 for the old behaviour.
// Codes: L1 L2 L3 for Legend I/II/III, otherwise the league name as a slug (electro-32, dragon, ...); see leagueCode() in lib.mjs.
const TARGET_LIST = String(env.TARGET_LEAGUES || DEFAULT_LEAGUES).split(',').map(s => s.trim().toLowerCase()).filter(Boolean);
const TARGET_ALL = TARGET_LIST.includes('all');
const TARGETS = new Set(TARGET_LIST.map(s => (/^l[123]$/.test(s) ? s.toUpperCase() : s)));
const isTarget = t => !!t && t !== 'unranked' && t !== 'other' && (TARGET_ALL || TARGETS.has(t));
// the priority lane (top TOP_N per league) only covers these leagues: refreshing the top 250 of every league every few minutes would eat the whole call budget
const TOP_LEAGUES = String(env.TOP_LEAGUES || 'L1,L2,L3').split(',').map(s => s.trim()).filter(Boolean).map(s => (/^l[123]$/i.test(s) ? s.toUpperCase() : s.toLowerCase()));
const ARMIES = (env.ARMIES ?? '1') !== '0';                 // read /battlelog once per player to get their current (latest) attack army
const BATTLE_TYPES = (env.BATTLE_TYPES || 'ranked').split(',').map(s => s.trim().toLowerCase()); // only battleType "ranked" counts
const CRAWL_PREVIOUS = (env.CRAWL_PREVIOUS ?? '0') === '1'; // also crawl each profiled player's previous-week group (league of that group is unknown)
const FINALIZE = (env.FINALIZE ?? '1') !== '0';             // after the week rolls over, re-read last week's logs once so they are final
const REFRESH_HOURS = Number(env.REFRESH_HOURS ?? 2);       // re-read this week's logs when older than this (0 = never); stalest first, so the crawl keeps cycling through everyone
const TOP_N = Number(env.TOP_N ?? 250);                      // priority refresh: the top N players per league by offense trophies and by defense trophies (0 = off)
const TOP_TH_N = Number(env.TOP_TH_N ?? 100);              // also priority: top N per town hall by league trophies, ANY league
const TOP_TH_REFRESH_MIN = Number(env.TOP_TH_REFRESH_MIN ?? 60);
const TOP_REFRESH_MIN = Number(env.TOP_REFRESH_MIN ?? 10);   // ...re-read whenever their log is older than this many minutes
// Group lane: every response of /leaguegroup carries the CURRENT trophies of all 100 members, so ONE call per group refreshes the whole group (the promotion / demotion
// cutoffs are built from those trophies). Per-player log refreshes are 100x too slow to keep them current, so groups whose data is older than this get one call each, stalest first.
const GROUP_REFRESH_MIN = Number(env.GROUP_REFRESH_MIN ?? 30);   // 0 = off
const GROUP_SHARE = Math.min(1, Math.max(0, Number(env.GROUP_SHARE ?? 0.85))); // share of refresh-run tasks given to the group lane while groups are due
// A week counts as final once THESE leagues are fully re-read (default Legend II / III: ~4,400 groups). Dragon / Electro hold ~3.4 million players: they are re-read
// afterwards on a best-effort basis (qFinalLow) and no longer keep the whole week from ever being marked final (that is why finalize runs never finished).
const FINAL_LEAGUES = new Set(String(env.FINAL_LEAGUES ?? 'L2,L3').split(',').map(x => x.trim()).filter(Boolean).map(x => (/^l[123]$/i.test(x) ? x.toUpperCase() : x.toLowerCase())));
const isFinalLeague = l => FINAL_LEAGUES.has(l);
// Finalizing = ONE call per group (every group of the finished week: re-reads all 100 members' final trophies for the cutoff stats) + a per-player log re-read
// ONLY for the top FINAL_TOP_N players per league by offense trophies and by defense trophies (the ones the attack / defense rankings show). 0 = re-read everyone (old behavior).
const FINAL_TOP_N = Number(env.FINAL_TOP_N ?? 5000);
const FINAL_TOP_LEAGUES = new Set(String(env.FINAL_TOP_LEAGUES || [...FINAL_LEAGUES].join(',')).split(',').map(x => x.trim()).filter(Boolean).map(x => (/^l[123]$/i.test(x) ? x.toUpperCase() : x.toLowerCase())));
let finalTop = FINAL_TOP_N > 0 ? new Set() : null; // tags allowed a final per-player log read (null = everyone)
const NO_GROUP_AFTER_HOURS = Number(env.NO_GROUP_AFTER_HOURS ?? 6); // a ranked player with no ranked group this long into the week isn't in one: stop re-profiling them until next week
// Discovery share: logs of new groups (~100 calls each) used to outrank every profile, so a crawl run found only ~100 new groups and most of the
// league population was never reached. Now this fraction of tasks goes to profiles first (each profile finds up to one whole group of 100 players).
const DISCOVERY_SHARE = Math.min(1, Math.max(0, Number(env.DISCOVERY_SHARE ?? 0.5)));
// Leagues whose unresolved players are profiled before everyone else (the leagues /rankedstats leads with).
const PROFILE_FIRST = String(env.PROFILE_FIRST ?? 'L2,L3').split(',').map(s => s.trim()).filter(Boolean).map(s => (/^l[123]$/i.test(s) ? s.toUpperCase() : s.toLowerCase()));
const PROFILE_WEIGHT = Math.max(1, Number(env.PROFILE_WEIGHT ?? 2)); // profile slots per round-robin cycle for PROFILE_FIRST leagues (other leagues get 1)
const CLAN_TTL_HOURS = Number(env.CLAN_TTL_HOURS ?? 168);   // re-scan a clan after this long (finds newly promoted members)
const FINAL_WINDOW_HOURS = Number(env.FINAL_WINDOW_HOURS ?? 24); // the final army sweep only runs this long after a week ended (older battle logs no longer hold that week)
const PROFILE_RETRY_MIN = Number(env.PROFILE_RETRY_MIN ?? 360);
const SEASON_ANCHOR = Number(env.SEASON_ANCHOR || 1796014800); // any known season id; others are +/- 7 days
const KEEP_WEEKS = Number(env.KEEP_WEEKS || 0);             // 0 = keep every week
const SAVE_EVERY_MIN = Number(env.SAVE_EVERY_MIN || 5);
const LIMIT_CALLS = Number(env.MAX_CALLS || 0);             // >0 = stop after N API calls (test runs)
// Catch-up lane, EVERY league: a group response holds each member's game totals, so we know whose log is missing or behind, or who has no army.
// p.u = [season, battles the game reports, battles in the stored log, army looked up (0/1)]
const CATCH_SHARE = Math.min(1, Math.max(0, Number(env.CATCH_SHARE ?? 0.8)));  // share of tasks while this lane has work
const CATCH_MAX = Number(env.CATCH_MAX || 60000);
const CATCH_STALE_HOURS = Number(env.CATCH_STALE_HOURS ?? 3);                  // a log that is only behind is re-read at most this often
const CATCH_WEIGHT = Math.max(1, Number(env.CATCH_WEIGHT ?? 4));               // turns for Legend II / III per turn of each other league
// Memory: the saved state is millions of players, so queues must stay small. One run only makes ~30-40k calls, so each queue keeps at most QUEUE_MAX jobs.
// Jobs that don't fit are not lost: every job is derived from the saved state, so buildQueues() finds them again next run (the number dropped is reported as queueDropped).
const QUEUE_MAX = Number(env.QUEUE_MAX || 60000);
// Memory guard: when the heap stays above MEM_STOP (share of V8's heap limit) for two 5 s checks, stop taking jobs, save and exit normally instead of crashing and losing the run (0 = off).
const MEM_STOP = Number(env.MEM_STOP ?? 0.9);

const S = new Store();
const started = Date.now();
const deadline = started + MAX_MINUTES * 60_000;
// Last line of defence against a run that never ends (this is what used to hit the 55 min job limit): whatever is stuck, save and exit 5 min after the budget.
setTimeout(() => { console.error('watchdog: still running 5 min past the budget - saving and exiting'); try { S.save(); } catch (e) { console.error('watchdog save failed:', e.message); } process.exit(0); }, (MAX_MINUTES + 5) * 60_000);
let stopping = false, fatal = null, memStop = false;
const c = { log: 0, logFinal: 0, logRefresh: 0, profile: 0, clan: 0, fail: 0, newPlayers: 0, newGroups: 0, newClans: 0,
            logMismatch: 0, queueDropped: 0, armyFound: 0, armyNone: 0, armyFinal: 0, armyFinalNone: 0, finalFail: 0, thFetched: 0, gone: 0, leagueNames: {}, seedsOutsideTarget: [], clanMembersNoLeague: 0 };

// ---------- time / season ----------
const anchorSeason = () => SEASON_ANCHOR + Math.floor((nowSec() - SEASON_ANCHOR) / SEASON_SECONDS) * SEASON_SECONDS;
const cur = () => S.meta.season;
const prev = () => S.meta.season - SEASON_SECONDS;

// ---------- queues ----------
class Queue { constructor() { this.a = []; this.i = 0; } push(x) { this.a.push(x); } pop() { return this.i < this.a.length ? this.a[this.i++] : undefined; } get size() { return this.a.length - this.i; } }
const qTop = new Queue(), qFirst = new Queue(), qNew = new Queue(), qFinal = new Queue(), qArmy = new Queue(), qProf = new Queue(), qClan0 = new Queue(), qClan1 = new Queue(), qRefresh = new Queue(), qGrp = new Queue(), qFinalLow = new Queue(), qFinalGrp = new Queue(), qClan2 = new Queue(), qCatch = new Queue();
let catchTick = 0;
const catchTurn = () => (catchTick++ % 10) < Math.round(CATCH_SHARE * 10);
let discoveryTick = 0;
const queuedLog = new Set(), queuedProf = new Set(), queuedClan = new Set(), inflight = new Set();

function needProfile(p) {
  if (!p || p.x) return false;
  if (p.l && !isTarget(p.l)) return false;
  if (p.cg && p.cg[1] >= cur()) return false;
  if (p.ng === cur()) return false;              // profiled: no ranked group this week
  if (p.pt && nowSec() - p.pt < PROFILE_RETRY_MIN * 60) return false;
  return true;
}
function enqueueProfile(tag) {
  if (queuedProf.has(tag) || !needProfile(S.players[tag])) return;
  if (qProf.size >= QUEUE_MAX) { c.queueDropped++; return; }
  queuedProf.add(tag); qProf.push(tag);
}
function logWanted(kind, season, tag) {
  const lt = S.players[tag]?.lt?.[season];
  const end = season + SEASON_SECONDS;
  if (kind === 'new') return !lt;
  if (kind === 'final') return !lt || lt < end;
  return !!lt && lt < end && lt < nowSec() - REFRESH_HOURS * 3600; // refresh
}
// first = the player whose profile just found the group: one call on them registers all 100 members, so it jumps the queue.
const finalThTop = new Set(); // last week's top TOP_TH_N per town hall by league trophies, ANY league: they get a final log read too
function enqueueLog(season, group, tag, league, first = false) {
  const k = `${season}|${tag}`;
  if (queuedLog.has(k)) return;
  let kind = null;
  if (season === cur()) kind = 'new';
  else if (season === prev() && (FINALIZE || CRAWL_PREVIOUS)) kind = 'final';
  if (!kind || !logWanted(kind, season, tag)) return;
  if (kind === 'final' && finalTop && !finalTop.has(tag)) return; // finalizing: only the top players per league get their own log re-read (groups are swept separately)
  const q = kind === 'new' ? (first ? qFirst : qNew) : isFinalLeague(league) || finalThTop.has(tag) ? qFinal : qFinalLow;
  if (q !== qFirst && q.size >= QUEUE_MAX) { c.queueDropped++; return; } // qFirst is tiny (one entry per group found by a profile) and must never be dropped
  queuedLog.add(k);
  q.push({ kind, season, group, tag, league });
}
function noteClan(tag, name, src = 'found') {
  if (!tag) return;
  tag = norm(tag);
  const cl = S.clans[tag];
  if (cl) { if (name && !cl.n) cl.n = name; return; }
  S.clans[tag] = { n: name || null, src }; c.newClans++;
  const q = src === 'found' ? qClan1 : qClan0;
  if (q.size >= QUEUE_MAX) { c.queueDropped++; return; } // still in S.clans without a scan time: buildQueues() picks it up next run
  queuedClan.add(tag); q.push(tag);
}
function registerGroup(season, group, league) {
  const key = `${season}|${group}`;
  if (!S.groups[key]) { S.groups[key] = { s: season, g: group, l: league ?? null, m: [], ts: 0 }; c.newGroups++; }
  else if (league && !S.groups[key].l) S.groups[key].l = league;
  return S.groups[key];
}

// ---------- catch-up ----------
function usage(p, season) { if (p.u?.[0] !== season) p.u = [season, 0, 0, 0]; return p.u; }
function noteRecord(p, season, r) { // r = one player's record in a group file
  const u = usage(p, season);
  u[1] = (r.aw || 0) + (r.al || 0) + (r.dw || 0) + (r.dl || 0);
  if (r.o && r.d) u[2] = r.o[0] + r.d[0];
  if (r.a) u[3] = 1;
}
function catchKind(t, season) { // 'missing' log, 'army', 'stale' log, or null
  const p = S.players[t], u = p?.u;
  if (!u || u[0] !== season || !(u[1] > 0)) return null;
  const lt = p.lt?.[season];
  if (!lt) return 'missing';
  if (ARMIES && !u[3] && u[2] > 0) return 'army';
  return u[2] < u[1] && lt < nowSec() - CATCH_STALE_HOURS * 3600 ? 'stale' : null;
}
function backfillUsage() { // once per week: fill p.u from the group files already stored
  let n = 0;
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() || !g.l) continue;
    const gf = readGz(paths.groupFile(g.s, g.g), null); if (!gf) continue;
    for (const [t, r] of Object.entries(gf.p || {})) { const p = S.players[t]; if (p) { noteRecord(p, g.s, r); n++; } }
  }
  console.log(`catch-up: game totals filled in for ${n} players`);
}
function fillCatch() {
  const by = new Map(), count = {};
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() || !g.l) continue;
    for (const t of g.m) {
      const k = catchKind(t, g.s); if (!k) continue;
      let b = by.get(g.l); if (!b) by.set(g.l, b = { missing: [], army: [], stale: [] });
      b[k].push([t, g]);
      (count[g.l] ||= { missing: 0, army: 0, stale: 0 })[k]++;
    }
  }
  const lanes = [...by].map(([l, b]) => ({ a: [...b.missing, ...b.army, ...b.stale], i: 0, w: l === 'L2' || l === 'L3' ? CATCH_WEIGHT : 1 }));
  let left = lanes.length;
  while (left && qCatch.size < CATCH_MAX) {
    left = 0;
    for (const L of lanes) {
      for (let n = 0; n < L.w && L.i < L.a.length; n++) { const [t, g] = L.a[L.i++]; qCatch.push({ season: g.s, group: g.g, tag: t, league: g.l }); }
      if (L.i < L.a.length) left++;
    }
  }
  c.backlog = count;
  console.log(`catch-up backlog: ${JSON.stringify(count)} | queued ${qCatch.size}`);
}
function nextCatch() {
  let j;
  while ((j = qCatch.pop())) {
    const k = catchKind(j.tag, j.season);
    if (!k || j.season !== cur() || nowSec() >= j.season + SEASON_SECONDS || inflight.has(`L${j.season}|${j.tag}`) || inflight.has(`A${j.season}|${j.tag}`)) continue;
    return k === 'army' ? { t: 'army', live: 1, ...j } : { t: 'log', kind: k === 'missing' ? 'new' : 'refresh', ...j };
  }
  return null;
}

// ---------- seeds ----------
async function loadSeeds() {
  const tags = [...readTagFile('seeds/players.txt'), ...parseTags(env.SEED_PLAYERS)];
  for (const tag of tags) {
    const p = S.players[tag] ||= (c.newPlayers++, {});
    p.sd = 1;
    if (p.l === 'other') p.l = undefined; // seeds are always re-checked
  }
  for (const tag of readTagFile('seeds/clans.txt')) noteClan(tag, null, 'seed');

  // current Legend I roster -> its clans (the old leaderboard repo publishes data/leaderboard.json)
  let roster = null;
  try {
    if (env.LEGEND1_ROSTER_FILE) roster = readJson(env.LEGEND1_ROSTER_FILE);
    else if (env.LEGEND1_ROSTER_URL) {
      const r = await fetch(env.LEGEND1_ROSTER_URL, { signal: AbortSignal.timeout(60000) });
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      roster = await r.json();
    }
  } catch (e) { console.warn(`Legend I roster not loaded: ${e.message}`); }
  if (roster) {
    const list = Array.isArray(roster) ? roster : roster.players || [];
    const clans = new Set();
    for (const pl of list) { const t = pl.clanTag || pl.clan?.tag; if (t) clans.add(norm(t)); }
    for (const t of clans) noteClan(t, null, 'l1');
    console.log(`Legend I roster: ${list.length} players, ${clans.size} clans`);
  } else if (!Object.keys(S.clans).length) console.log('No Legend I roster configured (LEGEND1_ROSTER_URL / LEGEND1_ROSTER_FILE): starting from player seeds only.');
}

// ---------- tasks ----------
async function doProfile(tag) {
  const p = S.players[tag]; c.profile++;
  const res = await api(`/players/${enc(tag)}`);
  if (res === undefined) { c.fail++; return false; }
  if (res === null) { p.x = 1; c.gone++; return true; }
  p.pt = nowSec(); p.n = res.name; p.th = res.townHallLevel;
  const lg = leagueOf(res), tier = leagueCode(lg);
  p.l = tier; p.ln = lg?.name || null;
  c.leagueNames[lg?.name || 'none'] = (c.leagueNames[lg?.name || 'none'] || 0) + 1;
  if (res.clan?.tag) { p.c = norm(res.clan.tag); p.cn = res.clan.name; if (isTarget(tier)) noteClan(p.c, p.cn); }
  if (p.sd && !isTarget(tier)) c.seedsOutsideTarget.push(`${tag} (${lg?.name || 'unranked'})`);
  if (!isTarget(tier)) return true;
  const cs = res.currentLeagueSeasonId, cgT = res.currentLeagueGroupTag;
  if (cs > cur()) { S.meta.season = cs; console.log(`ranked season advanced to ${cs}`); }
  if (cs && cgT) {
    const g = norm(cgT); p.cg = [g, cs];
    registerGroup(cs, g, tier); enqueueLog(cs, g, tag, tier, true);
  }
  if (!(cs >= cur() && cgT) && nowSec() > cur() + NO_GROUP_AFTER_HOURS * 3600) p.ng = cur(); // no group this week (checked again next week)
  if (CRAWL_PREVIOUS && res.previousLeagueSeasonId && res.previousLeagueGroupTag) {
    const g = norm(res.previousLeagueGroupTag); p.pg = [g, res.previousLeagueSeasonId];
    registerGroup(p.pg[1], g, null); enqueueLog(p.pg[1], g, tag, null);
  }
  return true;
}

async function doClan(tag) {
  const cl = S.clans[tag]; c.clan++;
  const res = await api(`/clans/${enc(tag)}/members`);
  if (res === undefined) { c.fail++; return false; }
  cl.ts = nowSec();
  if (res === null) { cl.gone = 1; return true; }
  let legend = 0; const items = res.items || [];
  for (const m of items) {
    if (!m.tag) continue;
    const t = norm(m.tag), lgObj = leagueOf(m);
    if (!lgObj) c.clanMembersNoLeague++;
    const tier = lgObj ? leagueCode(lgObj) : null; // null = unknown -> needs a profile
    const p = S.players[t] ||= (c.newPlayers++, {});
    p.n = m.name || p.n; p.c = tag; p.th = m.townHallLevel || p.th;
    if (!(p.cg && p.cg[1] >= cur())) { p.l = tier ?? p.l; if (lgObj) p.ln = lgObj.name; }
    if (isLegendTier(tier)) legend++;
    if (tier === null || isTarget(tier)) enqueueProfile(t);
  }
  cl.m = items.length; cl.lg = legend;
  return true;
}

const toSec = s => { const t = Date.parse(s); return Number.isFinite(t) ? Math.floor(t / 1000) : 0; };
function parseBattleTime(s) { // 20261028T123456.000Z
  const m = /^(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)/.exec(s || '');
  return m ? Math.floor(Date.UTC(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]) / 1000) : 0;
}

// The player's current army = armyShareCode of their most recent ranked attack in /battlelog
// (the league-group log has no army). Returns [code, unixTime] or null.
let battleShapeLogged = false;
async function latestArmy(tag, season = 0) {
  const bl = await api(`/players/${enc(tag)}/battlelog`);
  if (bl === undefined) return undefined; // API failure: caller may retry later
  let items = (bl?.items || (Array.isArray(bl) ? bl : [])).filter(e => e.attack === true && e.armyShareCode && BATTLE_TYPES.includes(String(e.battleType || '').toLowerCase())); // ranked AND attack: true
  const t = e => parseBattleTime(e.battleTimestamp ?? e.time ?? (typeof e.battleTime === 'string' ? e.battleTime : ''));
  // Finalizing an old week: the battle log now also holds attacks of the NEW week, so only attacks inside that week count.
  if (season) { const timed = items.filter(e => t(e) > 0); if (timed.length) items = timed.filter(e => t(e) >= season && t(e) < season + SEASON_SECONDS); }
  if (!battleShapeLogged && items.length) { battleShapeLogged = true; console.log('first ranked attack in battlelog:', JSON.stringify(items[0]).slice(0, 600)); }
  if (!items.length) return null;
  const best = items.reduce((b, e) => (t(e) > t(b) ? e : b), items[0]); // newest by time (log order if no times)
  return [best.armyShareCode, t(best)];
}

// Offense / defense summaries computed from the full league-group log, so no per-battle rows are stored.
//   o = [attacks, 3-star, 2-star, 1-star, 0-star, sum destruction %, sum trophies won attacking]
//   d = [defenses, 3-star conceded, 2-star, 1-star, 0-star (attacker got nothing), sum destruction % conceded, sum trophies won defending]
// (league trophies = offense trophies + defense trophies: defense log entries carry the trophies the DEFENDER earned)
function summarize(a, d) {
  const o = [a.length, 0, 0, 0, 0, 0, 0], df = [d.length, 0, 0, 0, 0, 0, 0];
  for (const x of a || []) { const st = Math.max(0, Math.min(3, x.stars ?? 0)); o[4 - st]++; o[5] += x.destructionPercentage ?? 0; o[6] += x.trophies ?? 0; }
  for (const x of d || []) { const st = Math.max(0, Math.min(3, x.stars ?? 0)); df[4 - st]++; df[5] += x.destructionPercentage ?? 0; df[6] += x.trophies ?? 0; }
  return { o, d: df };
}

async function doLogs(job) {
  const { kind, season, group, tag } = job;
  const res = await api(`/leaguegroup/${enc(group)}/${season}?playerTag=${enc(tag)}`);
  const p = S.players[tag] ||= {};
  p.lt ||= {};
  if (res === undefined) { c.fail++; return false; }
  if (res === null) { p.lt[season] = season + SEASON_SECONDS; c.gone++; return true; } // group gone: don't ask again
  const g = registerGroup(season, group, job.league);
  const members = (res.members || []).map(m => ({
    tag: norm(m.playerTag), name: m.playerName, clanTag: m.clanTag ? norm(m.clanTag) : null, clanName: m.clanName || null,
    trophies: m.leagueTrophies ?? 0, aw: m.attackWinCount || 0, al: m.attackLoseCount || 0, dw: m.defenseWinCount || 0, dl: m.defenseLoseCount || 0,
  }));
  const gf = S.groupFile(season, group, g.l);
  gf.fetched = nowSec();
  // one compact record per player: name/clan/trophies/totals refreshed from every response, performance + army only for the player whose log came back
  members.forEach((m, i) => {
    const r = gf.p[m.tag] ||= {};
    r.l = g.l; r.n = m.name; r.c = m.clanTag; r.cn = m.clanName; r.r = i + 1; r.tr = m.trophies; r.aw = m.aw; r.al = m.al; r.dw = m.dw; r.dl = m.dl;
    const known = S.players[m.tag]; if (known?.th && !r.th) r.th = known.th;
    if (season === cur()) noteRecord(S.players[m.tag] ||= (c.newPlayers++, {}), season, r);
  });
  const me = gf.p[tag] ||= {};
  const prevAttacks = me.o ? me.o[0] : -1;
  Object.assign(me, summarize(res.attackLogs, res.defenseLogs));
  const own = members.find(m => m.tag === tag);
  me.ok = !!own && own.aw + own.al === me.o[0] && own.dw + own.dl === me.d[0] ? 1 : 0; // log is complete when it matches the game's own win/loss totals
  if (!me.ok) c.logMismatch++;
  me.ts = nowSec();
  p.ot = me.o[6]; p.dt = me.d[6];                // offense / defense trophies, kept on the player so the priority lists need no group files
  // town hall: free when a clan scan saw them, otherwise one profile call (it never changes in-week, so only done once per player)
  if (!p.th && !job.grp) {   // group-lane reads stay at ONE call each, so a full lap over every group is ~3x faster
    const pr = await api(`/players/${enc(tag)}`);
    if (pr?.townHallLevel) { p.th = pr.townHallLevel; c.thFetched++; }
  }
  if (p.th) me.th = p.th;
  if (job.grp) {
    if (me.a && me.an === undefined && prevAttacks >= 0) me.an = prevAttacks; // remember which attack count the stored army belongs to
  } else if (ARMIES && season === cur()) {
    if (kind === 'refresh' && me.a && me.o[0] === (me.an ?? prevAttacks)) c.armySkipped = (c.armySkipped || 0) + 1; // no new attacks since the last read: the army can't have changed, save the call
    else {
      const army = await latestArmy(tag);
      if (army) { me.a = army[0]; me.at = army[1]; me.an = me.o[0]; c.armyFound++; } else c.armyNone++; // keep the previous army if the log has none now
      if (army !== undefined) usage(p, season)[3] = 1;
    }
  } else if (ARMIES && kind === 'final' && !me.a && !me.af && armySweepOpen()) {
    // week is over: everyone who still has no army gets one last look at their battle log (only attacks inside that week count)
    const army = await latestArmy(tag, season);
    if (army === undefined) c.finalFail++;
    else { me.af = 1; if (army) { me.a = army[0]; me.at = army[1]; c.armyFinal++; } else c.armyFinalNone++; }
  }
  if (season === cur()) noteRecord(p, season, me); // after the read: log count and army
  p.lt[season] = nowSec();
  const keep = Object.keys(p.lt).sort().slice(-3); // remember only the latest 3 seasons
  for (const k of Object.keys(p.lt)) if (!keep.includes(k)) delete p.lt[k];

  // every member of the group: remember the group, queue their logs, note their clans
  g.m = members.map(m => m.tag); g.ts = nowSec();
  for (const m of members) {
    const q = S.players[m.tag] ||= (c.newPlayers++, {});
    q.n = m.name || q.n;
    if (season === cur()) q.tr = m.trophies;
    if (m.clanTag) { q.c = m.clanTag; q.cn = m.clanName; noteClan(m.clanTag, m.clanName); }
    if (season === cur()) { q.cg = [group, season]; if (g.l) q.l = g.l; }
    else if (season === prev()) q.pg = [group, season];
    enqueueLog(season, group, m.tag, g.l);
  }
  if (job.grp) c.grpRefresh = (c.grpRefresh || 0) + 1;
  if (kind === 'final') c.logFinal++; else if (kind === 'refresh') c.logRefresh++; else c.log++;
  return true;
}

// Army-only pass for a finished week: players whose final log is already stored but who never got an army.
async function doArmy(job) {
  const { season, group, tag } = job;
  if (job.live) { // running week: the log is stored but there is no army
    const rec = S.groupFile(season, group, job.league).p[tag];
    if (!rec) return true;
    const army = await latestArmy(tag, season);
    if (army === undefined) { c.fail++; return false; }
    if (army) { rec.a = army[0]; rec.at = army[1]; rec.an = rec.o?.[0]; c.armyFound++; } else c.armyNone++;
    usage(S.players[tag], season)[3] = 1;
    return true;
  }
  if (!fs.existsSync(paths.groupFile(season, group))) return true; // no stored file for that group: nothing to complete
  const gf = S.groupFile(season, group, job.league);
  const me = gf.p[tag];
  if (!me || me.a || me.af) return true;       // nothing to do (already has an army / already looked)
  const army = await latestArmy(tag, season);
  if (army === undefined) { c.finalFail++; return false; }
  me.af = 1; if (army) { me.a = army[0]; me.at = army[1]; c.armyFinal++; } else c.armyFinalNone++;
  return true;
}

// ---------- scheduler ----------
// A finished week is "final" once its logs are re-read and everyone without an army has been looked at. Until then that work
// goes BEFORE the new week's logs, so the sweep runs right after the week ends (battle logs keep rolling forward).
const armySweepOpen = () => nowSec() < cur() + FINAL_WINDOW_HOURS * 3600; // cur() is when the previous week ended
const finalPending = () => !!(FINALIZE || ARMIES) && S.meta.finalSeason !== prev();
function nextTask() {
  let j;
  if (DO_FINAL && finalPending()) {
    while ((j = qFinalGrp.pop())) { if (finalGrpDue(j) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
    while ((j = qFinal.pop())) { if (logWanted('final', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
    while ((j = qArmy.pop())) { if (!inflight.has(`A${j.season}|${j.tag}`)) return { t: 'army', ...j }; }
  }
  if (DO_DISCOVER) while ((j = qFirst.pop())) { if (logWanted('new', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_DISCOVER && (discoveryTick++ % 10) < Math.round(DISCOVERY_SHARE * 10)) while ((j = qProf.pop())) { queuedProf.delete(j); if (needProfile(S.players[j]) && !inflight.has('P' + j)) return { t: 'profile', tag: j }; }
  if (DO_DISCOVER && catchTurn() && (j = nextCatch())) return j;
  if (DO_DISCOVER) while ((j = qNew.pop())) { if (logWanted('new', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_FINAL) while ((j = qFinal.pop())) { if (logWanted('final', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_FINAL && !DO_REFRESH) while ((j = qFinalLow.pop())) { if (logWanted('final', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_REFRESH && !qTop.size && Date.now() - lastTopQ > 30_000) { lastTopQ = Date.now(); fillTop(); }
  while ((j = qTop.pop())) { if (topDue(j) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_REFRESH && catchTurn() && (j = nextCatch())) return j;
  if (DO_DISCOVER) while ((j = qProf.pop())) { queuedProf.delete(j); if (needProfile(S.players[j]) && !inflight.has('P' + j)) return { t: 'profile', tag: j }; }
  if (DO_DISCOVER) for (const q of [qClan0, qClan1]) while ((j = q.pop())) { queuedClan.delete(j); const cl = S.clans[j]; if (cl && !cl.ts && !cl.gone && !inflight.has('C' + j)) return { t: 'clan', tag: j }; }
  if (DO_REFRESH && GROUP_REFRESH_MIN > 0 && (grpTick++ % 10) < Math.round(GROUP_SHARE * 10)) {
    if (!qGrp.size && Date.now() - lastGrpQ > 30_000) { lastGrpQ = Date.now(); fillGroups(); }
    while ((j = qGrp.pop())) { if (grpDue(j) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  }
  if (DO_REFRESH) while ((j = qRefresh.pop())) { if (logWanted('refresh', j.season, j.tag) && !inflight.has(`L${j.season}|${j.tag}`)) return { t: 'log', ...j }; }
  if (DO_DISCOVER) while ((j = qClan2.pop())) { const cl = S.clans[j]; if (cl && !cl.gone && !inflight.has('C' + j)) return { t: 'clan', tag: j }; }
  if ((DO_DISCOVER || DO_REFRESH) && (j = nextCatch())) return j; // every other lane is empty: catch-up takes the free turn too
  // nothing left but time remains: queue the next lap of refreshes (at most once a minute)
  if (DO_REFRESH && Date.now() - lastTopUp > 60_000 && Date.now() < deadline - 30_000) { lastTopUp = Date.now(); if (topUpRefresh()) return nextTask(); }
  return null;
}
const keyOfTask = t => t.t === 'army' ? `A${t.season}|${t.tag}` : t.t === 'log' ? `L${t.season}|${t.tag}` : t.t === 'profile' ? 'P' + t.tag : 'C' + t.tag;

// ---- priority lane: top TOP_N per league by offense trophies and by defense trophies, re-read every TOP_REFRESH_MIN minutes ----
let topSet = [], topSetAt = 0, lastTopQ = 0;
function backfillTrophies() { // one-off per week: players read before this field existed get ot / dt from their stored group file
  let n = 0;
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() || !g.l) continue;
    const gf = readGz(paths.groupFile(g.s, g.g), null); if (!gf) continue;
    for (const [t, r] of Object.entries(gf.p || {})) { const p = S.players[t]; if (p && r.o && r.d) { p.ot = r.o[6]; p.dt = r.d[6]; n++; } }
  }
  console.log(`priority lists: trophies filled in for ${n} players`);
}
function computeTopSet() {
  const by = Object.fromEntries(TOP_LEAGUES.map(l => [l, []]));
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() || !by[g.l]) continue;
    for (const t of g.m) { const p = S.players[t]; if (p && p.ot !== undefined) by[g.l].push([t, g, p]); }
  }
  const set = new Map();
  for (const arr of Object.values(by)) for (const f of ['ot', 'dt']) {
    arr.sort((a, b) => b[2][f] - a[2][f]);
    const job = ([t, g]) => set.set(t, { kind: 'refresh', season: g.s, group: g.g, tag: t, league: g.l });
    for (const x of arr.slice(0, TOP_N)) job(x);
    // A log that is behind holds too low a total, which would keep its player out of this lane for good. The group reads keep the
    // total trophies current, so total minus the stored other side is the most this side can be: take those that could make the list.
    const floor = arr.length >= TOP_N ? arr[TOP_N - 1]?.[2][f] || 0 : 0, other = f === 'ot' ? 'dt' : 'ot';
    const most = p => (p.tr || 0) - (p[other] || 0);
    arr.filter(([, g, p]) => p.u?.[0] === g.s && p.u[2] < p.u[1] && most(p) > floor)
      .sort((a, b) => most(b[2]) - most(a[2])).slice(0, TOP_N).forEach(job);
  }
  if (TOP_TH_N > 0) {
    const ths = new Map();
    const trim = arr => { arr.sort((a, b) => b[2] - a[2]); arr.length = Math.min(arr.length, TOP_TH_N); };
    for (const g of Object.values(S.groups)) {
      if (g.s !== cur() || !g.l) continue;
      for (const t of g.m) {
        const p = S.players[t];
        if (!p?.th || !(p.tr > 0) || p.cg?.[1] !== g.s) continue;
        let arr = ths.get(p.th); if (!arr) ths.set(p.th, arr = []);
        arr.push([t, g, p.tr]);
        if (arr.length >= TOP_TH_N * 4) trim(arr);
      }
    }
    for (const arr of ths.values()) {
      trim(arr);
      for (const [t, g] of arr) if (!set.has(t)) set.set(t, { kind: S.players[t].lt?.[g.s] ? 'refresh' : 'new', season: g.s, group: g.g, tag: t, league: g.l, every: TOP_TH_REFRESH_MIN });
    }
  }
  topSet = [...set.values()]; topSetAt = Date.now();
}
function fillTop() { // queue the priority players who are due: never-read logs first, then stalest
  if (!(TOP_N > 0 || TOP_TH_N > 0)) return 0;
  if (Date.now() - topSetAt > 5 * 60_000) computeTopSet();
  const age = j => S.players[j.tag]?.lt?.[j.season] || 0;
  const due = topSet.filter(topDue).sort((a, b) => age(a) - age(b));
  for (const j of due) qTop.push(j);
  return due.length;
}
// town hall entries (j.every) are also due when never read; the league entries only once they have been read
const topDue = j => { const lt = S.players[j.tag]?.lt?.[j.season]; if (nowSec() >= j.season + SEASON_SECONDS) return false; return lt ? lt < nowSec() - (j.every || TOP_REFRESH_MIN) * 60 : !!j.every; };

// The finished week's top FINAL_TOP_N players per league by offense trophies and by defense trophies. Read from the stored group files of that week:
// the live player records (p.ot / p.dt) already hold the NEW week once refresh runs started after the rollover.
function computeFinalTop() {
  const by = new Map(), ths = new Map();
  const trim = arr => { arr.sort((a, b) => b[1] - a[1]); arr.length = Math.min(arr.length, TOP_TH_N); };
  for (const g of Object.values(S.groups)) {
    if (g.s !== prev() || !g.l) continue;
    const gf = readGz(paths.groupFile(g.s, g.g), null); if (!gf) continue;
    if (TOP_TH_N > 0) for (const [t, r] of Object.entries(gf.p || {})) { // a player with no log has no offense / defense trophies, so he is picked by total
      const th = r.th || S.players[t]?.th; if (!th || !(r.tr > 0)) continue;
      let top = ths.get(th); if (!top) ths.set(th, top = []);
      top.push([t, r.tr]); if (top.length >= TOP_TH_N * 4) trim(top);
    }
    if (!FINAL_TOP_LEAGUES.has(g.l)) continue;
    let arr = by.get(g.l); if (!arr) by.set(g.l, arr = []);
    for (const [t, r] of Object.entries(gf.p || {})) { // Legend II / III: every incomplete log gets a final read, not only the top N
      if ((r.aw || 0) + (r.al || 0) + (r.dw || 0) + (r.dl || 0) > (r.o && r.d ? r.o[0] + r.d[0] : 0)) finalTop.add(t);
      if (r.o && r.d) arr.push([t, r.o[6] || 0, r.d[6] || 0]);
    }
  }
  for (const [lg, arr] of by) {
    const before = finalTop.size;
    for (const f of [1, 2]) { arr.sort((a, b) => b[f] - a[f]); for (let i = 0; i < Math.min(FINAL_TOP_N, arr.length); i++) finalTop.add(arr[i][0]); }
    console.log(`final top ${lg}: ${arr.length} players with a log, ${finalTop.size - before} selected (top ${FINAL_TOP_N} by offense or defense trophies)`);
  }
  for (const top of ths.values()) { trim(top); for (const [t] of top) { finalTop.add(t); finalThTop.add(t); } }
  if (finalThTop.size) console.log(`final top per town hall: ${finalThTop.size} players selected (top ${TOP_TH_N} by league trophies, any league)`);
}

// ---- final group sweep: for last week's groups of the FINAL leagues not read since the week ended, ONE call (stalest member) re-reads all 100 members' final trophies ----
const finalGrpDue = j => { const g = S.groups[`${j.season}|${j.group}`]; return !!g && j.season === prev() && (g.ts || 0) < j.season + SEASON_SECONDS; };
function fillFinalGroups() {
  let n = 0;
  for (const g of Object.values(S.groups)) {
    if (g.s !== prev() || !g.l || !isTarget(g.l) || !g.m.length || (g.ts || 0) >= g.s + SEASON_SECONDS) continue;
    let best = null, bl = Infinity;
    for (const t of g.m) { const lt = S.players[t]?.lt?.[g.s] || 0; if (lt < g.s + SEASON_SECONDS && lt < bl) { bl = lt; best = t; } }
    if (best) { qFinalGrp.push({ kind: bl ? 'final' : 'new', season: g.s, group: g.g, tag: best, league: g.l, grp: 1, ts: g.ts || 0 }); n++; }
  }
  const rank = j => (j.league === 'L2' ? 0 : isFinalLeague(j.league) ? 1 : 2); // L2 first: the Legend I promotion list waits for it
  qFinalGrp.a.sort((x, y) => rank(x) - rank(y) || x.ts - y.ts); // then stalest group first
  return n;
}

// ---- group lane: one call per group whose data (all 100 members' trophies) is older than GROUP_REFRESH_MIN, stalest group first ----
let grpTick = 0, lastGrpQ = 0;
const grpDue = j => { const g = S.groups[`${j.season}|${j.group}`]; return !!g && j.season === cur() && (g.ts || 0) < nowSec() - GROUP_REFRESH_MIN * 60 && nowSec() < j.season + SEASON_SECONDS; };
function fillGroups() {
  const due = [];
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() || !g.l || !g.m.length || (g.ts || 0) >= nowSec() - GROUP_REFRESH_MIN * 60) continue;
    let best = null, bl = Infinity;                                  // the member whose own log is the stalest: that read also freshens his stats
    for (const t of g.m) { const lt = S.players[t]?.lt?.[g.s] || 0; if (lt < bl) { bl = lt; best = t; } }
    if (best) due.push({ ts: g.ts || 0, j: { kind: bl ? 'refresh' : 'new', season: g.s, group: g.g, tag: best, league: g.l, grp: 1 } });
  }
  due.sort((a, b) => a.ts - b.ts);
  for (const x of due) qGrp.push(x.j);
  if (due.length) console.log(`group lane: ${due.length} groups older than ${GROUP_REFRESH_MIN} min`);
  return due.length;
}

// Everyone in this week's groups whose log is older than REFRESH_HOURS, stalest first. Called at the start of a run and again
// whenever all other work is done, so after discovery finishes the crawl keeps cycling through every player until the time is up.
let lastTopUp = 0;
function topUpRefresh() {
  if (!(REFRESH_HOURS > 0)) return 0;
  const jobs = [];
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() || !g.l) continue;
    for (const t of g.m) if (logWanted('refresh', g.s, t)) jobs.push([S.players[t].lt[g.s], g, t]); // light tuples: job objects are only built for the stalest QUEUE_MAX
  }
  jobs.sort((a, b) => a[0] - b[0]);
  if (jobs.length > QUEUE_MAX) c.queueDropped += jobs.length - QUEUE_MAX;
  const n = Math.min(jobs.length, QUEUE_MAX);
  for (let i = 0; i < n; i++) { const [, g, t] = jobs[i]; qRefresh.push({ kind: 'refresh', season: g.s, group: g.g, tag: t, league: g.l }); }
  return n;
}

function buildQueues() {
  if (DO_FINAL && FINAL_TOP_N > 0 && finalPending()) computeFinalTop();
  if (DO_REFRESH && TOP_N > 0 && S.meta.topIdx !== cur()) { backfillTrophies(); S.meta.topIdx = cur(); }
  // players that still need a profile (seeds first)
  for (const t in S.players) if (S.players[t].sd) enqueueProfile(t);
  // Weighted round-robin across leagues (was: all PROFILE_FIRST players, then everyone else). A profile that finds a group registers up to 100 players of that league,
  // so every league needs profiles from the start of the week or the lower leagues (Electro 32 and below) get no stats until L2/L3 are done (~2 days).
  // PROFILE_FIRST leagues get PROFILE_WEIGHT slots per cycle, every other league 1.
  { const buckets = new Map();
    for (const t in S.players) { const p = S.players[t]; if (!needProfile(p)) continue; const k = p.l || '?'; if (!buckets.has(k)) buckets.set(k, []); buckets.get(k).push(t); } // only players that need a profile: most of the 5M are group-member stubs that don't
    const lanes = [...buckets.entries()].map(([k, a]) => ({ a, i: 0, w: PROFILE_FIRST.includes(k) ? PROFILE_WEIGHT : 1 }));
    let left = lanes.length;
    while (left && qProf.size < QUEUE_MAX) { left = 0; for (const L of lanes) { for (let n = 0; n < L.w && L.i < L.a.length; n++) enqueueProfile(L.a[L.i++]); if (L.i < L.a.length) left++; } }
  }
  // groups found by a profile whose first log never ran (run ended first): nothing else would ever read them
  for (const t in S.players) { const p = S.players[t]; if (p.cg && p.cg[1] === cur()) { const g = S.groups[`${p.cg[1]}|${p.cg[0]}`]; if (g && g.l && !g.m.length) enqueueLog(cur(), g.g, t, g.l, true); } }
  // unfinished clans
  for (const t in S.clans) {
    const cl = S.clans[t];
    if (!cl.ts && !cl.gone && !queuedClan.has(t)) { const q = cl.src === 'found' ? qClan1 : qClan0; if (q.size >= QUEUE_MAX) c.queueDropped++; else { queuedClan.add(t); q.push(t); } }
    else if (cl.ts && !cl.gone && nowSec() - cl.ts > CLAN_TTL_HOURS * 3600) { if (qClan2.size >= QUEUE_MAX) c.queueDropped++; else qClan2.push(t); }
  }
  // logs still missing (previous run stopped early) / due for a live refresh
  for (const g of Object.values(S.groups)) {
    if (g.s !== cur() && g.s !== prev()) continue;
    if (!g.l && !CRAWL_PREVIOUS) continue;
    if (g.s === prev() && finalTop && !FINAL_TOP_LEAGUES.has(g.l) && !g.m.some(t => finalThTop.has(t))) continue; // last week's other leagues: group sweep only, no per-player reads
    for (const t of g.m) {
      enqueueLog(g.s, g.g, t, g.l);
      if (ARMIES && g.s === prev() && isFinalLeague(g.l) && (!finalTop || finalTop.has(t)) && finalPending() && armySweepOpen() && S.players[t]?.lt?.[g.s] >= g.s + SEASON_SECONDS) qArmy.push({ season: g.s, group: g.g, tag: t, league: g.l });
    }
  }
  if (DO_REFRESH) topUpRefresh();
  if (DO_DISCOVER || DO_REFRESH) { if (S.meta.useIdx !== cur()) { backfillUsage(); S.meta.useIdx = cur(); } fillCatch(); }
  if (DO_FINAL && finalPending()) console.log(`final sweep: ${fillFinalGroups()} groups to re-read once | top players selected: ${finalTop ? finalTop.size : 'all'} | per-player logs queued: ${qFinal.size} in ${[...FINAL_LEAGUES]}, ${qFinalLow.size} in other leagues (best effort) | army sweep ${qArmy.size}`);
}

// The current ranked season id comes from the game (one profile call), not from arithmetic: only when no profile is
// available do we fall back to "anchor + n weeks".
async function probeSeason() {
  const anchor = anchorSeason();
  if (S.meta.season >= anchor) return;        // stored season is already the calendar's current one
  let probe = null, probe2 = null; // for...in: Object.entries(S.players) would build a multi-million pair array
  for (const t in S.players) { const p = S.players[t]; if (p.sd) { probe = t; break; } if (!probe2 && isTarget(p.l)) probe2 = t; }
  probe ||= probe2;
  let seen = 0;
  if (probe) { const r = await api(`/players/${enc(probe)}`); seen = r?.currentLeagueSeasonId || 0; }
  S.meta.season = seen || anchor;
  console.log(`ranked season: ${S.meta.season}${seen ? ' (confirmed by profile)' : ' (calendar guess)'}`);
}

// ---------- archived weeks ----------
// When a week is over and its stats are final, the analyze workflow saves the stats JSONs and writes stats/<season>/archived.json (scripts/archive-weeks.mjs).
// This workflow owns weeks/, so it deletes the raw data of every archived week (the next publish removes it from the crawl-data branch) and forgets its groups.
// Runs at the start, before anything is read or written, so no cached group file can bring a deleted week back.
function dropArchivedWeeks() {
  if (!fs.existsSync(paths.weeksDir)) return;
  const dropped = [];
  for (const d of fs.readdirSync(paths.weeksDir).filter(d => /^\d+$/.test(d))) {
    const s = Number(d);
    if (s >= cur() || !isArchived(s)) continue;                 // never the running week; only weeks whose stats are saved
    fs.rmSync(paths.weekDir(s), { recursive: true, force: true });
    fs.rmSync(paths.exportDir(s), { recursive: true, force: true });
    dropped.push(s);
  }
  for (const k of Object.keys(S.groups)) { const s = S.groups[k].s; if (s < cur() && isArchived(s)) delete S.groups[k]; }
  if (dropped.length) console.log(`archived weeks: raw data deleted for ${dropped.join(', ')} (their stats JSONs are kept)`);
}

// ---------- run ----------
async function worker() {
  while (!stopping && !fatal && Date.now() < deadline) {
    if (LIMIT_CALLS && apiStats.calls >= LIMIT_CALLS) break;
    const t = nextTask();
    if (!t) {
      if (!inflight.size) { if (DO_REFRESH && TOP_N > 0 && topSet.length && Date.now() < deadline - 30_000) { await sleep(5000); continue; } break; } // idle, but the priority lane comes due every TOP_REFRESH_MIN minutes: wait for it until the time is up
      await sleep(150); continue;
    }
    const k = keyOfTask(t); inflight.add(k);
    try {
      const ok = t.t === 'army' ? await doArmy(t) : t.t === 'log' ? await doLogs(t) : t.t === 'profile' ? await doProfile(t.tag) : await doClan(t.tag);
      if (!ok && t.t === 'log') { queuedLog.delete(`${t.season}|${t.tag}`); if (t.kind === 'final') c.finalFail++; }
    } catch (e) { fatal = e; } finally { inflight.delete(k); }
  }
}

const progress = () => console.log(
  `[${Math.round((Date.now() - started) / 1000)}s] calls ${apiStats.calls} | logs ${c.log + c.logFinal + c.logRefresh} profiles ${c.profile} clans ${c.clan} | ` +
  `queued: logs ${qNew.size + qFinal.size} prof ${qProf.size} clans ${qClan0.size + qClan1.size} | players ${Object.keys(S.players).length} groups ${Object.keys(S.groups).length} fail ${c.fail}`);

// ---------- live progress (read by the GitHub Pages dashboard) ----------
// With PROGRESS_FILE set, a small JSON snapshot is rewritten every 30 s; the workflow publishes it to the `crawl-progress` branch every minute.
const PROGRESS_FILE = env.PROGRESS_FILE || '';
const callSamples = [[Date.now(), 0]];
function writeProgress(state = 'crawling') {
  if (!PROGRESS_FILE) return;
  try {
    const now = Date.now();
    callSamples.push([now, apiStats.calls]);
    while (callSamples.length > 3 && now - callSamples[0][0] > 90_000) callSamples.shift();
    const [t0, k0] = callSamples[0];
    const season = cur(), byLeague = {};
    let withLogs = 0;
    for (const p of Object.values(S.players)) { byLeague[p.l || 'unknown'] = (byLeague[p.l || 'unknown'] || 0) + 1; if (p.lt?.[season]) withLogs++; }
    const wk = Object.values(S.groups).filter(g => g.s === season);
    writeJson(PROGRESS_FILE, {
      schema: 1, state, runId: env.GITHUB_RUN_ID || null, trigger: env.GITHUB_EVENT_NAME || 'local',
      startedAt: new Date(started).toISOString(), updatedAt: new Date(now).toISOString(),
      budgetMin: MAX_MINUTES, elapsedSec: Math.round((now - started) / 1000), season,
      calls: apiStats.calls, callsPerSec: now > t0 ? +((apiStats.calls - k0) / ((now - t0) / 1000)).toFixed(1) : 0,
      errors: Object.values(apiStats.errors).reduce((n, x) => n + x, 0),
      counts: { logs: c.log + c.logFinal + c.logRefresh, profiles: c.profile, clans: c.clan, fail: c.fail, newPlayers: c.newPlayers, newGroups: c.newGroups, newClans: c.newClans, armyFound: c.armyFound, armyNone: c.armyNone },
      totals: { players: Object.keys(S.players).length, clans: Object.keys(S.clans).length, groups: Object.keys(S.groups).length,
                weekGroups: wk.length, weekPlayersInGroups: wk.reduce((n, g) => n + g.m.length, 0), playersWithLogsThisWeek: withLogs },
      playersByLeague: byLeague,
      remaining: { newLogs: qNew.size, finalLogs: qFinal.size, armySweep: qArmy.size, profiles: qProf.size, clans: qClan0.size + qClan1.size },
    });
  } catch (e) { console.warn('progress file not written:', e.message); }
}

function runSummary() {
  const byLeague = {};
  for (const p of Object.values(S.players)) byLeague[p.l || 'unknown'] = (byLeague[p.l || 'unknown'] || 0) + 1;
  const season = cur();
  const done = Object.values(S.players).filter(p => p.lt?.[season]).length;
  return {
    finishedAt: new Date().toISOString(), mode: MODE, minutes: +((Date.now() - started) / 60000).toFixed(1), season, apiBase: API_BASE,
    calls: apiStats.calls, errors: apiStats.errors, counts: c, playersByLeague: byLeague,
    totals: { players: Object.keys(S.players).length, clans: Object.keys(S.clans).length, groups: Object.keys(S.groups).length, playersWithLogsThisSeason: done },
    remaining: { newLogs: qNew.size, finalLogs: qFinal.size, profiles: qProf.size, clans: qClan0.size + qClan1.size },
    memStop, heapLimitMB: Math.round(heapLimit / 1048576),
    stoppedBecause: fatal ? `error: ${fatal.message}` : memStop ? 'memory guard' : stopping ? 'signal' : LIMIT_CALLS && apiStats.calls >= LIMIT_CALLS ? 'call limit' : Date.now() >= deadline ? 'time budget' : 'nothing left to do',
  };
}

for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { console.log(`${sig}: finishing in-flight calls and saving`); stopping = true; });

// One-off migration: before every league was stored, any non-Legend league was filed as 'other'. Re-file those by their stored league name
// (players without one are cleared and get re-checked when their clan is next scanned).
{ let n = 0; for (const p of Object.values(S.players)) if (p.l === 'other') { p.l = p.ln ? leagueCode({ name: p.ln }) : undefined; n++; } if (n) console.log(`migrated ${n} players filed as 'other' to per-league codes`); }
await loadSeeds();
await probeSeason();
dropArchivedWeeks();
buildQueues();
console.log(`season ${cur()} | targets ${TARGET_ALL ? 'ALL' : [...TARGETS]} | ${Object.keys(S.players).length} known players, ${Object.keys(S.clans).length} clans, ${Object.keys(S.groups).length} groups | ` +
  `queued: logs ${qNew.size + qFinal.size}, profiles ${qProf.size}, clans ${qClan0.size + qClan1.size} | mode ${MODE} | budget ${MAX_MINUTES} min @ ${env.MAX_RPS ?? 20} rps`);

writeProgress('crawling');
const ticker = setInterval(() => { progress(); writeProgress('crawling'); }, 30_000);
// Memory guard (see MEM_STOP): two checks in a row above the threshold -> stop taking jobs; the normal shutdown below then saves and exits 0.
const heapLimit = v8.getHeapStatistics().heap_size_limit;
let memHigh = 0;
const memGuard = MEM_STOP > 0 ? setInterval(() => {
  const used = process.memoryUsage().heapUsed;
  memHigh = used > MEM_STOP * heapLimit ? memHigh + 1 : 0;
  if (memHigh >= 2 && !memStop) { memStop = true; stopping = true; console.warn(`memory guard: heap ${Math.round(used / 1048576)} MB is above ${Math.round(MEM_STOP * 100)}% of the ${Math.round(heapLimit / 1048576)} MB limit - no new jobs, saving and exiting`); }
}, 5000) : null;
const saver = setInterval(() => { try { S.save(); } catch (e) { console.warn('autosave failed', e.message); } }, SAVE_EVERY_MIN * 60_000);
// Workers stop on their own at the deadline. If one is stuck inside a call that never returns, wait a short grace period and carry on
// without it (its result is simply lost) instead of hanging until the job's 55 min limit cancels everything.
const GRACE_MS = 120_000;
let graceTimer;
const giveUp = new Promise(resolve => { graceTimer = setTimeout(() => resolve('late'), Math.max(0, deadline + GRACE_MS - Date.now())); });
const finished = await Promise.race([Promise.all(Array.from({ length: CONCURRENCY }, worker)).then(() => 'done'), giveUp]);
clearTimeout(graceTimer);
if (finished === 'late') console.warn(`${inflight.size} task(s) still running ${GRACE_MS / 1000}s after the deadline: abandoning them and saving what we have`);
clearInterval(ticker); clearInterval(saver); if (memGuard) clearInterval(memGuard);

S.meta.lastRun = nowSec();
// Last week is final once every log was re-read and nobody without an army is left to look at (nothing failed, nothing left in the queues).
if (DO_FINAL && finalPending() && !fatal && !stopping && !qFinalGrp.size && !qFinal.size && !qArmy.size && !c.finalFail && !inflight.size && (MODE === 'all' || !c.grpRefresh)) { // a group sweep may reveal more incomplete logs: check again next run
  S.meta.finalSeason = prev(); S.meta.finalAt = nowSec();
  console.log(`week ${prev()} is final: ${c.armyFinal} armies found in the final sweep, ${c.armyFinalNone} players have none`);
}
const dropped = S.pruneWeeks(KEEP_WEEKS);
if (dropped.length) console.log(`pruned old weeks: ${dropped.join(', ')}`);
S.save();
progress();
const summary = runSummary();
writeJson(paths.lastRun, summary, true);
writeProgress(fatal ? 'failed' : 'analyzing');
console.log(JSON.stringify(summary, null, 2));
if (env.GITHUB_STEP_SUMMARY) {
  const fs = await import('node:fs');
  fs.appendFileSync(env.GITHUB_STEP_SUMMARY, `### Legend ranked crawl\n\n\`\`\`json\n${JSON.stringify(summary, null, 2)}\n\`\`\`\n`);
}
if (fatal) { console.error(fatal); process.exit(1); }
process.exit(0); // everything is saved: don't wait for abandoned sockets or timers
