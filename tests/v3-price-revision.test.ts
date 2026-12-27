import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { isHex, keccak256, zeroHash } from 'viem'
import published from '../docs/evidence/btc-vibenet.json'
import { createV3Client } from '../packages/agent-client/v3'
import { ServiceError } from '../src/agents/protocol'
import { handleAgentRequest } from '../src/agents/server'
import type { WalletDatabase } from '../src/web3/auth/store'
import { catalogue } from '../src/v3/catalogue'
import { identity, publicV3 } from '../src/v3/config'
import { sourceUrls, verifyProof } from '../src/v3/oracle'
import { V3Reader } from '../src/v3/reader'
import { recheckMarket } from '../src/v3/recheck'
import type { V3Market } from '../src/v3/types'

// Real archived proof. All RPC state, times and OHLC envelopes below are local test data.
const start = published.closesAt
const urls = sourceUrls('BTC', start)
const now = start + 1800
const header = {
  ...identity(publicV3),
  block: { time: now - 1, height: '3726000', hash: keccak256('0x01') },
}
const observation = {
  asset: published.asset,
  closesAt: start,
  observedAt: published.candleEndsAt,
  priceE8: published.priceE8,
  pricesE8: published.sources.map((s) => s.priceE8),
}
const saved = { observation: JSON.stringify(observation), proof: published.proof }

function archive(row: { observation: string; proof: string | null } | null): WalletDatabase {
  return {
    prepare(sql) {
      assert.match(sql, /^SELECT observation, proof FROM v3_observations WHERE /)
      return {
        bind(...keys) {
          assert.deepEqual(keys, [publicV3.chainId, publicV3.oracle.toLowerCase(), 'BTC', start])
          return this
        },
        async first<T>() {
          return row as T | null
        },
        async all() {
          assert.fail('Expected one archived candle')
        },
      }
    },
    async batch() {
      assert.fail('The recheck must never modify the archive')
    },
  }
}

function fixture(t: TestContext) {
  t.mock.method(Date, 'now', () => now * 1000)
  const overrides: Partial<V3Market> = {}
  const closes = ['49170.28', '49171.82', '49176.93']
  const confirm = t.mock.fn(async () => {})
  const open = t.mock.method(V3Reader, 'open', async (network: typeof publicV3) => {
    assert.equal(network, publicV3)
    return {
      header,
      confirm,
      async market(marketId: number) {
        return {
          marketId,
          ...catalogue[marketId - 1],
          status: 'resolved',
          sourceMarketId: 1,
          result: marketId === 1 ? 'YES' : 'NO',
          priceE8: observation.priceE8,
          proofHash: published.proofHash,
          observedAt: observation.observedAt,
          ...overrides,
        }
      },
    }
  })
  const request: typeof fetch = async (input, init) => {
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'manual')
    assert.equal(init?.cache, 'no-store')
    const k = urls.indexOf(String(input))
    assert(k >= 0)
    // The archived Coinbase value equals this open. Recheck must read the close.
    if (k === 0) return Response.json([[start, 48000, 51000, 49207.78, Number(closes[0]), 1]])
    if (k === 1)
      return Response.json({
        data: {
          pair: 'BTC/USD',
          ohlc: [
            { timestamp: String(start), low: '48000', high: '51000', open: '49200', close: closes[1] },
          ],
        },
      })
    return Response.json({
      method: 'public/get-candlestick',
      code: 0,
      result: {
        instrument_name: 'BTC_USD',
        interval: '1m',
        data: [{ t: start * 1000, l: '48000', h: '51000', o: '49215', c: closes[2] }],
      },
    })
  }
  const calls = t.mock.method(globalThis, 'fetch', request)
  return { overrides, closes, confirm, open, calls }
}

