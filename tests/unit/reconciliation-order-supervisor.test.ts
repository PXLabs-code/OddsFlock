// Only synthetic SQLite stores. No network or application database.
import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Database, Statement } from '@/database/store'
import { Archive } from '../../scripts/reconciliation/archive'
import { orderProjection } from '../../scripts/reconciliation/order-projection'
import { digest } from '../../scripts/reconciliation/pages'
import type { Stored } from '@/features/reconciliation/publications'
import {
  superviseOrders,
  type OrderSupervisorOptions,
} from '../../scripts/reconciliation/order-supervisor'
import { recordReview } from '../../scripts/reconciliation/review'
import { assess, stageOperations, stageTape } from '../../scripts/reconciliation/staging'
import { fixture } from './reconciliation-bundle'
import { addr, begin, end } from './reconciliation-fixture'

async function stage(db: Archive, serial = 3) {
  const { bundle, findings } = fixture(db, begin, serial)
  recordReview(
    db,
    bundle,
    findings,
    'Synthetic evidence for isolated order supervisor tests only.',
    end + 4,
  )
  const { id } = assess(db, bundle, end + 5)
  return { id, ...(await stageTape(db, id, end + 6)) }
}

type Action = 'insert' | 'revoke' | 'ack' | 'count' | 'read'
function lab(t: TestContext, wallets = [3], disk = false) {
  const db = new Archive(':memory:')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync('drizzle/0006_reconciliation.sql', 'utf8'))
  const directory = disk ? mkdtempSync(join(tmpdir(), 'order-journal-')) : null
  const file = directory ? join(directory, 'journal.sqlite') : ':memory:'
  let journal = new DatabaseSync(file)
  function reopen() {
    if (journal.isOpen) journal.close()
    journal = new DatabaseSync(file)
  }
  t.after(() => {
    if (journal.isOpen) journal.close()
    db.close()
    sql.close()
    if (directory) rmSync(directory, { recursive: true, force: true })
  })
  const calls: Action[] = []
  const statements: string[] = []
  const fault: { before?: (op: Action) => void; after?: (op: Action) => void } = {}
  const target: Database = {
    prepare(text) {
      statements.push(text)
      assert.match(text, /pnl_publications/)
      const action: Action = text.startsWith('INSERT')
        ? 'insert'
        : text.startsWith('UPDATE')
          ? 'revoke'
          : text.startsWith('SELECT digest')
            ? 'ack'
            : text.startsWith('SELECT COUNT')
              ? 'count'
              : 'read'
      const q = sql.prepare(text)
      let args: (string | number)[] = []
      function execute<T>(run: () => T) {
        calls.push(action)
        fault.before?.(action)
        const result = run()
        fault.after?.(action)
        return result
      }
      const s: Statement = {
        bind(...values) {
          args = values
          return s
        },
        async first<T>() {
          return execute(() => (q.get(...args) as T) ?? null)
        },
        async all<T>() {
          return { results: execute(() => q.all(...args) as T[]) }
        },
      }
      return s
    },
    async batch() {
      throw Error('UNEXPECTED_BATCH')
    },
  }
  const options = {
    scope: 'private-pair',
    targets: wallets.map((i) => ({ wallet: addr(i), checked: begin })),
    clock: () => end + 10,
  }
  const run = (extra: Partial<OrderSupervisorOptions> = {}) =>
    superviseOrders(db, target, { ...options, journal, ...extra })
  const row = (v: { stream: string; generation: number }) =>
    sql
      .prepare('SELECT * FROM pnl_publications WHERE stream=? AND generation=?')
      .get(v.stream, v.generation)
  const revoke = (id: string) =>
    db.sql.prepare('UPDATE assessments SET revoked=? WHERE id=?').run(end + 10, id)
  const checkpoint = () =>
    JSON.parse(String(journal.prepare('SELECT value FROM order_checkpoint').get()!.value))
  return {
    db,
    sql,
    target,
    statements,
    run,
    row,
    calls,
    revoke,
    fault,
    checkpoint,
    journal: () => journal,
    file,
    reopen,
  }
}

