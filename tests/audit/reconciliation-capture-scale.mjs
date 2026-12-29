// Manual pressure test of the actual v2 page reader and archive. The scope
// must match the fixed collector, but every transaction is manufactured.
// This never enters an incident directory or an application database.
import assert from 'node:assert/strict'
import { id } from '../unit/reconciliation-fixture.ts'
import { fixed } from '../../src/features/reconciliation/amount.ts'
import { Archive } from '../../scripts/reconciliation/archive.ts'
import { runCapture } from '../../scripts/reconciliation/capture.ts'
import { incident } from '../../scripts/reconciliation/xtx.ts'

assert.deepEqual(process.argv.slice(2), ['--isolated'])
const total = 89636
const pageSize = 500
const perDirection = Math.ceil(total / pageSize)
const repeats = Math.floor((total - 1) / 277)
const calls = { DESC: 0, ASC: 0 }
const db = new Archive(':memory:')
const original = globalThis.fetch
let networkAttempts = 0
globalThis.fetch = async () => {
  networkAttempts++
  throw Error('ISOLATED_TEST_ONLY')
}

async function fixture(input, init) {
  const url = new URL(String(input))
  assert.equal(init.method, 'GET')
  assert.equal(url.origin + url.pathname, 'https://data-api.polymarket.com/v2/activity')
  const query = url.searchParams
  const direction = query.get('sort_direction')
  assert.ok(direction === 'DESC' || direction === 'ASC')
  const offset = calls[direction]++ * pageSize
  assert.equal(query.get('cursor'), offset ? 'page/' + offset : null)
  assert.equal(query.get('user'), incident.wallet)
  assert.equal(query.get('start'), String(incident.start + 1))
  assert.equal(query.get('end'), String(incident.end))
  assert.equal(query.get('type'), 'TRADE')
  assert.equal(query.get('side'), 'BUY')
  assert.equal(query.get('limit'), String(pageSize))
  const count = Math.min(total - offset, pageSize)
  const data = Array.from({ length: count }, (_, i) => {
    const index = direction === 'DESC' ? total - 1 - offset - i : offset + i
    // Deliberately use a different collision count from the historic claim.
    const event = index > 0 && index % 277 === 0 ? index - 1 : index
    return {
      proxy_wallet: incident.wallet,
      timestamp: incident.start + 1 + event,
      type: 'TRADE',
      side: 'BUY',
      token_id: String(1 + (event % 900)),
      transaction_hash: id(1_000_000 + event),
      condition_id: id(1 + (event % 900)),
      size: 14.285715,
      usdc_size: 13.285715,
      price: 0.9300000035,
    }
  })
  const more = offset + count < total
  return Response.json({
    data,
    pagination: {
      limit: pageSize,
      offset: 0,
      has_more: more,
      next_cursor: more ? 'page/' + (offset + count) : null,
    },
  })
}

try {
  const start = performance.now()
  const run = 'synthetic-isolated'
  const result = await runCapture(db, ['fetch', run, String(2 * perDirection)], {
    fetcher: fixture,
    minDelayMs: 0,
  })
  const captured = performance.now()
  assert.equal(result.collection, 'MATCHED', result.reason)
  assert.equal(result.requests, 2 * perDirection)
  assert.deepEqual(calls, { DESC: perDirection, ASC: perDirection })
  assert.equal(result.progress.DESC.pages, perDirection)
  assert.equal(result.progress.ASC.pages, perDirection)
  assert.equal(result.summary.rows, total)
  assert.equal(result.summary.subMicroPrices, total)
  assert.equal(result.summary.identicalGroups, repeats)
  const { totals, replay } = result.summary.simulation
  assert.equal(totals.lost, repeats)
  assert.equal(totals.distinctLegacyKeys, total - repeats)
  assert.equal(totals.publicNotional, fixed(BigInt(total) * 13_285_715n))
  assert.equal(totals.legacyLostNotional, fixed(BigInt(repeats) * 13_285_715n))
  assert.deepEqual(replay, {
    preserved: total,
    uncertain: repeats * 2,
    collisionRows: repeats * 2,
    unrelatedFlagged: 0,
  })
  const repeated = await runCapture(db, ['replay', run])
  const replayed = performance.now()
  assert.equal(repeated.collection, 'MATCHED')
  assert.equal(repeated.requests, 0)
  assert.deepEqual(repeated.summary, result.summary)
  assert.equal(repeated.receiptDigest, result.receiptDigest)
  assert.equal(repeated.eligible, false)
  assert.equal(repeated.regression, 'BLOCKED')
  assert.equal(repeated.status, 'INCOMPLETE')
  assert.equal(networkAttempts, 0)
  assert.equal(db.sql.prepare('SELECT count(*) n FROM assessments').get().n, 0)
  console.log(
    JSON.stringify({
      synthetic: true,
      realIncidentGate: false,
      eligible: repeated.eligible,
      inMemory: true,
      requestsToFixture: result.requests,
      networkAttempts,
      pages: calls,
      rows: result.summary.rows,
      subMicroPrices: result.summary.subMicroPrices,
      legacyLost: totals.lost,
      replay,
      replayRequests: repeated.requests,
      captureMs: Math.round(captured - start),
      replayMs: Math.round(replayed - captured),
      peakRssKiB: process.resourceUsage().maxRSS,
    }),
  )
} finally {
  globalThis.fetch = original
  db.close()
}
