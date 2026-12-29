import { check, addressOf, label, publicList, openPositions } from '@/services/polymarket/fields'
import { PublicReads, json } from '@/services/polymarket/source'
import { periodStats } from '@/features/leaderboard/period'
import { closingTime, walletCandidates as boardSize } from '@/features/leaderboard/integrity'
import { tradePage } from '@/services/polymarket/trades'
import { observations } from '@/features/trading/observations'
import { mulFloor, safe } from '@/lib/accounting'
import type { Period } from '@/types/markets'
import { type Board, type Fill, type Page, type Row, type WalletPosition, unit } from '@/types/model'

// Older Worker runtimes reject redirect: 'error'. Manual never follows
// redirects, and the shared JSON validator rejects every non-2xx response.
const limited = new Map<string, number>()
const walletOrigin = 'https://data-api.polymarket.com'
const fetcher: typeof fetch = async (url, init) => {
  const origin = new URL(url instanceof Request ? url.url : url).origin
  if ((limited.get(origin) ?? 0) > Date.now()) throw Error('UPSTREAM_COOLDOWN')
  const options = { ...init, redirect: 'manual' as const }
  // Keep the byte limit on the original JSON across different edge runtimes.
  const headers = new Headers(options.headers)
  headers.set('Accept-Encoding', 'identity')
  const response = await fetch(url, { ...options, headers })
  if (!response.ok) console.warn('Discovery upstream HTTP', response.status)
  if (response.status === 429) {
    const now = Date.now()
    const delay = response.headers.get('retry-after')?.trim() || '15'
    const until = /^\d+$/.test(delay) ? now + Number(delay) * 1000 : Date.parse(delay)
    limited.set(
      origin,
      Math.max(
        limited.get(origin) ?? 0,
        Number.isSafeInteger(until) && until > now ? until : now + 15000,
      ),
    )
    // Notify the batch as soon as headers arrive. The common JSON reader
    // otherwise turns both 429 and 5xx into the same error.
    void response.body?.cancel().catch(() => {})
    throw Object.assign(Error('UPSTREAM_COOLDOWN'), { upstreamHttp: 429 })
  }
  return response
}
const poly = new PublicReads({ fetcher, budgetMs: 16000, requestMs: 12000 })
export const retryAfter = (source: 'wallet' | 'agent' | 'bets' = 'wallet') => {
  const host =
    source === 'wallet'
      ? walletOrigin
      : source === 'agent'
        ? 'https://predict.olas.network'
        : 'https://subgraph.autonolas.tech'
  const now = Date.now()
  const until = limited.get(host) ?? 0
  // D1 stores whole seconds. Never round a shared deadline down.
  return until > now ? Math.ceil(until / 1000) - Math.floor(now / 1000) : 0
}
// Standalone pages must come from the same, fresh cursor chain. Reuse the
// public data host's 429 fence, never a cached snapshot or any credentials.
export function readActivityInventory(params: URLSearchParams) {
  return readEvidence('positions', params)
}
export function readWalletEvents(params: URLSearchParams) {
  return readEvidence('activity', params)
}
async function readEvidence(endpoint: 'positions' | 'activity', params: URLSearchParams) {
  const response = await fetcher(walletOrigin + '/v2/' + endpoint + '?' + params, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'omit',
    headers: { Accept: 'application/json' },
    signal: AbortSignal.timeout(8000),
  })
  return (await json(response)).payload
}

// Public POST query only. A CLOB Retry-After fences this host separately
// from activity and positions on the data API.
export async function readBookDepth(ids: string[]) {
  const response = await fetcher('https://clob.polymarket.com/books', {
    method: 'POST',
    cache: 'no-store',
    credentials: 'omit',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(ids.map((token_id) => ({ token_id }))),
    signal: AbortSignal.timeout(8000),
  })
  return (await json(response)).payload
}

