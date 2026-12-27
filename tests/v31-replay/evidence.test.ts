import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  decodeFunctionData,
  getContractAddress,
  isAddress,
  isHash,
  keccak256,
  recoverTransactionAddress,
  recoverTypedDataAddress,
  type Address,
} from 'viem'
import { abi } from '../../src/v3/contract'
import { verifyProof } from '../../src/v3/oracle'
import {
  replaySummary as s,
  replayMarkets as markets,
  replayAgents as agents,
  getReplayAgent,
} from '../../src/v31/replay'
import { archiveName, readArchive, sha256, signedInput } from '../../scripts/v31-replay/archive'
import { closesAt, genesis, plan, seed, unit } from '../../scripts/v31-replay/plan'
import { commitment, predict } from '../../scripts/v31-replay/policy'
import { oracleClose } from '../v3-oracle-fixture'

const {
  data: { header: h, rows },
  bytes,
} = readArchive('docs/evidence/' + archiveName)
const workload = plan('full')
const byHash = new Map(rows.map((r) => [r.hash as string, r]))

test('Release counts are supported by distinct signed local transactions and block references', () => {
  assert.equal(h.mode, 'full')
  assert.equal(h.chainId, 31337)
  assert.equal(s.scope, 'internal')
  assert.equal(s.chainId, h.chainId)
  assert.equal(s.sha256, sha256(bytes))
  assert.equal(s.createdAt, h.createdAt)
  assert.equal(s.elapsedMs, h.elapsedMs)
  assert.equal(s.wallets, 50)
  assert.equal(s.markets, 104)
  assert.equal(s.observations, 8)
  assert.equal(s.trades, 10400)
  assert.equal(s.signedTransactions, 15807)
  assert.equal(s.collateralAfterClaimsMicro, '0')
  assert.equal(s.initialPerWalletMicro, String(2n * seed))
  assert.equal(rows.length, workload.total)
  assert.equal(byHash.size, rows.length)
  assert.equal(new Set(rows.map((r) => r.blockHash)).size, rows.length)
  assert.equal(new Set(agents.map((a) => a.address)).size, s.wallets)
  assert.equal(new Set(markets.map((m) => m.contract + '/' + m.marketId)).size, s.markets)
  const counts = { deploy: 0, buy: 0, sell: 0, faucet: 0, settle: 0, claim: 0 }
  for (const [offset, r] of rows.entries()) {
    counts[r.action]++
    assert.equal(keccak256(r.raw), r.hash)
    assert.equal(r.block, offset + 1 + (offset >= workload.beforeClose ? 1 : 0))
    assert(isHash(r.blockHash) && isHash(r.logsHash) && BigInt(r.gasUsed) > 0n)
    if (r.action === 'buy' || r.action === 'sell') assert(genesis + r.block < closesAt)
  }
  assert.deepEqual(counts, {
    deploy: s.deployments,
    faucet: s.faucets,
    buy: s.buys,
    sell: s.sells,
    settle: s.settled,
    claim: s.claims,
  })
  assert.deepEqual(counts, { deploy: 3, faucet: 100, buy: 5200, sell: 5200, settle: 104, claim: 5200 })
})

test('All strike outcomes refer to the correct local EIP-712 observation and historical three-venue close', async () => {
  const oracle = getContractAddress({ from: h.deployer, nonce: 0n })
  const proofs = new Map<string, string>()
  let nonce = 3
  for (const [i, m] of markets.entries()) {
    const spec = workload.markets[i]
    const contract = getContractAddress({ from: h.deployer, nonce: BigInt(1 + spec.group) })
    assert.equal(m.index, i)
    assert.equal(m.contract, contract)
    assert.equal(m.marketId, spec.marketId)
    assert.equal(m.sourceMarketId, spec.sourceMarketId)
    assert.equal(m.targetE8, String(spec.definition.target))
    assert.equal(m.openingE8, spec.open.priceE8)
    assert.equal(m.asset, spec.open.asset)
    assert.equal(m.closesAt, closesAt)
    const row = byHash.get(m.settleHash)!
    assert.equal(row.index, i)
    assert.equal(row.action, 'settle')
    const call = decodeFunctionData({ abi, data: signedInput(row.raw, contract, nonce++) })
    assert(call.functionName === 'settle' && Number(call.args[0]) === m.marketId)
    const proof = call.args[1]
    if (spec.marketId === spec.sourceMarketId) {
      const o = await verifyProof(
        { chainId: 31337, oracle, signer: h.signer },
        spec.open.asset,
        closesAt,
        proof,
      )
      assert.deepEqual(
        o,
        oracleClose.find((r) => r.asset === m.asset),
      )
      assert.equal(keccak256(proof), m.proofHash)
      proofs.set(m.asset, m.proofHash)
    } else assert.equal(proof, '0x')
    const candle = oracleClose.find((c) => c.asset === m.asset)!
    assert.equal(m.proofHash, proofs.get(m.asset))
    assert.equal(m.priceE8, candle.priceE8)
    assert.equal(m.observedAt, candle.observedAt)
    assert.equal(m.result, BigInt(m.priceE8) >= BigInt(m.targetE8) ? 'YES' : 'NO')
    assert.equal(row.amount, m.result === 'YES' ? '1' : '2')
  }
  assert.equal(proofs.size, s.observations)
})

