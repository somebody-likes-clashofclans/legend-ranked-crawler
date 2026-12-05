#!/bin/sh
# End-to-end test against the mock API: crawls from one L2 + one L3 seed, then runs export + stats.
set -e
cd "$(dirname "$0")/.."
rm -rf /tmp/lrc-test && mkdir -p /tmp/lrc-test
node scripts/mock-api.mjs 8787 > /tmp/lrc-test/mock.log 2>&1 &
MOCK=$!
trap 'kill $MOCK 2>/dev/null' EXIT
sleep 1
# the mock world's tags are generated; take the first L2 and L3 player from the API's own clan list
export COC_API_BASE=http://localhost:8787/v1 COC_API_KEY=test MAX_RPS=0 DATA_DIR=/tmp/lrc-test/data MAX_MINUTES=2 CONCURRENCY=10
node -e "
const base='http://localhost:8787/v1';
const c=async t=>(await (await fetch(base+'/clans/'+encodeURIComponent(t)+'/members')).json()).items;
(async()=>{const a=await c('#CLAN000'), b=await c('#CLAN001');
 require('fs').writeFileSync('/tmp/lrc-test/seeds.txt', a[0].tag+' mock L2\n'+b[0].tag+' mock L3\n');})()" 
export SEED_PLAYERS="$(cut -d' ' -f1 /tmp/lrc-test/seeds.txt | tr '\n' ' ')"
echo "seeds: $SEED_PLAYERS"
node src/crawl.mjs
node src/status.mjs
node src/export.mjs --ndjson
node src/analyze.mjs --season recent
