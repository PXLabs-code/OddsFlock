// Isolated transport checks. Nothing here is a production observation.
import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import { assertLedger, blankAccount, type Account } from '@/features/copy-trading/engine'
import { getActivityInventory } from '@/features/copy-trading/activity-inventory'
import type { FinalSale } from '@/features/copy-trading/closed-inventory'
import { saveBacklog } from '@/features/copy-trading/backlog'
import { createScanBatch, marketQuotes, scan, type ScanTrace } from '@/features/copy-trading/execution'
import { TraceBatch } from '@/features/copy-trading/scan-trace'
import { defaults, key } from '@/types/model'
import { addr, end, id } from './reconciliation-fixture'

const first = addr(101)
const market = id(150)
const cursor = 'private-cursor&=?'
const trade = (user: string, timestamp = end - 10) => ({
  proxy_wallet: user,
  type: 'TRADE',
  transaction_hash: id(timestamp),
  condition_id: market,
  token_id: '123',
  size: 10,
  price: 0.5,
  side: 'SELL',
  timestamp,
})
const position = (token = '123') => ({
  proxy_wallet: first,
  condition_id: market,
  token_id: token,
  current_size: 30,
  status: 'OPEN',
})
const sales = () =>
  new Map([
    ['123', { condition: market, at: end - 10, size: 10e6 }],
    ['456', { condition: id(151), at: end - 20, size: 20e6 }],
  ])
const page = (data: unknown[], next: string | null = null) =>
  Response.json({ data, pagination: { next_cursor: next, has_more: next !== null } })
const depth = (asset_id: string, timestamp = end) => ({
  asset_id,
  timestamp,
  bids: [{ size: '10', price: '0.5' }],
  asks: [{ size: '10', price: '0.6' }],
})
const assets = (init: RequestInit) =>
  (JSON.parse(String(init.body)) as { token_id: string }[]).map((r) => r.token_id)

function account(since: number): Account {
  const target = { address: first, name: 'private-name', source: 'wallet' as const }
  return {
    ...blankAccount(),
    capital: 1000e6,
    cash: 980e6,
    limit: 500e6,
    plans: [
      {
        activityVersion: 'public-activity-v1',
        target,
        since,
        checked: since,
        paused: false,
        rules: { ...defaults('wallet'), take: 0, stop: 0, limit: 500 },
        seen: [],
        bursts: {},
      },
    ],
    lots: [
      {
        target: key(target),
        asset: '123',
        market,
        title: 'Local',
        outcome: 'Yes',
        shares: 40e6,
        cost: 20e6,
        bid: null,
        marked: end - 60,
      },
    ],
  }
}

// PublicReads captures the real clock at construction. Keep successful
// cache-only test windows just ahead of its response timestamps.
const realNow = Date.now
let now: number
beforeEach((t) => {
  if (!('mock' in t)) throw Error('Expected a test context')
  now = end
  t.mock.method(Date, 'now', () => now * 1000)
  t.mock.method(console, 'warn', () => {})
  t.mock.method(globalThis, 'fetch', async () => {
    throw Error('UNEXPECTED_REQUEST')
  })
})

test('ten staggered scans share public reads, never mutable balances, depth, watermarks or receipts', async (t) => {
  const calls: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    calls.push(url)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.cache, 'no-store')
    if (url.pathname === '/v2/activity') return page([trade(first), trade(first, end - 230)])
    if (url.pathname === '/v2/positions') return page([position()])
    if (url.pathname === '/books') return Response.json([depth('123')])
    throw Error('UNEXPECTED_REQUEST')
  })
  const reads = createScanBatch()
  const users = Array.from({ length: 10 }, (_, i) => account(end - 30 - 10 * i))
  now += 3
  const result = await Promise.all(
    users.map(async (user) => {
      const traces: ScanTrace[] = []
      const entries = await scan(user, undefined, undefined, undefined, [], traces, reads)
      return { entries, trace: traces[0] }
    }),
  )
  for (const [i, { entries, trace }] of result.entries()) {
    assert.equal(entries.length, 1)
    assert.equal(entries[0].shares, 10e6)
    assert.equal(entries[0].sourceBefore, 40e6)
    assert.equal(users[i].lots[0].shares, 30e6)
    assert.equal(users[i].plans[0].checked, end)
    assert.equal(trace.coverageStart, end - 30 - 10 * i)
    assert.equal(trace.cutoff, end)
    assert.equal(trace.newRows, 1)
    assert.equal(trace.sourceRows, 1)
    assert.equal(trace.inventoryPages, 1)
    assert.equal(trace.events[0].result, 'FOLLOW_SELL')
    assertLedger(users[i])
  }
  assert.deepEqual(
    calls.map((u) => u.pathname),
    ['/v2/activity', '/v2/positions', '/books'],
  )
  assert.equal(calls[0].searchParams.get('end'), String(end))
  assert.equal(calls[0].searchParams.get('start'), String(end - 300))
  const stats = reads.stats()
  for (const group of Object.values(stats)) {
    assert.deepEqual(group, { requests: 1, shared: 9, sharedOk: 9, expired: 0, failed: 0 })
  }
  stats.activity.shared = 999
  assert.equal(reads.stats().activity.shared, 9)
  assert.deepEqual(await scan(users[0], undefined, undefined, undefined, [], undefined, reads), [])
  assert.equal(users[0].lots[0].shares, 30e6)
  assert.doesNotMatch(JSON.stringify(reads.stats()), /0x|private/)
})