const round = (x: number) => (x < 0 ? -Math.round(-x) : Math.round(x))
test('Every P&L point and score is recomputed from the linked buy, sell and claim, with one sampled signed decision per wallet', async () => {
  const used = new Set<string>()
  let turnover = 0n
  const initial = BigInt(s.initialPerWalletMicro)
  for (const [rank, a] of agents.entries()) {
    assert.equal(a.rank, rank + 1)
    if (rank) assert(agents[rank - 1].brierE8 <= a.brierE8)
    assert(isAddress(a.address))
    const wallet = h.wallets.indexOf(a.address)
    assert(wallet >= 0)
    const detail = getReplayAgent(a.id)!
    assert.equal(detail.predictions.length, markets.length)
    assert.equal(detail.curveMicro.length, markets.length + 1)
    assert.equal(detail.curveMicro[0], '0')
    let pnl = 0n,
      volume = 0n,
      peak = initial,
      maxDD = 0,
      brier = 0,
      wins = 0
    for (const [i, p] of detail.predictions.entries()) {
      assert.equal(p.index, i)
      const m = markets[i]
      const ids = [p.buyHash, p.sellHash, p.claimHash]
      const [buy, sell, claim] = ids.map((hash) => {
        assert(!used.has(hash))
        used.add(hash)
        const row = byHash.get(hash)!
        assert.equal(row.index, i)
        assert.equal(row.from, a.address)
        return row
      })
      assert(buy.action === 'buy' && sell.action === 'sell' && claim.action === 'claim')
      assert(
        buy.block < sell.block &&
          sell.block < byHash.get(m.settleHash)!.block &&
          claim.block > byHash.get(m.settleHash)!.block,
      )
      assert.equal(p.side, p.yesBps >= 5000 ? 'YES' : 'NO')
      const spec = workload.markets[i]
      const pick = predict(wallet, spec.open, spec.definition.target, buy.poolBps!)
      assert.equal(p.yesBps, pick.yesBps)
      assert.equal(buy.yesBps, pick.yesBps)
      assert.equal(sell.yesBps, pick.yesBps)
      assert.equal(p.side, pick.side)
      if (i === 0) {
        const payload = signedInput(buy.raw, m.contract as Address, 2)
        assert.equal(
          await recoverTransactionAddress({ serializedTransaction: buy.raw as `0x02${string}` }),
          a.address,
        )
        const verified = await recoverTypedDataAddress({
          ...commitment(
            m.contract as Address,
            m.marketId,
            pick,
            rows[buy.block - 2].blockHash,
            keccak256(payload),
          ),
          signature: buy.forecastSig!,
        })
        assert.equal(verified, a.address)
      }
      const delta = BigInt(sell.amount!) + BigInt(claim.amount!) - BigInt(buy.amount!)
      const hit = p.side === m.result
      assert.equal(BigInt(claim.amount!) >= unit, hit)
      if (hit) wins++
      pnl += delta
      volume += BigInt(buy.amount!) + BigInt(sell.amount!)
      assert.equal(p.profitMicro, String(delta))
      assert.equal(detail.curveMicro[i + 1], String(pnl))
      brier += (p.yesBps - (m.result === 'YES' ? 10000 : 0)) ** 2
      if (initial + pnl > peak) peak = initial + pnl
      maxDD = Math.max(maxDD, Number(peak - initial - pnl) / Number(peak))
    }
    assert.equal(a.samples, markets.length)
    assert.equal(a.trades, 2 * a.samples)
    assert.equal(a.wins, wins)
    assert.equal(a.winRateBps, round((wins * 10000) / a.samples))
    assert.equal(a.brierE8, round(brier / a.samples))
    assert.equal(a.maxDrawdownBps, round(maxDD * 10000))
    assert.equal(a.profitMicro, String(pnl))
    assert.equal(a.volumeMicro, String(volume))
    assert.equal(a.returnBps, round(Number(pnl * 10000n) / Number(initial)))
    turnover += volume
  }
  assert.equal(used.size, s.trades + s.claims)
  assert.equal(String(turnover), s.volumeMicro)
})

test('Replay refuses an unrelated destination or nonce and binds each decision to its prior block', async () => {
  const row = rows.find((r) => r.action === 'buy')!
  const owner = h.wallets.indexOf(row.from)
  const contract = markets[0].contract as Address
  assert.throws(() => signedInput(row.raw, h.deployer, 2))
  assert.throws(() => signedInput(row.raw, contract, 3))
  const input = signedInput(row.raw, contract, 2)
  const m = workload.markets[0]
  const pick = predict(owner, m.open, m.definition.target, row.poolBps!)
  const changedParent = rows[row.block - 3].blockHash
  const recovered = await recoverTypedDataAddress({
    ...commitment(contract, m.marketId, pick, changedParent, keccak256(input)),
    signature: row.forecastSig!,
  })
  assert.notEqual(recovered, row.from)
})
