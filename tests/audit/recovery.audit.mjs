import assert from 'node:assert/strict'
import test from 'node:test'
import { openStore } from '../../scripts/vps.mjs'
import { account, activity, depth, intercept, lot, page, strategy } from './fixtures.mjs'
import { tick } from '../../src/features/portfolio/account-api.ts'
import { scan } from '../../src/features/copy-trading/execution.ts'

test('T12: resume a 1,051-fill buy/sell tape after restart using the original inventory', async (t) => {
  const start = 1800000000
  let now = start
  t.mock.method(Date, 'now', () => now * 1000)
  const p = strategy(133, start - 1800)
  const a = account(p)
  a.lots.push(lot(p, '1', 100))
  a.cash -= 50e6
  const source = Array.from({ length: 1051 }, (_, i) =>
    activity(p.target.address, start - 5 - i, i === 1050 ? 'SELL' : 'BUY'),
  )
  const cursors = [],
    through = []
  let inventories = 0
  intercept(t, (url) => {
    if (url.pathname === '/v2/positions') {
      inventories++
      return page([
        { proxy_wallet: p.target.address, token_id: '1', current_size: now === start ? 21080 : 21180 },
      ])
    }
    if (url.host === 'clob.polymarket.com') return [depth()]
    if (url.pathname === '/v2/activity') {
      const lower = Number(url.searchParams.get('start'))
      const upper = Number(url.searchParams.get('end'))
      const offset = Number(url.searchParams.get('cursor') ?? 0)
      const records = source.filter((x) => x.timestamp >= lower && x.timestamp <= upper)
      cursors.push(offset)
      through.push(upper)
      return page(
        records.slice(offset, offset + 100),
        records.length > offset + 100 ? String(offset + 100) : null,
      )
    }
  })
  const db = openStore(':memory:')
  t.after(() => db.close())
  await db
    .prepare('INSERT INTO paper_accounts(owner,email_tag,created,due,portfolio) VALUES(?,?,1,1,?)')
    .bind('owner', 'tag', JSON.stringify(a))
    .all()
  async function read() {
    const stored = await db
      .prepare('SELECT revision,portfolio,lease,failures FROM paper_accounts')
      .first()
    assert.equal(stored.lease, 0)
    assert.equal(stored.failures, 0)
    const history = (
      await db.prepare('SELECT entries FROM paper_history ORDER BY id').all()
    ).results.flatMap((r) => JSON.parse(r.entries))
    return { ...JSON.parse(stored.portfolio), revision: stored.revision, history }
  }
  await tick(db)
  const first = await read()
  assert.ok(first.plans[0].backlog?.length > 0)
  assert.equal(first.plans[0].checked, p.checked)
  assert.equal(first.cash, a.cash)
  assert.equal(first.history.length, 0)
  assert.equal(first.lots[0].shares, 100e6)
  assert.deepEqual(
    cursors,
    Array.from({ length: 10 }, (_, i) => i * 100),
  )
  // Every subsequent tick reads a fresh account instance from persisted JSON.
  now += 60
  await tick(db)
  const second = await read()
  assert.equal(cursors.at(-1), 1000)
  assert.equal(inventories, 1)
  assert.equal(
    through.every((at) => at === start),
    true,
  )
  assert.equal(second.plans[0].backlog, undefined)
  assert.equal(second.plans[0].checked, start)
  assert.equal(second.plans[0].warning, undefined)
  assert.deepEqual(
    second.history.map((x) => [x.action, x.shares, x.amount, x.basis, x.cashAfter]),
    [
      ['跟随卖出', 20e6, 8e6, 10e6, 958e6],
      ['跟随买入', 50e6, 25e6, 25e6, 933e6],
    ],
  )
  assert.deepEqual(
    [second.cash, second.realized, second.lots[0].shares, second.lots[0].cost],
    [933e6, -2e6, 130e6, 65e6],
  )
  now += 60
  await tick(db)
  const third = await read()
  assert.deepEqual(third.history, second.history)
  assert.equal(third.cash, second.cash)
  assert.equal(third.plans[0].checked, now)
})
test('T13: corrupt staged content restarts at the uncommitted lower bound and never invents a fill', async (t) => {
  const at = Math.floor(Date.now() / 1000)
  const p = strategy(310, at - 90)
  p.backlog = 'invalid'
  const a = account(p)
  const reads = []
  intercept(t, (url) => {
    if (url.pathname !== '/v2/activity') throw Error('unexpected')
    reads.push([url.searchParams.get('cursor'), Number(url.searchParams.get('start'))])
    return page([])
  })
  assert.deepEqual(await scan(a), [])
  assert.deepEqual(reads, [[null, at - 90]])
  assert.equal(p.backlog, undefined)
  assert.equal(a.cash, a.capital)
})
test('T14: a late claimant cannot release another lease or commit a stale fill', async (t) => {
  const at = 1800000500
  let now = at
  t.mock.method(Date, 'now', () => now * 1000)
  const p = strategy(135, at - 100)
  const db = openStore(':memory:')
  t.after(() => db.close())
  const original = JSON.stringify(account(p))
  await db
    .prepare('INSERT INTO paper_accounts(owner,email_tag,created,due,portfolio) VALUES(?,?,1,1,?)')
    .bind('owner', 'tag', original)
    .all()
  const processing = Promise.withResolvers(),
    finish = Promise.withResolvers()
  intercept(t, async (url) => {
    if (url.pathname === '/v2/activity') return page([activity(p.target.address, at - 1)])
    if (url.host === 'clob.polymarket.com') {
      processing.resolve()
      await finish.promise
      return [depth()]
    }
  })
  const stale = tick(db)
  await processing.promise
  now += 91
  await db
    .prepare('UPDATE paper_accounts SET lease=? WHERE lease<=?')
    .bind(now + 90, now)
    .all()
  finish.resolve()
  await stale
  const row = await db.prepare('SELECT * FROM paper_accounts').first()
  assert.equal(row.lease, now + 90)
  assert.equal(row.portfolio, original)
  assert.equal(row.revision, 0)
  assert.equal(row.failures, 0)
  assert.equal((await db.prepare('SELECT count(*) AS n FROM paper_history').first()).n, 0)
})
