import type { Address, Hash, Hex } from 'viem'
import type { V3Block, V3Market, V3Order, V3Position, V3Quote } from '../../v3/types'

export type { V3Block, V3Market, V3Order, V3Position, V3Quote }
export type { V3Network } from '../../v3/config'

export type DelegatePolicy = {
  agent: Address
  expiresAt: number
  yesIds: number[]
  noIds: number[]
  budgetMicro: string
  dailyMicro: string
  perTradeMicro: string
  maxRiskMicro: string
  maxBuyBps: number
  minSellBps: number
  maxSlippageBps: number
}

export type DelegateIntent =
  | { from: Address; action: 'deploy' }
  | ({ from: Address; wallet: Address; expectedNonce: string } & (
      | { action: 'faucet' | 'revoke' }
      | { action: 'rotate'; agent: Address }
      | { action: 'configure'; policy: DelegatePolicy }
      | { action: 'withdraw'; amountMicro: string }
      | { action: 'claim'; marketId: number }
      | (V3Order & { expectedMicro: string; limitMicro: string })
    ))

type Binding = { slug: string; chainId: number; markets: Address }

export type DelegateState = Binding & {
  wallet: Address
  owner: Address
  block: V3Block
  policy: DelegatePolicy | null
  active: boolean
  nonce: string
  marketNonce: string
  spentMicro: string
  dailySpentMicro: string
  openCostMicro: string
  lossMicro: string
  riskMicro: string
  balanceMicro: string
  faucetClaimed: boolean
  positions: V3Position[]
}

export type DelegateTx = { chainId: number; from: Address; to?: Address; data: Hex; value: '0x0' }
export type DelegatePlan = Binding & {
  block: V3Block
  transaction: DelegateTx
  inputHash: Hash
  broadcast: false
  expiresAt: number
  deadline: number
  feeWei: string
  gasUnits: string
  gasPriceWei: string
  amountMicro?: string
  market?: V3Market
  quote?: V3Quote
  state?: DelegateState
}
export type DelegateReceipt = Binding & {
  wallet?: Address
  hash: Hash
  from: Address
  inputHash: Hash
  action: DelegateIntent['action']
  status: 'confirmed' | 'failed'
  inclusion: V3Block
  confirmations: string
  amountMicro?: string
  gasPaidWei: string
}
