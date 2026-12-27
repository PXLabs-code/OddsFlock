import assert from 'node:assert/strict'
import {
  encodeFunctionData,
  getAddress,
  getContract,
  keccak256,
  parseEventLogs,
  zeroAddress,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { abi } from '../../src/v3/contract'
import { verifyProof } from '../../src/v3/oracle'
import { signObservation } from '../../src/v3/oracle-sign'
import { assertDeployment } from '../../tests/v3-harness/ledger'
import { spawnChain } from '../v31-replay/anvil'
import { genesis, closesAt, settleTime, seed } from '../v31-replay/plan'
import { odds } from '../v31-replay/amm'
import { tradePlan, deployPlan, type Mode } from './plan'
import { accounting } from './accounting'
import { track, checkEvents, type Command } from './sender'
import { probes } from './probes'
import { report } from './report'

export async function execute(mode: Mode, verbose = false) {
  const startedAt = new Date().toISOString()
  const start = performance.now()
  const p = tradePlan(mode)
  const chain = await spawnChain(genesis)
  const { client } = chain
  try {
    const deployer = privateKeyToAccount(generatePrivateKey())
    const oracleKey = generatePrivateKey()
    const signer = privateKeyToAccount(oracleKey).address
    const agents = Array.from({ length: p.agents }, () => privateKeyToAccount(generatePrivateKey()))
    const owners = [deployer, ...agents]
    assert.equal(new Set([signer, ...owners.map((o) => o.address)]).size, p.agents + 2)
    const { networks, oracle, createOracle, createMarkets } = deployPlan(
      p,
      deployer.address,
      signer,
      chain.rpc,
    )
    const audit = track(client, owners, start, verbose)
    const { submit } = audit
    for (const { address } of owners) await chain.fund(address)
    const or = await submit('deployments', deployer, createOracle)
    assert(or.contractAddress && getAddress(or.contractAddress) === oracle)
    const created = new Set<string>()
    for (const [j, net] of networks.entries()) {
      const r = await submit('deployments', deployer, createMarkets[j])
      assert.equal(r.blockNumber, net.block)
      assert(r.contractAddress && getAddress(r.contractAddress) === net.address)
      await assertDeployment(client, net)
      const open = parseEventLogs({ abi, logs: r.logs, eventName: 'MarketCreated', strict: true })
      assert.equal(open.length, p.groups[j].markets.length)
      for (const [k, l] of open.entries()) {
        const m = p.groups[j].markets[k]
        assert.equal(getAddress(l.address), net.address)
        assert.deepEqual(l.args, { ...m.definition, id: m.id })
        created.add([l.args.asset, l.args.target, l.args.closesAt].join('/'))
      }
    }
    assert.equal(created.size, p.count)
    for (const [j, g] of p.groups.entries())
      for (const i of g.users) {
        const a = agents[i]
        const r = await submit(
          'faucets',
          a,
          encodeFunctionData({ abi, functionName: 'faucet' }),
          networks[j].address,
        )
        checkEvents(r, 'Faucet', { user: a.address, amount: seed }, zeroAddress, a.address, seed)
      }
    const negative = probes(client, networks[0].address, agents[0].address, agents[1].address)
    await negative.before()
    const tradeStart = performance.now()
    await client.setAutomine(false)
    for (const [j, g] of p.groups.entries()) {
      const { address } = networks[j]
      for (const { id, orders } of g.markets)
        for (const isBuy of [true, false]) {
          const t = BigInt(genesis + audit.blocks() + 90)
          assert(t < BigInt(closesAt))
          const side = orders.filter((o) => o.isBuy === isBuy)
          const queue = side.map(({ user, yes, shares, amount, nonce }): Command => ({
            kind: isBuy ? 'buys' : 'sells',
            owner: agents[user],
            to: address,
            id: nonce,
            data: encodeFunctionData({
              abi,
              functionName: isBuy ? 'buy' : 'sell',
              args: [id, yes, shares, amount, t, nonce],
            }),
          }))
          const receipts = await audit.batch(queue)
          for (const [k, { user, yes, shares, amount, nonce }] of side.entries()) {
            const a = agents[user].address
            checkEvents(
              receipts[k],
              'Traded',
              { id, user: a, yes, isBuy, shares, amount, nonce },
              isBuy ? a : address,
              isBuy ? address : a,
              amount,
            )
          }
          if (j === 0 && id === 1n && isBuy) await negative.traded()
        }
    }
    await client.setAutomine(true)
    const tradeMs = Math.ceil(performance.now() - tradeStart)
    assert.equal(audit.signed(), p.beforeClose)
    assert.equal((await client.getBlock()).timestamp, BigInt(genesis + audit.blocks()))
    await chain.advance(closesAt)
    audit.skipBlock()
    await negative.atClose()
    await chain.advance(settleTime)
    audit.skipBlock()
    // No closing record enters a strategy. Reconstruct payouts only after all
    // signed orders have actually been accepted by the unmodified exchange.
    const ledger = accounting(p)
    let residual = 0n,
      delta = 0n
    const diff = (x: bigint, y: bigint) => (x > y ? x - y : y - x)
    for (const [j, g] of p.groups.entries()) {
      const net = networks[j]
      const { address } = net
      const x = getContract({ abi, address, client })
      const { balance, nonce, records } = ledger.books[j]
      const proofs = new Map<bigint, Hex>()
      for (const [k, { id, asset }] of g.markets.entries()) {
        const { price, sourceMarketId, sample, destroyed, result, observedAt } = records[k]
        const proof = id === sourceMarketId ? await signObservation(net, sample, oracleKey) : '0x'
        if (id === sourceMarketId) {
          assert.deepEqual(await verifyProof(net, asset, closesAt, proof), sample)
          proofs.set(id, keccak256(proof))
        }
        const proofHash = proofs.get(sourceMarketId)
        assert(proofHash)
        const receipt = await submit(
          'settled',
          deployer,
          encodeFunctionData({ abi, functionName: 'settle', args: [id, proof] }),
          address,
          id,
        )
        checkEvents(
          receipt,
          'Resolved',
          { id, result, price, observedAt, proofHash, sourceMarketId, burned: destroyed },
          address,
          zeroAddress,
          destroyed,
        )
      }
      const debt = records.reduce(
        (total, record) => total + record.holdings.reduce((s, h) => s + h.payout, 0n),
        0n,
      )
      delta += diff(await x.read.totalCollateral(), debt)
      delta += diff(await x.read.balanceOf([address]), debt)
      await client.setAutomine(false)
      for (const [k, { id }] of g.markets.entries()) {
        const { holdings } = records[k]
        const data = encodeFunctionData({ abi, functionName: 'claim', args: [id] })
        const receipts = await audit.batch(
          holdings.map(({ user }) => ({ kind: 'claims', owner: agents[user], data, to: address, id })),
        )
        for (const [i, { user, payout }] of holdings.entries()) {
          const owner = agents[user].address
          checkEvents(receipts[i], 'Claimed', { id, user: owner, payout }, address, owner, payout)
        }
      }
      await client.setAutomine(true)
      if (j === 0) await negative.after()
      const page = [0n, BigInt(records.length)] as const
      const all = await x.read.marketsPage(page)
      assert.equal(all.length, g.markets.length)
      for (const [k, m] of g.markets.entries()) {
        const { price, sourceMarketId, result, observedAt } = records[k]
        assert.deepEqual(all[k], {
          ...m.definition,
          ...m.pool,
          yesBps: BigInt(odds(m.pool)),
          collateral: 0n,
          result,
          price,
          observedAt,
          sourceMarketId,
          proofHash: proofs.get(sourceMarketId),
        })
      }
      residual += await x.read.totalCollateral()
      delta += diff(await x.read.balanceOf([address]), 0n)
      delta += diff(
        await x.read.totalSupply(),
        balance.reduce((s, b) => s + b, 0n),
      )
      for (const i of g.users) {
        const owner = agents[i].address
        const [positions, funded, wallet, n] = await Promise.all([
          x.read.positionsPage([owner, ...page]),
          x.read.faucetClaimed([owner]),
          x.read.balanceOf([owner]),
          x.read.nonces([owner]),
        ])
        assert(funded && n === nonce[i])
        delta += diff(balance[i], wallet)
        assert.equal(positions.length, records.length)
        for (const [k, { holdings }] of records.entries()) {
          const h = holdings.find((v) => v.user === i)
          assert.deepEqual(positions[k], {
            yes: h?.yes ? h.shares : 0n,
            no: h && !h.yes ? h.shares : 0n,
            claimed: !!h,
            payout: h?.payout ?? 0n,
          })
        }
      }
    }
    const tx = await audit.reconcile(ledger.metrics)
    assert.equal(residual, 0n)
    assert.equal(delta, 0n)
    return report(p, ledger, {
      ...tx,
      startedAt,
      elapsedMs: Math.ceil(performance.now() - start),
      tradeMs,
      rejected: negative.rejected,
      residualMicro: String(residual),
      deltaMicro: String(delta),
      unauthorized: negative.rejected.includes('InsufficientAllowance') ? 0 : 1,
    })
  } finally {
    await chain.stop()
  }
}
