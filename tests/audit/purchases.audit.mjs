import assert from 'node:assert/strict'
import test from 'node:test'
import { openStore } from '../../scripts/vps.mjs'
import { PublicReads } from '../../src/services/polymarket/source.ts'
import { periodStats } from '../../src/features/leaderboard/period.ts'
import { activity, hash, history, intercept, page, position, target, user } from './fixtures.mjs'

const end = 20000 * 86400
const start = end - 86400
const owner = user(290)
const orders = [
  { ...activity(owner, end), usdc_size: 10.026789 },
  { ...activity(owner, end - 20), usdc_size: 10.001001 },
  { ...activity(owner, start + 1), usdc_size: 10.100001 },
]
function source(activityPage, who = owner, cutoff = end, rerun = false) {
  return new PublicReads({
    fetcher: async (input) => {
      const url = new URL(input)
      const q = url.searchParams
      assert.equal(q.get('user'), who)
      if (url.pathname === '/v2/user-pnl')
        return Response.json(
          history(who, [
            [cutoff - 86400, -2.100001, 7.0102],
            [cutoff, 20.200002, -1],
            [cutoff + 1, 100000],
          ]),
        )
      assert.equal(Number(q.get('start')), cutoff - 86400 + 1)
      assert.equal(Number(q.get('end')), cutoff)
      if (url.pathname === '/v2/positions')
        return Response.json(
          page(
            q.get('status') === 'CLOSED' && !rerun
              ? [{ ...position(who, cutoff - 2), total_size: 8000, avg_price: 0.75 }]
              : [],
          ),
        )
      assert.equal(url.pathname, '/v2/activity')
      assert.equal(q.get('side'), 'BUY')
      assert.equal(q.get('type'), 'TRADE')
      assert.equal(q.get('sort_by'), 'TIMESTAMP')
      return Response.json(activityPage(q.get('sort_direction') === 'ASC', q.get('cursor')))
    },
  })
}
function twoPages(forward, cursor) {
  const rows = forward ? [...orders].reverse() : orders
  return cursor ? page(rows.slice(1)) : page(rows.slice(0, 1), 'continue')
}
test('R9: two complete opposite walks, exact boundary micros and later position changes', async () => {
  const stats = await periodStats(source(twoPages), owner, 'day', end + 1750)
  const again = await periodStats(source(twoPages, owner, end, true), owner, 'day', end + 1750)
  const net = 19200002 - 4910199
  assert.equal(stats.pnl, net / 1e6)
  assert.equal(stats.cost, 30.127791)
  assert.equal(stats.roi, net / 30127791)
  assert.deepEqual(stats.proof, again.proof)
  assert.equal(stats.cost, again.cost)
  assert.equal(stats.roi, again.roi)
  assert.equal(stats.count, 1)
  assert.equal(again.count, 0)
  assert.equal(stats.proof.verifiedPages, 2)
  assert.equal(stats.proof.buyCount, 3)
  assert.deepEqual(
    stats.proof.pages.map((p) => [p.count, p.amount]),
    [
      [1, 10026789],
      [2, 20101002],
    ],
  )
  for (const { digest } of stats.proof.pages) assert.match(digest, /^[a-f0-9]{64}$/)
  assert.ok(!JSON.stringify(stats.proof).includes(owner))
})
test('R10: never assign a rank with an incomplete, conflicting or unowned buy tape', async () => {
  const badRow = (changes) => () => page([{ ...orders[0], ...changes }])
  const invalid = [
    badRow({ proxy_wallet: user(291) }),
    badRow({ price: 0 }),
    badRow({ price: 2 }),
    badRow({ timestamp: start }),
    badRow({ timestamp: end + 1 }),
    badRow({ size: 0 }),
    badRow({ type: 'SPLIT' }),
    badRow({ side: 'SELL' }),
    badRow({ transaction_hash: 'not-verified' }),
    ...[null, undefined, -1, 0, 0.0000001, 1.2345678, Number.MAX_VALUE, '10'].map((usdc_size) =>
      badRow({ usdc_size }),
    ),
    () => page([]),
    () => page([orders[0], orders[0]]),
    () => page([...orders].reverse()),
    () => ({ data: [orders[0]], pagination: { has_more: true, next_cursor: null } }),
    () => ({ data: [orders[0]], pagination: { next_cursor: null } }),
    () => ({ data: [orders[0]], pagination: { has_more: false, next_cursor: 'extra' } }),
    () => ({ data: orders, pagination: { has_more: false, next_cursor: null, limit: 1 } }),
    (_, cursor) => (cursor ? page([]) : page([orders[0]], 'next')),
    (_, cursor) => page([cursor ? orders[1] : orders[0]], 'next'),
    (_, cursor) => page([activity(owner, end - Number(cursor))], String(Number(cursor) + 1)),
    (asc, c) => (asc && c ? page([orders[0]]) : twoPages(asc, c)),
    (asc) => page([asc ? { ...orders[0], usdc_size: 10.026788 } : orders[0]]),
    (asc) => page([asc ? { ...orders[0], transaction_hash: hash(977) } : orders[0]]),
    (asc) =>
      page(
        asc
          ? [orders[2], { ...orders[1], usdc_size: 10.001002 }, { ...orders[0], usdc_size: 10.026788 }]
          : orders,
      ),
    (asc) => page(asc ? [orders[2], orders[1], orders[1]] : orders),
  ]
  for (const [i, loader] of invalid.entries()) {
    const data = await periodStats(source(loader), owner, 'day', end)
    assert.ok(data.reason, 'scenario ' + i)
    assert.equal(data.cost, undefined)
    assert.equal(data.roi, undefined)
    assert.equal(data.proof, undefined)
  }
})

