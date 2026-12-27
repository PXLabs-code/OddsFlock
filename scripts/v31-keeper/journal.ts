import { randomUUID } from 'node:crypto'
import { closeSync, constants, lstatSync, mkdirSync, openSync, realpathSync } from 'node:fs'
import { isAbsolute, join, normalize } from 'node:path'
import { homedir } from 'node:os'
import { DatabaseSync } from 'node:sqlite'
import type { Address, Hash } from 'viem'
import type { V3Block } from '../../src/v3/types'
import type { Observation } from '../../src/v3/oracle'
import type { KeeperMarket } from '../../src/v31/keeper/status'
import { check, jobKey, jobsFor, maxTotal, unix, type Job, type Target } from './policy'

export type RecordTx = {
  job: string
  hash: Hash
  sender: Address
  nonce: number
  inputHash: Hash
  action: 'settle' | 'voidMarket'
  result: 'YES' | 'NO' | 'VOID'
  sourceMarketId: number
  proofHash: Hash
  priceE8: string
  gas: string
  maxFeePerGas: string
  maxPriorityFeePerGas: string
  plannedBlock: string
}

type Receipt = { status: 'confirmed' | 'failed'; block: string; blockHash: Hash; paid: string }
const leaseSeconds = 180
function privateDbPath(dir: string, create = true) {
  check(isAbsolute(dir) && normalize(dir) === dir, 'UNSAFE_STATE_PATH')
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 })
  const stat = lstatSync(dir)
  check(
    stat.isDirectory() &&
      stat.uid === process.getuid?.() &&
      !(stat.mode & 0o077) &&
      realpathSync(dir) === dir,
    'UNSAFE_STATE_PATH',
  )
  const file = join(dir, 'keeper.db')
  const fd = openSync(
    file,
    (create ? constants.O_CREAT | constants.O_RDWR : constants.O_RDONLY) | constants.O_NOFOLLOW,
    0o600,
  )
  closeSync(fd)
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    const entry = lstatSync(file + suffix, { throwIfNoEntry: false })
    check(
      !entry || (entry.isFile() && entry.uid === stat.uid && entry.nlink === 1 && !(entry.mode & 0o077)),
      'UNSAFE_JOURNAL',
    )
  }
  return file
}

export function statePath() {
  return process.env.PX_V31_KEEPER_STATE ?? join(homedir(), '.local', 'state', 'predictx', 'keeper-v31')
}

// SQLite read-only review can run alongside the executor. It takes no lease
// and emits only a bounded public projection of jobs selected by the operator.
export function review(dir: string, targets: readonly Target[]) {
  const db = new DatabaseSync(privateDbPath(dir, false), { readOnly: true })
  try {
    db.exec('PRAGMA query_only=ON; PRAGMA trusted_schema=OFF; BEGIN')
    const changes = db.prepare(
      'SELECT seq, tip, was, now FROM changes WHERE job=? ORDER BY seq LIMIT 100',
    )
    const tx = db.prepare('SELECT hash, outcome FROM attempts WHERE job=?')
    const alerts = db.prepare('SELECT at, code FROM alerts WHERE job=? ORDER BY rowid DESC LIMIT 10')
    const changesInPrice = db.prepare(
      'SELECT at, details FROM revisions WHERE job=? ORDER BY rowid DESC LIMIT 10',
    )
    return jobsFor(targets).map((job) => {
      const id = jobKey(job)
      const row = tx.get(id)
      return {
        job: id,
        series: job.target.slug,
        changes: changes.all(id).map((c) => ({
          seq: c.seq,
          block: JSON.parse(String(c.tip)),
          before: c.was ? JSON.parse(String(c.was)) : null,
          after: JSON.parse(String(c.now)),
        })),
        hash: row?.hash,
        receipt: row?.outcome ? JSON.parse(String(row.outcome)) : null,
        recentAlerts: alerts.all(id),
        revisions: changesInPrice.all(id).map((r) => ({ at: r.at, ...JSON.parse(String(r.details)) })),
      }
    })
  } finally {
    db.close()
  }
}

