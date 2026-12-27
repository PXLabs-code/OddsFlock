import { localDatabase } from '@/web3/auth/local'
import { forbidden, serveWallet, unavailable } from '@/web3/auth/server'
import type { WalletDatabase } from '@/web3/auth/store'
import { walletReadOnly } from '@/web3/wallet-policy'

// Next dev recompiles routes as users navigate. Keep the same in-memory
// database until the dev process exits, without sharing it in production.
type LocalScope = { __oddsflockWalletLocalV1?: WalletDatabase }
const local = process.env.NODE_ENV === 'development' ? (globalThis as LocalScope) : ({} as LocalScope)

// Next.js dev/start only. Never fall back to per-instance sessions on a public host.
// A static export has no POST handler and uses the separate D1-backed Worker adapter.
export async function POST(request: Request) {
  try {
    const origin = request.headers.get('origin')
    if (!origin || walletReadOnly(origin)) return forbidden()
    const url = new URL(origin)
    const target = new URL(request.url)
    if (
      walletReadOnly(target.origin) ||
      url.protocol !== target.protocol ||
      url.port !== target.port ||
      url.host !== request.headers.get('host')
    )
      return forbidden()
    local.__oddsflockWalletLocalV1 ??= localDatabase()
    return serveWallet(
      request,
      url,
      local.__oddsflockWalletLocalV1,
      'loopback',
      Date.now,
      walletReadOnly(url.origin, process.env.WALLET_READ_ONLY),
    )
  } catch {
    return unavailable()
  }
}
