import assert from 'node:assert/strict'
import test from 'node:test'
import { fingerprint } from '@/features/leaderboard/integrity'
import type { Board, Row } from '@/types/model'
import { loadIncidentExcerpt } from '../../scripts/reconciliation/incident-fill-events'
import { inspectReferenceSeries } from '../../scripts/reconciliation/incident-references'
import { incident } from '../../scripts/reconciliation/xtx'

const sample = loadIncidentExcerpt().incident.monthly[0]
const target = JSON.parse(sample.excerpt) as Row
const address = (i: number) => '0x' + i.toString(16).padStart(40, '0')
const end = incident.end - (incident.end % 3600)
const counts = [0, 2, 13, 25, 36, 46, 57, 67, 77, 87, 97, 100]

async function fixture(change?: (board: Board, n: number) => void) {
  const files = new Map<string, Buffer>()
  const pins = []
  for (const [n, size] of counts.entries()) {
    const profitRows: Row[] = [{ ...target }]
    for (let i = 1; i < 100; i++) {
      profitRows.push({
        ...target,
        address: address(i),
        rank: i + 1,
        pnl: 100 - i,
        name: 'private-test-' + i,
      })
    }
    const rows = Array.from({ length: size }, (_, i): Row => {
      const pnl = 200 - i
      const proof = {
        start: end - 30 * 86400,
        cutoff: end,
        buyCount: 1,
        buyMicro: 1_000_000,
        verifiedPages: 1,
        openingMicro: 0,
        closingMicro: pnl * 1_000_000,
        pages: [{ count: 1, amount: 1_000_000, digest: '5'.repeat(64) }],
      }
      return {
        ...target,
        address: address(i + 94),
        rank: i + 1,
        roiRank: i + 1,
        name: 'another-test',
        pnl,
        roi: pnl,
        cost: 1,
        trend: [pnl],
        proof,
      }
    })
    const body: Board = {
      source: 'wallet',
      window: 'month',
      at: incident.end,
      formula: 'buys-v1',
      cutoff: end,
      profitRows,
      rows,
      sample: 1000,
      total: 1000,
      excluded: { 尚未核验: 1000 - size },
    }
    change?.(body, n)
    const snapshot = await fingerprint(body)
    const touched = incident.end + n * 2
    pins.push({ snapshot, touched, expires: touched + 604800 })
    files.set(
      snapshot,
      Buffer.from(JSON.stringify({ ...body, snapshot, stale: true, refreshing: false })),
    )
  }
  return { pins, files, read: (id: string) => files.get(id)! }
}

test('one amount list and twelve checkpoints remain distinct from the verified returns window', async () => {
  const { pins, read } = await fixture()
  const a = await inspectReferenceSeries(pins, read)
  assert.equal(a.rateStartExclusive, incident.start - 524)
  assert.equal(a.secondsFromRateEnd, 524)
  assert.equal(a.distinctAmountLists, 1)
  assert.equal(a.stableRateProofs, 100)
  assert.equal(a.targetReportedMicro, '4119329100436')
  assert.equal(a.targetReportedCost, null)
  assert.equal(a.targetReportedROI, null)
  assert.equal(a.targetEverOnRateBoard, false)
  assert.deepEqual(
    a.reports.map((r) => r.rateRows),
    counts,
  )
  assert.equal(a.reports.at(-1)?.shared, 6)
  assert.equal(a.reports.at(-1)?.equalPnl, 0)
  assert.doesNotMatch(JSON.stringify(a), /private-test|another-test|0xad5353/)
})

test('rejects missing or reordered pins and damaged archived bytes, including duplicate JSON members', async () => {
  const { pins, read } = await fixture()
  await assert.rejects(inspectReferenceSeries(pins.slice(1), read), /ARCHIVE_INDEX/)
  await assert.rejects(inspectReferenceSeries([...pins].reverse(), read), /ARCHIVE_INDEX/)
  await assert.rejects(inspectReferenceSeries([pins[1], ...pins.slice(1)], read), /ARCHIVE_INDEX/)
  await assert.rejects(
    inspectReferenceSeries(pins, () => read(pins[1].snapshot)),
    /ARCHIVE_MISMATCH/,
  )
  await assert.rejects(
    inspectReferenceSeries(pins, (id) =>
      Buffer.from(read(id).toString().replace('{"source"', '{"source":"agent","source"')),
    ),
    /ARCHIVE_WIRE/,
  )
  await assert.rejects(
    inspectReferenceSeries(pins, (id) =>
      Buffer.from(read(id).toString().replace('"stale":true', '"stale":false')),
    ),
    /ARCHIVE_MISMATCH/,
  )
})

test('a self-consistent hash cannot merge separate cohorts, withdraw a proof or invent incident costs', async () => {
  for (const [change, reason] of [
    [
      (b: Board) => {
        b.profitRows![0].pnl! += 1
      },
      'TARGET_MISMATCH',
    ],
    [
      (b: Board) => {
        b.profitRows![1].name = 'other'
      },
      'AMOUNT_DRIFT',
    ],
    [
      (b: Board) => {
        b.rows[0].address = address(600)
      },
      'PROOF_REMOVED',
    ],
    [
      (b: Board) => {
        b.rows[0].proof!.pages[0].digest = '1'.repeat(64)
      },
      'PROOF_CHANGED',
    ],
    [
      (b: Board) => {
        b.profitRows![0].cost = 10
      },
      'ARCHIVE_MISMATCH',
    ],
    [
      (b: Board) => {
        b.at++
      },
      'ARCHIVE_MISMATCH',
    ],
    [
      (b: Board) => {
        b.rows.pop()
        b.excluded!['尚未核验']++
      },
      'LAST_CHECKPOINT',
    ],
  ] as const) {
    const { pins, read } = await fixture((b, n) => {
      if (n === 11) change(b)
    })
    await assert.rejects(inspectReferenceSeries(pins, read), new RegExp(reason))
  }
})
