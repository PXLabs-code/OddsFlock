import { cached } from '@/services/cache/store'
import { scanPeriod, periodStart, type FetchPage } from '@/features/trading/period-activity'
import { ranked } from '@/features/leaderboard/snapshots'
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { discover, subscriber } from '@/features/leaderboard/api'
import { tradeResults, pendingActivity, sortedLines } from '@/features/trading/trade-results'
import { changes } from '@/features/leaderboard/period'
import { defaults, unit, type Fill } from '@/types/model'
import { absorb, simulate, simulateBook, valid, type Book } from '@/features/copy-trading/simulation'
import { activityPage, agentBoard, agentTrades, marks } from '@/services/markets/sources'

const address = '0x' + 'a'.repeat(40)
const hash = '0x' + '1'.repeat(64)
const rules = defaults('wallet')
test('the wallet period subtracts opening floating PnL and counts a realized sale only once', () => {
  const at = 1800000000
  const start = at - 30 * 86400
  const points = [
    { timestamp: start - 3600, realized_pnl: -500, unrealized_pnl: 100 },
    { timestamp: start, realized_pnl: 100, unrealized_pnl: 40 },
    { timestamp: at - 3600, realized_pnl: 160, unrealized_pnl: 0 },
    { timestamp: at, realized_pnl: 160, unrealized_pnl: -30 },
  ]
  const series = { proxy_wallet: address, interval: 'all', fidelity: '1h', points }
  const read = (data: unknown) => changes({ data }, address, 'month', at)
  assert.deepEqual(read(series), { pnl: -10, trend: [0, 20, -10] })
  const live = { timestamp: at + 854, realized_pnl: 200, unrealized_pnl: 300 }
  assert.deepEqual(read({ ...series, points: [...points, live] }), read(series))
  assert.throws(() => read({ ...series, points: [...points.slice(0, -1), live] }))
  assert.throws(() => read({ ...series, points: points.slice(2) }))
  assert.throws(() => read({ ...series, points: points.slice(0, -1) }))
  assert.throws(() => read({ ...series, proxy_wallet: '0x' + 'b'.repeat(40) }))
  assert.throws(() => read({ ...series, points: [...points, points.at(-1)] }))
})
function buy(at: number, overrides: Partial<Fill> = {}): Fill {
  return {
    at,
    token: '1',
    id: String(at),
    hash,
    side: 'BUY',
    amount: 50 * unit,
    price: unit / 2,
    size: 100 * unit,
    title: 'Weather',
    outcome: 'Yes',
    mark: null,
    payout: null,
    ...overrides,
  }
}
const range = { window: 'month', end: 1800000000 }
const start = periodStart(range)
const scan = (load: FetchPage, full = true) => scanPeriod('wallet', range, load, full, () => {})
test('period scans bring in FIFO inventory without ranking prior buys', async () => {
  const sale = buy(range.end, { side: 'SELL', condition: hash, reportedAmount: 85 * unit })
  const old = buy(start, { condition: hash, reportedAmount: 20 * unit })
  const recent = buy(start + 10, { condition: hash, reportedAmount: 70 * unit, mark: unit })
  const load: FetchPage = async (cursor, prior) => ({
    rows: prior ? [old] : cursor ? [recent] : [sale],
    at: range.end,
    next: cursor || prior ? null : 'older',
  })
  const preview = await scan(load, false)
  assert.equal(sortedLines([preview.rows], 'pnl', false)[0].pnl, null)
  const result = await scan(load)
  assert.equal(result.count, 2)
  assert.deepEqual(
    sortedLines([result.rows], 'pnl', false).map((l) => l.pnl),
    [65 * unit, null],
  )
  assert.equal(periodStart({ window: 'all', end: range.end }), 0)
  for (const [window, days] of Object.entries({
    day: 1,
    week: 7,
    month: 30,
    '7d': 7,
    '30d': 30,
    '90d': 90,
    '1y': 365,
  }))
    assert.equal(periodStart({ window, end: range.end }), range.end - days * 86400)
})
test('missing pages, cursor cycles and violations of the period cannot yield rankings', async () => {
  const row = buy(start + 1, { reportedAmount: unit })
  const page = { rows: [row], next: 'next', at: range.end }
  await assert.rejects(
    scan(async () => page),
    /CURSOR/,
  )
  await assert.rejects(
    scan(async (cursor) => {
      if (cursor) throw Error('offline')
      return page
    }),
    /offline/,
  )
  for (const at of [start, range.end + 1])
    await assert.rejects(
      scan(async () => ({ ...page, rows: [buy(at)] })),
      /TIME_ORDER/,
    )
  await assert.rejects(
    scan(async () => ({ ...page, stale: true })),
    /INCOMPLETE/,
  )
})
test('duplicate observations and absent amounts stay unranked while other tokens remain usable', async () => {
  const r = buy(start + 3, { reportedAmount: unit, payout: unit })
  const result = await scan(async () => ({
    rows: [
      r,
      r,
      buy(start + 2, { token: '2' }),
      buy(start + 1, { token: '3', reportedAmount: unit, payout: unit }),
    ],
    next: null,
    at: range.end,
  }))
  assert.equal(result.count, 4)
  assert.equal(result.uncertain, 3)
  assert.deepEqual(
    result.rows.slice(0, 2).map((f) => f.observation),
    [1, 2],
  )
  assert.ok(result.rows.slice(0, 2).every((f) => f.ambiguous && f.unverified))
  assert.equal(result.rows.find((f) => f.token === '3')?.unverified, undefined)
})
test('identical wallet observations straddling a page are retained without tainting unrelated buys', async () => {
  const r = buy(start + 3, { reportedAmount: unit, payout: unit })
  const other = buy(start + 2, { reportedAmount: unit, payout: unit })
  const result = await scan(async (cursor) => ({
    rows: cursor ? [r, other] : [r],
    next: cursor ? null : 'page2',
    at: range.end,
  }))
  assert.equal(result.count, 3)
  assert.equal(result.uncertain, 2)
  assert.equal(result.rows[2].unverified, undefined)
  assert.deepEqual(
    sortedLines([result.rows], 'pnl', false).map((l) => l.pnl),
    [99 * unit, null, null],
  )
})
test('wallet activity only accepts trades and preserves the pagination cursor', () => {
  const entry = {
    type: 'TRADE',
    proxy_wallet: address,
    transaction_hash: hash,
    token_id: '1',
    condition_id: hash,
    size: 1,
    price: 0.25,
    side: 'BUY',
    timestamp: 1,
  }
  const page = { data: [entry], pagination: { next_cursor: 'abc=', has_more: true } }
  assert.equal(activityPage(page).next, 'abc=')
  assert.equal(activityPage(page).rows[0].owner, address)
  assert.throws(() => activityPage({ ...page, data: [entry, { ...entry, type: 'REDEEM' }] }))
})
test('replay uses proportional sale, basis, duplicate protection and final settlement', () => {
  const sale = buy(2, {
    side: 'SELL',
    price: unit * 0.75,
    amount: 30 * unit,
    size: 40 * unit,
    payout: unit,
  })
  const r = simulate([sale, buy(1), sale], rules)
  assert.equal(r.entries.length, 2)
  assert.equal(r.entries[0].size, 20 * unit)
  assert.equal(r.entries[0].realized, 5 * unit)
  assert.equal(r.settlements[0].gain, 15 * unit)
  assert.equal(r.profit, 20 * unit)
  assert.equal(r.cash, 1020 * unit)
  assert.equal(simulate([sale], rules).entries[0].skip, '无可卖持仓')
  assert.equal(simulate([sale, buy(1)], { ...rules, sync: false }).entries[0].skip, '未开启同步卖出')
})
test('unknown valuations, ratio cap, budget, invalid percentages and rule revisions', () => {
  const r = simulate([buy(2), buy(1)], { ...defaults('agent'), cap: 12, capital: 20 })
  assert.equal(r.profit, null)
  assert.equal(r.spent, 12 * unit)
  assert.equal(r.entries[0].skip, '余额不足')
  assert.equal(valid({ ...defaults('agent'), value: 101 }), false)
  assert.throws(() => simulate([], { ...rules, capital: NaN }))
  const changed = simulate([buy(2, { mark: 0 }), buy(1)], { ...rules, value: 10 }, [{ until: 1, rules }])
  assert.equal(changed.spent, 35 * unit)
  assert.equal(changed.profit, -35 * unit)
})
test('start boundary, pause, delayed indexing, resumption, stale pages and payout refresh', () => {
  const b: Book = {
    target: { address, source: 'wallet', name: 'A' },
    rules,
    started: 10,
    since: 10,
    updated: 10,
    paused: false,
    fills: [],
  }
  const first = absorb(b, [buy(10), buy(12), buy(14)], 13)
  assert.equal(first.fills.length, 1)
  assert.equal(absorb(first, [], 12), first)
  const paused = { ...first, paused: true }
  assert.equal(absorb(paused, [buy(15)], 16), paused)
  const late = absorb(first, [buy(11), buy(12)], 14)
  const resumed = absorb({ ...late, since: 20 }, [buy(15), buy(21, { payout: unit })], 22)
  assert.deepEqual(
    resumed.fills.map((t) => t.at),
    [21, 12, 11],
  )
  assert.equal(simulate(resumed.fills, rules).profit, 75 * unit)
})
test('Gamma requires explicit final resolution, preserving zero and absent prices', () => {
  const item = { clobTokenIds: '["1","2"]', outcomePrices: '["1","0"]', closed: true }
  assert.equal(marks([item], ['2']).get('2')?.payout, null)
  assert.deepEqual(marks([{ ...item, umaResolutionStatus: 'resolved' }], ['2']).get('2'), {
    mark: 0,
    payout: 0,
  })
  assert.equal(marks([item], ['3']).size, 0)
})
test('Polystrat cannot mix periods, agents, event directions or duplicated log IDs', () => {
  const board = {
    agentType: 'polystrat',
    rankBy: 'pnl',
    window: '30d',
    updatedAt: new Date().toISOString(),
    totalRanked: 1,
    agents: [{ name: 'A', address, rank: 1, accuracy: 0.5, trades: 2, roi: -0.05, pnl: -1 }],
  }
  assert.equal(agentBoard(board, '30d').rows[0].roi, -0.05)
  assert.throws(() => agentBoard(board, '7d'))
  const bet = {
    bettorId: address,
    transactionHash: hash,
    id: hash + '_2',
    blockTimestamp: '100',
    amount: '-2000000',
    shares: '-4000000',
    isBuy: false,
    outcomeIndex: '1',
    questionId: hash,
    question: { metadata: { title: 'A' }, resolution: { winningIndex: '0' } },
  }
  const raw = { data: { bets: [bet] } }
  const row = agentTrades(raw, address, 101, 0).rows[0]
  assert.equal(row.payout, 0)
  assert.equal(row.price, 500000)
  assert.equal(row.side, 'SELL')
  assert.equal(row.outcome, 'NO')
  assert.throws(() => agentTrades(raw, '0x' + 'b'.repeat(40), 101, 0))
  assert.throws(() => agentTrades({ data: { bets: [bet, bet] } }, address, 101, 0))
})
test('subscriber gate and request boundary reject missing, unrelated and cross-site inputs', async () => {
  const code = 'z'.repeat(40)
  assert.equal(await subscriber('Bearer ' + code, 'x'.repeat(40) + ',' + code), true)
  assert.equal(await subscriber('Bearer ' + code, ''), false)
  assert.equal(await subscriber('Bearer ' + code, 'y'.repeat(40)), false)
  const call = async (q: string, extra: Record<string, string> = {}) =>
    (
      await discover(
        new Request('http://localhost/?' + q, { headers: { 'x-oddsflock': 'discover', ...extra } }),
      )
    ).status
  assert.equal(await call('action=alerts&source=wallet&address=' + address), 403)
  assert.equal(
    await call('action=trades&source=wallet&address=' + address, { authorization: 'Bearer ' + code }),
    403,
  )
  assert.equal(await call('action=access&source=agent'), 403)
  assert.equal(
    await call('action=board&source=wallet&window=month', { 'sec-fetch-site': 'cross-site' }),
    403,
  )
  for (const q of [
    'action=board&source=wallet&window=30d',
    'action=access&source=wallet&code=x',
    'action=trades&source=wallet&address=0x1',
    'action=board&source=wallet&source=agent&window=week',
    'action=order&source=agent',
  ])
    assert.equal(await call(q), 400)
})

