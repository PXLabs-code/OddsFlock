import assert from 'node:assert/strict'
import { getAddress, getContractAddress, zeroAddress, type Address } from 'viem'
import type {
  DelegateIntent,
  DelegatePlan,
  DelegatePolicy,
  DelegateReceipt,
  V3Order,
} from '../../packages/agent-client/delegate'
import { seriesBySlug } from '../../src/v31/series/registry'
import { pins } from '../../src/v31/series/pins'
import type { RecordTx } from '../v31-launch/plan'

export const slug = 'btc-hour-a'
export const id = 3
export const cutoff = 1798365600
export const firstCheck = cutoff + 660
export const stopAt = cutoff + 7200
export const file = 'docs/evidence/v31-wallet-btc-hour-a.json'
export const launchFlag = '--run-vibenet-wallet-drill'
export const metadata = {
  version: 1,
  chainId: 84538453,
  slug,
  marketId: id,
  asset: 'BTC',
  targetE8: '4920370000000',
  closesAt: cutoff,
  markets: '0xdbAFc2BA8c122E0526CeB94221c209047806C190',
  factory: '0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292',
  currency: 'pxUSDC',
  testnet: true,
  side: 'YES',
  buy: 8,
  sell: 3,
  held: 5,
} as const
export function marketSeries() {
  const selected = seriesBySlug(slug),
    pin = pins.find((p) => p.slug === slug)
  assert(
    selected &&
      pin &&
      selected.net.chainId === metadata.chainId &&
      selected.net.address === metadata.markets,
  )
  assert(
    pin.factory === metadata.factory &&
      pin.batch === 1 &&
      !pin.automatic &&
      pin.period === 3600 &&
      String(selected.net.block) === '3742194',
  )
  assert.equal(pin.termsHash, '0x8973f0f13ac88b399acd7e6c92d88327c63e51d40c3e75c02273c8f7cf536dc2')
  assert.deepEqual(selected.catalogue[id - 1], {
    asset: 'BTC',
    targetE8: metadata.targetE8,
    closesAt: cutoff,
  })
  return selected
}
export function mode(args: string[]) {
  if (!args.length) return 'read'
  assert(args.length === 1)
  if (args[0] === '--verify') return 'verify'
  assert(args[0] === launchFlag)
  return 'write'
}
export type Parties = { owner: Address; agent: Address; replacement: Address; wallet: Address }
export function parties(owner: Address, agent: Address, replacement: Address): Parties {
  const wallet = getContractAddress({ from: owner, nonce: 0n })
  const net = marketSeries().net
  const all = [owner, agent, replacement, wallet, net.address, net.oracle, net.signer, metadata.factory]
  assert(all.every((a) => a === getAddress(a) && a !== zeroAddress) && new Set(all).size === all.length)
  return { owner, agent, replacement, wallet }
}
export function mandate(agent: Address): DelegatePolicy {
  return {
    agent,
    expiresAt: cutoff,
    yesIds: [id],
    noIds: [],
    budgetMicro: '8000000',
    dailyMicro: '8000000',
    perTradeMicro: '5000000',
    maxRiskMicro: '6000000',
    maxBuyBps: 6000,
    minSellBps: 4000,
    maxSlippageBps: 100,
  }
}
export const operations = [
  'deploy',
  'faucet',
  'configure',
  'buy',
  'sell',
  'rotate',
  'revoke',
  'claim',
  'withdraw',
] as const
export type Operation = (typeof operations)[number]
const nonces = [0, 0, 0, 1, 2, 3, 4, 5, 6] as const
const accountNonces = [0, 1, 2, 0, 1, 3, 4, 5, 6] as const
export const accountNonce = (op: Operation) => accountNonces[operations.indexOf(op)]
export const usesAgent = (op: Operation) => op === 'buy' || op === 'sell'
export const trade = (op: 'buy' | 'sell'): V3Order => ({
  action: op,
  marketId: id,
  side: 'YES',
  shares: op === 'buy' ? 8 : 3,
})
export function request(op: Operation, who: Parties, total?: string): DelegateIntent {
  const n = operations.indexOf(op)
  assert(n >= 0)
  const { owner, agent, replacement, wallet } = who
  if (op === 'deploy') return { action: op, from: owner }
  const base = { from: usesAgent(op) ? agent : owner, wallet, expectedNonce: String(nonces[n]) }
  switch (op) {
    case 'faucet':
    case 'revoke':
      return { ...base, action: op }
    case 'rotate':
      return { ...base, action: op, agent: replacement }
    case 'configure':
      return { ...base, action: op, policy: mandate(agent) }
    case 'claim':
      return { ...base, action: op, marketId: id }
    case 'withdraw':
      assert(total && /^[1-9][0-9]{0,10}$/.test(total) && BigInt(total) <= 10008000000n)
      return { ...base, action: op, amountMicro: total }
    case 'buy':
    case 'sell': {
      assert(total && /^[1-9][0-9]{0,7}$/.test(total))
      const order = trade(op),
        size = BigInt(order.shares)
      assert(BigInt(total) >= 400000n * size && BigInt(total) <= 600000n * size)
      return { ...base, ...order, expectedMicro: total, limitMicro: total }
    }
  }
}

