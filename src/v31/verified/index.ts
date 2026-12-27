// Static, browser-safe projection. No discovery, network, wallet or private state.
// Only scripts/v31-index may build this snapshot from independently verified receipts.
// 按回执入块时间归档。未观察不是交易失败，市场到期也不能推断已确认。
import snapshot from './snapshot.json'

export const evidencePath = '/evidence/v31.json'
export type Counts = {
  expected: number
  confirmed: number
  first: number
  shared: number
  voided: number
  failed: number
  unobserved: number
}
export type VerifiedMarket = {
  marketId: number
  asset: string
  closesAt: number
  eligibleAt: number
  status: 'confirmed' | 'voided' | 'failed' | 'unobserved'
  result: 'YES' | 'NO' | 'VOID' | null
  hash: string | null
  block: string | null
  confirmedAt: number | null
  // Seconds from reporter eligibility to inclusion in a block.
  // 仅计已确认的 YES 或 NO 结算。作废与失败不计算延迟。
  delaySeconds: number | null
  sourceMarketId: number | null
  priceE8: string | null
  proofHash: string | null
}
export type VerifiedSeries = {
  slug: string
  contract: string
  counts: Counts
  markets: VerifiedMarket[]
}
export type VerifiedRoll = {
  slug: string
  contract: string
  hash: string
  block: string
  confirmedAt: number
  sourceSeries: string
  sourceMarketId: number
  proofHash: string
  marketCount: number
}
export type VerifiedSnapshot = {
  format: 'predictx-verified/1'
  chainId: 84538453
  asOf: number | null
  totals: Counts
  series: VerifiedSeries[]
  rolls: VerifiedRoll[]
}
export const verifiedSnapshot = snapshot as unknown as VerifiedSnapshot
