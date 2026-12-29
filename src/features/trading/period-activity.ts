import type { Fill, Page, Target } from '@/types/model'
import { observations } from './observations'

export type Range = { window: string; end: number }
export type FetchPage = (cursor: string, prior: string) => Promise<Page>
export type Scan = Page & { count: number; incomplete?: boolean; uncertain: number }

export function periodStart({ window, end }: Range) {
  const days: Record<string, number> = {
    day: 1,
    week: 7,
    month: 30,
    '7d': 7,
    '30d': 30,
    '90d': 90,
    '1y': 365,
  }
  return window === 'all' ? 0 : end - days[window] * 86400
}

// Track the *dependency* on uncertain lots. A missing cash amount with known
// quantity affects only its direct matches. Uncertain multiplicity can move
// the FIFO boundary for every subsequent sale, but can never reopen a lot
// already consumed, or change the cost of a buy after the final sale.
function protectAllocation(rows: Fill[], sold: Set<string>) {
  type Lot = { buy: Fill; left: number; unknownCost: boolean }
  type Queue = { lots: Lot[]; head: number; uncertain: boolean; lastSale: number }
  const assets = new Map<string, Queue>()
  for (const r of rows)
    if (r.side === 'SELL' && !assets.has(r.token))
      assets.set(r.token, { lots: [], head: 0, uncertain: false, lastSale: r.at })
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    if (!sold.has(r.token)) continue
    const queue = assets.get(r.token)!
    if (r.at > queue.lastSale) continue
    if (queue.uncertain) {
      r.unverified = true
      continue
    }
    if (r.side === 'BUY') {
      queue.lots.push({ buy: r, left: r.size, unknownCost: !!r.unverified })
      continue
    }
    const missingProceeds = r.unverified
    let need = r.size
    while (need > 0 && queue.head < queue.lots.length) {
      const lot = queue.lots[queue.head]
      if (r.ambiguous || lot.buy.ambiguous) {
        queue.uncertain = true
        r.unverified = true
        for (let k = queue.head; k < queue.lots.length; k++) queue.lots[k].buy.unverified = true
        break
      }
      if (missingProceeds) lot.buy.unverified = true
      if (lot.unknownCost) r.unverified = true
      const matched = Math.min(need, lot.left)
      lot.left -= matched
      need -= matched
      if (!lot.left) queue.head++
    }
  }
}

// A cursor is only meaningful for its original address, range and condition set.
export async function scanPeriod(
  source: Target['source'],
  range: Range,
  fetchPage: FetchPage,
  full: boolean,
  progress: (n: number) => void,
): Promise<Scan> {
  const start = periodStart(range)
  if (!Number.isSafeInteger(start) || start < 0 || start >= range.end) throw Error('BAD_PERIOD')
  const rows: Fill[] = []
  const seen = new Set<string>(),
    bad = new Set<string>(),
    sold = new Set<string>()
  const prices = new Map<string, Fill>()
  let missing = false,
    at = Infinity,
    count = 0
  async function walk(prior: string) {
    let cursor = '',
      before = prior ? start : range.end
    const cursors = new Set<string>()
    do {
      const p = await fetchPage(cursor, prior)
      if (
        p.stale ||
        p.refreshing ||
        !Array.isArray(p.rows) ||
        (cursor && !p.rows.length) ||
        (p.next !== null && (typeof p.next !== 'string' || !p.next))
      )
        throw Error('INCOMPLETE')
      at = Math.min(at, p.at)
      if (!prior) missing ||= !!p.missing
      for (const f of p.rows) {
        if (!Number.isSafeInteger(f.at) || f.at > before || f.at <= (prior ? 0 : start))
          throw Error('TIME_ORDER')
        before = f.at
        if (prior && !sold.has(f.token)) continue
        // Agent IDs already contain a log index. Polymarket rows without
        // that evidence can collide even within one real transaction.
        if (source === 'agent' && seen.has(f.id)) throw Error('REPEATED_LOG')
        seen.add(f.id)
        if (!prior) {
          count++
          if (f.side === 'SELL') sold.add(f.token)
          if (!prices.has(f.token)) prices.set(f.token, f)
        }
        const amount = source === 'wallet' ? f.reportedAmount : f.amount
        const unknown = !Number.isSafeInteger(amount) || !amount || amount < 0
        rows.push({
          ...f,
          ...(unknown && { unverified: true }),
          amount: amount ?? f.amount,
          opening: !!prior,
        })
      }
      if (!p.next) return null
      if (!p.rows.length || cursors.has(p.next)) throw Error('REPEATED_CURSOR')
      cursors.add(p.next)
      cursor = p.next
      if (!full && !prior) return cursor
      progress(count)
    } while (cursor)
    return null
  }
  const next = await walk('')
  if (!next && start && sold.size) {
    progress(count)
    if (source === 'agent') await walk('1')
    else {
      const ids = new Set<string>()
      for (const f of rows)
        if (f.side === 'SELL') {
          if (!f.condition || !/^0x[0-9a-f]{64}$/.test(f.condition)) bad.add(f.token)
          else ids.add(f.condition)
        }
      const conditions = [...ids]
      for (let i = 0; i < conditions.length; i += 20) await walk(conditions.slice(i, i + 20).join(','))
    }
  }
  // A sale with missing inventory makes the lot allocation ambiguous for its outcome.
  const all = source === 'wallet' ? observations(rows) : rows
  protectAllocation(all, sold)
  const balances = new Map<string, number>()
  for (let i = all.length - 1; i >= 0; i--) {
    const r = all[i]
    const balance = (balances.get(r.token) ?? 0) + (r.side === 'BUY' ? r.size : -r.size)
    if (balance < 0 || !Number.isSafeInteger(balance)) bad.add(r.token)
    balances.set(r.token, balance)
  }
  let uncertain = 0
  for (const r of all) {
    const price = prices.get(r.token)!
    r.mark = price.mark
    r.payout = price.payout
    if (next || bad.has(r.token) || r.ambiguous || r.unverified) {
      r.unverified = true
      if (!r.opening) uncertain++
    }
  }
  return { rows: all, count, next, missing, at, uncertain, incomplete: !!next }
}
