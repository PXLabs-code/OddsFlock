import type { Runtime, Snapshot } from '@/services/cache/store'
import { windows, boardMaxAge, boardRefreshAt, type Board, type Source } from '@/types/model'
import { validSnapshot } from './integrity'
import { seconds } from '@/services/cache/store'
import { retryAfter } from '@/services/markets/sources'
import { load } from '@/features/reconciliation/publications'
import { periods, streamFor, validRankings } from '@/features/reconciliation/ranking'
import { ticket, validTape } from '@/features/reconciliation/signals'
import { operationStream, validOperations } from '@/features/reconciliation/operations'
import {
  archivedBoard,
  boardSnapshot,
  tradeSnapshot,
  positionSnapshot,
  pendingSnapshot,
  periodPage,
} from '@/features/leaderboard/snapshots'

function response(body: unknown, status = 200) {
  return Response.json(body, {
    status,
    headers: {
      'Cache-Control': 'private, no-store',
      'X-Content-Type-Options': 'nosniff',
      'Cross-Origin-Resource-Policy': 'same-origin',
      'Referrer-Policy': 'no-referrer',
    },
  })
}
// Operator-provisioned alert passes. No wallet, billing endpoint, identity cookie or client-side tier switch.
export async function subscriber(bearer: string | null, configured = '') {
  if (!configured || !bearer || !/^Bearer [A-Za-z0-9_-]{32,128}$/.test(bearer)) return false
  const digest = async (s: string) =>
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s)))
  const supplied = await digest(bearer.slice(7))
  let matched = false
  for (const pass of configured.split(',')) {
    const expected = await digest(pass)
    let different = 0
    for (let i = 0; i < expected.length; i++) different |= expected[i] ^ supplied[i]
    if (different === 0) matched = true
  }
  return matched
}
export async function discover(
  request: Request,
  options: Runtime & { site?: string; codes?: string } = {},
) {
  const url = new URL(request.url)
  const q = url.searchParams
  const host = request.headers.get('host') ?? url.host
  const origin = request.headers.get('origin')
  const allowedOrigin = options.site ?? 'http://' + host
  const validHost = options.site
    ? url.origin === options.site
    : /^(localhost|127\.0\.0\.1|\[::1\])(:[1-9]\d{0,4})?$/.test(host) &&
      !request.headers.has('forwarded') &&
      (request.headers.get('x-forwarded-host') ?? host) === host
  const denied = (status = 400) =>
    response({ error: status === 403 ? 'LOCKED' : 'INVALID_REQUEST' }, status)
  if (
    !validHost ||
    request.method !== 'GET' ||
    (origin !== null && origin !== allowedOrigin) ||
    request.headers.get('x-oddsflock') !== 'discover' ||
    !['same-origin', null].includes(request.headers.get('sec-fetch-site'))
  )
    return denied(403)
  const source = q.get('source'),
    action = q.get('action'),
    window = q.get('window') ?? '',
    address = q.get('address') ?? '',
    cursor = q.get('cursor') ?? ''
  if (action === 'verification') {
    if (q.size !== 1 || request.headers.has('authorization')) return denied(403)
    return response(await load(options.db, periods.map(streamFor), seconds(), validRankings))
  }
  if (action === 'signals') {
    if (
      q.size !== 2 ||
      !/^0x[0-9a-f]{40}$/.test(address) ||
      /^0x0{40}$/.test(address) ||
      request.headers.has('authorization')
    )
      return denied(403)
    const [wire] = await load(options.db, [ticket(address)], seconds(), validTape)
    return response(wire)
  }
  if (action === 'operations') {
    const id = q.get('audit') ?? ''
    if (q.size !== 2 || !/^[a-f0-9]{64}$/.test(id) || request.headers.has('authorization'))
      return denied(403)
    const [wire] = await load(options.db, [operationStream(id)], seconds(), validOperations)
    return response(wire)
  }
  // One read for all previously published periods. Never start eight upstream
  // refreshes on page load, and never expose work-in-progress or detail keys.
  if (action === 'preload' && q.size === 1 && !request.headers.has('authorization')) {
    if (!options.db) return response([])
    const keys = (Object.keys(windows) as Source[]).flatMap((s) =>
      Object.keys(windows[s]).map((w) => 'board:' + s + ':' + w),
    )
    const now = seconds()
    // Keep published checkpoints visible, but don't report them as fresh
    // while a draft awaits another batch or a refresh lease is active.
    const { results } = await options.db
      .prepare(
        "SELECT cache_key,payload,(failures>0 OR work<>'' OR lease>?) AS stale " +
          'FROM discovery_cache WHERE expires>? AND cache_key IN (' +
          keys.map(() => '?').join(',') +
          ')',
      )
      .bind(now, now, ...keys)
      .all<{ cache_key: string; payload: string; stale: number }>()
    const boards: Board[] = []
    for (const row of results) {
      try {
        const [, s, w] = row.cache_key.split(':')
        const b: Board = JSON.parse(row.payload)
        if (
          b.at > now + 60 ||
          now - b.at >= boardMaxAge ||
          b.partial ||
          !(await validSnapshot(b, s as Source, w))
        )
          continue
        boards.push({ ...b, stale: row.stale > 0 || boardRefreshAt(s as Source, b) <= now })
      } catch {
        /* A corrupt period cannot invalidate its peers. */
      }
    }
    return response(boards)
  }
  if (
    (source !== 'wallet' && source !== 'agent') ||
    !action ||
    !['board', 'stats', 'positions', 'pending', 'trades', 'alerts', 'access', 'plans'].includes(action)
  )
    return denied()
  const allowed = [
    'source',
    'action',
    ...(['board', 'stats', 'positions'].includes(action) ? ['window'] : []),
    ...(action === 'board' ? ['snapshot'] : []),
    ...(action === 'trades' ? ['window', 'end', 'prior', 'preview'] : []),
    ...(['board', 'access', 'plans'].includes(action) ? [] : ['address']),
    ...(['trades', 'alerts'].includes(action) ? ['cursor'] : []),
  ]
  if ([...q.keys()].some((k) => !allowed.includes(k) || q.getAll(k).length !== 1)) return denied()
  const scoped =
    action === 'trades' && (q.has('window') || q.has('end') || q.has('prior') || q.has('preview'))
  if (
    ((action !== 'trades' && allowed.includes('window')) || scoped) &&
    !Object.hasOwn(windows[source], window)
  )
    return denied()
  if (allowed.includes('address') && (!/^0x[0-9a-f]{40}$/.test(address) || /^0x0{40}$/.test(address)))
    return denied()
  if (cursor && !(source === 'wallet' ? /^[A-Za-z0-9_+\/=-]{1,4096}$/ : /^\d{10}:\d{1,7}$/).test(cursor))
    return denied()
  if (action === 'alerts' || action === 'access') {
    if (source !== 'wallet' || !(await subscriber(request.headers.get('authorization'), options.codes)))
      return denied(403)
    if (action === 'access') return response({ active: true })
  } else if (request.headers.has('authorization')) return denied(403)
  if (action === 'plans') return source === 'wallet' ? response({ alerts: !!options.codes }) : denied()
  function respond(snapshot: Snapshot<unknown>, body = snapshot.value) {
    const ready = body !== undefined
    const result = response(
      ready ? body : { error: snapshot.updating ? 'PENDING' : 'SOURCE_UNAVAILABLE' },
      ready ? 200 : snapshot.updating ? 202 : 503,
    )
    if (snapshot.updating) result.headers.set('X-Cache-Status', 'refreshing')
    else result.headers.set('X-Cache-Status', snapshot.stale ? 'stale' : 'fresh')
    if (!ready || snapshot.retry) result.headers.set('Retry-After', String(snapshot.retry || 1))
    return result
  }
  try {
    if (action === 'board' || action === 'stats') {
      if (action === 'stats' && source !== 'wallet') return denied()
      if (q.has('snapshot')) {
        const id = q.get('snapshot')!
        if (!/^[a-f0-9]{64}$/.test(id)) return denied()
        const archived = await archivedBoard(options, source, window, id)
        if (!archived) return response({ error: 'SNAPSHOT_UNAVAILABLE' }, 404)
        const result = response({ ...archived, stale: true, refreshing: false })
        result.headers.set('X-Cache-Status', 'archived')
        return result
      }
      const snapshot = await boardSnapshot(options, source, window)
      if (!snapshot.value) return respond(snapshot)
      const board = { ...snapshot.value, stale: !!snapshot.stale, refreshing: !!snapshot.updating }
      if (action === 'board') return respond(snapshot, board)
      const found =
        board.rows.find((row) => row.address === address) ??
        board.profitRows?.find((row) => row.address === address)
      return found ? respond(snapshot, found) : denied()
    }
    if (action === 'trades' || action === 'alerts') {
      if (scoped) {
        const end = Number(q.get('end')),
          prior = q.get('prior') ?? ''
        if (
          !Number.isSafeInteger(end) ||
          (q.has('preview') &&
            (source !== 'wallet' || q.get('preview') !== '1' || !!cursor || !!prior)) ||
          (q.has('prior') && (!prior || window === 'all')) ||
          end > seconds() + 60 ||
          end < seconds() - 2 * 86400 ||
          (prior &&
            (source === 'wallet'
              ? !/^0x[0-9a-f]{64}(,0x[0-9a-f]{64}){0,19}$/.test(prior)
              : prior !== '1'))
        )
          return denied()
        const result = await periodPage(
          options,
          source,
          address,
          window,
          end,
          cursor,
          prior,
          q.has('preview'),
        )
        return respond(result, result.value && { ...result.value, stale: !!result.stale })
      }
      const snapshot = await tradeSnapshot(options, source, address, cursor)
      return respond(
        snapshot,
        snapshot.value && { ...snapshot.value, stale: !!snapshot.stale, refreshing: !!snapshot.updating },
      )
    }
    if (source !== 'wallet') return denied()
    if (action === 'pending') return respond(await pendingSnapshot(options, address))
    return respond(await positionSnapshot(options, address))
  } catch {
    const wait = retryAfter(source === 'agent' && action === 'trades' ? 'bets' : source)
    const unavailable = response({ error: 'SOURCE_UNAVAILABLE' }, wait ? 429 : 502)
    if (wait) unavailable.headers.set('Retry-After', String(wait))
    return unavailable
  }
}
