import { bookTime, side, type Depth } from '@/features/copy-trading/depth'
import { quoteLifetime } from '@/features/copy-trading/engine'
import { mulFloor } from '@/lib/accounting'
import { readBookDepth, retryAfter, walletPage, wallets } from '@/services/markets/sources'
import { addressOf } from '@/services/polymarket/fields'
import { type Page, unit } from '@/types/model'
import { incident } from '../reconciliation/xtx'

const count = 10
const maxCandidates = 80
const maxTrades = 80
const windowSeconds = 1800
const maxBookAssets = 25
type Sample = { wallet: string; trades: number; buys: number; latest: number | null }
type Candidate = { sample: Sample; assets: { token: string; condition: string }[] }

export function validateTargets(wallets: unknown): string[] {
  if (!Array.isArray(wallets) || wallets.length !== count) throw Error('MAC_TARGET_COUNT')
  const targets = new Set<string>()
  for (const input of wallets) {
    let address: string
    try {
      address = addressOf(input)
    } catch {
      throw Error('MAC_TARGET_ADDRESS')
    }
    if (address === incident.wallet) throw Error('MAC_TARGET_INCIDENT')
    if (targets.has(address)) throw Error('MAC_TARGET_DUPLICATE')
    targets.add(address)
  }
  return [...targets]
}

// Respect the production readers' per-host fences even for cache hits. A
// transport failure must never turn into a sample reporting zero activity.
async function read<T>(deadline: number, failure: string, load: () => Promise<T>) {
  if (retryAfter()) throw Error('MAC_TARGET_COOLDOWN')
  if (Date.now() >= deadline) throw Error('MAC_TARGET_TIMEOUT')
  let result: T
  try {
    result = await load()
  } catch (error) {
    if (error instanceof Error) {
      if (error.message === 'UPSTREAM_COOLDOWN' || error.message === 'LOCAL_RATE_LIMIT')
        throw Error('MAC_TARGET_COOLDOWN')
      if (error.name === 'TimeoutError' || error.message === 'READ_TIMEOUT')
        throw Error('MAC_TARGET_TIMEOUT')
      if (failure === 'MAC_TARGET_ACTIVITY' && error.message === 'BAD_POLYMARKET_RESPONSE')
        throw Error('MAC_TARGET_AMBIGUOUS')
    }
    throw Error(failure)
  }
  if (Date.now() >= deadline) throw Error('MAC_TARGET_TIMEOUT')
  return result
}

function inspect(wallet: string, page: Page): Candidate {
  // A regular page holds 100 trades. Never infer coverage from a prefix or
  // spend more requests paging through a wallet too busy for this cohort.
  if (page.next !== null) throw Error('MAC_TARGET_INCOMPLETE')
  if (page.rows.length > maxTrades) throw Error('MAC_TARGET_DENSE')
  const markets = new Map<string, string>()
  const assets = new Map<string, string>()
  let buys = 0
  for (const row of page.rows) {
    const { token, condition } = row
    if (
      row.ambiguous ||
      row.unverified ||
      !condition ||
      !/^0x[0-9a-f]{64}$/.test(condition) ||
      (markets.has(token) && markets.get(token) !== condition)
    )
      throw Error('MAC_TARGET_AMBIGUOUS')
    markets.set(token, condition)
    if (row.side === 'BUY' && row.amount > 0 && row.reportedAmount !== 0) {
      buys++
      assets.set(token, condition)
    }
  }
  return {
    sample: { wallet, trades: page.rows.length, buys, latest: page.rows[0]?.at ?? null },
    assets: Array.from(assets, ([token, condition]) => ({ token, condition })),
  }
}