export async function positions(user: string) {
  const limit = 250
  const result = await poly.read(
    'positions',
    { user, status: 'OPEN', limit: String(limit) },
    poly.deadline(),
    (body) => {
      const rows = openPositions(body, user, limit)
      const data = obj(body).data as unknown[]
      return rows.map((p, i): WalletPosition => {
        const { token_id, condition_id, current_price, slug: market } = obj(data[i])
        return {
          ...p,
          token: typeof token_id === 'string' && /^[1-9]\d{0,89}$/.test(token_id) ? token_id : undefined,
          condition:
            typeof condition_id === 'string' && /^0x[a-fA-F0-9]{64}$/.test(condition_id)
              ? condition_id.toLowerCase()
              : undefined,
          mark:
            typeof current_price === 'number' && current_price >= 0 && current_price <= 1
              ? Math.round(current_price * unit)
              : undefined,
          marketSlug: slug(market),
        }
      })
    },
  )
  return result.value
}
const pageSize = 100
const indexed = 'https://subgraph.autonolas.tech/squid/predict-polymarket/graphql'
const ranking = 'https://predict.olas.network/api/leaderboard?'
const gamma = 'https://gamma-api.polymarket.com/markets?'

// Only server-owned, fixed URLs and read-only GraphQL documents. No client headers forwarded.
type Receipt = { payload: unknown; at: number }
const cache = new Map<string, { until: number; pending: Promise<Receipt> }>()
let active = 0
async function request(url: string, body?: string): Promise<unknown> {
  return (await requestReceipt(url, body)).payload
}
async function requestReceipt(url: string, body?: string): Promise<Receipt> {
  const key = url + (body ?? '')
  const hit = cache.get(key)
  if (hit && hit.until > Date.now()) return hit.pending
  if (active >= 12) throw Error('BUSY')
  active++
  const pending = fetcher(url, {
    method: body ? 'POST' : 'GET',
    body,
    headers: body ? { 'Content-Type': 'application/json' } : { Accept: 'application/json' },
    cache: 'no-store',
    credentials: 'omit',
    signal: AbortSignal.timeout(9000),
  })
    .then(json)
    .then(({ payload }) => ({ payload, at: Math.floor(Date.now() / 1000) }))
    .catch((e) => {
      cache.delete(key)
      throw e
    })
    .finally(() => {
      active--
    })
  if (cache.size >= 96) cache.delete(cache.keys().next().value!)
  cache.set(key, { until: Date.now() + 30000, pending })
  return pending
}
function obj(o: unknown) {
  check(o && typeof o === 'object' && !Array.isArray(o))
  return o as Record<string, unknown>
}
function num(n: unknown) {
  check(typeof n === 'number' && Number.isFinite(n))
  return n
}
function int(n: unknown) {
  const value = typeof n === 'string' && /^-?\d{1,16}$/.test(n) ? Number(n) : num(n)
  return safe(value)
}
export function agentBoard(raw: unknown, window: string): Board {
  const body = obj(raw)
  check(
    body.agentType === 'polystrat' &&
      body.window === window &&
      body.rankBy === 'pnl' &&
      Array.isArray(body.agents) &&
      body.agents.length <= 100,
  )
  const at = Date.parse(String(body.updatedAt)) / 1000
  check(at > 0 && at < Date.now() / 1000 + 60)
  const rows = body.agents.map((item): Row => {
    const r = obj(item),
      name = label(r.name),
      accuracy = r.accuracy === null ? null : num(r.accuracy)
    check(
      name &&
        int(r.rank) > 0 &&
        int(r.trades) >= 0 &&
        (accuracy === null || (accuracy >= 0 && accuracy <= 1)),
    )
    return {
      source: 'agent',
      address: addressOf(r.address),
      name,
      rank: int(r.rank),
      pnl: num(r.pnl),
      roi: num(r.roi),
      accuracy,
      count: int(r.trades),
      trend: [],
      cost: r.volume == null ? null : num(r.volume),
    }
  })
  check(new Set(rows.map((r) => r.address)).size === rows.length && int(body.totalRanked) >= rows.length)
  return { at, rows, total: int(body.totalRanked) }
}
export async function agents(window: string) {
  const raw = await request(
    ranking +
      new URLSearchParams({ agentType: 'polystrat', rankBy: 'pnl', window, offset: '0', limit: '100' }),
  )
  const board = agentBoard(raw, window)
  check(board.at > Date.now() / 1000 - 21600)
  return { ...board, formula: 'olas-v1' as const, cutoff: board.at }
}
export async function wallets(period: Period): Promise<Board> {
  const list = await poly.read(
    'leaderboard',
    { time_period: period, limit: String(boardSize) },
    poly.deadline(),
    (v) => publicList(v, 1000),
    false,
    'candidates/' + Math.floor(Date.now() / 3600000),
  )
  check(list.value.length <= boardSize)
  const profits = list.value.filter((r) => r.pnlMicro !== null).sort((a, b) => b.pnlMicro! - a.pnlMicro!)
  return {
    profitRows: profits.slice(0, 100).map((r) => ({
      source: 'wallet',
      address: r.address,
      name: r.name,
      rank: profits.findIndex((x) => x.pnlMicro === r.pnlMicro) + 1,
      pnl: r.pnlMicro! / 1_000_000,
      roi: null,
      accuracy: null,
      count: null,
      cost: null,
      trend: [],
    })),
    at: list.at,
    formula: 'buys-v1',
    cutoff: closingTime(period, list.at),
    total: list.value.length,
    rows: list.value.map((r) => ({
      source: 'wallet',
      address: r.address,
      name: r.name,
      rank: r.platformRank!,
      pnl: null,
      roi: null,
      accuracy: null,
      count: null,
      cost: null,
      trend: [],
    })),
  }
}
// Called only for a row from the server's candidate list, with a shared cutoff.
export function candidateStats(period: Period, address: string, at: number) {
  return periodStats(poly, address, period, at)
}

