// Real account handlers and scan scheduling. Each test owns an in-memory SQLite
// database, synthetic sessions, a controlled clock and a closed network fixture.
import assert from 'node:assert/strict'
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import type { Database, Statement } from '@/database/store'
import { blankAccount, type RecordLine, type Summary } from '@/features/copy-trading/engine'
import type { ScanTrace } from '@/features/copy-trading/execution'
import { accountApi, tick } from '@/features/portfolio/account-api'
import { SnapshotStore } from '@/services/cache/store'
import { defaults, key } from '@/types/model'
import { applied, checkMigration } from '../../scripts/release-inputs.mjs'
import { addr, id } from './reconciliation-fixture'

const origin = 'https://account.invalid'
const activity = 'public-activity-v1'
const orders = 'orders-v1'
const wallet = (n: number) => ({ source: 'wallet' as const, address: addr(n), name: 'Fixture ' + n })
const rules = { ...defaults('wallet'), stop: 0, take: 0, limit: 500 }
const read = { action: 'test-log', after: 0, historyAfter: 0 }
const stop = { action: 'test-stop' }
type Log = {
  events: {
    kind: string
    id: number
    recorded: number
    payload: {
      traces?: ScanTrace[]
      claim?: object
      pulseId?: string
      lease?: number
      recoveredLease?: number
      cadenceSeconds?: number
      cooldownDue?: number
      batch?: number
      pool?: number
      reads?: {
        activity: { requests: number; sharedOk: number }
        books: { requests: number; sharedOk: number }
      }
      reason?: string
      retryAt?: number
      address?: string
      revision?: number
      plans?: { feed: string }[]
    }
  }[]
  progress: {
    slot: number
    revision: number
    due: number
    lease: number
    failures: number
    stopped: boolean
    cash: number
    cost: number
    plans: { feed: string; checked: number; warning: boolean }[]
  }
  history: { id: number; recorded: number; entries: RecordLine[] }[]
}

// D1 batches commit all statements together. Execute each statement synchronously
// in a single SQLite transaction, including the conditional receipt inserts.
function adapter(sql: DatabaseSync): Database {
  type Native = Statement & { execute(): { results: unknown[] } }
  function prepare(text: string, params: (string | number)[] = []): Native {
    const query = sql.prepare(text)
    const execute = () => ({ results: query.all(...params) })
    return {
      bind: (...values) => prepare(text, values),
      async first<T>() {
        return (execute().results[0] as T) ?? null
      },
      async all<T>() {
        return { results: execute().results as T[] }
      },
      execute,
    }
  }
  return {
    prepare,
    async batch(statements) {
      sql.exec('BEGIN IMMEDIATE')
      try {
        const results = statements.map((statement) => (statement as Native).execute())
        sql.exec('COMMIT')
        return results
      } catch (error) {
        sql.exec('ROLLBACK')
        throw error
      }
    },
  }
}

function fixture(t: TestContext, upstreamWarnings?: unknown[][]) {
  const sql = new DatabaseSync(':memory:')
  t.after(() => sql.close())
  sql.exec('PRAGMA foreign_keys=ON')
  for (const [index, [name]] of applied.entries()) {
    const path = 'drizzle/' + name + '.sql'
    const bytes = readFileSync(path)
    checkMigration(index, path, bytes)
    sql.exec(bytes.toString())
  }
  const env = { DB: adapter(sql), ODDSFLOCK_PASSWORD_PEPPER: randomBytes(32).toString('hex') }
  let now = Math.floor(Date.now() / 1000)
  t.mock.method(Date, 'now', () => now * 1000)
  // The public clock may report only aggregate counters for incomplete scans.
  t.mock.method(console, 'warn', (...args: unknown[]) => {
    if (upstreamWarnings && args[0] === 'Discovery upstream HTTP') {
      upstreamWarnings.push(args)
      return
    }
    assert.equal(args.length, 2)
    assert.equal(args[0], 'Paper scan incomplete')
    const counters = args[1] as Record<string, number>
    assert.deepEqual(Object.keys(counters).sort(), ['checked', 'delayed', 'failed'])
    assert(Object.values(counters).every(Number.isSafeInteger))
  })
  const network = {
    reads: [] as URL[],
    books: 0,
    buyAt: 0,
    sellAt: 0,
    beforeReply: undefined as ((url: URL) => Promise<Response | void>) | undefined,
  }
  let unexpected = 0
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    if (
      url.origin === 'https://data-api.polymarket.com' &&
      url.pathname === '/v2/activity' &&
      init?.method === 'GET' &&
      init.credentials === 'omit' &&
      url.searchParams.get('type') === 'TRADE'
    ) {
      network.reads.push(url)
      const override = await network.beforeReply?.(url)
      if (override) return override
      const data = network.buyAt
        ? [
            {
              type: 'TRADE',
              side: 'BUY',
              token_id: '1',
              proxy_wallet: url.searchParams.get('user'),
              transaction_hash: id(100),
              condition_id: id(200),
              timestamp: network.buyAt,
              size: 20,
              price: 0.5,
              usdc_size: 10,
              title: 'private-fixture-title',
              outcome: 'yes',
            },
          ]
        : []
      if (network.sellAt && data.length)
        data.unshift({
          ...data[0],
          side: 'SELL',
          transaction_hash: id(101),
          timestamp: network.sellAt,
        })
      return Response.json({ data, pagination: { has_more: false, next_cursor: null } })
    }
    if (
      url.href === 'https://clob.polymarket.com/books' &&
      init?.method === 'POST' &&
      init.credentials === 'omit'
    ) {
      network.books++
      return Response.json([
        {
          asset_id: '1',
          timestamp: now,
          asks: [{ price: '0.50', size: '500' }],
          bids: [{ price: '0.40', size: '500' }],
        },
      ])
    }
    unexpected++
    throw Error('Unexpected outbound request')
  })
  // Scan failures may be converted to warnings. Check the network boundary
  // independently so an unintended request cannot be hidden by that fallback.
  t.after(() => assert.equal(unexpected, 0))

  function session(slot = 0) {
    const owner = (slot ? 'test:' : '') + randomUUID()
    const raw = randomBytes(32).toString('hex')
    const digest = createHash('sha256').update(raw).digest('hex')
    const sessionId = digest.slice(0, 24)
    sql
      .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES(?,?,?,?)')
      .run(owner, randomUUID(), now, JSON.stringify(blankAccount()))
    sql
      .prepare('INSERT INTO paper_sessions(digest,owner,origin,label,expires) VALUES(?,?,?,?,?)')
      .run(digest, owner, origin, 'synthetic-label', now + 7200)
    if (slot)
      sql
        .prepare('INSERT INTO paper_test_accounts(owner,run,slot,created,expires) VALUES(?,?,?,?,?)')
        .run(owner, 'abcdef0123456789', slot, now, now + 3600)
    const call = (input?: object) =>
      accountApi(
        new Request(origin + '/api/paper/', {
          method: input ? 'POST' : 'GET',
          headers: {
            'X-OddsFlock': 'account',
            'Content-Type': 'application/json',
            origin,
            cookie: '__Host-oddsflock=' + raw,
          },
          body: input ? JSON.stringify({ sessionId, ...input }) : undefined,
        }),
        env,
        origin,
      )
    async function ok<T>(input?: object): Promise<T> {
      const res = await call(input)
      assert.equal(res.status, 200)
      assert.match(res.headers.get('cache-control') ?? '', /no-store/)
      return (await res.json()) as T
    }
    const state = () => ok<Summary & { managedTest: boolean }>()
    const log = (after = 0, historyAfter = 0) => ok<Log>({ ...read, after, historyAfter })
    const follow = (revision: number, n: number, feed?: string) => ({
      action: 'follow',
      target: wallet(n),
      rules,
      revision,
      ...(feed && { feed }),
    })
    return { owner, sessionId, call, ok, state, log, follow }
  }
  return {
    sql,
    network,
    session,
    now: () => now,
    advance(seconds = 60) {
      now += seconds
    },
    tick: (wake?: Parameters<typeof tick>[1]) => tick(env.DB, wake),
  }
}

