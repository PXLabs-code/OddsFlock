import assert from 'node:assert/strict'
import test from 'node:test'
import { openStore } from '../../scripts/vps.mjs'
import { account, activity, depth, intercept, page, strategy } from './fixtures.mjs'

// The same 100 plans are exercised under both advertised unattended cadences.
// No wall clock delays, real account or real feed. Each simulated owner has one source.
test('S8: active paper plans must keep up even after the first full rotation of the queue', async (t) => {
  const epoch = 1800000000
  let now = epoch
  t.mock.method(Date, 'now', () => now * 1000)
  const { tick } = await import('../../src/features/portfolio/account-api.ts')
  const periods = new Map()
  let pages = 0
  intercept(t, (url) => {
    if (url.hostname === 'clob.polymarket.com') return [depth()]
    if (url.pathname !== '/v2/activity') throw Error('Unexpected dependency')
    pages++
    const who = url.searchParams.get('user')
    const every = periods.get(who)
    const offset = Number(url.searchParams.get('cursor') ?? '0')
    const available = Math.floor((now - epoch) / every) - offset
    const rows = Array.from({ length: Math.min(100, available) }, (_, i) =>
      activity(who, epoch + (available - i) * every),
    )
    return page(rows, available > 100 ? String(offset + 100) : null)
  })

  async function scenario(cadence, duration, base) {
    const db = openStore(':memory:')
    now = epoch
    pages = 0
    try {
      for (let i = 0; i < 100; i++) {
        const p = strategy(i + base, epoch)
        periods.set(p.target.address, i % 2 ? 60 : 3600)
        const a = account(p)
        await db
          .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES(?,?,?,?,?)')
          .bind('owner' + i, 'sample' + i, epoch, JSON.stringify(a), epoch + 60)
          .all()
      }
      const history = []
      for (let elapsed = cadence; elapsed <= duration; elapsed += cadence) {
        now = epoch + elapsed
        await tick(db)
        if (elapsed % (10 * cadence) !== 0 && elapsed !== duration) continue
        const all = (
          await db.prepare('SELECT revision,portfolio,failures,lease FROM paper_accounts').all()
        ).results
        const plans = all.map((r) => JSON.parse(r.portfolio).plans[0])
        const fast = plans.filter((p) => periods.get(p.target.address) === 60)
        const slow = plans.filter((p) => periods.get(p.target.address) === 3600)
        const dense = fast.filter((p) => p.warning?.includes('成交过密')).length
        const maxLag = (list) => Math.max(...list.map((p) => now - p.checked))
        const last = {
          elapsed,
          dense,
          slowerWarnings: slow.filter((p) => p.warning).length,
          maxFastLag: maxLag(fast),
          maxSlowLag: maxLag(slow),
          failedRows: all.filter((r) => r.failures).length,
          stuckLeases: all.filter((r) => r.lease).length,
          minRevision: Math.min(...all.map((r) => r.revision)),
        }
        history.push(last)
        assert.equal(last.slowerWarnings, 0)
        assert.equal(last.failedRows, 0)
        assert.equal(last.stuckLeases, 0)
      }
      const batches = (await db.prepare('SELECT count(*) AS n FROM paper_history').first()).n
      assert.equal((await db.prepare('PRAGMA integrity_check').first()).integrity_check, 'ok')
      console.log('S8', { cadence, duration, pages, batches, first: history[0], last: history.at(-1) })
      return history.at(-1)
    } finally {
      db.close()
    }
  }

  const hourly = await scenario(3600, 72 * 3600, 500)
  const minutely = await scenario(60, 72 * 3600, 700)
  assert.equal(minutely.dense, 0)
  assert.ok(minutely.maxFastLag < 600 && minutely.maxSlowLag < 600)
  assert.equal(hourly.dense, 0, 'High-activity plans cannot resume within a 5-page replay budget')
})
