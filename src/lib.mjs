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
  players: path.join(DATA_DIR, 'state', 'players.json.gz'),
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
