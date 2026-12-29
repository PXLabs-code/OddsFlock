// Compare two complete, independently pinned DESC display chains offline.
// Neither display supplies upstream ASC pages or an individual archive reason.
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { buyPageSize, maxBuyPages } from '@/features/leaderboard/integrity'
import { purchases } from '@/features/leaderboard/purchases'
import { toMicro } from '@/lib/metrics'
import type { PublicReads } from '@/services/polymarket/source'
import { unit } from '@/types/model'
import { digest } from './pages'
import {
  displayRestrictions,
  rateWindow,
  replayFixedDisplay,
  type DisplayInput,
  type DisplayRow,
} from './site-activity-replay'
import { incident } from './xtx'

const scope = {
  scope: 'SITE_DISPLAY_ONLY',
  ...displayRestrictions,
  archiveCheckedByThisReplay: false,
  archivedExclusionsScope: 'AGGREGATES_ONLY',
  archivedIndividualExclusionReason: null,
  individualReasonInferred: false,
} as const
type Rows = readonly DisplayRow[]
const maximum = maxBuyPages * buyPageSize

function totals(rows: Rows) {
  let nominal = 0n,
    reported = 0n,
    missing = 0
  for (const r of rows) {
    nominal += BigInt(r.nominal)
    if (r.amount === null) missing++
    else reported += BigInt(r.amount)
  }
  return {
    rows: rows.length,
    nominalMicro: String(nominal),
    missingReported: missing,
    observedReportedMicro: String(reported),
    reportedMicro: missing ? null : String(reported),
  }
}

// Exactly the purchases identity, including the condition and excluding the
// transfer amount. The side is fixed to BUY for that check.
function identity(r: DisplayRow) {
  return [r.tx, r.condition, r.token, r.at, r.price, r.quantity].join('/')
}

// Timestamp DESC, identity ASC, reported amount ASC (lexical, null first).
// Hash every occurrence, including repeats. No page, quote, mutable label or
// page-local observation number participates in economic identity.
function compareSide(incidentRows: Rows, rateRows: Rows) {
  const rows = [incidentRows, rateRows]
  const positions = [0, 0]
  const hashes = [createHash('sha256'), createHash('sha256')]
  let incidentOnly = 0,
    rateOnly = 0,
    multiplicityChanges = 0,
    amountChanges = 0,
    amountSubstitutions = 0
  // Group one second at a time, even when split across pages in either walk.
  for (;;) {
    const at = Math.max(...rows.map((list, i) => list[positions[i]]?.at ?? 0))
    if (!at) break
    const counts = new Map<string, Map<string, number[]>>()
    for (const [i, list] of rows.entries()) {
      while (list[positions[i]]?.at === at) {
        const r = list[positions[i]++]
        const k = [r.side, identity(r), r.nominal].join('/')
        const amounts = counts.get(k) ?? new Map<string, number[]>()
        const amount = r.amount ?? ''
        const n = amounts.get(amount) ?? [0, 0]
        n[i]++
        amounts.set(amount, n)
        counts.set(k, amounts)
      }
    }
    for (const k of [...counts.keys()].sort()) {
      const amounts = counts.get(k)!
      let lost = 0,
        added = 0
      for (const amount of [...amounts.keys()].sort()) {
        const count = amounts.get(amount)!
        const line = k + '/' + amount + '\n'
        for (const [i, n] of count.entries()) {
          for (let j = 0; j < n; j++) hashes[i].update(line)
        }
        lost += Math.max(0, count[0] - count[1])
        added += Math.max(0, count[1] - count[0])
      }
      incidentOnly += lost
      rateOnly += added
      if (lost !== added) multiplicityChanges++
      if (lost && added) {
        amountChanges++
        amountSubstitutions += Math.min(lost, added)
      }
    }
  }
  return {
    equal: !incidentOnly && !rateOnly,
    incident: { ...totals(incidentRows), multisetSha256: hashes[0].digest('hex') },
    rate: { ...totals(rateRows), multisetSha256: hashes[1].digest('hex') },
    incidentOnly,
    rateOnly,
    identitiesWithDifferentMultiplicity: multiplicityChanges,
    identitiesWithAmountChanges: amountChanges,
    amountSubstitutions,
  }
}

