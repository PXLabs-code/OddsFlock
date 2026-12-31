import { DatabaseSync } from 'node:sqlite'
import { isDeepStrictEqual } from 'node:util'
import { type Account, assertLedger } from '@/features/copy-trading/engine'
import { tick } from '@/features/portfolio/account-api'
import { seconds } from '@/services/cache/store'
import { key, unit } from '@/types/model'
import { adapter, checkMigrations, migrate, transaction } from './database'
import { archiveSchema } from './archive'
import { collect, initial, latencies, metricSchema, requireLocal, type Metrics } from './metrics'
import { returns } from './returns'
import { validateTargets } from './targets'
import type { Day, Report } from './present'

const daySeconds = 86400
export const duration = 30 * daySeconds
export const cadence = 5
type Run = {
  started: number
  ends: number
  state: Report['state']
  finished: number | null
  targets: string[]
}
type Clock = {
  lastPulse: number | null
  maxGap: number
  missed: number
  interrupted: number
  pulses: number
}
const schema = `
CREATE TABLE mac_run (
  id INTEGER PRIMARY KEY CHECK(id=1), version INTEGER NOT NULL CHECK(version=1),
  started INTEGER NOT NULL, ends INTEGER NOT NULL, state TEXT NOT NULL, finished INTEGER,
  targets TEXT NOT NULL, metrics TEXT NOT NULL, clock TEXT NOT NULL
) STRICT;
CREATE TABLE mac_pulses (
  id INTEGER PRIMARY KEY, began INTEGER NOT NULL, finished INTEGER, pulse TEXT,
  due INTEGER NOT NULL, leased INTEGER NOT NULL, outcome TEXT NOT NULL, claims INTEGER,
  scanned INTEGER, failed INTEGER, lost INTEGER, missed INTEGER NOT NULL, gap INTEGER NOT NULL
) STRICT;
CREATE UNIQUE INDEX mac_one_open ON mac_pulses(outcome) WHERE outcome='OPEN';
CREATE TABLE mac_daily(day INTEGER PRIMARY KEY, snapshot TEXT NOT NULL) STRICT;
CREATE TABLE mac_log(id INTEGER PRIMARY KEY, at INTEGER NOT NULL, kind TEXT NOT NULL, detail TEXT NOT NULL) STRICT;
CREATE TABLE mac_order_checks(
  id INTEGER PRIMARY KEY, at INTEGER NOT NULL, status TEXT NOT NULL, summary TEXT NOT NULL
) STRICT;
`

export function note(db: DatabaseSync, kind: string, detail = '') {
  requireLocal(/^[A-Z0-9_]+$/.test(kind) && /^[A-Z0-9_-]*$/.test(detail), 'LOG')
  db.prepare('INSERT INTO mac_log(at,kind,detail) VALUES(?,?,?)').run(seconds(), kind, detail)
}

function owners(db: DatabaseSync, targets: string[]) {
  const rows = db.prepare(`SELECT t.slot,a.portfolio FROM paper_accounts a
    JOIN paper_test_accounts t ON a.owner=t.owner WHERE a.owner GLOB 'test:*' ORDER BY t.slot`)
  const accounts = Array.from(rows.iterate(), (r, i) => {
    const account: Account = JSON.parse(String(r.portfolio))
    assertLedger(account)
    requireLocal(
      r.slot === i + 1 &&
        account.capital === 1000 * unit &&
        account.limit === 250 * unit &&
        account.plans.length === 2 &&
        account.plans[0].activityVersion === 'public-activity-v1' &&
        account.plans[1].signalVersion === 'orders-v1' &&
        account.plans.every(
          (p, j) =>
            p.target.source === 'wallet' &&
            p.target.address === targets[(i + j) % 10] &&
            p.paused === false &&
            p.version === j + 1 &&
            (j === 0 ? p.signalVersion === undefined : p.activityVersion === undefined) &&
            isDeepStrictEqual(p.rules, {
              capital: 1000,
              mode: 'fixed',
              value: 25,
              cap: 50,
              sync: true,
              stop: 0,
              take: 0,
              limit: 250,
            }),
        ),
      'ACCOUNT_CONFIG',
    )
    return { slot: i + 1, account }
  })
  requireLocal(
    accounts.length === 100 && db.prepare('SELECT count(*) AS n FROM paper_accounts').get()?.n === 100,
    'ACCOUNT_COUNT',
  )
  return accounts
}

export function fresh() {
  const db = new DatabaseSync(':memory:')
  db.exec('PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON')
  migrate(db)
  return db
}

