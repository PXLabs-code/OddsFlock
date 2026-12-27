// Isolated, disposable Anvil only. No external RPC, real balances or persistent keys.
import assert from 'node:assert/strict'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContract,
  keccak256,
  parseEventLogs,
  stringToHex,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { abi, chainIds, oracleAbi, oracleRuntimeHash, runtimeHash } from '../src/v3/contract'
import { bytecode, oracleBytecode } from '../scripts/v3-bytecode'
import { signObservation } from '../src/v3/oracle-sign'
import { oracleAssets, verifyProof } from '../src/v3/oracle'
import { startLocalEVM } from './local-evm'
import { oracleClose } from './v3-oracle-fixture'

const unit = 1_000_000n
const seed = 10_000n * unit
const day = 86_400n
const sample = oracleClose[0]
const closesAt = BigInt(sample.closesAt)
const ready = BigInt(sample.observedAt) + 30n
const median = BigInt(sample.priceE8)
const asset = (code: string) => stringToHex(code, { size: 32 })
const btc = { asset: asset('BTC'), target: median, closesAt }
const staircase = [btc, { ...btc, target: median + 1n }, { ...btc, target: median - 1n }]
const allAssets = (n: number) =>
  Array.from({ length: n }, (_, i) => ({
    asset: asset(oracleAssets[i % oracleAssets.length]),
    target: BigInt(oracleClose[i % oracleClose.length].priceE8) + BigInt(i),
    closesAt,
  }))

type Client = Awaited<ReturnType<typeof startLocalEVM>>
let client: Client
let stop: () => void
let oracle: Address
let snapshot: Hex
const key = generatePrivateKey()
const signer = privateKeyToAccount(key).address
const alice = privateKeyToAccount(generatePrivateKey())
const bob = privateKeyToAccount(generatePrivateKey())
const users = [alice, bob]
const domain = () => ({ chainId: client.chain.id, oracle, signer })
async function mined(tx: Promise<Hash>) {
  const r = await client.waitForTransactionReceipt({
    hash: await tx,
    timeout: 6000,
    checkReplacement: false,
  })
  assert.equal(r.status, 'success')
  return r
}
before(async () => {
  client = await startLocalEVM(
    (fn) => {
      stop = fn
    },
    undefined,
    Number(closesAt - day),
  )
  for (const user of users) await client.setBalance({ address: user.address, value: 10n ** 18n })
  const receipt = await mined(
    client.deployContract({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }),
  )
  assert(receipt.contractAddress)
  oracle = getAddress(receipt.contractAddress)
})
after(() => stop?.())
beforeEach(async () => {
  snapshot = await client.snapshot()
})
afterEach(async () => {
  await client.revert({ id: snapshot })
})

async function at(timestamp: bigint) {
  await client.setNextBlockTimestamp({ timestamp })
  await client.mine({ blocks: 1 })
  assert.equal((await client.getBlock()).timestamp, timestamp)
}

async function deploy(definitions = staircase) {
  const r = await mined(
    client.deployContract({ abi, bytecode, args: [oracle, oracleRuntimeHash, definitions] }),
  )
  assert(r.contractAddress)
  const x = getContract({ abi, address: getAddress(r.contractAddress), client })
  const events = parseEventLogs({ abi, logs: r.logs, eventName: 'MarketCreated', strict: true })
  assert.equal(events.length, definitions.length)
  for (const [i, d] of definitions.entries())
    assert.deepEqual(events[i].args, { id: BigInt(i + 1), ...d })
  assert(r.gasUsed < 9_000_000n)
  return x
}
type Market = Awaited<ReturnType<typeof deploy>>
async function funded(definitions = staircase) {
  const x = await deploy(definitions)
  for (const account of users) await mined(x.write.faucet({ account }))
  return x
}

