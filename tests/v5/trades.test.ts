import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PublicReads } from '../../src/v4/polymarket/source'
import { defaults, paperLimits } from '../../src/v5/paper/model'
import { newLedger } from '../../src/v5/paper/accounting'
import { advance } from '../../src/v5/paper/engine'
import { readPaperFrame } from '../../src/v5/paper/trades'

const leader = '0x' + '1'.repeat(40)
const counter = '0x' + '2'.repeat(40)
const hash = (id: number) => '0x' + id.toString(16).padStart(64, '0')
const t = 1_790_000_000
const ledger = newLedger(defaults, t)
const end = t + 3600
const condition = hash(1)
function trade(sec: number, change: Record<string, unknown> = {}) {
  return {
    proxy_wallet: leader,
    token_id: '1',
    side: 'BUY',
    timestamp: t + sec,
    size: 10,
    price: 0.25,
    transaction_hash: hash(sec),
    condition_id: condition,
    title: 'Test\u202e event',
    outcome: 'Yes',
    profile_image: 'secret-metadata',
    name: 'profile',
    bio: 'do-not-retain',
    ...change,
  }
}
function tick(sec: number, change: Record<string, unknown> = {}) {
  return trade(sec, { proxy_wallet: counter, ...change })
}
function data(rows: unknown[], cursor: string | null = null) {
  return Response.json({ data: rows, pagination: { next_cursor: cursor, has_more: !!cursor } })
}

function feed(handle: (q: URLSearchParams) => Response) {
  const seen: Request[] = []
  const reader = new PublicReads({
    now: () => (end + 90) * 1000,
    fetcher: async (input, init) => {
      const req = new Request(input, init)
      seen.push(req)
      return handle(new URL(req.url).searchParams)
    },
  })
  return { seen, reader, run: () => readPaperFrame(reader, leader, ledger, end) }
}

test('the sole upstream receives bounded unauthenticated GETs; no creator, price or wallet metadata persists', async () => {
  const { seen, run } = feed((q) => {
    if (q.has('user')) return data([trade(5)])
    return data([
      tick(3601),
      tick(300, { side: 'SELL' }),
      tick(70),
      tick(66, { transaction_hash: hash(5) }),
      trade(65),
      tick(63),
      tick(0),
    ])
  })
  const tape = await run()
  assert.equal(tape.markets.length, 1)
  assert.equal(tape.signals[0].title, 'Test  event')
  assert.deepEqual(
    tape.markets[0].prints.map((x) => x.at),
    [t + 300, t + 70, t + 63],
  )
  const step = advance(ledger, defaults, tape, true)
  assert.equal(step.entries[0].at, t + 70)
  const stored = JSON.stringify({ tape, step })
  for (const needle of [
    leader,
    counter,
    hash(5),
    'secret-metadata',
    'profile',
    'do-not-retain',
    '\u202e',
  ])
    assert(!stored.includes(needle))
  assert.equal(seen.length, 2)
  const args = seen.map((req) => {
    const url = new URL(req.url)
    assert.equal(url.origin + url.pathname, 'https://data-api.polymarket.com/v2/trades')
    assert.equal(req.method, 'GET')
    assert.equal(req.body, null)
    assert.equal(req.credentials, 'omit')
    assert.equal(req.redirect, 'error')
    assert.deepEqual([...req.headers], [['accept', 'application/json']])
    return Object.fromEntries(url.searchParams)
  })
  assert.deepEqual(args, [
    { user: leader, taker_only: 'false', start: String(t + 1), end: String(end), limit: '500' },
    { condition, taker_only: 'true', limit: '500' },
  ])
})

test('split fills are weighted once per token and second; opposing orders and ambiguous repeats are visible', async () => {
  const cursor = 'opaque+/= ?'
  const { run, seen } = feed((q) => {
    if (!q.has('user')) return data([])
    if (!q.has('cursor')) return data([trade(3), trade(3, { side: 'SELL' }), trade(1)], cursor)
    return data([trade(1), trade(1, { size: 30, price: 0.75 }), trade(1, { token_id: '2' })])
  })
  const tape = await run()
  assert.equal(tape.duplicates, 1)
  assert.equal(tape.signals.length, 3)
  assert.deepEqual(
    tape.signals.map((x) => [x.at - t, x.side, x.legs, x.sizeMicro, x.priceMicro]),
    [
      [1, 'BUY', 2, 40_000000, 625000],
      [1, 'BUY', 1, 10_000000, 250000],
      [3, 'MIXED', 2, 20_000000, 250000],
    ],
  )
  const first = new URL(seen[0].url)
  const next = new URL(seen[1].url)
  assert.equal(next.searchParams.get('cursor'), cursor)
  next.searchParams.delete('cursor')
  assert.equal(next.href, first.href)
  assert.equal(advance(ledger, defaults, tape).entries[0].reason, 'mixed')
})

test('a known shorter condition remains an explicit skip, never a guessed id or a market query', async () => {
  const { run, seen } = feed((q) =>
    q.has('user')
      ? data([trade(3, { token_id: '2', condition_id: '0x03' + '0'.repeat(60) }), trade(1)])
      : data([tick(65)]),
  )
  const result = advance(ledger, defaults, await run())
  assert.equal(result.ledger.signals, 2)
  assert.equal(result.ledger.fills, 1)
  assert.equal(result.entries[0].reason, 'unsupported_condition')
  assert.equal(seen.length, 2)
  assert.equal(new URL(seen[1].url).searchParams.get('condition'), condition)
})

