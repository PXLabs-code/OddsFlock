import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openEvidence, cohortSize } from '../../src/v4/evidence/store'
import { collectRound } from '../../src/v4/evidence/cohort'
import { PublicReads } from '../../src/v4/polymarket/source'
import { createPolymarket } from '../../src/v4/polymarket'
import { fixture, wallet } from './public-data.mjs'

const address = (i: number) => '0x' + (100000 + i).toString(16).padStart(40, '0')
const start = 1_790_000_000
const page = (offset = 0, count = 500) =>
  Array.from({ length: count }, (_, i) => ({
    user_id: address(i + offset),
    rank: i + 1,
    pnl: i === 1 ? null : i,
    user_name: 'never-save-this-profile',
  }))

function feed() {
  const state = { time: start, offset: 0, failure: false, bad: false, visits: [] as string[] }
  const reader = new PublicReads({
    now: () => state.time * 1000,
    fetcher: async (input, init) => {
      const url = new URL(String(input))
      assert.equal(init?.credentials, 'omit')
      assert.equal(url.origin, 'https://data-api.polymarket.com')
      if (url.pathname === '/v2/leaderboard') {
        assert.equal(url.searchParams.get('limit'), '1000')
        if (state.failure) throw Error('upstream unavailable')
        return Response.json({ data: page(state.offset, state.bad ? 499 : 500) })
      }
      assert.equal(url.pathname, '/v2/positions')
      const user = url.searchParams.get('user')!
      state.visits.push(user)
      return Response.json({
        data: [
          {
            proxy_wallet: user,
            token_id: '1',
            status: 'CLOSED',
            avg_price: 0.5,
            total_size: 2,
            realized_pnl: 0.1,
            last_event_at: state.time,
          },
        ],
        pagination: { next_cursor: null },
      })
    },
  })
  return { state, reader }
}

test('twenty rounds visit every original member once without survivor bias or zero filling', async (t) => {
  const db = openEvidence(':memory:')
  t.after(() => db.close())
  const { state, reader } = feed()
  for (let i = 0; i < 20; i++) {
    state.offset = i
    state.time = start + i * 3600
    const round = await collectRound(db, reader)
    assert.equal(round.seq, i)
    assert.equal(round.requests, 26)
    assert(round.decodedBytes > 1000)
    assert(round.peak <= 2)
    assert.equal(round.positionReads, 25)
    await assert.rejects(collectRound(db, reader), /ROUND_TOO_SOON/)
  }
  assert.equal(db.members().length, cohortSize)
  const fixed = db.fixed()!
  assert.equal(fixed.asOf, state.time)
  assert.equal(fixed.rows.length, cohortSize)
  assert.deepEqual(
    { ...fixed.rows[0] },
    {
      address: address(0),
      initialRank: 1,
      platformRank: null,
      pnlMicro: null,
      standing: 'not_seen',
    },
  )
  assert.deepEqual(
    { ...fixed.rows[19] },
    {
      address: address(19),
      initialRank: 20,
      platformRank: 1,
      pnlMicro: 0,
      standing: 'found',
    },
  )
  assert(!JSON.stringify(fixed).includes('never-save-this-profile'))
  assert.equal(new Set(state.visits).size, cohortSize)
  assert.deepEqual([...state.visits].sort(), db.members())
  const first = db.trail(address(0), 'week').samples
  assert.equal(first.length, 20)
  assert.equal(first[0].standing, 'not_seen')
  assert.equal(first[0].pnlMicro, null)
  assert.equal(first[0].state, 'not_sampled')
  assert.equal(first.at(-1)?.pnlMicro, 0)
  assert.equal(first.at(-1)?.roiBps, 1000)
  assert.equal(db.trail(address(1), 'week').samples.at(-1)?.standing, 'unranked')
  const report = db.report()
  assert.equal(report.distinct.sampled, 500)
  assert.equal(report.distinct.eligible, 500)
  assert.equal(report.rounds[19].notSeen, 19)
  assert(!JSON.stringify(report).includes('0x'))
})

test('an unavailable first round does not freeze the wrong cohort, later outages preserve all members', async (t) => {
  const db = openEvidence(':memory:')
  t.after(() => db.close())
  const { state, reader } = feed()
  state.bad = true
  await assert.rejects(collectRound(db, reader), /NO_INITIAL_COHORT/)
  assert.equal(db.members().length, 0)
  assert.equal(db.fixed(), null)
  state.time += 60
  state.bad = false
  await collectRound(db, reader)
  state.time += 3600
  state.failure = true
  await collectRound(db, reader)
  const report = db.report()
  assert.equal(report.rounds[1].unavailable, 500)
  assert.equal(report.rounds[1].positionReads, 0)
  assert.equal(report.rounds[1].notSeen, 0)
  assert.equal(db.trail(address(0), 'week').samples[0].standing, 'unavailable')
  assert.equal(report.rounds[1].returned, null)
  assert(db.fixed()!.rows.every((r) => r.standing === 'unavailable' && r.platformRank === null))
})

