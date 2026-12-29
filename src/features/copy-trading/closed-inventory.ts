import { isToken } from '@/features/reconciliation/model'
import { toMicro } from '@/lib/metrics'
import { unit } from '@/types/model'

export type ClosedSale = { condition: string; at: number; size: number }
export type ClosedPosition = { remaining: number; firstAt: number; lastAt: number }

const limit = 1000

function check(valid: unknown): asserts valid {
  if (!valid) throw Error('INVENTORY')
}

function record(value: unknown): Record<string, unknown> {
  check(value && typeof value === 'object' && !Array.isArray(value))
  return value as Record<string, unknown>
}

function wallet(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0{40}$/.test(value)
}

function market(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{64}$/.test(value) && !/^0x0{64}$/.test(value)
}

function timestamp(value: unknown): value is number {
  return (
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 253_402_300_799
  )
}

function shares(value: unknown) {
  check(
    typeof value === 'number' &&
      value >= 0 &&
      !Object.is(value, -0) &&
      value < Number.MAX_SAFE_INTEGER / unit,
  )
  const amount = toMicro(value)
  check(amount / unit === value)
  return amount
}

// The caller has established an unambiguous final sale per token. A missing
// CLOSED row leaves that token unknown, even on a complete page.
export async function closedInventory(
  user: string,
  sales: ReadonlyMap<string, ClosedSale>,
  loader: (params: URLSearchParams) => Promise<unknown>,
): Promise<Map<string, ClosedPosition>> {
  check(wallet(user) && sales.size > 0 && sales.size <= limit)
  const expected = new Map<string, ClosedSale>()
  const conditions = new Set<string>()
  const bindings = new Map<string, string>()
  for (const [token, sale] of sales) {
    check(isToken(token) && sale && market(sale.condition))
    const { condition, at, size } = sale
    check(timestamp(at) && at > 0 && Number.isSafeInteger(size) && size > 0)
    expected.set(token, { condition, at, size })
    conditions.add(condition)
    bindings.set(token, condition)
  }
  check(conditions.size > 0 && conditions.size <= 20)
  const params = new URLSearchParams({
    user,
    status: 'CLOSED',
    condition: [...conditions].sort().join(','),
    limit: String(limit),
  })
  const page = record(await loader(params))
  check(!('error' in page) && Array.isArray(page.data) && page.data.length <= limit)
  const pagination = record(page.pagination)
  if (pagination.has_more !== false || pagination.next_cursor !== null)
    throw Error('INCOMPLETE_INVENTORY')

  const seen = new Set<string>()
  const matches = new Map<string, ClosedPosition>()
  for (const item of page.data) {
    const row = record(item)
    const { proxy_wallet: owner, token_id: token, condition_id: condition, status } = row
    check(typeof owner === 'string' && wallet(owner.toLowerCase()))
    check(status === 'CLOSED' && market(condition) && conditions.has(condition))
    check(typeof token === 'string' && isToken(token))
    const key = owner.toLowerCase() + '/' + token
    check(!seen.has(key) && (!bindings.has(token) || bindings.get(token) === condition))
    seen.add(key)
    bindings.set(token, condition)

    const { first_entry_at: firstAt, last_event_at: lastAt, redeemable, total_size: bought } = row
    check(timestamp(firstAt) && timestamp(lastAt) && typeof redeemable === 'boolean')
    // total_size is lifetime purchases (WAC denominator). Splits, mints
    // and transfers in can add shares, so it cannot cap a pre-sale balance.
    check(typeof bought === 'number' && Number.isFinite(bought) && bought >= 0)
    const remaining = shares(row.current_size)
    const sale = expected.get(token)
    if (owner.toLowerCase() !== user || !sale || redeemable) continue
    if (!firstAt || firstAt >= sale.at || lastAt !== sale.at) continue
    check(Number.isSafeInteger(remaining + sale.size))
    matches.set(token, { remaining, firstAt, lastAt })
  }
  return matches
}

export type ClosedLeg = ClosedSale & { hash: string }
export type FinalSale = ClosedLeg & { earlier?: ClosedLeg[] }

function copyLeg(leg: ClosedLeg): ClosedLeg {
  check(leg && typeof leg === 'object' && !Array.isArray(leg))
  const { condition, at, size, hash } = leg
  check(market(condition) && market(hash))
  check(timestamp(at) && at > 0 && Number.isSafeInteger(size) && size > 0)
  return { condition, at, size, hash }
}

