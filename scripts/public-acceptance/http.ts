import { assetPath, type Baseline, origin, scripts, sha256, walletCode } from './baseline'
import { references, verification } from './boards'

export type Transport = (request: Request) => Promise<Response>
type Check = { step: string; status?: number; ms: number; bytes?: number }
type Outcome = 'PASS' | 'FAIL' | 'INCOMPLETE'

export class Stop extends Error {
  constructor(
    readonly kind: 'FAIL' | 'INCOMPLETE',
    reason: string,
  ) {
    super(reason)
  }
}
function requireCheck(valid: unknown, reason: string): asserts valid {
  if (!valid) throw new Stop('FAIL', reason)
}

function validPolicy(text: string, inline: string[]) {
  const policy = new Map<string, string[]>()
  for (const part of text.split(';')) {
    if (!part.trim()) continue
    const [name, ...rules] = part.trim().split(/\s+/)
    const key = name.toLowerCase()
    if (policy.has(key)) return false
    policy.set(key, rules.sort())
  }
  const required: Record<string, string[]> = {
    'default-src': ["'none'"],
    'script-src': ["'self'", ...new Set(inline)],
    'script-src-attr': ["'none'"],
    'style-src': ["'self'", "'unsafe-inline'"],
    'font-src': ["'self'", 'data:'],
    'img-src': ["'self'", 'data:', 'blob:'],
    'manifest-src': ["'self'"],
    'base-uri': ["'none'"],
    'connect-src': ["'self'"],
    'form-action': ["'self'"],
    'frame-ancestors': ["'none'"],
    'object-src': ["'none'"],
    'worker-src': ["'none'"],
  }
  return (
    policy.size === Object.keys(required).length &&
    Object.entries(required).every(
      ([name, rules]) => policy.get(name)?.join(' ') === rules.sort().join(' '),
    )
  )
}

