// Ephemeral keys exist only in this isolated test runner. The SDK never signs.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  isAddressEqual,
  zeroAddress,
  zeroHash,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import {
  createDelegateClient,
  verifyDelegateIntent,
  type DelegateIntent,
  type DelegatePolicy,
  type DelegatePlan,
  type V3Network,
  type V3Order,
} from '../../packages/agent-client/delegate'
import { abi, oracleAbi, oracleRuntimeHash } from '../../src/v3/contract'
import { publicV3 } from '../../src/v3/config'
import { V3Reader } from '../../src/v3/reader'
import { verifyReceipt } from '../../src/v31/delegate/receipt'
import { signObservation } from '../../src/v3/oracle-sign'
import { definition, tradeData } from '../../src/v31/contracts/calls'
import { seriesBook } from '../../src/v31/series/registry'
import { bytecode, oracleBytecode } from '../../scripts/v3-bytecode'
import { spawnChain, assertLocal } from '../v3-harness/anvil'
import { oracleClose } from '../v3-oracle-fixture'

test('SDK pins public series and rejects RPC overrides and undocumented arguments offline', async () => {
  for (const { slug, net } of seriesBook) {
    const sdk = createDelegateClient(slug)
    assert.equal(sdk.markets, net.address)
    assert.equal(sdk.chainId, 84538453)
    assert(Object.isFrozen(sdk))
  }
  assert.throws(() => createDelegateClient('unknown'))
  assert.throws(() => createDelegateClient('local'))
  assert.throws(() => createDelegateClient('v3', publicV3))
  assert.throws(() => createDelegateClient('local', { ...publicV3, chainId: 31337 }))
  assert.throws(() =>
    createDelegateClient('local', { ...publicV3, chainId: 31337, rpc: 'http://localhost:1234/path' }),
  )
  assert.throws(() =>
    createDelegateClient('local', {
      ...publicV3,
      chainId: 31337,
      rpc: 'http://127.0.0.1:1234',
      to: publicV3.address,
    } as V3Network),
  )
  const sdk = createDelegateClient('v3')
  assert.deepEqual(
    Object.keys(sdk).sort(),
    ['slug', 'chainId', 'markets', 'read', 'quote', 'prepare', 'preflight', 'receipt'].sort(),
  )
  const from = publicV3.signer
  for (const unexpected of [
    { privateKey: 'not-a-key' },
    { signature: '0x' },
    { to: publicV3.signer },
    { data: '0x' },
    { value: '1' },
  ]) {
    await assert.rejects(sdk.prepare({ action: 'deploy', from, ...unexpected }), {
      code: 'INVALID_FIELDS',
    })
  }
  await assert.rejects(sdk.read(zeroAddress), { code: 'INVALID_ADDRESS' })
  await assert.rejects(sdk.quote({ action: 'buy', side: 'YES', shares: 0.6, marketId: 1 }))
})

