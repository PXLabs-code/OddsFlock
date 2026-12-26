import type { Address } from 'viem'
import type { NetworkId } from './networks'

// Immutable release coordinates. The frontend also checks runtimeHash at the chosen address.
export const moderato = {
  address: '0x2550E6Ef7f2EFE409Aa05BBCfb2E8afD5Fb07D59',
  chain: 42431,
  block: 50930228n,
  transaction: '0x08347f1e7bc241cf1c2a73fd93093cf3792ff5e9adddf2147a1746ed18d3ba68',
  rounds: [
    '0xe650bb293f5ca5b990ae6a914fd02fea50814457a0b68060b5f9465c98520b2a',
    '0x6038caac399e915c5376a360a8b41ed48bec8a7d2e4c6a97f886804b3c4a4f67',
    '0x7b1498c9d78ce4fa7b76665e6b11d11e92ba5aa60bbdd5e1a4e0149bb7da8352',
  ],
} as const

export const preset: Partial<Record<NetworkId, Address>> = { 42431: moderato.address }
