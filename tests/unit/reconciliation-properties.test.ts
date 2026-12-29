import test from 'node:test'
import assert from 'node:assert/strict'
import { account, addr, begin, end, id, micro, proof, str } from './reconciliation-fixture'
import { canonical, fixed, MAX_UINT256 } from '@/features/reconciliation/amount'
import { continuation } from '@/features/reconciliation/checkpoint'
import { verify, serialize } from '@/features/reconciliation/verify'
import { comparePages, type Page } from '../../scripts/reconciliation/pages'
import { consolidate } from '@/features/reconciliation/relationships'
import type { Audit, BuyObservation } from '@/features/reconciliation/model'

// Repeatable integer vectors. Expected equity is maintained independently
// from the production ledger, with a constant mark of $0.50 per share.
function seeded(seed: number) {
  let state = seed
  return (n: number) => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0
    return state % n
  }
}
function paginate(rows: BuyObservation[], a: Audit, width: number) {
  const pages: Page[] = []
  for (let i = 0; i < rows.length; i += width) {
    const next = i + width < rows.length ? String(i + width) : null
    const data = rows.slice(i, i + width).map((r) => ({
      type: 'TRADE',
      proxy_wallet: a.wallet,
      token_id: r.token,
      timestamp: r.at,
      side: r.side,
      transaction_hash: r.tx,
      condition_id: r.condition,
      size: fixed(BigInt(r.quantity)),
      price: fixed(BigInt(r.price)),
      usdc_size: fixed(BigInt(r.amount!)),
    }))
    const page = {
      ref: 'fixture-' + i,
      cursor: i ? String(i) : null,
      raw: JSON.stringify({ data, pagination: { next_cursor: next, has_more: !!next } }),
    }
    pages.push(page)
    if (i % (width * 4) === 0) pages.push(page)
  }
  return pages
}
test('seed 4105385 · 128 traces of 64 events conserve independent cash, shares, income, fees, and PnL after retries', () => {
  const pick = seeded(4105385)
  for (let batch = 0; batch < 128; batch++) {
    const x = account({ pUSD: 100000 })
    let cash = micro(100000),
      holding = 0n,
      pnl = 0n,
      fee = 0n
    for (let step = 0; step < 64; step++) {
      const choice = step ? pick(10) : 0
      const size = BigInt(pick(1000) + 1) * 2n
      const q = size * 1000000n,
        spent = size * BigInt(1 + pick(999998)),
        commission = BigInt(pick(100))
      if (choice === 0 || choice === 1 || (choice === 2 && holding < q)) {
        x.entry('BUY', { pUSD: fixed(-spent - commission), 1: fixed(q) }, { fee: String(commission) })
        cash -= spent + commission
        holding += q
        pnl += q / 2n - spent - commission
        fee += commission
      } else if (choice === 2) {
        x.entry('SELL', { pUSD: fixed(spent - commission), 1: fixed(-q) }, { fee: String(commission) })
        cash += spent - commission
        holding -= q
        pnl += spent - q / 2n - commission
        fee += commission
      } else if (choice === 3 || choice === 4) {
        const direction = choice === 3 ? 1n : -1n
        x.entry(choice === 3 ? 'DEPOSIT' : 'WITHDRAW', { pUSD: fixed(direction * spent) })
        cash += direction * spent
      } else if (choice === 5) {
        x.entry(
          'POSITION_IN',
          { 1: fixed(q) },
          {
            counterparty: addr(3),
            transfer: {
              classification: 'external',
              fairAt: begin + step + 1,
              fairValue: String(q / 2n),
              fairEvidence: 'fixture-mark',
            },
          },
        )
        holding += q
      } else {
        const types = ['MAKER_REBATE', 'INTEREST', 'TRADING_COST', 'LIQUIDITY_REWARD'] as const
        const amount = (choice === 8 ? -1n : 1n) * spent
        x.entry(types[choice - 6], { pUSD: fixed(amount) })
        cash += amount
        pnl += amount
      }
    }
    x.mark('1', '0.5')
    const r = x.amount(fixed(pnl))
    assert.equal(r.closing.cash, cash)
    assert.equal(r.closing.balances['1'] ?? 0n, holding)
    assert.equal(r.ledger.fees, fee)
    assert.equal(r.ledger.assetDifferences.length, 0)
    const desc = [...x.a.activity].reverse()
    const pages = comparePages(
      paginate(desc, x.a, 1 + pick(11)),
      paginate(x.a.activity, x.a, 1 + pick(23)),
      x.a,
    )
    assert.equal(canonical(pages.rows), canonical(desc))
    const shuffled = [...x.a.receipts].reverse()
    const replay = verify(
      { ...x.a, receipts: shuffled.concat(shuffled.slice(0, pick(64))), activity: pages.rows },
      end + 100,
      proof,
    )
    assert.equal(serialize(replay), serialize(r))
  }
})

