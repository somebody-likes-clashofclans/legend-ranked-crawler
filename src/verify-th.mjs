// npm run verify-th : players upgrade their town hall during the week, but the crawl reads each profile only once. This re-reads the profile of every player
// on the published town hall boards (stats/<season>/boards/th<N>.json.gz) and records the town hall they have NOW in
//   data/verify/th.json   { schema, season, updatedAt, players: { "#TAG": [townHall, verifiedAtSec] } }
// `npm run analyze` takes the higher of the crawled and the verified town hall for the week in progress, so an upgraded player moves to the right board.
// Stalest first, within MAX_MINUTES; a player verified less than VERIFY_HOURS ago is skipped. The town hall of a player never goes down, so the stored value only rises.
//   MAX_MINUTES (25)  time budget    VERIFY_HOURS (4)  re-verify after    VERIFY_CONCURRENCY (16)  parallel calls    MAX_RPS (api.mjs) call rate
import path from 'node:path';
import { env, DATA_DIR, nowSec, enc, readGz, readJson, writeJson, norm } from './lib.mjs';
import { api, apiStats } from './api.mjs';

const MAX_MIN = Number(env.MAX_MINUTES ?? 25), MIN_AGE = Number(env.VERIFY_HOURS ?? 4) * 3600, WORKERS = Number(env.VERIFY_CONCURRENCY ?? 16), KEEP = 14 * 86400;
const FILE = path.join(DATA_DIR, 'verify', 'th.json');

const cur = readJson(path.join(DATA_DIR, 'stats', 'current.json'));
const bdir = cur?.season && path.join(DATA_DIR, 'stats', String(cur.season), 'boards');
const idx = bdir && readJson(path.join(bdir, 'index.json'));
if (!idx?.scopes) { console.log('verify-th: no published town hall boards yet, nothing to do'); process.exit(0); }

const prev = readJson(FILE, null)?.players || {};
const onBoard = new Map();                                   // tag -> town hall the board has it under
for (const scope of Object.keys(idx.scopes)) {
  const b = readGz(path.join(bdir, scope + '.json.gz')); if (!b) continue;
  for (const r of b.rows) onBoard.set(r[0], b.th);
}
const now = nowSec(), deadline = Date.now() + MAX_MIN * 60_000;
const queue = [...onBoard.keys()].filter(t => !(prev[t]?.[1] > now - MIN_AGE)).sort((a, b) => (prev[a]?.[1] || 0) - (prev[b]?.[1] || 0));
console.log(`verify-th: ${onBoard.size} players on the boards, ${queue.length} due (season ${cur.season})`);

let done = 0, changed = 0, failed = 0;
const moves = {};
function save() {
  for (const [t, v] of Object.entries(prev)) if (!onBoard.has(t) && v[1] < now - KEEP) delete prev[t];
  writeJson(FILE, { schema: 1, season: cur.season, updatedAt: new Date().toISOString(), players: prev });
}
async function worker() {
  for (;;) {
    if (Date.now() > deadline) return;
    const tag = queue.shift(); if (!tag) return;
    let res;
    try { res = await api('/players/' + enc(norm(tag))); } catch (e) { console.warn('verify-th: stopping, ' + e.message); queue.length = 0; return; }
    const th = res?.townHallLevel;
    if (!th) { failed++; continue; }                         // gone or API trouble: try again next run
    const was = onBoard.get(tag) || 0, stored = prev[tag]?.[0] || 0;
    if (th > was) { changed++; const k = `TH${was}->TH${th}`; moves[k] = (moves[k] || 0) + 1; }
    prev[tag] = [Math.max(th, stored), nowSec()];
    if (++done % 3000 === 0) { save(); console.log(`verify-th: ${done} verified, ${changed} upgraded since the boards were built`); }
  }
}
await Promise.all(Array.from({ length: WORKERS }, worker));
save();
console.log(`verify-th: verified ${done}, ${changed} upgraded${Object.keys(moves).length ? ' (' + Object.entries(moves).map(([k, v]) => k + ' x' + v).join(', ') + ')' : ''}, ${failed} unreadable, ${queue.length} still due; ${apiStats.calls} API calls`);