async function denied(pending: Promise<Response>) {
  const response = await pending
  assert(response.status >= 400 && response.status < 500, 'Expected an explicit client rejection')
  const data = await response.json()
  assert.deepEqual(Object.keys(data), ['error'])
}

function kinds(log: Log) {
  return log.events.map((e) => e.kind)
}

function traces(log: Log) {
  const last = log.events.at(-1)!
  assert.equal(last.kind, 'SCANNED')
  const traces = last.payload.traces
  assert(traces)
  assert.equal(traces.length, 2)
  return traces
}

test('ordinary followers stay on verified orders and cannot opt into managed feeds or receipts', async (t) => {
  const f = fixture(t)
  const user = f.session()
  const managed = f.session(1)
  assert.equal((await user.state()).managedTest, false)
  const saved = await user.ok<Summary>(user.follow(0, 11))
  assert.equal(saved.revision, 1)
  assert.equal(saved.account.plans[0].signalVersion, orders)
  assert(!('activityVersion' in saved.account.plans[0]))
  await denied(user.call(user.follow(1, 12, activity)))
  await denied(user.call(read))
  await denied(user.call(stop))
  await denied(user.call({ ...read, sessionId: managed.sessionId }))
  assert.equal((await user.state()).revision, 1)
  f.advance()
  await f.tick()
  assert.equal((await user.state()).revision, 2)
  assert.equal(f.network.reads.length, 0)
  assert.equal(f.network.books, 0)
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM paper_test_events').get()?.n, 0)
})

test('each managed feed has a distinct wallet and rejects duplicate channels or targets', async (t) => {
  const f = fixture(t)
  const a = f.session(2)
  const other = f.session(3)
  assert.equal((await a.state()).managedTest, true)
  await a.ok(a.follow(0, 21))
  await denied(a.call(a.follow(1, 22)))
  await denied(a.call(a.follow(1, 21, activity)))
  const saved = await a.ok<Summary>(a.follow(1, 22, activity))
  await denied(a.call(a.follow(2, 23, activity)))
  const [verified, reference] = saved.account.plans
  assert.equal(saved.revision, 2)
  assert.equal(saved.account.plans.length, 2)
  assert.equal(verified.signalVersion, orders)
  assert(!('activityVersion' in verified))
  assert.equal(reference.activityVersion, activity)
  assert(!('signalVersion' in reference))
  const own = await a.log()
  assert.equal(own.progress.slot, 2)
  assert.equal(own.progress.revision, 2)
  assert.deepEqual(kinds(own), ['FOLLOW', 'FOLLOW'])
  assert.deepEqual(
    own.events.map(({ payload: p }) => [p.address, p.revision, p.plans?.at(-1)?.feed]),
    [
      [addr(21), 1, orders],
      [addr(22), 2, activity],
    ],
  )
  assert.deepEqual(
    own.progress.plans.map((p) => p.feed),
    [orders, activity],
  )
  assert.deepEqual((await other.log()).events, [])
  await denied(other.call({ ...read, sessionId: a.sessionId }))
  await denied(other.call({ ...stop, sessionId: a.sessionId }))
  await denied(a.call({ ...read, after: -1 }))
  await denied(a.call({ ...read, historyAfter: '0' }))
  await other.ok(other.follow(0, 23, activity))
  await denied(other.call(other.follow(1, 24, activity)))
  await denied(other.call(other.follow(1, 23, orders)))
  await other.ok(other.follow(1, 24, orders))
  assert.deepEqual(
    (await other.log()).progress.plans.map((p) => p.feed),
    [activity, orders],
  )
  assert.equal((await a.log()).progress.stopped, false)
  assert.equal(f.network.reads.length, 0)
})