// Before settlement, either outcome is fully backed. Afterwards every remaining
// token in escrow must correspond to a specific, unredeemed position.
async function conserved(x: Market) {
  const [markets, holders, wallets] = await Promise.all([
    x.read.marketsPage([0n, 64n]),
    Promise.all(users.map((a) => x.read.positionsPage([a.address, 0n, 64n]))),
    Promise.all(users.map((a) => x.read.balanceOf([a.address]))),
  ])
  let total = 0n
  for (const [i, m] of markets.entries()) {
    const pos = holders.map((p) => p[i])
    if (m.result === 0n) {
      const sum = (side: 'yes' | 'no') => pos.reduce((s, p) => s + p[side] * unit, 0n)
      assert.equal(m.collateral, m.yesReserve + sum('yes'))
      assert.equal(m.collateral, m.noReserve + sum('no'))
    } else {
      let due = 0n
      for (const p of pos) {
        const amount =
          m.result === 3n ? ((p.yes + p.no) * unit) / 2n : (m.result === 1n ? p.yes : p.no) * unit
        if (p.claimed) assert.equal(p.payout, amount)
        else due += amount
      }
      assert.equal(m.collateral, due)
    }
    total += m.collateral
  }
  assert.equal(await x.read.totalCollateral(), total)
  assert.equal(await x.read.balanceOf([x.address]), total)
  assert.equal(
    await x.read.totalSupply(),
    wallets.reduce((s, v) => s + v, total),
  )
}

async function trade(
  x: Market,
  id: bigint,
  account: typeof alice,
  yes: boolean,
  buy: boolean,
  shares: bigint,
) {
  const user = account.address
  const before = await x.read.market([id])
  const amount = await x.read.quote([id, yes, buy, shares])
  const a = yes ? before.yesReserve : before.noReserve
  const b = yes ? before.noReserve : before.yesReserve
  const q = shares * unit
  const product = (cost: bigint) => (buy ? (a + cost - q) * (b + cost) : (a + q - cost) * (b - cost))
  assert(product(amount) >= a * b)
  assert(product(amount + (buy ? -1n : 1n)) < a * b, 'rounding must be optimal at single-micro precision')
  const previous = await x.read.balanceOf([user])
  const nonce = await x.read.nonces([user])
  const deadline = (await client.getBlock()).timestamp + 120n
  const args = [id, yes, shares, buy ? q : 1n, deadline, nonce] as const
  const r = await mined(buy ? x.write.buy(args, { account }) : x.write.sell(args, { account }))
  const event = parseEventLogs({ abi, logs: r.logs, eventName: 'Traded', strict: true })
  assert.equal(event.length, 1)
  assert.deepEqual(event[0].args, { id, user, yes, isBuy: buy, shares, amount, nonce })
  const transfer = parseEventLogs({ abi, logs: r.logs, eventName: 'Transfer', strict: true })
  assert.equal(transfer.length, 1)
  assert.deepEqual(transfer[0].args, {
    from: buy ? user : x.address,
    to: buy ? x.address : user,
    value: amount,
  })
  assert.equal(await x.read.balanceOf([user]), previous + (buy ? -amount : amount))
  assert.equal(await x.read.nonces([user]), nonce + 1n)
  const m = await x.read.market([id])
  assert.equal(m.volume, before.volume + amount)
  assert.equal(m.yesReserve * m.noReserve, product(amount))
  const sum = m.yesReserve + m.noReserve
  const bps = (m.noReserve * 10000n + sum / 2n) / sum
  assert.equal(m.yesBps, bps === 0n ? 1n : bps === 10000n ? 9999n : bps)
  await conserved(x)
  return amount
}

async function redeem(x: Market, id: bigint, account: typeof alice, payout: bigint) {
  const user = account.address
  const old = await x.read.position([id, user])
  assert.equal(old.claimed, false)
  const previous = await x.read.balanceOf([user])
  const r = await mined(x.write.claim([id], { account }))
  const events = parseEventLogs({ abi, logs: r.logs, eventName: 'Claimed', strict: true })
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].args, { id, user, payout })
  assert.equal(await x.read.balanceOf([user]), previous + payout)
  assert.deepEqual(await x.read.position([id, user]), { ...old, claimed: true, payout })
  await assert.rejects(x.simulate.claim([id], { account }), /AlreadyClaimed/)
  await conserved(x)
}

