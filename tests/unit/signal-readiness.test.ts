import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { defaults, key } from '@/types/model'
import type { Database } from '@/database/store'
import { blankAccount, type Strategy, type RecordLine } from '@/features/copy-trading/engine'
import { scan } from '@/features/copy-trading/execution'
import {
  checkedOrders,
  hasRecentFollow,
  orderWarning,
  requireCoverage,
} from '@/features/copy-trading/signal-readiness'
import { fingerprint } from '@/features/leaderboard/integrity'
import type { Accounts } from '@/features/dashboard/data'
import { Unified } from '@/features/portfolio/cloud'
import { addr, end } from './reconciliation-fixture'
import { orderFixture } from './reconciliation-orders'

const wallet = addr(1)
const target = { source: 'wallet' as const, address: wallet, name: 'Fixture' }
const plan: Strategy = {
  target,
  rules: { ...defaults('wallet'), stop: 0, take: 0, limit: 500 },
  paused: false,
  seen: [],
  bursts: {},
  signalVersion: 'orders-v1',
  since: end - 1,
  checked: end - 1,
}

test('the order preview verifies wallet, digest, structure, cutoff and expiry', async () => {
  const frame = orderFixture(wallet, end)
  const wire = { status: 'VERIFIED' as const, frame, digest: await fingerprint(frame) }
  assert.equal((await checkedOrders(wire, wallet, end)).status, 'VERIFIED')
  assert.equal((await checkedOrders(wire, addr(2), end)).status, 'INVALID')
  assert.equal((await checkedOrders(wire, wallet, end - 1)).status, 'INVALID')
  assert.notEqual((await checkedOrders(wire, wallet, frame.expires)).status, 'VERIFIED')
  assert.equal((await checkedOrders({ ...wire, digest: '0'.repeat(64) }, wallet, end)).status, 'INVALID')
  const bad = structuredClone(frame)
  bad.body.rows[0].unverified = true
  assert.equal(
    (await checkedOrders({ ...wire, frame: bad, digest: await fingerprint(bad) }, wallet, end)).status,
    'INVALID',
  )
  for (const status of ['PENDING', 'INCOMPLETE', 'STALE', 'INVALID'] as const) {
    assert.equal((await checkedOrders({ status }, wallet, end)).status, status)
    assert.throws(() => requireCoverage({ status }, end), new RegExp('ORDERS_' + status))
  }
  assert.notEqual(orderWarning('ORDERS_PENDING'), orderWarning('ORDERS_INCOMPLETE'))
  assert.throws(() => requireCoverage(wire, frame.start - 1), /ORDERS_GAP/)
  assert.throws(() => requireCoverage(wire, end + 1), /ORDERS_BEHIND/)
})

test('a hosted plan waits for continuous coverage, then recovers without copying pre-save orders', async (t) => {
  t.mock.method(Date, 'now', () => (end + 2) * 1000)
  const external = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('Unexpected market request')
  })
  const p = structuredClone(plan)
  const account = { ...blankAccount(), plans: [p], capital: 1e9, cash: 1e9, limit: 500e6 }
  const frame = orderFixture(wallet, end)
  const { stream, generation, cutoff, expires } = frame
  const row = {
    stream,
    generation,
    cutoff,
    expires,
    payload: JSON.stringify(frame),
    digest: await fingerprint(frame),
    revoked: null,
  }
  const db = {
    prepare: () => ({ bind: () => ({ all: async () => ({ results: [row] }) }) }),
  } as unknown as Database
  assert.deepEqual(await scan(account), [])
  assert.match(p.warning!, /暂无已核验/)
  assert.equal(p.checked, p.since)
  for (const [at, reason] of [
    [frame.start - 1, /缺口/],
    [end + 1, /早于/],
  ] as const) {
    const waiting = { ...plan, since: at, checked: at }
    assert.deepEqual(await scan({ ...account, plans: [waiting] }, undefined, undefined, db), [])
    assert.equal(waiting.checked, at)
    assert.match(waiting.warning!, reason)
  }
  // The fixture order occurred in the exact second the plan was saved.
  assert.deepEqual(await scan(account, undefined, undefined, db), [])
  assert.equal(p.checked, end)
  assert.equal(p.warning, undefined)
  assert.equal(account.cash, account.capital)
  assert.equal(account.lots.length, 0)
  assert.equal(external.mock.callCount(), 0)
})

const fill: RecordLine = {
  target: key(target),
  title: 'Fixture',
  outcome: 'Yes',
  action: '跟随买入',
  at: end + 2,
  sourceAt: end,
  shares: 10,
  amount: 5,
  price: 500000,
  gain: 0,
}

test('only actual copied fills during the current observation window count as executions', () => {
  const copied = (changes: Partial<RecordLine>) =>
    hasRecentFollow([{ ...fill, ...changes }], key(target), plan.since, end)
  assert.equal(copied({}), true)
  assert.equal(copied({ action: '跟随卖出 · 部分成交' }), true)
  for (const action of ['结算', '止盈', '止损', '手动平仓', '未成交 · 无买盘', '跳过']) {
    assert.equal(copied({ action }), false)
  }
  assert.equal(copied({ shares: 0 }), false)
  assert.equal(copied({ target: 'another' }), false)
  assert.equal(copied({ sourceAt: undefined }), false)
  assert.equal(copied({ sourceAt: plan.since }), false)
  assert.equal(copied({ sourceAt: end + 1 }), false)
})

test('hosted cards distinguish start, missing data, pause, sync and recent simulated fills', () => {
  function render(change: Partial<Strategy>, history: RecordLine[] = []) {
    const account = { ...blankAccount(), capital: 1e9, cash: 1e9, plans: [{ ...plan, ...change }] }
    const a = {
      cloud: { data: { account, history } },
      legacy: { books: [], stars: [] },
    } as unknown as Accounts
    return renderToStaticMarkup(createElement(Unified, { a, home: () => {} }))
  }
  assert.match(render({}), /等待核验/)
  assert.doesNotMatch(render({}), /同步至/)
  assert.match(render({ warning: orderWarning('ORDERS_PENDING') }), /等待数据/)
  assert.match(render({ paused: true }), /已暂停/)
  assert.match(render({ checked: end }), /已同步/)
  assert.match(render({ checked: end }, [fill]), /已有模拟成交/)
  assert.match(render({ checked: end, warning: orderWarning('ORDERS_STALE') }, [fill]), /等待恢复/)
  const resumed = render({ checked: end + 2, since: end + 2 }, [fill])
  assert.match(resumed, /等待核验/)
  assert.doesNotMatch(resumed, /同步至|已有模拟成交/)
  assert.match(render({ signalVersion: undefined }), /原策略/)
})