test('a mixed wallet, invalid price, broken page or invalid window stops the entire signal slice', async () => {
  for (const build of [
    () => data([trade(1), trade(2)]),
    () => data([trade(0)]),
    () => data([trade(3601)]),
    () => data([trade(10, { proxy_wallet: counter })]),
    () => data([trade(2, { price: 1.1 })]),
    () => data([trade(2, { transaction_hash: '0x1' })]),
    () => data([trade(2, { condition_id: '0xabc' })]),
    () => data([trade(2, { size: 0 })]),
    () => data([trade(2, { side: 'bid' })]),
    () => data([trade(2, { token_id: '-1' })]),
    () => data([trade(5)], 'repeated'),
    () => data([], 'empty-loop'),
    () => Response.json({ data: [trade(1)], pagination: { next_cursor: null, has_more: true } }),
    () => new Response('provider problem', { status: 503 }),
  ]) {
    const { run, seen } = feed(build)
    await assert.rejects(run(), /SIGNAL_UNAVAILABLE/)
    assert(seen.every((req) => new URL(req.url).searchParams.has('user')))
  }
  const { reader, seen } = feed(() => data([]))
  await assert.rejects(readPaperFrame(reader, 'https://untrusted.invalid/', ledger, end))
  await assert.rejects(readPaperFrame(reader, leader, ledger, end + 1))
  await assert.rejects(readPaperFrame(reader, leader, ledger, t))
  await assert.rejects(readPaperFrame(reader, leader, { ...ledger, cursor: t + 1 }, end + 1))
  assert.equal(seen.length, 0)
})

test('shrinking dense user slices never drops the oldest instant or advances past an unread cursor', async () => {
  const { run, seen } = feed((q) => {
    if (!q.has('user')) return data([])
    if (q.get('end') !== String(end)) return data([trade(1)])
    return data([trade(500)], String(Number(q.get('cursor')) + 1))
  })
  const frame = await run()
  assert.equal(frame.through, t + 900)
  assert.equal(frame.from, t + 1)
  assert.equal(frame.signals.length, 1)
  assert(seen.filter((r) => r.url.includes('user=')).every((r) => r.url.includes('start=' + (t + 1))))
  const endless = feed((q) => data([trade(1)], String(Number(q.get('cursor')) + 1)))
  await assert.rejects(endless.run(), /SIGNAL_LIMIT/)
  assert.equal(endless.seen.length, 12)
})

test('market coverage must include every row at the inclusive lower boundary; unavailable tapes do not execute', async () => {
  const { run, seen } = feed((q) => {
    if (q.has('user')) return data([trade(2)])
    if (q.has('cursor')) return data([tick(1), tick(0)], 'irrelevant')
    return data([tick(120), tick(1)], 'second')
  })
  const tape = await run()
  assert.equal(tape.markets[0].prints.length, 3)
  assert.equal(seen.length, 3)
  for (const [failure, build] of [
    ['page_limit', (q: URLSearchParams) => data([tick(120)], String(Number(q.get('cursor')) + 1))],
    ['read_failed', () => data([tick(70, { condition_id: hash(42) })])],
    ['read_failed', () => new Response('no', { status: 503 })],
  ] as const) {
    const failed = feed((q) => (q.has('user') ? data([trade(2)]) : build(q)))
    const frame = await failed.run()
    assert.equal(frame.markets[0].failure, failure)
    const step = advance(ledger, defaults, frame)
    assert.equal(step.ledger.fills, 0)
    assert.equal(step.entries[0].reason, failure)
  }
})

test('grouped reads cover many markets, split dense groups, and bound both network and simulated exposure', async () => {
  const n = paperLimits.markets + 2
  const rows = Array.from({ length: n }, (_, j) =>
    trade(n - j, {
      token_id: String(n - j),
      condition_id: hash(n - j),
    }),
  )
  const { seen, run, reader } = feed((q) => {
    if (q.has('user')) return data(rows)
    const ids = q.get('condition')!.split(',')
    const prints = ids.map((id) => tick(300, { condition_id: id, token_id: String(Number(BigInt(id))) }))
    if (ids.includes(condition) && ids.length > 8)
      return data(prints, String(Number(q.get('cursor')) + 1))
    return data(prints)
  })
  const frame = await run()
  assert.equal(frame.markets.length, paperLimits.markets)
  assert.equal(frame.markets.filter((m) => m.failure).length, 0)
  assert.equal(frame.markets[0].prints.length, 1)
  assert.equal(frame.markets[0].prints[0].token, '1')
  assert.equal(seen.length, 1 + 7 + 3 + 2)
  assert(
    seen.slice(1).every((r) => new URL(r.url).searchParams.get('condition')!.split(',').length <= 20),
  )
  assert(reader.takeStats().peak <= 4)
  const result = advance(ledger, defaults, frame)
  assert.equal(result.ledger.positions.length, paperLimits.maxOpen)
  assert.equal(result.entries.filter((e) => e.reason === 'market_limit').length, 2)
  assert.equal(result.entries.filter((e) => e.reason === 'position_limit').length, 108)
  const blocked = feed((q) => {
    if (q.has('user')) return data(rows)
    const id = q.get('condition')!.split(',')[0]
    return data(
      [tick(300, { condition_id: id, token_id: String(Number(BigInt(id))) })],
      String(Number(q.get('cursor')) + 1),
    )
  })
  const truncated = await blocked.run()
  assert.equal(blocked.seen.length, 1 + paperLimits.marketBatches * 3)
  assert(truncated.markets.every((m) => m.failure === 'page_limit' && !m.prints.length))
})
