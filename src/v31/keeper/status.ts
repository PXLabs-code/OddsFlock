// Public projection only. No server credentials, submission state or I/O.
// The caller supplies a V3Book from one verified block. "eligible" describes
// time, not proof availability, execution liveness or finality.
import { reporterDelay } from '../../v3/oracle'
import type { V3Book, V3Market } from '../../v3/types'

export type KeeperStage = 'open' | 'waiting' | 'eligible' | 'shared' | 'voidable' | 'resolved' | 'void'
export type KeeperMarket = Pick<
  V3Market,
  | 'marketId'
  | 'asset'
  | 'targetE8'
  | 'priceE8'
  | 'closesAt'
  | 'candleEndsAt'
  | 'submitBefore'
  | 'sourceMarketId'
  | 'proofHash'
  | 'result'
> & {
  eligibleAt: number
  state: KeeperStage
  action: 'settle' | 'voidMarket' | null
  nextCheckAt: number | null
  overdueSeconds: number
}
export type KeeperSnapshot = Pick<V3Book, 'chainId' | 'contract' | 'block'> & {
  reporterDelay: number
  counts: Record<KeeperStage, number>
  nextCheckAt: number | null
  markets: KeeperMarket[]
}

export function keeperMarket(m: V3Market | KeeperMarket, time: number): KeeperMarket {
  if (!Number.isSafeInteger(time) || time <= 0) throw Error('INVALID_BLOCK_TIME')
  const { marketId, asset, closesAt, candleEndsAt, submitBefore, sourceMarketId, proofHash, result } = m
  const eligibleAt = candleEndsAt + reporterDelay
  let state: KeeperStage
  if (result) state = result === 'VOID' ? 'void' : 'resolved'
  else if (time < closesAt) state = 'open'
  else if (sourceMarketId)
    state = 'shared' // The first lock survives the submission deadline.
  else if (time >= submitBefore) state = 'voidable'
  else state = time < eligibleAt ? 'waiting' : 'eligible'
  const action =
    state === 'eligible' || state === 'shared' ? 'settle' : state === 'voidable' ? 'voidMarket' : null
  const nextCheckAt = action
    ? time
    : state === 'open'
      ? closesAt
      : state === 'waiting'
        ? eligibleAt
        : null
  return {
    marketId,
    asset,
    targetE8: m.targetE8,
    priceE8: m.priceE8,
    closesAt,
    candleEndsAt,
    eligibleAt,
    submitBefore,
    sourceMarketId,
    proofHash,
    state,
    action,
    nextCheckAt,
    overdueSeconds: action ? Math.max(0, time - eligibleAt) : 0,
    result,
  }
}

export function keeperSnapshot(book: V3Book): KeeperSnapshot {
  const { chainId, contract, block } = book
  const counts: Record<KeeperStage, number> = {
    open: 0,
    waiting: 0,
    eligible: 0,
    shared: 0,
    voidable: 0,
    resolved: 0,
    void: 0,
  }
  const markets = book.markets.map((m) => keeperMarket(m, block.time))
  let nextCheckAt: number | null = null
  for (const m of markets) {
    counts[m.state]++
    if (m.nextCheckAt !== null && (nextCheckAt === null || nextCheckAt > m.nextCheckAt))
      nextCheckAt = m.nextCheckAt
  }
  return { chainId, contract, block, reporterDelay, counts, nextCheckAt, markets }
}
