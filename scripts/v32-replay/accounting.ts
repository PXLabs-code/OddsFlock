import assert from 'node:assert/strict'
import { parseObservation, reporterDelay } from '../../src/v3/oracle'
import { oracleClose } from '../../tests/v3-oracle-fixture'
import { closesAt, seed, settleTime, unit } from '../v31-replay/plan'
import { sha256 } from '../v31-replay/archive'
import type { Plan } from './plan'

export const stable = (data: unknown) =>
  JSON.stringify(data, (_, value) => (typeof value === 'bigint' ? String(value) : value))

// This second pass can run independently as an offline consistency check.
// It is called after the accelerated exchange has stopped accepting orders.
export function accounting(p: Plan) {
  const assets = new Set<string>()
  let volume = 0n,
    cost = 0n,
    proceeds = 0n,
    claimed = 0n,
    burned = 0n
  let first = 0,
    bought = 0,
    sold = 0,
    claims = 0,
    yes = 0,
    no = 0
  const books = p.groups.map(({ users, markets }) => {
    const balance = Array<bigint>(p.agents).fill(0n)
    const nonce = Array<bigint>(p.agents).fill(0n)
    for (const user of users) balance[user] = seed
    const source = new Map<string, bigint>()
    const records = markets.map((market) => {
      const { id, asset, definition, orders, held, pool } = market
      const sample = parseObservation(
        oracleClose.find((m) => m.asset === asset && m.closesAt === closesAt),
      )
      assert(sample.observedAt + reporterDelay <= settleTime)
      assets.add(asset)
      if (!source.has(asset)) {
        source.set(asset, id)
        first++
      }
      const price = BigInt(sample.priceE8)
      const result = price >= definition.target ? 1n : 2n
      if (result === 1n) yes++
      else no++
      const destroyed = result === 1n ? pool.yesReserve : pool.noReserve
      burned += destroyed
      for (const order of orders) {
        assert(users.includes(order.user))
        assert.equal(order.nonce, nonce[order.user]++)
        if (order.isBuy) {
          cost += order.amount
          bought++
        } else {
          proceeds += order.amount
          sold++
        }
        balance[order.user] += order.isBuy ? -order.amount : order.amount
        assert(balance[order.user] >= 0n)
      }
      volume += pool.volume
      const holdings = held.map((h) => {
        const payout = h.yes === (result === 1n) ? h.shares * unit : 0n
        claimed += payout
        balance[h.user] += payout
        claims++
        return { ...h, payout }
      })
      const debt = holdings.reduce((n, h) => n + h.payout, 0n)
      assert.equal(pool.collateral, destroyed + debt)
      return {
        sample,
        price,
        result,
        sourceMarketId: source.get(asset)!,
        observedAt: BigInt(sample.observedAt),
        destroyed,
        holdings,
      }
    })
    return { balance, nonce, records }
  })
  const outstanding = books.reduce((n, b) => n + b.balance.reduce((x, y) => x + y, 0n), 0n)
  const issued = BigInt(p.count + p.faucets) * seed
  assert.equal(issued - burned, outstanding)
  assert.equal(outstanding, BigInt(p.faucets) * seed - cost + proceeds + claimed)
  assert.equal(cost + proceeds, volume)
  assert.equal(yes + no, p.count)
  assert.equal(bought, sold)
  assert.equal(bought, claims)
  assert.equal(bought + sold, p.trades)
  const metrics = {
    markets: p.count,
    contracts: p.groups.length,
    agents: p.agents,
    ordersPerAgent: p.ordersPerAgent,
    observations: assets.size,
    first,
    shared: p.count - first,
    deployments: p.deployments,
    faucets: p.faucets,
    buys: bought,
    sells: sold,
    trades: p.trades,
    claims,
    settled: p.count,
    yes,
    no,
    signed: p.beforeClose + p.count + claims,
    issuedMicro: String(issued),
    burnedMicro: String(burned),
    circulatingMicro: String(outstanding),
    costMicro: String(cost),
    proceedsMicro: String(proceeds),
    payoutMicro: String(claimed),
    volumeMicro: String(volume),
  }
  return { books, metrics, ledgerSha256: sha256(stable({ p, books, metrics })) }
}
export type Accounts = ReturnType<typeof accounting>
