import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import type { Fill } from '@/types/model'
import { observations } from '@/features/trading/observations'
import { loadIncidentExcerpt } from '../../scripts/reconciliation/incident-fill-events'
import { digest } from '../../scripts/reconciliation/pages'
import { replaySiteActivity } from '../../scripts/reconciliation/site-activity-replay'
import { incident } from '../../scripts/reconciliation/xtx'

beforeEach((t) => {
  assert.ok('mock' in t)
  t.mock.method(Date, 'now', () => (incident.end + 3600) * 1000)
})

const cursor = 'opaque+/page_2='
const title = 'private-test-title'
const tx = '0x' + '5'.repeat(64)
const row = (change: Partial<Fill> = {}): Fill => {
  const value = {
    hash: tx,
    token: '1234',
    side: 'BUY' as const,
    condition: '0x' + '6'.repeat(64),
    at: incident.end - 2,
    price: 250000,
    size: 2000000,
    reportedAmount: 500001,
    title,
    outcome: 'Test',
    mark: null,
    payout: null,
    ...change,
  }
  const { hash, token, side, at, price, size } = value
  return {
    ...value,
    amount: Number((BigInt(price) * BigInt(size)) / 1000000n),
    id: [hash, token, side, at, size, price].join('/'),
  }
}
const page = (rows: Fill[], next: string | null = null, at = incident.end + 60) => ({
  rows,
  next,
  at,
  missing: !next && rows.some((f) => f.mark === null),
  stale: false,
})
const pack = (pages: ReturnType<typeof page>[], encode = JSON.stringify) => {
  const files = new Map<string, Buffer>()
  const records = pages.map((p, i) => {
    const body = Buffer.from(encode(p))
    const ref = digest(body)
    files.set(ref + '.json', body)
    const buys = p.rows.filter((r) => r.side === 'BUY')
    const q = new URLSearchParams({
      action: 'trades',
      source: 'wallet',
      address: incident.wallet,
      window: 'month',
      end: String(incident.end),
    })
    if (i) q.set('cursor', pages[i - 1].next!)
    else q.set('preview', '1')
    return {
      number: i + 1,
      ref,
      bytes: body.length,
      rows: p.rows.length,
      buys: buys.length,
      reported: String(buys.reduce((n, f) => n + BigInt(f.reportedAmount ?? 0), 0n)),
      missing: p.rows.filter((f) => !f.reportedAmount).length,
      ambiguous: p.rows.filter((f) => f.ambiguous).length,
      hasMore: p.next !== null,
      next: p.next ? digest(p.next) : null,
      first: p.rows[0]?.at,
      last: p.rows.at(-1)?.at,
      collected: p.at,
      url: digest(loadIncidentExcerpt().origin + '/api/v4/discover/?' + q),
    }
  })
  const pin = () => {
    const index = Buffer.from(records.map((r) => JSON.stringify(r) + '\n').join(''))
    files.set('receipts.jsonl', index)
    return digest(index)
  }
  return { files, records, pin, replay: () => replaySiteActivity(files, pin()) }
}
const partial = () => page([row()], cursor)
const terminal = () => page([row({ at: incident.end - 4 })])
type Report = Awaited<ReturnType<typeof replaySiteActivity>>
function guarded(report: Report) {
  assert.equal(report.scope, 'SITE_DISPLAY_ONLY')
  assert.equal(report.decision, 'D')
  assert.equal(report.profit, null)
  assert.equal(report.eligible, false)
  assert.equal(report.raw, false)
  assert.equal(report.independent, false)
  assert.equal(report.usableAsOriginals, false)
  assert.equal(report.originalFilesSupplied, 0)
  assert.equal(report.originalFilesRequired, 14)
  const wire = JSON.stringify(report)
  for (const s of [tx, title, cursor, incident.wallet, '0x' + '6'.repeat(64)])
    assert.ok(!wire.includes(s))
  assert.doesNotMatch(wire, /0x[a-fA-F0-9]{40}/)
}
function invalid(report: Report) {
  guarded(report)
  assert.equal(report.displayChain, 'INVALID')
  assert.equal(report.legacyExperiment, null)
  assert.ok(!('BUY' in report))
}