function failure(code: string, status: number) {
  return (err: unknown) => {
    assert(err instanceof ServiceError)
    assert.equal(err.code, code)
    assert.equal(err.status, status)
    assert.doesNotMatch(err.message, /untrusted|internal|sensitive|https?:\/\//i)
    return true
  }
}

test('Both strikes use the original signed prices and disclose a later Coinbase revision', async (t) => {
  const { calls, confirm } = fixture(t)
  for (const id of [1, 2]) {
    const r = await recheckMarket(id, id === 1 ? archive(saved) : undefined)
    assert.deepEqual(JSON.parse(JSON.stringify(r)), r)
    assert.deepEqual(r.block, header.block)
    for (const [key, value] of Object.entries(identity(publicV3)))
      assert.equal(r[key as keyof typeof r], value)
    assert.equal(r.marketId, id)
    assert.equal(r.targetE8, catalogue[id - 1].targetE8)
    assert.equal(r.closesAt, start)
    assert.equal(r.observedAt, observation.observedAt)
    assert.equal(r.checkedAt, now)
    assert.equal(r.sourceMarketId, 1)
    assert.equal(r.proof, published.proof)
    assert.equal(keccak256(r.proof), r.proofHash)
    assert.deepEqual(await verifyProof(publicV3, 'BTC', start, r.proof), observation)
    assert.equal(r.priceE8, '4917693000000')
    assert.equal(r.recheckedPriceE8, '4917182000000')
    assert.equal(r.deltaE8, '-511000000')
    assert.equal(r.status, 'revised')
    assert.equal(r.medianChanged, true)
    assert.equal(r.result, id === 1 ? 'YES' : 'NO')
    assert.equal(r.recheckedResult, r.result)
    assert.equal(r.resultChanged, false)
    assert.deepEqual(
      r.sources,
      published.sources.map((s, i) => ({
        ...s,
        changed: i === 0,
        recheckedPriceE8: i === 0 ? '4917028000000' : s.priceE8,
        deltaE8: i === 0 ? '-3750000000' : '0',
      })),
    )
  }
  assert.equal(confirm.mock.callCount(), 2)
  assert.deepEqual(
    calls.mock.calls.map(({ arguments: args }) => args[0]),
    [...urls, ...urls],
  )
})

test('A one-unit revision is visible even when the signed median does not move', async (t) => {
  const { closes } = fixture(t)
  closes[0] = '49207.78'
  const same = await recheckMarket(1)
  assert.equal(same.status, 'match')
  assert.equal(same.deltaE8, '0')
  assert(same.sources.every((s) => !s.changed && s.deltaE8 === '0'))
  closes[1] = '49171.82000001'
  const moved = await recheckMarket(1)
  assert.equal(moved.status, 'revised')
  assert.equal(moved.medianChanged, false)
  assert.equal(moved.sources[1].deltaE8, '1')
  assert.equal(moved.resultChanged, false)
})

test('Hypothetical reversals preserve the actual result and use an inclusive target', async (t) => {
  const { closes } = fixture(t)
  closes.fill('50090')
  const up = await recheckMarket(2)
  assert.equal(up.result, 'NO')
  assert.equal(up.recheckedResult, 'YES')
  assert.equal(up.deltaE8, '91307000000')
  assert.equal(up.resultChanged, true)
  closes.fill('48609.99')
  const down = await recheckMarket(1)
  assert.equal(down.result, 'YES')
  assert.equal(down.recheckedResult, 'NO')
  assert.equal(down.resultChanged, true)
})

test('Unknown markets, unresolved shared prices and voided markets never reach the archive or venues', async (t) => {
  const { open, overrides, calls } = fixture(t)
  const db = archive(saved)
  const read = t.mock.method(db, 'prepare')
  for (const id of [0, -1, 1.5, NaN, Infinity, catalogue.length + 1])
    await assert.rejects(recheckMarket(id, db), failure('MARKET_NOT_FOUND', 404))
  assert.equal(open.mock.callCount(), 0)
  for (const [status, result, sourceMarketId] of [
    ['open', null, 0],
    ['closed', null, 0],
    ['closed', null, 1],
    ['void', 'VOID', 0],
    ['resolved', 'YES', 0],
  ] as const) {
    Object.assign(overrides, { status, result, sourceMarketId })
    await assert.rejects(recheckMarket(2, db), failure('MARKET_NOT_RESOLVED', 409))
  }
  assert.equal(read.mock.callCount(), 0)
  assert.equal(calls.mock.callCount(), 0)
})

test('Missing or corrupt archive data cannot fall back to a local copy, re-sign or query venues', async (t) => {
  const { overrides, calls } = fixture(t)
  const bad = failure('UNVERIFIED_ARCHIVE', 503)
  for (const row of [
    null,
    { ...saved, proof: null },
    { ...saved, observation: 'untrusted syntax' },
    { ...saved, proof: '0x' },
    {
      ...saved,
      observation: JSON.stringify({
        ...observation,
        pricesE8: ['4920778000001', ...observation.pricesE8.slice(1)],
      }),
    },
  ]) {
    const db = archive(row)
    const writes = t.mock.method(db, 'batch')
    await assert.rejects(recheckMarket(1, db), bad)
    assert.equal(writes.mock.callCount(), 0)
  }
  overrides.proofHash = zeroHash
  await assert.rejects(recheckMarket(1, archive(saved)), bad)
  // The signature still has to verify even when the digest agrees with the mocked chain.
  const modified = saved.proof.slice(0, 194) + '00' + saved.proof.slice(196)
  assert(isHex(modified) && modified !== saved.proof)
  overrides.proofHash = keccak256(modified)
  await assert.rejects(recheckMarket(1, archive({ ...saved, proof: modified })), bad)
  assert.equal(calls.mock.callCount(), 0)
})

test('Unavailable, stale or divergent sources never produce a partial median or leak provider details', async (t) => {
  const { calls, closes } = fixture(t)
  const bad = failure('SOURCE_UNAVAILABLE', 503)
  for (const error of [
    new Response('sensitive details', { status: 429, headers: { 'retry-after': '30' } }),
    Response.redirect('https://untrusted.invalid', 302),
    Response.json([[start - 60, 48000, 51000, 49207.78, 49170.28, 1]]),
  ]) {
    calls.mock.mockImplementationOnce(async () => error)
    await assert.rejects(recheckMarket(1), bad)
  }
  closes[0] = '51000'
  await assert.rejects(recheckMarket(1), bad)
})

test('A changed block or failed RPC aborts before venue access and reports a safe code', async (t) => {
  const { confirm, open, calls } = fixture(t)
  confirm.mock.mockImplementationOnce(async () => {
    throw new ServiceError('REORG', 'Block changed.', 409)
  })
  await assert.rejects(recheckMarket(1), failure('REORG', 409))
  open.mock.mockImplementationOnce(async () => {
    throw new Error('internal endpoint')
  })
  await assert.rejects(recheckMarket(1), failure('RPC_UNAVAILABLE', 503))
  assert.equal(calls.mock.callCount(), 0)
})

test('REST and MCP agree and reject caller-provided URLs, duplicate IDs and alternate networks', async (t) => {
  const { open, calls } = fixture(t)
  const origin = 'https://agent.example'
  const url = origin + '/api/v3/recheck/?marketId=2'
  const request = (suffix = '') => new Request(url + suffix)
  const tool = (args: object) =>
    handleAgentRequest(
      new Request(origin + '/api/mcp/', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'v3_recheck_prices', arguments: args },
        }),
      }),
    )
  for (const extra of ['&marketId=2', '&url=https://untrusted.invalid', '&proof=0x'])
    assert.equal((await handleAgentRequest(request(extra))).status, 400)
  const bad = await tool({ marketId: 2, url: 'https://untrusted.invalid' })
  assert.equal((await bad.json()).result.isError, true)
  const local = await handleAgentRequest(request(), 'http://localhost:3000', {
    ...publicV3,
    chainId: 31337,
    rpc: 'http://127.0.0.1:8545',
  })
  assert.equal(local.status, 409)
  assert.equal((await local.json()).error.code, 'UNSUPPORTED_NETWORK')
  assert.equal(open.mock.callCount(), 0)
  assert.equal(calls.mock.callCount(), 0)
  const res = await handleAgentRequest(request())
  assert.equal(res.status, 200)
  assert.equal(res.headers.get('cache-control'), 'no-store')
  const data = await res.json()
  const { result } = await (await tool({ marketId: 2 })).json()
  assert.equal(result.isError, false)
  assert.deepEqual(result.structuredContent, data)
  assert.deepEqual(JSON.parse(result.content[0].text), data)
  calls.mock.mockImplementationOnce(
    async () => new Response('untrusted source', { status: 429, headers: { 'retry-after': '30' } }),
  )
  const failed = await handleAgentRequest(request())
  assert.equal(failed.status, 503)
  assert.equal((await failed.json()).error.code, 'SOURCE_UNAVAILABLE')
})

test('SDK independently validates a successful read and rejects inconsistent revision fields', async (t) => {
  const { calls } = fixture(t)
  const input = { marketId: 2 }
  const sdk = createV3Client({
    origin: 'https://agent.example',
    fetch: async (input, init) => handleAgentRequest(new Request(input, init)),
  })
  const row = await sdk.recheck(input)
  assert.equal(row.status, 'revised')
  assert.equal(row.resultChanged, false)
  for (const patch of [
    { deltaE8: '511000000' },
    { status: 'match' },
    { resultChanged: true },
    { recheckedResult: 'YES' },
    { sources: row.sources.map((s, i) => (i === 0 ? { ...s, url: 'https://untrusted.invalid' } : s)) },
    { sources: row.sources.map((s, i) => (i === 0 ? { ...s, changed: false } : s)) },
    { proofHash: zeroHash },
  ]) {
    const mismatch = createV3Client({ fetch: async () => Response.json({ ...row, ...patch }) })
    await assert.rejects(mismatch.recheck(input), failure('UNVERIFIED_RESPONSE', 422))
  }
  assert.equal(calls.mock.callCount(), 3)
})
