import { after, before, test } from 'node:test'
import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { setTimeout as delay } from 'node:timers/promises'
import {
  type Address,
  type Hash,
  createTestClient,
  getContract,
  http,
  keccak256,
  parseEventLogs,
  publicActions,
  walletActions,
} from 'viem'
import { foundry } from 'viem/chains'
import { abi, bytecode, chainIds, runtimeHash } from '../src/web3/contract'
import { afterTradeBps, curveQuote } from '../src/web3/pricing'

// No environment URL or private key is accepted. The entire suite uses a throwaway loopback chain.
function localClient(port: number) {
  return createTestClient({
    mode: 'anvil',
    chain: foundry,
    transport: http('http://127.0.0.1:' + port, { retryCount: 0, timeout: 3000 }),
    cacheTime: 0,
    pollingInterval: 20,
  })
    .extend(publicActions)
    .extend(walletActions)
}

let node: ChildProcess
let client: ReturnType<typeof localClient>
let owner: Address, alice: Address, bob: Address, carol: Address

before(async () => {
  const socket = createServer()
  socket.listen(0, '127.0.0.1')
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  node = spawn(
    process.execPath,
    [
      'node_modules/@foundry-rs/anvil/bin.mjs',
      '--host',
      '127.0.0.1',
      '--port',
      String(port),
      '--chain-id',
      String(foundry.id),
      '--quiet',
      '--no-cors',
      '--mnemonic-random',
      '--accounts',
      '6',
    ],
    { stdio: 'ignore' },
  )
  client = localClient(port)
  for (let i = 0; i < 100; i++) {
    assert.equal(node.exitCode, null, 'Could not start isolated Anvil')
    if ((await client.getChainId().catch(() => 0)) === foundry.id) {
      ;[owner, alice, bob, carol] = await client.getAddresses()
      assert.ok(carol)
      return
    }
    await delay(50)
  }
  throw new Error('Local Anvil did not start')
})

after(() => {
  node?.kill('SIGTERM')
})

async function mined(hash: Promise<Hash>) {
  const receipt = await client.waitForTransactionReceipt({ hash: await hash, timeout: 6000 })
  assert.equal(receipt.status, 'success')
  return receipt
}

async function deploy() {
  const receipt = await mined(client.deployContract({ abi, bytecode, account: owner }))
  assert.ok(receipt.contractAddress)
  return getContract({ address: receipt.contractAddress, abi, client })
}

const day = 86_400n
const credit = 1_000_000n
const at = async (timestamp: bigint) => {
  await client.setNextBlockTimestamp({ timestamp })
  await client.mine({ blocks: 1 })
  assert.equal((await client.getBlock()).timestamp, timestamp)
}

async function setup(bps = 6000n) {
  const x = await deploy()
  const close = (await client.getBlock()).timestamp + day
  for (const account of [alice, bob]) await mined(x.write.faucet({ account }))
  await mined(
    x.write.createMarket(['事件会发生吗？', '以测试结果为准。', close, bps], { account: owner }),
  )
  return { x, close }
}

test('runtime is pinned and nonpayable, only allowlisted chains accept deployment or changes', async () => {
  const x = await deploy()
  const code = await client.getCode({ address: x.address })
  assert.ok(code)
  assert.equal(keccak256(code), runtimeHash)
  assert.equal(await x.read.owner(), owner)
  assert.equal(await x.read.marketCount(), 0n)
  assert.deepEqual([...chainIds], [31337, 11155111, 84532, 84538453, 42431])
  assert.ok(
    abi.every((item) => !('stateMutability' in item) || String(item.stateMutability) !== 'payable'),
  )
  await assert.rejects(client.call({ account: alice, to: x.address, value: 1n }), /revert/i)
  assert.equal(await client.getBalance({ address: x.address }), 0n)

  // Anvil 1.7 expects a JSON number here (viem's test wrapper currently sends hex).
  const setChainId = (chainId: number) =>
    client.transport.request({ method: 'anvil_setChainId', params: [chainId] })
  try {
    for (const chainId of chainIds) {
      await setChainId(chainId)
      assert.equal((await client.call({ account: owner, data: bytecode })).data, code)
    }
    // The ID change only runs on the ephemeral node, no public RPC or broadcasts.
    await setChainId(1)
    await assert.rejects(client.call({ account: owner, data: bytecode }), /revert/i)
    await assert.rejects(x.simulate.faucet({ account: alice }), /UnsupportedNetwork/)
  } finally {
    await setChainId(foundry.id)
  }
})

