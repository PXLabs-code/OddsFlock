import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { TrailEntry } from '../../src/v4/evidence/model'
import { versionWindows } from '../../src/v5/reputation/periods'

const day = 86400
const start = 1_790_000_000
const release = (version: number, offset: number) =>
  ({
    version,
    publishedAt: start + offset,
    category: 'sports',
    method: 'manual',
    description: 'Example',
    changes: 'New',
  }) as const
const observation = (
  offset: number,
  period: TrailEntry['period'] = 'day',
  pnlMicro: number | null = 0,
  roiBps: number | null = null,
): TrailEntry => ({
  address: '0x' + '1'.repeat(40),
  period,
  asOf: start + offset,
  fetchedAt: start + offset,
  standing: pnlMicro === null ? 'unavailable' : 'found',
  pnlMicro,
  platformRank: null,
  state: roiBps === null ? 'unknown_cost' : 'ok',
  checked: 1,
  missingCost: roiBps === null ? 1 : 0,
  roiBps,
  costMicro: null,
  realizedMicro: null,
  winRateBps: null,
  source: 'directory',
  formula: 'local',
})
test('only whole observation windows qualify, with one owner per second and no credit across changes or after archive', () => {
  const history = {
    releases: [release(3, day * 2), release(2, day * 2), release(1, 0)],
    archivedAt: start + day * 4,
  }
  const samples = [
    observation(-day),
    observation(0),
    observation(day - 1),
    observation(day),
    observation(day * 2, 'day', 0, 0),
    observation(day * 2 + 1),
    observation(day * 3 - 1),
    observation(day * 3, 'day', null, null),
    observation(day * 4, 'day', -1, -5),
    observation(day * 4 + 1),
    observation(day * 3, 'week'),
    observation(day * 4, 'all'),
  ]
  const windows = versionWindows(history, samples)
  assert.deepEqual(
    windows.map((x) => [x.version, x.windows, x.pnl, x.roi, x.days]),
    [
      [3, 2, 1, 1, 2],
      [2, 0, 0, 0, 0],
      [1, 2, 2, 1, 2],
    ],
  )
  assert.equal(windows[0].latest, history.archivedAt)
  assert.equal(windows[1].earliest, null)
  assert.equal(windows[2].earliest, start + day)
  assert.equal(windows[2].latest, start + 2 * day)
  assert.deepEqual(versionWindows(history, samples.toReversed()), windows)
  assert.equal(versionWindows({ ...history, archivedAt: null }, samples)[0].windows, 3)
})