test('V3 deployment pins the oracle, keeps runtime code identical and fits the 34 and 64 market budgets', async () => {
  assert.deepEqual(chainIds, [31337, 84538453])
  const oracleCode = await client.getCode({ address: oracle })
  assert(oracleCode && keccak256(oracleCode) === oracleRuntimeHash)
  assert.equal(
    await client.readContract({ abi: oracleAbi, address: oracle, functionName: 'signer' }),
    signer,
  )
  for (const n of [34, 64]) {
    const defs = allAssets(n)
    const x = await deploy(defs)
    const code = await client.getCode({ address: x.address })
    assert(code && keccak256(code) === runtimeHash)
    assert.equal(await x.read.oracle(), oracle)
    assert.equal(await x.read.oracleCodeHash(), oracleRuntimeHash)
    assert.equal(await x.read.marketCount(), BigInt(n))
    assert.equal(await x.read.totalSupply(), seed * BigInt(n))
    assert.equal(await x.read.UNIT(), unit)
    assert.equal(await x.read.SEED(), seed)
    assert.equal(await x.read.FAUCET_AMOUNT(), seed)
    assert.equal(await x.read.MAX_SHARES(), 10_000n)
    assert.equal(await x.read.MAX_ORDER_LIFETIME(), 120n)
    assert.equal(await x.read.SUBMISSION_WINDOW(), day)
    assert.equal(await x.read.decimals(), 6)
    assert.equal(await x.read.symbol(), 'pxUSDC')
    assert.match(await x.read.name(), /Test.*No Value/)
    const markets = await x.read.marketsPage([0n, 64n])
    assert.equal(markets.length, n)
    for (const [index, m] of markets.entries()) {
      assert.deepEqual(m, {
        ...defs[index],
        yesReserve: seed,
        noReserve: seed,
        yesBps: 5000n,
        result: 0n,
        volume: 0n,
        collateral: seed,
        price: 0n,
        observedAt: 0n,
        proofHash: zeroHash,
        sourceMarketId: 0n,
      })
    }
    assert.deepEqual(await x.read.marketsPage([BigInt(n - 1), 20n]), [markets[n - 1]])
    assert.deepEqual(await x.read.marketsPage([2n ** 256n - 1n, 64n]), [])
    assert.deepEqual(await x.read.positionsPage([alice.address, BigInt(n), 1n]), [])
    await conserved(x)
  }
})

test('V3 rejects invalid, duplicated, mispriced or unbacked markets before deployment', async () => {
  const creation = (definitions: typeof staircase, source = oracle, hash: Hex = oracleRuntimeHash) =>
    client.call({ data: encodeDeployData({ abi, bytecode, args: [source, hash, definitions] }) })
  for (const defs of [
    [],
    allAssets(65),
    [btc, btc],
    [{ ...btc, target: 0n }],
    [{ ...btc, target: 10n ** 20n + 1n }],
    [{ ...btc, asset: asset('OTHER') }],
    [{ ...btc, closesAt: closesAt - day }],
  ]) {
    await assert.rejects(creation(defs), /revert/i)
  }
  await assert.rejects(creation(staircase, signer), /revert/i)
  await assert.rejects(creation(staircase, zeroAddress), /revert/i)
  await assert.rejects(creation(staircase, oracle, zeroHash), /revert/i)
  const x = await deploy()
  await assert.rejects(x.read.market([0n]), /MarketMissing/)
  await assert.rejects(x.read.position([4n, alice.address]), /MarketMissing/)
  await assert.rejects(x.read.marketsPage([0n, 0n]), /InvalidPage/)
  await assert.rejects(x.read.positionsPage([alice.address, 0n, 65n]), /InvalidPage/)
})

