import assert from 'node:assert/strict'
import { spawn, type ChildProcess } from 'node:child_process'
import { once } from 'node:events'
import { createServer, type AddressInfo } from 'node:net'
import { after, before, test } from 'node:test'
import { setTimeout as delay } from 'node:timers/promises'
import solc from 'solc'
import {
  createTestClient,
  encodeFunctionData,
  getAddress,
  getContract,
  http,
  keccak256,
  parseAbi,
  parseEventLogs,
  publicActions,
  toFunctionSelector,
  walletActions,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { foundry } from 'viem/chains'
import { abi, bytecode, chainIds, runtimeHash } from '../src/eth/contract'
import { afterTradeBps, curveQuote, SEED, UNIT } from '../src/eth/pricing'

// The test process only talks to this temporary, randomly seeded local chain.
// No environment-supplied endpoint, address, account or signing key is accepted.
function isolated(port: number) {
  return createTestClient({
    mode: 'anvil',
    chain: foundry,
    cacheTime: 0,
    pollingInterval: 20,
    transport: http('http://127.0.0.1:' + port, {
      retryCount: 0,
      timeout: 3000,
      fetchOptions: { redirect: 'error' },
    }),
  })
    .extend(publicActions)
    .extend(walletActions)
}

const day = 86400n
let node: ChildProcess
let client: ReturnType<typeof isolated>
let users: Address[]
let lp: Address, alice: Address, bob: Address

before(async () => {
  const host = '127.0.0.1'
  const socket = createServer().listen(0, host)
  await once(socket, 'listening')
  const { port } = socket.address() as AddressInfo
  await new Promise<void>((resolve) => socket.close(() => resolve()))
  node = spawn(
    process.execPath,
    [
      'node_modules/@foundry-rs/anvil/bin.mjs',
      '--host',
      host,
      '--port',
      String(port),
      '--chain-id',
      '31337',
      '--gas-limit',
      '6000000',
      '--mnemonic-random',
      '--accounts',
      '7',
      '--quiet',
      '--no-cors',
    ],
    { stdio: 'ignore', env: { PATH: process.env.PATH, NODE_ENV: 'test' } },
  )
  client = isolated(port)
  for (let i = 0; i < 100; i++) {
    assert.equal(node.exitCode, null, 'Could not start disposable Anvil')
    if ((await client.getChainId().catch(() => 0)) === 31337) {
      const version = await client.request<{
        Method: 'web3_clientVersion'
        Parameters?: undefined
        ReturnType: string
      }>({ method: 'web3_clientVersion' })
      assert.match(version, /^anvil\b/i)
      assert.equal((await client.getBlock()).gasLimit, 6000000n)
      users = (await client.getAddresses()).map((address) => getAddress(address))
      ;[lp, alice, bob] = users
      assert.equal(users.length, 7)
      return
    }
    await delay(50)
  }
  throw Error('Local Anvil did not start')
})
after(() => {
  node?.kill('SIGTERM')
})

async function mined(sent: Promise<Hash>, status: 'success' | 'reverted' = 'success') {
  const r = await client.waitForTransactionReceipt({
    hash: await sent,
    timeout: 6000,
    checkReplacement: false,
  })
  assert.equal(r.status, status)
  assert.ok(r.gasUsed > 0n && r.gasUsed < 6000000n)
  return r
}
async function deploy() {
  const r = await mined(client.deployContract({ account: lp, abi, bytecode }))
  assert(r.contractAddress)
  return getContract({ abi, address: getAddress(r.contractAddress), client })
}
type Exchange = Awaited<ReturnType<typeof deploy>>
const balance = (address: Address) => client.getBalance({ address })
const time = async () => (await client.getBlock()).timestamp
async function at(timestamp: bigint) {
  await client.setNextBlockTimestamp({ timestamp })
  await client.mine({ blocks: 1 })
  assert.equal(await time(), timestamp)
}
async function open(x: Exchange, kind: bigint, account = lp) {
  const r = await mined(x.write.openRound([kind], { account, value: SEED }))
  const id = await x.read.activeRound([kind])
  const events = parseEventLogs({ abi, logs: r.logs, strict: true })
  assert.deepEqual(
    events.map((e) => e.eventName),
    ['MarketCreated', 'RoundOpened'],
  )
  const m = await x.read.market([id])
  assert.equal(m.closesAt, (await time()) + [0n, day, 3n * day, 7n * day][Number(kind)])
  assert.equal(m.target, [0n, 10n ** 15n, 5n, 500n][Number(kind)])
  assert.equal(m.liquidityProvider, account)
  assert.equal(m.yesReserve, SEED)
  assert.equal(m.noReserve, SEED)
  assert.equal(m.collateral, SEED)
  assert.equal(m.yesBps, 5000n)
  assert.equal(m.progress, 0n)
  assert.equal(m.liquidityClaimed, false)
  assert.equal(m.liquidityPayout, 0n)
  assert.ok(m.question && m.rules)
  return id
}

// Before resolution, either outcome must be fully funded. After resolution,
// available collateral must exactly equal unpaid traders plus the unpaid LP.
async function conserved(x: Exchange, participants = users, surplus = 0n) {
  const count = await x.read.marketCount()
  let total = 0n
  for (let id = 1n; id <= count; id++) {
    const m = await x.read.market([id])
    const positions = await Promise.all(participants.map((a) => x.read.position([id, a])))
    total += m.collateral
    if (!m.result) {
      const sum = (side: 'yes' | 'no') => positions.reduce((n, p) => n + p[side] * UNIT, 0n)
      assert.equal(m.collateral, m.yesReserve + sum('yes'))
      assert.equal(m.collateral, m.noReserve + sum('no'))
      if (m.kind === 3n) assert.equal(m.progress * UNIT, sum('yes'))
    } else {
      const side = m.result === 1n ? 'yes' : 'no'
      assert.equal(m.liquidityPayout, m.result === 1n ? m.yesReserve : m.noReserve)
      let due = m.liquidityClaimed ? 0n : m.liquidityPayout
      for (const p of positions) {
        if (p.claimed) assert.equal(p.payout, p[side] * UNIT)
        else due += p[side] * UNIT
      }
      assert.equal(m.collateral, due)
    }
  }
  assert.equal(await x.read.totalCollateral(), total)
  assert.equal(await balance(x.address), total + surplus)
}

// Check wei movements against native balances after subtracting actual gas.
async function transfer(account: Address, delta: bigint, submit: () => Promise<Hash>) {
  const before = await balance(account)
  const receipt = await mined(submit())
  assert.equal(await balance(account), before + delta - receipt.gasUsed * receipt.effectiveGasPrice)
  return receipt
}
async function trade(
  x: Exchange,
  id: bigint,
  account: Address,
  yes: boolean,
  buy: boolean,
  shares: bigint,
) {
  const before = await x.read.market([id])
  const amount = await x.read.quote([id, yes, buy, shares])
  assert.equal(amount, curveQuote(before, yes, buy, shares))
  const q = shares * UNIT
  const a = yes ? before.yesReserve : before.noReserve
  const b = yes ? before.noReserve : before.yesReserve
  const k = a * b
  // Verify exact optimality independently: one wei better for the trader breaks k.
  const product = (wei: bigint) => (buy ? (a + wei - q) * (b + wei) : (a + q - wei) * (b - wei))
  assert(product(amount) >= k)
  assert(product(amount + (buy ? -1n : 1n)) < k)
  const nonce = await x.read.nonces([account])
  const deadline = (await time()) + 120n
  const limit = buy ? (amount + 999n > q ? q : amount + 999n) : amount
  const args = [id, yes, shares, limit, deadline, nonce] as const
  const r = await transfer(account, buy ? -amount : amount, () =>
    buy ? x.write.buy(args, { account, value: limit }) : x.write.sell(args, { account }),
  )
  const events = parseEventLogs({ abi, logs: r.logs, strict: true, eventName: 'Traded' })
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].args, { id, user: account, yes, isBuy: buy, shares, amount, nonce })
  assert.equal(await x.read.nonces([account]), nonce + 1n)
  const after = await x.read.market([id])
  assert.equal(after.yesBps, afterTradeBps(before, yes, buy, shares, amount))
  assert.equal(after.volume, before.volume + amount)
  assert.equal(after.collateral, before.collateral + (buy ? amount : -amount))
  assert.equal(after.yesReserve * after.noReserve, product(amount))
  return amount
}

