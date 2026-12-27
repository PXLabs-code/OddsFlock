import {
  type JournalEntry,
  type PaperLedger,
  type PaperPosition,
  type PaperRules,
  type PaperSignal,
  type Print,
  type Reason,
  paperLimits,
  validRules,
} from './model'

export function ensure(ok: unknown): asserts ok {
  if (!ok) throw Error('INCONSISTENT_PAPER_DATA')
}

export function safe(n: number | bigint): number {
  const value = Number(n)
  ensure(Number.isSafeInteger(value))
  return value
}

export function mulFloor(a: number, b: number, divisor: number) {
  ensure(a >= 0 && b >= 0 && divisor > 0)
  return safe((BigInt(a) * BigInt(b)) / BigInt(divisor))
}

function mulCeil(a: number, b: number, divisor: number) {
  ensure(a >= 0 && b >= 0 && divisor > 0)
  return safe((BigInt(a) * BigInt(b) + BigInt(divisor - 1)) / BigInt(divisor))
}

function ratioBps(gain: number, total: number) {
  const magnitude = (BigInt(Math.abs(gain)) * 20_000n + BigInt(total)) / (2n * BigInt(total))
  return safe(gain < 0 ? -magnitude : magnitude)
}

export function newLedger(rules: PaperRules, cursor: number): PaperLedger {
  ensure(validRules(rules) && Number.isSafeInteger(cursor) && cursor > 0)
  return {
    cursor,
    cashMicro: rules.capitalMicro,
    realizedMicro: 0,
    feesMicro: 0,
    volumeMicro: 0,
    positions: [],
    pending: [],
    signals: 0,
    fills: 0,
    partial: 0,
    skipped: 0,
    duplicates: 0,
    equityMicro: rules.capitalMicro,
    returnBps: null,
    peakMicro: rules.capitalMicro,
    drawdownBps: null,
    unpricedSteps: 0,
  }
}

function basis(positions: PaperPosition[]) {
  return positions.reduce((sum, p) => safe(sum + p.basisMicro), 0)
}

// Prove cash conservation without using any market mark or assuming
// an unpriced share can be sold. Buy fees enter the cost basis.
export function checkLedger(state: PaperLedger, rules: PaperRules) {
  ensure(validRules(rules))
  const amounts = [
    state.cursor,
    state.cashMicro,
    state.feesMicro,
    state.volumeMicro,
    state.signals,
    state.fills,
    state.partial,
    state.skipped,
    state.duplicates,
    state.peakMicro,
    state.unpricedSteps,
  ]
  ensure(amounts.every((n) => Number.isSafeInteger(n) && n >= 0) && state.cursor > 0)
  ensure(
    state.fills + state.skipped + state.pending.length === state.signals && state.partial <= state.fills,
  )
  ensure(state.positions.length <= paperLimits.maxOpen)
  ensure(new Set(state.positions.map((p) => p.token)).size === state.positions.length)
  const cap = mulFloor(rules.capitalMicro, rules.marketCapBps, 10000)
  for (const p of state.positions) {
    ensure(safe(p.lastBuyAt) > 0 && p.lastBuyAt <= state.cursor)
    ensure(safe(p.sizeMicro) > 0 && safe(p.basisMicro) > 0)
    ensure(basis(state.positions.filter((x) => x.condition === p.condition)) <= cap)
  }
  ensure(
    safe(state.cashMicro + basis(state.positions)) ===
      safe(rules.capitalMicro + safe(state.realizedMicro)),
  )
  ensure(state.peakMicro >= rules.capitalMicro)
  ensure(
    state.equityMicro === null || (safe(state.equityMicro) >= 0 && state.peakMicro >= state.equityMicro),
  )
}

function priceOf(raw: number, rules: PaperRules, buy: boolean) {
  const adverse = mulCeil(raw, rules.slippageBps, 10000)
  return raw + (buy ? adverse : -adverse)
}

function proceeds(shares: number, price: number, rules: PaperRules) {
  const gross = mulFloor(shares, price, 1e6)
  const fee = mulCeil(gross, rules.feeBps, 10000)
  return { gross, fee, net: gross - fee }
}

export function mark(state: PaperLedger, rules: PaperRules, latest: Map<string, Print>) {
  let equity: number | null = state.cashMicro
  for (const position of state.positions) {
    const tick = latest.get(position.token)
    // Only independent SELL prints can mark remaining holdings. Never carry
    // stale marks or substitute cost, par, or zero for a missing public price.
    const price = tick ? priceOf(tick.priceMicro, rules, false) : 0
    if (
      !tick ||
      tick.side !== 'SELL' ||
      tick.at > state.cursor ||
      tick.at < position.lastBuyAt ||
      state.cursor - tick.at > paperLimits.markAge ||
      price <= 0
    ) {
      position.mark = null
      equity = null
      continue
    }
    const { net } = proceeds(position.sizeMicro, price, rules)
    position.mark = { at: tick.at, priceMicro: tick.priceMicro, netMicro: net }
    if (equity !== null) equity = safe(equity + net)
  }
  state.equityMicro = equity
  if (equity === null) {
    state.returnBps = null
    state.unpricedSteps++
    return
  }
  if (!state.fills) return
  state.returnBps = ratioBps(equity - rules.capitalMicro, rules.capitalMicro)
  state.peakMicro = Math.max(state.peakMicro, equity)
  const decline = ratioBps(state.peakMicro - equity, state.peakMicro)
  state.drawdownBps = Math.max(state.drawdownBps ?? 0, decline)
}

