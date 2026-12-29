import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { readFileSync } from 'node:fs'
import { test, type TestContext } from 'node:test'
import type { Database, Statement } from '@/database/store'
import { Archive } from '../../scripts/reconciliation/archive'
import { dispatch, type DispatchCursor } from '../../scripts/reconciliation/dispatch'
import { recordReview } from '../../scripts/reconciliation/review'
import { relay } from '../../scripts/reconciliation/relay'
import { assess, stageOperations, stageTape } from '../../scripts/reconciliation/staging'
import { fixture } from './reconciliation-bundle'
import { begin, end } from './reconciliation-fixture'

const clock = () => end + 20

async function stage(db: Archive, serial: number) {
  // Addresses 1 and 2 are reserved counterparties in the receipt fixture.
  const { bundle, findings } = fixture(db, begin, serial + 2)
  recordReview(
    db,
    bundle,
    findings,
    'Synthetic projection tests for a local, disposable database.',
    end + 4,
  )
  const { id } = assess(db, bundle, end + 5)
  return { id, ...(await stageTape(db, id, end + 6)) }
}

type Method = 'insert' | 'ack' | 'copy' | 'withdraw' | 'check'
function env(t: TestContext) {
  const db = new Archive(':memory:')
  const sql = new DatabaseSync(':memory:')
  sql.exec(readFileSync('drizzle/0006_reconciliation.sql', 'utf8'))
  t.after(() => {
    db.close()
    sql.close()
  })
  const calls: Method[] = []
  const fault: { before?: (method: Method) => void; after?: (method: Method) => void } = {}
  const target: Database = {
    prepare(text) {
      assert.match(text, /pnl_publications/)
      const method: Method = text.startsWith('INSERT')
        ? 'insert'
        : text.startsWith('UPDATE')
          ? 'withdraw'
          : text.startsWith('SELECT COUNT')
            ? 'check'
            : text.startsWith('SELECT digest')
              ? 'ack'
              : 'copy'
      const query = sql.prepare(text)
      let args: (string | number)[] = []
      function execute<T>(action: () => T) {
        calls.push(method)
        fault.before?.(method)
        const value = action()
        fault.after?.(method)
        return value
      }
      const stmt: Statement = {
        bind(...values) {
          args = values
          return stmt
        },
        async first<T>() {
          return execute(() => (query.get(...args) as T) ?? null)
        },
        async all<T>() {
          return { results: execute(() => query.all(...args) as T[]) }
        },
      }
      return stmt
    },
    async batch() {
      throw Error('UNEXPECTED_BATCH')
    },
  }
  const run = (limit = 1, cursor?: DispatchCursor) => dispatch(db, target, { clock, limit, cursor })
  const withdraw = (id: string) =>
    db.sql.prepare('UPDATE assessments SET revoked=? WHERE id=?').run(clock(), id)
  const row = (key: { stream: string; generation: number }) =>
    sql
      .prepare('SELECT revoked,digest FROM pnl_publications WHERE stream=? AND generation=?')
      .get(key.stream, key.generation)
  const changes = () => db.sql.prepare('SELECT total_changes() AS n').get()?.n
  return { db, sql, calls, fault, target, run, withdraw, row, changes }
}

test('finite pages cover every latest stream, accept read-only replay and remain idempotent', async (t) => {
  const { db, sql, run, row, changes, calls } = env(t)
  for (const n of [0, 33, 1.5, NaN]) await assert.rejects(run(n))
  assert.equal((await run()).status, 'DONE')
  assert(!calls.length)
  const a = await stage(db, 1)
  const b = await stage(db, 2)
  const c = await stageOperations(db, a.id, end + 7)
  const x = await run()
  assert.equal(x.status, 'MORE')
  assert.equal(x.attempted, 1)
  assert.equal(row(a)?.digest, a.digest)
  assert(!row(b))
  const d = await stage(db, 3)
  db.sql.exec('PRAGMA query_only=ON')
  const before = changes()
  const y = await run(1, JSON.parse(JSON.stringify(x.cursor)))
  assert.equal(y.status, 'MORE')
  assert.equal(row(b)?.digest, b.digest)
  const z = await run(1, y.cursor)
  assert.equal(z.status, 'MORE')
  assert.equal(z.cursor, undefined)
  assert.equal(row(c)?.digest, c.digest)
  assert(!row(d))
  for (let i = 0; i < 2; i++) {
    const result = await run(4)
    assert.equal(result.status, 'DONE')
    assert.equal(result.verified, 4)
    assert.equal(result.errors, 0)
    assert.equal(sql.prepare('SELECT count(*) AS n FROM pnl_publications').get()?.n, 4)
  }
  assert.equal(row(d)?.digest, d.digest)
  assert.equal(changes(), before)
})

