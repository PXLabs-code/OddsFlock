import { existsSync, statfsSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync, constants as sqlite } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import { seconds } from '@/services/cache/store'
import { archive, verifyArchives } from './archive'
import { adapter } from './database'
import { enroll } from './enroll'
import { privatePath, publish, read, save, writeReport } from './files'
import { requireLocal } from './metrics'
import {
  activate,
  cadence,
  checkRun,
  closePulse,
  fresh,
  getRun,
  note,
  progress,
  pulse,
  report,
  state,
} from './observation'
import type { OrderBinding } from './orders'
import { present, type Report } from './present'
import { selectTargets, validateTargets } from './targets'

export function safeReason(e: unknown) {
  const message = e instanceof Error ? e.message : ''
  return /^(?:MAC|ARCHIVE)_[A-Za-z0-9_-]{1,64}$/.test(message)
    ? message
    : message === 'UNBALANCED'
      ? 'MAC_UNBALANCED'
      : 'MAC_LOCAL_ERROR'
}

export function space(dir: string) {
  const fs = statfsSync(dir)
  return Math.floor((fs.bavail * fs.bsize) / 1048576)
}
function enough(dir: string) {
  requireLocal(space(dir) >= 512, 'LOW_DISK')
}

// Only the operator can append these small setup and shutdown records. Raw
// scans and ledger rows have their own indexed, compressed evidence store.
export function remember(dir: string, phase: string, code: string, slot?: number) {
  const name = 'operator.ndjson'
  const old = existsSync(privatePath(dir, name)) ? read(dir, name) : ''
  requireLocal(/^[a-z-]+$/.test(phase) && /^[A-Za-z0-9_-]+$/.test(code), 'LOG')
  save(dir, name, old + JSON.stringify({ at: seconds(), phase, code, slot }) + '\n', true)
}

export async function prepare(dir: string, explicit?: string[]) {
  requireLocal(!existsSync(privatePath(dir, 'cohort.sqlite')), 'EXISTS')
  enough(dir)
  const result = await selectTargets(explicit)
  save(dir, 'plan.json', JSON.stringify({ version: 1, ...result }, null, 2) + '\n', true)
  remember(dir, 'prepare', 'DATA_READY')
  return {
    stage: 'PREPARED',
    source: result.source,
    targets: result.targets.length,
    checkedAt: result.checkedAt,
    trades: result.samples.map((s) => s.trades),
    buys: result.samples.map((s) => s.buys),
    accounts: 0,
  }
}

export function plan(dir: string) {
  const entry = JSON.parse(read(dir, 'plan.json'))
  requireLocal(entry.version === 1, 'FORMAT')
  return validateTargets(entry.targets)
}

async function commission(dir: string, targets: string[], signal: AbortSignal) {
  enough(dir)
  // The operator may run days after preparing the list. Recheck the same
  // addresses and a current two-sided book. Do not replace a quiet wallet.
  const confirmed = await selectTargets(targets)
  save(dir, 'confirmed.json', JSON.stringify(confirmed, null, 2) + '\n', true)
  requireLocal(!signal.aborted, 'CANCELLED')
  const db = fresh()
  try {
    let ready = 0
    try {
      await enroll(adapter(db), targets, (slot) => {
        ready = slot
        if (signal.aborted) throw Error('MAC_CANCELLED')
        if (slot % 10 === 0) {
          remember(dir, 'enroll', 'PASSWORD_CHECKED', slot)
          console.log(JSON.stringify({ stage: 'PASSWORD_CHECKED', slot, total: 100 }))
        }
      })
    } catch (error) {
      remember(dir, 'enroll', signal.aborted ? 'MAC_CANCELLED' : safeReason(error), ready)
      if (signal.aborted) throw Error('MAC_CANCELLED')
      throw error
    }
    requireLocal(!signal.aborted, 'CANCELLED')
    activate(db, targets)
    report(db, true)
    publish(dir, db)
    remember(dir, 'enroll', 'ACTIVATED')
  } finally {
    db.close()
  }
}

