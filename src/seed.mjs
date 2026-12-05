// npm run seed -- #TAG1 #TAG2 [--clan #CLANTAG]   appends to seeds/players.txt (or seeds/clans.txt) and de-duplicates
import fs from 'node:fs';
import { norm, readTagFile } from './lib.mjs';

const args = process.argv.slice(2);
const clanMode = new Set();
const players = [], clans = [];
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--clan') { const t = args[++i]; if (t) clans.push(norm(t)); }
  else if (args[i].replace(/^#+/, '').length >= 4) players.push(norm(args[i]));
}
function append(file, tags, label) {
  if (!tags.length) return;
  const have = new Set(readTagFile(file));
  const add = [...new Set(tags)].filter(t => !have.has(t));
  if (add.length) fs.appendFileSync(file, (fs.readFileSync(file, 'utf8').endsWith('\n') ? '' : '\n') + add.join('\n') + '\n');
  console.log(`${label}: added ${add.length}, already present ${tags.length - add.length}`);
}
append('seeds/players.txt', players, 'players');
append('seeds/clans.txt', clans, 'clans');
if (!players.length && !clans.length) console.log('usage: npm run seed -- #PLAYERTAG [#MORE ...] [--clan #CLANTAG]');
