import { setTimeout as pause } from 'node:timers/promises'
import type { Board, Source } from '@/types/model'
import { validSnapshot } from '@/features/leaderboard/integrity'
import { retryMs, warmFeed } from '../discovery-round.mjs'
import type { Baseline } from './baseline'
import { references } from './boards'
import { checkPreview, wallet } from './preview'
import { audit, checkDataHeaders, guestRequest, json, limited, Stop, type Transport } from './http'

type Clock = { now: () => number; wait?: (ms: number) => Promise<void> }
type Params = { source: Source; window: string }
type Ref = Awaited<ReturnType<typeof references>>[number]
type Report = Awaited<ReturnType<typeof audit>>
const key = (p: Params) => p.source + '/' + p.window

// This is the first archived monthly reference published at the incident end.
// Its rank is a display observation. Nothing here certifies the account's P&L.
export const incident = {
  snapshot: 'b5959ad5c144f7747c8f3e3a6b25df9271ed8b2d5627b39fcbcb9f344e42f016',
  written: 1798459724,
  expires: 1799064524,
}
const path = '/api/v4/discover/?action='
const safeToRead = (r: Report) =>
  !r.fail.length &&
  r.boards.length === 8 &&
  r.projections.length === 4 &&
  r.gaps.every((gap) => gap === 'REFERENCE_COVERAGE' || gap === 'VERIFIED_COVERAGE')

async function read(
  send: Transport,
  params: Params,
  timeout: number,
  now: () => number,
  purpose: 'refresh' | 'archive' | 'preview' = 'refresh',
) {
  const archived = purpose === 'archive'
  const search = new URLSearchParams({ source: params.source, window: params.window })
  if (archived) search.set('snapshot', incident.snapshot)
  if (purpose === 'preview') {
    search.set('address', wallet)
    search.set('end', String(incident.written))
    search.set('preview', '1')
  }
  const action = purpose === 'preview' ? 'trades' : 'board'
  const req = guestRequest(path + action + '&' + search, AbortSignal.timeout(timeout))
  let response: Response | undefined
  let retry = 0
  try {
    response = await send(req)
    const { status, headers } = response
    if (
      response.redirected ||
      (response.url && response.url !== req.url) ||
      headers.has('set-cookie') ||
      (status >= 300 && status < 400)
    )
      return { status: 'REJECTED' }
    retry = retryMs(headers.get('retry-after'), now())
    if (status === 429 || (status >= 500 && retry > 0)) return { status: 'THROTTLED', retry }
    if (status >= 500 || status === 408) return { status: 'UNAVAILABLE', retry }
    if (status === 404 && archived) return { status: 'MISSING' }
    if (status !== 200 && status !== 202) return { status: 'DENIED' }
    checkDataHeaders(headers)
    const tag = headers.get('x-cache-status')
    if (!archived) {
      if (status === 202 && tag !== 'refreshing') return { status: 'REJECTED' }
      if (tag === 'refreshing') return { status: 'PENDING', retry }
      if (tag === 'stale') return { status: retry ? 'THROTTLED' : 'UNAVAILABLE', retry }
    }
    if (status !== 200 || tag !== (archived ? 'archived' : 'fresh')) return { status: 'REJECTED' }
    const bytes = await limited(response.body, 1_500_000)
    if (purpose === 'preview') {
      const preview = checkPreview(bytes, json(bytes), incident.written, Math.floor(now() / 1000))
      return { status: preview.status, preview }
    }
    const data = json(bytes) as Board
    if (data?.stale !== archived || data.refreshing !== false) return { status: 'REJECTED' }
    return { status: 'READ', data }
  } catch (error) {
    return error instanceof Stop ? { status: 'REJECTED' } : { status: 'NETWORK', retry }
  } finally {
    if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {})
  }
}

export async function archiveReceipt(b: Board, expected: string) {
  try {
    const row = b.profitRows?.[0]
    if (
      b.stale === true &&
      b.refreshing === false &&
      b.snapshot === expected &&
      b.at <= incident.written + 60 &&
      b.at > incident.written - 3600 &&
      row?.rank === 1 &&
      row.address === wallet &&
      row.name === 'xtxpleasecallme' &&
      row.pnl === 4119329.100436 &&
      (await validSnapshot(b, 'wallet', 'month'))
    )
      return {
        status: b.at === incident.written ? 'MATCH' : 'CAPTURE_TIME_DIFFERENT',
        at: b.at,
        cutoff: b.cutoff,
        sample: b.sample,
        amount: b.profitRows!.length,
        rate: b.rows.length,
        rank: row.rank,
        pnlMicro: 4119329100436,
      }
  } catch {
    // An invalid row cannot be used to fill any gap in the incident record.
  }
  return { status: 'REJECTED' }
}

