// Isolated diagnostic of history read amplification. No client or upstream network access.
// Uses a single synthetic owner per case and always requests the same recent 150 entries.
import { createHash, randomBytes } from 'node:crypto'
import { readFileSync } from 'node:fs'
import assert from 'node:assert/strict'
import { openStore } from '../../scripts/vps.mjs'
import worker from '../../dist/server/index.js'
import { account, strategy } from './fixtures.mjs'
import { key } from '../../src/types/model.ts'

const origin = 'https://oddsflock.invalid'
assert.equal(JSON.parse(readFileSync('dist/release.json', 'utf8')).origin, origin)
assert.equal(process.argv[2], '--isolated')
globalThis.fetch = () => {
  throw Error('Unexpected upstream call')
}
async function run(lines) {
  const db = openStore(':memory:')
  try {
    const plan = strategy(11)
    const a = account(plan)
    const token = randomBytes(32).toString('hex')
    await db
      .prepare("INSERT INTO paper_accounts(owner,email_tag,created,portfolio) VALUES('test','test',1,?)")
      .bind(JSON.stringify(a))
      .all()
    await db
      .prepare("INSERT INTO paper_sessions VALUES(?,'test',?,'test',?)")
      .bind(createHash('sha256').update(token).digest('hex'), origin, Math.floor(Date.now() / 1000) + 600)
      .all()
    let total = 0
    const batches = 50
    for (let i = 0; i < batches; i++) {
      const at = 1700000000 + 60 * i
      const entries = Array.from({ length: lines }, () => ({
        at,
        target: key(plan.target),
        title: 'Example condition in a simulated market for history sizing',
        outcome: 'No',
        action: '跳过 · 市场投入上限',
        amount: 0,
        gain: 0,
        price: null,
      }))
      const json = JSON.stringify(entries)
      total += Buffer.byteLength(json)
      await db
        .prepare("INSERT INTO paper_history(owner,recorded,entries) VALUES('test',?,?)")
        .bind(at, json)
        .all()
    }
    const batch = db.batch.bind(db)
    let historyInputBytes, batchesRead
    db.batch = async (sql) => {
      const result = await batch(sql)
      const history = result.at(-1).results.filter((r) => typeof r.entries === 'string')
      batchesRead += history.length
      historyInputBytes += history.reduce((sum, r) => sum + Buffer.byteLength(r.entries), 0)
      return result
    }
    const query = () =>
      new Request(origin + '/api/paper/', {
        headers: { 'X-OddsFlock': 'account', cookie: '__Host-oddsflock=' + token },
      })
    const sample = []
    let bodyBytes
    for (let i = 0; i < 34; i++) {
      // Count all history reads per request, even if other SQL batches run.
      batchesRead = 0
      historyInputBytes = 0
      const start = performance.now()
      const res = await worker.fetch(query(), { DB: db })
      const body = await res.text()
      const elapsed = performance.now() - start
      assert.equal(res.status, 200)
      const data = JSON.parse(body)
      assert.equal(data.history.length, 150)
      assert.equal(data.history[0].at, 1700000000 + 60 * 49)
      assert.equal(batchesRead, Math.ceil(150 / lines))
      assert.equal(historyInputBytes, (total / batches) * batchesRead)
      if (i >= 4) sample.push(elapsed)
      bodyBytes = Buffer.byteLength(body)
    }
    sample.sort((a, b) => a - b)
    const percentile = (q) => +sample[Math.ceil(q * sample.length) - 1].toFixed(3)
    return {
      batches,
      linesPerBatch: lines,
      measured: sample.length,
      seededBytes: total,
      batchesRead,
      historyInputBytes,
      linesReturned: 150,
      responseBytes: bodyBytes,
      inputToOutputRows: (batchesRead * lines) / 150,
      p50ms: percentile(0.5),
      p95ms: percentile(0.95),
    }
  } finally {
    db.close()
  }
}
const results = []
for (const n of [3, 20, 100, 500]) results.push(await run(n))
console.log(JSON.stringify({ profile: 'state-cost', node: process.version, results }))