export function skip(
  state: PaperLedger,
  rules: PaperRules,
  signal: PaperSignal,
  at: number,
  reason: Reason,
  reference?: Print,
): JournalEntry {
  state.skipped++
  return {
    signal,
    at,
    reference: reference
      ? { at: reference.at, priceMicro: reference.priceMicro, sizeMicro: reference.sizeMicro }
      : null,
    requestedMicro: signal.side === 'MIXED' ? 0 : mulFloor(signal.sizeMicro, rules.copyBps, 10000),
    sizeMicro: 0,
    priceMicro: null,
    grossMicro: 0,
    feeMicro: 0,
    realizedMicro: 0,
    cashAfterMicro: state.cashMicro,
    status: 'skipped',
    reason,
  }
}

export function simulateFill(
  state: PaperLedger,
  rules: PaperRules,
  signal: PaperSignal,
  print: Print,
  available: number,
): JournalEntry {
  const { token, condition, title, outcome } = signal
  ensure(signal.side === print.side && print.token === token)
  const reject = (reason: Reason) => skip(state, rules, signal, print.at, reason, print)
  const buy = signal.side === 'BUY'
  const price = priceOf(print.priceMicro, rules, buy)
  if (price <= 0 || price > 1e6) return reject('out_of_range')
  const position = state.positions.find((p) => p.token === token)
  if (position) ensure(position.condition === condition)
  const requested = mulFloor(signal.sizeMicro, rules.copyBps, 10000)
  if (!requested) return reject('too_small')
  let qty = Math.min(requested, available)
  let reason: Reason | null = qty < requested ? 'volume_limit' : null
  if (!qty) return reject('volume_limit')
  let gross: number,
    fee: number,
    realized = 0
  if (buy) {
    if (!position && state.positions.length >= paperLimits.maxOpen) return reject('position_limit')
    const used = basis(state.positions.filter((p) => p.condition === condition))
    const capacity = mulFloor(rules.capitalMicro, rules.marketCapBps, 10000) - used
    const budget = Math.min(capacity, state.cashMicro)
    const spentReason = capacity <= state.cashMicro ? 'market_cap' : 'no_cash'
    // Round costs up. Invert both ceilings to avoid spending a microdollar
    // beyond the remaining budget, even at prices near zero.
    const maxGross = mulFloor(budget, 10000, 10000 + rules.feeBps)
    const affordable = (BigInt(maxGross) * 1_000_000n) / BigInt(price)
    if (!affordable) return reject(spentReason)
    if (affordable < BigInt(qty)) {
      qty = safe(affordable)
      reason = spentReason
    }
    gross = mulCeil(qty, price, 1e6)
    fee = mulCeil(gross, rules.feeBps, 10000)
    const debit = safe(gross + fee)
    ensure(debit <= budget)
    state.cashMicro -= debit
    if (position) {
      position.lastBuyAt = print.at
      position.sizeMicro = safe(position.sizeMicro + qty)
      position.basisMicro = safe(position.basisMicro + debit)
    } else
      state.positions.push({
        token,
        condition,
        title,
        outcome,
        sizeMicro: qty,
        basisMicro: debit,
        lastBuyAt: print.at,
        mark: null,
      })
  } else {
    if (!position) return reject('no_inventory')
    if (position.sizeMicro < qty) {
      qty = position.sizeMicro
      reason = 'no_inventory'
    }
    const sale = proceeds(qty, price, rules)
    if (!sale.net) return reject('too_small')
    gross = sale.gross
    fee = sale.fee
    const cost = mulFloor(position.basisMicro, qty, position.sizeMicro)
    position.sizeMicro -= qty
    position.basisMicro -= cost
    if (!position.sizeMicro) state.positions = state.positions.filter((p) => p !== position)
    realized = safe(sale.net - cost)
    state.realizedMicro = safe(state.realizedMicro + realized)
    state.cashMicro = safe(state.cashMicro + sale.net)
  }
  state.volumeMicro = safe(state.volumeMicro + gross)
  state.feesMicro = safe(state.feesMicro + fee)
  state.fills++
  if (qty < requested) state.partial++
  return {
    signal,
    at: print.at,
    reference: { at: print.at, priceMicro: print.priceMicro, sizeMicro: print.sizeMicro },
    requestedMicro: requested,
    sizeMicro: qty,
    priceMicro: price,
    grossMicro: gross,
    feeMicro: fee,
    realizedMicro: realized,
    cashAfterMicro: state.cashMicro,
    status: qty < requested ? 'partial' : 'filled',
    reason,
  }
}