test('R11: immutable replay uses no upstream reads, rejects corruption, cross-window and expired ids', async (t) => {
  let now = end + 500
  t.mock.method(Date, 'now', () => now * 1000)
  const { discover } = await import('../../src/features/leaderboard/api.ts')
  const db = openStore(':memory:')
  t.after(() => db.close())
  let requests = 0,
    missing = 0
  intercept(t, (url) => {
    requests++
    const who = url.searchParams.get('user')
    const at = Math.floor(now / 3600) * 3600
    if (url.pathname === '/v2/leaderboard')
      return page([1, 2, 3].map((n) => ({ rank: n, user_id: user(n), pnl: 10, user_name: 'Sample' })))
    if (url.pathname === '/v2/positions') return page([])
    if (url.pathname === '/v2/activity') {
      const next = { ...activity(who, at - 30), usdc_size: who === user(1) ? 9.11111 : 10.123456 }
      if (who === user(3)) {
        missing++
        delete next.usdc_size
      }
      return page([next])
    }
    if (url.pathname === '/v2/user-pnl')
      return history(who, [
        [at - 86400, 1],
        [at, who === user(1) ? 20 : at === end ? 21 : 40],
      ])
  })
  function get(id = '', period = 'day', action = 'board') {
    return discover(
      new Request(
        'http://localhost/api/v4/discover/?source=wallet&action=' +
          action +
          '&window=' +
          period +
          (id ? '&snapshot=' + id : ''),
        { headers: { 'x-oddsflock': 'discover' } },
      ),
      { db },
    )
  }
  const first = await (await get()).json()
  assert.equal(first.formula, 'buys-v1')
  assert.equal(first.sample, 3)
  assert.deepEqual(first.excluded, { 买入金额缺失: 1 })
  assert.deepEqual(
    first.rows.map((r) => [r.rank, r.roiRank, r.cost, r.pnl]),
    [
      [1, 2, 10.123456, 20],
      [2, 1, 9.11111, 19],
    ],
  )
  assert.equal(missing, 1)
  assert.match(first.snapshot, /^[a-f0-9]{64}$/)
  const id = first.snapshot
  now += 3600
  const second = await (await get()).json()
  assert.notEqual(second.snapshot, id)
  assert.equal(second.rows[0].roiRank, 1)
  const calls = requests
  const reply = await get(id)
  assert.equal(reply.headers.get('X-Cache-Status'), 'archived')
  const played = await reply.json()
  assert.deepEqual(played, { ...first, stale: true })
  for (const r of played.rows) {
    const p = r.proof
    assert.equal(r.pnl, (p.closingMicro - p.openingMicro) / 1e6)
    assert.equal(r.cost, p.pages.reduce((total, page) => total + page.amount, 0) / 1e6)
    assert.equal(r.roi, (p.closingMicro - p.openingMicro) / p.buyMicro)
  }
  assert.equal((await get(id, 'week')).status, 404)
  assert.equal((await get(id, 'day', 'stats')).status, 400)
  assert.equal((await get('bad')).status, 400)
  assert.equal((await get(id + '&snapshot=' + id)).status, 400)
  await db
    .prepare(
      "UPDATE discovery_cache SET payload=replace(payload,'10.123456','10.123400') WHERE cache_key=?",
    )
    .bind('archive:board:wallet:day:' + id)
    .all()
  assert.equal((await get(id)).status, 404)
  for (const invalid of ['null', '{', '[]']) {
    await db
      .prepare('UPDATE discovery_cache SET payload=? WHERE cache_key=?')
      .bind(invalid, 'archive:board:wallet:day:' + id)
      .all()
    assert.equal((await get(id)).status, 404)
  }
  now += 7 * 86400
  assert.equal((await get(second.snapshot)).status, 404)
  assert.equal(requests, calls)
})

