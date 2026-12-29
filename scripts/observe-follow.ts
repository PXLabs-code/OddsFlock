// One bounded, anonymous pass through the public activity feed. Completeness
// means that this DESC cursor chain terminated. It cannot prove indexing
// finality, the existence of a verified order stream or a paper execution.
import { createHash } from 'node:crypto'
import { resolve } from 'node:path'
import { setTimeout as pause } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { toMicro } from '@/lib/metrics'
import { lossless } from './reconciliation/pages'

const endpoint = 'https://data-api.polymarket.com/v2/activity'
const limit = 100
const maxPages = 50
const totalPages = 256
const maxBytes = 4 * 1024 * 1024
const timeout = 12_000
const runBudget = 300_000
const digest = (v: string | Uint8Array) => createHash('sha256').update(v).digest('hex')
const wallet = (v: string) => /^0x[0-9a-f]{40}$/.test(v) && !/^0x0{40}$/.test(v)
const hash = /^0x[0-9a-fA-F]{64}$/

class Failure extends Error {
  constructor(
    reason: string,
    readonly stop = false,
  ) {
    super(reason)
  }
}
function check(value: unknown, reason: string): asserts value {
  if (!value) throw new Failure(reason)
}
function object(value: unknown) {
  check(value && typeof value === 'object' && !Array.isArray(value), 'INVALID_OBJECT')
  return value as Record<string, unknown>
}
function micro(value: unknown) {
  check(typeof value === 'number' && Number.isFinite(value) && value >= 0, 'INVALID_AMOUNT')
  try {
    return toMicro(value)
  } catch {
    throw new Failure('INVALID_AMOUNT')
  }
}

// Independent of walletPage, activityPage and the execution deduplication
// code. Only the conversion to integer millionths uses the application's rule.
function trade(value: unknown, address: string, from: number, through: number) {
  const v = object(value)
  check(v.type === 'TRADE', 'NON_TRADE')
  // An account feed may also include activity from a linked wallet.
  check(typeof v.proxy_wallet === 'string' && v.proxy_wallet.toLowerCase() === address, 'WRONG_WALLET')
  const { token_id: token, timestamp: at, side, condition_id: condition, transaction_hash: tx } = v
  check(typeof token === 'string' && /^[1-9][0-9]{0,89}$/.test(token), 'INVALID_TOKEN')
  check(typeof tx === 'string' && hash.test(tx), 'INVALID_TRANSACTION')
  check(
    typeof condition === 'string' && (hash.test(condition) || /^0x03[0-9a-fA-F]{60}$/.test(condition)),
    'INVALID_CONDITION',
  )
  check(side === 'BUY' || side === 'SELL', 'INVALID_SIDE')
  check(
    typeof at === 'number' && Number.isSafeInteger(at) && at > from && at <= through,
    'OUTSIDE_WINDOW',
  )
  check(typeof v.price === 'number' && v.price <= 1, 'INVALID_PRICE')
  const transaction = tx.toLowerCase()
  const price = micro(v.price)
  const size = micro(v.size)
  check(size > 0, 'INVALID_SIZE')
  const reportedAmount = v.usdc_size == null ? null : micro(v.usdc_size)
  const id = [transaction, token, side, at, size, price].join('/')
  return {
    sourceRef: 'sha256:' + createHash('sha256').update(id).digest('base64'),
    at,
    side,
    transaction,
    token,
    price,
    size,
    amount: Number((BigInt(price) * BigInt(size)) / 1_000_000n),
    reportedAmount,
    condition: condition.toLowerCase(),
    shortCondition: !hash.test(condition),
    ambiguous: false,
  }
}
type Trade = ReturnType<typeof trade>

function decode(bytes: Buffer, address: string, from: number, through: number, offset: number) {
  let input: unknown
  try {
    const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes)
    lossless(text) // Reject repeated JSON keys, including escaped aliases.
    input = JSON.parse(text)
  } catch {
    throw new Failure('INVALID_JSON')
  }
  const { data, pagination, error, errors } = object(input)
  check(!error && !errors && Array.isArray(data) && data.length <= limit, 'INVALID_PAGE')
  const p = object(pagination)
  const next = p.next_cursor
  check(p.limit === limit && p.offset === offset, 'PAGE_MISMATCH')
  check(next === null || (typeof next === 'string' && next.length > 0 && next.length <= 4096), 'CURSOR')
  check(p.has_more === (next !== null), 'CURSOR')
  check(data.length || (!offset && next === null), 'EMPTY_PAGE')
  return { rows: data.map((v) => trade(v, address, from, through)), next }
}

