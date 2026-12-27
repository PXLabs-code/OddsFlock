// Fixed upstream, read-only. Neither local identities nor preferences belong
// in this module. The only dynamic parameter types are documented public reads.
export type Route = 'leaderboard' | 'positions' | 'user-pnl'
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

async function json(response: Response) {
  if (
    !response.ok ||
    response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json' ||
    Number(response.headers.get('content-length')) > maxBytes ||
    !response.body
  ) {
    await response.body?.cancel().catch(() => {})
    throw Error('POLYMARKET_UNAVAILABLE')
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
      if (length > maxBytes) throw Error('POLYMARKET_TOO_LARGE')
      text += decoder.decode(value, { stream: true })
    }
    const payload: unknown = JSON.parse(text + decoder.decode())
    return payload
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
  readonly now: () => number
  private readonly fetcher: typeof fetch
  private readonly requestMs: number
  private readonly budgetMs: number

  constructor(options: Options = {}) {
    this.now = options.now ?? Date.now
    this.fetcher = options.fetcher ?? ((url, init) => fetch(url, init))
    this.requestMs = options.requestMs ?? 4000
    this.budgetMs = options.budgetMs ?? 8500
  }

  deadline() {
    return this.now() + this.budgetMs
  }

  private async slot() {
    if (this.active >= maxParallel) {
      if (this.waiters.length >= 64) throw Error('READ_QUEUE_FULL')
      await new Promise<void>((resolve) => this.waiters.push(resolve))
    } else this.active++
  }

  private async load<T>(url: string, deadline: number, decode: (body: unknown) => T): Promise<Saved> {
    await this.slot()
    try {
      const remaining = deadline - this.now()
      if (remaining <= 0) throw Error('READ_TIMEOUT')
      const response = await this.fetcher(url, {
        method: 'GET',
        cache: 'no-store',
        credentials: 'omit',
        redirect: 'error',
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(Math.min(remaining, this.requestMs)),
      })
      const value = decode(await json(response))
      const item = { value, at: this.now() }
      if (this.cache.size >= maxReads) this.cache.delete(this.cache.keys().next().value!)
      this.cache.set(url, item)
      return item
    } finally {
      const next = this.waiters.shift()
      if (next) next()
      else this.active--
    }
  }

  async read<T>(
    route: Route,
    params: Record<string, string>,
    deadline: number,
    decode: (body: unknown) => T,
  ): Promise<Read<T>> {
    // Each endpoint + query always uses the same decoder. The key includes
    // user, window, position status and cursor where applicable.
    const url = base + route + '?' + new URLSearchParams(params)
    const old = this.cache.get(url)
    const now = this.now()
    if (old && old.at <= now && old.at + lifetime > now)
      return { value: old.value as T, at: Math.floor(old.at / 1000), cached: true }
    this.cache.delete(url)
    let task = this.pending.get(url)
    if (!task) {
      task = this.load(url, deadline, decode).finally(() => this.pending.delete(url))
      this.pending.set(url, task)
    }
    const row = await task
    return { value: row.value as T, at: Math.floor(row.at / 1000), cached: false }
  }
}
