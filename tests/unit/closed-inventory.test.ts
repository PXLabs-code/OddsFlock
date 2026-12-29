import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  confirmedSales,
  closedInventory,
  type ClosedLeg,
  type ClosedSale,
  type FinalSale,
} from '@/features/copy-trading/closed-inventory'

const user = '0x' + 'a'.repeat(40)
const other = '0x' + 'b'.repeat(40)
const id = (n: number) => '0x' + n.toString(16).padStart(64, '0')
const sale = (condition = id(1)): ClosedSale => ({ condition, at: 200, size: 1_000_000 })
const target = () => new Map([['1', sale()]])
const row = (patch: Record<string, unknown> = {}) => ({
  proxy_wallet: user,
  token_id: '1',
  condition_id: id(1),
  status: 'CLOSED',
  first_entry_at: 100,
  last_event_at: 200,
  current_size: 0,
  total_size: 2,
  redeemable: false,
  ...patch,
})
const result = (remaining: number) => ({ remaining, firstAt: 100, lastAt: 200 })
const complete = { has_more: false, next_cursor: null }
const page = (...data: unknown[]) => ({ data, pagination: complete })
const read = (response: unknown, sales = target()) => closedInventory(user, sales, async () => response)

test('one sorted CLOSED query binds user, condition and token, retaining explicit zero and one micro', async () => {
  const sales = new Map([
    ['3', sale(id(2))],
    ['2', sale()],
    ['1', sale()],
    ['4', sale()],
  ])
  let calls = 0
  const matches = await closedInventory(user, sales, async (params) => {
    calls++
    assert.deepEqual(
      [...params],
      [
        ['user', user],
        ['status', 'CLOSED'],
        ['condition', [id(1), id(2)].join(',')],
        ['limit', '1000'],
      ],
    )
    sales.get('1')!.at++
    sales.clear()
    return page(
      row({ proxy_wallet: other, current_size: 45 }),
      row({ proxy_wallet: '0x' + 'A'.repeat(40), title: 'extra' }),
      row({ token_id: '2', current_size: 0.000001 }),
      // total_size is lifetime purchases. Shares can also arrive via transfers.
      row({ token_id: '3', condition_id: id(2), current_size: 2.000001, total_size: 0 }),
      row({ token_id: '4', proxy_wallet: other }),
      row({ token_id: '5' }),
    )
  })
  assert.equal(calls, 1)
  assert.deepEqual(
    matches,
    new Map([
      ['1', result(0)],
      ['2', result(1)],
      ['3', result(2_000_001)],
    ]),
  )
})

test('absent, foreign, redeemable and ambiguous event times do not attest a balance', async () => {
  assert.deepEqual(await read(page()), new Map())
  for (const patch of [
    { proxy_wallet: other },
    { token_id: '3' },
    { redeemable: true },
    { first_entry_at: 0 },
    { first_entry_at: 200 },
    { first_entry_at: 201 },
    { last_event_at: 0 },
    { last_event_at: 199 },
    { last_event_at: 201 },
  ]) {
    assert.deepEqual(
      await read(page(row(patch), row({ token_id: '2' })), target().set('2', sale())),
      new Map([['2', result(0)]]),
    )
  }
})

test('a duplicate, foreign conflict, bad identity or unknown status invalidates the whole page', async () => {
  const sales = target().set('2', sale(id(2)))
  const foreign = { proxy_wallet: other }
  for (const bad of [
    null,
    [],
    row(),
    row({ proxy_wallet: '0x' + 'A'.repeat(40) }),
    row({ ...foreign, condition_id: id(2) }),
    ...['', '0x1', '0x' + '0'.repeat(40), null, 1].map((proxy_wallet) => row({ proxy_wallet })),
    ...['OPEN', 'REDEEMABLE', 'closed', null].map((status) => row({ ...foreign, status })),
    ...[id(0), id(3), '0x1', null].map((condition_id) => row({ ...foreign, condition_id })),
    ...[null, 2, '0', '-1', '01', '1.0', (1n << 256n).toString()].map((token_id) =>
      row({ ...foreign, token_id }),
    ),
  ])
    await assert.rejects(read(page(row(), bad), sales), /INVENTORY/)
  const unrelated = row({ ...foreign, token_id: '3' })
  await assert.rejects(read(page(row(), unrelated, unrelated), sales), /INVENTORY/)
  await assert.rejects(
    read(page(row(), unrelated, row({ token_id: '3', condition_id: id(2) })), sales),
    /INVENTORY/,
  )
})

