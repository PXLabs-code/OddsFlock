import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { getActivityInventory } from '@/features/copy-trading/activity-inventory'
import { PlanTrace } from '@/features/copy-trading/scan-trace'
import { defaults } from '@/types/model'

const user = '0x' + 'a'.repeat(40)
const cursor = 'private-token/+==&user=?'
const position = (id: number) => ({
  proxy_wallet: user,
  token_id: String(id),
  current_size: 1.000001,
  status: id <= 397 ? 'OPEN' : 'REDEEMABLE',
})
const rows = (start: number, count: number) =>
  Array.from({ length: count }, (_, i) => position(start + i))
const page = (data: unknown[], next: string | null = null) => ({
  data,
  pagination: { has_more: next !== null, next_cursor: next },
})

function fixture(t: TestContext, ...responses: unknown[]) {
  const trace = new PlanTrace(
    {
      target: { source: 'wallet', address: user, name: 'Fixture' },
      rules: { ...defaults('wallet'), stop: 0, take: 0, limit: 500 },
      activityVersion: 'public-activity-v1',
      since: 100,
      checked: 100,
      paused: false,
      seen: [],
      bursts: {},
    },
    1,
  )
  const calls: URL[] = []
  t.mock.method(console, 'warn', () => {})
  t.mock.method(globalThis, 'fetch', async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input)
    calls.push(url)
    assert.equal(url.origin + url.pathname, 'https://data-api.polymarket.com/v2/positions')
    assert.equal(init?.method, 'GET')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'manual')
    assert.equal(init?.cache, 'no-store')
    const response = responses[calls.length - 1]
    assert.notEqual(response, undefined, 'unexpected upstream request')
    if (response instanceof Error) throw response
    return response instanceof Response ? response : Response.json(response)
  })
  const read = (checkpoint?: () => Promise<void>) => getActivityInventory(user, checkpoint, trace)
  const progress = () => {
    const { inventoryPages, inventoryRows, inventoryComplete } = trace.row
    return [inventoryPages, inventoryRows, inventoryComplete]
  }
  return { calls, read, trace, progress }
}

test('fresh 1,402-position walk keeps every query bound and leaves missing tokens unknown', async (t) => {
  const token = '9'.repeat(76)
  const first = {
    ...position(1),
    proxy_wallet: '0x' + 'A'.repeat(40),
    token_id: token,
    current_size: 0.000001,
    title: 'private-title',
  }
  const { calls, read, trace, progress } = fixture(
    t,
    page([first, ...rows(2, 999)], cursor),
    page(rows(1001, 402)),
    { data: [], pagination: { next_cursor: null } },
  )
  let checks = 0
  const balances = await read(async () => {
    assert.equal(calls.length, checks++)
    assert.deepEqual(progress(), [calls.length, calls.length * 1000, false])
  })
  assert.equal(checks, 2)
  const query = {
    user,
    status: 'OPEN',
    limit: '1000',
    filter_amount: '0',
    filter_type: 'TOKENS',
    include_archived: 'true',
  }
  assert.deepEqual(
    calls.map((url) => Object.fromEntries(url.searchParams)),
    [query, { ...query, cursor }],
  )
  assert.equal(balances.size, 1402)
  assert.equal(balances.get(token), 1)
  assert.equal(balances.get('1402'), 1_000_001)
  assert.equal(balances.get('1403'), undefined)
  assert.deepEqual(progress(), [2, 1402, true])
  assert.ok(trace.row.inventoryStartedAt)
  assert.equal(trace.row.inventoryHttp, null)
  assert.doesNotMatch(JSON.stringify(trace.row), /private-|9{76}|1\.000001/)
  assert.deepEqual(await read(), new Map())
  assert.equal(calls.length, 3)
  assert.deepEqual(progress(), [1, 0, true])
})

test('only a terminal fifth page admits 5,000 assets and a continuing fifth page never triggers a sixth', async (t) => {
  const full = Array.from({ length: 5 }, (_, i) => page(rows(i * 1000 + 1, 1000), 'next-' + i))
  const { read, calls, progress } = fixture(t, ...full.slice(0, 4), page(full[4].data), ...full)
  assert.equal((await read()).size, 5000)
  assert.deepEqual(progress(), [5, 5000, true])
  await assert.rejects(read(), /^Error: INCOMPLETE_INVENTORY$/)
  assert.deepEqual(progress(), [5, 5000, false])
  assert.equal(calls.length, 10)
})

