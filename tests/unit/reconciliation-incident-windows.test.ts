import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { beforeEach, test } from 'node:test'
import { observations } from '@/features/trading/observations'
import type { Fill } from '@/types/model'
import { loadIncidentExcerpt } from '../../scripts/reconciliation/incident-fill-events'
import { replayIncidentWindows } from '../../scripts/reconciliation/incident-windows'
import { digest } from '../../scripts/reconciliation/pages'
import { replaySiteActivity } from '../../scripts/reconciliation/site-activity-replay'
import { incident } from '../../scripts/reconciliation/xtx'

const cutoff = 1798459200,
  start = 1795867200
const { origin } = loadIncidentExcerpt()
const hash = '0x' + '5'.repeat(64),
  condition = '0x' + '6'.repeat(64)
const privateLabel = 'fixture-private'
const cursor = 'private+/cursor_'
beforeEach((t) => {
  assert.ok('mock' in t)
  t.mock.method(Date, 'now', () => (incident.end + 7200) * 1000)
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('NETWORK')
  })
  t.after(() => assert.equal(network.mock.callCount(), 0))
})

function fill(change: Partial<Fill> = {}): Fill {
  const r = {
    hash,
    condition,
    side: 'BUY' as const,
    token: '1',
    at: cutoff,
    price: 500000,
    size: 2000000,
    reportedAmount: 999999,
    mark: null,
    payout: null,
    title: privateLabel,
    outcome: 'No',
    ...change,
  }
  return {
    ...r,
    amount: Number((BigInt(r.size) * BigInt(r.price)) / 1000000n),
    id: [r.hash, r.token, r.side, r.at, r.size, r.price].join('/'),
    ...(r.reportedAmount === undefined && { estimatedAmount: true }),
  }
}

function capture(rows: Fill[], end: number, limit = 500, partial = false) {
  const files = new Map<string, Buffer>()
  const receipts = []
  for (let i = 0; i < rows.length; i += limit) {
    const number = i / limit + 1
    const batch = observations(rows.slice(i, i + limit))
    const next = partial || i + limit < rows.length ? cursor + number : null
    const collected = end + number
    const body = Buffer.from(
      JSON.stringify({
        rows: batch,
        next,
        at: collected,
        missing: !(i === 0 && next),
        stale: false,
      }),
    )
    const ref = digest(body)
    files.set(ref + '.json', body)
    const q = new URLSearchParams({
      action: 'trades',
      source: 'wallet',
      address: incident.wallet,
      window: 'month',
      end: String(end),
      ...(i ? { cursor: cursor + (number - 1) } : { preview: '1' }),
    })
    const buys = batch.filter((r) => r.side === 'BUY')
    receipts.push({
      number,
      ref,
      bytes: body.length,
      rows: batch.length,
      buys: buys.length,
      reported: String(buys.reduce((n, r) => n + BigInt(r.reportedAmount ?? 0), 0n)),
      missing: batch.filter((r) => !r.reportedAmount).length,
      ambiguous: batch.filter((r) => r.ambiguous).length,
      hasMore: !!next,
      next: next ? digest(next) : null,
      first: batch[0].at,
      last: batch.at(-1)!.at,
      collected,
      url: digest(origin + '/api/v4/discover/?' + q),
    })
  }
  const index = Buffer.from(receipts.map((r) => JSON.stringify(r) + '\n').join(''))
  files.set('receipts.jsonl', index)
  return { files, pin: digest(index), receipts }
}
type Capture = ReturnType<typeof capture>
type Report = Awaited<ReturnType<typeof replayIncidentWindows>>
function guarded(report: Report) {
  assert.equal(report.scope, 'SITE_DISPLAY_ONLY')
  assert.equal(report.profit, null)
  assert.equal(report.decision, 'D')
  assert.equal(report.status, 'INCOMPLETE')
  assert.equal(report.networkRequests, 0)
  assert.equal(report.ascendingChecked, false)
  assert.equal(report.eligible, false)
  assert.equal(report.raw, false)
  assert.equal(report.independent, false)
  assert.equal(report.archivedIndividualExclusionReason, null)
  assert.equal(report.archivedExclusionsScope, 'AGGREGATES_ONLY')
  assert.equal(report.individualReasonInferred, false)
  assert.equal(report.archiveCheckedByThisReplay, false)
  assert.equal(report.usableAsOriginals, false)
  assert.equal(report.originalFilesSupplied, 0)
  assert.equal(report.originalFilesRequired, 14)
  const json = JSON.stringify(report)
  for (const s of [incident.wallet, hash, condition, privateLabel, cursor]) assert.ok(!json.includes(s))
  assert.doesNotMatch(json, /0x[0-9a-f]{40}/i)
}