export const denials = {
  size: { after: 'sell', side: 'YES', shares: 64, nonce: '3', code: 'TRADE_LIMIT', error: 'TradeLimit' },
  side: { after: 'sell', side: 'NO', shares: 1, nonce: '3', code: 'OUT_OF_SCOPE', error: 'NotAllowed' },
  oldKey: {
    after: 'rotate',
    side: 'YES',
    shares: 1,
    nonce: '4',
    code: 'NOT_AUTHORIZED',
    error: 'AgentOnly',
  },
} as const
export type Denial = keyof typeof denials
export const checksFor = (op: Operation) =>
  (Object.keys(denials) as Denial[]).filter((k) => denials[k].after === op)
export type Refusal = {
  test: Denial
  block: string
  amountMicro: string
  sdkCode: string
  revert: string
}
export type Step = {
  intent: DelegateIntent
  plan: DelegatePlan
  record: RecordTx
  receipt: DelegateReceipt
  checks: Refusal[]
}
export type Journal = {
  edition: typeof metadata
  accounts: Parties
  steps: Step[]
  phase: 'staging' | 'holding' | 'complete' | 'timed-out'
  pending?: { operation: Operation; record?: RecordTx }
  ledger: ReturnType<typeof ledger>
}
const positive = (x: bigint) => (x > 0n ? x : 0n)
export function ledger(steps: Step[]) {
  assert(steps.length <= operations.length)
  let balance = 0n,
    spent = 0n,
    received = 0n,
    claimed = 0n,
    withdrawn = 0n,
    open = 0n,
    loss = 0n,
    ownerGas = 0n,
    agentGas = 0n
  for (const [i, step] of steps.entries()) {
    const op = operations[i],
      { receipt: r, record } = step
    assert(record.kind === op && r.action === op && r.status === 'confirmed' && r.hash === record.hash)
    const fee = BigInt(record.gasUsed) * BigInt(record.gasPrice)
    assert(fee > 0n && r.gasPaidWei === String(fee))
    if (usesAgent(op)) agentGas += fee
    else ownerGas += fee
    const amount = BigInt(r.amountMicro ?? '0')
    if (op === 'faucet') {
      assert(amount === 10000000000n)
      balance += amount
    } else if (op === 'buy') {
      assert(amount >= 3200000n && amount <= 4800000n)
      spent = amount
      open = spent
      balance -= spent
    } else if (op === 'sell') {
      assert(amount >= 1200000n && amount <= 3000000n)
      const basis = (spent * 3n) / 8n
      received = amount
      open -= basis
      loss += positive(basis - received)
      balance += received
    } else if (op === 'claim') {
      const result = step.plan.market?.result
      assert(result === 'YES' || result === 'NO')
      assert.equal(amount, result === 'YES' ? 5000000n : 0n)
      claimed = amount
      loss += positive(open - amount)
      open = 0n
      balance += amount
    } else if (op === 'withdraw') {
      assert.equal(amount, balance)
      withdrawn = amount
      balance = 0n
    } else assert.equal(r.amountMicro, undefined)
  }
  const held = steps.length < 4 ? 0 : steps.length === 4 ? 8 : 5
  assert(ownerGas <= 45000000000000000n && agentGas <= 45000000000000000n)
  return {
    walletMicro: String(balance),
    spentMicro: String(spent),
    soldMicro: String(received),
    payoutMicro: String(claimed),
    withdrawnMicro: String(withdrawn),
    openCostMicro: String(open),
    lossMicro: String(loss),
    riskMicro: String(open + loss),
    yesShares: held,
    claimed: steps.length >= 8,
    unclaimedShares: steps.length >= 8 ? 0 : held,
    ownerGasWei: String(ownerGas),
    agentGasWei: String(agentGas),
    ...(steps.length >= 8 ? { netMicro: String(received + claimed - spent) } : {}),
  }
}
