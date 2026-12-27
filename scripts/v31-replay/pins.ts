import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { replayHash } from '../../packages/agent-client/replay-hash'
import { replayAgents, replayMarkets, replaySummary } from '../../src/v31/replay/board'
import { getReplayAgent } from '../../src/v31/replay/details'
const args = process.argv.slice(2)
assert(args.length === 0 || (args.length === 1 && args[0] === '--check'))
assert.equal(replayAgents.length, 50)
const data = {
  board: replayHash({ scope: 'internal', summary: replaySummary, agents: replayAgents }),
  ...Object.fromEntries(
    replayAgents.map((a) => [
      a.id,
      replayHash({ scope: 'internal', agent: getReplayAgent(a.id), markets: replayMarkets }),
    ]),
  ),
}
const file = 'packages/agent-client/replay-pins.json'
const source = JSON.stringify(data, null, 2) + '\n'
if (args.length)
  assert.equal(
    readFileSync(file, 'utf8'),
    source,
    'Verify and rebuild the internal replay pins before shipping a new SDK.',
  )
else writeFileSync(file, source)
console.log('Snapshot digests:', Object.keys(data).length)
