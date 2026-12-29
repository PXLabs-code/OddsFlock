// A fixed two-minute public recapture, independent of the monthly collection.
// No original evidence, accounting results or leaderboard records are written.
import { resolve } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { canonical, fixed, integer, requireFact } from '@/features/reconciliation/amount'
import { seconds, type Archive } from './archive'
import { captureDatabase, cooldownReport } from './capture'
import { fixedFills, loadIncidentExcerpt, sourceDigest } from './incident-fill-events'
import { activityParams, activityStream, Markets } from './markets'
import { compareKeys, digest, manifestJson, type PublishedTrade } from './pages'
import { Reader, SourceFailure, type Options } from './public-read'
import { incident } from './xtx'

const window = { wallet: incident.wallet, start: incident.end - 120, end: incident.end }
const limit = 500
const leaseSeconds = 180
const directions = ['DESC', 'ASC'] as const
const scope = {
  source: 'OFFICIAL_ACTIVITY_RECAPTURE_ONLY',
  sourceDigest,
  startExclusive: window.start,
  endInclusive: window.end,
  status: 'INCOMPLETE',
  decision: 'D',
  profit: null,
  eligible: false,
  independent: false,
  originalsRestored: false,
  walletLogin: 'BLOCKED',
}
const retryable = new Set([
  'TIMEOUT',
  'UNAVAILABLE',
  'HTTP_408',
  'HTTP_429',
  'HTTP_500',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
])
const allowed = new Set(
  `
  USAGE TLS_REQUIRED FILL_SOURCE ACTIVITY_SCHEMA BODY_SIZE CAPTURE_TIME CHECKPOINT_MISMATCH
  CORRUPT_ARTIFACT CURSOR_CYCLE DIRECTION_VIOLATION DUPLICATE_JSON_KEY EMPTY_TAIL FIELD_CHANGE
  INTEGER_FIELD INVALID_ADDRESS INVALID_ATOMS INVALID_DECIMAL INVALID_HASH INVALID_INTEGER
  INVALID_JSON INVALID_UTF8 LEASE_LOST LEGACY_PAGE_SHAPE LEGACY_VALUE_MISMATCH OBJECT_REQUIRED
  OUT_OF_PERIOD OUT_OF_RANGE PAGE_BINDING PAGE_MISMATCH PAGE_SHAPE PAGE_TRUNCATED REQUEST_BUDGET
  RESPONSE_TYPE UNAVAILABLE TIMEOUT UNKNOWN_RETRY_DEADLINE
`
    .trim()
    .split(/\s+/),
)
function code(error: unknown) {
  const message = error instanceof Error ? error.message : ''
  return allowed.has(message) || /^HTTP_[1-5]\d\d$/.test(message) ? message : 'INVALID_EVIDENCE'
}
function parse(args: string[]) {
  requireFact(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'TLS_REQUIRED')
  const [mode, name, allowance] = args
  requireFact(
    /^[a-z0-9-]{1,64}$/.test(name) &&
      ((mode === 'replay' && args.length === 2) ||
        (mode === 'fetch' && args.length === 3 && /^[1-4]$/.test(allowance))),
    'USAGE',
  )
  const run = digest(canonical(['incident-activity/v1', sourceDigest, window, limit, name]))
  return { run, id: 'manual/' + run, budget: mode === 'fetch' ? Number(allowance) : 0 }
}

