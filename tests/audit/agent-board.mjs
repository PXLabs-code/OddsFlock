// Check the local release's actual conversion and competition ranks against the
// exact Olas response that was consumed. This is not a settlement reconstruction.
import assert from 'node:assert/strict'
import { registerHooks } from 'node:module'
import { setTimeout as wait } from 'node:timers/promises'

if (process.argv[2] !== '--live') throw Error('Use --live to query only the public Olas leaderboard')
registerHooks({
  resolve(id, context, next) {
    if (!id.startsWith('@/')) return next(id, context)
    return { shortCircuit: true, url: new URL('../../src/' + id.slice(2) + '.ts', import.meta.url).href }
  },
})
const { boardSnapshot, archivedBoard } = await import('@/features/leaderboard/snapshots')
const original = globalThis.fetch
const report = { start: new Date().toISOString(), requests: 0, windows: [] }
let raw
globalThis.fetch = async (input, init) => {
  const url = new URL(input)
  assert.equal(url.origin, 'https://predict.olas.network')
  assert.equal(url.pathname, '/api/leaderboard')
  assert.equal(init.method, 'GET')
  assert.equal(init.credentials, 'omit')
  assert.ok(++report.requests <= 4)
  await wait(1200)
  const response = await original(url, { ...init, redirect: 'error' })
  assert.equal(response.status, 200)
  raw = await response.clone().json()
  return response
}
for (const window of ['7d', '30d', '90d', '1y']) {
  raw = null
  const current = await boardSnapshot({}, 'agent', window)
  const board = current.value
  assert.ok(board && raw)
  assert.equal(raw.window, window)
  assert.equal(raw.agentType, 'polystrat')
  assert.equal(raw.rankBy, 'pnl')
  assert.equal(board.at, Date.parse(raw.updatedAt) / 1000)
  assert.equal(board.at, board.cutoff)
  assert.equal(board.sample, raw.agents.length)
  assert.equal(board.total, Number(raw.totalRanked))
  const expected = raw.agents.filter((x) => x.volume > 0)
  assert.equal(expected.length, board.rows.length)
  assert.equal(new Set(board.rows.map((x) => x.address)).size, expected.length)
  const pnl = expected.map((x) => x.pnl).sort((a, b) => b - a)
  const roi = expected.map((x) => x.roi).sort((a, b) => b - a)
  for (const r of board.rows) {
    const x = expected.find((a) => a.address.toLowerCase() === r.address)
    assert.ok(x)
    assert.deepEqual(
      [r.pnl, r.roi, r.cost, r.count, r.accuracy, r.rank, r.roiRank],
      [
        x.pnl,
        x.roi,
        x.volume,
        Number(x.trades),
        x.accuracy,
        pnl.indexOf(x.pnl) + 1,
        roi.indexOf(x.roi) + 1,
      ],
    )
  }
  const archive = await archivedBoard({}, 'agent', window, board.snapshot)
  assert.ok(JSON.stringify(archive) === JSON.stringify(board))
  report.windows.push({
    window,
    at: raw.updatedAt,
    sample: board.sample,
    total: board.total,
    matched: board.rows.length,
    archived: true,
    stale: current.stale,
  })
}
console.log(JSON.stringify({ ...report, end: new Date().toISOString() }))
