import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Account } from '@/features/copy-trading/engine'
import { adapter, migrate } from '../../scripts/mac/database'
import { enroll } from '../../scripts/mac/enroll'
import { activate, duration } from '../../scripts/mac/observation'

const targets = Array.from({ length: 10 }, (_, i) => '0x' + (i + 1).toString(16).padStart(40, '0'))
function fixture(t: TestContext) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  migrate(sql)
  const db = adapter(sql)
  const network = t.mock.method(globalThis, 'fetch', () => {
    throw Error('Unexpected network access')
  })
  let logs = 0
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    t.mock.method(console, level, () => logs++)
  t.after(() => {
    assert.equal(network.mock.callCount(), 0)
    assert.equal(logs, 0)
  })
  const count = (table: string) => sql.prepare('SELECT count(*) AS n FROM ' + table).get()!.n
  return { sql, db, count }
}

test('Mac enrollment requires ten distinct valid addresses and a private empty account store', async (t) => {
  const { db, sql, count } = fixture(t)
  for (const invalid of [
    targets.slice(1),
    [...targets, targets[0]],
    [targets[1], ...targets.slice(1)],
    ['0x' + '0'.repeat(40), ...targets.slice(1)],
    ['invalid', ...targets.slice(1)],
  ])
    await assert.rejects(enroll(db, invalid), /MAC_ENROLL_TARGETS/)
  sql.exec('ALTER TABLE mac_migrations RENAME TO other')
  await assert.rejects(enroll(db, targets), /MAC_ENROLL_DATABASE/)
  assert.equal(count('paper_accounts'), 0)
  assert.equal(count('paper_test_events'), 0)
})

test('an interrupted setup logs out every ready owner, starts no plans and cannot be resumed', async (t) => {
  const { db, sql, count } = fixture(t)
  await assert.rejects(
    enroll(db, targets, (slot) => {
      if (slot === 3) throw Error('private failure detail')
    }),
    { message: 'MAC_ENROLL_FAILED' },
  )
  assert.equal(count('paper_accounts'), 3)
  assert.equal(count('paper_sessions'), 0)
  assert.equal(count('paper_test_events'), 6)
  assert.equal(
    sql.prepare('SELECT count(*) AS n FROM paper_accounts WHERE revision=0 AND due=0').get()?.n,
    3,
  )
  await assert.rejects(enroll(db, targets), /MAC_ENROLL_DATABASE/)
  assert.equal(count('paper_accounts'), 3)
})

test('Mac password enrollment respects one peer, starts 200 balanced plans and revokes all sessions', async (t) => {
  const { db, sql, count } = fixture(t)
  // Only the test clock advances. Password derivation, throttling, cookies,
  // transactions and all account operations use the unmodified production API.
  let now = 1_800_000_000_000
  const waits: number[] = []
  t.mock.method(Date, 'now', () => now)
  t.mock.method(globalThis, 'setTimeout', (resume: () => void, ms: number) => {
    waits.push(ms)
    now += ms
    queueMicrotask(resume)
  })
  const ready: number[] = []
  const configured = sql.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='FOLLOW'")
  const peer = sql.prepare(
    "SELECT count(*) AS n, sum(hits) AS logins FROM paper_mail_limits WHERE bucket LIKE 'pw-peer:%'",
  )
  const wallets = [...targets]
  await enroll(db, wallets, (slot) => {
    ready.push(slot)
    assert.equal(configured.get()?.n, 0)
    assert.equal(count('paper_sessions'), slot)
    assert.deepEqual({ ...peer.get() }, { n: 1, logins: ((slot - 1) % 30) + 1 })
    if (slot === 1) wallets.reverse()
  })
  assert.deepEqual(
    ready,
    Array.from({ length: 100 }, (_, i) => i + 1),
  )
  assert.deepEqual(waits, [60_000, 60_000, 60_000])
  assert.equal(count('paper_sessions'), 0)
  assert.equal(count('paper_password_grants'), 0)
  assert.equal(count('paper_verification'), 0)
  assert.equal(count('paper_history'), 0)
  assert.equal(count('paper_passwords'), 100)
  assert.equal(count('paper_test_events'), 400)
  assert.equal(configured.get()?.n, 200)
  const accounts = sql
    .prepare(
      `SELECT t.slot,a.portfolio,a.due FROM paper_test_accounts t
      JOIN paper_accounts a USING(owner) JOIN paper_passwords p USING(owner)
      WHERE a.revision=2 AND a.lease=0 AND a.failures=0 AND p.iterations=100000 ORDER BY t.slot`,
    )
    .all()
  assert.equal(accounts.length, 100)
  for (const [i, row] of accounts.entries()) {
    assert.equal(row.slot, i + 1)
    assert.equal(row.due, now / 1000 + 20)
    const a: Account = JSON.parse(String(row.portfolio))
    assert.equal(a.capital, 1000e6)
    assert.equal(a.cash, 1000e6)
    assert.equal(a.limit, 250e6)
    assert.equal(a.plans.length, 2)
    assert.equal(a.plans[0].activityVersion, 'public-activity-v1')
    assert.equal(a.plans[0].target.address, targets[i % 10])
    assert.equal(a.plans[1].signalVersion, 'orders-v1')
    assert.equal(a.plans[1].target.address, targets[(i + 1) % 10])
    for (const plan of a.plans) {
      assert.equal(plan.since, now / 1000)
      assert.equal(plan.paused, false)
      assert.deepEqual(plan.rules, {
        mode: 'fixed',
        capital: 1000,
        value: 25,
        cap: 50,
        limit: 250,
        sync: true,
        stop: 0,
        take: 0,
      })
    }
  }
})

test('activation uses the strategy start even when commits cross a second boundary', async (t) => {
  const { db, sql } = fixture(t)
  let now = 1_800_000_000_000
  let ticks = 0
  t.mock.method(Date, 'now', () => {
    if (ticks > 0) {
      ticks--
      now += 1000
    }
    return now
  })
  t.mock.method(globalThis, 'setTimeout', (resume: () => void, ms: number) => {
    assert.equal(ms, 60000)
    now += ms
    queueMicrotask(resume)
  })
  await enroll(db, targets, (slot) => {
    if (slot === 100) ticks = 30
  })
  const first = sql
    .prepare(
      `SELECT min(recorded) AS receipt,
    min(json_extract(payload,'$.plans[0].since')) AS since
    FROM paper_test_events WHERE kind='FOLLOW'`,
    )
    .get()!
  assert(Number(first.receipt) > Number(first.since))
  const run = activate(sql, targets)
  assert.equal(run.started, first.since)
  assert.equal(run.ends, Number(first.since) + duration)
})