test('the pinned native contract has two payable entry points and can only run on the test chains', async () => {
  const x = await deploy()
  const code = await client.getCode({ address: x.address })
  assert(code && keccak256(code) === runtimeHash)
  assert.deepEqual(chainIds, [31337, 84538453])
  assert.equal(await x.read.UNIT(), 10n ** 12n)
  assert.equal(await x.read.SEED(), 10n ** 16n)
  assert.equal(await x.read.MAX_SHARES(), 10000n)
  assert.equal(await x.read.MAX_ORDER_LIFETIME(), 120n)
  assert.equal(await x.read.LOCAL_CHAIN_ID(), BigInt(chainIds[0]))
  assert.equal(await x.read.BASE_VIBENET_CHAIN_ID(), BigInt(chainIds[1]))
  assert.deepEqual(
    abi
      .filter((i) => i.type === 'function' && i.stateMutability === 'payable')
      .map((i) => 'name' in i && i.name),
    ['buy', 'openRound'],
  )
  assert.deepEqual(
    abi
      .filter((i) => i.type === 'function' && i.stateMutability === 'nonpayable')
      .map((i) => 'name' in i && i.name),
    ['claim', 'claimLiquidity', 'sell', 'settleRound'],
  )
  const direct = { account: lp, to: x.address, value: 1n }
  await assert.rejects(client.call(direct), /revert/i)
  await assert.rejects(
    client.call({ ...direct, data: encodeFunctionData({ abi, functionName: 'claim', args: [1n] }) }),
    /revert/i,
  )
  assert.equal(await balance(x.address), 0n)
  const setChainId = (id: number) =>
    client.transport.request({ method: 'anvil_setChainId', params: [id] })
  try {
    for (const id of chainIds) {
      await setChainId(id)
      assert.equal((await client.call({ account: lp, data: bytecode })).data, code)
      assert.equal((await x.simulate.openRound([1n], { account: lp, value: SEED })).result, 1n)
    }
    for (const id of [1, 8453, 42431, 11155111, 84532]) {
      await setChainId(id)
      await assert.rejects(client.call({ account: lp, data: bytecode }), /revert/i)
      await assert.rejects(x.simulate.openRound([1n], { account: lp, value: SEED }), /UnsupportedNetwork/)
    }
  } finally {
    await setChainId(31337)
  }
})

