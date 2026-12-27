// A fresh local chain with the release's chain ID, code, address and minimum
// height. No external endpoints, configured keys or persisted state are used.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { startLocalEVM } from './local-evm'
import {
  custom,
  decodeFunctionData,
  keccak256,
  numberToHex,
  zeroHash,
  type Hash,
  type Transport,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { createAgentClient, verifyIntent } from '../packages/agent-client'
import { execute } from '../src/agents/execute'
import { AgentReader } from '../src/agents/markets'
import { ServiceError, type Input, type Order, type Prepare } from '../src/agents/protocol'
import { handleAgentRequest } from '../src/agents/server'
import { abi, bytecode, runtimeHash } from '../src/eth/contract'
import { vibenet } from '../src/eth/deployment'
import { SEED, UNIT } from '../src/eth/pricing'

const { address, chain: chainId } = vibenet
type Prepared = Awaited<ReturnType<AgentReader['prepare']>>
const reject = (result: Promise<unknown>, code: string, status = 409) =>
  assert.rejects(
    result,
    (e: unknown) => e instanceof ServiceError && e.code === code && e.status === status,
  )

test('Agent API prepares native ETH trades, verifies refunds and settles trader and LP claims', async (t) => {
  assert.equal(chainId, 84538453)
  assert.equal(UNIT, 10n ** 12n)
  assert.equal(SEED, 10n ** 16n)
  const client = await startLocalEVM(
    (stop) => t.after(stop),
    (url) => {
      const request = globalThis.fetch
      t.mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(new URL(input instanceof Request ? input.url : input).origin, url)
        return request(input, { ...init, redirect: 'error' })
      })
    },
  )
  const from = client.account.address
  const unfunded = privateKeyToAccount(generatePrivateKey()).address
  const poolBalance = () => client.getBalance({ address })
  const walletBalance = () => client.getBalance({ address: from })
  async function mined(hash: Promise<Hash>, reverted = false) {
    const receipt = await client.waitForTransactionReceipt({ hash: await hash, timeout: 6000 })
    assert.equal(receipt.status, reverted ? 'reverted' : 'success')
    return receipt
  }
  // Execute the constructor locally and pin its actual runtime at the release address.
  const deployed = await mined(client.deployContract({ abi, bytecode }))
  assert(deployed.contractAddress)
  const runtime = await client.getCode({ address: deployed.contractAddress })
  assert(runtime && keccak256(runtime) === runtimeHash)
  await client.setCode({ address, bytecode: runtime })
  for (const kind of [1n, 2n, 3n])
    await mined(
      client.writeContract({ abi, address, functionName: 'openRound', args: [kind], value: SEED }),
    )
  assert.equal(await poolBalance(), SEED * 3n)

  // Keep the signing client outside the agent. Reject unexpected RPC methods
  // before forwarding anything, and record attempts even if a caller catches.
  const allowed = new Set([
    'eth_chainId',
    'eth_getBlockByNumber',
    'eth_getBalance',
    'eth_gasPrice',
    'eth_estimateGas',
    'eth_getCode',
    'eth_call',
    'eth_getTransactionByHash',
    'eth_getTransactionReceipt',
  ])
  const seen = new Set<string>()
  const readOnly = (fixture?: { method: string; reply: (data: unknown) => unknown }) =>
    custom(
      {
        async request({ method, params }: { method: string; params?: unknown[] }) {
          seen.add(method)
          assert(allowed.has(method), 'Unexpected agent RPC method: ' + method)
          const value = await client.transport.request({ method, params })
          return fixture?.method === method ? fixture.reply(value) : value
        },
      },
      { retryCount: 0 },
    )
  const open = () => AgentReader.open(readOnly())
  // Exercise REST serialization and SDK validation against the same pinned
  // local node. Only substitute the default RPC transport.
  const connect = AgentReader.open.bind(AgentReader)
  t.mock.method(AgentReader, 'open', (transport?: Transport) => connect(transport ?? readOnly()))
  const origin = client.chain.rpcUrls.default.http[0]
  const sdk = createAgentClient({
    origin,
    fetch: (url, init) => handleAgentRequest(new Request(url, init), origin),
  })
  const ask = <K extends keyof AgentReader>(key: K, body: Input[K]) =>
    execute(key, body, open) as ReturnType<AgentReader[K]>
  const balance = (marketId = 1) => ask('portfolio', { from, marketId })
  const prepare = (input: Prepare) => ask('prepare', input)
  async function unsigned(input: Prepare) {
    const count = await client.getTransactionCount({ address: from })
    const before = await walletBalance()
    const plan = await prepare(input)
    assert.deepEqual(await sdk.prepare(input), JSON.parse(JSON.stringify(plan)))
    assert.equal(await client.getTransactionCount({ address: from }), count)
    assert.equal(await walletBalance(), before)
    assert.equal(plan.mode, 'unsigned')
    assert.equal(plan.broadcast, false)
    const { gasUnits, gasPriceWei, executionFeeWei, valuePlusFeeWei } = plan.estimate
    assert.equal(BigInt(gasUnits) * BigInt(gasPriceWei), BigInt(executionFeeWei))
    assert.equal(BigInt(valuePlusFeeWei), BigInt(plan.transaction.value) + BigInt(executionFeeWei))
    assert.deepEqual(plan.request, input)
    const verified = verifyIntent(input, plan)
    assert.deepEqual(verified, plan.transaction)
    assert(Object.isFrozen(verified))
    const { data } = plan.transaction
    const value =
      input.action === 'buy' ? BigInt(input.limitWei) : input.action === 'openRound' ? SEED : 0n
    assert.deepEqual(plan.transaction, { chainId, from, to: address, value: numberToHex(value), data })
    assert.equal(plan.inputHash, keccak256(data))
    assert.equal(decodeFunctionData({ abi, data }).functionName, input.action)
    assert.doesNotThrow(() => JSON.stringify(plan))
    return plan
  }
  // Explicit local wallet action is the only path from a plan to a mined fill.
  async function submit(plan: Prepared, reverted = false) {
    const { data } = plan.transaction
    const value = BigInt(plan.transaction.value)
    const [walletBefore, poolBefore] = await Promise.all([walletBalance(), poolBalance()])
    const minedTx = await mined(
      client.sendTransaction({ to: address, data, value, gas: 1_000_000n }),
      reverted,
    )
    // A buy sends the full limit, but the contract retains only its fill cost.
    // The trader receives every excess wei. Only gas is spent on a revert.
    const action = plan.request.action
    const amount = BigInt(plan.simulationResult)
    const paid =
      reverted || action === 'settleRound'
        ? 0n
        : action === 'buy'
          ? amount
          : action === 'openRound'
            ? SEED
            : -amount
    assert.equal((await poolBalance()) - poolBefore, paid)
    assert.equal(
      walletBefore - (await walletBalance()),
      paid + minedTx.gasUsed * minedTx.effectiveGasPrice,
    )
    const proof = await ask('receipt', { hash: minedTx.transactionHash })
    assert.deepEqual(
      await sdk.receipt({ hash: minedTx.transactionHash }),
      JSON.parse(JSON.stringify(proof)),
    )
    assert.equal(proof.valueWei, String(value))
    assert.equal(proof.action, plan.request.action)
    assert.equal(proof.status, reverted ? 'failed' : 'confirmed')
    assert.equal(proof.inputHash, plan.inputHash)
    assert.equal(proof.from, from)
    assert.equal(proof.inclusion.height, String(minedTx.blockNumber))
    assert.equal(proof.inclusion.hash, minedTx.blockHash)
    assert.equal(proof.inclusion.confirmations, '1')
    return proof
  }

  await reject(execute('prepare', { action: 'faucet', from }, open), 'INVALID_ARGUMENT', 400)
  await reject(execute('prepare', { action: 'openRound', from, kind: 1 }, open), 'INVALID_ARGUMENT', 400)
  assert.equal(seen.size, 0)
  for (const method of ['eth_chainId', 'eth_getCode']) {
    const inconsistent = readOnly({ method, reply: () => (method === 'eth_chainId' ? '0x1' : '0x00') })
    await reject(AgentReader.open(inconsistent), 'UNVERIFIED', 503)
  }
  const feed = await ask('markets', {})
  assert.deepEqual(await sdk.markets(), feed)
  assert.equal(feed.chainId, chainId)
  assert.equal(feed.contract, address)
  assert.equal(feed.runtimeHash, runtimeHash)
  assert.equal(feed.currency, 'ETH')
  assert.equal(feed.seedWei, String(SEED))
  assert.equal(feed.weiPerShare, String(UNIT))
  assert.deepEqual(
    feed.markets.map((m) => m.metric),
    ['volume', 'buyers', 'holdings'],
  )
  assert(feed.markets.every((m) => m.status === 'open' && m.yesBps === 5000 && m.noBps === 5000))
  assert.deepEqual((await ask('markets', { q: 'VOLUME', status: 'open' })).markets, [feed.markets[0]])
  await reject(ask('markets', { marketId: 4 }), 'MARKET_NOT_FOUND', 404)
  await reject(ask('receipt', { hash: zeroHash }), 'UNKNOWN_RECEIPT', 404)
  await reject(ask('receipt', { hash: deployed.transactionHash }), 'UNKNOWN_RECEIPT', 404)
  const openVolume = { from, action: 'openRound', kind: 1, confirmSeedWei: '10000000000000000' } as const
  const settle = { from, action: 'settleRound', marketId: 1 } as const
  const claim = { from, action: 'claim', marketId: 1 } as const
  const liquidity = { from, action: 'claimLiquidity', marketId: 1 } as const
  await reject(prepare(openVolume), 'ROUND_ACTIVE')
  await reject(prepare(settle), 'NOT_SETTLEABLE')
  await reject(prepare(claim), 'NOT_CLAIMABLE')
  await reject(prepare(liquidity), 'NOT_CLAIMABLE')

  async function order(input: Order, expectedNonce: string) {
    const q = await ask('quote', input)
    assert.deepEqual(await sdk.quote(input), q)
    const expectedWei = q.amountWei
    const onChain = await client.readContract({
      abi,
      address,
      functionName: 'quote',
      args: [BigInt(input.marketId), input.side === 'YES', input.action === 'buy', BigInt(input.shares)],
    })
    assert.equal(expectedWei, String(onChain))
    assert.equal(q.winningPayoutWei, String(BigInt(input.shares) * UNIT))
    assert.equal(q.checksAccount, false)
    return { ...input, from, expectedWei, limitWei: expectedWei, expectedNonce }
  }
  const buy = await order({ action: 'buy', marketId: 1, side: 'YES', shares: 2000 }, '0')
  await reject(prepare({ ...buy, from: unfunded }), 'INSUFFICIENT_BALANCE')
  assert.equal((await balance()).balanceWei, String(await walletBalance()))
  await reject(
    prepare(await order({ action: 'sell', marketId: 1, side: 'YES', shares: 1 }, '0')),
    'INSUFFICIENT_SHARES',
  )

  const cost = BigInt(buy.expectedWei)
  const maximum = cost + cost / 20n
  await reject(prepare({ ...buy, limitWei: String(maximum + 1n) }), 'BAD_LIMIT', 422)
  await reject(prepare({ ...buy, limitWei: String(cost - 1n) }), 'BAD_LIMIT', 422)
  const buyPlan = await unsigned({ ...buy, limitWei: String(maximum) })
  assert(buyPlan.quote)
  assert.deepEqual(decodeFunctionData({ abi, data: buyPlan.transaction.data }).args, [
    1n,
    true,
    2000n,
    maximum,
    BigInt(buyPlan.quote.deadline),
    0n,
  ])
  const bought = await submit(buyPlan)
  assert.equal(bought.amountWei, buy.expectedWei)
  assert(BigInt(bought.valueWei) > cost)
  assert.equal(bought.nonce, '0')
  assert.equal(bought.side, 'YES')
  const missingEvent = await AgentReader.open(
    readOnly({
      method: 'eth_getTransactionReceipt',
      reply: (data) => ({ ...(data as object), logs: [] }),
    }),
  )
  await reject(missingEvent.receipt({ hash: bought.hash }), 'UNVERIFIED_RECEIPT', 503)
  const wrongPayment = await AgentReader.open(
    readOnly({
      method: 'eth_getTransactionByHash',
      reply: (data) => ({ ...(data as object), value: '0x0' }),
    }),
  )
  await reject(wrongPayment.receipt({ hash: bought.hash }), 'UNVERIFIED_RECEIPT', 503)
  assert.equal((await balance()).positions[0].yesShares, '2000')
  await reject(prepare(buy), 'NONCE_CHANGED')
  await reject(prepare({ ...buy, expectedNonce: '1' }), 'QUOTE_CHANGED')
  // A stale envelope broadcast by a separate wallet must have a failed receipt.
  assert.equal((await submit(buyPlan, true)).amountWei, undefined)
  assert.equal((await balance()).nonce, '1')

  const sell = await order({ action: 'sell', marketId: 1, side: 'YES', shares: 100 }, '1')
  const proceeds = BigInt(sell.expectedWei)
  const minimum = proceeds - proceeds / 20n
  await reject(prepare({ ...sell, limitWei: String(minimum - 1n) }), 'BAD_LIMIT', 422)
  await reject(prepare({ ...sell, limitWei: String(proceeds + 1n) }), 'BAD_LIMIT', 422)
  const sellPlan = await unsigned({ ...sell, limitWei: String(minimum) })
  assert.equal(sellPlan.quote?.beforeYesBps, buyPlan.quote.afterYesBps)
  assert.equal((await submit(sellPlan)).amountWei, sell.expectedWei)
  assert.equal((await balance()).positions[0].yesShares, '1900')
  const no = await order({ action: 'buy', marketId: 2, side: 'NO', shares: 10 }, '2')
  assert.equal((await submit(await unsigned(no))).side, 'NO')
  assert.equal((await balance(2)).positions[0].noShares, '10')
  assert.equal((await balance()).balanceWei, String(await walletBalance()))
  assert.equal(await poolBalance(), SEED * 3n + cost - proceeds + BigInt(no.expectedWei))

  // Advance only local EVM time. First verify that a future head is rejected,
  // then move the test's Date clock with the chain for settlement.
  const close = Date.parse(feed.markets[0].closesAt)
  await client.setNextBlockTimestamp({ timestamp: BigInt(close / 1000) })
  await client.mine({ blocks: 1 })
  await reject(open(), 'UNVERIFIED', 503)
  t.mock.timers.enable({ apis: ['Date'], now: close })
  assert.equal((await ask('markets', { status: 'closed' })).markets[0].marketId, 1)
  await reject(ask('quote', { action: 'buy', marketId: 1, side: 'YES', shares: 1 }), 'MARKET_CLOSED')
  const result = await unsigned(settle)
  assert.equal(result.simulationResult, '1')
  assert.equal((await submit(result)).outcome, '1')
  await reject(prepare(settle), 'NOT_SETTLEABLE')
  assert.equal((await balance()).positions[0].claimable, true)
  await reject(prepare({ ...liquidity, from: unfunded }), 'NOT_CLAIMABLE')
  const lp = await submit(await unsigned(liquidity))
  assert.equal(lp.amountWei, String(SEED + cost - proceeds - 1900n * UNIT))
  await reject(prepare(liquidity), 'NOT_CLAIMABLE')
  const payout = await submit(await unsigned(claim))
  assert.equal(payout.amountWei, String(1900n * UNIT))
  await reject(prepare(claim), 'NOT_CLAIMABLE')
  await reject(prepare({ ...openVolume, from: unfunded }), 'INSUFFICIENT_BALANCE')
  assert.equal((await submit(await unsigned(openVolume))).marketId, 4)
  assert.deepEqual(
    (await ask('markets', {})).markets.map((m) => m.marketId),
    [4, 2, 3],
  )
  const [settled] = (await ask('markets', { marketId: 1 })).markets
  assert.equal(settled.result, 'YES')
  assert.equal(settled.collateralWei, '0')
  assert.equal(settled.liquidityClaimed, true)
  assert.deepEqual((await sdk.markets({ marketId: 1 })).markets, [settled])
  assert.deepEqual(await sdk.portfolio({ from, marketId: 1 }), await balance())

  const secondClose = Date.parse(feed.markets[1].closesAt)
  await client.setNextBlockTimestamp({ timestamp: BigInt(secondClose / 1000) })
  await client.mine({ blocks: 1 })
  t.mock.timers.setTime(secondClose)
  const buyers = await unsigned({ ...settle, marketId: 2 })
  assert.equal(buyers.simulationResult, '2')
  assert.equal((await submit(buyers)).outcome, '2')
  assert.equal((await submit(await unsigned({ ...claim, marketId: 2 }))).amountWei, String(10n * UNIT))
  await submit(await unsigned({ ...liquidity, marketId: 2 }))
  assert.equal(await poolBalance(), SEED * 2n)
  assert.equal((await balance()).balanceWei, String(await walletBalance()))
  assert.equal((await balance()).nonce, '3')
  assert.deepEqual(seen, allowed)
})