type Transport = Omit<Options, 'budget'>
type Failure = { failedRef: string | null; reason: string | null; retryAfter: number }
type Recovery = { ready: number; until: number; stamp: string; prior?: Failure; extended: boolean }
// One Reader slot per new request. Never retry a short 429 inside a round.
// A failed response has no saved page, so replay binds it separately to the
// exact first uncollected request and feeds rejected JSON to the same parser.
class ActivityReader extends Reader {
  requests = 0
  constructor(
    db: Archive,
    readonly budget: number,
    private transport: Transport,
    private prior?: Failure,
    guard?: () => void,
  ) {
    super(
      db,
      { budget: 0 },
      guard ??
        (() => {
          throw Error('CHECKPOINT_MISMATCH')
        }),
    )
  }
  // A crash may have left a valid page at the previously failed cursor.
  // Verify that retry against its *original* request before moving past it.
  async acknowledgeRetry(params: Record<string, string>) {
    const old = this.prior
    requireFact(old?.failedRef && !this.budget, 'CHECKPOINT_MISMATCH')
    try {
      await this.official('activity', params)
    } catch (error) {
      requireFact(
        error instanceof SourceFailure &&
          error.ref === old.failedRef &&
          error.message === old.reason &&
          error.retryAfter === old.retryAfter,
        'CHECKPOINT_MISMATCH',
      )
      this.prior = undefined
      return
    }
    throw Error('CHECKPOINT_MISMATCH')
  }
  override async official(...[route, params]: Parameters<Reader['official']>) {
    requireFact(route === 'activity' && params, 'PAGE_BINDING')
    if (this.prior?.failedRef) {
      const { failedRef: ref, reason, retryAfter } = this.prior
      const raw = this.archive.get(ref)
      requireFact(
        raw.source === 'A' &&
          raw.upstream === 'data-api.polymarket.com' &&
          raw.request === '/v2/activity?' + new URLSearchParams(params),
        'PAGE_BINDING',
      )
      if (!raw.status) {
        const failure = this.archive.body(ref)
        requireFact(['TIMEOUT', 'UNAVAILABLE', 'BODY_SIZE'].includes(failure), 'CHECKPOINT_MISMATCH')
        throw new SourceFailure(failure, 0, ref)
      }
      if (raw.status !== 200) throw new SourceFailure('HTTP_' + raw.status, retryAfter, ref)
      if (reason === 'RESPONSE_TYPE') throw new SourceFailure(reason, 0, ref)
      try {
        return { ref, body: this.archive.body(ref) }
      } catch {
        throw new SourceFailure('INVALID_UTF8', 0, ref)
      }
    }
    if (this.requests >= this.budget) throw new SourceFailure('REQUEST_BUDGET')
    if (this.requests) await (this.transport.wait ?? wait)(this.transport.minDelayMs ?? 500)
    this.checkLease?.()
    this.requests++
    return new Reader(this.archive, { ...this.transport, budget: 1 }, this.checkLease).official(
      route,
      params,
    )
  }
}

function targets() {
  const { completeRows, incompleteRowId, incompleteCondition } = loadIncidentExcerpt().incident.activity[0]
  return fixedFills().map((fill, i) => {
    const old = completeRows[i]
    const id = old?.id ?? incompleteRowId
    const price = id.split('/')[5]
    requireFact(
      id === [fill.tx, fill.token, 'BUY', fill.at, fill.size, price].join('/') &&
        fill.at > window.start &&
        fill.at <= window.end,
      'FILL_SOURCE',
    )
    return {
      ...fill,
      condition: old?.condition ?? incompleteCondition,
      price: fixed(BigInt(price)).replace(/0+$/, '').replace(/\.$/, ''),
    }
  })
}
type Target = ReturnType<typeof targets>[number]
function observation(f: Target, r: PublishedTrade, page: number, index: number) {
  const differences = []
  if (r.condition !== f.condition) differences.push('CONDITION')
  if (r.token !== f.token) differences.push('TOKEN')
  if (r.at !== f.at) differences.push('TIME')
  if (r.quantity !== f.size) differences.push('SIZE')
  if (r.priceDecimal !== f.price) differences.push('PRICE')
  if (r.amount === null) differences.push('MISSING_AMOUNT')
  else if (r.amount === '0') differences.push('ZERO_AMOUNT')
  else if (f.reportedMicro !== null && f.reportedMicro !== r.amount) differences.push('AMOUNT')
  return {
    page,
    index,
    at: r.at,
    sizeMicro: r.quantity,
    price: r.priceDecimal,
    newReportedMicro: r.amount,
    differences,
  }
}

