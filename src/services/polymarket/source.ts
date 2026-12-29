// Fixed upstream, read-only. Neither local identities nor preferences belong
// in this module. The only dynamic parameter types are documented public reads.
export type Route = 'leaderboard' | 'positions' | 'user-pnl' | 'trades' | 'activity'
export type Read<T> = { value: T; at: number; cached: boolean }
export type Options = {
  fetcher?: typeof fetch
  now?: () => number // milliseconds
  requestMs?: number
  budgetMs?: number
}
type Saved = { value: unknown; at: number }
const base = 'https://data-api.polymarket.com/v2/'
const maxBytes = 4 * 1024 * 1024
const lifetime = 60_000
const maxReads = 128
const maxParallel = 6
export const limits = {
  parallel: maxParallel,
  per10s: 160,
  cacheMs: lifetime,
  cacheEntries: maxReads,
  requestMs: 4000,
  budgetMs: 8500,
  pages: 5,
  pageSize: 250,
  deepRequestMs: 8_500,
} as const
function counters() {
  return {
    decodedBytes: 0,
    requests: 0,
    positions: 0,
    hits: 0,
    joined: 0,
    peak: 0,
    rejected: 0,
    failures: 0,
    http429: 0,
  }
}

export async function json(response: Response, limit = maxBytes) {
  if (
    !response.ok ||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    Number(response.headers.get('content-length')) > limit ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {})
    throw Object.assign(Error('POLYMARKET_UNAVAILABLE'), { upstreamHttp: response.status })
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let text = ''
  let length = 0
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      length += value.byteLength
      if (length > limit) throw Error('POLYMARKET_TOO_LARGE')
      text += decoder.decode(value, { stream: true })
    }
    const payload: unknown = JSON.parse(text + decoder.decode())
    return { payload, length }
  } finally {
    void reader.cancel().catch(() => {})
  }
}

// Keep only decoded public projections. Never cache a complete user-facing
// snapshot. Bound queueing time as well as network time under a slow upstream.
export class PublicReads {
  private readonly cache = new Map<string, Saved>()
  private readonly pending = new Map<string, Promise<Saved>>()
  private readonly waiters: (() => void)[] = []
  private active = 0
  private starts: number[] = []
  private retryAt = 0
  private stats = counters()

  takeStats() {
    const snapshot = this.stats
    this.stats = counters()
    return snapshot
  }
  readonly now: () => number
  private readonly fetcher: typeof fetch
  private readonly requestMs?: number
  private readonly budgetMs: number

