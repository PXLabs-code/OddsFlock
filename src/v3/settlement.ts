import { isHash, keccak256, zeroHash } from 'viem'
import { requireV3 } from './config'
import type { V3Evidence, V3Market, V3Intent } from './types'

type Settlement = Readonly<{
  sourceMarketId: number
  priceE8: string
  proofHash: V3Market['proofHash']
}>

// The book and the signed observation poll independently. Interlock the two
// snapshots before review, then compare the displayed price again on direct RPC.
export function settlementReady(m: V3Market, e?: V3Evidence): e is V3Evidence {
  if (
    !e ||
    m.status !== 'closed' ||
    m.result ||
    m.marketId !== e.marketId ||
    m.asset !== e.asset ||
    m.closesAt !== e.closesAt ||
    m.candleEndsAt !== e.candleEndsAt ||
    m.submitBefore !== e.submitBefore
  )
    return false
  if (e.state === 'voidable') return m.sourceMarketId === 0 && e.block.time >= m.submitBefore
  if (
    !e.priceE8 ||
    !/^[1-9]\d*$/.test(e.priceE8) ||
    !e.proofHash ||
    !isHash(e.proofHash) ||
    e.proofHash === zeroHash
  )
    return false
  if (e.state === 'ready')
    return !m.sourceMarketId && !!e.proof && e.proof !== '0x' && keccak256(e.proof) === e.proofHash
  return (
    e.state === 'shared' &&
    e.proof === '0x' &&
    m.sourceMarketId > 0 &&
    e.sourceMarketId === m.sourceMarketId &&
    e.priceE8 === m.priceE8 &&
    e.proofHash === m.proofHash
  )
}

export function freezeSettlement(intent: V3Intent, m: V3Market, e?: V3Evidence): Settlement | undefined {
  if (intent.action !== 'settle' && intent.action !== 'voidMarket') return
  requireV3(intent.marketId === m.marketId && settlementReady(m, e), 'EVIDENCE_CHANGED')
  if (intent.action === 'voidMarket') {
    requireV3(e.state === 'voidable', 'EVIDENCE_CHANGED')
    return
  }
  requireV3(
    intent.action === 'settle' && e.proof === intent.proof && e.priceE8 && e.proofHash,
    'EVIDENCE_CHANGED',
  )
  return Object.freeze({ sourceMarketId: m.sourceMarketId, priceE8: e.priceE8, proofHash: e.proofHash })
}
export function checkReview(
  intent: V3Intent,
  m: V3Market | undefined,
  price: Settlement | undefined,
  simulated: string,
) {
  if (intent.action !== 'settle') return
  requireV3(m && price && m.marketId === intent.marketId && m.status === 'closed', 'EVIDENCE_CHANGED')
  const shared = intent.proof === '0x'
  requireV3(
    (BigInt(price.priceE8) >= BigInt(m.targetE8) ? '1' : '2') === simulated &&
      (shared
        ? m.sourceMarketId > 0 &&
          price.sourceMarketId === m.sourceMarketId &&
          price.priceE8 === m.priceE8 &&
          price.proofHash === m.proofHash
        : !m.sourceMarketId && !price.sourceMarketId && price.proofHash === keccak256(intent.proof)),
    'EVIDENCE_CHANGED',
  )
}
