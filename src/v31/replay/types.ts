/** Isolated, internal strategy workload. All monetary values are test pxUSDC
 * micro-units as decimal strings. All rates are integers with explicit scales. */
export type ReplaySummary = {
  scope: 'internal'
  chainId: 31337
  createdAt: string
  elapsedMs: number
  wallets: number
  markets: number
  observations: number
  buys: number
  sells: number
  trades: number
  claims: number
  settled: number
  faucets: number
  deployments: number
  signedTransactions: number
  initialPerWalletMicro: string
  volumeMicro: string
  collateralAfterClaimsMicro: string
  sha256: string
}
export type ReplayMarket = {
  index: number
  contract: string
  marketId: number
  asset: string
  targetE8: string
  openingE8: string
  closesAt: number
  observedAt: number
  priceE8: string
  result: 'YES' | 'NO'
  proofHash: string
  sourceMarketId: number
  settleHash: string
}
export type ReplayAgent = {
  id: string
  name: string
  family: string
  address: string
  rank: number
  samples: number
  wins: number
  winRateBps: number
  brierE8: number
  profitMicro: string
  returnBps: number
  maxDrawdownBps: number
  volumeMicro: string
  trades: number
}
export type ReplayPrediction = {
  /** Offset into replayMarkets. The on-chain marketId is scoped to its contract. */
  index: number
  yesBps: number
  side: 'YES' | 'NO'
  profitMicro: string
  buyHash: string
  sellHash: string
  claimHash: string
}
export type ReplayAgentDetail = ReplayAgent & {
  predictions: ReplayPrediction[]
  /** Cumulative realized P&L in claim order, starting at zero. */
  curveMicro: string[]
}
export type ReplayBoard = {
  summary: ReplaySummary
  markets: ReplayMarket[]
  agents: ReplayAgent[]
}
export type ReplayDetails = Record<string, Pick<ReplayAgentDetail, 'predictions' | 'curveMicro'>>