const betsQuery =
  'query Recent($a:String!,$end:BigInt!,$skip:Int!){bets(limit:101,offset:$skip,orderBy:[blockTimestamp_DESC,id_DESC],where:{bettorId_eq:$a,blockTimestamp_lte:$end}){id bettorId questionId blockTimestamp amount shares isBuy outcomeIndex transactionHash question{metadata{title} resolution{winningIndex}}}}'
export function agentTrades(raw: unknown, address: string, end: number, skip: number): Page {
  const body = obj(raw)
  check(!body.errors)
  const bets = obj(body.data).bets
  check(Array.isArray(bets) && bets.length <= pageSize + 1)
  let before = end
  const rows = bets.slice(0, pageSize).map((entry): Fill => {
    const b = obj(entry),
      q = obj(b.question)
    const outcome = int(b.outcomeIndex),
      at = int(b.blockTimestamp),
      size = Math.abs(int(b.shares)),
      amount = Math.abs(int(b.amount))
    const hash = String(b.transactionHash).toLowerCase(),
      id = String(b.id).toLowerCase(),
      condition = String(b.questionId)
    check(
      addressOf(b.bettorId) === address &&
        at > 0 &&
        at <= before &&
        size > 0 &&
        typeof b.isBuy === 'boolean',
    )
    check(
      /^0x[0-9a-f]{64}$/.test(hash) &&
        id.toLowerCase().startsWith(hash + '_') &&
        /^0x[0-9a-f]{64}_\d+$/i.test(id) &&
        /^0x[0-9a-f]{64}$/i.test(condition),
    )
    check(outcome === 0 || outcome === 1)
    before = at
    const winner = q.resolution ? obj(q.resolution).winningIndex : null
    const payout = winner === '0' || winner === '1' ? (Number(winner) === outcome ? unit : 0) : null
    return {
      id,
      hash,
      at,
      side: b.isBuy ? 'BUY' : 'SELL',
      title: label(q.metadata && obj(q.metadata).title) || condition.slice(0, 12) + '…',
      condition: condition.toLowerCase(),
      token: condition.toLowerCase() + ':' + outcome,
      outcome: outcome ? 'NO' : 'YES',
      size,
      amount,
      price: mulFloor(amount, unit, size),
      payout,
      mark: null,
    }
  })
  check(new Set(rows.map((x) => x.id)).size === rows.length)
  return { rows, next: bets.length > pageSize ? end + ':' + (skip + pageSize) : null, at: end }
}
export async function agentPage(address: string, cursor: string, checkpoint?: () => Promise<void>) {
  const [end, skip] = cursor ? cursor.split(':').map(Number) : [Math.floor(Date.now() / 1000), 0]
  check(end > 0 && end <= Date.now() / 1000 && skip >= 0 && skip <= 1_000_000)
  const page = agentTrades(
    await request(
      indexed,
      JSON.stringify({ query: betsQuery, variables: { a: address, end: String(end), skip } }),
    ),
    address,
    end,
    skip,
  )
  const prices = await quotes(
    page.rows.map((f) => f.token.split(':')[0]),
    true,
    checkpoint,
  )
  for (const f of page.rows) {
    const quote = prices.get(f.token)
    if (!quote) continue
    if (f.payout !== null && quote.payout !== null) check(f.payout === quote.payout)
    f.payout ??= quote.payout
    f.asset = quote.asset
    f.eventSlug = quote.eventSlug
    f.marketSlug = quote.marketSlug
    f.mark = quote.mark
    if (quote.outcome) f.outcome = quote.outcome
    if (quote.title) f.title = quote.title
  }
  return { ...page, missing: page.rows.some((f) => f.mark === null && f.payout === null) }
}

