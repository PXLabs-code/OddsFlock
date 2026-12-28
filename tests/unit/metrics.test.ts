import assert from 'node:assert/strict'
import { test } from 'node:test'
import { measureClosed, toMicro, type ClosedRow } from '@/lib/metrics'

const now = 1_800_000_000
const day = 86_400

function row(token_id: string, data: Partial<ClosedRow> = {}): ClosedRow {
  return { token_id, avg_price: 0.5, total_size: 200, realized_pnl: 20, last_event_at: now, ...data }
}

const measure = (rows: ClosedRow[]) => measureClosed(rows, 'all', now, true)

test('published amounts use nearest decimal micros with half ties away from zero', () => {
  assert.equal(toMicro(0), 0)
  assert.equal(toMicro(-0), 0)
  for (const sign of [-1, 1]) {
    assert.equal(toMicro(sign * 0.0001245), sign * 125)
    assert.equal(toMicro(sign * 0.00012449999), sign * 124)
    assert.equal(toMicro(sign * 1e-8), 0)
    assert.equal(toMicro(sign * 5e-7), sign)
    assert.equal(toMicro(sign * 50), sign * 50_000_000)
    assert.equal(toMicro(sign * 9_000_000_000), sign * 9_000_000_000_000_000)
  }
  for (const value of [null, undefined, '0', NaN, Infinity, -Infinity, 1e10, -1e10, Number.MAX_VALUE]) {
    assert.throws(() => toMicro(value as number), /INVALID_AMOUNT/)
  }
})

test('closed return is a ratio of totals including losses, never a mean of position percentages', () => {
  const win = row('1', { avg_price: 0.58, total_size: 250, realized_pnl: 34.25 })
  const loss = row('2', { avg_price: 0.55, total_size: 100, realized_pnl: -14.25 })
  assert.deepEqual(measure([win, loss]), {
    costMicro: 200_000_000,
    realizedMicro: 20_000_000,
    roiBps: 1_000,
    events: 2,
    reason: null,
  })
  assert.equal(measure([row('1', { realized_pnl: -100 })]).roiBps, -10_000)
  assert.equal(measure([row('1', { realized_pnl: 0 })]).roiBps, 0)
})

test('v2 CLOSED example uses cumulative size and price, ignoring residual costs, fees and percentages', () => {
  const position = {
    ...row('1', { avg_price: 0.5524, total_size: 1_197_430.4447, realized_pnl: 535_947.1159 }),
    total_cost_usdc: 14_872.086118,
    entry_fees_usdc: 14_872.086118,
    entry_cost_usdc: 0,
    current_size: 0,
    percent_pnl: 0,
  }
  assert.deepEqual(measure([position]), {
    costMicro: 661_460_577_652,
    realizedMicro: 535_947_115_900,
    roiBps: 8102,
    events: 1,
    reason: null,
    exactRatio: ['53594711590000', '66146057765228'],
  })
})

test('last activity windows exclude the left boundary, include asOf, and never include the future', () => {
  for (const [period, days] of [
    ['day', 1],
    ['week', 7],
    ['month', 30],
  ] as const) {
    const start = now - days * day
    const rows = [start - 1, start, start + 1, now, now + 1].map((last_event_at, i) =>
      row(String(i), { last_event_at, realized_pnl: 2 ** i }),
    )
    const window = measureClosed(rows, period, now, true)
    assert.equal(window.events, 2)
    assert.equal(window.realizedMicro, 12_000_000)
    assert.equal(measure(rows).realizedMicro, 15_000_000)
  }
})

test('incomplete, empty and unknown acquisition cost are distinct from a zero return', () => {
  const incomplete = measureClosed([row('1')], 'all', now, false)
  assert.deepEqual(incomplete, {
    costMicro: null,
    realizedMicro: null,
    roiBps: null,
    events: null,
    reason: 'incomplete',
  })
  assert.deepEqual(measure([]), { ...incomplete, reason: 'empty', events: 0 })
  for (const data of [{ avg_price: 0 }, { total_size: 0 }]) {
    const rows = [row('1'), row('2', data)]
    assert.deepEqual(measure(rows), {
      ...incomplete,
      reason: 'unknown_cost',
      events: 2,
      realizedMicro: 40_000_000,
    })
    rows[1].last_event_at -= day
    assert.equal(measureClosed(rows, 'day', now, true).roiBps, 2_000)
  }
  assert.equal(measure([row('1', { total_size: 1e-8 })]).reason, 'unknown_cost')
})

