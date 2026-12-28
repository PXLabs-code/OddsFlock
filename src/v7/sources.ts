import { check, addressOf, label, history, publicList } from '../v4/polymarket/fields'
import { createPolymarket } from '../v4/polymarket'
import { PublicReads, json } from '../v4/polymarket/source'
import { walkClosed } from '../v4/polymarket/closed'
import { tradePage } from '../v5/paper/trades'
import { mulFloor, safe } from '../v5/paper/accounting'
import type { Period } from '../v4/types'
import { type Board, type Fill, type Page, type Row, unit } from './model'

// Older Worker runtimes reject redirect: 'error'. Manual never follows
// redirects, and the shared JSON validator rejects every non-2xx response.
const fetcher: typeof fetch = async (url, init) => {
  const options = { ...init, redirect: 'manual' as const }
  // Keep the byte limit on the original JSON across different edge runtimes.
  const headers = new Headers(options.headers)
  headers.set('Accept-Encoding', 'identity')
  const response = await fetch(url, { ...options, headers })
  if (!response.ok) console.warn('Discovery upstream HTTP', response.status)
  return response
}
const poly = new PublicReads({ fetcher })
export const { getDetail } = createPolymarket({ fetcher })
const boardSize = 21
const pageSize = 100
const indexed = 'https://subgraph.autonolas.tech/squid/predict-polymarket/graphql'
const ranking = 'https://predict.olas.network/api/leaderboard?'
const gamma = 'https://gamma-api.polymarket.com/markets?'
const spans = {
  day: { days: 1, interval: '1d', fidelity: '1h' },
  week: { days: 7, interval: '1w', fidelity: '1h' },
  month: { days: 30, interval: '1m', fidelity: '1h' },
  all: { days: Infinity, interval: 'all', fidelity: '1d' },
} as const

