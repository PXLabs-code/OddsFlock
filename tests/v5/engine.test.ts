import { test } from 'node:test'
import assert from 'node:assert/strict'
import { advance, freeze } from '../../src/v5/paper/engine'
import { newLedger, checkLedger } from '../../src/v5/paper/accounting'
import {
  defaults,
  type PaperFrame,
  type PaperSignal,
  type Print,
  type Side,
  validRules,
} from '../../src/v5/paper/model'

const unit = 1e6
const rules = { ...defaults, copyBps: 10000, slippageBps: 0, feeBps: 0 }
const market = '0x' + 'b'.repeat(64)
function signal(at: number, side: Side = 'BUY', size = 10, token = '1'): PaperSignal {
  return {
    at,
    side,
    condition: market,
    token,
    sizeMicro: size * unit,
    priceMicro: 200000,
    title: 'Example event',
    outcome: 'Over',
    legs: 1,
  }
}
function print(at: number, side: Side = 'BUY', price = 0.5, size = 500, token = '1'): Print {
  return { at, side, priceMicro: Math.round(price * unit), sizeMicro: size * unit, token }
}
function frame(signals: PaperSignal[], prints: Print[] = [], from = 1000, through = 1600): PaperFrame {
  return { from, through, signals, markets: [{ condition: market, prints }], duplicates: 0 }
}
const initial = newLedger(rules, 999)

test('rules and contiguous windows are validated before changing simulated balances', () => {
  for (const [key, value] of Object.entries({
    capitalMicro: unit,
    copyBps: 10001,
    delaySeconds: 14,
    slippageBps: -1,
    marketCapBps: 0,
    feeBps: 1.5,
  })) {
    assert(!validRules({ ...rules, [key]: value }))
    assert.throws(() => newLedger({ ...rules, [key]: value }, 999))
  }
  const event = signal(1100)
  for (const batch of [
    frame([], [], 999),
    frame([], [], 1001),
    frame([], [], 1000, 4600),
    frame([event, event]),
    frame([signal(900)]),
    frame([event], [print(1601)]),
    frame([event], [print(1100, 'BUY', 1.01)]),
    frame([event], [print(1100, 'BUY', 0.1, -1)]),
    frame([{ ...event, token: '-1' }]),
  ])
    assert.throws(() => advance(initial, rules, batch), /INCONSISTENT/)
  assert.deepEqual(initial, newLedger(rules, 999))
})

test('first independent same-side price at or after delay; one observed price cannot fund two full copies', () => {
  const batch = frame(
    [signal(1001), signal(1000)],
    [
      print(1059, 'BUY', 0.1),
      print(1060, 'SELL', 0.1),
      print(1061, 'BUY', 0.6, 120),
      print(1061, 'BUY', 0.4, 500),
      print(1062, 'BUY', 0.1),
      print(1100, 'SELL', 0.7),
    ],
  )
  const { ledger, entries } = advance(initial, rules, batch)
  assert.equal(entries.length, 2)
  assert.deepEqual(
    entries.map((e) => [e.signal.at, e.at, e.priceMicro, e.sizeMicro, e.reason]),
    [
      [1000, 1061, 600000, 10 * unit, null],
      [1001, 1061, 600000, 2 * unit, 'volume_limit'],
    ],
  )
  assert.equal(ledger.cashMicro, 992_800000)
  assert.equal(ledger.positions[0].basisMicro, 7_200000)
  assert.equal(ledger.positions[0].sizeMicro, 12 * unit)
  assert.equal(ledger.equityMicro, 1001_200000)
  assert.equal(ledger.returnBps, 12)
  assert.equal(ledger.fills, 2)
  assert.equal(ledger.partial, 1)
  assert.deepEqual(initial, newLedger(rules, 999))
  assert.deepEqual(advance(initial, rules, batch), {
    ledger,
    entries,
    point: advance(initial, rules, batch).point,
  })
  const reversed = structuredClone(batch)
  reversed.markets[0].prints.reverse()
  reversed.signals.reverse()
  assert.deepEqual(advance(initial, rules, reversed), advance(initial, rules, batch))
})

test('rounds costs against the simulation and prorates basis without losing a micro on final sale', () => {
  const params = { ...rules, slippageBps: 100, feeBps: 50 }
  const batch = frame(
    [signal(1000), signal(1100, 'SELL', 3), signal(1200, 'SELL', 20)],
    [print(1060), print(1160, 'SELL', 0.7), print(1260, 'SELL', 0.4)],
  )
  const { ledger, entries } = advance(initial, params, batch)
  assert.deepEqual(
    entries.map((e) => [e.sizeMicro, e.priceMicro, e.grossMicro, e.feeMicro]),
    [
      [10 * unit, 505000, 5_050000, 25250],
      [3 * unit, 693000, 2_079000, 10395],
      [7 * unit, 396000, 2_772000, 13860],
    ],
  )
  assert.equal(entries[1].realizedMicro, 2_079000 - 10395 - 1_522575)
  assert.equal(entries[2].reason, 'no_inventory')
  assert.equal(ledger.positions.length, 0)
  assert.equal(ledger.feesMicro, 49505)
  assert.equal(ledger.realizedMicro, -248505)
  assert.equal(ledger.equityMicro, 999_751495)
  assert.equal(ledger.returnBps, -2)
  assert.equal(ledger.drawdownBps, 2)
  assert.equal(ledger.cashMicro, rules.capitalMicro + ledger.realizedMicro)
})