function slug(raw: unknown) {
  return typeof raw === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,240}$/.test(raw) ? raw : undefined
}
type Quote = Pick<Fill, 'asset' | 'mark' | 'payout' | 'eventSlug' | 'marketSlug'> &
  Partial<Pick<Fill, 'outcome' | 'title' | 'condition'>> & { observedAt?: number }

export function marks(raw: unknown, tokens: string[], agent = false, settledCondition = false) {
  check(Array.isArray(raw) && raw.length <= 100)
  const map = new Map<string, Quote>()
  const ambiguous = new Set<string>()
  for (const entry of raw) {
    const m = obj(entry)
    if (typeof m.clobTokenIds !== 'string' || typeof m.outcomePrices !== 'string') continue
    const ids = JSON.parse(m.clobTokenIds),
      prices = JSON.parse(m.outcomePrices)
    if (
      !Array.isArray(ids) ||
      !Array.isArray(prices) ||
      ids.length !== prices.length ||
      !ids.every((id) => typeof id === 'string' && /^[1-9]\d{0,89}$/.test(id)) ||
      new Set(ids).size !== ids.length
    )
      continue
    const condition = String(m.conditionId).toLowerCase()
    const event = Array.isArray(m.events) && m.events[0] ? obj(m.events[0]) : null
    const eventSlug = slug(event?.slug)
    const marketSlug = slug(m.slug)
    const outcomes = typeof m.outcomes === 'string' ? JSON.parse(m.outcomes) : []
    const payouts = prices.map((p) =>
      (typeof p === 'string' || typeof p === 'number') &&
      /^(?:0(?:\.\d{1,6})?|1(?:\.0{1,6})?)$/.test(String(p))
        ? Math.round(Number(p) * unit)
        : null,
    )
    const complete =
      payouts.length >= 2 &&
      payouts.every((x) => x !== null) &&
      payouts.reduce((sum, x) => sum + x, 0) === unit
    const resolved =
      m.closed === true &&
      complete &&
      (m.umaResolutionStatus === 'resolved' ||
        (m.automaticallyResolved === true && payouts.filter((p) => p === unit).length === 1))
    ids.forEach((id, i) => {
      if (
        !tokens.includes(agent ? condition : id) ||
        !['number', 'string'].includes(typeof prices[i]) ||
        !/^\d+(\.\d+)?$/.test(String(prices[i]))
      )
        return
      const value = Number(prices[i])
      if (value < 0 || value > 1) return
      const mark = Math.round(value * unit)
      const key = agent ? condition + ':' + i : id
      if (map.has(key) || ambiguous.has(key)) {
        map.delete(key)
        ambiguous.add(key)
        return
      }
      map.set(key, {
        ...(agent ? { asset: String(id) } : {}),
        mark,
        payout: resolved ? mark : null,
        ...(settledCondition &&
          resolved &&
          typeof m.conditionId === 'string' &&
          /^0x[0-9a-f]{64}$/.test(condition) && { condition }),
        ...(eventSlug && { eventSlug }),
        ...(marketSlug && { marketSlug }),
        ...(agent && { title: label(m.question), outcome: label(outcomes?.[i]) }),
      })
    })
  }
  return map
}

