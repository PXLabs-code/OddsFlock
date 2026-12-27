import { test } from 'node:test'
import assert from 'node:assert/strict'
import { PublicReads } from '../../src/v4/polymarket/source'
import { beginStudy, createStudy } from '../../src/v5/paper/study'

const start = 1_790_000_000
const address = (i: number) => '0x' + String(i).repeat(40)
const hex = (i: number) => '0x' + String(i).repeat(64)
function experiment() {
  const state = { now: start, fail: false, reads: 0 }
  const reader = new PublicReads({
    now: () => state.now * 1000,
    fetcher: async (url) => {
      state.reads++
      const { pathname, searchParams: q } = new URL(String(url))
      if (pathname === '/v2/leaderboard')
        return Response.json({
          data: Array.from({ length: 6 }, (_, i) => ({
            user_id: address(i + 1),
            rank: i + 1,
            pnl: 200 - i,
            user_name: 'do-not-save',
          })),
        })
      const user = q.get('user')
      if (state.fail && user === address(2)) throw Error('unavailable')
      const row = {
        token_id: '10',
        timestamp: start + 1,
        condition_id: hex(1),
        transaction_hash: hex(1),
        price: 0.25,
        size: 20,
        side: 'BUY',
        title: 'do-not-save',
        outcome: 'do-not-save',
      }
      const data = user
        ? Number(q.get('start')) === start + 1
          ? [{ ...row, proxy_wallet: user }]
          : []
        : [
            {
              ...row,
              timestamp: start + 69,
              proxy_wallet: address(9),
              transaction_hash: hex(2),
              price: 0.27,
            },
          ]
      return Response.json({ data, pagination: { next_cursor: null } })
    },
  })
  return { state, reader }
}

test('two scenarios replay identical hourly tapes from a fixed start; failures never become zero performance', async () => {
  const { state, reader } = experiment()
  const setup = await beginStudy(reader, 2)
  assert.equal(setup.sources.length, 5)
  assert(!JSON.stringify(setup).includes('do-not-save'))
  const study = createStudy(setup)
  await assert.rejects(study.observe(reader))
  assert.equal(state.reads, 1)
  state.now = study.eligibleAt()
  assert.equal(state.now, start + 3600 + 90)
  state.fail = true
  const wave = await study.observe(reader)
  assert(!JSON.stringify(wave).includes('do-not-save'))
  assert(!JSON.stringify(wave).includes(address(2)))
  assert.throws(() => study.include({ ...wave, started: start + 3600 }))
  assert.throws(() => study.include({ ...wave, ordinal: 2 }))
  assert.equal(study.report().completed, 0)
  study.include(wave)
  assert.throws(() => study.include(wave))
  const first = study.report()
  assert.equal(first.failedSlices, 1)
  assert.equal(first.scenarios[0].notCurrent, 1)
  assert.equal(first.scenarios[0].fills, 4)
  assert.equal(first.scenarios[0].unpriced, 4)
  assert.equal(first.scenarios[0].simulatedPnlMicro, null)
  assert.equal(first.scenarios[1].fills, 0)
  assert.equal(first.scenarios[1].skipped, 4)
  assert.equal(first.scenarios[1].simulatedPnlMicro, null)
  assert(!JSON.stringify(first).includes('0x'))
  const resumed = createStudy(structuredClone(setup))
  resumed.include(JSON.parse(JSON.stringify(wave)))
  assert.deepEqual(first, resumed.report())
  state.fail = false
  state.now = resumed.eligibleAt()
  const next = await resumed.observe(reader)
  resumed.include(next)
  const report = resumed.report()
  assert.equal(report.completed, 2)
  assert.equal(report.scenarios[0].signals, 5)
  assert.equal(report.scenarios[0].notCurrent, 1)
  assert.equal(report.scenarios[1].signals, 5)
  assert.equal(report.scenarios[1].notCurrent, 1)
  await assert.rejects(resumed.observe(reader))
})
