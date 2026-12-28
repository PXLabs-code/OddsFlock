import assert from 'node:assert/strict'
import test from 'node:test'
import { createHash } from 'node:crypto'
import { openStore } from '../../scripts/vps.mjs'
import { activity, history, intercept, page, position, user } from './fixtures.mjs'

test('R14: all 21 candidates in four periods, same-cutoff ranking, exclusions and archived replay after one day', async (t) => {
  let now = 20000 * 86400 + 7200 + 300
  t.mock.method(Date, 'now', () => now * 1000)
  const { discover } = await import('../../src/features/leaderboard/api.ts')
  const { validSnapshot } = await import('../../src/features/leaderboard/integrity.ts')
  const db = openStore(':memory:')
  t.after(() => db.close())
  let active
  let calls = 0
  const queries = []
  const owners = Array.from({ length: 21 }, (_, i) => user(i + 1))
  intercept(t, (url) => {
    const { cutoff, start, period, interval, fidelity } = active
    const q = url.searchParams
    queries.push({
      path: url.pathname,
      user: q.get('user'),
      side: q.get('side'),
      end: q.get('end'),
      start: q.get('start'),
    })
    calls++
    const address = q.get('user')
    const i = owners.indexOf(address) + 1
    switch (url.pathname) {
      case '/v2/leaderboard':
        if (q.get('limit') !== '1000' || q.get('time_period') !== period) throw Error('unexpected sample')
        return page(
          owners.map((user_id, j) => ({
            user_id,
            rank: j + 1,
            pnl: 9999 - j,
            user_name: 'Synthetic ' + j,
          })),
        )
      case '/v2/positions':
        return page(
          q.get('status') === 'OPEN'
            ? []
            : [
                {
                  ...position(address, cutoff - 60),
                  avg_price: 0.15,
                  total_size: 9999999,
                  realized_pnl: i % 2 ? 3 : -1,
                },
              ],
        )
      case '/v2/user-pnl':
        return history(
          address,
          [
            ...(start ? [[start, 3, -1]] : []),
            [cutoff, (start ? 2 : 0) + Math.floor(i / 2) - 4],
            [cutoff + 3600, 1e6],
          ],
          fidelity,
          interval,
        )
      case '/v2/activity': {
        const first = { ...activity(address, cutoff), usdc_size: i + 0.000001 }
        const second = { ...activity(address, start + 1), usdc_size: 2.123456 }
        if (i === 17) return page([])
        if (i === 18) return page([{ ...first, usdc_size: null }])
        if (i === 19) return page([first, first])
        if (i === 20) return page([q.get('cursor') ? second : first], 'a')
        if (i === 21) return page([{ ...first, timestamp: cutoff + 1 }])
        const asc = q.get('sort_direction') === 'ASC'
        return q.get('cursor') ? page([asc ? first : second]) : page([asc ? second : first], 'b')
      }
    }
  })
  const request = (p, id) =>
    discover(
      new Request(
        'http://localhost/api/v4/discover/?action=board&source=wallet&window=' +
          p +
          (id ? '&snapshot=' + id : ''),
        {
          headers: { 'x-oddsflock': 'discover' },
        },
      ),
      { db },
    )
  const results = []
  for (const [period, days, interval] of [
    ['day', 1, '1w'],
    ['week', 7, '1m'],
    ['month', 30, 'all'],
    ['all', null, 'all'],
  ]) {
    const step = days ? 3600 : 86400
    const cutoff = Math.floor(now / step) * step
    const start = days ? cutoff - 86400 * days : 0
    active = { period, start, cutoff, interval, fidelity: days ? '1h' : '1d' }
    queries.length = 0
    let reply
    for (let batch = 0; batch < 7; batch++) {
      reply = await request(period)
      assert.equal(reply.status, batch === 6 ? 200 : 202)
    }
    assert.equal(reply.headers.get('x-cache-status'), 'fresh')
    const b = await reply.json()
    assert.equal(b.sample, 21)
    assert.equal(b.rows.length, 16)
    assert.equal(b.cutoff, cutoff)
    assert.equal(await validSnapshot(b, 'wallet', period), true)
    assert.deepEqual(b.excluded, {
      期内无买入: 1,
      买入金额缺失: 1,
      成交标识重复: 1,
      成交分页重复: 1,
      成交时段异常: 1,
    })
    const expected = owners
      .slice(0, 16)
      .map((address, j) => ({ address, pnl: Math.floor((j + 1) / 2) - 4, cost: (j + 1) * 1e6 + 2123457 }))
    for (const row of b.rows) {
      const { pnl, cost } = expected.find((x) => x.address === row.address)
      assert.equal(row.pnl, pnl)
      assert.equal(row.cost, cost / 1e6)
      assert.equal(row.roi, (pnl * 1e6) / cost)
      assert.equal(row.proof.buyCount, 2)
      assert.equal(row.proof.pages.length, 2)
      assert.equal(row.proof.verifiedPages, 2)
      assert.equal(row.proof.start, start)
      assert.equal(row.rank, 1 + expected.filter((x) => x.pnl > pnl).length)
      assert.equal(
        row.roiRank,
        1 + expected.filter((x) => BigInt(x.pnl) * BigInt(cost) > BigInt(pnl) * BigInt(x.cost)).length,
      )
    }
    const activityQueries = queries.filter((q) => q.path === '/v2/activity')
    assert.ok(
      activityQueries.every((q) => q.side === 'BUY' && +q.start === start + 1 && +q.end === cutoff),
    )
    assert.equal(new Set(activityQueries.map((q) => q.user)).size, 21)
    assert.equal(queries.filter((q) => q.path === '/v2/user-pnl').length, 16)
    for (const change of [
      (c) => c.rows[0].rank++,
      (c) => c.rows[0].proof.buyMicro++,
      (c) => c.rows[0].proof.pages.pop(),
      (c) => (c.rows[0].address = c.rows[1].address),
      (c) => c.sample--,
      (c) => c.rows[0].roiRank++,
      (c) => c.cutoff--,
    ]) {
      const { stale, refreshing, snapshot, ...body } = structuredClone(b)
      change(body)
      const bad = {
        ...body,
        stale,
        refreshing,
        snapshot: createHash('sha256').update(JSON.stringify(body)).digest('hex'),
      }
      assert.notEqual(bad.snapshot, snapshot)
      assert.equal(await validSnapshot(bad, 'wallet', period), false)
    }
    results.push(b)
    now += 70
  }
  const reads = calls
  const preload = async () =>
    (
      await discover(
        new Request('http://localhost/api/v4/discover/?action=preload', {
          headers: { 'x-oddsflock': 'discover' },
        }),
        { db },
      )
    ).json()
  const warmed = await preload()
  assert.deepEqual(warmed.map((b) => b.snapshot).sort(), results.map((b) => b.snapshot).sort())
  await db.prepare("UPDATE discovery_cache SET payload='{}' WHERE cache_key='board:wallet:day'").all()
  assert.equal((await preload()).length, 3)
  now += 86400
  assert.deepEqual(await preload(), [])
  for (const b of results) {
    const reply = await request(b.window, b.snapshot)
    assert.equal(reply.status, 200)
    assert.equal(reply.headers.get('x-cache-status'), 'archived')
    assert.deepEqual(await reply.json(), { ...b, stale: true })
  }
  assert.equal(calls, reads)
  console.log('R14', { processed: 84, eligible: 64, excluded: 20, archived: 4, malformed: 28 })
})
