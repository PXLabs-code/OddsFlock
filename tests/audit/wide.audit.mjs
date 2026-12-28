import assert from 'node:assert/strict'
import test from 'node:test'
import { openStore } from '../../scripts/vps.mjs'
import { activity, history, intercept, page, user } from './fixtures.mjs'

test('1000 wallets publish independent profit immediately and checkpoint verified ROI', async (t) => {
  let now = 21000 * 86400 + 300
  const cutoff = now - 300
  t.mock.method(Date, 'now', () => now * 1000)
  const { boardSnapshot } = await import('../../src/features/leaderboard/snapshots.ts')
  const { validSnapshot, fingerprint } = await import('../../src/features/leaderboard/integrity.ts')
  const db = openStore(':memory:')
  t.after(() => db.close())
  let lists = 0
  intercept(t, (url) => {
    const q = url.searchParams
    const who = q.get('user')
    switch (url.pathname) {
      case '/v2/leaderboard':
        lists++
        assert.equal(q.get('limit'), '1000')
        return page(
          Array.from({ length: 1000 }, (_, i) => ({
            user_id: user(i + 1),
            rank: i + 1,
            pnl: 1000 - i,
          })),
        )
      case '/v2/activity':
        return page(who === user(1) ? [] : [activity(who, cutoff)])
      case '/v2/user-pnl':
        return history(who, [
          [cutoff - 86400, 0],
          [cutoff, Number(BigInt(who))],
        ])
      case '/v2/positions':
        return page([])
      default:
        throw Error('unexpected read')
    }
  })
  const read = () => boardSnapshot({ db }, 'wallet', 'day')
  let result = await read()
  assert.equal(result.value.sample, 1000)
  assert.equal(result.value.profitRows.length, 100)
  assert.equal(result.value.rows.length, 0)
  for (let n = 0; n < 20 && result.updating; n++) {
    now += 12
    result = await read()
    assert.ok(await validSnapshot(result.value, 'wallet', 'day'))
  }
  const board = result.value
  assert.equal(lists, 1)
  assert.ok(board.rows.length >= 100)
  assert.equal(board.profitRows[0].address, user(1))
  assert.equal(board.profitRows[0].roi, null)
  assert.ok(board.rows.every((r) => r.address !== user(1)))
  assert.ok(board.rows.some((r) => r.roiRank === 1 && r.pnl > 900))
  const { snapshot, ...body } = board
  assert.equal(snapshot, await fingerprint(body))
  const legacy = { ...body }
  delete legacy.profitRows
  const old = { ...legacy, snapshot: await fingerprint(legacy) }
  assert.ok(await validSnapshot(old, 'wallet', 'day'))
  await db
    .prepare("UPDATE discovery_cache SET payload=? WHERE cache_key='board:wallet:day'")
    .bind(JSON.stringify(old))
    .all()
  const migrated = await read()
  assert.equal(migrated.value.profitRows.length, 100)
  body.profitRows.reverse()
  assert.equal(
    await validSnapshot({ ...body, snapshot: await fingerprint(body) }, 'wallet', 'day'),
    false,
  )
})