test('exact round seeds, expiry and nonce limits; refunds and sale proceeds are actual ETH transfers', async () => {
  const x = await deploy()
  for (const kind of [0n, 4n])
    await assert.rejects(x.simulate.openRound([kind], { account: lp, value: SEED }), /InvalidKind/)
  for (const value of [0n, SEED - 1n, SEED + 1n])
    await assert.rejects(x.simulate.openRound([1n], { account: lp, value }), /InvalidPayment/)
  await assert.rejects(x.read.market([0n]), /MarketMissing/)
  await assert.rejects(x.read.position([1n, alice]), /MarketMissing/)
  await open(x, 1n)
  await open(x, 2n, bob)
  await assert.rejects(x.simulate.openRound([1n], { account: bob, value: SEED }), /RoundActive/)
  await assert.rejects(x.simulate.claimLiquidity([1n], { account: bob }), /NotLiquidityProvider/)
  await assert.rejects(x.simulate.claimLiquidity([1n], { account: lp }), /NotResolved/)
  await assert.rejects(x.simulate.claim([1n], { account: alice }), /NotResolved/)
  await assert.rejects(x.simulate.settleRound([1n], { account: bob }), /ResolutionUnavailable/)
  for (const shares of [0n, 10001n, 2n ** 200n])
    await assert.rejects(x.read.quote([1n, true, true, shares]), /InvalidShares/)
  const cost = await x.read.quote([1n, true, true, 100n])
  const deadline = (await time()) + 120n
  const buy = (limit: bigint, value = limit, end = deadline) =>
    x.simulate.buy([1n, true, 100n, limit, end, 0n], { account: alice, value })
  await assert.rejects(buy(cost, cost - 1n), /InvalidPayment/)
  await assert.rejects(buy(cost, cost + 1n), /InvalidPayment/)
  await assert.rejects(buy(cost - 1n), /PriceLimit/)
  await assert.rejects(buy(100n * UNIT + 1n), /PriceLimit/)
  await assert.rejects(buy(0n), /PriceLimit/)
  await assert.rejects(buy(cost, cost, 0n), /OrderExpired/)
  await assert.rejects(buy(cost, cost, deadline + 1n), /DeadlineTooLong/)
  assert.equal((await buy(cost)).result, cost)
  assert.equal(await trade(x, 1n, alice, true, true, 100n), cost)
  await assert.rejects(buy(cost), /InvalidNonce/)
  await assert.rejects(
    x.simulate.buy([2n, false, 100n, cost, deadline, 0n], { account: alice, value: cost }),
    /InvalidNonce/,
  )
  const sell = (shares: bigint, limit: bigint) =>
    x.simulate.sell([1n, true, shares, limit, deadline, 1n], { account: alice })
  await assert.rejects(sell(101n, 1n), /InsufficientShares/)
  await assert.rejects(sell(100n, 0n), /PriceLimit/)
  await assert.rejects(sell(100n, (await x.read.quote([1n, true, false, 100n])) + 1n), /PriceLimit/)
  await assert.rejects(
    x.simulate.sell([1n, true, 1n, 1n, deadline, 0n], { account: bob }),
    /InsufficientShares/,
  )
  const proceeds = await trade(x, 1n, alice, true, false, 100n)
  assert.ok(proceeds <= cost)
  assert.equal((await x.read.position([1n, alice])).yes, 0n)
  assert.equal((await x.read.market([1n])).progress, cost + proceeds)
  await conserved(x)
  await at((await x.read.market([1n])).closesAt)
  await assert.rejects(x.read.quote([1n, false, true, 1n]), /TradingClosed/)
  await assert.rejects(x.simulate.openRound([1n], { account: lp, value: SEED }), /RoundActive/)
  await mined(x.write.settleRound([1n], { account: bob }))
  await assert.rejects(x.simulate.settleRound([1n], { account: bob }), /AlreadyResolved/)
  await assert.rejects(x.simulate.claim([1n], { account: alice }), /NoPosition/)
  const m = await x.read.market([1n])
  assert.equal(m.result, 2n)
  assert.equal(m.liquidityPayout, SEED + cost - proceeds)
  assert.equal(await open(x, 1n, alice), 3n)
  await transfer(lp, m.liquidityPayout, () => x.write.claimLiquidity([1n], { account: lp }))
  await assert.rejects(x.simulate.claimLiquidity([1n], { account: lp }), /AlreadyClaimed/)
  assert.equal(await x.read.nonces([alice]), 2n)
  assert.equal(await x.read.nonces([lp]), 0n)
  await conserved(x)
})

