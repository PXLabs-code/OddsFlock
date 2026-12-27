import {
  decodeAbiParameters,
  encodeAbiParameters,
  isAddress,
  isAddressEqual,
  isHex,
  parseAbiParameters,
  recoverTypedDataAddress,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'

export const oracleAssets = ['BTC', 'ETH', 'SOL', 'XRP', 'LINK', 'ADA', 'DOGE', 'LTC'] as const
export const oracleSources = ['Coinbase Exchange', 'Bitstamp', 'Crypto.com Exchange'] as const
export type OracleAsset = (typeof oracleAssets)[number]
export type Observation = {
  asset: OracleAsset
  closesAt: number
  observedAt: number
  pricesE8: [string, string, string]
  priceE8: string
}
export type OracleDomain = { chainId: number; oracle: Address; signer: Address }
export const oracleFinalityDelay = 30
// New Vibenet signatures wait for venue revisions. The deployed verifier
// and historical proof checks retain the original 30-second minimum.
export const reporterDelay = 600

export function isOracleAsset(value: unknown): value is OracleAsset {
  return typeof value === 'string' && oracleAssets.some((asset) => asset === value)
}

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new Error('INVALID_OBSERVATION')
}
export function observedAt(closesAt: number): number {
  ensure(Number.isSafeInteger(closesAt) && closesAt > 0 && closesAt < 253402300000)
  return Math.ceil(closesAt / 60) * 60 + 60
}

