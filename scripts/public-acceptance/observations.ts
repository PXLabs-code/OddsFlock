import { strict as assert } from 'node:assert'
import { readFileSync } from 'node:fs'
import { boardMaxAge, boardRefreshAt, type Source, windows } from '@/types/model'
import { positionParts } from '@/features/reconciliation/polygon'
import { incident as target } from '../reconciliation/xtx'
import { origin, sha256 } from './baseline'
import { incident } from './recovery'
import { sites42 } from './sites42'
import type evidence from '../../docs/reconciliation/evidence/public-cache-20261229.json'
import type positions from '../../docs/reconciliation/evidence/position-ids-20261229.json'

type Observation = typeof evidence
const fixed = '43434d5ecfbbc4c990597bb168ab8b2fb9918ad5cd75ba312e0d7daff3247155'
export function loadObservations(): Observation {
  const bytes = readFileSync(
    new URL('../../docs/reconciliation/evidence/public-cache-20261229.json', import.meta.url),
  )
  assert.equal(sha256(bytes), fixed)
  return JSON.parse(bytes.toString('utf8'))
}

function periods({ cache }: Observation) {
  const scopes = (Object.keys(windows) as Source[]).flatMap((source) =>
    Object.keys(windows[source]).map((window) => ({ source, window, key: source + '/' + window })),
  )
  const [a] = cache.observations
  assert.equal(cache.observations.length, 5)
  // The 660 s line is a timing reference, not a production job deadline.
  // Sites 42 budgets per period. The local scheduler budgets per feed.
  const scheduled = Date.parse('2026-12-29T05:06:00Z') / 1000
  assert(cache.observations[1].through < scheduled)
  assert(cache.observations[2].from >= scheduled && cache.observations[2].through < scheduled + 660)
  assert(cache.observations[3].from >= scheduled + 660)
  let lastEnd = 0
  for (const sample of cache.observations) {
    assert(sample.from > lastEnd)
    lastEnd = sample.through
    assert.equal(sample.active.length, scopes.length)
    assert.equal(sample.pages, 15)
    assert.equal(sample.archiveKeys, 64)
    for (const r of sample.active) {
      assert(r.prefixOnly && r.hasPayload && r.seen >= sample.from && r.seen <= sample.through)
      assert(r.touched < r.seen && r.expires > 0 && r.revision > 0)
      assert.equal(r.lease, 0)
      assert.equal(r.failures, 0)
      assert(r.retry >= 0 && r.retry < r.seen)
    }
  }
  return scopes.map(({ source, key }) => {
    const first = a.active.find((r) => r.window === key)!
    const times = cache.observations.map((sample) => {
      const current = sample.active.find((r) => r.window === key)!
      assert.deepEqual({ ...first, seen: current.seen }, current)
      assert(current.touched > current.seen - 86400)
      return current.seen
    })
    assert(times.at(-1)! - first.seen >= 3600)
    assert.equal(first.at === null, source === 'wallet')
    assert.equal(first.hasWork, source === 'wallet')
    // expires is the lesser of completion and observation time (floored),
    // plus 6h. Never turn its inverse into a measured source timestamp.
    const lower = first.expires - boardMaxAge
    const upper = first.touched + 60
    const observed = first.at
    assert(lower <= upper && (observed === null || (observed >= lower && observed <= upper)))
    const due = (at: number) => boardRefreshAt(source, { at, total: 0, rows: [] })
    const latestRefreshAt = due(observed ?? upper)
    assert(latestRefreshAt <= first.seen)
    if (key === 'wallet/month') assert.equal(due(lower), latestRefreshAt)
    return {
      scope: key,
      revision: first.revision,
      elapsed: times.at(-1)! - first.seen,
      observedAt: times,
      observed,
      earliestRefreshAt: due(observed ?? lower),
      latestRefreshAt,
      expired: first.expires <= times.at(-1)!,
      draft: first.hasWork,
    }
  })
}