test('the terminal site chain retains cross-page multiplicity and separates missing, zero and known amounts', async (t) => {
  const network = t.mock.method(globalThis, 'fetch', async () => {
    throw Error('NO_NETWORK')
  })
  const first = page(observations([row(), row()]), cursor)
  const last = page([
    row({ reportedAmount: 500010 }),
    row({ size: 3000000, reportedAmount: 750000 }),
    row({ side: 'SELL', reportedAmount: undefined, estimatedAmount: true }),
    row({ token: '9876', side: 'SELL', reportedAmount: 0, condition: '0x03' + '1'.repeat(60) }),
  ])
  const run = pack([first, last])
  const report = await run.replay()
  guarded(report)
  assert.equal(report.displayChain, 'TERMINAL')
  assert.equal(report.rows, 6)
  assert.equal(report.sameSecondBoundaries, 1)
  assert.equal(report.unsupportedConditionRows, 1)
  assert.equal(report.pageMarkedAmbiguous, 2)
  assert.equal(report.multiplicity.crossPageIds, 1)
  assert.equal(report.multiplicity.crossPageRows, 3)
  assert.equal(report.multiplicity.repeatedCoreExtras, 1)
  assert.equal(report.multiplicity.conflictingIds, 1)
  assert.equal(report.multiplicity.sameTransactionTokenSideWithDifferentSizeOrPrice, 1)
  assert.equal(report.BUY.rows, 4)
  assert.equal(report.BUY.nominalMicro, '2250000')
  assert.equal(report.BUY.reportedMicro, '2250012')
  assert.equal(report.BUY.reportedMinusNominalMicro, '12')
  assert.equal(report.SELL.rows, 2)
  assert.equal(report.SELL.missingReported, 1)
  assert.equal(report.SELL.zeroReported, 1)
  assert.equal(report.SELL.reportedMicro, null)
  assert.equal(report.SELL.reportedMinusNominalMicro, null)
  assert.equal(report.SELL.comparableDifferenceMicro, '-500000')
  assert.equal(report.legacyExperiment?.buyCount, 4)
  assert.equal(report.legacyExperiment?.lost, 2)
  assert.equal(report.legacyExperiment?.replay.preserved, 4)
  assert.equal(report.legacyExperiment?.legacyLostNotionalMicro, '1000011')
  assert.deepEqual(await run.replay(), report)
  assert.equal(network.mock.callCount(), 0)
})

test('partial previews never run the legacy experiment or infer the third historical amount', async () => {
  const { completeRows, incompleteRowId, incompleteCondition } = loadIncidentExcerpt().incident.activity[0]
  const [hash, token, , at, size, price] = incompleteRowId.split('/')
  const rows = [
    ...completeRows.map((v) => row({ ...v, side: 'BUY', mark: null })),
    row({
      hash,
      token,
      at: Number(at),
      size: Number(size),
      price: Number(price),
      condition: incompleteCondition,
      outcome: 'No',
      reportedAmount: 123,
    }),
  ]
  const read = () => pack([page(rows, cursor)]).replay()
  const report = await read()
  guarded(report)
  assert.equal(report.displayChain, 'PARTIAL')
  assert.equal(report.legacyExperiment, null)
  assert.deepEqual(
    report.traces.map((r) => r.result),
    ['MATCH', 'MATCH', 'MATCH'],
  )
  assert.equal(report.traces[2].originalReportedMicro, null)
  assert.equal(report.traces[2].historicalScope, 'ID_CONDITION_ONLY')
  assert.equal(report.traces[2].displayReportedMicro, '123')
  rows[0].reportedAmount = rows[0].reportedAmount! + 1
  rows[1].outcome = 'Changed'
  rows.splice(2, 1, ...observations([rows[2], rows[2]]))
  const changed = await read()
  assert.equal(changed.displayChain, 'PARTIAL')
  assert.deepEqual(
    changed.traces.map((r) => r.result),
    ['DIFFERENT', 'LABEL_CONFLICT', 'AMBIGUOUS'],
  )
  assert.ok(changed.traces.every((r) => r.displayReportedMicro === null))
})

test('nominal amounts floor per observation and sums can exceed the safe integer range', async () => {
  const size = Number.MAX_SAFE_INTEGER
  const rows = ['1', '2'].map((token) => row({ size, token, price: 999999, reportedAmount: size }))
  const report = await pack([page(rows)]).replay()
  assert.equal(report.displayChain, 'TERMINAL')
  assert.equal(report.BUY.reportedMicro, String(BigInt(size) * 2n))
  assert.equal(report.BUY.nominalMicro, String(((BigInt(size) * 999999n) / 1000000n) * 2n))
  assert.equal(report.legacyExperiment?.publicNotionalMicro, report.BUY.reportedMicro)
})

