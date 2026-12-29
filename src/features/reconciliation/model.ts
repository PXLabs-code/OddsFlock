import { MAX_UINT256 } from './amount'
// Raw observations have their own identities. One JournalEntry can consume
// many transfer logs. A decoded OrderFilled is evidence, not a second debit.
export const version = 'ledger-v1'
export const statuses = [
  'VERIFIED',
  'BOUNDED',
  'ESTIMATED',
  'OFFICIAL_ONLY',
  'INCOMPLETE',
  'CONFLICT',
  'INVALID',
  'PENDING',
  'STALE',
] as const
export type Status = (typeof statuses)[number]
export const kinds = [
  'BUY',
  'SELL',
  'DEPOSIT',
  'WITHDRAW',
  'CASH_IN',
  'CASH_OUT',
  'POSITION_IN',
  'POSITION_OUT',
  'SPLIT',
  'MERGE',
  'CONVERSION',
  'DIRECTIONAL_MERGE',
  'DIRECTIONAL_SPLIT',
  'THRESHOLD_COMPOSE',
  'THRESHOLD_DECOMPOSE',
  'REDEEM',
  'SETTLEMENT',
  'FEE',
  'TRADING_COST',
  'FEE_REFUND',
  'MAKER_REBATE',
  'TAKER_REBATE',
  'LIQUIDITY_REWARD',
  'REFERRAL_REWARD',
  'INTEREST',
  'AIRDROP',
  'OTHER_INCOME',
  'COLLATERAL_MIGRATION',
  'CONTRACT_MIGRATION',
  'UNKNOWN',
] as const
export type Kind = (typeof kinds)[number]
export type Period = 'day' | 'week' | 'month' | 'all'
export type Block = { number: number; hash: string; at: number }
export type Anchor = Block & { nextAt: number; evidence: string }
export type Order = {
  orderHash: string
  maker: string
  taker: string
  side: 'BUY' | 'SELL'
  token: string
  quantity: string
  gross: string
  fee: string
  logIndex: number
  fillIndex: number
  contract: string
  feeAsset: string
}
export type RawMovement = {
  logIndex: number
  subIndex: number
  contract: string
  from: string
  to: string
  asset: string
  quantity: string
}
export type Leg = { asset: string; delta: string }
export type Entry = {
  index: number
  type: Kind
  evidence: string
  // Cash legs include actual fees. fee is a nonnegative memo of the part
  // already paid, used to separate fees from gross performance.
  legs: Leg[]
  fee: string
  counterparty?: string
  token?: string
  condition?: string
  outcome?: number
  market?: string
  price?: string
  orderLog?: number
  aggregate?: boolean
  transfer?: {
    classification: 'external' | 'internal' | 'consideration' | 'unknown'
    fairValue?: string
    fairAt?: number
    fairEvidence?: string
    paid?: string
    platformCost?: string
    sourceCost?: string
    carriedCost?: string
    ownershipEvidence?: string
  }
}
export type Receipt = {
  block: Block
  tx: string
  transactionIndex: number
  evidence: string
  transfers: RawMovement[]
  orders: Order[]
  entries: Entry[]
}
export type LotOrigin = { tx: string; index: number; kind: Kind; orderLog?: number }
export type Lot = {
  quantity: string
  cost: string | null
  acquiredAt: number
  evidence: string
  origin?: LotOrigin
  originalQuantity?: string
  originalCost?: string | null
  fee?: string
}
export type Balance = { asset: string; quantity: string; lots?: Lot[]; averageCost?: string }
export type Snapshot = {
  block: Anchor
  balances: Balance[]
  otherAssets: string
  liabilities: string
  // Inventory must be discovered before the opening boundary, even when
  // every position happens to be inactive during the audit interval.
  inventoryEvidence?: string
}
export type Resolution = {
  block: Block
  numerator: string
  denominator: string
  evidence: string
}
export type Quote = {
  at: number
  bucketEnd: number
  granularity: number
  last?: string
  bid?: string
  ask?: string
  liquidity: string
  method: 'mid' | 'last' | 'bid'
  source: string
  evidence: string
}
export type Mark = {
  token: string
  resolutions?: Resolution[]
  quotes?: Quote[]
  // Optional contract-supported bounds are prices, never inferred defaults.
  bound?: { at: number; low: string; high: string; evidence: string }
  estimate?: {
    at: number
    price: string
    low: string
    high: string
    method: string
    source: string
    assumption: string
    evidence: string
  }
  missing?: string
}
export type Exclusive = {
  tokens: string[]
  at: number
  exhaustive: boolean
  // Separate contract evidence that every possible payout is an integer
  // multiple of 10^-6. Exhaustivity alone cannot prove this.
  gridEvidence?: string
  evidence: string
}
export type OfficialComparison = {
  field:
    | 'leaderboard'
    | 'user-pnl'
    | 'realized_pnl'
    | 'unrealized_pnl'
    | 'economic_pnl'
    | 'trade_pnl'
    | 'position_pnl'
    | 'wallet_income'
  value: string
  wallet: string
  start: number
  end: number
  openingBlock?: number
  closingBlock?: number
  scope: 'account' | 'trading' | 'unknown'
  subject?: 'single-wallet' | 'person' | 'unknown'
  scopeEvidence?: string
  unrealized: boolean | null
  rewards: boolean | null
  fees: boolean | null
  externalIn: boolean | null
  externalOut: boolean | null
  evidence: string
}
export type BuyObservation = {
  tx: string
  token: string
  side: 'BUY' | 'SELL'
  at: number
  quantity: string
  amount: string | null
  price: string
  condition: string
}
export type Audit = {
  chainId: 137
  wallet: string
  period: Period
  start: number
  end: number
  opening: Snapshot
  closing: Snapshot
  receipts: Receipt[]
  marks: Mark[]
  groups: Exclusive[]
  official: OfficialComparison[]
  activity: BuyObservation[]
  eventMap?: { token: string; event: string; condition: string; evidence: string }[]
  // Only the offline verifier resolves these references to source artifacts.
  evidence: Partial<
    Record<
      | 'history'
      | 'pagination'
      | 'contracts'
      | 'finality'
      | 'independent'
      | 'fees'
      | 'transfers'
      | 'cashParity'
      | 'activity',
      string
    >
  >
}
export const currencies = ['pUSD', 'USDC', 'USDC.e'] as const
export const isCash = (a: string) => currencies.some((currency) => currency === a)
export const isToken = (id: string) =>
  typeof id === 'string' && /^[1-9]\d{0,77}$/.test(id) && BigInt(id) <= MAX_UINT256
export const movementKey = (chain: number, tx: string, m: Pick<RawMovement, 'logIndex' | 'subIndex'>) =>
  [chain, tx, m.logIndex, m.subIndex].join(':')