test('ten long backlogs share a single terminal read and keep each inclusive overlap and ledger', async (t) => {
  const reads = createScanBatch()
  const starts: number[] = []
  const oldest = end - 3600
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/v2/activity') {
      const start = Number(url.searchParams.get('start'))
      starts.push(start)
      return page([trade(first), trade(first, oldest + 50)].filter((r) => r.timestamp >= start))
    }
    if (url.pathname === '/v2/positions') return page([position()])
    if (url.pathname === '/books') return Response.json([depth('123')])
    throw Error('UNEXPECTED_REQUEST')
  })
  const users = Array.from({ length: 10 }, (_, i) => {
    const user = account(oldest - 500)
    user.plans[0].checked = oldest + 120 + i * 10
    return user
  })
  const results = await Promise.all(
    users.map(async (user) => {
      const traces: ScanTrace[] = []
      const entries = await scan(user, undefined, undefined, undefined, [], traces, reads)
      return { entries, trace: traces[0] }
    }),
  )
  assert.deepEqual(starts, [oldest])
  for (const [i, { trace, entries }] of results.entries()) {
    assert.equal(trace.status, 'SCANNED')
    assert.equal(trace.coverageStart, oldest + i * 10)
    assert.equal(trace.cutoff, end)
    assert.equal(trace.sourceRows, i <= 5 ? 2 : 1)
    assert.equal(trace.newRows, trace.sourceRows)
    assert.equal(entries[0].sourceAt, i <= 5 ? oldest + 50 : end - 10)
    assert.equal(users[i].plans[0].checked, end)
    assertLedger(users[i])
  }
  assert.deepEqual(reads.stats().activity, { requests: 1, shared: 9, sharedOk: 9, expired: 0, failed: 0 })
})

test('long reads isolate wallets, cutoff, cursor, batch and opt-out; derived pages cannot renew a slot', async (t) => {
  const user = addr(701)
  const reads = createScanBatch()
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const query = new URL(input).searchParams
    return page([trade(query.get('user')!, end - 10)])
  })
  const seed = await reads.activity(user, '', end - 3600, end)
  seed.rows[0].title = 'mutable'
  await reads.activity(user, '', end - 3700, end)
  now += 14
  const subset = await reads.activity(user, '', end - 3400, end)
  assert.notEqual(subset.rows[0].title, 'mutable')
  assert.equal(subset.at, seed.at)
  await reads.activity(addr(702), '', end - 3400, end)
  await reads.activity(user, cursor, end - 3400, end)
  await reads.activity(user, '', end - 3400, end - 1)
  await reads.activity(user, '', end - 3300, end - 1)
  assert.equal(reads.stats().activity.requests, 6)
  const isolated = createScanBatch(false)
  await isolated.activity(user, '', end - 3600, now)
  await isolated.activity(user, '', end - 3400, now)
  assert.equal(isolated.stats().activity.shared, 0)
  now++
  await reads.activity(user, '', end - 3250, end)
  assert.equal(reads.stats().activity.requests, 7)
  assert.equal(reads.stats().activity.sharedOk, 1)
})

test('an evicted long page cannot supply a projection or be retained in a second cache', async (t) => {
  const reads = createScanBatch()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return page([])
  })
  for (let i = 0; i < 17; i++) await reads.activity(addr(710 + i), '', end - 4000, end)
  await reads.activity(addr(726), '', end - 3900, end)
  assert.equal(calls, 17)
  await reads.activity(addr(710), '', end - 3900, end)
  assert.equal(calls, 18)
  assert.equal(reads.stats().activity.sharedOk, 1)
})

