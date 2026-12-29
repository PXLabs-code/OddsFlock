import { atoms, canonical, integer, requireFact, SCALE } from '@/features/reconciliation/amount'
import { type Period, version, isToken } from '@/features/reconciliation/model'
import { type Quote } from '@/features/copy-trading/engine'
import { side, bookTime, type Depth } from '@/features/copy-trading/depth'
import { buildRankings, validRankings, periods, minCandidates } from '@/features/reconciliation/ranking'
import { buildTape, validTape } from '@/features/reconciliation/signals'
import { buildOperations, validOperations } from '@/features/reconciliation/operations'
import { validHeader, type Frame, type Validation } from '@/features/reconciliation/publications'
import { fingerprint } from '@/features/leaderboard/integrity'
import { Archive, seconds } from './archive'
import { digest, lossless, object, field } from './pages'
import { leaderboard } from './references'
import { inputDigest, verifyArchive, type Bundle, reviewer } from './review'

export function assess(db: Archive, bundle: Bundle, now = seconds()) {
  return verifyArchive(db, bundle, now)
}
// Never accept a supplied report, amount, grade, proof callback or ranking.
// Re-run the verifier and bind the result to the recorded version and time.
export function restore(db: Archive, id: string) {
  requireFact(/^[a-f0-9]{64}$/.test(id), 'ASSESSMENT')
  const found = db.sql
    .prepare(
      `SELECT i.digest,i.bundle,a.checked,a.result FROM inputs i
    JOIN assessments a ON a.id=i.assessment WHERE a.id=? AND a.version=? AND a.revoked IS NULL`,
    )
    .get(id, version)
  requireFact(found && typeof found.bundle === 'string', 'REVOKED_OR_MISSING')
  const bundle: Bundle = JSON.parse(found.bundle)
  requireFact(inputDigest(bundle) === found.digest, 'BUNDLE_DIGEST')
  const replay = verifyArchive(db, bundle, integer(Number(found.checked)), false)
  requireFact(replay.id === id && canonical(replay.result) === found.result, 'REPLAY_CHANGED')
  return { bundle, audit: bundle.audit, report: replay.result, auditId: id, wallet: bundle.audit.wallet }
}
async function stage<T>(
  db: Archive,
  frame: Frame<T>,
  valid: Validation<T>,
  ids: string[],
  sources: string[] = [],
) {
  const { stream, generation, cutoff, expires } = frame
  requireFact(validHeader(frame, stream) && valid(frame), 'STAGING_FAILED')
  const payload = JSON.stringify(frame)
  requireFact(Buffer.byteLength(payload) <= 1_000_000, 'PUBLICATION_TOO_LARGE')
  const checksum = await fingerprint(frame)
  db.atomic(() => {
    const current = db.sql
      .prepare(
        'SELECT generation,cutoff,digest,revoked FROM staged WHERE stream=? ORDER BY generation DESC LIMIT 1',
      )
      .get(stream)
    if (current?.generation === generation && current.digest === checksum && current.revoked === null) {
      const existing = db.sql
        .prepare(
          'SELECT assessment FROM constituents WHERE stream=? AND generation=? ORDER BY assessment',
        )
        .all(stream, generation)
        .map((r) => r.assessment)
      const evidence = db.sql
        .prepare('SELECT proof FROM roster_sources WHERE stream=? AND generation=? ORDER BY page')
        .all(stream, generation)
        .map((r) => r.proof)
      requireFact(
        canonical(existing) === canonical([...ids].sort()) && canonical(evidence) === canonical(sources),
        'GENERATION_INPUT_CHANGED',
      )
      return
    }
    requireFact(
      !current || (Number(current.cutoff) <= cutoff && Number(current.generation) < generation),
      'STALE_GENERATION',
    )
    db.sql
      .prepare('INSERT INTO staged VALUES(?,?,?,?,?,?,NULL)')
      .run(stream, generation, cutoff, expires, checksum, payload)
    const bind = db.sql.prepare('INSERT INTO roster_sources VALUES(?,?,?,?)')
    sources.forEach((source, i) => bind.run(stream, generation, i, source))
    const ref = db.sql.prepare(`INSERT INTO constituents SELECT id,?,? FROM assessments
      WHERE id=? AND revoked IS NULL AND version=?`)
    for (const id of ids)
      requireFact(ref.run(stream, generation, id, version).changes === 1, 'REVOKED_OR_MISSING')
  })
  return {
    stream,
    generation,
    cutoff,
    expires,
    digest: checksum,
    bytes: Buffer.byteLength(payload),
    stagingOnly: true,
  }
}
export type Roster = {
  period: Period
  start: number
  cutoff: number
  roster: string[]
  ids: string[]
  sources: string[]
}
// The official order defines only the candidate pool. Freeze a contiguous
// prefix, including every member of each page, before computing either rank.
export function frozenRoster(db: Archive, manifest: Roster, now: number) {
  const { period, cutoff, roster, ids, sources } = manifest
  requireFact(
    periods.includes(period) &&
      Array.isArray(sources) &&
      sources.length > 0 &&
      Array.isArray(roster) &&
      roster.length >= minCandidates &&
      Array.isArray(ids) &&
      ids.length === roster.length &&
      new Set(ids).size === ids.length,
    'PARTIAL_ROSTER',
  )
  const proof = new Map<string, string>(),
    seen = new Set<string>()
  let cursor: string | null = null,
    at = integer(cutoff)
  for (const [page, ref] of sources.entries()) {
    const artifact = db.get(ref)
    const params: Record<string, string> = cursor
      ? { time_period: period, cursor }
      : { time_period: period, limit: '1000' }
    const expected = '/v2/leaderboard?' + new URLSearchParams(params)
    requireFact(
      artifact.status === 200 &&
        artifact.source === 'A' &&
        artifact.upstream === 'data-api.polymarket.com' &&
        artifact.request === expected &&
        artifact.captured >= at &&
        artifact.captured <= now,
      'ROSTER_ORIGIN',
    )
    const raw = db.body(ref)
    const data = leaderboard(raw, '', period)
    requireFact(data.addresses.length > 0, 'EMPTY_ROSTER_PAGE')
    for (const wallet of data.addresses) {
      requireFact(!proof.has(wallet) && wallet === roster[proof.size], 'ROSTER_CHANGED')
      proof.set(wallet, ref)
    }
    if (page + 1 < sources.length) {
      const pagination = object(object(lossless(raw)).pagination)
      cursor = field(pagination.next_cursor)
      requireFact(cursor && pagination.has_more === true && !seen.has(cursor), 'ROSTER_CURSOR')
      seen.add(cursor)
    }
    at = artifact.captured
  }
  requireFact(proof.size === roster.length, 'PARTIAL_ROSTER')
  return proof
}
export function stageBoard(db: Archive, manifest: Roster, now = seconds()) {
  const { period, start, cutoff, roster, ids, sources } = manifest
  const proof = frozenRoster(db, manifest, now)
  function* candidates() {
    // Storage order and worker completion order cannot affect the checksum.
    for (const id of [...ids].sort()) {
      const { audit, wallet, report, auditId } = restore(db, id)
      requireFact(audit.period === period && audit.start === start && audit.end === cutoff, 'MIXED_RANGE')
      if ('ledger' in report && ['VERIFIED', 'BOUNDED', 'ESTIMATED'].includes(report.status))
        requireFact(
          report.comparisons.some(
            (c) =>
              c.supported &&
              c.row.field === 'leaderboard' &&
              c.row.wallet === wallet &&
              c.row.evidence === proof.get(wallet),
          ),
          'UNREVIEWED_ROSTER_REFERENCE',
        )
      yield { wallet, report, auditId }
    }
  }
  return stage(
    db,
    buildRankings(period, start, cutoff, now, roster, candidates()),
    validRankings,
    ids,
    sources,
  )
}
export function stageTape(db: Archive, id: string, now = seconds()) {
  const { audit, report, bundle } = restore(db, id)
  requireFact('ledger' in report, 'ASSESSMENT')
  const book = new Map<string, Quote>()
  const check = reviewer(db, bundle, report.verifiedAt)
  for (const [asset, ref] of Object.entries(bundle.books ?? {})) {
    requireFact(isToken(asset) && check(ref, 'book'), 'UNREVIEWED_DEPTH')
    const raw = db.get(ref)
    requireFact(
      raw.upstream === 'clob.polymarket.com' && raw.request === '/book?token_id=' + asset,
      'WRONG_BOOK',
    )
    const r = lossless(db.body(ref)) as Depth
    const observedAt = bookTime(r.timestamp)
    requireFact(
      r.asset_id === asset &&
        observedAt !== null &&
        observedAt >= audit.end &&
        observedAt <= raw.captured &&
        observedAt <= now &&
        now - observedAt < 120 &&
        Array.isArray(r.asks) &&
        Array.isArray(r.bids),
      'STALE_DEPTH',
    )
    book.set(asset, { asks: side(r.asks, true), bids: side(r.bids, false), observedAt, payout: null })
  }
  for (const mark of audit.marks) {
    const resolution = mark.resolutions?.find(
      (p) => p.block.number <= audit.closing.block.number && p.block.at <= audit.end,
    )
    if (!resolution) continue
    const n = atoms(resolution.numerator, false) * SCALE,
      d = atoms(resolution.denominator, false)
    requireFact(
      d > 0n && n <= d && n % d === 0n && check(resolution.evidence, 'payout') && !book.has(mark.token),
      'PAYOUT_UNAVAILABLE',
    )
    book.set(mark.token, { asks: [], bids: [], payout: Number(n / d), observedAt: audit.end })
  }
  return stage(db, buildTape(audit, report, id, now, book), validTape, [id])
}
export function stageOperations(db: Archive, id: string, now = seconds()) {
  const { report } = restore(db, id)
  requireFact('ledger' in report, 'ASSESSMENT')
  return stage(db, buildOperations(report, id, now), validOperations, [id])
}

export function latestStaged(db: Archive, stream: string, now = seconds()) {
  const r = db.sql
    .prepare('SELECT * FROM staged WHERE stream=? ORDER BY generation DESC LIMIT 1')
    .get(stream)
  if (!r) return { status: 'PENDING' }
  if (r.revoked !== null || typeof r.payload !== 'string' || digest(r.payload) !== r.digest)
    return { status: 'INVALID' }
  const f = JSON.parse(r.payload)
  if (
    !validHeader(f, stream) ||
    f.generation !== r.generation ||
    f.cutoff !== r.cutoff ||
    f.expires !== r.expires ||
    f.generation > now ||
    !(stream.startsWith('board/')
      ? validRankings(f)
      : stream.startsWith('operations/')
        ? validOperations(f)
        : validTape(f))
  )
    return { status: 'INVALID' }
  if (f.expires <= now) return { status: 'STALE', cutoff: f.cutoff }
  return { status: 'VERIFIED', frame: f, digest: r.digest }
}
