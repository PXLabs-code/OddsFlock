import assert from 'node:assert/strict'
import { test } from 'node:test'
import { execute } from '../src/agents/execute'
import { ServiceError } from '../src/agents/protocol'
import { simulate, type SimulationOrder } from '../src/agents/simulate'

const buy = { action: 'buy', side: 'YES', shares: 100 } as const
const sell = { ...buy, action: 'sell' } as const
const unit = 10n ** 12n
const seed = 10n ** 16n

test('a fresh 50/50 replay returns exact wei strings for both outcomes and retains no state', () => {
  const orders = Object.freeze([Object.freeze(buy)])
  const result = simulate(orders)
  const ledger = { netCostWei: '50124999218760', yesShares: 100, noShares: 0, yesBps: 5025 }
  assert.deepEqual(result, {
    mode: 'simulation',
    currency: 'ETH',
    ...ledger,
    ifYes: { payoutWei: '100000000000000', pnlWei: '49875000781240' },
    ifNo: { payoutWei: '0', pnlWei: '-50124999218760' },
    trades: [{ ...buy, amountWei: '50124999218760', ...ledger }],
  })
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
  const mirror = simulate([{ ...buy, side: 'NO' }])
  assert.equal(mirror.yesBps, 4975)
  assert.equal(mirror.noShares, 100)
  assert.equal(mirror.yesShares, 0)
  assert.deepEqual(mirror.ifYes, result.ifNo)
  assert.deepEqual(mirror.ifNo, result.ifYes)
  result.trades.pop()
  result.ifYes.pnlWei = '0'
  const next = simulate(orders)
  assert.equal(next.trades.length, 1)
  assert.equal(next.ifYes.pnlWei, '49875000781240')
})

test('anonymous simulation never opens a network reader, even on invalid or oversold strategies', async (t) => {
  const noRPC = t.mock.fn(async (): Promise<never> => {
    throw Error('Unexpected market lookup')
  })
  const network = t.mock.method(globalThis, 'fetch', async (): Promise<never> => {
    throw Error('Unexpected request')
  })
  const orders = [buy, sell]
  assert.deepEqual(await execute('simulate', { orders }, noRPC), simulate(orders))
  const rejects = (value: unknown, code: string, status: number) =>
    assert.rejects(
      execute('simulate', value, noRPC),
      (e: unknown) => e instanceof ServiceError && e.code === code && e.status === status,
    )
  await rejects({ orders: [sell] }, 'INSUFFICIENT_SHARES', 422)
  for (const input of [
    { orders: [] },
    { orders: Array(25).fill(buy) },
    { orders, from: '0x' + '1'.repeat(40) },
    { orders, marketId: 1 },
  ]) {
    await rejects(input, 'INVALID_ARGUMENT', 400)
  }
  assert.equal(noRPC.mock.callCount(), 0)
  assert.equal(network.mock.callCount(), 0)
})

test('the one-share minimum and 24 maximum orders use the full wei range without a wallet budget', () => {
  const one = simulate([{ ...buy, shares: 1 }])
  assert.equal(one.netCostWei, '500012500000')
  assert.deepEqual(one.ifYes, { payoutWei: '1000000000000', pnlWei: '499987500000' })
  const max = { ...buy, shares: 10000 }
  const result = simulate(Array(24).fill(max))
  assert.equal(result.trades.length, 24)
  assert.equal(result.trades[0].amountWei, '6180339887498949')
  assert.equal(result.trades[1].netCostWei, '14142135623730951')
  assert.equal(result.trades[23].amountWei, '9981981981770998')
  assert.equal(result.yesShares, 240000)
  assert.equal(result.noShares, 0)
  assert.equal(result.yesBps, 9983)
  assert.equal(result.netCostWei, '230415945787922961')
  assert.deepEqual(result.ifYes, { payoutWei: '240000000000000000', pnlWei: '9584054212077039' })
  assert.deepEqual(result.ifNo, { payoutWei: '0', pnlWei: '-230415945787922961' })
  assert.deepEqual(JSON.parse(JSON.stringify(result)), result)
})

test('twelve alternating round trips consume exactly twelve wei of rounding and leave no position', () => {
  const orders: SimulationOrder[] = Array.from({ length: 24 }, (_, i) => ({
    action: i % 2 === 0 ? 'buy' : 'sell',
    side: i % 4 < 2 ? 'YES' : 'NO',
    shares: 100,
  }))
  const r = simulate(orders)
  for (let i = 0; i < 12; i++) {
    const purchase = r.trades[2 * i]
    const sale = r.trades[2 * i + 1]
    assert.equal(purchase.amountWei, '50124999218760')
    assert.equal(sale.amountWei, '50124999218759')
    assert.equal(sale.netCostWei, String(i + 1))
    assert.equal(sale.yesShares, 0)
    assert.equal(sale.noShares, 0)
    assert.equal(sale.yesBps, 5000)
  }
  assert.equal(r.netCostWei, '12')
  assert.deepEqual(r.ifYes, { payoutWei: '0', pnlWei: '-12' })
  assert.deepEqual(r.ifNo, r.ifYes)
})

