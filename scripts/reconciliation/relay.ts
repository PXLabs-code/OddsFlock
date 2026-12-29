// Offline operator boundary. No public endpoint, credentials, application
// paths or scheduled invocation. A caller must supply a restricted Database
// binding. The rehearsal uses only a new disposable projection store.
import type { Database } from '@/database/store'
import { integer, requireFact } from '@/features/reconciliation/amount'
import { validRankings } from '@/features/reconciliation/ranking'
import { validTape } from '@/features/reconciliation/signals'
import { validOperations } from '@/features/reconciliation/operations'
import {
  load,
  publish,
  revoke,
  type Frame,
  type Validation,
} from '@/features/reconciliation/publications'
import { type Archive, seconds } from './archive'
import { leaderboard } from './references'
import { latestStaged, stageBoard, stageOperations, stageTape } from './staging'

type Key = { stream: string; generation: number }
export type Compensation = Key & { digest: string }

export class WithdrawalPending extends Error {
  constructor(readonly key: Compensation) {
    super('WITHDRAWAL_PENDING')
  }
}

export function assertStream(stream: string) {
  requireFact(
    typeof stream === 'string' &&
      /^(board\/(day|week|month|all)|operations\/[0-9a-f]{64}|orders\/0x[0-9a-f]{40})$/.test(stream),
    'UNKNOWN_STREAM',
  )
}

// Source invalidations apply to the entire generation. Compensation after
// an ambiguous write must never revoke different bytes at a conflicting key.
export async function withdrawGeneration(target: Database, key: Key | Compensation, now: number) {
  const { stream, generation } = key
  assertStream(stream)
  integer(generation, 1)
  integer(now, 1)
  const args = [stream, generation]
  let clause = 'stream=? AND generation=? AND revoked IS NULL'
  if ('digest' in key) {
    requireFact(typeof key.digest === 'string' && /^[0-9a-f]{64}$/.test(key.digest), 'BAD_DIGEST')
    args.push(key.digest)
    clause += ' AND digest=?'
    await target
      .prepare('UPDATE pnl_publications SET revoked=? WHERE ' + clause)
      .bind(now, ...args)
      .all()
  } else await revoke(target, stream, generation, now)
  // Do not infer success from a resolved UPDATE or from an empty read.
  const row = await target
    .prepare('SELECT COUNT(*) AS live FROM pnl_publications WHERE ' + clause)
    .bind(...args)
    .first<{ live: number }>()
  requireFact(row?.live === 0, 'WITHDRAWAL_UNCONFIRMED')
}

// Replicate revocations before considering newer results. Keep the target's
// tombstone so stale replicas cannot resurrect a superseded generation.
async function withdraw(db: Archive, target: Database, stream: string, now: number) {
  // A direct request for this stream must report an invalidated head as
  // INVALID even if the reorg arrived after its short-lived tape expired.
  const invalid = db.sql
    .prepare(
      `SELECT generation FROM staged WHERE stream=? AND revoked IS NOT NULL
      AND (expires>? OR generation=(SELECT MAX(generation) FROM staged WHERE stream=?))`,
    )
    .all(stream, now, stream)
  for (const row of invalid)
    await withdrawGeneration(target, { stream, generation: Number(row.generation) }, now)
}

// stage* normally writes via Archive.atomic. A replay may only match the
// existing generation, even if a bad binding would reconstruct another stream.
// Run its equality checks without a write transaction on the source connection.
function readOnlyReplay(db: Archive): Archive {
  return Object.create(db, {
    atomic: { value: (read: () => unknown) => read() },
    sql: {
      value: {
        prepare(sql: string) {
          requireFact(/^\s*SELECT\b/i.test(sql), 'REPLAY_CHANGED')
          return db.sql.prepare(sql)
        },
      },
    },
  })
}

// Rebuild from source bytes and reviewed manifests, even when an attacker
// has changed both staged payload and digest. Staging at the saved timestamp
// succeeds only for the identical generation, source pages and constituents.
async function confirm(db: Archive, stream: string, generation: number, expected: string) {
  const ids = db.sql
    .prepare('SELECT assessment FROM constituents WHERE stream=? AND generation=? ORDER BY assessment')
    .all(stream, generation)
    .map((r) => String(r.assessment))
  const sources = db.sql
    .prepare('SELECT proof FROM roster_sources WHERE stream=? AND generation=? ORDER BY page')
    .all(stream, generation)
    .map((r) => String(r.proof))
  if (stream.startsWith('board/')) {
    const current = latestStaged(db, stream, generation)
    requireFact(current.status === 'VERIFIED' && current.frame?.generation === generation, 'HEAD_CHANGED')
    const { start, cutoff, body } = current.frame
    const period = body.period
    const roster = sources.flatMap((ref) => leaderboard(db.body(ref), '', period).addresses)
    const result = await stageBoard(db, { period, start, cutoff, ids, roster, sources }, generation)
    requireFact(result.digest === expected && result.stream === stream, 'REPLAY_CHANGED')
    return
  }
  requireFact(ids.length === 1 && !sources.length, 'SOURCE_BINDING')
  const result = stream.startsWith('operations/')
    ? await stageOperations(db, ids[0], generation)
    : await stageTape(db, ids[0], generation)
  requireFact(result.digest === expected && result.stream === stream, 'REPLAY_CHANGED')
}

export async function relay(db: Archive, target: Database, stream: string, clock = seconds) {
  assertStream(stream)
  await withdraw(db, target, stream, integer(clock(), 1))
  return relayAfterWithdrawals(db, target, stream, clock)
}

// Internal to relay() and dispatch(). The batch path has already walked
// revocations globally and must not repeat an unbounded per-stream sweep.
export async function relayAfterWithdrawals(
  db: Archive,
  target: Database,
  stream: string,
  clock: () => number,
  guard?: (generation: number) => void,
) {
  assertStream(stream)
  const head = latestStaged(db, stream, clock())
  if (head.status !== 'VERIFIED') return { status: head.status }
  const { frame } = head
  const { generation } = frame
  const expected = String(head.digest)
  guard?.(generation)
  await confirm(readOnlyReplay(db), stream, generation, expected)
  const stillCurrent = () => {
    const check = latestStaged(db, stream, clock())
    return (
      check.status === 'VERIFIED' && check.digest === expected && check.frame?.generation === generation
    )
  }
  async function write<T>(f: Frame<T>, valid: Validation<T>) {
    requireFact(stillCurrent(), 'HEAD_CHANGED')
    guard?.(generation)
    const at = integer(clock(), 1)
    const key = { stream, generation, digest: expected }
    try {
      // publish() performs a read after INSERT. The INSERT may be durable
      // even if that first read, the public readback or the source check throws.
      const checksum = await publish(target, f, valid, at)
      const [copy] = await load(target, [stream], clock(), valid)
      requireFact(
        checksum === expected && stillCurrent() && copy.status === 'VERIFIED' && copy.digest === expected,
        'RELAY_CHANGED',
      )
      return { status: 'VERIFIED', stream, generation, digest: checksum }
    } catch (error) {
      try {
        await withdrawGeneration(target, key, at)
      } catch {
        throw new WithdrawalPending(key)
      }
      throw error
    }
  }
  return stream.startsWith('board/')
    ? write(frame, validRankings)
    : stream.startsWith('operations/')
      ? write(frame, validOperations)
      : write(frame, validTape)
}
