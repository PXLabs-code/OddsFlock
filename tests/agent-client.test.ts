import assert from 'node:assert/strict'
import { test } from 'node:test'
import { encodeFunctionData, keccak256, numberToHex, zeroAddress, zeroHash } from 'viem'
import { createAgentClient, verifyIntent, type Prepare } from '../packages/agent-client'
import { contractInfo, deployment } from '../src/agents/markets'
import { published, type Order } from '../src/agents/protocol'
import { handleAgentRequest } from '../src/agents/server'
import { simulate } from '../src/agents/simulate'
import { executionEstimate } from '../src/eth/fees'
import { abi } from '../src/eth/contract'
import { vibenet } from '../src/eth/deployment'

const from = '0x1111111111111111111111111111111111111111'
const chainId = 84538453
const to = vibenet.address
const seed = '10000000000000000'
const buyWei = '50124999218760'
const sellWei = '49875000781240'
const hash = '0x' + '33'.repeat(32)
const iso = (s: number) => new Date(s * 1000).toISOString()
const now = () => Math.floor(Date.now() / 1000)
const stamp = (t = now()) => ({
  ...deployment,
  block: { height: String(vibenet.block + 100n), hash, time: iso(t) },
})
const buy = { marketId: 2, action: 'buy', side: 'YES', shares: 100 } as const
const intent = {
  ...buy,
  from,
  expectedWei: buyWei,
  limitWei: buyWei,
  expectedNonce: '9007199254740993',
} as const
const sell = { ...intent, action: 'sell', side: 'NO', expectedWei: sellWei, limitWei: sellWei } as const
const invalid = { code: 'UNVERIFIED_RESPONSE' }

function prepared(
  order: Order & {
    from: string
    expectedWei: string
    limitWei: string
    expectedNonce: string
  } = intent,
  time = now(),
  closes = time + 3600,
) {
  const { action, side, shares, marketId, limitWei, expectedNonce } = order
  const deadline = Math.min(time + 90, closes - 1)
  const amountWei = action === 'buy' ? buyWei : sellWei
  const data = encodeFunctionData({
    abi,
    functionName: action,
    args: [
      BigInt(marketId),
      side === 'YES',
      BigInt(shares),
      BigInt(limitWei),
      BigInt(deadline),
      BigInt(expectedNonce),
    ],
  })
  return {
    ...stamp(time),
    mode: 'unsigned',
    broadcast: false,
    request: { ...order },
    quote: {
      action,
      side,
      shares,
      marketId,
      amountWei,
      winningPayoutWei: '100000000000000',
      beforeYesBps: 5000,
      afterYesBps: 5025,
      deadline,
      expiresAt: iso(deadline),
      reserves: { yesWei: seed, noWei: seed },
      closesAt: iso(closes),
    },
    simulationResult: String(amountWei),
    estimate: executionEstimate(order, BigInt(amountWei), 120000n, 1000000000n),
    inputHash: keccak256(data),
    transaction: {
      from,
      to,
      chainId,
      value: action === 'buy' ? numberToHex(BigInt(limitWei)) : '0x0',
      data,
    },
  }
}

test('intent verification reconstructs a frozen transaction with the full contract nonce', () => {
  for (const order of [
    intent,
    sell,
    { ...intent, limitWei: '52631249179698' },
    { ...sell, limitWei: '47381250742178' },
  ]) {
    const result = prepared(order)
    const tx = verifyIntent(order, result)
    assert.deepEqual(tx, result.transaction)
    assert.notEqual(tx, result.transaction)
    assert(Object.isFrozen(tx))
    assert.equal(BigInt(tx.value), order.action === 'buy' ? BigInt(order.limitWei) : 0n)
    assert.equal(tx.chainId, 84538453)
  }
  const t = now()
  const near = prepared(intent, t, t + 25)
  assert.equal(near.quote.deadline, t + 24)
  assert.deepEqual(verifyIntent(intent, near), near.transaction)
})

