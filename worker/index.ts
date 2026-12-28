import { accountApi, tick, type AccountEnv } from '../src/v7/account-api'
import { discover } from '../src/v7/api'
import { handleAgentRequest, isAgentPath } from '../src/agents/server'
import { handleWallet, type WalletEnvironment } from '../src/web3/auth/worker'
import { walletReadOnly } from '../src/web3/wallet-policy'
import { defaultChain, networks } from '../src/web3/networks'

type Asset = {
  data: string
  binary: boolean
  type: string
  etag: string
  scripts?: string
}
declare const ASSETS: Record<string, Asset>
declare const PUBLIC_ORIGIN: string
type Bindings = Pick<WalletEnvironment, 'DB'> &
  AccountEnv & {
    PX_V3_ORACLE_KEY?: `0x${string}`
    WALLET_READ_ONLY?: string
    ODDSFLOCK_ALERT_CODES?: string
  }
// One literal is bound by packaging and checked against the build receipt.
// A request Host, cookie or client flag can never select the policy.
const site = { WALLET_ORIGIN: PUBLIC_ORIGIN }
const publicChain: 84538453 = defaultChain
const publicRpc: 'https://rpc.vibes.base.org' = networks[publicChain].rpc
const security = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'same-origin',
  'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Content-Security-Policy':
    "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'",
}

function empty(status: number, extra: Record<string, string> = {}) {
  return new Response(null, {
    status,
    headers: { ...security, 'Cache-Control': 'private, no-store', ...extra },
  })
}

function apiResponse(request: Request, response: Response, isPublic: boolean) {
  const headers = new Headers(response.headers)
  // Preserve the public protocol's stricter sandbox and no-referrer policy.
  for (const [name, value] of Object.entries(security))
    if (!isPublic || !headers.has(name)) headers.set(name, value)
  headers.delete('Access-Control-Allow-Credentials')
  if (isPublic) {
    // Discovery documents and the read-only agent API never issue credentials.
    headers.set('Cross-Origin-Resource-Policy', 'cross-origin')
    headers.delete('Set-Cookie')
  } else {
    headers.set('Cache-Control', 'private, no-store, max-age=0')
    headers.delete('Access-Control-Allow-Origin')
  }
  return new Response(request.method === 'HEAD' ? null : response.body, {
    status: response.status,
    headers,
  })
}

function headersFor(key: string, asset: Asset) {
  const headers = new Headers({
    ...security,
    'Content-Type': asset.type,
    'Cache-Control': key.startsWith('/_next/static/')
      ? 'public, max-age=31536000, immutable'
      : key.endsWith('.html') || key.endsWith('.txt')
        ? 'no-cache, must-revalidate'
        : 'public, max-age=3600',
    ETag: asset.etag,
  })
  if (key.startsWith('/sdk/')) {
    headers.set('Cache-Control', 'no-cache, must-revalidate')
    headers.set('Content-Disposition', 'attachment; filename="' + key.slice(5) + '"')
  }
  if (key === '/index.html' || key === '/en/index.html') {
    headers.set(
      'Link',
      [
        '</.well-known/api-catalog>; rel="api-catalog"',
        '</openapi.json>; rel="service-desc"; type="application/vnd.oai.openapi+json"',
        '</llms.txt>; rel="alternate"; type="text/plain"',
      ].join(', '),
    )
  }
  if (key.endsWith('.html')) {
    headers.set(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "script-src 'self' " + (asset.scripts || ''),
        "script-src-attr 'none'",
        "style-src 'self' 'unsafe-inline'",
        "object-src 'none'",
        "connect-src 'self' " + publicRpc,
        "font-src 'self' data:",
        "img-src 'self' data: blob:",
        "manifest-src 'self'",
        "worker-src 'none'",
      ].join('; '),
    )
  } else if (key.endsWith('.svg'))
    headers.set(
      'Content-Security-Policy',
      security['Content-Security-Policy'] + "; style-src 'unsafe-inline'; sandbox",
    )
  return headers
}

