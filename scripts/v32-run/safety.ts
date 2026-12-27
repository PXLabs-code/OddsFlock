import assert from 'node:assert/strict'
import { setTimeout as pause } from 'node:timers/promises'
import { keccak256, type Hash, type Hex } from 'viem'
import { cooldown } from '../v32-oracle/source'
import type { FastReceipt, FastReport } from '../../src/v32/model'
import { type Call, nextCall } from './plan'

export const limits = {
  gas: 6_000_000n,
  gasPrice: 4_000_000_000n,
  priority: 1_000_000n,
  cost: 45_000_000_000_000_000n, // Total worst-case test ETH budget, both accounts combined.
} as const
export type Quote = { estimate: bigint; price: bigint; nonce: number; balance: bigint; blockGas: bigint }
export function fees(q: Quote, nonce: number, records: FastReceipt[]) {
  const gas = (q.estimate * 115n) / 100n + 5_000n
  const maxFeePerGas = q.price * 2n + limits.priority
  const spent = records.reduce((n, tx) => n + BigInt(tx.gasUsed) * BigInt(tx.gasPrice), 0n)
  assert(q.estimate > 0n && q.price > 0n && q.nonce === nonce && gas <= limits.gas && gas <= q.blockGas)
  assert(
    maxFeePerGas <= limits.gasPrice &&
      gas * maxFeePerGas <= q.balance &&
      spent + gas * maxFeePerGas <= limits.cost,
  )
  return { gas, maxFeePerGas, maxPriorityFeePerGas: limits.priority }
}
export type Pending = {
  hash: Hash
  round: number
  kind: Call['kind']
  from: Hex
  nonce: number
  inputHash: Hash
}
export const pendingFor = (p: Call, hash: Hash): Pending => ({
  hash,
  round: p.round,
  kind: p.kind,
  from: p.from,
  nonce: p.nonce,
  inputHash: keccak256(p.data),
})
export function checkDeadline(report: FastReport, c: Call, clock: number) {
  assert(Number.isSafeInteger(clock) && clock >= report.startedAt - 5 && clock < report.firstClose + 900)
  const round = report.rounds[Math.max(0, c.round - 1)]
  if (c.kind === 'roll') assert(clock + 75 < round.closesAt + 300)
  else if (c.kind === 'settle') assert(clock >= round.eligibleAt && clock <= round.closesAt + 210)
  else if (c.kind === 'claim' || c.kind === 'revoke') assert(clock >= round.eligibleAt)
  else assert(clock + 15 < round.closesAt - (c.kind === 'deploy' || c.kind === 'oracle' ? 60 : 0))
}
export function backoff(e: unknown, attempt: number, now: number) {
  const base = Math.min(8_000, 900 * 2 ** attempt)
  let cur = e
  for (let i = 0; i < 8 && cur && typeof cur === 'object'; i++) {
    if (cur instanceof assert.AssertionError) return null
    const item = cur as { status?: number; headers?: Headers; cause?: unknown }
    if (item.status === 429 || item.status === 503) {
      const requested = cooldown(item.headers?.get?.('retry-after') ?? null, now)
      return requested == null || requested > 120000 ? null : Math.max(10000, requested)
    }
    cur = item.cause
  }
  return base
}
export async function safeRead<T>(
  name: string,
  fn: () => Promise<T>,
  limit = 6,
  deadline = Date.now() + 120000,
) {
  for (let i = 0; ; i++) {
    try {
      return await fn()
    } catch (error) {
      const at = Date.now()
      const ms = backoff(error, i, at)
      if (ms == null || i + 1 >= limit || at + ms >= deadline) throw error
      console.log(JSON.stringify({ event: 'read_retry', name, attempt: i + 1, ms }))
      await pause(ms)
    }
  }
}
export type State = { report: FastReport; pending: Pending | null }
// Write the transaction identifier durably before the one permitted send.
// On an interrupted write only the receipt lookup may be retried.
export async function submitOnce<T>(
  state: State,
  raw: Hex,
  save: () => Promise<void>,
  send: (data: Hex) => Promise<Hex>,
  lookup: (p: Pending) => Promise<T>,
) {
  assert.equal(state.pending, null)
  assert.equal(state.report.status, 'running')
  const expected = keccak256(raw)
  const pending = pendingFor(nextCall(state.report), expected)
  state.pending = pending
  await save()
  let accepted = false
  try {
    accepted = (await send(raw)) === expected
  } catch {}
  console.log(JSON.stringify({ event: accepted ? 'submitted' : 'lookup_only', ...pending }))
  return lookup(pending)
}
