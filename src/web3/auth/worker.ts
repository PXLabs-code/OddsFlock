import { forbidden, serveWallet, unavailable } from './server'
import type { WalletDatabase } from './store'

export type WalletEnvironment = {
  DB: WalletDatabase
  WALLET_ORIGIN: string
  WALLET_READ_ONLY?: boolean
}

/** Route only POST /api/wallet/ to this function, before serving static assets. */
export async function handleWallet(request: Request, env: WalletEnvironment) {
  try {
    if (!env.DB || !env.WALLET_ORIGIN) return unavailable()
    const url = new URL(env.WALLET_ORIGIN)
    if (url.protocol !== 'https:' || url.origin !== env.WALLET_ORIGIN) return unavailable()
    if (new URL(request.url).origin !== url.origin) return forbidden()
    // Cloudflare replaces CF-Connecting-IP. Never trust client-supplied X-Forwarded-For.
    const peer = request.headers.get('CF-Connecting-IP') || 'shared'
    // Missing or malformed deployment policy must never enable sign-in.
    return serveWallet(request, url, env.DB, peer, Date.now, env.WALLET_READ_ONLY !== false)
  } catch {
    return unavailable()
  }
}