const worker = {
  async fetch(
    request: Request,
    env: Bindings,
    ctx?: { waitUntil(task: Promise<void>): void },
  ): Promise<Response> {
    const url = new URL(request.url)
    let path: string
    try {
      path = decodeURIComponent(url.pathname)
    } catch {
      return empty(400)
    }
    if (
      /%2f/i.test(url.pathname) ||
      path.includes('//') ||
      path.includes('\\') ||
      /[\p{Cc}]/u.test(path) ||
      path.split('/').some((p) => p === '.' || p === '..')
    )
      return empty(400)
    const readOnly = walletReadOnly(site.WALLET_ORIGIN, env.WALLET_READ_ONLY)
    if (url.pathname === '/api/paper-clock/' || url.pathname === '/api/paper/') {
      if (url.origin !== site.WALLET_ORIGIN || url.search) return empty(404)
      if (url.pathname === '/api/paper-clock/') {
        if (request.method !== 'GET') return empty(405)
        // Wake only due, user-authorized simulations. No account input or output.
        try {
          await tick(env.DB)
        } catch {
          return empty(503, { 'Cache-Control': 'no-store' })
        }
        return empty(204, { 'Cache-Control': 'no-store' })
      }
      const data = await accountApi(
        request,
        env,
        site.WALLET_ORIGIN,
        request.headers.get('CF-Connecting-IP') || 'shared',
      )
      if (
        ctx &&
        request.method === 'GET' &&
        data.ok &&
        request.headers.get('cookie')?.includes('__Host-oddsflock=')
      )
        ctx.waitUntil(
          tick(env.DB)
            .then(() => {})
            .catch(() => console.warn('Paper clock unavailable')),
        )
      return apiResponse(request, data, false)
    }
    if (url.pathname === '/api/v4/discover/') {
      if (request.method !== 'GET') return empty(405, { Allow: 'GET' })
      const data = await discover(request, {
        site: site.WALLET_ORIGIN,
        codes: env.ODDSFLOCK_ALERT_CODES,
        db: env.DB,
        background: ctx ? (task) => ctx.waitUntil(task) : undefined,
      })
      return apiResponse(request, data, false)
    }
    if (isAgentPath(url.pathname))
      return apiResponse(
        request,
        await handleAgentRequest(
          request,
          site.WALLET_ORIGIN,
          undefined,
          {
            db: env.DB,
            attestationKey: env.PX_V3_ORACLE_KEY,
          },
          {
            readOnly,
            peer: request.headers.get('CF-Connecting-IP') || 'shared',
            defer: ctx && typeof ctx.waitUntil === 'function' ? (task) => ctx.waitUntil(task) : undefined,
          },
        ),
        true,
      )
    if (url.pathname === '/api/wallet/' || url.pathname === '/api/wallet') {
      // Signing material belongs only in the JSON body, never a query string.
      const response = url.search
        ? Response.json({ error: 'invalid' }, { status: 400 })
        : await handleWallet(request, { DB: env.DB, ...site, WALLET_READ_ONLY: readOnly })
      return apiResponse(request, response, false)
    }
    if (path === '/api' || path.startsWith('/api/')) return empty(404)
    if (!['GET', 'HEAD'].includes(request.method)) return empty(405, { Allow: 'GET, HEAD' })
    if (path === '/' && (url.searchParams.has('series') || url.searchParams.has('market')))
      return empty(307, { Location: '/markets/' + url.search })
    // Discard all legacy page parameters. They do not describe ETH orders.
    if (/^\/(?:admin|demo|market|rankings)(?:\/(?:index\.html)?)?$/.test(path))
      return empty(308, { Location: '/' })
    if (!path.endsWith('/') && Object.hasOwn(ASSETS, path + '/index.html')) {
      // Only a known export directory can form a redirect target.
      return empty(308, { Location: path + '/' + url.search })
    }
    let key = path.endsWith('/') ? path + 'index.html' : path
    const found = Object.hasOwn(ASSETS, key)
    if (!found) key = '/404.html'
    const asset = ASSETS[key]
    const headers = headersFor(key, asset)
    if (!found) headers.set('Cache-Control', 'private, no-store')
    if (found && request.headers.get('if-none-match') === asset.etag)
      return new Response(null, { status: 304, headers })
    const content =
      request.method === 'HEAD'
        ? null
        : asset.binary
          ? Uint8Array.from(atob(asset.data), (v) => v.charCodeAt(0))
          : asset.data
    return new Response(content, { headers, status: found ? 200 : 404 })
  },
}
export default worker
