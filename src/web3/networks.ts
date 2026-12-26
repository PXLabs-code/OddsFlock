// Shared by the browser and the SIWE verifier. Never allow a mainnet fallback.
export const networks = {
  42431: {
    name: 'Tempo Moderato',
    rpc: 'https://rpc.moderato.tempo.xyz',
    explorer: 'https://explore.testnet.tempo.xyz',
  },
  84532: {
    name: 'Base Sepolia',
    rpc: 'https://sepolia.base.org',
    explorer: 'https://sepolia.basescan.org',
  },
  11155111: {
    name: 'Sepolia',
    rpc: 'https://ethereum-sepolia-rpc.publicnode.com',
    explorer: 'https://sepolia.etherscan.io',
  },
  31337: { name: 'Anvil', rpc: 'http://127.0.0.1:8545', explorer: '' },
} as const
export type NetworkId = keyof typeof networks
export const defaultChain: NetworkId = 42431
export function allowedChain(id: number, origin: string): id is NetworkId {
  if (id === 84532 || id === 11155111 || id === 42431) return true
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
