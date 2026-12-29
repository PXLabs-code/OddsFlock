import test from 'node:test'
import assert from 'node:assert/strict'
import { account, addr, begin, end, id, micro, proof, str } from './reconciliation-fixture'
import { consolidate, relationships, transferScenarios } from '@/features/reconciliation/relationships'
import { verify, serialize } from '@/features/reconciliation/verify'
import { atoms, decimal, fixed } from '@/features/reconciliation/amount'

test('A · a deposit with no trading produces zero PnL and no ROI', () => {
  const x = account()
  x.entry('DEPOSIT', { pUSD: 1000 })
  const r = x.amount(0)
  assert.equal(r.metrics.roi.status, 'INCOMPLETE')
  assert.deepEqual(r.eligible, { amount: true, rate: false, recommend: false })
})
test('B · a purchase for 600 now worth 800 produces 200 on 600 of public buys', () => {
  const x = account()
  x.entry('DEPOSIT', { pUSD: 1000 })
  x.entry('BUY', { pUSD: -600, 1: 1000 })
  x.mark('1', '0.8')
  const r = x.amount(200)
  assert.equal(r.closing.cash, micro(400))
  assert.equal(r.metrics.roi.denominator, micro(600))
  assert.equal(r.metrics.roi.numerator, micro(200))
  assert.equal(r.metrics.roi.status, 'VERIFIED')
})
test('C · an externally gifted position sold at its fair value is not profit', () => {
  const x = account()
  x.entry(
    'POSITION_IN',
    { 1: 2000 },
    {
      counterparty: addr(2),
      transfer: {
        classification: 'external',
        fairAt: begin + 1,
        fairValue: str(1000),
        fairEvidence: 'fixture-fair',
        sourceCost: str(750),
        platformCost: '0',
      },
    },
  )
  x.entry('SELL', { 1: -2000, pUSD: 1000 })
  const r = x.amount(0)
  assert.equal(r.ledger.fifo.realized.trades, 0n)
  assert.equal(r.ledger.externalIn, micro(1000))
  assert.equal(r.ledger.transfers[0].sourceCost, micro(750))
  delete x.a.receipts[0].entries[0].transfer!.fairValue
  assert.equal(x.report().status, 'INCOMPLETE')
  assert.equal(x.report().metrics.economic.value, null)
})
test('D · common control needs mirrored legs and proof, 800 basis sold for 1000 produces 200', () => {
  const a = account({ pUSD: 800 }),
    b = account({}, {}, addr(2))
  a.entry('BUY', { pUSD: -800, 1: 1200 })
  const t = {
    classification: 'internal' as const,
    fairAt: begin + 2,
    fairValue: str(900),
    fairEvidence: 'fixture-fair',
    ownershipEvidence: 'fixture-owner',
    carriedCost: str(800),
  }
  a.entry('POSITION_OUT', { 1: -1200 }, { counterparty: b.a.wallet, transfer: t }, 2)
  b.entry('POSITION_IN', { 1: 1200 }, { counterparty: a.a.wallet, transfer: t }, 2)
  b.entry('SELL', { pUSD: 1000, 1: -1200 }, {}, 3)
  const rows = [a.amount(100), b.amount(100)]
  const r = consolidate(rows, 'fixture-owner', proof)
  assert.equal(r.economic, micro(200))
  assert.equal(r.transfers[0].basis, micro(800))
  assert.throws(() => consolidate(rows, 'unsupported', proof), /OWNERSHIP/)
  assert.throws(() => consolidate([rows[0], rows[0]], 'fixture-owner', proof), /DUPLICATE_ACCOUNT/)
  const unpaired = structuredClone(rows)
  unpaired[1].ledger.transfers[0].tx = id(12345)
  assert.throws(() => consolidate(unpaired, 'fixture-owner', proof), /UNMATCHED/)
})
test('E · split a complete pair for 1000 then sell 700 and 400, only 100 is gain', () => {
  const x = account({ pUSD: 1000 })
  x.entry('SPLIT', { pUSD: -1000, 1: 1000, 2: 1000 })
  x.entry('SELL', { pUSD: 700, 1: -1000 })
  x.entry('SELL', { pUSD: 400, 2: -1000 })
  x.amount(100)
})
test('F · a dormant holding with cost 200 and marks 800 → 900 earns only 100', () => {
  const x = account({ 1: 1000 }, { 1: 200 })
  x.mark('1', '0.8', begin)
  x.mark('1', '0.9')
  const r = x.amount(100)
  assert.equal(r.ledger.fifo.unrealizedStart.low, micro(600))
  assert.equal(r.ledger.fifo.unrealizedEnd.low, micro(700))
  x.entry('SELL', { 1: -1000, pUSD: 900 })
  assert.equal(x.amount(100).ledger.fifo.realized.trades, micro(700))
})
test('G · two identical trades in one transaction reconcile to two order logs and exact cash and token totals', () => {
  const x = account({ pUSD: 100 })
  const tx = x.entry('BUY', { pUSD: -10, 1: 100 })
  x.entry('BUY', { pUSD: -10, 1: 100 }, {}, 1)
  x.mark('1', '0.5')
  const r = x.amount(80)
  assert.equal(r.metrics.roi.denominator, micro(20))
  assert.equal(r.coverage.uniqueOrders, 2)
  assert.equal(r.coverage.collisions, 1)
  x.a.receipts.push(structuredClone(tx))
  assert.equal(serialize(x.report()), serialize(r))
  x.a.activity.push(x.a.activity[0])
  assert.equal(x.report().metrics.roi.status, 'CONFLICT')
  assert.equal(x.report().eligible.rate, false)
  x.a.receipts[1].block.hash = id(998)
  assert.deepEqual(x.result().reasons, ['REORG'])
})
test('H · a material unpriced asset blocks ranking even with a conditional payout cap', () => {
  const x = account({ pUSD: 1000 })
  x.entry('BUY', { 1: 20000, pUSD: -1000 })
  assert.equal(x.report().status, 'INCOMPLETE')
  assert.equal(x.report().metrics.economic.bounds?.high, null)
  x.a.marks = [{ token: '1', bound: { low: '0', high: str(1), at: begin, evidence: 'fixture-limit' } }]
  const r = x.report()
  assert.equal(r.status, 'BOUNDED')
  assert.deepEqual(r.metrics.economic.bounds, { low: micro(-1000), high: micro(19000) })
  assert.equal(r.metrics.economic.value, null)
  assert.equal(r.eligible.amount, false)
})
test('I · a matched 4m official gain against a 100k loss is a conflict, adjacent periods cannot certify', () => {
  const x = account({ pUSD: 100000 })
  x.entry('BUY', { pUSD: -100000, 1: 200000 })
  x.settle('1', 0)
  x.a.official.push({
    field: 'leaderboard',
    value: str(4000000),
    scope: 'account',
    subject: 'single-wallet',
    scopeEvidence: 'fixture-scope',
    wallet: x.a.wallet,
    start: begin,
    end,
    openingBlock: 1,
    closingBlock: 86401,
    unrealized: true,
    rewards: true,
    fees: true,
    externalIn: false,
    externalOut: false,
    evidence: 'fixture-official',
  })
  const r = x.report()
  assert.equal(r.status, 'CONFLICT')
  assert.equal(r.comparisons[0].difference, micro(4100000))
  assert.ok(r.risks.includes('OPPOSITE_PNL'))
  assert.equal(r.eligible.amount, false)
  const row = x.a.official[0]
  row.subject = 'person'
  assert.equal(x.report().status, 'INCOMPLETE')
  assert.equal(x.report().comparisons[0].difference, null)
  assert.equal(x.report().comparisons[0].reason, 'WALLET_SCOPE_UNKNOWN')
  row.subject = 'single-wallet'
  row.field = 'trade_pnl'
  assert.equal(x.report().comparisons[0].reason, 'GROSS_COMPATIBILITY_SERIES')
  row.field = 'leaderboard'
  x.a.official[0].start--
  assert.equal(x.amount(-100000).comparisons[0].matches, false)
  assert.equal(x.report().comparisons[0].difference, null)
})
test('J · one hundred exhaustive YES claims have only one payout, reserved outcomes change the lower bound', () => {
  const x = account({ pUSD: 1000 })
  const tokens = Array.from({ length: 100 }, (_, i) => String(i + 1))
  x.entry('SPLIT', { pUSD: -1000, ...Object.fromEntries(tokens.map((t) => [t, 1000])) })
  x.a.groups.push({
    at: begin,
    tokens,
    exhaustive: true,
    evidence: 'fixture-contract',
    gridEvidence: 'fixture-micro-payouts',
  })
  assert.deepEqual(x.amount(0).closing.assets, { low: micro(1000), high: micro(1000) })
  x.a.groups[0].exhaustive = false
  assert.equal(x.report().status, 'BOUNDED')
  assert.deepEqual(x.report().closing.assets, { low: 0n, high: micro(1000) })
  x.mark(tokens[0], '0.9')
  x.mark(tokens[1], '0.9')
  assert.equal(x.result().status, 'INVALID')
})