function compare(incidentRows: Rows, rateRows: Rows) {
  const overlap = (list: Rows, side: DisplayRow['side']) =>
    list.filter((r) => r.side === side && r.at > incident.start && r.at <= rateWindow.end)
  const both = (side: DisplayRow['side']) =>
    compareSide(overlap(incidentRows, side), overlap(rateRows, side))
  function edge(list: Rows, startExclusive: number, endInclusive: number) {
    const part = list.filter((r) => r.at > startExclusive && r.at <= endInclusive)
    return {
      startExclusive,
      endInclusive,
      rows: part.length,
      BUY: totals(part.filter((r) => r.side === 'BUY')),
      SELL: totals(part.filter((r) => r.side === 'SELL')),
    }
  }
  const removedTail = edge(incidentRows, rateWindow.end, incident.end)
  const addedHead = edge(rateRows, rateWindow.start, incident.start)
  function delta(side: DisplayRow['side']) {
    const added = addedHead[side]
    const removed = removedTail[side]
    return {
      rows: added.rows - removed.rows,
      nominalMicro: String(BigInt(added.nominalMicro) - BigInt(removed.nominalMicro)),
      reportedMicro:
        added.reportedMicro === null || removed.reportedMicro === null
          ? null
          : String(BigInt(added.reportedMicro) - BigInt(removed.reportedMicro)),
    }
  }
  return {
    shiftSeconds: incident.end - rateWindow.end,
    common: {
      startExclusive: incident.start,
      endInclusive: rateWindow.end,
      BUY: both('BUY'),
      SELL: both('SELL'),
    },
    removedTail,
    addedHead,
    boundaryOnlyDelta: { BUY: delta('BUY'), SELL: delta('SELL') },
  }
}

function buyChecks(buys: Rows) {
  type Group = { positions: number[]; amount: string | null; changed: boolean; missing: boolean }
  const seen = new Map<string, Group>()
  const duplicates: Group[] = []
  let missingAmount = 0,
    zeroAmount = 0,
    zeroPrice = 0,
    previous = 0
  let firstInvalidBuy: number | null = null
  for (const [i, r] of buys.entries()) {
    if (r.at !== previous) seen.clear()
    previous = r.at
    if (r.amount === null) missingAmount++
    if (r.amount === '0') zeroAmount++
    if (r.price === '0') zeroPrice++
    if (!r.amount || r.amount === '0' || r.price === '0') firstInvalidBuy ??= i + 1
    const k = identity(r)
    const g = seen.get(k)
    if (!g) {
      seen.set(k, { positions: [i + 1], amount: r.amount, changed: false, missing: r.amount === null })
      continue
    }
    g.positions.push(i + 1)
    // A third missing transfer must not hide conflicting known amounts.
    if (r.amount === null) g.missing = true
    else if (g.amount === null) g.amount = r.amount
    else g.changed ||= r.amount !== g.amount
    if (g.positions.length === 2) duplicates.push(g)
  }
  const first = duplicates[0]?.positions
  const duplicateRows = duplicates.reduce((n, g) => n + g.positions.length, 0)
  const location = (buy: number) => ({
    buy,
    page: Math.ceil(buy / buyPageSize),
    offset: ((buy - 1) % buyPageSize) + 1,
  })
  return {
    buyRows: buys.length,
    missingAmount,
    zeroAmount,
    zeroPrice,
    firstInvalidBuy,
    allPositive: buys.length > 0 && firstInvalidBuy === null,
    pageSize: buyPageSize,
    maxPagesPerDirection: maxBuyPages,
    maxRowsPerDirection: maximum,
    minimumPagesPerDirection: Math.ceil(buys.length / buyPageSize),
    exceedsLimit: buys.length > maximum,
    excessRows: Math.max(0, buys.length - maximum),
    duplicateKeys: duplicates.length,
    duplicateRows,
    extraOccurrences: duplicateRows - duplicates.length,
    duplicateKeysWithinLimit: duplicates.filter((g) => g.positions[1] <= maximum).length,
    duplicateKeysWithDifferentAmounts: duplicates.filter((g) => g.changed).length,
    duplicateKeysWithMissingAmounts: duplicates.filter((g) => g.missing).length,
    duplicateAmountsAllKnownAndEqual: duplicates.length
      ? duplicates.every((g) => !g.changed && !g.missing)
      : null,
    positionBasis: 'DISPLAY_BUY_DESC_PACKED_1_BASED',
    firstDuplicate: first ? { original: location(first[0]), repeat: location(first[1]) } : null,
    duplicatePositionsSha256: digest(JSON.stringify(duplicates.map((g) => g.positions))),
  }
}