test('weekly directory makes one bounded read without pulling profiles, positions or non-public fields', async () => {
  const requests: string[] = []
  const api = createPolymarket({
    now: () => start * 1000,
    fetcher: async (input) => {
      requests.push(String(input))
      return fixture(String(input), start)
    },
  })
  const view = await api.weekly()
  assert.equal(view.asOf, start)
  assert.equal(view.rows.length, 45)
  assert.equal(view.rows[0].platformRank, 1)
  assert.equal(view.rows[0].pnlMicro, 9_012_345_670_000)
  assert.equal(view.rows[44].name, 'Demo Pilot 45')
  assert(!JSON.stringify(view).includes('never-return-to-browser'))
  assert.deepEqual((await api.weekly()).rows, view.rows)
  assert.equal(requests.length, 1)
  const request = new URL(requests[0])
  assert.equal(request.pathname, '/v2/leaderboard')
  assert.deepEqual(Object.fromEntries(request.searchParams), { time_period: 'week', limit: '500' })
})

test('study is atomic, refuses foreign files, and survives restart without storing usernames', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-study-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const other = join(dir, 'different.sqlite')
  const raw = new DatabaseSync(other)
  raw.exec('CREATE TABLE sentinel (id INTEGER);INSERT INTO sentinel(id) VALUES(123)')
  raw.close()
  const original = readFileSync(other)
  assert.throws(() => openEvidence(other), /UNSUPPORTED_EVIDENCE_SCHEMA/)
  assert.deepEqual(readFileSync(other), original)
  const path = join(dir, 'study.sqlite')
  let db = openEvidence(path)
  const { reader, state } = feed()
  await collectRound(db, reader)
  db.close()
  assert(!readFileSync(path).includes('never-save-this-profile'))
  db = openEvidence(path)
  t.after(() => db.close())
  const rows = db.members().map((a) => db.trail(a, 'week').samples[0])
  rows.at(-1)!.address = address(800)
  assert.throws(() => db.recordRound({ ...db.latest()!, seq: 1 }, rows))
  assert.equal(db.trail(address(0), 'week').samples.length, 1)
  assert.equal(db.latest()?.seq, 0)
  state.time += 3600
  await collectRound(db, reader)
  assert.equal(db.latest()?.seq, 1)
})

test('one public observation per UTC hour, no arbitrary pins, no viewer, registration metadata or intentions', async (t) => {
  const db = openEvidence(':memory:')
  t.after(() => db.close())
  const api = createPolymarket({
    now: () => start * 1000,
    fetcher: async (input) => fixture(String(input), start),
  })
  const view = await api.getBoard(
    {
      viewer: { id: 'demo-a', nextCreationAt: 0 },
      asOf: start,
      agents: [
        {
          polymarketAddress: wallet(5),
          creatorId: 'demo-b',
          id: 'registration-secret',
          name: 'private',
          description: 'hidden-profile',
          createdAt: 1,
          archivedAt: null,
          watchers: 1,
          watching: true,
          intentCount: 1,
          intentMicro: null,
          myIntentMicro: 9273833,
        },
      ],
    },
    'week',
    'poly-' + wallet(7),
  )
  assert.equal(db.recordBoard(view), 5)
  assert.equal(db.recordBoard(view), 0)
  assert.equal(db.trail(wallet(7), 'week').samples.length, 0)
  const history = db.trail(wallet(5), 'week')
  assert.equal(history.samples.length, 1)
  assert.equal(history.samples[0].roiBps, 1500)
  assert.doesNotMatch(
    JSON.stringify(history),
    /demo-|private|hidden-profile|registration-secret|9273833|intent|watch/,
  )
  assert.equal(db.trail(wallet(5), 'day').samples.length, 0)
  assert.equal(db.trail(wallet(4), 'week').samples[0].state, 'read_failed')
  assert.equal(db.trail(wallet(3), 'week').samples[0].state, 'unknown_cost')
  db.recordBoard({ ...view, agents: [], references: [], asOf: start + 35 * 86400 })
  assert.equal(db.trail(wallet(5), 'week').samples.length, 0)
})

test('a current listing cannot inherit pre-listing windows or keep claiming post-archive performance', async () => {
  const { windowRelation, summarizeTrail } = await import('../../src/v4/evidence/trail')
  const a = { reference: false, createdAt: start, archivedAt: start + 86400 }
  assert.equal(windowRelation({ period: 'day', asOf: start }, a), 'before')
  assert.equal(windowRelation({ period: 'day', asOf: start + 1 }, a), 'overlap')
  assert.equal(windowRelation({ period: 'day', asOf: start + 86400 }, a), 'during')
  assert.equal(windowRelation({ period: 'day', asOf: start + 86401 }, a), 'retired')
  assert.equal(windowRelation({ period: 'all', asOf: start + 86400 }, a), 'overlap')
  assert.equal(windowRelation({ period: 'week', asOf: start }, { ...a, reference: true }), 'address')
  assert.deepEqual(summarizeTrail([], a), { hours: 0, days: 0, within: 0, readable: 0, eligible: 0 })
})