async function read(a: Capture, b: Capture) {
  const report = await replayIncidentWindows(a.files, a.pin, b.files, b.pin)
  guarded(report)
  return report
}

async function valid(a: Fill[], b: Fill[], aLimit = 500, bLimit = 500) {
  const outcome = await read(capture(a, incident.end, aLimit), capture(b, cutoff, bLimit))
  assert.ok(outcome.comparison !== 'INVALID')
  assert.equal(outcome.incident.displayChain, 'TERMINAL')
  assert.equal(outcome.rate.displayChain, 'TERMINAL')
  assert.equal(outcome.incident.traces.length, 3)
  assert.ok(outcome.incident.legacyExperiment)
  assert.deepEqual(outcome.rate.traces, [])
  assert.equal(outcome.rate.legacyExperiment, null)
  assert.equal(outcome.ratePurchaseSimulation.mode, 'IN_MEMORY_SIMULATION_ONLY')
  assert.equal(outcome.ratePurchaseSimulation.upstreamASCVerified, false)
  return outcome
}

test('the inclusive cutoffs, exclusive starts and two 524-second edges reconcile exactly', async () => {
  const x = fill(),
    y = fill({ token: '2', reportedAmount: 23 })
  const sale = fill({ side: 'SELL', at: incident.start + 1, reportedAmount: 50 })
  const a = [
    fill({ at: incident.end, reportedAmount: 8 }),
    fill({ side: 'SELL', at: cutoff + 1, reportedAmount: 9 }),
    x,
    y,
    sale,
  ]
  const b = [
    y,
    { ...x, title: 'changed display' },
    sale,
    fill({ at: incident.start, reportedAmount: 10 }),
    fill({ side: 'SELL', at: start + 1, reportedAmount: undefined }),
  ]
  const report = await valid(a, b, 3, 1)
  assert.equal(report.comparison, 'MATCH')
  assert.equal(report.shiftSeconds, 524)
  assert.equal(report.incident.startExclusive, 1795867724)
  assert.equal(report.incident.endInclusive, 1798459724)
  assert.equal(report.rate.startExclusive, start)
  assert.equal(report.rate.endInclusive, cutoff)
  assert.equal(report.common.startExclusive, incident.start)
  assert.equal(report.common.endInclusive, cutoff)
  assert.equal(report.common.BUY.incident.rows, 2)
  assert.equal(report.common.SELL.rate.reportedMicro, '50')
  assert.equal(report.common.BUY.incident.multisetSha256, report.common.BUY.rate.multisetSha256)
  assert.equal(
    report.common.BUY.rate.multisetSha256,
    digest(
      [x, y]
        .map(
          (r) =>
            [
              r.side,
              r.hash,
              r.condition,
              r.token,
              r.at,
              r.price,
              r.size,
              r.amount,
              r.reportedAmount,
            ].join('/') + '\n',
        )
        .join(''),
    ),
  )
  assert.equal(report.removedTail.rows, 2)
  assert.equal(report.removedTail.BUY.reportedMicro, '8')
  assert.equal(report.removedTail.SELL.reportedMicro, '9')
  assert.equal(report.addedHead.rows, 2)
  assert.equal(report.addedHead.BUY.reportedMicro, '10')
  assert.equal(report.addedHead.SELL.reportedMicro, null)
  assert.equal(report.addedHead.SELL.nominalMicro, '1000000')
  assert.equal(report.boundaryOnlyDelta.BUY.rows, 0)
  assert.equal(report.boundaryOnlyDelta.BUY.reportedMicro, '2')
  assert.equal(report.boundaryOnlyDelta.SELL.reportedMicro, null)
  assert.equal(report.rate.BUY.reportedMicro, '1000032')
  assert.equal(report.rate.SELL.reportedMicro, null)
  assert.equal(report.ratePurchaseSimulation.completed, true)
  assert.deepEqual(report.ratePurchaseSimulation.pages, { DESC: 1, ASC: 1 })
  const old = capture(a, incident.end, 3)
  assert.deepEqual(report.incident, await replaySiteActivity(old.files, old.pin))
  const other = capture(b, cutoff)
  const single = await replaySiteActivity(other.files, other.pin)
  assert.equal(single.displayChain, 'INVALID')
  assert.equal(single.reason, 'REQUEST_CHAIN')
})