test('a failed withdrawal cannot hide its peers or admit a new publication before a clean sweep', async (t) => {
  const { db, run, row, withdraw, calls, sql } = env(t)
  const a = await stage(db, 1)
  const b = await stage(db, 2)
  assert.equal((await run(2)).status, 'DONE')
  const c = await stage(db, 3)
  withdraw(a.id)
  withdraw(b.id)
  calls.length = 0
  // Simulate a successful SQL response with no actual change.
  sql.exec('CREATE TRIGGER lost BEFORE UPDATE ON pnl_publications BEGIN SELECT RAISE(IGNORE); END')
  const x = await run()
  assert.equal(x.status, 'RETRY')
  assert.equal(x.errors, 1)
  sql.exec('DROP TRIGGER lost')
  const y = await run(1, x.cursor)
  assert.equal(y.status, 'RETRY')
  assert.equal(row(a)?.revoked, null)
  assert.equal(row(b)?.revoked, clock())
  assert(!calls.includes('insert'))
  const z = await run(1, y.cursor)
  assert.equal(z.status, 'MORE')
  assert(!row(c))
  const ok = await run(1, z.cursor)
  assert.equal(ok.status, 'DONE')
  assert.equal(row(a)?.revoked, clock())
  assert.equal(row(c)?.revoked, null)
  assert.deepEqual(calls.slice(-5), ['withdraw', 'check', 'insert', 'ack', 'copy'])
})

test('a new revocation behind a page cursor restarts the sweep and never exposes an older head', async (t) => {
  const { db, run, row, withdraw } = env(t)
  const a = await stage(db, 1)
  const b = await stage(db, 2)
  const latest = await stageTape(db, b.id, end + 7)
  const c = await stage(db, 3)
  assert.equal((await run(3)).verified, 3)
  assert(!row(b))
  const d = await stage(db, 4)
  db.sql
    .prepare('UPDATE staged SET revoked=? WHERE stream=? AND generation=?')
    .run(clock(), latest.stream, latest.generation)
  withdraw(c.id)
  const x = await run()
  assert.equal(x.status, 'MORE')
  assert.equal(row(latest)?.revoked, clock())
  withdraw(a.id)
  const y = await run(1, x.cursor)
  assert.equal(y.status, 'RETRY')
  assert(!row(d))
  assert.equal((await run(4, y.cursor)).status, 'DONE')
  assert.equal(row(a)?.revoked, clock())
  assert.equal(row(d)?.revoked, null)
  assert(!row(b))
})

test('an INSERT acknowledgement or either readback can fail after commit and still trigger guarded withdrawal', async (t) => {
  for (const step of ['insert', 'ack', 'copy'] as const) {
    const { db, run, row, fault, calls } = env(t)
    const a = await stage(db, 1)
    fault.after = (method) => {
      if (method === step) throw Error('untrusted error')
    }
    const result = await run()
    assert.equal(result.status, 'RETRY')
    assert.equal(result.verified, 0)
    assert.equal(row(a)?.revoked, clock())
    assert.deepEqual(calls.slice(-2), ['withdraw', 'check'])
    assert.doesNotMatch(JSON.stringify(result), /untrusted error/)
    delete fault.after
    assert.equal((await run()).status, 'RETRY')
    const fresh = await stageTape(db, a.id, end + 8)
    assert.equal((await run()).status, 'DONE')
    assert.equal(row(fresh)?.revoked, null)
    assert.equal(row(a)?.revoked, clock())
  }
})