test('a changed quote honors each limit, refunds improvements and rolls back stale orders', async () => {
  const x = await deploy()
  await open(x, 3n)
  const cost = () => x.read.quote([1n, true, true, 50n])
  const cap = await cost()
  const deadline = (await time()) + 120n
  const buy = (value: bigint) =>
    x.write.buy([1n, true, 50n, value, deadline, 0n], { account: alice, value, gas: 750000n })
  await trade(x, 1n, bob, true, true, 500n)
  const afterBob = await x.read.market([1n])
  const higher = await cost()
  assert(higher > cap)
  await assert.rejects(
    x.simulate.buy([1n, true, 50n, cap, deadline, 0n], { account: alice, value: cap }),
    /PriceLimit/,
  )
  const failed = await mined(buy(cap), 'reverted')
  assert.equal(failed.logs.length, 0)
  assert.deepEqual(await x.read.market([1n]), afterBob)
  assert.equal(await x.read.nonces([alice]), 0n)
  assert.equal((await x.read.position([1n, alice])).yes, 0n)
  await trade(x, 1n, bob, true, false, 500n)
  const reduced = await cost()
  assert(reduced < higher)
  const receipt = await transfer(alice, -reduced, () => buy(higher))
  assert.equal(parseEventLogs({ abi, logs: receipt.logs, eventName: 'Traded' })[0].args.amount, reduced)
  const min = await x.read.quote([1n, true, false, 50n])
  await trade(x, 1n, bob, false, true, 25n)
  assert((await x.read.quote([1n, true, false, 50n])) < min)
  const afterNo = await x.read.market([1n])
  await mined(
    x.write.sell([1n, true, 50n, min, deadline, 1n], { account: alice, gas: 750000n }),
    'reverted',
  )
  assert.deepEqual(await x.read.market([1n]), afterNo)
  assert.equal((await x.read.position([1n, alice])).yes, 50n)
  assert.equal(await x.read.nonces([alice]), 1n)
  await conserved(x)
})