test('ambiguous, paginated and failed wider reads never supply or fail a narrower backlog', async (t) => {
  const reads = createScanBatch()
  const broad = end - 1800
  const narrow = end - 1200
  const calls: number[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const query = new URL(input).searchParams
    const wallet = query.get('user')!
    const start = Number(query.get('start'))
    calls.push(start)
    if (start === narrow) return page([trade(wallet)])
    if (wallet === addr(731)) return page([trade(wallet)], cursor)
    if (wallet === addr(732)) return new Response(null, { status: 503 })
    return page([trade(wallet), trade(wallet, broad), trade(wallet, broad)])
  })
  for (const wallet of [addr(730), addr(731), addr(732)]) {
    const [wide, exact] = await Promise.allSettled([
      reads.activity(wallet, '', broad, end),
      reads.activity(wallet, '', narrow, end),
    ])
    assert.equal(wide.status, wallet === addr(732) ? 'rejected' : 'fulfilled')
    assert.equal(exact.status, 'fulfilled')
    assert.equal(exact.value.rows.length, 1)
    assert.equal(exact.value.next, null)
  }
  assert.deepEqual(calls, [broad, narrow, broad, narrow, broad, narrow])
  assert.equal(reads.stats().activity.sharedOk, 0)
  assert.equal(reads.stats().activity.failed, 1)
})

test('a stalled wider read cannot hold up a narrower read or cancel its own caller', async (t) => {
  const reads = createScanBatch()
  const gate = Promise.withResolvers<Response>()
  const wallet = addr(733)
  const calls: number[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const start = Number(new URL(input).searchParams.get('start'))
    calls.push(start)
    return start === end - 900 ? gate.promise : page([trade(wallet)])
  })
  const pending = reads.activity(wallet, '', end - 900, end)
  try {
    const narrow = await reads.activity(wallet, '', end - 800, end)
    assert.equal(narrow.rows.length, 1)
    assert.deepEqual(calls, [end - 900, end - 800])
  } finally {
    gate.resolve(page([]))
    assert.equal((await pending).rows.length, 0)
  }
})

test('only terminal wide pages are projected and each narrower window keeps its own inclusive boundary', async (t) => {
  const calls: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    calls.push(url)
    const user = url.searchParams.get('user')!
    return page([trade(user), trade(user, end - 50), trade(user, end - 50)])
  })
  const reads = createScanBatch()
  const a = await reads.activity(addr(102), '', end - 50, end)
  assert.deepEqual(
    a.rows.map((r) => r.at),
    [end - 10, end - 50, end - 50],
  )
  assert.equal(a.rows[1].ambiguous, true)
  a.rows[0].asset = 'mutated'
  const b = await reads.activity(addr(102), '', end - 49, end)
  assert.equal(b.rows.length, 1)
  assert.equal(b.rows[0].asset, undefined)
  assert.equal(b.at, a.at)
  await reads.activity(addr(103), '', end - 49, end)
  await reads.activity(addr(102), '', end - 80, end - 1)
  await reads.activity(addr(102), '', end - 301, end)
  assert.deepEqual(
    calls.map((u) => [
      u.searchParams.get('user'),
      Number(u.searchParams.get('start')),
      Number(u.searchParams.get('end')),
    ]),
    [
      [addr(102), end - 300, end],
      [addr(103), end - 300, end],
      [addr(102), end - 80, end - 1],
      [addr(102), end - 301, end],
    ],
  )
})

test('a paginated wide read falls back to exact ranges after each independent checkpoint', async (t) => {
  const user = addr(104)
  const calls: [number, string | null][] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const p = new URL(input).searchParams
    const start = Number(p.get('start'))
    calls.push([start, p.get('cursor')])
    return p.has('cursor')
      ? page([trade(user, end - 11)])
      : page([trade(user)], start === end - 300 ? 'wrong-cursor' : cursor)
  })
  const reads = createScanBatch()
  const [bad, good] = await Promise.allSettled([
    reads.activity(user, '', end - 50, end, async () => {
      throw Error('LEASE_LOST')
    }),
    reads.activity(user, '', end - 60, end),
  ])
  assert.equal(bad.status, 'rejected')
  assert.equal(good.status, 'fulfilled')
  assert.equal(good.value.next, cursor)
  await reads.activity(user, cursor, end - 60, end)
  await reads.activity(user, cursor, end - 50, end)
  assert.deepEqual(calls, [
    [end - 300, null],
    [end - 60, null],
    [end - 60, cursor],
    [end - 50, cursor],
  ])
  assert.equal(reads.stats().activity.failed, 0)
})