// No user login is made longer-lived. Credentials only ever exist in the
// bootstrap memory database. The exported DB has no credential verifier,
// session, HTTP listener or connection to the production database.
export function activate(db: DatabaseSync, targets: string[]) {
  requireLocal(
    db.location() === null && isDeepStrictEqual(targets, validateTargets(targets)),
    'LOCAL_ONLY',
  )
  checkMigrations(db)
  return transaction(db, () => {
    const accounts = owners(db, targets)
    const now = seconds()
    // The strategy's lower bound precedes the account write. A second can
    // roll over between the two even with an in-memory SQLite database.
    const start = Math.min(...accounts.flatMap(({ account }) => account.plans.map((p) => p.since)))
    const firstReceipt = Number(
      db.prepare("SELECT min(recorded) AS t FROM paper_test_events WHERE kind='FOLLOW'").get()?.t,
    )
    const ends = start + duration
    requireLocal(
      Number.isSafeInteger(start) &&
        start > 0 &&
        firstReceipt >= start &&
        now >= firstReceipt &&
        now < ends &&
        accounts.every(
          ({ account: a }) =>
            a.capital === a.cash &&
            a.realized === 0 &&
            !a.lots.length &&
            a.plans.every(
              (p) => Number.isSafeInteger(p.since) && p.checked === p.since && p.since <= now,
            ),
        ),
      'BASELINE',
    )
    const verified = db
      .prepare(
        `SELECT count(*) AS n FROM paper_test_accounts t JOIN paper_accounts a
      ON a.owner=t.owner WHERE t.expires>? AND a.revision=2 AND a.lease=0 AND a.due>0
      AND (SELECT count(*) FROM paper_test_events WHERE owner=t.owner AND kind='PASSWORD_LOGIN')=1
      AND (SELECT count(*) FROM paper_test_events WHERE owner=t.owner AND kind='ENROLLED')=1
      AND (SELECT count(*) FROM paper_test_events WHERE owner=t.owner AND kind='FOLLOW')=2`,
      )
      .get(now)
    requireLocal(
      verified?.n === 100 &&
        db.prepare('SELECT count(DISTINCT run) AS n FROM paper_test_accounts').get()?.n === 1 &&
        db.prepare('SELECT count(*) AS n FROM paper_test_events').get()?.n === 400 &&
        !db.prepare('SELECT 1 FROM paper_sessions UNION ALL SELECT 1 FROM paper_history LIMIT 1').get(),
      'BASELINE_EVIDENCE',
    )
    requireLocal(db.prepare('DELETE FROM paper_passwords').run().changes === 100, 'CREDENTIALS')
    db.exec('DELETE FROM paper_mail_limits')
    db.exec(schema + metricSchema + archiveSchema)
    const clock: Clock = { lastPulse: null, maxGap: 0, missed: 0, interrupted: 0, pulses: 0 }
    const event = Number(db.prepare('SELECT max(id) AS n FROM paper_test_events').get()?.n)
    const m = initial(accounts, event)
    requireLocal(
      db.prepare('UPDATE paper_test_accounts SET expires=?').run(ends).changes === 100,
      'HORIZON',
    )
    db.prepare(`INSERT INTO mac_run VALUES(1,1,?,?,'PAUSED',NULL,?,?,?)`).run(
      start,
      ends,
      JSON.stringify(targets),
      JSON.stringify(m),
      JSON.stringify(clock),
    )
    note(db, 'ACTIVATED')
    return { started: start, ends }
  })
}

export function getRun(db: DatabaseSync): Run {
  const r = db
    .prepare('SELECT started,ends,state,finished,targets FROM mac_run WHERE id=1 AND version=1')
    .get()
  requireLocal(
    r &&
      Number(r.ends) - Number(r.started) === duration &&
      ['RUNNING', 'PAUSED', 'STOPPED', 'EXPIRED'].includes(String(r.state)),
    'FORMAT',
  )
  return { ...r, targets: validateTargets(JSON.parse(String(r.targets))) } as Run
}
export function progress(db: DatabaseSync) {
  const r = db.prepare('SELECT clock,metrics FROM mac_run WHERE id=1').get()
  requireLocal(r, 'FORMAT')
  return {
    clock: JSON.parse(String(r.clock)) as Clock,
    metrics: JSON.parse(String(r.metrics)) as Metrics,
  }
}
export function checkRun(db: DatabaseSync, targets: string[]) {
  checkMigrations(db)
  const run = getRun(db)
  requireLocal(isDeepStrictEqual(run.targets, targets), 'TARGET_MISMATCH')
  owners(db, targets)
  requireLocal(
    !db
      .prepare(
        `SELECT 1 FROM paper_passwords UNION ALL SELECT 1 FROM paper_sessions
    UNION ALL SELECT 1 FROM paper_test_accounts WHERE expires<>? LIMIT 1`,
      )
      .get(run.ends),
    'CREDENTIALS',
  )
  const stops = db.prepare("SELECT count(*) AS n FROM paper_test_events WHERE kind='STOPPED'").get()?.n
  requireLocal(stops === (run.finished === null ? 0 : 100), 'STOP_STATE')
  return run
}