test('one-time credit, authority separation, market bounds and initial reserves', async () => {
  const x = await deploy()
  const now = (await client.getBlock()).timestamp
  const close = now + day
  const admin = { account: owner }
  const unauthorised = { account: alice }
  const funded = await mined(x.write.faucet(unauthorised))
  assert.equal(parseEventLogs({ abi, logs: funded.logs, eventName: 'Funded' })[0].args.amount, credit)
  assert.deepEqual(await x.read.account([alice]), { funded: true, balance: credit, nonce: 0n })
  await assert.rejects(x.simulate.faucet(unauthorised), /AlreadyFunded/)
  await assert.rejects(x.read.market([0n]), /MarketMissing/)
  await assert.rejects(x.read.position([1n, alice]), /MarketMissing/)
  await assert.rejects(x.simulate.createMarket(['Q', 'R', close, 5000n], unauthorised), /NotOwner/)
  for (const args of [
    ['', 'R', close, 5000n],
    ['Q', '', close, 5000n],
    ['问'.repeat(171), 'R', close, 5000n],
    ['Q', '规'.repeat(683), close, 5000n],
    ['Q', 'R', now, 5000n],
    ['Q', 'R', now + 366n * day, 5000n],
    ['Q', 'R', close, 99n],
    ['Q', 'R', close, 9901n],
  ] as const)
    await assert.rejects(x.simulate.createMarket(args, admin), /InvalidMarket/)

  const question = '问'.repeat(170) + 'Q?'
  const rules = '规'.repeat(682) + 'R.'
  const created = await mined(x.write.createMarket([question, rules, close, 4000n], admin))
  assert.equal(parseEventLogs({ abi, logs: created.logs, eventName: 'MarketCreated' })[0].args.id, 1n)
  assert.deepEqual(await x.read.market([1n]), {
    question,
    rules,
    closesAt: close,
    yesBps: 4000n,
    yesReserve: 1_200_000n,
    noReserve: 800_000n,
    volume: 0n,
    paused: false,
    result: 0n,
    kind: 0n,
    target: 0n,
    progress: 0n,
  })
  await assert.rejects(x.simulate.setPaused([1n, true], unauthorised), /NotOwner/)
  await assert.rejects(x.simulate.resolve([1n, true], unauthorised), /NotOwner/)
  await assert.rejects(x.simulate.resolve([1n, true], admin), /ResolutionUnavailable/)
  await assert.rejects(x.simulate.voidMarket([1n], unauthorised), /ResolutionUnavailable/)
  await assert.rejects(x.simulate.claim([1n], unauthorised), /NotResolved/)
  await mined(x.write.setPaused([1n, true], admin))
  assert.equal((await x.read.market([1n])).paused, true)
  await assert.rejects(x.read.quote([1n, true, true, 2n]), /TradingPaused/)
  await assert.rejects(x.simulate.buy([1n, true, 1n, 100n, close, 0n], unauthorised), /TradingPaused/)
  await mined(x.write.setPaused([1n, false], admin))
  assert.equal((await x.read.market([1n])).paused, false)
})

