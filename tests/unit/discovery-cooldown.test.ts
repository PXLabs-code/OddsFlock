import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Database, Statement } from '@/database/store'
import { validSnapshot } from '@/features/leaderboard/integrity'
import { SnapshotStore } from '@/services/cache/store'
import type { Board } from '@/types/model'
import { activity, history, page, user } from '../audit/fixtures.mjs'

function database(t: TestContext) {
  const sqlite = new DatabaseSync(':memory:')
  sqlite.exec(readFileSync('drizzle/0003_discovery_cache.sql', 'utf8'))
  t.after(() => sqlite.close())
  const db: Database = {
    prepare(sql) {
      const query = sqlite.prepare(sql)
      let params: (string | number)[] = []
      const statement: Statement = {
        bind(...values) {
          params = values
          return statement
        },
        async first<T>() {
          return (query.get(...params) as T) ?? null
        },
        async all<T>() {
          return { results: query.all(...params) as T[] }
        },
      }
      return statement
    },
    batch: (statements) => Promise.all(statements.map((s) => s.all())),
  }
  return db
}

const key = 'board:wallet:day'
const quota = 'cooldown:polymarket'
const limit = (delay: string) => new Response(null, { status: 429, headers: { 'Retry-After': delay } })

test('wallet candidate batches preserve proofs across source cooldowns', async (t) => {
  let now = 1_800_000_300_000
  const advance = (seconds: number) => (now += seconds * 1000)
  const hour = () => Math.floor(now / 3600000) * 3600
  t.mock.method(Date, 'now', () => now)
  // PublicReads captures its clock at import. No real traffic, even for unknown paths.
  const { boardSnapshot } = await import('@/features/leaderboard/snapshots')
  let db: Database
  let store: SnapshotStore
  const read = () => boardSnapshot({ db }, 'wallet', 'day')
  const draft = async () =>
    JSON.parse((await store.get(key)).work) as {
      board: Board
      queue: number[]
      retries: number[]
      width?: number
      attempts: number
    }
  let served = 0
  const started: string[] = []
  const warnings: unknown[][] = []
  t.mock.method(console, 'warn', (...args: unknown[]) => warnings.push(args))
  let intercept: (url: URL) => Response | Promise<Response> | undefined = () => undefined
  // Delay the last position responses until all six are in flight. A 429
  // otherwise correctly stops peers before their last request goes out.
  let rendezvous: (() => Promise<void>) | undefined
  t.beforeEach((ctx) => {
    now = Math.floor(now / 1000) * 1000 + 3600000
    db = database(ctx)
    store = new SnapshotStore(db)
    served = 0
    started.length = 0
    intercept = () => undefined
    rendezvous = undefined
  })
  function synchronize() {
    let remaining = 6
    const gate = Promise.withResolvers<void>()
    rendezvous = () => {
      if (--remaining === 0) {
        rendezvous = undefined
        gate.resolve()
      }
      return gate.promise
    }
  }
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    const q = url.searchParams
    const who = q.get('user')
    if (q.get('status') === 'OPEN' && rendezvous) await rendezvous()
    if (url.pathname === '/v2/activity' && q.get('sort_direction') === 'DESC') started.push(who!)
    const fault = intercept(url)
    if (fault) return fault
    if (url.pathname === '/v2/leaderboard') {
      served++
      return Response.json(
        page(
          Array.from({ length: 200 }, (_, i) => ({
            user_id: user(i + 1),
            rank: i + 1,
            pnl: 200 - i,
          })),
        ),
      )
    }
    if (url.pathname === '/v2/activity') return Response.json(page([activity(who, hour())]))
    if (url.pathname === '/v2/user-pnl')
      return Response.json(
        history(who, [
          [hour() - 86400, 0],
          [hour(), 1],
        ]),
      )
    if (url.pathname === '/v2/positions') return Response.json(page([]))
    throw Error('UNEXPECTED_FETCH')
  })

  await t.test(
    'three late 429s keep three proofs, preserve order and share the longest delay',
    async () => {
      const first = await read()
      assert(first.updating && !first.value?.rows.length)
      const before = await store.get(key)
      const original = await draft()
      const blocked = original.queue.slice(3, 6).map((i) => user(i + 1))
      synchronize()
      intercept = ({ searchParams: q }) => {
        if (q.get('status') !== 'OPEN') return
        const i = blocked.indexOf(q.get('user')!)
        if (i >= 0) return limit(['4', new Date(now + 31000).toUTCString(), '18'][i])
      }
      const partial = await read()
      assert.equal(partial.retry, 31)
      assert.ok(partial.stale && !partial.updating)
      const progress = await draft()
      assert.deepEqual(progress.queue, original.queue.slice(3))
      assert.deepEqual(progress.retries, [])
      assert.equal(progress.width, 3)
      assert.equal(progress.board.rows.filter((r) => r.proof).length, 3)
      const saved = await store.get(key)
      assert.equal(saved.payload, before.payload)
      assert.equal(saved.expires, before.expires)
      assert.equal((await store.get(quota)).retry_at, now / 1000 + 31)
      advance(30)
      assert.equal((await boardSnapshot({ db }, 'wallet', 'month')).retry, 1)
      assert.equal((await read()).retry, 1)
      assert.equal(served, 1)
      assert.equal(started.length, 6)
      advance(1)
      intercept = () => undefined
      assert.equal((await read()).updating, true)
      assert.equal((await draft()).width, 4)
      assert.equal((await draft()).board.rows.filter((r) => r.proof).length, 6)
      assert.equal(served, 1)
    },
  )

  await t.test('the 100th proof commits alongside two 429s and protects the next hour', async () => {
    await read()
    let pending = await draft()
    for (let n = 0; n < 16; n++) {
      advance(12)
      assert.ok((await read()).updating)
      pending = await draft()
    }
    const count = pending.board.rows.filter((r) => r.proof).length
    const needed = 100 - count
    assert.equal(needed, 4)
    const block = pending.queue.slice(needed, 6).map((i) => user(i + 1))
    synchronize()
    intercept = ({ searchParams: q }) =>
      q.get('status') === 'OPEN' && block.includes(q.get('user')!) ? limit('11') : undefined
    advance(12)
    const complete = await read()
    assert.ok(complete.value && !complete.stale && !complete.updating)
    assert.equal(complete.value.rows.length, 100)
    assert.ok(await validSnapshot(complete.value, 'wallet', 'day'))
    const previous = await store.get(key)
    assert.equal(previous.work, '')
    assert.equal((await store.get(quota)).retry_at, now / 1000 + 11)
    advance(3600)
    assert.ok((await read()).updating)
    assert.equal((await store.get(key)).payload, previous.payload)
    const next = await draft()
    assert.equal(next.board.cutoff, hour())
    assert.equal(next.board.rows.filter((r) => r.proof).length, 0)
    intercept = () => limit('7')
    for (const [size, width] of [
      [6, 3],
      [3, 1],
      [1, 1],
    ]) {
      const n = started.length
      const failed = await read()
      assert.equal(failed.retry, 7)
      assert.equal(failed.value?.snapshot, complete.value.snapshot)
      assert.ok(failed.stale && !failed.updating)
      assert.equal(started.length - n, size)
      const state = await draft()
      assert.equal(state.width, width)
      assert.deepEqual(state.queue, next.queue)
      assert.deepEqual(state.retries, [])
      assert.equal(state.attempts, 0)
      assert.equal((await store.get(key)).expires, previous.expires)
      advance(7)
    }
    intercept = () => undefined
    for (const size of [1, 2, 3, 4, 5, 6]) {
      const n = started.length
      const recovering = await read()
      assert.ok(recovering.stale && recovering.updating)
      assert.equal(recovering.value?.snapshot, complete.value.snapshot)
      assert.equal(started.length - n, size)
      advance(12)
    }
    assert.equal(served, 2)
  })

  await t.test('timeout, 500 and bad data cannot masquerade as a rate limit', async () => {
    await read()
    const { queue } = await draft()
    const expected = queue.slice(0, 6).map((i) => user(i + 1))
    intercept = ({ searchParams: q }) => {
      switch (expected.indexOf(q.get('user')!)) {
        case 0:
          throw Error('READ_TIMEOUT')
        case 1:
          return new Response(null, { status: 500 })
        case 2:
          return Response.json({ data: 'invalid' })
        default:
          return limit('8')
      }
    }
    assert.equal((await read()).retry, 8)
    const state = await draft()
    assert.deepEqual(state.retries, queue.slice(0, 2))
    assert.deepEqual(state.queue, queue.slice(3))
    assert.equal(state.board.rows[queue[2]].reason, '字段或归属无法核对')
    advance(3600)
    intercept = () => undefined
    await read()
    const next = await draft()
    assert.equal(next.queue.length, 194)
    assert.equal(next.board.rows.filter((r) => r.proof?.cutoff === hour()).length, 6)
    assert.deepEqual(next.retries, [])
    assert.equal(next.board.cutoff, hour())
    assert.equal(next.width, undefined)
    assert.equal(served, 2)
  })

  await t.test('the local ten-second quota defers work without a failed candidate pass', async () => {
    // Hold time fixed until PublicReads exhausts its sliding window.
    let result = await read()
    for (let n = 0; !result.retry && n < 6; n++) result = await read()
    assert.equal(result.retry, 10)
    const before = await draft()
    assert.deepEqual(before.retries, [])
    assert.equal(before.attempts, 0)
    assert.equal(before.board.rows.filter((r) => r.proof).length, 30)
    const calls = started.length
    advance(9)
    assert.equal((await read()).retry, 1)
    assert.equal(started.length, calls)
    advance(1)
    assert.ok((await read()).updating)
    assert.equal((await draft()).board.rows.filter((r) => r.proof).length, 33)
  })

  await t.test(
    'a full batch of genuine failures backs off and retains the last published board',
    async () => {
      await read()
      const prior = await store.get(key)
      intercept = () => {
        throw Error('READ_TIMEOUT')
      }
      for (const delay of [3, 12, 60]) {
        const before = await draft()
        const failure = await read()
        const after = await draft()
        assert.deepEqual(after.retries, [...before.retries, ...before.queue.slice(0, 6)])
        assert.equal(failure.retry, delay)
        assert.ok(failure.stale && !failure.updating)
        assert.equal((await store.get(key)).payload, prior.payload)
        assert.equal((await store.get(key)).expires, prior.expires)
        advance(delay)
      }
    },
  )

  await t.test(
    'three list cooldowns do not turn the first timeout into a 180-second outage',
    async () => {
      intercept = () => limit('7')
      for (let n = 0; n < 3; n++) {
        assert.equal((await read()).retry, 7)
        assert.equal((await store.get(key)).failures, 0)
        advance(7)
      }
      intercept = () => {
        throw Error('READ_TIMEOUT')
      }
      assert.equal((await read()).retry, 3)
      assert.equal((await store.get(key)).failures, 1)
    },
  )

  await t.test('the first 429 locks the source while five requests are still in flight', async () => {
    await read()
    const gate = Promise.withResolvers<void>()
    const launched = Promise.withResolvers<void>()
    intercept = () => {
      if (started.length === 1) {
        launched.resolve()
        return limit('7')
      }
      return gate.promise.then(() => limit('4'))
    }
    const batch = read()
    try {
      await launched.promise
      await new Promise<void>((resolve) => setImmediate(resolve))
      assert.equal(started.length, 6)
      assert.ok((await store.get(key)).lease > now / 1000)
      const peer = new SnapshotStore(db)
      assert.equal((await peer.get(quota)).retry_at, now / 1000 + 7)
      assert.equal(await peer.claim('board:wallet:week', now / 1000, 'peer', 0), false)
      assert.equal(await peer.claim('board:agent:30d', now / 1000, 'independent', 0), true)
    } finally {
      gate.resolve()
      await batch
    }
    assert.equal((await store.get(quota)).retry_at, now / 1000 + 7)
    assert.deepEqual((await draft()).retries, [])
  })

  await t.test('the six read slots and 64 waiters defer new candidates without losing any', async () => {
    await read()
    const before = await draft()
    const { positions } = await import('@/services/markets/sources')
    const gate = Promise.withResolvers<void>()
    intercept = () => gate.promise.then(() => Response.json(page([])))
    const busy = Array.from({ length: 70 }, (_, i) => positions(user(1000 + i)))
    try {
      const pending = await read()
      assert.equal(pending.retry, 3)
      assert.equal((await store.get(key)).failures, 0)
      const after = await draft()
      assert.deepEqual(after.retries, [])
      assert.deepEqual(after.queue, before.queue)
      assert.equal(started.length, 0)
    } finally {
      gate.resolve()
      await Promise.all(busy)
    }
  })

  await t.test('a truncated queue cannot certify unprocessed rows as a finished board', async () => {
    await read()
    const original = await draft()
    await db
      .prepare('UPDATE discovery_cache SET work=? WHERE cache_key=?')
      .bind(JSON.stringify({ ...original, queue: original.queue.slice(0, 1) }), key)
      .all()
    const result = await read()
    assert.ok(result.updating && result.stale)
    const restored = await draft()
    assert.deepEqual(restored.queue, original.queue.slice(6))
    assert.equal(restored.board.rows.filter((r) => r.proof).length, 6)
    const { discover } = await import('@/features/leaderboard/api')
    const preload = await discover(
      new Request('http://localhost/api/v4/discover/?action=preload', {
        headers: { 'X-OddsFlock': 'discover' },
      }),
      { db },
    )
    const [board] = await preload.json()
    assert.ok(board.stale)
    assert.equal(board.excluded['尚未核验'], 194)
    assert.equal(board.excluded['读取未完成'], undefined)
  })

  await t.test('a delayed agent feed may revise the same second but cannot rewind it', async () => {
    const load = () => boardSnapshot({ db }, 'agent', '7d')
    const at = now - 60000
    let lag = 0
    let pnl = 2
    intercept = () =>
      Response.json({
        updatedAt: new Date(at - lag).toISOString(),
        agentType: 'polystrat',
        rankBy: 'pnl',
        window: '7d',
        totalRanked: 1,
        agents: [
          {
            name: 'sample',
            address: user(77),
            rank: 1,
            pnl,
            roi: 0.2,
            accuracy: null,
            trades: 1,
            volume: 10,
          },
        ],
      })
    const original = await load()
    assert.ok(original.value && !original.stale)
    advance(901)
    lag = 10000
    pnl = 4
    const old = await load()
    assert.equal(old.retry, 3)
    assert.ok(old.stale)
    assert.equal(old.value?.snapshot, original.value.snapshot)
    const stored = await store.get('board:agent:7d')
    assert.equal(stored.expires, at / 1000 + 21600)
    assert.equal(stored.payload, JSON.stringify(original.value))
    advance(31)
    lag = 0
    const revision = await load()
    assert.ok(revision.value && !revision.stale)
    assert.equal(revision.value.at, original.value.at)
    assert.equal(revision.value.rows[0].pnl, 4)
    assert.notEqual(revision.value.snapshot, original.value.snapshot)
  })

  await t.test('candidate-list 429s defer without shortening a concurrent shared cooldown', async () => {
    advance(0.75)
    const load = () => boardSnapshot({ db }, 'wallet', 'week')
    let requests = 0
    intercept = () => {
      requests++
      return limit('5')
    }
    const initial = await load()
    assert.equal(initial.retry, 6) // fractional Unix time rounds the D1 deadline up
    assert.ok(initial.stale && !initial.value)
    // Another isolate can subsequently observe a longer Retry-After.
    await db
      .prepare('UPDATE discovery_cache SET retry_at=retry_at+20 WHERE cache_key=?')
      .bind(quota)
      .all()
    assert.equal((await load()).retry, 26)
    advance(25)
    assert.equal((await load()).retry, 1)
    assert.equal(requests, 1)
    for (let i = 0; i < 3; i++) {
      advance(i ? 6 : 1)
      assert.equal((await load()).retry, 6)
    }
    assert.equal(requests, 4)
    advance(6)
    intercept = () => limit('invalid')
    assert.equal((await load()).retry, 16)
  })
  await t.test('invalid persisted widths cannot expand or suppress the next group', async () => {
    await read()
    const previous = await draft()
    for (const width of [0, 7, 1.5, '6']) {
      await db
        .prepare('UPDATE discovery_cache SET work=? WHERE cache_key=?')
        .bind(JSON.stringify({ ...previous, width }), key)
        .all()
      assert.ok((await read()).updating)
      const next = await draft()
      assert.equal(next.width, undefined)
      assert.deepEqual(next.queue, previous.queue.slice(6))
      assert.equal(next.board.rows.filter((r) => r.proof).length, 6)
    }
  })
  assert.ok(
    warnings.every(
      ([message, code, ...rest]) =>
        message === 'Discovery upstream HTTP' && (code === 429 || code === 500) && !rest.length,
    ),
  )
})