// Check the private identity before making any schema, journal or state
// change. The file and any sidecars must all be owned single-link files.
export function connect(dir: string, targets: string[], readOnly = false) {
  const file = privatePath(dir, 'cohort.sqlite')
  requireLocal(existsSync(file), 'NOT_STARTED')
  for (const suffix of ['-wal', '-shm', '-journal']) privatePath(dir, 'cohort.sqlite' + suffix)
  const db = new DatabaseSync(file, { readOnly, timeout: 5000, enableForeignKeyConstraints: true })
  try {
    db.exec('PRAGMA trusted_schema=OFF')
    checkRun(db, targets)
    if (!readOnly) {
      requireLocal(db.prepare('PRAGMA journal_mode=WAL').get()?.journal_mode === 'wal', 'WAL')
      db.exec('PRAGMA synchronous=FULL; PRAGMA fullfsync=ON; PRAGMA checkpoint_fullfsync=ON')
    }
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

export function compact(db: DatabaseSync, dir: string, all = false) {
  if (
    !all &&
    !db
      .prepare(
        `SELECT 1 FROM mac_archives WHERE compressed IS NULL
      UNION ALL SELECT 1 FROM (SELECT 1 FROM paper_test_events WHERE kind IN ('CLAIMED','SCANNED','FAILED','LOST') LIMIT 1 OFFSET 4095)
      UNION ALL SELECT 1 FROM (SELECT 1 FROM paper_history LIMIT 1 OFFSET 4095) LIMIT 1`,
      )
      .get()
  )
    return
  const { metrics } = progress(db)
  do {
    enough(dir)
    const n = archive(db, dir, metrics)
    if (!n) break
  } while (all)
}

export function verify(db: DatabaseSync, dir: string) {
  requireLocal(
    db.prepare('PRAGMA integrity_check').get()?.integrity_check === 'ok' &&
      !db.prepare('PRAGMA foreign_key_check').get(),
    'INTEGRITY',
  )
  const { metrics: m } = progress(db)
  const a = verifyArchives(db, dir)
  const hot = db
    .prepare(
      `SELECT count(*) AS n FROM paper_test_events
    WHERE kind IN ('CLAIMED','SCANNED','LOST','FAILED')`,
    )
    .get()!
  const history = db.prepare('SELECT count(*) AS n FROM paper_history').get()!
  const data = report(db)
  requireLocal(
    !a.pending &&
      a.events + Number(hot.n) === m.claims + m.scanned + m.failed + m.lost &&
      a.history + Number(history.n) === m.history,
    'ARCHIVE_TOTAL',
  )
  return {
    integrity: 'OK',
    files: a.files,
    bytes: a.bytes,
    events: a.events + Number(hot.n),
    history: m.history,
    pending: data.pending,
    accounts: data.balances.total.count,
    plans: data.plans.length,
  }
}

export function summary(data: Report) {
  const b = data.balances.total
  return {
    state: data.state,
    started: data.started,
    ends: data.ends,
    asOf: data.asOf,
    lastPulse: data.lastPulse,
    reportAgeSeconds: Math.max(0, seconds() - data.generated),
    accounts: b.count,
    plans: data.plans.length,
    claims: data.claims,
    scanned: data.scanned,
    failed: data.failed,
    lost: data.lost,
    pending: data.pending,
    missed: data.missed,
    interrupted: data.interrupted,
    due: data.due,
    channels: data.latencies.filter((s) => s.wallet === 'ALL'),
    virtualUSD: {
      capital: b.capital / 1e6,
      realized: b.realized / 1e6,
      equity: b.equity === null ? null : b.equity / 1e6,
      roi: b.roi,
    },
    positions: b.positions,
    unpriced: b.partial + b.stale + b.missing,
  }
}

export function latest(dir: string) {
  const r: Report = JSON.parse(read(join(dir, 'reports'), 'summary.json'))
  return summary(r)
}
export function exportReport(db: DatabaseSync, dir: string, snapshot = false) {
  const data = report(db, snapshot)
  writeReport(dir, present(data))
  return summary(data)
}

// A private operator may explicitly attach an already-opened independent
// archive and durable journal. The ordinary CLI cannot select them. Only a
// complete supervisor readback enables consumption. A denied read uses the
// product's ORDERS_INCOMPLETE path while public activity remains independent.
async function supervisedPulse(db: DatabaseSync, binding?: OrderBinding) {
  let deny = false
  if (binding) {
    const { publishOrders } = await import('./orders')
    const result = await publishOrders(db, binding)
    db.prepare('INSERT INTO mac_order_checks(at,status,summary) VALUES(?,?,?)').run(
      seconds(),
      result.status,
      JSON.stringify(result),
    )
    requireLocal(result.status !== 'BLOCKED', 'ORDER_BINDING')
    deny = result.status !== 'CURRENT'
  } else {
    requireLocal(
      !db.prepare("SELECT 1 FROM mac_log WHERE kind='ORDER_BINDING' LIMIT 1").get() &&
        !db.prepare('SELECT 1 FROM pnl_publications LIMIT 1').get(),
      'ORDER_BINDING_REQUIRED',
    )
  }
  if (seconds() >= getRun(db).ends) return
  if (deny)
    db.setAuthorizer((action, table) =>
      action === sqlite.SQLITE_READ && table === 'pnl_publications'
        ? sqlite.SQLITE_DENY
        : sqlite.SQLITE_OK,
    )
  try {
    await pulse(db)
  } finally {
    if (deny) db.setAuthorizer(null)
  }
}

export async function run(dir: string, signal: AbortSignal, minutes?: number, orders?: OrderBinding) {
  const targets = plan(dir)
  if (orders) requireLocal(existsSync(privatePath(dir, 'cohort.sqlite')), 'ORDER_NOT_COMMISSIONED')
  if (!existsSync(privatePath(dir, 'cohort.sqlite'))) await commission(dir, targets, signal)
  const db = connect(dir, targets)
  try {
    const original = getRun(db)
    if (original.finished !== null) return exportReport(db, dir)
    closePulse(db, 'INTERRUPTED')
    if (seconds() >= original.ends) {
      state(db, 'EXPIRED')
      compact(db, dir, true)
      return exportReport(db, dir, true)
    }
    enough(dir)
    state(db, 'RUNNING')
    const until = Math.min(original.ends * 1000, minutes ? Date.now() + minutes * 60_000 : Infinity)
    let next = Date.now()
    let nextReport = next + 60_000
    console.log(JSON.stringify(exportReport(db, dir, true)))
    let binding = orders
    while (!signal.aborted && Date.now() < until) {
      enough(dir)
      await supervisedPulse(db, binding)
      if (binding?.initialize) binding = { ...binding, initialize: false }
      compact(db, dir)
      if (Date.now() >= nextReport) {
        console.log(JSON.stringify(exportReport(db, dir, true)))
        nextReport = Date.now() + 60_000
      }
      // One clock, no overlapping requests, no replay of missed schedule
      // slots. The next real scan uses the persisted strategy cursors.
      const interval = cadence * 1000
      const now = Date.now()
      next += Math.max(1, Math.floor((now - next) / interval) + 1) * interval
      if (!signal.aborted && now < until) {
        try {
          await wait(Math.max(0, Math.min(next, until) - now), undefined, { signal })
        } catch (e) {
          if (!signal.aborted) throw e
        }
      }
    }
    state(db, seconds() >= original.ends ? 'EXPIRED' : 'PAUSED')
    compact(db, dir, true)
    return exportReport(db, dir, true)
  } catch (error) {
    // A collection error must leave its outstanding pulse and all raw rows
    // intact. A later restart can retry from the last atomic checkpoint.
    try {
      note(db, 'HALTED', safeReason(error).toUpperCase())
      if (
        !db.prepare("SELECT 1 FROM mac_pulses WHERE outcome='OPEN'").get() &&
        getRun(db).state === 'RUNNING'
      )
        state(db, 'PAUSED')
    } catch {
      /* Disk errors can also prevent a new diagnostic write. */
    }
    throw error
  } finally {
    db.close()
  }
}

export function maintain(dir: string, action: 'verify' | 'report' | 'stop' | 'archive') {
  const db = connect(dir, plan(dir), action === 'verify')
  try {
    if (action === 'verify') return verify(db, dir)
    let capture = false
    const run = getRun(db)
    if (run.finished === null) {
      closePulse(db, 'INTERRUPTED')
      if (action === 'stop' || seconds() >= run.ends) {
        state(db, action === 'stop' ? 'STOPPED' : 'EXPIRED')
        capture = true
      } else if (run.state === 'RUNNING') state(db, 'PAUSED')
    }
    if (action === 'archive' || action === 'stop') compact(db, dir, true)
    return exportReport(db, dir, capture)
  } finally {
    db.close()
  }
}