export type SettlementRead = {
  status:
    | 'SETTLED'
    | 'UNRESOLVED'
    | 'NOT_RETURNED'
    | 'UNAVAILABLE'
    | 'INVALID'
    | 'TIMEOUT'
    | 'COOLDOWN'
    | 'BUSY'
  http: number | null
  attempts: number
}

function settlementFailure(error: unknown): Omit<SettlementRead, 'attempts'> {
  if (!(error instanceof Error)) return { status: 'UNAVAILABLE', http: null }
  const code = 'upstreamHttp' in error ? error.upstreamHttp : null
  const http =
    typeof code === 'number' && Number.isInteger(code) && code >= 300 && code <= 599 ? code : null
  if (error.message === 'UPSTREAM_COOLDOWN' || http === 429) return { status: 'COOLDOWN', http }
  if (error.message === 'BUSY') return { status: 'BUSY', http }
  if (error.name === 'TimeoutError' || error.name === 'AbortError') return { status: 'TIMEOUT', http }
  if (
    error instanceof SyntaxError ||
    error.message === 'BAD_POLYMARKET_RESPONSE' ||
    error.message === 'POLYMARKET_TOO_LARGE' ||
    (error.message === 'POLYMARKET_UNAVAILABLE' && code !== null && http === null)
  )
    return { status: 'INVALID', http }
  return { status: 'UNAVAILABLE', http }
}

// Gamma excludes closed markets by default. Query only the outstanding IDs again.
export async function quotes(
  ids: string[],
  agent = false,
  checkpoint?: () => Promise<void>,
  settledCondition = false,
  observe?: (id: string, read: SettlementRead) => void,
) {
  const prices = new Map<string, Quote>()
  const keys = [...new Set(ids)]
  const settlement = settledCondition && !agent
  for (let i = 0; i < keys.length; i += 25) {
    const group = keys.slice(i, i + 25)
    let retried: string[] = []
    let failure: Omit<SettlementRead, 'attempts'> | undefined
    for (const closed of [false, true]) {
      const missing = group.filter((id) => !prices.has(agent ? id + ':0' : id))
      if (!missing.length) break
      await checkpoint?.()
      const query = new URLSearchParams({ limit: '50' })
      if (closed) {
        query.set('closed', 'true')
        retried = missing
      }
      // Canonicalize only the wire query within an existing settlement batch.
      // Keep caller order and never sort the outcome/price pairs in a market.
      const params =
        settlement && missing.every((id) => /^[1-9]\d{0,89}$/.test(id)) ? [...missing].sort() : missing
      for (const id of params) query.append(agent ? 'condition_ids' : 'clob_token_ids', id)
      const data = await requestReceipt(gamma + query)
        .then(({ payload, at }) => {
          const prices = marks(payload, missing, agent, settledCondition)
          // A cache hit cannot turn an older settlement into new evidence.
          if (settledCondition) for (const q of prices.values()) q.observedAt = at
          return prices
        })
        .catch((error: unknown) => {
          if (settlement && observe) failure = settlementFailure(error)
          return null
        })
      if (!data) break
      for (const [id, v] of data) prices.set(id, v)
    }
    // Count the query rounds that included this token, even on a cache hit.
    // A failed closed-market lookup must not taint the first round's quotes.
    if (settlement && observe)
      for (const id of group) {
        const q = prices.get(id)
        observe(id, {
          status: q
            ? q.payout === null
              ? 'UNRESOLVED'
              : 'SETTLED'
            : (failure?.status ?? 'NOT_RETURNED'),
          http: q ? null : (failure?.http ?? null),
          attempts: retried.includes(id) ? 2 : 1,
        })
      }
  }
  return prices
}