test('reject malformed pages, identities, duplicates and nonpositive, unsafe or inexact amounts', async (t) => {
  const malformed = [
    null,
    [],
    { data: [] },
    { data: 'invalid', pagination: {} },
    page(rows(1, 1001)),
    page([position(1), position(1)]),
    page([null]),
    ...[
      { proxy_wallet: '0x' + 'b'.repeat(40) },
      { proxy_wallet: null },
      { status: 'CLOSED' },
      { status: undefined },
      ...[0, '0', '01', '1.0', '1'.repeat(91)].map((token_id) => ({ token_id })),
      ...[
        null,
        undefined,
        '1',
        -1,
        0,
        0.0000001,
        1.0000001,
        9007199254.740992,
        Number.MAX_SAFE_INTEGER,
      ].map((current_size) => ({ current_size })),
    ].map((bad) => page([{ ...position(1), ...bad }])),
  ]
  const { calls, read, progress } = fixture(
    t,
    ...malformed,
    page([position(1)], cursor),
    page([position(2), position(1)]),
  )
  for (const invalid of ['0x' + '0'.repeat(40), user + '&extra=1']) {
    await assert.rejects(getActivityInventory(invalid), /^Error: INVENTORY$/)
  }
  assert.equal(calls.length, 0)
  for (let i = 0; i < malformed.length; i++) {
    await assert.rejects(read(), /^Error: INVENTORY$/)
    assert.deepEqual(progress(), [0, 0, false])
  }
  await assert.rejects(read(), /^Error: INVENTORY$/)
  assert.deepEqual(progress(), [1, 1, false])
})

test('require explicit terminal cursor, consistent has_more and a noncyclic nonempty continuation', async (t) => {
  const invalid = [
    ...[undefined, '', ' ', '\u0000', '\ud800', 'x'.repeat(4097), 1].map((next_cursor) => ({
      next_cursor,
    })),
    { next_cursor: null, has_more: true },
    { next_cursor: null, has_more: 0 },
    { next_cursor: cursor, has_more: false },
  ].map((pagination) => ({ data: [position(1)], pagination }))
  const { read, calls, progress } = fixture(
    t,
    ...invalid,
    page([], cursor),
    page([position(1)], cursor),
    page([position(2)], 'another'),
    page([position(3)], cursor),
  )
  for (let i = 0; i <= invalid.length; i++) {
    await assert.rejects(read(), /^Error: INCOMPLETE_INVENTORY$/)
    assert.deepEqual(progress(), [0, 0, false])
  }
  await assert.rejects(read(), /^Error: INCOMPLETE_INVENTORY$/)
  assert.deepEqual(progress(), [2, 2, false])
  assert.equal(calls.length, invalid.length + 4)
})

test('a lost lease before page two stops the walk before issuing a second request', async (t) => {
  const { read, calls, progress } = fixture(t, page([position(1)], cursor))
  await assert.rejects(
    read(async () => {
      if (calls.length) throw Error('LEASE_LOST')
    }),
    /LEASE_LOST/,
  )
  assert.equal(calls.length, 1)
  assert.deepEqual(progress(), [1, 1, false])
})

test('inventory failure reports only accepted pages and its own HTTP status, with no partial result', async (t) => {
  const { read, trace, progress } = fixture(
    t,
    page([position(1)], cursor),
    new Response('private-response', { status: 503 }),
    Error('private-transport'),
  )
  await assert.rejects(read(), (error) => {
    trace.block(error)
    return trace.row.reason === 'POLYMARKET_UNAVAILABLE'
  })
  assert.deepEqual(progress(), [1, 1, false])
  assert.equal(trace.row.inventoryHttp, 503)
  assert.equal(trace.row.activityHttp, null)
  await assert.rejects(read(), (error) => {
    trace.block(error)
    return trace.row.reason === 'SOURCE_ERROR'
  })
  assert.deepEqual(progress(), [0, 0, false])
  assert.equal(trace.row.inventoryHttp, null)
  assert.doesNotMatch(JSON.stringify(trace.row), /private-/)
})