async function bounded(response: Response) {
  check(response.headers.get('content-type')?.split(';')[0].trim() === 'application/json', 'NOT_JSON')
  check(response.body && Number(response.headers.get('content-length') ?? 0) <= maxBytes, 'BODY_SIZE')
  const reader = response.body.getReader()
  const parts: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(parts, length)
      length += chunk.value.length
      check(length <= maxBytes, 'BODY_SIZE')
      parts.push(chunk.value)
    }
  } catch (error) {
    void reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

type Options = {
  send: (request: Request) => Promise<Response>
  now?: () => number
  wait?: (ms: number) => Promise<void>
}
type Receipt = {
  querySha256: string
  requestedAt: number
  status: number | null
  bodySha256?: string
  rows?: number
  more?: boolean
}

export async function* observeFollow(args: string[], options: Options) {
  const now = options.now ?? Date.now
  const wait = options.wait ?? ((ms: number) => pause(ms))
  const start = now()
  const seconds = () => Math.floor(now() / 1000)
  const through = Math.floor(start / 1000)
  const from = Number(args[0])
  const addresses = args.slice(1).map((v) => v.toLowerCase())
  check(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'TLS_REQUIRED')
  check(
    /^[1-9]\d{0,11}$/.test(args[0]) &&
      from < through &&
      addresses.length >= 1 &&
      addresses.length <= 200 &&
      addresses.every(wallet) &&
      new Set(addresses).size === addresses.length,
    'USAGE',
  )
  const deadline = start + runBudget
  let requests = 0
  let nextRequest = start
  let stopped: string | null = null
  for (const address of addresses) {
    const rows: Trade[] = []
    const receipts: Receipt[] = []
    const seen = new Map<string, Trade>()
    const cursors = new Set<string>()
    let previous = through
    let complete = false
    let reason: string | null = stopped ? 'STOPPED_' + stopped : null
    let pages = 0
    let cursor: string | null = null
    let active: AbortSignal | undefined
    try {
      while (!reason && !complete) {
        check(pages < maxPages, 'PAGE_LIMIT')
        if (requests >= totalPages) throw new Failure('REQUEST_LIMIT', true)
        if (nextRequest >= deadline || now() < start) throw new Failure('TIME_LIMIT', true)
        if (now() < nextRequest) await wait(nextRequest - now())
        const remaining = deadline - now()
        if (remaining <= 0 || now() < start) throw new Failure('TIME_LIMIT', true)
        active = AbortSignal.timeout(Math.min(timeout, remaining))
        const url = new URL(endpoint)
        // The API bounds are inclusive. A new plan starts strictly after
        // its saved second. Freeze a common right endpoint for all wallets.
        url.search = new URLSearchParams({
          user: address,
          start: String(from + 1),
          end: String(through),
          type: 'TRADE',
          limit: String(limit),
          sort_by: 'TIMESTAMP',
          sort_direction: 'DESC',
          ...(cursor ? { cursor } : {}),
        }).toString()
        const request = new Request(url, {
          method: 'GET',
          cache: 'no-store',
          redirect: 'manual',
          credentials: 'omit',
          referrerPolicy: 'no-referrer',
          headers: { Accept: 'application/json', 'Accept-Encoding': 'identity' },
          signal: active,
        })
        const receipt: Receipt = {
          querySha256: digest(url.pathname + url.search),
          requestedAt: seconds(),
          status: null,
        }
        receipts.push(receipt)
        requests++
        nextRequest = now() + 1000
        const response = await options.send(request)
        let bytes: Buffer
        try {
          receipt.status = response.status
          if (response.redirected || (response.url && response.url !== url.href))
            throw new Failure('REDIRECT', true)
          // Stop the entire invocation on any HTTP refusal or error. No
          // second origin, retry loop, cached substitution or cursor reset.
          if (response.status !== 200) throw new Failure('HTTP_' + response.status, true)
          bytes = await bounded(response)
        } finally {
          if (!response.bodyUsed) void response.body?.cancel().catch(() => {})
        }
        receipt.bodySha256 = digest(bytes)
        const page = decode(bytes, address, from, through, rows.length)
        if (page.next !== null) {
          check(!cursors.has(page.next), 'CURSOR_CYCLE')
          cursors.add(page.next)
        }
        for (const row of page.rows) {
          check(row.at <= previous, 'WRONG_ORDER')
          previous = row.at
        }
        for (const row of page.rows) {
          const prior = seen.get(row.sourceRef)
          if (prior) prior.ambiguous = row.ambiguous = true
          else seen.set(row.sourceRef, row)
          rows.push(row)
        }
        pages++
        receipt.rows = page.rows.length
        receipt.more = page.next !== null
        cursor = page.next
        complete = cursor === null
        if (active.aborted || now() >= deadline || now() < start) throw new Failure('TIMEOUT', true)
      }
    } catch (error) {
      if (error instanceof Failure) {
        reason = error.message
        if (error.stop) stopped = reason
      } else {
        reason = active?.aborted ? 'TIMEOUT' : 'NETWORK'
        stopped = reason
      }
    }
    const ambiguousRows = rows.filter((r) => r.ambiguous).length
    if (ambiguousRows && !reason) reason = 'AMBIGUOUS'
    yield {
      address,
      from,
      through,
      readAt: receipts.length ? seconds() : null,
      ok: complete && !reason,
      reason,
      pages,
      complete,
      ambiguousRows,
      scale: 1_000_000,
      receipts,
      rows,
    }
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    for await (const packet of observeFollow(process.argv.slice(2), { send: (req) => fetch(req) })) {
      console.log(JSON.stringify(packet))
      if (!packet.ok) process.exitCode = 2
    }
  } catch {
    console.error(
      'Use HTTPS verification and provide a past epoch second followed by 1–200 unique public addresses.',
    )
    process.exitCode = 1
  }
}