test('tick distinguishes pending orders from an empty public page, then books a public buy only once', async (t) => {
  const f = fixture(t)
  const a = f.session(4)
  const other = f.session(5)
  const since = f.now()
  await a.ok(a.follow(0, 31))
  await a.ok(a.follow(1, 32, activity))
  f.advance(19)
  await f.tick()
  const waiting = await a.log()
  assert.deepEqual(kinds(waiting), ['FOLLOW', 'FOLLOW'])
  assert.equal(waiting.progress.due, since + 20)
  assert.equal(f.network.reads.length, 0)
  f.advance(1)
  const pulseId = await f.tick()
  const empty = await a.log()
  assert.deepEqual(kinds(empty), ['FOLLOW', 'FOLLOW', 'CLAIMED', 'SCANNED'])
  assert.deepEqual(
    empty.events.map((e) => e.recorded),
    [since, since, f.now(), f.now()],
  )
  const ids = empty.events.map((e) => e.id)
  assert(ids.every((id, i) => Number.isSafeInteger(id) && id > (ids[i - 1] ?? 0)))
  assert.deepEqual(empty.events[2].payload, {
    revision: 2,
    due: f.now(),
    claimed: f.now(),
    lease: f.now() + 90,
    pulseId,
    wake: 'server',
    wokenAt: f.now(),
    batch: 1,
  })
  assert.deepEqual(empty.events[3].payload.claim, empty.events[2].payload)
  const [verified, reference] = traces(empty)
  assert.equal(verified.address, addr(31))
  assert.equal(verified.feed, orders)
  assert.equal(verified.status, 'BLOCKED')
  assert.equal(verified.orderStatus, 'PENDING')
  assert.equal(verified.reason, 'ORDERS_PENDING')
  assert.equal(verified.checkedBefore, since)
  assert.equal(verified.checkedAfter, since)
  assert.equal(verified.ledgerRows, 0)
  assert.equal(reference.address, addr(32))
  assert.equal(reference.feed, 'wallet-activity')
  assert.equal(reference.status, 'SCANNED')
  assert.equal(reference.reason, null)
  assert.equal(reference.orderStatus, null)
  assert.equal(reference.checkedBefore, since)
  assert.equal(reference.checkedAfter, f.now())
  assert.equal(reference.pages, 1)
  assert.equal(reference.sourceRows, 0)
  assert.equal(reference.newRows, 0)
  assert.equal(reference.ledgerRows, 0)
  assert.deepEqual(
    empty.progress.plans.map((p) => [p.checked, p.warning]),
    [
      [since, true],
      [f.now(), false],
    ],
  )
  assert.equal(empty.progress.revision, 3)
  assert.equal(empty.progress.due, f.now() + 20)
  assert.equal(empty.progress.lease, 0)
  assert.equal(empty.progress.failures, 0)
  assert.equal(empty.progress.stopped, false)
  assert.equal(empty.progress.cash, 1_000_000_000)
  assert.equal(empty.progress.cost, 0)
  assert.deepEqual(empty.history, [])
  assert.equal(f.network.reads.length, 1)
  const query = f.network.reads[0].searchParams
  assert.equal(query.get('user'), addr(32))
  assert.equal(query.get('start'), String(f.now() - 300))
  assert.equal(reference.coverageStart, since)
  assert.equal(query.get('end'), String(f.now()))
  assert.equal(f.network.books, 0)

  f.advance()
  f.network.buyAt = f.now() - 1
  await f.tick()
  const bought = await a.log(ids.at(-1))
  assert.deepEqual(kinds(bought), ['CLAIMED', 'SCANNED'])
  const [pending, trade] = traces(bought)
  assert.equal(pending.reason, 'ORDERS_PENDING')
  assert.equal(pending.followFills, 0)
  assert.equal(trade.newRows, 1)
  assert.equal(trade.followFills, 1)
  assert.equal(trade.ledgerRows, 1)
  assert.equal(trade.events[0].result, 'FOLLOW_BUY')
  assert.equal(f.network.books, 1)
  assert.equal(bought.history.length, 1)
  const batch = bought.history[0]
  assert.equal(batch.recorded, f.now())
  assert.equal(batch.entries.length, 1)
  const line = batch.entries[0]
  assert.equal(line.target, key(wallet(32)))
  assert.equal(line.action, '跟随买入')
  assert.equal(line.shares, 50_000_000)
  assert.equal(line.amount, 25_000_000)
  assert.equal(line.sourceAt, f.network.buyAt)
  assert.equal(line.quoteAt, f.now())
  assert.equal(line.cashAfter, bought.progress.cash)
  assert.equal(bought.progress.cost, 25_000_000)
  assert.equal(bought.progress.cash, 975_000_000)
  const serialized = JSON.stringify(bought)
  for (const secret of [a.owner, a.sessionId, 'private-fixture-title', 'synthetic-label'])
    assert(!serialized.includes(secret))
  const otherLog = await other.log()
  assert.deepEqual(otherLog.events, [])
  assert.deepEqual(otherLog.history, [])

  f.advance()
  await f.tick()
  const replay = await a.log(bought.events.at(-1)!.id, batch.id)
  assert.deepEqual(kinds(replay), ['CLAIMED', 'SCANNED'])
  const [, duplicate] = traces(replay)
  assert.equal(duplicate.replayedRows, 1)
  assert.equal(duplicate.newRows, 0)
  assert.equal(duplicate.ledgerRows, 0)
  assert.deepEqual(replay.history, [])
  assert.deepEqual((await a.log()).history, bought.history)
  assert.equal(replay.progress.cash, bought.progress.cash)
  assert(f.network.reads.every((url) => url.searchParams.get('user') === addr(32)))
})

test('an unattended pulse can take 100 due accounts without reusing ledger state or calling a page', async (t) => {
  const f = fixture(t)
  const users = Array.from({ length: 100 }, (_, i) => f.session(i + 1))
  for (const user of users) {
    await user.ok(user.follow(0, 30))
    await user.ok(user.follow(1, 31, activity))
  }
  f.advance(20)
  f.network.buyAt = f.now() - 1
  const pulseId = await f.tick('paper-clock')
  assert.match(pulseId, /^[0-9a-f-]{36}$/)
  assert.equal(f.network.books, 1)
  assert.equal(f.network.reads.length, 1)
  const batches = new Set()
  let sharedActivity = 0,
    sharedBooks = 0
  for (const user of users) {
    const log = await user.log()
    assert.deepEqual(kinds(log), ['FOLLOW', 'FOLLOW', 'CLAIMED', 'SCANNED'])
    const [, follow, claim, scan] = log.events
    assert.equal(follow.payload.cadenceSeconds, 20)
    assert.equal(scan.payload.cadenceSeconds, 20)
    assert.equal(claim.payload.pulseId, pulseId)
    assert.equal(claim.payload.pool, 5)
    assert.deepEqual(scan.payload.claim, claim.payload)
    batches.add(claim.payload.batch)
    sharedActivity = Math.max(sharedActivity, scan.payload.reads!.activity.sharedOk)
    sharedBooks = Math.max(sharedBooks, scan.payload.reads!.books.sharedOk)
    assert.equal(log.history.length, 1)
    assert.equal(log.history[0].entries.length, 1)
    assert.equal(log.history[0].entries[0].action, '跟随买入')
    assert.equal(log.progress.lease, 0)
    assert.equal(log.progress.due, f.now() + 20)
    assert.equal(log.progress.plans[0].warning, true)
    assert.equal(log.progress.plans[1].checked, f.now())
  }
  // A completion can release a partial group while its peers still write.
  assert(batches.size >= 20 && batches.size <= 100)
  for (let i = 1; i <= batches.size; i++) assert(batches.has(i))
  assert.equal(sharedActivity, 99)
  assert.equal(sharedBooks, 99)
  // A second invocation cannot claim the same revisions or reuse yesterday's cache.
  assert.notEqual(await f.tick('paper-clock'), pulseId)
  assert.equal(f.network.reads.length, 1)
  f.advance(20)
  const next = await f.tick('account-get')
  assert.equal(f.network.reads.length, 2)
  assert.equal(
    f.sql
      .prepare(
        "SELECT count(*) AS n FROM paper_test_events WHERE kind='CLAIMED' AND json_extract(payload,'$.pulseId')=?",
      )
      .get(next)?.n,
    10,
  )
  assert.equal(f.sql.prepare('SELECT COUNT(*) AS n FROM paper_history').get()?.n, 100)
})

// Keep the first activity read in flight while SQLite commits other owners.
// The timeout is a test failure bound, never a scheduler input.
function stalledRead(f: ReturnType<typeof fixture>, target: number) {
  const release = Promise.withResolvers<void>()
  f.network.beforeReply = async (url) => {
    if (url.searchParams.get('user') === addr(target)) await release.promise
  }
  return release.resolve
}
async function waitForWrites(check: () => boolean) {
  for (let i = 0; i < 200; i++) {
    if (check()) return
    await new Promise<void>((resolve) => setTimeout(resolve, 5))
  }
  assert.fail('Other claimed accounts did not finish during a stalled read')
}

