// Private Node process only. No CLI, network, file selection or scheduling.
// The operator supplies one dedicated pair of stores and a private journal.
import type { DatabaseSync } from 'node:sqlite'
import type { Database } from '@/database/store'
import { canonical, integer, requireFact } from '@/features/reconciliation/amount'
import { load, type Wire } from '@/features/reconciliation/publications'
import { ticket, validTape, type Tape } from '@/features/reconciliation/signals'
import { type Archive, seconds } from './archive'
import { dispatch, type DispatchCursor } from './dispatch'
import { orderProjection } from './order-projection'
import { digest } from './pages'
import { type Compensation, withdrawGeneration } from './relay'
import { latestStaged } from './staging'

export type OrderSupervisorOptions = {
  journal: DatabaseSync
  scope: string
  targets: readonly { wallet: string; checked: number }[]
  initialize?: boolean
  limit?: number
  clock?: () => number
}

type Checkpoint = {
  cursor?: DispatchCursor
  confirmed?: Compensation[]
  writing?: Compensation
}
const application = 0x4f464f31
const active = new WeakSet<object>()

// SQLite keeps an EXCLUSIVE-mode writer's file lock across commits until the
// caller closes the dedicated handle. Never hold an uncommitted intent over
// an await. A missing or damaged journal is not an empty checkpoint.
function openJournal(sql: DatabaseSync, binding: string, initialize: boolean) {
  requireFact(!sql.isTransaction, 'BUSY')
  const app = sql.prepare('PRAGMA main.application_id').get()?.application_id
  const fresh = app === 0 && !sql.prepare('SELECT 1 FROM main.sqlite_schema LIMIT 1').get()
  requireFact(initialize ? fresh : app === application, 'JOURNAL')
  const mode = sql.prepare('PRAGMA main.journal_mode').get()?.journal_mode
  requireFact(mode === 'delete' || (mode === 'memory' && sql.location() === null), 'JOURNAL')
  sql.exec('PRAGMA trusted_schema=OFF; PRAGMA busy_timeout=0; PRAGMA main.synchronous=FULL')
  const lock = sql.prepare('PRAGMA main.locking_mode=EXCLUSIVE').get()
  requireFact(lock?.locking_mode === 'exclusive', 'JOURNAL')
  sql.exec('BEGIN EXCLUSIVE')
  try {
    if (fresh) {
      sql.exec(`PRAGMA main.application_id=${application};
        CREATE TABLE main.order_checkpoint (
          id INTEGER PRIMARY KEY CHECK(id=1), binding TEXT NOT NULL,
          value TEXT NOT NULL, checksum TEXT NOT NULL
        ) STRICT`)
      sql
        .prepare("INSERT INTO main.order_checkpoint VALUES(1,?,'{}',?)")
        .run(binding, digest(binding + '{}'))
    }
    sql.exec('COMMIT')
  } catch (error) {
    if (sql.isTransaction) sql.exec('ROLLBACK')
    throw error
  }
  const row = sql.prepare('SELECT * FROM main.order_checkpoint WHERE id=1').get()
  requireFact(
    row?.binding === binding &&
      typeof row.value === 'string' &&
      row.value.length <= 32768 &&
      digest(binding + row.value) === row.checksum,
    'JOURNAL',
  )
  const state = JSON.parse(row.value) as Checkpoint
  requireFact(state && !state.cursor?.pending && canonical(state) === row.value, 'JOURNAL')
  return {
    state,
    save(next: Checkpoint) {
      const value = canonical(next)
      requireFact(!sql.isTransaction && value.length <= 32768, 'JOURNAL')
      const result = sql
        .prepare('UPDATE main.order_checkpoint SET value=?,checksum=? WHERE id=1 AND binding=?')
        .run(value, digest(binding + value), binding)
      requireFact(result.changes === 1, 'JOURNAL')
    },
  }
}

function checkKey(key: Compensation, allowed: Set<string>) {
  requireFact(
    allowed.has(key.stream) &&
      integer(key.generation, 1) &&
      typeof key.digest === 'string' &&
      /^[0-9a-f]{64}$/.test(key.digest),
    'SCOPE',
  )
}

