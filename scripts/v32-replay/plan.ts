// The accelerated standard lane uses the exact pinned V3 bytecode. It never
// imports a Vibenet deployment, a price API, a wallet or a fast-market address.
import assert from 'node:assert/strict'
import { encodeDeployData, getContractAddress, stringToHex, type Address } from 'viem'
import { abi, oracleAbi, oracleRuntimeHash, runtimeHash } from '../../src/v3/contract'
import type { V3Network } from '../../src/v3/config'
import { parseObservation, type Observation } from '../../src/v3/oracle'
import { curveQuote } from '../../src/eth/pricing'
import { oracleOpen } from '../../tests/v3-oracle-fixture'
import { localChainId, localOnly } from '../../tests/v3-harness/anvil'
import { bytecode, oracleBytecode } from '../v3-bytecode'
import { emptyPool, odds, checkPrice } from '../v31-replay/amm'
import { perPoolBudget, predict, trim, type Pick } from '../v31-replay/policy'
import { genesis, closesAt, unit } from '../v31-replay/plan'

export type Mode = 'smoke' | 'full'
export type Order = {
  user: number
  isBuy: boolean
  yes: boolean
  shares: bigint
  amount: bigint
  nonce: bigint
}
export type Holding = { user: number; yes: boolean; shares: bigint }
type Listing = {
  asset: Observation['asset']
  id: bigint
  definition: { asset: ReturnType<typeof stringToHex>; target: bigint; closesAt: bigint }
  orders: Order[]
  held: Holding[]
  pool: ReturnType<typeof emptyPool>
}

export function tradePlan(mode: Mode) {
  assert(mode === 'smoke' || mode === 'full')
  const full = mode === 'full'
  const agents = full ? 50 : 10
  const width = full ? 50 : 4
  const strikes = full ? 125 : 4
  const observations = oracleOpen.map(parseObservation).slice(0, full ? 8 : 2)
  const terms = observations.flatMap((open) => {
    assert(open.observedAt < genesis)
    return Array.from({ length: strikes }, (_, i) => {
      const bps = 10000 + (full ? 10 : 35) * (i - Math.floor(strikes / 2))
      const target = (BigInt(open.priceE8) * BigInt(bps)) / 10000n
      return { open, target }
    })
  })
  const count = terms.length
  assert.equal(new Set(terms.map(({ open, target }) => open.asset + '/' + target)).size, count)
  assert.equal(count % width, 0)
  const ordersPerAgent = (10 * count) / agents
  const activity = Array<number>(agents).fill(0)
  const groups = Array.from({ length: count / width }, (_, index) => {
    const users = Array.from({ length: 10 }, (_, slot) => (10 * index + slot) % agents)
    const nonce = Array<bigint>(agents).fill(0n)
    const gross = Array<bigint>(agents).fill(0n)
    const markets = terms
      .slice(index * width, (index + 1) * width)
      .map(({ open, target }, offset): Listing => {
        const pool = emptyPool()
        const orders: Order[] = []
        const held: Holding[] = []
        // Five distinct families in each market. Alternate wallet halves and
        // reverse selling order. Strategy input ends at the opening candle.
        const buyers = Array.from({ length: 5 }, (_, j) => users[((j + offset) % 5) + 5 * (offset % 2)])
        const picks = new Map<number, Pick>()
        for (const isBuy of [true, false])
          for (const user of isBuy ? buyers : [...buyers].reverse()) {
            const pick = isBuy ? predict(user, open, target, odds(pool)) : picks.get(user)!
            const yes = pick.side === 'YES'
            const shares = isBuy ? pick.shares : trim(user, pick, odds(pool))
            const amount = curveQuote(pool, yes, isBuy, BigInt(shares), unit)
            assert(amount)
            checkPrice(pool, yes, isBuy, shares, amount)
            orders.push({ user, isBuy, yes, shares: BigInt(shares), amount, nonce: nonce[user]++ })
            activity[user]++
            if (isBuy) {
              assert(!picks.has(user))
              picks.set(user, pick)
              gross[user] += amount
              assert(gross[user] <= perPoolBudget)
            } else {
              assert(shares < pick.shares)
              held.push({ user, yes, shares: BigInt(pick.shares - shares) })
            }
          }
        assert.equal(picks.size, 5)
        for (const yes of [true, false]) {
          const outstanding = held.reduce((n, h) => n + (yes === h.yes ? h.shares : 0n), 0n)
          assert.equal(pool.collateral, (yes ? pool.yesReserve : pool.noReserve) + outstanding * unit)
        }
        const definition = {
          asset: stringToHex(open.asset, { size: 32 }),
          target,
          closesAt: BigInt(closesAt),
        }
        return { id: BigInt(offset + 1), asset: open.asset, definition, orders, held, pool }
      })
    return { users, markets }
  })
  assert(activity.every((n) => n === ordersPerAgent))
  const deployments = 1 + groups.length
  const faucets = groups.length * 10
  const trades = ordersPerAgent * agents
  const beforeClose = deployments + faucets + trades
  assert(genesis + beforeClose + 90 < closesAt)
  return { mode, agents, groups, count, deployments, faucets, trades, beforeClose, ordersPerAgent }
}
export type Plan = ReturnType<typeof tradePlan>
export function deployPlan(plan: Plan, from: Address, signer: Address, rpc: string) {
  localOnly(rpc)
  const oracle = getContractAddress({ from, nonce: 0n })
  const networks: V3Network[] = plan.groups.map((_, i) => ({
    chainId: localChainId,
    address: getContractAddress({ from, nonce: BigInt(i + 1) }),
    oracle,
    signer,
    rpc,
    block: BigInt(i + 2),
    runtimeHash,
    oracleHash: oracleRuntimeHash,
  }))
  const createOracle = encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] })
  const createMarkets = plan.groups.map(({ markets }) =>
    encodeDeployData({
      abi,
      bytecode,
      args: [oracle, oracleRuntimeHash, markets.map((m) => m.definition)],
    }),
  )
  return { networks, oracle, createOracle, createMarkets }
}