test('paper clock drains 99 other slots before a slow owner, with five leases and 100 distinct claims', async (t) => {
  const f = fixture(t)
  const regular = f.session()
  await regular.ok(regular.follow(0, 501))
  const users = Array.from({ length: 100 }, (_, i) => f.session(i + 1))
  users.sort((a, b) => (a.owner < b.owner ? -1 : 1))
  for (const [i, user] of users.entries())
    await user.ok(user.follow(0, i === 0 ? 502 : 503 + (i % 9), activity))
  f.advance(21)
  // Even if the just-saved owner becomes due again during this pulse, it
  // must not crowd out an unclaimed account. Ordinary owners go first.
  f.sql.exec(`UPDATE paper_accounts SET due=due+1 WHERE owner NOT LIKE 'test:%';
    CREATE TEMP TABLE occupancy AS SELECT 0 AS peak;
    CREATE TEMP TRIGGER watch_lease AFTER UPDATE OF lease ON paper_accounts WHEN NEW.lease>0
    BEGIN UPDATE occupancy SET peak=max(peak,(SELECT count(*) FROM paper_accounts WHERE lease>0)); END;
    CREATE TEMP TRIGGER due_again AFTER UPDATE OF portfolio ON paper_accounts
    BEGIN UPDATE paper_accounts SET due=OLD.due WHERE owner=NEW.owner; END`)
  const release = stalledRead(f, 502)
  let done = false
  const tick = f.tick('paper-clock').finally(() => {
    done = true
  })
  const scanned = f.sql.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='SCANNED'")
  try {
    await waitForWrites(() => scanned.get()?.n === 98)
    assert.equal(done, false)
    assert.equal((await regular.state()).revision, 2)
    assert.equal(f.sql.prepare('SELECT peak FROM occupancy').get()?.peak, 5)
    assert.deepEqual(kinds(await users[0].log()), ['FOLLOW', 'CLAIMED'])
    assert.deepEqual(kinds(await users[99].log()), ['FOLLOW'])
  } finally {
    release()
    await tick
  }
  const pulseId = await tick
  assert.equal(scanned.get()?.n, 99)
  assert.equal(f.network.reads.length, 10)
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM paper_accounts WHERE lease>0').get()?.n, 0)
  const rows = f.sql
    .prepare(
      `SELECT owner,json_extract(payload,'$.batch') AS batch
    FROM paper_test_events WHERE kind='CLAIMED' AND json_extract(payload,'$.pool')=5
    AND json_extract(payload,'$.pulseId')=?`,
    )
    .all(pulseId)
  assert.equal(rows.length, 99)
  assert.equal(new Set(rows.map((r) => r.owner)).size, 99)
  const batches = new Set(rows.map((r) => r.batch))
  assert(batches.size >= 25 && batches.size < 50)
  for (let i = 1; i <= batches.size; i++) assert(batches.has(i))
})

test('paper clock does not refill at the 15 second boundary and drains every owner already claimed', async (t) => {
  const f = fixture(t)
  for (let i = 1; i <= 8; i++) {
    const user = f.session(i)
    await user.ok(user.follow(0, 550, activity))
  }
  f.advance(20)
  f.network.beforeReply = async () => {
    f.advance(15)
  }
  const pulse = await f.tick('paper-clock')
  const counts = f.sql.prepare(`SELECT count(*) AS n,count(DISTINCT owner) AS owners
    FROM paper_test_events WHERE kind='CLAIMED' AND json_extract(payload,'$.pulseId')=?`)
  assert.deepEqual({ ...counts.get(pulse) }, { n: 5, owners: 5 })
  assert.equal(
    f.sql.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='SCANNED'").get()?.n,
    5,
  )
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM paper_accounts WHERE lease>0').get()?.n, 0)
  f.network.beforeReply = undefined
  const next = await f.tick('paper-clock')
  assert.deepEqual({ ...counts.get(next) }, { n: 3, owners: 3 })
})

test('overlapping paper clocks never double-claim or include an owner due after wake', async (t) => {
  const f = fixture(t)
  for (let i = 1; i <= 13; i++) {
    const user = f.session(i)
    await user.ok(user.follow(0, 570, activity))
  }
  f.advance(1)
  const later = f.session(14)
  await later.ok(later.follow(0, 571, activity))
  f.advance(19)
  f.network.beforeReply = async () => {
    f.advance(1)
  }
  const pulses = await Promise.all([f.tick('paper-clock'), f.tick('paper-clock')])
  const rows = f.sql
    .prepare(
      `SELECT owner,json_extract(payload,'$.pulseId') AS pulse
    FROM paper_test_events WHERE kind='CLAIMED'`,
    )
    .all()
  assert.equal(rows.length, 13)
  assert.equal(new Set(rows.map((r) => r.owner)).size, 13)
  assert.deepEqual(new Set(rows.map((r) => r.pulse)), new Set(pulses))
  assert.deepEqual(kinds(await later.log()), ['FOLLOW'])
  assert.equal(
    f.sql.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='SCANNED'").get()?.n,
    13,
  )
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM paper_accounts WHERE lease>0').get()?.n, 0)
  f.network.beforeReply = undefined
  await f.tick('paper-clock')
  assert.deepEqual(kinds(await later.log()), ['FOLLOW', 'CLAIMED', 'SCANNED'])
})

test('refill failure waits for previously leased owners and does not return a successful pulse', async (t) => {
  const f = fixture(t)
  const users = Array.from({ length: 7 }, (_, i) => f.session(i + 1))
  users.sort((a, b) => (a.owner < b.owner ? -1 : 1))
  for (const [i, user] of users.entries()) await user.ok(user.follow(0, i ? 561 : 560, activity))
  f.advance(20)
  let injected = false
  f.sql.function('fail_refill', () => {
    injected = true
    return 1
  })
  f.sql.exec(`CREATE TEMP TRIGGER reject_refill BEFORE UPDATE OF lease ON paper_accounts
    WHEN NEW.lease>0 AND EXISTS (SELECT 1 FROM paper_test_events WHERE kind='CLAIMED'
      AND owner=NEW.owner AND json_extract(payload,'$.batch')>1)
    BEGIN SELECT fail_refill(); SELECT RAISE(ABORT, 'private-database-error'); END`)
  const release = stalledRead(f, 560)
  let done = false
  const task = assert.rejects(
    f.tick('paper-clock').finally(() => {
      done = true
    }),
    /^Error: SCAN_WRITE$/,
  )
  try {
    await waitForWrites(() => injected)
    assert.equal(done, false)
  } finally {
    release()
    await task
  }
  assert.deepEqual(kinds(await users[0].log()), ['FOLLOW', 'CLAIMED', 'SCANNED'])
  assert.equal(
    f.sql.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='SCANNED'").get()?.n,
    5,
  )
  assert.equal(
    f.sql.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='CLAIMED'").get()?.n,
    5,
  )
  assert.equal(f.sql.prepare('SELECT count(*) AS n FROM paper_accounts WHERE lease>0').get()?.n, 0)
})