test('V3 rejects real networks, native ETH and unsupported calls', async () => {
  const x = await deploy()
  assert.equal(
    abi.filter((i) => i.type === 'function' && String(i.stateMutability) === 'payable').length,
    0,
  )
  for (const data of ['0x', '0xdeadbeef', encodeFunctionData({ abi, functionName: 'faucet' })] as const)
    await assert.rejects(client.call({ to: x.address, value: 1n, data }), /revert/i)
  assert.equal(await client.getBalance({ address: x.address }), 0n)
  const chainId = (id: number) => client.transport.request({ method: 'anvil_setChainId', params: [id] })
  try {
    for (const id of [1, 8453, 11155111]) {
      await chainId(id)
      await assert.rejects(x.simulate.faucet(), /UnsupportedNetwork/)
      await assert.rejects(
        client.call({
          data: encodeDeployData({ abi, bytecode, args: [oracle, oracleRuntimeHash, staircase] }),
        }),
        /revert/i,
      )
      await assert.rejects(
        client.call({
          data: encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }),
        }),
        /revert/i,
      )
    }
  } finally {
    await chainId(client.chain.id)
  }
})

test('V3 faucet is one-shot and ERC-20 balances cannot be drawn from pool escrow', async () => {
  const x = await deploy()
  const a = alice.address,
    b = bob.address
  assert.equal(await x.read.faucetClaimed([a]), false)
  const r = await mined(x.write.faucet({ account: alice }))
  assert.deepEqual(parseEventLogs({ abi, logs: r.logs, eventName: 'Faucet', strict: true })[0].args, {
    user: a,
    amount: seed,
  })
  assert.equal(await x.read.faucetClaimed([a]), true)
  await assert.rejects(x.simulate.faucet({ account: alice }), /AlreadyFunded/)
  await assert.rejects(x.simulate.transfer([x.address, 1n], { account: alice }), /InvalidAddress/)
  await assert.rejects(x.simulate.transfer([zeroAddress, 1n], { account: alice }), /InvalidAddress/)
  await assert.rejects(x.simulate.transfer([a, seed + 1n], { account: alice }), /InsufficientBalance/)
  await assert.rejects(x.simulate.transferFrom([x.address, b, 1n], { account: alice }), /InvalidAddress/)
  await assert.rejects(x.simulate.transferFrom([a, b, 1n], { account: bob }), /InsufficientAllowance/)
  await mined(x.write.transfer([b, unit], { account: alice }))
  await mined(x.write.approve([b, 5n], { account: alice }))
  await mined(x.write.transferFrom([a, b, 3n], { account: bob }))
  assert.equal(await x.read.allowance([a, b]), 2n)
  assert.equal(await x.read.balanceOf([b]), unit + 3n)
  await assert.rejects(x.simulate.transferFrom([a, b, 3n], { account: bob }), /InsufficientAllowance/)
  await conserved(x)
})

test('V3 CPMM keeps both outcomes fully collateralized across directional fills and resales', async () => {
  const x = await funded()
  for (const account of users) {
    await trade(x, 1n, account, true, true, 301n)
    await trade(x, 1n, account, false, true, 112n)
    await trade(x, 1n, account, true, false, 23n)
    await trade(x, 1n, account, false, false, 111n)
    await trade(x, 3n, account, false, true, 10_000n)
    await trade(x, 3n, account, false, false, 10_000n)
    assert.equal(await x.read.allowance([account.address, x.address]), 0n)
    assert.deepEqual(await x.read.position([1n, account.address]), {
      yes: 278n,
      no: 1n,
      claimed: false,
      payout: 0n,
    })
    const page = await x.read.positionsPage([account.address, 0n, 64n])
    assert.deepEqual(page[0], await x.read.position([1n, account.address]))
    assert.deepEqual(page[2], { yes: 0n, no: 0n, claimed: false, payout: 0n })
  }
})