test('seven exact daily continuations and a full week agree after partial disposals, conversions and transfers', () => {
  const x = account({ pUSD: 10000 })
  const day = 86400,
    snapshots: Audit['closing'][] = []
  const pick = seeded(72628)
  for (let d = 0; d < 7; d++) {
    const at = d * day
    const cost = 10 + pick(70)
    x.entry('BUY', { pUSD: -cost, 1: '100.000003' }, {}, at + 10)
    x.entry('SELL', { pUSD: '17.000001', 1: '-32.000001' }, {}, at + 20)
    x.entry('SPLIT', { pUSD: -100, 2: 100, 3: 100 }, {}, at + 30)
    x.entry('MERGE', { pUSD: 97, 2: -97, 3: -97 }, {}, at + 31)
    x.entry('CONVERSION', { 2: -3, 3: -3, 4: 6 }, {}, at + 40)
    x.entry('CONTRACT_MIGRATION', { 4: -6, 1: 6 }, {}, at + 41)
    x.entry(
      'POSITION_OUT',
      { 1: -2 },
      {
        counterparty: addr(9),
        transfer: {
          classification: 'external',
          fairValue: str(1),
          fairAt: begin + at + 42,
          fairEvidence: 'fixture-mark',
        },
      },
      at + 42,
    )
    x.entry('INTEREST', { pUSD: '0.000001' }, {}, at + day)
    x.mark('1', '0.' + String(25 + pick(40)), begin + at + day)
    const snapshot = structuredClone(x.a.closing)
    const n = at + day + 1
    snapshot.block = {
      number: n,
      hash: id(n),
      at: begin + at + day,
      nextAt: begin + at + day + 1,
      evidence: 'fixture-boundary',
    }
    snapshots.push(snapshot)
  }
  const full = { ...x.a, period: 'week' as const, end: begin + 7 * day, closing: snapshots[6] }
  const weekly = verify(full, full.end + 300, proof)
  assert.ok('ledger' in weekly, weekly.reasons.join(','))
  assert.equal(weekly.status, 'VERIFIED', weekly.reasons.join(','))
  let opening = x.a.opening,
    total = 0n,
    last
  for (const [i, closing] of snapshots.entries()) {
    const start = begin + i * day,
      stop = start + day
    const scope = {
      ...x.a,
      opening,
      closing,
      start,
      end: stop,
      receipts: x.a.receipts.filter((r) => r.block.at > start && r.block.at <= stop),
      activity: x.a.activity.filter((f) => f.at > start && f.at <= stop),
    }
    const result = verify(scope, stop + 100, proof)
    assert.ok('ledger' in result, result.reasons.join(','))
    assert.equal(result.status, 'VERIFIED', result.reasons.join(','))
    total += result.metrics.economic.value!
    opening = continuation(scope, result)
    last = result
  }
  assert.equal(total, weekly.metrics.economic.value)
  assert.equal(last?.ledger.closingBasis, weekly.ledger.closingBasis)
  assert.deepEqual(last?.ledger.closingAverageCosts, weekly.ledger.closingAverageCosts)
  assert.deepEqual(opening, continuation(full, weekly))
})