test('quantity, stale quotes, nonce replay, expiry and balances on real mined fills', async () => {
  const { x, close } = await setup()
  const a = { account: alice }
  const initial = await x.read.quote([1n, true, true, 100n])
  const before = await x.read.market([1n])
  for (const units of [0n, 10001n, 2n ** 255n]) {
    await assert.rejects(x.read.quote([1n, true, true, units]), /InvalidShares/)
  }
  await assert.rejects(x.simulate.buy([1n, true, 100n, initial, 0n, 0n], a), /OrderExpired/)
  await assert.rejects(
    x.simulate.buy([1n, true, 100n, initial, close, 0n], { account: carol }),
    /InsufficientBalance/,
  )
  await assert.rejects(x.simulate.sell([1n, false, 10n, 1n, close, 0n], a), /InsufficientShares/)
  assert.deepEqual(await x.read.market([1n]), before)

  await mined(x.write.buy([1n, true, 1_000n, 100_000n, close, 0n], { account: bob }))
  await assert.rejects(x.simulate.buy([1n, true, 100n, initial, close, 0n], a), /PriceLimit/)
  const cost = await x.read.quote([1n, true, true, 100n])
  assert.ok(cost > initial)
  const buy = await mined(x.write.buy([1n, true, 100n, cost, close, 0n], a))
  const event = parseEventLogs({ abi, logs: buy.logs, eventName: 'Traded' })[0].args
  assert.equal(event.user.toLowerCase(), alice.toLowerCase())
  assert.deepEqual(
    { ...event, user: alice },
    { id: 1n, user: alice, yes: true, isBuy: true, shares: 100n, amount: cost, nonce: 0n },
  )
  const afterBuy = await x.read.account([alice])
  assert.deepEqual(afterBuy, { balance: credit - cost, funded: true, nonce: 1n })
  await assert.rejects(x.simulate.buy([1n, true, 100n, cost, close, 0n], a), /InvalidNonce/)
  await assert.rejects(x.simulate.sell([1n, true, 10n, 1n, close, 0n], a), /InvalidNonce/)
  await assert.rejects(x.simulate.sell([1n, true, 101n, 1n, close, 1n], a), /InsufficientShares/)
  const proceeds = await x.read.quote([1n, true, false, 100n])
  assert.ok(proceeds <= cost)
  await assert.rejects(x.simulate.sell([1n, true, 100n, proceeds + 1n, close, 1n], a), /PriceLimit/)
  assert.deepEqual(await x.read.account([alice]), afterBuy)
  await mined(x.write.sell([1n, true, 100n, proceeds, close, 1n], a))
  assert.equal((await x.read.account([alice])).balance, credit - cost + proceeds)
  assert.equal((await x.read.position([1n, alice])).yes, 0n)
  const current = await x.read.market([1n])
  assert.ok(current.yesReserve * current.noReserve >= before.yesReserve * before.noReserve)
  await assert.rejects(x.simulate.faucet(a), /AlreadyFunded/)
})

test('owner settlement handles both outcomes, paused markets, losers and one-time redemption', async () => {
  const { x, close } = await setup()
  const admin = { account: owner }
  await mined(x.write.createMarket(['Q2', 'rules', close, 5000n], admin))
  for (const account of [alice, bob]) {
    await mined(x.write.buy([1n, account === alice, 8n, 800n, close, 0n], { account }))
    await assert.rejects(x.simulate.buy([2n, false, 12n, 1200n, close, 0n], { account }), /InvalidNonce/)
    await mined(x.write.buy([2n, false, 12n, 1200n, close, 1n], { account }))
  }
  await mined(x.write.setPaused([1n, true], admin))
  await at(close)
  await assert.rejects(x.simulate.setPaused([1n, false], admin), /TradingClosed/)
  await assert.rejects(
    x.simulate.buy([2n, true, 1n, 100n, close, 2n], { account: alice }),
    /TradingClosed/,
  )
  await assert.rejects(
    x.simulate.sell([1n, true, 1n, 1n, close, 2n], { account: alice }),
    /TradingClosed/,
  )
  await assert.rejects(x.simulate.voidMarket([1n], admin), /ResolutionUnavailable/)
  await assert.rejects(x.simulate.resolve([1n, false], { account: bob }), /NotOwner/)
  await mined(x.write.resolve([1n, true], admin))
  await mined(x.write.resolve([2n, false], admin))
  assert.equal((await x.read.market([1n])).result, 1n)
  assert.equal((await x.read.market([2n])).result, 2n)
  await assert.rejects(x.simulate.resolve([1n, false], admin), /AlreadyResolved/)
  await assert.rejects(x.simulate.voidMarket([2n], admin), /AlreadyResolved/)
  await assert.rejects(x.simulate.claim([1n], admin), /NoPosition/)
  for (const account of [alice, bob]) {
    const start = await x.read.account([account])
    const win = account === alice ? 800n : 0n
    const r = await mined(x.write.claim([1n], { account }))
    assert.equal(parseEventLogs({ abi, logs: r.logs, eventName: 'Claimed' })[0].args.payout, win)
    await assert.rejects(x.simulate.claim([1n], { account }), /AlreadyClaimed/)
    await mined(x.write.claim([2n], { account }))
    assert.equal((await x.read.position([1n, account])).claimed, true)
    assert.equal((await x.read.position([2n, account])).payout, 1200n)
    assert.equal((await x.read.account([account])).balance, start.balance + win + 1200n)
  }
})

