// Offline acquisition only. No application binding, account key, signing SDK,
// arbitrary URL, custom headers or general-purpose JSON-RPC transport.
import { setTimeout as pause } from 'node:timers/promises'
import { address, canonical, hash, integer, requireFact } from '@/features/reconciliation/amount'
import { isToken } from '@/features/reconciliation/model'
import { Archive, seconds, type Evidence } from './archive'
import { field, lossless, object } from './pages'

const data = 'https://data-api.polymarket.com/v2/'
const clob = 'https://clob.polymarket.com/'
const publicReads = {
  docs: 'https://docs.polymarket.com/llms.txt',
  schema: data + 'openapi.json',
  status: data + 'status',
  snapshot: data + 'positions/snapshot',
  prices: data + 'prices-history',
  tokens: data + 'tokens',
  resolutions: data + 'resolutions',
  comboActivity: data + 'activity/combos',
  comboPositions: data + 'positions/combos',
  activity: data + 'activity',
  trades: data + 'trades',
  positions: data + 'positions',
  leaderboard: data + 'leaderboard',
  pnl: data + 'user-pnl',
  market: 'https://gamma-api.polymarket.com/markets',
  history: clob + 'prices-history',
  book: clob + 'book',
  fee: clob + 'fee-rate',
  rewards: clob + 'rewards/markets/current',
}
type Route = keyof typeof publicReads
export type RpcHost = 'polygon-bor-rpc.publicnode.com' | 'polygon.drpc.org'
export type Call =
  | ['eth_chainId', []]
  | ['eth_getBlockByNumber', [string, false]]
  | ['eth_getTransactionReceipt', [string]]
  | ['eth_getCode', [string, string]]
  | ['eth_call', [{ to: string; data: string }, string]]
  | [
      'eth_getLogs',
      [{ fromBlock: string; toBlock: string; address?: string; topics: (string | string[] | null)[] }],
    ]