// One directory per operator on a local disk. All critical writes use
// BEGIN IMMEDIATE + synchronous FULL. The lease is a fencing token, not a
// reason to re-send an uncertain transaction after the owner disappears.
export class Journal {
  private readonly db: DatabaseSync
  private readonly owner = randomUUID()
  private closed = false
  constructor(
    readonly dir: string,
    private readonly clock = unix,
  ) {
    const db = (this.db = new DatabaseSync(privateDbPath(dir)))
    try {
      db.exec(`
        PRAGMA busy_timeout=5000;
        PRAGMA trusted_schema=OFF;
        PRAGMA journal_mode=WAL;
        PRAGMA synchronous=FULL;
        CREATE TABLE IF NOT EXISTS lease (id INTEGER PRIMARY KEY CHECK (id=1), owner TEXT NOT NULL, until INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS funding (job TEXT PRIMARY KEY, sender TEXT NOT NULL, at INTEGER NOT NULL) STRICT;
        CREATE TABLE IF NOT EXISTS attempts (
          job TEXT PRIMARY KEY, hash TEXT UNIQUE NOT NULL, sender TEXT NOT NULL,
          nonce INTEGER NOT NULL, details TEXT NOT NULL, created INTEGER NOT NULL,
          outcome TEXT, updated INTEGER, paid TEXT, UNIQUE (sender,nonce)
        ) STRICT;
        CREATE UNIQUE INDEX IF NOT EXISTS outstanding ON attempts((1)) WHERE outcome IS NULL;
        CREATE TABLE IF NOT EXISTS alerts (at INTEGER NOT NULL, code TEXT NOT NULL, job TEXT) STRICT;
        CREATE TABLE IF NOT EXISTS changes (seq INTEGER PRIMARY KEY, job TEXT NOT NULL, tip TEXT NOT NULL, was TEXT, now TEXT NOT NULL) STRICT;
        CREATE INDEX IF NOT EXISTS changes_by_job ON changes(job,seq);
        CREATE TABLE IF NOT EXISTS revisions (job TEXT NOT NULL, at INTEGER NOT NULL, details TEXT NOT NULL, UNIQUE(job,details)) STRICT;
        CREATE TABLE IF NOT EXISTS observations (domain TEXT PRIMARY KEY, proof TEXT NOT NULL, price TEXT NOT NULL) STRICT;
      `)
      const now = this.clock()
      const claim = db
        .prepare(
          'INSERT INTO lease VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET owner=excluded.owner,until=excluded.until WHERE lease.until <= ?',
        )
        .run(this.owner, now + leaseSeconds, now)
      check(claim.changes === 1, 'KEEPER_ACTIVE')
    } catch (error) {
      db.close()
      throw error
    }
  }
  close() {
    if (this.closed) return
    try {
      this.db.prepare('DELETE FROM lease WHERE owner=?').run(this.owner)
    } finally {
      this.db.close()
      this.closed = true
    }
  }
  stopped() {
    return !!lstatSync(join(this.dir, 'STOP'), { throwIfNoEntry: false })
  }
  guard() {
    check(!this.closed, 'LEASE_LOST')
    const now = this.clock()
    check(
      this.db
        .prepare('UPDATE lease SET until=? WHERE owner=? AND until>?')
        .run(now + leaseSeconds, this.owner, now).changes === 1,
      'LEASE_LOST',
    )
  }
  private atomic(write: () => void) {
    this.db.exec('BEGIN IMMEDIATE')
    try {
      this.guard()
      write()
      this.db.exec('COMMIT')
    } catch (error) {
      this.db.exec('ROLLBACK')
      throw error
    }
  }
  alert(code: string, job?: Job) {
    check(/^[A-Z][A-Z0-9_]{1,63}$/.test(code), 'INVALID_ALERT')
    this.atomic(() => {
      this.db
        .prepare('INSERT INTO alerts VALUES(?,?,?)')
        .run(this.clock(), code, job ? jobKey(job) : null)
    })
  }
  observe(target: Target, block: V3Block, markets: readonly KeeperMarket[]) {
    const changed: { job: string; from: string | null; to: string }[] = []
    this.atomic(() => {
      const get = this.db.prepare('SELECT tip,now FROM changes WHERE job=? ORDER BY seq DESC LIMIT 1')
      const add = this.db.prepare('INSERT INTO changes(job,tip,was,now) VALUES(?,?,?,?)')
      for (const m of markets) {
        const job = jobKey({ target, id: m.marketId })
        const old = get.get(job)
        const { state, result, sourceMarketId, priceE8, proofHash } = m
        const now = JSON.stringify({ state, result, sourceMarketId, priceE8, proofHash })
        if (old?.now === now) continue
        if (sourceMarketId) this.checkObservation(target, m.asset, m.closesAt, priceE8, proofHash)
        if (old) {
          const prev = JSON.parse(String(old.tip)) as V3Block
          check(BigInt(block.height) > BigInt(prev.height), 'NONMONOTONIC_STATE')
        }
        add.run(job, JSON.stringify(block), old?.now ?? null, now)
        changed.push({ job, from: old ? JSON.parse(String(old.now)).state : null, to: state })
      }
    })
    return changed
  }
  // A proof signs the oracle domain and candle, not a market contract.
  // Two independently deployed books with the same candle must agree.
  pin(target: Target, asset: string, closesAt: number, price: string, proof: Hash) {
    this.atomic(() => this.checkObservation(target, asset, closesAt, price, proof))
  }
  revision(job: Job, signed: Observation, external: Observation, targetE8: string) {
    const result = (price: string) => (BigInt(price) >= BigInt(targetE8) ? 'YES' : 'NO')
    const details = {
      signed,
      external,
      targetE8,
      original: result(signed.priceE8),
      latest: result(external.priceE8),
    }
    this.atomic(() => {
      this.db
        .prepare('INSERT OR IGNORE INTO revisions VALUES(?,?,?)')
        .run(jobKey(job), this.clock(), JSON.stringify(details))
    })
  }
  requirePinned(target: Target, asset: string, closesAt: number, price: string, proof: Hash) {
    const domain = [target.net.chainId, target.net.oracle.toLowerCase(), asset, closesAt].join(':')
    const old = this.db.prepare('SELECT proof,price FROM observations WHERE domain=?').get(domain)
    check(old?.proof === proof && old?.price === price, 'ORACLE_FORK')
  }
  private checkObservation(target: Target, asset: string, closesAt: number, price: string, proof: Hash) {
    const domain = [target.net.chainId, target.net.oracle.toLowerCase(), asset, closesAt].join(':')
    this.db.prepare('INSERT OR IGNORE INTO observations VALUES(?,?,?)').run(domain, proof, price)
    this.requirePinned(target, asset, closesAt, price, proof)
  }
  markFaucet(jobs: readonly Job[], sender: Address) {
    check(jobs.length, 'EMPTY_FUNDING_SCOPE')
    this.atomic(() => {
      const statement = this.db.prepare('INSERT OR IGNORE INTO funding VALUES(?,?,?)')
      for (const job of jobs) {
        check(statement.run(jobKey(job), sender, this.clock()).changes === 1, 'FAUCET_ALREADY_RESERVED')
      }
    })
  }
  pending(): RecordTx | undefined {
    const row = this.db.prepare('SELECT details FROM attempts WHERE outcome IS NULL').get()
    return row && (JSON.parse(String(row.details)) as RecordTx)
  }
  find(job: Job): { tx: RecordTx; receipt: Receipt | null } | undefined {
    const row = this.db.prepare('SELECT details,outcome FROM attempts WHERE job=?').get(jobKey(job))
    if (row)
      return {
        tx: JSON.parse(String(row.details)),
        receipt: row.outcome ? JSON.parse(String(row.outcome)) : null,
      }
  }
  spent(sender: Address) {
    return this.db
      .prepare('SELECT paid FROM attempts WHERE sender=? AND paid IS NOT NULL')
      .all(sender.toLowerCase())
      .reduce((sum, r) => sum + BigInt(String(r.paid)), 0n)
  }
  reserve(tx: RecordTx) {
    this.atomic(() => {
      check(!this.pending(), 'PENDING_TRANSACTION')
      const reserve = BigInt(tx.gas) * BigInt(tx.maxFeePerGas)
      check(reserve > 0n && this.spent(tx.sender) + reserve <= maxTotal, 'BUDGET_EXCEEDED')
      const result = this.db
        .prepare(
          'INSERT OR IGNORE INTO attempts(job,hash,sender,nonce,details,created) VALUES(?,?,?,?,?,?)',
        )
        .run(tx.job, tx.hash, tx.sender.toLowerCase(), tx.nonce, JSON.stringify(tx), this.clock())
      check(result.changes === 1, 'DUPLICATE_ATTEMPT')
    })
  }
  finish(tx: RecordTx, receipt: Receipt) {
    this.atomic(() => {
      check(
        BigInt(receipt.paid) >= 0n && BigInt(receipt.paid) <= BigInt(tx.gas) * BigInt(tx.maxFeePerGas),
        'INVALID_RECEIPT_COST',
      )
      const update = this.db
        .prepare(
          'UPDATE attempts SET outcome=?,paid=?,updated=? WHERE hash=? AND details=? AND outcome IS NULL',
        )
        .run(JSON.stringify(receipt), receipt.paid, this.clock(), tx.hash, JSON.stringify(tx))
      check(update.changes === 1, 'JOURNAL_CONFLICT')
    })
  }
}
