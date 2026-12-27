import type { WeeklyRow, WeeklySample } from './model'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { addressOf, check } from '../polymarket/fields'
import type { Period, Snapshot } from '../types'
import { fromDirectory, type Observation, type Round, type Trail, type TrailEntry } from './model'

type RoundQuality = Record<
  | 'seq'
  | 'total'
  | 'found'
  | 'stillTop'
  | 'notSeen'
  | 'unavailable'
  | 'inspected'
  | 'eligible'
  | 'missingCost'
  | 'pageLimit'
  | 'readFailed'
  | 'invalid'
  | 'empty',
  number
>
const appId = 0x4f464556
export const cohortSize = 500
const historyHours = 35 * 24
function defaultPath() {
  const registry = process.env.ODDSFLOCK_LAB_DB
  return (
    process.env.ODDSFLOCK_EVIDENCE_DB ||
    (registry
      ? registry === ':memory:'
        ? registry
        : registry + '.evidence.sqlite'
      : join(process.cwd(), '.px-lab', 'oddsflock-evidence.sqlite'))
  )
}

function atomic<T>(db: DatabaseSync, work: () => T, write = true) {
  db.exec(write ? 'BEGIN IMMEDIATE' : 'BEGIN')
  try {
    const result = work()
    db.exec('COMMIT')
    return result
  } catch (error) {
    db.exec('ROLLBACK')
    throw error
  }
}

function connect(path: string) {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const db = new DatabaseSync(path)
  try {
    db.exec('PRAGMA busy_timeout=1000;PRAGMA foreign_keys=ON;PRAGMA trusted_schema=OFF')
    atomic(db, () => {
      const row = db
        .prepare(
          `SELECT (SELECT application_id FROM pragma_application_id) id, (SELECT user_version FROM pragma_user_version) version, count(*) objects FROM sqlite_schema`,
        )
        .get()!
      if (row.id === appId && row.version === 1) return
      if (row.id !== 0 || row.version !== 0 || row.objects !== 0)
        throw Error('UNSUPPORTED_EVIDENCE_SCHEMA')
      db.exec(readFileSync(join(process.cwd(), 'src/v4/evidence/schema.sql'), 'utf8'))
    })
    return db
  } catch (error) {
    db.close()
    throw error
  }
}

const columns =
  'address,period,asOf,fetchedAt,standing,pnlMicro,platformRank,state,roiBps,checked,missingCost,realizedMicro,costMicro,winRateBps'