// Stick to the same wallet activity feed across all pages. Deposits, redemptions
// and other non-trade activity must never enter a paper account.
export function activityPage(raw: unknown, limit = pageSize) {
  const { data } = obj(raw)
  check(Array.isArray(data) && data.length <= limit && data.every((row) => obj(row).type === 'TRADE'))
  const page = tradePage(raw)
  return {
    ...page,
    rows: page.rows.map((row, i) => ({
      ...row,
      eventSlug: slug(data[i].event_slug),
      marketSlug: slug(data[i].slug),
    })),
  }
}
export async function walletPage(
  user: string,
  cursor: string,
  includeQuotes = true,
  conditions?: string[],
  range?: { start: number; end: number },
  periodScan = false,
  preview = false,
): Promise<Page> {
  const limit = periodScan ? 500 : pageSize
  const page = await poly.read(
    'activity',
    {
      user,
      ...(range ? { start: String(Math.max(1, range.start)), end: String(range.end) } : { start: '1' }),
      ...(conditions && { condition: conditions.join(',') }),
      type: 'TRADE',
      limit: String(limit),
      ...(periodScan ? { sort_by: 'TIMESTAMP', sort_direction: 'DESC' } : {}),
      ...(cursor ? { cursor } : {}),
    },
    poly.deadline(),
    (v) => {
      if (periodScan) check(typeof obj(obj(v).pagination).has_more === 'boolean')
      return activityPage(v, limit)
    },
    false,
    periodScan ? 'period-v1' : '',
  )
  const { rows, next } = page.value
  check(rows.length <= limit)
  const tokens = [...new Set(rows.map((t) => t.token))]
  const prices = new Map<string, Quote>()
  if (includeQuotes && !(preview && next)) {
    const width = periodScan ? 100 : tokens.length
    for (let i = 0; i < tokens.length; i += width) {
      const batch = tokens.slice(i, i + width)
      const maps = await Promise.all(
        Array.from({ length: periodScan ? Math.ceil(batch.length / 25) : 1 }, (_, j) =>
          quotes(periodScan ? batch.slice(j * 25, j * 25 + 25) : batch),
        ),
      )
      for (const map of maps) for (const [id, q] of map) prices.set(id, q)
    }
  }
  let before = range?.end ?? page.at + 60
  const fills = rows.map((r): Fill => {
    check(
      r.owner === user &&
        r.at >= Math.max(1, range?.start ?? 1) &&
        r.at <= before &&
        (!conditions || conditions.includes(r.condition)),
    )
    before = r.at
    const { token, side, at, sizeMicro: size, priceMicro: price, transaction: hash } = r
    return {
      condition: r.condition,
      id: [hash, token, side, at, size, price].join('/'),
      hash,
      token,
      side,
      at,
      size,
      price,
      amount: mulFloor(price, size, unit),
      ...(r.reportedAmount !== undefined
        ? { reportedAmount: r.reportedAmount }
        : { estimatedAmount: true }),
      outcome: r.outcome || '—',
      title: r.title || '未命名预测',
      payout: null,
      mark: null,
      eventSlug: r.eventSlug,
      marketSlug: r.marketSlug,
      ...prices.get(token),
    }
  })
  return {
    rows: observations(fills),
    next,
    at: page.at,
    missing: !(preview && next) && prices.size < tokens.length,
  }
}
