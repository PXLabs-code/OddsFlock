// Bounded forward observation. All scenarios share exactly the same
// public tapes. None of these records can change a displayed leaderboard.
import { PublicReads } from '../../v4/polymarket/source'
import { addressOf, publicList } from '../../v4/polymarket/fields'
import { ensure, newLedger, safe } from './accounting'
import { advance } from './engine'
import {
  defaults,
  paperLimits,
  paperVersion,
  type PaperFrame,
  type PaperLedger,
  type PaperRules,
  type PaperStep,
} from './model'
import { PaperReadError, readPaperFrame } from './trades'

export const studySize = 5
export type Study = {
  version: typeof paperVersion
  started: number
  rounds: number
  sources: string[]
  rules: PaperRules[]
}
export type Wave = {
  ordinal: number
  through: number
  started: number
  finished: number
  rows: ({ frame: PaperFrame } | { error: 'SIGNAL_LIMIT' | 'SIGNAL_UNAVAILABLE' })[]
  network: ReturnType<PublicReads['takeStats']>
}

export async function beginStudy(reader: PublicReads, rounds: number): Promise<Study> {
  ensure(Number.isInteger(rounds) && rounds >= 1 && rounds <= 168)
  const board = await reader.read(
    'leaderboard',
    { time_period: 'week', limit: '10' },
    reader.deadline(),
    publicList,
  )
  ensure(board.value.length >= studySize)
  return {
    version: paperVersion,
    started: Math.floor(reader.now() / 1000),
    rounds,
    sources: board.value.slice(0, studySize).map((s) => addressOf(s.address)),
    rules: [{ ...defaults }, { ...defaults, delaySeconds: 300 }],
  }
}

function counter(rules: PaperRules) {
  return {
    delay: rules.delaySeconds,
    signals: 0,
    fills: 0,
    partial: 0,
    skipped: 0,
    unpriced: 0,
    withPositions: 0,
    marketGaps: 0,
    feesMicro: 0,
    volumeMicro: 0,
    reasons: {} as Record<string, number>,
  }
}
function record(totals: ReturnType<typeof counter>, before: PaperLedger, step: PaperStep) {
  const after = step.ledger
  totals.signals += after.signals - before.signals
  totals.fills += after.fills - before.fills
  totals.partial += after.partial - before.partial
  totals.skipped += after.skipped - before.skipped
  totals.unpriced += Number(after.equityMicro === null)
  totals.withPositions += Number(after.positions.length > 0)
  totals.marketGaps += step.point.marketGaps
  totals.feesMicro = safe(totals.feesMicro + after.feesMicro - before.feesMicro)
  totals.volumeMicro = safe(totals.volumeMicro + after.volumeMicro - before.volumeMicro)
  for (const e of step.entries) {
    const key = e.status + (e.reason ? '.' + e.reason : '')
    totals.reasons[key] = (totals.reasons[key] ?? 0) + 1
  }
}

export function createStudy(study: Study) {
  ensure(
    study.version === paperVersion &&
      Number.isInteger(study.rounds) &&
      study.rounds > 0 &&
      study.rounds <= 168,
  )
  ensure(study.sources.length === studySize && new Set(study.sources.map(addressOf)).size === studySize)
  ensure(
    study.rules.length === 2 && study.rules[0].delaySeconds === 60 && study.rules[1].delaySeconds === 300,
  )
  let accounts = study.rules.map((rule) => study.sources.map(() => newLedger(rule, study.started)))
  let stats = study.rules.map(counter)
  let complete = 0,
    duplicates = 0,
    failed = 0,
    requests = 0,
    decodedBytes = 0,
    readFailures = 0,
    rateLimits = 0,
    peak = 0
  const through = (ordinal: number) => study.started + ordinal * paperLimits.sliceSeconds
  function include(wave: Wave) {
    ensure(
      complete < study.rounds && wave.ordinal === complete + 1 && wave.through === through(wave.ordinal),
    )
    ensure(
      wave.rows.length === studySize &&
        wave.started >= wave.through + paperLimits.lagSeconds &&
        wave.finished >= wave.started,
    )
    const totals = structuredClone(stats)
    const next = accounts.map((list, i) =>
      list.map((ledger, j) => {
        const row = wave.rows[j]
        if ('error' in row) return ledger
        ensure(row.frame.through <= wave.through)
        const step = advance(ledger, study.rules[i], row.frame)
        record(totals[i], ledger, step)
        return step.ledger
      }),
    )
    for (const r of wave.rows) {
      if ('error' in r) failed++
      else duplicates += r.frame.duplicates
    }
    const n = wave.network
    requests += n.requests
    decodedBytes += n.decodedBytes
    readFailures += n.failures
    rateLimits += n.http429
    peak = Math.max(peak, n.peak)
    complete++
    stats = totals
    accounts = next
  }
  const eligibleAt = () => through(complete + 1) + paperLimits.lagSeconds
  async function observe(reader: PublicReads): Promise<Wave> {
    const started = Math.floor(reader.now() / 1000)
    ensure(complete < study.rounds && started >= eligibleAt())
    const target = through(complete + 1)
    const rows: Wave['rows'] = []
    reader.takeStats()
    for (const [i, address] of study.sources.entries()) {
      const a = accounts[0][i],
        b = accounts[1][i]
      ensure(a.cursor === b.cursor)
      // The small union is used only for choosing conditions. Neither
      // account's holdings, cash, or matching outcomes affect the other.
      const watch = {
        ...a,
        positions: [...a.positions, ...b.positions],
        pending: [...a.pending, ...b.pending],
      }
      try {
        const frame = await readPaperFrame(
          reader,
          address,
          watch,
          Math.min(target, a.cursor + paperLimits.sliceSeconds),
        )
        // Do not retain market text, public profiles, or raw counterparties.
        rows.push({
          frame: { ...frame, signals: frame.signals.map((s) => ({ ...s, title: '', outcome: '' })) },
        })
      } catch (error) {
        if (!(error instanceof PaperReadError)) throw error
        rows.push({ error: error.code })
      }
    }
    return {
      ordinal: complete + 1,
      through: target,
      started,
      finished: Math.floor(reader.now() / 1000),
      rows,
      network: reader.takeStats(),
    }
  }
  function report() {
    return {
      version: study.version,
      started: study.started,
      through: through(complete),
      planned: study.rounds,
      completed: complete,
      sources: study.sources.length,
      requestedSlices: studySize * complete,
      failedSlices: failed,
      duplicates,
      network: { requests, decodedBytes, readFailures, rateLimits, peak },
      scenarios: stats.map((total, i) => {
        const list = accounts[i]
        const pending = list.reduce((sum, a) => sum + a.pending.length, 0)
        const notCurrent = list.filter((a) => a.cursor !== through(complete)).length
        const priced = list.filter(
          (a) => a.equityMicro !== null && a.fills > 0 && a.cursor === through(complete),
        ).length
        ensure(total.signals === total.fills + total.skipped + pending)
        return {
          ...total,
          pending,
          notCurrent,
          activeSources: list.filter((a) => a.fills > 0).length,
          pricedSources: priced,
          simulatedPnlMicro:
            priced === list.length
              ? list.reduce((sum, a) => safe(sum + a.equityMicro! - study.rules[i].capitalMicro), 0)
              : null,
        }
      }),
    }
  }
  return { include, observe, eligibleAt, report }
}
