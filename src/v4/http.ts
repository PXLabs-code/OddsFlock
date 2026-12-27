import { dataQuery, parseMarket } from '../v6/commands'
import {
  createRegistry,
  isViewer,
  parseRegistryCommand,
  RegistryError,
  requireRegistry,
  type Registry,
} from './registry'
import { getBoard, getDetail, weekly, inspectHistory } from './polymarket'
import type { Period, RegistrySnapshot } from './types'
import { openBooks, type PaperStore } from '../v5/paper/storage'
import { validBookId } from '../v5/paper/books'
import { parseBookCommand } from '../v5/paper/commands'
import { openEvidence, type EvidenceStore } from './evidence/store'
import { isId } from './registry/guards'

const maxBody = 4096
const localHosts = new Set(['localhost', '127.0.0.1', '[::1]'])
const localPeers = new Set(['127.0.0.1', '::1', '::ffff:127.0.0.1'])

const privateHeaders = {
  'Cache-Control': 'private, no-store',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
}

function reply(data: unknown, status = 200) {
  return Response.json(data, { status, headers: privateHeaders })
}

// Never expose upstream cursors or individual positions. On disconnect
// stop before issuing the next read; an in-flight page can have other readers.
function reviewStream(request: Request, inspect: typeof inspectHistory, address: string, period: Period) {
  const encoder = new TextEncoder()
  let cancelled = false
  const stream = new ReadableStream({
    async start(controller) {
      function send(value: unknown) {
        if (cancelled || request.signal.aborted) throw Error('CANCELLED')
        controller.enqueue(encoder.encode(JSON.stringify(value) + '\n'))
      }
      try {
        request.signal.throwIfAborted()
        const inspection = await inspect(address, period, undefined, (progress) => send({ progress }))
        send({ inspection })
      } catch {
        if (!cancelled && !request.signal.aborted) send({ error: { code: 'READ_FAILED' } })
      } finally {
        if (!cancelled) controller.close()
      }
    },
    cancel() {
      cancelled = true
    },
  })
  return new Response(stream, {
    headers: { ...privateHeaders, 'Content-Type': 'application/x-ndjson', Vary: 'Accept' },
  })
}

function admit(request: Request) {
  const url = new URL(request.url)
  const h = request.headers
  const host = h.get('host') ?? ''
  const match = /^(localhost|127\.0\.0\.1|\[::1\])(?::([1-9]\d{0,4}))?$/.exec(host)
  // Next may use localhost in request.url even when the browser used 127.0.0.1.
  // Require both to be local and compare the browser origin to the Host header.
  requireRegistry(
    process.env.ODDSFLOCK_LAB === '1' &&
      match &&
      url.protocol === 'http:' &&
      localHosts.has(url.hostname) &&
      (match[2] ?? '80') === (url.port || '80') &&
      !h.has('forwarded') &&
      (!h.has('x-forwarded-host') || h.get('x-forwarded-host') === host) &&
      (!h.has('x-forwarded-proto') || h.get('x-forwarded-proto') === 'http') &&
      (!h.has('x-forwarded-port') || h.get('x-forwarded-port') === (url.port || '80')) &&
      (!h.has('x-forwarded-for') || localPeers.has(h.get('x-forwarded-for')!)),
    'LAB_DISABLED',
    403,
  )
  requireRegistry(request.method === 'GET' || request.method === 'POST', 'INVALID_INPUT', 405)
  const origin = h.get('origin')
  const site = h.get('sec-fetch-site')
  requireRegistry(
    h.get('x-oddsflock-lab') === '1' &&
      !h.has('authorization') &&
      !h.has('proxy-authorization') &&
      (site === null || site === 'same-origin') &&
      (origin === null ? request.method === 'GET' : origin === 'http://' + host),
    'FORBIDDEN',
    403,
  )
  if (request.method === 'POST') requireRegistry(!url.search)
  return url.searchParams
}

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

