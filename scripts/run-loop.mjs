#!/usr/bin/env node
// Crawl for RUN_MINUTES (default 30), analyze, then rest for BREAK_MINUTES (default 30), forever.
//   npm run loop                       (Ctrl-C stops after saving)
//   RUN_MINUTES=30 BREAK_MINUTES=30 ANALYZE=1 npm run loop
// The break starts when the crawl AND the analysis have finished, so it is always a full break.
import { spawn } from 'node:child_process';

const RUN = Number(process.env.RUN_MINUTES) || 30;
const BREAK = Number(process.env.BREAK_MINUTES ?? 30);
const ANALYZE = (process.env.ANALYZE ?? '1') !== '0';
let stopping = false, child = null;
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => { stopping = true; child?.kill(sig); console.log(`[loop] ${sig}: stopping after the current step saves`); });

const run = (file, extraEnv = {}, extraArgs = []) => new Promise(resolve => {
  child = spawn(process.execPath, [file, ...extraArgs], { stdio: 'inherit', env: { ...process.env, ...extraEnv } });
  child.on('exit', code => { child = null; resolve(code); });
});
const sleep = ms => new Promise(r => { const t = setTimeout(r, ms); const i = setInterval(() => { if (stopping) { clearTimeout(t); clearInterval(i); r(); } }, 1000); setTimeout(() => clearInterval(i), ms + 1000); });

while (!stopping) {
  console.log(`[loop] ${new Date().toISOString()} crawl for ${RUN} min`);
  const code = await run('src/crawl.mjs', { MAX_MINUTES: String(RUN) });
  if (code) console.warn(`[loop] crawl exited with code ${code}`);
  if (ANALYZE && !stopping) await run('src/analyze.mjs', {}, ['--season', 'recent']);
  if (stopping) break;
  console.log(`[loop] ${new Date().toISOString()} break for ${BREAK} min`);
  await sleep(BREAK * 60_000);
}
console.log('[loop] stopped');
