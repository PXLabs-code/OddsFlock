// Deliberately synthetic. Counts model collision pressure; all quantities,
// prices, IDs and wallets are fabricated unit vectors, never public rankings.
import assert from 'node:assert/strict'
import { account, addr, id, begin, proof, str } from '../unit/reconciliation-fixture.ts'
import { legacyImpact } from '../../scripts/reconciliation/pages.ts'
import { replayRows } from '../../scripts/reconciliation/xtx.ts'
import { verify } from '../../src/features/reconciliation/verify.ts'
import { canonical } from '../../src/features/reconciliation/amount.ts'
import { sortedLines } from '../../src/features/trading/trade-results.ts'
import { scanPeriod } from '../../src/features/trading/period-activity.ts'
assert.equal(process.argv[2], '--isolated')
const t = performance.now()
const n = 89636,
  retained = 89255,
  cutoff = begin + 30 * 86400
const { a } = account({ pUSD: n })
a.period = 'month'
a.end = cutoff
a.closing.block = { ...a.closing.block, number: 100000, hash: id(100000), at: cutoff, nextAt: cutoff + 1 }
const sizes = new Map()
for (let j = 0; j < retained; j++) {
  const token = String(j < 5385 ? 1 + (j % 295) : 296 + (j % 600))
  const tx = id(1_000_000 + j),
    at = begin + 1 + j
  const repeat = j < 41 ? 3 : j < 340 ? 2 : 1
  const r = {
    block: { number: 2 + j, hash: id(2 + j), at },
    tx,
    transactionIndex: 0,
    evidence: 'fixture-receipt',
    transfers: [],
    orders: [],
    entries: [],
  }
  for (let k = 0; k < repeat; k++) {
    const logIndex = 10 + k
    const condition = id(Number(token) + 100)
    r.transfers.push(
      {
        logIndex: 2 * k,
        subIndex: 0,
        asset: 'pUSD',
        quantity: '1000000',
        contract: addr(44),
        from: a.wallet,
        to: addr(2),
      },
      {
        logIndex: 2 * k + 1,
        subIndex: 0,
        asset: token,
        quantity: '2000000',
        contract: addr(45),
        from: addr(2),
        to: a.wallet,
      },
    )
    r.orders.push({
      orderHash: id(j + 3),
      maker: a.wallet,
      taker: addr(2),
      side: 'BUY',
      logIndex,
      fillIndex: 0,
      token,
      quantity: '2000000',
      gross: '1000000',
      fee: '0',
      feeAsset: 'pUSD',
      contract: addr(46),
    })
    r.entries.push({
      index: k,
      orderLog: logIndex,
      evidence: r.evidence,
      type: 'BUY',
      fee: '0',
      price: '500000',
      condition,
      legs: [
        { asset: 'pUSD', delta: '-1000000' },
        { asset: token, delta: '2000000' },
      ],
    })
    a.activity.push({
      tx,
      condition,
      token,
      at,
      quantity: '2000000',
      side: 'BUY',
      price: '500000',
      amount: '1000000',
    })
    sizes.set(token, (sizes.get(token) ?? 0) + 2)
  }
  a.receipts.push(r)
}
a.activity.reverse()
for (const [asset, size] of sizes) {
  a.closing.balances.push({ asset, quantity: str(size) })
  a.marks.push({
    token: asset,
    quotes: [
      {
        at: cutoff,
        bucketEnd: cutoff,
        granularity: 1,
        last: '500000',
        liquidity: str(size),
        method: 'last',
        source: 'synthetic',
        evidence: 'fixture-quote',
      },
    ],
  })
}
a.closing.balances = a.closing.balances.filter((b) => b.asset !== 'pUSD')
const built = performance.now()
const { collisionKeys, ...old } = legacyImpact(a.activity)
assert.equal(collisionKeys.length, 340)
assert.deepEqual([old.buyCount, old.lost, old.tokens, old.legacyFlagged], [n, 381, 295, 5385])
const current = await replayRows(a.activity, cutoff)
assert.deepEqual(current, { preserved: n, uncertain: 721, collisionRows: 721, unrelatedFlagged: 0 })
const scan = performance.now()
const result = verify(a, cutoff + 1, proof)
assert.equal(result.status, 'VERIFIED', result.reasons.join(','))
assert.equal(result.coverage.uniqueOrders, n)
assert.equal(result.coverage.collisions, 381)
assert.equal(result.metrics.roi.denominator, BigInt(n) * 1000000n)
assert.equal(result.ledger.cashDifference, 0n)
assert.equal(result.metrics.economic.value, 0n)
const verified = performance.now()
let reads = 0
const synthetic = await scanPeriod(
  'wallet',
  { window: 'month', end: cutoff },
  async (cursor) => {
    const first = Number(cursor)
    reads++
    return {
      at: cutoff,
      next: first + 500 < 100000 ? String(first + 500) : null,
      rows: Array.from({ length: 500 }, (_, i) => {
        const k = first + i
        return {
          id: 'test' + k,
          hash: id(k),
          at: cutoff - k,
          token: '1',
          side: 'BUY',
          price: 500000,
          size: 2000000,
          amount: 1000000,
          reportedAmount: 1000000,
          payout: null,
          mark: 600000,
          ...(k === 99999 && { size: 10000000, price: 100000 }),
        }
      }),
    }
  },
  true,
  () => {},
)
const sorted = sortedLines([synthetic.rows], 'pnl', false)
assert.equal(sorted.length, 100000)
assert.equal(sorted[0].fill.id, 'test99999')
assert.equal(reads, 200)
console.log(
  canonical({
    synthetic: true,
    realIncidentGate: false,
    old,
    current,
    verifiedOrders: result.coverage.uniqueOrders,
    publicNotionalAtoms: result.metrics.roi.denominator,
    netAtoms: result.metrics.economic.value,
    generatedMs: Math.round(built - t),
    rawComparisonMs: Math.round(scan - built),
    ledgerMs: Math.round(verified - scan),
    hundredThousandScanAndSortMs: Math.round(performance.now() - verified),
    peakRssKiB: process.resourceUsage().maxRSS,
  }),
)
