import { address, canonical, hash, integer, requireFact } from '@/features/reconciliation/amount'
import { type Period, type Anchor } from '@/features/reconciliation/model'
import { candidates, proposeTrades, type Contract } from '@/features/reconciliation/polygon'
import { periods } from '@/features/reconciliation/ranking'
import { type Archive, seconds } from './archive'
import { PolygonReader, indexDifference } from './chain'
import { captureCheckpoint, capturePlan, collectBuys, transientRead } from './capture-core'
import { failure, Markets } from './markets'
import { dailySnapshot } from './references'
import { comparePages, digest, validateWindow, type Window } from './pages'
import { Reader, SourceFailure, type Options, type RpcHost } from './public-read'

type Command =
  | { task: 'probe' | 'references' }
  | { task: 'daily'; date: string; maxPages: number }
  | { task: 'activity'; maxPages: number; limit: number }
  | { task: 'incident-buys' }
  | { task: 'anchors'; opening?: number; closing?: number }
  | { task: 'discover'; first: number; last: number; span: number; cap: number }
  | { task: 'receipt'; tx: string; registry: Contract[] }
  | { task: 'code'; kind: keyof typeof candidates; height: number }
  | { task: 'state'; anchor: Anchor; registry: Contract[]; tokens: string[] }
  | { task: 'market'; token: string; condition: string }
  | { task: 'book'; token: string }
  | { task: 'module-result'; module: string; token: string; anchor: Anchor }
  | { task: 'payout'; ctf: string; condition: string; outcome: number; anchor: Anchor }
export type Plan = Command & Window & { run: string; period: Period; budget: number; rpc?: RpcHost }

