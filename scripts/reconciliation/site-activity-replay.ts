// Offline replay of the site's descending display pages. The caller supplies
// a trusted digest of the whole index, never a digest selected by that index.
import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { canonical, SCALE } from '@/features/reconciliation/amount'
import type { BuyObservation } from '@/features/reconciliation/model'
import type { Fill } from '@/types/model'
import { loadIncidentExcerpt } from './incident-fill-events'
import { digest, manifestJson, object } from './pages'
import { incident, incidentComparison } from './xtx'

const limits = { index: 512 * 1024, pages: 512, body: 2_000_000, rows: 500 }
export const rateWindow = Object.freeze({ start: 1795867200, end: 1798459200 })
export const displayRestrictions = {
  direction: 'DESC',
  expectedMethod: 'GET',
  networkRequests: 0,
  httpStatusVerified: false,
  httpMethodVerified: false,
  ascendingChecked: false,
  upstreamCompletenessVerified: false,
  raw: false,
  independent: false,
  originalsRestored: false,
  usableAsOriginals: false,
  originalFilesSupplied: 0,
  originalFilesRequired: 14,
  status: 'INCOMPLETE',
  decision: 'D',
  eligible: false,
  profit: null,
  walletLogin: 'BLOCKED',
} as const

function scope(window: typeof incident | typeof rateWindow) {
  return {
    scope: 'SITE_DISPLAY_ONLY',
    startExclusive: window.start,
    endInclusive: window.end,
    ...displayRestrictions,
  } as const
}

class Invalid extends Error {}
function check(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Invalid(reason)
}

export type DisplayInput = string | ReadonlyMap<string, Uint8Array>
export type DisplayRow = BuyObservation & { nominal: number }
function bytes(input: DisplayInput, name: string, max: number) {
  if (typeof input !== 'string') {
    const value = input.get(name)
    check(value && value.length && value.length <= max, 'MISSING_OR_OVERSIZE')
    return value
  }
  const file = join(input, name)
  const stat = lstatSync(file)
  check(stat.isFile() && stat.size && stat.size <= max, 'MISSING_OR_OVERSIZE')
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const opened = fstatSync(fd)
    check(opened.ino === stat.ino && opened.dev === stat.dev && opened.size === stat.size, 'FILE_CHANGED')
    const value = readFileSync(fd)
    check(value.length === stat.size, 'FILE_CHANGED')
    return value
  } finally {
    closeSync(fd)
  }
}
const decode = (b: Uint8Array) => new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(b)
function requestDigest(origin: string, end: number, cursor: string | null) {
  const q = new URLSearchParams({
    action: 'trades',
    source: 'wallet',
    address: incident.wallet,
    window: incident.period,
    end: String(end),
    ...(cursor ? { cursor } : { preview: '1' }),
  })
  return digest(origin + '/api/v4/discover/?' + q)
}

const rowFields = new Set([
  'condition',
  'id',
  'hash',
  'token',
  'side',
  'at',
  'size',
  'price',
  'amount',
  'reportedAmount',
  'estimatedAmount',
  'outcome',
  'title',
  'payout',
  'mark',
  'eventSlug',
  'marketSlug',
  'ambiguous',
  'observation',
])
const quote = (n: unknown) =>
  n === null || (typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n <= 1e6)
function parseRow(value: unknown, start: number, latest: number) {
  const f = object(value) as unknown as Fill & { condition: string }
  check(
    Object.keys(f).every((k) => rowFields.has(k)),
    'UNEXPECTED_FIELD',
  )
  check(
    typeof f.hash === 'string' &&
      /^0x[0-9a-f]{64}$/.test(f.hash) &&
      typeof f.condition === 'string' &&
      /^0x(?:[0-9a-f]{64}|03[0-9a-f]{60})$/.test(f.condition) &&
      typeof f.token === 'string' &&
      /^[1-9][0-9]{0,89}$/.test(f.token) &&
      (f.side === 'BUY' || f.side === 'SELL'),
    'ROW_IDENTITY',
  )
  check(Number.isSafeInteger(f.at) && f.at > start && f.at <= latest, 'ROW_ORDER')
  check(
    Number.isSafeInteger(f.size) &&
      f.size > 0 &&
      quote(f.price) &&
      f.price !== null &&
      Number.isSafeInteger(f.amount) &&
      BigInt(f.amount) === (BigInt(f.price) * BigInt(f.size)) / SCALE &&
      (f.reportedAmount === undefined
        ? f.estimatedAmount === true
        : Number.isSafeInteger(f.reportedAmount) &&
          f.reportedAmount >= 0 &&
          f.estimatedAmount === undefined),
    'ROW_AMOUNT',
  )
  check(f.id === [f.hash, f.token, f.side, f.at, f.size, f.price].join('/'), 'ROW_ID')
  check(
    quote(f.mark) &&
      quote(f.payout) &&
      (f.payout === null || f.mark === f.payout) &&
      [f.outcome, f.title].every((s) => typeof s === 'string' && s.length > 0 && [...s].length <= 300) &&
      [f.eventSlug, f.marketSlug].every(
        (s) => s === undefined || (typeof s === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,240}$/.test(s)),
      ),
    'ROW_FIELDS',
  )
  return f
}

