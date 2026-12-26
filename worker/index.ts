import { handleWallet, type WalletEnvironment } from '../src/web3/auth/worker'
import { networks } from '../src/web3/networks'

type Asset = {
  data: string
  binary: boolean
  type: string
  etag: string
  scripts?: string
}
declare const ASSETS: Record<string, Asset>
declare const PUBLIC_ORIGIN: string
type Bindings = Pick<WalletEnvironment, 'DB'>
const allowed = [42431, 84532, 11155111] as const
const connections = allowed.map((id) => networks[id].rpc).join(' ')

function headersFor(key: string, asset: Asset) {
  const headers = new Headers({
    'Content-Type': asset.type,
    'Cache-Control': key.startsWith('/_next/static/')
      ? 'public, max-age=31536000, immutable'
      : key.endsWith('.html') || key.endsWith('.txt')
        ? 'no-cache, must-revalidate'
        : 'public, max-age=3600',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), payment=(), usb=()',
    ETag: asset.etag,
  })
  if (key.endsWith('.html')) {
    headers.set(
      'Content-Security-Policy',
      [
        "default-src 'none'",
        "base-uri 'none'",
        "form-action 'self'",
        "frame-ancestors 'none'",
        "script-src 'self' " + (asset.scripts || ''),
        "style-src 'self' 'unsafe-inline'",
        "object-src 'none'",
        "connect-src 'self' " + connections,
        "font-src 'self' data:",
        "img-src 'self' data: blob:",
        "manifest-src 'self'",
        "worker-src 'self' blob:",
      ].join('; '),
    )
  } else if (key.endsWith('.svg'))
    headers.set('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'; sandbox")
  return headers
}

const worker = {
  async fetch(request: Request, env: Bindings): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === '/api/wallet/' || url.pathname === '/api/wallet') {
      return handleWallet(request, { DB: env.DB, WALLET_ORIGIN: PUBLIC_ORIGIN })
    }
    if (!['GET', 'HEAD'].includes(request.method))
      return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD' } })
    let path: string
    try {
      path = decodeURIComponent(url.pathname)
    } catch {
      return new Response(null, { status: 400 })
    }
    if (
      path.includes('\\') ||
      path.includes('\0') ||
      path.split('/').some((p) => p === '.' || p === '..')
    )
      return new Response(null, { status: 400 })
    if (!path.endsWith('/') && Object.hasOwn(ASSETS, path + '/index.html')) {
      url.pathname += '/'
      return new Response(null, { status: 308, headers: { Location: url.pathname + url.search } })
    }
    let key = path.endsWith('/') ? path + 'index.html' : path
    const found = Object.hasOwn(ASSETS, key)
    if (!found) key = '/404.html'
    const asset = ASSETS[key]
    const headers = headersFor(key, asset)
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