test('intent verification blocks changed destination, release, fields, amount, calldata and nonce', () => {
  const original = prepared()
  for (const patch of [
    { chainId: 1 },
    { contract: zeroAddress },
    { runtimeHash: zeroHash },
    { testnet: false },
    { seedWei: '1' },
    { estimate: { ...original.estimate, executionFeeWei: '0' } },
    { estimate: { ...original.estimate, winNetBeforeClaimWei: '9999' } },
    { estimate: { ...original.estimate, gasUnits: '0' } },
    { currency: 'USD' },
    { weiPerShare: '1' },
    { mode: 'signed' },
    { broadcast: true },
    { simulationResult: '1' },
    { inputHash: zeroHash },
    { request: { ...intent, expectedNonce: '42' } },
    { request: { ...intent, from: to } },
    { block: { ...original.block, hash: zeroHash } },
    { block: { ...original.block, height: '0' } },
  ])
    assert.throws(() => verifyIntent(intent, { ...original, ...patch }), invalid)
  for (const patch of [
    { chainId: 1 },
    { from: zeroAddress },
    { to: from },
    { value: '0x1' },
    { value: '0x0' },
    { value: numberToHex(BigInt(buyWei) + 1n) },
    { value: 0 },
    { gas: '0x1' },
    { authorizationList: [] },
    { nonce: 0 },
    { data: original.transaction.data + '00' },
  ])
    assert.throws(
      () => verifyIntent(intent, { ...original, transaction: { ...original.transaction, ...patch } }),
      invalid,
    )
  for (const patch of [
    { marketId: 3 },
    { side: 'NO' as const },
    { action: 'sell' as const },
    { shares: 10 },
    { expectedNonce: '1' },
    { limitWei: '50124999218761' },
  ]) {
    const { inputHash, transaction } = prepared({ ...intent, ...patch })
    assert.throws(() => verifyIntent(intent, { ...original, inputHash, transaction }), invalid)
  }
})

test('native value stays exact above Number.MAX_SAFE_INTEGER and can never accompany a sell', () => {
  const amount = '9909836671840137'
  const order = { ...intent, shares: 10000, expectedWei: amount, limitWei: amount }
  const initial = prepared(order)
  const result = {
    ...initial,
    simulationResult: amount,
    quote: {
      ...initial.quote,
      reserves: { yesWei: '1000000000000000', noWei: '100000000000000000' },
      beforeYesBps: 9901,
      afterYesBps: 9918,
      amountWei: amount,
      winningPayoutWei: seed,
    },
  }
  assert.equal(BigInt(verifyIntent(order, result).value), BigInt(amount))
  for (const value of [
    numberToHex(BigInt(amount) + 1n),
    numberToHex(BigInt(Number(amount))),
    Number(amount),
  ]) {
    assert.throws(
      () => verifyIntent(order, { ...result, transaction: { ...result.transaction, value } }),
      invalid,
    )
  }
  const sale = prepared(sell)
  assert.throws(
    () => verifyIntent(sell, { ...sale, transaction: { ...sale.transaction, value: '0x1' } }),
    invalid,
  )
})

test('quote recomputation rejects wrong units, directions, times, pool price and excessive limits', () => {
  const original = prepared()
  for (const patch of [
    { marketId: 3 },
    { shares: 10 },
    { side: 'NO' },
    { action: 'sell' },
    { winningPayoutWei: 100 },
    { amountWei: Number(buyWei) },
    { amountWei: '50124999218759' },
    { beforeYesBps: 4900 },
    { afterYesBps: 5000 },
    { deadline: original.quote.deadline + 1 },
    { expiresAt: iso(now() + 3600) },
    { reserves: { yesWei: '10000', noWei: '10000' } },
    { reserves: { yesWei: '1.0', noWei: '2.0' } },
  ])
    assert.throws(
      () => verifyIntent(intent, { ...original, quote: { ...original.quote, ...patch } }),
      invalid,
    )
  for (const order of [
    { ...intent, limitWei: '50124999218759' },
    { ...intent, limitWei: '52631249179699' },
    { ...sell, limitWei: '49875000781241' },
    { ...sell, limitWei: '47381250742177' },
  ])
    assert.throws(() => verifyIntent(order, prepared(order)), invalid)
  for (const stale of [
    prepared(intent, now() - 50),
    prepared(intent, now() + 45),
    prepared(intent, now(), now() + 2),
  ])
    assert.throws(() => verifyIntent(intent, stale), invalid)
})