test('forward cash is reusable only after observing settlement and extreme shares cannot overflow', () => {
  const b: Book = {
    target: { address, source: 'wallet', name: 'A' },
    rules: { ...rules, capital: 25 },
    started: 1,
    since: 1,
    updated: 1,
    paused: false,
    fills: [],
  }
  const paid = absorb(b, [buy(2, { payout: unit }), buy(3, { token: '2' })], 4)
  const next = absorb(paid, [buy(5, { token: '3' })], 6)
  const r = simulateBook(next)
  assert.equal(r.entries[1].skip, '余额不足')
  assert.equal(r.entries[0].amount, 25 * unit)
  assert.equal(r.settlements.length, 1)
  assert.equal(r.cash, 25 * unit)
  const max = { ...rules, capital: 1e6, cap: 1e6, value: 1e6 }
  assert.equal(simulate([buy(1, { price: 1 })], max).entries[0].skip, '超出模拟精度')
})

test('public fills distinguish realized sales, open gains, zero payouts and missing basis', () => {
  const sale = buy(2, { side: 'SELL', size: 40 * unit, amount: 30 * unit, mark: 0.25 * unit })
  const results = tradeResults([sale, buy(1)])
  assert.deepEqual(results.get('1')?.open, { pnl: -15 * unit, cost: 30 * unit })
  assert.equal(results.get('1')?.realized?.pnl, 10 * unit)
  assert.equal(results.get('2')?.realized?.pnl, 10 * unit)
  assert.equal(tradeResults([sale]).get('2')?.missing, true)
  assert.equal(tradeResults([buy(1)]).get('1')?.open?.pnl, null)
  assert.equal(tradeResults([{ ...sale, payout: 0 }, buy(1)]).get('1')?.realized?.pnl, -20 * unit)
})