for (const fault of ['receipt', 'lease'] as const) {
  test('a failed ' + fault + ' write rolls back the entire mixed claim before any read', async (t) => {
    const f = fixture(t)
    const regular = f.session()
    const first = f.session(1)
    const second = f.session(2)
    await regular.ok(regular.follow(0, 580))
    await first.ok(first.follow(0, 581, activity))
    f.advance(1)
    await second.ok(second.follow(0, 582))
    await second.ok(second.follow(1, 583, activity))
    f.advance(20)
    const snapshot = () =>
      f.sql
        .prepare('SELECT owner,revision,due,lease,failures,portfolio FROM paper_accounts ORDER BY owner')
        .all()
    const initial = snapshot()
    const when =
      fault === 'receipt'
        ? "BEFORE INSERT ON paper_test_events WHEN NEW.kind='CLAIMED'"
        : 'BEFORE UPDATE OF lease ON paper_accounts WHEN NEW.lease>0'
    let pending = 0
    f.sql.function('reject_claim', (count) => {
      pending = Number(count)
      return 1
    })
    // Fail while the transaction already contains at least one CLAIMED row.
    f.sql.exec(`CREATE TEMP TRIGGER reject_write ${when}
      AND EXISTS (SELECT 1 FROM paper_test_events WHERE kind='CLAIMED')
      BEGIN SELECT reject_claim((SELECT count(*) FROM paper_test_events WHERE kind='CLAIMED'));
        SELECT RAISE(ABORT, 'fixture'); END`)
    await assert.rejects(f.tick('paper-clock'), /^Error: SCAN_WRITE$/)
    assert.equal(pending, fault === 'receipt' ? 1 : 2)
    assert.deepEqual(snapshot(), initial)
    assert.deepEqual(kinds(await first.log()), ['FOLLOW'])
    assert.deepEqual(kinds(await second.log()), ['FOLLOW', 'FOLLOW'])
    assert.equal(f.network.reads.length, 0)
    assert.equal(f.network.books, 0)
    assert.equal(f.sql.prepare('SELECT count(*) AS n FROM paper_history').get()?.n, 0)
    f.sql.exec('DROP TRIGGER reject_write')
    const pulseId = await f.tick('paper-clock')
    assert.equal((await regular.state()).revision, 2)
    assert.equal(
      f.sql.prepare('SELECT count(*) AS n FROM paper_test_events WHERE owner=?').get(regular.owner)?.n,
      0,
    )
    for (const [user, revision, due] of [
      [first, 1, f.now() - 1],
      [second, 2, f.now()],
    ] as const) {
      const log = await user.log()
      assert.deepEqual(kinds(log).slice(revision), ['CLAIMED', 'SCANNED'])
      const claim = log.events[revision].payload
      assert.deepEqual(claim, {
        revision,
        due,
        lease: f.now() + 90,
        claimed: f.now(),
        wokenAt: f.now(),
        wake: 'paper-clock',
        batch: 1,
        pool: 5,
        pulseId,
      })
      assert.deepEqual(log.events.at(-1)!.payload.claim, claim)
      assert.equal(log.progress.revision, revision + 1)
      assert.equal(log.progress.lease, 0)
    }
  })
}

test('ordinary owners keep their places in a full claim and only selected test owners get receipts', async (t) => {
  const f = fixture(t)
  const managed = Array.from({ length: 4 }, (_, i) => f.session(i + 1))
  for (const user of managed) {
    await user.ok(user.follow(0, 586))
    f.advance(1)
  }
  const regular = Array.from({ length: 3 }, () => f.session())
  for (const user of regular) await user.ok(user.follow(0, 587))
  f.advance(20)
  const pulse = await f.tick('paper-clock')
  // The three ordinary owners are due later but have priority. The first
  // five places therefore include exactly the two earliest test owners.
  for (const user of regular) assert.equal((await user.state()).revision, 2)
  for (const [i, user] of managed.entries()) {
    const log = await user.log()
    assert.deepEqual(kinds(log), ['FOLLOW', 'CLAIMED', 'SCANNED'])
    const claim = log.events[1].payload
    assert.equal(claim.pulseId, pulse)
    if (i < 2) assert.equal(claim.batch, 1)
    else assert(claim.batch && claim.batch > 1)
    assert.deepEqual(log.events[2].payload.claim, claim)
    assert.equal(log.progress.revision, 2)
  }
  assert.equal(
    f.sql.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='CLAIMED'").get()?.n,
    4,
  )
})

test('a missing completion leaves the original claim visible and an expired retry books once', async (t) => {
  const f = fixture(t)
  const user = f.session(1)
  await user.ok(user.follow(0, 584, activity))
  f.advance(20)
  const claimed = f.now()
  f.network.buyAt = claimed - 1
  // The scan commit and its error handler both fail before they can publish
  // an outcome. The next invocation must not invent a receipt for either.
  f.sql.exec(`CREATE TEMP TRIGGER reject_outcome BEFORE INSERT ON paper_test_events
    WHEN NEW.kind IN ('SCANNED','FAILED','LOST') BEGIN SELECT RAISE(ABORT,'fixture'); END`)
  await assert.rejects(f.tick('paper-clock'), /^Error: SCAN_WRITE$/)
  const abandoned = await user.log()
  assert.deepEqual(kinds(abandoned), ['FOLLOW', 'CLAIMED'])
  assert.equal(abandoned.events[1].payload.lease, claimed + 90)
  assert.equal(abandoned.progress.lease, claimed + 90)
  assert.equal(abandoned.progress.revision, 1)
  assert.deepEqual(abandoned.history, [])
  f.sql.exec('DROP TRIGGER reject_outcome')
  f.advance(116)
  const pulse = await f.tick('paper-clock')
  const retried = await user.log()
  assert.deepEqual(kinds(retried), ['FOLLOW', 'CLAIMED', 'CLAIMED', 'SCANNED'])
  assert.deepEqual(retried.events[1], abandoned.events[1])
  const next = retried.events[2].payload
  assert.equal(next.pulseId, pulse)
  assert.equal(next.recoveredLease, claimed + 90)
  assert.equal(next.lease, f.now() + 90)
  assert.deepEqual(retried.events[3].payload.claim, next)
  assert.equal(retried.progress.cash, 975e6)
  assert.equal(retried.progress.lease, 0)
  assert.equal(retried.history.length, 1)
  assert.equal(retried.history[0].entries.length, 1)
  assert.equal(retried.history[0].entries[0].sourceAt, f.network.buyAt)
  f.advance(20)
  await f.tick('paper-clock')
  const replay = await user.log()
  assert.equal(Object.hasOwn(replay.events.at(-2)!.payload, 'recoveredLease'), false)
  assert.deepEqual(replay.history, retried.history)
  assert.equal(replay.progress.cash, retried.progress.cash)
})

test('at exact expiry a late owner cannot release the replacement lease or write a second fill', async (t) => {
  const f = fixture(t)
  const user = f.session(1)
  await user.ok(user.follow(0, 585, activity))
  f.advance(20)
  const expiry = f.now() + 90
  f.network.buyAt = f.now() - 1
  const old = Promise.withResolvers<void>()
  const replacement = Promise.withResolvers<void>()
  f.network.beforeReply = async () => {
    await (f.network.reads.length === 1 ? old.promise : replacement.promise)
  }
  const original = f.tick('paper-clock')
  let retry: Promise<string> | undefined
  try {
    await waitForWrites(() => f.network.reads.length === 1)
    f.advance(89)
    await f.tick('paper-clock')
    assert.deepEqual(kinds(await user.log()), ['FOLLOW', 'CLAIMED'])
    f.advance(1)
    retry = f.tick('paper-clock')
    await waitForWrites(() => f.network.reads.length === 2)
    const owned = await user.log()
    assert.deepEqual(kinds(owned), ['FOLLOW', 'CLAIMED', 'CLAIMED'])
    assert.equal(owned.events[2].payload.recoveredLease, expiry)
    assert.equal(owned.progress.lease, expiry + 90)
    old.resolve()
    await original
    const late = await user.log()
    assert.deepEqual(kinds(late), ['FOLLOW', 'CLAIMED', 'CLAIMED', 'LOST'])
    assert.deepEqual(late.events[3].payload.claim, owned.events[1].payload)
    assert.deepEqual(late.progress, owned.progress)
    assert.deepEqual(late.history, [])
  } finally {
    old.resolve()
    replacement.resolve()
    await Promise.all([original, retry])
  }
  const final = await user.log()
  assert.deepEqual(kinds(final), ['FOLLOW', 'CLAIMED', 'CLAIMED', 'LOST', 'SCANNED'])
  assert.deepEqual(final.events[4].payload.claim, final.events[2].payload)
  assert.equal(final.progress.failures, 0)
  assert.equal(final.progress.revision, 2)
  assert.equal(final.progress.lease, 0)
  assert.equal(final.progress.cash, 975e6)
  assert.equal(final.history.length, 1)
  assert.equal(final.history[0].entries.length, 1)
})

