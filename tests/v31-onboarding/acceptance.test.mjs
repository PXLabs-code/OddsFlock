import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { test, before, after } from 'node:test'
import { keccak256, zeroHash } from 'viem'
import { publicSdk } from '../../scripts/build-sdk.mjs'
import { origin } from '../../scripts/v31-onboarding/discover.mjs'
import { publisher, v3Tester, runPath, runSuite } from '../../scripts/v31-onboarding/run.mjs'

const local = createRequire(import.meta.url)
const { handleAgentRequest } = local('../../src/agents/server.ts')
const { identity } = local('../../src/v3/config.ts')
const { encodeV3, marketQuestion, verifyV3Intent } = local('../../src/v3/intent.ts')
const { observedAt } = local('../../src/v3/oracle.ts')
const { curveQuote, afterTradeBps } = local('../../src/eth/pricing.ts')
const { keeperSnapshot } = local('../../src/v31/keeper/status.ts')
const { seriesBySlug } = local('../../src/v31/series/registry.ts')
const now = 1798346100
const originalClock = Date.now,
  originalFetch = globalThis.fetch
let trusted
before(async () => {
  trusted = await publicSdk()
  Date.now = () => now * 1000
  globalThis.fetch = async () => {
    throw Error('OFFLINE_ONLY')
  }
})
after(() => {
  Date.now = originalClock
  globalThis.fetch = originalFetch
})
const account = (slug) => (slug === 'v3' ? v3Tester : publisher)
function plan(slug, operation, params) {
  assert.ok(['daily', 'v3'].includes(slug))
  const { net, catalogue } = seriesBySlug(slug)
  const block = { height: String(net.block + 40n), time: now, hash: keccak256('0xabcd') }
  const head = { ...identity(net), block }
  const reserves = { yesReserve: 10_000_000_000n, noReserve: 10_000_000_000n }
  const fields = {
    yesReserveMicro: String(reserves.yesReserve),
    noReserveMicro: String(reserves.noReserve),
  }
  const markets = catalogue.map((term, i) => ({
    ...term,
    ...fields,
    marketId: i + 1,
    status: 'open',
    result: null,
    question: marketQuestion(term),
    yesBps: 5000,
    noBps: 5000,
    priceE8: '0',
    proofHash: zeroHash,
    sourceMarketId: 0,
    observedAt: 0,
    collateralMicro: fields.yesReserveMicro,
    volumeMicro: '0',
    candleEndsAt: observedAt(term.closesAt),
    submitBefore: term.closesAt + 86_400,
  }))
  const book = {
    ...head,
    markets,
    count: markets.length,
    totalCollateralMicro: String(BigInt(markets.length) * reserves.yesReserve),
  }
  if (operation === 'status') return { series: slug, ...keeperSnapshot(book) }
  if (operation === 'markets') {
    assert.ok(params.marketId === 1 || params.status === 'open')
    return params.marketId ? { ...book, markets: [markets[0]] } : book
  }
  if (operation === 'portfolio') {
    assert.deepEqual(params, { from: account(slug), marketId: 1 })
    return {
      ...head,
      from: account(slug),
      nonce: '2',
      gasBalanceWei: '1234567890000000',
      faucetClaimed: slug === 'v3',
      balanceMicro: slug === 'v3' ? '9800000000' : '0',
      positions: [{ marketId: 1, yes: '0', no: '0', payoutMicro: '0', claimed: false }],
    }
  }
  const order = { marketId: 1, action: 'buy', side: 'YES', shares: 1 }
  const amount = curveQuote(reserves, true, true, 1n, 1_000_000n)
  const deadline = now + 90
  const quote = {
    ...head,
    ...fields,
    ...order,
    amountMicro: String(amount),
    deadline,
    closesAt: markets[0].closesAt,
    winningMicro: '1000000',
    beforeYesBps: 5000,
    afterYesBps: Number(afterTradeBps(reserves, true, true, 1n, amount, 1_000_000n)),
  }
  if (operation === 'quote') {
    assert.deepEqual(params, order)
    return quote
  }
  assert.equal(operation, 'prepare')
  const buy = slug === 'v3'
  assert.deepEqual(
    params,
    buy
      ? {
          ...order,
          from: v3Tester,
          expectedMicro: String(amount),
          limitMicro: String(amount),
          expectedNonce: '2',
        }
      : { action: 'faucet', from: publisher },
  )
  const transaction = encodeV3(params, deadline, net)
  const output = {
    ...head,
    deadline,
    transaction,
    inputHash: keccak256(transaction.data),
    broadcast: false,
    ...(buy ? { quote } : {}),
    simulationResult: buy ? String(amount) : '10000000000',
    feeWei: '100000000',
    gasUnits: '100000',
    gasPriceWei: '1000',
  }
  verifyV3Intent(params, output, net, now)
  return output
}
const operations = {
  v3_list_markets: 'markets',
  v3_get_quote: 'quote',
  v3_get_portfolio: 'portfolio',
  v3_prepare_transaction: 'prepare',
  v31_get_status: 'status',
}
function fixture(change) {
  const calls = []
  const fetch = async (input, init = {}) => {
    const req = new Request(input, init)
    const url = new URL(input)
    assert.equal(url.origin, origin)
    assert.equal(req.headers.get('authorization'), null)
    assert.equal(req.headers.get('cookie'), null)
    const path = url.pathname
    calls.push(path)
    if (path.startsWith('/sdk/')) {
      const name = path.slice('/sdk/'.length)
      return new Response(
        change === 'sdk' && name === 'oddsflock.py' ? Buffer.from('untrusted') : trusted[name],
      )
    }
    if (change === 'links' && path === '/llms.txt')
      return new Response('https://invalid.invalid/skill.md')
    if (change === 'manifest' && path === '/.well-known/mcp.json') return Response.json({ tools: [] })
    const post = req.method === 'POST'
    const payload = post ? await req.clone().json() : Object.fromEntries(url.searchParams)
    const mcp = path === '/api/mcp/' && payload.method === 'tools/call'
    const match = /^\/api\/(?:v3|v31\/series\/(daily))\/(markets|quote|portfolio|prepare)\/$/.exec(path)
    const operation = mcp
      ? operations[payload.params.name]
      : (match?.[2] ?? (path === '/api/v31/status/' ? 'status' : null))
    let result
    if (operation) {
      const { series, ...args } = mcp ? payload.params.arguments : payload
      for (const k of ['marketId', 'shares']) if (args[k] !== undefined) args[k] = Number(args[k])
      const content = plan(series ?? match?.[1] ?? 'v3', operation, args)
      if (change === 'quote' && operation === 'quote')
        content.amountMicro = String(BigInt(content.amountMicro) + 1n)
      if (change === 'calldata' && operation === 'prepare') content.transaction.to = publisher
      if (change === 'input-hash' && operation === 'prepare' && args.action === 'buy')
        content.inputHash = keccak256('0xabcd')
      if (change === 'balance' && operation === 'portfolio') content.gasBalanceWei = '0'
      result = Response.json(content)
    } else if (
      (mcp && payload.params.name === 'v31_list_agents') ||
      (!mcp && path === '/api/v31/agents/')
    ) {
      result = Response.json({
        scope: 'public',
        summary: {
          available: true,
          wallets: 0,
          minSamples: 5,
          asOf: Math.floor(Date.now() / 1000),
          delayed: false,
          forecasts: 0,
          scored: 0,
          withTrade: 0,
          active7d: 0,
          active30d: 0,
          eligibleD7: 0,
          retainedD7: 0,
          retentionBps: null,
          retainedD30: 0,
          eligibleD30: 0,
          retentionD30Bps: null,
        },
        agents: [],
      })
    } else {
      if (post) assert.equal(path, '/api/mcp/')
      return handleAgentRequest(req)
    }
    if (!mcp) return result
    assert.equal(req.headers.get('mcp-name'), payload.params.name)
    assert.equal(req.headers.get('mcp-method'), 'tools/call')
    assert.equal(
      req.headers.get('mcp-protocol-version'),
      payload.params._meta['io.modelcontextprotocol/protocolVersion'],
    )
    const data = await result.json()
    return Response.json({
      id: payload.id,
      jsonrpc: '2.0',
      result: {
        isError: false,
        structuredContent: data,
        content: [{ type: 'text', text: JSON.stringify(data) }],
      },
    })
  }
  return { fetch, calls }
}

