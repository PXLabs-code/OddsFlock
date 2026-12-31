import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  applyScan,
  blankAccount,
  quoteLifetime,
  type Lot,
  type Strategy,
} from '@/features/copy-trading/engine'
import { defaults, key, unit } from '@/types/model'
import { returns, type Member } from '../../scripts/mac/returns'
import { addr } from './reconciliation-fixture'

const at = 1_800_000_000
const capital = 1000 * unit

function member(slot = 1, wallet = 1, orders = 2, funds = capital): Member {
  const plan = (address: number): Strategy => ({
    target: { source: 'wallet', address: addr(address), name: 'Fixture' },
    rules: { ...defaults('wallet'), capital: funds / unit },
    since: at - 300,
    checked: at,
    seen: [],
    bursts: {},
    paused: false,
  })
  const account = { ...blankAccount(), cash: funds, capital: funds }
  account.plans.push(
    { ...plan(orders), signalVersion: 'orders-v1' },
    { ...plan(wallet), activityVersion: 'public-activity-v1' },
  )
  return { slot, account, gains: {} }
}

function holding(m: Member, asset = '1', index = 1) {
  const lot: Lot = {
    target: key(m.account.plans[index].target),
    asset,
    market: 'condition',
    title: 'Fixture',
    outcome: 'Yes',
    shares: 20 * unit,
    cost: 10 * unit,
    bid: 600_000,
    marked: at,
    liquid: { shares: 20 * unit, amount: 12 * unit },
  }
  m.account.lots.push(lot)
  m.account.cash -= lot.cost
  return lot
}

function gain(m: Member, index: number, value: number) {
  m.gains[key(m.account.plans[index].target)] = value
  m.account.realized += value
  m.account.cash += value
}

test('100 empty accounts share their capital across plans and belong to one public wallet each', () => {
  const members = Array.from({ length: 100 }, (_, i) => member(100 - i, (i % 10) + 1, ((i + 1) % 10) + 1))
  const before = structuredClone(members)
  const report = returns(members, at)
  assert.deepEqual(members, before)
  assert.deepEqual(JSON.parse(JSON.stringify(report)), report)
  assert.equal(report.at, at)
  assert.equal(report.accounts[0].slot, 1)
  assert.equal(report.total.count, 100)
  assert.equal(report.total.equity, 100 * capital)
  assert.equal(report.total.profit, 0)
  assert.equal(report.total.roi, 0)
  assert.equal(report.groups.length, 10)
  assert(report.groups.every((g) => g.count === 10 && g.capital === 10 * capital && g.positions === 0))
  assert.equal(report.plans.length, 200)
  assert(report.plans.every((p) => !('capital' in p) && !('roi' in p)))
})

test('ROI uses total capital and contributions reconcile down to one microdollar', () => {
  const a = member(3)
  const b = member(2, 1, 3, 500 * unit)
  const c = member(1, 2, 1, 1500 * unit)
  gain(a, 1, 5 * unit + 1)
  gain(a, 0, -2 * unit)
  gain(b, 0, -5 * unit)
  gain(c, 1, 30 * unit)
  holding(a)
  const { total, groups, accounts, plans } = returns([a, b, c], at)
  assert.equal(total.capital, 3000 * unit)
  assert.equal(total.realized, 28 * unit + 1)
  assert.equal(total.unrealized, 2 * unit)
  assert.equal(total.profit, 30 * unit + 1)
  assert.equal(total.roi, (30 * unit + 1) / (3000 * unit))
  assert.equal(groups[0].wallet, addr(1))
  assert.equal(groups[0].count, 2)
  assert.equal(groups[0].profit, 1)
  assert.equal(groups[0].roi, 1 / (1500 * unit))
  assert.equal(accounts[2].equity, 1005 * unit + 1)
  assert.deepEqual(
    plans.filter((p) => p.slot === 3).map((p) => [p.feed, p.wallet, p.profit]),
    [
      ['public-activity-v1', addr(1), 7 * unit + 1],
      ['orders-v1', addr(2), -2 * unit],
    ],
  )
})