test('unredeemed payout, recognition and later redemption preserve equity, including fractions and fees', () => {
  for (const [n, d] of [
    [1, 1],
    [0, 1],
    [1, 2],
    [1, 3],
    [3, 4],
  ]) {
    const x = account({ pUSD: 60 })
    x.entry('BUY', { pUSD: -60, 1: 120 })
    x.settle('1', n, d, 2)
    x.entry('SETTLEMENT', {}, { token: '1' }, 2)
    const payout = (120 * n) / d
    const first = x.amount(payout - 60)
    assert.equal(first.ledger.fifo.realized.settlement, micro(payout - 60))
    x.entry('REDEEM', { '1': -120, ...(payout ? { pUSD: payout } : {}) })
    const redeemed = x.amount(payout - 60)
    assert.equal(redeemed.closing.nav.low, first.closing.nav.low)
    assert.equal(redeemed.ledger.fifo.realized.settlement, micro(payout - 60))
    x.entry('SETTLEMENT', {}, { token: '1' })
    assert.equal(x.result().status, 'INVALID')
  }
})
test('old, illiquid, future and crossing buckets never replace as-of marks; estimates remain separate', () => {
  const x = account({ pUSD: 100 })
  x.entry('BUY', { pUSD: -100, 1: 500 })
  x.settle('1', 1, 1, 86401)
  assert.equal(x.report().closing.prices[0].reason, 'LATER_RESOLUTION')
  x.mark('1', '0.5', end - 5)
  const q = x.a.marks[0].quotes![0]
  q.bucketEnd = end + 1
  assert.equal(x.report().closing.prices[0].reason, 'FUTURE_BUCKET')
  q.bucketEnd = end
  q.at = end - 3600
  assert.equal(x.report().closing.prices[0].reason, 'STALE_PRICE')
  q.at = end - 10
  q.liquidity = '1'
  assert.equal(x.report().closing.prices[0].reason, 'THIN_LIQUIDITY')
  x.a.marks[0].estimate = {
    at: end,
    method: 'reference',
    assumption: 'conditional',
    source: 'fixture',
    price: '500000',
    low: '450000',
    high: '600000',
    evidence: 'fixture-estimate',
  }
  assert.equal(x.report().status, 'ESTIMATED')
  assert.equal(x.report().metrics.economic.estimate, micro(150))
  assert.equal(x.report().metrics.economic.value, null)
})
test('lossless decimal inputs reject precision loss, exponent tricks and unsafe numbers', () => {
  for (const s of ['0.000001', '900719925474099312345.123456', '-1.000000'])
    assert.equal(fixed(decimal(s)), s)
  for (const s of ['0.0000001', '1e-8', ' NaN', '+12', '1.1.1', '00.01']) assert.throws(() => decimal(s))
  assert.throws(() => atoms('9'.repeat(80)))
  assert.throws(() => atoms('01'))
})
test('cost is distinct from consideration, platform basis and historical source cost', () => {
  const x = account({ pUSD: 1000 })
  x.entry(
    'POSITION_IN',
    { 1: 2000, pUSD: -800 },
    {
      counterparty: addr(7),
      transfer: {
        classification: 'consideration',
        paid: str(800),
        sourceCost: str(750),
        platformCost: str(699),
        fairValue: str(900),
        fairAt: begin + 1,
        fairEvidence: 'fixture-fair',
      },
    },
  )
  x.entry('SELL', { pUSD: 1000, 1: -2000 })
  const r = x.amount(200)
  assert.equal(r.ledger.external.low, 0n)
  assert.equal(r.metrics.trading.value, micro(200))
  assert.deepEqual(
    transferScenarios(micro(1000), { fair: micro(900), paid: micro(800), sourceBasis: micro(750) }),
    { external: micro(100), purchase: micro(200), commonControl: micro(250) },
  )
  x.a.receipts[0].entries[0].transfer!.classification = 'unknown'
  assert.equal(x.report().status, 'INCOMPLETE')
})
test('same address cannot certify its own evidence, skipped obligations and wrong balances prevent admission', () => {
  const x = account({ pUSD: 500 })
  x.entry('BUY', { pUSD: -100, 1: 200 })
  x.mark('1', '0.5')
  assert.equal(verify(x.a, end).status, 'INCOMPLETE')
  delete x.a.evidence.fees
  assert.equal(x.report().status, 'INCOMPLETE')
  x.a.closing.balances[0].quantity = '1'
  assert.equal(x.report().status, 'INVALID')
  assert.equal(x.report().eligible.amount, false)
  x.a.receipts[0].transfers.pop()
  assert.equal(x.report().coverage.transactionDifferences.length, 1)
})
test('receipt and order identities are not interchangeable with API presentation rows', () => {
  const x = account({ pUSD: 100 })
  const r = x.entry('BUY', { pUSD: -100, 1: 200 })
  x.mark('1', '0.5')
  r.orders = []
  delete r.entries[0].orderLog
  assert.equal(x.report().status, 'INCOMPLETE')
  r.entries[0].aggregate = true
  assert.equal(x.amount(0).coverage.uniqueOrders, 0)
  assert.ok(x.report().risks.includes('TX_AGGREGATE_ONLY'))
  r.transfers.push(r.transfers[0])
  assert.equal(x.result().status, 'INVALID')
})
test('cycles, concentration, counterflows and recent buys are evidence of activity only', () => {
  const edges = [1, 2, 3].map((n) => ({
    tx: id(n),
    from: addr(n),
    to: addr(4),
    at: begin + n,
    asset: '1',
    quantity: str(10),
    evidence: 'fixture-events',
  }))
  const report = relationships([...edges, { ...edges[0], asset: 'pUSD', to: addr(1), from: addr(4) }])
  assert.deepEqual(report.concentrations, [{ wallet: addr(4), sources: 3 }])
  assert.equal(report.records[0].oppositeCash, true)
  assert.equal(report.records[0].gainAtTransfer, null)
  assert.deepEqual(report.cycles, [addr(1), addr(4)])
})
