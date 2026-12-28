import test from 'node:test'
import assert from 'node:assert/strict'
import {
  applyScan,
  blankAccount,
  signals,
  type Strategy,
  type Quote,
} from '@/features/copy-trading/engine'
import { defaults, unit, type Fill } from '@/types/model'
function strategy(name: string): Strategy {
  return {
    target: { name, address: name, source: 'wallet' },
    rules: { ...defaults('wallet'), stop: 0, take: 0, limit: 30 },
    paused: false,
    since: 1,
    checked: 1,
    seen: [],
    bursts: {},
  }
}
function trade(at: number, side: 'BUY' | 'SELL' = 'BUY', asset = '1'): Fill {
  return {
    at,
    side,
    id: String(at),
    token: asset,
    asset,
    condition: 'market',
    price: 100000,
    size: 100 * unit,
    amount: 10 * unit,
    hash: 'hash',
    outcome: 'Yes',
    title: 'Forecast',
    mark: null,
    payout: null,
  }
}
function quotes(bid = 400000, ask = 500000) {
  const q = (): Quote => ({
    bids: [{ price: bid, size: 1000 * unit }],
    asks: [{ price: ask, size: 1000 * unit }],
    payout: null,
  })
  return new Map([
    ['1', q()],
    ['2', q()],
  ])
}
function setup() {
  const x = strategy('a'),
    y = strategy('b')
  const account = {
    ...blankAccount(),
    plans: [x, y],
    capital: 100 * unit,
    cash: 100 * unit,
    limit: 30 * unit,
  }
  return { x, y, account }
}
test('account shares one budget across sources and both outcomes, never fills at leader price', () => {
  const { account: a, x, y } = setup()
  const rows = applyScan(
    a,
    [
      { plan: x, fill: trade(4) },
      { plan: y, fill: trade(8, 'BUY', '2') },
    ],
    quotes(),
    10,
  )
  assert.deepEqual(
    rows.map((r) => r.amount),
    [25 * unit, 5 * unit],
  )
  assert.equal(a.cash, 70 * unit)
  assert.equal(a.lots[0].shares, 50 * unit)
  assert.equal(a.lots[1].shares, 10 * unit)
})
test('one fixed buy across scans and correct partial sale with a pre-existing source position', () => {
  const { account: a, x } = setup()
  applyScan(a, [{ plan: x, fill: trade(5) }], quotes(), 8)
  applyScan(a, [{ plan: x, fill: trade(50) }], quotes(), 60)
  assert.equal(a.cash, 75 * unit)
  const input = signals(x, [trade(110, 'SELL'), trade(100, 'SELL')], new Map([['1', 800 * unit]]))
  assert.deepEqual(
    input.map((x) => x.before),
    [1000 * unit, 900 * unit],
  )
  applyScan(a, input, quotes(), 120)
  assert.equal(a.lots[0].shares, 40 * unit)
  assert.equal(a.realized, -unit)
  assert.equal(a.cash, 79 * unit)
})
test('ratio cap holds across split fills, manual sale respects depth and returns cash', () => {
  const { account: a, x } = setup()
  x.rules = { ...x.rules, mode: 'ratio', value: 100, cap: 12 }
  applyScan(
    a,
    [
      { plan: x, fill: trade(3) },
      { plan: x, fill: trade(5) },
    ],
    quotes(),
    8,
  )
  assert.equal(a.cash, 88 * unit)
  const book = quotes()
  book.get('1')!.bids[0].size = 10 * unit
  applyScan(a, [], book, 30, a.lots[0])
  assert.equal(a.lots[0].shares, 14 * unit)
  assert.equal(a.cash, 92 * unit)
  applyScan(a, [], quotes(), 35, a.lots[0])
  assert.equal(a.lots.length, 0)
  assert.equal(a.cash, 97600000)
})
test('stops, take profit and settlement run without source events, including paused plans', () => {
  for (const [bid, action] of [
    [300000, '止损'],
    [650000, '止盈'],
    [0, '结算'],
  ] as const) {
    const { account: a, x } = setup()
    applyScan(a, [{ plan: x, fill: trade(3) }], quotes(), 5)
    x.rules.take = 20
    x.rules.stop = 20
    x.paused = true
    const book = quotes(bid)
    if (!bid) book.get('1')!.payout = 0
    const entries = applyScan(a, [], book, 30)
    assert.equal(entries[0].action, action)
    assert.equal(a.lots.length, 0)
    assert.equal(a.cash, 75 * unit + 50 * bid)
  }
})
test('does not invent liquidity or silently use the original price', () => {
  const { account: a, x } = setup()
  applyScan(a, [{ plan: x, fill: trade(3) }], new Map(), 5)
  assert.equal(a.cash, a.capital)
  assert.equal(a.lots.length, 0)
})
