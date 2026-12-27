import type { Trail, WeeklyDirectory } from './evidence/model'
import type { Command, DetailData, Inspection, Period, ReviewProgress, Snapshot, Viewer } from './types'

const root = (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/api/v4/'

export class LabClientError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function requestId() {
  return crypto.randomUUID()
}

async function localFetch(
  query: URLSearchParams,
  action: object | undefined,
  signal: AbortSignal | undefined,
  ms: number,
  progress = false,
) {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname))
    throw new LabClientError('LAB_DISABLED')
  const timeout = AbortSignal.timeout(ms)
  return fetch(action ? root : root + '?' + query, {
    method: action ? 'POST' : 'GET',
    headers: {
      'X-OddsFlock-Lab': '1',
      ...(progress && { Accept: 'application/x-ndjson' }),
      ...(action && { 'Content-Type': 'application/json' }),
    },
    cache: 'no-store',
    credentials: 'omit',
    mode: 'same-origin',
    // With the document's no-referrer policy WebKit and Firefox send
    // Origin: null on same-origin POSTs. Share only our local origin for
    // writes, never the page path, strategy identifier or search string.
    referrer: action ? location.origin + '/' : '',
    referrerPolicy: action ? 'same-origin' : 'no-referrer',
    redirect: 'error',
    body: action ? JSON.stringify(action) : undefined,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  })
}

export async function localJson(query: URLSearchParams, action?: object, signal?: AbortSignal) {
  const unknown = action ? 'RESULT_UNKNOWN' : 'READ_FAILED'
  try {
    const response = await localFetch(query, action, signal, 35000)
    const body = await response.json()
    if (!response.ok) throw new LabClientError(body?.error?.code || unknown)
    return body
  } catch (error) {
    if (error instanceof LabClientError) throw error
    throw new LabClientError(unknown)
  }
}

async function request(
  viewer: Viewer,
  period: Period,
  {
    action,
    signal,
    pin,
    detail,
    inspect,
    trail,
    weekly,
    progress,
  }: {
    action?: { requestId: string; command: Command }
    signal?: AbortSignal
    pin?: string
    detail?: string
    weekly?: boolean
    trail?: string
    inspect?: string
    progress?: (value: ReviewProgress) => void
  },
) {
  const unknown = action ? 'RESULT_UNKNOWN' : 'READ_FAILED'
  const query = new URLSearchParams({ viewer, period })
  if (weekly) query.set('weekly', '1')
  if (detail) query.set('detail', detail)
  if (trail) query.set('trail', trail)
  if (inspect) query.set('inspect', inspect)
  const pinned = pin?.startsWith('poly-') ? pin : undefined
  if (pinned) query.set('pin', pinned)
  try {
    const response = await localFetch(
      query,
      action ? { viewer, period, pin: pinned, ...action } : undefined,
      signal,
      inspect ? 70_000 : 18_000,
      !!progress,
    )
    if (response.ok && progress && inspect) {
      const inspection = await parseReview(response, inspect, period, progress)
      return { inspection }
    }
    const reply = await response.json()
    if (!response.ok) throw new LabClientError(reply?.error?.code || unknown)
    if (weekly) {
      if (!reply?.weekly || typeof reply.weekly.archiveUnavailable !== 'boolean')
        throw new LabClientError(unknown)
    } else if (trail) {
      if (
        reply?.trail?.address !== trail ||
        reply.trail.period !== period ||
        !Array.isArray(reply.trail.samples)
      )
        throw new LabClientError(unknown)
    } else if (inspect) {
      if (reply?.inspection?.address !== inspect || reply.inspection.period !== period)
        throw new LabClientError(unknown)
    } else if (detail) {
      if (reply?.detail?.polymarketAddress !== detail || reply.detail.period !== period)
        throw new LabClientError(unknown)
    } else if (reply?.snapshot?.viewer?.id !== viewer || reply.snapshot.period !== period) {
      throw new LabClientError(unknown)
    }
    return reply
  } catch (err) {
    // A lost write response is not evidence of rollback. Never auto-resend.
    if (err instanceof LabClientError) throw err
    throw new LabClientError(unknown)
  }
}

export async function readLab(
  viewer: Viewer,
  period: Period,
  signal?: AbortSignal,
  pin?: string,
): Promise<Snapshot> {
  return (await request(viewer, period, { signal, pin })).snapshot
}

export async function readWeekly(viewer: Viewer, signal?: AbortSignal): Promise<WeeklyDirectory> {
  return (await request(viewer, 'week', { weekly: true, signal })).weekly
}

export async function readTrail(
  viewer: Viewer,
  trail: string,
  period: Period,
  signal?: AbortSignal,
): Promise<Trail> {
  return (await request(viewer, period, { trail, signal })).trail
}

export async function readDetail(
  viewer: Viewer,
  detail: string,
  period: Period,
  signal?: AbortSignal,
): Promise<DetailData> {
  return (await request(viewer, period, { detail, signal })).detail
}

// Responses may be split at any byte. A cancelled or incomplete stream
// never substitutes a preliminary count for a final, checked report.
export async function parseReview(
  response: Response,
  address: string,
  period: Period,
  report: (p: ReviewProgress) => void,
) {
  const reader = response.body?.getReader()
  const fail = () => new LabClientError('READ_FAILED')
  if (!reader || response.headers.get('content-type')?.split(';')[0] !== 'application/x-ndjson')
    throw fail()
  let pending = '',
    total = 0,
    pages = 0,
    received = 0
  let result: Inspection | undefined
  const decoder = new TextDecoder('utf-8', { fatal: true })
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      total += value.byteLength
      if (total > 64 * 1024) throw fail()
      const lines = (pending + decoder.decode(value, { stream: true })).split('\n')
      pending = lines.pop()!
      for (const line of lines) {
        const item = JSON.parse(line)
        if (result || item.error) throw fail()
        if (item.progress) {
          const p = item.progress
          if (
            p.pages !== pages + 1 ||
            !Number.isSafeInteger(p.received) ||
            p.received < received ||
            p.received > 10000
          )
            throw fail()
          pages = p.pages
          received = p.received
          report({ pages, received })
        } else {
          const inspection = item.inspection
          if (
            inspection?.address !== address ||
            inspection.period !== period ||
            inspection.pages !== pages ||
            !pages
          )
            throw fail()
          result = inspection
        }
      }
    }
    if (pending || decoder.decode() || !result) throw fail()
    return result
  } finally {
    void reader.cancel().catch(() => {})
  }
}

export async function inspectLab(
  viewer: Viewer,
  inspect: string,
  period: Period,
  signal?: AbortSignal,
  progress?: (value: ReviewProgress) => void,
): Promise<Inspection> {
  return (await request(viewer, period, { inspect, signal, progress })).inspection
}

export async function sendLab(
  viewer: Viewer,
  command: Command,
  id: string,
  period: Period,
  pin?: string,
): Promise<{ snapshot: Snapshot }> {
  return request(viewer, period, { action: { requestId: id, command }, pin })
}