test('a lost compensation survives a restart, blocks publication and is confirmed before a healthy peer', async (t) => {
  const { db, run, row, fault, calls } = env(t)
  const a = await stage(db, 1)
  const b = await stage(db, 2)
  fault.before = (method) => {
    if (method === 'ack' || method === 'withdraw') throw Error('temporary failure')
  }
  const x = await run(2)
  assert.equal(x.status, 'RETRY')
  assert.equal(x.verified, 0)
  assert.equal(row(a)?.revoked, null)
  assert.equal(x.cursor?.pending?.digest, a.digest)
  assert(!row(b))
  const damaged = JSON.parse(JSON.stringify(x.cursor))
  delete damaged.pending.digest
  const before = calls.length
  await assert.rejects(run(2, damaged), /BAD_CURSOR/)
  assert.equal(calls.length, before)
  const y = await run(2, JSON.parse(JSON.stringify(x.cursor)))
  assert.equal(y.status, 'RETRY')
  assert.equal(y.attempted, 0)
  assert.deepEqual(y.cursor?.pending, x.cursor?.pending)
  calls.length = 0
  delete fault.before
  const z = await run(2, y.cursor)
  assert.equal(z.status, 'RETRY')
  assert.equal(z.compensated, 1)
  assert.equal(z.verified, 1)
  assert.equal(row(a)?.revoked, clock())
  assert.equal(row(b)?.revoked, null)
  assert.deepEqual(calls.slice(0, 3), ['withdraw', 'check', 'insert'])
})

test('a conflicting pre-existing digest is never revoked as compensation for our rejected upload', async (t) => {
  const { db, sql, row, target } = env(t)
  const a = await stage(db, 1)
  sql
    .prepare('INSERT INTO pnl_publications VALUES(?,?,?,?,?,?,NULL)')
    .run(a.stream, a.generation, a.cutoff, a.expires, '0'.repeat(64), '{}')
  await assert.rejects(relay(db, target, a.stream, clock), /STALE_OR_CONFLICTING_PUBLICATION/)
  assert.equal(row(a)?.revoked, null)
  assert.equal(row(a)?.digest, '0'.repeat(64))
})

test('batch and direct relay agree on expired revoked heads without republishing older tapes', async (t) => {
  const { db, target, run, row, withdraw } = env(t)
  const a = await stage(db, 1)
  assert.equal((await run()).verified, 1)
  withdraw(a.id)
  const clock = () => a.expires + 1
  const result = await dispatch(db, target, { clock })
  assert.equal(result.status, 'DONE')
  assert.equal(result.withdrawals, 1)
  assert.equal(result.attempted, 0)
  assert.equal(row(a)?.revoked, clock())
})

test('a direct relay preserves the reason for rejecting a revoked but already expired tape', async (t) => {
  const { db, target, run, row, withdraw } = env(t)
  const a = await stage(db, 1)
  assert.equal((await run()).verified, 1)
  withdraw(a.id)
  const afterExpiry = () => a.expires + 1
  assert.equal((await relay(db, target, a.stream, afterExpiry)).status, 'INVALID')
  assert.equal(row(a)?.revoked, afterExpiry())
})

test('an in-flight fork stops later candidates and an uncommitted source is not a successful cycle', async (t) => {
  const { db, run, row, calls, fault, withdraw } = env(t)
  const a = await stage(db, 1)
  const b = await stage(db, 2)
  db.sql.exec('BEGIN')
  assert.equal((await run(2)).status, 'RETRY')
  assert(!calls.length)
  db.sql.exec('ROLLBACK')
  fault.after = (method) => {
    if (method === 'insert') withdraw(a.id)
  }
  const interrupted = await run(2)
  assert.equal(interrupted.status, 'RETRY')
  assert.equal(interrupted.attempted, 1)
  assert.equal(interrupted.verified, 0)
  assert.equal(row(a)?.revoked, clock())
  assert(!row(b))
  delete fault.after
  const resumed = await run(2, interrupted.cursor)
  assert.equal(resumed.withdrawals, 1)
  assert.equal(row(b)?.digest, b.digest)
  assert.equal((await run(2)).status, 'DONE')
})

test('a corrupt source binding cannot create a new staged stream or starve the next valid one', async (t) => {
  const { db, run, row, changes } = env(t)
  const a = await stage(db, 1)
  const b = await stage(db, 2)
  // A valid assessment without a corresponding staged tape must stay unstaged.
  const { bundle, findings } = fixture(db, begin, 5)
  recordReview(
    db,
    bundle,
    findings,
    'Third independent synthetic assessment for binding checks.',
    end + 4,
  )
  const { id } = assess(db, bundle, end + 5)
  db.sql.prepare('UPDATE constituents SET assessment=? WHERE stream=?').run(id, a.stream)
  const before = changes()
  const first = await run()
  assert.equal(first.status, 'RETRY')
  assert.equal(first.verified, 0)
  assert(!row(a))
  const second = await run(1, first.cursor)
  assert.equal(second.status, 'RETRY')
  assert.equal(row(b)?.digest, b.digest)
  assert.equal(changes(), before)
})