test('missed resolution window voids at exactly 24h for 50 cents on either side', async () => {
  const { x, close } = await setup(9300n)
  const a = { account: alice }
  await mined(x.write.buy([1n, true, 3n, 300n, close, 0n], a))
  await mined(x.write.buy([1n, false, 2n, 200n, close, 1n], a))
  await at(close + day - 1n)
  await x.simulate.resolve([1n, true], { account: owner })
  await assert.rejects(x.simulate.voidMarket([1n], { account: carol }), /ResolutionUnavailable/)
  await at(close + day)
  await assert.rejects(x.simulate.resolve([1n, true], { account: owner }), /ResolutionUnavailable/)
  await mined(x.write.voidMarket([1n], { account: carol }))
  await assert.rejects(x.simulate.voidMarket([1n], a), /AlreadyResolved/)
  assert.equal((await x.read.market([1n])).result, 3n)
  await mined(x.write.claim([1n], a))
  assert.deepEqual(await x.read.position([1n, alice]), { yes: 3n, no: 2n, claimed: true, payout: 250n })
  await assert.rejects(x.simulate.claim([1n], a), /AlreadyClaimed/)
})

test('permissionless rounds have independent windows and objective outcomes, never owner overrides', async () => {
  const { x } = await setup()
  const guest = { account: carol }
  const admin = { account: owner }
  await assert.rejects(x.simulate.settleRound([1n], guest), /WrongMarketKind/)
  for (const k of [0n, 4n]) await assert.rejects(x.simulate.openRound([k], guest), /InvalidKind/)
  const deadlines: bigint[] = []
  for (const kind of [1n, 2n, 3n]) {
    assert.equal(await x.read.activeRound([kind]), 0n)
    const r = await mined(x.write.openRound([kind], guest))
    const id = kind + 1n
    const start = (await client.getBlock({ blockNumber: r.blockNumber })).timestamp
    const m = await x.read.market([id])
    deadlines.push(m.closesAt)
    assert.equal(m.closesAt, start + [1n, 3n, 7n][Number(kind - 1n)] * day)
    assert.ok(m.question.length > 0 && m.rules.length > 0)
    assert.equal(m.kind, kind)
    assert.equal(m.yesBps, 5000n)
    assert.equal(m.progress, 0n)
    assert.equal(m.target, [100_000n, 5n, 500n][Number(kind - 1n)])
    assert.equal(await x.read.activeRound([kind]), id)
    assert.equal(parseEventLogs({ abi, logs: r.logs, eventName: 'RoundOpened' })[0].args.id, id)
    await assert.rejects(x.simulate.openRound([kind], admin), /RoundActive/)
    await assert.rejects(x.simulate.setPaused([id, true], admin), /WrongMarketKind/)
    await assert.rejects(x.simulate.settleRound([id], admin), /ResolutionUnavailable/)
  }
  async function trade(id: bigint, account: Address, yes: boolean, shares: bigint, buy = true) {
    const { nonce } = await x.read.account([account])
    const args = [id, yes, shares, buy ? shares * 100n : 1n, deadlines[Number(id - 2n)], nonce] as const
    await mined(buy ? x.write.buy(args, { account }) : x.write.sell(args, { account }))
  }

  await trade(2n, alice, true, 1100n)
  const buyVolume = (await x.read.market([2n])).progress
  assert.ok(buyVolume < 100000n)
  await trade(2n, alice, true, 1100n, false)
  const volume = await x.read.market([2n])
  assert.ok(volume.progress >= 100000n)
  assert.equal(volume.progress, volume.volume)
  assert.ok((await x.read.account([alice])).balance <= credit)

  await trade(3n, alice, true, 1n)
  await trade(3n, alice, false, 2n)
  await trade(3n, alice, true, 1n, false)
  assert.equal((await x.read.market([3n])).progress, 1n)
  const all = await client.getAddresses()
  for (const account of [bob, carol, all[4], all[5]]) {
    if (account !== bob) await mined(x.write.faucet({ account }))
    await trade(3n, account, false, 1n)
  }
  assert.equal((await x.read.market([3n])).progress, 5n)
  await trade(4n, alice, true, 510n)
  await trade(4n, alice, true, 11n, false)
  await trade(4n, bob, false, 20n)
  assert.equal((await x.read.market([4n])).progress, 499n)

  for (const id of [2n, 3n, 4n]) {
    await at(deadlines[Number(id - 2n)])
    await assert.rejects(x.simulate.resolve([id, false], admin), /WrongMarketKind/)
    await assert.rejects(x.simulate.voidMarket([id], guest), /WrongMarketKind/)
    await assert.rejects(x.simulate.openRound([id - 1n], guest), /RoundActive/)
    await assert.rejects(x.read.quote([id, true, true, 1n]), /TradingClosed/)
    await mined(x.write.settleRound([id], guest))
    assert.equal((await x.read.market([id])).result, id === 4n ? 2n : 1n)
    await assert.rejects(x.simulate.settleRound([id], guest), /AlreadyResolved/)
    await mined(x.write.openRound([id - 1n], { account: bob }))
    const next = await x.read.activeRound([id - 1n])
    assert.equal(next, id + 3n)
    assert.equal((await x.read.market([next])).progress, 0n)
  }
  await mined(x.write.claim([4n], { account: bob }))
  assert.equal((await x.read.position([4n, bob])).payout, 2000n)
  await assert.rejects(x.simulate.claim([4n], { account: bob }), /AlreadyClaimed/)
})

