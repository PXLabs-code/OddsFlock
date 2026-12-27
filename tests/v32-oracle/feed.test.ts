import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { sourceUrls } from '../../src/v3/oracle'
import {
  fetchFastPrices,
  fixtureFastPrices,
  signFastPrices,
  verifyFastPrices,
  type FastScope,
  type FastPrices,
} from '../../scripts/v32-oracle'
import { cooldown } from '../../scripts/v32-oracle/source'

const at = 1798364400
const valid = (at + 90) * 1000
const urls = [...sourceUrls('BTC', at), ...sourceUrls('ETH', at)]
function fakePrice(idx: number, p = idx < 3 ? 50000 : 1600, start = at) {
  const value = String(p)
  if (idx % 3 === 0) return Response.json([[start, p, p, p, p, 1]])
  if (idx % 3 === 1)
    return Response.json({
      data: {
        pair: (idx < 3 ? 'BTC' : 'ETH') + '/USD',
        ohlc: [{ timestamp: String(start), low: value, high: value, open: value, close: value }],
      },
    })
  return Response.json({
    code: 0,
    method: 'public/get-candlestick',
    result: {
      instrument_name: (idx < 3 ? 'BTC' : 'ETH') + '_USD',
      interval: '1m',
      data: [{ t: start * 1000, l: value, h: value, o: value, c: value }],
    },
  })
}
function fake(t: TestContext, respond: (i: number) => Response = (i) => fakePrice(i)) {
  const calls: number[] = []
  const clock = { now: valid }
  t.mock.method(Date, 'now', () => clock.now)
  t.mock.method(globalThis, 'fetch', async (input: string, opts: RequestInit) => {
    const i = urls.indexOf(input)
    calls.push(i)
    assert(
      i >= 0 && opts.cache === 'no-store' && opts.redirect === 'manual' && opts.credentials === 'omit',
    )
    assert(opts.signal && !opts.signal.aborted)
    return respond(i)
  })
  return { calls, clock }
}
const account = privateKeyToAccount(generatePrivateKey())
const scope: FastScope = {
  chainId: 84538453,
  round: 1,
  closesAt: at,
  signer: account.address,
  oracle: '0x1111111111111111111111111111111111111111',
  market: '0x2222222222222222222222222222222222222222',
}
const shortBudget = { deadlineMs: valid + 4000 }
test('no I/O before the first full close plus 30s, invalid time or cancellation', async (t) => {
  const { calls, clock } = fake(t)
  clock.now--
  await assert.rejects(fetchFastPrices(at), /FAST_TOO_EARLY/)
  await assert.rejects(fetchFastPrices(at - 1), /INVALID_FAST_CUTOFF/)
  clock.now++
  await assert.rejects(fetchFastPrices(at, { deadlineMs: valid }), /FAST_ORACLE_DEADLINE/)
  await assert.rejects(fetchFastPrices(at, { signal: AbortSignal.abort() }), /FAST_ORACLE_ABORTED/)
  assert.deepEqual(calls, [])
})
test('six fixed HTTPS URLs, exact OHLC, E8 median and immutable live rows', async (t) => {
  const { calls } = fake(t, (i) => fakePrice(i, [50000, 50030, 49990, 1599.99, 1599.98, 1600][i]))
  const rows = await fetchFastPrices(at)
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5])
  assert.deepEqual(
    rows.map((r) => r.priceE8),
    ['5000000000000', '159999000000'],
  )
  assert(rows.every((row) => Object.isFrozen(row) && Object.isFrozen(row.pricesE8)))
  assert(Object.isFrozen(rows))
  assert(rows.every((row) => row.observedAt === at + 60 && row.fetchedAt === at + 90))
  await assert.rejects(signFastPrices(scope, structuredClone(rows), account), /FAST_REAL_QUOTES_REQUIRED/)
  const proof = await signFastPrices(scope, rows, account)
  assert.deepEqual(await verifyFastPrices(scope, JSON.parse(JSON.stringify(proof))), proof)
  await assert.rejects(signFastPrices(scope, rows, account), /FAST_ALREADY_SIGNED/)
})
test('Retry-After accepts exact seconds and HTTP dates and rejects bad values', () => {
  assert.equal(cooldown('3', valid), 3000)
  assert.equal(cooldown(new Date(valid + 9000).toUTCString(), valid), 9000)
  assert.equal(cooldown('not a date', valid), null)
  assert.equal(cooldown('-1', valid), null)
})
test('retry budget cannot be extended by an oversized venue cooldown', async (t) => {
  const { calls } = fake(t, (i) =>
    i === 0 ? new Response(null, { status: 429, headers: { 'retry-after': '1800' } }) : fakePrice(i),
  )
  await assert.rejects(fetchFastPrices(at), /FAST_SOURCE_RATE_LIMIT/)
  assert.equal(calls.length, 6)
})
test('network errors and rate limits only retry the same timestamps after longest cooldown', async (t) => {
  const controller = new AbortController()
  const { calls } = fake(t, (i) => {
    if (i === 0) throw Error('not for release')
    if (i === 4) return new Response(null, { status: 503, headers: { 'retry-after': '12' } })
    return fakePrice(i)
  })
  const seen: unknown[] = []
  await assert.rejects(
    fetchFastPrices(at, {
      signal: controller.signal,
      onRetry: (entry) => {
        seen.push(entry)
        controller.abort()
      },
    }),
    /FAST_ORACLE_ABORTED/,
  )
  assert.equal(calls.length, 6)
  assert.deepEqual(seen, [
    {
      attempt: 1,
      waitMs: 12000,
      issues: [
        { venue: 'Coinbase Exchange', asset: 'BTC', reason: 'TRANSPORT' },
        { venue: 'Bitstamp', asset: 'ETH', reason: 'UNAVAILABLE' },
      ],
    },
  ])
})
test('missing one minute on one venue cannot substitute the adjacent minute', async (t) => {
  fake(t, (i) => (i === 5 ? fakePrice(i, 1600, at - 60) : fakePrice(i)))
  await assert.rejects(fetchFastPrices(at, shortBudget), /FAST_SOURCE_CANDLE_MISSING_OR_INVALID/)
})
test('a 1% spread is valid but a larger spread and near-zero prices fail closed', async (t) => {
  let mode = 0
  fake(t, (i) =>
    mode === 2 ? fakePrice(i, 0.00001) : i === 0 ? fakePrice(0, 50500 + mode) : fakePrice(i),
  )
  const rows = await fetchFastPrices(at)
  assert.equal(rows[0].priceE8, '5000000000000')
  mode++
  await assert.rejects(fetchFastPrices(at), /FAST_PRICE_OUT_OF_BOUNDS/)
  mode++
  await assert.rejects(fetchFastPrices(at), /FAST_PRICE_OUT_OF_BOUNDS/)
})
test('redirects and malformed HTTP hints stop the whole read, not a venue substitution', async (t) => {
  let redirect = true
  const { calls } = fake(t, (i) =>
    i !== 0
      ? fakePrice(i)
      : redirect
        ? new Response(null, { status: 302 })
        : new Response(null, { status: 429, headers: { 'retry-after': '-42' } }),
  )
  await assert.rejects(fetchFastPrices(at), /FAST_SOURCE_INVALID_RESPONSE/)
  redirect = false
  await assert.rejects(fetchFastPrices(at), /FAST_SOURCE_RATE_LIMIT/)
  assert.equal(calls.length, 12)
})
test('prebuilt fixtures, stale reads and signer mismatch never request a Vibenet signature', async (t) => {
  const { clock } = fake(t)
  const signer = {
    address: account.address,
    signTypedData: async () => {
      throw Error('unexpected signature')
    },
  }
  const rows = await fetchFastPrices(at)
  await assert.rejects(
    signFastPrices(scope, fixtureFastPrices(at, [1_000_000n, 300_000n]), signer),
    /FAST_REAL_QUOTES_REQUIRED/,
  )
  await assert.rejects(
    signFastPrices({ ...scope, signer: scope.market }, rows, signer),
    /INVALID_FAST_ORACLE/,
  )
  await assert.rejects(
    signFastPrices(scope, rows, privateKeyToAccount(generatePrivateKey())),
    /FAST_SIGNER_MISMATCH/,
  )
  clock.now += 121000
  await assert.rejects(signFastPrices(scope, rows, signer), /FAST_SIGNING_WINDOW/)
})
test('local fixture proof is bound to asset, price, message, cutoff, deployment, round, signer and chain', async () => {
  const local: FastScope = { ...scope, chainId: 31337 }
  const fixture = fixtureFastPrices(at, [4900000000000n, 150000000000n])
  const proof = await signFastPrices(local, fixture, account)
  assert.deepEqual(await verifyFastPrices(local, proof), proof)
  const [btc, eth] = proof
  for (const changed of [
    { chainId: 1 },
    { chainId: 84538453 },
    { round: 2 },
    { round: 4 },
    { closesAt: at + 300 },
    { oracle: scope.market, market: scope.oracle },
    { market: '0x3333333333333333333333333333333333333333' },
    { oracle: '0x3333333333333333333333333333333333333333' },
    { signer: privateKeyToAccount(generatePrivateKey()).address },
  ]) {
    await assert.rejects(verifyFastPrices({ ...local, ...changed } as FastScope, proof))
  }
  await assert.rejects(verifyFastPrices(local, [eth, btc]))
  await assert.rejects(verifyFastPrices(local, [btc]))
  await assert.rejects(verifyFastPrices(local, [{ ...btc, priceE8: '1' }, eth]))
  await assert.rejects(verifyFastPrices(local, [{ ...btc, observedAt: at + 120 }, eth]))
  await assert.rejects(
    verifyFastPrices(local, [{ ...btc, pricesE8: ['4900000000001', btc.priceE8, btc.priceE8] }, eth]),
  )
  await assert.rejects(verifyFastPrices(local, [{ ...btc, digest: eth.digest }, eth]))
  await assert.rejects(verifyFastPrices(local, [{ ...btc, proof: eth.proof }, eth]))
  await assert.rejects(verifyFastPrices(local, [{ ...btc, proof: '0x1234' }, eth]))
  await assert.rejects(
    verifyFastPrices(local, [{ ...btc, proof: (btc.proof + '00') as `0x${string}` }, eth]),
  )
  await assert.rejects(signFastPrices(local, fixture.slice().reverse() as FastPrices, account))
})
test('a fresh six-candle read recovers after a temporary missing candle and a 429', async (t) => {
  let failed = true
  const { calls } = fake(t, (i) => {
    if (failed && i === 0) return new Response(null, { status: 429, headers: { 'retry-after': '1' } })
    if (failed && i === 3) return Response.json([])
    if (i === 1 && failed) return fakePrice(i, 50010)
    return fakePrice(i)
  })
  const retries: number[] = []
  const rows = await fetchFastPrices(at, {
    onRetry(ev) {
      retries.push(ev.waitMs)
      failed = false
    },
  })
  assert.deepEqual(retries, [5000])
  assert.deepEqual(calls, [0, 1, 2, 3, 4, 5, 0, 1, 2, 3, 4, 5])
  assert.equal(rows[0].pricesE8[1], '5000000000000')
})
test('concurrent calls reserve one slot even if a local signer fails', async (t) => {
  fake(t)
  const local = { ...scope, round: 2 }
  const rows = await fetchFastPrices(at)
  const signer = {
    address: account.address,
    signTypedData: async () => {
      throw Error('unavailable')
    },
  }
  const results = await Promise.allSettled([
    signFastPrices(local, rows, signer),
    signFastPrices(local, rows, signer),
  ])
  assert.deepEqual(
    results.map((r) => (r.status === 'rejected' ? r.reason.message : r.status)),
    ['FAST_SIGNING_FAILED', 'FAST_ALREADY_SIGNED'],
  )
})