test('equal side totals cannot hide amount substitutions, missing versus zero, or a changed multiplicity', async () => {
  const sale = fill({ side: 'SELL', reportedAmount: undefined })
  const a = [fill({ reportedAmount: 1 }), fill({ token: '2', reportedAmount: 2 }), sale]
  const b = [
    fill({ reportedAmount: 2 }),
    fill({ token: '2', reportedAmount: 1 }),
    fill({ side: 'SELL', reportedAmount: 0 }),
  ]
  const report = await valid(a, b)
  assert.equal(report.comparison, 'DIFFERENT')
  const { BUY, SELL } = report.common
  assert.equal(BUY.incident.reportedMicro, BUY.rate.reportedMicro)
  assert.equal(BUY.identitiesWithAmountChanges, 2)
  assert.equal(BUY.amountSubstitutions, 2)
  assert.equal(BUY.identitiesWithDifferentMultiplicity, 0)
  assert.notEqual(BUY.incident.multisetSha256, BUY.rate.multisetSha256)
  assert.equal(SELL.amountSubstitutions, 1)
  assert.equal(SELL.incident.reportedMicro, null)
  assert.equal(SELL.rate.reportedMicro, '0')
  const x = fill(),
    y = fill({ token: '2' })
  const changed = await valid([x, x, y], [x, y, y], 2, 1)
  assert.equal(changed.comparison, 'DIFFERENT')
  assert.equal(changed.common.BUY.identitiesWithDifferentMultiplicity, 2)
  assert.equal(changed.common.BUY.incidentOnly, 1)
  assert.equal(changed.common.BUY.rateOnly, 1)
  assert.equal(changed.common.BUY.amountSubstitutions, 0)
  assert.equal(changed.rateBuyChecks.duplicateKeys, 1)
  assert.equal(changed.rateBuyChecks.duplicateAmountsAllKnownAndEqual, true)
  assert.equal(changed.ratePurchaseSimulation.simulatedStopReason, '成交标识重复')
})

test('condition is part of the BUY identity and the common key covers price, size, side and time', async () => {
  const x = fill()
  const y = fill({ condition: '0x' + '7'.repeat(64) })
  const distinct = await valid([x, x], [x, y])
  assert.equal(distinct.comparison, 'DIFFERENT')
  assert.equal(distinct.rate.multiplicity.repeatedIds, 1)
  assert.equal(distinct.rateBuyChecks.duplicateKeys, 0)
  assert.equal(distinct.ratePurchaseSimulation.completed, true)
  for (const r of [
    fill({ price: 250000, size: 4000000 }),
    fill({ at: cutoff - 1 }),
    fill({ side: 'SELL' }),
    fill({ hash: '0x' + '7'.repeat(64) }),
  ]) {
    const changed = await valid([x], [r])
    assert.equal(changed.comparison, 'DIFFERENT')
    assert.equal(changed.common.BUY.incidentOnly, 1)
  }
})

