import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { account, proof } from './reconciliation-fixture'
import { verify } from '@/features/reconciliation/verify'
import { fixed } from '@/features/reconciliation/amount'
import { digest } from '../../scripts/reconciliation/pages'
import { checkAgainstChain, incident, incidentGate } from '../../scripts/reconciliation/xtx'

// Deliberately synthetic and two rows only, for testing the *failure* path.
// No original evidence path, remote API, or application database is touched.
function sample() {
  const { a, entry } = account({ pUSD: 10 }, {}, incident.wallet)
  entry('BUY', { pUSD: -1, 1: 2 }, {}, 1)
  entry('BUY', { pUSD: -1, 1: 2 }, {}, 1)
  a.period = 'month'
  a.start = incident.start
  a.end = incident.end
  Object.assign(a.opening.block, { at: a.start, nextAt: a.start + 1 })
  Object.assign(a.closing.block, { at: a.end, nextAt: a.end + 1 })
  for (const r of a.receipts) r.block.at = a.start + 1
  for (const r of a.activity) r.at = a.start + 1
  return a
}
test('a transaction match and an unpriceable month have independent decisions', () => {
  const a = sample()
  const r = verify(a, a.end + 1, proof)
  assert.ok('ledger' in r)
  assert.equal(r.status, 'INCOMPLETE')
  assert.equal(r.eligible.amount, false)
  const tx = checkAgainstChain(a, r)
  assert.equal(tx.matched, true)
  assert.equal(tx.orders, 2)
  assert.equal(tx.receiptNotional, '2.000000')
  assert.equal(tx.agreesWithClaimedBlocks, false)
  assert.deepEqual(tx.unresolved, ['UNRESOLVED_NAV'])
  for (const withheld of ['receipt', 'activity', 'entry', 'snapshot', 'independent', 'inventory']) {
    const s = verify(a, a.end + 1, (ref, why) => proof(ref) && why !== withheld)
    assert.ok('ledger' in s)
    assert.equal(checkAgainstChain(a, s).matched, false, withheld)
  }
  a.activity.pop()
  const lost = verify(a, a.end + 1, proof)
  assert.ok('ledger' in lost)
  assert.equal(checkAgainstChain(a, lost).matched, false)
  a.start++
  assert.throws(() => checkAgainstChain(a, r), /INCIDENT_SCOPE/)
})
test('missing, partial and modified incident pages cannot pass even with two matched buys', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'of-gate-'))
  t.after(() => rmSync(root, { force: true, recursive: true }))
  const a = sample()
  const r = verify(a, a.end + 1, proof)
  assert.ok('ledger' in r)
  const blank = await incidentGate(root, { a, r })
  assert.equal(blank.regression, 'BLOCKED')
  assert.equal(blank.eligible, false)
  const bytes = JSON.stringify({
    data: a.activity.map((b) => ({
      proxy_wallet: a.wallet,
      type: 'TRADE',
      side: 'BUY',
      transaction_hash: b.tx,
      condition_id: b.condition,
      token_id: b.token,
      timestamp: b.at,
      price: fixed(BigInt(b.price)),
      size: fixed(BigInt(b.quantity)),
      usdc_size: fixed(BigInt(b.amount!)),
    })),
    pagination: { has_more: false, next_cursor: null },
  })
  const page = { path: 'sample.json', cursor: null, sha256: digest(bytes) }
  writeFileSync(join(root, page.path), bytes)
  writeFileSync(
    join(root, 'pages-v1.json'),
    JSON.stringify({ wallet: a.wallet, start: a.start, end: a.end, DESC: [page], ASC: [page] }),
  )
  const report = await incidentGate(root, { a, r })
  assert.ok('matches' in report)
  assert.equal(report.regression, 'BLOCKED')
  assert.equal(report.decision, 'D')
  assert.equal(report.chain?.matched, true)
  assert.equal(report.matches?.volume, false)
  assert.equal(report.replay?.preserved, 2)
  assert.equal(report.replay?.collisionRows, 2)
  writeFileSync(join(root, page.path), bytes + ' ')
  await assert.rejects(incidentGate(root, { a, r }), /RAW_PAGE_DIGEST/)
})

test('equal transaction totals cannot certify altered fills when a decoded order has no memo price', () => {
  const a = sample()
  // Amount and quantity are on chain. A decoded order need not have a
  // separate rounded display price. Neither the split nor the count may drift.
  for (const e of a.receipts[0].entries) delete e.price
  const evidence = () => {
    const r = verify(a, a.end + 1, proof)
    assert.ok('ledger' in r)
    return { r, chain: checkAgainstChain(a, r) }
  }
  assert.equal(evidence().chain.matched, true)
  a.activity[0].amount = '500000'
  a.activity[0].quantity = '1000000'
  a.activity[1].amount = '1500000'
  a.activity[1].quantity = '3000000'
  const { r, chain } = evidence()
  assert.equal(chain.matched, false)
  assert.equal(r.coverage.publicMatch, false)
  assert.ok(r.risks.includes('FILL_DETAIL_MISMATCH'))
  assert.equal(r.eligible.rate, false)
  assert.equal(r.status, 'CONFLICT')
  a.activity.pop()
  a.activity[0].amount = '2000000'
  a.activity[0].quantity = '4000000'
  assert.equal(evidence().r.coverage.publicMatch, false)
})
test('order sequence is checked against the receipt even when cash, shares and prices all match', () => {
  const a = sample()
  const entries = a.receipts[0].entries
  entries[0].index = 3
  const r = verify(a, a.end + 1, proof)
  assert.equal(r.status, 'INVALID')
  assert.deepEqual(r.reasons, ['ORDER_SEQUENCE'])
  entries[0].index = 0
  entries[0].aggregate = true
  const mixed = verify(a, a.end + 1, proof)
  assert.equal(mixed.status, 'INVALID')
  assert.deepEqual(mixed.reasons, ['MIXED_TRADE_ID'])
})