const head =
  'SELECT * FROM (SELECT * FROM pnl_publications WHERE stream=? ORDER BY generation DESC LIMIT 1)'
const ack = 'SELECT digest,revoked FROM pnl_publications WHERE stream=? AND generation=?'
const condition = 'stream=? AND generation=? AND revoked IS NULL'
const revokeSql = 'UPDATE pnl_publications SET revoked=? WHERE ' + condition
const countSql = 'SELECT COUNT(*) AS live FROM pnl_publications WHERE ' + condition
const forStream = (i: number) => 'orders/' + addr(i)
const noInsert = () => assert.fail('unexpected insert')

test('private adapter permits only exact templates and binds every branch of a head query', async (t) => {
  const { target, statements } = lab(t)
  const allowed = new Set(Array.from({ length: 8 }, (_, i) => forStream(i + 3)))
  const streams = [...allowed]
  const [a, b] = streams
  const other = forStream(11)
  const view = orderProjection(target, allowed, noInsert, () => true)
  allowed.add(other)
  for (const sql of [
    head + ' UNION ALL SELECT ?',
    head + ' UNION ' + head,
    head + ' UNION ALL ' + head + ' LIMIT 1',
    head + ';',
    ack + ' OR 1=1',
    revokeSql + '; SELECT 1',
    countSql + ' --',
    countSql.replace('AND revoked IS NULL', 'OR revoked IS NULL'),
    head.replace('DESC', 'ASC'),
    Array(9).fill(head).join(' UNION ALL '),
  ])
    assert.throws(() => view.prepare(sql), /PROJECTION_STATEMENT/)
  assert.throws(() => view.batch([]))
  const query = view.prepare(head + ' UNION ALL ' + head)
  for (const args of [[a, other], [a, 'board/day'], [other, b], [a, a], [a], [a, b, other], [a, 1]]) {
    assert.throws(() => query.bind(...args))
  }
  assert.throws(() => view.prepare(head).bind(other))
  assert.throws(() => view.prepare(head).all())
  assert.throws(() => orderProjection(target, new Set(['board/day']), noInsert, () => true))
  assert.deepEqual(statements, [])
  const bound = query.bind(a, b)
  assert.throws(() => bound.bind(a, other))
  assert.throws(() => bound.first())
  await bound.all()
  assert.throws(() => bound.all())
  await view
    .prepare(Array(8).fill(head).join(' UNION ALL '))
    .bind(...streams)
    .all()
  assert.equal(statements.length, 2)
})

test('withdrawals and acknowledgements enforce arity, approved streams, integer times and required digests', async (t) => {
  const { target, statements } = lab(t)
  const a = forStream(3)
  const other = forStream(4)
  const view = orderProjection(target, new Set([a]), noInsert, () => true)
  const hash = 'f'.repeat(64)
  for (const sql of [ack, countSql, revokeSql, countSql + ' AND digest=?', revokeSql + ' AND digest=?']) {
    const q = view.prepare(sql)
    const update = sql.startsWith('UPDATE')
    const lead = update ? [end] : []
    const tail = sql.endsWith('digest=?') ? [hash] : []
    assert.throws(() => q.bind(...lead, other, end, ...tail))
    assert.throws(() => q.bind(...lead, a, end, ...tail, hash))
    for (const value of [0, -1, Number.MAX_SAFE_INTEGER + 1, 1.5, '42'])
      assert.throws(() => q.bind(...lead, a, value, ...tail))
    if (update) assert.throws(() => q.bind(0, a, end, ...tail))
    if (tail.length) {
      assert.throws(() => q.bind(...lead, a, end))
      assert.throws(() => q.bind(...lead, a, end, 'bad'))
    }
    const match = q.bind(...lead, a, end, ...tail)
    assert.throws(() => (update ? match.first() : match.all()))
  }
  assert.deepEqual(statements, [])
})

