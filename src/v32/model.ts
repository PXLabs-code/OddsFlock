// Public read models only. The fast test and historical replay have separate
// assets, time sources, signers, code hashes, and denominators.
export type Hex = `0x${string}`
export type Action =
  'oracle' | 'deploy' | 'faucet' | 'grant' | 'buy' | 'sell' | 'settle' | 'claim' | 'roll' | 'revoke'
export type FastReceipt = {
  kind: Action
  round: number
  hash: Hex
  from: Hex
  to: Hex | null
  created: Hex | null
  block: string
  blockHash: Hex
  nonce: number
  gasUsed: string
  gasPrice: string
  inputHash: Hex
  time: number
}
export type Observation = {
  asset: 'BTC' | 'ETH'
  closesAt: number
  observedAt: number
  pricesE8: [string, string, string]
  priceE8: string
  fetchedAt: number
}
export type Attestation = Observation & { proof: Hex; digest: Hex }
export type FastRound = {
  round: number
  closesAt: number
  eligibleAt: number
  openedAt: number | null
  settledAt: number | null
  claimedAt: number | null
  btcAnchorE8: string | null
  ethAnchorE8: string | null
  // Least significant bit first. 0–4 BTC, 5–9 ETH.
  agentYesMask: number
  resultYesMask: number | null
  proof: [Attestation, Attestation] | null
  payoutMicro: string | null
}
export type BalanceSheet = {
  block: string
  blockHash: Hex
  time: number
  supplyMicro: string
  liquidityMicro: string
  collateralMicro: string
  balancesMicro: string
  ownerMicro: string
  deltaMicro: string
  nonce: number
  revoked: boolean
}
export type FastReport = {
  format: 'predictx-fast/1'
  chainId: 84538453
  period: 300
  observation: 60
  delay: 30
  lead: 60
  poll: 5
  status: 'running' | 'stopped' | 'passed'
  startedAt: number
  updatedAt: number
  firstClose: number
  operator: Hex
  agent: Hex
  signer: Hex
  oracle: Hex
  market: Hex
  oracleCodeHash: Hex
  marketCodeHash: Hex
  bootstrap: [Observation, Observation]
  rounds: FastRound[]
  receipts: FastReceipt[]
  ledger: BalanceSheet | null
  // Number of successful settlements, rolls etc. must be *derived* from the receipts.
  checks: {
    blockedUnauthorized: number
    duplicateSettlements: number
    duplicateClaims: number
    duplicateTrades: number
    unauthorized: number
    failed: number
    manualInterventions: number
  }
}
export type LocalStats = {
  format: 'predictx-local/1'
  chainId: 31337
  profile: 'standard'
  mode: 'full'
  status: 'passed'
  startedAt: string
  elapsedMs: number
  tradeMs: number
  tradesPerSecond: number
  genesis: number
  closesAt: number
  settleTime: number
  markets: number
  contracts: number
  agents: number
  ordersPerAgent: number
  observations: number
  first: number
  shared: number
  deployments: number
  faucets: number
  buys: number
  sells: number
  trades: number
  claims: number
  settled: number
  yes: number
  no: number
  signed: number
  issuedMicro: string
  burnedMicro: string
  circulatingMicro: string
  costMicro: string
  proceedsMicro: string
  payoutMicro: string
  volumeMicro: string
  gasPaidWei: string
  failed: number
  residualMicro: string
  deltaMicro: string
  duplicateTrades: number
  duplicateSettlements: number
  duplicateClaims: number
  unauthorized: number
  rejected: string[]
  proof: {
    runtimeHash: Hex
    oracleRuntimeHash: Hex
    ledgerSha256: string
    receiptsSha256: string
  }
  summarySha256: string
}
export type LabReport = {
  format: 'predictx-lab/1'
  fast: FastReport | null
  local: LocalStats | null
}
export const evidencePath = '/evidence/v32.json'
export const labPath = '/api/v32/status/'
export const auditPath = '/api/v32/verify/'
export const thresholdBps = [9900, 9950, 10000, 10050, 10100] as const
export const chainId = 84538453 as const
export const firstWindow = 90
export function targetPrice(anchorE8: string, index: number) {
  const multiplier = thresholdBps[index % 5]
  return String((BigInt(anchorE8) * BigInt(multiplier)) / 10000n)
}
export type LiveCheck = {
  format: 'predictx-fast-check/1'
  market: Hex
  block: string
  time: number
  verified: boolean
  settled: number
  deltaMicro: string
}
