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

// Replicate revocations before considering newer results. Keep the target's
// tombstone so stale replicas cannot resurrect a superseded generation.
async function withdraw(db: Archive, target: Database, stream: string, now: number) {
  const invalid = db.sql
    .prepare('SELECT generation FROM staged WHERE stream=? AND revoked IS NOT NULL AND expires>?')
    .all(stream, now)
  for (const row of invalid) await revoke(target, stream, Number(row.generation), now)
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
  requireFact(
    /^(board\/(day|week|month|all)|operations\/[0-9a-f]{64}|orders\/0x[0-9a-f]{40})$/.test(stream),
    'UNKNOWN_STREAM',
  )
  await withdraw(db, target, stream, integer(clock(), 1))
  const head = latestStaged(db, stream, clock())
  if (head.status !== 'VERIFIED') return { status: head.status }
  const { frame } = head
  const { generation } = frame
  const expected = String(head.digest)
  await confirm(db, stream, generation, expected)
  const stillCurrent = () => {
    const check = latestStaged(db, stream, clock())
    return (
      check.status === 'VERIFIED' && check.digest === expected && check.frame?.generation === generation
    )
  }
  async function write<T>(f: Frame<T>, valid: Validation<T>) {
    requireFact(stillCurrent(), 'HEAD_CHANGED')
    const checksum = await publish(target, f, valid, clock())
    // A source reorg while the second database is committing must fail
    // closed. Read back through the same validation path as the public API.
    const [copy] = await load(target, [stream], clock(), valid)
    if (
      checksum !== expected ||
      !stillCurrent() ||
      copy.status !== 'VERIFIED' ||
      copy.digest !== expected
    ) {
      await revoke(target, stream, generation, clock())
      throw Error('RELAY_CHANGED')
    }
    return { status: 'VERIFIED', stream, generation, digest: checksum }
  }
  return stream.startsWith('board/')
    ? write(frame, validRankings)
    : stream.startsWith('operations/')
      ? write(frame, validOperations)
      : write(frame, validTape)
}
