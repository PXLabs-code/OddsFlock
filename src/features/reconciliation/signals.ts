import { add, address, atoms, hash, integer, requireFact, SCALE } from './amount'
import { isCash, isToken, version, type Audit } from './model'
import { legs, orderedReceipts, orderKey } from './transactions'
import type { Report } from './verify'
import type { Frame } from './publications'
import type { Fill } from '@/types/model'
import type { Quote, Level } from '@/features/copy-trading/engine'
import { safe } from '@/lib/accounting'

export const feed = 'orders-v1'
export const ticket = (wallet: string) => 'orders/' + address(wallet)
const maxAge = 120
export const maxTapeRows = 600
type BookTop = { asset: string; at: number; ask: Level | null; bid: Level | null; payout: number | null }
export type Tape = {
  wallet: string
  auditId: string
  rows: Fill[]
  quotes: BookTop[]
}
export function validTape(f: Frame<Tape>) {
  try {
    const { wallet, auditId, rows, quotes } = f.body
    if (
      ticket(wallet) !== f.stream ||
      Object.keys(f.body).length !== 4 ||
      !/^[a-f0-9]{64}$/.test(auditId) ||
      !Array.isArray(rows) ||
      rows.length > maxTapeRows ||
      !Array.isArray(quotes) ||
      quotes.length > 1000 ||
      f.expires !== f.cutoff + maxAge ||
      f.generation >= f.expires
    )
      return false
    const seen = new Set<string>(),
      indices = new Set<string>()
    let previous = f.start,
      ordinal = -1
    for (const r of rows) {
      if (
        !isToken(r.token) ||
        r.asset !== r.token ||
        !hash(r.condition!) ||
        !hash(r.hash) ||
        r.at <= f.start ||
        integer(r.at) < previous ||
        r.at > f.cutoff ||
        integer(r.sequence!) <= ordinal ||
        !['BUY', 'SELL'].includes(r.side) ||
        integer(r.price, 1) > Number(SCALE) ||
        integer(r.size, 1) < integer(r.amount, 1) ||
        (r.side === 'BUY' ? r.sourceBefore !== undefined : integer(r.sourceBefore!, 1) < r.size) ||
        (BigInt(r.amount) * SCALE) / BigInt(r.size) !== BigInt(r.price) ||
        r.payout !== null ||
        r.mark !== null ||
        typeof r.title !== 'string' ||
        r.title.length > 180 ||
        typeof r.outcome !== 'string' ||
        r.outcome.length > 100 ||
        r.ambiguous ||
        r.unverified ||
        r.opening ||
        r.estimatedAmount ||
        r.execution ||
        seen.has(r.id)
      )
        return false
      if (
        Object.keys(r).some(
          (k) =>
            ![
              'hash',
              'id',
              'token',
              'condition',
              'asset',
              'at',
              'sequence',
              'sourceBefore',
              'side',
              'price',
              'size',
              'amount',
              'title',
              'outcome',
              'mark',
              'payout',
            ].includes(k),
        )
      )
        return false
      const [chain, tx, log, fill, order, maker, taker, ...extra] = r.id.split(':')
      const key = tx + '/' + log + '/' + fill
      if (
        extra.length ||
        chain !== '137' ||
        tx !== r.hash ||
        !hash(order) ||
        maker !== wallet ||
        !address(taker) ||
        !/^(0|[1-9]\d{0,10})$/.test(log) ||
        !/^(0|[1-9]\d{0,10})$/.test(fill) ||
        indices.has(key)
      )
        return false
      ordinal = r.sequence!
      previous = r.at
      seen.add(r.id)
      indices.add(key)
    }
    const assets = new Set<string>()
    for (const q of quotes) {
      if (
        !isToken(q.asset) ||
        assets.has(q.asset) ||
        integer(q.at) < f.cutoff ||
        q.at > f.generation ||
        Object.keys(q).length !== 5 ||
        (q.payout !== null && integer(q.payout) > 1e6)
      )
        return false
      if (q.payout !== null && (q.bid !== null || q.ask !== null)) return false
      if (q.bid && q.ask && q.bid.price > q.ask.price) return false
      for (const l of [q.bid, q.ask])
        if (
          l !== null &&
          (Object.keys(l).length !== 2 || integer(l.price, 1) > 1e6 || integer(l.size, 1) < 1)
        )
          return false
      assets.add(q.asset)
    }
    return true
  } catch {
    return false
  }
}

