import type { Address, Hex, Hash } from 'viem'
import type { Order } from '../agents/protocol'
import type { identity } from './config'
export type V3Base = ReturnType<typeof identity>
export type V3Block = { height: string; hash: Hash; time: number }
export type Header = V3Base & { block: V3Block }
export type V3Side = 'YES' | 'NO'
export type V3Status = 'open' | 'closed' | 'resolved' | 'void'
export type V3Order = Order
export type V3Intent =
  | (V3Order & { from: string; expectedMicro: string; limitMicro: string; expectedNonce: string })
  | { from: string; action: 'faucet' }
  | { from: string; action: 'claim' | 'voidMarket'; marketId: number }
  | { from: string; action: 'settle'; marketId: number; proof: Hex }
export type V3Inputs = {
  markets: { marketId?: number; asset?: string; status?: V3Status }
  quote: V3Order
  portfolio: { from: string; marketId?: number }
  prepare: V3Intent
  receipt: { hash: string }
  contract: Record<string, never>
  oracle: { marketId: number }
  recheck: { marketId: number }
}
export type V3Key = keyof V3Inputs
export type V3Market = {
  marketId: number
  asset: string
  targetE8: string
  closesAt: number
  yesBps: number
  noBps: number
  yesReserveMicro: string
  noReserveMicro: string
  volumeMicro: string
  collateralMicro: string
  result: V3Side | 'VOID' | null
  status: V3Status
  priceE8: string
  observedAt: number
  proofHash: Hash
  sourceMarketId: number
  candleEndsAt: number
  submitBefore: number
  question: string
}
export type V3Book = Header & { markets: V3Market[]; count: number; totalCollateralMicro: string }
export type V3Position = {
  marketId: number
  yes: string
  no: string
  claimed: boolean
  payoutMicro: string
}
export type V3Portfolio = Header & {
  from: Address
  nonce: string
  balanceMicro: string
  gasBalanceWei: string
  faucetClaimed: boolean
  positions: V3Position[]
}
export type V3Quote = Header &
  V3Order & {
    amountMicro: string
    yesReserveMicro: string
    noReserveMicro: string
    beforeYesBps: number
    afterYesBps: number
    closesAt: number
    deadline: number
    winningMicro: string
  }
export type V3Transaction = { from: Address; to: Address; chainId: number; data: Hex; value: '0x0' }
export type V3Plan = Header & {
  transaction: V3Transaction
  inputHash: Hash
  simulationResult: string
  broadcast: false
  deadline: number
  gasUnits: string
  gasPriceWei: string
  feeWei: string
  quote?: V3Quote
}
export type V3Receipt = Header & {
  hash: Hash
  inputHash: Hash
  from: Address
  action: V3Intent['action']
  status: 'confirmed' | 'failed'
  marketId?: number
  side?: V3Side
  shares?: string
  amountMicro?: string
  nonce?: string
  priceE8?: string
  observedAt?: number
  result?: 'YES' | 'NO' | 'VOID'
  sourceMarketId?: number
  proofHash?: Hash
  proof?: Hex
  burnedMicro?: string
  inclusion: V3Block
  confirmations: string
  gasPaidWei: string
}
export type V3Evidence = Header & {
  marketId: number
  asset: string
  closesAt: number
  candleEndsAt: number
  submitBefore: number
  state: 'scheduled' | 'waiting' | 'unavailable' | 'ready' | 'shared' | 'voidable' | 'resolved' | 'void'
  sources: { name: string; url: string; priceE8?: string }[]
  priceE8?: string
  proof?: Hex
  proofHash?: Hash
  sourceMarketId?: number
}
export type V3Recheck = Header & {
  marketId: number
  asset: string
  targetE8: string
  closesAt: number
  observedAt: number
  checkedAt: number
  sourceMarketId: number
  proofHash: Hash
  proof: Hex
  status: 'match' | 'revised'
  priceE8: string
  recheckedPriceE8: string
  deltaE8: string
  medianChanged: boolean
  result: V3Side
  recheckedResult: V3Side
  resultChanged: boolean
  sources: {
    name: string
    url: string
    priceE8: string
    recheckedPriceE8: string
    deltaE8: string
    changed: boolean
  }[]
}
export type V3Info = V3Base & {
  rpc: string
  blockNumber: string
  abi: readonly unknown[]
  oracleAbi: readonly unknown[]
  sources: readonly string[]
  version: string
}
export type V3Results = {
  markets: V3Book
  portfolio: V3Portfolio
  prepare: V3Plan
  quote: V3Quote
  receipt: V3Receipt
  oracle: V3Evidence
  recheck: V3Recheck
  contract: V3Info
}