test('ready activity projects only complete in-tick observations and never refreshes or mutates them', async (t) => {
  const tick = (now = Math.floor(realNow() / 1000) + 2)
  const user = addr(801)
  const reads = createScanBatch()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return page([trade(user, tick - 10), trade(user, tick - 50)])
  })
  const seed = await reads.activity(user, '', tick - 500, tick)
  assert.equal(seed.missing, true) // no quotes requested
  seed.rows[0].title = 'changed'
  const exact = reads.readyActivity(user, tick - 500, tick)!
  assert.notEqual(exact.rows[0].title, 'changed')
  assert.equal(exact.rows.length, 2)
  exact.rows[0].asset = 'changed'
  for (const start of [tick - 501, tick + 1, NaN, tick - 1.5])
    assert.equal(reads.readyActivity(user, start, tick), undefined)
  assert.equal(reads.readyActivity(addr(802), tick - 40, tick), undefined)
  assert.equal(reads.readyActivity(user, tick - 40, tick - 1), undefined)
  assert.equal(createScanBatch().readyActivity(user, tick - 40, tick), undefined)
  now = tick - 1
  assert.equal(reads.readyActivity(user, tick - 40, tick), undefined)
  now = seed.at + 14
  const narrower = reads.readyActivity(user, tick - 10, tick)!
  assert.equal(narrower.at, seed.at)
  assert.equal(narrower.rows.length, 1)
  assert.equal(narrower.rows[0].asset, undefined)
  now++
  assert.equal(reads.readyActivity(user, tick - 10, tick), undefined)
  now = tick + 15
  assert.equal(reads.readyActivity(user, tick - 10, tick), undefined)
  assert.equal(calls, 1)
  assert.deepEqual(reads.stats().activity, { requests: 1, shared: 2, sharedOk: 2, expired: 0, failed: 0 })
})

test('ready activity neither waits for a stalled read nor resurrects an evicted slot', async (t) => {
  const tick = (now = Math.floor(realNow() / 1000) + 2)
  const reads = createScanBatch()
  const gate = Promise.withResolvers<Response>()
  const user = addr(811)
  const start = tick - 90
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return calls === 1 ? gate.promise : page([])
  })
  const pending = reads.activity(user, '', start, tick)
  try {
    assert.equal(reads.readyActivity(user, start, tick), undefined)
    for (let i = 0; i < 16; i++) await reads.activity(addr(812 + i), '', start, tick)
    assert.equal(reads.readyActivity(user, start, tick), undefined)
    await reads.activity(addr(828), '', start, tick)
    assert.equal(reads.readyActivity(addr(812), start, tick), undefined)
  } finally {
    gate.resolve(page([trade(user, tick - 10)]))
    assert.equal((await pending).rows.length, 1)
  }
  assert.equal(reads.readyActivity(user, start, tick), undefined)
  assert.deepEqual(reads.readyActivity(addr(828), start, tick)?.rows, [])
  assert.equal(calls, 18)
  assert.equal(reads.stats().activity.sharedOk, 1)
})

test('ready activity excludes ambiguous, paginated, cursor, failed, future and opted-out reads', async (t) => {
  const tick = (now = Math.floor(realNow() / 1000) + 2)
  const reads = createScanBatch()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    calls++
    const user = new URL(input).searchParams.get('user')!
    if (user === addr(831))
      return page([trade(user, tick - 10), trade(user, tick - 20), trade(user, tick - 20)])
    if (user === addr(832)) return page([trade(user, tick - 10)], cursor)
    if (user === addr(833)) return new Response(null, { status: 503 })
    return page([])
  })
  const start = tick - 600
  await reads.activity(addr(831), '', start, tick)
  await reads.activity(addr(832), '', start, tick)
  await assert.rejects(reads.activity(addr(833), '', start, tick))
  await reads.activity(addr(834), cursor, start, tick)
  await reads.activity(addr(835), '', start, tick - 1)
  for (let i = 831; i <= 835; i++) {
    assert.equal(reads.readyActivity(addr(i), start, tick), undefined)
    assert.equal(reads.readyActivity(addr(i), tick - 10, tick), undefined)
  }
  assert.deepEqual(reads.stats().activity, { requests: 5, shared: 0, sharedOk: 0, expired: 0, failed: 1 })
  const isolated = createScanBatch(false)
  await isolated.activity(addr(836), '', start, tick)
  assert.equal(isolated.readyActivity(addr(836), start, tick), undefined)
  now = tick - 120
  const delayed = createScanBatch()
  const future = await delayed.activity(addr(837), '', start, now)
  assert.ok(future.at > now)
  assert.equal(delayed.readyActivity(addr(837), start, now), undefined)
  now = future.at
  assert.equal(delayed.readyActivity(addr(837), start, delayed.cutoff), undefined)
  assert.equal(calls, 7)
})