function due(db: DatabaseSync, at: number) {
  return db
    .prepare(
      `SELECT count(*) AS due,coalesce(sum(lease>?),0) AS leased
      FROM paper_accounts WHERE due>0 AND due<=?`,
    )
    .get(at, at) as { due: number; leased: number }
}

// Record the intention before calling the product scheduler, including idle
// wakes. Never schedule earlier wall-clock timestamps to "make up" downtime.
export function beginPulse(db: DatabaseSync) {
  transaction(db, () => {
    const run = getRun(db)
    const now = seconds()
    requireLocal(run.state === 'RUNNING' && now < run.ends, 'INACTIVE')
    const { clock } = progress(db)
    const gap = now - (clock.lastPulse ?? run.started)
    requireLocal(gap >= 0, 'CLOCK_BACKWARD')
    const missed = Math.max(0, Math.floor(gap / cadence) - 1)
    const q = due(db, now)
    db.prepare(
      `INSERT INTO mac_pulses(began,due,leased,outcome,missed,gap) VALUES(?,?,?,'OPEN',?,?)`,
    ).run(now, q.due, q.leased, missed, gap)
    clock.missed += missed
    clock.maxGap = Math.max(clock.maxGap, gap)
    clock.lastPulse = now
    clock.pulses++
    db.prepare('UPDATE mac_run SET clock=? WHERE id=1').run(JSON.stringify(clock))
  })
}

// At most one outstanding wake. Close it and checkpoint the evidence in
// one transaction. An interrupted claim stays pending even after a later scan.
export function closePulse(db: DatabaseSync, outcome: 'OK' | 'ERROR' | 'INTERRUPTED', expected?: string) {
  return transaction(db, () => {
    const open = db.prepare("SELECT id FROM mac_pulses WHERE outcome='OPEN'").get()
    if (!open && outcome === 'INTERRUPTED') return
    requireLocal(open, 'NO_OPEN_PULSE')
    const { targets } = getRun(db)
    const { metrics: m, clock } = progress(db)
    const { claims, scanned, failed, lost } = m
    const id = collect(db, m, targets, expected)
    if (outcome !== 'OK') clock.interrupted++
    db.prepare(
      `UPDATE mac_pulses SET finished=?,outcome=?,pulse=?,claims=?,scanned=?,failed=?,lost=?
      WHERE id=?`,
    ).run(
      seconds(),
      outcome,
      id ?? null,
      m.claims - claims,
      m.scanned - scanned,
      m.failed - failed,
      m.lost - lost,
      open.id,
    )
    db.prepare('UPDATE mac_run SET clock=?,metrics=? WHERE id=1').run(
      JSON.stringify(clock),
      JSON.stringify(m),
    )
    if (outcome !== 'OK') note(db, outcome)
    return {
      claims: m.claims - claims,
      scanned: m.scanned - scanned,
      failed: m.failed - failed,
      lost: m.lost - lost,
    }
  })
}

export async function pulse(db: DatabaseSync) {
  beginPulse(db)
  let id: string
  try {
    id = await tick(adapter(db), 'paper-clock')
  } catch {
    closePulse(db, 'ERROR')
    throw Error('MAC_SCAN_WRITE')
  }
  return closePulse(db, 'OK', id)!
}

