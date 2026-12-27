import assert from 'node:assert/strict'
import { test } from 'node:test'
import { auditPeriod } from '../../src/v4/polymarket/audit'
import { fixture } from './public-data.mjs'

const asOf = 1790000000
const options = {
  now: () => asOf * 1000,
  fetcher: async (input: RequestInfo | URL) => fixture(String(input), asOf),
}

test('audit measures real board paths, separates retries from hits and keeps missing values', async () => {
  const { cold, warm } = await auditPeriod('week', options)
  assert.equal(cold.roiCoverage, 0.5)
  assert.equal(cold.pnl, 4)
  assert.equal(cold.requests, 7)
  assert.equal(cold.failures, 1)
  assert.equal(cold.rows[3].interruption, 'read_failed')
  assert.equal(cold.rows[1].closedPages, 2)
  assert.equal(cold.peak <= 6, true)
  assert.deepEqual(
    cold.rows.map((r) => r.check?.differenceBps),
    [0, 0, undefined, undefined],
  )
  assert.equal(warm.hits, 6)
  assert.equal(warm.requests, 1)
  assert.equal(warm.hitRate, 6 / 7)
  assert.equal(warm.oldestReadSeconds, 0)
  assert(!JSON.stringify(cold).includes('demo-a'))
})
test('listing outage is not zero ROI coverage and failed reads are never cached', async () => {
  const { cold, warm } = await auditPeriod('month', options)
  for (const pass of [cold, warm]) {
    assert(pass.listingFailed)
    assert.equal(pass.roiCoverage, null)
    assert.equal(pass.oldestReadSeconds, null)
    assert.equal(pass.http429, 1)
    assert.equal(pass.hits, 0)
  }
})
