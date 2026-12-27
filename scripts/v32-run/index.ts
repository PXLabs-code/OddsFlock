import assert from 'node:assert/strict'
import { progress } from '../v31-launch/network'
import { archived, atomic, readState, releaseFile } from './journal'
import { inventory, run } from './run'
import { readPending } from './send'
import { sequence } from './plan'
import { audit, rebuild } from './verify'

async function main(args: string[]) {
  if (!args.length) return inventory()
  if (args.length === 2 && args[0] === '--execute-vibenet' && args[1] === '--ephemeral-faucet') {
    const control = new AbortController()
    const stop = () => control.abort()
    process.once('SIGTERM', stop)
    process.once('SIGINT', stop)
    try {
      return await run(control.signal)
    } finally {
      process.off('SIGTERM', stop)
      process.off('SIGINT', stop)
    }
  }
  assert(
    args.length === 1 && ['--review', '--seal', '--verify', '--offline'].includes(args[0]),
    'Unsupported mode',
  )
  const mode = args[0]
  if (mode === '--review' || mode === '--seal') {
    const state = await readState()
    if (state.pending) {
      // The only possible recovery is looking up the saved transaction hash.
      // This process has no signing keys or write capability on the network.
      state.report.status = 'running'
      state.report = await readPending(state)
      state.pending = null
    }
    const r = state.report
    progress({
      event: 'journal',
      verifiedSteps: r.receipts.length,
      round: r.receipts.at(-1)?.round,
      hash: r.receipts.at(-1)?.hash,
    })
    if (mode === '--review') return
    assert.equal(r.receipts.length, sequence.length)
    const proof = await rebuild(r, true)
    // Re-read all receipts even if the first audit was interrupted. Always
    // write a fresh canonical reconstruction, never a copy of the journal.
    await audit(proof, false)
    await atomic(releaseFile, proof)
    progress({ event: 'sealed', market: proof.market, ledger: proof.ledger })
    return
  }
  const r = await audit(await archived(), mode === '--verify')
  progress({
    event: 'verified',
    mode,
    market: r.market,
    count: r.receipts.length,
    block: r.ledger?.block,
  })
}

main(process.argv.slice(2)).catch((error) => {
  const code =
    error instanceof Error && /^(FAST_[A-Z_]+|INVALID_FAST_[A-Z_]+)$/.test(error.message)
      ? error.message
      : undefined
  const location =
    error instanceof Error
      ? error.stack
          ?.split('\n')
          .find((s) => s.includes('scripts/v32-run/'))
          ?.match(/scripts\/v32-run\/[a-z]+\.ts:\d+/)?.[0]
      : undefined
  progress({
    event: 'stopped',
    code,
    category: error instanceof Error ? error.name : 'unavailable',
    location,
  })
  process.exitCode = 1
})
