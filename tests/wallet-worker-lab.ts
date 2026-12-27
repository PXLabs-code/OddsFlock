import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { walletReadOnly } from '../src/web3/wallet-policy'

// Test only. Use the packaged code and its actual security checks. The only
// substitution is its canonical origin, pinned to an isolated loopback host.
export async function localWorkerSource(origin: string) {
  assert(!walletReadOnly(origin) && new URL(origin).hostname === '127.0.0.1')
  const source = await readFile('dist/server/index.js', 'utf8')
  const pins = source.match(/WALLET_ORIGIN:"https:\/\/[^"]+"/g)
  assert(pins?.length === 1, 'Expected one fixed HTTPS origin in the compiled Worker')
  return source.replace(pins[0], 'WALLET_ORIGIN:' + JSON.stringify(origin))
}
