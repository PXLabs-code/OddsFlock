import assert from 'node:assert/strict'
import test from 'node:test'
import { openStore } from '../../scripts/vps.mjs'
import { cached } from '../../src/services/cache/store.ts'
import { activity, history, intercept, page, position, user } from './fixtures.mjs'

test('R5: completing a pre-hour draft after HH:04 must not freeze the earlier cutoff for another hour', async (t) => {
  const hour = Math.floor(Date.now() / 3600000) * 3600
  let now = hour - 20
  t.mock.method(Date, 'now', () => now * 1000)
  // PublicReads captures its clock in the constructor. Import after setting the test clock.
  const { boardSnapshot } = await import('../../src/features/leaderboard/snapshots.ts')
  const db = openStore(':memory:')
  t.after(() => db.close())
  intercept(t, (url) => {
    const who = url.searchParams.get('user')
    if (url.pathname === '/v2/activity') return page([activity(who, hour - 7200)])
    if (url.pathname === '/v2/leaderboard')
      return page(
        [1, 2, 3, 4].map((rank) => ({ user_id: user(30 + rank), rank, pnl: 5, user_name: 'Test' })),
      )
    if (url.pathname === '/v2/positions')
      return page(url.searchParams.get('status') === 'OPEN' ? [] : [position(who, hour - 7200)])
    if (url.pathname === '/v2/user-pnl')
      return history(who, [
        [hour - 90000, 1],
        [hour - 86400, 2],
        [hour - 3600, 11],
        ...(now > hour ? [[hour, 22]] : []),
      ])
  })
  const read = () => boardSnapshot({ db }, 'wallet', 'day')
  const first = await read()
  assert.ok(!first.value && first.updating)
  now = hour + 300
  await read()
  now = hour + 600
  const last = await read()
  const gate = await db
    .prepare("SELECT retry_at FROM discovery_cache WHERE cache_key='board:wallet:day'")
    .first()
  const cutoff = Math.floor(last.value?.at / 3600) * 3600
  console.log('R5', {
    cutoffLag: hour - cutoff,
    nextEligible: gate.retry_at - hour,
    oldPnl: last.value?.rows[0]?.pnl,
    stale: last.stale,
  })
  assert.ok(
    !last.value || last.stale || last.updating || (cutoff === hour && last.value.rows[0].pnl === 20),
    'Prior cutoff served as fresh at HH:10 and locked until ' +
      (gate.retry_at - hour) +
      's after the hour',
  )
})

test('R6: a throttled source must not stop an independent healthy leaderboard from refreshing', async (t) => {
  const db = openStore(':memory:')
  t.after(() => db.close())
  const read = (source, loader, cooldown) =>
    cached({ db }, 'board:' + source, 300, 1200, loader, cooldown)
  const failed = await read(
    'wallet:week',
    async () => ({ retry: true }),
    () => 60,
  )
  assert.ok(failed.stale)
  let called = 0
  const next = await read(
    'agent:30d',
    async () => {
      called++
      return { data: { valid: true } }
    },
    () => 0,
  )
  assert.equal(called, 1, 'Cooldown for one source prevented even calling the other source')
  assert.equal(next.value.valid, true)
})

test('R7: even after a six-hour outage no expired payload may be served, and successful retry restores reads', async (t) => {
  const db = openStore(':memory:')
  t.after(() => db.close())
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  let counter = 0
  let fail = false
  const get = () =>
    cached(
      { db },
      'board:wallet:month',
      900,
      21600,
      async () => {
        if (fail) throw Error('test outage')
        return { data: { edition: ++counter } }
      },
      () => 0,
    )
  assert.equal((await get()).value.edition, 1)
  fail = true
  now += 21599000
  const backup = await get()
  assert.equal(backup.value.edition, 1)
  assert.equal(backup.stale, true)
  now += 1000
  assert.equal((await get()).value, undefined)
  now += 3000
  assert.equal((await get()).value, undefined)
  now += 14000
  fail = false
  const restored = await get()
  assert.equal(restored.stale, false)
  assert.equal(restored.value.edition, 2)
})

test('R13: damaged snapshots fail closed, rebuild once and respect source cooldown', async (t) => {
  const db = openStore(':memory:')
  t.after(() => db.close())
  let now = 1700000000
  t.mock.method(Date, 'now', () => now * 1000)
  const key = 'board:wallet:day'
  let calls = 0,
    fail = false
  const drafts = []
  const get = () =>
    cached(
      { db },
      key,
      300,
      600,
      async (work) => {
        calls++
        drafts.push(work)
        return fail ? { retry: true } : { data: { version: calls } }
      },
      () => (fail ? 60 : 0),
      (data) => data.version > 0,
    )
  assert.equal((await get()).value.version, 1)
  const corrupt = (payload) =>
    db
      .prepare("UPDATE discovery_cache SET payload=?,work='broken' WHERE cache_key=?")
      .bind(payload, key)
      .all()
  for (const payload of ['{', 'null', '{}']) {
    await corrupt(payload)
    const before = calls
    assert.equal((await get()).value.version, before + 1)
    assert.equal((await get()).value.version, calls)
    assert.equal(calls, before + 1)
  }
  await corrupt('{')
  fail = true
  const failed = await get()
  assert.equal(failed.retry, 60)
  assert.equal(failed.value, undefined)
  now += 59
  fail = false
  assert.equal((await get()).value, undefined)
  assert.equal(calls, 5)
  now++
  assert.equal((await get()).value.version, 6)
  assert.deepEqual(drafts, Array(6).fill(''))
})