  constructor(options: Options = {}) {
    this.now = options.now ?? Date.now
    this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init))
    this.requestMs = options.requestMs
    this.budgetMs = options.budgetMs ?? limits.budgetMs
  }

  retryAfter() {
    return Math.max(0, Math.ceil((this.retryAt - this.now()) / 1000))
  }

  deadline() {
    return this.now() + this.budgetMs
  }

  private async slot(deadline: number) {
    if (this.active >= maxParallel) {
      if (this.waiters.length >= 64) throw Error('READ_QUEUE_FULL')
      await new Promise<void>((resolve, reject) => {
        const wake = () => {
          clearTimeout(timer)
          resolve()
        }
        const timer = setTimeout(
          () => {
            const index = this.waiters.indexOf(wake)
            if (index >= 0) this.waiters.splice(index, 1)
            reject(Error('READ_TIMEOUT'))
          },
          Math.max(0, deadline - this.now()),
        )
        this.waiters.push(wake)
      })
    } else this.active++
  }

  private async load<T>(
    route: Route,
    url: string,
    key: string,
    deadline: number,
    decode: (body: unknown) => T,
    extended: boolean,
  ): Promise<Saved> {
    await this.slot(deadline)
    try {
      const remaining = deadline - this.now()
      if (remaining <= 0) throw Error('READ_TIMEOUT')
      // Share a conservative sliding budget across all routes on this reader.
      const now = this.now()
      if (now < this.retryAt) {
        this.stats.rejected++
        throw Error('UPSTREAM_COOLDOWN')
      }
      this.starts = this.starts.filter((t) => t > now - 10_000)
      if (this.starts.length >= limits.per10s) {
        this.stats.rejected++
        throw Error('LOCAL_RATE_LIMIT')
      }
      this.starts.push(now)
      this.stats.requests++
      if (route === 'positions') this.stats.positions++
      this.stats.peak = Math.max(this.stats.peak, this.active)
      const response = await this.fetcher(url, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(
          Math.min(remaining, this.requestMs ?? (extended ? limits.deepRequestMs : limits.requestMs)),
        ),
      })
      if (response.status === 429) {
        this.stats.http429++
        const retry = response.headers.get('retry-after')?.trim()
        if (retry) {
          const until = /^\d+$/.test(retry) ? this.now() + Number(retry) * 1000 : Date.parse(retry)
          if (Number.isSafeInteger(until)) this.retryAt = Math.max(this.retryAt, until)
        }
      }
      // Only a long hourly PnL series can exceed the ordinary response budget.
      const longSeries = route === 'user-pnl' && extended && url.includes('interval=all&fidelity=1h')
      const { payload, length } = await json(response, longSeries ? 16 * 1024 * 1024 : maxBytes)
      this.stats.decodedBytes += length
      const value = decode(payload)
      const item = { value, at: this.now() }
      if (this.cache.size >= maxReads) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(key, item)
      return item
    } finally {
      const next = this.waiters.shift()
      if (next) next()
      else this.active--
    }
  }

  private lookup<T>(url: string, now: number): Read<T> | undefined {
    const old = this.cache.get(url)
    if (old && old.at <= now && old.at + lifetime > now) {
      this.stats.hits++
      return { value: old.value as T, at: Math.floor(old.at / 1000), cached: true }
    }
    this.cache.delete(url)
  }

  // A local write can re-use previously checked public data, but must
  // never trigger an upstream request, join an in-flight one, or extend TTL.
  cacheOnly(): Pick<PublicReads, 'read'> {
    return {
      read: async <T>(
        route: Route,
        params: Record<string, string>,
        _deadline: number,
        _decode: (body: unknown) => T,
        _extended?: boolean,
        projection = '',
      ) => {
        const row = this.lookup<T>(
          base + route + '?' + new URLSearchParams(params) + '#' + projection,
          this.now(),
        )
        if (!row) throw Error('NO_CACHED_READ')
        return row
      },
    }
  }

  async read<T>(
    route: Route,
    params: Record<string, string>,
    deadline: number,
    decode: (body: unknown) => T,
    extended = false,
    projection = '',
  ): Promise<Read<T>> {
    // A time projection is local state. Bind both cache and in-flight reads
    // to it without changing the upstream API query.
    const url = base + route + '?' + new URLSearchParams(params)
    const key = url + '#' + projection
    const now = this.now()
    const cached = this.lookup<T>(key, now)
    if (cached) return cached
    let task = this.pending.get(key)
    if (deadline <= now) throw Error('READ_TIMEOUT')
    if (task) {
      // Joining an in-flight deep read must not lend its deadline to a
      // newer, shorter request, or cancel the other request on timeout.
      this.stats.joined++
      const inflight = task
      task = new Promise<Saved>((resolve, reject) => {
        const timer = setTimeout(() => reject(Error('READ_TIMEOUT')), deadline - now)
        void inflight.then(resolve, reject).finally(() => clearTimeout(timer))
      })
    } else {
      task = this.load(route, url, key, deadline, decode, extended)
        .catch((error) => {
          this.stats.failures++
          throw error
        })
        .finally(() => this.pending.delete(key))
      this.pending.set(key, task)
    }
    const row = await task
    return { value: row.value as T, at: Math.floor(row.at / 1000), cached: false }
  }
}
