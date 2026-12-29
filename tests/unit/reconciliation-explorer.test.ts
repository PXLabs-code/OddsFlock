import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inspectExplorer } from '../../scripts/reconciliation/explorer'

test('xtxpleasecallme public pre-period log excerpts match one wallet side only, never a historical gate', () => {
  const report = inspectExplorer()
  assert.equal(report.sha256, '1fb20ec3ce7454448ce400be23fb7bdd3b67f134fc4a776ca90627a76e5e0b81')
  assert.equal(report.rows.length, 3)
  assert.equal(report.verified, false)
  assert.equal(report.incidentCredit, 0)
  for (const row of report.rows) {
    assert.deepEqual(row.differences, [])
    assert.deepEqual(row.unsupported, [])
    assert.equal(row.orders, 2)
    assert.equal(row.walletFills.length, 1)
    const [fill] = row.walletFills
    assert.equal(fill.side, 'BUY')
    assert.equal(row.observedMovements[fill.token], fill.shares)
    assert.ok(row.actions.includes('matchedV2'))
  }
  assert.deepEqual(
    report.rows.map((r) => r.observedMovements.pUSD),
    ['-19.997100', '-0.660000', '-1.870530'],
  )
  assert.deepEqual(
    report.rows.map((r) => r.walletFills[0].shares),
    ['39.210000', '11.000000', '5.280000'],
  )
  assert.equal(report.rows[2].walletFills[0].fee, '0.059490')
  assert.equal(report.rows[2].walletFills[0].gross, '1.811040')
  assert.ok(report.rows[0].actions.includes('negSplit'))
})
