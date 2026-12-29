// Single offline step. No database is opened here. The caller owns both
// handles and the private checkpoint. Never mount this in an application route.
import type { Database } from '@/database/store'
import { integer, requireFact } from '@/features/reconciliation/amount'
import { type Archive, seconds } from './archive'
import {
  assertStream,
  type Compensation,
  relayAfterWithdrawals,
  withdrawGeneration,
  WithdrawalPending,
} from './relay'

type Window = { after: number; through: number }
type Sweep = Window & { revoked: number; failed: boolean }
export type DispatchCursor = Window & {
  sweep?: Sweep
  failed: boolean
  // This is private recovery state, not a field for public monitoring.
  pending?: Compensation
}
type Options = { limit?: number; cursor?: DispatchCursor; clock?: () => number }
type Item = { id: number; stream: string; generation: number }
type Status = 'DONE' | 'MORE' | 'RETRY'

function checkWindow(window: Window & { failed: boolean }) {
  requireFact(
    integer(window.after) <= integer(window.through) && typeof window.failed === 'boolean',
    'BAD_CURSOR',
  )
}

// The staging table is append-only. A fork changes an old row in place,
// so a rowid watermark alone would miss a revocation behind the cursor.
function snapshot(db: Archive) {
  requireFact(!db.sql.isTransaction, 'OPEN_SOURCE_TRANSACTION')
  const x = db.sql
    .prepare('SELECT COALESCE(MAX(rowid),0) AS last, COUNT(revoked) AS revoked FROM staged')
    .get()!
  return { last: integer(Number(x.last)), revoked: integer(Number(x.revoked)) }
}

// Only compare these counters on the same open connection, within one
// call. Avoid recounting the full archive before each ordinary publication.
function version(db: Archive) {
  requireFact(!db.sql.isTransaction, 'OPEN_SOURCE_TRANSACTION')
  const x = db.sql
    .prepare('SELECT total_changes() AS local,data_version AS other FROM pragma_data_version')
    .get()!
  return x.local + '/' + x.other
}

function page(db: Archive, window: Window, now: number, limit: number, withdrawals: boolean) {
  const latest = `NOT EXISTS (SELECT 1 FROM staged newer
      WHERE newer.stream=s.stream AND newer.generation>s.generation)`
  const query = withdrawals
    ? `s.revoked IS NOT NULL AND (s.expires>? OR ${latest})`
    : `s.revoked IS NULL AND s.expires>? AND ${latest}`
  // Test expiry and revocation on the newest generation only. A revoked
  // or expired head must never cause a prior generation to be published.
  return db.sql
    .prepare(
      `SELECT s.rowid AS id,s.stream,s.generation FROM staged s
    WHERE s.rowid>? AND s.rowid<=? AND ${query}
    ORDER BY s.rowid LIMIT ?`,
    )
    .all(window.after, window.through, now, limit + 1) as Item[]
}

export async function dispatch(
  db: Archive,
  target: Database,
  { limit = 8, cursor, clock = seconds }: Options = {},
) {
  requireFact(integer(limit, 1) <= 32, 'DISPATCH_LIMIT')
  const time = () => integer(clock(), 1)
  const counts = { withdrawals: 0, compensated: 0, attempted: 0, verified: 0, errors: 0 }
  let state = cursor ? structuredClone(cursor) : undefined
  if (state) {
    checkWindow(state)
    if (state.sweep) {
      checkWindow(state.sweep)
      integer(state.sweep.revoked)
    }
    if (state.pending !== undefined) {
      const key = state.pending
      requireFact(
        state.failed && key && typeof key.digest === 'string' && /^[0-9a-f]{64}$/.test(key.digest),
        'BAD_CURSOR',
      )
      assertStream(key.stream)
      integer(key.generation, 1)
    }
  }
  const result = (status: Status) => ({ status, ...counts, cursor: state })
  try {
    // An ambiguous commit may require withdrawal even when the source
    // generation was never revoked. Do not discard this key on an outage.
    if (state?.pending) {
      try {
        await withdrawGeneration(target, state.pending, time())
        delete state.pending
        counts.compensated++
      } catch {
        counts.errors++
      }
    }
    let stamp = version(db)
    const start = snapshot(db)
    state ??= { after: 0, through: start.last, failed: false }
    const sweep = (state.sweep ??= {
      after: 0,
      through: start.last,
      revoked: start.revoked,
      failed: false,
    })
    requireFact(state.through <= start.last && sweep.through <= start.last, 'ARCHIVE_CHANGED')
    const invalid = page(db, sweep, time(), limit, true)
    for (const row of invalid.slice(0, limit)) {
      try {
        await withdrawGeneration(target, { stream: row.stream, generation: row.generation }, time())
        counts.withdrawals++
      } catch {
        sweep.failed = true
        counts.errors++
      }
      // Rotate past failed rows, but never admit publications until an
      // entire pass confirms all withdrawals, including those failures.
      sweep.after = row.id
    }
    if (invalid.length > limit)
      return result(sweep.failed || state.pending || state.failed ? 'RETRY' : 'MORE')
    delete state.sweep
    let revision = start.revoked
    const changed = () => {
      const current = version(db)
      if (current !== stamp) {
        stamp = current
        revision = snapshot(db).revoked
      }
      return revision !== sweep.revoked
    }
    if (sweep.failed || state.pending || changed()) return result('RETRY')

    const candidates = page(db, state, time(), limit, false)
    for (const item of candidates.slice(0, limit)) {
      if (changed()) return result('RETRY')
      counts.attempted++
      state.after = item.id
      try {
        const output = await relayAfterWithdrawals(db, target, item.stream, time, (generation) => {
          requireFact(generation === item.generation && !changed(), 'HEAD_CHANGED')
        })
        requireFact(output.status === 'VERIFIED', 'UNVERIFIED')
        counts.verified++
      } catch (error) {
        state.failed = true
        counts.errors++
        if (error instanceof WithdrawalPending) {
          state.pending = error.key
          return result('RETRY')
        }
      }
    }
    const end = snapshot(db)
    if (end.revoked !== sweep.revoked) return result('RETRY')
    if (candidates.length > limit) return result(state.failed ? 'RETRY' : 'MORE')
    // The next cycle starts at zero. This revisits failures and includes
    // rows appended during the previous finite pass without starving peers.
    const status = state.failed ? 'RETRY' : end.last !== state.through ? 'MORE' : 'DONE'
    state = undefined
    return result(status)
  } catch {
    counts.errors++
    return result('RETRY')
  }
}