test('inventory is scoped to cutoff and filter, with per-walk checkpoints and token binding', async (t) => {
  const requests: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    requests.push(url)
    return url.searchParams.has('cursor') ? page([position('124')]) : page([position()], cursor)
  })
  const reads = createScanBatch()
  const scope = new Map([
    ['123', market],
    ['456', id(151)],
  ])
  const swapped = new Map([
    ['123', id(151)],
    ['456', market],
  ])
  const read = (cutoff: number, filter?: Map<string, string>, check?: () => Promise<void>) =>
    getActivityInventory(first, check, undefined, filter, reads.inventory(cutoff))
  let checkpoints = 0
  const [a, b] = await Promise.allSettled([
    read(end, scope, async () => {
      if (++checkpoints === 2) throw Error('LEASE_LOST')
    }),
    read(end, scope),
  ])
  assert.equal(a.status, 'rejected')
  assert.equal(b.status, 'fulfilled')
  assert.equal(b.value.size, 2)
  b.value.set('123', 1)
  assert.equal((await read(end, scope)).get('123'), 30e6)
  await assert.rejects(read(end, swapped), /INVENTORY/)
  assert.equal(requests.length, 2)
  await read(end - 1, scope)
  await read(end)
  assert.equal(requests.length, 6)
  assert.equal(requests[4].searchParams.has('condition'), false)
  now += 16
  await read(end, scope)
  assert.equal(requests.length, 8)
  assert.equal(reads.stats().inventory.expired, 1)
})

test('CLOSED confirmations share the unfiltered window and bind each transaction', async (t) => {
  const sample = trade(first)
  const sales = new Map([
    ['123', { condition: market, hash: sample.transaction_hash, at: sample.timestamp, size: 10e6 }],
  ])
  const reads = createScanBatch()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    calls++
    const { searchParams: p, pathname } = new URL(input)
    assert.equal(pathname, '/v2/activity')
    assert.equal(p.has('type') || p.has('condition'), false)
    assert.equal(p.get('exclude_deposits_withdrawals'), 'false')
    assert.equal(p.get('start'), String(sample.timestamp))
    assert.equal(p.get('end'), String(sample.timestamp))
    return Response.json({ pagination: { has_more: false, next_cursor: null }, data: [sample] })
  })
  const results = await Promise.all(Array.from({ length: 10 }, () => reads.confirm(first, sales)))
  assert.equal(calls, 1)
  results[0].clear()
  assert.equal(results[1].has('123'), true)
  sales.get('123')!.hash = id(6)
  assert.equal((await reads.confirm(first, sales)).size, 0)
  assert.equal(calls, 2)
  assert.equal(reads.stats().activity.sharedOk, 9)
})

test('confirmation keys bind every ordered leg while CLOSED positions share the same last sale', async (t) => {
  const reads = createScanBatch()
  const leg = (at: number) => ({ condition: market, at, size: 10e6, hash: id(at) })
  const input = () =>
    new Map<string, FinalSale>([
      ['123', { ...leg(end - 10), earlier: [leg(end - 30), leg(end - 20)] }],
      ['456', leg(end - 5)],
    ])
  const data = [
    { ...trade(first, end - 5), token_id: '456' },
    trade(first, end - 10),
    trade(first, end - 20),
    trade(first, end - 30),
  ]
  const starts: number[] = []
  let positions = 0
  t.mock.method(globalThis, 'fetch', async (url: string) => {
    const { searchParams: p, pathname } = new URL(url)
    if (pathname === '/v2/positions') {
      positions++
      assert.equal(p.get('status'), 'CLOSED')
      return page([])
    }
    assert.equal(pathname, '/v2/activity')
    assert.equal(p.has('type') || p.has('condition'), false)
    assert.equal(p.get('end'), String(end - 5))
    const from = Number(p.get('start'))
    starts.push(from)
    return page(data.filter((r) => r.timestamp >= from))
  })
  const both = new Set(['123', '456'])
  const original = input()
  const a = reads.confirm(first, original)
  const b = reads.confirm(first, new Map([...input()].reverse()))
  original.get('123')!.earlier![0].hash = id(999)
  original.get('123')!.earlier!.reverse()
  original.clear()
  const [left, right] = await Promise.all([a, b])
  assert.deepEqual(left, both)
  left.clear()
  assert.deepEqual(right, both)
  assert.deepEqual(starts, [end - 30])
  await reads.closed(end, first, input())
  for (const change of [{ hash: id(6) }, { size: 10e6 + 1 }, { at: end - 21 }]) {
    const altered = input()
    Object.assign(altered.get('123')!.earlier![1], change)
    assert.deepEqual(await reads.confirm(first, altered), new Set(['456']))
    await reads.closed(end, first, altered)
  }
  const missing = input()
  missing.get('123')!.earlier!.pop()
  assert.deepEqual(await reads.confirm(first, missing), new Set(['456']))
  const shorter = input()
  shorter.get('123')!.earlier!.shift()
  assert.deepEqual(await reads.confirm(first, shorter), both)
  const single = input()
  delete single.get('123')!.earlier
  assert.deepEqual(await reads.confirm(first, single), both)
  await reads.closed(end, first, single)
  assert.equal(positions, 1)
  assert.deepEqual(await reads.confirm(addr(902), input()), new Set())
  for (const change of ['reverse', 'market', 'empty']) {
    const invalid = input()
    const earlier = invalid.get('123')!.earlier!
    if (change === 'reverse') earlier.reverse()
    if (change === 'market') earlier[0].condition = id(501)
    if (change === 'empty') earlier.length = 0
    await assert.rejects(reads.confirm(first, invalid), /INVENTORY/)
  }
  assert.deepEqual(await reads.confirm(first, input()), both)
  assert.deepEqual(
    starts.map((at) => end - at),
    [30, 30, 30, 30, 30, 20, 10, 30],
  )
  assert.deepEqual(reads.stats().activity, { requests: 8, shared: 2, sharedOk: 2, expired: 0, failed: 0 })
})

