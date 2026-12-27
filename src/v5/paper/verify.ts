// Offline arithmetic review of a paper export. No database, network, or
// matching engine imports. A consistent report cannot prove a trade occurred.
import { bookLimits, validBookId, type PaperArchive, type BookLine } from './books'
import {
  paperLimits,
  paperVersion,
  validRules,
  type PaperSignal,
  type PaperRules,
  type Reason,
} from './model'

type Fault =
  | 'FORMAT'
  | 'WINDOW'
  | 'SIGNAL'
  | 'QUOTE'
  | 'EXECUTION'
  | 'CASH'
  | 'POSITION'
  | 'MARK'
  | 'CHECKPOINT'
  | 'TOTALS'
type Result =
  | { ok: true; entries: number; checkpoints: number; unpriced: number; simulated: true }
  | { ok: false; code: Fault; line?: number }
class Invalid extends Error {
  constructor(
    readonly code: Fault,
    readonly line?: number,
  ) {
    super(code)
  }
}
function expect(ok: unknown, code: Fault, line?: number): asserts ok {
  if (!ok) throw new Invalid(code, line)
}
function integer(value: number, min = 0, max = Number.MAX_SAFE_INTEGER) {
  return Number.isSafeInteger(value) && value >= min && value <= max
}
const usd = 1_000_000n,
  bps = 10_000n
const minimum = (a: bigint, b: bigint) => (a < b ? a : b)
const ceiling = (a: bigint, b: bigint) => (a + b - 1n) / b
const same = (n: number, expected: bigint) => Number.isSafeInteger(n) && BigInt(n) === expected
function ratio(value: bigint, total: bigint) {
  const positive = value < 0n ? -value : value
  const rounded = (positive * 2n * bps + total) / (2n * total)
  return Number(value < 0n ? -rounded : rounded)
}
function quote(price: number, rules: PaperRules, buy: boolean) {
  const p = BigInt(price)
  const slip = ceiling(p * BigInt(rules.slippageBps), bps)
  return buy ? p + slip : p - slip
}

function checkSignal(s: PaperSignal, start: number, end: number, line?: number) {
  expect(
    integer(s.at, start + 1, end) &&
      typeof s.token === 'string' &&
      /^[1-9][0-9]{0,89}$/.test(s.token) &&
      typeof s.condition === 'string' &&
      /^0x(?:[0-9a-f]{64}|03[0-9a-f]{60})$/.test(s.condition) &&
      ['BUY', 'SELL', 'MIXED'].includes(s.side) &&
      integer(s.priceMicro, 0, 1e6) &&
      integer(s.sizeMicro, 1) &&
      integer(s.legs, 1),
    'SIGNAL',
    line,
  )
}

