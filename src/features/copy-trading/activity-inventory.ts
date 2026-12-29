import { toMicro } from '@/lib/metrics'
import { seconds } from '@/services/cache/store'
import { readActivityInventory } from '@/services/markets/sources'
import { unit } from '@/types/model'
import type { PlanTrace } from './scan-trace'
import type { InventoryPage, ScanBatch } from './scan-batch'

const pageSize = 1000
const maxPages = 5
const validToken = (value: unknown): value is string =>
  typeof value === 'string' && /^[1-9]\d{0,89}$/.test(value)

function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('INVENTORY')
  return value as Record<string, unknown>
}

function shares(value: unknown) {
  // MAX_SAFE_INTEGER / 1e6 rounds up to 9007199254.740992 in JS.
  if (typeof value !== 'number' || !(value > 0) || value >= Number.MAX_SAFE_INTEGER / unit)
    throw Error('INVENTORY')
  const amount = toMicro(value)
  if (amount <= 0 || amount / unit !== value) throw Error('INVENTORY')
  return amount
}

// Decode only public fields, without retaining titles or other raw payloads.
// The token-to-condition binding and cross-page checks belong to each walk.
async function readPage(params: URLSearchParams): Promise<InventoryPage> {
  const { data, pagination } = object(await readActivityInventory(params))
  if (!Array.isArray(data) || data.length > pageSize) throw Error('INVENTORY')
  const { next_cursor: next, has_more: more } = object(pagination)
  if (
    (more !== undefined && more !== (next !== null)) ||
    (next !== null &&
      (typeof next !== 'string' ||
        !next ||
        next.length > 4096 ||
        /[\s\p{Cc}\p{Cs}]/u.test(next) ||
        !data.length))
  )
    throw Error('INCOMPLETE_INVENTORY')
  const user = params.get('user')
  const filter = params.get('condition')?.split(',')
  const rows: InventoryPage['rows'] = []
  for (const item of data) {
    const {
      proxy_wallet: wallet,
      token_id: token,
      current_size: size,
      status,
      condition_id: condition,
    } = object(item)
    if (
      typeof wallet !== 'string' ||
      wallet.toLowerCase() !== user ||
      !validToken(token) ||
      (status !== 'OPEN' && status !== 'REDEEMABLE')
    )
      throw Error('INVENTORY')
    if (filter) {
      if (typeof condition !== 'string' || !filter.includes(condition)) throw Error('INVENTORY')
      rows.push([token, shares(size), condition])
    } else rows.push([token, shares(size)])
  }
  return { rows, next }
}

// Only for the public-activity feed of dedicated test accounts. A complete
// walk covers the API's visible inventory, not every historical balance.
// In particular, the API can omit inactive markets even with archives on.
export async function getActivityInventory(
  user: string,
  checkpoint?: () => Promise<void>,
  trace?: PlanTrace,
  scope?: ReadonlyMap<string, string>,
  shared?: ReturnType<ScanBatch['inventory']>,
): Promise<Map<string, number>> {
  const row = trace?.row
  if (row) {
    row.inventoryStartedAt = seconds()
    row.inventoryHttp = null
    row.inventoryPages = 0
    row.inventoryRows = 0
    row.inventoryComplete = false
  }
  if (!/^0x[0-9a-f]{40}$/.test(user) || /^0x0{40}$/.test(user)) throw Error('INVENTORY')
  const balances = new Map<string, number>()
  const seen = new Set<string>()
  const params = new URLSearchParams({
    user,
    status: 'OPEN',
    limit: String(pageSize),
    filter_type: 'TOKENS',
    filter_amount: '0',
    include_archived: 'true',
  })
  // Freeze both sides of the token/condition binding before any async work.
  const expected = scope === undefined ? undefined : new Map(scope)
  const conditions = new Set<string>()
  if (expected) {
    for (const [token, condition] of expected) {
      if (!validToken(token) || typeof condition !== 'string' || !/^0x[0-9a-f]{64}$/.test(condition))
        throw Error('INVENTORY')
      conditions.add(condition)
    }
    if (!conditions.size || conditions.size > 20) throw Error('INVENTORY')
    const ids = [...conditions]
    params.set('condition', (shared ? ids.sort() : ids).join(','))
  }
  for (let i = 0; i < maxPages; i++) {
    await checkpoint?.()
    const task = shared ? shared(params, () => readPage(params)) : readPage(params)
    const { rows, next } = await task.catch((error: unknown) => {
      if (row && error instanceof Error && 'upstreamHttp' in error) {
        const code = error.upstreamHttp
        if (typeof code === 'number' && Number.isInteger(code) && code >= 100 && code <= 599)
          row.inventoryHttp = code
      }
      throw error
    })
    if (next !== null && seen.has(next)) throw Error('INCOMPLETE_INVENTORY')
    for (const [token, amount, condition] of rows) {
      if (balances.has(token) || (expected?.has(token) && expected.get(token) !== condition))
        throw Error('INVENTORY')
      balances.set(token, amount)
    }
    if (row) {
      row.inventoryPages = i + 1
      row.inventoryRows = balances.size
    }
    if (next === null) {
      if (row) row.inventoryComplete = true
      return balances
    }
    seen.add(next)
    params.set('cursor', next)
  }
  throw Error('INCOMPLETE_INVENTORY')
}
