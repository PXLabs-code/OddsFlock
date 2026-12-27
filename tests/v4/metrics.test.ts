import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  measureClosed,
  rankAgents,
  toMicro,
  type ClosedMetric,
  type ClosedRow,
} from '../../src/v4/metrics'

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

test('data contract A–E: independent PnL and closed ROI eligibility, verified zeros and ties', () => {
  const closed = (rows: ClosedRow[], complete = true) => measureClosed(rows, 'week', now, complete)
  const samples = [
    {
      id: 'A',
      pnlMicro: 15_000_000,
      closed: closed([
        row('1', { avg_price: 0.4, total_size: 100, realized_pnl: 20 }),
        row('2', { avg_price: 0.6, total_size: 100, realized_pnl: -5 }),
      ]),
    },
    { id: 'B', pnlMicro: 20_000_000, closed: closed([row('3', { total_size: 400 })]) },
    { id: 'C', pnlMicro: 0, closed: closed([row('4', { avg_price: 0 })]) },
    { id: 'D', pnlMicro: -5_000_000, closed: closed([row('5')], false) },
    { id: 'E', pnlMicro: null, closed: closed([row('6', { realized_pnl: 15 })]) },
  ]
  const ranks = rankAgents(samples)
  assert.deepEqual(
    samples.map(({ id, closed }) => [
      id,
      ranks.get(id)?.pnlRank,
      closed.roiBps,
      ranks.get(id)?.roiRank,
      closed.reason,
    ]),
    [
      ['A', 2, 1500, 1, null],
      ['B', 1, 1000, 3, null],
      ['C', 3, null, null, 'unknown_cost'],
      ['D', 4, null, null, 'incomplete'],
      ['E', null, 1500, 1, null],
    ],
  )
  assert.equal(samples[0].closed.events, 2)
  assert.equal(samples[0].closed.costMicro, 100_000_000)
  assert.equal(samples[0].closed.realizedMicro, 15_000_000)
  const withInterest = samples.map((agent, i) => ({
    ...agent,
    watchers: 100 - i,
    intentMicro: i * 1_000_000,
  }))
  assert.deepEqual(rankAgents(withInterest), ranks)
  const otherCohort = rankAgents(samples.slice(1, 3))
  assert.deepEqual(otherCohort.get('B'), { pnlRank: 1, roiRank: 1 })
  assert.deepEqual(ranks.get('B'), { pnlRank: 1, roiRank: 3 })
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

test('the two boards exclude missing metrics independently and use competition ranks for ties', () => {
  const positive = measure([row('1')])
  const tied = measure([row('2', { total_size: 100, realized_pnl: 10 })])
  const negative = measure([row('3', { realized_pnl: -1 })])
  const empty = measure([])
  const agents = [
    { id: 'a', pnlMicro: 0, closed: positive },
    { id: 'b', pnlMicro: null, closed: tied },
    { id: 'c', pnlMicro: 1, closed: empty },
    { id: 'd', pnlMicro: 1, closed: negative },
    { id: 'e', pnlMicro: -1, closed: measure([row('4', { realized_pnl: 0 })]) },
    { id: 'f', pnlMicro: null, closed: empty },
  ]
  const expected = new Map([
    ['a', { pnlRank: 3, roiRank: 1 }],
    ['b', { pnlRank: null, roiRank: 1 }],
    ['c', { pnlRank: 1, roiRank: null }],
    ['d', { pnlRank: 1, roiRank: 4 }],
    ['e', { pnlRank: 4, roiRank: 3 }],
    ['f', { pnlRank: null, roiRank: null }],
  ])
  assert.deepEqual(rankAgents(agents), expected)
  assert.deepEqual(rankAgents([...agents].reverse()), expected)
  assert.throws(() => rankAgents([agents[0], agents[0]]), /INVALID_AGENT_ID/)
})

test('near-equal ROI values are compared by integer cross products, even beyond floating precision', () => {
  const a = measure([row('1', { total_size: 2_000_000, realized_pnl: 999_999.999999 })])
  const b = measure([row('2', { total_size: 2_000_000.000002, realized_pnl: 1_000_000 })])
  assert.equal(a.roiBps, 10_000)
  assert.equal(b.roiBps, a.roiBps)
  assert.equal(a.realizedMicro! / a.costMicro!, b.realizedMicro! / b.costMicro!)
  const ranked = rankAgents([
    { id: 'a', pnlMicro: 2, closed: a },
    { id: 'b', pnlMicro: 1, closed: b },
  ])
  assert.deepEqual(ranked.get('a'), { pnlRank: 1, roiRank: 2 })
  assert.deepEqual(ranked.get('b'), { pnlRank: 2, roiRank: 1 })
})

test('ranking retains fractions beyond micros across JSON and handles rounding to a power of ten', () => {
  const metric = (profit: number) => measure([row('1', { realized_pnl: profit })])
  const agents = [
    { id: 'higher', pnlMicro: 0, closed: metric(0.00000049) },
    { id: 'zero', pnlMicro: 0, closed: metric(0) },
    { id: 'lower', pnlMicro: 0, closed: metric(-0.00000049) },
  ]
  for (const { closed } of agents) {
    assert.equal(closed.roiBps, 0)
    assert.equal(closed.realizedMicro, 0)
  }
  const ranked = rankAgents(JSON.parse(JSON.stringify(agents)))
  assert.deepEqual(
    agents.map((a) => ranked.get(a.id)?.roiRank),
    [1, 2, 3],
  )
  const carry = measure([row('1', { avg_price: 0.1, total_size: 9.99e-5, realized_pnl: 3e-7 })])
  assert.equal(carry.costMicro, 10)
  assert.equal(carry.roiBps, 300)
  assert.deepEqual(rankAgents([{ id: 'a', pnlMicro: null, closed: carry }]).get('a'), {
    pnlRank: null,
    roiRank: 1,
  })
})

test('invalid or oversized ratio payloads cannot supply ranks or mask a valid independent metric', () => {
  const good = measure([row('1')])
  for (const exactRatio of [
    [],
    ['1'],
    ['1', '0'],
    ['1', '-5'],
    ['1', '5e1'],
    ['1', '5', '6'],
    ['1.1', '5'],
    ['1', '5'],
    ['1'.repeat(10_000), '5'],
    ['1', '5'.repeat(10_000)],
    [1, 5],
    null,
  ]) {
    const closed = { ...good, exactRatio } as unknown as ClosedMetric
    assert.deepEqual(rankAgents([{ id: 'a', pnlMicro: 1, closed }]).get('a'), {
      pnlRank: 1,
      roiRank: null,
    })
  }
  for (const pnlMicro of [NaN, Infinity, -Infinity, 0.1, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(rankAgents([{ id: 'a', pnlMicro, closed: good }]).get('a'), {
      pnlRank: null,
      roiRank: 1,
    })
  }
  for (const change of [
    { costMicro: 0 },
    { costMicro: Infinity },
    { realizedMicro: null },
    { roiBps: NaN },
    { roiBps: -3 },
    { events: 0 },
  ]) {
    assert.deepEqual(rankAgents([{ id: 'a', pnlMicro: 0, closed: { ...good, ...change } }]).get('a'), {
      pnlRank: 1,
      roiRank: null,
    })
  }
})