test('each non-trade action requires an explicit matching local request and precise ABI encoding', () => {
  const cases = [
    [
      { action: 'claimLiquidity', marketId: 2, from },
      '10000000000000001',
      encodeFunctionData({ abi, functionName: 'claimLiquidity', args: [2n] }),
    ],
    [
      { action: 'claim', marketId: 2, from },
      '25000000000000',
      encodeFunctionData({ abi, functionName: 'claim', args: [2n] }),
    ],
    [
      { action: 'settleRound', marketId: 1, from },
      '2',
      encodeFunctionData({ abi, functionName: 'settleRound', args: [1n] }),
    ],
    [
      { action: 'openRound', kind: 3, from, confirmSeedWei: seed },
      '4',
      encodeFunctionData({ abi, functionName: 'openRound', args: [3n] }),
    ],
  ] as const
  for (const [request, simulationResult, data] of cases) {
    const transaction = {
      chainId,
      from,
      to,
      value: request.action === 'openRound' ? numberToHex(BigInt(seed)) : '0x0',
      data,
    }
    const response = {
      ...stamp(),
      mode: 'unsigned',
      broadcast: false,
      request,
      simulationResult,
      estimate: executionEstimate(request, BigInt(simulationResult), 120000n, 1000000000n),
      inputHash: keccak256(data),
      transaction,
    }
    assert.deepEqual(verifyIntent(request, response), transaction)
    assert.throws(() => verifyIntent(intent, response), invalid)
    const wrongValue = request.action === 'openRound' ? numberToHex(BigInt(seed) + 1n) : '0x1'
    assert.throws(
      () => verifyIntent(request, { ...response, transaction: { ...transaction, value: wrongValue } }),
      invalid,
    )
    assert.throws(() => verifyIntent(request, { ...response, quote: {} }), invalid)
  }
})

test('opening a round requires the exact locally acknowledged seed before any request', async () => {
  let sent = false
  const client = createAgentClient({
    fetch: async () => {
      sent = true
      throw Error('unexpected request')
    },
  })
  for (const extra of [
    {},
    { confirmSeedWei: Number(seed) },
    { confirmSeedWei: '0.01' },
    { confirmSeedWei: '10000000000000001' },
  ]) {
    const order = { action: 'openRound', from, kind: 1, ...extra } as Prepare
    assert.throws(() => verifyIntent(order, {}), { code: 'INVALID_ARGUMENT' })
    await assert.rejects(client.prepare(order), { code: 'INVALID_ARGUMENT' })
  }
  assert.equal(sent, false)
})