test('deadline equality is valid but the closing second is exclusive and empty rounds return exactly the seed', async () => {
  const x = await deploy()
  await open(x, 2n)
  await open(x, 3n)
  const close = (await x.read.market([1n])).closesAt
  await at(close - 1n)
  const cost = await x.read.quote([1n, true, true, 1n])
  const buy = (deadline: bigint) =>
    x.simulate.buy([1n, true, 1n, cost, deadline, 0n], { account: alice, value: cost })
  await assert.rejects(buy(close - 2n), /OrderExpired/)
  assert.equal((await buy(close - 1n)).result, cost)
  await assert.rejects(x.simulate.settleRound([1n], { account: bob }), /ResolutionUnavailable/)
  await at(close)
  await assert.rejects(buy(close), /TradingClosed/)
  await assert.rejects(
    x.simulate.sell([1n, true, 1n, 1n, close, 0n], { account: alice }),
    /TradingClosed/,
  )
  await mined(x.write.settleRound([1n], { account: bob }))
  const empty = await x.read.market([1n])
  assert.equal(empty.result, 2n)
  assert.equal(empty.progress, 0n)
  assert.equal(empty.liquidityPayout, SEED)
  await transfer(lp, SEED, () => x.write.claimLiquidity([1n], { account: lp }))
  await trade(x, 2n, alice, true, true, 500n)
  await at((await x.read.market([2n])).closesAt)
  await mined(x.write.settleRound([2n], { account: bob }))
  assert.equal((await x.read.market([2n])).result, 1n)
  await transfer(alice, 500n * UNIT, () => x.write.claim([2n], { account: alice }))
  await mined(x.write.claimLiquidity([2n], { account: lp }))
  await conserved(x)
  assert.equal(await x.read.totalCollateral(), 0n)
})

test('the three deterministic metrics settle independently and pay every wei in either claim order', async () => {
  const x = await deploy()
  for (const kind of [1n, 2n, 3n]) await open(x, kind)
  await trade(x, 1n, alice, true, true, 2200n)
  await trade(x, 1n, bob, false, true, 100n)
  await trade(x, 2n, alice, true, true, 10n)
  await trade(x, 2n, alice, false, true, 25n)
  await trade(x, 2n, alice, false, false, 25n)
  assert.equal((await x.read.market([2n])).progress, 1n)
  for (const trader of users.slice(2, 6)) await trade(x, 2n, trader, true, true, 11n)
  assert.equal((await x.read.market([2n])).progress, 5n)
  await trade(x, 3n, alice, true, true, 500n)
  await trade(x, 3n, alice, true, false, 1n)
  await trade(x, 3n, bob, false, true, 7n)
  assert.equal((await x.read.market([3n])).progress, 499n)
  await conserved(x)
  const nonces = () => Promise.all(users.map((a) => x.read.nonces([a])))
  const before = await nonces()
  await at((await x.read.market([3n])).closesAt)
  for (const id of [1n, 2n, 3n]) {
    const result = id === 3n ? 2n : 1n
    const r = await mined(x.write.settleRound([id], { account: users[6] }))
    assert.deepEqual(parseEventLogs({ abi, logs: r.logs, eventName: 'Resolved' })[0].args, { id, result })
    const m = await x.read.market([id])
    assert.equal(m.result, result)
    const withdraw = async () => {
      const r = await transfer(lp, m.liquidityPayout, () => x.write.claimLiquidity([id], { account: lp }))
      assert.deepEqual(parseEventLogs({ abi, logs: r.logs, eventName: 'LiquidityClaimed' })[0].args, {
        id,
        provider: lp,
        payout: m.liquidityPayout,
      })
      await conserved(x)
    }
    if (id !== 2n) await withdraw()
    for (const user of users) {
      const p = await x.read.position([id, user])
      if (!(p.yes + p.no)) continue
      const payout = (result === 1n ? p.yes : p.no) * UNIT
      const r = await transfer(user, payout, () => x.write.claim([id], { account: user }))
      assert.deepEqual(parseEventLogs({ abi, logs: r.logs, eventName: 'Claimed' })[0].args, {
        id,
        user,
        payout,
      })
      assert.deepEqual(await x.read.position([id, user]), { ...p, claimed: true, payout })
      await assert.rejects(x.simulate.claim([id], { account: user }), /AlreadyClaimed/)
    }
    if (id === 2n) await withdraw()
    assert.equal((await x.read.market([id])).collateral, 0n)
  }
  assert.deepEqual(await nonces(), before)
  await conserved(x)
  assert.equal(await balance(x.address), 0n)
})