export function state(db: DatabaseSync, next: 'RUNNING' | 'PAUSED' | 'STOPPED' | 'EXPIRED') {
  transaction(db, () => {
    const run = getRun(db)
    if (run.finished !== null) {
      requireLocal(next === run.state, 'FINISHED')
      return
    }
    const now = seconds()
    requireLocal(!db.prepare("SELECT 1 FROM mac_pulses WHERE outcome='OPEN'").get(), 'OPEN_PULSE')
    if (now >= run.ends) next = 'EXPIRED'
    requireLocal(next !== 'EXPIRED' || now >= run.ends, 'EARLY_EXPIRY')
    let finished = null
    if (next === 'STOPPED' || next === 'EXPIRED') {
      finished = Math.min(now, run.ends)
      requireLocal(
        db
          .prepare(
            `UPDATE paper_accounts SET due=0,lease=0,revision=revision+1
        WHERE owner IN (SELECT owner FROM paper_test_accounts)`,
          )
          .run().changes === 100,
        'STOP',
      )
      requireLocal(
        db
          .prepare(
            `INSERT INTO paper_test_events(owner,recorded,kind,payload)
        SELECT owner,?,'STOPPED',? FROM paper_test_accounts`,
          )
          .run(now, JSON.stringify({ reason: next, finished })).changes === 100,
        'STOP',
      )
    }
    db.prepare('UPDATE mac_run SET state=?,finished=? WHERE id=1').run(next, finished)
    note(db, next)
  })
}

export function report(db: DatabaseSync, snapshot = false): Report {
  return transaction(
    db,
    () => {
      const run = getRun(db)
      requireLocal(!db.prepare("SELECT 1 FROM mac_pulses WHERE outcome='OPEN'").get(), 'OPEN_PULSE')
      const { clock, metrics: m } = progress(db)
      const pending = Number(db.prepare('SELECT count(*) AS n FROM mac_pending').get()?.n)
      requireLocal(m.claims === m.scanned + m.failed + m.lost + pending, 'PENDING')
      const generated = seconds()
      const asOf = run.finished ?? Math.min(run.ends, generated)
      requireLocal(asOf >= run.started && asOf >= (clock.lastPulse ?? 0), 'CLOCK_BACKWARD')
      const members = owners(db, run.targets).map(({ slot, account }) => {
        const plans = m.plans.filter((p) => p.slot === slot)
        const gains: Record<string, number> = {}
        requireLocal(plans.length === 2, 'PLANS')
        for (const p of account.plans) {
          const item = plans.find(
            (x) => x.wallet === p.target.address && x.feed === (p.activityVersion ?? p.signalVersion),
          )
          requireLocal(item && item.checked === p.checked, 'CHECKPOINT')
          requireLocal(
            account.lots.filter((l) => l.target === key(p.target)).reduce((s, l) => s + l.cost, 0) ===
              item.cost,
            'CHECKPOINT_COST',
          )
          gains[key(p.target)] = item.gain
        }
        return { slot, account, gains }
      })
      const balances = returns(members, asOf)
      const day = Math.min(30, 1 + Math.floor((asOf - run.started) / daySeconds))
      if (snapshot) {
        const values: Day[] = [...balances.groups, { ...balances.total, wallet: 'ALL' }].map((g) => {
          const slots = new Set(
            balances.accounts
              .filter((a) => g.wallet === 'ALL' || a.wallet === g.wallet)
              .map((a) => a.slot),
          )
          const plans = m.plans.filter((p) => slots.has(p.slot))
          return {
            day,
            at: asOf,
            wallet: g.wallet,
            capital: g.capital,
            realized: g.realized,
            equity: g.equity,
            profit: g.profit,
            roi: g.roi,
            fills: plans.reduce((s, p) => s + p.buys + p.sells, 0),
            timely: plans.reduce((s, p) => s + p.timely, 0),
          }
        })
        db.prepare('INSERT OR REPLACE INTO mac_daily VALUES(?,?)').run(day, JSON.stringify(values))
      }
      const daily: Day[] = db
        .prepare('SELECT snapshot FROM mac_daily ORDER BY day')
        .all()
        .flatMap((row) => JSON.parse(String(row.snapshot)))
      const saved = db
        .prepare(
          'SELECT count(*) AS archived,coalesce(sum(bytes),0) AS bytes FROM mac_archives WHERE compressed IS NOT NULL',
        )
        .get()!
      return {
        state: run.state,
        started: run.started,
        ends: run.ends,
        generated,
        asOf,
        ...clock,
        pending,
        due: due(db, asOf).due,
        claims: m.claims,
        scanned: m.scanned,
        failed: m.failed,
        lost: m.lost,
        archived: Number(saved.archived),
        bytes: Number(saved.bytes),
        balances,
        plans: m.plans.map(({ gain, unique, cost, ...plan }) => {
          void cost
          void gain
          void unique
          return plan
        }),
        latencies: latencies(db, m, run.targets),
        daily,
      }
    },
    !snapshot,
  )
}
