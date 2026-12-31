import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { selectTargets, validateTargets } from '../../scripts/mac/targets'
import { incident } from '../../scripts/reconciliation/xtx'
import { addr, id } from './reconciliation-fixture'

const addresses = Array.from({ length: 10 }, (_, i) => addr(i + 1))
const upper = (wallet: string) => '0x' + wallet.slice(2).toUpperCase()
const page = (data: unknown[], next: string | null = null) =>
  Response.json({ data, pagination: { next_cursor: next, has_more: !!next } })
function trade(n: number, at: number, token = n) {
  return {
    type: 'TRADE',
    proxy_wallet: addr(n),
    token_id: String(token),
    condition_id: id(token),
    transaction_hash: id(token + 500),
    timestamp: at - 30,
    size: 10,
    price: 0.5,
    usdc_size: 5,
    side: 'BUY',
  }
}
function book(token: string, at: number) {
  return {
    asset_id: token,
    market: id(Number(token)),
    timestamp: String(at * 1000),
    bids: [{ price: '0.48', size: '10' }],
    asks: [{ price: '0.51', size: '10' }],
  }
}

// Move each case beyond the production reader's in-memory cache and cooldown.
let epoch = 1_800_000_000
function fixture(t: TestContext) {
  const f = {
    at: (epoch += 86400),
    leaderboard: addresses,
    boards: 0,
    visits: [] as number[],
    probes: [] as string[][],
    activity: (n: number, at: number) => page([trade(n, at)]),
    depth: (tokens: string[], at: number) => Response.json(tokens.map((v) => book(v, at))),
  }
  t.mock.method(Date, 'now', () => f.at * 1000)
  t.mock.method(console, 'warn', () => {})
  const unexpected: unknown[] = []
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init: RequestInit) => {
    try {
      const url = new URL(input instanceof Request ? input.url : input)
      assert.equal(init.credentials, 'omit')
      assert.equal(init.redirect, 'manual')
      if (url.href === 'https://clob.polymarket.com/books') {
        assert.equal(init.method, 'POST')
        const query: { token_id: string }[] = JSON.parse(String(init.body))
        const tokens = query.map((item) => item.token_id)
        assert.deepEqual(
          query,
          tokens.map((token_id) => ({ token_id })),
        )
        assert.equal(new Set(tokens).size, tokens.length)
        assert(tokens.length > 0 && tokens.length <= 25)
        f.probes.push(tokens)
        return f.depth(tokens, f.at)
      }
      assert.equal(url.origin, 'https://data-api.polymarket.com')
      assert.equal(init.method, 'GET')
      const q = url.searchParams
      if (url.pathname === '/v2/leaderboard') {
        assert.equal(q.get('time_period'), 'day')
        f.boards++
        return Response.json({
          data: f.leaderboard.map((user_id, i) => ({ user_id, rank: i + 1, pnl: 0 })),
        })
      }
      assert.equal(url.pathname, '/v2/activity')
      assert.equal(q.get('type'), 'TRADE')
      assert.equal(q.get('start'), String(f.at - 1799))
      assert.equal(q.get('end'), String(f.at))
      assert.equal(q.get('limit'), '100')
      assert(!q.has('cursor'))
      const n = Number(q.get('user'))
      f.visits.push(n)
      return f.activity(n, f.at)
    } catch (error) {
      unexpected.push(error)
      throw error
    }
  })
  t.after(() => assert.deepEqual(unexpected, []))
  return f
}

test('requires ten unique nonzero public EVM addresses and excludes the incident wallet', () => {
  assert.deepEqual(validateTargets(addresses.map(upper)), addresses)
  assert.throws(() => validateTargets(addresses.slice(1)), /MAC_TARGET_COUNT/)
  assert.throws(() => validateTargets([addr(0), ...addresses.slice(1)]), /MAC_TARGET_ADDRESS/)
  assert.throws(() => validateTargets([null, ...addresses.slice(1)]), /MAC_TARGET_ADDRESS/)
  assert.throws(() => validateTargets([upper(addr(10)), ...addresses.slice(1)]), /MAC_TARGET_DUPLICATE/)
  assert.throws(
    () => validateTargets([upper(incident.wallet), ...addresses.slice(1)]),
    /MAC_TARGET_INCIDENT/,
  )
})

test('explicit targets keep order, allow two silent controls and share one bounded public book read', async (t) => {
  const f = fixture(t)
  f.activity = (n, at) => page(n > 8 ? [] : Array.from({ length: 5 }, (_, i) => trade(n, at, n + i * 10)))
  const targets = addresses.toReversed()
  const result = await selectTargets(targets.map(upper))
  assert.equal(result.source, 'explicit')
  assert.equal(result.checkedAt, f.at)
  assert.deepEqual(result.targets, targets)
  assert.equal(f.boards, 0)
  assert.deepEqual(f.visits, targets.map(Number))
  assert.deepEqual(result.samples[0], { wallet: addr(10), trades: 0, buys: 0, latest: null })
  assert.deepEqual(result.samples[2], { wallet: addr(8), trades: 5, buys: 5, latest: f.at - 30 })
  assert.equal(f.probes.length, 1)
  assert.equal(f.probes[0].length, 25)
  assert.deepEqual(f.probes[0].slice(0, 8), ['8', '7', '6', '5', '4', '3', '2', '1'])
})

