import {
  paperLimits,
  type PaperSignal,
  type PaperRules,
  type PaperLedger,
  type PaperFrame,
  type JournalEntry,
  type PaperStep,
  type Print,
  type Reason,
  type Checkpoint,
} from './model'
import { checkLedger, ensure, mark, mulFloor, safe, simulateFill, skip } from './accounting'

type Liquidity = { tick: Print; left: number }
type Decision = { at: number; signal: PaperSignal } & ({ failure: Reason } | { liquidity: Liquidity })

const key = (x: Pick<Print, 'token' | 'side'>) => x.token + '/' + x.side
const byTime = (a: { at: number }, b: { at: number }) => a.at - b.at
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0)
export function bySignal(a: PaperSignal, b: PaperSignal) {
  return byTime(a, b) || compare(a.token, b.token) || compare(a.side, b.side)
}

function validate(state: PaperLedger, rules: PaperRules, frame: PaperFrame) {
  checkLedger(state, rules)
  const { from, through, signals, markets } = frame
  ensure(from === state.cursor + 1 && safe(through) >= from && through - from < paperLimits.sliceSeconds)
  ensure(safe(frame.duplicates) >= 0 && signals.length <= paperLimits.maxSignals)
  const conditions = new Map(state.positions.map((p) => [p.token, p.condition]))
  const checkToken = (token: string, condition: string) => {
    ensure(/^[1-9][0-9]{0,89}$/.test(token) && /^0x(?:[0-9a-f]{64}|03[0-9a-f]{60})$/.test(condition))
    ensure(!conditions.has(token) || conditions.get(token) === condition)
    conditions.set(token, condition)
  }
  const valid = (x: PaperSignal | Print) => {
    ensure(safe(x.priceMicro) >= 0 && x.priceMicro <= 1e6 && safe(x.sizeMicro) > 0 && safe(x.at) > 0)
  }
  const seen = new Set<string>()
  for (const signal of [...state.pending, ...signals]) {
    checkToken(signal.token, signal.condition)
    valid(signal)
    ensure(['BUY', 'SELL', 'MIXED'].includes(signal.side) && safe(signal.legs) > 0)
    const id = signal.at + '/' + signal.token
    ensure(!seen.has(id))
    seen.add(id)
  }
  for (const signal of state.pending) {
    ensure(signal.at < from && signal.at + rules.delaySeconds + paperLimits.quoteWindow >= from)
  }
  for (const signal of signals) ensure(signal.at >= from && signal.at <= through)
  ensure(new Set(markets.map((t) => t.condition)).size === markets.length)
  ensure(markets.length <= paperLimits.markets)
  for (const tape of markets) {
    ensure(/^0x[0-9a-f]{64}$/.test(tape.condition) && (!tape.failure || !tape.prints.length))
    for (const tick of tape.prints) {
      checkToken(tick.token, tape.condition)
      valid(tick)
      ensure(tick.at >= from && tick.at <= through && (tick.side === 'BUY' || tick.side === 'SELL'))
    }
  }
}

function index(frame: PaperFrame) {
  const books = new Map<string, Map<number, Print>>()
  const latest = new Map<string, Print>()
  for (const tape of frame.markets) {
    for (const tick of tape.prints) {
      if (!tick.priceMicro) continue
      const side = key(tick)
      const perSecond = books.get(side) ?? new Map<number, Print>()
      books.set(side, perSecond)
      // There is no cross-trade order within a one-second timestamp.
      // Use one adverse print per side, with the smaller size on ties.
      const prior = perSecond.get(tick.at)
      const adverse =
        prior &&
        (tick.side === 'BUY' ? tick.priceMicro > prior.priceMicro : tick.priceMicro < prior.priceMicro)
      if (
        !prior ||
        adverse ||
        (tick.priceMicro === prior.priceMicro && tick.sizeMicro < prior.sizeMicro)
      ) {
        perSecond.set(tick.at, tick)
      }
    }
  }
  const prices = new Map<string, Liquidity[]>()
  for (const [side, seconds] of books) {
    const ticks = [...seconds.values()].sort(byTime)
    const last = ticks.at(-1)!
    if (last.side === 'SELL') latest.set(last.token, last)
    prices.set(
      side,
      ticks.map((tick) => ({
        tick,
        left: mulFloor(tick.sizeMicro, paperLimits.participationBps, 10000),
      })),
    )
  }
  return { prices, latest }
}

function firstAtOrAfter(rows: Liquidity[], at: number) {
  let lo = 0,
    hi = rows.length
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2)
    if (rows[mid].tick.at < at) lo = mid + 1
    else hi = mid
  }
  return rows[lo] as Liquidity | undefined
}

