// Shared by the browser and the SIWE verifier. Never allow a mainnet fallback.
export const networks = {
  84538453: {
    name: 'Base Vibenet',
    rpc: 'https://rpc.vibes.base.org',
    explorer: 'https://chain.base.org/vibenet/explorer',
  },
  31337: { name: 'Anvil', rpc: 'http://127.0.0.1:8545', explorer: '' },
} as const
export type NetworkId = keyof typeof networks
export const defaultChain = 84538453 as const
export function allowedChain(id: number, origin: string): id is NetworkId {
  if (id === defaultChain) return true
  if (id !== 31337) return false
  try {
    const url = new URL(origin)
    return (
      ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) &&
      (url.protocol === 'http:' || url.protocol === 'https:')
    )
  } catch {
    return false
  }
}