function parsePrices(value: unknown): Pick<Observation, 'pricesE8' | 'priceE8'> {
  ensure(Array.isArray(value) && value.length === 3)
  const prices = Array.from(value, (entry) => {
    ensure(typeof entry === 'string' && /^[1-9][0-9]{0,20}$/.test(entry))
    return BigInt(entry)
  })
  const [low, median, high] = [...prices].sort((x, y) => (x < y ? -1 : x > y ? 1 : 0))
  ensure(high <= 10n ** 20n && (high - low) * 100n <= low)
  return { pricesE8: [String(prices[0]), String(prices[1]), String(prices[2])], priceE8: String(median) }
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

export function parseObservation(value: unknown): Observation {
  ensure(object(value) && isOracleAsset(value.asset) && typeof value.closesAt === 'number')
  const asset = value.asset
  const closesAt = value.closesAt
  const time = observedAt(closesAt)
  const prices = parsePrices(value.pricesE8)
  ensure(value.observedAt === time && value.priceE8 === prices.priceE8)
  return { asset, closesAt, observedAt: time, ...prices }
}

function coinbaseCandles(asset: OracleAsset, start: number, end: number) {
  return (
    'https://api.exchange.coinbase.com/products/' +
    asset +
    '-USD/candles?granularity=60&start=' +
    start +
    '&end=' +
    end
  )
}
export function sourceUrls(asset: OracleAsset, closesAt: number): [string, string, string] {
  ensure(isOracleAsset(asset))
  const end = observedAt(closesAt)
  const start = end - 60
  return [
    coinbaseCandles(asset, start, end),
    'https://www.bitstamp.net/api/v2/ohlc/' +
      asset.toLowerCase() +
      'usd/?step=60&limit=2&start=' +
      start +
      '&end=' +
      end +
      '&exclude_current_candle=true',
    'https://api.crypto.com/exchange/v1/public/get-candlestick?instrument_name=' +
      asset +
      '_USD&timeframe=1m&start_ts=' +
      start * 1000 +
      '&end_ts=' +
      end * 1000,
  ]
}

export const oracleProofAbi = parseAbiParameters('uint256, uint256, uint256, bytes32, bytes32, uint8')
export function observationMessage(domain: OracleDomain, value: Observation) {
  const record = parseObservation(value)
  ensure(domain.chainId === 31337 || domain.chainId === 84538453)
  ensure(isAddress(domain.oracle) && isAddress(domain.signer))
  ensure(domain.oracle !== zeroAddress && domain.signer !== zeroAddress)
  return {
    domain: {
      name: 'PredictX Oracle',
      version: '3',
      chainId: domain.chainId,
      verifyingContract: domain.oracle,
    },
    primaryType: 'Observation',
    types: {
      Observation: [
        { name: 'asset', type: 'bytes32' },
        { name: 'closesAt', type: 'uint256' },
        { name: 'observedAt', type: 'uint256' },
        { name: 'coinbaseE8', type: 'uint256' },
        { name: 'bitstampE8', type: 'uint256' },
        { name: 'cryptoE8', type: 'uint256' },
      ],
    },
    message: {
      asset: stringToHex(record.asset, { size: 32 }),
      closesAt: BigInt(record.closesAt),
      observedAt: BigInt(record.observedAt),
      coinbaseE8: BigInt(record.pricesE8[0]),
      bitstampE8: BigInt(record.pricesE8[1]),
      cryptoE8: BigInt(record.pricesE8[2]),
    },
  } as const
}

/** Check authenticated bytes and reconstruct prices. Block time / market membership
 * are checked separately by the contracts, not by the user's system clock. */
export async function verifyProof(
  domain: OracleDomain,
  asset: OracleAsset,
  closesAt: number,
  proof: Hex,
): Promise<Observation> {
  ensure(isOracleAsset(asset) && isHex(proof) && proof.length === 386)
  const decoded = decodeAbiParameters(oracleProofAbi, proof)
  ensure(encodeAbiParameters(oracleProofAbi, decoded) === proof.toLowerCase())
  const [a, b, c, r, s, v] = decoded
  ensure(
    (v === 27 || v === 28) &&
      BigInt(s) <= 0x7fffffffffffffffffffffffffffffff5d576e7357a4501ddfe92f46681b20a0n,
  )
  const record = {
    asset,
    closesAt,
    observedAt: observedAt(closesAt),
    ...parsePrices([String(a), String(b), String(c)]),
  }
  const signer = await recoverTypedDataAddress({
    ...observationMessage(domain, record),
    signature: { r, s, yParity: v === 27 ? 0 : 1 },
  })
  ensure(isAddressEqual(signer, domain.signer))
  return record
}

const maxPayload = 32 * 1024
// A shared testnet egress IP can briefly exhaust a venue's public read quota.
// Honor longer server cooldowns by giving up. Never switch hosts, proxies,
// instruments or timestamps. All attempts share the original request timeout.
function retryDelay(response: Response, remaining: number) {
  if (response.status !== 429 || response.redirected) return
  const retry = response.headers.get('retry-after')?.trim()
  let delay = 1000
  if (retry !== undefined) {
    const seconds = /^\d+$/.test(retry)
      ? Number(retry) * 1000
      : /GMT$/i.test(retry)
        ? Date.parse(retry) - Date.now()
        : NaN
    if (!Number.isFinite(seconds)) return
    delay = Math.max(1000, seconds)
  }
  // Leave time to finish parsing the second response within the caller's budget.
  if (delay <= 2000 && delay + 750 <= remaining) return delay
}
export async function readCandles(
  url: string,
  request: typeof fetch,
  timeoutMs = 6500,
): Promise<unknown> {
  const started = Date.now()
  const signal = AbortSignal.timeout(timeoutMs)
  const get = () =>
    request(url, {
      headers: { accept: 'application/json', 'user-agent': 'OddsFlock/3.0 (public test market data)' },
      credentials: 'omit',
      cache: 'no-store',
      referrerPolicy: 'no-referrer',
      // Manual mode also works on Workers without fetch_redirect_error. No 3xx response is followed.
      redirect: 'manual',
      signal,
    })
  let response = await get()
  const delay = retryDelay(response, timeoutMs - (Date.now() - started))
  if (delay && !signal.aborted) {
    await response.body?.cancel()
    await new Promise((resolve) => setTimeout(resolve, delay))
    if (signal.aborted || Date.now() - started >= timeoutMs) throw new Error('ORACLE_UNAVAILABLE')
    response = await get()
  }
  const body = response.body
  if (
    response.status !== 200 ||
    response.redirected ||
    !body ||
    Number(response.headers.get('content-length') || 0) > maxPayload
  ) {
    await body?.cancel()
    throw new Error('ORACLE_UNAVAILABLE')
  }
  const reader = body.getReader()
  const bytes = new Uint8Array(maxPayload)
  let count = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) break
      count += chunk.value.byteLength
      if (count > maxPayload) {
        await reader.cancel()
        throw new Error('ORACLE_UNAVAILABLE')
      }
      bytes.set(chunk.value, count - chunk.value.byteLength)
    }
  } finally {
    reader.releaseLock()
  }
  const raw = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, count))
  // Coinbase returns a JSON matrix of unquoted decimal numbers. Preserve literal
  // numbers for this source instead of first rounding a USD price to a JS float.
  if (url.startsWith('https://api.exchange.coinbase.com/')) {
    ensure(/^[\s\[\],.0-9eE+-]+$/.test(raw))
    JSON.parse(raw) // check syntax before preserving each numeric token as a string
    return JSON.parse(raw.replace(/[-+0-9.eE]+/g, (token) => '"' + token + '"'))
  }
  return JSON.parse(raw)
}

