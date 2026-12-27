import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { historyResponse, type PriceHistory } from '../src/v3/history'

const route = 'https://example.test/api/v3/history/'
const req = (asset: string, range: string) => new Request(route + '?asset=' + asset + '&range=' + range)
const ranges = [
  ['1D', 900, 96],
  ['1W', 3600, 168],
  ['1M', 21600, 120],
] as const
const boundary = 1798329600 // 2026-12-27T00:00:00Z
const at = (t: TestContext, seconds: number) => t.mock.method(Date, 'now', () => seconds * 1000)

// Synthetic wire records for isolated formatting/transport tests only. No sample
// values are imported by the handler. Both venues use different order and units.
function fixture(end: number, step = 900, n = 96, asset = 'BTC') {
  const coinbase = Array.from({ length: n }, (_, i) => [end - (i + 1) * step, 50, 300, 70, 60 + i, 10.2])
  const bitstamp = {
    data: {
      pair: asset + '/USD',
      ohlc: Array.from({ length: n }, (_, i) => ({
        timestamp: String(end - (n - i) * step),
        low: '0.10000000',
        high: '1.00000000',
        open: '0.90',
        close: '0.12345678',
        volume: '14.5',
      })),
    },
  }
  return { coinbase, bitstamp }
}

test('Only GET with one supported asset and one supported range accepts chart requests', async (t) => {
  const transport = t.mock.method(globalThis, 'fetch', async () => {
    throw new Error('Unexpected request')
  })
  for (const query of [
    '',
    '?asset=BTC',
    '?range=1D',
    '?asset=btc&range=1D',
    '?asset=USDC&range=1D',
    '?asset=BTC&range=1H',
    '?asset=BTC&range=toString',
    '?asset=ETH&range=1M&asset=BTC',
    '?asset=BTC&range=1D&range=1D',
    '?asset=BTC&range=1D&url=https://invalid.test/',
    '?asset=https%3A%2F%2Finvalid.test&range=1W',
    '?asset=SOL&range=1W#extra',
  ]) {
    const response = await historyResponse(new Request(route + query))
    assert.equal(response.status, 400)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
  }
  const post = await historyResponse(new Request(route, { method: 'POST', body: '{}' }))
  assert.equal(post.status, 405)
  assert.equal(post.headers.get('Allow'), 'GET')
  assert.equal((await historyResponse(new Request(route + 'x?asset=BTC&range=1D'))).status, 404)
  assert.equal(transport.mock.callCount(), 0)
})

test('All three ranges use complete candles, ascending close seconds and precise E8 units', async (t) => {
  at(t, boundary + 60)
  let calls = 0
  const request: typeof fetch = async (input, init) => {
    const [, step, n] = ranges[calls++]
    assert.equal(
      String(input),
      'https://api.exchange.coinbase.com/products/BTC-USD/candles?granularity=' +
        step +
        '&start=' +
        (boundary - step * n) +
        '&end=' +
        (boundary - 1),
    )
    assert.equal(init?.cache, 'no-store')
    assert.equal(init?.credentials, 'omit')
    assert.equal(init?.redirect, 'manual')
    assert.equal(init?.referrerPolicy, 'no-referrer')
    assert.deepEqual(init?.headers, {
      accept: 'application/json',
      'user-agent': 'OddsFlock/3.0 (public test market data)',
    })
    assert.equal(init?.signal?.aborted, false)
    return Response.json(fixture(boundary, step, n).coinbase)
  }
  t.mock.method(globalThis, 'fetch', request)
  for (const [range, step, n] of ranges) {
    const response = await historyResponse(req('BTC', range))
    assert.equal(response.status, 200)
    const series: PriceHistory = await response.json()
    assert.equal(series.range, range)
    assert.equal(series.asset, 'BTC')
    assert.equal(series.source, 'Coinbase Exchange')
    assert.equal(series.points.length, n)
    assert.deepEqual(
      series.points,
      Array.from({ length: n }, (_, i) => ({
        time: boundary - (n - i - 1) * step,
        priceE8: String((60 + n - i - 1) * 100000000),
      })),
    )
  }
  assert.equal(calls, 3)
})