test('the exact insert must bind its own stream, generation, cutoff, digest and verified frame', async (t) => {
  const { db, run, row, target, statements } = lab(t)
  const a = await stage(db)
  assert.equal((await run({ initialize: true })).status, 'CURRENT')
  const insert = statements.find((text) => text.startsWith('INSERT'))!
  statements.length = 0
  const copy = row(a) as Stored
  const { stream, generation, cutoff, expires, payload } = copy
  const other = forStream(4)
  const args = [
    stream,
    generation,
    cutoff,
    expires,
    copy.digest,
    payload,
    stream,
    generation,
    stream,
    cutoff,
  ]
  let intents = 0
  const view = orderProjection(
    target,
    new Set([stream, other]),
    () => {
      intents++
    },
    () => true,
  )
  assert.throws(() => view.prepare(insert + '; SELECT 1'))
  assert.throws(() => view.prepare(insert.replace('generation>=?', 'generation>?')))
  const q = view.prepare(insert)
  for (const [i, change] of [
    other,
    generation + 1,
    cutoff - 1,
    expires + 1,
    '0'.repeat(64),
    '{}',
    other,
    generation - 1,
    other,
    cutoff + 1,
  ].entries()) {
    const values = args.slice()
    values[i] = change
    assert.throws(() => q.bind(...values), /PROJECTION_BINDING/)
  }
  const wrong = JSON.stringify({ ...JSON.parse(payload), stream: other })
  assert.throws(() => q.bind(...args.slice(0, 4), digest(wrong), wrong, ...args.slice(6)))
  assert.throws(() => q.bind(...args.slice(0, -1)))
  assert.throws(() => q.bind(...args, 1))
  const bound = q.bind(...args)
  assert.throws(() => bound.bind(...args))
  assert.throws(() => bound.first())
  assert.equal(intents, 0)
  assert.deepEqual(statements, [])
  await bound.all()
  assert.equal(intents, 1)
  assert.deepEqual(statements, [insert])
})

test('missing, empty, stale, discontinuous and behind streams remain distinct from current orders', async (t) => {
  const { db, run, calls } = lab(t)
  assert.equal((await run()).status, 'BLOCKED')
  assert.equal(calls.length, 0)
  const empty = await run({ initialize: true })
  assert.equal(empty.status, 'WAITING')
  assert.equal(empty.pending, 1)
  const a = await stage(db)
  db.sql.exec('PRAGMA query_only=ON')
  const ok = await run()
  assert.equal(ok.status, 'CURRENT')
  assert.equal(ok.ready, 1)
  assert.equal(ok.verified, 1)
  const gap = await run({ targets: [{ wallet: addr(3), checked: begin - 1 }] })
  const behind = await run({ targets: [{ wallet: addr(3), checked: end + 1 }] })
  assert.deepEqual([gap.status, gap.gap, behind.status, behind.behind], ['WAITING', 1, 'WAITING', 1])
  const stale = await run({ clock: () => end + 120 })
  assert.deepEqual([stale.status, stale.stale, stale.verified], ['WAITING', 1, 0])
  const text = JSON.stringify([empty, ok, gap, behind, stale])
  for (const secret of [addr(3), a.id, a.digest, 'private-pair', 'cursor', 'payload', 'orders/'])
    assert.ok(!text.includes(secret))
})

test('durable finite pass rechecks all earlier targets and never trusts a damaged head', async (t) => {
  const { db, sql, run, reopen, checkpoint } = lab(t, [3, 4], true)
  const a = await stage(db)
  await stage(db, 4)
  const first = await run({ initialize: true, limit: 1 })
  assert.equal(first.status, 'MORE')
  assert.equal(first.ready, 1)
  assert.ok(checkpoint().cursor)
  reopen()
  const last = await run({ limit: 1 })
  assert.deepEqual([last.status, last.ready, last.verified], ['CURRENT', 2, 1])
  assert.deepEqual(checkpoint(), {})
  assert.equal((await run({ limit: 1 })).status, 'MORE')
  sql.prepare("UPDATE pnl_publications SET payload='{}' WHERE stream=?").run(a.stream)
  const bad = await run({ limit: 1 })
  assert.equal(bad.status, 'RETRY')
  assert.equal(bad.invalid, 1)
  assert.equal(bad.ready, 1)
})