// Only server-owned, fixed URLs and read-only GraphQL documents. No client headers forwarded.
const cache = new Map<string, { until: number; pending: Promise<unknown> }>()
let active = 0
async function request(url: string, body?: string): Promise<unknown> {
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
    .then((r) => r.payload)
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
      cost: null,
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
  return agentBoard(raw, window)
}
export async function wallets(period: Period): Promise<Board> {
  const list = await poly.read(
    'leaderboard',
    { time_period: period, limit: String(boardSize) },
    poly.deadline(),
    (v) => publicList(v, 500),
  )
  check(list.value.length <= boardSize)
  return {
    at: list.at,
    total: list.value.length,
    rows: list.value.map((r) => ({
      source: 'wallet',
      address: r.address,
      name: r.name,
      rank: r.platformRank!,
      pnl: r.pnlMicro === null ? null : r.pnlMicro / unit,
      roi: null,
      accuracy: null,
      count: null,
      cost: null,
      trend: [],
    })),
  }
}
export async function stats(period: Period, address: string) {
  const { at, rows } = await wallets(period)
  check(rows.some((r) => r.address === address))
  const span = spans[period]
  const [result, chart] = await Promise.all([
    walkClosed(poly, address, period, at, poly.deadline(), 'board').catch((error: unknown) => {
      // Never include the URL, address, cursor or upstream body in logs.
      const message = error instanceof Error ? error.message : ''
      const category =
        /^(BAD_POLYMARKET_RESPONSE|POLYMARKET_(UNAVAILABLE|TOO_LARGE)|READ_TIMEOUT|UPSTREAM_COOLDOWN|LOCAL_RATE_LIMIT)$/.test(
          message,
        )
          ? message
          : error instanceof SyntaxError
            ? 'PARSE'
            : error instanceof TypeError
              ? 'TYPE'
              : 'TRANSPORT'
      console.warn('Discovery closed positions', category)
      return null
    }),
    poly
      .read(
        'user-pnl',
        { user: address, interval: span.interval, fidelity: span.fidelity },
        poly.deadline(),
        (v) => history(v, address, span, Math.floor(Date.now() / 1000)),
      )
      .catch(() => null),
  ])
  const { roiBps, costMicro, events, reason } = result?.closed ?? {}
  const wins = result?.coverage?.summary?.winRateBps
  const points = chart?.value ?? []
  return {
    address,
    roi: roiBps == null ? null : roiBps / 10000,
    cost: costMicro == null ? null : costMicro / unit,
    count: events ?? null,
    accuracy: wins == null ? null : wins / 10000,
    trend: points
      .filter((_, i) => i % Math.ceil(points.length / 64) === 0 || i === points.length - 1)
      .map((x) => x.pnlMicro / unit),
    reason: !result
      ? '读取失败'
      : reason === 'empty'
        ? '暂无平仓'
        : reason === 'unknown_cost' || result.coverage?.missingCost
          ? '成本缺失'
          : reason
            ? '数据不完整'
            : undefined,
  }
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
      id = String(b.id),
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
      token: condition + ':' + outcome,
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
export async function agentPage(address: string, cursor: string) {
  const [end, skip] = cursor ? cursor.split(':').map(Number) : [Math.floor(Date.now() / 1000), 0]
  check(end > 0 && end <= Date.now() / 1000 && skip >= 0 && skip <= 1_000_000)
  return agentTrades(
    await request(
      indexed,
      JSON.stringify({ query: betsQuery, variables: { a: address, end: String(end), skip } }),
    ),
    address,
    end,
    skip,
  )
}

export function marks(raw: unknown, tokens: string[]) {
  check(Array.isArray(raw) && raw.length <= 100)
  const map = new Map<string, { mark: number; payout: number | null }>()
  for (const entry of raw) {
    const m = obj(entry)
    if (typeof m.clobTokenIds !== 'string' || typeof m.outcomePrices !== 'string') continue
    const ids = JSON.parse(m.clobTokenIds),
      prices = JSON.parse(m.outcomePrices)
    if (!Array.isArray(ids) || !Array.isArray(prices) || ids.length !== prices.length) continue
    ids.forEach((id, i) => {
      if (!tokens.includes(id) || !/^\d+(\.\d+)?$/.test(String(prices[i]))) return
      const value = Number(prices[i])
      if (value < 0 || value > 1) return
      const mark = Math.round(value * unit)
      map.set(id, {
        mark,
        payout: m.closed === true && m.umaResolutionStatus === 'resolved' ? mark : null,
      })
    })
  }
  return map
}
// Stick to the same wallet activity feed across all pages. Deposits, redemptions
// and other non-trade activity must never enter a paper account.
export function activityPage(raw: unknown) {
  const { data } = obj(raw)
  check(Array.isArray(data) && data.length <= pageSize && data.every((row) => obj(row).type === 'TRADE'))
  return tradePage(raw)
}
export async function walletPage(user: string, cursor: string): Promise<Page> {
  const page = await poly.read(
    'activity',
    {
      user,
      full_history: 'true',
      type: 'TRADE',
      limit: String(pageSize),
      ...(cursor ? { cursor } : {}),
    },
    poly.deadline(),
    activityPage,
  )
  const { rows, next } = page.value
  check(rows.length <= pageSize)
  const tokens = [...new Set(rows.map((t) => t.token))]
  const prices = new Map<string, { mark: number; payout: number | null }>()
  for (let i = 0; i < tokens.length; i += 25) {
    const group = tokens.slice(i, i + 25)
    const query = new URLSearchParams({ limit: '50' })
    for (const token of group) query.append('clob_token_ids', token)
    const data = await request(gamma + query)
      .then((v) => marks(v, group))
      .catch(() => null)
    if (data) for (const [id, v] of data) prices.set(id, v)
  }
  let before = page.at + 60
  const fills = rows.map((r): Fill => {
    check(r.owner === user && r.at <= before)
    before = r.at
    const { token, side, at, sizeMicro: size, priceMicro: price, transaction: hash } = r
    return {
      id: [hash, token, side, at, size, price].join('/'),
      hash,
      token,
      side,
      at,
      size,
      price,
      amount: mulFloor(price, size, unit),
      outcome: r.outcome || '—',
      title: r.title || '未命名预测',
      payout: null,
      mark: null,
      ...prices.get(token),
    }
  })
  return {
    rows: [...new Map(fills.map((f) => [f.id, f])).values()],
    next,
    at: page.at,
    missing: prices.size < tokens.length,
  }
}