function sideTotals() {
  let rows = 0,
    missing = 0,
    zero = 0,
    different = 0
  let nominal = 0n,
    comparable = 0n,
    reported = 0n
  return {
    add(f: Fill) {
      rows++
      nominal += BigInt(f.amount)
      if (f.reportedAmount === undefined) {
        missing++
        return
      }
      if (!f.reportedAmount) zero++
      if (f.amount !== f.reportedAmount) different++
      comparable += BigInt(f.amount)
      reported += BigInt(f.reportedAmount)
    },
    summary() {
      return {
        rows,
        missingReported: missing,
        zeroReported: zero,
        differentAmounts: different,
        nominalMicro: String(nominal),
        observedReportedMicro: String(reported),
        comparableNominalMicro: String(comparable),
        comparableDifferenceMicro: String(reported - comparable),
        reportedMicro: missing ? null : String(reported),
        reportedMinusNominalMicro: missing ? null : String(reported - nominal),
      }
    },
  }
}

// Page-local observation numbers restart on every page. Group independently
// across page boundaries, retaining every occurrence for amounts and replay.
function multiplicity() {
  const groups = new Map<string, { page: number; count: number; cross: boolean; variants: Set<string> }>()
  const prints = new Map<string, Set<string>>()
  const counts = {
    repeatedIds: 0,
    rowsWithRepeatedId: 0,
    repeatedCoreExtras: 0,
    conflictingIds: 0,
    crossPageIds: 0,
    crossPageRows: 0,
    sameTransactionTokenSideWithDifferentSizeOrPrice: 0,
  }
  function flush() {
    for (const g of groups.values()) {
      if (g.count < 2) continue
      counts.repeatedIds++
      counts.rowsWithRepeatedId += g.count
      counts.repeatedCoreExtras += g.count - g.variants.size
      if (g.variants.size > 1) counts.conflictingIds++
      if (g.cross) {
        counts.crossPageIds++
        counts.crossPageRows += g.count
      }
    }
    for (const set of prints.values())
      if (set.size > 1) counts.sameTransactionTokenSideWithDifferentSizeOrPrice++
    groups.clear()
    prints.clear()
    return counts
  }
  return {
    add(f: Fill, page: number) {
      const g = groups.get(f.id) ?? { page, count: 0, cross: false, variants: new Set<string>() }
      g.count++
      g.cross ||= g.page !== page
      g.variants.add(JSON.stringify([f.condition, f.reportedAmount ?? null]))
      groups.set(f.id, g)
      const k = [f.hash, f.token, f.side].join('/')
      const variants = prints.get(k) ?? new Set<string>()
      variants.add(f.id)
      prints.set(k, variants)
    },
    flush,
  }
}

function traces(old: ReturnType<typeof loadIncidentExcerpt>['incident']) {
  check(
    old.start === incident.start && old.end === incident.end && old.wallet === incident.wallet,
    'ANCHORS',
  )
  const { completeRows, incompleteRowId, incompleteCondition } = old.activity[0]
  return [...completeRows.map((r) => r.id), incompleteRowId].map((id, i) => {
    const original = completeRows[i]
    const condition = original?.condition ?? incompleteCondition
    const tx = id.split('/')[0]
    let sameTx = 0,
      occurrences = 0,
      first = 0,
      different = false,
      labelConflict = false
    let reported: number | undefined
    return {
      add(f: Fill, index: number) {
        if (f.hash === tx) sameTx++
        if (f.id !== id) return
        occurrences++
        first ||= index
        reported = f.reportedAmount
        different ||=
          f.condition !== condition ||
          (!!original && (f.reportedAmount !== original.reportedAmount || f.amount !== original.amount))
        labelConflict ||= original
          ? f.title !== original.title ||
            f.outcome !== original.outcome ||
            f.eventSlug !== original.eventSlug ||
            f.marketSlug !== original.marketSlug
          : !['No', '—'].includes(f.outcome)
      },
      summary() {
        const result = !occurrences
          ? 'NOT_OBSERVED'
          : occurrences > 1
            ? 'AMBIGUOUS'
            : different
              ? 'DIFFERENT'
              : labelConflict
                ? 'LABEL_CONFLICT'
                : 'MATCH'
        return {
          row: i + 1,
          result,
          historicalScope: original ? 'ID_CONDITION_AMOUNT_LABELS' : 'ID_CONDITION_ONLY',
          sameTx,
          occurrences,
          samePosition: first === i + 1,
          originalReportedMicro: original ? String(original.reportedAmount) : null,
          displayReportedMicro: result === 'MATCH' && reported !== undefined ? String(reported) : null,
        }
      },
    }
  })
}