test('V3 reverts stale orders, excess spend and excess share sales atomically', async () => {
  const x = await deploy()
  const now = (await client.getBlock()).timestamp
  const price = await x.read.quote([1n, true, true, 100n])
  const buy = (limit: bigint, nonce = 0n, deadline = now + 120n) =>
    x.simulate.buy([1n, true, 100n, limit, deadline, nonce], { account: alice })
  await assert.rejects(buy(price), /InsufficientBalance/)
  assert.equal(await x.read.nonces([alice.address]), 0n)
  await mined(x.write.faucet({ account: alice }))
  for (const shares of [0n, 10001n])
    await assert.rejects(x.read.quote([1n, true, true, shares]), /InvalidShares/)
  await assert.rejects(buy(price - 1n), /PriceLimit/)
  await assert.rejects(buy(100n * unit + 1n), /PriceLimit/)
  await assert.rejects(buy(price, 1n), /InvalidNonce/)
  await assert.rejects(buy(price, 0n, now - 1n), /OrderExpired/)
  await assert.rejects(buy(price, 0n, now + 600n), /DeadlineTooLong/)
  await trade(x, 1n, alice, true, true, 100n)
  await assert.rejects(buy(price), /InvalidNonce/)
  await assert.rejects(buy(price, 1n), /PriceLimit/)
  const proceeds = await x.read.quote([1n, true, false, 100n])
  const sell = (shares: bigint, min: bigint) =>
    x.simulate.sell([1n, true, shares, min, now + 120n, 1n], { account: alice })
  await assert.rejects(sell(101n, 1n), /InsufficientShares/)
  await assert.rejects(sell(100n, 0n), /PriceLimit/)
  await assert.rejects(sell(100n, proceeds + 1n), /PriceLimit/)
  assert.equal(await x.read.nonces([alice.address]), 1n)
  await conserved(x)
})

async function resolve(
  x: Market,
  id: bigint,
  result: bigint,
  proof: Hex,
  sourceMarketId: bigint,
  sourceProof = proof,
  record = sample,
) {
  const before = await x.read.market([id])
  const supply = await x.read.totalSupply()
  const r = await mined(
    result === 3n
      ? x.write.voidMarket([id], { account: bob })
      : x.write.settle([id, proof], { account: bob }),
  )
  const burn =
    result === 3n
      ? (before.yesReserve + before.noReserve) / 2n
      : result === 1n
        ? before.yesReserve
        : before.noReserve
  const price = result === 3n ? 0n : BigInt(record.priceE8)
  const observedAt = result === 3n ? 0n : BigInt(record.observedAt)
  const proofHash = result === 3n ? zeroHash : keccak256(sourceProof)
  const events = parseEventLogs({ abi, logs: r.logs, eventName: 'Resolved', strict: true })
  assert.equal(events.length, 1)
  assert.deepEqual(events[0].args, {
    id,
    result,
    price,
    observedAt,
    proofHash,
    sourceMarketId,
    burned: burn,
  })
  const transfers = parseEventLogs({ abi, logs: r.logs, eventName: 'Transfer', strict: true })
  assert.equal(transfers.length, 1)
  assert.deepEqual(transfers[0].args, { from: x.address, to: zeroAddress, value: burn })
  assert.equal(await x.read.totalSupply(), supply - burn)
  assert.deepEqual(await x.read.market([id]), {
    ...before,
    result,
    price,
    observedAt,
    proofHash,
    sourceMarketId,
    collateral: before.collateral - burn,
  })
  await assert.rejects(x.simulate.settle([id, proof]), /AlreadyResolved/)
  await assert.rejects(x.simulate.voidMarket([id]), /AlreadyResolved/)
  await conserved(x)
}

