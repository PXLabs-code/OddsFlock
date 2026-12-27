import { spawnChain } from './anvil'
// The verifier needs no credentials, only signed local envelopes. It rebuilds
// forecast decisions and accounting from the initial observations, checks every
// receipt on a fresh Anvil and verifies full on-chain storage before scoring.
import assert from 'node:assert/strict'
import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isHex,
  keccak256,
  parseEventLogs,
  recoverTypedDataAddress,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
  type TransactionReceipt,
} from 'viem'
import { abi } from '../../src/v3/contract'
import { verifyProof, reporterDelay } from '../../src/v3/oracle'
import type { ReplayMarket, ReplayPrediction } from '../../src/v31/replay/types'
import { oracleClose } from '../../tests/v3-oracle-fixture'
import { gasCredit, localChainId } from '../../tests/v3-harness/anvil'
import { assertDeployment } from '../../tests/v3-harness/ledger'
import { deployment, plan, genesis, settleTime, closesAt, unit, seed, type Listing } from './plan'
import { commitment, perPoolBudget, predict, queue, trim, type Pick } from './policy'
import { type Archive, type Entry, send, stamp, signedInput, scheme } from './archive'
import { checkPrice, emptyPool, odds } from './amm'
import { leaderboard } from './score'

type Holding = {
  pick: Pick
  cost: bigint
  sold: number
  proceeds: bigint
  buyHash: Hash
  sellHash: Hash
  payout: bigint
}
type Lock = { price: bigint; observedAt: bigint; sourceMarketId: bigint; proofHash: Hash }
function logs(
  r: TransactionReceipt,
  contract: Address,
  name: string,
  args: object,
  from: Address,
  to: Address,
  value: bigint,
) {
  assert.equal(r.logs.length, 2)
  for (const [index, l] of r.logs.entries()) {
    assert.equal(getAddress(l.address), contract)
    assert.equal(l.logIndex, index)
    assert.equal(l.transactionHash, r.transactionHash)
    assert.equal(l.blockHash, r.blockHash)
    assert(!l.removed)
  }
  const decoded = parseEventLogs({ abi, logs: r.logs, strict: true })
  assert.equal(decoded.length, 2)
  assert.deepEqual(decoded.find((e) => e.eventName === name)?.args, args)
  assert.deepEqual(decoded.find((e) => e.eventName === 'Transfer')?.args, { from, to, value })
}

