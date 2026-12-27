// Public chart data only. Settlement never consumes this series or its cache.
import { isOracleAsset, readCandles, candle, type OracleAsset } from './oracle'

const windows = {
  '1D': { step: 900, count: 96 },
  '1W': { step: 3600, count: 168 },
  '1M': { step: 21600, count: 120 },
} as const

type Range = keyof typeof windows
export type PriceHistory = {
  asset: OracleAsset
  range: Range
  source: string
  url: string
  /** Completed candle end, Unix seconds. USD price scaled by 1e8. */
  points: { time: number; priceE8: string }[]
}

const venues = ['Coinbase Exchange', 'Bitstamp'] as const
type Venue = (typeof venues)[number]
const publicationLag = 60
// At most 8 assets × 3 windows. Keep only serialized public data. In particular,
// never pass a live response, stream, or pending fetch between Worker requests.
const snapshots = new Map<string, { body: string; expires: number; end: number }>()

function check(ok: unknown): asserts ok {
  if (!ok) throw new Error('INVALID_HISTORY')
}

function record(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

async function load(asset: OracleAsset, range: Range, source: Venue, end: number): Promise<PriceHistory> {
  const { step, count } = windows[range]
  const start = end - count * step
  const interval = '&start=' + start + '&end=' + (end - 1)
  const coinbase = source === 'Coinbase Exchange'
  const url = coinbase
    ? 'https://api.exchange.coinbase.com/products/' +
      asset +
      '-USD/candles?granularity=' +
      step +
      interval
    : 'https://www.bitstamp.net/api/v2/ohlc/' +
      asset.toLowerCase() +
      'usd/?step=' +
      step +
      '&limit=' +
      count +
      interval +
      '&exclude_current_candle=true'
  const data = await readCandles(url, fetch, 3000)
  let rows: unknown
  if (coinbase) rows = data
  else {
    check(record(data) && record(data.data) && data.data.pair === asset + '/USD')
    rows = data.data.ohlc
  }
  check(Array.isArray(rows) && rows.length === count)
  const closes = new Map<number, string>()
  for (const row of rows) {
    let timestamp: unknown
    let price: string
    if (coinbase) {
      check(Array.isArray(row) && row.length === 6)
      timestamp = row[0]
      price = candle(row[1], row[2], row[3], row[4])
    } else {
      check(record(row))
      timestamp = row.timestamp
      price = candle(row.low, row.high, row.open, row.close)
    }
    check(typeof timestamp === 'string' && /^[1-9]\d{8,11}$/.test(timestamp))
    const time = Number(timestamp)
    check(time >= start && time < end && time % step === 0 && !closes.has(time))
    closes.set(time, price)
  }
  // Do not interpolate or merge venues. A missing bucket rejects the entire series.
  const points = Array.from({ length: count }, (_, i) => {
    const open = start + i * step
    const priceE8 = closes.get(open)
    check(priceE8)
    return { time: open + step, priceE8 }
  })
  return { asset, range, source, url, points }
}

function reply(body: string, status: number, ttl = 0) {
  return new Response(body, {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': ttl > 0 ? 'public, max-age=' + ttl + ', s-maxage=' + ttl : 'no-store',
      ...(status === 405 ? { Allow: 'GET' } : {}),
    },
  })
}

export async function historyResponse(request: Request): Promise<Response> {
  if (request.method !== 'GET') return reply('{"error":"METHOD_NOT_ALLOWED"}', 405)
  const { pathname, search, searchParams, hash } = new URL(request.url)
  if (pathname !== '/api/v3/history/' && pathname !== '/api/v3/history')
    return reply('{"error":"NOT_FOUND"}', 404)
  const asset = searchParams.get('asset')
  const range = searchParams.get('range')
  if (
    hash ||
    search.length > 64 ||
    [...searchParams].length !== 2 ||
    !isOracleAsset(asset) ||
    (range !== '1D' && range !== '1W' && range !== '1M')
  ) {
    return reply('{"error":"INVALID_HISTORY_REQUEST"}', 400)
  }
  const now = Math.floor(Date.now() / 1000)
  const { step } = windows[range]
  const end = Math.floor((now - publicationLag) / step) * step
  const key = asset + ':' + range
  const hit = snapshots.get(key)
  if (hit && hit.end === end && hit.expires > now) return reply(hit.body, 200, hit.expires - now)
  for (const source of venues) {
    try {
      const body = JSON.stringify(await load(asset, range, source, end))
      const expires = Math.min(end + step + publicationLag, now + (source === venues[0] ? 180 : 60))
      snapshots.set(key, { body, expires, end })
      return reply(body, 200, expires - Math.floor(Date.now() / 1000))
    } catch {
      // Try one complete replacement series. Never expose upstream errors or credentials.
    }
  }
  return reply('{"error":"HISTORY_UNAVAILABLE"}', 503)
}
