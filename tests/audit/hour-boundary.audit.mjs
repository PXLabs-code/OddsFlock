// The server used by the Playwright suite may outlive its starting hour.
// Replay the actual fixture through the wallet reader instead of accepting a
// synthetic status code or weakening the browser assertions.
import assert from 'node:assert/strict'
import test from 'node:test'
import { fixture, wallet } from '../e2e/public-data.mjs'
import { PublicReads } from '../../src/services/polymarket/source.ts'
import { periodStats } from '../../src/features/leaderboard/period.ts'

test('a server started before the hour can answer both monthly cutoff requests after rollover', async () => {
  const boundary = 1798520400
  const started = boundary - 80
  const clock = boundary + 5
  const reads = new PublicReads({ fetcher: async (url) => fixture(url, started, clock) })
  for (const time of [started, clock]) {
    const result = await periodStats(reads, wallet(1), 'month', time)
    assert.equal(result.pnl, 15)
    assert.equal(result.cost, 120)
    assert.equal(result.proof.cutoff, Math.floor(time / 3600) * 3600)
    assert.equal(result.proof.buyCount, 1)
  }
})
