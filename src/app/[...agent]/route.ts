import { notFound } from 'next/navigation'
import { isAgentPath, handleAgentRequest } from '@/agents/server'

import { localDatabase } from '@/web3/auth/local'
import { walletReadOnly } from '@/web3/wallet-policy'
import type { WalletDatabase } from '@/web3/auth/store'
let directory: WalletDatabase | undefined

// Next dev / self-hosted deployments share the same transport as the Sites Worker.
// Never build discovery links from untrusted Host or X-Forwarded-* values.
async function route(request: Request) {
  const url = new URL(request.url)
  const base = process.env.NEXT_PUBLIC_BASE_PATH || ''
  if (base && url.pathname.startsWith(base + '/')) url.pathname = url.pathname.slice(base.length)
  if (
    ['GET', 'HEAD'].includes(request.method) &&
    /^\/(?:admin|demo|market|rankings)(?:\/(?:index\.html)?)?$/.test(url.pathname)
  )
    return new Response(null, { status: 308, headers: { location: base + '/' } })
  if (!isAgentPath(url.pathname)) return notFound()
  const host = request.headers.get('host') || ''
  const local =
    /^(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9]\d{0,4})?$/.test(host) &&
    ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
  const origin = local ? url.protocol + '//' + host : process.env.WALLET_ORIGIN
  if (!origin || (!local && (url.origin !== origin || host !== new URL(origin).host))) {
    return Response.json(
      { error: { code: 'ORIGIN_NOT_CONFIGURED', message: 'Set a canonical WALLET_ORIGIN.' } },
      { status: 503 },
    )
  }
  // Local-only public profile fixtures. Never create isolated production scores.
  if (local) directory ??= localDatabase()
  return handleAgentRequest(
    base ? new Request(url, request) : request,
    origin,
    undefined,
    local ? { db: directory } : undefined,
    { readOnly: !local || walletReadOnly(origin, process.env.WALLET_READ_ONLY) },
  )
}
export { route as GET, route as POST, route as HEAD, route as OPTIONS }
