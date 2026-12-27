import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import { sourceCheck } from '../src/v3/source-check'
import { fetchObservation, oracleSources, sourceUrls, readCandles } from '../src/v3/oracle'

const start = 1798344600
const urls = sourceUrls('BTC', start)
const payloads = () => {
  // The historical closes match the deployed manifest. Other test OHLC fields
  // are local wire-format examples and never enter the public handler.
  const coinbase = [[start, 49300, 49400, 49330, 49346.46, 1]]
  const bitstamp = {
    data: {
      pair: 'BTC/USD',
      ohlc: [
        {
          timestamp: String(start),
          open: '49330',
          low: '49300',
          high: '49400',
          close: '49345.69',
        },
      ],
    },
  }
  const crypto = {
    method: 'public/get-candlestick',
    code: 0,
    result: {
      instrument_name: 'BTC_USD',
      interval: '1m',
      data: [{ t: start * 1000, l: '49300', h: '49400', o: '49330', c: '49354.18' }],
    },
  }
  return [coinbase, bitstamp, crypto] as const
}
const success: typeof fetch = async (input, init) => {
  const index = urls.indexOf(String(input))
  assert(index >= 0)
  assert.equal(init?.credentials, 'omit')
  assert.equal(init?.redirect, 'manual')
  assert.equal(init?.cache, 'no-store')
  assert.deepEqual(init?.headers, {
    accept: 'application/json',
    'user-agent': 'OddsFlock/3.0 (public test market data)',
  })
  return Response.json(payloads()[index])
}

test('Fixed BTC reference matches the deployment record and settlement parser, cached only for 30 seconds', async (t) => {
  let now = 1798345000
  t.mock.method(Date, 'now', () => now * 1000)
  const calls = t.mock.method(globalThis, 'fetch', success)
  const response = await sourceCheck()
  const result = await response.json()
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('Cache-Control'), 'public, max-age=30, s-maxage=30')
  assert.equal(sourceCheck.length, 0)
  assert.equal(result.ok, true)
  assert.equal(result.checkedAt, now)
  assert.equal(result.sources.length, 3)
  const expected = JSON.parse(readFileSync('docs/v3-deployment.json', 'utf8')).priceReferences[0]
  assert.equal(result.asset, expected.asset)
  assert.equal(result.closesAt, expected.closesAt)
  assert.equal(result.observedAt, expected.observedAt)
  assert.equal(result.referencePriceE8, expected.priceE8)
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(result.sources[i], {
      name: oracleSources[i],
      url: urls[i],
      expectedE8: expected.pricesE8[i],
      priceE8: expected.pricesE8[i],
      status: 'match',
      httpStatus: 200,
    })
  }
  now += 29
  const cached = await sourceCheck()
  assert.equal(cached.headers.get('Cache-Control'), 'public, max-age=1, s-maxage=1')
  assert.deepEqual(await cached.json(), result)
  assert.equal(calls.mock.callCount(), 3)
  now++
  await sourceCheck()
  assert.equal(calls.mock.callCount(), 6)
  assert.deepEqual(await fetchObservation('BTC', start, success), expected)
})

test('HTTP, transport and malformed candle failures remain independent, sanitized and short-lived', async (t) => {
  let now = 1798346000
  t.mock.method(Date, 'now', () => now * 1000)
  const broken: typeof fetch = async (input) => {
    if (input === urls[0])
      return new Response('untrusted diagnostic details', {
        status: 429,
        headers: { 'retry-after': '60' },
      })
    if (input === urls[1]) throw new Error('internal connection diagnostic')
    return Response.json({ error: 'sensitive venue detail' })
  }
  const calls = t.mock.method(globalThis, 'fetch', broken)
  const response = await sourceCheck()
  const raw = await response.text()
  assert(!/sensitive|untrusted|internal|diagnostic/i.test(raw))
  const result = JSON.parse(raw)
  assert.equal(result.ok, false)
  assert.equal(result.sources[0].status, 'http_error')
  assert.equal(result.sources[0].httpStatus, 429)
  assert.equal(result.sources[1].status, 'network_error')
  assert.equal(result.sources[1].httpStatus, undefined)
  assert.equal(result.sources[2].status, 'invalid_candle')
  assert.equal(result.sources[2].httpStatus, 200)
  for (const row of result.sources) assert.equal(row.priceE8, undefined)
  calls.mock.mockImplementation(success)
  now += 9
  assert.equal((await (await sourceCheck()).json()).ok, false)
  assert.equal(calls.mock.callCount(), 3)
  now++
  assert.equal((await (await sourceCheck()).json()).ok, true)
  assert.equal(calls.mock.callCount(), 6)
})

test('A missing minute is not filled from neighbors, a changed price stays visible and redirects are rejected', async (t) => {
  t.mock.method(Date, 'now', () => 1798347000000)
  const [coinbase, bitstamp] = payloads()
  coinbase[0][0] += 60
  bitstamp.data.ohlc[0].close = '49345.70'
  const mixed: typeof fetch = async (input) => {
    if (input === urls[0]) return Response.json(coinbase)
    if (input === urls[1]) return Response.json(bitstamp)
    return Response.redirect('https://invalid.test/never-follow', 302)
  }
  const calls = t.mock.method(globalThis, 'fetch', mixed)
  const raw = await (await sourceCheck()).text()
  assert(!raw.includes('never-follow'))
  const result = JSON.parse(raw)
  assert.equal(result.ok, false)
  assert.equal(result.sources[0].status, 'invalid_candle')
  assert.equal(result.sources[1].status, 'mismatch')
  assert.equal(result.sources[1].priceE8, '4934570000000')
  assert.equal(result.sources[1].expectedE8, '4934569000000')
  assert.equal(result.sources[2].httpStatus, 302)
  assert.equal(calls.mock.callCount(), 3)
  await assert.rejects(fetchObservation('BTC', start, mixed), /ORACLE_UNAVAILABLE/)
})

test('a brief 429 only retries the rate-limited fixed candle once, within the same timeout', async () => {
  const calls = new Map<string, number>()
  let original: AbortSignal | null | undefined
  const request: typeof fetch = async (url, init) => {
    const n = (calls.get(String(url)) || 0) + 1
    calls.set(String(url), n)
    if (url === urls[0]) {
      if (n === 1) {
        original = init?.signal
        return new Response('busy', { status: 429 })
      }
      assert(original)
      assert.equal(init?.signal, original)
    }
    return success(url, init)
  }
  const observed = await fetchObservation('BTC', start, request)
  assert.equal(observed.priceE8, '4934646000000')
  assert.deepEqual(
    urls.map((url) => calls.get(url)),
    [2, 1, 1],
  )
})

test('a second 429 or a long, malformed or over-budget cooldown stops the read', async () => {
  for (const [retryAfter, timeout, calls] of [
    ['1', 6500, 2],
    ['30', 6500, 1],
    ['not-a-date', 6500, 1],
    ['2', 2500, 1],
  ] as const) {
    let count = 0
    const busy: typeof fetch = async (url) => {
      count++
      assert.equal(url, urls[0])
      return new Response('private diagnostics', { status: 429, headers: { 'retry-after': retryAfter } })
    }
    await assert.rejects(readCandles(urls[0], busy, timeout), /ORACLE_UNAVAILABLE/)
    assert.equal(count, calls)
  }
})