test('REST methods use the published host, explicit routing and no browser credentials', async () => {
  const calls: string[] = []
  const orders = [{ action: 'buy', side: 'YES', shares: 100 }] as const
  const reply = prepared()
  const api = createAgentClient({
    fetch: async (url, init) => {
      const { origin, searchParams, pathname } = new URL(String(url))
      assert.equal(origin, published)
      assert.equal(init?.credentials, 'omit')
      assert.equal(init.redirect, 'manual')
      assert.equal(init.referrerPolicy, 'no-referrer')
      assert.equal(init.cache, 'no-store')
      assert(init.signal)
      const body = init.body ? JSON.parse(String(init.body)) : null
      calls.push(pathname)
      assert.equal(init.method, /\/(portfolio|prepare|simulate)\/$/.test(pathname) ? 'POST' : 'GET')
      switch (pathname) {
        case '/api/v1/markets/':
          assert.equal(searchParams.get('q'), 'two words')
          return Response.json({ ...stamp(), markets: [] })
        case '/api/v1/quote/':
          assert.equal(searchParams.get('marketId'), '2')
          return Response.json({
            ...deployment,
            block: reply.block,
            ...reply.quote,
            checksAccount: false,
          })
        case '/api/v1/portfolio/':
          assert.equal(searchParams.size, 0)
          assert.deepEqual(body, { from })
          return Response.json({
            ...stamp(),
            from,
            balanceWei: seed,
            nonce: '0',
            positions: [],
          })
        case '/api/v1/prepare/':
          assert.deepEqual(body, intent)
          return Response.json(reply)
        case '/api/v1/receipt/':
          assert.equal(searchParams.get('hash'), hash)
          return Response.json({
            ...deployment,
            block: reply.block,
            action: 'buy',
            from,
            hash,
            marketId: intent.marketId,
            side: intent.side,
            shares: String(intent.shares),
            amountWei: intent.expectedWei,
            valueWei: intent.limitWei,
            nonce: intent.expectedNonce,
            inclusion: { ...reply.block, confirmations: '1' },
            inputHash: reply.inputHash,
            status: 'confirmed',
          })
        case '/api/v1/simulate/':
          assert.deepEqual(body, { orders })
          return Response.json(simulate(orders))
        case '/api/v1/contract/':
          return Response.json(contractInfo())
        default:
          assert.fail()
      }
    },
  })
  assert.equal((await api.markets({ q: 'two words' })).markets.length, 0)
  assert.equal((await api.quote(buy)).amountWei, buyWei)
  assert.equal((await api.portfolio({ from })).nonce, '0')
  assert(Object.isFrozen((await api.prepare(intent)).transaction))
  assert.equal((await api.receipt({ hash })).inputHash, reply.inputHash)
  assert.equal((await api.simulate({ orders: [...orders] })).netCostWei, buyWei)
  assert.equal((await api.contract()).contract, to)
  assert.equal(calls.length, 7)
})

test('client integrates with the local strategy and deployment handlers without RPC', async () => {
  const api = createAgentClient({
    origin: 'http://localhost:3000',
    fetch: async (url, init) => {
      const request = new Request(url, init)
      assert.match(new URL(request.url).pathname, /^\/api\/v1\/(simulate|contract)\/$/)
      return handleAgentRequest(request)
    },
  })
  assert.equal((await api.contract()).chainId, 84538453)
  const leg = { action: 'buy', side: 'YES', shares: 100 } as const
  assert.equal((await api.simulate({ orders: [leg] })).netCostWei, buyWei)
  await assert.rejects(api.simulate({ orders: [{ ...leg, action: 'sell' }] }), {
    code: 'INSUFFICIENT_SHARES',
    status: 422,
  })
})

