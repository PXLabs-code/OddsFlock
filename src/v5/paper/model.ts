// Local paper ledger v1. All times are integer UTC seconds. Prices, shares
// and virtual dollars use 10^-6 units. There is no real account or order.
export const paperVersion = 'public-print-v1' as const
export const paperLimits = {
  lagSeconds: 90,
  sliceSeconds: 3600,
  quoteWindow: 300,
  markAge: 900,
  participationBps: 1000,
  markets: 120,
  marketBatches: 16,
  maxOpen: 12,
  maxSignals: 2000,
} as const

export type PaperRules = {
  capitalMicro: number
  copyBps: number
  marketCapBps: number
  delaySeconds: number
  slippageBps: number
  feeBps: number
}

export const defaults: PaperRules = {
  capitalMicro: 1000_000000,
  copyBps: 1000,
  marketCapBps: 2000,
  delaySeconds: 60,
  slippageBps: 100,
  feeBps: 50,
}

export function validRules(value: PaperRules) {
  const between = (n: number, min: number, max: number) => Number.isSafeInteger(n) && n >= min && n <= max
  return (
    between(value.capitalMicro, 10_000000, 100_000_000000) &&
    between(value.copyBps, 1, 10000) &&
    between(value.marketCapBps, 100, 10000) &&
    between(value.delaySeconds, 15, 600) &&
    between(value.slippageBps, 0, 1000) &&
    between(value.feeBps, 0, 1000)
  )
}

export type Instrument = {
  token: string
  condition: string
  title: string
  outcome: string
}
export type Side = 'BUY' | 'SELL'
export type PaperSignal = Instrument & {
  at: number
  side: Side | 'MIXED'
  priceMicro: number
  sizeMicro: number
  legs: number
}
export type Print = {
  token: string
  at: number
  side: Side
  priceMicro: number
  sizeMicro: number
}
export type TapeFailure = 'read_failed' | 'page_limit' | 'market_limit'
export type MarketTape = {
  condition: string
  failure?: TapeFailure
  prints: Print[]
}
export type PaperFrame = {
  from: number
  through: number
  duplicates: number
  signals: PaperSignal[]
  markets: MarketTape[]
}

export type Reason =
  | TapeFailure
  | 'unsupported_condition'
  | 'mixed'
  | 'too_small'
  | 'expired'
  | 'out_of_range'
  | 'no_inventory'
  | 'no_cash'
  | 'market_cap'
  | 'position_limit'
  | 'volume_limit'
  | 'end_of_replay'
  | 'stopped'

export type PaperPosition = Instrument & {
  sizeMicro: number
  basisMicro: number
  lastBuyAt: number
  mark: { at: number; priceMicro: number; netMicro: number } | null
}
export type PaperLedger = {
  cursor: number
  cashMicro: number
  realizedMicro: number
  feesMicro: number
  volumeMicro: number
  positions: PaperPosition[]
  pending: PaperSignal[]
  signals: number
  fills: number
  partial: number
  skipped: number
  duplicates: number
  equityMicro: number | null
  returnBps: number | null
  peakMicro: number
  drawdownBps: number | null
  unpricedSteps: number
}
export type JournalEntry = {
  signal: PaperSignal
  at: number
  reference: Pick<Print, 'priceMicro' | 'at' | 'sizeMicro'> | null
  requestedMicro: number
  sizeMicro: number
  priceMicro: number | null
  grossMicro: number
  feeMicro: number
  realizedMicro: number
  cashAfterMicro: number
  status: 'filled' | 'partial' | 'skipped'
  reason: Reason | null
}
export type Checkpoint = {
  through: number
  signals: number
  fills: number
  skipped: number
  pending: number
  marketGaps: number
  cashMicro: number
  equityMicro: number | null
  realizedMicro: number
  feesMicro: number
}
export type PaperStep = { ledger: PaperLedger; entries: JournalEntry[]; point: Checkpoint }