test('binary search quotes are tight at AMM boundaries and never burn shares for zero proceeds', async () => {
  const x = await deploy()
  const close = (await client.getBlock()).timestamp + day
  let id = 0n
  for (const bps of [100n, 1250n, 3333n, 5000n, 9900n]) {
    await mined(x.write.createMarket(['Rounding', 'Fixture', close, bps], { account: owner }))
    id++
    const m = await x.read.market([id])
    for (const yes of [true, false])
      for (const buy of [true, false]) {
        const a = yes ? m.yesReserve : m.noReserve
        const b = yes ? m.noReserve : m.yesReserve
        const k = a * b
        for (const shares of [1n, 2n, 199n, 200n, 201n, 5000n, 10000n]) {
          const q = 100n * shares
          const product = (t: bigint) => (buy ? (a + t - q) * (b + t) : (a + q - t) * (b - t))
          const local = curveQuote(m, yes, buy, shares)
          const order = x.read.quote([id, yes, buy, shares])
          if (!buy && product(1n) < k) {
            await assert.rejects(order, /NoProceeds/)
            assert.equal(local, undefined)
            continue
          }
          const amount = await order
          assert.equal(local, amount)
          assert.ok(amount >= 1n && amount <= q)
          assert.ok(product(amount) >= k)
          assert.ok(product(buy ? amount - 1n : amount + 1n) < k)
        }
      }
  }
})