async function walk(reader: ActivityReader, run: string, recovery?: Recovery) {
  const fixed = targets()
  const markets = new Markets(reader)
  const pages = () => ({ refs: [] as string[], rows: 0, terminal: false })
  const progress = { DESC: pages(), ASC: pages() }
  const keys = { DESC: [] as string[], ASC: [] as string[] }
  type Seen = ReturnType<typeof observation>[]
  const comparison = fixed.map((f) => ({
    row: f.row,
    expectedAt: f.at,
    expectedSizeMicro: f.size,
    expectedPrice: f.price,
    originalReportedMicro: f.reportedMicro,
    DESC: [] as Seen,
    ASC: [] as Seen,
  }))
  let firstCaptured: number | null = null,
    lastCaptured: number | null = null
  let failure: Failure = { reason: null, failedRef: null, retryAfter: 0 }
  let agreement: ReturnType<typeof compareKeys> | undefined
  try {
    for (const dir of directions) {
      const side = progress[dir]
      for await (const { page, rows, captured } of markets.publishedBuys(
        window,
        run,
        dir,
        8,
        limit,
        lastCaptured ?? window.end,
      )) {
        // Try the original receipt at the boundary before each extra page.
        // This also supports old receipts containing a digest but no page
        // counts. A modified or deleted prefix can never match the digest.
        if (recovery && !recovery.extended) {
          const old = recovery.prior
          if (!old) recovery.extended = true
          else {
            const { failedRef, reason, retryAfter } = old
            const failedAt = failedRef ? reader.archive.get(failedRef).captured : null
            const prefix = {
              failedRef,
              reason,
              retryAfter,
              progress,
              comparison,
              firstCaptured: firstCaptured ?? failedAt,
              lastCaptured: failedAt ?? lastCaptured,
              enumeration: null,
              duplicateGroups: null,
            }
            if (receipt(prefix) === reader.archive.body(recovery.stamp)) {
              requireFact(
                prefix.lastCaptured !== null &&
                  prefix.lastCaptured <= reader.archive.get(recovery.stamp).captured &&
                  (!failedAt || failedAt >= (lastCaptured ?? window.end)),
                'CAPTURE_TIME',
              )
              if (failedRef)
                await reader.acknowledgeRetry(activityParams(window, dir, limit, page.cursor, 'BUY'))
              recovery.extended = true
            }
          }
        }
        if (recovery?.extended)
          requireFact(captured >= recovery.ready && captured < recovery.until, 'CAPTURE_TIME')
        firstCaptured ??= captured
        lastCaptured = captured
        side.refs.push(page.ref)
        side.rows += rows.length
        for (const [index, row] of rows.entries()) {
          keys[dir].push(digest(canonical(row)))
          const i = fixed.findIndex((f) => f.tx === row.tx)
          if (i >= 0) comparison[i][dir].push(observation(fixed[i], row, side.refs.length, index))
        }
      }
      side.terminal = true
    }
    agreement = compareKeys(keys.DESC, keys.ASC)
  } catch (e) {
    if (!(e instanceof SourceFailure) && !['PAGE_MISMATCH', 'PAGE_TRUNCATED'].includes(code(e))) throw e
    failure = {
      reason: code(e),
      failedRef: e instanceof SourceFailure ? (e.ref ?? null) : null,
      retryAfter: e instanceof SourceFailure ? e.retryAfter : 0,
    }
    if (failure.failedRef) {
      const at = reader.archive.get(failure.failedRef).captured
      requireFact(at >= (lastCaptured ?? window.end) && at <= seconds(), 'CAPTURE_TIME')
      firstCaptured ??= at
      lastCaptured = at
    }
  }
  // Reject detached tails and altered terminal flags, even on a partial walk.
  for (const dir of directions) {
    const check = reader.archive.sql
      .prepare(
        `
      SELECT count(*) AS n, coalesce(sum(complete),0) AS terminals,
        coalesce(sum(complete != (next IS NULL)),0) AS broken FROM page_receipts WHERE stream=?
    `,
      )
      .get(activityStream(window, run, dir, limit, 'BUY'))!
    requireFact(
      check.n === progress[dir].refs.length &&
        !check.broken &&
        check.terminals === Number(progress[dir].terminal),
      'PAGE_BINDING',
    )
  }
  const unique = comparison.every((r) =>
    directions.every((dir) => r[dir].length === 1 && r[dir][0].differences.length === 0),
  )
  if (agreement && !unique) failure.reason = 'TARGET_REVIEW'
  return {
    ...failure,
    progress,
    firstCaptured,
    lastCaptured,
    comparison,
    enumeration: agreement?.enumeration ?? null,
    duplicateGroups: agreement?.collisions.length ?? null,
  }
}

