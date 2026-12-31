// Optional, private, one-step bridge. No file selection, network, review,
// staging, externally selected cursor or application credentials.
import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import { basename, dirname } from 'node:path'
import { constants as sqlite, DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import type { Database } from '@/database/store'
import { ticket } from '@/features/reconciliation/signals'
import { Archive, seconds } from '../reconciliation/archive'
import { superviseOrders } from '../reconciliation/order-supervisor'
import { transaction } from './database'
import { privatePath } from './files'
import { requireLocal } from './metrics'
import { checkRun, fresh, getRun, note } from './observation'

export type OrderBinding = {
  archive: Archive
  journal: DatabaseSync
  scope: string
  initialize?: boolean
}
type Summary = Awaited<ReturnType<typeof superviseOrders>>
const active = new Set<string>()

function config(binding: OrderBinding) {
  const keys = ['archive', 'journal', 'scope', 'initialize']
  requireLocal(
    Object.getPrototypeOf(binding) === Object.prototype &&
      Reflect.ownKeys(binding).every(
        (k) =>
          typeof k === 'string' &&
          keys.includes(k) &&
          'value' in Object.getOwnPropertyDescriptor(binding, k)!,
      ) &&
      keys.slice(0, 3).every((k) => Object.hasOwn(binding, k)),
    'ORDER_CONFIG',
  )
  const { archive, journal, scope, initialize = false } = binding
  requireLocal(
    Object.getPrototypeOf(archive) === Archive.prototype &&
      !Object.hasOwn(archive, 'readOnly') &&
      archive.readOnly &&
      !Object.hasOwn(archive, 'directReader') &&
      archive.directReader &&
      typeof scope === 'string' &&
      /^[a-z0-9-]{1,64}$/.test(scope) &&
      typeof initialize === 'boolean',
    'ORDER_CONFIG',
  )
  return { archive, journal, scope, initialize }
}

// Bind to the already-opened local files. The operator retains ownership
// of all three connections, including the supervisor's exclusive journal.
function identity(db: DatabaseSync) {
  requireLocal(
    Object.getPrototypeOf(db) === DatabaseSync.prototype &&
      db.isOpen &&
      !db.isTransaction &&
      !db.prepare("SELECT 1 FROM pragma_database_list WHERE name NOT IN ('main','temp')").get() &&
      !db.prepare('SELECT 1 FROM temp.sqlite_schema LIMIT 1').get(),
    'ORDER_HANDLE',
  )
  const path = db.location()
  requireLocal(path && privatePath(dirname(path), basename(path)) === path, 'ORDER_FILE')
  for (const suffix of ['-shm', '-wal', '-journal']) privatePath(dirname(path), basename(path) + suffix)
  const info = lstatSync(path, { bigint: true })
  return { path, id: info.dev + '/' + info.ino }
}

function positions(db: DatabaseSync, scope: string) {
  const run = checkRun(db, getRun(db).targets)
  const now = seconds()
  requireLocal(
    run.state === 'RUNNING' &&
      run.finished === null &&
      run.started <= now &&
      now < run.ends &&
      !db.prepare("SELECT 1 FROM mac_pulses WHERE outcome='OPEN'").get(),
    'ORDER_RUN',
  )
  // checkRun verifies both plan slots and the exact cohort assignment. Do
  // not let a faster follower or the public plan advance the orders cursor.
  const rows = db
    .prepare(
      `SELECT
      json_extract(a.portfolio,'$.plans[1].target.address') AS wallet,
      min(json_extract(a.portfolio,'$.plans[1].checked')) AS checked, count(*) AS n
    FROM paper_accounts a JOIN paper_test_accounts t USING(owner)
    WHERE t.run=? AND json_extract(a.portfolio,'$.plans[1].signalVersion')='orders-v1'
      AND json_type(a.portfolio,'$.plans[1].since')='integer'
      AND json_type(a.portfolio,'$.plans[1].checked')='integer'
      AND json_extract(a.portfolio,'$.plans[1].since') >= ?
      AND json_extract(a.portfolio,'$.plans[1].checked')
        BETWEEN json_extract(a.portfolio,'$.plans[1].since') AND ?
    GROUP BY wallet`,
    )
    .all(scope, run.started, now)
  return run.targets.map((wallet) => {
    const row = rows.find((r) => r.wallet === wallet)
    requireLocal(
      row?.n === 10 && typeof row.checked === 'number' && Number.isSafeInteger(row.checked),
      'ORDER_GROUP',
    )
    return { wallet, checked: row.checked }
  })
}

function structure(db: DatabaseSync) {
  return db
    .prepare(
      `SELECT name,type,sql FROM main.sqlite_schema
    WHERE tbl_name='pnl_publications' OR (type='trigger' AND tbl_name='mac_log') ORDER BY name`,
    )
    .all()
}
let expected: ReturnType<typeof structure> | undefined
function checkProjection(db: DatabaseSync) {
  if (!expected) {
    const reference = fresh()
    try {
      expected = structure(reference)
    } finally {
      reference.close()
    }
  }
  requireLocal(isDeepStrictEqual(structure(db), expected), 'ORDER_SCHEMA')
}

// orderProjection (inside superviseOrders) first pins every SQL template and
// every binding. SQLite's authorizer cannot see bound values. Restrict reads
// with a connection-local view and writes with independent row guards too.
function projection(db: DatabaseSync, wallets: string[]): Database {
  const streams = wallets.map((w) => ticket(w))
  requireLocal(
    streams.every((s) => /^orders\/0x[0-9a-f]{40}$/.test(s)),
    'ORDER_STREAM',
  )
  const allowed = streams.map((s) => "'" + s + "'").join(',')
  db.exec(`
    CREATE TEMP VIEW mac_heads AS SELECT * FROM main.pnl_publications WHERE stream IN (${allowed});
    CREATE TEMP TRIGGER mac_insert BEFORE INSERT ON main.pnl_publications
      WHEN NEW.stream NOT IN (${allowed}) BEGIN SELECT RAISE(ABORT,'MAC_ORDER_STREAM'); END;
    CREATE TEMP TRIGGER mac_revoke BEFORE UPDATE ON main.pnl_publications
      WHEN OLD.stream NOT IN (${allowed}) BEGIN SELECT RAISE(ABORT,'MAC_ORDER_STREAM'); END;`)
  const columns = new Set(['stream', 'generation', 'cutoff', 'expires', 'digest', 'payload', 'revoked'])
  let revoking = false
  db.setAuthorizer((action, table, column, schema, cause) => {
    const main = schema === 'main' && table === 'pnl_publications'
    const guard = cause === 'mac_insert' || cause === 'mac_revoke'
    const view = cause === 'mac_heads'
    if (action === sqlite.SQLITE_SELECT && (!cause || view || guard)) return sqlite.SQLITE_OK
    if (action === sqlite.SQLITE_FUNCTION && !cause && column === 'count') return sqlite.SQLITE_OK
    if (
      main &&
      !cause &&
      (action === sqlite.SQLITE_INSERT ||
        (action === sqlite.SQLITE_UPDATE && column === 'revoked' && revoking))
    )
      return sqlite.SQLITE_OK
    if (action === sqlite.SQLITE_READ && column && columns.has(column)) {
      if (schema === 'temp' && table === 'mac_heads' && !cause) return sqlite.SQLITE_OK
      if (main && (view || (guard && column === 'stream') || (!cause && revoking)))
        return sqlite.SQLITE_OK
    }
    return sqlite.SQLITE_DENY
  })
  const reject = (): never => {
    throw Error('MAC_ORDER_STATEMENT')
  }
  return {
    batch: reject,
    prepare(text) {
      revoking = text.startsWith('UPDATE pnl_publications SET revoked=')
      try {
        const query = db.prepare(text.replaceAll('FROM pnl_publications', 'FROM mac_heads'))
        return {
          first: reject,
          all: reject,
          bind(...values) {
            return {
              bind: reject,
              first: async <T>() => (query.get(...values) as T) ?? null,
              all: async <T>() => ({ results: query.all(...values) as T[] }),
            }
          },
        }
      } finally {
        revoking = false
      }
    },
  }
}

function bind(db: DatabaseSync, journal: DatabaseSync, detail: string, initialize: boolean) {
  // Even BEGIN IMMEDIATE succeeds on a read-only SQLite connection. Verify
  // write authority on the caller's own handle without changing a single row.
  db.prepare('UPDATE main.mac_log SET detail=detail WHERE 0').run()
  const rows = db.prepare("SELECT detail FROM mac_log WHERE kind='ORDER_BINDING' LIMIT 2").all()
  if (initialize) {
    requireLocal(
      !rows.length &&
        !db.prepare('SELECT 1 FROM pnl_publications LIMIT 1').get() &&
        journal.prepare('PRAGMA main.application_id').get()?.application_id === 0 &&
        journal.prepare('PRAGMA main.journal_mode').get()?.journal_mode === 'delete' &&
        !journal.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get(),
      'ORDER_COMMISSION',
    )
    // Reserve before the first possible intent. A crash during commissioning
    // requires review, never automatic reinitialization with an empty journal.
    note(db, 'ORDER_BINDING', detail)
  } else requireLocal(rows.length === 1 && rows[0].detail === detail, 'ORDER_BINDING')
}

export async function publishOrders(db: DatabaseSync, binding: OrderBinding): Promise<Summary> {
  let phase: Summary['phase'] = 'CONFIG'
  try {
    const { archive, journal, scope, initialize } = config(binding)
    const application = identity(db)
    const handles = [application, identity(archive.sql), identity(journal)]
    requireLocal(
      basename(application.path) === 'cohort.sqlite' &&
        typeof DatabaseSync.prototype.setAuthorizer === 'function' &&
        new Set(handles.map((h) => h.id)).size === 3 &&
        !active.has(application.id) &&
        journal.prepare('PRAGMA query_only').get()?.query_only === 0 &&
        archive.sql.prepare('PRAGMA query_only').get()?.query_only === 1 &&
        archive.sql.prepare('PRAGMA trusted_schema').get()?.trusted_schema === 0 &&
        archive.sql.prepare('PRAGMA application_id').get()?.application_id === 1347308593,
      'ORDER_HANDLES',
    )
    const detail = createHash('sha256')
      .update(JSON.stringify([scope, handles]))
      .digest('hex')
      .toUpperCase()
    const writer = new DatabaseSync(application.path, { timeout: 0 })
    active.add(application.id)
    try {
      writer.exec('PRAGMA trusted_schema=OFF; PRAGMA synchronous=FULL; PRAGMA fullfsync=ON')
      requireLocal(identity(writer).id === application.id, 'ORDER_FILE')
      checkProjection(writer)
      const targets = transaction(db, () => {
        const targets = positions(db, scope)
        phase = 'JOURNAL'
        bind(db, journal, detail, initialize)
        return targets
      })
      // Prove that the independent handle observes this exact commissioning.
      requireLocal(
        writer.prepare("SELECT 1 FROM mac_log WHERE kind='ORDER_BINDING' AND detail=?").get(detail),
        'ORDER_BINDING',
      )
      const target = projection(
        writer,
        targets.map((t) => t.wallet),
      )
      return await superviseOrders(archive, target, { journal, scope, initialize, targets, limit: 32 })
    } finally {
      active.delete(application.id)
      writer.close()
    }
  } catch {
    return {
      status: 'BLOCKED',
      phase,
      targets: 0,
      errors: 1,
      withdrawals: 0,
      compensated: 0,
      attempted: 0,
      verified: 0,
      ready: 0,
      pending: 0,
      stale: 0,
      invalid: 0,
      incomplete: 0,
      mismatch: 0,
      gap: 0,
      behind: 0,
      unreplayed: 0,
    }
  }
}