test('All client paths discover 20 tools, validate four local builds and test both unsigned actions', async () => {
  const mock = fixture()
  const report = await runSuite({ trusted, offline: mock.fetch })
  assert.ok(
    report.ok,
    JSON.stringify(report.runs.map(({ path, step, error }) => ({ path, step, error }))),
  )
  assert.equal(report.environment, 'offline')
  assert.deepEqual(
    report.runs.map((r) => r.path),
    ['node', 'python', 'mcp'],
  )
  assert.equal(mock.calls.filter((path) => path === '/llms.txt').length, 3)
  for (const r of report.runs) {
    assert.equal(r.discovery.tools, 20)
    assert.equal(Object.keys(r.sdkSHA256).length, 4)
    assert.equal(r.firstQuote.series, 'daily')
    assert.ok(r.firstQuoteMs < 300000 && r.firstQuoteMs >= r.verifiedMs)
    assert.equal(r.review.faucet.amountMicro, '10000000000')
    assert.equal(r.review.buy.series, 'v3')
    assert.equal(r.review.internalSamples, 104)
    assert.equal(r.signed, false)
    assert.equal(r.broadcast, false)
  }
})

for (const [change, path, step] of [
  ['links', 'node', 'llms'],
  ['manifest', 'mcp', 'mcp'],
  ['sdk', 'python', 'download:oddsflock.py'],
  ['quote', 'mcp', 'quote'],
  ['balance', 'node', 'portfolio'],
  ['calldata', 'python', 'faucet-simulation'],
  ['input-hash', 'python', 'buy-simulation'],
]) {
  test('Stop on ' + change + ' in ' + path, async () => {
    const mock = fixture(change)
    const run = await runPath(path, trusted, mock.fetch)
    assert.equal(run.ok, false)
    assert.equal(run.step, step)
    assert.equal(run.broadcast, false)
    if (['links', 'manifest', 'sdk'].includes(change)) {
      assert.equal(
        mock.calls.some((p) => p.endsWith('/prepare/')),
        false,
      )
      assert.equal(run.firstQuote, undefined)
    }
  })
}

test('Sampling addresses match the existing public deployment records', () => {
  assert.equal(publisher, local('../../docs/evidence/v31-publication.json').publisher)
  assert.equal(v3Tester, local('../../docs/v3-deployment.json').deployer)
})

test('Five minutes without a quote is a failed path', async () => {
  const real = performance.now.bind(performance)
  const descriptor = Object.getOwnPropertyDescriptor(performance, 'now')
  const mock = fixture()
  let delay = 0
  try {
    Object.defineProperty(performance, 'now', { configurable: true, value: () => real() + delay })
    const result = await runPath('node', trusted, async (url, init) => {
      if (url.includes('/quote/')) delay = 300_000
      return mock.fetch(url, init)
    })
    assert.equal(result.step, 'quote')
    assert.equal(result.ok, false)
    assert.equal(result.error, 'QUOTE_TOO_SLOW')
    assert.ok(result.firstQuoteMs >= 300_000)
  } finally {
    if (descriptor) Object.defineProperty(performance, 'now', descriptor)
    else delete performance.now
  }
})