async function readBody(request: Request) {
  const h = request.headers
  requireRegistry(
    h.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json' &&
      !h.has('content-encoding'),
    'INVALID_INPUT',
    415,
  )
  const length = h.get('content-length')
  if (length !== null) {
    requireRegistry(/^\d+$/.test(length))
    requireRegistry(Number(length) <= maxBody, 'INVALID_INPUT', 413)
  }
  const reader = request.body?.getReader()
  requireRegistry(reader)
  const bytes = new Uint8Array(maxBody)
  let n = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (value.byteLength > maxBody - n) {
        void reader.cancel().catch(() => {})
        throw new RegistryError('INVALID_INPUT', 413)
      }
      bytes.set(value, n)
      n += value.byteLength
    }
  } finally {
    reader.releaseLock()
  }
  requireRegistry(length === null || Number(length) === n)
  let text: string, raw: unknown
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n))
    raw = JSON.parse(text)
  } catch {
    throw new RegistryError('INVALID_INPUT', 400)
  }
  requireRegistry(object(raw) && object(raw.command))
  // Only two flat objects are allowed. Count keys in the original JSON, not
  // just the last value for each key retained by JSON.parse. Quoted strings
  // inside a description cannot introduce extra keys.
  let keys = 0
  const unquoted = text.replace(/"(?:\\.|[^"\\])*"\s*(:)?/g, (_, colon) => {
    if (colon) keys++
    return ''
  })
  // All amounts, rates, times and revisions must be integers. Exponents
  // could round to zero and unintentionally withdraw an existing amount.
  requireRegistry(!/\d[.eE]/.test(unquoted))
  requireRegistry(keys === Object.keys(raw).length + Object.keys(raw.command).length)
  const allowed = ['viewer', 'requestId', 'command']
  if (Object.hasOwn(raw, 'period')) allowed.push('period')
  if (Object.hasOwn(raw, 'pin')) allowed.push('pin')
  requireRegistry(
    Object.keys(raw).length === allowed.length && allowed.every((k) => Object.hasOwn(raw, k)),
  )
  return raw
}

function periodOf(period: unknown): Period {
  requireRegistry(period === 'day' || period === 'week' || period === 'month' || period === 'all')
  return period
}

function address(value: unknown): value is string {
  return typeof value === 'string' && /^0x[0-9a-f]{40}$/.test(value) && !/^0x0{40}$/.test(value)
}

function pinOf(value: unknown) {
  if (value === undefined) return undefined
  requireRegistry(typeof value === 'string' && value.startsWith('poly-') && address(value.slice(5)))
  return value
}

type Services = {
  open: () => Registry
  paper?: () => PaperStore
  evidence?: () => Pick<EvidenceStore, 'recordBoard' | 'trail' | 'fixed'>
  getBoard: typeof getBoard
  getDetail: typeof getDetail
  weekly: typeof weekly
  inspectHistory: typeof inspectHistory
}

let registry: Registry | undefined
let evidence: EvidenceStore | undefined
let books: PaperStore | undefined
const local: Services = {
  open: () => (registry ??= createRegistry()),
  paper: () => (books ??= openBooks()),
  evidence: () => (evidence ??= openEvidence()),
  getBoard,
  getDetail,
  weekly,
  inspectHistory,
}

async function boardReply(
  services: Services,
  data: RegistrySnapshot,
  period: Period,
  pin?: string,
  cacheOnly = false,
) {
  const snapshot = await services.getBoard(data, period, pin, cacheOnly)
  // Reusing cached data during a private edit is not a fresh observation.
  if (cacheOnly) return reply({ snapshot })
  try {
    services.evidence?.().recordBoard(snapshot)
  } catch {
    // Losing public observations must never change the result of a
    // registration or withdrawal, or cause clients to replay the command.
    return reply({ snapshot: { ...snapshot, archiveUnavailable: true } })
  }
  return reply({ snapshot })
}

function paperRead(services: Services, query: URLSearchParams) {
  const viewer = query.get('viewer')
  const id = query.get('paper')
  requireRegistry(isViewer(viewer) && (id === 'books' || validBookId(id)))
  function open() {
    requireRegistry(services.paper, 'READ_FAILED', 503)
    return services.paper()
  }
  if (id === 'books') {
    requireRegistry(query.size === 2)
    return reply({ paper: open().read(viewer) })
  }
  if (query.has('export')) {
    const revision = query.get('revision')
    requireRegistry(
      query.size === 4 &&
        query.get('export') === '1' &&
        revision !== null &&
        /^(0|[1-9][0-9]{0,8})$/.test(revision),
    )
    return reply({ archive: open().download(viewer, id, Number(revision)) })
  }
  const before = query.get('before')
  requireRegistry(
    before === null ? query.size === 2 : query.size === 3 && /^[1-9][0-9]{0,8}$/.test(before),
  )
  return reply({ paper: open().read(viewer, id, before === null ? undefined : Number(before)) })
}

