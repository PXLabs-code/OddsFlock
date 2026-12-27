// Offline consistency check of the three interactive Codex CLI trials.
// Transaction hashes and elapsed times are recorded observations. The separate
// verify:v3:agents command replays all signed transactions of the bulk workload.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { encodeFunctionData, getAddress, hexToString, isHash, keccak256, type Address } from 'viem'
import { abi, runtimeHash, oracleRuntimeHash } from '../src/v3/contract'
import { verifyProof } from '../src/v3/oracle'
import type { V3Receipt, V3Side } from '../src/v3/types'
import { definitions, genesis, settlementTime } from '../tests/v3-harness/ledger'
import { oracleClose } from '../tests/v3-oracle-fixture'

type Trial = {
  id: string
  mode: string
  startedAt: string
  firstReadMs: number
  firstBuyMs: number
  elapsedMs: number
  contract: Address
  oracle: Address
  signer: Address
  from: Address
  selection: { marketId: number; side: V3Side; shares: number; expectedMicro: string }
  timeline: { command: string; elapsedMs: number }[]
  receipts: V3Receipt[]
}
const runs = { delta: 9962429687n, atlas: 10005998199n, nova: 10047884800n }
const unit = 1_000_000n,
  seed = 10_000n * unit
const hashes = new Set<string>(),
  addresses = new Set<string>()
function unique(bag: Set<string>, value: string) {
  assert(!bag.has(value))
  bag.add(value)
}