test('mandatory source replay rejects changed approvals before any attempted publication', async (t) => {
  const { db, run, calls } = lab(t)
  await stage(db)
  db.sql.exec("DELETE FROM approvals WHERE purpose='finality'")
  const result = await run({ initialize: true })
  assert.equal(result.status, 'RETRY')
  assert.equal(result.ready, 0)
  assert.equal(result.verified, 0)
  assert.equal(calls.includes('insert'), false)
})

test('the final comparison rejects a vanished confirmed head and an expiry during readback', async (t) => {
  const { db, sql, run, fault } = lab(t)
  await stage(db)
  let reads = 0
  fault.before = (op) => {
    if (op === 'read' && ++reads === 2) sql.exec('DELETE FROM pnl_publications')
  }
  const gone = await run({ initialize: true })
  assert.deepEqual([gone.status, gone.verified, gone.mismatch, gone.ready], ['RETRY', 1, 1, 0])
  let now = end + 10
  reads = 0
  delete fault.before
  fault.after = (op) => {
    if (op === 'read' && ++reads === 2) now = end + 120
  }
  const stale = await run({ clock: () => now })
  assert.deepEqual([stale.status, stale.stale, stale.ready], ['WAITING', 1, 0])
})

test('an existing publication with no originating staged row is not an ordinary empty archive', async (t) => {
  const author = lab(t)
  await stage(author.db)
  assert.equal((await author.run({ initialize: true })).status, 'CURRENT')
  const other = lab(t)
  const row = author.sql.prepare('SELECT * FROM pnl_publications').get()!
  other.sql.prepare('INSERT INTO pnl_publications VALUES(?,?,?,?,?,?,?)').run(...Object.values(row))
  const orphan = await other.run({ initialize: true })
  assert.deepEqual([orphan.status, orphan.mismatch, orphan.ready], ['RETRY', 1, 0])
  assert.deepEqual(other.calls, ['read'])
})

test('refuses a mixed archive, different binding, changed wallet roster and unsafe journals', async (t) => {
  const { db, sql, run, calls, journal } = lab(t)
  const a = await stage(db)
  for (const bad of [0, 33, 0.5])
    assert.equal((await run({ initialize: true, limit: bad })).status, 'BLOCKED')
  for (const target of [db.sql, sql])
    assert.equal((await run({ initialize: true, journal: target })).status, 'BLOCKED')
  assert.equal((await run({ initialize: true })).status, 'CURRENT')
  calls.length = 0
  assert.equal((await run({ scope: 'another' })).status, 'BLOCKED')
  assert.equal((await run({ targets: [{ wallet: addr(4), checked: begin }] })).status, 'BLOCKED')
  await stageOperations(db, a.id, end + 7)
  const mixed = await run()
  assert.deepEqual([mixed.status, mixed.phase], ['BLOCKED', 'SCOPE'])
  journal().exec("UPDATE order_checkpoint SET value='private-corruption'")
  const broken = await run()
  assert.deepEqual([broken.status, broken.phase], ['BLOCKED', 'JOURNAL'])
  assert.equal(calls.length, 0)
})

test('the revocation sweep must finish cleanly before any new insert', async (t) => {
  const { db, sql, run, row, calls, revoke } = lab(t, [3, 4])
  const a = await stage(db)
  assert.equal((await run({ initialize: true })).ready, 1)
  revoke(a.id)
  const b = await stage(db, 4)
  calls.length = 0
  sql.exec('CREATE TRIGGER lost BEFORE UPDATE ON pnl_publications BEGIN SELECT RAISE(IGNORE); END')
  assert.equal((await run()).status, 'RETRY')
  assert.ok(!calls.includes('insert'))
  assert.equal(row(a)?.revoked, null)
  sql.exec('DROP TRIGGER lost')
  const next = await run()
  assert.equal(next.withdrawals, 1)
  assert.equal(next.invalid, 1)
  assert.equal(row(a)?.revoked, end + 10)
  assert.equal(row(b)?.revoked, null)
  assert.ok(calls.indexOf('revoke') < calls.indexOf('insert'))
})