function month({ incident: i, cache }: Observation) {
  assert.equal(i.start, target.start)
  assert.equal(i.end, target.end)
  assert.equal(i.wallet, target.wallet)
  assert.equal(i.period, target.period)
  assert.equal(i.rows, 'profitRows[0]')
  assert(!i.payloadComplete && !i.fullSnapshotChecked)
  assert.equal(i.monthly.length, 2)
  const seen = new Set<string>()
  const [original, later] = i.monthly
  for (const x of i.monthly) {
    const row = JSON.parse(x.excerpt)
    assert.equal(JSON.stringify(row), x.excerpt)
    assert.equal(sha256(x.excerpt), x.rowSha256)
    assert.equal(row.source, 'wallet')
    assert.equal(row.address, target.wallet)
    assert.equal(row.name, 'xtxpleasecallme')
    assert.equal(row.rank, 1)
    assert.equal(row.pnl, x === original ? 4119329.100436 : 3971787.466549)
    assert.equal(row.roi, null)
    assert.equal(row.cost, null)
    let last = 0
    for (const r of x.observations) {
      assert(last < r.touched && r.touched <= r.seen && r.seen <= r.confirmed)
      assert(r.seen >= cache.observations[0].from && r.seen <= cache.observations[0].through)
      assert(r.confirmed < cache.observations[1].from)
      if (r.snapshot !== null) {
        assert.match(r.snapshot, /^[a-f0-9]{64}$/)
        assert(!seen.has(r.snapshot))
        seen.add(r.snapshot)
        assert.equal(r.expires, r.touched + 7 * 86400)
      } else {
        assert(x === later && r === later.observations.at(-1))
        const active = cache.observations[0].active.find((z) => z.window === 'wallet/month')!
        assert.equal(active.touched, r.touched)
        assert.equal(active.expires, r.expires)
      }
      last = r.touched
    }
  }
  assert.equal(original.observations.length, 12)
  assert.equal(later.observations.length, 3)
  assert.equal(seen.size, 14)
  const first = original.observations[0]
  assert.equal(first.snapshot, incident.snapshot)
  assert.equal(first.touched, target.end)
  assert.equal(first.expires, incident.expires)
  assert(original.observations.at(-1)!.touched < later.observations[0].touched)
  assert.equal(i.excludedWeekControl.window, 'wallet/week')
  assert(!seen.has(i.excludedWeekControl.snapshot))
  return {
    archivedMatches: original.observations.length,
    otherMonthlyObservations: later.observations.length,
    displayedMicro: 4119329100436,
    fullSnapshotChecked: false,
  }
}

function fragments({ incident: i }: Observation) {
  assert.equal(i.activity.length, 2)
  const ids = new Set<string>()
  const [preview, first] = i.activity
  for (const entry of i.activity) {
    const scope = [target.wallet, target.period, target.end, '', '', entry.preview]
    assert.equal(entry.key, 'detail:wallet:period:' + sha256(JSON.stringify(scope)))
    assert.equal(entry.preview, entry === preview)
    assert(entry.prefixOnly && entry.touched > target.end && entry.expires < entry.seen)
    assert(entry.seen >= i.scan.from && entry.seen <= i.scan.through)
    assert.equal(entry.completeRows.length, 2)
    assert.equal(
      sha256(JSON.stringify([entry.completeRows, entry.incompleteRowId, entry.incompleteCondition])),
      entry.selectedSha256,
    )
    let previous = target.end + 1
    for (const row of entry.completeRows) {
      assert(row.at > target.start && row.at < previous)
      previous = row.at
      assert.equal(row.side, 'BUY')
      assert.match(row.token, /^[1-9]\d{0,77}$/)
      assert.match(row.hash, /^0x[0-9a-f]{64}$/)
      assert.match(row.condition, /^0x[0-9a-f]{64}$/)
      assert.equal(row.id, [row.hash, row.token, row.side, row.at, row.size, row.price].join('/'))
      assert([row.at, row.size, row.price, row.amount, row.reportedAmount].every(Number.isSafeInteger))
      assert(row.size > 0 && row.price > 0 && row.price <= 1000000)
      assert.equal(BigInt(row.size) * BigInt(row.price), BigInt(row.amount) * 1000000n)
      assert.equal(row.amount, row.reportedAmount)
      if (entry.preview) {
        assert.equal(row.mark, null)
        assert(!ids.has(row.id))
        ids.add(row.id)
      }
    }
    assert.match(entry.incompleteRowId, /^0x[a-f0-9]{64}\/\d{1,78}\/BUY\/\d{10}\/\d+\/\d+$/)
    const at = Number(entry.incompleteRowId.split('/')[3])
    assert(at > target.start && at < previous && !ids.has(entry.incompleteRowId))
  }
  assert.equal(preview.incompleteRowId, first.incompleteRowId)
  assert.match(preview.incompleteCondition, /^0x[a-f0-9]{64}$/)
  assert.equal(preview.incompleteCondition, first.incompleteCondition)
  // Two views of the same first page. Compare by position without losing
  // multiplicity and never include post-cutoff marks or the partial third row.
  for (const [j, row] of first.completeRows.entries()) {
    assert.deepEqual({ ...row, mark: null }, preview.completeRows[j])
  }
  const buyMicro = first.completeRows.reduce((n, r) => n + BigInt(r.reportedAmount), 0n)
  assert.equal(buyMicro, 14672000n)
  return { matchedKeys: 2, fullRows: 2, incompleteExcluded: 1, fragmentBuyMicro: buyMicro.toString() }
}