test('mixed deep orders maintain a nondecreasing product and exact backing for both outcomes', async () => {
  const x = await deploy()
  await open(x, 3n)
  const people = [lp, alice, bob]
  let seed = 9703n
  const next = (n: bigint) => {
    seed = (seed * 48271n) % 2147483647n
    return seed % n
  }
  for (let i = 0; i < 54; i++) {
    const account = people[i % people.length]
    const yes = i < 6 || next(2n) === 0n
    const p = await x.read.position([1n, account])
    const held = yes ? p.yes : p.no
    const buy = i < 6 || held === 0n || next(2n) === 0n
    const shares = i < 6 ? 10000n : 1n + next(buy || held > 10000n ? 10000n : held)
    await trade(x, 1n, account, yes, buy, shares)
    await conserved(x, people)
  }
  const m = await x.read.market([1n])
  assert(m.yesReserve * m.noReserve >= SEED * SEED)
  await at(m.closesAt)
  await mined(x.write.settleRound([1n], { account: bob }))
  await mined(x.write.claimLiquidity([1n], { account: lp }))
  for (const account of people) await mined(x.write.claim([1n], { account }))
  assert.equal(await x.read.totalCollateral(), 0n)
  assert.equal(await balance(x.address), 0n)
})

// A local smart-account receiver. Exercise callbacks with a harmless settlement
// of a nonexistent market. The lock must run before any market lookup.
const receiverAbi = parseAbi([
  'constructor(address target)',
  'function open() payable',
  'function buy(uint256 shares) payable',
  'function sell(uint256 shares)',
  'function claim()',
  'function withdraw()',
  'function setAccepts(bool value)',
  'function observed() view returns (bytes4)',
  'error TransferFailed()',
])
const receiverSource = `// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.34;
interface Rounds {
    function openRound(uint256) external payable returns(uint256);
    function buy(uint256,bool,uint256,uint256,uint256,uint256) external payable returns(uint256);
    function sell(uint256,bool,uint256,uint256,uint256,uint256) external returns(uint256);
    function claim(uint256) external returns(uint256);
    function claimLiquidity(uint256) external returns(uint256);
    function settleRound(uint256) external returns(uint256);
    function nonces(address) external view returns(uint256);
}
contract LocalReceiver {
    Rounds immutable market;
    bool accepts;
    bytes4 public observed;
    constructor(address target) { require(block.chainid == 31337); market = Rounds(target); }
    function setAccepts(bool value) external { accepts = value; observed = 0; }
    function open() external payable { market.openRound{value:msg.value}(3); }
    function buy(uint256 shares) external payable {
        market.buy{value:msg.value}(1,true,shares,msg.value,block.timestamp,market.nonces(address(this)));
    }
    function sell(uint256 shares) external {
        market.sell(1,true,shares,1,block.timestamp,market.nonces(address(this)));
    }
    function claim() external { market.claim(1); }
    function withdraw() external { market.claimLiquidity(1); }
    receive() external payable {
        require(accepts && msg.sender == address(market));
        try market.settleRound(0) returns(uint256) { revert(); }
        catch(bytes memory reason) { observed = bytes4(reason); }
    }
}`