function scope(p: Plan) {
  const w = { wallet: p.wallet, start: p.start, end: p.end }
  validateWindow(w)
  if (p.task === 'incident-buys')
    requireFact(canonical(p) === canonical(capturePlan(p.run)), 'INCIDENT_SCOPE')
  requireFact(
    periods.includes(p.period) &&
      /^[a-z0-9-]{1,64}$/.test(p.run) &&
      integer(p.budget, 1) <= 500 &&
      (p.task !== 'state' || p.budget >= 3) &&
      (p.task !== 'discover' || p.budget >= 2) &&
      (!p.rpc || ['polygon.drpc.org', 'polygon-bor-rpc.publicnode.com'].includes(p.rpc)),
    'INVALID_PLAN',
  )
  return w
}
// A completed chain capture from a displaced branch is not a receipt for
// a new job, even if the requested height and plan have not changed.
export function planId(db: Archive, p: Plan, command = canonical(p)) {
  if (p.task === 'incident-buys') return 'manual/' + digest(command)
  const height =
    p.task === 'discover'
      ? p.last
      : p.task === 'state' || p.task === 'payout' || p.task === 'module-result'
        ? p.anchor.number
        : p.task === 'code'
          ? p.height
          : p.task === 'anchors' || p.task === 'receipt'
            ? Number.MAX_SAFE_INTEGER
            : null
  const fork = height === null ? 0 : db.forkVersion(height)
  return 'capture/' + digest(fork ? canonical([command, fork]) : command)
}
// Explicit plans are the only network entry point. A job contains one
// bounded shard, never a request to fan out over an entire leaderboard.
export function schedule(db: Archive, p: Plan, now = seconds()) {
  scope(p)
  const command = canonical(p)
  requireFact(
    command.length <= 2_000_000 &&
      !/(cookie|private[_-]?key|api[_-]?key|token_secret|authorization|password|secret)/i.test(command),
    'UNSAFE_PLAN',
  )
  return db.atomic(() => {
    const job = planId(db, p, command)
    db.enqueue(job, 'public/' + p.wallet, now, ['activity', 'discover', 'daily'].includes(p.task) ? 2 : 1)
    db.sql.prepare('INSERT OR IGNORE INTO work_items(job,command) VALUES(?,?)').run(job, command)
    return job
  })
}
async function execute(p: Plan, reader: Reader) {
  const w = scope(p)
  const markets = new Markets(reader),
    polygon = new PolygonReader(reader, p.rpc)
  switch (p.task) {
    case 'incident-buys':
      return collectBuys(reader, p.run)
    case 'probe':
      return markets.probe(w)
    case 'daily':
      return dailySnapshot(reader, w, p.run, p.date, p.maxPages)
    case 'references':
      return markets.officialReferences(w, p.period)
    case 'activity': {
      requireFact(integer(p.maxPages, 1) <= 10000, 'PAGE_LIMIT')
      const desc = await markets.pages(w, p.run, 'DESC', p.maxPages, p.limit)
      const asc = await markets.pages(w, p.run, 'ASC', p.maxPages, p.limit)
      const compared = comparePages(desc, asc, w, p.limit)
      return {
        pages: { DESC: desc.map((v) => v.ref), ASC: asc.map((v) => v.ref), limit: p.limit },
        rows: compared.rows.length,
        enumeration: compared.enumeration,
      }
    }
    case 'anchors':
      return {
        network: await polygon.network(),
        opening: await polygon.anchor(w.start, p.opening),
        closing: await polygon.anchor(w.end, p.closing),
      }
    case 'discover': {
      requireFact(
        integer(p.last, p.first) - integer(p.first) < 1000000 &&
          integer(p.cap, 1) <= 10000 &&
          integer(p.span, 1) <= 50000,
        'SHARD_LIMIT',
      )
      const found = await polygon.discover(w.wallet, p.first, p.last, p.run, p.span, p.cap)
      return { logs: found.logs.length, transactions: found.transactions, proofs: found.proofs }
    }
    case 'receipt': {
      const decoded = await polygon.receipt(hash(p.tx), p.registry)
      const indexed = await reader.index(p.tx)
      return {
        ...decoded,
        index: indexed.ref,
        indexDifference: indexDifference(w.wallet, decoded.receipt, indexed.body),
        proposals: proposeTrades(decoded.receipt, w.wallet),
        reviewRequired: true,
      }
    }
    case 'code': {
      requireFact(Object.hasOwn(candidates, p.kind), 'UNSUPPORTED_CONTRACT')
      const b = await polygon.block(p.height, true)
      const result = await polygon.code(p.kind, p.height)
      requireFact((await polygon.block(p.height, true)).hash === b.hash, 'REORG')
      return { ...result, block: b }
    }
    case 'state':
      return polygon.state(w.wallet, p.anchor, p.registry, p.tokens, p.run)
    case 'module-result':
      return polygon.moduleResult(p.module, p.token, p.anchor)
    case 'payout':
      return polygon.payout(address(p.ctf), hash(p.condition), integer(p.outcome), p.anchor)
    case 'market':
      return markets.market(w, p.token, p.condition)
    case 'book': {
      const reply = await reader.official('book', { token_id: p.token })
      return { asset: p.token, book: reply.ref }
    }
    default:
      throw Error('UNKNOWN_JOB')
  }
}
export function inspectJob(db: Archive, id: string) {
  const row = db.sql
    .prepare(
      `SELECT j.id,j.state,j.attempts,j.ready,j.failure,w.completed,w.result FROM jobs j
    LEFT JOIN work_items w ON j.id=w.job WHERE j.id=?`,
    )
    .get(id)
  requireFact(row, 'UNKNOWN_JOB')
  return {
    id,
    state: row.state,
    attempts: row.attempts,
    ready: row.ready,
    failure: row.failure,
    completed: row.completed,
    result: row.result ? JSON.parse(String(row.result)) : null,
  }
}
export async function workOnce(
  db: Archive,
  options: Omit<Options, 'budget'> = {},
  clock = seconds,
  manual?: { id: string; budget: number },
) {
  if (manual)
    requireFact(
      /^manual\/[a-f0-9]{64}$/.test(manual.id) && integer(manual.budget, 1) <= 500,
      'INVALID_BUDGET',
    )
  const j = db.claim(clock(), 3 * 3600, manual?.id)
  if (!j) return { state: 'idle' }
  const finish = (reason: string, retry: boolean, after = 0, checkpoint = j.checkpoint) => ({
    id: j.id,
    reason,
    state: db.finish(j, retry ? 'retry' : 'stop', checkpoint, reason, clock(), after),
  })
  if (j.lane === 'canonical') return finish('COMMON_PARENT_REVIEW', false)
  const command = db.sql.prepare('SELECT command FROM work_items WHERE job=?').get(j.id)?.command
  if (typeof command !== 'string') return finish('PLAN_CORRUPT', false)
  let p: Plan
  try {
    p = JSON.parse(command)
    if (j.id !== planId(db, p, command)) return finish('PLAN_OR_FORK_CHANGED', false)
    scope(p)
  } catch {
    return finish('PLAN_CORRUPT', false)
  }
  const budget = manual ? Math.min(p.budget, manual.budget) : p.budget
  const guard = manual ? () => db.checkLease(j, clock()) : undefined
  const reader = new Reader(db, { ...options, budget }, guard)
  let startCheckpoint: string | undefined
  try {
    if (manual) startCheckpoint = captureCheckpoint(db, p.run, j.checkpoint, j.failure, j.attempts === 1)
    const result = await execute(p, reader)
    const payload = canonical(result)
    const incomplete =
      Object.values(result).some(
        (v) => v && typeof v === 'object' && 'status' in v && v.status === 'INCONCLUSIVE',
      ) ||
      ('status' in result && result.status === 'INCONCLUSIVE')
    const now = clock()
    db.atomic(() => {
      requireFact(j.id === planId(db, p, command), 'PLAN_OR_FORK_CHANGED')
      db.finish(j, incomplete ? 'stop' : 'done', digest(payload), incomplete ? 'INCONCLUSIVE' : '', now)
      db.sql.prepare('UPDATE work_items SET result=?,completed=? WHERE job=?').run(payload, now, j.id)
    })
    return {
      id: j.id,
      state: incomplete ? 'review' : 'done',
      requests: budget - reader.remaining,
      result,
    }
  } catch (error) {
    const issue = failure(error)
    const requests = budget - reader.remaining
    if (manual && issue.code === 'LEASE_LOST')
      return { id: j.id, reason: issue.code, state: 'lost', requests }
    const checkpoint = manual && requests ? captureCheckpoint(db, p.run, startCheckpoint) : j.checkpoint
    // Budget exhaustion can make progress only for resumable walks.
    const retry =
      error instanceof SourceFailure &&
      (transientRead(issue.code) ||
        (issue.code === 'REQUEST_BUDGET' && ['activity', 'discover', 'daily', 'state'].includes(p.task)))
    // The real queue timestamps have whole-second precision. Round out
    // the partial second so a server deadline is never shortened.
    const delay = (issue.retryAfter ?? 0) + (issue.retryAfter && clock === seconds ? 1 : 0)
    // Count consecutive stalls, not slices. A newly acknowledged page before
    // a transient failure advances the walk. Replayed pages, crash recovery
    // and unvalidated error responses never reset the failure counter.
    if (
      startCheckpoint !== undefined &&
      requests > 0 &&
      checkpoint !== startCheckpoint &&
      (issue.code === 'REQUEST_BUDGET' || retry)
    )
      return {
        id: j.id,
        reason: issue.code,
        state: db.finish(j, 'progress', checkpoint, issue.code, clock(), Math.max(2, delay)),
        requests,
        ref: issue.ref,
      }
    return {
      ...finish(issue.code, retry, delay, checkpoint),
      requests,
      ref: issue.ref,
    }
  }
}
