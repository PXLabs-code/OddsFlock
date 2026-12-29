// Private adapter for relay, dispatch and the supervisor's final readback.
// Pin the exact SQL emitted by publications.ts and relay.ts. Any change to
// those contracts needs an explicit review here before the adapter accepts it.
import type { Database } from '@/database/store'
import { requireFact } from '@/features/reconciliation/amount'
import { validHeader } from '@/features/reconciliation/publications'
import { validTape } from '@/features/reconciliation/signals'
import { digest } from './pages'
import type { Compensation } from './relay'

const insert = `INSERT INTO pnl_publications(stream,generation,cutoff,expires,digest,payload)
    SELECT ?,?,?,?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM pnl_publications WHERE stream=? AND generation>=?
    ) AND NOT EXISTS (
      SELECT 1 FROM pnl_publications WHERE stream=? AND cutoff>?
    )`
const ack = 'SELECT digest,revoked FROM pnl_publications WHERE stream=? AND generation=?'
const match = 'stream=? AND generation=? AND revoked IS NULL'
const revoke = 'UPDATE pnl_publications SET revoked=? WHERE ' + match
const count = 'SELECT COUNT(*) AS live FROM pnl_publications WHERE ' + match
const exact = ' AND digest=?'
const latest =
  'SELECT * FROM (SELECT * FROM pnl_publications WHERE stream=? ORDER BY generation DESC LIMIT 1)'
const heads = new Map(
  Array.from(
    { length: 8 },
    (_, i) =>
      [
        Array(i + 1)
          .fill(latest)
          .join(' UNION ALL '),
        i + 1,
      ] as const,
  ),
)

const reject = (): never => {
  throw Error('PROJECTION_STATEMENT')
}
const positive = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x > 0
const checksum = (x: unknown): x is string => typeof x === 'string' && /^[0-9a-f]{64}$/.test(x)

function inserted(args: (string | number)[], stream: string): Compensation {
  const [, generation, cutoff, expires, sum, payload] = args
  requireFact(
    args.length === 10 &&
      positive(generation) &&
      positive(cutoff) &&
      positive(expires) &&
      checksum(sum) &&
      typeof payload === 'string' &&
      Buffer.byteLength(payload) <= 1_000_000 &&
      args[6] === stream &&
      args[7] === generation &&
      args[8] === stream &&
      args[9] === cutoff &&
      digest(payload) === sum,
    'PROJECTION_BINDING',
  )
  try {
    const f = JSON.parse(payload)
    if (
      JSON.stringify(f) === payload &&
      validHeader(f, stream) &&
      validTape(f) &&
      f.generation === generation &&
      f.cutoff === cutoff &&
      f.expires === expires
    )
      return { stream, generation, digest: sum }
  } catch {
    // A parser error can contain fragments of the input.
  }
  throw Error('PROJECTION_BINDING')
}

// This guard narrows the internal call surface. The supplied database must
// separately enforce the operator's actual production privileges.
export function orderProjection(
  db: Database,
  streams: ReadonlySet<string>,
  before: (key: Compensation) => void,
  healthy: () => boolean,
): Database {
  const allowed = new Set(streams)
  requireFact(
    allowed.size > 0 &&
      allowed.size <= 32 &&
      [...allowed].every((s) => typeof s === 'string' && /^orders\/0x(?!0{40}$)[0-9a-f]{40}$/.test(s)),
    'SCOPE',
  )
  const approved = (s: unknown): s is string => typeof s === 'string' && allowed.has(s)
  return {
    batch: reject,
    prepare(sql) {
      const width = heads.get(sql)
      const update = sql === revoke || sql === revoke + exact
      const first = sql === ack || sql === count || sql === count + exact
      const guarded = sql === revoke + exact || sql === count + exact
      if (!width && !update && !first && sql !== insert) reject()
      return {
        first: reject,
        all: reject,
        bind(...args) {
          const offset = update ? 1 : 0
          const stream = args[offset]
          requireFact(healthy() && approved(stream), 'SCOPE')
          let writing: Compensation | undefined
          if (width) {
            requireFact(
              args.length === width && new Set(args).size === width && args.every(approved),
              'PROJECTION_BINDING',
            )
          } else if (sql === insert) writing = inserted(args, stream)
          else
            requireFact(
              args.length === offset + (guarded ? 3 : 2) &&
                (!update || positive(args[0])) &&
                positive(args[offset + 1]) &&
                (!guarded || checksum(args[offset + 2])),
              'PROJECTION_BINDING',
            )
          // Never return the underlying statement: a second bind() could
          // otherwise replace already validated arguments.
          let issued = false
          function run() {
            requireFact(!issued && healthy(), 'PROJECTION_STATEMENT')
            issued = true
            if (writing) before(writing)
            requireFact(healthy(), 'PROJECTION_STATEMENT')
            return db.prepare(sql).bind(...args)
          }
          return {
            bind: reject,
            first: first ? <T>() => run().first<T>() : reject,
            all: first ? reject : <T>() => run().all<T>(),
          }
        },
      }
    },
  }
}
