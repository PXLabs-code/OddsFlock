import type { Database } from '@/database/store'
import { fingerprint } from '@/features/leaderboard/integrity'
import { integer, requireFact } from './amount'
import { version } from './model'

export type Frame<T> = {
  version: typeof version
  stream: string
  generation: number
  start: number
  cutoff: number
  expires: number
  body: T
}
export type Wire<T> =
  | { status: 'VERIFIED'; frame: Frame<T>; digest: string }
  | { status: 'PENDING' | 'STALE' | 'INVALID' | 'INCOMPLETE'; cutoff?: number }
export type Validation<T> = (f: Frame<T>) => boolean
export type Stored = {
  stream: string
  generation: number
  cutoff: number
  expires: number
  digest: string
  payload: string
  revoked: number | null
}
// Always read the database head. Reuse only a previously validated, immutable
// parse of identical public bytes from this binding and the same schema.
type Parsed = { digest: string; payload: string; valid: unknown; frame: Frame<unknown> }
const parsed = new WeakMap<Database, Map<string, Parsed>>()
function immutable(obj: unknown, depth = 0) {
  if (!obj || typeof obj !== 'object') return
  requireFact(depth < 12, 'PROJECTION_DEPTH')
  for (const item of Object.values(obj)) immutable(item, depth + 1)
  Object.freeze(obj)
}
async function validated<T>(db: Database, row: Stored, valid: Validation<T>) {
  const { stream, digest, payload } = row
  requireFact(
    typeof payload === 'string' && payload.length <= 1_000_000 && /^[a-f0-9]{64}$/.test(digest),
    'INVALID_HEAD',
  )
  let cache = parsed.get(db)
  if (!cache) {
    cache = new Map()
    parsed.set(db, cache)
  }
  const hit = cache.get(stream)
  if (hit && hit.digest === digest && hit.payload === payload && hit.valid === valid)
    return hit.frame as Frame<T>
  const frame: Frame<T> = JSON.parse(payload)
  requireFact(
    validHeader(frame, stream) && valid(frame) && (await fingerprint(frame)) === digest,
    'INVALID_HEAD',
  )
  immutable(frame)
  if (payload.length <= 400000) {
    if (cache.size >= 8) cache.delete(cache.keys().next().value!)
    cache.set(stream, { digest, payload, valid, frame })
  }
  return frame
}

export function validHeader(f: Frame<unknown>, stream: string) {
  return (
    !!f &&
    f.stream === stream &&
    f.version === version &&
    Object.keys(f).length === 7 &&
    [f.start, f.generation, f.expires, f.cutoff].every(Number.isSafeInteger) &&
    f.start >= 0 &&
    f.cutoff > f.start &&
    f.generation >= f.cutoff &&
    f.expires > f.generation
  )
}
export async function validateWire<T>(wire: Wire<T>, stream: string, now: number, valid: Validation<T>) {
  if (!wire || wire.status !== 'VERIFIED') return false
  const f = wire.frame
  return (
    validHeader(f, stream) &&
    f.expires > now &&
    f.generation <= now + 30 &&
    /^[a-f0-9]{64}$/.test(wire.digest) &&
    wire.digest === (await fingerprint(f)) &&
    valid(f)
  )
}

// A generation contains both independent rankings. The only publishing
// operation is one conditional insert. Late/partial runs cannot win a race.
// This function is never invoked by a public application request.
export async function publish<T>(db: Database, frame: Frame<T>, valid: Validation<T>, now: number) {
  integer(now, 1)
  requireFact(
    validHeader(frame, frame.stream) && valid(frame) && frame.generation <= now && frame.expires > now,
    'INVALID_PUBLICATION',
  )
  const { stream, generation, expires, cutoff } = frame
  const payload = JSON.stringify(frame)
  requireFact(new TextEncoder().encode(payload).length <= 1000000, 'PUBLICATION_TOO_LARGE')
  const digest = await fingerprint(frame)
  await db
    .prepare(
      `INSERT INTO pnl_publications(stream,generation,cutoff,expires,digest,payload)
    SELECT ?,?,?,?,?,? WHERE NOT EXISTS (
      SELECT 1 FROM pnl_publications WHERE stream=? AND generation>=?
    ) AND NOT EXISTS (
      SELECT 1 FROM pnl_publications WHERE stream=? AND cutoff>?
    )`,
    )
    .bind(stream, generation, cutoff, expires, digest, payload, stream, generation, stream, cutoff)
    .all()
  const stored = await db
    .prepare('SELECT digest,revoked FROM pnl_publications WHERE stream=? AND generation=?')
    .bind(stream, generation)
    .first<Pick<Stored, 'digest' | 'revoked'>>()
  requireFact(stored?.digest === digest && stored.revoked === null, 'STALE_OR_CONFLICTING_PUBLICATION')
  return digest
}

// Keep the head as a tombstone. Falling through to an older fork after a
// revocation or damaged head would present it as a fresh verification.
export async function revoke(db: Database, stream: string, generation: number, now: number) {
  await db
    .prepare('UPDATE pnl_publications SET revoked=? WHERE stream=? AND generation=? AND revoked IS NULL')
    .bind(integer(now, 1), stream, integer(generation, 1))
    .all()
}
export async function load<T>(
  db: Database | undefined,
  streams: string[],
  now: number,
  valid: Validation<T>,
): Promise<Wire<T>[]> {
  if (!db) return streams.map(() => ({ status: 'PENDING' }))
  try {
    requireFact(
      streams.length > 0 && streams.length <= 8 && new Set(streams).size === streams.length,
      'STREAM_SET',
    )
    // GROUP BY + max reads every archived generation in D1. Seek to the
    // end of each (stream,generation) index range in a single statement.
    // Do not filter revoked, stale or damaged heads before LIMIT.
    const latest =
      'SELECT * FROM (SELECT * FROM pnl_publications WHERE stream=? ORDER BY generation DESC LIMIT 1)'
    const { results } = await db
      .prepare(streams.map(() => latest).join(' UNION ALL '))
      .bind(...streams)
      .all<Stored>()
    return await Promise.all(
      streams.map(async (stream): Promise<Wire<T>> => {
        const row = results.find((r) => r.stream === stream)
        if (!row) return { status: 'PENDING' }
        if (row.revoked !== null) return { status: 'INVALID' }
        try {
          const frame = await validated(db, row, valid)
          const answer: Wire<T> = { status: 'VERIFIED', frame, digest: row.digest }
          if (
            frame.cutoff !== row.cutoff ||
            frame.generation !== row.generation ||
            frame.expires !== row.expires ||
            frame.generation > now + 30
          )
            return { status: 'INVALID' }
          return frame.expires <= now ? { status: 'STALE', cutoff: frame.cutoff } : answer
        } catch {
          return { status: 'INVALID' }
        }
      }),
    )
  } catch {
    return streams.map(() => ({ status: 'INCOMPLETE' }))
  }
}