// Dependencies can be replaced in Node tests. The Next route supplies only
// the Request. Validate before database access or public data retrieval.
export async function handleLab(request: Request, services: Services = local) {
  try {
    const query = admit(request)
    if (request.method === 'GET') {
      if (query.has('paper')) return paperRead(services, query)
      const viewer = query.get('viewer')
      if (query.has('data')) {
        dataQuery(query)
        return reply({ page: services.open().catalog(query) })
      }
      if (query.has('market')) {
        requireRegistry(query.size === 2 && query.get('market') === 'desk' && isViewer(viewer))
        return reply({ market: services.open().market(viewer) })
      }
      if (query.has('reputation')) {
        const id = query.get('reputation')
        requireRegistry(isViewer(viewer) && isId(id) && query.size === 2)
        return reply({ reputation: services.open().reputation(viewer, id) })
      }
      const period = periodOf(query.get('period'))
      if (query.has('weekly')) {
        requireRegistry(
          query.size === 3 && isViewer(viewer) && period === 'week' && query.get('weekly') === '1',
        )
        const current = await services.weekly().catch(() => null)
        try {
          const fixed = services.evidence?.().fixed() ?? null
          return reply({ weekly: { current, fixed, archiveUnavailable: false } })
        } catch {
          return reply({ weekly: { current, fixed: null, archiveUnavailable: true } })
        }
      }
      const trail = query.get('trail')
      const detail = query.get('detail')
      const inspect = query.get('inspect')
      const pin = pinOf(query.get('pin') ?? undefined)
      requireRegistry(
        isViewer(viewer) &&
          query.size === (trail !== null || detail !== null || inspect !== null || pin ? 3 : 2),
      )
      if (trail !== null) {
        requireRegistry(address(trail))
        requireRegistry(services.evidence, 'READ_FAILED', 503)
        return reply({ trail: services.evidence().trail(trail, period) })
      }
      if (inspect !== null) {
        requireRegistry(address(inspect))
        if (request.headers.get('accept') === 'application/x-ndjson')
          return reviewStream(request, services.inspectHistory, inspect, period)
        return reply({ inspection: await services.inspectHistory(inspect, period) })
      }
      if (detail !== null) {
        requireRegistry(address(detail))
        return reply({ detail: await services.getDetail(detail, period) })
      }
      const data = services.open().snapshot(viewer)
      return await boardReply(services, data, period, pin)
    }
    const { viewer, requestId, command, period: periodInput, pin: pinInput } = await readBody(request)
    requireRegistry(
      isViewer(viewer) && typeof requestId === 'string' && /^[a-zA-Z0-9_-]{8,80}$/.test(requestId),
    )
    if (object(command) && typeof command.kind === 'string' && command.kind.startsWith('paper.')) {
      requireRegistry(periodInput === undefined && pinInput === undefined)
      const valid = parseBookCommand(command)
      requireRegistry(services.paper, 'READ_FAILED', 503)
      return reply({ paper: await services.paper().execute(viewer, requestId, valid) })
    }
    if (object(command) && typeof command.kind === 'string' && command.kind.startsWith('market.')) {
      requireRegistry(periodInput === undefined && pinInput === undefined)
      const valid = parseMarket(command)
      return reply({ market: services.open().updateMarket(viewer, requestId, valid) })
    }
    const period = periodOf(periodInput)
    const pin = pinOf(pinInput)
    const validated = parseRegistryCommand(command)
    // The registry transaction has committed before any asynchronous read.
    const data = services.open().execute(viewer, requestId, validated)
    return await boardReply(services, data, period, pin, validated.kind !== 'register')
  } catch (error) {
    if (error instanceof RegistryError) return reply({ error: { code: error.code } }, error.status)
    return reply({ error: { code: request.method === 'POST' ? 'RESULT_UNKNOWN' : 'READ_FAILED' } }, 500)
  }
}