async function deployReceiver(target: Address) {
  const output = JSON.parse(
    solc.compile(
      JSON.stringify({
        language: 'Solidity',
        sources: { 'Local.sol': { content: receiverSource } },
        settings: { evmVersion: 'paris', outputSelection: { '*': { '*': ['evm.bytecode.object'] } } },
      }),
    ),
  )
  assert.deepEqual(output.errors ?? [], [])
  const code = ('0x' + output.contracts['Local.sol'].LocalReceiver.evm.bytecode.object) as Hex
  const r = await mined(
    client.deployContract({ abi: receiverAbi, bytecode: code, args: [target], account: lp }),
  )
  assert(r.contractAddress)
  return getContract({ abi: receiverAbi, address: getAddress(r.contractAddress), client })
}

test('a rejecting recipient affects only its own payments, callbacks stay guarded and forced ETH remains separate', async () => {
  const x = await deploy()
  const receiver = await deployReceiver(x.address)
  const participants = [...users, receiver.address]
  const account = lp
  const guarded = async () =>
    assert.equal(await receiver.read.observed(), toFunctionSelector('ReentrantCall()'))
  const accepts = async (value: boolean) => mined(receiver.write.setAccepts([value], { account }))
  await mined(receiver.write.open({ account, value: SEED }))
  const original = await x.read.market([1n])
  assert.equal(original.liquidityProvider, receiver.address)
  const cost = await x.read.quote([1n, true, true, 600n])
  const overpaid = { account, value: cost + 1n }
  await assert.rejects(receiver.simulate.buy([600n], overpaid), /TransferFailed/)
  await mined(receiver.write.buy([600n], { ...overpaid, gas: 1000000n }), 'reverted')
  assert.equal(await x.read.nonces([receiver.address]), 0n)
  assert.deepEqual(await x.read.market([1n]), original)
  await conserved(x, participants)

  // Exact payment, no refund: even a recipient that rejects all ETH can buy.
  await mined(receiver.write.buy([600n], { account, value: cost }))
  const position = () => x.read.position([1n, receiver.address])
  const before = await x.read.market([1n])
  await assert.rejects(receiver.simulate.sell([101n], { account }), /TransferFailed/)
  await mined(receiver.write.sell([101n], { account, gas: 1000000n }), 'reverted')
  assert.deepEqual(await x.read.market([1n]), before)
  assert.equal((await position()).yes, 600n)
  assert.equal(await x.read.nonces([receiver.address]), 1n)
  await accepts(true)
  const proceeds = await x.read.quote([1n, true, false, 101n])
  await mined(receiver.write.sell([101n], { account }))
  await guarded()
  assert.equal(await balance(receiver.address), proceeds)
  await accepts(true)
  const costOne = await x.read.quote([1n, true, true, 1n])
  await mined(receiver.write.buy([1n], { account, value: costOne + 3n }))
  await guarded()
  assert.equal(await balance(receiver.address), proceeds + 3n)
  assert.equal((await position()).yes, 500n)
  await accepts(false)

  // Other recipients can still trade, resolve, reseed and redeem the old round.
  await trade(x, 1n, alice, true, true, 20n)
  await at(original.closesAt)
  await mined(x.write.settleRound([1n], { account: bob }))
  const m = await x.read.market([1n])
  assert.equal(m.result, 1n)
  await assert.rejects(receiver.simulate.claim({ account }), /TransferFailed/)
  await assert.rejects(receiver.simulate.withdraw({ account }), /TransferFailed/)
  await mined(receiver.write.claim({ account, gas: 1000000n }), 'reverted')
  await mined(receiver.write.withdraw({ account, gas: 1000000n }), 'reverted')
  assert.deepEqual(await x.read.market([1n]), m)
  assert.equal((await position()).claimed, false)
  assert.equal(await open(x, 3n, bob), 2n)
  await transfer(alice, 20n * UNIT, () => x.write.claim([1n], { account: alice }))
  await conserved(x, participants)
  // Simulate unsolicited native balance. It must never augment a payout.
  await client.setBalance({ address: x.address, value: (await balance(x.address)) + 19n })
  await conserved(x, participants, 19n)
  await accepts(true)
  await mined(receiver.write.claim({ account }))
  await guarded()
  await accepts(true)
  await mined(receiver.write.withdraw({ account }))
  await guarded()
  assert.equal(await balance(receiver.address), proceeds + 3n + 500n * UNIT + m.liquidityPayout)
  assert.equal(await x.read.nonces([receiver.address]), 3n)
  assert.equal((await x.read.market([1n])).collateral, 0n)
  await conserved(x, participants, 19n)
})
