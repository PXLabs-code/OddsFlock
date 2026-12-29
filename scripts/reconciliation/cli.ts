// Local operator entry point. No production configuration, application SQL,
// wallet support, arbitrary URLs or remote writes. Non-success exits are
// intentional so an incomplete result cannot pass a shell release gate.
import { mkdirSync, lstatSync } from 'node:fs'
import { join } from 'node:path'
import { address, canonical, integer, requireFact } from '@/features/reconciliation/amount'
import { verify } from '@/features/reconciliation/verify'
import type { Audit } from '@/features/reconciliation/model'
import { Archive, seconds, type Evidence } from './archive'
import { header } from './chain'
import { bookQuote } from './quotes'
import { journal, trace } from './reporting'
import { inspectExplorer } from './explorer'
import { inspectJob, schedule, workOnce } from './jobs'
import { failure } from './markets'
import { digest, lossless, manifestJson, object } from './pages'
import { inputDigest, recordReview, type Bundle } from './review'
import { assess, latestStaged, restore, stageBoard, stageTape, stageOperations } from './staging'
import { incidentGate, localFile } from './xtx'

process.umask(0o077)
const base = '.px-lab/reconciliation'
const inbox = join(base, 'inbox')
const [action, arg = '', extra = ''] = process.argv.slice(2)
const read = <T>(name: string): T =>
  manifestJson(new TextDecoder('utf-8', { fatal: true }).decode(localFile(inbox, name))) as T