test('equivalent conversions, collateral migration and paired internal cash cannot create profit', () => {
  const a = account({ pUSD: 1000, 'USDC.e': 10 }),
    b = account({}, {}, addr(2))
  a.entry('COLLATERAL_MIGRATION', { 'USDC.e': -10, USDC: 10 })
  a.entry('COLLATERAL_MIGRATION', { USDC: -10, pUSD: 10 })
  a.entry('SPLIT', { pUSD: -200, 1: 200, 2: 200 })
  a.entry('DIRECTIONAL_MERGE', { 1: -200, 2: -200, pUSD: 100, 3: 200 })
  a.entry('CONVERSION', { 3: -200, 4: 100, 5: 100 })
  a.mark('4', '0.2')
  a.mark('5', '0.8')
  a.entry('CASH_OUT', { pUSD: -400 }, { counterparty: addr(2) }, 6)
  b.entry('CASH_IN', { pUSD: 400 }, { counterparty: addr(1) }, 6)
  const first = a.amount(0),
    second = b.amount(0)
  const g = consolidate([first, second], 'fixture-ownership', proof)
  assert.equal(g.economic, 0n)
  assert.equal(g.eliminatedCash, micro(400))
  assert.throws(
    () => consolidate([first, account({}, {}, addr(2)).amount(0)], 'fixture-ownership', proof),
    /UNMATCHED/,
  )
  a.a.receipts[5].entries[0].counterparty = addr(3)
  assert.deepEqual(a.result().reasons, ['TRANSFER_COUNTERPARTY'])
})

test('micro dust, pricing conflicts, noncanonical time and the last uint256 token', () => {
  const x = account({ pUSD: 1 })
  x.entry('SPLIT', { pUSD: '-0.000001', 1: '0.000001', 2: '0.000001' })
  x.a.groups = [{ tokens: ['1', '2'], at: begin + 1, exhaustive: true, evidence: 'fixture-bound' }]
  assert.equal(x.report().status, 'BOUNDED')
  assert.deepEqual(x.report().coverage.prices.unresolvedClosing, { low: 0n, high: 1n })
  const y = account({ pUSD: '9007199254740993.000001' })
  const token = String(MAX_UINT256)
  y.entry('BUY', { [token]: '0.000003', pUSD: '-0.000001' })
  y.mark(token, '0.999999')
  assert.equal(y.amount('0.000001').closing.cash, micro('9007199254740993'))
  y.mark(token, '0.99')
  assert.deepEqual(y.result().reasons, ['QUOTE_CONFLICT'])
  y.a.marks[0].token = String(MAX_UINT256 + 1n)
  assert.deepEqual(y.result().reasons, ['MARK_TOKEN'])
  const z = account({ pUSD: 1000 })
  z.entry('BUY', { pUSD: -10, 1: 100 })
  z.mark('1', '0.5')
  z.a.activity[0].at++
  assert.equal(z.report().status, 'CONFLICT')
  z.a.activity[0].at--
  z.a.closing.block.nextAt = end
  assert.equal(z.result().status, 'INVALID')
})

