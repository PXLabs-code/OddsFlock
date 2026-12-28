import type { Fill, Page, Target } from '@/types/model'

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
        if (seen.has(f.id)) {
          bad.add(f.token)
          continue
        }
        seen.add(f.id)
        if (!prior) {
          count++
          if (f.side === 'SELL') sold.add(f.token)
          if (!prices.has(f.token)) prices.set(f.token, f)
        }
        const amount = source === 'wallet' ? f.reportedAmount : f.amount
        if (!Number.isSafeInteger(amount) || !amount || amount < 0) bad.add(f.token)
        rows.push({ ...f, amount: amount ?? f.amount, opening: !!prior })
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
  const balances = new Map<string, number>()
  for (let i = rows.length - 1; i >= 0; i--) {
    const r = rows[i]
    const balance = (balances.get(r.token) ?? 0) + (r.side === 'BUY' ? r.size : -r.size)
    if (balance < 0 || !Number.isSafeInteger(balance)) bad.add(r.token)
    balances.set(r.token, balance)
  }
  let uncertain = 0
  for (const r of rows) {
    const price = prices.get(r.token)!
    r.mark = price.mark
    r.payout = price.payout
    if (next || bad.has(r.token)) {
      r.unverified = true
      if (!r.opening) uncertain++
    }
  }
  return { rows, count, next, missing, at, uncertain, incomplete: !!next }
}
