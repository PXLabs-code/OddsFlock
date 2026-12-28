// A fixed tape with two different transaction IDs. Vary only scan boundaries.
// The quote and inventory do not change across scans. This process never uses the network.
import assert from 'node:assert/strict'
import { openStore } from '../../scripts/vps.mjs'
import { account, activity, depth, hash, page, strategy } from './fixtures.mjs'

if (!process.argv.includes('--isolated')) throw Error('Run only in an offline QA container')
const gaps = [1, 60, 89, 90, 91]
const intervals = [0, 60, 120, 239, 240, 241, 600, 3600, 36000]
let clock = 1800000000
let tape = []
let owner
let total = 0
let incorrect = 0
const results = []
Date.now = () => clock * 1000
globalThis.fetch = async (input) => {
  const url = new URL(input)
  const visible = tape.filter((at) => at <= clock).reverse()
  if (url.hostname === 'clob.polymarket.com') return Response.json([depth()])
  if (url.hostname === 'data-api.polymarket.com' && url.pathname === '/v2/activity') {
    assert.equal(url.searchParams.get('user'), owner)
    return Response.json(page(visible.map((at) => activity(owner, at))))
  }
  if (url.hostname === 'subgraph.autonolas.tech')
    return Response.json({
      data: {
        bets: visible.map((at) => ({
          id: hash(at) + '_1',
          bettorId: owner,
          questionId: hash(1),
          blockTimestamp: String(at),
          amount: '10000000',
          shares: '20000000',
          isBuy: true,
          outcomeIndex: '0',
          transactionHash: hash(at),
          question: { metadata: { title: 'Test' }, resolution: null },
        })),
      },
    })
  if (url.hostname === 'gamma-api.polymarket.com')
    return Response.json([
      {
        clobTokenIds: '["1","2"]',
        conditionId: hash(1),
        outcomePrices: '["0.5","0.5"]',
        closed: false,
      },
    ])
  throw Error('Unexpected dependency')
}

const { tick } = await import('../../src/features/portfolio/account-api.ts')
async function scenario(source, mode, interval, gap) {
  const db = openStore(':memory:')
  try {
    const at = clock + 600
    tape = [at, at + gap]
    const p = strategy(++total, at - 60)
    p.target.source = source
    owner = p.target.address
    Object.assign(p.rules, { mode, value: mode === 'fixed' ? 25 : 50, cap: mode === 'fixed' ? 25 : 6 })
    await db
      .prepare('INSERT INTO paper_accounts(owner,email_tag,created,portfolio,due) VALUES(?,?,?,?,?)')
      .bind('owner', 'synthetic', p.since, JSON.stringify(account(p)), at)
      .all()
    // interval=0 means both fills become visible before the very first scan.
    // With a 60s scan period there can be one intermediate scan between trades.
    const scans = interval ? 1 + Math.ceil(gap / interval) : 1
    for (let n = 0; n < scans; n++) {
      clock = at + (interval ? n * interval : 3600)
      await tick(db)
    }
    const row = await db.prepare('SELECT revision,failures,lease,portfolio FROM paper_accounts').first()
    const a = JSON.parse(row.portfolio)
    assert.deepEqual([row.revision, row.failures, row.lease], [scans, 0, 0])
    assert.equal(a.plans[0].checked, clock)
    assert.equal(a.plans[0].warning, undefined)
    assert.equal(a.lots.length, 1)
    const amount = a.capital - a.cash
    assert.equal(a.lots[0].cost, amount)
    assert.equal(a.lots[0].shares, amount * 2)
    const history = (await db.prepare('SELECT entries FROM paper_history').all()).results
    const lines = history.flatMap((r) => JSON.parse(r.entries))
    assert.ok(lines.every((r) => r.action === '跟随买入'))
    assert.equal(
      lines.reduce((sum, r) => sum + r.amount, 0),
      amount,
    )
    return amount / 1e6
  } finally {
    db.close()
  }
}

for (const source of ['wallet', 'agent']) {
  for (const mode of ['fixed', 'ratio']) {
    // Two $10 source trades. Same burst means $25 once or $5 + $1 under a $6 cap.
    const expected = gaps.map((gap) => (mode === 'fixed' ? (gap <= 90 ? 25 : 50) : gap <= 90 ? 6 : 10))
    const actual = []
    for (const interval of intervals) {
      const costs = []
      for (const gap of gaps) costs.push(await scenario(source, mode, interval, gap))
      incorrect += costs.filter((cost, i) => cost !== expected[i]).length
      actual.push(costs)
    }
    results.push({ source, mode, expected, actual })
  }
}
console.log('CADENCE ' + JSON.stringify({ gaps, intervals, total, incorrect, results }))
assert.equal(incorrect, 0, 'Changing the scan interval must not change the 90-second buy rule')