test('invalid economic fields and unsafe or rounded quantities cannot salvage partial evidence', async () => {
  const sales = target().set('2', sale())
  const invalid = [undefined, null, false, '0', -1, Infinity, NaN]
  for (const patch of [
    ...[...invalid, -0, 1e-7, 1.0000001, Number.MAX_SAFE_INTEGER / 1e6].map((current_size) => ({
      current_size,
    })),
    ...invalid.map((total_size) => ({ total_size })),
    ...[...invalid, 2.5, 1_800_000_000_000].flatMap((t) => [{ first_entry_at: t }, { last_event_at: t }]),
    ...[0, 'false', null, undefined].map((redeemable) => ({ redeemable })),
  ])
    await assert.rejects(read(page(row({ token_id: '2' }), row(patch)), sales), /INVENTORY/)
  const largest = target().set('1', { ...sale(), size: Number.MAX_SAFE_INTEGER })
  assert.deepEqual(await read(page(row()), largest), new Map([['1', result(0)]]))
  await assert.rejects(read(page(row({ current_size: 0.000001 })), largest), /INVENTORY/)
})

test('rejects malformed, nonterminal or oversized pages and propagates the original provider error once', async () => {
  const full = Array.from({ length: 1000 }, (_, index) => row({ token_id: String(index + 1) }))
  assert.deepEqual(await read(page(...full)), new Map([['1', result(0)]]))
  for (const response of [
    undefined,
    null,
    [],
    { ...page(row()), error: 'failed' },
    { data: {}, pagination: complete },
    page(...full, row({ token_id: '1001' })),
    ...[
      undefined,
      null,
      [],
      {},
      { has_more: false },
      { next_cursor: null },
      { ...complete, has_more: 0 },
      { ...complete, has_more: true },
      { ...complete, next_cursor: 'next' },
    ].map((pagination) => ({ data: [row()], pagination })),
  ])
    await assert.rejects(read(response), /INVENTORY/)
  const limited = Object.assign(Error('limited'), { upstreamHttp: 429, retryAfter: 123 })
  let calls = 0
  await assert.rejects(
    closedInventory(user, target(), async () => {
      calls++
      throw limited
    }),
    (error) => error === limited,
  )
  assert.equal(calls, 1)
})

test('validates sales and the 20-market bound before calling the loader', async () => {
  const many = (n: number, markets: number) =>
    new Map(Array.from({ length: n }, (_, i) => [String(i + 1), sale(id((i % markets) + 1))] as const))
  let calls = 0
  const loader = async () => {
    calls++
    return page()
  }
  await closedInventory(user, many(1000, 20), loader)
  for (const owner of ['', '0x' + '0'.repeat(40), user + '1', user + '&status=OPEN'])
    await assert.rejects(closedInventory(owner, target(), loader), /INVENTORY/)
  for (const input of [
    new Map<string, ClosedSale>(),
    many(1_001, 20),
    many(21, 21),
    ...['', '1.0', '0', '01', (1n << 256n).toString()].map((token) => target().set(token, sale())),
    ...[id(0), 'invalid', id(1) + ','].map((condition) => target().set('2', sale(condition))),
    ...[0, -1, 0.1, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1].flatMap((value) => [
      target().set('2', { ...sale(), at: value }),
      target().set('2', { ...sale(), size: value }),
    ]),
  ])
    await assert.rejects(closedInventory(user, input, loader), /INVENTORY/)
  assert.equal(calls, 1)
})
test('same-second mixed activity, missing markers, wrong transactions and rounded sizes cannot certify a sale', async () => {
  const tx = { ...sale(), hash: id(2) }
  const query = (v: unknown) => confirmedSales(user, new Map([['1', tx]]), async () => v)
  const r = {
    type: 'TRADE',
    proxy_wallet: user,
    timestamp: 200,
    token_id: '1',
    condition_id: id(1),
    transaction_hash: id(2),
    side: 'SELL',
    size: 1,
  }
  assert.deepEqual(await query(page(r)), new Set(['1']))
  for (const variant of [
    page(r, r),
    page(r, { ...r, type: 'MERGE', token_id: '2' }),
    page({ ...r, size: 1.0000002 }),
    page({ ...r, transaction_hash: id(3) }),
    { data: [r], pagination: { next_cursor: null } },
    page({ ...r, side: 'BUY' }, r),
    page({ ...r, proxy_wallet: other }),
  ]) {
    const found = await query(variant).catch(() => new Set())
    assert.equal(found.size, 0)
  }
})