test('stop revokes a live lease, preserves read access and prevents later writes or scans', async (t) => {
  const f = fixture(t)
  const a = f.session(6)
  await a.ok(a.follow(0, 41))
  await a.ok(a.follow(1, 42, activity))
  f.advance()
  f.network.buyAt = f.now() - 1
  let stopped = 0
  f.network.beforeReply = async () => {
    stopped = (await a.call(stop)).status
  }
  await f.tick()
  f.network.beforeReply = undefined
  assert.equal(stopped, 200)
  const log = await a.log()
  assert.deepEqual(kinds(log), ['FOLLOW', 'FOLLOW', 'CLAIMED', 'STOPPED', 'LOST'])
  assert.deepEqual(log.events.at(-1)!.payload.claim, log.events[2].payload)
  assert.equal(log.progress.stopped, true)
  assert.equal(log.progress.due, 0)
  assert.equal(log.progress.lease, 0)
  assert.equal(log.progress.failures, 0)
  assert.equal(log.progress.cash, 1_000_000_000)
  assert.equal(log.progress.cost, 0)
  assert.deepEqual(log.history, [])
  const revision = log.progress.revision
  await denied(a.call({ action: 'pause', id: key(wallet(41)), revision }))
  await denied(
    a.call({ action: 'adjust', id: key(wallet(42)), rules: { ...rules, value: 26 }, revision }),
  )
  assert.deepEqual(await a.ok(stop), { stopped: true })
  const books = f.network.books
  f.advance(120)
  await f.tick()
  const final = await a.log()
  assert.deepEqual(final.progress, log.progress)
  assert.deepEqual(final.events, log.events)
  assert.deepEqual(final.history, [])
  assert.equal(f.network.reads.length, 1)
  assert.equal(f.network.books, books)
})

test('an expired enrollment cannot run or read receipts even with an otherwise valid session', async (t) => {
  const f = fixture(t)
  const expired = f.session(7)
  await expired.ok(expired.follow(0, 51))
  await expired.ok(expired.follow(1, 52, activity))
  f.advance(3540)
  const live = f.session(8)
  await live.ok(live.follow(0, 61))
  await live.ok(live.follow(1, 62, activity))
  f.advance()
  await f.tick()
  assert.equal((await expired.call(read)).status, 401)
  assert.equal((await expired.call(stop)).status, 401)
  const events = f.sql
    .prepare('SELECT kind FROM paper_test_events WHERE owner=? ORDER BY id')
    .all(expired.owner)
  assert.deepEqual(
    events.map((e) => e.kind),
    ['FOLLOW', 'FOLLOW'],
  )
  assert.deepEqual(kinds(await live.log()), ['FOLLOW', 'FOLLOW', 'CLAIMED', 'SCANNED'])
  assert.deepEqual(
    f.network.reads.map((url) => url.searchParams.get('user')),
    [addr(62)],
  )
  assert.equal(f.network.books, 0)
})

test('unbalanced ledger releases the same lease with a FAILED receipt and bounded retry', async (t) => {
  const f = fixture(t)
  const a = f.session(9)
  await a.ok(a.follow(0, 71))
  await a.ok(a.follow(1, 72, activity))
  // Corrupt exactly one micro-unit. Unlike the stop race, this keeps the
  // revision and lease intact so SQLite changes() must classify it as FAILED.
  f.sql
    .prepare("UPDATE paper_accounts SET portfolio=json_set(portfolio,'$.cash',999999999) WHERE owner=?")
    .run(a.owner)
  f.advance()
  await f.tick()
  const log = await a.log()
  assert.deepEqual(kinds(log), ['FOLLOW', 'FOLLOW', 'CLAIMED', 'FAILED'])
  const event = log.events.at(-1)!
  assert.deepEqual(event.payload.claim, log.events[2].payload)
  assert.equal(event.payload.reason, 'UNBALANCED')
  assert.equal(event.payload.retryAt, f.now() + 30)
  assert.deepEqual(event.payload.traces, [])
  assert.equal(log.progress.revision, 2)
  assert.equal(log.progress.lease, 0)
  assert.equal(log.progress.failures, 1)
  assert.equal(log.progress.due, event.payload.retryAt)
  assert.deepEqual(log.history, [])
  f.advance(29)
  await f.tick()
  assert.deepEqual((await a.log(event.id)).events, [])
  f.advance(1)
  await f.tick()
  const retry = await a.log(event.id)
  assert.deepEqual(kinds(retry), ['CLAIMED', 'FAILED'])
  assert.equal(retry.progress.failures, 2)
  assert.equal(retry.progress.due, f.now() + 60)
  assert.equal(retry.events.at(-1)!.payload.retryAt, retry.progress.due)
  assert.equal(f.network.reads.length, 0)
  assert.equal(f.network.books, 0)
})

test('a failed SCANNED receipt rolls back portfolio and history together', async (t) => {
  const f = fixture(t)
  const a = f.session(10)
  await a.ok(a.follow(0, 81))
  await a.ok(a.follow(1, 82, activity))
  f.sql.exec(`CREATE TRIGGER fail_receipt BEFORE INSERT ON paper_test_events WHEN NEW.kind='SCANNED'
    BEGIN SELECT RAISE(ABORT, 'private-fixture-error'); END`)
  f.advance()
  f.network.buyAt = f.now() - 1
  await f.tick()
  const failed = await a.log()
  assert.deepEqual(kinds(failed), ['FOLLOW', 'FOLLOW', 'CLAIMED', 'FAILED'])
  assert.equal(failed.events.at(-1)!.payload.reason, 'SCAN_ERROR')
  assert(!JSON.stringify(failed).includes('private-fixture-error'))
  assert.equal(failed.events.at(-1)!.payload.traces?.[1].followFills, 1)
  assert.equal(failed.progress.revision, 2)
  assert.equal(failed.progress.cash, 1_000_000_000)
  assert.equal(failed.progress.cost, 0)
  assert.deepEqual(failed.history, [])
  f.sql.exec('DROP TRIGGER fail_receipt')
  f.advance(30)
  await f.tick()
  const retry = await a.log(failed.events.at(-1)!.id)
  assert.deepEqual(kinds(retry), ['CLAIMED', 'SCANNED'])
  assert.equal(retry.progress.revision, 3)
  assert.equal(retry.progress.cash, 975_000_000)
  assert.equal(retry.progress.failures, 0)
  assert.equal(retry.history.length, 1)
  assert.equal(retry.history[0].entries.length, 1)
})