const incidentRoot = '.px-lab/xtx41'
function database() {
  for (const d of ['.px-lab', base, inbox]) {
    mkdirSync(d, { recursive: true, mode: 0o700 })
    requireFact(lstatSync(d).isDirectory(), 'UNSAFE_DIRECTORY')
  }
  const path = join(base, 'public.sqlite')
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const info = lstatSync(path + suffix, { throwIfNoEntry: false })
    requireFact(!info || (info.isFile() && info.nlink === 1), 'UNSAFE_DATABASE')
  }
  return new Archive(path)
}
type Import = Omit<Evidence, 'bytes'> & { path: string; sha256: string; id?: string }
function ingest(db: Archive, refs: Import[]) {
  requireFact(Array.isArray(refs) && refs.length > 0 && refs.length <= 10000, 'IMPORT_SIZE')
  // A failed row cannot silently skip part of a batch. Idempotent imports
  // are safe to resume; immutable raw bytes are retained after mismatches.
  const records = db.atomic(() =>
    refs.map((r) => {
      requireFact(r.source !== 'review' && r.captured <= seconds(), 'IMPORT_ORIGIN')
      const bytes = localFile(inbox, r.path)
      requireFact(bytes.length <= 16 * 1024 * 1024 && digest(bytes) === r.sha256, 'IMPORT_DIGEST')
      const id = db.put({ ...r, bytes })
      requireFact(r.id === undefined || id === r.id, 'IMPORT_ID')
      return id
    }),
  )
  let headers = 0
  for (const id of records) {
    const row = db.get(id)
    if (row.source !== 'B' || row.status !== 200) continue
    const request = object(manifestJson(row.request))
    if (request.method !== 'eth_getBlockByNumber') continue
    const b = header(object(lossless(db.body(id))).result)
    requireFact(
      Array.isArray(request.params) &&
        (request.params[0] === 'finalized' || request.params[0] === '0x' + b.number.toString(16)),
      'WRONG_BLOCK',
    )
    requireFact(!db.recordBlock(b, b.parent, id), 'REORG')
    headers++
  }
  return {
    imported: records.length,
    records,
    headers,
    manifest: digest(canonical(refs)),
    reviewRequired: true,
  }
}
function gate<T>(value: T, ok: boolean) {
  if (!ok) process.exitCode = 2
  return value
}
async function run() {
  if (!action || action === 'help')
    return {
      offline: [
        'explorer',
        'xtx [assessment]',
        'replay audit.json',
        'digest bundle.json',
        'import manifest.json',
        'review bundle.json review.json',
        'assess bundle.json',
        'restore assessment',
        'journal assessment [offset]',
        'trace group.json',
        'checkpoint wallet height',
        'book-quote proof token [bid|mid]',
        'stage-board roster.json',
        'stage-tape assessment',
        'stage-operations assessment',
        'staged stream',
        'enqueue plan.json',
        'job id',
        'summary',
      ],
      publicReads: ['work-once'],
      inbox,
      docs: 'docs/reconciliation/operations.md',
    }
  if (action === 'explorer') return inspectExplorer()
  if (action === 'xtx' && !arg) return gate(await incidentGate(incidentRoot), false)
  if (action === 'replay') return gate(verify(read<Audit>(arg), seconds()), false)
  if (action === 'digest') return { inputDigest: inputDigest(read<Bundle>(arg)) }
  const db = database()
  try {
    switch (action) {
      case 'xtx': {
        const { audit: a, report: r } = restore(db, arg)
        requireFact('ledger' in r, 'ASSESSMENT')
        const value = await incidentGate(incidentRoot, { a, r })
        return gate(value, value.regression === 'PASS')
      }
      case 'import':
        return ingest(db, read(arg))
      case 'review': {
        const bundle = read<Bundle>(arg)
        const approval = read<{
          inputDigest: string
          findings: { purpose: string; proof: string }[]
          rationale: string
        }>(extra)
        requireFact(approval.inputDigest === inputDigest(bundle), 'WRONG_REVIEW_SCOPE')
        return { id: recordReview(db, bundle, approval.findings, approval.rationale) }
      }
      case 'assess': {
        const result = assess(db, read(arg))
        return gate(result, result.result.status === 'VERIFIED')
      }
      case 'restore': {
        const { report, auditId } = restore(db, arg)
        return gate({ auditId, report }, report.status === 'VERIFIED')
      }
      case 'journal': {
        const { audit, report } = restore(db, arg)
        return { id: arg, ...journal(audit, report, extra ? integer(Number(extra)) : 0) }
      }
      case 'trace':
        return trace(db, read(arg))
      case 'stage-board':
        return await stageBoard(db, read(arg))
      case 'stage-tape':
        return await stageTape(db, arg)
      case 'stage-operations':
        return await stageOperations(db, arg)
      case 'staged': {
        const frame = latestStaged(db, arg)
        return gate(frame, frame.status === 'VERIFIED')
      }
      case 'book-quote': {
        const method = process.argv[5] ?? 'mid'
        requireFact(method === 'mid' || method === 'bid', 'BOOK_METHOD')
        return { token: extra, quote: bookQuote(db, arg, extra, method), reviewRequired: true }
      }
      case 'checkpoint': {
        requireFact(/^\d+$/.test(extra), 'HEIGHT')
        const row = db.latest(address(arg), integer(Number(extra)))
        return gate(
          row
            ? { assessment: row.assessment, snapshot: JSON.parse(String(row.snapshot)) }
            : { status: 'MISSING' },
          !!row,
        )
      }
      case 'enqueue':
        return { job: schedule(db, read(arg)) }
      case 'work-once': {
        const result = await workOnce(db)
        return gate(result, result.state === 'idle' || result.state === 'done')
      }
      case 'job':
        return inspectJob(db, arg)
      case 'summary':
        return {
          artifacts: db.sql
            .prepare(
              'SELECT source,status,count(*) AS n,sum(length(bytes)) AS bytes FROM artifacts GROUP BY source,status',
            )
            .all(),
          jobs: db.sql
            .prepare('SELECT state,failure,count(*) AS n FROM jobs GROUP BY state,failure')
            .all(),
          assessments: db.sql
            .prepare(
              'SELECT status,revoked IS NOT NULL AS revoked,count(*) AS n FROM assessments GROUP BY status,revoked IS NOT NULL',
            )
            .all(),
          concerns: db.sql
            .prepare('SELECT reason,count(*) AS n FROM reviews GROUP BY reason ORDER BY n DESC')
            .all(),
          forks: db.sql.prepare('SELECT count(*) AS n FROM reorgs').get()?.n,
        }
      default:
        throw Error('UNKNOWN_COMMAND')
    }
  } finally {
    db.close()
  }
}
try {
  process.stdout.write(canonical(await run()) + '\n')
} catch (error) {
  process.stdout.write(canonical({ ...failure(error), eligible: false }) + '\n')
  process.exitCode = 1
}