test('V3 closes before the observation and the reporter must wait for the full UTC minute plus 30 seconds', async () => {
  const x = await funded()
  const proof = await signObservation(domain(), sample, key)
  const cost = await x.read.quote([1n, true, true, 1n])
  await at(closesAt - 1n)
  assert.equal(
    (await x.simulate.buy([1n, true, 1n, cost, closesAt - 1n, 0n], { account: alice })).result,
    cost,
  )
  await assert.rejects(x.simulate.settle([1n, proof]), /ResolutionUnavailable/)
  await assert.rejects(x.simulate.voidMarket([1n]), /ResolutionUnavailable/)
  await at(closesAt)
  await assert.rejects(x.read.quote([1n, true, true, 1n]), /TradingClosed/)
  await assert.rejects(
    x.simulate.buy([1n, true, 1n, cost, closesAt, 0n], { account: alice }),
    /TradingClosed/,
  )
  await assert.rejects(x.simulate.settle([1n, '0x']), /InvalidProof/)
  await assert.rejects(x.simulate.claim([1n], { account: alice }), /NotResolved/)
  await at(ready - 1n)
  await assert.rejects(x.simulate.settle([1n, proof]), /revert/i)
  await at(ready)
  assert.equal((await x.simulate.settle([1n, proof])).result, 1n)
  await resolve(x, 1n, 1n, proof, 1n)
  await assert.rejects(x.simulate.claim([1n], { account: alice }), /NoPosition/)
})

test('V3 locks an attestation to its asset, close, network, reporter, verifier address and precise bytes', async () => {
  const x = await funded([btc, { ...btc, asset: asset('ETH') }, { ...btc, closesAt: closesAt + 1n }])
  await at(ready + 60n)
  const proof = await signObservation(domain(), sample, key)
  assert.deepEqual(await verifyProof(domain(), sample.asset, sample.closesAt, proof), sample)
  const otherKey = generatePrivateKey()
  const foreign = privateKeyToAccount(otherKey)
  const bad: Hex[] = [
    '0x',
    proof.slice(0, -2) as Hex,
    (proof + '00') as Hex,
    await signObservation({ ...domain(), chainId: 31337 }, sample, key),
    await signObservation({ ...domain(), oracle: alice.address }, sample, key),
    await signObservation({ ...domain(), signer: foreign.address }, sample, otherKey),
  ]
  for (const candidate of bad) await assert.rejects(x.simulate.settle([1n, candidate]), /revert/i)
  for (const id of [2n, 3n]) await assert.rejects(x.simulate.settle([id, proof]), /revert/i)
  assert.equal((await x.read.market([1n])).price, 0n)
  await resolve(x, 1n, 1n, proof, 1n)
  for (const id of [2n, 3n]) {
    assert.equal((await x.read.market([id])).sourceMarketId, 0n)
    await assert.rejects(x.simulate.settle([id, '0x']), /InvalidProof/)
  }
})

test('V3 shares the first authenticated price across thresholds, settles ties YES, and preserves unclaimed payouts', async () => {
  const x = await funded()
  const proof = await signObservation(domain(), sample, key)
  await trade(x, 1n, alice, true, true, 23n)
  await trade(x, 1n, alice, false, true, 11n)
  await trade(x, 1n, bob, false, true, 7n)
  await trade(x, 2n, alice, true, true, 100n)
  await trade(x, 2n, bob, false, true, 41n)
  await trade(x, 2n, bob, false, false, 8n)
  await trade(x, 3n, bob, true, true, 10000n)
  await at(ready)
  await resolve(x, 2n, 2n, proof, 2n)
  await redeem(x, 2n, alice, 0n)
  for (const id of [1n, 3n]) {
    const m = await x.read.market([id])
    assert.equal(m.sourceMarketId, 2n)
    assert.equal(m.proofHash, keccak256(proof))
    assert.equal(m.price, median)
    assert.equal(m.observedAt, BigInt(sample.observedAt))
    assert.equal(m.result, 0n)
    await assert.rejects(x.simulate.voidMarket([id]), /PriceLocked/)
    await assert.rejects(x.simulate.settle([id, proof]), /PriceLocked/)
    await assert.rejects(x.simulate.claim([id], { account: bob }), /NotResolved/)
  }
  await resolve(x, 1n, 1n, '0x', 2n, proof)
  await redeem(x, 1n, bob, 0n)
  await at(closesAt + day + 600n)
  // A late sibling still uses the locked quote. Disabling the verifier now
  // cannot change the outcome or invalidate an existing claim.
  await client.setCode({ address: oracle, bytecode: '0x' })
  await assert.rejects(x.simulate.voidMarket([3n]), /PriceLocked/)
  await resolve(x, 3n, 1n, '0x', 2n, proof)
  await redeem(x, 3n, bob, 10000n * unit)
  await redeem(x, 2n, bob, 33n * unit)
  await redeem(x, 1n, alice, 23n * unit)
  assert.equal(await x.read.totalCollateral(), 0n)
  assert.equal(await x.read.balanceOf([x.address]), 0n)
})