test('ten CLOSED callers share only validated zero and positive projections, never mutable evidence', async (t) => {
  const reads = createScanBatch()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    return page(
      [...sales()].map(([token, sale]) => ({
        proxy_wallet: first,
        token_id: token,
        condition_id: sale.condition,
        status: 'CLOSED',
        first_entry_at: end - 60,
        last_event_at: sale.at,
        current_size: token === '123' ? 0 : 0.000001,
        total_size: 30,
        redeemable: false,
        title: 'private-fixture-title',
      })),
    )
  })
  const original = sales()
  const a = reads.closed(end, first, original)
  original.get('123')!.size = 99e6
  original.clear()
  const responses = await Promise.all([
    a,
    ...Array.from({ length: 9 }, () => reads.closed(end, first, new Map([...sales()].reverse()))),
  ])
  const expected = new Map([
    ['123', { remaining: 0, firstAt: end - 60, lastAt: end - 10 }],
    ['456', { remaining: 1, firstAt: end - 60, lastAt: end - 20 }],
  ])
  for (const value of responses) assert.deepEqual(value, expected)
  responses[0].get('123')!.remaining = 55
  responses[0].delete('456')
  assert.deepEqual(responses[1], expected)
  assert.deepEqual(await reads.closed(end, first, sales()), expected)
  assert.equal(calls, 1)
  assert.deepEqual(reads.stats().inventory, {
    requests: 1,
    shared: 10,
    sharedOk: 10,
    expired: 0,
    failed: 0,
  })
})

test('CLOSED keys include scope, wallet, cutoff and every sale field independently of insertion order', async (t) => {
  const urls: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: string, init: RequestInit) => {
    const url = new URL(input)
    urls.push(url)
    assert.equal(init.credentials, 'omit')
    assert.equal(init.cache, 'no-store')
    assert.equal(url.origin, 'https://data-api.polymarket.com')
    assert.equal(url.pathname, '/v2/positions')
    assert.equal(url.searchParams.get('limit'), '1000')
    assert.equal(new Set(url.searchParams.keys()).size, url.searchParams.size)
    return page([])
  })
  const reads = createScanBatch()
  const get = () => reads.closed(end, first, sales())
  await get()
  await reads.closed(end, first, new Map([...sales()].reverse()))
  assert.equal(urls.length, 1)
  assert.equal(urls[0].searchParams.get('status'), 'CLOSED')
  assert.equal(urls[0].searchParams.get('condition'), [market, id(151)].join(','))
  await reads.closed(end, addr(103), sales())
  await reads.closed(end - 1, first, sales())
  for (const change of [{ condition: id(155) }, { at: end - 9 }, { size: 10e6 + 1 }]) {
    const input = sales()
    Object.assign(input.get('123')!, change)
    await reads.closed(end, first, input)
  }
  const input = sales()
  const row = input.get('123')!
  input.delete('123')
  await reads.closed(end, first, input)
  input.set('124', row)
  await reads.closed(end, first, input)
  await createScanBatch().closed(end, first, sales())
  await getActivityInventory(first, undefined, undefined, undefined, reads.inventory(end))
  assert.equal(urls.at(-1)!.searchParams.get('status'), 'OPEN')
  assert.equal(urls.length, 10)
  now += 14
  await get()
  assert.equal(urls.length, 10)
  now++
  await get()
  assert.equal(urls.length, 11)
  assert.deepEqual(reads.stats().inventory, {
    requests: 10,
    shared: 2,
    sharedOk: 2,
    expired: 1,
    failed: 0,
  })
  assert.doesNotMatch(JSON.stringify(reads.stats()), /0x|private/)
})

