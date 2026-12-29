// Manual operator entry point. Neither status nor replay can spend requests.
import { lstatSync, mkdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, requireFact } from '@/features/reconciliation/amount'
import { Archive, seconds } from './archive'
import { captureCheckpoint, capturePlan, captureProgress, collectBuys } from './capture-core'
import { planId, schedule, workOnce } from './jobs'
import { digest } from './pages'
import { Reader, type Options } from './public-read'

const scope = {
  source: 'RECAPTURE_ONLY',
  originals: 'NOT_ASSESSED',
  chain: 'UNVERIFIED',
  status: 'INCOMPLETE',
  decision: 'D',
  eligible: false,
  regression: 'BLOCKED',
}
// Do not print a fetch/SQLite exception, a cursor, or an arbitrary database
// string even if it happens to resemble an upper-case diagnostic.
const diagnostics = new Set(
  `
  ACTIVITY_SCHEMA BODY_SIZE CAPTURE_NAME CAPTURE_TIME CHANGED_PAGE CHECKPOINT_MISMATCH CORRUPT_ARTIFACT
  CURSOR_CYCLE CURSOR_GAP DIRECTION_VIOLATION DUPLICATE_JSON_KEY EMPTY_CAPTURE EMPTY_TAIL
  FIELD_CHANGE INTEGER_FIELD INVALID_ADDRESS INVALID_AMOUNT INVALID_ATOMS INVALID_BUDGET
  INVALID_CAPTURE INVALID_DECIMAL INVALID_HASH INVALID_INTEGER INVALID_JSON INVALID_UTF8
  INVALID_PLAN LEASE_LOST LEGACY_PAGE_SHAPE LEGACY_VALUE_MISMATCH NOT_AUDIT_DATABASE OBJECT_REQUIRED OUT_OF_PERIOD OUT_OF_RANGE
  PAGE_BINDING PAGE_MISMATCH PAGE_SHAPE PAGE_TRUNCATED PLAN_CORRUPT REPLAY_MISMATCH
  REQUEST_BUDGET RESPONSE_TYPE TIMEOUT UNSAFE_DATABASE UNSAFE_DIRECTORY UNSAFE_PLAN USAGE
`
    .trim()
    .split(/\s+/),
)
function safeCode(value: unknown) {
  return typeof value === 'string' && (diagnostics.has(value) || /^HTTP_[1-5]\d{2}$/.test(value))
    ? value
    : 'UNAVAILABLE'
}
function parse(args: string[]) {
  const [action, run, allowance] = args
  requireFact(
    (args.length === 2 && (action === 'status' || action === 'replay')) ||
      (args.length === 3 && action === 'fetch'),
    'USAGE',
  )
  const plan = capturePlan(run)
  if (action !== 'fetch') return { action, plan, budget: 0 }
  requireFact(/^[1-9]\d{0,2}$/.test(allowance) && Number(allowance) <= plan.budget, 'INVALID_BUDGET')
  return { action, plan, budget: Number(allowance) }
}
export async function runCapture(
  db: Archive,
  args: string[],
  options: Omit<Options, 'budget'> = {},
  clock = seconds,
) {
  const { action, plan, budget } = parse(args)
  const id = planId(db, plan)
  let requests = 0
  let leaseLost = false
  let ref: string | undefined
  let collected: Awaited<ReturnType<typeof collectBuys>> | undefined
  if (action === 'fetch') {
    schedule(db, plan, clock())
    const result = await workOnce(db, options, clock, { id, budget })
    if ('requests' in result) requests = result.requests ?? 0
    leaseLost = 'reason' in result && result.reason === 'LEASE_LOST'
    if ('ref' in result && result.ref && /^[a-f0-9]{64}$/.test(result.ref)) ref = result.ref
    if ('result' in result && result.result && 'simulation' in result.result)
      collected = result.result as Awaited<ReturnType<typeof collectBuys>>
  }
  const job = db.sql
    .prepare(
      `
    SELECT j.state,j.attempts,j.ready,j.lease_until,j.failure,j.checkpoint,w.command,w.result
    FROM jobs j LEFT JOIN work_items w ON j.id=w.job WHERE j.id=?`,
    )
    .get(id)
  const progress = captureProgress(db, plan.run)
  const base = {
    ...scope,
    id,
    budget,
    requests,
    ref,
    progress,
    attempts: Number(job?.attempts ?? 0),
    retryAt: job?.state === 'ready' ? Number(job.ready) : null,
    leaseUntil: job?.state === 'busy' ? Number(job.lease_until) : null,
  }
  if (leaseLost) return { ...base, collection: 'REVIEW', reason: 'LEASE_LOST' }
  if (!job) return { ...base, collection: 'PENDING', reason: 'NO_CAPTURE' }
  requireFact(job.command === canonical(plan), 'PLAN_CORRUPT')
  if (job.state !== 'done') {
    const collection = job.state === 'review' ? 'REVIEW' : job.state === 'busy' ? 'BUSY' : 'PAUSED'
    if (action === 'replay') {
      try {
        captureCheckpoint(db, plan.run, String(job.checkpoint), String(job.failure ?? ''))
        await collectBuys(new Reader(db, { budget: 0 }), plan.run)
      } catch (error) {
        const reason = safeCode(error instanceof Error && error.message)
        // Reaching an uncollected cursor is expected for a paused walk.
        if (reason !== 'REQUEST_BUDGET') return { ...base, collection: 'REVIEW', reason }
      }
    }
    return { ...base, collection, reason: job.failure ? safeCode(job.failure) : 'WAIT_FOR_LEASE' }
  }
  if (action === 'status') return { ...base, collection: 'RECORDED', reason: 'REPLAY_REQUIRED' }
  try {
    // An already completed job may be requested again. Never fetch to repair
    // missing historical pages or silently accept a saved summary as proof.
    collected ??= await collectBuys(new Reader(db, { budget: 0 }), plan.run)
    const payload = canonical(collected)
    requireFact(payload === job.result && digest(payload) === job.checkpoint, 'REPLAY_MISMATCH')
    const { pages, ...summary } = collected
    const missing = summary.simulation.totals.missingAmounts > 0 || summary.zeroAmounts > 0
    return {
      ...base,
      collection: missing ? 'REVIEW' : 'MATCHED',
      reason: missing ? 'BUY_AMOUNT_UNUSABLE' : null,
      receiptDigest: digest(canonical(pages)),
      summary,
    }
  } catch (error) {
    const code = safeCode(error instanceof Error && error.message)
    return { ...base, collection: 'REVIEW', reason: code === 'REQUEST_BUDGET' ? 'PAGE_TRUNCATED' : code }
  }
}

export function captureDatabase(fetch: boolean) {
  const base = '.px-lab/reconciliation'
  for (const directory of ['.px-lab', base]) {
    if (fetch) mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory, { throwIfNoEntry: false })
    if (!fetch && !info) return new Archive(':memory:')
    requireFact(info?.isDirectory(), 'UNSAFE_DIRECTORY')
  }
  const path = join(base, 'public.sqlite')
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false })
    if (!fetch && !suffix && !info) return new Archive(':memory:')
    requireFact(!info || (info.isFile() && info.nlink === 1), 'UNSAFE_DATABASE')
  }
  return new Archive(path, { readOnly: !fetch })
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.umask(0o077)
  try {
    const args = process.argv.slice(2)
    const db = captureDatabase(parse(args).action === 'fetch')
    try {
      const report = await runCapture(db, args)
      console.log(JSON.stringify(report))
      process.exitCode = report.collection === 'MATCHED' ? 0 : 2
    } finally {
      db.close()
    }
  } catch (error) {
    console.error(
      JSON.stringify({
        ...scope,
        collection: 'ERROR',
        reason: safeCode(error instanceof Error && error.message),
      }),
    )
    process.exitCode = 1
  }
}