test('multi-user path preserves reserve and point accounting after every buy and sale', async () => {
  const { x, close } = await setup(4711n)
  let random = 12345
  const next = () => {
    random = (random * 48271) % 2147483647
    return BigInt(random)
  }
  const initial = await x.read.market([1n])
  let current = initial
  let volume = 0n,
    net = 0n,
    yesHeld = 0n,
    noHeld = 0n
  for (let i = 0; i < 48; i++) {
    const account = next() % 2n === 0n ? alice : bob
    const yes = next() % 2n === 0n
    const position = await x.read.position([1n, account])
    const available = yes ? position.yes : position.no
    const buy = available === 0n || next() % 2n === 0n
    const qty = 1n + (next() % (buy ? 250n : available))
    const { balance, nonce } = await x.read.account([account])
    const cost = await x.read.quote([1n, yes, buy, qty])
    assert.equal(curveQuote(current, yes, buy, qty), cost)
    const args = [1n, yes, qty, cost, close, nonce] as const
    await mined(buy ? x.write.buy(args, { account }) : x.write.sell(args, { account }))
    const signed = buy ? 1n : -1n
    net += cost * signed
    volume += cost
    if (yes) yesHeld += signed * qty
    else noHeld += signed * qty
    const updated = await x.read.market([1n])
    assert.equal(afterTradeBps(current, yes, buy, qty, cost), updated.yesBps)
    assert.ok(updated.yesReserve > 0n && updated.noReserve > 0n)
    assert.ok(updated.yesReserve * updated.noReserve >= current.yesReserve * current.noReserve)
    assert.equal(updated.yesReserve + yesHeld * 100n, initial.yesReserve + net)
    assert.equal(updated.noReserve + noHeld * 100n, initial.noReserve + net)
    assert.ok(updated.yesBps > 0n && updated.yesBps < 10000n)
    assert.equal(updated.volume, volume)
    assert.deepEqual(await x.read.account([account]), {
      balance: balance - cost * signed,
      nonce: nonce + 1n,
      funded: true,
    })
    current = updated
  }
  const [a, b] = await Promise.all([x.read.account([alice]), x.read.account([bob])])
  assert.equal(a.balance + b.balance + net, 2n * credit)
})

test('mined duplicates, adverse sales and expired orders revert all storage and events', async () => {
  const x = await deploy()
  const a = { account: alice }
  await mined(x.write.openRound([2n], a))
  await mined(x.write.faucet(a))
  const { closesAt } = await x.read.market([1n])
  const buy = [1n, true, 50n, 5000n, closesAt, 0n] as const
  await mined(x.write.buy(buy, a))
  const snapshot = () =>
    Promise.all([x.read.market([1n]), x.read.account([alice]), x.read.position([1n, alice])])
  const saved = await snapshot()
  // Explicit gas bypasses estimation so Anvil mines the rejected transactions as well.
  const request = { account: alice, gas: 500_000n }
  for (const send of [
    () => x.write.buy(buy, request),
    () => x.write.sell([1n, true, 1n, 100n, closesAt, 1n], request),
    () => x.write.sell([1n, true, 51n, 1n, closesAt, 1n], request),
    () => x.write.sell([1n, true, 1n, 1n, 0n, 1n], request),
  ]) {
    const receipt = await client.waitForTransactionReceipt({ hash: await send(), timeout: 6000 })
    assert.equal(receipt.status, 'reverted')
    assert.equal(receipt.logs.length, 0)
    assert.deepEqual(await snapshot(), saved)
  }
})