// Only the standalone isolated test derives the legacy IDs again using the
// published SDK. Ordinary replay binds its saved output to these exact rows.
function positionReceipt({ incident: i }: Observation) {
  const bytes = readFileSync(
    new URL('../../docs/reconciliation/evidence/position-ids-20261229.json', import.meta.url),
  )
  assert.equal(sha256(bytes), '7a0020e6ef1e3304c527cd9d3afaf6bf935f3574b3220c122293a89e0ce90312')
  const data: typeof positions = JSON.parse(bytes.toString('utf8'))
  assert(data.scope === 'PUBLIC_ID_COMPATIBILITY_ONLY' && data.controls === 4)
  assert(
    data.receipts === 0 && !data.eligible && data.profit === null && data.thirdReportedMicro === null,
  )
  const {
    completeRows: [one, two],
    incompleteRowId,
  } = i.activity[0]
  const origin = 'https://polymarket.com/event/'
  assert(i.marketControls.matchedLabelsOnly && !i.marketControls.tradeProof)
  assert.deepEqual(i.marketControls.pages, [
    origin + one.eventSlug,
    origin + two.eventSlug + '/' + two.marketSlug,
  ])
  assert.equal(one.outcome, 'No')
  assert.equal(two.outcome, 'Yes')
  assert.equal(positionParts(one.token).condition, one.condition)
  assert.deepEqual(data.structured, { row: 1, ...positionParts(one.token), observedLabel: one.outcome })
  assert.equal(data.legacy.length, 2)
  for (const [n, token] of [two.token, incompleteRowId.split('/')[1]].entries()) {
    const row = data.legacy[n]
    assert.equal(BigInt(row.id).toString(), token)
    assert.equal(row.row, n + 2)
    assert.equal(row.indexSet, n + 1)
    assert.equal(row.kind, 'wrapped')
    assert.equal(row.observedLabel, n ? null : two.outcome)
  }
  return { matchedMarketLabels: 2, positionIdReferences: 3, transactionReceipts: 0 }
}

export function verifyObservations(x: Observation) {
  for (const site of [x.postSchedule, x.afterBudget, x.afterHour]) {
    assert(site.status === 'active' && site.access === 'public' && site.latest === 42 && site.urlMatches)
    assert(!site.warmEnabled && site.simEnabled && site.none)
  }
  const h = x.hostedRelease
  assert(h.v === 42 && h.status === 'succeeded' && h.live && h.matches)
  assert.equal(h.source, '3ac3b5f491ba05b9d6513a144ae24584f27d9557')
  assert.equal(h.archive, 'sha256:ce94e458f862df4c2819d88793a55129cdefdd233cce72cd16b0d1b3d5eb64e4')
  assert.equal(x.origin, origin)
  assert.equal(x.version, 42)
  assert.equal(x.worker, sites42.worker)
  assert.equal(x.projection.rows, 0)
  assert(!x.preheat.enabled && !x.preheat.settingsChanged)
  assert(!x.guestCheck.originResponse && x.guestCheck.status === 'INCOMPLETE')
  assert(x.incident.status === 'INCOMPLETE' && x.incident.decision === 'D' && x.incident.profit === null)
  assert(!x.incident.eligible && !x.eligibleToRelease && x.walletLogin === 'BLOCKED')
  const boards = periods(x)
  return {
    scope: 'OFFLINE_CACHE_EXCERPTS_ONLY',
    boards,
    expired: boards.filter((r) => r.expired).length,
    pastRefresh: boards.length,
    observedAdvances: 0,
    ...month(x),
    ...fragments(x),
    ...positionReceipt(x),
    status: 'INCOMPLETE',
    decision: 'D',
    profit: null,
    eligible: false,
    walletLogin: 'BLOCKED',
  }
}