test('the first repeated buy uses packed 1-based BUY ordinals regardless of display pages or sales', async () => {
  const first = Array.from({ length: 500 }, (_, i) => fill({ token: String(i + 1) }))
  const rows = [
    ...first,
    fill({ side: 'SELL' }),
    first[499],
    fill({ token: '1', reportedAmount: 3 }),
    first[499],
  ]
  const report = await valid(rows, rows, 500, 90)
  assert.equal(report.comparison, 'MATCH')
  const checks = report.rateBuyChecks
  assert.equal(checks.duplicateKeys, 2)
  assert.equal(checks.duplicateRows, 5)
  assert.equal(checks.extraOccurrences, 3)
  assert.equal(checks.duplicateKeysWithDifferentAmounts, 1)
  assert.equal(checks.duplicateAmountsAllKnownAndEqual, false)
  assert.deepEqual(checks.firstDuplicate, {
    original: { buy: 500, page: 1, offset: 500 },
    repeat: { buy: 501, page: 2, offset: 1 },
  })
  assert.equal(checks.duplicatePositionsSha256, digest('[[500,501,503],[1,502]]'))
  assert.deepEqual(report.ratePurchaseSimulation.pages, { DESC: 2, ASC: 0 })
  assert.equal(report.ratePurchaseSimulation.simulatedStopReason, '成交标识重复')
})

test('buy amount, price and presence are checked separately; a missing transfer is never inferred', async () => {
  const empty = await valid([fill({ side: 'SELL' })], [fill({ side: 'SELL' })])
  assert.equal(empty.ratePurchaseSimulation.simulatedStopReason, '期内无买入')
  for (const [field, r] of [
    ['missingAmount', fill({ reportedAmount: undefined })],
    ['zeroAmount', fill({ reportedAmount: 0 })],
    ['zeroPrice', fill({ price: 0 })],
  ] as const) {
    const report = await valid([r], [r])
    assert.equal(report.rateBuyChecks[field], 1)
    assert.equal(report.rateBuyChecks.firstInvalidBuy, 1)
    assert.equal(report.rateBuyChecks.allPositive, false)
    assert.equal(report.ratePurchaseSimulation.simulatedStopReason, '买入金额缺失')
  }
  const rows = [fill(), fill({ reportedAmount: undefined })]
  const missing = await valid(rows, rows)
  assert.equal(missing.rateBuyChecks.duplicateKeysWithMissingAmounts, 1)
  assert.equal(missing.rateBuyChecks.duplicateAmountsAllKnownAndEqual, false)
  assert.equal(missing.ratePurchaseSimulation.simulatedStopReason, '买入金额缺失')
  const mixed = [rows[1], rows[0], fill({ reportedAmount: 20 })]
  const conflicts = await valid(mixed, mixed)
  assert.equal(conflicts.rateBuyChecks.duplicateKeysWithMissingAmounts, 1)
  assert.equal(conflicts.rateBuyChecks.duplicateKeysWithDifferentAmounts, 1)
  const large = [
    fill({ reportedAmount: Number.MAX_SAFE_INTEGER }),
    fill({ token: '2', reportedAmount: Number.MAX_SAFE_INTEGER }),
  ]
  const exact = await valid(large, large)
  assert.equal(exact.common.BUY.rate.reportedMicro, String(2n * BigInt(Number.MAX_SAFE_INTEGER)))
  assert.equal(exact.ratePurchaseSimulation.numericRangeExceeded, true)
  assert.equal(exact.ratePurchaseSimulation.completed, false)
})