function checkpoint(state: PaperLedger, marketGaps: number): Checkpoint {
  const { cursor, signals, fills, skipped, pending, cashMicro, equityMicro, realizedMicro, feesMicro } =
    state
  return {
    through: cursor,
    signals,
    fills,
    skipped,
    pending: pending.length,
    marketGaps,
    cashMicro,
    equityMicro,
    realizedMicro,
    feesMicro,
  }
}

// A completed replay or explicit stop freezes the paper book as observed.
// Do not pretend an exit or a settlement took place.
export function freeze(
  previous: PaperLedger,
  rules: PaperRules,
  reason: 'stopped' | 'end_of_replay',
): PaperStep {
  checkLedger(previous, rules)
  const ledger = structuredClone(previous)
  const entries = ledger.pending.map((signal) => skip(ledger, rules, signal, ledger.cursor, reason))
  ledger.pending = []
  checkLedger(ledger, rules)
  return { ledger, entries, point: checkpoint(ledger, 0) }
}

export function advance(
  previous: PaperLedger,
  rules: PaperRules,
  frame: PaperFrame,
  final = false,
): PaperStep {
  validate(previous, rules, frame)
  const ledger = structuredClone(previous)
  const entries: JournalEntry[] = []
  const { prices, latest } = index(frame)
  // Retain a mark across a short time step only if this market was read
  // successfully again, and no newer independent SELL was observed.
  const tapes = new Map(frame.markets.map((t) => [t.condition, t]))
  for (const p of previous.positions) {
    const tape = tapes.get(p.condition)
    if (p.mark && tape && !tape.failure && !latest.has(p.token)) {
      latest.set(p.token, {
        token: p.token,
        side: 'SELL',
        sizeMicro: 0,
        at: p.mark.at,
        priceMicro: p.mark.priceMicro,
      })
    }
  }
  const signals = [...previous.pending, ...frame.signals].sort(bySignal)
  const gaps = new Set<string>()
  for (const p of previous.positions) {
    if (!tapes.has(p.condition) || tapes.get(p.condition)?.failure) gaps.add(p.condition)
  }
  ledger.pending = []
  ledger.cursor = frame.through
  ledger.signals = safe(ledger.signals + frame.signals.length)
  ledger.duplicates = safe(ledger.duplicates + frame.duplicates)
  const decisions: Decision[] = []
  for (const signal of signals) {
    const { condition, side, at } = signal
    const tape = tapes.get(condition)
    const ready = at + rules.delaySeconds
    const last = ready + paperLimits.quoteWindow
    if (condition.length !== 66) {
      decisions.push({ at, signal, failure: 'unsupported_condition' })
      continue
    }
    if (side === 'MIXED') {
      decisions.push({ at, signal, failure: 'mixed' })
      continue
    }
    if (!signal.priceMicro || !mulFloor(signal.sizeMicro, rules.copyBps, 10000)) {
      decisions.push({ at, signal, failure: 'too_small' })
      continue
    }
    if (ready <= frame.through) {
      if (!tape || tape.failure) {
        gaps.add(condition)
        decisions.push({ at: frame.through, signal, failure: tape?.failure ?? 'market_limit' })
        continue
      }
      const liquidity = firstAtOrAfter(prices.get(key({ ...signal, side })) ?? [], ready)
      if (liquidity && liquidity.tick.at <= last) {
        decisions.push({ at: liquidity.tick.at, signal, liquidity })
        continue
      }
    }
    if (last <= frame.through) decisions.push({ at: last, signal, failure: 'expired' })
    else if (final) decisions.push({ at: frame.through, signal, failure: 'end_of_replay' })
    else ledger.pending.push(signal)
  }
  // Decisions settle in price time, not source-signal order. A later sale
  // cannot finance a purchase at an earlier time.
  decisions.sort((a, b) => byTime(a, b) || bySignal(a.signal, b.signal))
  for (const decision of decisions) {
    const { signal, at } = decision
    if ('failure' in decision) entries.push(skip(ledger, rules, signal, at, decision.failure))
    else {
      const { liquidity } = decision
      const entry = simulateFill(ledger, rules, signal, liquidity.tick, liquidity.left)
      liquidity.left -= entry.sizeMicro
      ensure(liquidity.left >= 0)
      entries.push(entry)
    }
  }
  mark(ledger, rules, latest)
  checkLedger(ledger, rules)
  return { ledger, entries, point: checkpoint(ledger, gaps.size) }
}