test('a shared discovery cooldown blocks only the public plan and resumes at the saved cursor', async (t) => {
  const f = fixture(t)
  const a = f.session(11)
  const since = f.now()
  await a.ok(a.follow(0, 91))
  await a.ok(a.follow(1, 92, activity))
  const until = since + 120
  f.sql
    .prepare('INSERT INTO discovery_cache(cache_key,retry_at,touched) VALUES(?,?,?)')
    .run('cooldown:polymarket', until, since)
  f.advance()
  await f.tick()
  const blocked = await a.log()
  assert.deepEqual(kinds(blocked), ['FOLLOW', 'FOLLOW', 'CLAIMED', 'SCANNED'])
  const [pending, paused] = traces(blocked)
  assert.equal(pending.feed, orders)
  assert.equal(pending.orderStatus, 'PENDING')
  assert.equal(pending.reason, 'ORDERS_PENDING')
  assert.equal(pending.retryAt, null)
  assert.equal(paused.feed, 'wallet-activity')
  assert.equal(paused.status, 'BLOCKED')
  assert.equal(paused.reason, 'UPSTREAM_COOLDOWN')
  assert.equal(paused.retryAt, until)
  assert.equal(paused.activityHttp, null)
  assert.equal(paused.sourceStartedAt, null)
  assert.equal(paused.checkedBefore, since)
  assert.equal(paused.checkedAfter, since)
  assert.equal(blocked.progress.plans[1].checked, since)
  assert.equal(blocked.progress.plans[1].warning, true)
  assert.equal(blocked.progress.failures, 0)
  assert.equal(f.network.reads.length, 0)
  assert.equal(f.network.books, 0)
  assert.deepEqual(blocked.history, [])

  f.advance()
  assert.equal(f.now(), until)
  await f.tick()
  const resumed = await a.log(blocked.events.at(-1)!.id)
  assert.deepEqual(kinds(resumed), ['CLAIMED', 'SCANNED'])
  const [stillPending, current] = traces(resumed)
  assert.equal(stillPending.reason, 'ORDERS_PENDING')
  assert.equal(current.status, 'SCANNED')
  assert.equal(current.retryAt, null)
  assert.equal(current.checkedBefore, since)
  assert.equal(current.checkedAfter, until)
  assert.equal(resumed.progress.plans[1].checked, until)
  assert.equal(resumed.progress.plans[1].warning, false)
  assert.equal(f.network.reads.length, 1)
  const query = f.network.reads[0].searchParams
  assert.equal(query.get('user'), addr(92))
  assert.equal(query.get('start'), String(until - 300))
  assert.equal(current.coverageStart, since)
  assert.equal(query.get('end'), String(until))
})

// The first five leases share one completed activity read. Install the shared
// pause on the first commit, before a sixth owner can enter the same pulse.
function pauseAfterFirstScan(f: ReturnType<typeof fixture>) {
  f.sql.exec(`CREATE TEMP TRIGGER pause_after_scan AFTER INSERT ON paper_test_events
    WHEN NEW.kind='SCANNED'
    BEGIN INSERT OR IGNORE INTO discovery_cache(cache_key,retry_at,touched)
      VALUES('cooldown:polymarket',NEW.recorded+45,NEW.recorded); END`)
  return { source: 'SHARED', checkedAt: f.now(), until: f.now() + 45 }
}

// PublicReads timestamps its payloads with the original Date.now. Start
// before wall time so the last tick sees a fresh (never future-dated) page.
function pageFixture(t: TestContext, ticks: number, warnings?: unknown[][]) {
  const f = fixture(t, warnings)
  f.advance(4 - 20 * ticks)
  return f
}

test('during a pause only the same wallet in the same pulse can consume a completed activity page', async (t) => {
  const f = pageFixture(t, 1)
  const users = Array.from({ length: 7 }, (_, i) => f.session(i + 1))
  users.sort((a, b) => (a.owner < b.owner ? -1 : 1))
  const since = f.now()
  for (const [i, user] of users.entries()) {
    await user.ok(user.follow(0, 91))
    await user.ok(user.follow(1, i === 6 ? 953 : 952, activity))
  }
  f.advance(20)
  f.network.buyAt = f.now() - 1
  const pause = pauseAfterFirstScan(f)
  const pulse = await f.tick('paper-clock')
  const reused = await users[5].log()
  const [ordersPlan, trade] = traces(reused)
  assert.equal(reused.events[2].payload.pulseId, pulse)
  assert.equal(ordersPlan.reason, 'ORDERS_PENDING')
  assert.equal(ordersPlan.activityReuse, undefined)
  assert.deepEqual(trade.activityReuse, pause)
  assert.equal(trade.cooldownSource, undefined)
  assert.equal(trade.retryAt, null)
  assert.equal(trade.status, 'SCANNED')
  assert.equal(trade.checkedAfter, f.now())
  assert.equal(trade.events[0].result, 'FOLLOW_BUY')
  assert.equal(reused.progress.due, f.now() + 20)
  assert.equal(reused.progress.cash, 975_000_000)
  assert.equal(reused.history[0].entries[0].sourceAt, f.network.buyAt)
  const other = await users[6].log()
  const [, blocked] = traces(other)
  assert.equal(blocked.activityReuse, undefined)
  assert.equal(blocked.reason, 'UPSTREAM_COOLDOWN')
  assert.equal(blocked.checkedAfter, since)
  assert.deepEqual(other.history, [])
  assert.equal(f.network.reads.length, 1)
  assert.equal(f.network.reads[0].searchParams.get('user'), addr(952))
  assert.equal(f.network.books, 1)

  f.advance(20)
  assert.notEqual(await f.tick('paper-clock'), pulse)
  const next = await users[5].log()
  const [, paused] = traces(next)
  assert.equal(paused.activityReuse, undefined)
  assert.equal(paused.reason, 'UPSTREAM_COOLDOWN')
  assert.equal(paused.checkedAfter, trade.checkedAfter)
  assert.deepEqual(next.history, reused.history)
  assert.equal(f.network.reads.length, 1)
})

test('reusing a completed page during a pause cannot supply missing inventory for a held sale', async (t) => {
  const f = pageFixture(t, 2)
  const users = Array.from({ length: 6 }, (_, i) => f.session(i + 1))
  users.sort((a, b) => (a.owner < b.owner ? -1 : 1))
  const holder = users[5]
  await holder.ok(holder.follow(0, 91))
  await holder.ok(holder.follow(1, 962, activity))
  f.advance(20)
  f.network.buyAt = f.now() - 1
  await f.tick('paper-clock')
  const bought = await holder.log()
  assert.equal(bought.progress.cost, 25_000_000)
  // Other accounts start after the purchase and have no lot to sell.
  for (const user of users.slice(0, 5)) {
    await user.ok(user.follow(0, 91))
    await user.ok(user.follow(1, 962, activity))
  }
  f.advance(20)
  f.network.sellAt = f.now() - 1
  const pause = pauseAfterFirstScan(f)
  await f.tick('paper-clock')
  const deferred = await holder.log()
  const [, blocked] = traces(deferred)
  assert.deepEqual(blocked.activityReuse, pause)
  assert.equal(blocked.newRows, 1)
  assert.equal(blocked.events[0].side, 'SELL')
  assert.equal(blocked.inventoryStartedAt, f.now())
  assert.equal(blocked.inventoryPages, 0)
  assert.equal(blocked.inventoryComplete, false)
  assert.equal(blocked.reason, 'UPSTREAM_COOLDOWN')
  assert.equal(blocked.cooldownSource, 'SHARED')
  assert.equal(blocked.retryAt, pause.until)
  assert.equal(blocked.checkedAfter, bought.progress.plans[1].checked)
  assert.equal(blocked.followFills, 0)
  assert.deepEqual(deferred.history, bought.history)
  assert.equal(deferred.progress.cash, bought.progress.cash)
  assert.equal(deferred.progress.cost, bought.progress.cost)
  assert.equal(f.network.reads.length, 2)
})