function compare(before: Ref, direct: Ref | undefined, after: Ref | undefined, end: number) {
  if (direct?.status !== 'CURRENT') return 'INCOMPLETE'
  if (('at' in before && direct.at < before.at) || (after && 'at' in after && after.at < direct.at))
    return 'REGRESSED'
  if (after?.status !== 'CURRENT' || after.refreshAt <= end) return 'INCOMPLETE'
  if (direct.snapshot !== after.snapshot) return 'MISMATCH'
  if (!('snapshot' in before)) return 'FIRST_OBSERVED'
  if (after.at > before.at) return 'UPDATED'
  return before.snapshot === after.snapshot ? 'UNCHANGED' : 'SAME_TIME_NEW_DIGEST'
}

// The default and archive modes are cache-only. Refresh never requests
// trades. Preview is one optional, fixed, public incident page, no pagination.
export async function recover(
  baseline: Baseline,
  send: Transport,
  mode: 'check' | 'refresh' | 'archive' | 'preview',
  clock: Clock = { now: Date.now },
) {
  const seconds = () => Math.floor(clock.now() / 1000)
  const before = await audit(baseline, send, seconds)
  const common = { mode, before, walletLogin: 'BLOCKED', eligibleToRelease: false }
  if (mode === 'check' || !safeToRead(before)) return { ...common, outcome: before.outcome }
  if (mode === 'preview') {
    const until = incident.written + 2 * 86400
    const item =
      seconds() > until
        ? { status: 'EXPIRED' }
        : await read(send, { source: 'wallet', window: 'month' }, 15000, clock.now, 'preview')
    const receipt = 'preview' in item && item.preview ? item.preview : { status: item.status }
    return {
      ...common,
      outcome: receipt.status === 'REJECTED' ? ('FAIL' as const) : ('INCOMPLETE' as const),
      preview: {
        ...receipt,
        until,
        end: incident.written,
        recaptureOnly: true,
        eligible: false,
        decision: 'D',
      },
    }
  }
  if (mode === 'archive') {
    const item =
      seconds() >= incident.expires
        ? { status: 'EXPIRED' }
        : await read(send, { source: 'wallet', window: 'month' }, 15000, clock.now, 'archive')
    const receipt =
      'data' in item && item.data
        ? await archiveReceipt(item.data, incident.snapshot)
        : { status: item.status }
    return {
      ...common,
      outcome:
        receipt.status === 'MATCH'
          ? ('PASS' as const)
          : receipt.status === 'REJECTED'
            ? ('FAIL' as const)
            : ('INCOMPLETE' as const),
      archive: { ...incident, ...receipt, independent: false },
    }
  }

  const direct = new Map<string, Ref>()
  const controller = new AbortController()
  const stopped = () => controller.signal.aborted
  const wait =
    clock.wait ?? ((ms: number) => pause(ms, undefined, { signal: controller.signal }).catch(() => {}))
  async function observe(params: Params, timeout: number) {
    const result = await read(send, params, timeout, clock.now)
    if (!result.data) {
      if (result.status === 'REJECTED' || result.status === 'DENIED') controller.abort()
      return result
    }
    try {
      const rows = await references([result.data], seconds())
      const ref = rows.find((r) => key(r) === key(params))
      if (ref?.status === 'CURRENT') {
        direct.set(key(params), ref)
        return { status: 'READY' }
      }
    } catch {
      // No raw data, URL supplied by a response or exception is reported.
    }
    controller.abort()
    return { status: 'REJECTED' }
  }
  const groups: (Params & { status: string; attempts: number })[][] = await Promise.all(
    ['wallet', 'agent'].map((s) => warmFeed(s, observe, { now: clock.now, wait, stopped })),
  )
  const after = stopped() ? undefined : await audit(baseline, send, seconds)
  const end = seconds()
  const boards = groups.flat().map(({ source, window, status, attempts }) => {
    const scope = { source, window }
    const initial = before.boards.find((b) => key(b) === key(scope))!
    const seen = direct.get(key(scope))
    const final = after?.boards.find((b) => key(b) === key(scope))
    const change = compare(initial, status === 'READY' ? seen : undefined, final, end)
    return { ...scope, status, attempts, direct: seen, change }
  })
  const ready = boards.filter((b) =>
    ['FIRST_OBSERVED', 'UNCHANGED', 'UPDATED', 'SAME_TIME_NEW_DIGEST'].includes(b.change),
  ).length
  const failed =
    after?.fail.length || boards.some((b) => b.status === 'REJECTED' || b.change === 'REGRESSED')
  return {
    ...common,
    after,
    boards,
    ready,
    newer: boards.filter((b) => b.change === 'UPDATED').length,
    outcome: failed
      ? ('FAIL' as const)
      : ready === 8 && after && safeToRead(after)
        ? ('PASS' as const)
        : ('INCOMPLETE' as const),
  }
}
