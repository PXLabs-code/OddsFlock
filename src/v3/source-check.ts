// Read-only replay of the BTC/USD reference in docs/v3-deployment.json.
// No request parameters, RPC, keys, storage or settlement paths are involved.
import { observedAt, oracleSources, readCandles, sourceClose, sourceUrls } from './oracle'

const asset = 'BTC'
const closesAt = 1798344600
const expectedPrices = ['4934646000000', '4934569000000', '4935418000000'] as const
const urls = sourceUrls(asset, closesAt)
const end = observedAt(closesAt)
const referencePriceE8 = [...expectedPrices].sort((a, b) => Number(BigInt(a) - BigInt(b)))[1]

// Cache completed public JSON only, never a pending fetch shared between Worker requests.
let cached: { body: string; checkedAt: number; expires: number } | undefined

async function compare(name: string, index: number) {
  const url = urls[index]
  const expectedE8 = expectedPrices[index]
  let httpStatus: number | undefined
  let redirected = false
  const request: typeof fetch = async (input, init) => {
    const response = await fetch(input, init)
    httpStatus = response.status
    redirected = response.redirected
    return response
  }
  try {
    const rows = await readCandles(url, request)
    const priceE8 = sourceClose(asset, end - 60, index, rows)
    return {
      name,
      url,
      expectedE8,
      priceE8,
      httpStatus,
      status: priceE8 === expectedE8 ? 'match' : 'mismatch',
    }
  } catch {
    // Only closed-vocabulary states and numeric HTTP status can leave this handler.
    const status =
      httpStatus === undefined
        ? 'network_error'
        : redirected || httpStatus !== 200
          ? 'http_error'
          : 'invalid_candle'
    return { name, url, expectedE8, httpStatus, status }
  }
}

export async function sourceCheck(): Promise<Response> {
  const now = Math.floor(Date.now() / 1000)
  if (!cached || now < cached.checkedAt || now >= cached.expires) {
    const sources = await Promise.all(oracleSources.map(compare))
    const ok = sources.every((row) => row.status === 'match')
    const checkedAt = Math.floor(Date.now() / 1000)
    const body = JSON.stringify({
      ok,
      asset,
      closesAt,
      observedAt: end,
      referencePriceE8,
      checkedAt,
      sources,
    })
    cached = { body, checkedAt, expires: checkedAt + (ok ? 30 : 10) }
  }
  const ttl = Math.max(0, cached.expires - Math.floor(Date.now() / 1000))
  return new Response(cached.body, {
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'public, max-age=' + ttl + ', s-maxage=' + ttl,
      'X-Content-Type-Options': 'nosniff',
    },
  })
}
