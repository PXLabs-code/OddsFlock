import {
  address,
  canonical,
  decimal,
  hash,
  integer,
  requireFact,
  SCALE,
} from '@/features/reconciliation/amount'
import { isToken, type Period } from '@/features/reconciliation/model'
import { digest, field, lossless, natural, object, type Window } from './pages'
import type { Reader } from './public-read'

// All observations in this file are reference data. A curve can represent
// multiple wallets. A board has no source block, exact cutoff or flow recipe.
export const curveFields = [
  'realized_pnl',
  'unrealized_pnl',
  'economic_pnl',
  'trade_pnl',
  'position_pnl',
  'wallet_income',
  'realized_market_pnl',
  'realized_lp_pnl',
  'realized_combo_pnl',
  'settled_pnl',
  'cashflow_net',
  'deposits',
  'withdrawals',
  'fees',
  'fees_refunded',
  'fees_paid',
  'maker_rebate',
  'taker_rebate',
  'reward_income',
  'yield_income',
  'referral_income',
  'sponsored_income',
  'volume',
  'volume_usdc',
] as const
type Field = (typeof curveFields)[number]
type Values = Record<Field, bigint | null>
function curvePoint(p: Record<string, unknown>) {
  const missing: Field[] = [],
    precision: Field[] = []
  const values = Object.fromEntries(
    curveFields.map((key) => {
      const raw = p[key]
      if (raw == null) {
        missing.push(key)
        return [key, null]
      }
      try {
        return [key, decimal(field(raw))]
      } catch {
        precision.push(key)
        return [key, null]
      }
    }),
  ) as Values
  const mismatches: string[] = []
  function sum(target: Field, plus: Field[], minus: Field[] = []) {
    if ([target, ...plus, ...minus].some((k) => values[k] === null)) return
    const residual =
      plus.reduce((t, k) => t + values[k]!, 0n) -
      minus.reduce((t, k) => t + values[k]!, 0n) -
      values[target]!
    if (residual) mismatches.push(target)
  }
  sum('realized_pnl', ['realized_market_pnl', 'realized_lp_pnl', 'realized_combo_pnl'])
  sum('position_pnl', ['realized_pnl', 'unrealized_pnl'])
  sum('wallet_income', [
    'maker_rebate',
    'taker_rebate',
    'reward_income',
    'yield_income',
    'referral_income',
  ])
  sum('economic_pnl', ['position_pnl', 'wallet_income'])
  sum('settled_pnl', ['realized_pnl', 'wallet_income'])
  sum('sponsored_income', ['reward_income', 'yield_income', 'referral_income'])
  sum('cashflow_net', ['deposits'], ['withdrawals'])
  sum('fees_paid', ['fees', 'fees_refunded'])
  // fees is the negative of charges. trade_pnl reverses net fees and LP PnL.
  sum('trade_pnl', ['position_pnl'], ['realized_lp_pnl', 'fees', 'fees_refunded'])
  return {
    at: natural(p.timestamp),
    block: p.source_block == null ? null : natural(p.source_block),
    trades: p.trade_count == null ? null : natural(p.trade_count),
    values,
    missing,
    precision,
    mismatches,
  }
}
export function pnlEndpoints(raw: string, w: Window) {
  const entry = object(object(lossless(raw)).data)
  requireFact(
    address(field(entry.proxy_wallet).toLowerCase()) === w.wallet && Array.isArray(entry.points),
    'USER_PNL',
  )
  let previous = 0
  let start: ReturnType<typeof curvePoint> | null = null,
    end: ReturnType<typeof curvePoint> | null = null
  let first: number | null = null,
    last: number | null = null
  let beforeStart: number | null = null,
    beforeEnd: number | null = null
  for (const v of entry.points) {
    const p = object(v),
      at = natural(p.timestamp)
    requireFact(at > previous, 'PNL_ORDER')
    previous = at
    first ??= at
    last = at
    if (at === w.start) start = curvePoint(p)
    if (at === w.end) end = curvePoint(p)
    if (at <= w.start) beforeStart = at
    if (at <= w.end) beforeEnd = at
  }
  const deltas = Object.fromEntries(
    curveFields.map((key) => {
      const left = start?.values[key],
        right = end?.values[key]
      return [key, left == null || right == null ? null : right - left]
    }),
  )
  const claims = start && end ? [start, end] : []
  const coverage =
    claims.length !== 2
      ? 'INCOMPLETE'
      : claims.some((p) => p.mismatches.length)
        ? 'CONFLICT'
        : claims.some((p) => p.precision.length || p.block === null)
          ? 'INCOMPLETE'
          : 'BOUNDARIES_ONLY'
  return {
    scope: 'unknown',
    coverage,
    deltas,
    start,
    end,
    first,
    last,
    beforeStart,
    beforeEnd,
    personAggregationPossible: true,
    interval: entry.interval,
    fidelity: entry.fidelity,
    sourceFidelity: entry.source_fidelity ?? null,
  }
}
// A single immutable public page may support a thousand separate comparisons.
// Reuse only identical bytes, never a wallet, period, URL, or previous caller's
// computed amount. Each caller independently rechecks the source and digest.
const boardPages = new Map<string, Map<string, unknown>>()
function boardValues(raw: string) {
  const hit = boardPages.get(raw)
  if (hit) return hit
  const data = object(lossless(raw)).data
  requireFact(Array.isArray(data) && data.length <= 1000, 'LEADERBOARD_FORMAT')
  const values = new Map<string, unknown>()
  for (const item of data) {
    const r = object(item)
    const account = address(field(r.user_id).toLowerCase())
    requireFact(!values.has(account), 'DUPLICATE_WALLET')
    values.set(account, r.pnl)
  }
  if (raw.length <= 1_000_000) {
    if (boardPages.size >= 4) boardPages.delete(boardPages.keys().next().value!)
    boardPages.set(raw, values)
  }
  return values
}
export function leaderboard(raw: string, wallet: string, period?: Period) {
  const values = boardValues(raw)
  const amount = values.get(wallet)
  return {
    scope: 'unknown',
    coverage: 'OFFICIAL_ONLY',
    value: amount == null ? null : decimal(field(amount)),
    addresses: [...values.keys()],
    basis: !period ? 'UNKNOWN' : period === 'all' ? 'REALIZED_ONLY' : 'MARKED_NET_OF_FLOWS',
    pageOnly: true,
    sourceBlock: null,
    cutoff: null,
  }
}
export function walletStanding(raw: string, wallet: string) {
  const data = object(lossless(raw)).data
  if (data === null) return { coverage: 'UNRANKED_OR_MISSING' }
  const row = object(data)
  requireFact(address(field(row.user_id).toLowerCase()) === wallet, 'STANDING_WALLET')
  const rank = (value: unknown) => (value == null ? null : natural(value) || null)
  return {
    coverage: 'OFFICIAL_ONLY',
    value: row.pnl == null ? null : decimal(field(row.pnl)),
    rankPnl: rank(row.rank_pnl),
    rankVolume: rank(row.rank_volume),
    sourceBlock: null,
    cutoff: null,
  }
}
export function freshness(raw: string) {
  const item = object(object(lossless(raw)).data),
    service = object(item.serving),
    ingest = object(item.ingestion)
  const computed = Date.parse(field(item.computed_at))
  requireFact(Number.isFinite(computed) && natural(ingest.chain_id) === 137, 'UPSTREAM_STATUS')
  const age = natural(item.age_seconds),
    lag = service.lag_seconds == null ? null : natural(service.lag_seconds)
  const tail = ingest.min_synced_block == null ? null : natural(ingest.min_synced_block)
  const head = ingest.max_synced_block == null ? null : natural(ingest.max_synced_block)
  requireFact(tail === null || head === null || head >= tail, 'UPSTREAM_BLOCKS')
  return {
    computed: Math.floor(computed / 1000),
    age,
    lag,
    tail,
    head,
    worst: service.worst ?? null,
    coverage: lag === null || tail === null ? 'UNKNOWN' : 'OBSERVED',
  }
}
export function tokenMapping(raw: string, token: string, condition: string) {
  const { data } = object(lossless(raw))
  requireFact(Array.isArray(data) && data.length <= 1, 'TOKEN_RESPONSE')
  if (!data.length) return { coverage: 'UNLISTED' }
  const row = object(data[0]),
    moduleId = field(row.module)
  const structural = row.structural_condition_id == null ? null : hash(field(row.structural_condition_id))
  requireFact(
    ['v1_ctf', 'binary', 'neg_risk', 'combo', 'directional'].includes(moduleId) &&
      field(row.token_id) === token &&
      hash(field(row.condition_id)) === condition &&
      (moduleId === 'v1_ctf' ? structural === null : !!structural && structural.endsWith('00')),
    'TOKEN_MAPPING',
  )
  return {
    coverage: 'OFFICIAL_ONLY',
    module: moduleId,
    structural,
    outcome: natural(row.outcome_index),
    resolved: row.resolved,
    event: row.event_id == null ? null : field(row.event_id),
    negRisk: row.neg_risk ?? null,
    question: row.question_index ?? null,
  }
}
export function priceAt(raw: string, at: number) {
  const body = object(lossless(raw)),
    page = object(body.pagination)
  requireFact(
    Array.isArray(body.data) &&
      body.data.length <= 1 &&
      page.next_cursor === null &&
      page.has_more === false,
    'PRICE_PAGE',
  )
  if (!body.data.length)
    return { coverage: 'UNPRICED', reason: 'NO_OBSERVATION', usableForValuation: false }
  const row = object(body.data[0]),
    timestamp = natural(row.timestamp),
    width = natural(row.resolution_seconds)
  const bucketEnd = integer(timestamp + width),
    price = decimal(field(row.price))
  requireFact(price >= 0n && price <= SCALE, 'PRICE_RANGE')
  const reason =
    timestamp > at || bucketEnd > at
      ? 'LOOKAHEAD'
      : at - timestamp > 900
        ? 'STALE_PRICE'
        : width > 0
          ? 'BUCKET_NO_DEPTH'
          : 'NO_DEPTH_OR_PAYOUT_PROOF'
  // A terminal 0-width point could be a settlement clamped to an earlier
  // window. It is not proof of settlement or historical order book liquidity.
  return {
    timestamp,
    width,
    bucketEnd,
    price,
    reason,
    coverage: 'OFFICIAL_ONLY',
    usableForValuation: false,
  }
}
function dateCut(date: string) {
  const midnight = Date.parse(date + 'T00:00:00Z')
  requireFact(
    /^\d{4}-\d{2}-\d{2}$/.test(date) &&
      Number.isFinite(midnight) &&
      new Date(midnight).toISOString().slice(0, 10) === date,
    'SNAPSHOT_DATE',
  )
  return midnight / 1000 + 86400
}
// Official EOD holds >0.1 share, may mark at cost, and excludes the block
// whose timestamp equals the next midnight. Never use as a full inventory.
export async function dailySnapshot(r: Reader, w: Window, run: string, date: string, maxPages: number) {
  const cut = dateCut(date)
  requireFact(
    /^[a-z0-9-]{1,64}$/.test(run) &&
      integer(maxPages, 1) <= 10000 &&
      cut <= w.end + 86400 &&
      cut >= w.start - 86400,
    'SNAPSHOT_SCOPE',
  )
  const stream = digest(canonical(['snapshot-v2', run, w.wallet, date]))
  const seen = new Set<string>(),
    assets = new Set<string>(),
    refs: string[] = []
  const bySource: Record<string, number> = { basis: 0, mark: 0, settlement: 0 }
  let cursor = '',
    expected: number | undefined,
    closedBlock: number | undefined
  for (let n = 0; n < maxPages; n++) {
    requireFact(!seen.has(cursor), 'CURSOR_CYCLE')
    seen.add(cursor)
    const prior = r.archive.savedPage(stream, cursor)
    const { ref, body } = prior
      ? { ref: prior.artifact, body: r.archive.body(prior.artifact) }
      : await r.official('snapshot', { user: w.wallet, limit: '1000', date, ...(cursor && { cursor }) })
    const p = object(lossless(body)),
      page = object(p.pagination)
    const next = page.next_cursor === null ? null : field(page.next_cursor)
    requireFact(
      Array.isArray(p.data) &&
        p.data.length <= 1000 &&
        page.has_more === !!next &&
        (!next || (p.data.length > 0 && !seen.has(next))) &&
        (!n || p.data.length > 0),
      'SNAPSHOT_PAGE',
    )
    if (!n) {
      const totals = object(p.summary)
      requireFact(
        field(totals.date) === date && Date.parse(field(totals.cut)) === cut * 1000,
        'SNAPSHOT_CUT',
      )
      expected = natural(totals.positions)
      closedBlock = natural(totals.closed_block)
    } else requireFact(p.summary == null, 'DUPLICATE_SUMMARY')
    for (const value of p.data) {
      const row = object(value),
        source = field(row.price_source),
        asset = field(row.asset),
        moduleId = natural(row.module)
      const id = moduleId + '/' + asset
      requireFact(
        isToken(asset) &&
          moduleId <= 4 &&
          !assets.has(id) &&
          Object.hasOwn(bySource, source) &&
          decimal(field(row.size)) > 100000n,
        'SNAPSHOT_ROW',
      )
      assets.add(id)
      bySource[source]++
    }
    refs.push(ref)
    if (!next) requireFact(expected === assets.size, 'SNAPSHOT_COUNT')
    if (!prior) r.archive.savePage(stream, cursor, next, ref)
    if (!next)
      return {
        refs,
        date,
        cut,
        closedBlock,
        count: expected,
        bySource,
        excludesDust: true,
        coverage: 'OFFICIAL_ONLY',
        completeInventory: false,
      }
    cursor = next
  }
  throw Error('PAGE_TRUNCATED')
}
