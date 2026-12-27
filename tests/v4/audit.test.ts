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

test('matched comparisons replay the original addresses, never replace a missing cohort or send raw fields', async () => {
  const { comparisonInput, compareWindow } = await import('../../src/v4/polymarket/comparison')
  const { PublicReads } = await import('../../src/v4/polymarket/source')
  const { wallet } = await import('./public-data.mjs')
  const input = {
    version: '4.1',
    reports: ['week', 'day', 'month', 'all'].map((period) => ({
      period,
      cold: {
        asOf,
        positions: 20,
        rows: [
          { address: wallet(1), roiBps: null },
          { address: wallet(2), roiBps: 900 },
          { address: wallet(4), roiBps: 50 },
        ],
      },
    })),
  }
  const [week] = comparisonInput(input, asOf)
  const result = await compareWindow(new PublicReads(options), week.period, week.cold)
  assert.equal(result.priorRequests, 20)
  assert.equal(result.requests, 5)
  assert.equal(result.gained, 1)
  assert.equal(result.changed, 1)
  assert.equal(result.lost, 1)
  assert.equal(result.failed, 1)
  assert(!JSON.stringify(result).includes('0x'))
  for (const invalid of [
    null,
    { ...input, version: 'unknown' },
    { ...input, reports: input.reports.slice(0, 3) },
  ]) {
    assert.throws(() => comparisonInput(invalid, asOf))
  }
  assert.throws(() => comparisonInput(input, asOf - 1))
  for (const address of ['https://example.org', wallet(2), wallet(0)]) {
    const copy = structuredClone(input)
    copy.reports[3].cold.rows[0].address = address
    assert.throws(() => comparisonInput(copy, asOf))
  }
})