const leg = (at: number, size = 1_000_000): ClosedLeg => ({
  condition: id(1),
  hash: id(at + 1000),
  at,
  size,
})
const sequence = (...legs: ClosedLeg[]): FinalSale => ({
  ...legs.at(-1)!,
  earlier: legs.slice(0, -1),
})
const activity = (item: ClosedLeg, token = '1') => ({
  type: 'TRADE',
  proxy_wallet: user,
  token_id: token,
  timestamp: item.at,
  transaction_hash: item.hash,
  condition_id: item.condition,
  side: 'SELL',
  size: item.size / 1e6,
})

test('two to twelve CLOSED legs bind the inclusive unfiltered window and a snapshot of every leg', async () => {
  for (const count of [2, 12]) {
    const legs = Array.from({ length: count - 1 }, (_, i) => leg(100 + i, i + 1))
    legs.push(leg(400, 1_234_567))
    const sales = new Map([['1', sequence(...legs)]])
    const data = legs.map((item) => activity(item)).reverse()
    let calls = 0
    const found = await confirmedSales(user, sales, async (params) => {
      calls++
      assert.deepEqual(
        [...params],
        [
          ['user', user],
          ['start', '100'],
          ['end', '400'],
          ['exclude_deposits_withdrawals', 'false'],
          ['limit', '1000'],
        ],
      )
      sales.get('1')!.earlier![0].at++
      sales.get('1')!.earlier!.pop()
      sales.get('1')!.hash = id(77)
      sales.clear()
      return page(
        ...data,
        { ...activity(leg(100), '2'), transaction_hash: id(999), side: 'BUY' },
        { ...activity(leg(205)), proxy_wallet: other, type: 'SPLIT' },
      )
    })
    assert.equal(calls, 1)
    assert.deepEqual(found, new Set(['1']))
  }
})

test('incomplete, duplicate, imprecise or extraneous token activity cannot confirm a CLOSED sequence', async () => {
  const legs = [leg(100, 1), leg(120, 10_000), leg(150, 1_000_001)]
  const entries = legs.map((item) => activity(item))
  const sales = new Map([['1', sequence(...legs)]])
  const read = (v: unknown) => confirmedSales(user, sales, async () => v)
  assert.deepEqual(await read(page(...entries)), new Set(['1']))
  for (const [i, item] of entries.entries()) {
    const rest = entries.filter((_, j) => i !== j)
    assert.deepEqual(await read(page(...rest)), new Set())
    assert.deepEqual(await read(page(...entries, item)), new Set())
    for (const change of [
      { proxy_wallet: other },
      { token_id: '2' },
      { condition_id: id(2) },
      { transaction_hash: id(88) },
      { transaction_hash: entries[(i + 1) % entries.length].transaction_hash },
      { timestamp: 125 },
      { side: 'BUY' },
      { size: (legs[i].size + 1) / 1e6 },
      { size: item.size + 0.0000001 },
      { size: '1' },
      { type: 'REDEEM' },
    ]) {
      assert.deepEqual(await read(page(...rest, { ...item, ...change })), new Set())
    }
  }
  const extra = activity(leg(125))
  for (const change of [
    {},
    { side: 'BUY' },
    { timestamp: 120, transaction_hash: id(77) },
    { type: 'TRANSFER', token_id: '2' },
    { type: 'SPLIT', token_id: null },
    { type: undefined },
    { token_id: '2', transaction_hash: id(0) },
    { token_id: '2', side: 'UNKNOWN' },
    { token_id: '2', size: -1 },
    { token_id: '2', condition_id: 'bad' },
    { token_id: '0' },
  ]) {
    assert.deepEqual(await read(page(...entries, { ...extra, ...change })), new Set())
  }
  for (const patch of [
    { proxy_wallet: null },
    { timestamp: 50 },
    { timestamp: 101.5 },
    { timestamp: 151 },
  ])
    await assert.rejects(read(page(...entries, { ...extra, ...patch })), /INVENTORY/)
  for (const pagination of [
    { has_more: true, next_cursor: 'more' },
    { has_more: false, next_cursor: 'more' },
    { has_more: true, next_cursor: null },
    { next_cursor: null },
  ])
    await assert.rejects(read({ data: entries, pagination }), /INCOMPLETE_INVENTORY/)
})