async function verify(id: keyof typeof runs) {
  const t: Trial = JSON.parse(readFileSync('docs/evidence/agent-' + id + '.json', 'utf8'))
  assert.equal(t.id, id)
  assert.equal(t.mode, 'Anvil 31337 • isolated historical replay')
  assert.equal(t.startedAt, new Date(t.startedAt).toISOString())
  const {
    firstReadMs,
    firstBuyMs,
    elapsedMs,
    from,
    oracle,
    signer,
    contract,
    selection,
    timeline,
    receipts,
  } = t
  for (const a of [from, oracle, signer, contract]) unique(addresses, getAddress(a))
  const { marketId, side, shares, expectedMicro } = selection
  assert(Number.isSafeInteger(marketId) && definitions[marketId - 1])
  assert(Number.isSafeInteger(shares) && shares >= 2 && shares <= 1000 && ['YES', 'NO'].includes(side))
  const times = [firstReadMs, ...timeline.map((e) => e.elapsedMs), elapsedMs]
  assert(times.every((n, i) => Number.isSafeInteger(n) && n > (times[i - 1] ?? 0) && n < 600000))
  assert(
    Number.isSafeInteger(firstBuyMs) &&
      firstBuyMs > timeline[1].elapsedMs &&
      firstBuyMs <= timeline[2].elapsedMs,
  )
  assert(timeline[2].elapsedMs - firstBuyMs <= 2)
  const sold = Number(receipts[2].shares)
  assert(Number.isSafeInteger(sold) && sold > 0 && sold < shares)
  assert.deepEqual(
    timeline.map((e) => e.command),
    ['faucet', 'quote ' + marketId + ' ' + side + ' ' + shares, 'buy', 'sell ' + sold, 'settle', 'claim'],
  )
  assert.deepEqual(
    receipts.map((e) => e.action),
    ['faucet', 'buy', 'sell', 'settle', 'claim'],
  )
  const heights = [3, 4, 5, 7, 8] // height 6 advanced the fixture clock
  for (const [i, r] of receipts.entries()) {
    assert.equal(r.status, 'confirmed')
    assert.equal(r.chainId, 31337)
    assert.equal(r.testnet, true)
    assert.equal(r.decimals, 6)
    assert.equal(r.currency, 'pxUSDC')
    assert.equal(r.runtimeHash, runtimeHash)
    assert.equal(r.oracleHash, oracleRuntimeHash)
    assert.deepEqual([r.from, r.oracle, r.contract, r.signer], [from, oracle, contract, signer])
    assert.equal(r.marketId, i ? marketId : undefined)
    assert.equal(r.confirmations, '1')
    assert.equal(r.inclusion.height, String(heights[i]))
    assert.equal(r.inclusion.time, i < 3 ? genesis + heights[i] : settlementTime + heights[i] - 6)
    assert.deepEqual(r.block, r.inclusion)
    assert(BigInt(r.gasPaidWei) > 0n && BigInt(r.gasPaidWei) <= 600_000n * 2_000_000_000n)
    for (const hash of [r.hash, r.inclusion.hash]) {
      assert(isHash(hash))
      unique(hashes, hash)
    }
  }
  const [f, b, s, r, c] = receipts
  assert.equal(f.inputHash, keccak256(encodeFunctionData({ abi, functionName: 'faucet' })))
  assert.equal(f.amountMicro, String(seed))
  let reserve = seed,
    other = seed,
    balance = seed
  for (const [nonce, receipt] of [b, s].entries()) {
    const buy = nonce === 0,
      qty = BigInt(buy ? shares : sold)
    assert.equal(receipt.nonce, String(nonce))
    assert.equal(receipt.side, side)
    assert.equal(receipt.shares, String(qty))
    const amount = BigInt(receipt.amountMicro!)
    assert(amount > 0n && amount <= qty * unit)
    if (buy) assert.equal(String(amount), expectedMicro)
    const deadline = BigInt(receipt.block.time - 1 + 90)
    const args = [BigInt(marketId), side === 'YES', qty, amount, deadline, BigInt(nonce)] as const
    assert.equal(
      receipt.inputHash,
      keccak256(encodeFunctionData({ abi, functionName: buy ? 'buy' : 'sell', args })),
    )
    // Verify exact micro-unit rounding independently of the SDK quote and AMM code.
    const product = reserve * other
    const shift = buy ? amount : -amount
    reserve += shift + (buy ? -qty : qty) * unit
    other += shift
    balance -= shift
    assert(balance >= 0n && reserve > 0n && other > 0n)
    assert(reserve * other >= product && (reserve - 1n) * (other - 1n) < product)
  }
  const d = definitions[marketId - 1]
  const price = oracleClose.find((o) => o.asset === hexToString(d.asset, { size: 32 }))
  assert(price && r.proof && r.proof !== '0x')
  const observed = await verifyProof(
    { chainId: 31337, oracle, signer },
    price.asset,
    Number(d.closesAt),
    r.proof,
  )
  assert.deepEqual(observed, price)
  assert.equal(r.proofHash, keccak256(r.proof))
  assert.equal(r.sourceMarketId, marketId)
  assert.equal(
    r.inputHash,
    keccak256(encodeFunctionData({ abi, functionName: 'settle', args: [BigInt(marketId), r.proof] })),
  )
  assert.equal(r.observedAt, price.observedAt)
  assert.equal(r.priceE8, price.priceE8)
  const result = BigInt(price.priceE8) >= d.target ? 'YES' : 'NO'
  assert.equal(r.result, result)
  const payout = result === side ? BigInt(shares - sold) * unit : 0n
  const burned = result === side ? reserve : other
  assert.equal(r.burnedMicro, String(burned))
  assert.equal(
    c.inputHash,
    keccak256(encodeFunctionData({ abi, functionName: 'claim', args: [BigInt(marketId)] })),
  )
  assert.equal(c.amountMicro, String(payout))
  balance += payout
  assert.equal(balance, runs[id])
  assert.equal(balance + burned, seed * 2n)
  console.log({
    id,
    firstReadMs,
    firstBuyMs,
    elapsedMs,
    marketId,
    side,
    shares,
    sold,
    result,
    payoutMicro: String(payout),
    finalBalanceMicro: String(balance),
  })
}

async function main() {
  for (const id of Object.keys(runs) as (keyof typeof runs)[]) await verify(id)
  assert.equal(hashes.size, 30)
  console.log('Verified three independent CLI reports with 15 confirmed receipt records.')
}
main().catch((err) => {
  console.error(
    String(err)
      .replace(/0x[a-f\d]{40,}/gi, '[hex]')
      .slice(0, 180),
  )
  process.exitCode = 1
})