export async function audit(data: Archive, digest: string) {
  const { header: h, rows } = data
  const p = plan(h.mode)
  assert.equal(h.scheme, scheme)
  assert.equal(h.genesis, genesis)
  assert.equal(h.settleTime, settleTime)
  assert.equal(h.chainId, localChainId)
  assert.equal(new Date(h.createdAt).toISOString(), h.createdAt)
  assert(Number.isSafeInteger(h.elapsedMs) && h.elapsedMs > 0)
  assert.equal(rows.length, p.total)
  assert.equal(new Set(rows.map((r) => r.hash)).size, p.total)
  assert.equal(h.wallets.length, p.size)
  const owners = [h.deployer, ...h.wallets]
  const identities = [...owners, h.signer]
  assert.equal(new Set(identities.map((a) => getAddress(a))).size, p.size + 2)
  assert(identities.every((a) => getAddress(a) === a && a !== zeroAddress))
  const chain = await spawnChain(genesis)
  const { client } = chain
  try {
    const { networks, creation } = deployment(p, h.deployer, h.signer, chain.rpc)
    const pools = p.markets.map(() => emptyPool())
    const books = h.wallets.map(() => ({
      nonce: networks.map(() => 0n),
      balance: networks.map(() => 0n),
      spent: networks.map(() => 0n),
      held: new Map<number, Holding>(),
      predictions: [] as ReplayPrediction[],
      volume: 0n,
    }))
    const nonce = new Map<Address, number>(),
      fees = new Map<Address, bigint>()
    let offset = 0
    const mark = performance.now()
    function expected(row: Entry, from: Address, to?: Address) {
      assert.equal(row.from, from)
      assert.equal(row.block, offset + 1 + (offset >= p.beforeClose ? 1 : 0))
      assert.equal(keccak256(row.raw), row.hash)
      return signedInput(row.raw, to, nonce.get(from) ?? 0)
    }
    async function restore(from: Address, to: Address | undefined, input: Hex, meta: PickMeta) {
      const row = rows[offset]
      assert.equal(expected(row, from, to), input)
      const receipt = await send(client, row.raw, from, to)
      assert.deepEqual(row, { ...stamp(receipt, row.raw), ...meta })
      nonce.set(from, (nonce.get(from) ?? 0) + 1)
      fees.set(from, (fees.get(from) ?? 0n) + receipt.gasUsed * receipt.effectiveGasPrice)
      offset++
      if (offset % 2000 === 0)
        console.log(
          offset + '/' + p.total + ' replayed, ' + Math.round((performance.now() - mark) / 1000) + ' s',
        )
      return receipt
    }
    await chain.fund(h.deployer)
    for (const [i, init] of creation.entries()) {
      const r = await restore(h.deployer, undefined, init, { action: 'deploy' })
      assert(r.contractAddress)
      assert.equal(getAddress(r.contractAddress), i === 0 ? networks[0].oracle : networks[i - 1].address)
      if (i === 0) continue
      const events = parseEventLogs({ abi, logs: r.logs, eventName: 'MarketCreated', strict: true })
      assert.equal(events.length, p.perGroup)
      for (const [j, e] of events.entries()) {
        assert.deepEqual(e.args, { ...p.markets[(i - 1) * p.perGroup + j].definition, id: BigInt(j + 1) })
      }
    }
    for (const net of networks) await assertDeployment(client, net)
    for (const address of h.wallets) await chain.fund(address)
    for (const [j, net] of networks.entries())
      for (const [i, owner] of h.wallets.entries()) {
        const r = await restore(owner, net.address, encodeFunctionData({ abi, functionName: 'faucet' }), {
          action: 'faucet',
          amount: String(seed),
        })
        logs(r, net.address, 'Faucet', { user: owner, amount: seed }, zeroAddress, owner, seed)
        books[i].balance[j] = seed
      }

    for (const m of p.markets) {
      const { index, marketId, group } = m
      const pool = pools[index],
        id = BigInt(marketId)
      const { address } = networks[group]
      for (const action of ['buy', 'sell'] as const)
        for (const i of queue(p.size, index, action === 'sell')) {
          const owner = h.wallets[i],
            user = books[i],
            row = rows[offset]
          const buy = action === 'buy',
            before = odds(pool)
          const holding = user.held.get(index)
          assert.equal(!!holding, !buy)
          const pick = buy ? predict(i, m.open, m.definition.target, before) : holding!.pick
          const shares = buy ? pick.shares : trim(i, pick, before)
          const yes = pick.side === 'YES'
          assert(row.amount && /^[1-9]\d{0,10}$/.test(row.amount))
          const amount = BigInt(row.amount)
          checkPrice(pool, yes, buy, shares, amount)
          const deadline = BigInt(genesis + offset + 90)
          assert(deadline < BigInt(closesAt))
          const orderNonce = user.nonce[group]++
          const input = encodeFunctionData({
            abi,
            functionName: action,
            args: [id, yes, BigInt(shares), amount, deadline, orderNonce],
          })
          const meta: PickMeta = {
            action,
            index,
            amount: String(amount),
            yesBps: pick.yesBps,
            poolBps: before,
          }
          if (buy) {
            assert(isHex(row.forecastSig) && row.forecastSig.length === 132)
            const recovered = await recoverTypedDataAddress({
              ...commitment(address, marketId, pick, rows[offset - 1].blockHash, keccak256(input)),
              signature: row.forecastSig,
            })
            assert.equal(recovered, owner)
            meta.forecastSig = row.forecastSig
            user.spent[group] += amount
            assert(user.spent[group] <= perPoolBudget)
            user.held.set(index, {
              pick,
              cost: amount,
              buyHash: row.hash,
              sold: 0,
              proceeds: 0n,
              sellHash: zeroHash,
              payout: 0n,
            })
          } else {
            assert(holding && holding.sold === 0 && shares > 0 && shares < holding.pick.shares)
            Object.assign(holding, { sold: shares, proceeds: amount, sellHash: row.hash })
          }
          user.volume += amount
          user.balance[group] += buy ? -amount : amount
          assert(user.balance[group] >= 0n)
          const r = await restore(owner, address, input, meta)
          logs(
            r,
            address,
            'Traded',
            { id, user: owner, yes, isBuy: buy, shares: BigInt(shares), amount, nonce: orderNonce },
            buy ? owner : address,
            buy ? address : owner,
            amount,
          )
          const live = await client.readContract({
            address,
            abi,
            functionName: 'market',
            args: [id],
            blockNumber: r.blockNumber,
          })
          assert.deepEqual(live, {
            ...m.definition,
            ...pool,
            yesBps: BigInt(odds(pool)),
            result: 0n,
            price: 0n,
            observedAt: 0n,
            sourceMarketId: 0n,
            proofHash: zeroHash,
          })
        }
    }
    assert.equal(offset, p.beforeClose)
    assert.equal(Number((await client.getBlock()).timestamp), genesis + p.beforeClose)
    await chain.advance(settleTime)
    const locks = new Map<string, Lock>()
    const markets: ReplayMarket[] = []
    for (const m of p.markets) {
      const { group, index, marketId, sourceMarketId } = m
      const id = BigInt(marketId),
        net = networks[group],
        pool = pools[index]
      const input = expected(rows[offset], h.deployer, net.address)
      const call = decodeFunctionData({ abi, data: input })
      assert(call.functionName === 'settle')
      const proof = call.args[1]
      let lock = locks.get(m.open.asset)
      if (marketId === sourceMarketId) {
        assert(!lock)
        const sample = oracleClose.find((r) => r.asset === m.open.asset && r.closesAt === closesAt)
        assert(sample && settleTime >= sample.observedAt + reporterDelay)
        const signed = await verifyProof(net, sample.asset, closesAt, proof)
        assert.deepEqual(signed, sample)
        const median = sample.pricesE8
          .map((v) => BigInt(v))
          .sort((a, b) => (a === b ? 0 : a < b ? -1 : 1))[1]
        assert.equal(median, BigInt(signed.priceE8))
        lock = {
          price: median,
          observedAt: BigInt(signed.observedAt),
          proofHash: keccak256(proof),
          sourceMarketId: id,
        }
        locks.set(m.open.asset, lock)
      } else {
        assert.equal(proof, '0x')
        assert(lock && lock.sourceMarketId === BigInt(sourceMarketId))
      }
      const won = lock.price >= m.definition.target
      const result = won ? 1n : 2n
      const burned = won ? pool.yesReserve : pool.noReserve
      pool.collateral -= burned
      const r = await restore(
        h.deployer,
        net.address,
        encodeFunctionData({ abi, functionName: 'settle', args: [id, proof] }),
        { action: 'settle', index, amount: String(result) },
      )
      logs(r, net.address, 'Resolved', { id, result, ...lock, burned }, net.address, zeroAddress, burned)
      const actual = await client.readContract({
        address: net.address,
        abi,
        functionName: 'market',
        args: [id],
      })
      assert.deepEqual(actual, { ...m.definition, ...pool, yesBps: BigInt(odds(pool)), result, ...lock })
      const record: ReplayMarket = {
        index,
        contract: net.address,
        marketId,
        asset: m.open.asset,
        targetE8: String(m.definition.target),
        openingE8: m.open.priceE8,
        closesAt,
        observedAt: Number(lock.observedAt),
        priceE8: String(lock.price),
        result: won ? 'YES' : 'NO',
        proofHash: lock.proofHash,
        sourceMarketId,
        settleHash: r.transactionHash,
      }
      markets.push(record)
      let debt = 0n
      for (const user of books) {
        const holding = user.held.get(index)!
        if (holding.pick.side === record.result)
          holding.payout = BigInt(holding.pick.shares - holding.sold) * unit
        debt += holding.payout
      }
      assert.equal(pool.collateral, debt)
    }
    assert.equal(locks.size, p.observations)
    for (const m of p.markets) {
      const { index, group } = m
      const { address } = networks[group],
        pool = pools[index],
        id = BigInt(m.marketId)
      for (const [i, owner] of h.wallets.entries()) {
        const user = books[i],
          held = user.held.get(index)!
        const { pick, cost, proceeds, buyHash, sellHash, payout } = held
        const receipt = await restore(
          owner,
          address,
          encodeFunctionData({ abi, functionName: 'claim', args: [id] }),
          { action: 'claim', index, amount: String(payout) },
        )
        logs(receipt, address, 'Claimed', { id, user: owner, payout }, address, owner, payout)
        pool.collateral -= payout
        assert(pool.collateral >= 0n)
        user.balance[group] += payout
        user.predictions.push({
          index,
          yesBps: pick.yesBps,
          side: pick.side,
          profitMicro: String(payout + proceeds - cost),
          buyHash,
          sellHash,
          claimHash: receipt.transactionHash,
        })
      }
      assert.equal(pool.collateral, 0n)
    }
    assert.equal(offset, p.total)

    for (const [j, net] of networks.entries()) {
      const at = { address: net.address, abi }
      const terms = p.markets.filter((m) => m.group === j)
      const range = [0n, BigInt(p.perGroup)] as const
      const all = await client.readContract({ ...at, functionName: 'marketsPage', args: range })
      assert.equal(all.length, terms.length)
      for (const [k, m] of terms.entries()) {
        assert.deepEqual(all[k], {
          ...m.definition,
          ...pools[m.index],
          yesBps: BigInt(odds(pools[m.index])),
          result: markets[m.index].result === 'YES' ? 1n : 2n,
          ...locks.get(m.open.asset),
        })
      }
      const circulating = books.reduce((sum, t) => sum + t.balance[j], 0n)
      assert.equal(await client.readContract({ ...at, functionName: 'totalSupply' }), circulating)
      assert.equal(await client.readContract({ ...at, functionName: 'totalCollateral' }), 0n)
      assert.equal(
        await client.readContract({ ...at, functionName: 'balanceOf', args: [net.address] }),
        0n,
      )
      for (const [i, user] of books.entries()) {
        const address = h.wallets[i]
        const [balance, n, positions, funded] = await Promise.all([
          client.readContract({ ...at, functionName: 'balanceOf', args: [address] }),
          client.readContract({ ...at, functionName: 'nonces', args: [address] }),
          client.readContract({ ...at, functionName: 'positionsPage', args: [address, ...range] }),
          client.readContract({ ...at, functionName: 'faucetClaimed', args: [address] }),
        ])
        assert(funded && balance === user.balance[j] && n === user.nonce[j])
        assert.equal(positions.length, terms.length)
        for (const [k, m] of terms.entries()) assert.deepEqual(positions[k], position(user.held, m))
      }
    }
    for (const address of owners) {
      assert.equal(await client.getTransactionCount({ address }), nonce.get(address))
      assert.equal(await client.getBalance({ address }), gasCredit - fees.get(address)!)
    }
    const result = leaderboard(
      h,
      markets,
      books.map((t) => ({ ...t, balance: t.balance.reduce((s, v) => s + v, 0n) })),
      digest,
    )
    assert.equal(result.board.summary.signedTransactions, rows.length)
    assert.equal(result.board.summary.observations, p.observations)
    assert.equal(result.board.summary.volumeMicro, String(pools.reduce((v, pool) => v + pool.volume, 0n)))
    return result
  } finally {
    await chain.stop()
  }
}
function position(book: Map<number, Holding>, m: Listing) {
  const { pick, sold, payout } = book.get(m.index)!
  const shares = BigInt(pick.shares - sold)
  return {
    yes: pick.side === 'YES' ? shares : 0n,
    no: pick.side === 'NO' ? shares : 0n,
    claimed: true,
    payout,
  }
}
type PickMeta = {
  action: Entry['action']
  index?: number
  amount?: string
  poolBps?: number
  yesBps?: number
  forecastSig?: Hex
}
