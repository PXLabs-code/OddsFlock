// Real compiled contracts, isolated 31337 EVM, ephemeral local signatures only.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import './vibenet'
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContract,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { spawnChain, assertLocal } from '../v3-harness/anvil'
import { abi, oracleAbi, runtimeHash } from '../../src/v3/contract'
import { oracleBytecode } from '../../scripts/v3-bytecode'
import { signObservation } from '../../src/v3/oracle-sign'
import { oracleClose } from '../v3-oracle-fixture'
import { walletAbi, factoryAbi } from '../../src/v31/contracts'
import {
  deployFactoryData,
  deployWalletData,
  definition,
  listingKey,
  marketMask,
  createBatchData,
  termsHash,
  configureData,
  rotateData,
  revokeData,
  withdrawData,
  faucetData,
  tradeData,
  claimData,
  rollData,
  nextTerms,
  type Definition,
  type Period,
  type Policy,
  type DelegatedTrade,
} from '../../scripts/v31-contracts/deploy'
import { verifyBatch, verifyFactory, verifyWallet } from '../../scripts/v31-contracts/verify'

const T = BigInt(Date.UTC(2026, 11, 28) / 1000) // Monday at midnight UTC
const genesis = Number(T) - 7200
const unit = 1_000_000n
const day = 86400n
const hour = 3600n
const e8 = 100_000_000n
const initial = [
  definition('BTC', 49000n * e8, T),
  definition('BTC', 50000n * e8, T),
  definition('ETH', 1580n * e8, T + hour),
  definition('BTC', 51000n * e8, T + 3n * hour),
]