test('does not borrow, short, or apply fresh funds retroactively', () => {
  const p = { ...rules, capitalMicro: 10 * unit, marketCapBps: 10000 }
  const first = advance(
    newLedger(p, 999),
    p,
    frame([signal(1000, 'BUY', 100)], [print(1060)], 1000, 1100),
  )
  assert.equal(first.ledger.cashMicro, 0)
  assert.equal(first.ledger.positions[0].sizeMicro, 20 * unit)
  const other = '0x' + 'a'.repeat(64)
  const next = frame(
    [
      signal(1101, 'SELL', 30),
      { ...signal(1102, 'BUY', 10, '2'), condition: other },
      signal(1103, 'SELL', 10, '3'),
    ],
    [print(1165, 'SELL', 0.6), print(1163, 'SELL', 0.8, 150, '3')],
    1101,
    1500,
  )
  next.markets.push({ condition: other, prints: [print(1162, 'BUY', 0.5, 100, '2')] })
  const { ledger, entries } = advance(first.ledger, p, next)
  assert.deepEqual(
    entries.map((e) => e.reason),
    ['no_cash', 'no_inventory', 'no_inventory'],
  )
  assert.equal(ledger.positions.length, 0)
  assert.equal(ledger.cashMicro, 12 * unit)
  assert.equal(ledger.realizedMicro, 2 * unit)
  assert.equal(ledger.skipped, 2)
})

test('market cap covers both outcomes and fees, including exactly affordable final share units', () => {
  const p = { ...rules, capitalMicro: 10 * unit, marketCapBps: 2000, feeBps: 1000 }
  const { ledger, entries } = advance(
    newLedger(p, 999),
    p,
    frame(
      [signal(1000, 'BUY', 2), signal(1001, 'BUY', 10, '2'), signal(1002, 'BUY', 11)],
      [print(1060), print(1061, 'BUY', 0.5, 100, '2'), print(1062)],
    ),
  )
  assert.equal(entries[1].reason, 'market_cap')
  assert.equal(entries[2].reason, 'market_cap')
  assert.equal(entries[2].status, 'skipped')
  assert.equal(ledger.cashMicro, 8 * unit)
  assert.equal(
    ledger.positions.reduce((a, p) => a + p.basisMicro, 0),
    2 * unit,
  )
  assert.equal(ledger.equityMicro, null)
  assert.equal(ledger.returnBps, null)
})

test('the execution window includes its last second but never looks beyond it', () => {
  const timed = advance(initial, rules, frame([signal(1000)], [print(1360)]))
  assert.equal(timed.ledger.fills, 1)
  const missed = advance(initial, rules, frame([signal(1000)], [print(1361)]))
  assert.equal(missed.ledger.fills, 0)
  assert.equal(missed.entries[0].reason, 'expired')
  assert.equal(missed.ledger.returnBps, null)
  assert.equal(missed.ledger.cashMicro, rules.capitalMicro)
})

test('pending signals cross slices once, then freeze without inventing an exit', () => {
  const a = advance(
    initial,
    rules,
    frame([signal(1010), signal(1011, 'BUY', 20, '2')], [print(1020)], 1000, 1070),
  )
  assert.equal(a.ledger.pending.length, 2)
  const b = advance(a.ledger, rules, frame([], [print(1071), print(1080, 'SELL', 0.6)], 1071, 1100))
  assert.equal(b.ledger.pending.length, 1)
  assert.equal(b.ledger.fills, 1)
  assert.equal(b.ledger.cashMicro, 995 * unit)
  assert.equal(b.ledger.equityMicro, 1001 * unit)
  const c = freeze(b.ledger, rules, 'stopped')
  assert.equal(c.entries.length, 1)
  assert.equal(c.entries[0].reason, 'stopped')
  assert.equal(c.ledger.pending.length, 0)
  assert.equal(c.ledger.skipped, 1)
  assert.equal(c.ledger.cashMicro, 995 * unit)
  assert.equal(c.ledger.positions[0].sizeMicro, 10 * unit)
  assert.equal(b.ledger.pending.length, 1)
  const late = advance(a.ledger, rules, frame([], [], 1071, 1100), true)
  assert(late.entries.every((e) => e.reason === 'end_of_replay'))
  assert.equal(late.ledger.signals, 2)
  assert.equal(late.ledger.pending.length, 0)
})

