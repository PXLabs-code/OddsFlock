import { DatabaseSync } from 'node:sqlite'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { canonical, hash, integer, requireFact } from '@/features/reconciliation/amount'
import { version, type Audit, type Block, type Receipt } from '@/features/reconciliation/model'
import { orderedReceipts } from '@/features/reconciliation/transactions'
import { continuation } from '@/features/reconciliation/checkpoint'
import type { verify } from '@/features/reconciliation/verify'
import { digest } from './pages'

export type Evidence = {
  source: 'A' | 'B' | 'C' | 'D' | 'review'
  upstream: string
  request: string
  captured: number
  status: number
  bytes: Uint8Array
}
export const seconds = () => Math.floor(Date.now() / 1000)
export type Job = {
  id: string
  lane: string
  lease: string
  attempts: number
  checkpoint: string
  failure: string | null
  lease_until: number
}
type Result = ReturnType<typeof verify>
export function assessmentId(input: string, result: string, binding: string | null) {
  return digest(canonical([digest(input), digest(result), version, binding]))
}
function identity(row: Evidence) {
  const { source, upstream, request, captured, status, bytes } = row
  const checksum = digest(bytes)
  return { checksum, id: digest(canonical({ source, upstream, request, captured, status, checksum })) }
}
const sourceOf: Record<Evidence['source'], string[]> = {
  A: [
    'data-api.polymarket.com',
    'gamma-api.polymarket.com',
    'clob.polymarket.com',
    'docs.polymarket.com',
  ],
  B: ['polygon-bor-rpc.publicnode.com', 'polygon.drpc.org'],
  C: ['polygon-bor-rpc.publicnode.com', 'polygon.drpc.org'],
  D: ['polygon.blockscout.com'],
  review: ['offline'],
}
export class Archive {
  readonly sql: DatabaseSync
  readonly #reader?: { sql: DatabaseSync; file: string }
  // query_only can be changed on a writable connection. Retain the identity
  // of the actual read-only handle supplied by this constructor.
  get readOnly() {
    return this.#reader?.sql === this.sql
  }
  // A URI (notably immutable=1) can intentionally omit live WAL changes.
  // Offline readers keep that option. A live publisher requires a direct path.
  get directReader() {
    return this.readOnly && this.#reader?.file === this.sql.location()
  }
  private readonly artifactById: ReturnType<DatabaseSync['prepare']>
  constructor(file: string, { readOnly = false } = {}) {
    this.sql = new DatabaseSync(file, { readOnly })
    if (readOnly === true) this.#reader = { sql: this.sql, file }
    const app = this.sql.prepare('PRAGMA application_id').get()?.application_id
    const count = this.sql.prepare("SELECT count(*) AS n FROM sqlite_schema WHERE type='table'").get()!.n
    if (((count || readOnly) && app !== 1347308593) || (!count && app !== 0 && app !== 1347308593)) {
      this.sql.close()
      throw Error('NOT_AUDIT_DATABASE')
    }
    if (!app) this.sql.exec('PRAGMA application_id=1347308593')
    if (readOnly) this.sql.exec('PRAGMA trusted_schema=OFF; PRAGMA query_only=ON')
    else this.sql.exec(readFileSync(new URL('./archive.sql', import.meta.url), 'utf8'))
    this.artifactById = this.sql.prepare('SELECT * FROM artifacts WHERE id=?')
  }
  close() {
    this.sql.close()
  }
  atomic<T>(write: () => T): T {
    this.sql.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      requireFact(!(result instanceof Promise), 'ASYNC_TRANSACTION')
      this.sql.exec('COMMIT')
      return result
    } catch (e) {
      this.sql.exec('ROLLBACK')
      throw e
    }
  }
  put(e: Evidence) {
    const { source, upstream, request, status, captured, bytes } = e
    requireFact(
      Object.hasOwn(sourceOf, source) &&
        sourceOf[source].includes(upstream) &&
        request.length > 0 &&
        request.length <= 32768 &&
        !/(authorization|cookie|access[_-]?token|api[_-]?key|password|secret|private[_-]?key)/i.test(
          request,
        ) &&
        integer(captured, 1) &&
        integer(status) >= 0 &&
        status <= 599 &&
        bytes.length <= 16 * 1024 * 1024,
      'INVALID_CAPTURE',
    )
    const { id, checksum } = identity(e)
    this.sql
      .prepare('INSERT OR IGNORE INTO artifacts VALUES(?,?,?,?,?,?,?,?)')
      .run(id, source, upstream, request, captured, status, checksum, bytes)
    return id
  }
  get(id: string) {
    requireFact(/^[0-9a-f]{64}$/.test(id), 'REFERENCE')
    const row = this.artifactById.get(id) as (Evidence & { checksum: string }) | undefined
    requireFact(row, 'CORRUPT_ARTIFACT')
    const artifact = identity(row)
    requireFact(artifact.id === id && artifact.checksum === row.checksum, 'CORRUPT_ARTIFACT')
    return row
  }
  body(id: string) {
    return new TextDecoder('utf-8', { fatal: true }).decode(this.get(id).bytes)
  }
  // Each cursor has exactly one accepted response inside a frozen capture.
  // A changed response is stored separately and forces a new walk.
  savePage(stream: string, step: string, next: string | null, ref: string, checkLease?: () => void) {
    requireFact(
      this.get(ref).status === 200 && step !== next && (next === null || next.length > 0),
      'INVALID_PAGE',
    )
    this.atomic(() => {
      checkLease?.()
      const prior = this.savedPage(stream, step)
      if (prior) {
        requireFact(
          prior.next === next && this.get(prior.artifact).checksum === this.get(ref).checksum,
          'CHANGED_PAGE',
        )
        return
      }
      this.sql
        .prepare('INSERT INTO page_receipts VALUES(?,?,?,?,?,?)')
        .run(stream, step, next, Number(next === null), ref, seconds())
    })
  }
  savedPage(stream: string, step: string) {
    return this.sql
      .prepare('SELECT artifact,next FROM page_receipts WHERE stream=? AND step=?')
      .get(stream, step) as { artifact: string; next: string | null } | undefined
  }
  enqueue(id: string, lane: string, ready = seconds(), priority = 0) {
    requireFact(id.length <= 250 && lane.length <= 250 && id && lane, 'JOB_KEY')
    this.sql
      .prepare("INSERT OR IGNORE INTO jobs VALUES(?,?,'ready',?,?,NULL,NULL,0,'',NULL)")
      .run(id, lane, integer(priority), integer(ready))
  }
  claim(now = seconds(), ttl = 120, target?: string) {
    integer(now)
    integer(ttl, 1)
    // Only one expensive job per lane. The lease token fences an expired
    // worker even if that worker wakes up after a replacement has finished.
    // A manual capture needs another explicit request budget to continue.
    return this.sql
      .prepare(
        `UPDATE jobs SET state='busy',lease=?,lease_until=?,attempts=attempts+1
      WHERE id=(SELECT id FROM jobs j WHERE ((state='ready' AND ready<=?) OR (state='busy' AND lease_until<=?))
        AND ${target === undefined ? "j.id NOT LIKE 'manual/%'" : 'j.id=?'}
        AND NOT EXISTS(SELECT 1 FROM jobs b WHERE b.lane=j.lane AND b.state='busy' AND b.lease_until>?)
        ORDER BY priority,ready,CASE WHEN state='busy' THEN 0 ELSE 1 END,attempts,id LIMIT 1)
        RETURNING id,lane,lease,attempts,checkpoint,lease_until,failure`,
      )
      .get(randomUUID(), now + ttl, now, now, ...(target === undefined ? [] : [target]), now) as
      Job | undefined
  }
  checkLease(job: Job, now = seconds()) {
    requireFact(
      this.sql
        .prepare("SELECT 1 FROM jobs WHERE id=? AND state='busy' AND lease=? AND lease_until>?")
        .get(job.id, job.lease, integer(now)),
      'LEASE_LOST',
    )
  }
  finish(
    j: Job,
    outcome: 'progress' | 'retry' | 'done' | 'stop',
    checkpoint: string,
    reason = '',
    now = seconds(),
    delay = 0,
  ) {
    integer(now)
    integer(delay)
    requireFact(!reason || /^[A-Z0-9_]{1,80}$/.test(reason), 'JOB_REASON')
    const retry = outcome === 'retry'
    const wait = retry ? Math.max(delay, Math.min(3600, 2 ** Math.min(12, j.attempts))) : delay
    const state =
      outcome === 'done' ? 'done' : outcome === 'stop' || (retry && j.attempts >= 8) ? 'review' : 'ready'
    const result = this.sql
      .prepare(
        `UPDATE jobs SET state=?,ready=?,lease_until=NULL,lease=NULL,
      attempts=?,checkpoint=?,failure=? WHERE id=? AND state='busy' AND lease=? AND lease_until>?`,
      )
      .run(state, now + wait, retry ? j.attempts : 0, checkpoint, reason || null, j.id, j.lease, now)
    requireFact(result.changes === 1, 'LEASE_LOST')
    return state
  }
  block(height: number) {
    return this.sql
      .prepare('SELECT hash,parent,at FROM blocks WHERE chain=137 AND height=? AND canonical=1')
      .get(height)
  }
  // Never resume a wallet log walk or a balance read across a detected
  // change of canonical history, even when the first hash later reappears.
  forkVersion(height: number) {
    const row = this.sql
      .prepare('SELECT max(id) AS last FROM reorgs WHERE chain=137 AND height<=?')
      .get(integer(height))
    return integer(Number(row?.last ?? 0))
  }
  private invalidate(height: number, prior: string, replacement: string, now: number) {
    const fork = this.sql
      .prepare('INSERT INTO reorgs(chain,height,discovered,prior,replacement) VALUES(137,?,?,?,?)')
      .run(height, now, prior, replacement).lastInsertRowid
    this.sql.prepare('UPDATE blocks SET canonical=0 WHERE chain=137 AND height>=?').run(height)
    this.sql
      .prepare('UPDATE assessments SET revoked=? WHERE height>=? AND revoked IS NULL')
      .run(now, Math.max(0, height - 1))
    this.enqueue('reorg/' + fork + '/' + height, 'canonical', now)
  }
  recordBlock(b: Block, parent: string, proof: string, now = seconds()) {
    const artifact = this.get(proof)
    requireFact(artifact.status === 200 && ['B', 'C'].includes(artifact.source), 'BLOCK_SOURCE')
    integer(b.number)
    integer(b.at)
    hash(b.hash)
    hash(parent)
    return this.atomic(() => {
      const current = this.block(b.number)
      const previous = b.number ? this.block(b.number - 1) : undefined
      const next = this.block(b.number + 1)
      // A disconnected parent does not identify the common ancestor. Retire
      // every possibly dependent result and keep both raw headers for review.
      if (previous && previous.hash !== parent) {
        this.invalidate(0, String(previous.hash), parent, now)
        return true
      }
      if (current?.hash === b.hash) {
        requireFact(current.parent === parent && current.at === b.at, 'BLOCK_CONFLICT')
        return false
      }
      const reorg = !!current || (!!next && next.parent !== b.hash)
      if (reorg)
        this.invalidate(previous ? b.number : 0, String(current?.hash ?? next!.parent), b.hash, now)
      this.sql
        .prepare(
          `INSERT INTO blocks VALUES(137,?,?,?,?,1,?)
        ON CONFLICT(chain,height,hash) DO UPDATE SET canonical=1 WHERE parent=excluded.parent AND at=excluded.at`,
        )
        .run(b.number, b.hash, parent, b.at, proof)
      requireFact(this.block(b.number)?.hash === b.hash, 'BLOCK_CONFLICT')
      return reorg
    })
  }
  indexReceipt(receipt: Receipt) {
    const { block: b, tx, evidence } = receipt
    const canonicalBlock = this.block(b.number)
    requireFact(canonicalBlock?.hash === b.hash && canonicalBlock.at === b.at, 'ORPHAN_RECEIPT')
    hash(tx)
    requireFact(this.get(evidence).source === 'B', 'RECEIPT_SOURCE')
    const insert = this.sql.prepare('INSERT OR IGNORE INTO raw_chain_events VALUES(137,?,?,?,?,?,?,?)')
    const find = this.sql.prepare(
      'SELECT payload FROM raw_chain_events WHERE chain=137 AND hash=? AND tx=? AND log_index=? AND sub_index=?',
    )
    for (const m of [
      ...receipt.transfers,
      ...receipt.orders.map((o) => ({ ...o, subIndex: o.fillIndex })),
    ]) {
      const data = canonical(m)
      if (!insert.run(b.number, b.hash, tx, m.logIndex, m.subIndex, data, evidence).changes)
        requireFact(
          find.get(b.hash, tx, m.logIndex, m.subIndex)?.payload === data,
          'CHAIN_EVENT_CONFLICT',
        )
    }
  }
  save(a: Audit, r: Result, binding?: { digest: string; bundle: string }) {
    const input = canonical(a),
      result = canonical(r)
    const id = assessmentId(input, result, binding?.digest ?? null)
    this.atomic(() => {
      if (r.status === 'VERIFIED') {
        for (const anchor of [a.opening.block, a.closing.block])
          requireFact(this.block(anchor.number)?.hash === anchor.hash, 'ORPHAN_SNAPSHOT')
      }
      const write = this.sql
        .prepare('INSERT OR IGNORE INTO assessments VALUES(?,?,?,?,?,?,?,?,?,?,?,NULL)')
        .run(
          id,
          a.wallet,
          a.period,
          a.start,
          a.end,
          a.closing.block.number,
          version,
          r.verifiedAt,
          r.status,
          input,
          result,
        )
      if (!write.changes) {
        const previous = this.sql.prepare('SELECT revoked FROM assessments WHERE id=?').get(id)
        requireFact(previous?.revoked === null, 'REVOKED_ASSESSMENT')
        if (binding)
          requireFact(
            this.sql
              .prepare('SELECT 1 FROM inputs WHERE assessment=? AND digest=? AND bundle=?')
              .get(id, binding.digest, binding.bundle),
            'ASSESSMENT_BINDING',
          )
        return
      }
      if (binding)
        this.sql.prepare('INSERT INTO inputs VALUES(?,?,?)').run(id, binding.digest, binding.bundle)
      const review = this.sql.prepare('INSERT OR IGNORE INTO reviews VALUES(?,?)')
      for (const reason of new Set([
        ...r.reasons,
        ...('risks' in r ? r.risks : []),
        ...(r.status !== 'VERIFIED' ? [r.status] : []),
      ]))
        review.run(id, reason)
      if (!('ledger' in r)) return
      const insert = this.sql.prepare('INSERT INTO ledger_entries VALUES(?,?,?,?,?,?,?,?,?,?,?)')
      for (const receipt of orderedReceipts(a)) {
        if (r.status === 'VERIFIED') this.indexReceipt(receipt)
        for (const e of receipt.entries) {
          const { legs, ...metadata } = e
          insert.run(
            id,
            receipt.tx,
            e.index,
            receipt.block.number,
            receipt.transactionIndex,
            receipt.block.at,
            e.type,
            e.token ?? null,
            canonical(legs),
            e.evidence,
            canonical(metadata),
          )
        }
      }
      if (r.status === 'VERIFIED')
        this.sql
          .prepare('INSERT INTO checkpoints VALUES(?,?,?,?,?,?)')
          .run(
            a.wallet,
            a.closing.block.number,
            a.closing.block.hash,
            version,
            id,
            canonical(continuation(a, r)),
          )
    })
    return id
  }
  latest(wallet: string, through: number) {
    return this.sql
      .prepare(
        `SELECT c.* FROM checkpoints c JOIN assessments a ON c.assessment=a.id
        JOIN blocks b ON b.chain=137 AND b.height=c.height AND b.hash=c.block_hash
        WHERE c.wallet=? AND c.height<=? AND c.version=? AND a.revoked IS NULL AND b.canonical=1
        ORDER BY c.height DESC,a.checked DESC LIMIT 1`,
      )
      .get(wallet, through, version)
  }
}