test('uses shared depth from the engine and keeps realized gains after settlement', () => {
  const m = member()
  holding(m)
  holding(m, '1', 0)
  const bids = [
    { price: 800_000, size: 10 * unit },
    { price: 600_000, size: 15 * unit },
  ]
  const quotes = new Map([['1', { asks: [], bids, payout: null }]])
  applyScan(m.account, [], quotes, at)
  const report = returns([m], at)
  assert.equal(report.plans[0].liquid, 14 * unit)
  assert.equal(report.plans[1].partial, 1)
  assert.equal(report.plans[1].profit, null)
  assert.equal(report.total.equity, null)
  bids.push({ price: 400_000, size: 15 * unit })
  applyScan(m.account, [], quotes, at)
  assert.equal(returns([m], at).total.liquid, 23 * unit)
  const settled = new Map([['1', { asks: [], bids: [], payout: unit }]])
  const history = applyScan(m.account, [], settled, at + 1)
  for (const line of history) m.gains[line.target] = (m.gains[line.target] ?? 0) + line.gain
  const { total } = returns([m], at + 1000)
  assert.equal(total.positions, 0)
  assert.equal(total.unrealized, 0)
  assert.equal(total.profit, 20 * unit)
  assert.equal(total.equity, total.cash)
})

test('stale, missing and partial lots block only the affected summaries', () => {
  const a = member()
  gain(a, 0, -100)
  holding(a).marked = at - quoteLifetime
  assert.equal(returns([a], at).total.equity, capital + 2 * unit - 100)
  delete holding(a, '2').liquid
  holding(a, '3').liquid = { shares: 0, amount: 0 }
  holding(a, '4').marked = at + 2
  const { accounts, groups, plans, total } = returns([a, member(2, 2, 1)], at + 1)
  for (const row of [accounts[0], groups[0], total]) {
    assert.equal(row.realized, -100)
    assert.equal(row.cost, 40 * unit)
    assert.equal(row.positions, 4)
    assert.equal(row.stale, 1)
    assert.equal(row.partial, 1)
    assert.equal(row.missing, 2)
    for (const value of [row.liquid, row.unrealized, row.equity, row.profit, row.roi])
      assert.equal(value, null)
  }
  assert.equal(groups[1].equity, capital)
  assert.equal(plans[1].profit, -100)
})

test('rejects mismatched slots, feeds, ledger, history ownership and unsafe amounts', () => {
  assert.throws(() => returns([member(), member()], at))
  assert.throws(() => returns([member(101)], at))
  assert.throws(() => returns([member(1, 1, 1)], at))
  assert.throws(() => returns([member()], at + 0.5))
  const wrongFeed = member()
  delete wrongFeed.account.plans[0].signalVersion
  assert.throws(() => returns([wrongFeed], at))
  const unbalanced = member()
  unbalanced.account.cash++
  assert.throws(() => returns([unbalanced], at))
  const orphan = member()
  holding(orphan).target = 'wallet-' + addr(9)
  assert.throws(() => returns([orphan], at))
  const invalid = member()
  invalid.gains.unknown = 0
  assert.throws(() => returns([invalid], at))
  const missing = member()
  gain(missing, 0, 1)
  missing.gains = {}
  assert.throws(() => returns([missing], at))
  const badDepth = member()
  const lot = holding(badDepth)
  lot.liquid = { shares: 20 * unit, amount: 0.5 }
  assert.throws(() => returns([badDepth], at))
  lot.liquid.amount = 12 * unit + 1
  assert.throws(() => returns([badDepth], at))
  const large = member(1, 1, 2, Number.MAX_SAFE_INTEGER)
  assert.throws(() => returns([large, member(2)], at))
})