export type Captured = { ref: string; body: string }
function retrySeconds(response: Response) {
  const retry = response.headers.get('retry-after')?.trim() ?? ''
  return Math.min(
    2147483647,
    /^\d+$/.test(retry)
      ? Number(retry)
      : Math.max(0, Math.ceil((Date.parse(retry) - Date.now()) / 1000)) || 0,
  )
}
const limit = 16 * 1024 * 1024
async function readBounded(r: Response) {
  requireFact(Number(r.headers.get('content-length')) <= limit, 'BODY_SIZE')
  // Even a bodyless 429 has a status and a Retry-After to archive and honor.
  if (!r.body) return Buffer.alloc(0)
  const reader = r.body.getReader(),
    parts: Uint8Array[] = []
  let n = 0
  try {
    for (;;) {
      const result = await reader.read()
      if (result.done) break
      n += result.value.byteLength
      requireFact(n <= limit, 'BODY_SIZE')
      parts.push(result.value)
    }
  } finally {
    await reader.cancel().catch(() => {})
  }
  return Buffer.concat(parts, n)
}
export class SourceFailure extends Error {
  constructor(
    message: string,
    readonly retryAfter = 0,
    readonly ref?: string,
  ) {
    super(message)
  }
}
export type Options = {
  budget: number
  fetcher?: typeof fetch
  minDelayMs?: number
  timeoutMs?: number
  wait?: (ms: number) => Promise<unknown>
}
export class Reader {
  private left: number
  private next = 0
  private fetcher: typeof fetch
  private wait: (ms: number) => Promise<unknown>
  constructor(
    readonly archive: Archive,
    private options: Options,
    readonly checkLease?: () => void,
  ) {
    this.left = integer(options.budget)
    this.fetcher = options.fetcher ?? fetch
    this.wait = options.wait ?? pause
  }
  get remaining() {
    return this.left
  }
  private async receive(source: Evidence['source'], url: URL, body?: string): Promise<Captured> {
    const request = body ?? url.pathname + url.search
    for (let attempt = 1; ; attempt++) {
      if (this.left === 0) throw new SourceFailure('REQUEST_BUDGET')
      requireFact(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'TLS_REQUIRED')
      const time = Date.now(),
        start = Math.max(time, this.next)
      this.next = start + integer(this.options.minDelayMs ?? 500)
      this.left--
      try {
        if (start > time) await this.wait(start - time)
        this.checkLease?.()
      } catch (error) {
        // Reserve the slot synchronously across concurrent readers. Give
        // it back only when no transport attempt has begun.
        this.left++
        throw error
      }
      const signal = AbortSignal.timeout(integer(this.options.timeoutMs ?? 12000, 1))
      let response: Response, bytes: Uint8Array
      try {
        response = await this.fetcher(url, {
          method: body ? 'POST' : 'GET',
          body,
          headers: body ? { 'Content-Type': 'application/json' } : { 'Accept-Encoding': 'gzip' },
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          redirect: 'error',
          cache: 'no-store',
          signal,
        })
        // Save the host deadline before touching an error stream. The
        // operator could stop this command before the job writes its stamp.
        if (response.status !== 200) {
          const delay = retrySeconds(response) || (response.status === 429 ? 2 ** (attempt - 1) : 0)
          if (delay) {
            try {
              this.archive.sql
                .prepare(
                  'INSERT INTO public_read_deadlines(upstream,retry_at) VALUES(?,?) ' +
                    'ON CONFLICT(upstream) DO UPDATE SET retry_at=max(retry_at,excluded.retry_at)',
                )
                .run(url.hostname, seconds() + delay + 1)
            } catch {
              void response.body?.cancel().catch(() => {})
              throw new SourceFailure('DEADLINE_STORE')
            }
          }
        }
        // A broken/oversized error body must not lose the status or its
        // Retry-After. An absent error body can never become evidence.
        bytes = await readBounded(response).catch(async (e: unknown) => {
          if (response.status === 200) throw e
          await response.body?.cancel().catch(() => {})
          return Buffer.alloc(0)
        })
      } catch (e) {
        if (e instanceof SourceFailure && e.message === 'DEADLINE_STORE') throw e
        const code = signal.aborted
          ? 'TIMEOUT'
          : e instanceof Error && e.message === 'BODY_SIZE'
            ? 'BODY_SIZE'
            : 'UNAVAILABLE'
        const ref = this.archive.put({
          source,
          upstream: url.hostname,
          request,
          captured: seconds(),
          status: 0,
          bytes: Buffer.from(code),
        })
        this.checkLease?.()
        if (code === 'BODY_SIZE' || attempt >= 3 || !this.left) throw new SourceFailure(code, 0, ref)
        await this.wait(500 * 2 ** attempt)
        continue
      }
      const ref = this.archive.put({
        source,
        upstream: url.hostname,
        request,
        captured: seconds(),
        status: response.status,
        bytes,
      })
      this.checkLease?.()
      if (response.status !== 200) {
        const after = retrySeconds(response)
        if (
          ![408, 429, 500, 502, 503, 504].includes(response.status) ||
          attempt >= 3 ||
          !this.left ||
          after > 15
        )
          throw new SourceFailure('HTTP_' + response.status, after, ref)
        await this.wait(Math.max(1000 * after, 500 * 2 ** attempt))
        continue
      }
      if (
        url.hostname !== 'docs.polymarket.com' &&
        response.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json'
      )
        throw new SourceFailure('RESPONSE_TYPE', 0, ref)
      try {
        return { ref, body: new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
      } catch {
        throw new SourceFailure('INVALID_UTF8', 0, ref)
      }
    }
  }
  official(route: Route, params: Record<string, string> = {}) {
    requireFact(Object.hasOwn(publicReads, route), 'ROUTE')
    const url = new URL(publicReads[route])
    for (const [k, v] of Object.entries(params)) {
      requireFact(
        [
          'user',
          'type',
          'side',
          'sort_by',
          'sort_direction',
          'start',
          'end',
          'limit',
          'cursor',
          'offset',
          'interval',
          'fidelity',
          'status',
          'time_period',
          'token_id',
          'market',
          'startTs',
          'endTs',
          'clob_token_ids',
          'condition_ids',
          'next_cursor',
          'date',
          'condition',
          'as_of',
          'bucket_seconds',
          'exclude_deposits_withdrawals',
          'taker_only',
        ].includes(k),
        'PARAMETER',
      )
      if (k === 'user') address(v)
      if (k === 'market' || k === 'clob_token_ids' || k === 'token_id') requireFact(isToken(v), 'TOKEN')
      if (k === 'condition_ids' || k === 'condition') hash(v)
      url.searchParams.set(k, field(v))
    }
    return this.receive('A', url)
  }
  index(tx: string) {
    return this.receive(
      'D',
      new URL('https://polygon.blockscout.com/api/v2/transactions/' + hash(tx) + '/token-transfers'),
    )
  }
  private replayRpc(ref: string, host: RpcHost, source: 'B' | 'C', request: string) {
    const raw = this.archive.get(ref)
    if (raw.status !== 200 || raw.source !== source || raw.upstream !== host || raw.request !== request)
      throw new SourceFailure('RPC_CHECKPOINT', 0, ref)
    try {
      return { ref, body: new TextDecoder('utf-8', { fatal: true }).decode(raw.bytes) }
    } catch {
      throw new SourceFailure('INVALID_UTF8', 0, ref)
    }
  }
  async rpc(host: RpcHost, call: Call, source: 'B' | 'C' = 'B', resume?: string, id = 1) {
    requireFact(host === 'polygon-bor-rpc.publicnode.com' || host === 'polygon.drpc.org', 'RPC_HOST')
    integer(id, 1)
    const [method, params] = call
    requireFact(
      [
        'eth_chainId',
        'eth_getBlockByNumber',
        'eth_getTransactionReceipt',
        'eth_getCode',
        'eth_call',
        'eth_getLogs',
      ].includes(method),
      'READ_ONLY',
    )
    if (method === 'eth_call') {
      const [msg] = params
      address(msg.to)
      requireFact(
        /^0x(?:313ce567|(?:70a08231|dd34de67|e4939c77)[a-f0-9]{64}|(?:00fdd58e|0504c814)[a-f0-9]{128})$/.test(
          msg.data,
        ),
        'CALL_SELECTOR',
      )
    }
    const body = canonical({ jsonrpc: '2.0', id, method, params })
    const raw =
      resume === undefined
        ? await this.receive(source, new URL('https://' + host + '/'), body)
        : this.replayRpc(resume, host, source, body)
    try {
      const json = object(lossless(raw.body))
      // lossless() preserves the exact token, but a JSON string "1" must
      // never satisfy a numeric id. Keep ordinary JSON out of the result.
      const envelope = object(JSON.parse(raw.body))
      requireFact(
        envelope.jsonrpc === '2.0' && envelope.id === id && json.id === String(id),
        'RPC_PROTOCOL',
      )
      if (Object.hasOwn(json, 'error')) {
        requireFact(!Object.hasOwn(json, 'result'), 'RPC_PROTOCOL')
        const code = object(json.error).code
        throw new SourceFailure(code === '-32005' ? 'RPC_RANGE' : 'RPC_ERROR', 0, raw.ref)
      }
      if (json.result == null) throw new SourceFailure('MISSING_HISTORY', 0, raw.ref)
      return { ref: raw.ref, value: json.result }
    } catch (error) {
      if (error instanceof SourceFailure) throw error
      const code =
        error instanceof SyntaxError
          ? 'INVALID_JSON'
          : error instanceof Error && /^[A-Z0-9_]{1,80}$/.test(error.message)
            ? error.message
            : 'RPC_PROTOCOL'
      throw new SourceFailure(code, 0, raw.ref)
    }
  }
}