test('5000 packed buys fit in both simulated walks; 5001 cannot close even in one direction', async () => {
  const first = fill()
  const rows = [
    first,
    ...Array.from({ length: 4999 }, (_, i) => fill({ at: incident.start, token: String(i + 2) })),
  ]
  const exactly = await valid([first], rows)
  assert.equal(exactly.rateBuyChecks.exceedsLimit, false)
  assert.equal(exactly.rateBuyChecks.minimumPagesPerDirection, 10)
  assert.deepEqual(exactly.ratePurchaseSimulation.pages, { DESC: 10, ASC: 10 })
  assert.equal(exactly.ratePurchaseSimulation.completed, true)
  const excess = await valid([first], [...rows, rows[4999]])
  assert.equal(excess.rateBuyChecks.exceedsLimit, true)
  assert.equal(excess.rateBuyChecks.excessRows, 1)
  assert.equal(excess.rateBuyChecks.minimumPagesPerDirection, 11)
  assert.equal(excess.rateBuyChecks.duplicateKeys, 1)
  assert.equal(excess.rateBuyChecks.duplicateKeysWithinLimit, 0)
  assert.equal(excess.rateBuyChecks.firstDuplicate?.repeat.buy, 5001)
  assert.equal(excess.ratePurchaseSimulation.simulatedStopReason, '成交分页未读完')
  assert.deepEqual(excess.ratePurchaseSimulation.pages, { DESC: 10, ASC: 0 })
})

test('partial, swapped, re-timed or damaged receipt chains never yield even one side of the comparison', async () => {
  const x = fill()
  const a = capture([x], incident.end),
    b = capture([x], cutoff)
  const corrupt = capture([x, x], cutoff, 1)
  corrupt.files.set(corrupt.receipts[1].ref + '.json', Buffer.from(privateLabel))
  const bad = await read(a, corrupt)
  assert.equal(bad.comparison, 'INVALID')
  assert.equal(bad.failedWindow, 'rate')
  assert.equal(bad.failedPage, 2)
  assert.equal(bad.reason, 'BODY_DIGEST')
  for (const [left, right, window] of [
    [a, a, 'rate'],
    [b, a, 'incident'],
    [{ ...a, pin: b.pin }, b, 'incident'],
    [a, { ...b, pin: '0'.repeat(64) }, 'rate'],
    [capture([x], incident.end, 1, true), b, 'incident'],
    [a, capture([x], cutoff, 1, true), 'rate'],
    [capture([x], incident.end + 1), b, 'incident'],
    [a, capture([x], cutoff + 1), 'rate'],
    [capture([fill({ at: incident.start })], incident.end), b, 'incident'],
    [a, capture([fill({ at: start })], cutoff), 'rate'],
    [a, capture([fill({ at: cutoff + 1 })], cutoff), 'rate'],
    [a, capture([fill({ at: cutoff - 1 }), x], cutoff, 1), 'rate'],
  ] as const) {
    const rejected = await read(left, right)
    assert.equal(rejected.comparison, 'INVALID')
    assert.equal(rejected.failedWindow, window)
    assert.ok(!('common' in rejected || 'incident' in rejected || 'rateBuyChecks' in rejected))
  }
})

test('real files must match the fixed GETs in order and neither input directory nor body can be a symlink', async (t) => {
  const base = mkdtempSync(join(tmpdir(), 'display-pair-'))
  t.after(() => rmSync(base, { recursive: true, force: true }))
  const a = capture([fill()], incident.end),
    b = capture([fill()], cutoff)
  function save(c: Capture, name: string, link = false) {
    const dir = join(base, name)
    mkdirSync(dir)
    for (const [file, bytes] of c.files) {
      if (link && file.endsWith('.json')) symlinkSync(join(base, 'rate', file), join(dir, file))
      else writeFileSync(join(dir, file), bytes)
    }
    return dir
  }
  const first = save(a, 'incident'),
    second = save(b, 'rate')
  const link = join(base, 'link')
  symlinkSync(second, link, 'dir')
  const good = await replayIncidentWindows(first, a.pin, second, b.pin)
  guarded(good)
  assert.equal(good.comparison, 'MATCH')
  for (const path of [link, save(b, 'body', true), first]) {
    const bad = await replayIncidentWindows(first, a.pin, path, b.pin)
    guarded(bad)
    assert.equal(bad.comparison, 'INVALID')
    assert.equal(bad.failedWindow, 'rate')
    assert.ok(!JSON.stringify(bad).includes(base))
  }
})
