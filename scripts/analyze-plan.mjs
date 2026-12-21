// node scripts/analyze-plan.mjs                 -> prints the --season value for src/analyze.mjs: "latest" or "recent"
// node scripts/analyze-plan.mjs --stamp <plan>  -> after a successful analyze: records what the FINAL week's stats were built from
//
// Analyzing a week takes many minutes (3M+ players), and the previous week is usually FINAL: it never changes again, yet `--season recent` rebuilt it
// on every run, which pushed the analyze step past its time limit. So:
//   "latest"  the previous week is final AND its stats carry a stamp that matches the current code, vendor decoder, league filter and week data
//             -> only the newest week is analysed
//   "recent"  anything else, including every doubt or error (the old behaviour: newest + previous week)
// ANALYZE_FORCE=1 (the `force` input of the workflow) always answers "recent". Reasons are logged to stderr; stdout holds only the answer.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const DATA_DIR = process.env.DATA_DIR || 'data';
const SITE_DIR = process.env.SITE_DIR || 'vendor';
const ROOT = fileURLToPath(new URL('..', import.meta.url));
const readJson = f => { try { return JSON.parse(fs.readFileSync(f, 'utf8')); } catch { return null; } };
const log = m => console.error(`[analyze-plan] ${m}`);

const weeks = () => {
  const dir = path.join(DATA_DIR, 'weeks');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter(d => /^\d+$/.test(d)).map(Number).sort((a, b) => a - b) : [];
};
// everything that decides what analyze writes, besides the week data
function codeFingerprint() {
  const files = ['src/analyze.mjs', 'src/classifier-patch.mjs', 'src/lib.mjs'].map(f => path.join(ROOT, f))
    .concat(['armyids.js', 'army.js', 'stats.js'].map(n => path.join(SITE_DIR, n)));
  const h = crypto.createHash('sha1');
  for (const f of files) { h.update(path.basename(f) + '\0'); try { h.update(fs.readFileSync(f)); } catch { h.update('missing'); } }
  h.update('\0' + String(process.env.ANALYZE_LEAGUES || ''));
  return h.digest('hex');
}
// cheap signature of a week's group files (count:bytes), so a repaired week is noticed
function dataSignature(season) {
  const dir = path.join(DATA_DIR, 'weeks', String(season), 'groups');
  let n = 0, bytes = 0;
  if (fs.existsSync(dir)) for (const f of fs.readdirSync(dir)) { try { bytes += fs.statSync(path.join(dir, f)).size; n++; } catch { /* vanished */ } }
  return `${n}:${bytes}`;
}
const stateMeta = () => readJson(path.join(DATA_DIR, 'state', 'meta.json')) || {};
const statsDir = season => path.join(DATA_DIR, 'stats', String(season));

function plan() {
  const no = why => { log(`analysing the last two weeks: ${why}`); return 'recent'; };
  if (/^(1|true)$/i.test(process.env.ANALYZE_FORCE || '')) return no('forced');
  const w = weeks();
  if (w.length < 2) return no('fewer than two weeks of data');
  const prev = w.at(-2), state = stateMeta();
  if (fs.existsSync(path.join(statsDir(prev), 'archived.json'))) { log(`week ${prev} is archived: analysing only the newest week`); return 'latest'; }
  if (!state.finalAt || Number(state.finalSeason) !== prev) return no(`week ${prev} is not the final week`);
  const dir = statsDir(prev), meta = readJson(path.join(dir, 'meta.json')), stamp = readJson(path.join(dir, 'analyze-stamp.json'));
  if (!meta || !meta.final || meta.finalizedAt !== state.finalAt) return no(`stats of week ${prev} are not final / not from this finalize`);
  if (!stamp) return no(`stats of week ${prev} have no stamp yet`);
  if (stamp.finalAt !== state.finalAt) return no('stamp is from another finalize');
  if (stamp.fingerprint !== codeFingerprint()) return no('analyze code, decoder or league filter changed');
  if (stamp.data !== dataSignature(prev)) return no(`week data of ${prev} changed`);
  for (const f of ['summary.json', 'report.md', 'scopes', 'armies', 'players']) if (!fs.existsSync(path.join(dir, f))) return no(`stats of week ${prev} are incomplete (${f} missing)`);
  log(`week ${prev} is final and already analysed from the same data and code: analysing only the newest week`);
  return 'latest';
}

function stamp(done) {
  const w = weeks(), state = stateMeta(), s = Number(state.finalSeason);
  const analysed = done === 'latest' ? [w.at(-1)] : w.slice(-2);   // the weeks the analyze step just rebuilt (or, for "latest", kept)
  if (!state.finalAt || !analysed.includes(s)) return log('no final week in this run, nothing to stamp');
  const meta = readJson(path.join(statsDir(s), 'meta.json'));
  if (!meta || !meta.final || meta.finalizedAt !== state.finalAt) return log(`stats of week ${s} are not final, nothing to stamp`);
  fs.writeFileSync(path.join(statsDir(s), 'analyze-stamp.json'), JSON.stringify({ finalAt: state.finalAt, fingerprint: codeFingerprint(), data: dataSignature(s), at: new Date().toISOString() }));
  log(`stamped week ${s}`);
}

const argv = process.argv.slice(2);
try {
  if (argv[0] === '--stamp') stamp(argv[1] || 'recent');
  else console.log(plan());
} catch (e) {
  log(`error: ${e?.stack || e}`);
  if (argv[0] !== '--stamp') console.log('recent');
}
