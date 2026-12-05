#!/usr/bin/env node
// Refreshes vendor/armyids.js, army.js and stats.js (the army decoder) from the live coc-leaderboard website, so new troops, heroes
// and equipment are named correctly. Keeps the vendored copies when the site can't be reached.
import fs from 'node:fs';
import path from 'node:path';
const base = (process.env.SITE_BASE_URL || 'https://legendstats.pages.dev/').replace(/\/?$/, '/');
const target = path.resolve(process.argv[2] || 'vendor');
const files = ['armyids.js', 'army.js', 'stats.js'];
try {
  const got = new Map();
  for (const f of files) {
    const r = await fetch(new URL(f, base), { signal: AbortSignal.timeout(30000) });
    if (!r.ok) throw new Error(`${f}: HTTP ${r.status}`);
    const t = await r.text();
    if (!t.trim() || /^\s*<!doctype html/i.test(t)) throw new Error(`${f}: not JavaScript`);
    got.set(f, t);
  }
  if (!got.get('armyids.js').includes('const ARMY_IDS =')) throw new Error('armyids.js has no ID table');
  fs.mkdirSync(target, { recursive: true });
  for (const [f, t] of got) fs.writeFileSync(path.join(target, f), t);
  console.log(`[site-sync] updated ${files.join(', ')} from ${base}`);
} catch (e) {
  console.warn(`[site-sync] could not refresh (${e.message}); keeping the vendored copies in ${target}`);
}
