import { key, unit, type Fill, type Target } from '@/types/model'
import { simulateBook, unique, valid, type Book } from '@/features/copy-trading/simulation'

export type Watch = { target: Target; since: number; updated: number; recent: Fill[]; seen?: string[] }
export type Saved = { stars: Target[]; books: Book[]; alerts: Watch[] }
export function blank(): Saved {
  return { stars: [], books: [], alerts: [] }
}
const time = (n: number) => Number.isSafeInteger(n) && n > 0 && n < 253402300800
const token = (s: string) => typeof s === 'string' && /^(?:\d{1,90}|0x[0-9a-f]{64}:[01])$/.test(s)
const price = (n: number | null) => n === null || (Number.isSafeInteger(n) && n >= 0 && n <= unit)
function isTarget(t: Target) {
  return (
    t &&
    (t.source === 'agent' || t.source === 'wallet') &&
    typeof t.address === 'string' &&
    /^0x[a-f0-9]{40}$/.test(t.address) &&
    !/^0x0{40}$/.test(t.address) &&
    typeof t.name === 'string' &&
    !!t.name.trim()
  )
}

function isFill(t: Fill) {
  // Older browser books may have no valuation attached. A missing quote is
  // unknown, never a zero payout.
  t.mark ??= null
  t.payout ??= null
  return (
    typeof t.id === 'string' &&
    !!t.id &&
    token(t.token) &&
    typeof t.title === 'string' &&
    typeof t.outcome === 'string' &&
    (t.side === 'BUY' || t.side === 'SELL') &&
    [t.price, t.size, t.amount].every((n) => Number.isSafeInteger(n) && n >= 0) &&
    (t.sourceBefore === undefined ||
      (Number.isSafeInteger(t.sourceBefore) && t.sourceBefore >= t.size)) &&
    (t.sequence === undefined || (Number.isSafeInteger(t.sequence) && t.sequence >= 0)) &&
    (t.execution === undefined ||
      (time(t.execution.at) &&
        Number.isSafeInteger(t.execution.depth) &&
        t.execution.depth > 0 &&
        price(t.execution.price) &&
        t.execution.price > 0)) &&
    t.size > 0 &&
    time(t.at) &&
    price(t.payout) &&
    price(t.mark)
  )
}
function isBook(b: Book) {
  if (
    !isTarget(b.target) ||
    (b.signalVersion !== undefined &&
      (b.signalVersion !== 'orders-v1' || b.target.source !== 'wallet')) ||
    !valid(b.rules) ||
    typeof b.paused !== 'boolean' ||
    ![b.started, b.since, b.updated].every(time) ||
    !Array.isArray(b.fills) ||
    b.fills.length > 2000 ||
    !b.fills.every(isFill) ||
    new Set(b.fills.map((f) => f.id)).size !== b.fills.length
  )
    return false
  if (
    b.revisions !== undefined &&
    (!Array.isArray(b.revisions) ||
      !b.revisions.every(
        (r, i, items) => time(r.until) && valid(r.rules) && (!i || r.until >= items[i - 1].until),
      ))
  )
    return false
  if (
    b.settledAt !== undefined &&
    (!b.settledAt ||
      typeof b.settledAt !== 'object' ||
      Array.isArray(b.settledAt) ||
      !Object.entries(b.settledAt).every(([id, at]) => token(id) && time(at)))
  )
    return false
  // Check cumulative bounds before a stored book reaches React.
  simulateBook(b)
  return true
}
export function parseSaved(text: string): Saved {
  const data = JSON.parse(text) as Saved
  if (
    !Array.isArray(data.stars) ||
    !Array.isArray(data.alerts) ||
    !Array.isArray(data.books) ||
    !data.stars.every(isTarget) ||
    !data.alerts.every(
      (w) =>
        isTarget(w.target) &&
        w.target.source === 'wallet' &&
        time(w.since) &&
        time(w.updated) &&
        Array.isArray(w.recent) &&
        w.recent.every(isFill) &&
        (w.seen === undefined || (Array.isArray(w.seen) && w.seen.every((id) => typeof id === 'string'))),
    ) ||
    !data.books.every(isBook) ||
    new Set(data.stars.map(key)).size !== data.stars.length ||
    new Set(data.alerts.map((w) => key(w.target))).size !== data.alerts.length ||
    new Set(data.books.map((b) => key(b.target))).size !== data.books.length
  )
    throw Error('DATA')
  return data
}

export function mergeWatch(w: Watch, rows: Fill[], at: number) {
  const known = new Map(w.recent.map((t) => [t.id, t.at]))
  for (const item of w.seen ?? []) {
    const separator = item.indexOf('#')
    if (separator > 0 && time(Number(item.slice(0, separator))))
      known.set(item.slice(separator + 1), Number(item.slice(0, separator)))
    else if (!known.has(item)) known.set(item, w.updated)
  }
  const candidates = unique(rows).filter((t) => t.at > w.since && t.at >= w.updated - 120 && t.at <= at)
  const fresh = candidates.filter((t) => !known.has(t.id))
  for (const t of candidates) known.set(t.id, t.at)
  const seen = [...known].filter(([, when]) => when >= at - 120).map(([id, when]) => when + '#' + id)
  return {
    fresh,
    watch: { ...w, updated: at, seen, recent: unique([...fresh, ...w.recent]).slice(0, 50) },
  }
}
