import { atoms, canonical, decimal, integer, requireFact, point } from '@/features/reconciliation/amount'
import { isCash, isToken, type Audit, type Quote } from '@/features/reconciliation/model'
import { markAt } from '@/features/reconciliation/valuation'
import { bookTime, side, type Depth } from '@/features/copy-trading/depth'
import type { EvidenceCheck } from '@/features/reconciliation/verify'
import type { Archive } from './archive'
import { field, lossless, object } from './pages'

// Only an original, timestamped executable book is currently admitted as a
// direct quote. Historical candles do not prove size. Round subsecond times
// forward to prevent an observation just after an integer-second cutoff.
export function bookQuote(db: Archive, ref: string, token: string, method: 'bid' | 'mid' = 'mid'): Quote {
  const artifact = db.get(ref)
  requireFact(
    isToken(token) &&
      (method === 'bid' || method === 'mid') &&
      artifact.status === 200 &&
      artifact.source === 'A' &&
      artifact.upstream === 'clob.polymarket.com' &&
      artifact.request === '/book?token_id=' + token,
    'BOOK_ORIGIN',
  )
  const raw = object(lossless(db.body(ref)))
  const depth = raw as Depth
  const stamp = field(depth.timestamp)
  const t = bookTime(stamp)
  requireFact(
    t !== null &&
      t <= artifact.captured &&
      depth.asset_id === token &&
      Array.isArray(depth.asks) &&
      Array.isArray(depth.bids),
    'BOOK_IDENTITY',
  )
  const at = integer(stamp.length === 13 ? Math.ceil(Number(stamp) / 1000) : t)
  const ask = side(depth.asks, true)[0],
    bid = side(depth.bids, false)[0]
  requireFact(ask && bid && ask.price > bid.price, 'NO_TWO_SIDED_BOOK')
  const last = raw.last_trade_price == null ? undefined : String(decimal(field(raw.last_trade_price)))
  if (last !== undefined) requireFact(atoms(last, false) <= 1000000n, 'LAST_PRICE')
  return {
    at,
    bucketEnd: at,
    granularity: 1,
    bid: String(bid.price),
    ask: String(ask.price),
    last,
    method,
    liquidity: String(method === 'mid' ? Math.min(bid.size, ask.size) : bid.size),
    source: artifact.upstream,
    evidence: ref,
  }
}

export function checkQuotes(db: Archive, a: Audit, approved: EvidenceCheck, gaps: Set<string>) {
  const marks = new Map(a.marks.map((v) => [v.token, v]))
  for (const { token, quotes } of a.marks)
    for (const q of quotes ?? []) {
      if (q.at > a.end || !approved(q.evidence, 'valuation')) continue
      if (q.method === 'last') {
        gaps.add('valuation')
        continue
      }
      requireFact(
        canonical(q) === canonical(bookQuote(db, q.evidence, token, q.method)),
        'QUOTE_MISMATCH',
      )
    }
  for (const receipt of a.receipts)
    for (const entry of receipt.entries) {
      const fair = entry.transfer
      if (!fair?.fairEvidence || !approved(fair.fairEvidence, 'transferPrice')) continue
      const ref = fair.fairEvidence
      const assets = entry.legs.filter((l) => !isCash(l.asset))
      if (assets.length !== 1 || fair.fairAt !== receipt.block.at || fair.fairValue === undefined) {
        gaps.add('transferPrice')
        continue
      }
      const { asset, delta } = assets[0]
      const mark = marks.get(asset)
      const quantity = atoms(delta)
      const value = markAt(asset, quantity < 0n ? -quantity : quantity, receipt.block, fair.fairAt, mark)
      if (
        value.evidence !== ref ||
        !['PAYOUT', 'MID', 'BID'].includes(value.method) ||
        !approved(ref, value.method === 'PAYOUT' ? 'payout' : 'valuation')
      ) {
        gaps.add('transferPrice')
        continue
      }
      requireFact(point(value.value) === atoms(fair.fairValue, false), 'TRANSFER_PRICE_MISMATCH')
    }
}
