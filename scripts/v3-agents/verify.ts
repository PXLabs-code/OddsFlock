// Verify the included public test evidence without the original Anvil instance,
// an Internet connection, account credentials or a running OddsFlock server.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isHash } from 'viem'
import { archiveName, summaryName, readArchive, sha256 } from './evidence'
import { replay } from './replay'
import { passes } from './strategies'

async function main() {
  const args = process.argv.slice(2)
  assert(
    args.length === 0 || (args.length === 2 && args[0] === '--hash' && isHash(args[1])),
    'Optional flag: --hash 0x…',
  )
  const archive = readArchive(join('docs/evidence', archiveName))
  const saved = JSON.parse(readFileSync(join('docs/evidence', summaryName), 'utf8'))
  assert.equal(sha256(archive.buffer), saved.sha256)
  const start = performance.now()
  const summary = await replay(archive, passes)
  assert.deepEqual(summary, saved)
  console.log('Verified signed local transactions against a fresh Anvil', {
    count: summary.signedTransactions,
    trades: summary.trades,
    settled: summary.settled,
    claims: summary.claims,
    collateralAfterClaimsMicro: summary.collateralAfterClaimsMicro,
    elapsedMs: Math.ceil(performance.now() - start),
  })
  if (args[1]) {
    const { entries, deployments } = archive.data
    const match = [...deployments, ...entries].find((e) => e.hash === args[1].toLowerCase())
    assert(match, 'Hash is absent from the isolated run')
    for (const [key, value] of Object.entries(match)) if (key !== 'raw') console.log(key, value)
  }
}
main().catch((e) => {
  const where =
    e instanceof Error
      ? e.stack?.split('\n').find((s) => /\/(v3-harness|v3-agents)\/.+\.ts:\d+:\d+/.test(s))
      : ''
  console.error(
    String(e)
      .replace(/0x[a-f\d]{40,}/gi, '[hex]')
      .slice(0, 300),
    where?.trim() || '',
  )
  process.exitCode = 1
})