// Exercise the actual purchases decoder and stopping rules. Its only reader
// is this in-memory adapter. Owner comes from the pinned request, and ASC is
// a reversal of the display, never an independent observation or a proof.
async function simulatePurchases(buys: Rows) {
  const pages = { DESC: 0, ASC: 0 }
  const simulation = {
    mode: 'IN_MEMORY_SIMULATION_ONLY',
    ownerAssumedFromRequest: true,
    ascendingSource: 'REVERSED_DISPLAY',
    upstreamASCVerified: false,
    pages,
  } as const
  function decimal(micro: string) {
    const n = Number(micro) / unit
    if (String(toMicro(n)) !== micro) throw new RangeError()
    return n
  }
  const memory: Pick<PublicReads, 'read'> = {
    async read(route, params, _deadline, decode, extended, projection) {
      const d = params.sort_direction
      if (
        route !== 'activity' ||
        extended ||
        projection !== 'buys-v1' ||
        params.user !== incident.wallet ||
        params.type !== 'TRADE' ||
        params.side !== 'BUY' ||
        params.start !== String(rateWindow.start + 1) ||
        params.end !== String(rateWindow.end) ||
        params.sort_by !== 'TIMESTAMP' ||
        params.limit !== String(buyPageSize) ||
        (d !== 'DESC' && d !== 'ASC') ||
        params.cursor !== (pages[d] ? String(pages[d] * buyPageSize) : undefined)
      )
        throw Error('SIMULATION_REQUEST')
      const start = pages[d]++ * buyPageSize
      const next = start + buyPageSize < buys.length ? String(start + buyPageSize) : null
      const part =
        d === 'DESC'
          ? buys.slice(start, start + buyPageSize)
          : buys.slice(Math.max(0, buys.length - start - buyPageSize), buys.length - start).reverse()
      const data = part.map((r) => ({
        type: 'TRADE',
        side: r.side,
        proxy_wallet: incident.wallet,
        token_id: r.token,
        transaction_hash: r.tx,
        condition_id: r.condition,
        timestamp: r.at,
        price: decimal(r.price),
        size: decimal(r.quantity),
        ...(r.amount === null ? {} : { usdc_size: decimal(r.amount) }),
      }))
      const value = decode({
        data,
        pagination: { limit: buyPageSize, next_cursor: next, has_more: !!next },
      })
      return { value, at: rateWindow.end, cached: false }
    },
  }
  try {
    const result = await purchases(
      memory as PublicReads,
      incident.wallet,
      rateWindow.start,
      rateWindow.end,
      0,
    )
    return {
      ...simulation,
      completed: !result.reason,
      simulatedStopReason: result.reason ?? null,
      numericRangeExceeded: false,
    }
  } catch (err) {
    if (!(
      err instanceof RangeError ||
      (err instanceof Error && err.message === 'INCONSISTENT_PAPER_DATA')
    ))
      throw err
    return { ...simulation, completed: false, simulatedStopReason: null, numericRangeExceeded: true }
  }
}

function invalid(
  failedWindow: 'incident' | 'rate' | null,
  reason: string,
  failedPage: number | null = null,
) {
  return { ...scope, comparison: 'INVALID' as const, failedWindow, failedPage, reason }
}

export async function replayIncidentWindows(
  incidentInput: DisplayInput,
  incidentPin: string,
  rateInput: DisplayInput,
  ratePin: string,
) {
  try {
    if (
      incident.start !== 1795867724 ||
      incident.end !== 1798459724 ||
      incident.start - rateWindow.start !== 524 ||
      incident.end - rateWindow.end !== 524
    )
      return invalid(null, 'WINDOW_BOUNDS')
    let a: Rows = [],
      b: Rows = []
    const first = await replayFixedDisplay(incidentInput, incidentPin, 'incident', (verified) => {
      a = verified
    })
    if (first.displayChain === 'INVALID') return invalid('incident', first.reason, first.failedPage)
    if (first.displayChain !== 'TERMINAL') return invalid('incident', 'PARTIAL_CHAIN')
    const second = await replayFixedDisplay(rateInput, ratePin, 'rate', (verified) => {
      b = verified
    })
    if (second.displayChain === 'INVALID') return invalid('rate', second.reason, second.failedPage)
    if (second.displayChain !== 'TERMINAL') return invalid('rate', 'PARTIAL_CHAIN')
    if (
      a.length !== first.rows ||
      b.length !== second.rows ||
      second.traces.length ||
      second.legacyExperiment
    )
      return invalid(null, 'WINDOW_MISMATCH')
    const difference = compare(a, b)
    const { BUY, SELL } = difference.common
    const buys = b.filter((r) => r.side === 'BUY')
    return {
      ...scope,
      comparison: BUY.equal && SELL.equal ? ('MATCH' as const) : ('DIFFERENT' as const),
      incident: first,
      rate: second,
      ...difference,
      rateBuyChecks: buyChecks(buys),
      ratePurchaseSimulation: await simulatePurchases(buys),
    }
  } catch {
    return invalid(null, 'INVALID_EVIDENCE')
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2)
  const report =
    args.length === 4
      ? await replayIncidentWindows(args[0], args[1], args[2], args[3])
      : invalid(null, 'USAGE')
  console.log(JSON.stringify(report))
  process.exitCode = report.comparison === 'INVALID' ? 1 : report.comparison === 'DIFFERENT' ? 2 : 0
}
