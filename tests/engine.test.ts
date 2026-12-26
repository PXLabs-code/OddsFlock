import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync, existsSync } from 'node:fs'
import { PGlite } from '@electric-sql/pglite'
import { chartScale } from '@/lib/chart-scale'
import { seed } from '@domain/seed'
import { apply, view, equity, totals } from '@domain/engine'
import { quote, DAY, UNIT, LOT, START, type Action, type State, type Actor } from '@domain/model'
import { transact, type Database, type Snapshot } from '@domain/transaction'
const now = Date.UTC(2026, 11, 26, 9, 0)
const alice = { id: 'alice', name: 'Alice', admin: true },
  bob = { id: 'bob', name: 'Bob', admin: false }
const buy = {
  type: 'buy',
  market: 'bitcoin',
  price: 68,
  option: 0,
  side: 'YES',
  quantity: 68 * UNIT,
} as const
function send(
  s: State,
  a: Action,
  actor: Actor = alice,
  time = now,
  key = crypto.randomUUID() as string,
) {
  apply(s, actor, { action: a, key }, time)
}
test('all templates have paired copy, assets & complementary quotes; multi sums to 100', () => {
  const { markets } = seed(now)
  assert.ok(markets.length >= 40)
  assert.equal(new Set(markets.map((m) => m.id)).size, markets.length)
  for (const m of markets) {
    assert.ok(existsSync('public/markets/' + m.image))
    assert.ok([...m.title, ...m.rules].every(Boolean))
    for (let n = -50; n < 150; n++) {
      const t = now + (n * DAY) / 3
      const sum = m.outcomes.reduce((total, _, i) => {
        const price = quote(m, i, t)
        assert.ok(price > 0 && price < 100)
        assert.equal(price + quote(m, i, t, 'NO'), 100)
        return total + price
      }, 0)
      if (m.outcomes.length > 1) assert.equal(sum, 100)
    }
  }
})
test('cash, position basis, partial sale, replay protection and settlement', () => {
  const s = seed(now),
    id = 'shared-order'
  send(s, buy, alice, now, id)
  assert.equal(s.users[0].balance, START - 68 * UNIT)
  assert.equal(s.positions[0].lots, 100 * LOT)
  assert.throws(() => send(s, buy, alice, now, id), /duplicate/)
  assert.throws(() => send(s, { ...buy, quantity: START }), /funds/)
  assert.throws(() => send(s, { ...buy, type: 'sell', quantity: 101 * LOT }), /holdings/)
  assert.throws(() => send(s, { ...buy, price: 66 }), /moved/)
  assert.throws(() => send(s, { ...buy, quantity: -12 }), /invalid/)
  send(s, { ...buy, type: 'sell', quantity: 25 * LOT })
  assert.equal(s.positions[0].cost, 51 * UNIT)
  assert.equal(s.users[0].balance, START - 51 * UNIT)
  send(s, { ...buy, side: 'NO', price: 32, quantity: 32 * UNIT }, bob)
  send(s, { type: 'settle', market: 'bitcoin', result: 0 })
  assert.equal(s.positions.length, 0)
  assert.equal(s.users[0].balance, START + 24 * UNIT)
  assert.equal(s.users[1].balance, START - 32 * UNIT)
  assert.equal(s.entries.length, 5)
  assert.equal(view(s, bob, now).entries.length, 2)
  assert.equal(totals(view(s, bob, now), now).profit, -32 * UNIT)
  assert.equal(equity(view(s, bob, now).entries, s.markets, now), s.users[1].balance)
  assert.throws(() => send(s, { type: 'settle', market: 'bitcoin', result: 1 }), /settled/)
  assert.throws(() => send(s, buy), /settled/)
})
test('outcome NO pays if any other option wins; close and role guards', () => {
  const s = seed(now)
  send(s, { ...buy, market: 'europe', side: 'NO' })
  assert.throws(() => send(s, { type: 'settle', market: 'europe', result: 1 }, bob), /admin/)
  send(s, { type: 'settle', market: 'europe', result: 1 })
  assert.equal(s.entries[1].amount, 100 * UNIT)
  send(s, { type: 'pause', market: 'bitcoin', pause: true })
  assert.throws(() => send(s, buy), /closed/)
  send(s, { type: 'pause', market: 'bitcoin', pause: false })
  assert.throws(() => send(s, buy, bob, s.markets[0].ends), /closed/)
  send(s, { type: 'block', user: 'bob', blocked: true })
  assert.throws(() => send(s, buy, bob), /blocked/)
})
test('fractional round-trip never mints points and atomic payout reconciles', () => {
  const s = seed(now)
  for (let i = 1; i < 300; i++) {
    send(s, { ...buy, quantity: 101951 * i })
    send(s, { ...buy, type: 'sell', quantity: s.positions[0].lots })
  }
  assert.equal(s.users[0].balance, START)
  assert.equal(s.positions.length, 0)
  assert.equal(
    s.entries.reduce((sum, x) => sum + x.realized, 0),
    0,
  )
})
test('PostgreSQL RPC migration, competing buys, settlement and service-only access', async () => {
  const pg = new PGlite()
  try {
    await pg.exec('create role anon;create role authenticated;create role service_role;')
    await pg.exec(readFileSync('supabase/migrations/202612260001_exchange.sql', 'utf8'))
    const database: Database = {
      async read() {
        return (await pg.query<{ s: Snapshot }>('select public.px_read() as s')).rows[0].s
      },
      async commit(rev, patch) {
        return (
          await pg.query<{ ok: boolean }>('select public.px_commit($1,$2) as ok', [
            rev,
            JSON.stringify(patch),
          ])
        ).rows[0].ok
      },
    }
    const init = await transact(database, bob)
    assert.equal(init.me.balance, START)
    const price = quote(
      init.markets.find((m) => m.id === 'bitcoin')!,
      0,
      Date.now(),
    )
    const purchase = () =>
      transact(database, bob, {
        action: { ...buy, price, quantity: 8000 * UNIT },
        key: crypto.randomUUID(),
      })
    const orders = await Promise.allSettled([purchase(), purchase()])
    assert.equal(orders.filter((x) => x.status === 'fulfilled').length, 1)
    const exec = () =>
      transact(database, alice, {
        action: { type: 'settle', market: 'bitcoin', result: 0 },
        key: crypto.randomUUID(),
      })
    const settles = await Promise.allSettled([exec(), exec()])
    assert.equal(settles.filter((x) => x.status === 'fulfilled').length, 1)
    const data = await database.read()
    assert.equal(data.entries.length, 2)
    assert.equal(data.positions.length, 0)
    assert.equal(
      data.users.find((x) => x.id === bob.id)!.balance,
      START - data.entries[0].amount + data.entries[1].amount,
    )
    await pg.exec('set role authenticated')
    await assert.rejects(database.read(), /permission denied/)
    await assert.rejects(database.commit(2, {}), /permission denied/)
  } finally {
    await pg.close()
  }
})
test('invalid market definitions, option changes and pre-deadline limits are rejected', () => {
  const s = seed(now)
  const original = s.markets[0]
  const options = [
    { name: ['甲', 'A'] as [string, string], price: 34 },
    { name: ['乙', 'B'] as [string, string], price: 59 },
  ]
  assert.throws(() => send(s, { type: 'create', data: { ...original, outcomes: options } }), /price/)
  assert.throws(() => send(s, { type: 'create', data: { ...original, ends: now } }), /deadline/)
  assert.throws(() => send(s, { type: 'create', data: { ...original, image: 'file://bad' } }), /invalid/)
  assert.throws(() => send(s, { type: 'create', data: original }, bob), /admin/)
  send(s, buy)
  assert.throws(
    () => send(s, { type: 'edit', market: 'bitcoin', data: { ...original, rules: ['新', 'New'] } }),
    /locked/,
  )
  assert.throws(() => send(s, { type: 'settle', market: 'bitcoin', result: 2 }), /invalid/)
  send(s, { type: 'settle', market: 'bitcoin', result: 1 })
  assert.equal(s.entries.at(-1)?.amount, 0)
  assert.equal(s.users[0].balance, START - buy.quantity)
})
test('custom multi market, edited quote, bookmarks, comment and result', () => {
  const s = seed(now)
  const options = [1, 3, 6, 9, 1, 1, 78, 1].map((p, i) => ({
    name: [String(i), String(i)] as [string, string],
    price: p,
  }))
  send(s, { type: 'create', data: { ...s.markets[0], outcomes: options } })
  const m = s.markets[0]
  assert.equal(m.outcomes.length, 8)
  for (let i = 0; i < 60; i++) {
    assert.equal(
      m.outcomes.reduce((sum, _, j) => sum + quote(m, j, now + i * 333333), 0),
      100,
    )
  }
  const market = m.id
  send(s, { type: 'favorite', market }, bob)
  send(s, { type: 'comment', market, body: ' demo ' }, bob)
  assert.deepEqual(s.users[1].favorites, [market])
  assert.equal(s.comments[0].body, 'demo')
  send(s, { ...buy, market, option: 6, price: 78, quantity: 78 * UNIT }, bob)
  send(s, { type: 'settle', market, result: 6 })
  assert.equal(s.users[1].balance, START + 22 * UNIT)
  assert.equal(s.positions.length, 0)
  const privateView = view(s, bob, now)
  assert.equal(privateView.users.length, 1)
  assert.ok(!privateView.admin)
})
test('displayed assets equal reconstructed equity through repeated buys, sales and resolution', () => {
  const s = seed(now)
  const m = s.markets[0]
  for (let i = 0; i < 36; i++) {
    const time = now + i * 70000
    const price = quote(m, 0, time)
    if (i % 3 !== 2) send(s, { ...buy, price, quantity: UNIT * 5 + 17 }, alice, time)
    else
      send(s, { ...buy, price, type: 'sell', quantity: Math.floor(s.positions[0].lots / 3) }, alice, time)
    const v = view(s, alice, time)
    assert.equal(equity(v.entries, v.markets, time), totals(v, time).wealth)
  }
  const time = now + 40 * 70000
  send(s, { type: 'settle', market: 'bitcoin', result: 0 }, alice, time)
  assert.equal(equity(s.entries, s.markets, time), s.users[0].balance)
  assert.equal(
    s.entries.reduce((total, e) => total + e.realized, START),
    s.users[0].balance,
  )
})

test('chart ticks cover every probability range and remain distinct on flat or fractional equity', () => {
  const check = (low: number, high: number, isProbability: boolean) => {
    const axis = chartScale(low, high, isProbability)
    assert.ok(axis.low >= 0 && axis.low <= low && axis.high >= high)
    if (isProbability) assert.ok(axis.high <= 100 && axis.ticks.every(Number.isInteger))
    const labels = axis.ticks.map((n) => n.toFixed(axis.precision))
    assert.equal(new Set(labels).size, 5)
    const step = axis.ticks[1] - axis.ticks[0]
    for (let i = 1; i < 5; i++) assert.ok(Math.abs(axis.ticks[i] - axis.ticks[i - 1] - step) < 1e-7)
  }
  for (let low = 0; low <= 100; low++) for (let high = low; high <= 100; high++) check(low, high, true)
  for (const [l, h] of [
    [0, 0],
    [10000, 10000],
    [9999.999999, 10000],
    [0.000001, 0.000002],
    [10001.25, 10018.12],
    [0, 1000000],
  ])
    check(l, h, false)
})
