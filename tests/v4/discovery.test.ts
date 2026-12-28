import { test } from 'node:test'
import assert from 'node:assert/strict'
import { discover, subscriber } from '../../src/v7/api'
import { defaults, unit, type Fill } from '../../src/v7/model'
import { absorb, simulate, simulateBook, valid, type Book } from '../../src/v7/simulation'
import { activityPage, agentBoard, agentTrades, marks } from '../../src/v7/sources'

const address = '0x' + 'a'.repeat(40)
const hash = '0x' + '1'.repeat(64)
const rules = defaults('wallet')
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
