import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { isHash } from 'viem'
import { V3Reader } from '../../src/v3/reader'
import { verifyPlan } from '../../src/v31/delegate/intent'
import { client, confirmed, original, progress, readOnly } from '../v31-launch/network'
import { view, checkLedger, priorState, refusal } from './check'
import {
  file,
  id,
  slug,
  operations,
  accountNonce,
  metadata,
  request,
  checksFor,
  marketSeries,
  parties,
  firstCheck,
  stopAt,
  cutoff,
  ledger,
  type Journal,
} from './policy'

export async function marketStatus() {
  const reader = await V3Reader.open(marketSeries().net)
  const market = await reader.market(id)
  await reader.confirm()
  return market
}
export async function verify() {
  const net = marketSeries().net
  const { sdk } = view(net, client)
  const j: Journal = JSON.parse(await readFile(file, 'utf8'))
  assert.deepEqual(j.edition, metadata)
  const { owner, agent, replacement } = j.accounts
  const who = parties(owner, agent, replacement)
  assert.deepEqual(j.accounts, who)
  assert(Array.isArray(j.steps) && j.steps.length > 0 && j.steps.length <= operations.length)
  assert.deepEqual(j.ledger, ledger(j.steps))
  assert(['staging', 'holding', 'complete', 'timed-out'].includes(j.phase))
  assert.equal(j.phase === 'complete', j.steps.length === operations.length)
  if (j.phase === 'timed-out' || j.phase === 'holding') assert(j.steps.length === 7)
  if (j.pending) assert(j.pending.operation === operations[j.steps.length])
  if (j.phase === 'complete') assert(!j.pending)
  await readOnly('pinned network', original)
  for (const [i, step] of j.steps.entries()) {
    const { intent, plan, record, receipt, checks } = step
    const op = operations[i],
      prior = j.steps.slice(0, i)
    const total = op === 'withdraw' ? ledger(prior).walletMicro : plan.quote?.amountMicro
    assert.deepEqual(intent, request(op, who, total))
    priorState(who, prior, plan.state)
    const tx = verifyPlan(net, slug, intent, plan, true)
    assert(
      tx.from === intent.from &&
        tx.to === (op === 'deploy' ? undefined : who.wallet) &&
        tx.value === '0x0',
    )
    assert(isHash(record.hash) && record.time < (i < 7 ? cutoff : stopAt))
    if (i >= 7) assert(record.time >= firstCheck)
    if (i) assert(BigInt(plan.block.height) >= BigInt(j.steps[i - 1].record.block))
    await readOnly('receipt ' + op, async () => {
      const seen = await confirmed(op, record.hash, tx.from, accountNonce(op), tx.to, tx.data)
      assert.deepEqual(record, seen)
      const verified = await sdk.receipt(intent, plan, record.hash)
      assert(
        BigInt(verified.confirmations) >= BigInt(receipt.confirmations) &&
          BigInt(receipt.confirmations) >= 3n,
      )
      assert.deepEqual(receipt, { ...verified, confirmations: receipt.confirmations })
      assert(receipt.status === 'confirmed' && receipt.wallet === who.wallet)
    })
    const required = checksFor(op)
    assert.equal(checks.length, required.length)
    for (const [k, test] of required.entries()) {
      const replay = await readOnly('denial ' + test, () =>
        refusal(view(net, client), who, record, test, false),
      )
      assert.deepEqual(checks[k], replay)
    }
    progress({ verified: op, hash: record.hash, replayed: required })
  }
  await readOnly('independent wallet ledger', () => checkLedger(view(net, client), who, j.steps))
  progress({
    verifiedSteps: j.steps.length,
    phase: j.phase,
    complete: j.phase === 'complete',
    unverifiedPending: j.pending?.operation,
    ledger: j.ledger,
  })
}