test('stale or unavailable marks suppress equity, not cash, realized amounts, or recovery', () => {
  const a = advance(
    initial,
    rules,
    frame([signal(1000)], [print(1060), print(1059, 'SELL', 0.8)], 1000, 1100),
  )
  assert.equal(a.ledger.equityMicro, null)
  const b = advance(a.ledger, rules, frame([], [print(1200, 'SELL', 0.9)], 1101, 1300))
  assert.equal(b.ledger.equityMicro, 1004 * unit)
  const c = advance(b.ledger, rules, frame([], [], 1301, 2100))
  assert.equal(c.ledger.equityMicro, 1004 * unit)
  const d = advance(c.ledger, rules, frame([], [], 2101, 2101))
  assert.equal(d.ledger.equityMicro, null)
  assert.equal(d.ledger.unpricedSteps, 2)
  assert.equal(d.ledger.peakMicro, 1004 * unit)
  assert.equal(d.ledger.cashMicro, 995 * unit)
  const e = advance(d.ledger, rules, frame([], [print(2102, 'SELL', 0.1)], 2102, 2200))
  assert.equal(e.ledger.equityMicro, 996 * unit)
  assert.equal(e.ledger.drawdownBps, 80)
  const lost = frame([], [], 2201, 2400)
  lost.markets[0].failure = 'read_failed'
  const f = advance(e.ledger, rules, lost)
  assert.equal(f.ledger.equityMicro, null)
  assert.equal(f.point.marketGaps, 1)
  assert.equal(f.ledger.drawdownBps, 80)
})

test('incomplete or over-budget tapes never produce fills and leave inspectable reason codes', () => {
  for (const reason of ['read_failed', 'page_limit', 'market_limit'] as const) {
    const f = frame([signal(1000)])
    if (reason === 'market_limit') f.markets = []
    else f.markets[0].failure = reason
    const result = advance(initial, rules, f)
    assert.equal(result.ledger.fills, 0)
    assert.equal(result.point.marketGaps, 1)
    assert.equal(result.entries[0].reason, reason)
  }
  const mixed = advance(initial, rules, frame([{ ...signal(1000), side: 'MIXED' }], [print(1060)]))
  assert.equal(mixed.ledger.fills, 0)
  assert.equal(mixed.entries[0].reason, 'mixed')
  const bounds = advance(initial, defaults, frame([signal(1000)], [print(1060, 'BUY', 0.999)]))
  assert.equal(bounds.entries[0].reason, 'out_of_range')
})

test('bounded randomized public prints preserve cash, copied volume and independent inventory for 10,000 signals', () => {
  let seed = 8162
  function next(n: number) {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % n
  }
  const params = { ...defaults, capitalMicro: 25 * unit, copyBps: 8145, marketCapBps: 8000 }
  let state = newLedger(params, 999)
  let cumulative = state.cashMicro
  let realized = 0,
    fees = 0
  const held = new Map<string, number>()
  for (let step = 0; step < 200; step++) {
    const from = state.cursor + 1
    const signals: PaperSignal[] = []
    const prints: Print[] = []
    for (let i = 0; i < 50; i++) {
      const token = String(next(16) + 1)
      const side = next(7) < 3 ? 'SELL' : 'BUY'
      const at = from + i * 20
      signals.push(signal(at, side, 1 + next(40), token))
      prints.push(print(at + 60 + next(18), side, (next(99999) + 1) / 100000, 1 + next(250), token))
    }
    const { entries, ledger } = advance(state, params, frame(signals, prints, from, from + 1500))
    assert.equal(entries.length, 50)
    for (const entry of entries) {
      const { signal: s, reference: q, sizeMicro: shares, grossMicro: gross, feeMicro: fee } = entry
      const sign = s.side === 'BUY' ? 1 : -1
      if (entry.status !== 'skipped') {
        assert(q)
        assert(q.at >= s.at + params.delaySeconds)
        assert(shares > 0 && shares <= entry.requestedMicro)
        assert(shares * 10 <= q.sizeMicro)
        assert(entry.priceMicro && entry.priceMicro <= unit)
        assert.equal(
          gross,
          sign === 1
            ? Math.ceil((shares * entry.priceMicro) / unit)
            : Math.floor((shares * entry.priceMicro) / unit),
        )
        assert.equal(fee, Math.ceil((gross * params.feeBps) / 10000))
      }
      const amount = (held.get(s.token) ?? 0) + sign * shares
      assert(amount >= 0)
      held.set(s.token, amount)
      cumulative -= sign * gross + fee
      assert.equal(entry.cashAfterMicro, cumulative)
      assert(cumulative >= 0)
      realized += entry.realizedMicro
      fees += fee
    }
    assert.equal(ledger.cashMicro, cumulative)
    assert.equal(ledger.realizedMicro, realized)
    assert.equal(ledger.feesMicro, fees)
    assert.equal(ledger.positions.length, [...held.values()].filter((x) => x > 0).length)
    for (const p of ledger.positions) assert.equal(held.get(p.token), p.sizeMicro)
    checkLedger(ledger, params)
    state = ledger
  }
  assert.equal(state.signals, 10_000)
  assert(state.fills > 1000 && state.skipped > 1000 && state.partial > 0)
})