async function experiment(rows: BuyObservation[]) {
  const { totals, replay, matches, collisions } = await incidentComparison(rows)
  const { publicNotional, legacyLostNotional, ...counts } = totals
  return {
    ...counts,
    publicNotionalMicro: publicNotional?.toString() ?? null,
    legacyLostNotionalMicro: legacyLostNotional?.toString() ?? null,
    replay,
    matches,
    collisionsSha256: collisions,
  }
}

async function inspect(
  input: DisplayInput,
  trusted: string,
  progress: { page: number | null },
  window: typeof incident | typeof rateWindow,
  verified?: (rows: readonly DisplayRow[]) => void,
) {
  check(typeof trusted === 'string' && /^[a-f0-9]{64}$/.test(trusted), 'RECEIPTS_PIN')
  if (typeof input === 'string') {
    check(input && realpathSync(input) === resolve(input) && lstatSync(input).isDirectory(), 'DIRECTORY')
  }
  const index = bytes(input, 'receipts.jsonl', limits.index)
  check(digest(index) === trusted, 'RECEIPTS_DIGEST')
  const lines = decode(index).split('\n')
  check(lines.pop() === '' && lines.length > 0 && lines.length <= limits.pages, 'RECEIPTS_LENGTH')
  const sides = { BUY: sideTotals(), SELL: sideTotals() }
  const source = loadIncidentExcerpt()
  const pins = window === incident ? traces(source.incident) : [],
    duplicates = multiplicity()
  const rows: DisplayRow[] = []
  const chain = createHash('sha256')
  const seen = new Set<string>(),
    cursors = new Set<string>()
  let cursor: string | null = null,
    latest: number = window.end,
    collected: number = window.end
  let newest = 0,
    firstCollected = 0,
    tied = 0,
    marked = 0,
    short = 0,
    missingQuotes = 0
  const now = Math.floor(Date.now() / 1000)
  for (const [i, line] of lines.entries()) {
    progress.page = i + 1
    check(i === 0 || cursor !== null, 'AFTER_TERMINAL')
    const r = object(manifestJson(line))
    const ref = r.ref
    check(typeof ref === 'string' && /^[0-9a-f]{64}$/.test(ref) && !seen.has(ref), 'PAGE_REFERENCE')
    seen.add(ref)
    const url = requestDigest(source.origin, window.end, cursor)
    check(r.url === url && r.number === i + 1, 'REQUEST_CHAIN')
    const payload = bytes(input, ref + '.json', limits.body)
    check(digest(payload) === ref, 'BODY_DIGEST')
    const p = object(manifestJson(decode(payload)))
    check(
      Object.keys(p).length === 5 &&
        p.stale === false &&
        typeof p.missing === 'boolean' &&
        Array.isArray(p.rows) &&
        p.rows.length &&
        p.rows.length <= limits.rows,
      'PAGE_STATUS',
    )
    check(
      typeof p.at === 'number' &&
        Number.isSafeInteger(p.at) &&
        p.at > window.end &&
        p.at >= collected &&
        p.at <= Math.min(now, window.end + 2 * 86400) + 60,
      'COLLECTION_TIME',
    )
    collected = p.at
    firstCollected ||= collected
    check(
      p.next === null ||
        (typeof p.next === 'string' &&
          /^[A-Za-z0-9_+\/=-]{1,4096}$/.test(p.next) &&
          !cursors.has(p.next)),
      'CURSOR_CHAIN',
    )
    cursor = p.next
    if (cursor) cursors.add(cursor)
    const items = p.rows.map((v) => parseRow(v, window.start, latest))
    if (i && items[0].at === latest) tied++
    newest ||= items[0].at
    const preview = i === 0 && !!cursor
    check(
      preview
        ? !p.missing && items.every((f) => f.mark === null)
        : p.missing === items.some((f) => f.mark === null),
      'QUOTE_STATUS',
    )
    if (p.missing) missingQuotes++
    // walletPage applies one quote per token within a page. Separate
    // pages may reflect different quote times, including the unquoted preview.
    const quotes = new Map<string, Fill>(),
      counts = new Map<string, number>(),
      rank = new Map<string, number>()
    for (const f of items) {
      const prior = quotes.get(f.token)
      check(!prior || (prior.mark === f.mark && prior.payout === f.payout), 'QUOTE_CONFLICT')
      quotes.set(f.token, f)
      counts.set(f.id, (counts.get(f.id) ?? 0) + 1)
    }
    let reported = 0n,
      buys = 0,
      missing = 0,
      ambiguous = 0
    for (const f of items) {
      check(f.at <= latest, 'ROW_ORDER')
      if (f.at !== latest) duplicates.flush()
      latest = f.at
      const n = (rank.get(f.id) ?? 0) + 1
      rank.set(f.id, n)
      const repeated = counts.get(f.id)! > 1
      check(
        repeated
          ? f.ambiguous === true && f.observation === n
          : f.ambiguous === undefined && f.observation === undefined,
        'OBSERVATION',
      )
      if (repeated) ambiguous++
      if (f.condition.length !== 66) short++
      // The capture receipt counts both zero and absent amounts as
      // missing. Retain the distinction in the per-side totals.
      if (!f.reportedAmount) missing++
      if (f.side === 'BUY') {
        buys++
        reported += BigInt(f.reportedAmount ?? 0)
      }
      duplicates.add(f, i)
      for (const pin of pins) pin.add(f, rows.length + 1)
      sides[f.side].add(f)
      chain.update(JSON.stringify([i + 1, f.id, f.condition, f.amount, f.reportedAmount ?? null]) + '\n')
      rows.push({
        tx: f.hash,
        token: f.token,
        side: f.side,
        at: f.at,
        condition: f.condition,
        quantity: String(f.size),
        price: String(f.price),
        nominal: f.amount,
        amount: f.reportedAmount?.toString() ?? null,
      })
    }
    marked += ambiguous
    const expected = {
      number: i + 1,
      ref,
      bytes: payload.length,
      rows: items.length,
      buys,
      reported: String(reported),
      missing,
      ambiguous,
      hasMore: !!cursor,
      next: cursor ? digest(cursor) : null,
      first: items[0].at,
      last: latest,
      collected,
      url,
    }
    check(canonical(r) === canonical(expected), 'RECEIPT_MISMATCH')
  }
  progress.page = null
  const report = {
    ...scope(window),
    displayChain: cursor ? ('PARTIAL' as const) : ('TERMINAL' as const),
    receiptsSha256: trusted,
    observationsSha256: chain.digest('hex'),
    pages: lines.length,
    rows: rows.length,
    newest,
    oldest: latest,
    firstCollected,
    lastCollected: collected,
    sameSecondBoundaries: tied,
    pageMarkedAmbiguous: marked,
    unsupportedConditionRows: short,
    pagesMissingQuotes: missingQuotes,
    BUY: sides.BUY.summary(),
    SELL: sides.SELL.summary(),
    multiplicity: duplicates.flush(),
    traces: pins.map((p) => p.summary()),
    legacyExperiment: cursor || window !== incident ? null : await experiment(rows),
  }
  if (!cursor) verified?.(rows)
  return report
}

// The two fixed GETs have distinct bounds and receipt URLs. Only release
// rows to an in-process comparison after checking the entire terminal chain.
export async function replayFixedDisplay(
  input: DisplayInput,
  trusted: string,
  kind: 'incident' | 'rate',
  verified?: (rows: readonly DisplayRow[]) => void,
) {
  const progress = { page: null as number | null }
  const window = kind === 'rate' ? rateWindow : incident
  try {
    check(kind === 'rate' || kind === 'incident', 'WINDOW')
    return await inspect(input, trusted, progress, window, verified)
  } catch (error) {
    return {
      ...scope(window),
      displayChain: 'INVALID' as const,
      failedPage: progress.page,
      reason: error instanceof Invalid ? error.message : 'INVALID_EVIDENCE',
      legacyExperiment: null,
    }
  }
}

export function replaySiteActivity(input: DisplayInput, trusted: string) {
  return replayFixedDisplay(input, trusted, 'incident')
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const report = await replaySiteActivity(args[0], args.length === 2 ? args[1] : '')
  console.log(JSON.stringify(report))
  process.exitCode = report.displayChain === 'INVALID' ? 1 : report.displayChain === 'PARTIAL' ? 2 : 0
}