type Holding = { condition: string; quantity: bigint; cost: bigint; lastBuyAt: number }
type Shared = { price: number; size: number; left: bigint }
function reconcile(archive: PaperArchive) {
  const { book, history, journal } = archive
  expect(
    archive.schema === 'oddsflock.paper.v1' &&
      archive.simulated === true &&
      book.version === paperVersion &&
      Array.isArray(history) &&
      Array.isArray(journal) &&
      validBookId(book.id) &&
      typeof book.source === 'string' &&
      /^0x[0-9a-f]{40}$/.test(book.source) &&
      !/^0x0{40}$/.test(book.source) &&
      ['active', 'stopped', 'complete', 'limited'].includes(book.status) &&
      history.length === book.revision &&
      history.length <= bookLimits.steps &&
      (book.status !== 'stopped' || history.length > 0) &&
      validRules(book.rules),
    'FORMAT',
  )
  const { rules: r, ledger: l, start, end } = book
  expect(
    integer(archive.asOf, book.updatedAt) &&
      integer(book.updatedAt, book.createdAt) &&
      integer(book.createdAt, 1) &&
      integer(start, 1) &&
      integer(l.cursor, start, book.updatedAt),
    'WINDOW',
  )
  if (book.mode === 'forward')
    expect(start === book.createdAt && end === null && book.status !== 'complete', 'WINDOW')
  else
    expect(
      book.mode === 'replay' &&
        end === book.createdAt - paperLimits.lagSeconds &&
        start === end - paperLimits.sliceSeconds &&
        l.cursor > start &&
        l.cursor <= end &&
        (l.cursor === end) === (book.status === 'complete'),
      'WINDOW',
    )
  const cap = (BigInt(r.capitalMicro) * BigInt(r.marketCapBps)) / bps
  const basis = new Map<string, Holding>()
  const liquidity = new Map<string, Shared>()
  const known = new Map<string, string>()
  const ids = new Set<string>()
  const times: number[] = []
  let cash = BigInt(r.capitalMicro),
    fees = 0n,
    profit = 0n,
    volume = 0n,
    fills = 0,
    partial = 0
  const totalSignals = journal.length + l.pending.length
  const reachedLimit = history.length >= bookLimits.steps || totalSignals >= bookLimits.signals
  expect(
    (l.cursor === start || l.cursor <= book.updatedAt - paperLimits.lagSeconds) &&
      (book.status !== 'limited' || reachedLimit) &&
      (book.status !== 'active' || !reachedLimit) &&
      integer(l.signals, 0, bookLimits.signals + paperLimits.maxSignals) &&
      l.signals === totalSignals &&
      Array.isArray(l.pending) &&
      Array.isArray(l.positions) &&
      integer(l.duplicates),
    'TOTALS',
  )
  function register(s: PaperSignal, line?: number) {
    checkSignal(s, start, l.cursor, line)
    const key = s.token + '/' + s.at
    expect(!ids.has(key) && (!known.has(s.token) || known.get(s.token) === s.condition), 'SIGNAL', line)
    ids.add(key)
    known.set(s.token, s.condition)
    times.push(s.at)
  }
  for (const [i, e] of journal.entries()) register(e.signal, i + 1)
  for (const s of l.pending) {
    register(s)
    expect(
      book.status === 'active' &&
        s.at + r.delaySeconds + paperLimits.quoteWindow > l.cursor &&
        s.side !== 'MIXED' &&
        s.priceMicro > 0 &&
        BigInt(s.sizeMicro) * BigInt(r.copyBps) >= bps &&
        s.condition.length === 66,
      'SIGNAL',
    )
  }
  times.sort((a, b) => a - b)
  let lastTime = start
  function apply(e: BookLine, seq: number, through: number) {
    const { signal: s, reference: q, reason } = e
    expect(seq === e.seq && integer(e.at, Math.max(lastTime, s.at), l.cursor), 'WINDOW', seq)
    lastTime = e.at
    const buy = s.side === 'BUY'
    const due = s.at + r.delaySeconds,
      expires = due + paperLimits.quoteWindow
    const requested = s.side === 'MIXED' ? 0n : (BigInt(s.sizeMicro) * BigInt(r.copyBps)) / bps
    expect(same(e.requestedMicro, requested), 'EXECUTION', seq)
    const skipped = (why: Reason) => {
      expect(
        reason === why &&
          e.status === 'skipped' &&
          e.sizeMicro === 0 &&
          e.priceMicro === null &&
          e.grossMicro === 0 &&
          e.feeMicro === 0 &&
          e.realizedMicro === 0,
        'EXECUTION',
        seq,
      )
      expect(same(e.cashAfterMicro, cash), 'CASH', seq)
    }
    if (q === null) {
      if (s.condition.length !== 66 || s.side === 'MIXED' || !s.priceMicro || requested === 0n)
        expect(e.at === s.at, 'WINDOW', seq)
      if (s.condition.length !== 66) return skipped('unsupported_condition')
      if (s.side === 'MIXED') return skipped('mixed')
      if (!s.priceMicro || requested === 0n) return skipped('too_small')
      if (reason === 'expired') expect(e.at === expires, 'WINDOW', seq)
      else if (reason === 'stopped' || reason === 'end_of_replay')
        expect(
          e.at === l.cursor &&
            e.at < expires &&
            (reason === 'stopped'
              ? book.status === 'stopped' || book.status === 'limited'
              : book.status === 'complete'),
          'WINDOW',
          seq,
        )
      else
        expect(
          (reason === 'market_limit' || reason === 'page_limit' || reason === 'read_failed') &&
            e.at >= due &&
            e.at === through,
          'QUOTE',
          seq,
        )
      return skipped(reason)
    }
    expect(
      s.side !== 'MIXED' &&
        s.condition.length === 66 &&
        s.priceMicro > 0 &&
        requested > 0n &&
        q.at === e.at &&
        q.at >= due &&
        q.at <= expires &&
        integer(q.sizeMicro, 1) &&
        integer(q.priceMicro, 1, 1e6),
      'QUOTE',
      seq,
    )
    const key = [s.token, s.side, q.at].join('/')
    const print = liquidity.get(key) ?? {
      price: q.priceMicro,
      size: q.sizeMicro,
      left: (BigInt(q.sizeMicro) * BigInt(paperLimits.participationBps)) / bps,
    }
    expect(print.price === q.priceMicro && print.size === q.sizeMicro, 'QUOTE', seq)
    liquidity.set(key, print)
    const price = quote(q.priceMicro, r, buy)
    if (price <= 0n || price > usd) return skipped('out_of_range')
    let available = minimum(requested, print.left)
    if (!available) return skipped('volume_limit')
    let limitation: Reason | null = available < requested ? 'volume_limit' : null
    const p = basis.get(s.token)
    const feeRate = BigInt(r.feeBps)
    let gross: bigint,
      fee: bigint,
      delta = 0n
    if (buy) {
      if (!p && basis.size >= paperLimits.maxOpen) return skipped('position_limit')
      let room = cap
      for (const other of basis.values()) if (other.condition === s.condition) room -= other.cost
      const budget = minimum(room, cash)
      const cost = (n: bigint) => {
        const size = ceiling(n * price, usd)
        return size + ceiling(size * feeRate, bps)
      }
      // Independently search the largest affordable integer quantity.
      // The paper engine uses a closed-form inversion instead.
      if (cost(available) > budget) {
        limitation = room <= cash ? 'market_cap' : 'no_cash'
        let lo = 0n,
          hi = available
        while (lo < hi) {
          const mid = (lo + hi + 1n) / 2n
          if (cost(mid) <= budget) lo = mid
          else hi = mid - 1n
        }
        if (!lo) return skipped(limitation)
        available = lo
      }
      gross = ceiling(available * price, usd)
      fee = ceiling(gross * feeRate, bps)
      cash -= gross + fee
      basis.set(s.token, {
        condition: s.condition,
        quantity: (p?.quantity ?? 0n) + available,
        cost: (p?.cost ?? 0n) + gross + fee,
        lastBuyAt: e.at,
      })
    } else {
      if (!p) return skipped('no_inventory')
      if (p.quantity < available) {
        limitation = 'no_inventory'
        available = p.quantity
      }
      gross = (available * price) / usd
      fee = ceiling(gross * feeRate, bps)
      if (gross === fee) return skipped('too_small')
      const removed = (p.cost * available) / p.quantity
      p.quantity -= available
      p.cost -= removed
      if (!p.quantity) basis.delete(s.token)
      delta = gross - fee - removed
      cash += gross - fee
    }
    print.left -= available
    fills++
    if (available < requested) partial++
    fees += fee
    volume += gross
    profit += delta
    expect(
      e.status === (available < requested ? 'partial' : 'filled') &&
        reason === limitation &&
        same(e.sizeMicro, available) &&
        e.priceMicro !== null &&
        same(e.priceMicro, price) &&
        same(e.grossMicro, gross) &&
        same(e.feeMicro, fee) &&
        same(e.realizedMicro, delta),
      'EXECUTION',
      seq,
    )
    expect(cash >= 0n && same(e.cashAfterMicro, cash), 'CASH', seq)
  }

  let done = 0,
    started = 0,
    prior = start,
    missing = 0,
    peak = BigInt(r.capitalMicro)
  let drawdown: number | null = null
  for (const [i, p] of history.entries()) {
    const frozen = book.status === 'stopped' && i === history.length - 1
    const from = prior + 1
    expect(
      integer(p.through, prior, prior + paperLimits.sliceSeconds) &&
        (frozen ? p.through === prior : p.through > prior) &&
        integer(p.marketGaps),
      'CHECKPOINT',
    )
    const previousSignals = started
    prior = p.through
    while (started < times.length && times[started] <= prior) started++
    const count = p.fills + p.skipped
    expect(
      integer(count, done, journal.length) &&
        started - previousSignals <= paperLimits.maxSignals &&
        (!frozen || (p.marketGaps === 0 && p.pending === 0)) &&
        count <= started &&
        p.signals === started &&
        p.pending === started - count,
      'CHECKPOINT',
    )
    while (done < count) {
      const line = journal[done]
      expect(
        line.at <= p.through && (frozen ? line.reason === 'stopped' : line.at >= from),
        'CHECKPOINT',
        done + 1,
      )
      apply(line, ++done, p.through)
    }
    expect(
      p.fills === fills &&
        p.skipped === count - fills &&
        same(p.cashMicro, cash) &&
        same(p.feesMicro, fees) &&
        same(p.realizedMicro, profit),
      'CHECKPOINT',
    )
    if (p.equityMicro === null) {
      expect(basis.size > 0, 'CHECKPOINT')
      if (!frozen) missing++
    } else {
      const maximum = [...basis.values()].reduce((n, h) => n + h.quantity, cash)
      expect(
        integer(p.equityMicro) && BigInt(p.equityMicro) >= cash && BigInt(p.equityMicro) <= maximum,
        'CHECKPOINT',
      )
      const value = BigInt(p.equityMicro)
      if (value > peak) peak = value
      if (fills) drawdown = Math.max(drawdown ?? 0, ratio(peak - value, peak))
    }
    if (frozen)
      expect(p.equityMicro === (i > 0 ? history[i - 1].equityMicro : r.capitalMicro), 'CHECKPOINT')
  }
  expect(prior === l.cursor && done === journal.length && started === totalSignals, 'CHECKPOINT')
  expect(
    same(l.cashMicro, cash) &&
      same(l.realizedMicro, profit) &&
      same(l.volumeMicro, volume) &&
      same(l.feesMicro, fees) &&
      l.fills === fills &&
      l.skipped === done - fills &&
      l.partial === partial &&
      same(l.peakMicro, peak) &&
      l.drawdownBps === drawdown &&
      l.unpricedSteps === missing,
    'TOTALS',
  )
  let equity = cash,
    unpriced = 0,
    openCost = 0n
  expect(l.positions.length === basis.size, 'POSITION')
  for (const p of l.positions) {
    const actual = basis.get(p.token)
    expect(
      actual &&
        actual.condition === p.condition &&
        actual.lastBuyAt === p.lastBuyAt &&
        same(p.sizeMicro, actual.quantity) &&
        same(p.basisMicro, actual.cost),
      'POSITION',
    )
    basis.delete(p.token)
    openCost += actual.cost
    if (p.mark === null) {
      unpriced++
      continue
    }
    expect(
      integer(p.mark.at, Math.max(p.lastBuyAt, l.cursor - paperLimits.markAge), l.cursor) &&
        integer(p.mark.priceMicro, 1, 1e6),
      'MARK',
    )
    const price = quote(p.mark.priceMicro, r, false)
    expect(price > 0n, 'MARK')
    const gross = (actual.quantity * price) / usd
    const net = gross - ceiling(gross * BigInt(r.feeBps), bps)
    expect(same(p.mark.netMicro, net), 'MARK')
    equity += net
  }
  expect(cash + openCost === BigInt(r.capitalMicro) + profit, 'CASH')
  expect(
    (unpriced ? l.equityMicro === null : l.equityMicro !== null && same(l.equityMicro, equity)) &&
      (!history.length || history.at(-1)!.equityMicro === l.equityMicro),
    'MARK',
  )
  expect(
    l.returnBps ===
      (unpriced || !fills ? null : ratio(equity - BigInt(r.capitalMicro), BigInt(r.capitalMicro))),
    'TOTALS',
  )
  return { ok: true, simulated: true, entries: done, checkpoints: history.length, unpriced } as const
}
export function reviewArchive(data: unknown): Result {
  try {
    return reconcile(data as PaperArchive)
  } catch (err) {
    if (err instanceof Invalid) return { ok: false, code: err.code, ...(err.line && { line: err.line }) }
    return { ok: false, code: 'FORMAT' }
  }
}

export const maxArchiveBytes = 96 * 1024 * 1024
export function reviewFile(bytes: Uint8Array): Result {
  if (bytes.length > maxArchiveBytes) return { ok: false, code: 'FORMAT' }
  try {
    return reviewArchive(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)))
  } catch {
    return { ok: false, code: 'FORMAT' }
  }
}