function toE8(value: unknown): bigint {
  ensure(typeof value === 'string' && /^(0|[1-9]\d{0,12})(\.\d{1,8})?$/.test(value))
  const [whole, fraction = ''] = value.split('.')
  const price = BigInt(whole) * 100_000_000n + BigInt(fraction.padEnd(8, '0'))
  ensure(price > 0n && price <= 10n ** 20n)
  return price
}

export function candle(low: unknown, high: unknown, open: unknown, close: unknown): string {
  const min = toE8(low)
  const max = toE8(high)
  const first = toE8(open)
  const last = toE8(close)
  ensure(min <= first && first <= max && min <= last && last <= max)
  return String(last)
}

/** The three venue formats use different time units and field positions. Require
 * exactly one row at the fixed boundary, never an adjacent or latest quote. */
export function sourceClose(asset: OracleAsset, start: number, index: number, value: unknown): string {
  if (index === 0) {
    ensure(Array.isArray(value))
    const a = value.filter((row) => Array.isArray(row) && row[0] === String(start))
    ensure(a.length === 1 && a[0].length === 6)
    return candle(a[0][1], a[0][2], a[0][3], a[0][4])
  }
  if (index === 1) {
    ensure(object(value) && object(value.data) && value.data.pair === asset + '/USD')
    const ohlc = value.data.ohlc
    ensure(Array.isArray(ohlc))
    const b = ohlc.filter((row) => object(row) && row.timestamp === String(start))
    ensure(b.length === 1)
    return candle(b[0].low, b[0].high, b[0].open, b[0].close)
  }
  ensure(index === 2 && object(value) && value.code === 0 && value.method === 'public/get-candlestick')
  const result = value.result
  ensure(object(result) && result.instrument_name === asset + '_USD' && result.interval === '1m')
  ensure(Array.isArray(result.data))
  const c = result.data.filter((row) => object(row) && row.t === start * 1000)
  ensure(c.length === 1)
  return candle(c[0].l, c[0].h, c[0].o, c[0].c)
}

export async function fetchObservation(
  asset: OracleAsset,
  closesAt: number,
  request: typeof fetch = fetch,
): Promise<Observation> {
  const urls = sourceUrls(asset, closesAt)
  const time = observedAt(closesAt)
  if (Date.now() < (time + oracleFinalityDelay) * 1000) throw new Error('ORACLE_NOT_READY')
  try {
    const rows = await Promise.all(urls.map((url) => readCandles(url, request)))
    const prices = parsePrices(rows.map((row, index) => sourceClose(asset, time - 60, index, row)))
    return { asset, closesAt, observedAt: time, ...prices }
  } catch {
    // Avoid passing gateway errors, upstream HTML or internal transport details to agents.
    throw new Error('ORACLE_UNAVAILABLE')
  }
}

/** New public reports require the same Coinbase close in a second query
 * spanning the preceding and following minutes. It is a consistency check
 * on one venue and never a fourth price in the median. */
export async function fetchReporterObservation(
  asset: OracleAsset,
  closesAt: number,
  request: typeof fetch = fetch,
): Promise<Observation> {
  ensure(isOracleAsset(asset))
  const end = observedAt(closesAt)
  if (Date.now() < (end + reporterDelay) * 1000) throw new Error('ORACLE_NOT_READY')
  try {
    const [record, wider] = await Promise.all([
      fetchObservation(asset, closesAt, request),
      readCandles(coinbaseCandles(asset, end - 120, end + 60), request),
    ])
    ensure(sourceClose(asset, end - 60, 0, wider) === record.pricesE8[0])
    return record
  } catch {
    throw new Error('ORACLE_UNAVAILABLE')
  }
}
