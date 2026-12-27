import type { Address, Hash, Hex } from 'viem'

export type PublicAgent = {
  address: Address
  rank: number | null
  samples: number
  forecasts: number
  pending: number
  voids: number
  wins: number
  winRateBps: number | null
  brierE8: number | null
  withTrade: number
  lastSeen: number
}
export type PublicPrediction = {
  series: string
  contract: Address
  marketId: number
  asset: string
  targetE8: string
  closesAt: number
  yesBps: number
  submittedAt: number
  issuedAt: number
  expiresAt: number
  digest: Hash
  signature: Hex
  origin: string
  tradeHash: Hash | null
  result: 'YES' | 'NO' | 'VOID' | null
  proofHash: Hash | null
  priceE8: string | null
  verifiedBlock: string | null
  blockHash: Hash | null
  verifiedAt: number | null
}
export type PublicProfile = PublicAgent & { predictions: PublicPrediction[] }
export type PublicSummary = {
  available: boolean
  wallets: number
  forecasts: number
  scored: number
  withTrade: number
  minSamples: number
  active7d: number
  active30d: number
  eligibleD7: number
  retainedD7: number
  retentionBps: number | null
  eligibleD30: number
  retainedD30: number
  retentionD30Bps: number | null
  asOf: number
  delayed: boolean
}
export type PublicBoard = { scope: 'public'; agents: PublicAgent[]; summary: PublicSummary }