const market = (n: number) => '0x' + n.toString(16).padStart(64, '0')
const held = (id: number, n: number) => ({ ...position(id), condition_id: market(n) })
const scopeFor = (n: number) =>
  new Map(Array.from({ length: n }, (_, i) => [String(i + 1), market(i + 1)] as const))

test('scope pins up to 20 distinct markets across pages and admits other outcomes without filling missing balances', async (t) => {
  const scope = scopeFor(20)
  scope.set('21', market(1))
  const query = [...new Set(scope.values())].join(',')
  const { calls, trace, progress } = fixture(
    t,
    page([held(1, 1), held(25, 2)], cursor),
    page([held(20, 20), held(21, 1)]),
  )
  const result = await getActivityInventory(
    user,
    async () => {
      scope.clear()
    },
    trace,
    scope,
  )
  assert.deepEqual([...result.keys()], ['1', '25', '20', '21'])
  assert.equal(result.get('2'), undefined)
  assert.deepEqual(progress(), [2, 4, true])
  assert.deepEqual(
    calls.map((url) => url.searchParams.get('cursor')),
    [null, cursor],
  )
  for (const url of calls) {
    assert.deepEqual(url.searchParams.getAll('condition'), [query])
    for (const [k, v] of Object.entries({
      user,
      status: 'OPEN',
      filter_amount: '0',
      filter_type: 'TOKENS',
      include_archived: 'true',
      limit: '1000',
    }))
      assert.equal(url.searchParams.get(k), v)
  }
  assert(!JSON.stringify(trace.row).includes(market(1)))
})

test('bad token and market scopes fail before issuing any request', async (t) => {
  const { calls, trace } = fixture(t)
  const invalid = [
    scopeFor(0),
    scopeFor(21),
    ...['0', '01', '-2', '1.0', '1'.repeat(91)].map((token) => new Map([[token, market(1)]])),
    ...[
      '',
      market(1).slice(0, -2),
      market(10).toUpperCase(),
      '0x' + 'A'.repeat(64),
      market(1) + ',' + market(2),
    ].map((condition) => new Map([['1', condition]])),
  ]
  for (const scope of invalid)
    await assert.rejects(getActivityInventory(user, undefined, trace, scope), /^Error: INVENTORY$/)
  assert.equal(calls.length, 0)
})

test('reject out-of-scope outcomes, mismatched token binding, cross-page duplicates and reused cursors', async (t) => {
  const bad = [held(1, 2), held(3, 3), position(2), { ...held(2, 2), condition_id: null }, held(3, 1)]
  const first = page([held(3, 1)], cursor)
  const { trace, progress, calls } = fixture(
    t,
    ...bad.flatMap((item) => [first, page([item])]),
    first,
    page([held(2, 2)], cursor),
  )
  const read = () => getActivityInventory(user, undefined, trace, scopeFor(2))
  for (let i = 0; i < bad.length; i++) {
    await assert.rejects(read(), /^Error: INVENTORY$/)
    assert.deepEqual(progress(), [1, 1, false])
  }
  await assert.rejects(read(), /^Error: INCOMPLETE_INVENTORY$/)
  assert.deepEqual(progress(), [1, 1, false])
  assert.equal(calls.length, 2 * (bad.length + 1))
})

test('429 is attributed to inventory and the shared Retry-After fence prevents repeat reads', async (t) => {
  let now = 1_700_000_000_001
  t.mock.method(Date, 'now', () => now)
  const { read, trace, calls } = fixture(
    t,
    new Response(null, { status: 429, headers: { 'Retry-After': '20' } }),
    page([]),
  )
  await assert.rejects(read(), /UPSTREAM_COOLDOWN/)
  assert.equal(trace.row.inventoryHttp, 429)
  now += 19_999
  await assert.rejects(read(), /UPSTREAM_COOLDOWN/)
  assert.equal(trace.row.inventoryHttp, null)
  assert.equal(calls.length, 1)
  now++
  await read()
  assert.equal(calls.length, 2)
})