test('an external pin binds exact index bytes, every digest, request order, cursor and summary', async () => {
  const run = pack([partial(), terminal()])
  const pin = run.pin()
  invalid(await replaySiteActivity(run.files, '0'.repeat(64)))
  run.files.set('receipts.jsonl', Buffer.from('private-test-title'))
  invalid(await replaySiteActivity(run.files, pin))
  const name = run.records[1].ref + '.json'
  run.files.delete(name)
  const missing = await run.replay()
  invalid(missing)
  assert.equal(missing.displayChain, 'INVALID')
  assert.equal(missing.failedPage, 2)
  run.files.set(name, Buffer.from('different body'))
  invalid(await run.replay())
  for (const edit of [
    { number: 3 },
    { ref: '../private-test-title' },
    { bytes: 1 },
    { rows: 501 },
    { buys: 0 },
    { reported: '1' },
    { missing: 1 },
    { ambiguous: 1 },
    { hasMore: true },
    { next: digest(cursor) },
    { first: 1 },
    { last: 1 },
    { collected: 1 },
    { url: run.records[0].url },
    { extra: true },
  ]) {
    const copy = pack([partial(), terminal()])
    Object.assign(copy.records[1], edit)
    invalid(await copy.replay())
  }
  const reversed = pack([partial(), terminal()])
  reversed.records.reverse()
  invalid(await reversed.replay())
})

test('identical observations split across pages have no local ambiguity flags', async () => {
  const chain = await pack([partial(), page([row()])]).replay()
  assert.equal(chain.displayChain, 'TERMINAL')
  assert.equal(chain.pageMarkedAmbiguous, 0)
  assert.equal(chain.multiplicity.rowsWithRepeatedId, 2)
  assert.equal(chain.multiplicity.crossPageIds, 1)
  assert.equal(chain.multiplicity.repeatedCoreExtras, 1)
  assert.equal(chain.BUY.rows, 2)
  assert.equal(chain.BUY.reportedMicro, '1000002')
  assert.equal(chain.legacyExperiment?.replay.collisionRows, 2)
})

test('quotes are consistent for a token within one display page, not fixed across pages', async () => {
  const fill = row({ mark: 250000 })
  const settled = row({ mark: 1000000, payout: 1000000, size: 3000000 })
  invalid(await pack([page([fill, settled])]).replay())
  invalid(await pack([page([row({ mark: 900000, payout: 1000000 })])]).replay())
  const middle = { ...page([fill], 'third'), missing: false }
  const report = await pack([partial(), middle, page([settled])]).replay()
  assert.equal(report.displayChain, 'TERMINAL')
  assert.equal(report.pagesMissingQuotes, 0)
  assert.equal(report.profit, null)
})

test('repeated cursors, extra pages, untrusted display states and time inversions fail closed', async () => {
  for (const pages of [
    [],
    [page([])],
    [page(Array(501).fill(row()))],
    [terminal(), terminal()],
    [partial(), page([row({ at: incident.end - 5 })], cursor)],
    [partial(), page([row({ at: incident.end })])],
    [page([row({ at: incident.end - 5 }), row()])],
    [partial(), { ...terminal(), at: incident.end + 30 }],
    [{ ...terminal(), at: incident.end + 3 * 86400 }],
    [{ ...terminal(), stale: true }],
    [{ ...terminal(), missing: false }],
    [{ ...partial(), next: 'bad?#' }],
    [{ ...partial(), refreshing: true }],
    [page([row({ at: incident.start })])],
    [page([row({ at: incident.end + 1 })])],
  ])
    invalid(await pack(pages).replay())
})

test('malformed display rows and precision-changing numeric tokens cannot enter totals', async () => {
  for (const edit of [
    { amount: 7 },
    { reportedAmount: -1 },
    { reportedAmount: undefined },
    { estimatedAmount: true },
    { price: 1000001 },
    { size: 0 },
    { price: 1.5 },
    { side: 'OTHER' },
    { condition: '0x03' },
    { token: '01' },
    { hash: 'bad' },
    { id: 'bad' },
    { mark: -1 },
    { payout: 2 },
    { ambiguous: true, observation: 1 },
    { sequence: 9 },
    { eventSlug: '#unsafe' },
  ])
    invalid(await pack([page([Object.assign(row(), edit)])]).replay())
  invalid(await pack([page([row(), row()])]).replay())
  const duplicate = observations([row(), row()])
  duplicate[1].observation = 1
  invalid(await pack([page(duplicate)]).replay())
  for (const token of ['500001.000000000001', '500001,"reportedAmount":500001', '500001.0']) {
    const copy = pack([terminal()], (p) =>
      JSON.stringify(p).replace('"reportedAmount":500001', '"reportedAmount":' + token),
    )
    invalid(await copy.replay())
  }
})