test('opposite-side round trips do not mint credits, even near extreme prices', async () => {
  const x = await deploy()
  const a = { account: alice }
  const close = (await client.getBlock()).timestamp + day
  await mined(x.write.faucet(a))
  for (const bps of [100n, 5000n, 9900n]) {
    await mined(x.write.createMarket(['Complete pair', 'Whole lots', close, bps], { account: owner }))
    const id = await x.read.marketCount()
    const { balance, nonce } = await x.read.account([alice])
    const first = bps > 5000n
    const qty = 3_000n
    await mined(x.write.buy([id, first, qty, qty * 100n, close, nonce], a))
    await mined(x.write.buy([id, !first, qty, qty * 100n, close, nonce + 1n], a))
    const paid = balance - (await x.read.account([alice])).balance
    assert.ok(paid >= qty * 100n)
    await mined(x.write.sell([id, !first, qty, 1n, close, nonce + 2n], a))
    await mined(x.write.sell([id, first, qty, 1n, close, nonce + 3n], a))
    assert.ok((await x.read.account([alice])).balance <= balance)
    assert.deepEqual(await x.read.position([id, alice]), { yes: 0n, no: 0n, claimed: false, payout: 0n })
  }
})

test('a new round cannot reset another round, exactly 500 YES settles YES, old deadlines never reopen', async () => {
  const x = await deploy()
  const a = { account: alice }
  await mined(x.write.faucet(a))
  for (const kind of [1n, 2n, 3n]) await mined(x.write.openRound([kind], a))
  const { closesAt } = await x.read.market([3n])
  await mined(x.write.buy([3n, true, 500n, 50_000n, closesAt, 0n], a))
  await at(closesAt + 2n * day)
  for (const id of [1n, 2n, 3n]) {
    await assert.rejects(x.simulate.voidMarket([id], a), /WrongMarketKind/)
    await mined(x.write.settleRound([id], { account: carol }))
    const m = await x.read.market([id])
    assert.equal(m.result, id === 3n ? 1n : 2n)
    await mined(x.write.openRound([id], { account: bob }))
    const newId = await x.read.activeRound([id])
    assert.equal((await x.read.market([newId])).result, 0n)
    assert.deepEqual(await x.read.market([id]), m)
    await assert.rejects(
      x.simulate.buy([id, true, 1n, 100n, closesAt + 100n * day, 1n], a),
      /TradingClosed/,
    )
  }
  const { balance } = await x.read.account([alice])
  await mined(x.write.claim([3n], a))
  assert.equal((await x.read.account([alice])).balance, balance + 50_000n)
})

test('round settlement stays bounded as history grows, payouts only credit test points', async (t) => {
  const deployment = await mined(client.deployContract({ abi, bytecode, account: owner }))
  assert.ok(deployment.contractAddress)
  const x = getContract({ address: deployment.contractAddress, abi, client })
  const a = { account: alice }
  const gas = {
    deploy: deployment.gasUsed,
    faucet: (await mined(x.write.faucet(a))).gasUsed,
    open: 0n,
    buy: 0n,
    sell: 0n,
    settle: 0n,
    claim: 0n,
  }
  const settleGas = []
  for (let i = 0n; i < 12n; i++) {
    const round = await mined(x.write.openRound([2n], a))
    const id = i + 1n
    const { closesAt } = await x.read.market([id])
    const buy = await mined(x.write.buy([id, false, 35n, 3500n, closesAt, i * 2n], a))
    const sell = await mined(x.write.sell([id, false, 5n, 1n, closesAt, i * 2n + 1n], a))
    await at(closesAt)
    const settled = await mined(x.write.settleRound([id], { account: bob }))
    settleGas.push(settled.gasUsed)
    const claimed = await mined(x.write.claim([id], a))
    if (i === 0n) {
      Object.assign(gas, {
        open: round.gasUsed,
        buy: buy.gasUsed,
        sell: sell.gasUsed,
        settle: settled.gasUsed,
        claim: claimed.gasUsed,
      })
    }
    assert.equal((await x.read.position([id, alice])).payout, 3000n)
    assert.equal((await x.read.market([id])).progress, 1n)
  }
  assert.ok(settleGas.every((used) => used === gas.settle))
  assert.equal(await client.getBalance({ address: x.address }), 0n)
  t.diagnostic(
    'Anvil first-cycle gas: ' +
      Object.entries(gas)
        .map(([k, v]) => k + '=' + v)
        .join(', '),
  )
})