test('a sale across two buys closes the oldest and marks only the remaining shares', () => {
  const sale = buy(3, { side: 'SELL', size: 120 * unit, amount: 60 * unit, mark: 0 })
  const results = tradeResults([sale, buy(2, { amount: 25 * unit }), buy(1)])
  assert.equal(results.get('1')?.open, undefined)
  assert.equal(results.get('1')?.realized?.pnl, 0)
  assert.equal(results.get('2')?.realized?.pnl, 5 * unit)
  assert.deepEqual(results.get('2')?.open, { pnl: -20 * unit, cost: 20 * unit })
  assert.deepEqual(results.get('3')?.realized, { pnl: 5 * unit, cost: 55 * unit })
})

test('automatic resolution requires a unique winning outcome and a closed market', () => {
  const market = {
    conditionId: hash,
    clobTokenIds: '["1","2"]',
    outcomes: '["Under","Over"]',
    outcomePrices: '["0","1"]',
    closed: true,
    automaticallyResolved: true,
    events: [{ slug: 'game' }],
    slug: 'game-total',
  }
  assert.equal(marks([market], ['1']).get('1')?.payout, 0)
  const quote = marks([market], [hash], true).get(hash + ':1')
  assert.equal(quote?.outcome, 'Over')
  assert.equal(quote?.eventSlug, 'game')
  assert.equal(quote?.marketSlug, 'game-total')
  assert.equal(quote?.mark, unit)
  for (const extra of [{ closed: false }, { outcomePrices: '["1","1"]' }]) {
    assert.equal(marks([{ ...market, ...extra }], ['1']).get('1')?.payout, null)
  }
  const invalid = { ...market, events: [{ slug: '//example.com' }], slug: '../bad' }
  assert.equal(marks([invalid], ['1']).get('1')?.eventSlug, undefined)
  assert.equal(marks([invalid], ['1']).get('1')?.marketSlug, undefined)
})