function counts() {
  return {
    targets: 0,
    withdrawals: 0,
    compensated: 0,
    attempted: 0,
    verified: 0,
    errors: 0,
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
type Counts = ReturnType<typeof counts>

// Never turn DONE, an old publication or a structurally valid but unreplayed
// head into acceptance. Recheck earlier pages at the end of the same pass.
async function readBack(
  db: Archive,
  target: Database,
  positions: Map<string, number>,
  confirmed: Map<string, Compensation>,
  time: () => number,
  n: Counts,
) {
  const streams = [...positions.keys()]
  const copies: Wire<Tape>[] = []
  for (let i = 0; i < streams.length; i += 8)
    copies.push(...(await load(target, streams.slice(i, i + 8), time(), validTape)))
  const now = time()
  for (const [i, stream] of streams.entries()) {
    const source = latestStaged(db, stream, now)
    const copy = copies[i]
    const replay = confirmed.get(stream)
    const checked = positions.get(stream)!
    if (source.status === 'INVALID' || copy.status === 'INVALID') n.invalid++
    else if (copy.status === 'INCOMPLETE') n.incomplete++
    else if (copy.status === 'VERIFIED' && copy.frame.expires <= now) n.stale++
    else if (
      (source.status !== 'VERIFIED' && copy.status === 'VERIFIED') ||
      (copy.status === 'PENDING' && replay)
    )
      n.mismatch++
    else if (source.status === 'STALE' || copy.status === 'STALE') n.stale++
    else if (source.status === 'PENDING' || copy.status === 'PENDING') n.pending++
    else if (copy.status !== 'VERIFIED' || source.status !== 'VERIFIED') n.invalid++
    else if (source.digest !== copy.digest || source.frame?.generation !== copy.frame.generation)
      n.mismatch++
    else if (!replay || replay.digest !== copy.digest || replay.generation !== copy.frame.generation)
      n.unreplayed++
    else if (copy.frame.start > checked) n.gap++
    else if (copy.frame.cutoff < checked) n.behind++
    else n.ready++
  }
}

type Status = 'CURRENT' | 'WAITING' | 'MORE' | 'RETRY' | 'RECOVERED' | 'BLOCKED'
type Phase = 'CONFIG' | 'JOURNAL' | 'RECOVERY' | 'SCOPE' | 'DISPATCH' | 'READBACK'

export async function superviseOrders(db: Archive, target: Database, options: OrderSupervisorOptions) {
  const n = counts()
  let phase: Phase = 'CONFIG'
  const summary = (status: Status) => ({ status, phase, ...n })
  const handles = [db, target, options?.journal]
  if (handles.some((h) => !h || typeof h !== 'object' || active.has(h))) return summary('BLOCKED')
  handles.forEach((h) => active.add(h))
  try {
    const { scope, targets, journal, limit = 8, clock = seconds, initialize = false } = options
    const time = () => integer(clock(), 1)
    requireFact(
      typeof scope === 'string' &&
        /^[a-z0-9-]{1,64}$/.test(scope) &&
        Array.isArray(targets) &&
        targets.length > 0 &&
        targets.length <= 32 &&
        typeof initialize === 'boolean' &&
        integer(limit, 1) <= 32 &&
        db.sql !== journal &&
        !db.sql.isTransaction,
      'CONFIG',
    )
    const positions = new Map<string, number>()
    for (const { wallet, checked } of targets) {
      const stream = ticket(wallet)
      requireFact(!positions.has(stream) && !/^0x0{40}$/.test(wallet), 'CONFIG')
      positions.set(stream, integer(checked))
    }
    n.targets = positions.size
    const streams = [...positions.keys()].sort()
    const allowed = new Set(streams)
    phase = 'JOURNAL'
    const log = openJournal(journal, digest(canonical([scope, streams])), initialize)
    const { state } = log
    const intents: Compensation[] = []
    let healthy = true
    const writer = orderProjection(
      target,
      allowed,
      (writing) => {
        // The previous insert has completed relay's readback or compensation.
        // Any unresolved compensation stops dispatch before its next insert.
        healthy = false
        log.save({ writing })
        healthy = true
        intents.push(writing)
      },
      () => healthy,
    )
    if (state.writing) {
      phase = 'RECOVERY'
      checkKey(state.writing, allowed)
      await withdrawGeneration(writer, state.writing, time())
      n.compensated++
      phase = 'JOURNAL'
      log.save({})
      phase = 'RECOVERY'
      return summary('RECOVERED')
    }
    // dispatch walks every staged stream. Reject mixed staging rather than
    // silently skipping another stream's revocations or publishing a board.
    phase = 'SCOPE'
    const marks = streams.map(() => '?').join(',')
    requireFact(
      !db.sql.prepare(`SELECT 1 FROM staged WHERE stream NOT IN (${marks}) LIMIT 1`).get(...streams),
      'SCOPE',
    )
    const confirmed = new Map<string, Compensation>()
    for (const key of state.confirmed ?? []) {
      checkKey(key, allowed)
      confirmed.set(key.stream, key)
    }
    phase = 'DISPATCH'
    const step = await dispatch(db, writer, { limit, cursor: state.cursor, clock: time })
    const { status, cursor, ...stats } = step
    Object.assign(n, stats)
    phase = 'JOURNAL'
    requireFact(healthy, 'JOURNAL')
    if (cursor?.pending) {
      checkKey(cursor.pending, allowed)
      log.save({ writing: cursor.pending })
      phase = 'RECOVERY'
      return summary('RETRY')
    }
    if (status !== 'RETRY' && step.verified === intents.length)
      for (const key of intents) confirmed.set(key.stream, key)
    log.save(cursor ? { cursor, confirmed: [...confirmed.values()] } : {})
    phase = 'READBACK'
    await readBack(db, writer, positions, confirmed, time, n)
    if (status !== 'DONE') return summary(status)
    if (n.invalid || n.incomplete || n.mismatch || n.unreplayed) return summary('RETRY')
    return summary(n.ready === n.targets ? 'CURRENT' : 'WAITING')
  } catch {
    n.errors++
    return summary(phase === 'RECOVERY' || phase === 'READBACK' ? 'RETRY' : 'BLOCKED')
  } finally {
    handles.forEach((h) => active.delete(h))
  }
}
