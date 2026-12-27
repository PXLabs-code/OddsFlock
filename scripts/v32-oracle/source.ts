import { setTimeout as pause } from 'node:timers/promises'
import { oracleSources, readCandles, sourceClose, sourceUrls } from '../../src/v3/oracle'
import { assets, cutoff, observation, requireFast, type FastPrices } from './observation'

type Failure =
  'TRANSPORT' | 'UNAVAILABLE' | 'RATE_LIMIT' | 'CANDLE_MISSING_OR_INVALID' | 'INVALID_RESPONSE'
class VenueError extends Error {
  constructor(
    readonly venue: number,
    readonly asset: string,
    readonly reason: Failure,
    readonly retryMs: number | null,
  ) {
    super('FAST_SOURCE_' + reason)
  }
}
export type FeedOptions = {
  signal?: AbortSignal
  /** Absolute UTC milliseconds. One call is also limited to 90 seconds. */
  deadlineMs?: number
  onRetry?: (ev: {
    attempt: number
    waitMs: number
    issues: { venue: string; asset: string; reason: Failure }[]
  }) => void
}

export function cooldown(header: string | null, now = Date.now()): number | null {
  if (header === null) return 0
  const raw = header.trim()
  const ms = /^\d+$/.test(raw) ? Number(raw) * 1000 : /GMT$/.test(raw) ? Date.parse(raw) - now : NaN
  return Number.isSafeInteger(ms) ? Math.max(0, ms) : null
}

async function readPrice(a: 0 | 1, j: 0 | 1 | 2, at: number, signal: AbortSignal, ms: number) {
  const asset = assets[a]
  const url = sourceUrls(asset, at)[j]
  const req: typeof fetch = async (input, init) => {
    const response = await fetch(input, {
      ...init,
      signal: AbortSignal.any([signal, init!.signal!]),
    })
    if (response.status !== 200 || response.redirected) {
      const status = response.status
      const retryable = !response.redirected && (status === 429 || status === 408 || status >= 500)
      const delay = retryable ? cooldown(response.headers.get('retry-after')) : null
      await response.body?.cancel().catch(() => {})
      throw new VenueError(
        j,
        asset,
        !retryable ? 'INVALID_RESPONSE' : status === 429 ? 'RATE_LIMIT' : 'UNAVAILABLE',
        delay,
      )
    }
    return response
  }
  let value: unknown
  try {
    value = await readCandles(url, req, ms)
  } catch (e) {
    if (e instanceof VenueError) throw e
    throw new VenueError(j, asset, 'TRANSPORT', 0)
  }
  try {
    return sourceClose(asset, at, j, value)
  } catch {
    throw new VenueError(j, asset, 'CANDLE_MISSING_OR_INVALID', 0)
  }
}

export async function readBoth(at: number, opts: FeedOptions): Promise<FastPrices> {
  cutoff(at)
  const start = Date.now()
  const end = Math.min(start + 90_000, opts.deadlineMs ?? Number.MAX_SAFE_INTEGER)
  requireFast(start >= (at + 90) * 1000, 'FAST_TOO_EARLY')
  requireFast(Number.isSafeInteger(end) && end > start, 'FAST_ORACLE_DEADLINE')
  const expiration = AbortSignal.timeout(end - start)
  const signal = opts.signal ? AbortSignal.any([opts.signal, expiration]) : expiration
  const alive = () => {
    requireFast(!opts.signal?.aborted, 'FAST_ORACLE_ABORTED')
    requireFast(!signal.aborted && Date.now() < end, 'FAST_ORACLE_DEADLINE')
  }
  const points = ([0, 1] as const).flatMap((a) => ([0, 1, 2] as const).map((j) => ({ a, j })))
  for (let attempt = 1; attempt <= 8; attempt++) {
    alive()
    const ms = Math.max(1, Math.min(6500, end - Date.now()))
    const out = await Promise.allSettled(points.map(({ a, j }) => readPrice(a, j, at, signal, ms)))
    alive()
    const issues: VenueError[] = []
    const prices: string[][] = [[], []]
    for (const [idx, result] of out.entries()) {
      const { a, j } = points[idx]
      if (result.status === 'fulfilled') prices[a][j] = result.value
      else if (result.reason instanceof VenueError) issues.push(result.reason)
      else throw Error('FAST_SOURCE_FAILURE')
    }
    if (!issues.length) {
      const fetchedAt = Math.floor(Date.now() / 1000)
      const one = (i: 0 | 1) => {
        const [x, y, z] = prices[i]
        const sorted = prices[i].map((p) => BigInt(p)).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
        requireFast(
          sorted[0] >= 10000n && sorted[2] <= 10n ** 20n && (sorted[2] - sorted[0]) * 100n <= sorted[0],
          'FAST_PRICE_OUT_OF_BOUNDS',
        )
        return observation(
          {
            asset: assets[i],
            closesAt: at,
            observedAt: at + 60,
            pricesE8: [x, y, z],
            priceE8: String(sorted[1]),
            fetchedAt,
          },
          assets[i],
          at,
        )
      }
      return [one(0), one(1)]
    }
    const waitMs = Math.max(Math.min(5000 * attempt, 15_000), ...issues.map((e) => e.retryMs ?? 0))
    if (attempt === 8 || issues.some((e) => e.retryMs === null) || waitMs + 750 >= end - Date.now()) {
      throw (
        issues.find((e) => e.retryMs === null) ??
        issues.find((e) => e.reason === 'RATE_LIMIT') ??
        issues[0]
      )
    }
    opts.onRetry?.({
      attempt,
      waitMs,
      issues: issues.map((e) => ({ venue: oracleSources[e.venue], asset: e.asset, reason: e.reason })),
    })
    await pause(waitMs, undefined, { signal }).catch(() => alive())
  }
  throw Error('FAST_ORACLE_DEADLINE')
}