export function openEvidence(path = defaultPath()) {
  const db = connect(path)
  const insert = db.prepare(
    `INSERT INTO observations(source,slot,${columns}) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(source,slot,address,period) DO NOTHING`,
  )
  function append(source: 'cohort' | 'directory', slot: number, row: Observation) {
    // Do not serialize a whole board, user profile or upstream payload.
    return insert.run(
      source,
      slot,
      addressOf(row.address),
      row.period,
      row.asOf,
      row.fetchedAt,
      row.standing,
      row.pnlMicro,
      row.platformRank,
      row.state,
      row.roiBps,
      row.checked,
      row.missingCost,
      row.realizedMicro,
      row.costMicro,
      row.winRateBps,
    ).changes
  }
  function members() {
    return db
      .prepare('SELECT address FROM members ORDER BY initialOrder')
      .all()
      .map((row) => addressOf(row.address))
  }
  function latest() {
    const row = db.prepare('SELECT * FROM rounds ORDER BY seq DESC LIMIT 1').get()
    return row as Round | undefined
  }
  return {
    members,
    latest,
    recordBoard(board: Snapshot) {
      return atomic(db, () => {
        const current = Math.floor(board.asOf / 3600)
        db.prepare("DELETE FROM observations WHERE source='directory' AND slot<=?").run(
          current - historyHours,
        )
        let count = 0
        const seen = new Set<string>()
        // Exclude arbitrary pinned addresses, viewers, and archived strategies.
        for (const a of [...board.references, ...board.agents]) {
          if (a.archivedAt !== null || seen.has(a.polymarketAddress)) continue
          seen.add(a.polymarketAddress)
          const row = fromDirectory(a, board.period, board.asOf)
          count += Number(append('directory', Math.floor(row.asOf / 3600), row))
        }
        return count
      })
    },
    recordRound(round: Round, rows: readonly Observation[]) {
      atomic(db, () => {
        const previous = latest()
        check(round.seq === (previous?.seq ?? -1) + 1 && round.started >= (previous?.finished ?? 0))
        check(rows.length === cohortSize)
        if (!previous) {
          check(round.returned !== null && round.returned >= cohortSize)
          const put = db.prepare('INSERT INTO members(address,initialOrder) VALUES(?,?)')
          rows.forEach((row, i) => put.run(addressOf(row.address), i + 1))
        }
        const expected = members()
        for (const [i, row] of rows.entries()) {
          check(expected[i] === row.address && row.period === 'week' && row.asOf === round.started)
          check(append('cohort', round.seq, row) === 1)
        }
        db.prepare(
          'INSERT INTO rounds(seq,started,finished,returned,requests,positionReads,failures,throttled,peak,decodedBytes) VALUES(?,?,?,?,?,?,?,?,?,?)',
        ).run(
          round.seq,
          round.started,
          round.finished,
          round.returned,
          round.requests,
          round.positionReads,
          round.failures,
          round.throttled,
          round.peak,
          round.decodedBytes,
        )
      })
    },
    trail(address: string, period: Period): Trail {
      const user = addressOf(address)
      const samples = db
        .prepare(
          `SELECT source,formula,${columns} FROM (
        SELECT *, row_number() OVER(PARTITION BY asOf/3600 ORDER BY source='directory' DESC, asOf DESC) AS sequence
        FROM observations WHERE address=? AND period=?
      ) WHERE sequence=1 ORDER BY asOf DESC LIMIT 48`,
        )
        .all(user, period) as TrailEntry[]
      return { address: user, period, samples }
    },
    fixed(): WeeklySample | null {
      return atomic(
        db,
        () => {
          const round = latest()
          if (!round) return null
          const rows = db
            .prepare(
              `SELECT m.address,first.platformRank initialRank, recent.platformRank,recent.pnlMicro,recent.standing FROM members m
          JOIN observations first ON first.source='cohort' AND first.address=m.address AND first.slot=0
          JOIN observations recent ON recent.source='cohort' AND recent.address=m.address AND recent.slot=?
          ORDER BY m.initialOrder`,
            )
            .all(round.seq) as WeeklyRow[]
          check(rows.length === cohortSize)
          return { asOf: round.started, rows }
        },
        false,
      )
    },
    report() {
      return atomic(
        db,
        () => {
          const rounds = db.prepare('SELECT * FROM rounds ORDER BY seq').all() as Round[]
          const quality = db
            .prepare(
              `SELECT slot seq, count(*) AS total,
        count(*) FILTER(WHERE standing='found') AS found,
        count(*) FILTER(WHERE platformRank<=500) AS stillTop,
        count(*) FILTER(WHERE standing='not_seen') AS notSeen,
        count(*) FILTER(WHERE standing='unavailable') AS unavailable,
        count(*) FILTER(WHERE state!='not_sampled') AS inspected,
        count(*) FILTER(WHERE state='ok') AS eligible,
        count(*) FILTER(WHERE state IN ('unknown_cost','cost_gap')) AS missingCost,
        count(*) FILTER(WHERE state='page_limit') AS pageLimit,
        count(*) FILTER(WHERE state='read_failed') AS readFailed,
        count(*) FILTER(WHERE state='invalid') AS invalid,
        count(*) FILTER(WHERE state='empty') AS empty
        FROM observations WHERE source='cohort' GROUP BY slot ORDER BY slot`,
            )
            .all() as RoundQuality[]
          const distinct = db
            .prepare(
              "SELECT count(DISTINCT address) sampled, count(DISTINCT address) FILTER(WHERE state='ok') eligible FROM observations WHERE source='cohort' AND state!='not_sampled'",
            )
            .get()!
          return { distinct, rounds: rounds.map((row, i) => ({ ...row, ...quality[i] })) }
        },
        false,
      )
    },
    close: () => db.close(),
  }
}

export type EvidenceStore = ReturnType<typeof openEvidence>
