import { zeroHash } from 'viem'
import type { KeeperMarket } from '../keeper/status'
import type { VerifiedMarket, VerifiedSnapshot } from './index'

// Use one asset and UTC cutoff for the source data sample. Different strikes,
// periods or contracts settled from the same observation are correlated.
export function settlementMetrics(snapshot: VerifiedSnapshot) {
  const delays: number[] = []
  const observations = new Set<string>()
  for (const batch of snapshot.series) {
    for (const m of batch.markets) {
      if (m.status !== 'confirmed') continue
      observations.add(m.asset + '/' + m.closesAt)
      if (m.delaySeconds != null && Number.isSafeInteger(m.delaySeconds) && m.delaySeconds >= 0)
        delays.push(m.delaySeconds)
    }
  }
  delays.sort((a, b) => a - b)
  const percentile = (q: number) =>
    delays.length ? delays[Math.ceil((delays.length * q) / 100) - 1] : null
  return {
    assetCutoffs: observations.size,
    delaySamples: delays.length,
    p50Seconds: percentile(50),
    p95Seconds: percentile(95),
    maxSeconds: percentile(100),
  }
}

export function archiveState(
  row: VerifiedMarket | undefined,
  market: KeeperMarket,
  head: { height: string; time: number },
) {
  if (!row) return 'outside'
  if (
    row.marketId !== market.marketId ||
    row.asset !== market.asset ||
    row.closesAt !== market.closesAt ||
    row.eligibleAt !== market.eligibleAt
  )
    return 'mismatch'
  if (row.status === 'unobserved') return 'pending'
  if (
    !row.hash ||
    !row.block ||
    !row.confirmedAt ||
    BigInt(row.block) > BigInt(head.height) ||
    row.confirmedAt > head.time
  )
    return 'mismatch'
  // One failed attempt and a later valid resolution may coexist.
  if (row.status === 'failed') return 'failed'
  if (row.status === 'voided')
    return market.state === 'void' &&
      row.result === 'VOID' &&
      market.result === 'VOID' &&
      market.sourceMarketId === 0 &&
      market.priceE8 === '0' &&
      market.proofHash === zeroHash
      ? 'voided'
      : 'mismatch'
  return market.state === 'resolved' &&
    row.status === 'confirmed' &&
    (row.result === 'YES' || row.result === 'NO') &&
    row.result === market.result &&
    row.proofHash === market.proofHash &&
    row.priceE8 === market.priceE8 &&
    row.sourceMarketId === market.sourceMarketId &&
    row.delaySeconds === row.confirmedAt - row.eligibleAt
    ? 'verified'
    : 'mismatch'
}
