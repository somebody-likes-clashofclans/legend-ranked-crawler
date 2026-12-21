import fs from 'node:fs';
import { paths, readGz, writeGz, readJson, writeJson, readPlayers, writePlayers } from './lib.mjs';

// Everything the crawler remembers between runs.
//
//  state/players/NN.json.gz (sharded by tag hash; was one players.json.gz, which hit GitHub's 100 MB limit)   tag -> { n name, c clanTag, cn clanName, th, l league tier code (L1/L2/L3 = Legend I/II/III, otherwise the league name as a slug, e.g. electro-32; unranked = none), ln league name,
//                                   cg [groupTag, season] this week's ranked group, pg [groupTag, season] last week's,
//                                   pt profile fetched (unix s), lt { season: unix s of last log fetch }, x 1 = player gone, sd 1 = seed }
//  state/clans.json.gz     tag -> { n name, ts last scanned, m members, lg legend members, src 'l1' | 'seed' }
//  state/groups.json.gz    "season|groupTag" -> { s season, g groupTag, l league tier or null, m [member tags], ts }
//  state/meta.json         { season: current ranked season id, ... }
//  weeks/<season>/groups/<groupTag>.json.gz   the actual data: one compact record per player (see README)
export class Store {
  constructor() {
    this.players = readPlayers();
    this.clans = readGz(paths.clans, {});
    this.groups = readGz(paths.groups, {});
    this.meta = readJson(paths.meta, {});
    this.groupFiles = new Map();
    this.dirty = new Set();
  }

  groupFile(season, group, league) {
    const key = `${season}|${group}`;
    let f = this.groupFiles.get(key);
    if (!f) {
      f = readGz(paths.groupFile(season, group), null) ||
        { v: 2, season, group, league: league ?? null, fetched: 0, p: {} };
      this.groupFiles.set(key, f);
    }
    if (league && !f.league) f.league = league;
    this.dirty.add(key);
    return f;
  }

  save() {
    writePlayers(this.players);
    writeGz(paths.clans, this.clans);
    writeGz(paths.groups, this.groups);
    writeJson(paths.meta, this.meta, true);
    for (const key of this.dirty) {
      const f = this.groupFiles.get(key);
      if (f) writeGz(paths.groupFile(f.season, f.group), f);
    }
    this.dirty.clear();
    // keep memory bounded on very long runs: group files are re-read from disk if needed again
    if (this.groupFiles.size > 400) this.groupFiles.clear();
  }

  pruneWeeks(keep) {
    if (!keep || !fs.existsSync(paths.weeksDir)) return [];
    const weeks = fs.readdirSync(paths.weeksDir).filter(d => /^\d+$/.test(d)).sort();
    const drop = weeks.slice(0, Math.max(0, weeks.length - keep));
    for (const w of drop) for (const base of ['weeks', 'export']) // never 'stats': the stats JSONs of every week are kept forever
      fs.rmSync(`${paths.weeksDir}/../${base}/${w}`, { recursive: true, force: true });
    return drop;
  }
}
