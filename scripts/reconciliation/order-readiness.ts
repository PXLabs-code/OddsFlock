// Offline self-check for a quiescent private archive. Never open an
// application database, acquire a lease, record a review, or print a bundle.
import { lstatSync, readFileSync, realpathSync } from 'node:fs'
import { resolve } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { canonical, requireFact } from '@/features/reconciliation/amount'
import { Archive, seconds } from './archive'
import { inspectOrderMaterials } from './order-bundle'
import { completedOrderMaterials, type OrderJobs } from './order-jobs'
import { digest, manifestJson } from './pages'

const tasks = ['anchors', 'activity', 'code', 'state', 'discover', 'receipt', 'book'] as const
function inventory(db: Archive, now: number) {
  const source = db.sql.prepare('SELECT 1 FROM artifacts WHERE source=? AND status=200 LIMIT 1')
  const sources = Object.fromEntries(['A', 'B', 'C', 'D', 'review'].map((s) => [s, !!source.get(s)]))
  // These are job records, not validated proofs. Filtering here only avoids
  // mixing in manual captures, unrelated windows and incomplete jobs.
  const counts = db.sql
    .prepare(
      "SELECT json_extract(w.command,'$.task') AS task,COUNT(*) AS n FROM jobs j JOIN work_items w ON w.job=j.id WHERE j.id GLOB 'capture/*' AND j.state='done' AND j.failure IS NULL AND w.completed<=? AND json_extract(w.command,'$.period')='day' AND json_extract(w.command,'$.end')-json_extract(w.command,'$.start')=86400 GROUP BY task",
    )
    .all(now)
  const completedDayJobs = Object.fromEntries(
    tasks.map((task) => [task, counts.find((r) => r.task === task)?.n ?? 0]),
  )
  const recentAssessments = db.sql
    .prepare(
      "SELECT COUNT(*) AS n FROM assessments WHERE revoked IS NULL AND status='VERIFIED' AND cutoff>? AND cutoff<=? AND checked<=?",
    )
    .get(now - 120, now, now)!.n
  const recentOrderHeads = db.sql
    .prepare(
      "SELECT COUNT(*) AS n FROM staged s WHERE stream GLOB 'orders/*' AND revoked IS NULL AND cutoff>? AND cutoff<=? AND expires>? AND generation<=? AND NOT EXISTS (SELECT 1 FROM staged t WHERE t.stream=s.stream AND t.generation>s.generation)",
    )
    .get(now - 120, now, now, now)!.n
  return {
    mode: 'INVENTORY_ONLY',
    asOf: now,
    sources,
    completedDayJobs,
    recentAssessments,
    recentOrderHeads,
    stageable: false,
    newOrders: null,
    reasons: ['MANIFEST_REQUIRED'],
  }
}

// A normal SQLite read-only open can create or alter WAL side files. Use
// immutable only on an operator-confirmed idle archive without WAL frames.
// Reject any observed change, including creation/replacement of side files.
function identity(path: string) {
  requireFact(realpathSync(path) === path, 'UNSAFE_DATABASE')
  return canonical(
    ['', '-wal', '-shm', '-journal'].map((suffix) => {
      const info = lstatSync(path + suffix, { bigint: true, throwIfNoEntry: false })
      if (!info && suffix) return null
      requireFact(info && info.isFile() && info.nlink === 1n, 'UNSAFE_DATABASE')
      if (suffix === '-shm') requireFact(info.size <= 1048576n, 'ACTIVE_ARCHIVE')
      else if (suffix) requireFact(info.size === 0n, 'ACTIVE_ARCHIVE')
      return [
        info.dev,
        info.ino,
        info.size,
        info.mtimeNs,
        info.ctimeNs,
        suffix ? digest(readFileSync(path + suffix)) : null,
      ]
    }),
  )
}
function manifest(root: string, name: string) {
  requireFact(/^[a-zA-Z0-9_-]{1,80}\.json$/.test(name), 'UNSAFE_MANIFEST')
  const path = resolve(root, 'inbox', name)
  const s = lstatSync(path)
  requireFact(
    realpathSync(path) === path &&
      s.isFile() &&
      s.nlink === 1 &&
      !(s.mode & 0o077) &&
      s.size > 0 &&
      s.size <= 16 * 1024 * 1024,
    'UNSAFE_MANIFEST',
  )
  return manifestJson(new TextDecoder('utf-8', { fatal: true }).decode(readFileSync(path))) as OrderJobs
}
export function orderReadiness(root: string, args: string[], clock = seconds) {
  const [action, name] = args
  requireFact(
    (action === 'status' && args.length === 1) || (action === 'check' && args.length === 2),
    'USAGE',
  )
  const path = resolve(root, 'public.sqlite')
  const before = identity(path)
  const uri = pathToFileURL(path)
  uri.searchParams.set('immutable', '1')
  const db = new Archive(uri.href, { readOnly: true })
  try {
    requireFact(
      !db.sql
        .prepare("SELECT 1 FROM sqlite_schema WHERE name GLOB 'paper_*' OR name='odds_migrations'")
        .get(),
      'NOT_AUDIT_DATABASE',
    )
    if (action === 'status') return inventory(db, clock())
    const pins = manifest(root, name)
    const m = completedOrderMaterials(db, pins, clock())
    const summary = inspectOrderMaterials(db, m, pins.checked, clock())
    const asOf = clock()
    const remainingSeconds = Math.max(0, m.end + 120 - asOf)
    const reasons = [...new Set([...summary.reasons, ...(remainingSeconds ? [] : ['EXPIRED'])])]
    return {
      ...summary,
      asOf,
      remainingSeconds,
      reasons,
      stageable: summary.stageable && !!remainingSeconds,
      newOrders: remainingSeconds ? summary.newOrders : null,
    }
  } finally {
    db.close()
    requireFact(identity(path) === before, 'ARCHIVE_CHANGED')
  }
}

const diagnostics = new Set(
  (
    'ACTIVE_ARCHIVE ARCHIVE_CHANGED USAGE UNSAFE_DATABASE UNSAFE_MANIFEST NOT_AUDIT_DATABASE ' +
    'INVALID_JOB JOB_NOT_DONE JOB_SCOPE PLAN_OR_FORK_CHANGED JOB_RESULT_CHANGED DUPLICATE_PROVIDER ' +
    'DEPLOYMENT_JOB DECIMALS STATE_JOB ACTIVITY_JOB DISCOVERY_JOB RECEIPT_JOB MISSING_RECEIPT_JOB VALUATION_JOB'
  ).split(' '),
)
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const summary = orderReadiness(resolve('.px-lab/reconciliation'), process.argv.slice(2))
    console.log(canonical(summary))
    if (!summary.stageable) process.exitCode = 2
  } catch (error) {
    const reason =
      error instanceof Error && diagnostics.has(error.message) ? error.message : 'UNAVAILABLE'
    console.log(canonical({ stageable: false, newOrders: null, reasons: [reason] }))
    process.exitCode = 2
  }
}
