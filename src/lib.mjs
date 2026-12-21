import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

export const env = process.env;
export const sleep = ms => new Promise(r => setTimeout(r, ms));
export const nowSec = () => Math.floor(Date.now() / 1000);

// "##RUYJGJ9Q", " ruyjgj9q " -> "#RUYJGJ9Q"  (CoC tags never contain the letter O: it is always a zero)
export const norm = t => '#' + String(t).trim().replace(/^#+/, '').toUpperCase().replace(/O/g, '0');
export const enc = t => encodeURIComponent(t);

export const SEASON_SECONDS = 7 * 86400;

// ---------- league names ----------
// The API reports the ranked league as leagueTier (newer) and/or league (older field).
// Returns 'L1' | 'L2' | 'L3' | 'other' ("Legend League III" -> L3). A plain "Legend League" with no
// numeral is returned as 'other' and counted in the run summary so it is visible.
export const leagueOf = p => p?.leagueTier || p?.league || null;
export function legendTier(lg) {
  const name = String(lg?.name || '').trim().toLowerCase();
  if (!name.startsWith('legend')) return 'other';
  const rest = name.replace(/^legend(?:\s+league)?/, '').trim();
  if (/^(iii|3)$/.test(rest)) return 'L3';
  if (/^(ii|2)$/.test(rest)) return 'L2';
  if (/^(i|1)$/.test(rest)) return 'L1';
  return 'other';
}

// Tier code for ANY league, so every league can be crawled and stored:
//   Legend I/II/III -> 'L1' | 'L2' | 'L3'   (unchanged)
//   any other named league -> its name as a slug without the word "league" ("Electro League 32" -> 'electro-32', "Dragon League" -> 'dragon')
//   no league at all -> 'unranked' (never in a ranked group, so never crawled)
// The full league name is still stored per player (ln), so nothing is lost if a slug ever needs to change.
export function leagueCode(lg) {
  if (!lg) return 'unranked';
  const t = legendTier(lg);
  if (t !== 'other') return t;
  const slug = String(lg.name || '').trim().toLowerCase().replace(/\bleague\b/g, ' ').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return slug || 'unranked';
}
// The leagues crawled / analyzed by default: Dragon 28-30, Electro 31-33, Legend II and III. TARGET_LEAGUES / ANALYZE_LEAGUES override it ('ALL' = every league).
export const DEFAULT_LEAGUES = 'dragon-28,dragon-29,dragon-30,electro-31,electro-32,electro-33,L2,L3';
export const isLegendTier = t => t === 'L1' || t === 'L2' || t === 'L3';

// ---------- json / gz json ----------
export function readGz(file, fallback = null) {
  try { return JSON.parse(zlib.gunzipSync(fs.readFileSync(file))); } catch { return fallback; }
}
export function writeGz(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp';
  fs.writeFileSync(tmp, zlib.gzipSync(JSON.stringify(obj), { level: 6 }));
  fs.renameSync(tmp, file);
}
// ---------- sharded players state ----------
// One players.json.gz outgrew GitHub's 100 MB per-file push limit (~4.9M players), so the map is split across
// PLAYER_SHARDS files by a stable hash of the tag. Reading merges whatever shards exist (any shard count) and
// falls back to the legacy single file, so old data migrates on the first save.
export const PLAYER_SHARDS = Number(env.PLAYER_SHARDS || 64);
const shardOf = (tag, n) => { let h = 2166136261; for (let i = 0; i < tag.length; i++) { h ^= tag.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) % n; };
export function readPlayers() {
  const out = {};
  if (fs.existsSync(paths.playersDir)) {
    for (const f of fs.readdirSync(paths.playersDir).filter(f => /^\d+\.json\.gz$/.test(f)).sort()) Object.assign(out, readGz(path.join(paths.playersDir, f), {}));
    if (Object.keys(out).length) return out;
  }
  return readGz(paths.players, {});
}
export function writePlayers(players) {
  const parts = Array.from({ length: PLAYER_SHARDS }, () => ({}));
  for (const tag in players) parts[shardOf(tag, PLAYER_SHARDS)][tag] = players[tag]; // for...in: Object.entries() would build a multi-million pair array on every autosave
  fs.mkdirSync(paths.playersDir, { recursive: true });
  const keep = new Set();
  parts.forEach((part, i) => { const name = String(i).padStart(2, '0') + '.json.gz'; keep.add(name); writeGz(path.join(paths.playersDir, name), part); });
  for (const f of fs.readdirSync(paths.playersDir)) if (!keep.has(f)) fs.rmSync(path.join(paths.playersDir, f), { force: true }); // stale shards from a different shard count
  fs.rmSync(paths.players, { force: true });                                                                                   // legacy single file
}
export function readJson(file, fallback = null) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return fallback; }
}
export function writeJson(file, obj, pretty = false) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(obj, null, pretty ? 2 : 0));
}

// ---------- tag files ----------
// One tag per line; anything after the first whitespace is a comment; lines starting with "# " are comments.
export function readTagFile(file) {
  if (!fs.existsSync(file)) return [];
  const out = [];
  for (const raw of fs.readFileSync(file, 'utf8').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^#\s/.test(line) || line === '#') continue;
    const tok = line.split(/\s+/)[0];
    if (/^#*[0-9A-Za-z]{4,}$/.test(tok)) out.push(norm(tok));
  }
  return out;
}
export const parseTags = s => String(s || '').split(/[\s,;]+/).filter(t => /^#*[0-9A-Za-z]{4,}$/.test(t)).map(norm);

// ---------- layout ----------
export const DATA_DIR = env.DATA_DIR || 'data';
export const paths = {
  players: path.join(DATA_DIR, 'state', 'players.json.gz'),        // legacy single file (read for migration, then removed)
  playersDir: path.join(DATA_DIR, 'state', 'players'),             // sharded: players/00.json.gz ... (each stays far below GitHub's 100 MB file limit)
  clans: path.join(DATA_DIR, 'state', 'clans.json.gz'),
  groups: path.join(DATA_DIR, 'state', 'groups.json.gz'),
  meta: path.join(DATA_DIR, 'state', 'meta.json'),
  lastRun: path.join(DATA_DIR, 'state', 'last-run.json'),
  weeksDir: path.join(DATA_DIR, 'weeks'),
  weekDir: season => path.join(DATA_DIR, 'weeks', String(season)),
  groupFile: (season, group) => path.join(DATA_DIR, 'weeks', String(season), 'groups', group.replace('#', '') + '.json.gz'),
  exportDir: season => path.join(DATA_DIR, 'export', String(season)),
};

export const iso = s => (s ? new Date(s * 1000).toISOString().replace('.000Z', 'Z') : '');

// A week is archived once its stats are final and saved (stats/<season>/archived.json, written by scripts/archive-weeks.mjs): its raw data
// (weeks/<season>, stats/<season>/players, names) is deleted and the week is never read or analysed again. The stats JSONs are never deleted.
export const archivedMarker = season => path.join(DATA_DIR, 'stats', String(season), 'archived.json');
export const isArchived = season => fs.existsSync(archivedMarker(season));
