// Run explicitly in the no-network QA container. Use the actual VPS entry point,
// real minute interval and WAL file. All feeds and owners are synthetic.
import { fork } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { setTimeout as wait } from 'node:timers/promises'
import assert from 'node:assert/strict'
import { account, activity, depth, page, strategy } from './fixtures.mjs'

const origin = 'https://oddsflock.invalid'
const base = JSON.parse(readFileSync('dist/release.json', 'utf8'))
assert.equal(base.origin, origin, 'Use an isolated QA build')
const every = 600
const users = 100
const seconds = () => Math.floor(Date.now() / 1000)
const output = (data) => console.log('VPS_SOAK ' + JSON.stringify(data))

if (process.env.ODDSFLOCK_AUDIT_FEED === 'test') {
  assert.equal(process.env.WALLET_ORIGIN, origin)
  const first = Number(process.env.ODDSFLOCK_AUDIT_FIRST)
  let reads = 0,
    books = 0
  // Preload only in the disposable child process. Nothing can reach the network.
  globalThis.fetch = async (input, init) => {
    const u = new URL(input)
    if (
      u.origin === 'https://data-api.polymarket.com' &&
      u.pathname === '/v2/activity' &&
      init.method === 'GET'
    ) {
      reads++
      const who = u.searchParams.get('user')
      const start = Number(u.searchParams.get('start'))
      const end = Number(u.searchParams.get('end'))
      const offset = Number(u.searchParams.get('cursor') || 0)
      assert.ok(start >= first - 1 && start <= end && end <= seconds())
      const earliest = Math.max(0, Math.ceil((start - first) / every))
      const latest = Math.floor((end - first) / every) - offset
      const available = Math.max(0, latest - earliest + 1)
      const rows = Array.from({ length: Math.min(100, available) }, (_, i) =>
        activity(who, first + (latest - i) * every),
      )
      return Response.json(page(rows, available > 100 ? String(offset + 100) : null))
    }
    if (u.origin === 'https://clob.polymarket.com' && u.pathname === '/books' && init.method === 'POST') {
      books++
      if (books % 10 === 0) process.send({ reads, books, rss: process.memoryUsage().rss, at: Date.now() })
      return Response.json([depth()])
    }
    process.send({ unexpected: true })
    throw Error('Unexpected dependency')
  }
} else {
  const minutes = Number(process.argv[3])
  assert.ok(
    process.argv[2] === '--minutes' && Number.isInteger(minutes) && minutes > 0 && minutes <= 1380,
    'Use --minutes N for a bounded, opt-in run in QA',
  )
  assert.equal(process.env.WALLET_ORIGIN, origin)
  const { openStore } = await import('../../scripts/vps.mjs')
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-soak-'))
  const filename = join(dir, 'sample.sqlite')
  const first = seconds() - 10
  const seed = openStore(filename)
  try {
    for (let i = 1; i <= users; i++) {
      const p = strategy(1000 + i, first - 1)
      p.rules.value = 1
      const a = account(p)
      await seed
        .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES(?,?,?,?,?)')
        .bind('user' + i, 'tag' + i, first - 1, JSON.stringify(a), first - 1)
        .all()
    }
  } finally {
    seed.close()
  }
  const start = Date.now()
  const child = fork('scripts/vps.mjs', [], {
    execArgv: ['--import', 'tsx', '--import', import.meta.url],
    env: {
      PATH: process.env.PATH,
      PORT: '0',
      WALLET_ORIGIN: origin,
      ODDSFLOCK_DB: filename,
      ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/test/exec',
      ODDSFLOCK_MAIL_SECRET: randomBytes(32).toString('hex'),
      ODDSFLOCK_AUDIT_FEED: 'test',
      ODDSFLOCK_AUDIT_FIRST: String(first),
    },
    silent: true,
  })
  let messages = 0,
    unexpected = 0,
    stderr = 0,
    maxGapMs = 0,
    minRss = Infinity,
    maxRss = 0,
    last
  const done = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })))
  child.stderr.on('data', () => {
    stderr++
  })
  child.stdout.resume()
  child.on('message', (m) => {
    if (m.unexpected) {
      unexpected++
      return
    }
    if (last) maxGapMs = Math.max(maxGapMs, m.at - last.at)
    minRss = Math.min(minRss, m.rss)
    maxRss = Math.max(maxRss, m.rss)
    messages++
    last = m
  })
  const db = new DatabaseSync(filename, { readOnly: true })
  db.exec('PRAGMA busy_timeout=5000')
  const inspect = () => {
    db.exec('BEGIN')
    try {
      const data = db.prepare('SELECT owner,portfolio,revision,lease,failures FROM paper_accounts').all()
      const records = new Map(
        db
          .prepare('SELECT owner,sum(json_array_length(entries)) AS n FROM paper_history GROUP BY owner')
          .all()
          .map((row) => [row.owner, row.n]),
      )
      let mismatches = 0,
        failed = 0,
        leased = 0,
        maxLag = 0
      const rev = data.map((r) => r.revision)
      for (const row of data) {
        const a = JSON.parse(row.portfolio)
        const p = a.plans[0]
        const count = Math.max(0, Math.floor((p.checked - first) / every) + 1)
        if (
          a.cash !== (1000 - count) * 1e6 ||
          a.realized !== 0 ||
          (a.lots[0]?.shares ?? 0) !== count * 2e6 ||
          (a.lots[0]?.cost ?? 0) !== count * 1e6 ||
          (records.get(row.owner) ?? 0) !== count ||
          a.lots.length !== Number(count > 0)
        )
          mismatches++
        if (row.failures || p.warning) failed++
        if (row.lease > 0) leased++
        maxLag = Math.max(maxLag, seconds() - p.checked)
      }
      return {
        at: new Date().toISOString(),
        elapsedSec: Math.round((Date.now() - start) / 1000),
        messages,
        activityReads: last?.reads ?? 0,
        books: last?.books ?? 0,
        accounts: data.length,
        minRev: Math.min(...rev),
        maxRev: Math.max(...rev),
        commits: rev.reduce((a, b) => a + b, 0),
        history: [...records.values()].reduce((a, b) => a + b, 0),
        mismatches,
        failed,
        leased,
        maxLag,
        dbBytes: statSync(filename).size,
        walBytes: statSync(filename + '-wal', { throwIfNoEntry: false })?.size ?? 0,
        minRss,
        maxRss,
        rss: last?.rss ?? null,
        maxGapMs,
        unexpected,
        stderr,
      }
    } finally {
      db.exec('COMMIT')
    }
  }
  let worstLag = 0,
    checks = 0
  const end = start + minutes * 60000
  let publish = 0
  try {
    output({
      start: new Date(start).toISOString(),
      minutes,
      users,
      expectedEnd: new Date(end).toISOString(),
    })
    while (Date.now() < end) {
      await Promise.race([
        done,
        wait(Math.max(1, Math.min(checks ? 30000 : 4000, end - Date.now())), undefined, { ref: false }),
      ])
      assert.equal(child.exitCode, null, 'VPS process exited')
      assert.equal(child.signalCode, null)
      const x = inspect()
      checks++
      worstLag = Math.max(worstLag, x.maxLag)
      if (Date.now() >= publish) {
        output(x)
        publish = Date.now() + 3600000
      }
      assert.equal(unexpected, 0)
      assert.equal(x.accounts, users)
      assert.equal(x.failed, 0)
      assert.equal(x.mismatches, 0)
      assert.ok(x.elapsedSec < 90 || (last && Date.now() - last.at < 120000), 'Minute timer stopped')
    }
    // Finish between complete batches. Include a short grace interval for the last commit.
    await wait(2500)
    const x = inspect()
    output({ final: true, checks, worstLag, ...x })
    assert.ok(x.messages >= minutes - 1 && x.messages >= 1)
    assert.equal(x.commits, x.messages * 10)
    assert.equal(x.mismatches + x.leased + x.failed + x.unexpected, 0)
    assert.ok(x.maxRev - x.minRev <= 1)
    assert.ok(worstLag <= 660)
    assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
    assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
    output({ result: 'pass', integrity: 'ok', foreignKeyErrors: 0 })
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM')
    await done
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
}
