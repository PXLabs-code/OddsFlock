import assert from 'node:assert/strict'
import test from 'node:test'
import { openStore } from '../../scripts/vps.mjs'
import { activity, history, intercept, page, user } from './fixtures.mjs'

test('R15: one unavailable candidate cannot mask the published time, stop valid peers forever or enter either ranking', async (t) => {
  const initial = 20000 * 86400
  let now = initial + 360
  t.mock.method(Date, 'now', () => now * 1000)
  const { discover } = await import('../../src/features/leaderboard/api.ts')
  const db = openStore(':memory:')
  t.after(() => db.close())
  let unavailable = false,
    failedCalls = 0
  intercept(t, (url) => {
    const who = url.searchParams.get('user')
    const cutoff = Math.floor(now / 3600) * 3600
    if (url.pathname === '/v2/leaderboard')
      return page(
        [1, 2].map((rank) => ({ rank, user_id: user(rank + 400), pnl: 1, user_name: 'Example ' + rank })),
      )
    if (url.pathname === '/v2/activity') return page([activity(who, cutoff - 10)])
    if (url.pathname === '/v2/positions') return page([])
    if (url.pathname === '/v2/user-pnl') {
      if (who === user(402) && unavailable) {
        failedCalls++
        return new Response(null, { status: 503 })
      }
      return history(who, [
        [cutoff - 86400, 0],
        [cutoff, who === user(402) ? 99 : cutoff === initial ? 12 : 15],
      ])
    }
  })
  async function get(id) {
    const response = await discover(
      new Request(
        'http://localhost/api/v4/discover/?source=wallet&action=board&window=day' +
          (id ? '&snapshot=' + id : ''),
        {
          headers: { 'X-OddsFlock': 'discover' },
        },
      ),
      { db },
    )
    assert.equal(response.status, 200)
    return { state: response.headers.get('x-cache-status'), ...(await response.json()) }
  }
  const first = await get()
  assert.equal(first.state, 'fresh')
  assert.equal(first.rows.length, 2)
  assert.equal(first.rows[1].pnl, 12)
  unavailable = true
  now += 3600
  for (const delay of [0, 4]) {
    now += delay
    const old = await get()
    assert.equal(old.state, 'stale')
    assert.equal(old.stale, true)
    assert.equal(old.snapshot, first.snapshot)
    assert.equal(old.cutoff, initial)
    assert.equal(old.rows[1].pnl, 12)
  }
  now += 13
  const partial = await get()
  assert.equal(failedCalls, 3)
  assert.equal(partial.state, 'stale')
  assert.equal(partial.partial, true)
  assert.equal(partial.cutoff, initial + 3600)
  assert.equal(partial.rows.length, 1)
  assert.equal(partial.rows[0].rank, 1)
  assert.equal(partial.rows[0].roiRank, 1)
  assert.equal(partial.rows[0].pnl, 15)
  assert.deepEqual(partial.excluded, { 读取未完成: 1 })
  unavailable = false
  now += 61
  const complete = await get()
  assert.equal(complete.state, 'fresh')
  assert.equal(complete.rows.length, 2)
  assert.deepEqual(complete.excluded, {})
  assert.equal(complete.rows[0].pnl, 99)
  assert.equal(complete.rows[1].pnl, 15)
  assert.equal((await get(partial.snapshot)).rows.length, 1)
  assert.equal((await get(first.snapshot)).rows[1].pnl, 12)
})
