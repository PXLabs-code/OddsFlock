import assert from 'node:assert/strict'
import test from 'node:test'
import { getAddress } from 'viem'
import { tradePlan, deployPlan } from '../../scripts/v32-replay/plan'
import { accounting } from '../../scripts/v32-replay/accounting'
import { checkReport } from '../../scripts/v32-replay/report'
import { closesAt, genesis, settleTime } from '../../scripts/v31-replay/plan'
import { oracleClose } from '../v3-oracle-fixture'
import { reporterDelay } from '../../src/v3/oracle'
import { readFileSync } from 'node:fs'

test('full standard plan gives each strategy 200 orders with unique terms, two sides of trade and a live remainder', () => {
  const p = tradePlan('full')
  assert.equal(p.agents, 50)
  assert.equal(p.count, 1000)
  assert.equal(p.trades, 10000)
  assert.equal(p.ordersPerAgent, 200)
  const all = p.groups.flatMap((g) => g.markets)
  const terms = all.map((m) => [m.asset, m.definition.closesAt, m.definition.target].join('/'))
  assert.equal(new Set(terms).size, p.count)
  const fills = Array<number>(p.agents).fill(0)
  for (const market of all) {
    assert.equal(market.orders.length, 10)
    assert.equal(market.held.length, 5)
    assert.equal(new Set(market.held.map((h) => h.user)).size, 5)
    const bought = new Set<number>()
    const sold = new Set<number>()
    for (const o of market.orders) {
      assert(o.shares > 0n && o.amount > 0n)
      if (o.isBuy) bought.add(o.user)
      else sold.add(o.user)
      fills[o.user]++
    }
    assert.deepEqual(sold, bought)
    assert.equal(bought.size, 5)
    for (const h of market.held) {
      const orders = market.orders.filter((o) => o.user === h.user)
      assert.equal(orders.length, 2)
      assert.equal(orders[0].shares - orders[1].shares, h.shares)
      assert(h.shares > 0n && orders.every((o) => o.yes === h.yes))
    }
  }
  assert(fills.every((n) => n === p.ordersPerAgent))
  assert(genesis + p.beforeClose + 90 < closesAt)
  assert(oracleClose.every((o) => o.observedAt + reporterDelay <= settleTime))
})

test('plan forbids non-local URLs and accepts only the two defined profiles', () => {
  const p = tradePlan('smoke')
  const deployer = getAddress('0x' + '31'.repeat(20))
  const signer = getAddress('0x' + '32'.repeat(20))
  for (const rpc of [
    'http://127.0.0.1:123/a',
    'http://localhost:123',
    'https://example.invalid',
    'http://0.0.0.0:123',
  ]) {
    assert.throws(() => deployPlan(p, deployer, signer, rpc), /loopback/)
  }
  assert.throws(() => tradePlan('external' as never))
  const fixture = deployPlan(p, deployer, signer, 'http://127.0.0.1:3333')
  assert(fixture.networks.every((n) => n.chainId === 31337))
})

test('independent accounting rejects a repeated nonce, dropped exposure or incorrect debit', () => {
  const a = tradePlan('smoke')
  a.groups[0].markets[0].orders[0].nonce++
  assert.throws(() => accounting(a))
  const b = tradePlan('smoke')
  b.groups[0].markets[0].pool.collateral++
  assert.throws(() => accounting(b))
  const c = tradePlan('smoke')
  c.groups[0].markets[0].orders[0].amount++
  assert.throws(() => accounting(c))
})

test('published baseline agrees with the offline strategy ledger and rejects tampering', () => {
  const evidence = JSON.parse(readFileSync('docs/evidence/v32-local.json', 'utf8'))
  const summary = checkReport(evidence)
  assert.equal(summary.signed, 16221)
  assert.equal(summary.observations, 8)
  assert.equal(summary.first + summary.shared, summary.settled)
  assert.equal(
    summary.issuedMicro,
    (BigInt(summary.burnedMicro) + BigInt(summary.circulatingMicro)).toString(),
  )
  assert.equal(
    summary.signed,
    summary.deployments + summary.faucets + summary.trades + summary.settled + summary.claims,
  )
  for (const change of [
    { chainId: 84538453 },
    { trades: 10001 },
    { duplicateSettlements: 1 },
    { deltaMicro: '1' },
    { elapsedMs: 0 },
    { rejected: [] },
    { privateInfo: true },
    { proof: { ...summary.proof, receiptsSha256: 'malformed' } },
  ]) {
    assert.throws(() => checkReport({ ...evidence, ...change }))
  }
})