test('a rejected CLOSED response cannot poison a retry or remove its newer replacement', async (t) => {
  const reads = createScanBatch()
  const get = () => reads.closed(end, first, sales())
  const stalled = Promise.withResolvers<Response>()
  let calls = 0
  t.mock.method(globalThis, 'fetch', async () => {
    calls++
    if (calls === 1) return page([], cursor)
    if (calls === 2) return stalled.promise
    return page([])
  })
  await Promise.all([assert.rejects(get(), /INVENTORY/), assert.rejects(get(), /INVENTORY/)])
  assert.equal(calls, 1)
  const old = assert.rejects(get(), /INVENTORY/)
  now += 15
  assert.equal((await get()).size, 0)
  stalled.resolve(page([], cursor))
  await old
  assert.equal((await get()).size, 0)
  assert.equal(calls, 3)
  assert.deepEqual(reads.stats().inventory, {
    requests: 3,
    shared: 2,
    sharedOk: 1,
    expired: 1,
    failed: 2,
  })
})

test('partially overlapping books share by asset, preserve original quote times and refresh expiry', async (t) => {
  const requests: string[][] = []
  t.mock.method(globalThis, 'fetch', async (_input: string, init: RequestInit) => {
    const ids = assets(init)
    requests.push(ids)
    return Response.json(ids.map((asset) => depth(asset, asset === '2' && now === end ? end - 120 : now)))
  })
  const reads = createScanBatch()
  const get = (ids: string[]) => marketQuotes(ids, undefined, undefined, reads)
  const [a, b] = await Promise.all([get(['1', '2']), get(['2', '3'])])
  a.get('2')!.asks[0].size = 0
  assert.equal(b.get('2')!.asks[0].size, 10e6)
  assert.equal(b.get('2')!.observedAt, end - 120)
  now++
  const c = await get(['1', '2'])
  assert.equal(c.get('1')!.observedAt, end)
  assert.equal(c.get('2')!.observedAt, now)
  assert.equal(reads.stats().books.expired, 1)
  await marketQuotes(['1'], undefined, undefined, createScanBatch())
  assert.deepEqual(requests, [['1', '2'], ['3'], ['2'], ['1']])
})

test('bad levels do not poison other joined assets and settlement preserves a valid condition only', async (t) => {
  const reads = createScanBatch()
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    if (input.endsWith('/books'))
      return Response.json([depth('4'), { ...depth('5'), bids: [{ price: 'bad', size: '1' }] }])
    return Response.json([
      {
        conditionId: market,
        clobTokenIds: '["6","7"]',
        outcomePrices: '["0","1"]',
        closed: true,
        umaResolutionStatus: 'resolved',
      },
    ])
  })
  const [bad, good] = await Promise.allSettled([
    marketQuotes(['4', '5'], undefined, undefined, reads),
    marketQuotes(['4', '6'], undefined, undefined, reads),
  ])
  assert.equal(bad.status, 'rejected')
  assert.equal(good.status, 'fulfilled')
  assert.equal(good.value.get('4')!.observedAt, end)
  assert.equal(good.value.get('6')!.condition, market)
  assert.equal(good.value.get('6')!.payout, 0)
  now += 5
  const cached = await marketQuotes(['6'], undefined, undefined, reads)
  assert.equal(cached.get('6')!.observedAt, end)
})

test('a later activation cannot regress and a delayed checkpoint cannot extend a quote', async (t) => {
  const reads = createScanBatch()
  now = end + 5
  const user = account(end + 1)
  const traces: ScanTrace[] = []
  let fetched = false
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/v2/activity') {
      assert.equal(url.searchParams.get('start'), String(end + 1))
      assert.equal(url.searchParams.get('end'), String(end + 5))
      return page([trade(first, end + 4)])
    }
    if (url.pathname === '/v2/positions') return page([position()])
    fetched = true
    return Response.json([depth('123', now - 120)])
  })
  user.lots[0].marked = end - 200
  const checkpoint = async () => {
    if (fetched) now++
  }
  assert.deepEqual(await scan(user, undefined, checkpoint, undefined, [], traces, reads), [])
  assert.equal(traces[0].cutoff, end + 5)
  assert.equal(traces[0].events[0].book, 'STALE')
  assert.equal(traces[0].reason, 'MISSING_BOOK')
  assert.equal(user.plans[0].checked, end + 1)
  assert.equal(user.lots[0].shares, 40e6)
})

test('legacy and filtered positions keep their own page formats and never mix balances', async (t) => {
  const reads = createScanBatch()
  const users = [account(end - 30), account(end - 30), account(end - 30)]
  delete users[0].plans[0].activityVersion
  delete users[1].plans[0].activityVersion
  const limits: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    if (url.pathname === '/v2/activity') return page([trade(first)])
    if (url.pathname === '/v2/positions') {
      const limit = url.searchParams.get('limit')!
      limits.push(limit)
      return page([{ ...position(), current_size: limit === '250' ? 70 : 30 }])
    }
    return Response.json([depth('123')])
  })
  const results = await Promise.all(
    users.map((user) => scan(user, undefined, undefined, undefined, [], undefined, reads)),
  )
  assert.deepEqual(
    results.map(([entry]) => entry.shares),
    [5e6, 5e6, 10e6],
  )
  assert.deepEqual(limits.sort(), ['1000', '250'])
  assert.equal(reads.stats().inventory.sharedOk, 1)
})