test('server ranks both metrics with ties and excludes unverified costs', () => {
  const base = {
    source: 'wallet' as const,
    address,
    name: 'Sample',
    rank: 0,
    accuracy: null,
    count: 1,
    trend: [],
    cost: 1,
  }
  const b = ranked({
    at: 100,
    total: 4,
    rows: [
      { ...base, pnl: 2, roi: 0.3 },
      { ...base, pnl: 3, roi: 0.2 },
      { ...base, pnl: 3, roi: 0.1 },
      { ...base, pnl: 5, roi: 0.8, cost: null },
    ],
  })
  assert.deepEqual(
    b.rows.map((r) => [r.rank, r.roiRank]),
    [
      [1, 2],
      [1, 3],
      [3, 1],
    ],
  )
})
test('failed recalculation cannot overwrite a previously complete snapshot', async () => {
  const key = 'board:test:month'
  const old = await cached(
    {},
    key,
    0,
    60,
    async () => ({ data: 'complete' }),
    () => 0,
  )
  assert.equal(old.value, 'complete')
  const failed = await cached(
    {},
    key,
    30,
    60,
    async () => ({ data: 'partial', retry: true, work: 'one' }),
    () => 5,
  )
  assert.equal(failed.value, 'complete')
  assert.equal(failed.retry, 5)
  let runs = 0
  const retry = await cached(
    {},
    key,
    30,
    60,
    async () => {
      runs++
      return { data: 'new' }
    },
    () => 0,
  )
  assert.equal(retry.stale, true)
  assert.equal(retry.value, 'complete')
  assert.equal(runs, 0)
})