test('V3.1 factory and confined agent lifecycle on fresh Anvil', async (t) => {
  const chain = await spawnChain(genesis)
  t.after(() => chain.stop())
  const { client, advance } = chain
  await assertLocal(client)
  const [owner, publisher, agent, other] = Array.from({ length: 4 }, () =>
    privateKeyToAccount(generatePrivateKey()),
  )
  const key = generatePrivateKey()
  const signer = privateKeyToAccount(key).address
  for (const account of [owner, publisher, agent, other]) await chain.fund(account.address)

  async function send(account: typeof owner, to: Address | undefined, data: Hex, ok = true) {
    assert.equal(client.chain.id, 31337)
    const tx = await account.signTransaction({
      type: 'eip1559',
      chainId: 31337,
      nonce: await client.getTransactionCount({ address: account.address }),
      data,
      to,
      value: 0n,
      gas: 15_000_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1n,
    })
    const hash = await client.sendRawTransaction({ serializedTransaction: tx })
    const r = await client.waitForTransactionReceipt({ hash, timeout: 6000, checkReplacement: false })
    assert.equal(r.status, ok ? 'success' : 'reverted')
    assert(isAddressEqual(r.from, account.address))
    if (!ok) assert.equal(r.logs.length, 0)
    return r
  }
  async function deploy(data: Hex) {
    const r = await send(owner, undefined, data)
    assert(r.contractAddress)
    return { address: getAddress(r.contractAddress), gas: r.gasUsed }
  }
  const oracle = (
    await deploy(encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }))
  ).address
  const binding = { oracle, signer }
  const proof = await signObservation(
    { ...binding, chainId: 31337 },
    {
      ...oracleClose[0],
      closesAt: Number(T),
      observedAt: Number(T) + 60,
    },
    key,
  )
  const deployed = await deploy(deployFactoryData(oracle, publisher.address))
  const factory = deployed.address
  const registry = getContract({ abi: factoryAbi, address: factory, client })
  const info = await verifyFactory(client, factory, { ...binding, publisher: publisher.address })
  assert.equal(info.batchCount, 0n)
  assert.equal(info.publisherUntil, BigInt(genesis) + 2n + day)
  const batchAddress = (logs: Awaited<ReturnType<typeof send>>['logs']) => {
    const events = parseEventLogs({ abi: factoryAbi, logs, eventName: 'BatchCreated', strict: true })
    assert.equal(events.length, 1)
    assert(isAddressEqual(events[0].address, factory))
    return events[0].args.markets
  }
  async function create(period: Period, definitions: readonly Definition[]) {
    const data = createBatchData(period, definitions)
    const receipt = await send(publisher, factory, data)
    const markets = batchAddress(receipt.logs)
    const id = await registry.read.batchCount()
    const batch = await verifyBatch(client, factory, id, {
      ...binding,
      period,
      definitions,
      markets,
      automatic: false,
    })
    assert.equal(batch.termsHash, termsHash(definitions))
    assert.equal(keccak256((await client.getCode({ address: markets }))!), runtimeHash)
    return { markets, gas: receipt.gasUsed }
  }
  const { markets } = await create(3600, initial)
  const market = getContract({ abi, address: markets, client })
  const walletDeployment = await deploy(deployWalletData(markets))
  const wallet = walletDeployment.address
  const vault = getContract({ abi: walletAbi, address: wallet, client })
  const walletInfo = await verifyWallet(client, wallet, { ...binding, owner: owner.address, markets })
  assert.equal(walletInfo.policy.agent, zeroAddress)
  assert.equal(walletInfo.nonce, 0n)
  t.diagnostic('Gas — factory ' + deployed.gas + ', wallet ' + walletDeployment.gas)
  const policy: Policy = {
    agent: agent.address,
    expiresAt: T + day * 3n,
    yesMask: marketMask([1, 3]),
    noMask: marketMask([2]),
    budgetMicro: 500n * unit,
    dailyMicro: 180n * unit,
    perTradeMicro: 100n * unit,
    maxRiskMicro: 120n * unit,
    maxBuyBps: 6500,
    minSellBps: 3500,
    maxSlippageBps: 200,
  }
  await send(owner, wallet, faucetData())
  await send(owner, wallet, configureData(policy))
  const balance = () => market.read.balanceOf([wallet])
  const order = async (patch: Partial<DelegatedTrade> = {}) => {
    const { id = 1n, yes = true, buy = true, shares = 100n } = patch
    return {
      id,
      yes,
      buy,
      shares,
      limitMicro: await market.read.quote([id, yes, buy, shares]),
      deadline: (await client.getBlock()).timestamp + 90n,
      nonce: await vault.read.nonce(),
      ...patch,
    }
  }
  const denied = (data: Hex, who = agent, to = wallet) => send(who, to, data, false)
  const scoped = async (name: string, body: () => Promise<void>) =>
    t.test(name, async () => {
      const snapshot = await client.snapshot()
      try {
        await body()
      } finally {
        await client.revert({ id: snapshot })
      }
    })

  await scoped(
    'Two 50-term batches, daily and weekly cadence keep original terms and runtime',
    async () => {
      for (const symbol of ['BTC', 'ETH'] as const) {
        const anchor = (symbol === 'BTC' ? 48000n : 1600n) * e8
        const rows = Array.from({ length: 10 }, (_, i) =>
          nextTerms(symbol, anchor, T + BigInt(i + 5) * hour, 3600),
        ).flat()
        const { markets: child, gas } = await create(3600, rows)
        t.diagnostic(symbol + ' 50 terms gas ' + gas)
        assert(gas < 10_000_000n)
        assert.equal(await registry.read.listed([listingKey(rows[49])]), child)
        assert.equal(await registry.read.series([rows[0].asset, 3600, rows[0].closesAt]), child)
        assert.equal(await market.read.balanceOf([wallet]), 10000n * unit)
      }
      await create(86400, nextTerms('BTC', 49000n * e8, T, 86400))
      await create(604800, nextTerms('ETH', 1600n * e8, T, 604800))
      assert.equal(await registry.read.batchCount(), 5n)
      assert.equal((await registry.read.batch([1n])).termsHash, termsHash(initial))
    },
  )

  await scoped('Only the bootstrap publisher can list aligned, distinct BTC or ETH terms', async () => {
    const valid = definition('BTC', 1n, T + hour)
    await denied(createBatchData(3600, [valid]), other, factory)
    for (const rows of [
      [],
      [valid, valid],
      [initial[0]],
      [{ ...initial[0], target: 1n }],
      [{ ...valid, closesAt: T + 1n }],
      [{ ...valid, closesAt: T + 29n * day }],
      [{ ...valid, target: 0n }],
      [{ ...valid, asset: stringToHex('DOGE', { size: 32 }) }],
      Array.from({ length: 65 }, (_, i) => ({ ...valid, target: BigInt(i + 1) })),
    ]) {
      await denied(createBatchData(3600, rows), publisher, factory)
    }
    await denied(createBatchData(86400, [valid]), publisher, factory)
    await denied(createBatchData(86400, [initial[0]]), publisher, factory)
    await denied(createBatchData(604800, [{ ...valid, closesAt: T + day }]), publisher, factory)
    await denied(
      encodeFunctionData({ abi: factoryAbi, functionName: 'createBatch', args: [60, [valid]] }),
      publisher,
      factory,
    )
    assert.equal(await registry.read.listed([listingKey(valid)]), zeroAddress)
    assert.equal(await registry.read.batchCount(), 1n)
    await advance(Number(info.publisherUntil - 1n))
    await denied(createBatchData(86400, [{ ...valid, closesAt: T + 2n * day }]), publisher, factory)
    assert.equal(await registry.read.batchCount(), 1n)
  })

  const settle = async () => {
    await advance(Number(T + 100n))
    await send(other, markets, encodeFunctionData({ abi, functionName: 'settle', args: [1n, proof] }))
    await send(other, markets, encodeFunctionData({ abi, functionName: 'settle', args: [2n, '0x'] }))
  }
  await scoped(
    'Permissionless roll validates a signed settled source and creates only the fixed ladder',
    async () => {
      const roll = rollData(markets, 1n, 3600, proof)
      await denied(roll, other, factory)
      await settle()
      await denied(roll, other, factory)
      await advance(Number(T + 659n))
      await denied(rollData(markets, 1n, 3600, '0x'), other, factory)
      await denied(rollData(wallet, 1n, 3600, proof), other, factory)
      for (const period of [3600, 86400, 604800] as const) {
        const r = await send(other, factory, rollData(markets, 1n, period, proof))
        t.diagnostic('Roll ' + period + ' seconds gas ' + r.gasUsed)
        assert(r.gasUsed < 6_000_000n)
        const child = batchAddress(r.logs)
        await verifyBatch(client, factory, await registry.read.batchCount(), {
          ...binding,
          markets: child,
          period,
          automatic: true,
          definitions: nextTerms('BTC', BigInt(oracleClose[0].priceE8), T, period),
        })
        await denied(rollData(markets, 2n, period, proof), owner, factory)
      }
      assert.equal(await registry.read.batchCount(), 4n)
      const m = await market.read.market([1n])
      assert.equal(m.proofHash, keccak256(proof))
      assert.equal(m.result, 1n)
    },
  )

  await scoped('Expired roll windows never authorize a backdated or arbitrary batch', async () => {
    await settle()
    await advance(Number(T + hour - 900n))
    await denied(rollData(markets, 1n, 3600, proof), other, factory)
    await advance(Number(T + day))
    await denied(rollData(markets, 1n, 604800, proof), other, factory)
    assert.equal(await registry.read.batchCount(), 1n)
  })

  await scoped('The delegated key can buy, partially sell and collect only into the wallet', async () => {
    const before = await balance()
    const buy = await order()
    await send(agent, wallet, tradeData(buy))
    await denied(tradeData(buy))
    const sell = await order({ buy: false, shares: 25n })
    await send(agent, wallet, tradeData(sell))
    const no = await order({ id: 2n, yes: false, shares: 40n })
    await send(agent, wallet, tradeData(no))
    assert.equal(await balance(), before - buy.limitMicro + sell.limitMicro - no.limitMicro)
    assert.equal(await vault.read.spentMicro(), buy.limitMicro + no.limitMicro)
    assert.equal(await vault.read.dailySpentMicro(), buy.limitMicro + no.limitMicro)
    assert.equal(await vault.read.costMicro([1n, true]), buy.limitMicro - buy.limitMicro / 4n)
    await settle()
    const atClose = await balance()
    for (const id of [1n, 2n]) {
      await send(agent, wallet, claimData(id, await vault.read.nonce()))
      await denied(claimData(id, await vault.read.nonce()))
    }
    assert.equal(await balance(), atClose + 115n * unit)
    assert.equal(await market.read.balanceOf([agent.address]), 0n)
    assert.equal(await vault.read.openCostMicro(), 0n)
    assert.equal(await vault.read.riskMicro(), 0n)
    await send(owner, wallet, withdrawData(115n * unit))
    assert.equal(await market.read.balanceOf([owner.address]), 115n * unit)
    assert.equal(await balance(), atClose)
  })

  await scoped(
    'Keys cannot call token methods, reconfigure, withdraw or route orders outside their masks',
    async () => {
      for (const data of [
        withdrawData(unit),
        configureData({ ...policy, agent: other.address }),
        revokeData(),
        rotateData(other.address),
        faucetData(),
        encodeFunctionData({ abi, functionName: 'approve', args: [other.address, unit] }),
        encodeFunctionData({ abi, functionName: 'transfer', args: [agent.address, unit] }),
        encodeFunctionData({ abi, functionName: 'transferFrom', args: [wallet, agent.address, unit] }),
        encodeFunctionData({ abi, functionName: 'faucet', args: [] }),
        '0x' as Hex,
        '0x12345678' as Hex,
      ])
        await denied(data)
      const base = await order()
      await denied(tradeData(base), other)
      await denied(tradeData(base), owner)
      for (const patch of [
        { id: 0n },
        { id: 65n },
        { id: 4n },
        { id: 2n },
        { yes: false },
        { nonce: 0n },
        { shares: 0n },
        { shares: 10001n },
        { deadline: 1n },
        { deadline: T },
        { limitMicro: 0n },
        { limitMicro: base.limitMicro - 1n },
      ]) {
        await denied(tradeData({ ...base, ...patch }))
      }
      assert.equal(await vault.read.nonce(), 1n)
      assert.equal(await market.read.nonces([wallet]), 0n)
      assert.equal(await balance(), 10000n * unit)
      assert.equal(await market.read.allowance([wallet, other.address]), 0n)
      assert.equal(await market.read.balanceOf([agent.address]), 0n)
    },
  )

  await scoped('Invalid policy, price, slippage, budget and loss caps fail atomically', async () => {
    for (const change of [
      { agent: zeroAddress },
      { agent: owner.address },
      { agent: wallet },
      { agent: markets },
      { agent: oracle },
      { expiresAt: 1n },
      { yesMask: marketMask([5]) },
      { yesMask: 0n, noMask: 0n },
      { dailyMicro: 0n },
      { perTradeMicro: 0n },
      { budgetMicro: 0n },
      { maxRiskMicro: 0n },
      { minSellBps: 0 },
      { maxBuyBps: 10001 },
      { maxSlippageBps: 10001 },
    ])
      await denied(configureData({ ...policy, ...change }), owner)
    assert.throws(() => marketMask([0]))
    assert.throws(() => marketMask([65]))
    assert.equal(marketMask([1, 64]), (1n << 63n) | 1n)
    const ref = await order()
    await denied(tradeData({ ...ref, limitMicro: 51n * unit + 1n }))
    for (const change of [
      { perTradeMicro: ref.limitMicro - 1n },
      { budgetMicro: ref.limitMicro - 1n },
      { dailyMicro: ref.limitMicro - 1n },
      { maxRiskMicro: ref.limitMicro - 1n },
      { maxBuyBps: 5000 },
      { maxSlippageBps: 1 },
    ]) {
      await send(owner, wallet, configureData({ ...policy, ...change }))
      const tx = await order()
      await denied(tradeData(tx))
      assert.equal(await vault.read.nonce(), tx.nonce)
      assert.equal(await market.read.nonces([wallet]), 0n)
      assert.equal(await vault.read.spentMicro(), 0n)
      assert.equal(await vault.read.riskMicro(), 0n)
      assert.equal(await balance(), 10000n * unit)
      assert.equal((await market.read.position([1n, wallet])).yes, 0n)
    }
    await send(owner, wallet, configureData({ ...policy, maxRiskMicro: ref.limitMicro }))
    await send(agent, wallet, tradeData(await order()))
    assert.equal(await vault.read.riskMicro(), ref.limitMicro)
    await denied(tradeData(await order({ shares: 1n })))
    await denied(tradeData(await order({ buy: false, limitMicro: 45n * unit })))
    await send(owner, wallet, configureData({ ...policy, minSellBps: 5200 }))
    await denied(tradeData(await order({ buy: false })))
    await send(owner, wallet, configureData({ ...policy, perTradeMicro: 50n * unit }))
    await denied(tradeData(await order({ buy: false, limitMicro: 50n * unit })))
    assert.equal((await market.read.position([1n, wallet])).yes, 100n)
  })

  await scoped(
    'Rotating, revoking and restoring an agent never revive stale orders or refill spend',
    async () => {
      const buy = await order()
      await send(agent, wallet, tradeData(buy))
      const stale = await order({ shares: 10n })
      await send(owner, wallet, rotateData(other.address))
      await denied(tradeData(stale), other)
      await denied(tradeData(await order({ shares: 10n })))
      await send(other, wallet, tradeData(await order({ buy: false, shares: 50n })))
      await send(owner, wallet, revokeData())
      await denied(tradeData(await order({ buy: false, shares: 50n })), other)
      await denied(rotateData(agent.address), owner)
      await send(owner, wallet, configureData({ ...policy, budgetMicro: buy.limitMicro }))
      await denied(tradeData(stale))
      await denied(tradeData(await order({ shares: 1n })))
      assert.equal(await vault.read.spentMicro(), buy.limitMicro)
      assert.equal(await vault.read.dailySpentMicro(), buy.limitMicro)
      await send(owner, wallet, revokeData())
      await send(owner, wallet, tradeData(await order({ buy: false, shares: 50n })))
      assert.equal(await vault.read.openCostMicro(), 0n)
      assert.equal(await vault.read.spentMicro(), buy.limitMicro)
    },
  )

  await scoped('UTC rollover resets only the daily counter and expiry remains exclusive', async () => {
    await send(owner, wallet, configureData({ ...policy, dailyMicro: 100n * unit, expiresAt: T + 600n }))
    const first = await order()
    await send(agent, wallet, tradeData(first))
    await denied(tradeData(await order({ id: 2n, yes: false })))
    await advance(Number(T))
    assert.equal(await vault.read.dailySpentMicro(), 0n)
    const second = await order({ id: 3n })
    await send(agent, wallet, tradeData(second))
    assert.equal(await vault.read.dailySpentMicro(), second.limitMicro)
    assert.equal(await vault.read.spentMicro(), first.limitMicro + second.limitMicro)
    assert.equal(await vault.read.riskMicro(), first.limitMicro + second.limitMicro)
    await advance(Number(T + 550n))
    await denied(tradeData(await order({ id: 3n, shares: 1n, deadline: T + 600n })))
    await send(agent, wallet, tradeData(await order({ id: 3n, shares: 1n, deadline: T + 599n })))
    await advance(Number(T + 599n))
    await denied(tradeData(await order({ id: 3n, shares: 1n })))
    await denied(rotateData(other.address), owner)
    await send(owner, wallet, tradeData(await order({ id: 3n, buy: false, shares: 101n })))
    await send(other, markets, encodeFunctionData({ abi, functionName: 'settle', args: [1n, proof] }))
    await denied(claimData(1n, await vault.read.nonce()))
    await send(owner, wallet, claimData(1n, await vault.read.nonce()))
  })

  await scoped(
    'Zero payout consumes the cost as loss. Revoked owners can recover void proceeds',
    async () => {
      await send(owner, wallet, configureData({ ...policy, yesMask: marketMask([2, 3]) }))
      const wrong = await order({ id: 2n })
      await send(agent, wallet, tradeData(wrong))
      const timeout = await order({ id: 3n, shares: 40n })
      await send(agent, wallet, tradeData(timeout))
      await settle()
      await send(
        owner,
        wallet,
        configureData({ ...policy, maxRiskMicro: wrong.limitMicro + timeout.limitMicro }),
      )
      const nonce = await vault.read.nonce()
      await denied(claimData(2n, nonce)) // The previous key's YES permission was removed.
      await send(owner, wallet, claimData(2n, nonce))
      assert.equal(await vault.read.lossMicro(), wrong.limitMicro)
      assert.equal(await vault.read.riskMicro(), wrong.limitMicro + timeout.limitMicro)
      await denied(tradeData(await order({ id: 3n, shares: 1n })))
      await send(owner, wallet, revokeData())
      await advance(Number(T + hour + day))
      await send(other, markets, encodeFunctionData({ abi, functionName: 'voidMarket', args: [3n] }))
      const before = await balance()
      await send(owner, wallet, claimData(3n, await vault.read.nonce()))
      assert.equal(await balance(), before + 20n * unit)
      assert.equal(await vault.read.openCostMicro(), 0n)
      assert.equal(await vault.read.riskMicro(), wrong.limitMicro + timeout.limitMicro - 20n * unit)
      await denied(claimData(3n, await vault.read.nonce()), owner)
    },
  )
})
