// Independent replay of the new wallet calculation. Only public GETs to one upstream.
// No credentials or raw wallet, fill, cursor or order identifiers are written to disk.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'

if (process.argv[2] !== '--live') throw Error('Use --live to read public Polymarket data')
registerHooks({
  resolve(id, context, next) {
    if (!id.startsWith('@/')) return next(id, context)
    return { shortCircuit: true, url: new URL('../../src/' + id.slice(2) + '.ts', import.meta.url).href }
  },
})
const { PublicReads } = await import('@/services/polymarket/source')
const { periodStats } = await import('@/features/leaderboard/period')
const { ranked } = await import('@/features/leaderboard/snapshots')
const { publicList } = await import('@/services/polymarket/fields')
const base = 'https://data-api.polymarket.com/v2/'
const started = Date.now()
const complete = process.argv[3] === '--complete'
const max = complete ? 900 : 360
const selection = process.argv.slice(complete ? 4 : 3)
assert.ok(selection.every((x) => ['day', 'week', 'month', 'all'].includes(x)))
let requests = 0
let stopped = false
const output = (x) => console.log(JSON.stringify(x))
async function get(input, init = {}) {
  const url = new URL(input)
  assert.ok(url.href.startsWith(base))
  assert.ok(['/v2/leaderboard', '/v2/user-pnl', '/v2/positions', '/v2/activity'].includes(url.pathname))
  assert.ok(!init.method || init.method === 'GET')
  if (stopped || requests >= max) throw Error('LIMIT')
  requests++
  await wait(complete ? 2500 : 1200)
  const response = await fetch(url, {
    signal: init.signal ?? AbortSignal.timeout(12000),
    credentials: 'omit',
    redirect: 'error',
    cache: 'no-store',
    headers: { Accept: 'application/json' },
  })
  if (response.status === 429 || requests >= max) stopped = true
  if (response.status === 429) {
    const retry = response.headers.get('retry-after')
    output({
      limited: url.pathname,
      retrySeconds: /^\d+$/.test(retry || '') ? Number(retry) : null,
      requests,
    })
  }
  if (!response.ok) throw Error('HTTP_' + response.status)
  return response
}
async function read(route, params) {
  return (await get(base + route + '?' + new URLSearchParams(params))).json()
}
// Convert the input decimal by independent string rounding. Do not call the production helpers.
function micros(n) {
  assert.ok(Number.isFinite(n))
  const [value, e = '0'] = String(Math.abs(n)).split('e')
  const [left, right = ''] = value.split('.')
  const whole = BigInt(left + right)
  const scale = right.length - Number(e) - 6
  const result =
    scale <= 0
      ? whole * 10n ** BigInt(-scale)
      : (whole + 5n * 10n ** BigInt(scale - 1)) / 10n ** BigInt(scale)
  return n < 0 ? -result : result
}
function id(row) {
  return [
    row.transaction_hash.toLowerCase(),
    row.token_id,
    row.timestamp,
    row.size,
    row.price,
    row.usdc_size,
  ].join('/')
}
async function reverse(user, start, end) {
  let cursor = ''
  const tape = []
  const seen = new Set()
  do {
    const r = await read('activity', {
      user,
      start: start + 1,
      end,
      type: 'TRADE',
      side: 'BUY',
      sort_by: 'TIMESTAMP',
      sort_direction: 'ASC',
      limit: 397,
      ...(cursor && { cursor }),
    })
    assert.ok(Array.isArray(r.data) && r.data.length <= 397)
    assert.ok(r.pagination.next_cursor === null || r.pagination.next_cursor)
    assert.equal(!!r.pagination.next_cursor, r.pagination.has_more)
    for (const t of r.data) {
      assert.ok(t.proxy_wallet.toLowerCase() === user)
      assert.equal(t.type, 'TRADE')
      assert.equal(t.side, 'BUY')
      assert.ok(t.timestamp > start && t.timestamp <= end && t.timestamp >= (tape.at(-1)?.timestamp ?? 1))
      assert.ok(t.usdc_size > 0 && t.size > 0 && t.price > 0 && t.price <= 1)
      tape.push(t)
    }
    cursor = r.pagination.next_cursor
    assert.ok(!seen.has(cursor) && seen.size < 14)
    seen.add(cursor)
  } while (cursor)
  return tape
}
output({ started: new Date(started).toISOString(), complete })
const samples = new Map()
for (const [period, days] of Object.entries({ day: 1, week: 7, month: 30, all: null })) {
  if (stopped) break
  if (selection.length && !selection.includes(period)) continue
  const sample = publicList(await read('leaderboard', { time_period: period, limit: 21 }), 500)
  assert.ok(sample.length && sample.length <= 21)
  samples.set(period, { days, sample })
}
for (const [period, { days, sample }] of samples) {
  if (stopped) break
  const step = days === null ? 86400 : 3600
  const cutoff = Math.floor(started / 1000 / step) * step
  const start = days === null ? 0 : cutoff - days * 86400
  const rows = [],
    independent = new Map()
  const tally = {
    period,
    start,
    cutoff,
    tested: 0,
    excluded: {},
    replayed: 0,
    matched: 0,
    fills: 0,
    pages: 0,
    reversePages: 0,
    differences: 0,
    extraDecimals: 0,
    overOneCent: 0,
    maxRelativeError: 0,
  }
  for (const { address: user } of sample) {
    if (stopped || (!complete && tally.replayed >= 4)) break
    const all = []
    const positions = []
    let points = []
    const reads = new PublicReads({
      budgetMs: complete ? 135000 : 65000,
      requestMs: 12000,
      fetcher: async (input, init) => {
        const res = await get(input, init)
        const url = new URL(input)
        if (url.pathname === '/v2/activity' && url.searchParams.get('sort_direction') !== 'ASC')
          all.push(...(await res.clone().json()).data)
        if (url.pathname === '/v2/user-pnl') points = (await res.clone().json()).data.points
        if (url.pathname === '/v2/positions') positions.push(...(await res.clone().json()).data)
        return res
      },
    })
    tally.tested++
    let value
    try {
      value = await periodStats(reads, user, period, started / 1000)
    } catch (e) {
      if (!/^(?:HTTP_\d+|MISSING_CLOSE|READ_TIMEOUT|LIMIT|POLYMARKET_TOO_LARGE)$/.test(e.message)) throw e
      value = { reason: e.message }
    }
    rows.push({ address: user, source: 'wallet', ...value })
    if (value.reason) {
      tally.excluded[value.reason] = (tally.excluded[value.reason] || 0) + 1
      continue
    }
    const tape = await reverse(user, start, cutoff)
    tally.replayed++
    tally.reversePages += Math.ceil(tape.length / 397)
    tally.fills += tape.length
    tally.pages += value.proof.pages.length
    const point = (at) => {
      const x = points.find((r) => r.timestamp === at)
      assert.ok(x)
      return micros(x.realized_pnl) + micros(x.unrealized_pnl)
    }
    const opening = days === null ? 0n : point(start)
    const closing = point(cutoff)
    const cost = tape.reduce((s, t) => s + micros(t.usdc_size), 0n)
    assert.equal(value.proof.start, start)
    assert.equal(value.proof.cutoff, cutoff)
    assert.equal(value.proof.openingMicro, Number(opening))
    assert.equal(value.proof.closingMicro, Number(closing))
    assert.equal(value.proof.buyCount, tape.length)
    assert.equal(value.proof.buyMicro, Number(cost))
    assert.equal(
      value.proof.pages.reduce((n, p) => n + p.count, 0),
      tape.length,
    )
    assert.equal(
      value.proof.pages.reduce((n, p) => n + p.amount, 0),
      Number(cost),
    )
    assert.equal(value.cost, Number(cost) / 1e6)
    assert.equal(value.pnl, Number(closing - opening) / 1e6)
    assert.equal(value.roi, Number(closing - opening) / Number(cost))
    assert.equal(new Set(tape.map(id)).size, tape.length)
    const ids = all.map(id).sort()
    assert.ok(
      ids.length === tape.length &&
        tape
          .map(id)
          .sort()
          .every((x, i) => x === ids[i]),
    )
    const ended = positions.filter((p) => ['CLOSED', 'REDEEMABLE', 'REDEEMABLE_LOST'].includes(p.status))
    assert.ok(
      ended.every(
        (p) =>
          p.proxy_wallet.toLowerCase() === user && p.last_event_at > start && p.last_event_at <= cutoff,
      ),
    )
    const wins = ended.filter(
      (p) => micros(p.realized_pnl) + (p.status === 'CLOSED' ? 0n : micros(p.unrealized_pnl)) > 0n,
    ).length
    assert.equal(value.count, ended.length)
    assert.equal(value.wins, wins)
    assert.equal(value.accuracy, ended.length ? wins / ended.length : null)
    independent.set(user, { net: closing - opening, cost })
    for (const t of tape) {
      const delta = Math.abs(t.usdc_size - t.price * t.size)
      if (t.usdc_size !== Number(micros(t.usdc_size)) / 1e6) tally.extraDecimals++
      if (delta > 1e-6) tally.differences++
      if (delta > 0.01) tally.overOneCent++
      tally.maxRelativeError = Math.max(tally.maxRelativeError, delta / t.usdc_size)
    }
    tally.matched++
  }
  const result = ranked({
    formula: 'buys-v1',
    source: 'wallet',
    window: period,
    cutoff,
    at: started / 1000,
    total: rows.length,
    rows,
  })
  assert.equal(result.rows.length, independent.size)
  assert.deepEqual(result.excluded, tally.excluded)
  for (const r of result.rows) {
    const { net, cost } = independent.get(r.address)
    const other = [...independent.values()]
    assert.equal(r.rank, 1 + other.filter((x) => x.net > net).length)
    assert.equal(r.roiRank, 1 + other.filter((x) => x.net * cost > net * x.cost).length)
  }
  if (complete && !stopped) assert.equal(tally.tested, sample.length)
  output({
    ...tally,
    ranksMatched: result.rows.length,
    outcomesMatched: result.rows.length,
    requests,
    asOf: new Date().toISOString(),
  })
  if (!tally.replayed || tally.matched !== tally.replayed) process.exitCode = 1
}
output({ requests, stopped, ended: new Date().toISOString() })
if (stopped) process.exitCode = 1
