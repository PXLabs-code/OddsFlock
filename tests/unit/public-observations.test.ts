import assert from 'node:assert/strict'
import { test } from 'node:test'
import { sha256 } from '../../scripts/public-acceptance/baseline'
import { loadObservations, verifyObservations } from '../../scripts/public-acceptance/observations'

test('production cache observations contain no advances and one retained but delayed reference', () => {
  const report = verifyObservations(loadObservations())
  assert.equal(report.boards.length, 8)
  assert(
    report.boards.every(
      (b) => b.observedAt.length === 5 && b.observedAt[1] - b.observedAt[0] === 658 && b.elapsed >= 3624,
    ),
  )
  assert.equal(report.observedAdvances, 0)
  assert.equal(report.pastRefresh, 8)
  assert.equal(report.expired, 7)
  const retained = report.boards.filter((b) => !b.expired)
  assert.deepEqual(
    retained.map((b) => b.scope),
    ['wallet/month'],
  )
  assert.equal(retained[0].observed, null)
  assert.equal(new Date(retained[0].latestRefreshAt * 1000).toISOString(), '2026-12-29T03:04:00.000Z')
  assert.equal(report.boards.filter((b) => b.draft).length, 4)
  assert.equal(report.archivedMatches, 12)
  assert.equal(report.fullRows, 2)
  assert.equal(report.incompleteExcluded, 1)
  assert.equal(report.matchedMarketLabels, 2)
  assert.equal(report.positionIdReferences, 3)
  assert.equal(report.transactionReceipts, 0)
  assert.equal(report.fragmentBuyMicro, '14672000')
  assert.equal(report.status, 'INCOMPLETE')
  assert.equal(report.eligible, false)
  assert.equal(report.decision, 'D')
  assert.equal(report.profit, null)
})

test('replay rejects changed revision, wrong window, substituted snapshots and duplicate page keys', () => {
  for (const mutate of [
    (x: ReturnType<typeof loadObservations>) => x.cache.observations.pop(),
    (x: ReturnType<typeof loadObservations>) => {
      x.afterBudget.none = false
    },
    (x: ReturnType<typeof loadObservations>) => {
      x.hostedRelease.source = '0'.repeat(40)
    },
    (x: ReturnType<typeof loadObservations>) => {
      x.incident.marketControls.tradeProof = true
    },
    (x: ReturnType<typeof loadObservations>) => {
      for (const page of x.incident.activity) {
        page.completeRows[0].outcome = 'Yes'
        page.selectedSha256 = sha256(
          JSON.stringify([page.completeRows, page.incompleteRowId, page.incompleteCondition]),
        )
      }
    },
    (x: ReturnType<typeof loadObservations>) => x.cache.observations[1].active[2].revision++,
    (x: ReturnType<typeof loadObservations>) => {
      x.incident.period = 'week'
    },
    (x: ReturnType<typeof loadObservations>) => {
      x.incident.fullSnapshotChecked = true
    },
    (x: ReturnType<typeof loadObservations>) => {
      x.incident.monthly[0].observations[1].snapshot = x.incident.excludedWeekControl.snapshot
    },
    (x: ReturnType<typeof loadObservations>) => {
      x.incident.activity[1].key = x.incident.activity[0].key
    },
    (x: ReturnType<typeof loadObservations>) => {
      x.incident.activity[0].completeRows.copyWithin(1, 0, 1)
    },
    (x: ReturnType<typeof loadObservations>) => {
      const p = x.incident.activity[1]
      p.completeRows[0].reportedAmount++
      p.selectedSha256 = sha256(
        JSON.stringify([p.completeRows, p.incompleteRowId, p.incompleteCondition]),
      )
    },
    (x: ReturnType<typeof loadObservations>) => {
      const p = x.incident.activity[1]
      p.completeRows[1].condition = '0x' + '8'.repeat(64)
      p.selectedSha256 = sha256(
        JSON.stringify([p.completeRows, p.incompleteRowId, p.incompleteCondition]),
      )
    },
  ]) {
    const x = loadObservations()
    mutate(x)
    assert.throws(() => verifyObservations(x))
  }
})