test('V3 accepts the last eligible block, refuses late proofs, and voids unmatched shares at half par', async () => {
  const x = await funded()
  const proof = await signObservation(domain(), sample, key)
  await trade(x, 1n, alice, true, true, 101n)
  await trade(x, 1n, alice, false, true, 2n)
  await trade(x, 1n, alice, false, false, 1n)
  await trade(x, 1n, bob, false, true, 9n)
  await at(closesAt + day - 1n)
  assert.equal((await x.simulate.settle([1n, proof])).result, 1n)
  await assert.rejects(x.simulate.voidMarket([1n]), /ResolutionUnavailable/)
  await at(closesAt + day)
  await assert.rejects(x.simulate.settle([1n, proof]), /ResolutionUnavailable/)
  assert.equal((await x.simulate.voidMarket([1n])).result, 3n)
  await resolve(x, 1n, 3n, '0x', 0n)
  await redeem(x, 1n, bob, (9n * unit) / 2n)
  await redeem(x, 1n, alice, (102n * unit) / 2n)
  for (const id of [2n, 3n]) {
    await assert.rejects(x.simulate.settle([id, proof]), /ResolutionUnavailable/)
    await resolve(x, id, 3n, '0x', 0n)
  }
  assert.equal(await x.read.totalCollateral(), 0n)
})

test('V3 changed or missing oracle bytecode cannot post data, but the timeout path stays available', async () => {
  const x = await funded([btc])
  const proof = await signObservation(domain(), sample, key)
  await trade(x, 1n, alice, true, true, 3n)
  await at(ready)
  await client.setCode({ address: oracle, bytecode: '0x' })
  await assert.rejects(x.simulate.settle([1n, proof]), /InvalidOracle/)
  await assert.rejects(x.simulate.voidMarket([1n]), /ResolutionUnavailable/)
  await at(closesAt + day)
  await resolve(x, 1n, 3n, '0x', 0n)
  await redeem(x, 1n, alice, (3n * unit) / 2n)
  assert.equal(await x.read.totalCollateral(), 0n)
})

test('V3 historical three-venue candles yield independently verified receipts for all eight assets', async () => {
  const x = await funded(allAssets(8))
  for (let i = 0; i < oracleClose.length; i++) {
    await trade(x, BigInt(i + 1), alice, i === 0, true, 13n)
    await trade(x, BigInt(i + 1), bob, i !== 0, true, 25n)
  }
  await at(ready)
  for (const [i, record] of oracleClose.entries()) {
    const id = BigInt(i + 1)
    const proof = await signObservation(domain(), record, key)
    assert.deepEqual(await verifyProof(domain(), record.asset, record.closesAt, proof), record)
    await resolve(x, id, i === 0 ? 1n : 2n, proof, id, proof, record)
    await redeem(x, id, alice, 13n * unit)
    await redeem(x, id, bob, 0n)
  }
  assert.equal(await x.read.totalCollateral(), 0n)
  assert.equal(await x.read.balanceOf([x.address]), 0n)
})