test('non-trades invalidate only the affected inclusive intervals, including the original single second', async () => {
  const sales = new Map<string, FinalSale>([
    ['1', sequence(leg(100), leg(200))],
    ['2', sequence(leg(190), leg(300))],
    ['3', leg(205)],
  ])
  const data = [...sales].flatMap(([token, sale]) =>
    [...(sale.earlier ?? []), sale].map((item) => activity(item, token)),
  )
  // Token 2's earlier history is outside its proof. Later token 1 activity
  // conflicts with the position's last_event_at, even in a wider query.
  const read = (...extra: unknown[]) =>
    confirmedSales(user, sales, async () => page(...data, activity(leg(110), '2'), ...extra))
  assert.deepEqual(await read(), new Set(['1', '2', '3']))
  assert.deepEqual(await read(activity(leg(250))), new Set(['2', '3']))
  assert.deepEqual(await read({ ...activity(leg(250)), type: 'MERGE' }), new Set(['3']))
  assert.deepEqual(await read(activity(leg(250), '3')), new Set(['1', '2', '3']))
  for (const [second, expected] of [
    [100, ['2', '3']],
    [150, ['2', '3']],
    [190, ['3']],
    [200, ['3']],
    [201, ['1', '3']],
    [205, ['1']],
    [300, ['1', '3']],
  ] as const) {
    assert.deepEqual(await read({ ...activity(leg(second), '4'), type: 'MERGE' }), new Set(expected))
  }
  assert.deepEqual(await read(activity(leg(195), '2')), new Set(['1', '3']))
  assert.deepEqual(await read({ ...activity(leg(205), '4'), size: 0 }), new Set(['1', '3']))
})

test('invalid sequences never request the unfiltered activity window', async () => {
  let calls = 0
  const reject = (sale: FinalSale) =>
    assert.rejects(
      confirmedSales(user, new Map([['1', sale]]), async () => {
        calls++
        return page()
      }),
      /INVENTORY/,
    )
  for (const earlier of [
    [],
    [leg(99)],
    [leg(400)],
    [leg(401)],
    [leg(200), leg(199)],
    [leg(200), { ...leg(200), hash: id(55) }],
    [leg(200), { ...leg(250), hash: leg(200).hash }],
    [{ ...leg(200), hash: leg(400).hash }],
    [{ ...leg(200), condition: id(99) }],
    [{ ...leg(200), hash: id(0) }],
    [{ ...leg(200), at: 200.1 }],
    [leg(200, 0)],
    [leg(200, 0.1)],
    [leg(200, Number.MAX_SAFE_INTEGER + 1)],
    Array.from({ length: 12 }, (_, i) => leg(100 + i)),
  ])
    await reject({ ...leg(400), earlier })
  for (const malformed of [null, 'bad', [null], Array<ClosedLeg>(1)])
    await reject({ ...leg(400), earlier: malformed as ClosedLeg[] })
  const many = new Map(
    Array.from({ length: 501 }, (_, i) => [String(i + 1), sequence(leg(100), leg(200))] as const),
  )
  await assert.rejects(
    confirmedSales(user, many, async () => {
      calls++
      return page()
    }),
    /INVENTORY/,
  )
  assert.equal(calls, 0)
})