test('a failed write-ahead checkpoint allows neither INSERT nor a spurious withdrawal', async (t) => {
  const { db, run, calls, journal } = lab(t)
  await run({ initialize: true })
  await stage(db)
  calls.length = 0
  journal().exec(
    "CREATE TRIGGER full BEFORE UPDATE ON order_checkpoint BEGIN SELECT RAISE(ABORT,'private disk error'); END",
  )
  const result = await run()
  assert.deepEqual([result.status, result.phase], ['BLOCKED', 'JOURNAL'])
  assert.deepEqual(calls, [])
  assert.doesNotMatch(JSON.stringify(result), /private/)
  journal().exec('DROP TRIGGER full')
  assert.equal((await run()).status, 'CURRENT')
})

test('a committed write interrupted before acknowledgement is recovered before any new publication', async (t) => {
  const { db, run, calls, row, fault, journal, reopen, checkpoint } = lab(t, [3, 4], true)
  const a = await stage(db)
  const b = await stage(db, 4)
  fault.after = (op) => {
    if (op !== 'insert') return
    assert.deepEqual(checkpoint().writing, {
      stream: a.stream,
      generation: a.generation,
      digest: a.digest,
    })
    journal().close()
    throw Error('private outage')
  }
  fault.before = (op) => {
    if (op === 'revoke') throw Error('offline')
  }
  const crash = await run({ initialize: true })
  assert.equal(crash.status, 'BLOCKED')
  assert.equal(row(a)?.revoked, null)
  assert.equal(row(b), undefined)
  reopen()
  delete fault.after
  calls.length = 0
  const retry = await run()
  assert.deepEqual([retry.status, retry.phase], ['RETRY', 'RECOVERY'])
  assert.deepEqual(calls, ['revoke'])
  delete fault.before
  const recovery = await run()
  assert.equal(recovery.status, 'RECOVERED')
  assert.equal(recovery.compensated, 1)
  assert.equal(row(a)?.revoked, end + 10)
  assert.equal(row(b), undefined)
  assert.deepEqual(checkpoint(), {})
  const fresh = await stageTape(db, a.id, end + 9)
  assert.equal((await run()).status, 'CURRENT')
  assert.equal(row(a)?.revoked, end + 10)
  assert.equal(row(fresh)?.revoked, null)
  assert.equal(row(b)?.revoked, null)
})

test('unconfirmed compensation cannot revoke a different digest at the same generation', async (t) => {
  const { db, sql, run, row, fault, checkpoint } = lab(t)
  const a = await stage(db)
  fault.before = (op) => {
    if (op === 'ack' || op === 'revoke') throw Error('not acknowledged')
  }
  const error = await run({ initialize: true })
  assert.equal(error.status, 'RETRY')
  assert.equal(checkpoint().writing.digest, a.digest)
  delete fault.before
  sql.prepare('UPDATE pnl_publications SET digest=?').run('0'.repeat(64))
  assert.equal((await run()).status, 'RECOVERED')
  assert.equal(row(a)?.revoked, null)
  assert.equal((await run()).status, 'RETRY')
  assert.equal(row(a)?.revoked, null)
})

test('single-writer protection covers async reentry and a second file connection', async (t) => {
  const { db, run, file } = lab(t, [3], true)
  await stage(db)
  const pending = run({ initialize: true })
  assert.equal((await run()).status, 'BLOCKED')
  assert.equal((await pending).status, 'CURRENT')
  const second = new DatabaseSync(file)
  try {
    const other = await run({ journal: second })
    assert.deepEqual([other.status, other.phase], ['BLOCKED', 'JOURNAL'])
  } finally {
    second.close()
  }
})
