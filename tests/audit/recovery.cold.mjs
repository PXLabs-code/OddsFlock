// Synthetic upstream responses and a real Worker + temporary SQLite store.
// The replacement fetch has no fallback, including for an unexpected host.
import assert from 'node:assert/strict'
import { openStore } from '../../scripts/vps.mjs'
import { origin } from '../../scripts/public-acceptance/baseline.ts'
import { recover } from '../../scripts/public-acceptance/recovery.ts'
import { activity, history, page, user } from './fixtures.mjs'

export async function coldRecovery(baseline, site) {
  let worker
  const realNow = Date.now,
    disabledFetch = globalThis.fetch
  const DB = openStore(':memory:')
  let time = Date.parse('2026-12-29T04:06:00Z')
  const clock = {
    now: () => time,
    wait: async (ms) => {
      time += ms
    },
  }
  const feeds = new Map()
  let unexpected = 0,
    upstream = 0
  function data(url) {
    const { hostname, pathname, searchParams: q } = url
    const scope =
      hostname === 'predict.olas.network' ? 'agent/' + q.get('window') : 'wallet/' + q.get('time_period')
    const who = q.get('user')
    if (hostname === 'predict.olas.network' && pathname === '/api/leaderboard') {
      feeds.set(scope, (feeds.get(scope) ?? 0) + 1)
      return {
        updatedAt: new Date(time).toISOString(),
        agentType: 'polystrat',
        rankBy: 'pnl',
        window: q.get('window'),
        totalRanked: 1,
        agents: [
          {
            name: 'Fixture',
            address: user(31),
            rank: 1,
            pnl: 3,
            roi: 0.3,
            accuracy: null,
            volume: 10,
            trades: 1,
          },
        ],
      }
    }
    if (hostname === 'data-api.polymarket.com') {
      if (pathname === '/v2/leaderboard') {
        feeds.set(scope, (feeds.get(scope) ?? 0) + 1)
        return page(
          Array.from({ length: 7 }, (_, i) => ({ rank: i + 1, user_id: user(i + 1), pnl: 42 - i })),
        )
      }
      if (pathname === '/v2/positions') return page([])
      if (pathname === '/v2/activity') return page([activity(who, Number(q.get('end')))])
      if (pathname === '/v2/user-pnl') {
        const fidelity = q.get('fidelity'),
          interval = q.get('interval')
        const step = fidelity === '1d' ? 86400 : 3600
        const cutoff = Math.floor(time / 1000 / step) * step
        const days = { '1w': 1, '1m': 7, all: 30 }[interval]
        return history(
          who,
          [...(fidelity === '1d' ? [] : [[cutoff - days * 86400, 0]]), [cutoff, Number(BigInt(who))]],
          fidelity,
          interval,
        )
      }
    }
    unexpected++
    throw Error('Unexpected fixture request')
  }
  const send = async (req) => {
    const u = new URL(req.url)
    assert.equal(u.origin, origin)
    assert.equal(req.method, 'GET')
    const tasks = []
    const response = await worker.fetch(
      new Request(site + u.pathname + u.search, req),
      { DB },
      { waitUntil: (task) => tasks.push(task) },
    )
    await Promise.all(tasks)
    return response
  }
  try {
    Date.now = clock.now
    // PublicReads captures Date.now during module initialization.
    worker = (await import('../../dist/server/index.js?cold')).default
    globalThis.fetch = async (input) => {
      upstream++
      return Response.json(data(new URL(input)))
    }
    const rounds = []
    for (const [label, gap, change] of [
      ['empty', 0, 'FIRST_OBSERVED'],
      ['retained', 0, 'UNCHANGED'],
      ['two-hours-later', 7200000, 'UPDATED'],
    ]) {
      time += gap
      const before = upstream
      const report = await recover(baseline, send, 'refresh', clock)
      const steps = report.boards.map((b) => b.attempts)
      assert.equal(unexpected, 0)
      assert.equal(
        report.outcome,
        'PASS',
        JSON.stringify(
          report.boards.map(({ source, window, status, change }) => ({ source, window, status, change })),
        ),
      )
      assert.equal(report.ready, 8)
      assert.equal(report.newer, change === 'UPDATED' ? 8 : 0)
      assert(report.boards.every((b) => b.change === change))
      assert(
        report.after.boards.every(
          (b) => b.amount === (b.source === 'wallet' ? 7 : 1) && b.amount === b.rate,
        ),
      )
      assert.deepEqual(report.after.gaps, ['VERIFIED_COVERAGE'])
      assert.equal(report.eligibleToRelease, false)
      if (label === 'retained') assert.equal(upstream, before)
      else assert(steps.every((n) => n > 1))
      const row = await DB.prepare(
        "SELECT count(*) AS n FROM discovery_cache WHERE cache_key LIKE 'board:%' AND work='' AND lease=0 AND failures=0",
      ).first()
      assert.equal(row.n, 8)
      rounds.push({
        label,
        ready: report.ready,
        newer: report.newer,
        attempts: steps,
        syntheticReads: upstream - before,
      })
    }
    assert.equal(feeds.size, 8)
    assert([...feeds.values()].every((n) => n === 2))
    return rounds
  } finally {
    globalThis.fetch = disabledFetch
    Date.now = realNow
    DB.close()
  }
}
