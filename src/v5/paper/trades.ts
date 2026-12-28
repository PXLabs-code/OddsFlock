// A deliberately small projection of Polymarket Data API v2 /trades.
// Wallet and transaction identifiers are transient filters. They do not
// enter the simulation journal, checkpoints, or price history.
import { addressOf, check, label } from '../../v4/polymarket/fields'
import { toMicro } from '../../v4/metrics'
import { PublicReads } from '../../v4/polymarket/source'
import { safe } from './accounting'
import { bySignal } from './engine'
import {
  paperLimits,
  type PaperFrame,
  type PaperLedger,
  type PaperSignal,
  type MarketTape,
  type Print,
} from './model'

type Trade = Print & {
  owner: string
  transaction: string
  condition: string
  title: string
  outcome: string
}
type Page = { rows: Trade[]; next: string | null }
const pageSize = 500
const signalPages = 4,
  pricePages = 3
const hash = (value: unknown) => {
  check(typeof value === 'string' && /^0x[0-9a-fA-F]{64}$/.test(value))
  return value.toLowerCase()
}
function object(value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

export function tradePage(raw: unknown): Page {
  const { data, pagination } = object(raw)
  check(Array.isArray(data) && data.length <= pageSize)
  const { next_cursor: next, has_more: more } = object(pagination)
  check(
    next === null ||
      (typeof next === 'string' && next.length > 0 && next.length <= 4096 && data.length > 0),
  )
  check(more === undefined || more === !!next)
  const rows = data.map((value): Trade => {
    const t = object(value)
    const { token_id: token, side, timestamp: at, size, price } = t
    check(typeof token === 'string' && /^[1-9][0-9]{0,89}$/.test(token))
    check(typeof at === 'number' && Number.isSafeInteger(at) && at > 0 && at < 253_402_300_800)
    check(typeof size === 'number' && size > 0 && typeof price === 'number' && price >= 0 && price <= 1)
    const sizeMicro = toMicro(size)
    check(sizeMicro > 0)
    check(side === 'BUY' || side === 'SELL')
    return {
      token,
      at,
      side,
      priceMicro: toMicro(price),
      sizeMicro,
      owner: addressOf(t.proxy_wallet),
      transaction: hash(t.transaction_hash),
      // Some observed user rows contain a shorter 0x03… identifier.
      // Retain as unsupported; never pad it or query it as a condition.
      condition:
        typeof t.condition_id === 'string' && /^0x03[0-9a-fA-F]{60}$/.test(t.condition_id)
          ? t.condition_id.toLowerCase()
          : hash(t.condition_id),
      title: label(t.title),
      outcome: label(t.outcome),
    }
  })
  return { rows, next }
}

// The user feed also serves maker legs. An exact normalized repeat
// cannot reliably distinguish two identical fills from a repeated row.
// Count it once, publish the number collapsed and never scale up for it.
export function groupSignals(rows: Trade[]) {
  const groups = new Map<string, { signal: PaperSignal; amount: bigint }>()
  const seen = new Set<string>()
  let duplicates = 0
  for (const row of rows) {
    const { token, condition, at, side, sizeMicro, priceMicro, title, outcome } = row
    const id = [at, condition, token, side, row.transaction, sizeMicro, priceMicro].join('/')
    if (seen.has(id)) {
      duplicates++
      continue
    }
    seen.add(id)
    const key = at + '/' + token
    const amount = BigInt(sizeMicro) * BigInt(priceMicro)
    const group = groups.get(key)
    if (!group) {
      groups.set(key, {
        signal: { token, condition, title, outcome, at, side, sizeMicro, priceMicro, legs: 1 },
        amount,
      })
    } else {
      const s = group.signal
      check(s.condition === condition)
      if (s.side !== side) s.side = 'MIXED'
      s.legs++
      s.sizeMicro = safe(s.sizeMicro + sizeMicro)
      group.amount += amount
      s.priceMicro = safe((2n * group.amount + BigInt(s.sizeMicro)) / (2n * BigInt(s.sizeMicro)))
    }
  }
  const signals = [...groups.values()].map((g) => g.signal).sort(bySignal)
  return { signals, duplicates }
}

// Results are descending by time. Walk through the *whole* first second,
// even when it straddles two pages. A page limit is not an empty book.
async function walk(
  client: PublicReads,
  query: Record<string, string>,
  pages: number,
  deadline: number,
  from: number,
  through: number,
): Promise<Trade[] | null> {
  let cursor: string | null = null,
    prior = Infinity
  const allowed = new Set(query.condition?.split(',') ?? [])
  const used = new Set<string>()
  const out: Trade[] = []
  for (let page = 0; page < pages; page++) {
    const params: Record<string, string> = {
      ...query,
      limit: String(pageSize),
      ...(cursor ? { cursor } : {}),
    }
    const read = await client.read('trades', params, deadline, tradePage, true)
    const { rows, next }: Page = read.value
    for (const row of rows) {
      check(row.at <= prior)
      prior = row.at
      if (query.user) check(row.at >= from && row.at <= through && row.owner === query.user)
      else check(allowed.has(row.condition))
      if (row.at >= from && row.at <= through) out.push(row)
    }
    if (!next || prior < from) return out
    check(!used.has(next))
    used.add(next)
    cursor = next
  }
  return null
}

export class PaperReadError extends Error {
  constructor(readonly code: 'SIGNAL_LIMIT' | 'SIGNAL_UNAVAILABLE') {
    super(code)
  }
}

async function signalWindow(
  reader: PublicReads,
  user: string,
  from: number,
  until: number,
  deadline: number,
) {
  // Keep the start fixed when reducing a busy interval, so no signal is
  // silently skipped. Each attempt uses a fresh cursor and complete filters.
  let through = until
  for (let attempt = 0; attempt < 3; attempt++) {
    const rows = await walk(
      reader,
      { user, start: String(from), end: String(through), taker_only: 'false' },
      signalPages,
      deadline,
      from,
      through,
    )
    if (rows)
      return { through, transactions: new Set(rows.map((r) => r.transaction)), ...groupSignals(rows) }
    if (through - from < 60) break
    through = from + Math.floor((through - from) / 4)
  }
  throw new PaperReadError('SIGNAL_LIMIT')
}

export async function readPaperFrame(
  reader: PublicReads,
  source: string,
  ledger: PaperLedger,
  until: number,
): Promise<PaperFrame> {
  const user = addressOf(source)
  const from = ledger.cursor + 1
  check(Number.isSafeInteger(until) && until >= from && until - from < paperLimits.sliceSeconds)
  check(until <= Math.floor(reader.now() / 1000) - paperLimits.lagSeconds)
  const deadline = reader.now() + 25_000
  const window = await signalWindow(reader, user, from, until, deadline).catch((error) => {
    if (error instanceof PaperReadError) throw error
    throw new PaperReadError('SIGNAL_UNAVAILABLE')
  })
  const { signals, duplicates, transactions, through } = window
  const needed = new Set([
    ...ledger.positions.map((p) => p.condition),
    ...[...ledger.pending, ...signals].sort(bySignal).map((s) => s.condition),
  ])
  const selected = [...needed].filter((id) => /^0x[0-9a-f]{64}$/.test(id)).slice(0, paperLimits.markets)
  const markets = await marketTapes(reader, selected, from, through, deadline, user, transactions)
  return { from, through, signals, duplicates, markets }
}

// The provider accepts up to 20 conditions per query. Start with at most
// eight groups, in priority order. Split incomplete groups when the same
// quota can isolate a busy market. Never use the result of a partial read.
async function marketTapes(
  reader: PublicReads,
  selected: string[],
  from: number,
  through: number,
  deadline: number,
  user: string,
  transactions: Set<string>,
): Promise<MarketTape[]> {
  const size = Math.max(1, Math.ceil(selected.length / 8))
  const queue: string[][] = []
  for (let i = 0; i < selected.length; i += size) queue.push(selected.slice(i, i + size))
  const byCondition = new Map<string, MarketTape>()
  async function group(ids: string[]) {
    // The condition feed ignores time parameters. Do not claim history
    // coverage if the last page stops inside the requested interval.
    try {
      const data = await walk(
        reader,
        { condition: ids.join(','), taker_only: 'true' },
        pricePages,
        deadline,
        from,
        through,
      )
      if (!data) return 'page_limit' as const
      for (const condition of ids) byCondition.set(condition, { condition, prints: [] })
      for (const row of data) {
        const { at, token, priceMicro, sizeMicro, side } = row
        if (row.owner !== user && !transactions.has(row.transaction)) {
          byCondition.get(row.condition)!.prints.push({ at, token, priceMicro, sizeMicro, side })
        }
      }
      return null
    } catch {
      return 'read_failed' as const
    }
  }
  let remaining: number = paperLimits.marketBatches
  while (remaining && queue.length) {
    const work = queue.splice(0, Math.min(4, remaining))
    remaining -= work.length
    const results = await Promise.all(work.map(group))
    for (const [index, failure] of results.entries()) {
      if (!failure) continue
      const ids = work[index]
      for (const condition of ids) byCondition.set(condition, { condition, failure, prints: [] })
      if (failure === 'page_limit' && ids.length > 1 && queue.length + 2 <= remaining) {
        const mid = Math.ceil(ids.length / 2)
        queue.push(ids.slice(0, mid), ids.slice(mid))
      }
    }
  }
  return selected.map((id) => byCondition.get(id)!)
}