export async function limited(body: ReadableStream<Uint8Array> | null, max: number) {
  if (!body) return Buffer.alloc(0)
  const reader = body.getReader()
  const parts: Uint8Array[] = []
  let n = 0
  try {
    while (true) {
      const chunk = await reader.read()
      if (chunk.done) return Buffer.concat(parts, n)
      n += chunk.value.length
      requireCheck(n <= max, 'BODY_LIMIT')
      parts.push(chunk.value)
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

export function json(bytes: Buffer) {
  try {
    const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim()
    const result: unknown = JSON.parse(source)
    // Worker uses Response.json(). Reject duplicate keys, non-finite numbers
    // or precision-changing numeric tokens before checking snapshot digests.
    requireCheck(JSON.stringify(result) === source, 'NON_CANONICAL_JSON')
    return result
  } catch {
    throw new Stop('FAIL', 'INVALID_JSON')
  }
}

const retired = { wallet: '/api/wallet/', agents: '/agents/?publish=1', sdk: '/sdk/v3.mjs', mcp: '/mcp' }
const api = '/api/v4/discover/?action='

export function guestRequest(path: string, signal: AbortSignal) {
  return new Request(origin + path, {
    method: 'GET',
    cache: 'no-store',
    credentials: 'omit',
    redirect: 'manual',
    referrerPolicy: 'no-referrer',
    signal,
    headers: path.startsWith(api) ? { 'X-OddsFlock': 'discover' } : {},
  })
}

export function checkDataHeaders(headers: Headers) {
  requireCheck(!headers.has('set-cookie'), 'UNEXPECTED_COOKIE')
  requireCheck(/\bno-store\b/i.test(headers.get('cache-control') ?? ''), 'CACHE_POLICY')
  requireCheck(
    !headers.has('access-control-allow-origin') && !headers.has('access-control-allow-credentials'),
    'CROSS_ORIGIN',
  )
  requireCheck(headers.get('content-type')?.split(';')[0] === 'application/json', 'JSON_TYPE')
}

export async function audit(b: Baseline, send: Transport, now = () => Math.floor(Date.now() / 1000)) {
  const calls: Check[] = []
  const startedAt = new Date().toISOString()
  const end = AbortSignal.timeout(60000)
  const checks = {
    html: false,
    policy: false,
    js: 0,
    css: 0,
    retired: 0,
    legacy: false,
    unexpectedScriptSources: 0,
    unexpectedInlineScripts: 0,
  }
  const fail: string[] = []
  const gaps: string[] = []
  let boards: Awaited<ReturnType<typeof references>> = []
  let verified: Awaited<ReturnType<typeof verification>> = []

  // Paths come exclusively from local pins and the two cache-only APIs.
  // There is no follow-up request to an asset supplied by the observed HTML.
  async function get(step: string, path: string, status = 200, max = 512_000) {
    const entry: Check = { step, ms: 0 }
    const start = performance.now()
    const signal = AbortSignal.any([end, AbortSignal.timeout(10000)])
    const data = path.startsWith(api)
    let response: Response | undefined
    calls.push(entry)
    try {
      signal.throwIfAborted()
      const request = guestRequest(path, signal)
      response = await send(request)
      entry.status = response.status
      requireCheck(
        !response.redirected && (!response.url || response.url === request.url),
        'UNEXPECTED_REDIRECT',
      )
      if ([401, 403, 408, 429].includes(response.status) || response.status >= 500)
        throw new Stop('INCOMPLETE', 'HTTP_UNAVAILABLE')
      requireCheck(response.status === status, 'HTTP_STATUS')
      const headers = response.headers
      if (data) checkDataHeaders(headers)
      else {
        requireCheck(!headers.has('set-cookie'), 'UNEXPECTED_COOKIE')
        if (status !== 200)
          requireCheck(/\bno-store\b/i.test(headers.get('cache-control') ?? ''), 'CACHE_POLICY')
      }
      if (!max) return { headers, bytes: Buffer.alloc(0) }
      const bytes = await limited(response.body, max)
      entry.bytes = bytes.length
      return { headers, bytes }
    } catch (error) {
      if (error instanceof Stop) throw error
      throw new Stop('INCOMPLETE', signal.aborted ? 'TIMEOUT' : 'NETWORK')
    } finally {
      entry.ms = Math.round(performance.now() - start)
      if (response?.body && !response.bodyUsed) await response.body.cancel().catch(() => {})
    }
  }
  try {
    const assets = Object.entries(b.staticFiles)
    requireCheck(
      assets.length > 0 && assets.length <= 24 && assets.every(([p]) => assetPath(p)),
      'ASSET_PATH',
    )
    const home = await get('home', '/')
    const html = home.bytes.toString('utf8')
    const found = scripts(html)
    checks.unexpectedScriptSources = found.external.filter((p) => !Object.hasOwn(b.staticFiles, p)).length
    checks.unexpectedInlineScripts = found.inline.filter((h) => !b.inline.includes(h)).length
    requireCheck(!walletCode.test(html), 'WALLET_CODE')
    requireCheck(!checks.unexpectedScriptSources && !checks.unexpectedInlineScripts, 'UNKNOWN_SCRIPTS')
    requireCheck(sha256(home.bytes) === b.home, 'HOME_DIGEST')
    checks.html = true
    const h = home.headers
    requireCheck(
      h.get('content-type')?.split(';')[0] === 'text/html' &&
        h.get('x-frame-options')?.toLowerCase() === 'deny' &&
        h.get('x-content-type-options') === 'nosniff' &&
        h.get('cross-origin-opener-policy') === 'same-origin-allow-popups' &&
        h.get('cross-origin-resource-policy') === 'same-origin' &&
        h.get('referrer-policy') === 'same-origin',
      'HOME_HEADERS',
    )
    requireCheck(validPolicy(h.get('content-security-policy') ?? '', b.inline), 'CSP')
    checks.policy = true
    for (const [path, pin] of assets) {
      const js = path.endsWith('.js')
      const label = js ? 'script-' + (checks.js + 1) : 'stylesheet-' + (checks.css + 1)
      const { bytes, headers } = await get(label, path, 200, 2_000_000)
      const mime = headers.get('content-type')?.split(';')[0]
      requireCheck(
        js ? mime === 'text/javascript' || mime === 'application/javascript' : mime === 'text/css',
        'ASSET_TYPE',
      )
      requireCheck(!walletCode.test(bytes.toString('utf8')), 'WALLET_CODE')
      requireCheck(sha256(bytes) === pin, 'ASSET_DIGEST')
      if (js) checks.js++
      else checks.css++
    }
    const old = await get('legacy', '/v4/?tab=wallet', 308, 0)
    requireCheck(
      ['/?tab=wallet', origin + '/?tab=wallet'].includes(old.headers.get('location') ?? ''),
      'LEGACY_TARGET',
    )
    checks.legacy = true
    for (const [label, path] of Object.entries(retired)) {
      await get('retired-' + label, path, 404, 0)
      checks.retired++
    }
    const preload = await get('preload', api + 'preload', 200, 8_000_000)
    boards = await references(json(preload.bytes), now())
    if (boards.some((r) => r.status === 'REJECTED')) fail.push('REFERENCE_INVALID')
    if (boards.some((r) => r.status !== 'CURRENT')) gaps.push('REFERENCE_COVERAGE')
    const projection = await get('verification', api + 'verification', 200, 5_000_000)
    verified = await verification(json(projection.bytes), now())
    if (verified.some((r) => r.status === 'REJECTED')) fail.push('VERIFICATION_INVALID')
  } catch (error) {
    if (error instanceof Stop) (error.kind === 'INCOMPLETE' ? gaps : fail).push(error.message)
    else fail.push('RESPONSE_SHAPE')
  }
  const guest: Outcome = fail.length ? 'FAIL' : gaps.length ? 'INCOMPLETE' : 'PASS'
  const projections = verified.map((v) => {
    const ref = boards.find((r) => r.source === 'wallet' && r.window === v.window)
    const expectedDisplay =
      v.status === 'VERIFIED'
        ? 'INDEPENDENT'
        : ref?.status === 'CURRENT'
          ? 'OFFICIAL_REFERENCE'
          : ref?.status === 'STALE'
            ? 'DELAYED_REFERENCE'
            : 'UNAVAILABLE'
    return { ...v, expectedDisplay }
  })
  if (!verified.length || verified.some((v) => v.status !== 'VERIFIED' || !v.amount || !v.rate))
    gaps.push('VERIFIED_COVERAGE')
  const outcome: Outcome = fail.length ? 'FAIL' : gaps.length ? 'INCOMPLETE' : 'PASS'
  return {
    origin,
    startedAt,
    expectedWorkerSha256: b.worker,
    scope: 'GUEST_HTTP',
    outcome,
    guest,
    walletLogin: 'BLOCKED',
    checks,
    boards,
    projections,
    fail,
    gaps,
    calls,
  }
}

export const statusCode = (result: { outcome: Outcome }) =>
  result.outcome === 'PASS' ? 0 : result.outcome === 'FAIL' ? 1 : 2