test('partial sales leave only the remaining hedged shares eligible for payout', () => {
  const r = simulate([buy, { ...buy, side: 'NO', shares: 60 }, { ...sell, shares: 40 }])
  assert.deepEqual(
    r.trades.map((t) => t.amountWei),
    ['50124999218760', '29895000761241', '20019999980000'],
  )
  assert.equal(r.netCostWei, '60000000000001')
  assert.equal(r.yesShares, 60)
  assert.equal(r.noShares, 60)
  assert.equal(r.yesBps, 5000)
  assert.deepEqual(r.ifYes, { payoutWei: '60000000000000', pnlWei: '-1' })
  assert.deepEqual(r.ifNo, r.ifYes)
})

test('each of 24 mixed trades preserves both outcomes and no better integer-wei fill preserves the product', () => {
  const orders: SimulationOrder[] = Array.from({ length: 24 }, (_, i) => ({
    action: i % 4 < 2 ? 'buy' : 'sell',
    side: i % 2 === 0 ? 'YES' : 'NO',
    shares: i % 4 < 2 ? 10000 - i : 1 + i * 139,
  }))
  const r = simulate(orders)
  assert.equal(r.trades.length, 24)
  let y = seed,
    n = seed,
    net = 0n,
    yes = 0n,
    no = 0n
  for (const [i, trade] of r.trades.entries()) {
    const { action, side, shares } = orders[i]
    const direction = action === 'buy' ? 1n : -1n
    assert.match(trade.amountWei, /^[1-9][0-9]*$/)
    const amount = BigInt(trade.amountWei)
    assert(amount <= BigInt(shares) * unit)
    const paid = direction * amount
    const issued = direction * BigInt(shares)
    const k = y * n
    y += paid
    n += paid
    net += paid
    if (side === 'YES') {
      yes += issued
      y -= issued * unit
    } else {
      no += issued
      n -= issued * unit
    }
    assert(y > 0n && n > 0n && y * n >= k)
    assert((y - 1n) * (n - 1n) < k)
    assert.equal(y + yes * unit, seed + net)
    assert.equal(n + no * unit, seed + net)
    assert.deepEqual(trade, {
      ...orders[i],
      amountWei: String(amount),
      netCostWei: String(net),
      yesShares: Number(yes),
      noShares: Number(no),
      yesBps: Number((n * 10000n + (y + n) / 2n) / (y + n)),
    })
  }
  assert.equal(r.netCostWei, String(net))
  assert.deepEqual(r.ifYes, { payoutWei: String(yes * unit), pnlWei: String(yes * unit - net) })
  assert.deepEqual(r.ifNo, { payoutWei: String(no * unit), pnlWei: String(no * unit - net) })
})

test('invalid structures, out-of-range quantities, injected balances and account fields are rejected', () => {
  const inherited = Object.assign(Object.create({ shares: 100 }), {
    action: 'buy',
    side: 'YES',
    extra: 0,
  })
  for (const input of [
    undefined,
    null,
    0,
    'trade',
    {},
    [],
    new Array(1),
    Array(25).fill(buy),
    [null],
    [[]],
    [{}],
    [buy, null],
    [inherited],
    [{ action: 'buy', side: 'YES' }],
    ...['BUY', 'openRound', 'claim', ' buy', 1, true, null].map((action) => [{ ...buy, action }]),
    ...['yes', 'NO ', 'MAYBE', 'YES\u202e', 1, true, null].map((side) => [{ ...buy, side }]),
    ...[
      0,
      -0,
      -1,
      '1',
      1.1,
      9999.5,
      10001,
      Number.MAX_SAFE_INTEGER,
      NaN,
      Infinity,
      -Infinity,
      1n,
      true,
      null,
    ].map((shares) => [{ ...buy, shares }]),
    ...[
      'marketId',
      'from',
      'address',
      'balanceWei',
      'seedWei',
      'yesReserve',
      'limitWei',
      'nonce',
      '__proto__',
    ].map((key) => [{ ...buy, [key]: '1' }]),
  ])
    assert.throws(() => simulate(input), { message: 'INVALID_ORDER' })
})

test('selling requires sufficient shares of that side in this replay and cannot reuse prior fills', () => {
  const no = { ...buy, side: 'NO' }
  const sellNo = { ...sell, side: 'NO' }
  const successful = simulate([buy])
  for (const orders of [
    [sell],
    [buy, sell, sell],
    [buy, sellNo],
    [no, sell],
    [buy, { ...sell, shares: 101 }],
    [no, { ...sellNo, shares: 99 }, { ...sellNo, shares: 2 }],
    [buy, no, sell, sell],
    [buy, no, sellNo, sellNo],
  ])
    assert.throws(() => simulate(orders), { message: 'INSUFFICIENT_SHARES' })
  assert.deepEqual(simulate([buy]), successful)
})