test('inconsistent market, position and receipt snapshots never confirm a fill', async () => {
  const current = stamp()
  const client = (payload: object) =>
    createAgentClient({ fetch: async () => Response.json({ ...current, ...payload }) })
  const market = {
    marketId: 2,
    kind: 2,
    metric: 'buyers',
    progress: { value: '0', target: '5', unit: 'addresses' },
    status: 'open',
    result: null,
    question: 'Example',
    rules: 'Example',
    closesAt: iso(now() + 600),
    yesBps: 5000,
    noBps: 5000,
    volumeWei: '0',
    provider: from,
    liquidityClaimed: false,
    liquidityPayoutWei: '0',
    collateralWei: seed,
    reserves: { yesWei: seed, noWei: seed },
  }
  assert.equal((await client({ markets: [market] }).markets()).markets[0].yesBps, 5000)
  await assert.rejects(client({ markets: [{ ...market, noBps: 5100 }] }).markets(), invalid)
  const resolved = {
    ...market,
    status: 'resolved',
    closesAt: iso(now() - 60),
    result: 'NO',
    liquidityPayoutWei: seed,
  }
  const paid = { ...resolved, liquidityClaimed: true, collateralWei: '0' }
  for (const snapshot of [resolved, paid]) {
    const [row] = (await client({ markets: [snapshot] }).markets()).markets
    assert.equal(row.collateralWei, snapshot.collateralWei)
  }
  for (const inconsistent of [
    { ...market, status: 'closed' },
    { ...market, progress: { ...market.progress, target: '0' } },
    { ...market, progress: { ...market.progress, unit: 'wei' } },
    { ...market, volumeWei: '1' },
    { ...market, collateralWei: '10001000000000000' },
    { ...market, provider: zeroAddress },
    { ...market, liquidityClaimed: true },
    { ...resolved, collateralWei: '0' },
    { ...resolved, result: 'YES' },
    { ...resolved, liquidityPayoutWei: '9999999999999999' },
    { ...paid, collateralWei: '1' },
  ])
    await assert.rejects(client({ markets: [inconsistent] }).markets(), invalid)
  const position = {
    marketId: 2,
    yesShares: '100',
    noShares: '0',
    payoutWei: '0',
    claimed: true,
    claimable: true,
  }
  const portfolio = (entry: object) =>
    client({ from, balanceWei: '0', nonce: '1', positions: [entry] }).portfolio({ from })
  for (const invalidPosition of [
    position,
    { ...position, claimed: false, yesShares: '0' },
    { ...position, claimed: false, payoutWei: '100000000000000' },
    { ...position, claimable: false, payoutWei: '101000000000000' },
  ])
    await assert.rejects(portfolio(invalidPosition), invalid)
  for (const payoutWei of ['0', '100000000000000']) {
    const account = await portfolio({ ...position, claimable: false, payoutWei })
    assert.equal(account.positions[0].payoutWei, payoutWei)
  }
  const receipt = {
    from,
    hash,
    inputHash: prepared().inputHash,
    status: 'confirmed',
    action: 'openRound',
    marketId: 2,
    valueWei: seed,
    inclusion: { ...current.block, confirmations: '2' },
  }
  await assert.rejects(client(receipt).receipt({ hash }), invalid)
})

test('SDK rejects unsafe origins, malformed input, redirects, false confirmations and excessive responses', async () => {
  for (const origin of [
    'http://example.org',
    'http://localhost.example.org',
    'https://a:b@example.org',
    'https://example.org/path',
    'https://example.org?key=1',
    'https://example.org#fragment',
    'file:///tmp',
  ])
    assert.throws(() => createAgentClient({ origin }), { code: 'INVALID_ORIGIN' })
  for (const origin of [
    'https://example.org',
    'http://localhost:3000',
    'http://127.0.0.1:3100',
    'http://[::1]:3100',
  ]) {
    const api = createAgentClient({
      origin,
      fetch: async (url) => {
        assert.equal(new URL(String(url)).origin, origin)
        return Response.json(
          { error: { code: 'QUOTE_CHANGED', message: 'Untrusted text' } },
          { status: 409 },
        )
      },
    })
    await assert.rejects(api.quote(buy), {
      code: 'QUOTE_CHANGED',
      status: 409,
      message: 'OddsFlock request failed. Check any existing transaction in your wallet before retrying.',
    })
  }
  let requests = 0
  const unavailable = createAgentClient({
    fetch: async () => {
      requests++
      throw Error('unused')
    },
  })
  await assert.rejects(unavailable.prepare({ ...intent, unexpected: 'field' } as Prepare), {
    code: 'INVALID_ARGUMENT',
  })
  assert.equal(requests, 0)
  for (const reply of [
    Response.redirect('https://example.org/'),
    new Response('bad'),
    Response.json({ padding: 'x'.repeat(131072) }),
    Response.json({ ...prepared(), broadcast: true }),
  ]) {
    const api = createAgentClient({ fetch: async () => reply })
    await assert.rejects(api.prepare(intent), invalid)
  }
})
