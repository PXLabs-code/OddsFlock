// Independently replay twelve archived views of one published amount board.
// A matching digest verifies site content, never the source's economic result.
import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { validSnapshot } from '@/features/leaderboard/integrity'
import { canonical, requireFact } from '@/features/reconciliation/amount'
import type { Board, Row } from '@/types/model'
import { loadIncidentExcerpt, sourceDigest } from './incident-fill-events'
import { digest } from './pages'
import { incident } from './xtx'

type Pin = { snapshot: string; touched: number; expires: number }
const scope = {
  scope: 'ARCHIVED_SITE_REFERENCES_ONLY',
  sourceDigest,
  networkRequests: 0,
  independent: false,
  upstreamTimeKnown: false,
  decision: 'D',
  profit: null,
  eligible: false,
  status: 'INCOMPLETE',
}
const max = 2_000_000
function artifact(directory: string, id: string) {
  const path = join(directory, id + '.json')
  const stat = lstatSync(path)
  requireFact(stat.isFile() && stat.size > 0 && stat.size <= max && stat.nlink === 1, 'ARCHIVE_FILE')
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW)
  try {
    const actual = fstatSync(fd)
    requireFact(
      actual.isFile() && actual.ino === stat.ino && actual.dev === stat.dev && actual.size === stat.size,
      'ARCHIVE_FILE',
    )
    const value = readFileSync(fd)
    requireFact(value.length === stat.size, 'ARCHIVE_FILE')
    return value
  } finally {
    closeSync(fd)
  }
}

// The CLI pins the full list before entering this pure comparison. Tests
// can supply synthetic boards without a file system, an account or a network.
export async function inspectReferenceSeries(pins: Pin[], read: (id: string) => Uint8Array) {
  const fixed = loadIncidentExcerpt().incident.monthly[0]
  const expected = JSON.parse(fixed.excerpt) as Row
  requireFact(
    expected.source === 'wallet' &&
      expected.address === incident.wallet &&
      expected.rank === 1 &&
      expected.pnl !== null &&
      expected.cost === null &&
      expected.roi === null,
    'TARGET_MISMATCH',
  )
  const reported = Math.round(expected.pnl * 1_000_000)
  requireFact(Number.isSafeInteger(reported) && reported / 1_000_000 === expected.pnl, 'TARGET_AMOUNT')
  requireFact(
    pins.length === fixed.observations.length &&
      new Set(pins.map((p) => p.snapshot)).size === pins.length,
    'ARCHIVE_INDEX',
  )
  const reports = []
  const confirmed = new Map<string, string>()
  let amounts = '',
    previous = incident.end - 1
  const rateEnd = incident.end - (incident.end % 3600)
  for (const { snapshot, touched, expires } of pins) {
    requireFact(
      /^[0-9a-f]{64}$/.test(snapshot) &&
        Number.isSafeInteger(touched) &&
        touched > previous &&
        touched < incident.end + 3600 &&
        expires === touched + 604800,
      'ARCHIVE_INDEX',
    )
    previous = touched
    const bytes = read(snapshot)
    requireFact(bytes.length > 0 && bytes.length <= max, 'ARCHIVE_SIZE')
    // These are the Worker's compact JSON bytes, including fractional
    // amounts and returns. Round-tripping rejects duplicate member names,
    // noncanonical numbers and any rounding hidden by JSON.parse.
    const wire = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const raw = JSON.parse(wire) as Board
    requireFact(JSON.stringify(raw) === wire, 'ARCHIVE_WIRE')
    requireFact(
      raw?.snapshot === snapshot &&
        raw.at === incident.end &&
        raw.cutoff === rateEnd &&
        raw.stale === true &&
        raw.refreshing === false &&
        !raw.partial &&
        raw.sample === 1000 &&
        raw.profitRows?.length === 100 &&
        (await validSnapshot(raw, 'wallet', 'month')),
      'ARCHIVE_MISMATCH',
    )
    requireFact(canonical(raw.profitRows[0]) === canonical(expected), 'TARGET_MISMATCH')
    const amountDigest = digest(canonical(raw.profitRows))
    amounts ||= amountDigest
    requireFact(amounts === amountDigest, 'AMOUNT_DRIFT')
    const byAddress = new Map(raw.profitRows.map((r) => [r.address, r]))
    const pending = raw.excluded?.['尚未核验'] ?? 0
    const current = new Set(raw.rows.map((r) => r.address))
    requireFact(
      [...confirmed.keys()].every((k) => current.has(k)),
      'PROOF_REMOVED',
    )
    let shared = 0,
      equalPnl = 0
    for (const row of raw.rows) {
      const k = row.address
      const sig = digest(canonical(row.proof))
      requireFact(!confirmed.has(k) || confirmed.get(k) === sig, 'PROOF_CHANGED')
      confirmed.set(k, sig)
      const match = byAddress.get(k)
      if (match) {
        shared++
        if (match.pnl === row.pnl) equalPnl++
      }
    }
    reports.push({
      snapshot,
      written: touched,
      expires,
      bodySha256: digest(bytes),
      amountRows: byAddress.size,
      rateRows: current.size,
      pending,
      shared,
      equalPnl,
      targetOnRateBoard: current.has(incident.wallet),
    })
  }
  const latest = reports.at(-1)!
  requireFact(latest.rateRows >= 100, 'LAST_CHECKPOINT')
  return {
    amountsSha256: amounts,
    siteCollected: incident.end,
    rateStartExclusive: rateEnd - 30 * 86400,
    rateEndInclusive: rateEnd,
    secondsFromRateEnd: incident.end - rateEnd,
    distinctAmountLists: 1,
    targetRank: expected.rank,
    targetReportedMicro: String(reported),
    targetReportedCost: expected.cost,
    targetReportedROI: expected.roi,
    targetEverOnRateBoard: reports.some((r) => r.targetOnRateBoard),
    stableRateProofs: confirmed.size,
    reports,
  }
}

export async function replayIncidentReferences(directory: string) {
  requireFact(
    realpathSync(directory) === resolve(directory) && lstatSync(directory).isDirectory(),
    'ARCHIVE_PATH',
  )
  const pins = loadIncidentExcerpt().incident.monthly[0].observations.map(
    ({ snapshot, touched, expires }) => {
      requireFact(typeof snapshot === 'string', 'ARCHIVE_INDEX')
      return { snapshot, touched, expires }
    },
  )
  requireFact(pins.length === 12 && pins[0].touched === incident.end, 'ARCHIVE_INDEX')
  return { ...scope, series: await inspectReferenceSeries(pins, (id) => artifact(directory, id)) }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    requireFact(process.argv.length === 3, 'ARCHIVE_USAGE')
    console.log(JSON.stringify(await replayIncidentReferences(process.argv[2])))
  } catch {
    console.error(JSON.stringify({ ...scope, series: null, reason: 'ARCHIVE_UNVERIFIED' }))
    process.exitCode = 1
  }
}
