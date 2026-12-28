import type { Period } from '../v4/types'
import { windows } from './model'
import { getDetail, agents, agentPage, stats, walletPage, wallets } from './sources'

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
export async function discover(request: Request, options: { site?: string; codes?: string } = {}) {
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
  if (
    (source !== 'wallet' && source !== 'agent') ||
    !action ||
    !['board', 'stats', 'positions', 'trades', 'alerts', 'access', 'plans'].includes(action)
  )
    return denied()
  const allowed = [
    'source',
    'action',
    ...(['board', 'stats', 'positions'].includes(action) ? ['window'] : []),
    ...(['board', 'access', 'plans'].includes(action) ? [] : ['address']),
    ...(['trades', 'alerts'].includes(action) ? ['cursor'] : []),
  ]
  if ([...q.keys()].some((k) => !allowed.includes(k) || q.getAll(k).length !== 1)) return denied()
  if (allowed.includes('window') && !Object.hasOwn(windows[source], window)) return denied()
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
  const period = window as Period
  try {
    if (action === 'board') return response(await (source === 'agent' ? agents(window) : wallets(period)))
    if (action === 'trades' || action === 'alerts')
      return response(
        await (source === 'agent' ? agentPage(address, cursor) : walletPage(address, cursor)),
      )
    if (source !== 'wallet') return denied()
    if (action === 'stats') return response(await stats(period, address))
    return response((await getDetail(address, period)).positions)
  } catch {
    return response({ error: 'SOURCE_UNAVAILABLE' }, 502)
  }
}
