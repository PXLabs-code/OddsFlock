import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { fetchFastPrices, signFastPrices, type FeedOptions } from '../v32-oracle'
import { network, original, progress } from '../v31-launch/network'
import { checkBalance } from './chain'
import { createReport, now, scope, sequence } from './plan'
import { safeRead, type State } from './safety'
import { gasOnce, submit } from './send'
import { readState, reserve, saveState } from './journal'
import { audit } from './verify'

const onRetry: FeedOptions['onRetry'] = (ev) => progress({ event: 'price_retry', ...ev })
export async function inventory() {
  const b = await safeRead('Vibenet binding', original)
  const clock = now()
  assert(Math.abs(clock - Number(b.timestamp)) < 15)
  const bootstrap = await fetchFastPrices(Math.floor((clock - 135) / 60) * 60, { onRetry })
  progress({
    event: 'ready',
    chainId: 84538453,
    block: b.number,
    clock,
    btc: bootstrap[0].priceE8,
    eth: bootstrap[1].priceE8,
    markets: 30,
    rounds: 3,
    operations: sequence.length,
  })
  return bootstrap
}
async function waitForRound(at: number, signal: AbortSignal) {
  // Stay in the foreground, sleeping only until the next local 5-second
  // checkpoint. No RPC polling while the price cannot yet be submitted.
  let last = 0
  while (now() < at) {
    const left = at - now()
    if (!last || now() - last >= 30) {
      last = now()
      progress({ event: 'waiting_for_price', at, left })
    }
    await pause(Math.max(50, Math.min(5000, at * 1000 - Date.now())), undefined, { signal })
  }
  while (now() < at + 100) {
    const block = await safeRead('price eligibility', network, 4, (at + 100) * 1000)
    if (Number(block.timestamp) >= at) return
    await pause(5000, undefined, { signal })
  }
  throw Error('FAST_CHAIN_STALE')
}

export async function run(signal: AbortSignal) {
  assert(process.stdin.isTTY, 'An interactive foreground terminal is required')
  await reserve()
  // A live run owns NEW, RAM-only keys. No import/export path.
  const fresh = () => privateKeyToAccount(generatePrivateKey())
  const operator = fresh(),
    agent = fresh(),
    reporter = fresh()
  signal.throwIfAborted()
  await gasOnce(operator.address, 18_000_000_000_000_000n)
  signal.throwIfAborted()
  await gasOnce(agent.address, 7_000_000_000_000_000n)
  const anchor = await inventory()
  const startedAt = now()
  const firstClose = Math.ceil((startedAt + 300) / 60) * 60
  const state: State = {
    report: createReport(
      operator.address,
      agent.address,
      reporter.address,
      anchor,
      startedAt,
      firstClose,
    ),
    pending: null,
  }
  const save = () => saveState(state)
  await save()
  progress({
    event: 'start',
    startedAt,
    market: state.report.market,
    oracle: state.report.oracle,
    firstClose,
    lastEligibility: firstClose + 690,
  })
  try {
    for (const action of sequence) {
      signal.throwIfAborted()
      const report = state.report
      if (action.kind === 'settle') {
        const row = report.rounds[action.round - 1]
        await waitForRound(row.eligibleAt, signal)
        const prices = await fetchFastPrices(row.closesAt, {
          onRetry,
          signal,
          deadlineMs: (row.closesAt + 190) * 1000,
        })
        signal.throwIfAborted()
        row.proof = await signFastPrices(scope(report, row), prices, reporter)
        // Never discard a signed observation in order to request another one.
        await save()
        progress({
          event: 'attested',
          round: row.round,
          btc: row.proof[0].priceE8,
          eth: row.proof[1].priceE8,
        })
      }
      await submit(state, operator, agent, save, signal)
      if (action.kind === 'claim' || action.kind === 'revoke') {
        const end = state.report.receipts.at(-1)!
        state.report.ledger = await safeRead('balance sheet', () =>
          checkBalance(state.report, BigInt(end.block), end.blockHash, action.kind === 'revoke'),
        )
        await save()
        progress({ event: 'reconciled', round: action.round, ledger: state.report.ledger })
      }
    }
    assert(state.pending === null && state.report.receipts.length === sequence.length)
    const disk = await readState()
    assert.deepEqual(disk, state)
    const final = await audit({ ...state.report, status: 'passed' })
    state.report = final
    await save()
    progress({
      event: 'complete',
      hashes: final.receipts.length,
      markets: 30,
      rounds: 3,
      rolls: 2,
      delta: final.ledger!.deltaMicro,
      seconds: final.updatedAt - final.startedAt,
    })
  } catch (e) {
    state.report.status = 'stopped'
    await save()
    throw e
  }
}
