import test from 'node:test'
import assert from 'node:assert/strict'
import { account, addr, id, micro, str, begin, end, proof } from './reconciliation-fixture'
import { journal } from '../../scripts/reconciliation/reporting'
import { continuation } from '@/features/reconciliation/checkpoint'
import { Inventory } from '@/features/reconciliation/inventory'
import { relationships, traceReports } from '@/features/reconciliation/relationships'

test('FIFO source identity, paid fees and used quantity survive consumption and checkpoint transport', () => {
  const x = account({ pUSD: 1000 })
  const buy = x.entry('BUY', { pUSD: -301, 1: 1000 }, { fee: str(1) })
  x.entry('SELL', { pUSD: 100, 1: -200 })
  x.mark('1', '0.5')
  const report = x.amount(199)
  const opening = continuation(x.a, report)
  const lot = opening.balances.find((v) => v.asset === '1')!.lots![0]
  assert.equal(lot.originalCost, str(300))
  assert.equal(lot.fee, str(1))
  assert.equal(lot.origin?.tx, buy.tx)
  const holding = new Inventory(x.a.wallet, opening.balances, end)
  const consumed = holding.take('1', micro(100))
  assert.equal(consumed.sources[0].usedBefore, micro(200))
  assert.equal(consumed.sources[0].originalQuantity, micro(1000))
  assert.equal(consumed.sources[0].cost, micro(30))
  assert.equal(consumed.sources[0].remainingCost, micro(210))
  assert.equal(consumed.sources[0].fee, micro(1))
  assert.equal(consumed.sources[0].owner, x.a.wallet)
  lot.originalQuantity = str(100)
  assert.throws(() => new Inventory(x.a.wallet, opening.balances, end), /OPENING_ORIGIN/)
})
test('transaction journal exports raw evidence once and never assigns a made-up log to an aggregate', () => {
  const x = account({ pUSD: 500 })
  const receipt = x.entry('BUY', { pUSD: -100, 1: 200 }, {}, 1)
  x.entry('BUY', { pUSD: -100, 1: 200 }, {}, 1)
  const grouped = x.entry('BUY', { pUSD: -100, 1: 200 }, {}, 2)
  grouped.orders = []
  delete grouped.entries[0].orderLog
  grouped.entries[0].aggregate = true
  x.mark('1', '0.5')
  const report = x.amount(0)
  const first = journal(x.a, report, 0, 1)
  assert.equal(first.rows[0].raw_movements.length, 4)
  assert.equal(first.rows[0].transaction_hash, receipt.tx)
  assert.equal(first.total, 2)
  assert.equal(first.next, 1)
  assert.deepEqual(
    first.rows[0].entries.map((e) => e.log_index),
    [1000, 1001],
  )
  const last = journal(x.a, report, first.next, 1)
  assert.equal(last.rows[0].entries[0].log_index, null)
  assert.equal(last.rows[0].entries[0].aggregate, true)
  assert.equal(last.next, null)
  assert.throws(() => journal(x.a, report, 0, 501), /RANGE/)
})
test('paired OTC observations expose opposing cash and five distinct bases without inferring ownership', () => {
  const a = account({ pUSD: 1000 })
  const b = account({ pUSD: 1000 }, {}, addr(2))
  a.entry('BUY', { pUSD: -300, 1: 1000 })
  const transfer = {
    classification: 'consideration' as const,
    paid: str(400),
    fairValue: str(450),
    sourceCost: str(300),
    platformCost: str(410),
    fairAt: begin + 10,
    fairEvidence: 'fixture-mark',
  }
  a.entry('POSITION_OUT', { 1: -1000, pUSD: 400 }, { counterparty: b.a.wallet, transfer }, 10)
  b.entry('POSITION_IN', { 1: 1000, pUSD: -400 }, { counterparty: a.a.wallet, transfer }, 10)
  b.mark('1', '0.9')
  const source = a.amount(100),
    recipient = b.amount(500)
  const graph = traceReports([recipient, source])
  assert.equal(graph.records.length, 2)
  assert.equal(graph.links.find((r) => r.asset === '1')!.quantity, micro(1000))
  const edge = graph.records.find((r) => r.asset === '1')!
  assert.equal(edge.oppositeCash, true)
  assert.equal(edge.boughtRecently, true)
  assert.equal(edge.gainAtTransfer, micro(150))
  assert.equal(graph.ownershipInferred, false)
  assert.equal(graph.rankingEligible, false)
  const info = graph.attribution[0]
  assert.equal(info.mirror, 'PAIRED')
  assert.equal(info.sourceFifo, micro(300))
  assert.equal(info.sourceAverage, micro(300))
  assert.equal(info.paid, micro(400))
  assert.equal(info.platform, micro(410))
  assert.equal(info.fair, micro(450))
  assert.equal(info.carried, null)
  assert.deepEqual(info.conditionalAtMark, {
    purchase: micro(50),
    external: 0n,
    commonControl: micro(150),
  })
  const partial = traceReports([recipient])
  assert.equal(partial.attribution[0].interruption, 'SOURCE_NOT_REPLAYED')
  assert.equal(partial.attribution[0].sourceFifo, null)
  assert.equal(partial.attribution[0].recordedSource, micro(300))
  assert.equal(partial.records[0].gainAtTransfer, null)
  assert.throws(() => traceReports([source, source]), /DUPLICATE_ACCOUNT/)
})
test('large directed transfer graph identifies exactly the cycle and handles long single paths', () => {
  const chain = Array.from({ length: 12000 }, (_, i) => ({
    from: addr(1 + i),
    to: addr(2 + i),
    at: begin + i,
    asset: 'pUSD',
    tx: id(i + 1),
    quantity: '1',
    evidence: 'fixture-events',
  }))
  const graph = relationships([
    ...chain,
    { ...chain[2], tx: id(20000), from: addr(7010), to: addr(7000) },
  ])
  assert.deepEqual(
    graph.cycles,
    Array.from({ length: 11 }, (_, i) => addr(7000 + i)),
  )
  assert.ok(proof(graph.records[0].evidence))
})

test('concentration requires an evidenced event grouping and complete exposure, including opening marks', () => {
  const x = account({ pUSD: 1000, 1: 1000 }, { 1: 200 })
  x.mark('1', '0.8', begin)
  x.mark('1', '0.9')
  x.entry('BUY', { pUSD: -30, 2: 100 })
  x.mark('2', '0.8')
  x.entry('INTEREST', { pUSD: 10 })
  assert.equal(x.amount(160).coverage.concentration.status, 'NO_MAPPING')
  x.a.eventMap = [{ event: '600', token: '1', condition: id(11), evidence: 'fixture-mapping' }]
  assert.equal(x.amount(160).coverage.concentration.status, 'PARTIAL')
  x.a.eventMap.push({ event: '600', token: '2', condition: id(12), evidence: 'fixture-other' })
  const r = x.amount(160)
  assert.ok(r.risks.includes('CONCENTRATED_EVENT'))
  assert.equal(r.coverage.concentration.ranked?.[0].value, micro(150))
  assert.equal(r.coverage.concentration.unassignedCash, micro(10))
  x.a.eventMap[1].event = '700'
  assert.ok(!x.amount(160).risks.includes('CONCENTRATED_EVENT'))
  x.a.eventMap[1].condition = id(33)
  assert.equal(x.result().status, 'INVALID')
})
