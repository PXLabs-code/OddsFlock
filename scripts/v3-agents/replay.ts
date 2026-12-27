// Trust only the pinned local deployment code, public fixtures and strategy rules.
// Re-run every signed envelope on a fresh 31337 node and independently reconcile
// each trade, the price reports and the collateral held after every call.
import assert from 'node:assert/strict'
import {
  decodeFunctionData,
  getAddress,
  hexToString,
  keccak256,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { abi } from '../../src/v3/contract'
import { verifyProof } from '../../src/v3/oracle'
import { oracleClose } from '../../tests/v3-oracle-fixture'
import { spawnChain, localChainId, type LocalClient } from '../../tests/v3-harness/anvil'
import {
  assertDeployment,
  creation,
  networkFor,
  definitions,
  genesis,
  settlementTime,
  deploymentGas,
} from '../../tests/v3-harness/ledger'
import { callGas, post, validateEnvelope, type Entry } from '../../tests/v3-harness/envelope'
import {
  agents,
  policies,
  decide,
  marketCount,
  seed,
  unit,
  initialBudget,
  withinBudget,
  type Agent,
} from './strategies'
import { sha256, type Archive } from './evidence'

function account(name: Agent, address: Address) {
  return {
    name,
    address,
    balance: 0n,
    budget: initialBudget(),
    nonce: 0n,
    buys: 0,
    sells: 0,
    claims: 0,
    settlements: 0,
    calls: 0,
    held: definitions.map(() => ({ yes: 0n, no: 0n, claimed: false, payout: 0n })),
    prior: new Map<number, number>(),
  }
}
function pool() {
  return {
    yesReserve: seed,
    noReserve: seed,
    collateral: seed,
    volume: 0n,
    result: 0n,
    price: 0n,
    observedAt: 0n,
    sourceMarketId: 0n,
    proofHash: zeroHash as Hex,
  }
}
type Pool = ReturnType<typeof pool>
type Trader = ReturnType<typeof account>
const odds = ({ yesReserve: y, noReserve: n }: Pool) => Number((n * 10_000n + (n + y) / 2n) / (n + y))
function verifyPrice(p: Pool, yes: boolean, buy: boolean, units: bigint, amount: bigint) {
  const a = yes ? p.yesReserve : p.noReserve
  const b = yes ? p.noReserve : p.yesReserve
  const face = units * unit
  assert(amount > 0n && amount <= face)
  const x = buy ? a + amount - face : a + face - amount
  const y = buy ? b + amount : b - amount
  // Adjacent-integer test independent of the deployed binary search and SDK.
  // Paying one micro less, or receiving one micro more, must be invalid.
  assert(x > 0n && y > 0n && x * y >= a * b)
  assert((x - 1n) * (y - 1n) < a * b)
  p.yesReserve = yes ? x : y
  p.noReserve = yes ? y : x
  p.volume += amount
  p.collateral += buy ? amount : -amount
}
async function assertState(
  client: LocalClient,
  address: Address,
  user: Trader,
  pools: Pool[],
  marketId: number | undefined,
  traders: Trader[],
  receipt: TransactionReceipt,
) {
  const at = { address, abi, blockNumber: receipt.blockNumber }
  const collateral = pools.reduce((v, p) => v + p.collateral, 0n)
  const circulating = traders.reduce((v, s) => v + s.balance, 0n)
  const [total, escrow, supply, balance, nonce, market, position] = await Promise.all([
    client.readContract({ ...at, functionName: 'totalCollateral' }),
    client.readContract({ ...at, functionName: 'balanceOf', args: [address] }),
    client.readContract({ ...at, functionName: 'totalSupply' }),
    client.readContract({ ...at, functionName: 'balanceOf', args: [user.address] }),
    client.readContract({ ...at, functionName: 'nonces', args: [user.address] }),
    marketId && client.readContract({ ...at, functionName: 'market', args: [BigInt(marketId)] }),
    marketId &&
      client.readContract({ ...at, functionName: 'position', args: [BigInt(marketId), user.address] }),
  ])
  assert.equal(total, collateral)
  assert.equal(escrow, collateral)
  assert.equal(supply, collateral + circulating)
  assert.equal(balance, user.balance)
  assert.equal(nonce, user.nonce)
  if (marketId) {
    const p = pools[marketId - 1]
    assert.deepEqual(market, { ...definitions[marketId - 1], ...p, yesBps: BigInt(odds(p)) })
    assert.deepEqual(position, user.held[marketId - 1])
  }
}
async function restore(client: LocalClient, row: Entry) {
  const { entry, receipt } = await post(client, row.raw, row.from)
  for (const key of Object.keys(entry) as (keyof Entry)[])
    assert.equal(entry[key], row[key], key + ' differs on replay')
  return receipt
}

export async function replay({ buffer, data }: { buffer: Buffer; data: Archive }, iterations: number) {
  const { header: h, deployments, entries } = data
  assert.equal(h.chainId, localChainId)
  assert.equal(h.genesis, genesis)
  assert.equal(h.reports.length, agents.length)
  assert.equal(h.createdAt, new Date(h.createdAt).toISOString())
  assert(Number.isSafeInteger(h.elapsedMs) && h.elapsedMs > 0)
  assert.equal(deployments.length, 2)
  assert.equal(entries.length, (iterations * marketCount + 1 + marketCount) * agents.length + marketCount)
  const traders = h.reports.map((r, i) => {
    assert.equal(r.name, agents[i])
    assert(Number.isSafeInteger(r.firstTradeMs) && r.firstTradeMs > 0 && r.firstTradeMs <= 600_000)
    assert(r.firstTradeMs <= h.elapsedMs)
    return account(r.name, getAddress(r.address))
  })
  assert.equal(
    new Set([...traders.map((a) => a.address), getAddress(h.deployer), getAddress(h.signer)]).size,
    5,
  )
  const chain = await spawnChain(genesis)
  try {
    const { client } = chain
    const network = networkFor(h.deployer, h.signer, chain.rpc)
    assert.equal(network.address, h.markets)
    assert.equal(network.oracle, h.oracle)
    await chain.fund(h.deployer)
    for (const [i, expected] of creation(network).entries()) {
      const row = deployments[i]
      assert.equal(row.from, h.deployer)
      assert.equal(validateEnvelope(row.raw, undefined, deploymentGas), expected)
      const receipt = await restore(client, row)
      if (i === 1) {
        const creationLogs = parseEventLogs({ abi, logs: receipt.logs, eventName: 'MarketCreated' })
        assert.equal(creationLogs.length, marketCount)
        for (const [index, event] of creationLogs.entries()) {
          assert.deepEqual(event.args, { ...definitions[index], id: BigInt(index + 1) })
        }
      }
    }
    await assertDeployment(client, network)
    for (const trader of traders) await chain.fund(trader.address)

    const seen = new Set<string>()
    const pools = definitions.map(pool)
    let settled = 0
    let trades = 0
    let claims = 0
    const observations = new Map<
      Hex,
      Pick<Pool, 'price' | 'observedAt' | 'proofHash' | 'sourceMarketId'>
    >()
    const tradeTotal = iterations * marketCount * agents.length
    for (const [index, row] of entries.entries()) {
      const user = traders.find((t) => t.address === row.from)
      assert(user && !seen.has(row.hash) && row.raw.length < 2048)
      seen.add(row.hash)
      // Limit replay to this exact program on the fresh node. No token
      // approvals, transfers, third-party calls or arbitrary deployments.
      const input = validateEnvelope(row.raw, network.address, callGas)
      const call = decodeFunctionData({ abi, data: input })
      const action = call.functionName
      assert(['buy', 'sell', 'settle', 'claim', 'faucet'].includes(action))
      assert.equal(action, row.action)
      if (index === tradeTotal + agents.length) await chain.advance(settlementTime)
      const receipt = await restore(client, row)
      const logs = parseEventLogs({ abi, logs: receipt.logs, strict: true })
      assert.equal(logs.length, 2)
      assert.equal(receipt.logs.length, 2)
      assert(receipt.logs.every((l) => getAddress(l.address) === network.address))
      const token = logs.find((log) => log.eventName === 'Transfer')
      const event = logs.find((log) => log.eventName !== 'Transfer')
      assert(token && event)
      const fee = receipt.gasUsed * receipt.effectiveGasPrice
      user.calls++
      const id = row.marketId
      if (action === 'faucet') {
        assert(
          index < agents.length && event.eventName === 'Faucet' && user.calls === 1 && id === undefined,
        )
        assert.deepEqual(token.args, { from: zeroAddress, to: user.address, value: seed })
        assert.deepEqual(event.args, { user: user.address, amount: seed })
        assert.equal(row.amountMicro, String(seed))
        user.balance = seed
      } else {
        assert(id && id >= 1 && id <= marketCount)
        const i = id - 1,
          p = pools[i],
          held = user.held[i],
          d = definitions[i]
        assert.equal(call.args[0], BigInt(id))
        if (action === 'buy' || action === 'sell') {
          assert.equal(index, agents.length + trades)
          assert(trades < tradeTotal && event.eventName === 'Traded')
          const pass = Math.floor(trades / (agents.length * marketCount))
          assert.equal(user.name, agents[Math.floor(trades / marketCount) % agents.length])
          assert.equal(i, trades % marketCount)
          const signals = pools.map((m, j) => ({
            asset: hexToString(definitions[j].asset, { size: 32 }),
            targetE8: String(definitions[j].target),
            marketId: j + 1,
            yesBps: odds(m),
          }))
          const order = decide(
            user.name,
            pass,
            signals[i],
            signals,
            { yes: Number(held.yes), no: Number(held.no) },
            user.prior.get(id),
          )
          user.prior.set(id, signals[i].yesBps)
          assert.equal(order.action, action)
          assert.equal(order.side, row.side)
          assert.equal(String(order.shares), row.shares)
          const { yes, isBuy, shares, amount, nonce } = event.args
          assert.deepEqual(event.args, {
            id: BigInt(id),
            user: user.address,
            yes: order.side === 'YES',
            isBuy: action === 'buy',
            shares: BigInt(order.shares),
            amount,
            nonce: user.nonce,
          })
          const deadline = BigInt(genesis + row.block - 1 + 90)
          assert.deepEqual(call.args, [BigInt(id), yes, shares, amount, deadline, nonce])
          assert.equal(row.amountMicro, String(amount))
          assert.equal(row.nonce, String(nonce))
          assert.deepEqual(token.args, {
            from: isBuy ? user.address : network.address,
            to: isBuy ? network.address : user.address,
            value: amount,
          })
          verifyPrice(p, yes, isBuy, shares, amount)
          held[yes ? 'yes' : 'no'] += isBuy ? shares : -shares
          user.balance += isBuy ? -amount : amount
          assert(held.yes >= 0n && held.no >= 0n && user.balance >= 0n)
          user.budget = withinBudget(user.name, user.budget, fee, order, amount)
          user[isBuy ? 'buys' : 'sells']++
          user.nonce++
          trades++
        } else if (action === 'settle') {
          assert(trades === tradeTotal && p.result === 0n && event.eventName === 'Resolved')
          assert.equal(user.name, agents[i % agents.length])
          const proof = call.args[1]
          const candle = oracleClose.find((r) => r.asset === hexToString(d.asset, { size: 32 }))
          assert(candle && BigInt(candle.closesAt) === d.closesAt)
          const prior = observations.get(d.asset)
          if (!prior) {
            const recovered = await verifyProof(network, candle.asset, candle.closesAt, proof)
            assert.deepEqual(recovered, candle)
            const median = candle.pricesE8
              .map((n) => BigInt(n))
              .sort((a, b) => (a > b ? 1 : a < b ? -1 : 0))[1]
            assert.equal(median, BigInt(candle.priceE8))
            observations.set(d.asset, {
              price: median,
              observedAt: BigInt(candle.observedAt),
              proofHash: keccak256(proof),
              sourceMarketId: BigInt(id),
            })
          } else assert.equal(proof, '0x')
          const o = observations.get(d.asset)!
          p.result = o.price >= d.target ? 1n : 2n
          Object.assign(p, o)
          const burned = p.result === 1n ? p.yesReserve : p.noReserve
          assert.deepEqual(event.args, { id: BigInt(id), result: p.result, ...o, burned })
          assert.deepEqual(token.args, { from: network.address, to: zeroAddress, value: burned })
          assert.equal(row.result, p.result === 1n ? 'YES' : 'NO')
          p.collateral -= burned
          const debt = traders.reduce(
            (sum, t) => sum + t.held[i][p.result === 1n ? 'yes' : 'no'] * unit,
            0n,
          )
          assert.equal(p.collateral, debt)
          user.settlements++
          settled++
        } else {
          assert(action === 'claim' && event.eventName === 'Claimed' && settled === marketCount)
          assert(!held.claimed)
          const payout = (p.result === 1n ? held.yes : held.no) * unit
          assert.equal(row.amountMicro, String(payout))
          assert.deepEqual(event.args, { id: BigInt(id), user: user.address, payout })
          assert.deepEqual(token.args, { from: network.address, to: user.address, value: payout })
          held.claimed = true
          held.payout = payout
          user.balance += payout
          p.collateral -= payout
          user.claims++
          claims++
        }
      }
      if (action !== 'buy' && action !== 'sell') user.budget = withinBudget(user.name, user.budget, fee)
      await assertState(client, network.address, user, pools, id, traders, receipt)
    }
    assert.equal(trades, tradeTotal)
    assert.equal(settled, marketCount)
    assert.equal(claims, marketCount * agents.length)
    assert(pools.every((p) => p.collateral === 0n))
    // These counters attest only to internal consistency of the HTTP report.
    // The chain itself proves transactions, not transport or wall-clock time.
    const requests: Record<string, number> = { 'MCP server/discover': 1, 'MCP tools/list': 1 }
    const participants = traders.map((a, i) => {
      const report = h.reports[i]
      assert.equal(a.calls, report.count)
      assert.equal(a.budget.gas, BigInt(report.gasWei))
      assert.equal(a.budget.gross, BigInt(report.grossMicro))
      assert.equal(a.budget.exposure, BigInt(report.netBuyMicro))
      assert.equal(a.balance, BigInt(report.finalBalanceMicro))
      assert.equal(a.buys + a.sells, iterations * marketCount)
      assert(a.buys > 0 && a.sells > 0 && a.claims === marketCount && a.settlements > 0)
      const count = {
        contract: 1,
        markets: iterations + 2,
        portfolio: iterations * marketCount + 1,
        quote: a.buys + a.sells,
        prepare: a.calls,
        receipt: a.calls,
        oracle: a.settlements,
      }
      assert.deepEqual(report.requests, count)
      for (const [method, total] of Object.entries(count)) {
        const tool =
          method === 'markets'
            ? 'list_markets'
            : method === 'prepare'
              ? 'prepare_transaction'
              : 'get_' + method
        const route = policies[a.name].transport === 'MCP' ? 'MCP v3_' + tool : '/api/v3/' + method + '/'
        requests[route] = (requests[route] || 0) + total
      }
      assert(a.held.every((p) => p.claimed))
      return {
        ...report,
        transport: policies[a.name].transport,
        buys: a.buys,
        sells: a.sells,
        settlements: a.settlements,
        claims: a.claims,
        profitMicro: String(a.balance - seed),
        firstFill: entries.find((e) => e.from === a.address && e.action === 'buy')!.hash,
      }
    })
    const payouts = traders.flatMap((a) => a.held.map((p) => p.payout))
    assert(payouts.some((p) => p > 0n) && payouts.some((p) => p === 0n))
    assert.deepEqual(h.requests, requests)
    return {
      sha256: sha256(buffer),
      chainId: localChainId,
      createdAt: h.createdAt,
      genesis: h.genesis,
      tradeRunMs: h.elapsedMs,
      signedTransactions: entries.length + deployments.length,
      trades,
      settled,
      claims,
      faucets: agents.length,
      independentObservations: observations.size,
      collateralAfterClaimsMicro: '0',
      markets: h.markets,
      oracle: h.oracle,
      oracleSigner: h.signer,
      marketRuntimeHash: network.runtimeHash,
      oracleRuntimeHash: network.oracleHash,
      participants,
      requests: h.requests,
      outcomes: pools.map((p, i) => ({
        id: i + 1,
        asset: hexToString(definitions[i].asset, { size: 32 }),
        targetE8: String(definitions[i].target),
        close: Number(definitions[i].closesAt),
        observedAt: Number(p.observedAt),
        priceE8: String(p.price),
        result: p.result === 1n ? 'YES' : 'NO',
        evidenceMarketId: Number(p.sourceMarketId),
        proofHash: p.proofHash,
        settlement: entries.find((r) => r.marketId === i + 1 && r.action === 'settle')!.hash,
      })),
    }
  } finally {
    await chain.stop()
  }
}