test('R12: distinguish rational returns that coincide as floating point numbers and exclude invalid proofs', async () => {
  const { ranked } = await import('../../src/features/leaderboard/snapshots.ts')
  const create = (i, buyMicro) => {
    const closingMicro = buyMicro - 1
    return {
      ...target(i),
      cost: buyMicro / 1e6,
      pnl: closingMicro / 1e6,
      roi: closingMicro / buyMicro,
      proof: {
        start,
        cutoff: end,
        buyMicro,
        buyCount: 1,
        openingMicro: 0,
        closingMicro,
        verifiedPages: 1,
        pages: [{ count: 1, amount: buyMicro, digest: 'a'.repeat(64) }],
      },
    }
  }
  const a = create(1, 500000000000)
  const b = create(2, 500000000001)
  const wrong = create(3, 500000000002)
  wrong.proof.pages[0].amount++
  const bad = create(4, 500000000003)
  delete bad.proof.verifiedPages
  const rankedRows = ranked({
    formula: 'buys-v1',
    sample: 4,
    source: 'wallet',
    total: 4,
    window: 'day',
    cutoff: end,
    at: end,
    rows: [a, b, wrong, bad],
  }).rows
  assert.equal(a.roi, b.roi)
  assert.deepEqual(
    rankedRows.map((r) => [r.address, r.roiRank]),
    [
      [user(2), 1],
      [user(1), 2],
    ],
  )
})

test('R16: exactly 5,000 public buys fit both walks, a 5,001st print invalidates the entire return', async () => {
  const tape = Array.from({ length: 5001 }, (_, i) => ({
    ...activity(owner, end - Math.floor(i / 4)),
    transaction_hash: hash(i + 1),
    usdc_size: (1000000 + (i % 997)) / 1e6,
  }))
  const sum = Number(tape.slice(0, 5000).reduce((s, _, i) => s + 1000000n + BigInt(i % 997), 0n))
  for (const n of [5000, 5001]) {
    let calls = 0
    const reverse = tape.slice(0, n).sort((a, b) => a.timestamp - b.timestamp)
    const read = source((forward, cursor) => {
      calls++
      const offset = Number(cursor || 0)
      const next = offset + 500 < n ? String(offset + 500) : null
      return page((forward ? reverse : tape).slice(offset, Math.min(n, offset + 500)), next)
    })
    const result = await periodStats(read, owner, 'day', end)
    if (n === 5000) {
      assert.equal(result.proof.buyMicro, sum)
      assert.equal(result.proof.buyCount, n)
      assert.equal(result.proof.verifiedPages, 10)
      assert.equal(result.proof.pages.length, 10)
      assert.equal(calls, 20)
    } else {
      assert.equal(calls, 10)
      assert.equal(result.reason, '成交分页未读完')
      assert.equal(result.roi, undefined)
      assert.equal(result.pnl, undefined)
    }
  }
})

test('R17: preserve a one-micro profit difference even when dollar fields round to the same double', async () => {
  const { ranked } = await import('../../src/features/leaderboard/integrity.ts')
  let n = Number.MAX_SAFE_INTEGER
  while (n / 1e6 !== (n - 1) / 1e6 && n > Number.MAX_SAFE_INTEGER - 100) n--
  assert.equal(n / 1e6, (n - 1) / 1e6)
  const row = (i, closingMicro) => ({
    ...target(i),
    cost: 1,
    pnl: closingMicro / 1e6,
    roi: closingMicro / 1e6,
    proof: {
      start,
      cutoff: end,
      buyMicro: 1e6,
      buyCount: 1,
      openingMicro: 0,
      closingMicro,
      verifiedPages: 1,
      pages: [{ count: 1, amount: 1e6, digest: 'f'.repeat(64) }],
    },
  })
  const b = ranked({
    formula: 'buys-v1',
    source: 'wallet',
    total: 2,
    window: 'day',
    cutoff: end,
    at: end,
    rows: [row(1, n - 1), row(2, n)],
  })
  assert.deepEqual(
    b.rows.map((r) => [r.address, r.rank, r.roiRank]),
    [
      [user(2), 1, 1],
      [user(1), 2, 2],
    ],
  )
})
