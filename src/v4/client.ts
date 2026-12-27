import type { Command, DetailData, Period, Snapshot, Viewer } from './types'

const root = (process.env.NEXT_PUBLIC_BASE_PATH || '') + '/api/v4/'

export class LabClientError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}

export function requestId() {
  return crypto.randomUUID()
}

async function request(
  viewer: Viewer,
  period: Period,
  {
    action,
    signal,
    pin,
    detail,
  }: {
    action?: { requestId: string; command: Command }
    signal?: AbortSignal
    pin?: string
    detail?: string
  },
) {
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname))
    throw new LabClientError('LAB_DISABLED')
  const timeout = AbortSignal.timeout(18_000)
  const unknown = action ? 'RESULT_UNKNOWN' : 'READ_FAILED'
  const query = new URLSearchParams({ viewer, period })
  if (detail) query.set('detail', detail)
  const pinned = pin?.startsWith('poly-') ? pin : undefined
  if (pinned) query.set('pin', pinned)
  try {
    const response = await fetch(action ? root : root + '?' + query, {
      method: action ? 'POST' : 'GET',
      headers: { 'X-OddsFlock-Lab': '1', ...(action && { 'Content-Type': 'application/json' }) },
      cache: 'no-store',
      credentials: 'omit',
      mode: 'same-origin',
      // With the document's no-referrer policy WebKit and Firefox send
      // Origin: null on same-origin POSTs. Share only our local origin for
      // writes, never the page path, strategy identifier or search string.
      referrer: action ? location.origin + '/' : '',
      referrerPolicy: action ? 'same-origin' : 'no-referrer',
      redirect: 'error',
      body: action ? JSON.stringify({ viewer, period, pin: pinned, ...action }) : undefined,
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    const reply = await response.json()
    if (!response.ok) throw new LabClientError(reply?.error?.code || unknown)
    if (detail) {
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

export async function readDetail(
  viewer: Viewer,
  detail: string,
  period: Period,
  signal?: AbortSignal,
): Promise<DetailData> {
  return (await request(viewer, period, { detail, signal })).detail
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
