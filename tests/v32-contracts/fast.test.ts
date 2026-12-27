// Fresh loopback EVM only. Never read an account or RPC URL from the environment.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  encodeDeployData,
  encodeFunctionData,
  getAddress,
  getContract,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  zeroAddress,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { assertLocal, spawnChain } from '../v3-harness/anvil'
import {
  fastAbi,
  fastBytecode,
  fastRuntimeHash,
  oracleAbi,
  oracleBytecode,
  oracleRuntimeHash,
} from '../../scripts/v32-contracts/artifacts'
import { fixtureFastPrices, signFastPrices, type FastScope } from '../../scripts/v32-oracle'

const cutoff = Date.UTC(2027, 0, 1) / 1000
const close = BigInt(cutoff)
const unit = 1_000_000n
const half = unit / 2n
const btc = 49_000n * 10n ** 8n
const eth = 1_520n * 10n ** 8n
const all = 1023n
const btcYes = 31n
const initial = 10_000n * unit
const fund = 1_000_000n * unit
const W = (mask: bigint, i: number) => (mask & (1n << BigInt(i))) !== 0n

test('Fast test-only lifecycle and full reserve on a fresh 31337 chain', async (t) => {
  const chain = await spawnChain(cutoff - 300)
  t.after(() => chain.stop())
  const { client, advance } = chain
  await assertLocal(client)
  const [owner, agent, other, reporter] = Array.from({ length: 4 }, () =>
    privateKeyToAccount(generatePrivateKey()),
  )
  const a = owner.address
  for (const account of [owner, agent, other]) await chain.fund(account.address)

  const sub = (name: string, body: () => Promise<void>) =>
    t.test(name, async () => {
      const snapshot = await client.snapshot()
      try {
        await body()
      } finally {
        await client.revert({ id: snapshot })
      }
    })
  async function submit(
    who: typeof owner,
    to: Address | undefined,
    data: Hex,
    nonce?: number,
    value = 0n,
  ) {
    await assertLocal(client)
    const raw = await who.signTransaction({
      chainId: 31337,
      type: 'eip1559',
      gas: 5_900_000n,
      maxFeePerGas: 2_000_000_000n,
      maxPriorityFeePerGas: 1n,
      to,
      value,
      data,
      nonce: nonce ?? (await client.getTransactionCount({ address: who.address, blockTag: 'pending' })),
    })
    const hash = await client.sendRawTransaction({ serializedTransaction: raw })
    assert.equal(hash, keccak256(raw))
    return hash
  }
  const wait = async (hash: Hex, who: typeof owner, ok: boolean) => {
    const receipt = await client.waitForTransactionReceipt({
      hash,
      timeout: 6000,
      checkReplacement: false,
    })
    assert.equal(receipt.status, ok ? 'success' : 'reverted')
    assert(isAddressEqual(receipt.from, who.address))
    if (!ok) assert.equal(receipt.logs.length, 0)
    return receipt
  }
  const deploy = async (data: Hex, ok = true) => wait(await submit(owner, undefined, data), owner, ok)
  const oracleInit = (key: Address) =>
    encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [key] })
  const d1 = await deploy(oracleInit(reporter.address))
  assert(d1.contractAddress)
  const oracle = getAddress(d1.contractAddress)
  const init = (source: Address = oracle, time = close, b = btc, e = eth) =>
    encodeDeployData({
      abi: fastAbi,
      bytecode: fastBytecode,
      args: [source, time, b, e],
    })
  const d2 = await deploy(init())
  assert(d2.contractAddress)
  const address = getAddress(d2.contractAddress)
  const { read } = getContract({ abi: fastAbi, address, client })
  const events = (r: typeof d1) => parseEventLogs({ abi: fastAbi, logs: r.logs, strict: true })
  const send = async (data: Hex, who = owner, ok = true, value = 0n) =>
    wait(await submit(who, address, data, undefined, value), who, ok)
  const denied = (data: Hex, who = owner) => send(data, who, false)
  const faucet = encodeFunctionData({ abi: fastAbi, functionName: 'faucet' })
  const authorize = (who: Address = agent.address, cap = initial, r = 1n) =>
    encodeFunctionData({ abi: fastAbi, functionName: 'setAgent', args: [who, r, cap] })
  const revoke = (r = 1n) => authorize(zeroAddress, 0n, r)
  const pause = (on: boolean) =>
    encodeFunctionData({ abi: fastAbi, functionName: 'setPaused', args: [on] })
  const claim = (r = 1n, user: Address = a) =>
    encodeFunctionData({ abi: fastAbi, functionName: 'claim', args: [user, r] })
  const cancel = (r = 1n) => encodeFunctionData({ abi: fastAbi, functionName: 'voidRound', args: [r] })
  const roll = (r = 1n) => encodeFunctionData({ abi: fastAbi, functionName: 'roll', args: [r] })
  const settle = (r: bigint, b: Hex, e: Hex) =>
    encodeFunctionData({ abi: fastAbi, functionName: 'settle', args: [r, b, e] })
  const order = (
    nonce: bigint,
    buy = true,
    shares = 1n,
    mask = all,
    yes = btcYes,
    r = 1n,
    user: Address = a,
  ) =>
    encodeFunctionData({
      abi: fastAbi,
      functionName: 'trade',
      args: [user, r, mask, yes, buy, shares, nonce],
    })
  const scope = (r = 1): FastScope => ({
    chainId: 31337,
    oracle,
    market: address,
    round: r,
    signer: reporter.address,
    closesAt: cutoff + (r - 1) * 300,
  })
  const proof = async (s = scope(), b = btc, e = eth, account = reporter) => {
    const rows = fixtureFastPrices(s.closesAt, [b, e])
    rows[0].pricesE8 = [String(b + 1n), String(b - 1n), String(b)]
    rows[1].pricesE8 = [String(e), String(e + 2n), String(e - 1n)]
    const [x, y] = await signFastPrices(s, rows, account)
    return { b: x.proof, e: y.proof, tx: settle(BigInt(s.round), x.proof, y.proof) }
  }
  const one = await proof()

  async function ledger(available: bigint, locked: bigint) {
    const [supply, liquid, balances, collateral, balance] = await Promise.all([
      read.totalSupply(),
      read.liquidity(),
      read.totalBalances(),
      read.collateral(),
      read.balanceOf([a]),
    ])
    assert.equal(supply, fund + initial)
    assert.equal(balances, available)
    assert.equal(balance, available)
    assert.equal(collateral, locked)
    assert.equal(supply, liquid + collateral + balances)
    assert.equal(await client.getBalance({ address }), 0n)
  }

  await sub(
    'pinned runtimes, complete deployment events, no native-coin, malformed terms or non-operator funding',
    async () => {
      assert.equal(keccak256((await client.getCode({ address: oracle }))!), oracleRuntimeHash)
      assert.equal(keccak256((await client.getCode({ address }))!), fastRuntimeHash)
      assert.equal(await read.operator(), a)
      assert.equal(await read.network(), 31337n)
      assert.equal(await read.oracle(), oracle)
      assert.equal(
        await getContract({ abi: oracleAbi, address: oracle, client }).read.signer(),
        reporter.address,
      )
      assert.equal(await read.currentRound(), 1n)
      const logs = events(d2)
      assert.equal(logs.length, 11)
      assert.equal(logs.filter((l) => l.eventName === 'MarketCreated').length, 10)
      for (let i = 0; i < 10; i++) {
        assert.equal(
          await read.target([1n, BigInt(i)]),
          ((i < 5 ? btc : eth) * BigInt(9900 + 50 * (i % 5))) / 10000n,
        )
      }
      for (const data of [
        oracleInit(zeroAddress),
        init(other.address),
        init(oracle, close + 1n),
        init(oracle, close - 240n),
        init(oracle, close + 180n),
        init(oracle, close, 9999n),
        init(oracle, close, btc, 10n ** 20n + 1n),
      ])
        await deploy(data, false)
      await send('0x', owner, false, 1n)
      await send(faucet, owner, false, 1n)
      await denied(faucet, agent)
      await send(faucet)
      await denied(faucet)
      await ledger(initial, 0n)
      await denied(order(0n, true, 20000n))
      await ledger(initial, 0n)
      await send(order(0n, true, 20000n, 1n, 1n))
      await ledger(0n, 20000n * unit)
    },
  )
  await sub(
    'mainnet, foreign fork and chain changes reject deployment or writes, tested only via local eth_call',
    async () => {
      const set = async (id: number) =>
        client.transport.request({ method: 'anvil_setChainId', params: [id] })
      try {
        await set(1)
        assert.equal(await client.getChainId(), 1)
        for (const data of [oracleInit(reporter.address), init()])
          await assert.rejects(client.call({ account: a, data, gas: 5_900_000n }))
        await assert.rejects(client.call({ account: a, to: address, data: faucet }))
        await set(84538453)
        assert.equal(await client.getChainId(), 84538453)
        await assert.rejects(client.call({ account: a, to: address, data: faucet }))
        await assert.rejects(client.call({ account: a, data: init(), gas: 5_900_000n }))
        const { data } = await client.call({
          account: a,
          data: oracleInit(reporter.address),
          gas: 5_900_000n,
        })
        assert(data && keccak256(data) === oracleRuntimeHash)
      } finally {
        await set(31337)
      }
    },
  )
  await sub(
    'pause, quotas, operator holdings, rotation, revoked key, signatures and nonce replays',
    async () => {
      await send(faucet)
      for (const data of [authorize(), pause(true), roll(), claim(), cancel(), one.tx, order(0n)])
        await denied(data, other)
      await denied(order(0n, true, 1n, all, all, 1n, other.address))
      for (const data of [
        authorize(agent.address, half - 1n),
        authorize(a),
        authorize(agent.address, initial + 1n),
        authorize(zeroAddress, unit),
        authorize(agent.address, unit, 2n),
        revoke(),
      ])
        await denied(data)
      for (const data of [
        order(0n, true, 0n),
        order(0n, true, 1n, 0n, 0n),
        order(0n, true, 1n, all + 1n),
        order(0n, true, 1n, 5n, 7n),
        order(1n),
      ])
        await denied(data)
      await send(order(0n))
      await denied(order(0n))
      await send(authorize(agent.address, 10n * unit))
      await denied(order(2n, false), agent)
      await denied(order(2n, true, 3n), agent)
      assert.equal((await read.agents([a]))[2], 10n * unit)
      assert.equal(await read.nonces([a]), 2n)
      await send(order(2n, true, 2n), agent)
      await send(order(3n, false), agent)
      assert.equal((await read.agents([a]))[2], 0n)
      await denied(order(4n), agent)
      await denied(order(4n, false, 2n), agent)
      await send(authorize(other.address))
      await denied(order(5n), agent)
      await denied(order(5n, false), other)
      await send(pause(true))
      await denied(order(5n), other)
      await denied(order(5n))
      await denied(authorize())
      await send(revoke())
      await send(pause(false))
      await denied(order(6n), other)
      await denied(order(5n))
      await send(order(6n, false, 2n))
      await ledger(initial, 0n)
      for (let i = 0n; i < 10n; i++) assert.deepEqual(await read.position([a, 1n, i]), [0n, 0n])
    },
  )
  await sub('exact T cutoff and T+90 unlock, paused settlement and zero-payout claims', async () => {
    await send(faucet)
    await advance(cutoff - 2)
    const lose = all ^ (7n | (7n << 5n))
    await send(order(0n, true, 1n, all, lose))
    const late = await denied(order(1n))
    assert.equal((await client.getBlock({ blockNumber: late.blockNumber })).timestamp, close)
    await denied(order(1n, false, 1n, all, lose))
    await denied(authorize())
    await denied(roll())
    await denied(claim())
    await send(pause(true))
    await advance(cutoff + 88)
    const early = await denied(one.tx)
    assert.equal((await client.getBlock({ blockNumber: early.blockNumber })).timestamp, close + 89n)
    const settled = await send(one.tx)
    assert.equal((await client.getBlock({ blockNumber: settled.blockNumber })).timestamp, close + 90n)
    assert.equal(events(settled).filter((l) => l.eventName === 'Resolved').length, 10)
    await denied(one.tx)
    await denied(claim(), other)
    await denied(claim(1n, other.address))
    const paid = await send(claim())
    const payout = events(paid).find((l) => l.eventName === 'Claimed')
    assert(payout && payout.args.payoutMicro === 0n && payout.args.releasedMicro === 10n * unit)
    await denied(claim())
    await ledger(initial - 5n * unit, 0n)
  })
  await sub(
    'wrong domain, asset, reporter, round, clock, market, outlier and incomplete proof never partially settle',
    async () => {
      await advance(cutoff + 90)
      const s = scope()
      for (const wrong of [
        { market: other.address },
        { oracle: agent.address },
        { round: 2 },
        { closesAt: cutoff - 60 },
      ]) {
        const invalid = await proof({ ...s, ...wrong })
        await denied(settle(1n, one.b, invalid.e))
      }
      await denied((await proof({ ...s, signer: other.address }, btc, eth, other)).tx)
      const changed = ('0x' + (btc * 2n).toString(16).padStart(64, '0') + one.b.slice(66)) as Hex
      for (const data of [
        settle(1n, one.e, one.b),
        settle(1n, one.b, '0x'),
        settle(1n, changed, one.e),
        settle(1n, one.b, (one.e + '00') as Hex),
      ])
        await denied(data)
      assert.deepEqual(await read.rounds([1n]), [close, btc, eth, 0n, 0n, 0n, 1n])
      await send(one.tx)
      assert.deepEqual(await read.rounds([1n]), [close, btc, eth, btc, eth, 231n, 2n])
    },
  )
  await sub('incomplete batch sales revert earlier fills, charges and the order nonce', async () => {
    await send(faucet)
    await send(authorize(agent.address, 10n * unit))
    // Acquire four YES and five NO positions. A later sale attempts all ten.
    await send(order(1n, true, 2n, 511n, 15n), agent)
    await denied(order(2n, false, 1n, all, 15n), agent)
    await ledger(initial - 9n * unit, 18n * unit)
    assert.equal((await read.agents([a]))[2], unit)
    assert.equal(await read.nonces([a]), 2n)
    for (let i = 0n; i < 10n; i++) {
      assert.deepEqual(await read.position([a, 1n, i]), [i < 4n ? 2n : 0n, i >= 4n && i < 9n ? 2n : 0n])
    }
    await send(order(2n, false, 2n, 511n, 15n), agent)
    await ledger(initial, 0n)
    await denied(order(3n, true, 1n, 7n, 7n), agent)
  })
  await sub('a delayed winning claim cannot consume new-round collateral', async () => {
    await send(faucet)
    // Tie counts as YES at the central strike. All chosen sides should win.
    await send(order(0n, true, 1000n, all, 231n))
    await advance(cutoff + 89)
    await send(one.tx)
    await send(roll())
    await send(order(1n, true, 1000n, all, 0n, 2n))
    await ledger(0n, 20_000n * unit)
    await send(claim(1n))
    await denied(claim(1n))
    await ledger(initial, 10_000n * unit)
    for (let i = 0n; i < 10n; i++) {
      assert.deepEqual(await read.position([a, 2n, i]), [0n, 1000n])
    }
    await advance(cutoff + 389)
    await send((await proof(scope(2), btc / 2n, eth / 2n)).tx)
    await send(claim(2n))
    await ledger(2n * initial, 0n)
  })
  await sub('two submitters and a duplicate in the same block leave just ten settlements', async () => {
    await advance(cutoff + 90)
    const n = await client.getTransactionCount({ address: a })
    await client.setAutomine(false)
    try {
      const [x, y] = await Promise.all([
        submit(owner, address, one.tx, n),
        submit(other, address, one.tx),
      ])
      const z = await submit(owner, address, one.tx, n + 1)
      await client.mine({ blocks: 1 })
      const [first, outsider, duplicate] = await Promise.all([
        wait(x, owner, true),
        wait(y, other, false),
        wait(z, owner, false),
      ])
      assert.equal(first.blockHash, outsider.blockHash)
      assert.equal(first.blockHash, duplicate.blockHash)
      assert.equal(events(first).filter((l) => l.eventName === 'Resolved').length, 10)
    } finally {
      await client.setAutomine(true)
    }
  })
  await sub(
    'the last possible 60-second rollover succeeds, generation cannot be duplicated',
    async () => {
      await advance(cutoff + 90)
      await send(one.tx)
      await advance(cutoff + 239)
      const r = await send(roll())
      assert.equal((await client.getBlock({ blockNumber: r.blockNumber })).timestamp, close + 240n)
      assert.equal((await read.rounds([2n]))[0], close + 300n)
      await denied(roll())
      await denied(roll(2n))
    },
  )
  await sub('a one-second-late rollover is rejected without a backdated market', async () => {
    await advance(cutoff + 90)
    await send(one.tx)
    await advance(cutoff + 240)
    await denied(roll())
    assert.equal(await read.currentRound(), 1n)
  })
  await sub(
    'unavailable quotes: no early void, refund at one day only, no later settlement',
    async () => {
      await send(faucet)
      await send(order(0n, true, 2n))
      await ledger(initial - 10n * unit, 20n * unit)
      await advance(cutoff + 86398)
      await denied(cancel())
      await denied(one.tx)
      await send(cancel())
      await denied(cancel())
      await denied(one.tx)
      await denied(roll())
      await send(claim())
      await denied(claim())
      await ledger(initial, 0n)
    },
  )
  await sub(
    'three signed rounds, two deterministic rolls, thirty outcomes, all positions credited once',
    async () => {
      let gas = d1.gasUsed + d2.gasUsed
      const run = async (data: Hex, who = owner) => {
        const receipt = await send(data, who)
        gas += receipt.gasUsed
        return events(receipt)
      }
      await run(faucet)
      let expected = initial
      let nonce = 0n
      let baseB = btc,
        baseE = eth
      let created = 10,
        settled = 0,
        rolled = 0,
        claimed = 0
      for (let i = 1; i <= 3; i++) {
        const r = BigInt(i)
        const at = cutoff + 300 * (i - 1)
        const nextB = baseB + (baseB * BigInt(i - 2)) / 100n
        const nextE = baseE - (baseE * BigInt(i - 2)) / 100n
        const opening = [BigInt(at), baseB, baseE]
        assert.deepEqual(await read.rounds([r]), [...opening, 0n, 0n, 0n, 1n])
        if (r > 1n) await denied(order(nonce, true, 1n, all, btcYes, r), agent)
        await run(authorize(agent.address, 10n * unit, r))
        nonce++
        const yes = 341n
        await run(order(nonce++, true, 2n, all, yes, r), agent)
        await run(order(nonce++, false, 1n, all, yes, r), agent)
        expected -= 5n * unit
        await ledger(expected, 10n * unit)
        const data = await proof(scope(i), nextB, nextE)
        await advance(at + 89)
        const logs = await run(data.tx)
        let payout = 0n,
          mask = 0n
        const resolutions = logs.filter((l) => l.eventName === 'Resolved')
        assert.equal(resolutions.length, 10)
        settled += resolutions.length
        for (let k = 0; k < 10; k++) {
          const p = k < 5 ? nextB : nextE
          const anchor = k < 5 ? baseB : baseE
          const strike = (anchor * BigInt(9900 + 50 * (k % 5))) / 10000n
          const won = p >= strike
          assert.deepEqual(resolutions[k].args, {
            round: r,
            index: BigInt(k),
            priceE8: p,
            result: won ? 1n : 2n,
          })
          if (won) mask |= 1n << BigInt(k)
          if (W(yes, k) === won) payout += unit
        }
        assert.deepEqual(await read.rounds([r]), [...opening, nextB, nextE, mask, 2n])
        assert.deepEqual(logs.find((l) => l.eventName === 'RoundSettled')?.args, {
          round: r,
          btcPriceE8: nextB,
          ethPriceE8: nextE,
          yesMask: mask,
          btcProofHash: keccak256(data.b),
          ethProofHash: keccak256(data.e),
        })
        const reward = (await run(claim(r))).find((l) => l.eventName === 'Claimed')
        assert(reward && reward.args.payoutMicro === payout && reward.args.releasedMicro === 10n * unit)
        claimed++
        expected += payout
        await ledger(expected, 0n)
        assert.equal(await read.claimed([r]), true)
        for (let k = 0n; k < 10n; k++) assert.deepEqual(await read.position([a, r, k]), [0n, 0n])
        if (i < 3) {
          const events = await run(roll(r))
          created += events.filter((l) => l.eventName === 'MarketCreated').length
          rolled++
        } else {
          await denied(roll(r))
          await run(revoke(r))
          assert.deepEqual(await read.agents([a]), [zeroAddress, 0n, 0n])
        }
        baseB = nextB
        baseE = nextE
      }
      assert.deepEqual(
        { created, settled, rolled, claimed },
        { created: 30, settled: 30, rolled: 2, claimed: 3 },
      )
      assert.equal(await read.currentRound(), 3n)
      assert(gas < 40_000_000n)
      t.diagnostic('Fast path incl. deployments: ' + gas + ' gas, 30 markets, 3 claims, 2 rolls')
    },
  )
})