test('a repeated token or malformed row invalidates the complete page set, even across boundaries', () => {
  for (const bad of [
    row('1'),
    row('01'),
    row('2'.repeat(91)),
    row('2a'),
    row('1', { last_event_at: now - day }),
    row(''),
    row(' '),
    row('2', { avg_price: 1.0001 }),
    row('2', { avg_price: NaN }),
    row('2', { avg_price: -0.1 }),
    row('2', { total_size: -1 }),
    row('2', { total_size: Infinity }),
    row('2', { realized_pnl: NaN, last_event_at: now - day }),
    row('2', { last_event_at: 0 }),
    row('2', { last_event_at: now + 0.5 }),
    row('2', { last_event_at: now * 1000 }),
  ]) {
    const result = measureClosed([row('1'), bad], 'day', now, true)
    assert.equal(result.reason, 'invalid')
    assert.equal(result.events, null)
    assert.equal(result.roiBps, null)
  }
  assert.equal(measureClosed([row('1')], 'all', now * 1000, true).reason, 'invalid')
  for (const asOf of [0, -1, Infinity, NaN, now + 0.5]) {
    assert.equal(measureClosed([row('1')], 'week', asOf, true).reason, 'invalid')
  }
  assert.equal(measure([row('1', { last_event_at: now + 1 })]).reason, 'empty')
  assert.equal(measureClosed([row('1')], 'constructor' as 'all', now, true).reason, 'invalid')
})

test('malformed wire values never become numeric zeros or valid positions', () => {
  for (const field of ['avg_price', 'realized_pnl', 'total_size', 'last_event_at', 'token_id']) {
    for (const value of [null, undefined, false, Infinity, -Infinity, NaN]) {
      const data = { ...row('1'), [field]: value }
      assert.equal(measure([data]).reason, 'invalid')
    }
  }
  assert.equal(measure([null as unknown as ClosedRow]).reason, 'invalid')
  assert.equal(measure([{ ...row('1'), realized_pnl: '0' } as unknown as ClosedRow]).reason, 'invalid')
})

test('decimal sums round only once, including exponent notation and negative half ties', () => {
  const tiny = [row('1'), row('2'), row('3')].map((r) => ({
    ...r,
    total_size: 8e-7,
    realized_pnl: -2e-7,
  }))
  assert.deepEqual(measure(tiny), {
    costMicro: 1,
    realizedMicro: -1,
    roiBps: -5_000,
    events: 3,
    reason: null,
    exactRatio: ['-60', '120'],
  })
  for (const sign of [-1, 1]) {
    assert.equal(measure([row('1', { realized_pnl: sign * 0.005 })]).roiBps, sign)
    assert.equal(measure([row('1', { realized_pnl: sign * 5e-7 })]).realizedMicro, sign)
  }
  const inputs = Array.from({ length: 500 }, (_, i) =>
    row(String(i), {
      avg_price: 0.1234,
      total_size: 0.0123,
      realized_pnl: i % 2 ? 1e-7 : -1e-7,
    }),
  )
  assert.equal(measure(inputs).costMicro, 758_910)
  assert.equal(measure(inputs).realizedMicro, 0)
  assert.deepEqual(measure(inputs), measure([...inputs].reverse()))
})

test('unsafe amounts and excessive basis point results do not become misleading ranks', () => {
  for (const rows of [
    [row('1', { total_size: 20_000_000_000 })],
    [row('1', { realized_pnl: 5_000_000_000 }), row('2', { realized_pnl: 5_000_000_000 })],
    [row('1', { total_size: 2e-6, realized_pnl: 1_000_000 })],
  ])
    assert.equal(measure(rows).reason, 'invalid')
})