test('pending pulls older trades by live market and reuses the current holdings cache', async (t) => {
  const user = '0x' + 'b'.repeat(40)
  const second = '0x' + '2'.repeat(64)
  const conditions = [hash, second]
  const calls: string[] = []
  const positions = ['OPEN', 'MERGEABLE', 'REDEEMABLE_LOST', 'REDEEMABLE'].map((status, i) => ({
    status,
    proxy_wallet: user,
    token_id: String(i + 1),
    condition_id: conditions[i] ?? '0x' + '3'.repeat(64),
    title: 'Team ' + i,
    outcome: 'Yes',
    current_size: 10,
    current_price: i ? 0.6 : 0.4,
    current_value: i ? 6 : 4,
    event_slug: 'same-championship',
    slug: 'team-' + i,
  }))
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { pathname, searchParams } = new URL(url)
    calls.push(pathname)
    assert.equal(searchParams.get('user'), user)
    if (pathname === '/v2/positions') return Response.json({ data: positions })
    assert.equal(pathname, '/v2/activity')
    assert.equal(searchParams.get('condition'), conditions.join(','))
    assert.equal(searchParams.get('start'), '1')
    assert.equal(searchParams.has('full_history'), false)
    const i = searchParams.has('cursor') ? 1 : 0
    return Response.json({
      data: [
        {
          ...positions[i],
          transaction_hash: hash,
          type: 'TRADE',
          timestamp: 10 - i,
          price: 0.5,
          size: 10,
          side: 'BUY',
        },
      ],
      pagination: { next_cursor: i ? null : 'more' },
    })
  })
  const call = (query: string) =>
    discover(
      new Request('http://localhost/?source=wallet&address=' + user + '&action=' + query, {
        headers: { 'x-oddsflock': 'discover' },
      }),
    )
  assert.equal((await call('pending&condition=' + hash)).status, 400)
  const current = await (await call('positions&window=month')).json()
  const data = await (await call('pending')).json()
  assert.deepEqual(data.positions, current)
  assert.equal(data.rows.length, 2)
  assert.equal((await call('pending')).status, 200)
  assert.deepEqual(calls, ['/v2/positions', '/v2/activity', '/v2/activity'])
  const firstPage = [buy(20, { token: '3', payout: 0 }), buy(19, { token: '4', mark: unit })]
  const { rows, unmatched } = pendingActivity(firstPage, data)
  assert.deepEqual(
    rows.map((f) => f.marketSlug),
    ['team-0', 'team-1'],
  )
  assert.equal(unmatched.length, 0)
  assert.deepEqual(
    sortedLines(
      rows.map((f) => [f]),
      'roi',
      false,
    ).map((l) => l.pnl),
    [unit, -unit],
  )
  assert.deepEqual(pendingActivity([...firstPage, data.rows[0]], data).rows, rows)
  const fallback = pendingActivity([], {
    ...data,
    rows: [data.rows[0], buy(1, { token: '9', condition: second })],
  })
  assert.equal(fallback.rows.length, 1)
  assert.equal(fallback.unmatched[0].token, '2')
  assert.equal(firstPage.length, 2)
})
test('wallet FIFO shields completed lots and buys after the last sale from an uncertain middle quantity', async () => {
  const row = (i: number, side: Fill['side'] = 'BUY') =>
    buy(start + i, { side, condition: hash, reportedAmount: 50 * unit, payout: unit })
  const colliding = row(3)
  const rows = [row(6), row(5, 'SELL'), row(4), colliding, colliding, row(2, 'SELL'), row(1)]
  const result = await scan(async (_, prior) => ({ at: range.end, next: null, rows: prior ? [] : rows }))
  assert.deepEqual(
    result.rows.map((r) => !!r.unverified),
    [false, true, true, true, true, false, false],
  )
  assert.equal(result.count, 7)
  const missing = [row(4, 'SELL'), row(3), row(2, 'SELL'), { ...row(1), reportedAmount: undefined }]
  const separate = await scan(async (_, prior) => ({
    at: range.end,
    next: null,
    rows: prior ? [] : missing,
  }))
  assert.deepEqual(
    separate.rows.map((r) => !!r.unverified),
    [false, false, true, true],
  )
})