test('gross movements catch invented rewards and omitted round trips even at zero net value', () => {
  const x = account({ pUSD: 100 })
  const r = x.entry('MAKER_REBATE', { pUSD: 10 }, {}, 2)
  x.entry('WITHDRAW', { pUSD: -10 }, {}, 2)
  assert.equal(x.amount(10).ledger.rawCash, 0n)
  const logs = r.transfers
  r.transfers = []
  const invented = x.report()
  assert.ok(invented.reasons.includes('UNRECONCILED_GROSS_MOVEMENTS'))
  assert.equal(invented.metrics.economic.value, null)
  assert.equal(invented.coverage.grossDifferences[0].diff[0].difference, -micro(10))
  r.transfers = logs
  r.entries = []
  const omitted = x.report()
  assert.equal(omitted.status, 'INCOMPLETE')
  assert.equal(omitted.coverage.grossDifferences[0].diff[0].difference, micro(10))
  assert.equal(omitted.eligible.amount, false)
  const v = account({ 1: 20 }, { 1: 10 })
  v.mark('1', '0.5', begin)
  const sale = v.entry('SELL', { 1: -20, pUSD: 9 }, { fee: str(1) })
  const incoming = sale.transfers.find((m) => m.asset === 'pUSD')!
  incoming.quantity = str(10)
  sale.transfers.push({ ...incoming, logIndex: 2, from: v.a.wallet, to: addr(33), quantity: str(1) })
  assert.equal(v.amount(-1).coverage.grossDifferences.length, 0)
})
test('conflicting OTC payee, overvalued injection and an unsupported time bucket are withheld', () => {
  const x = account({ pUSD: 100 })
  const r = x.entry(
    'POSITION_IN',
    { 1: 20, pUSD: -10 },
    {
      counterparty: addr(4),
      transfer: {
        classification: 'consideration',
        paid: str(10),
        fairAt: begin + 1,
        fairEvidence: 'fixture-mark',
        fairValue: str(12),
      },
    },
  )
  x.mark('1', '0.6')
  x.amount(2)
  const payment = r.transfers.find((m) => m.asset === 'pUSD')!
  payment.to = addr(5)
  assert.deepEqual(x.result().reasons, ['TRANSFER_COUNTERPARTY'])
  payment.to = addr(4)
  const transfer = r.entries[0].transfer!
  transfer.fairValue = str(100)
  assert.deepEqual(x.result().reasons, ['TRANSFER_FAIR_RANGE'])
  transfer.fairValue = str(12)
  const q = x.a.marks[0].quotes![0]
  q.at = end - 5
  assert.equal(x.report().closing.prices[0].reason, 'INCONSISTENT_BUCKET')
  q.at = end
  q.method = 'mid'
  q.bid = '599999'
  q.ask = '600000'
  assert.equal(x.report().closing.prices[0].reason, 'MIDPOINT_PRECISION')
  q.method = 'last'
  q.last = '900000'
  assert.equal(x.report().closing.prices[0].reason, 'LAST_OUTSIDE_BOOK')
})

test('an executable quote does not determine the payout on another outcome or repair newer thin books', () => {
  const x = account({ pUSD: 100 })
  x.entry('SPLIT', { pUSD: -100, 1: 100, 2: 100 })
  x.entry('SELL', { pUSD: 45, 2: -90 })
  x.mark('1', '0.4', end - 2)
  x.a.groups = [
    {
      tokens: ['1', '2'],
      at: begin + 1,
      exhaustive: true,
      evidence: 'fixture-full',
      gridEvidence: 'fixture-micros',
    },
  ]
  // The independent 40 mark is known, the remaining 10 units can pay 0..10.
  // Inferring 0.6 on the missing ten units would fabricate a 46 point mark.
  assert.equal(x.report().status, 'BOUNDED')
  assert.deepEqual(x.report().closing.assets, { low: micro(40), high: micro(50) })
  assert.deepEqual(x.report().coverage.prices.unresolvedClosing, { low: 0n, high: micro(10) })
  x.mark('1', '0.5', end + 1)
  assert.equal(x.report().closing.prices[0].price, micro('0.4'))
  x.mark('1', '0.45', end - 1)
  x.a.marks[0].quotes![2].liquidity = '1'
  assert.equal(x.report().closing.prices[0].reason, 'THIN_LIQUIDITY')
  assert.equal(x.report().closing.prices[0].price, undefined)
  assert.equal(x.report().eligible.amount, false)
})

test('exhaustive outcomes still carry payout rounding uncertainty without grid proof', () => {
  const x = account({ pUSD: 1 })
  x.entry('SPLIT', { pUSD: -1, 1: 1, 2: 1, 3: 1 })
  x.a.groups = [{ tokens: ['1', '2', '3'], at: begin + 1, exhaustive: true, evidence: 'fixture-full' }]
  const before = x.report()
  assert.equal(before.status, 'BOUNDED')
  assert.deepEqual(before.closing.assets, { low: 999998n, high: 1000000n })
  x.a.groups[0].gridEvidence = 'unreviewed'
  assert.equal(x.report().status, 'INCOMPLETE')
  x.a.groups[0].gridEvidence = 'fixture-grid'
  x.amount(0)
  for (const token of ['1', '2', '3']) x.settle(token, 1, 3, 100)
  assert.deepEqual(x.result().reasons, ['PAYOUT_GRID_CONFLICT'])
  delete x.a.groups[0].gridEvidence
  x.amount('-0.000001')
})