function receipt(result: Failure) {
  const { failedRef, reason, retryAfter } = result
  return canonical({ failedRef, reason, retryAfter, digest: digest(canonical(result)) })
}

export async function runIncidentActivity(db: Archive, args: string[], options: Transport = {}) {
  const { run, id, budget } = parse(args)
  const request = 'incident-activity/v1/' + run
  requireFact(seconds() >= window.end, 'CAPTURE_TIME')
  if (budget) db.enqueue(id, 'public/' + window.wallet)
  const state = () =>
    db.sql.prepare('SELECT state,ready,checkpoint,failure,lease,lease_until FROM jobs WHERE id=?').get(id)
  const saved = state()
  const stamp = String(saved?.checkpoint ?? '')
  let prior: Failure | undefined
  if (stamp) {
    const raw = db.get(stamp)
    requireFact(
      raw.source === 'review' &&
        raw.upstream === 'offline' &&
        raw.request === request &&
        raw.status === 200 &&
        raw.captured >= window.end &&
        raw.captured <= seconds(),
      'CHECKPOINT_MISMATCH',
    )
    prior = manifestJson(db.body(stamp)) as Failure
    requireFact(
      prior &&
        integer(prior.retryAfter) <= 2147483647 &&
        (!prior.retryAfter || Number(saved?.ready) >= raw.captured + prior.retryAfter + 1),
      'CHECKPOINT_MISMATCH',
    )
  } else
    requireFact(
      !saved?.failure &&
        (!saved || saved.state === 'ready' || saved.state === 'busy') &&
        !db.sql
          .prepare("SELECT 1 FROM artifacts WHERE source='review' AND request=? LIMIT 1")
          .get(request),
      'CHECKPOINT_MISMATCH',
    )

  let recovery: Recovery | undefined
  if (saved?.state === 'busy' && Number(saved.lease_until) <= seconds()) {
    const ready = integer(Number(saved.ready)),
      until = integer(Number(saved.lease_until), 1)
    requireFact(
      saved.lease &&
        ready <= seconds() &&
        (!prior ||
          (saved.failure === prior.reason &&
            (prior.reason === 'REQUEST_BUDGET'
              ? !prior.failedRef
              : prior.failedRef && retryable.has(prior.reason ?? '')))),
      'CHECKPOINT_MISMATCH',
    )
    // The raw archive has no HTTP headers. A rate response persisted just
    // before a crash cannot safely be assigned an invented retry deadline.
    const orphan = db.sql.prepare(`
      SELECT 1 FROM artifacts WHERE source='A' AND upstream='data-api.polymarket.com'
        AND status IN (429,503) AND captured>=?
        AND (request=? OR instr(request,? || '&cursor=')=1) LIMIT 1`)
    for (const dir of directions) {
      const path = '/v2/activity?' + new URLSearchParams(activityParams(window, dir, limit, null, 'BUY'))
      requireFact(!orphan.get(ready, path, path), 'UNKNOWN_RETRY_DEADLINE')
    }
    recovery = { ready, until, stamp, prior, extended: false }
  }
  // Fully replay and authenticate the acknowledged prefix before allowing
  // any new I/O. A missing page is never repaired with a later response.
  let result = await walk(new ActivityReader(db, 0, {}, prior), run, recovery)
  if (stamp && !recovery?.extended) {
    requireFact(
      result.lastCaptured !== null &&
        result.lastCaptured <= db.get(stamp).captured &&
        receipt(result) === db.body(stamp) &&
        saved?.failure === result.reason &&
        (result.reason === null
          ? saved.state === 'done'
          : saved.state === 'review' ||
            (['busy', 'ready'].includes(String(saved.state)) &&
              (result.reason === 'REQUEST_BUDGET' || retryable.has(result.reason)))),
      'CHECKPOINT_MISMATCH',
    )
  } else if (!stamp && !recovery?.extended)
    requireFact(result.lastCaptured === null, 'CHECKPOINT_MISMATCH')

  let requests = 0,
    latest = stamp
  // A simultaneous invocation may have advanced the round during replay.
  // Check before claiming so that a stale reader cannot lock the newer job.
  const job = budget
    ? db.atomic(() => {
        requireFact(canonical(state()) === canonical(saved), 'CHECKPOINT_MISMATCH')
        return db.claim(seconds(), leaseSeconds, id)
      })
    : undefined
  if (job) {
    requireFact(
      job.checkpoint === stamp &&
        (!stamp ||
          recovery?.extended ||
          result.reason === 'REQUEST_BUDGET' ||
          retryable.has(result.reason ?? '')),
      'CHECKPOINT_MISMATCH',
    )
    const reader = new ActivityReader(db, budget, options, undefined, () => db.checkLease(job))
    result = await walk(reader, run)
    requests = reader.requests
    const now = seconds()
    const reason = result.reason
    const outcome = !reason
      ? 'done'
      : reason === 'REQUEST_BUDGET'
        ? 'progress'
        : retryable.has(reason)
          ? 'retry'
          : 'stop'
    db.atomic(() => {
      const ref = db.put({
        source: 'review',
        upstream: 'offline',
        request,
        status: 200,
        captured: now,
        bytes: Buffer.from(receipt(result)),
      })
      db.finish(job, outcome, ref, reason ?? '', now, result.retryAfter ? result.retryAfter + 1 : 0)
      latest = ref
    })
  }
  const current = state()
  requireFact((current?.checkpoint ?? '') === latest, 'CHECKPOINT_MISMATCH')
  const interrupted = current?.state === 'busy' && !!recovery
  const collection = !current
    ? 'PENDING'
    : interrupted
      ? 'PAUSED'
      : current.state === 'busy' || (budget && !job && !stamp)
        ? 'BUSY'
        : current.state === 'ready'
          ? 'PAUSED'
          : current.state === 'done' && !result.reason
            ? 'MATCHED'
            : 'REVIEW'
  return {
    ...scope,
    ...result,
    requests,
    collection,
    reason: !current
      ? 'NO_CAPTURE'
      : interrupted
        ? 'EXPIRED_LEASE'
        : collection === 'BUSY'
          ? 'WAIT_FOR_LEASE'
          : result.reason,
    retryAt: current && (current.state === 'ready' || result.retryAfter) ? Number(current.ready) : null,
    receipt: interrupted && recovery?.extended ? null : latest || null,
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    const args = process.argv.slice(2)
    const db = captureDatabase(parse(args).budget > 0)
    try {
      const result = await runIncidentActivity(db, args)
      console.log(JSON.stringify(result))
      if (result.collection !== 'MATCHED') process.exitCode = 2
    } finally {
      db.close()
    }
  } catch (error) {
    const cooldown = cooldownReport(error)
    console.error(
      JSON.stringify({
        ...scope,
        collection: cooldown.reason ? 'PAUSED' : 'REVIEW',
        reason: code(error),
        ...cooldown,
      }),
    )
    process.exitCode = 2
  }
}