test('a carried cursor never changes end or start and an unpublished order strategy cannot use it', async (t) => {
  const reads = createScanBatch()
  const a = account(end - 70)
  a.cash = a.capital
  a.lots = []
  const plan = a.plans[0]
  plan.backlog = await saveBacklog({
    target: key(plan.target),
    since: plan.since,
    checked: plan.checked,
    until: end - 20,
    cursors: [cursor],
    rows: [],
  })
  const b = structuredClone(a)
  delete b.plans[0].activityVersion
  b.plans[0].signalVersion = 'orders-v1'
  const calls: URL[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    calls.push(new URL(input))
    return page([])
  })
  const traces: ScanTrace[] = []
  await scan(a, undefined, undefined, undefined, [], undefined, reads)
  await scan(b, undefined, undefined, undefined, [], traces, reads)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].searchParams.get('cursor'), cursor)
  assert.equal(calls[0].searchParams.get('start'), String(end - 70))
  assert.equal(calls[0].searchParams.get('end'), String(end - 20))
  assert.equal(plan.checked, end - 20)
  assert.equal(traces[0].reason, 'ORDERS_PENDING')
  assert.equal(b.plans[0].checked, end - 70)
})

test('oversized depth is shared while pending and released before a later scan', async (t) => {
  const reads = createScanBatch()
  let requests = 0
  t.mock.method(globalThis, 'fetch', async () => {
    requests++
    const bids = Array.from({ length: 256 }, (_, i) => ({
      price: ((i + 1) / 1000).toFixed(3),
      size: '5',
    }))
    return Response.json([{ ...depth('301'), bids }])
  })
  const get = () => marketQuotes(['301'], undefined, undefined, reads)
  const [a, b] = await Promise.all([get(), get()])
  assert.equal(a.get('301')!.bids.length, 256)
  assert.equal(b.get('301')!.bids.length, 256)
  assert.equal(requests, 1)
  await get()
  assert.equal(requests, 2)
})

test('a refused read is shared only in flight, with origin-specific cooldown and no successful count', async (t) => {
  const tick = (now = Math.floor(realNow() / 1000) + 2)
  const reads = createScanBatch()
  const urls: string[] = []
  t.mock.method(globalThis, 'fetch', async (input: string) => {
    const url = new URL(input)
    if (url.hostname === 'gamma-api.polymarket.com') return Response.json([])
    if (url.searchParams.get('user') === addr(734)) return page([])
    urls.push(url.pathname)
    return Response.json({}, { status: 429, headers: { 'retry-after': '20' } })
  })
  const traces = [new TraceBatch([], 0), new TraceBatch([], 0)]
  await reads.activity(addr(734), '', tick - 1800, tick)
  await Promise.all(traces.map((trace) => marketQuotes(['8'], undefined, trace, reads)))
  assert.ok(traces.every((trace) => trace.issues.get('8') === 'ERROR'))
  await marketQuotes(['9'], undefined, undefined, reads)
  const read = () => reads.activity(addr(105), '', tick - 100, tick)
  await Promise.all([
    assert.rejects(read(), /UPSTREAM_COOLDOWN/),
    assert.rejects(read(), /UPSTREAM_COOLDOWN/),
  ])
  await assert.rejects(
    getActivityInventory(first, undefined, undefined, undefined, reads.inventory(end)),
    /UPSTREAM_COOLDOWN/,
  )
  await assert.rejects(reads.closed(end, first, sales()), /UPSTREAM_COOLDOWN/)
  await assert.rejects(reads.activity(addr(734), '', tick - 1600, tick), /UPSTREAM_COOLDOWN/)
  assert.deepEqual(urls, ['/books', '/v2/activity'])
  const { activity, books } = reads.stats()
  assert.equal(activity.failed, 1)
  assert.equal(books.shared, 1)
  assert.equal(books.sharedOk, 0)
  assert.equal(activity.sharedOk, 0)
  assert.deepEqual(reads.readyActivity(addr(734), tick - 1600, tick)?.rows, [])
  assert.equal(reads.readyActivity(addr(105), tick - 100, tick), undefined)
  assert.equal(reads.stats().activity.sharedOk, 1)
  assert.equal(reads.stats().activity.requests, activity.requests)
  assert.deepEqual(urls, ['/books', '/v2/activity'])
})
