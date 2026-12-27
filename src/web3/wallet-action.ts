import type { Provider } from './client'
import { riskWarning } from './login-diagnostics'
import { blockWallet, walletBlocked } from './wallet-policy'

// Business signatures have different permissions and no local timeout or
// automatic retry. Check the stop again at the last synchronous boundary,
// even when a caller still holds a provider from a previous render.
export async function requestWalletAction(
  provider: Provider,
  input: { method: 'eth_sendTransaction' | 'eth_signTypedData_v4'; params: unknown[] },
) {
  if (walletBlocked()) throw Error('readOnly')
  try {
    const result = await provider.request(input)
    // Some wrappers resolve an RPC error envelope instead of rejecting it.
    if (riskWarning(result)) {
      blockWallet()
      throw Error('readOnly')
    }
    return result
  } catch (error) {
    if (riskWarning(error)) {
      blockWallet()
      throw Error('readOnly')
    }
    throw error
  }
}