async function probe(selected: Candidate[], deadline: number) {
  // Give each wallet a chance to supply its most recent buys before taking
  // more assets from the same wallet. A single public batch never places an order.
  const markets = new Map<string, string>()
  for (let i = 0; i < maxTrades; i++) {
    for (const { assets } of selected) {
      const asset = assets[i]
      if (!asset) continue
      const { token, condition } = asset
      if (markets.has(token) && markets.get(token) !== condition) throw Error('MAC_TARGET_AMBIGUOUS')
      markets.set(token, condition)
    }
  }
  const tokens = new Map([...markets].slice(0, maxBookAssets))
  const raw = await read(deadline, 'MAC_TARGET_BOOK', () => readBookDepth([...tokens.keys()]))
  const now = Math.floor(Date.now() / 1000)
  if (!Array.isArray(raw)) throw Error('MAC_TARGET_BOOK')
  const books = new Map<string, (Depth & { market?: string }) | null>()
  for (const row of raw)
    if (row && tokens.has(row.asset_id)) books.set(row.asset_id, books.has(row.asset_id) ? null : row)
  for (const [token, book] of books) {
    if (!book || (book.market !== undefined && book.market !== tokens.get(token))) continue
    const observed = bookTime(book.timestamp)
    if (observed === null || observed < now - quoteLifetime || observed > now + 15) continue
    if (!Array.isArray(book.asks) || !Array.isArray(book.bids)) continue
    try {
      const asks = side(book.asks, true)
      const bids = side(book.bids, false)
      if (
        asks.some((a) => mulFloor(a.price, a.size, unit) > 0) &&
        bids.some((b) => mulFloor(b.price, b.size, unit) > 0) &&
        bids[0].price <= asks[0].price
      )
        return
    } catch {
      // Invalid levels on one token do not establish a quote for that token.
    }
  }
  throw Error('MAC_TARGET_BOOK')
}

export async function selectTargets(explicit?: string[]): Promise<{
  targets: string[]
  checkedAt: number
  source: string
  samples: Sample[]
}> {
  const deadline = Date.now() + 120_000
  const manual = explicit !== undefined
  const candidates = manual
    ? validateTargets(explicit)
    : (await read(deadline, 'MAC_TARGET_LEADERBOARD', () => wallets('day'))).rows
        .map((row) => row.address)
        .filter((wallet) => wallet !== incident.wallet)
        .slice(0, maxCandidates)
  const checkedAt = Math.floor(Date.now() / 1000)
  const range = { start: checkedAt - windowSeconds + 1, end: checkedAt }
  const selected: Candidate[] = []
  const reserve: Candidate[] = []
  const markets = new Set<string>()
  for (const wallet of candidates) {
    let candidate: Candidate
    try {
      const page = await read(deadline, 'MAC_TARGET_ACTIVITY', () =>
        walletPage(wallet, '', false, undefined, range),
      )
      candidate = inspect(wallet, page)
    } catch (error) {
      if (
        !manual &&
        error instanceof Error &&
        ['MAC_TARGET_INCOMPLETE', 'MAC_TARGET_DENSE', 'MAC_TARGET_AMBIGUOUS'].includes(error.message)
      )
        continue
      throw error
    }
    if (manual) selected.push(candidate)
    else if (candidate.assets.length) {
      const market = candidate.assets[0].condition
      if (markets.has(market)) reserve.push(candidate)
      else {
        markets.add(market)
        selected.push(candidate)
      }
    }
    if (selected.length === count || selected.length + reserve.length >= 15) break
  }
  selected.push(...reserve.slice(0, count - selected.length))
  if (selected.length !== count) throw Error('MAC_TARGET_INSUFFICIENT')
  const samples = selected.map((c) => c.sample)
  if (!samples.some((s) => s.buys)) throw Error('MAC_TARGET_NO_BUY')
  if (samples.filter((s) => !s.trades).length > 2) throw Error('MAC_TARGET_SILENT')
  await probe(selected, deadline)
  return {
    checkedAt,
    source: manual ? 'explicit' : 'wallets-day',
    targets: validateTargets(samples.map((s) => s.wallet)),
    samples,
  }
}
