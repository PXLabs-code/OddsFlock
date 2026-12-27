import assert from 'node:assert/strict'
import { isAddress, isHash } from 'viem'
import type { publicEvidence } from '../../src/v31/evidence'
import { settlementMetrics } from '../../src/v31/verified/metrics'
import { requireComplete } from './build'
import { project, type Receipt } from './project'

// This check is local. A successful comparison to a published copy is not
// evidence of receipt inclusion. Rebuild the index via RPC for that check.
export function checkSiteEvidence(doc: ReturnType<typeof publicEvidence>, final: boolean) {
  const { chainId, format, asOf, totals, series, rolls, publication, walletTest, replay } = doc
  const seen: Receipt[] = []
  for (const group of series) {
    const contract = group.contract
    assert(isAddress(contract))
    for (const m of group.markets) {
      if (m.status === 'unobserved') continue
      assert(m.hash && isHash(m.hash) && m.block && m.confirmedAt)
      const proofHash = m.proofHash
      assert(proofHash === null || isHash(proofHash))
      seen.push({
        series: group.slug,
        contract,
        marketId: m.marketId,
        block: m.block,
        time: m.confirmedAt,
        result: m.result,
        priceE8: m.priceE8,
        hash: m.hash,
        sourceMarketId: m.sourceMarketId,
        proofHash,
      })
    }
  }
  const snapshot = project(seen, rolls)
  assert.deepEqual(snapshot, { chainId, format, asOf, totals, series, rolls })
  const metrics = settlementMetrics(snapshot)
  const { definition, ...displayed } = doc.measurements
  assert(definition)
  assert.deepEqual(displayed, metrics)
  assert.equal(metrics.delaySamples, totals.confirmed)
  if (!final) return
  assert.equal(totals.expected, 122, 'Final verification requires both hourly successor contracts')
  requireComplete(snapshot)
  assert.equal(metrics.assetCutoffs, 32)
  assert.equal(publication.contractCount, 11)
  assert.equal(publication.marketCount, 180)
  assert.equal(walletTest.phase, 'complete')
  assert.equal(walletTest.simulatedDenials.length, 3)
  assert.deepEqual(
    walletTest.receipts.map((r) => r.action),
    ['deploy', 'faucet', 'configure', 'buy', 'sell', 'rotate', 'revoke', 'claim', 'withdraw'],
  )
  assert(
    walletTest.receipts.every(
      (r) =>
        isHash(r.hash) &&
        r.chainId === chainId &&
        r.status === 'confirmed' &&
        BigInt(r.confirmations) >= 2n,
    ),
  )
  assert.equal(new Set(walletTest.receipts.map((r) => r.hash)).size, 9)
  const ledger = walletTest.ledger
  assert(
    ledger.claimed &&
      ledger.unclaimedShares === 0 &&
      ledger.openCostMicro === '0' &&
      ledger.walletMicro === '0',
  )
  const outcome = series
    .find((s) => s.slug === 'btc-hour-a')
    ?.markets.find((m) => m.marketId === 3)?.result
  assert(outcome === 'YES' || outcome === 'NO')
  assert.equal(ledger.payoutMicro, outcome === 'YES' ? '5000000' : '0')
  assert.equal(
    BigInt(ledger.withdrawnMicro),
    10000000000n - BigInt(ledger.spentMicro) + BigInt(ledger.soldMicro) + BigInt(ledger.payoutMicro),
  )
  assert.equal(replay.chainId, 31337)
  assert(
    replay.wallets >= 50 &&
      replay.trades >= 10000 &&
      replay.settled >= 100 &&
      replay.trades === replay.buys + replay.sells &&
      replay.collateralAfterClaimsMicro === '0',
  )
}