// The normalized timeline includes transfers, income and transformations.
// They change the pre-sale inventory but never become execution signals.
export function buildTape(
  a: Audit,
  r: Report,
  auditId: string,
  generation: number,
  book = new Map<string, Quote>(),
): Frame<Tape> {
  requireFact(
    r.status === 'VERIFIED' &&
      r.eligible.amount &&
      r.coverage.publicMatch &&
      !r.risks.includes('TX_AGGREGATE_ONLY') &&
      r.wallet === a.wallet &&
      r.range.end === a.end &&
      r.range.start === a.start &&
      r.range.openingBlock.hash === a.opening.block.hash &&
      r.range.closingBlock.hash === a.closing.block.hash &&
      generation >= r.verifiedAt &&
      generation < a.end + maxAge,
    'ORDER_EVIDENCE_REQUIRED',
  )
  const balances = new Map(a.opening.balances.map((b) => [b.asset, atoms(b.quantity, false)]))
  const rows: Fill[] = []
  for (const receipt of orderedReceipts(a)) {
    const orders = new Map(receipt.orders.map((o) => [o.logIndex, o]))
    for (const e of [...receipt.entries].sort((a, b) => a.index - b.index)) {
      if (e.type === 'BUY' || e.type === 'SELL') {
        const order = orders.get(e.orderLog!)
        const trade = legs(e)
        requireFact(
          order &&
            !e.aggregate &&
            order.maker === a.wallet &&
            order.side === e.type &&
            order.token === trade.tokens[0].token &&
            e.condition &&
            hash(e.condition) &&
            order.quantity === String(e.type === 'BUY' ? trade.tokens[0].q : -trade.tokens[0].q) &&
            order.gross === String(e.type === 'BUY' ? -trade.gross : trade.gross) &&
            order.fee === e.fee,
          'SIGNAL_ID',
        )
        const token = order.token,
          quantity = atoms(order.quantity, false),
          cost = atoms(order.gross, false)
        const before = balances.get(token) ?? 0n
        rows.push({
          hash: receipt.tx,
          id: orderKey(receipt.tx, order),
          sequence: rows.length,
          side: e.type,
          token,
          asset: token,
          condition: e.condition,
          at: receipt.block.at,
          title: e.market || '市场 ' + e.condition.slice(0, 10),
          outcome: e.outcome === undefined ? '仓位 ' + token.slice(0, 12) : '结果 ' + e.outcome,
          price: safe((cost * SCALE) / quantity),
          size: safe(quantity),
          amount: safe(cost),
          ...(e.type === 'SELL' && { sourceBefore: safe(before) }),
          payout: null,
          mark: null,
        })
        orders.delete(order.logIndex)
      }
      for (const leg of e.legs) if (!isCash(leg.asset)) add(balances, leg.asset, atoms(leg.delta))
    }
  }
  requireFact(rows.length === r.coverage.uniqueOrders, 'INCOMPLETE_ORDERS')
  // Never cut a second in half. A consumer behind this boundary must wait
  // for a backfill; it must not silently jump to a newer checkpoint.
  const start = rows.length > maxTapeRows ? rows[rows.length - maxTapeRows - 1].at : a.start
  requireFact(start < a.end, 'SIGNALS_TOO_DENSE')
  const quotes: BookTop[] = []
  for (const [asset, q] of book) {
    if (q.observedAt === undefined || q.observedAt < a.end || q.observedAt > generation) continue
    quotes.push({
      asset,
      at: q.observedAt,
      ask: q.asks[0] ?? null,
      bid: q.bids[0] ?? null,
      payout: q.payout,
    })
  }
  const body = { wallet: a.wallet, auditId, rows: rows.filter((row) => row.at > start), quotes }
  const frame = {
    version,
    stream: ticket(a.wallet),
    start,
    cutoff: a.end,
    generation,
    expires: a.end + maxAge,
    body,
  } as const
  requireFact(validTape(frame), 'INVALID_ORDERS')
  return frame
}
export function tapeAfter(f: Frame<Tape>, wallet: string, since: number, checked: number, now: number) {
  requireFact(
    f.stream === ticket(wallet) &&
      validTape(f) &&
      f.cutoff >= checked &&
      f.cutoff <= now &&
      f.start <= checked &&
      f.expires > now,
    'SIGNALS_PENDING',
  )
  // The previous generation is finalized and complete through checked.
  // Revisions to earlier history belong to the audit queue, never a new buy.
  return f.body.rows.filter((r) => r.at > since && r.at > checked).reverse()
}
export function localTrades(f: Frame<Tape>, wallet: string, since: number, checked: number, now: number) {
  const quotes = new Map(f.body.quotes.map((q) => [q.asset, q]))
  const rows = tapeAfter(f, wallet, since, checked, now).map((r): Fill => {
    const q = quotes.get(r.token)
    const top = r.side === 'BUY' ? q?.ask : q?.bid
    if (r.at > checked && !top && q?.payout == null) throw Error('SIGNALS_PENDING')
    // No target execution price is used to fill a local paper order.
    return {
      ...r,
      mark: q?.bid?.price ?? null,
      payout: q?.payout ?? null,
      ...(top && q && { execution: { at: q.at, depth: top.size, price: top.price } }),
    }
  })
  return { rows, at: f.cutoff, quotes }
}
