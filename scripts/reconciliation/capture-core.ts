// Only public BUY observations. Never writes an audit, assessment or sign-off.
import { canonical, fixed, requireFact } from '@/features/reconciliation/amount'
import type { BuyObservation } from '@/features/reconciliation/model'
import { seconds, type Archive } from './archive'
import { activityStream, Markets } from './markets'
import { compareKeys, digest, type Direction } from './pages'
import type { Reader } from './public-read'
import { incident, incidentComparison } from './xtx'

const { wallet, start, end } = incident
const window = { wallet, start, end }
const limit = 500
const maxPages = 512
export function capturePlan(run: string) {
  requireFact(typeof run === 'string' && /^[a-z0-9-]{1,64}$/.test(run), 'CAPTURE_NAME')
  // The plan stays stable when a later invocation has a smaller allowance.
  // No invocation can spend this ceiling without a separate explicit budget.
  return { ...window, task: 'incident-buys', period: incident.period, run, budget: 500 } as const
}

export function captureProgress(db: Archive, run: string) {
  const statement = db.sql.prepare(`
    SELECT count(*) AS pages,coalesce(sum(p.complete),0) AS terminals,
      min(a.captured) AS firstCaptured,max(a.captured) AS lastCaptured,
      coalesce(sum(length(a.bytes)),0) AS bytes,
      coalesce(sum(p.complete != (p.next IS NULL) OR a.id IS NULL),0) AS broken
    FROM page_receipts p LEFT JOIN artifacts a ON a.id=p.artifact WHERE p.stream=?`)
  function direction(dir: Direction) {
    const stream = activityStream(window, run, dir, limit, 'BUY')
    const row = statement.get(stream)!
    requireFact(row.broken === 0 && Number(row.terminals) <= 1, 'PAGE_BINDING')
    return {
      pages: Number(row.pages),
      terminal: row.terminals === 1,
      firstCaptured: row.firstCaptured,
      lastCaptured: row.lastCaptured,
      bytes: Number(row.bytes),
    }
  }
  return { DESC: direction('DESC'), ASC: direction('ASC') }
}

export function transientRead(code: string) {
  return /^(?:HTTP_(?:429|408|500|502|503|504)|UNAVAILABLE|TIMEOUT)$/.test(code)
}

// A crash can leave additional valid receipts after a fenced checkpoint.
// Require the entire previously acknowledged prefix before making any new
// request. In particular a deleted last page must not be silently re-fetched.
export function captureCheckpoint(
  db: Archive,
  run: string,
  expected = '',
  failure?: string | null,
  progressed = false,
) {
  // A stalled first page has a zero-length checkpoint. A pause with
  // progress must retain its non-empty prefix even after a 429 or timeout.
  const deferred = transientRead(failure ?? '')
  const requiresPages = failure === 'REQUEST_BUDGET' || (deferred && progressed)
  requireFact(!(requiresPages || deferred) || !!expected, 'CHECKPOINT_MISMATCH')
  const statement = db.sql.prepare(`
    SELECT p.step,p.next,p.artifact,p.complete,a.captured
    FROM page_receipts p LEFT JOIN artifacts a ON a.id=p.artifact WHERE p.stream=?`)
  const ordered: unknown[] = []
  let terminal = true
  let prior: number = window.end
  for (const dir of ['DESC', 'ASC'] as const) {
    const stream = activityStream(window, run, dir, limit, 'BUY')
    const rows = statement.all(stream)
    requireFact((terminal || !rows.length) && rows.length <= maxPages, 'CURSOR_GAP')
    const byStep = new Map(rows.map((row) => [row.step, row]))
    let cursor: string | null = ''
    const seen = new Set<string>()
    while (cursor !== null) {
      const entry = byStep.get(cursor)
      if (!entry) break
      requireFact(!seen.has(cursor), 'CURSOR_CYCLE')
      seen.add(cursor)
      requireFact(entry.complete === Number(entry.next === null) && entry.next !== '', 'PAGE_BINDING')
      requireFact(
        typeof entry.captured === 'number' && entry.captured >= prior && entry.captured <= seconds(),
        'CAPTURE_TIME',
      )
      prior = entry.captured
      ordered.push([dir, cursor, entry.next, entry.artifact])
      cursor = entry.next === null ? null : String(entry.next)
    }
    requireFact(seen.size === rows.length, 'CURSOR_GAP')
    terminal = cursor === null
  }
  const tag = (n: number) => n + '/' + digest(canonical(ordered.slice(0, n)))
  if (expected) {
    const length = Number(expected.split('/')[0])
    requireFact(
      Number.isSafeInteger(length) &&
        length >= (requiresPages ? 1 : 0) &&
        length <= ordered.length &&
        tag(length) === expected,
      'CHECKPOINT_MISMATCH',
    )
  }
  return tag(ordered.length)
}

export async function collectBuys(reader: Reader, run: string) {
  const markets = new Markets(reader)
  const keys = { DESC: [] as string[], ASC: [] as string[] }
  const refs = { DESC: [] as string[], ASC: [] as string[] }
  const legacy: BuyObservation[] = []
  let subMicroPrices = 0,
    zeroAmounts = 0,
    unsupportedConditionRows = 0,
    notBefore: number = window.end
  for (const dir of ['DESC', 'ASC'] as const) {
    // Stream the pages so that the full raw responses for the two walks
    // never have to coexist in process memory. All bytes stay in SQLite.
    for await (const { page, rows, captured } of markets.publishedBuys(
      window,
      run,
      dir,
      maxPages,
      limit,
      notBefore,
      'recapture',
    )) {
      notBefore = captured
      refs[dir].push(page.ref)
      for (const { legacyPrice, ...row } of rows) {
        keys[dir].push(digest(canonical(row)))
        if (dir === 'DESC') {
          const { priceDecimal, ...trade } = row
          if (priceDecimal.length > 8) subMicroPrices++
          if (trade.amount === '0') zeroAmounts++
          if (trade.condition.length !== 66) unsupportedConditionRows++
          // Reproduce the old application's price key ONLY for its collision
          // simulation. Neither the exact keys nor cash amounts use it.
          legacy.push({ ...trade, price: legacyPrice })
        }
      }
    }
  }
  const progress = captureProgress(reader.archive, run)
  for (const dir of ['DESC', 'ASC'] as const)
    requireFact(progress[dir].terminal && progress[dir].pages === refs[dir].length, 'PAGE_BINDING')
  requireFact(Number(progress.DESC.lastCaptured) <= Number(progress.ASC.firstCaptured), 'CAPTURE_TIME')
  const { enumeration, collisions } = compareKeys(keys.DESC, keys.ASC)
  requireFact(legacy.length > 0, 'EMPTY_CAPTURE')
  const { totals, ...comparison } = await incidentComparison(legacy)
  return {
    pages: refs,
    rows: legacy.length,
    enumeration,
    identicalGroups: collisions.length,
    subMicroPrices,
    zeroAmounts,
    // Preserve prior, strictly decoded receipt digests byte for byte.
    ...(unsupportedConditionRows > 0 && { unsupportedConditionRows }),
    simulation: {
      ...comparison,
      totals: {
        ...totals,
        publicNotional: totals.publicNotional === null ? null : fixed(totals.publicNotional),
        legacyLostNotional: totals.legacyLostNotional === null ? null : fixed(totals.legacyLostNotional),
      },
    },
  }
}