test('Gaps, duplicate, stale or malformed rows reject a venue before complete fallback', async (t) => {
  let end = boundary
  t.mock.method(Date, 'now', () => (end + 60) * 1000)
  let requests = 0
  const invalid: Array<(rows: number[][]) => void> = [
    (a) => {
      a.pop()
    },
    (a) => {
      a[0] = a[1]
    },
    (a) => {
      a[0][0] += 1
    },
    (a) => {
      a[0][0] += 900
    },
    (a) => {
      a[0][0] -= 96 * 900
    },
    (a) => {
      a[0][4] = 0
    },
    (a) => {
      a[0][4] = 301
    },
    (a) => {
      a[0][4] = 60.123456789
    },
  ]
  let change = invalid[0]
  const request: typeof fetch = async (url) => {
    requests++
    const { coinbase, bitstamp } = fixture(end, 900, 96, 'DOGE')
    if (String(url).includes('api.exchange.coinbase.com')) {
      change(coinbase)
      return Response.json(coinbase)
    }
    assert.equal(
      String(url),
      'https://www.bitstamp.net/api/v2/ohlc/dogeusd/?step=900&limit=96&start=' +
        (end - 86400) +
        '&end=' +
        (end - 1) +
        '&exclude_current_candle=true',
    )
    return Response.json(bitstamp)
  }
  t.mock.method(globalThis, 'fetch', request)
  for (const bad of invalid) {
    change = bad
    const result = await historyResponse(req('DOGE', '1D'))
    assert.equal(result.status, 200)
    const series: PriceHistory = await result.json()
    assert.equal(series.source, 'Bitstamp')
    assert.equal(series.points.length, 96)
    assert(series.points.every((point) => point.priceE8 === '12345678'))
    assert.equal(series.points.at(-1)?.time, end)
    end += 900
  }
  assert.equal(requests, invalid.length * 2)
})

test('Unavailable, oversized and wrong-pair responses fail closed without diagnostics or caching', async (t) => {
  at(t, boundary + 75)
  const bad = [
    () => new Response('private gateway diagnostics', { status: 503 }),
    () => new Response('X'.repeat(32769)),
    () => new Response('[]', { headers: { 'content-length': '50000' } }),
    () => {
      throw new Error('sensitive transport diagnostic')
    },
  ]
  for (const fail of bad) {
    const request: typeof fetch = async (url) =>
      String(url).includes('api.exchange.coinbase.com')
        ? fail()
        : Response.json(fixture(boundary, 900, 96, 'BTC').bitstamp)
    const mocked = t.mock.method(globalThis, 'fetch', request)
    const response = await historyResponse(req('ETH', '1D'))
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('Cache-Control'), 'no-store')
    assert.deepEqual(await response.json(), { error: 'HISTORY_UNAVAILABLE' })
    assert.equal(mocked.mock.callCount(), 2)
    mocked.mock.restore()
  }
})

test('Cached responses are public-only and expire exactly at the next eligible candle', async (t) => {
  let seconds = boundary + 959
  t.mock.method(Date, 'now', () => seconds * 1000)
  const mocked = t.mock.method(globalThis, 'fetch', async () =>
    Response.json(fixture(seconds < boundary + 960 ? boundary : boundary + 900).coinbase),
  )
  const first = await historyResponse(req('LTC', '1D'))
  assert.equal(first.headers.get('Cache-Control'), 'public, max-age=1, s-maxage=1')
  const replay = await historyResponse(
    new Request(route + '?range=1D&asset=LTC', { headers: { Cookie: 'nonce=local-test' } }),
  )
  assert.deepEqual(await replay.json(), await first.json())
  assert.equal(mocked.mock.callCount(), 1)
  seconds++
  const next: PriceHistory = await (await historyResponse(req('LTC', '1D'))).json()
  assert.equal(next.points.at(-1)?.time, boundary + 900)
  assert.equal(mocked.mock.callCount(), 2)
})
