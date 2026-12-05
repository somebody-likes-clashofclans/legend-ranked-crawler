// Tiny fake Clash of Clans API for testing the crawler offline:  node scripts/mock-api.mjs [port]
// World: 1,000 Legend II + 800 Legend III + 300 Legend I players, 25 per clan, groups of 100 per league.
import http from 'node:http';

const PORT = Number(process.argv[2]) || 8787;
const SEASON = 1796014800;
const A = '0289PYLQGRJCUV';
let seed = 7; const rnd = () => (seed = (seed * 1664525 + 1013904223) % 4294967296) / 4294967296;
const tag = i => '#' + Array.from({ length: 8 }, (_, k) => A[(i * 31 + k * 17 + (i >> (k + 1))) % A.length]).join('') + (i % 10);

const players = [];
const mk = (n, tier, name) => { for (let i = 0; i < n; i++) players.push({ tag: tag(players.length + 1000), name: `${name}${i}`, tier, th: 17 + (i % 3) }); };
mk(1000, 'II', 'L2_'); mk(800, 'III', 'L3_'); mk(300, 'I', 'L1_');
// clans deliberately cross group boundaries (i % 84), so clan scans are what leads to new groups
players.forEach((p, i) => { const k = i % 84; p.clan = '#CLAN' + String(k).padStart(3, '0'); p.clanName = 'Clan ' + k; });
const byTag = new Map(players.map(p => [p.tag, p]));
const groups = new Map(); // groupTag -> members
for (const tier of ['II', 'III', 'I']) {
  const list = players.filter(p => p.tier === tier);
  for (let g = 0; g * 100 < list.length; g++) {
    const gt = '#G' + tier.length + String(g).padStart(3, '0');
    const mem = list.slice(g * 100, g * 100 + 100);
    mem.forEach(p => (p.group = gt));
    groups.set(gt, mem);
  }
}
const BASE = 'h0p8e14_32-1p9e39_48-2p7e19_4-7p4e60_59i1x75-5x84d1x9-1x109u1x58-5x147-1x97-2x123-3x80-1x3-3x4-1x1-1x82-1x10s3x98-2x5-1x2-1x120';
const CODES = [BASE, BASE.replace('5x147', '4x147'), BASE.replace('-1x109', '-1x109-1x9'), BASE.replace('2x123-3x80', '3x123-2x80')]; // real share-code shape, a few variants
const maxAtk = t => (t === 'III' ? 24 : 30);
const stats = new Map(); // tag -> deterministic fake week
for (const [gt, mem] of groups) for (const p of mem) {
  const na = Math.floor(maxAtk(p.tier) * (0.4 + 0.6 * rnd())), nd = Math.floor(na * 0.8);
  const t0 = SEASON + 3600;
  const mkLog = n => Array.from({ length: n }, (_, k) => {
    const opp = mem[Math.floor(rnd() * mem.length)]; const stars = rnd() < 0.8 ? 3 : 1 + Math.floor(rnd() * 2);
    return { opponentPlayerTag: opp.tag, opponentName: opp.name, stars, destructionPercentage: stars === 3 ? 100 : 60 + Math.floor(rnd() * 39), trophies: stars === 3 ? 40 : 15 + Math.floor(rnd() * 20),
             creationTime: new Date((t0 + k * 1500 + Math.floor(rnd() * 600)) * 1000).toISOString() };
  });
  const a = mkLog(na), d = mkLog(nd);
  stats.set(p.tag, { a, d, aw: a.filter(x => x.stars === 3).length, dw: d.filter(x => x.stars < 3).length });
}
const league = t => ({ id: 105000036 - (t === 'I' ? 0 : t === 'II' ? 1 : 2), name: `Legend League ${t}` });
const fmtBT = iso => iso.replace(/[-:]/g, '').replace(/\.\d+Z$/, '.000Z');
let calls = {};

http.createServer((req, res) => {
  const u = new URL(req.url, 'http://x'); const parts = u.pathname.split('/').filter(Boolean).map(decodeURIComponent);
  calls[parts[1]] = (calls[parts[1]] || 0) + 1;
  const send = (code, obj) => { res.writeHead(code, { 'content-type': 'application/json' }); res.end(JSON.stringify(obj)); };
  if (parts[1] === '__stats') return send(200, calls);
  if (parts[1] === 'players' && parts[3] === 'battlelog') {
    const s = stats.get(parts[2]); if (!s) return send(404, {});
    const items = [...s.a.slice(-14).map(x => ({ battleType: 'ranked', attack: true, ...x, battleTime: fmtBT(x.creationTime), armyShareCode: CODES[(x.opponentPlayerTag.charCodeAt(2) + x.stars) % CODES.length], opponentTownHallLevel: 18 })),
                   ...s.d.slice(-6).map(x => ({ battleType: 'ranked', attack: false, ...x, battleTime: fmtBT(x.creationTime), armyShareCode: 'DEF' + x.opponentPlayerTag.slice(1, 5), opponentTownHallLevel: 18 })),
                   { battleType: 'friendly', attack: true, opponentPlayerTag: '#ZZZZ', stars: 3, destructionPercentage: 100, armyShareCode: 'FRIENDLY', battleTime: '20261201T000000.000Z' },
                   { battleType: 'legend', attack: true, opponentPlayerTag: '#ZZZY', stars: 3, destructionPercentage: 100, armyShareCode: 'LEGEND', battleTime: '20261201T000000.000Z' },
                   { battleType: 'ranked', attack: false, opponentPlayerTag: '#ZZZX', stars: 1, destructionPercentage: 50, armyShareCode: 'DEFNEWEST', battleTime: '20261201T000000.000Z' }];
    return send(200, { items });
  }
  if (parts[1] === 'players') {
    const p = byTag.get(parts[2]); if (!p) return send(404, { reason: 'notFound' });
    return send(200, { tag: p.tag, name: p.name, townHallLevel: p.th, leagueTier: league(p.tier), clan: { tag: p.clan, name: p.clanName },
      currentLeagueGroupTag: p.group, currentLeagueSeasonId: SEASON, previousLeagueGroupTag: '#OLD' + p.group.slice(1), previousLeagueSeasonId: SEASON - 604800 });
  }
  if (parts[1] === 'clans' && parts[3] === 'members') {
    const items = players.filter(p => p.clan === parts[2]).map(p => ({ tag: p.tag, name: p.name, townHallLevel: p.th, trophies: 5000, leagueTier: league(p.tier) }));
    return items.length ? send(200, { items }) : send(404, {});
  }
  if (parts[1] === 'leaguegroup') {
    const mem = groups.get(parts[2]); const me = byTag.get(u.searchParams.get('playerTag'));
    if (!mem || !me || me.group !== parts[2] || Number(parts[3]) !== SEASON) return send(404, {});
    const members = mem.map(p => { const s = stats.get(p.tag); return { playerTag: p.tag, playerName: p.name, clanTag: p.clan, clanName: p.clanName, leagueTrophies: s.a.reduce((n, x) => n + x.trophies, 0) + s.d.reduce((n, x) => n + x.trophies, 0),
      attackWinCount: s.aw, attackLoseCount: s.a.length - s.aw, defenseWinCount: s.dw, defenseLoseCount: s.d.length - s.dw }; }).sort((x, y) => y.leagueTrophies - x.leagueTrophies);
    const s = stats.get(me.tag);
    return send(200, { members, attackLogs: s.a, defenseLogs: s.d });
  }
  send(404, {});
}).listen(PORT, () => console.log(`mock CoC API on :${PORT} (${players.length} players, ${groups.size} groups)`));