test('short shared pauses schedule an earlier recheck, extensions still apply to the next read', async (t) => {
  const f = fixture(t)
  const a = f.session(14)
  const since = f.now()
  await a.ok(a.follow(0, 91))
  await a.ok(a.follow(1, 92, activity))
  const until = since + 27
  f.sql
    .prepare('INSERT INTO discovery_cache(cache_key,retry_at,touched) VALUES(?,?,?)')
    .run('cooldown:polymarket', until, since)
  f.advance(20)
  await f.tick('paper-clock')
  const first = await a.log()
  const [pending, paused] = traces(first)
  assert.equal(paused.retryAt, until)
  assert.equal(paused.cooldownCheckedAt, f.now())
  assert.equal(paused.cooldownSource, 'SHARED')
  assert.equal(first.events.at(-1)!.payload.cadenceSeconds, 20)
  assert.equal(first.events.at(-1)!.payload.cooldownDue, until)
  assert.equal(first.progress.due, until)
  assert.equal(pending.reason, 'ORDERS_PENDING')
  f.advance(6)
  await f.tick('paper-clock')
  assert.equal((await a.log()).progress.revision, first.progress.revision)
  f.sql
    .prepare('UPDATE discovery_cache SET retry_at=? WHERE cache_key=?')
    .run(until + 70, 'cooldown:polymarket')
  f.advance(1)
  await f.tick('paper-clock')
  const extended = await a.log(first.events.at(-1)!.id)
  assert.equal(traces(extended)[1].retryAt, until + 70)
  assert.equal(extended.events.at(-1)!.payload.cooldownDue, undefined)
  assert.equal(extended.progress.due, f.now() + 20)
  assert.equal(f.network.reads.length, 0)
  assert.equal(extended.progress.plans[1].checked, since)
  assert.deepEqual(extended.history, [])
})

test('a D1 read crossing the cooldown second does not discard a whole scan', async (t) => {
  const f = fixture(t)
  const a = f.session(15)
  await a.ok(a.follow(0, 91))
  await a.ok(a.follow(1, 92, activity))
  f.advance(20)
  const boundary = f.now() + 1
  let reads = 0
  t.mock.method(SnapshotStore.prototype, 'pausedUntil', async () => {
    if (!reads++) f.advance(1)
    return boundary
  })
  await f.tick('paper-clock')
  const log = await a.log()
  assert.ok(reads > 0)
  assert.equal(traces(log)[1].status, 'SCANNED')
  assert.equal(traces(log)[1].cooldownSource, undefined)
  assert.equal(log.progress.due, f.now() + 20)
  assert.equal(f.network.reads.length, 1)
})

test('a managed activity 429 publishes its Retry-After to discovery and keeps both cursors', async (t) => {
  const warnings: unknown[][] = []
  const f = fixture(t, warnings)
  // The origin cooldown also lives in module memory. Keep its entire lifetime
  // before wall time, including if an assertion fails before the clock resets.
  f.advance(-3600)
  const a = f.session(12)
  const since = f.now()
  await a.ok(a.follow(0, 101))
  await a.ok(a.follow(1, 102, activity))
  const discovery = new SnapshotStore(adapter(f.sql))
  assert.equal(await discovery.pausedUntil('board:wallet:day'), 0)
  f.network.beforeReply = async () =>
    new Response(null, { status: 429, headers: { 'Retry-After': '73' } })
  f.advance()
  const until = f.now() + 73
  await f.tick()
  f.network.beforeReply = undefined
  const blocked = await a.log()
  const [pending, rejected] = traces(blocked)
  assert.equal(pending.reason, 'ORDERS_PENDING')
  assert.equal(rejected.reason, 'UPSTREAM_COOLDOWN')
  assert.equal(rejected.activityHttp, 429)
  assert.equal(rejected.cooldownSource, 'HTTP_429')
  assert.equal(rejected.cooldownCheckedAt, f.now())
  assert.equal(rejected.retryAt, until)
  assert.deepEqual(
    blocked.progress.plans.map((p) => p.checked),
    [since, since],
  )
  assert.deepEqual(blocked.history, [])
  assert.equal(f.network.reads.length, 1)
  assert.equal(f.network.reads[0].searchParams.get('user'), addr(102))
  assert.equal(f.network.books, 0)
  assert.deepEqual(warnings, [['Discovery upstream HTTP', 429]])
  assert.equal(await discovery.pausedUntil('board:wallet:day'), until)
  assert.equal(await discovery.pausedUntil('board:agent:30d'), 0)
  assert.equal(
    f.sql.prepare('SELECT retry_at FROM discovery_cache WHERE cache_key=?').get('cooldown:polymarket')
      ?.retry_at,
    until,
  )
})

test('a 429 on one wallet leaves a completed page usable without another request', async (t) => {
  const warnings: unknown[][] = []
  const f = pageFixture(t, 1, warnings)
  const users = Array.from({ length: 11 }, (_, i) => f.session(i + 1))
  users.sort((a, b) => (a.owner < b.owner ? -1 : 1))
  const since = f.now()
  // Five owners use the same page, then five encounter the pause. The final
  // owner can only be claimed after at least one paused scan has completed.
  for (const [i, user] of users.entries()) {
    await user.ok(user.follow(0, 91))
    await user.ok(user.follow(1, i < 5 || i === 10 ? 971 : 972, activity))
  }
  f.advance(20)
  f.network.buyAt = f.now() - 1
  f.network.beforeReply = async (url) => {
    if (url.searchParams.get('user') === addr(972))
      return new Response(null, { status: 429, headers: { 'Retry-After': '38' } })
  }
  await f.tick('paper-clock')
  const until = f.now() + 38
  const last = await users[10].log()
  const [, trade] = traces(last)
  assert.deepEqual(trade.activityReuse, { source: 'BOTH', checkedAt: f.now(), until })
  assert.equal(trade.cooldownSource, undefined)
  assert.equal(trade.retryAt, null)
  assert.equal(trade.status, 'SCANNED')
  assert.equal(trade.followFills, 1)
  assert.equal(last.progress.cash, 975_000_000)
  assert.equal(await new SnapshotStore(adapter(f.sql)).pausedUntil('board:wallet:day'), until)
  for (const user of users.slice(5, 10)) {
    const failed = await user.log()
    const [, paused] = traces(failed)
    assert.equal(paused.activityReuse, undefined)
    assert.equal(paused.reason, 'UPSTREAM_COOLDOWN')
    assert.equal(paused.retryAt, until)
    assert.equal(paused.checkedAfter, since)
    assert.deepEqual(failed.history, [])
  }
  assert.deepEqual(
    f.network.reads.map((url) => url.searchParams.get('user')),
    [addr(971), addr(972)],
  )
  assert.equal(f.network.books, 1)
  assert.deepEqual(warnings, [['Discovery upstream HTTP', 429]])
})
