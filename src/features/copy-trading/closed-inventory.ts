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

export type FinalSale = ClosedSale & { hash: string }

// A timestamp supplied by positions is only precise to a second. Check the
// entire wallet feed for these seconds, with no market or trade-type filter.
// A split, conversion or other non-trade can affect multiple tokens.
export async function confirmedSales(
  user: string,
  sales: ReadonlyMap<string, FinalSale>,
  loader: (params: URLSearchParams) => Promise<unknown>,
) {
  check(wallet(user) && sales.size > 0 && sales.size <= limit)
  const expected = new Map<string, FinalSale>()
  const times = new Set<number>()
  for (const [token, s] of sales) {
    check(isToken(token) && market(s.condition) && market(s.hash))
    check(timestamp(s.at) && s.at > 0 && Number.isSafeInteger(s.size) && s.size > 0)
    expected.set(token, { ...s })
    times.add(s.at)
  }
  const start = Math.min(...times),
    end = Math.max(...times)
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
  const found = new Set<string>()
  const disqualified = new Set<string>()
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
    if (owner.toLowerCase() !== user || !times.has(at)) continue
    if (row.type !== 'TRADE' || typeof token !== 'string' || !isToken(token)) {
      blocked.add(at)
      continue
    }
    const sale = expected.get(token)
    if (!sale || sale.at !== at) continue
    if (
      found.has(token) ||
      row.side !== 'SELL' ||
      row.condition_id !== sale.condition ||
      row.transaction_hash !== sale.hash ||
      shares(row.size) !== sale.size
    )
      disqualified.add(token)
    else found.add(token)
  }
  for (const token of found)
    if (disqualified.has(token) || blocked.has(expected.get(token)!.at)) found.delete(token)
  return found
}