// Canonical copies bind both the request and its cache key. Check the whole
// sequence before allowing a caller to join a previous confirmation.
export function snapshotFinalSales(user: string, sales: ReadonlyMap<string, FinalSale>) {
  check(wallet(user) && sales.size > 0 && sales.size <= limit)
  const entries: [string, FinalSale][] = []
  let rows = sales.size
  for (const [token, sale] of sales) {
    check(isToken(token))
    const last: FinalSale = copyLeg(sale)
    const { earlier } = sale
    if (earlier !== undefined) {
      check(Array.isArray(earlier) && earlier.length > 0 && earlier.length <= 11)
      rows += earlier.length
      check(rows <= limit)
      const hashes = new Set([last.hash])
      let previous = 0
      last.earlier = Array.from(earlier, (item) => {
        const leg = copyLeg(item)
        check(leg.condition === last.condition && !hashes.has(leg.hash))
        check(previous < leg.at && leg.at < last.at && last.at - leg.at <= 300)
        previous = leg.at
        hashes.add(leg.hash)
        return leg
      })
    }
    entries.push([token, last])
  }
  return entries
}

function validTrade(row: Record<string, unknown>) {
  if (!market(row.condition_id) || !market(row.transaction_hash)) return false
  if (row.side !== 'BUY' && row.side !== 'SELL') return false
  try {
    return shares(row.size) > 0
  } catch {
    return false
  }
}

// A timestamp supplied by positions is only precise to a second. Check the
// entire wallet feed between the first and last legs, with no market or
// trade-type filter. The order in which the provider returns rows is immaterial.
// A split, conversion or other non-trade can affect multiple tokens.
export async function confirmedSales(
  user: string,
  sales: ReadonlyMap<string, FinalSale>,
  loader: (params: URLSearchParams) => Promise<unknown>,
) {
  const expected = snapshotFinalSales(user, sales)
  const hasSequence = expected.some(([, sale]) => sale.earlier)
  const start = Math.min(...expected.map(([, sale]) => sale.earlier?.[0].at ?? sale.at))
  const end = Math.max(...expected.map(([, sale]) => sale.at))
  const page = record(
    await loader(
      new URLSearchParams({
        user,
        start: String(start),
        end: String(end),
        exclude_deposits_withdrawals: 'false',
        limit: String(limit),
      }),
    ),
  )
  check(!('error' in page) && Array.isArray(page.data) && page.data.length <= limit)
  const cursor = record(page.pagination)
  if (cursor.has_more !== false || cursor.next_cursor !== null) throw Error('INCOMPLETE_INVENTORY')
  const blocked = new Set<number>()
  const malformed = new Set<number>()
  const activity = new Map<string, { at: number; row: Record<string, unknown> }[]>()
  for (const value of page.data) {
    const row = record(value)
    const { proxy_wallet: owner, timestamp: at, token_id: token } = row
    check(
      typeof owner === 'string' &&
        wallet(owner.toLowerCase()) &&
        timestamp(at) &&
        at >= start &&
        at <= end,
    )
    if (owner.toLowerCase() !== user) continue
    if (typeof token !== 'string' || !isToken(token)) {
      blocked.add(at)
      continue
    }
    if (row.type !== 'TRADE') blocked.add(at)
    else if (hasSequence && !validTrade(row)) malformed.add(at)
    const list = activity.get(token) ?? []
    list.push({ at, row })
    activity.set(token, list)
  }
  const found = new Set<string>()
  nextToken: for (const [token, sale] of expected) {
    const from = sale.earlier?.[0].at ?? sale.at
    for (let at = from; at <= sale.at; at++) {
      if (blocked.has(at) || (sale.earlier && malformed.has(at))) continue nextToken
    }
    const pending = new Map([...(sale.earlier ?? []), sale].map((leg) => [leg.at, leg]))
    for (const { at, row } of activity.get(token) ?? []) {
      // A wider query for another token can reveal activity contradicting
      // the sequence's last_event_at. Keep single-sale checks at one second.
      if (at < from || (!sale.earlier && at > sale.at)) continue
      const leg = pending.get(at)
      if (
        !leg ||
        row.side !== 'SELL' ||
        row.condition_id !== leg.condition ||
        row.transaction_hash !== leg.hash ||
        shares(row.size) !== leg.size
      )
        continue nextToken
      pending.delete(at)
    }
    if (!pending.size) found.add(token)
  }
  return found
}