test('day selection skips the incident, dense, ambiguous and incomplete feeds and diversifies markets', async (t) => {
  const f = fixture(t)
  f.leaderboard = [incident.wallet, ...Array.from({ length: 20 }, (_, i) => addr(i + 1))]
  f.activity = (n, at) => {
    const row = trade(n, at)
    if (n === 1) return page([])
    if (n === 2) return page([{ ...row, side: 'SELL' }])
    if (n === 3) return page([row], 'more')
    if (n === 4) return page(Array.from({ length: 81 }, (_, i) => trade(n, at, i + 1)))
    if (n === 5) return page([row, row])
    if (n === 6) return page([{ ...row, condition_id: '0x03' + '1'.repeat(60) }])
    if (n === 8) return page([{ ...row, condition_id: id(7) }])
    return page([row])
  }
  const result = await selectTargets()
  assert.equal(result.source, 'wallets-day')
  assert.equal(f.boards, 1)
  assert.deepEqual(
    f.visits,
    Array.from({ length: 17 }, (_, i) => i + 1),
  )
  assert.deepEqual(result.targets, [addr(7), ...Array.from({ length: 9 }, (_, i) => addr(i + 9))])
  assert.equal(f.probes.length, 1)
  assert(!f.probes[0].includes('8'))
})

test('unsuitable explicit wallets and transport errors never become successful empty observations', async (t) => {
  const f = fixture(t)
  const cases: [typeof f.activity, string][] = [
    [(n, at) => page([trade(n, at)], 'more'), 'INCOMPLETE'],
    [(n, at) => page([trade(n, at), trade(n, at)]), 'AMBIGUOUS'],
    [(n, at) => page([trade(n + 1, at)]), 'AMBIGUOUS'],
    [(n, at) => page(Array.from({ length: 81 }, (_, i) => trade(n, at, i + 1))), 'DENSE'],
    [(n, at) => page(n <= 3 ? [] : [trade(n, at)]), 'SILENT'],
    [(n, at) => page([{ ...trade(n, at), side: 'SELL' }]), 'NO_BUY'],
    [() => new Response('', { status: 503 }), 'ACTIVITY'],
    [
      () => {
        f.at += 121
        return page([])
      },
      'TIMEOUT',
    ],
  ]
  for (const [activity, code] of cases) {
    f.at += 3600
    f.activity = activity
    await assert.rejects(selectTargets(addresses), { message: 'MAC_TARGET_' + code })
  }
  assert.equal(f.probes.length, 0)
})

test('CLOB readiness requires a fresh matching noncrossed book with valid levels on both sides', async (t) => {
  const f = fixture(t)
  f.depth = (_, at) =>
    Response.json([
      book('1', at - 121),
      { ...book('2', at), asks: [] },
      { ...book('3', at), bids: [{ price: '0.52', size: '5' }] },
      { ...book('4', at), asks: [{ price: '0.5', size: 'invalid' }] },
      { ...book('5', at), market: id(100) },
      book('6', at),
      book('6', at),
      book('9999', at),
    ])
  await assert.rejects(selectTargets(addresses), /MAC_TARGET_BOOK/)
  f.depth = (_, at) => Response.json([book('1', at - 120)])
  assert.equal((await selectTargets(addresses)).targets.length, 10)
})

test('automatic discovery stops at the request budget without inventing target wallets', async (t) => {
  const f = fixture(t)
  f.leaderboard = Array.from({ length: 100 }, (_, i) => addr(i + 1))
  f.activity = () => page([])
  await assert.rejects(selectTargets(), /MAC_TARGET_INSUFFICIENT/)
  assert.equal(f.visits.length, 80)
  assert.equal(f.probes.length, 0)
})

test('conflicting markets for the same buy token are rejected outside the book request as well', async (t) => {
  const f = fixture(t)
  f.activity = (n, at) =>
    page([
      ...Array.from({ length: 3 }, (_, i) => trade(n, at, n + i * 10)),
      { ...trade(n, at, 999), condition_id: id(n) },
    ])
  await assert.rejects(selectTargets(addresses), /MAC_TARGET_AMBIGUOUS/)
  assert.equal(f.probes.length, 0)
})

test('a 429 stops selection and disallows subsequent cached reads for the same window', async (t) => {
  const f = fixture(t)
  f.activity = () => new Response('', { status: 429, headers: { 'retry-after': '60' } })
  await assert.rejects(selectTargets(), /MAC_TARGET_COOLDOWN/)
  await assert.rejects(selectTargets(), /MAC_TARGET_COOLDOWN/)
  assert.equal(f.visits.length, 1)
  assert.equal(f.boards, 1)
  assert.equal(f.probes.length, 0)
})