test('unsigned delegate SDK verifies the entire owner and agent lifecycle on isolated Anvil', async (t) => {
  const close = oracleClose[0].closesAt
  const chain = await spawnChain(close - 3600)
  t.after(() => chain.stop())
  const { client } = chain
  await assertLocal(client)
  const [owner, agent, next] = Array.from({ length: 3 }, () => privateKeyToAccount(generatePrivateKey()))
  for (const { address } of [owner, agent, next]) await chain.fund(address)
  async function queue(account: typeof owner, to: Address | undefined, data: Hex, tip = 1n) {
    assert.equal(client.chain.id, 31337)
    const signed = await account.signTransaction({
      chainId: 31337,
      nonce: await client.getTransactionCount({ address: account.address }),
      type: 'eip1559',
      gas: 5_000_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: tip,
      to,
      data,
      value: 0n,
    })
    return client.sendRawTransaction({ serializedTransaction: signed })
  }
  async function send(account: typeof owner, to: Address | undefined, data: Hex, ok = true) {
    const hash = await queue(account, to, data)
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout: 6000,
      checkReplacement: false,
    })
    assert.equal(receipt.status, ok ? 'success' : 'reverted')
    return receipt
  }
  async function deploy(data: Hex) {
    const receipt = await send(owner, undefined, data)
    assert(receipt.contractAddress)
    return { address: getAddress(receipt.contractAddress), block: receipt.blockNumber }
  }
  const key = generatePrivateKey(),
    signer = privateKeyToAccount(key).address
  const oracle = (
    await deploy(encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }))
  ).address
  const definitions = [
    definition('BTC', 49000n * 10n ** 8n, BigInt(close)),
    definition('BTC', 50000n * 10n ** 8n, BigInt(close)),
  ]
  const marketData = encodeDeployData({ abi, bytecode, args: [oracle, oracleRuntimeHash, definitions] })
  const net: V3Network = {
    ...publicV3,
    chainId: 31337,
    rpc: chain.rpc,
    oracle,
    signer,
    ...(await deploy(marketData)),
  }
  const sdk = createDelegateClient('local', net)
  async function execute(p: DelegateIntent, plan?: DelegatePlan) {
    const prepared = plan ?? (await sdk.prepare(p))
    assert.equal(prepared.broadcast, false)
    assert.equal(BigInt(prepared.feeWei), BigInt(prepared.gasUnits) * BigInt(prepared.gasPriceWei))
    const tx = await sdk.preflight(p, prepared)
    assert(Object.isFrozen(tx))
    assert.deepEqual(tx, verifyDelegateIntent(p, prepared, net))
    assert.deepEqual(tx, prepared.transaction)
    assert.equal(tx.chainId, 31337)
    assert.equal(tx.value, '0x0')
    const account = [owner, agent, next].find((x) => isAddressEqual(x.address, p.from))
    assert(account)
    const r = await send(account, tx.to, tx.data)
    const verified = await sdk.receipt(p, prepared, r.transactionHash)
    assert.equal(verified.status, 'confirmed')
    assert.equal(verified.action, p.action)
    assert.equal(verified.hash, r.transactionHash)
    assert.equal(verified.confirmations, '1')
    assert.equal(verified.gasPaidWei, String(r.gasUsed * r.effectiveGasPrice))
    assert.equal(verified.amountMicro, prepared.amountMicro)
    if (p.action !== 'deploy') assert.equal(verified.wallet, p.wallet)
    return verified
  }
  const deployment = { action: 'deploy', from: owner.address } as const
  const deployPlan = await sdk.prepare(deployment)
  assert(!Object.hasOwn(deployPlan.transaction, 'to'))
  const launched = await execute(deployment, deployPlan)
  const wallet = launched.wallet
  assert(wallet)
  const initial = await sdk.read(wallet)
  assert.equal(initial.owner, owner.address)
  assert.equal(initial.nonce, '0')
  assert.equal(initial.policy, null)
  assert.equal(initial.balanceMicro, '0')
  const ownerIntent = { from: owner.address, wallet, expectedNonce: '0' }
  const faucet = { ...ownerIntent, action: 'faucet' } as const
  const faucetPlan = await sdk.prepare(faucet)
  const paid = await execute(faucet, faucetPlan)
  assert.equal(paid.amountMicro, '10000000000')
  const policy: DelegatePolicy = {
    agent: agent.address,
    expiresAt: close + 1800,
    yesIds: [1, 2],
    noIds: [2],
    budgetMicro: '90000000',
    dailyMicro: '80000000',
    perTradeMicro: '55000000',
    maxRiskMicro: '70000000',
    maxBuyBps: 6000,
    minSellBps: 4000,
    maxSlippageBps: 100,
  }
  const configure = { ...ownerIntent, action: 'configure', policy } as const
  await execute(configure)
  const authorized = await sdk.read(wallet)
  assert.equal(authorized.nonce, '1')
  assert.equal(authorized.balanceMicro, '10000000000')
  assert.deepEqual(authorized.policy, policy)
  const order: V3Order = { action: 'buy', side: 'YES', shares: 40, marketId: 1 }
  const intent = async (account: typeof owner, fields: V3Order, expectedNonce: string) => {
    const { amountMicro } = await sdk.quote(fields)
    return {
      ...fields,
      from: account.address,
      wallet,
      expectedNonce,
      expectedMicro: amountMicro,
      limitMicro: amountMicro,
    }
  }
  const changes = [
    { ...configure, expectedNonce: '1', policy: { ...policy, dailyMicro: '70000000' } },
    { ...ownerIntent, action: 'rotate', agent: next.address, expectedNonce: '1' },
    { ...ownerIntent, action: 'revoke', expectedNonce: '1' },
  ] as const
  for (const change of changes) {
    await t.test(
      'reconciles ' + change.action + ' after an intervening trade and still checks the exact authority',
      async (ctx) => {
        const snapshot = await client.snapshot()
        try {
          const plan = await sdk.prepare(change)
          const approved = await sdk.preflight(change, plan)
          await execute(await intent(agent, order, '1'))
          await assert.rejects(sdk.preflight(change, plan), { code: 'NONCE_CHANGED' })
          const tx = await send(owner, wallet, approved.data)
          const receipt = await sdk.receipt(change, plan, tx.transactionHash)
          assert.equal(receipt.status, 'confirmed')
          const state = await sdk.read(wallet)
          assert.equal(state.nonce, '3')
          assert.equal(state.marketNonce, '1')
          assert.deepEqual(
            state.policy,
            change.action === 'revoke'
              ? null
              : change.action === 'rotate'
                ? { ...policy, agent: next.address }
                : change.policy,
          )
          const reader = await V3Reader.open(net)
          const raw = await reader.client.getTransactionReceipt({ hash: tx.transactionHash })
          const fake = structuredClone(raw)
          ctx.mock.method(reader.client, 'getTransactionReceipt', async () => fake)
          const rejects = () =>
            assert.rejects(verifyReceipt(reader, change, plan, approved, tx.transactionHash), {
              code: 'EVENT_MISMATCH',
            })
          fake.logs[0].topics[1] = zeroHash
          await rejects()
          fake.logs[0] = structuredClone(raw.logs[0])
          const topics = fake.logs[0].topics
          topics[topics.length - 1] = ('0x' + '2'.padStart(64, '0')) as Hex
          await rejects()
          topics[topics.length - 1] = ('0x' + '4'.padStart(64, '0')) as Hex
          await rejects()
        } finally {
          await client.revert({ id: snapshot })
        }
      },
    )
  }
  await t.test(
    'does not treat another authorization with the same agent as normal order activity',
    async () => {
      const snapshot = await client.snapshot()
      try {
        const change = changes[2]
        const plan = await sdk.prepare(change)
        const approved = await sdk.preflight(change, plan)
        await execute(changes[0])
        const tx = await send(owner, wallet, approved.data)
        await assert.rejects(sdk.receipt(change, plan, tx.transactionHash), { code: 'EVENT_MISMATCH' })
      } finally {
        await client.revert({ id: snapshot })
      }
    },
  )
  await t.test(
    'one block can contain a trade, a rotation and a new agent trade in that order',
    async (ctx) => {
      const snapshot = await client.snapshot()
      try {
        const change = changes[1]
        const plan = await sdk.prepare(change)
        const approved = await sdk.preflight(change, plan)
        const buyOld = await sdk.prepare(await intent(agent, order, '1'))
        const q = await sdk.quote({ ...order, marketId: 2, shares: 2 })
        const buyNew = tradeData({
          id: 2n,
          yes: true,
          buy: true,
          shares: 2n,
          limitMicro: BigInt(q.amountMicro),
          deadline: BigInt(plan.deadline),
          nonce: 3n,
        })
        await client.setAutomine(false)
        const first = await queue(agent, wallet, buyOld.transaction.data, 3n)
        const hash = await queue(owner, wallet, approved.data, 2n)
        const last = await queue(next, wallet, buyNew, 1n)
        await client.mine({ blocks: 1 })
        const block = await client.getBlock()
        assert.deepEqual(block.transactions, [first, hash, last])
        const after = await sdk.read(wallet)
        assert.equal(after.nonce, '4')
        assert.equal(after.marketNonce, '2')
        assert.equal(after.policy?.agent, next.address)
        assert.equal((await sdk.receipt(change, plan, hash)).status, 'confirmed')
        const reader = await V3Reader.open(net)
        const get = reader.client.getTransactionReceipt.bind(reader.client)
        ctx.mock.method(reader.client, 'getTransactionReceipt', async ({ hash: id }: { hash: Hex }) => {
          const receipt = await get({ hash: id })
          return id === last ? { ...receipt, logs: [] } : receipt
        })
        await assert.rejects(verifyReceipt(reader, change, plan, approved, hash), {
          code: 'EVENT_MISMATCH',
        })
      } finally {
        await client.setAutomine(true)
        await client.revert({ id: snapshot })
      }
    },
  )
  await t.test('refuses a changed pool even if no wallet action consumed the ticket nonce', async () => {
    const pending = await intent(agent, { ...order, marketId: 2 }, '1')
    const plan = await sdk.prepare(pending)
    await send(next, net.address, encodeFunctionData({ abi, functionName: 'faucet' }))
    await send(
      next,
      net.address,
      encodeFunctionData({
        abi,
        functionName: 'buy',
        args: [2n, true, 4n, 4000000n, BigInt(plan.deadline), 0n],
      }),
    )
    assert.equal((await sdk.read(wallet)).nonce, '1')
    await assert.rejects(sdk.preflight(pending, plan), { code: 'QUOTE_CHANGED' })
  })
  const buy = await intent(agent, order, '1')
  const buyPlan = await sdk.prepare(buy)
  assert.equal(buyPlan.market?.asset, 'BTC')
  assert.equal(buyPlan.quote?.amountMicro, buy.expectedMicro)

  await t.test(
    'rejects unsupported contracts, unbound deploy data, missing fees and unrecognized fields',
    async () => {
      await assert.rejects(sdk.read(net.address), { code: 'UNVERIFIED_WALLET' })
      const other = createDelegateClient('local', { ...net, ...(await deploy(marketData)) })
      await assert.rejects(other.read(wallet), { code: 'WRONG_SERIES' })
      await assert.rejects(other.preflight(deployment, deployPlan), { code: 'WRONG_SERIES' })
      await assert.rejects(
        sdk.prepare({ action: 'deploy', from: privateKeyToAccount(generatePrivateKey()).address }),
        { code: 'GAS_REQUIRED' },
      )
      const damaged = (change: (x: DelegatePlan) => void) => {
        const copy = structuredClone(buyPlan)
        change(copy)
        assert.throws(() => verifyDelegateIntent(buy, copy, net))
      }
      damaged((x) => {
        x.markets = other.markets
      })
      damaged((x) => {
        x.transaction.to = owner.address
      })
      damaged((x) => {
        x.transaction.data = '0x'
      })
      damaged((x) => {
        x.transaction.from = next.address
      })
      damaged((x) => {
        Object.assign(x.transaction, { accessList: [] })
      })
      damaged((x) => {
        x.inputHash = zeroHash
      })
      damaged((x) => {
        x.feeWei = '1'
      })
      damaged((x) => {
        x.gasUnits = '4000000'
        x.feeWei = String(BigInt(x.gasPriceWei) * 4000000n)
      })
      damaged((x) => {
        x.gasPriceWei = '500000000001'
        x.feeWei = String(BigInt(x.gasUnits) * 500000000001n)
      })
      damaged((x) => {
        x.deadline += 1
      })
      damaged((x) => {
        x.expiresAt += 60
      })
      damaged((x) => {
        x.quote!.amountMicro = '1'
      })
      damaged((x) => {
        x.market!.question = 'Incorrect terms'
      })
      damaged((x) => {
        x.state!.nonce = '8'
      })
      damaged((x) => {
        x.state!.riskMicro = '10'
      })
      damaged((x) => {
        x.state!.policy!.yesIds = []
      })
      damaged((x) => {
        x.state!.policy!.maxBuyBps = 4999
      })
      damaged((x) => {
        x.state!.policy!.maxSlippageBps = 0
      })
      damaged((x) => {
        x.state!.policy!.dailyMicro = '1'
      })
      damaged((x) => {
        x.state!.policy!.maxRiskMicro = '1'
      })
      damaged((x) => {
        x.state!.policy!.budgetMicro = '1'
      })
      const stale = structuredClone(buyPlan)
      stale.state!.balanceMicro = '9999999999'
      await assert.rejects(sdk.preflight(buy, stale), { code: 'WALLET_CHANGED' })
      await assert.rejects(sdk.preflight(buy, { ...buyPlan, feeWei: '0', gasPriceWei: '0' }), {
        code: 'GAS_CHANGED',
      })
      await assert.rejects(
        sdk.prepare({ ...configure, expectedNonce: '1', policy: { ...policy, yesIds: [1, 1] } }),
        { code: 'INVALID_SCOPE' },
      )
      await assert.rejects(
        sdk.prepare({ ...configure, expectedNonce: '1', policy: { ...policy, yesIds: [1, 3] } }),
        { code: 'INVALID_SCOPE' },
      )
      await assert.rejects(
        sdk.prepare({ ...configure, expectedNonce: '1', policy: { ...policy, agent: wallet } }),
        { code: 'INVALID_AGENT' },
      )
    },
  )
  await t.test(
    'checks both quoted amount and user limit against caller, scope, budget and price',
    async () => {
      await assert.rejects(sdk.prepare({ ...buy, from: owner.address }), { code: 'OWNER_EXIT_ONLY' })
      await assert.rejects(sdk.prepare({ ...buy, from: next.address }), { code: 'NOT_AUTHORIZED' })
      await assert.rejects(sdk.prepare({ ...buy, side: 'NO' }), { code: 'OUT_OF_SCOPE' })
      await assert.rejects(sdk.prepare({ ...buy, expectedNonce: '0' }), { code: 'NONCE_CHANGED' })
      await assert.rejects(sdk.prepare({ ...buy, expectedMicro: '20000000' }), { code: 'QUOTE_CHANGED' })
      await assert.rejects(sdk.prepare({ ...buy, limitMicro: '20300000' }), { code: 'SLIPPAGE_LIMIT' })
      await assert.rejects(sdk.prepare({ ...buy, limitMicro: '1' }))
      await assert.rejects(sdk.prepare({ ...buy, limitMicro: '21050000' }))
      await assert.rejects(sdk.prepare(await intent(agent, { ...order, shares: 120 }, '1')), {
        code: 'TRADE_LIMIT',
      })
      await assert.rejects(sdk.prepare(await intent(agent, { ...order, action: 'sell' }, '1')), {
        code: 'INSUFFICIENT_POSITION',
      })
      await assert.rejects(
        sdk.prepare({
          ...ownerIntent,
          action: 'withdraw',
          from: agent.address,
          expectedNonce: '1',
          amountMicro: '1',
        }),
        { code: 'NOT_AUTHORIZED' },
      )
      await assert.rejects(
        sdk.prepare({
          ...ownerIntent,
          action: 'withdraw',
          expectedNonce: '1',
          amountMicro: '10000000001',
        }),
        { code: 'INSUFFICIENT_BALANCE' },
      )
      await assert.rejects(sdk.prepare({ ...faucet, expectedNonce: '1' }), { code: 'FAUCET_CLAIMED' })
      await assert.rejects(sdk.receipt(buy, buyPlan, zeroHash), { code: 'RECEIPT_PENDING' })
    },
  )
  const committed = structuredClone(buyPlan)
  const running = sdk.preflight(buy, committed)
  committed.transaction.to = agent.address
  committed.state!.nonce = '900'
  assert.equal((await running).to, wallet)
  const bought = await execute(buy, buyPlan)
  await t.test('refuses a modified token transfer even if the wallet event is intact', async (ctx) => {
    const reader = await V3Reader.open(net)
    const r = await reader.client.getTransactionReceipt({ hash: bought.hash })
    const tampered = structuredClone(r)
    tampered.logs[1].data = zeroHash
    ctx.mock.method(reader.client, 'getTransactionReceipt', async () => tampered)
    await assert.rejects(verifyReceipt(reader, buy, buyPlan, buyPlan.transaction, bought.hash), {
      code: 'EVENT_MISMATCH',
    })
  })
  const state = await sdk.read(wallet)
  assert.equal(state.spentMicro, buy.expectedMicro)
  assert.equal(state.positions[0].yes, '40')
  assert.equal(state.nonce, '2')
  assert.equal(state.marketNonce, '1')
  assert.equal(state.riskMicro, state.spentMicro)
  assert.equal(state.dailySpentMicro, state.spentMicro)
  await t.test(
    'rejects a consumed order, unrelated receipts and stale quotes even with a permissive limit',
    async () => {
      await assert.rejects(sdk.preflight(buy, buyPlan), { code: 'NONCE_CHANGED' })
      await assert.rejects(sdk.receipt(faucet, faucetPlan, bought.hash), { code: 'RECEIPT_MISMATCH' })
      await assert.rejects(sdk.prepare({ ...buy, expectedNonce: '2', limitMicro: '20100000' }), {
        code: 'QUOTE_CHANGED',
      })
      const replay = await send(agent, wallet, buyPlan.transaction.data, false)
      const rejected = await sdk.receipt(buy, buyPlan, replay.transactionHash)
      assert.equal(rejected.status, 'failed')
      assert.equal(rejected.amountMicro, undefined)
      const moved = await sdk.read(wallet)
      assert.equal(moved.nonce, '2')
      assert.equal(moved.spentMicro, buy.expectedMicro)
    },
  )
  const sell = await intent(agent, { ...order, action: 'sell', shares: 10 }, '2')
  await execute(sell)
  const held = await sdk.read(wallet)
  assert.equal(held.positions[0].yes, '30')
  assert.equal(held.marketNonce, '2')
  assert.equal(held.nonce, '3')
  assert.equal(held.spentMicro, state.spentMicro)
  assert(BigInt(held.openCostMicro) < BigInt(state.openCostMicro))
  const blocked = await intent(agent, { ...order, marketId: 2, shares: 5 }, '3')
  const blockedPlan = await sdk.prepare(blocked)
  const rotate = { ...ownerIntent, action: 'rotate', expectedNonce: '3', agent: next.address } as const
  await execute(rotate)
  await t.test('a key change invalidates previous agent reviews and never restores spend', async () => {
    await assert.rejects(sdk.preflight(blocked, blockedPlan), { code: 'NONCE_CHANGED' })
    await assert.rejects(sdk.prepare({ ...blocked, expectedNonce: '4' }), { code: 'NOT_AUTHORIZED' })
    const rotated = await sdk.read(wallet)
    assert.equal(rotated.policy?.agent, next.address)
    assert.equal(rotated.spentMicro, state.spentMicro)
    const tx = await send(agent, wallet, blockedPlan.transaction.data, false)
    assert.equal((await sdk.receipt(blocked, blockedPlan, tx.transactionHash)).status, 'failed')
  })
  const buyAgain = { ...blocked, from: next.address, expectedNonce: '4' }
  await execute(buyAgain)
  const revoke = { ...ownerIntent, action: 'revoke', expectedNonce: '5' } as const
  const exitBefore = await intent(next, { ...order, action: 'sell', shares: 2 }, '5')
  const oldReview = await sdk.prepare(exitBefore)
  await execute(revoke)
  await assert.rejects(sdk.preflight(exitBefore, oldReview), { code: 'NONCE_CHANGED' })
  const disabled = await sdk.read(wallet)
  assert.equal(disabled.active, false)
  assert.equal(disabled.policy, null)
  await execute(await intent(owner, { ...order, action: 'sell', shares: 2 }, '6'))
  await execute({ ...configure, expectedNonce: '7' })
  const restored = await sdk.read(wallet)
  assert.equal(restored.spentMicro, disabled.spentMicro)
  assert.equal(restored.positions[0].yes, '28')
  assert.equal(restored.positions[1].yes, '5')
  const withdraw = {
    ...ownerIntent,
    action: 'withdraw',
    expectedNonce: '8',
    amountMicro: '1000000',
  } as const
  const outdated = await sdk.prepare(withdraw)
  await chain.advance(outdated.expiresAt)
  await assert.rejects(sdk.preflight(withdraw, outdated), { code: 'STALE_QUOTE' })
  await execute(withdraw)
  await t.test('withdrawal only pays the owner and does not alter the wallet trading nonce', async () => {
    const after = await sdk.read(wallet)
    assert.equal(after.nonce, '8')
    assert.equal(after.balanceMicro, String(BigInt(restored.balanceMicro) - 1000000n))
    assert.equal(
      await client.readContract({
        address: net.address,
        abi,
        functionName: 'balanceOf',
        args: [owner.address],
      }),
      1000000n,
    )
  })
  await chain.advance(close + 120)
  const proof = await signObservation({ chainId: 31337, oracle, signer }, oracleClose[0], key)
  for (const id of [1n, 2n]) {
    await send(
      owner,
      net.address,
      encodeFunctionData({ abi, functionName: 'settle', args: [id, id === 1n ? proof : '0x'] }),
    )
  }
  const win = { action: 'claim', marketId: 1, from: agent.address, wallet, expectedNonce: '8' } as const
  await t.test(
    'a claim before revocation advances the wallet nonce without increasing the market nonce',
    async () => {
      const snapshot = await client.snapshot()
      try {
        const change = { ...changes[2], expectedNonce: '8' }
        const plan = await sdk.prepare(change)
        const approved = await sdk.preflight(change, plan)
        await execute(win)
        const tx = await send(owner, wallet, approved.data)
        assert.equal((await sdk.receipt(change, plan, tx.transactionHash)).status, 'confirmed')
        const after = await sdk.read(wallet)
        assert.equal(after.marketNonce, '4')
        assert.equal(after.nonce, '10')
        assert.equal(after.policy, null)
      } finally {
        await client.revert({ id: snapshot })
      }
    },
  )
  assert.equal((await execute(win)).amountMicro, '28000000')
  await assert.rejects(sdk.prepare({ ...win, expectedNonce: '9' }), { code: 'NOT_CLAIMABLE' })
  await chain.advance(policy.expiresAt)
  await t.test(
    'expired agent cannot claim, owner can collect zero and verify historical receipts',
    async () => {
      const loss = { ...win, marketId: 2, expectedNonce: '9' }
      await assert.rejects(sdk.prepare(loss), { code: 'EXPIRED' })
      assert.equal((await execute({ ...loss, from: owner.address })).amountMicro, '0')
      const settled = await sdk.read(wallet)
      assert.equal(settled.openCostMicro, '0')
      assert.equal(settled.riskMicro, settled.lossMicro)
      assert(BigInt(settled.lossMicro) > 0n)
      assert.equal(settled.active, false)
      assert.equal(settled.positions.filter((p) => p.claimed).length, 2)
      assert.equal(settled.nonce, '10')
      assert.equal(settled.marketNonce, '4')
      assert.equal((await sdk.receipt(buy, buyPlan, bought.hash)).amountMicro, buy.expectedMicro)
      assert.equal((await sdk.receipt(deployment, deployPlan, launched.hash)).wallet, wallet)
      assert.equal((await sdk.receipt(faucet, faucetPlan, paid.hash)).status, 'confirmed')
    },
  )
})
