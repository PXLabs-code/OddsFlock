import assert from 'node:assert/strict'
import { localChainId } from '../../tests/v3-harness/anvil'
import { runtimeHash, oracleRuntimeHash } from '../../src/v3/contract'
import { sha256 } from '../v31-replay/archive'
import { genesis, closesAt, settleTime } from '../v31-replay/plan'
import { tradePlan, type Plan } from './plan'
import { accounting, stable, type Accounts } from './accounting'
import { negatives } from './probes'

type Measured = {
  startedAt: string
  elapsedMs: number
  tradeMs: number
  receiptsSha256: string
  gasPaidWei: string
  rejected: string[]
  failed: number
  duplicateTrades: number
  duplicateSettlements: number
  duplicateClaims: number
  unauthorized: number
  residualMicro: string
  deltaMicro: string
}
// A failed transaction, unexpected simulation, duplicate or accounting mismatch
// aborts the run. A report can only be returned after a fully reconciled run.
export function report(p: Plan, ledger: Accounts, m: Measured) {
  const { startedAt, elapsedMs, tradeMs, receiptsSha256, gasPaidWei, rejected } = m
  assert.equal(new Date(startedAt).toISOString(), startedAt)
  assert(
    Number.isSafeInteger(elapsedMs) &&
      Number.isSafeInteger(tradeMs) &&
      elapsedMs >= tradeMs &&
      tradeMs > 0,
  )
  assert.match(receiptsSha256, /^[0-9a-f]{64}$/)
  assert.match(gasPaidWei, /^[1-9][0-9]{0,20}$/)
  assert.deepEqual(rejected, negatives)
  const {
    failed,
    duplicateTrades,
    duplicateSettlements,
    duplicateClaims,
    unauthorized,
    residualMicro,
    deltaMicro,
  } = m
  for (const n of [failed, duplicateTrades, duplicateSettlements, duplicateClaims, unauthorized])
    assert.equal(n, 0)
  for (const value of [residualMicro, deltaMicro]) assert.equal(value, '0')
  const { metrics, ledgerSha256 } = ledger
  const snapshot = {
    format: 'predictx-local/1',
    chainId: localChainId,
    profile: 'standard',
    mode: p.mode,
    status: 'passed',
    startedAt,
    elapsedMs,
    tradeMs,
    tradesPerSecond: Math.round((100000 * metrics.trades) / tradeMs) / 100,
    genesis,
    closesAt,
    settleTime,
    ...metrics,
    gasPaidWei,
    failed,
    duplicateTrades,
    duplicateSettlements,
    duplicateClaims,
    unauthorized,
    residualMicro,
    deltaMicro,
    rejected,
    proof: { runtimeHash, oracleRuntimeHash, ledgerSha256, receiptsSha256 },
  }
  return { ...snapshot, summarySha256: sha256(stable(snapshot)) }
}
export type LocalReport = ReturnType<typeof report>
export function checkReport(value: unknown) {
  assert(value && typeof value === 'object' && !Array.isArray(value))
  const v = value as LocalReport
  const p = tradePlan('full')
  const expected = report(p, accounting(p), {
    startedAt: v.startedAt,
    elapsedMs: v.elapsedMs,
    tradeMs: v.tradeMs,
    receiptsSha256: v.proof.receiptsSha256,
    gasPaidWei: v.gasPaidWei,
    rejected: v.rejected,
    failed: v.failed,
    duplicateTrades: v.duplicateTrades,
    duplicateSettlements: v.duplicateSettlements,
    duplicateClaims: v.duplicateClaims,
    unauthorized: v.unauthorized,
    residualMicro: v.residualMicro,
    deltaMicro: v.deltaMicro,
  })
  assert.deepEqual(v, expected)
  assert(v.markets >= 1000 && v.agents >= 50 && v.trades >= 10000)
  return expected
}
