import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test, type TestContext } from 'node:test'
import { canonical } from '@/features/reconciliation/amount'
import { type RpcReceipt, word } from '@/features/reconciliation/polygon'
import { tapeAfter, ticket } from '@/features/reconciliation/signals'
import { Archive } from '../../scripts/reconciliation/archive'
import { balances, matchesFilter, walletFilters } from '../../scripts/reconciliation/chain'
import { activityParams } from '../../scripts/reconciliation/markets'
import {
  inspectOrderMaterials,
  prepareOrderBundle,
  stageReviewedOrders,
  type OrderMaterials,
} from '../../scripts/reconciliation/order-bundle'
import { recordReview } from '../../scripts/reconciliation/review'
import { completedOrderMaterials, type OrderJobs } from '../../scripts/reconciliation/order-jobs'
import { orderReadiness } from '../../scripts/reconciliation/order-readiness'
import { digest } from '../../scripts/reconciliation/pages'
import { type Plan, planId } from '../../scripts/reconciliation/jobs'
import { latestStaged } from '../../scripts/reconciliation/staging'
import { fixture } from './reconciliation-bundle'
import { begin, end, id, micro } from './reconciliation-fixture'

const before = end + 3
const after = end + 5
const rationale = 'Independent synthetic review of isolated in-memory fixtures only.'
function example(t: TestContext) {
  t.mock.method(globalThis, 'fetch', () => {
    throw Error('NO_NETWORK')
  })
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle: b, findings, ingest, rpc, block } = fixture(db, begin, 3)
  const { audit: a } = b
  const boundary = (side: 'opening' | 'closing') => ({
    ...b.anchors[side],
    block: a[side].block.evidence,
    inventoryEvidence: a[side].inventoryEvidence!,
    otherAssets: '0' as const,
    liabilities: '0' as const,
  })
  const m: OrderMaterials = {
    wallet: a.wallet,
    end,
    registry: b.registry,
    decimals: b.decimals!,
    networks: b.networks!,
    opening: boundary('opening'),
    closing: boundary('closing'),
    logPages: b.logPages!,
    pages: b.pages!,
    prehistory: b.prehistory!,
    receipts: a.receipts.map((r) => ({ proof: r.evidence, index: b.independent[r.tx] })),
    valuations: [{ token: '9', proof: a.marks[0].quotes![0].evidence, method: 'mid' }],
  }
  const propose = () => prepareOrderBundle(db, m, begin, before)
  const review = () => {
    const prepared = propose()
    recordReview(db, prepared.bundle, findings, rationale, end + 4)
    return prepared.digest
  }
  const counts = () =>
    ['approvals', 'assessments', 'staged'].map(
      (name) => db.sql.prepare('SELECT count(*) AS n FROM ' + name).get()?.n,
    )
  return { db, m, propose, review, counts, findings, ingest, rpc, block, audit: a }
}

test('assemble from original jobs, require a separate bound review, then replay and stage a consumable tape', async (t) => {
  const { db, m, propose, review, counts, audit } = example(t)
  const { bundle, digest, summary } = propose()
  assert.deepEqual(
    bundle.audit.receipts,
    audit.receipts.map(({ block: { number, hash, at }, ...r }) => ({
      ...r,
      block: { number, hash, at },
    })),
  )
  assert.deepEqual(bundle.audit.activity, audit.activity)
  assert.equal(summary.pending.entry, 1)
  assert.equal(summary.pending.deployment, 3)
  assert.equal(summary.newOrders, null)
  assert.equal(summary.stageable, false)
  assert.equal(summary.remainingSeconds, 117)
  assert.deepEqual(counts(), [0, 0, 0])
  await assert.rejects(
    stageReviewedOrders(db, m, digest, begin, () => before),
    /ORDERS_NOT_READY/,
  )
  assert.deepEqual(counts(), [0, 0, 0])
  m.logPages.reverse()
  m.registry.reverse()
  assert.equal(review(), digest)
  const verified = prepareOrderBundle(db, m, begin, after)
  assert.equal(verified.summary.stageable, true)
  assert.equal(verified.summary.newOrders, 1)
  assert.equal(verified.summary.amountEligible, true)
  assert.equal(verified.summary.publicMatch, true)
  assert.deepEqual(verified.summary.pending, {})
  assert.equal(prepareOrderBundle(db, m, begin + 1, after).summary.newOrders, 0)
  assert.deepEqual(counts().slice(1), [0, 0])
  const head = await stageReviewedOrders(db, m, digest, begin, () => after)
  assert.equal(head.stagingOnly, true)
  assert.equal(head.expires, end + 120)
  const stored = latestStaged(db, ticket(m.wallet), after)
  assert.equal(stored.status, 'VERIFIED')
  const [fill] = tapeAfter(stored.frame, m.wallet, begin, begin, after)
  assert.equal(fill.hash, audit.receipts[0].tx)
  assert.equal(fill.amount, 100_000_000)
  assert.equal(fill.size, 200_000_000)
  assert.equal(fill.condition, audit.activity[0].condition)
  assert.deepEqual(await stageReviewedOrders(db, m, digest, begin, () => after + 7), head)
  assert.deepEqual(counts().slice(1), [1, 1])
})

test('an independently eligible amount without activity approval is not an order feed', async (t) => {
  const { db, m, propose, findings } = example(t)
  const { bundle, digest } = propose()
  recordReview(
    db,
    bundle,
    findings.filter((f) => f.purpose !== 'activity'),
    rationale,
    end + 4,
  )
  const { summary } = prepareOrderBundle(db, m, begin, after)
  assert.equal(summary.ledger, 'VERIFIED')
  assert.equal(summary.amountEligible, true)
  assert.equal(summary.rateEligible, false)
  assert.equal(summary.publicMatch, false)
  assert.equal(summary.pending.activity, 1)
  assert.equal(summary.stageable, false)
  await assert.rejects(
    stageReviewedOrders(db, m, digest, begin, () => after),
    /ORDERS_NOT_READY/,
  )
})

test('sell-only day needs exact prior cost and pre-sale inventory but no positive ROI denominator', async (t) => {
  const { db, m, review, findings, ingest, rpc, block } = example(t)
  const pin = review()
  await stageReviewedOrders(db, m, pin, begin, () => after)
  const checkpoint = String(db.latest(m.wallet, 86401)!.assessment)
  const next = structuredClone(m)
  next.prehistory = { checkpoint }
  next.end += 86400
  next.opening = structuredClone(m.closing)
  next.registry.forEach((c) => (c.through = 172803))
  const last = block(172801)
  const following = block(172802)
  const final = block(172803, true)
  const height = '0x' + last.number.toString(16)
  next.closing = {
    block: last.evidence,
    next: following.evidence,
    finality: final.evidence,
    otherAssets: '0',
    liabilities: '0',
    inventoryEvidence: last.evidence,
    balances: Object.fromEntries(
      balances(next.wallet, next.registry, last.number, ['9']).map(({ asset, key, to, data }) => [
        key,
        rpc('eth_call', [{ to, data }, height], '0x' + word(asset === 'pUSD' ? micro(525) : 0n)),
      ]),
    ),
  }
  const tx = id(200003)
  const raw: RpcReceipt = JSON.parse(db.body(m.receipts[0].proof)).result
  const identity = { transactionHash: tx, blockNumber: '0x15182', blockHash: id(86402) }
  Object.assign(raw, identity)
  for (const log of raw.logs) Object.assign(log, identity)
  const [cash, position, order] = raw.logs
  cash.topics.splice(1, 2, id(2), id(3))
  cash.data = '0x' + word(micro(125))
  position.topics.splice(2, 2, id(3), id(2))
  order.topics[1] = id(222)
  order.data = '0x' + [1n, 9n, micro(200), micro(125), 0n, 0n, 0n].map(word).join('')
  const proof = rpc('eth_getTransactionReceipt', [tx], raw, 'receipt', 'entry', 'transfers', 'fees')
  const external = JSON.parse(db.body(m.receipts[0].index))
  for (const row of external.items) {
    row.transaction_hash = tx
    const prior = row.from
    row.from = row.to
    row.to = prior
    if (row.token.type === 'ERC-20') row.total.value = String(micro(125))
  }
  const index = ingest('D', '/api/v2/transactions/' + tx + '/token-transfers', external, 'independent')
  next.receipts = [{ proof, index }]
  next.logPages = walletFilters(m.wallet).map((topics) =>
    rpc(
      'eth_getLogs',
      [{ fromBlock: '0x15182', toBlock: height, topics }],
      raw.logs.filter((l) => matchesFilter(l, topics)),
    ),
  )
  for (const dir of ['ASC', 'DESC'] as const) {
    const page = JSON.parse(db.body(m.pages[dir][0]))
    Object.assign(page.data[0], {
      side: 'SELL',
      transaction_hash: tx,
      price: 0.625,
      usdc_size: 125,
      timestamp: end + 1,
    })
    const query = activityParams({ wallet: m.wallet, start: end, end: next.end }, dir, next.pages.limit)
    next.pages[dir] = [
      ingest('A', '/v2/activity?' + new URLSearchParams(query), page, 'pagination', 'activity'),
    ]
  }
  const prepared = prepareOrderBundle(db, next, end, next.end + 3)
  assert.equal(prepared.summary.pending.cost, 1)
  findings.push({ purpose: 'cost', proof: m.receipts[0].proof })
  recordReview(db, prepared.bundle, findings, rationale, next.end + 4)
  const now = () => next.end + 5
  const { summary } = prepareOrderBundle(db, next, end, now())
  assert.equal(summary.rateEligible, false)
  assert.equal(summary.amountEligible, true)
  assert.equal(summary.publicMatch, true)
  assert.equal(summary.stageable, true)
  await stageReviewedOrders(db, next, prepared.digest, end, now)
  const head = latestStaged(db, ticket(m.wallet), now())
  const [fill] = tapeAfter(head.frame, m.wallet, end, end, now())
  assert.equal(fill.side, 'SELL')
  assert.equal(fill.sourceBefore, 200_000_000)
  assert.equal(fill.amount, 125_000_000)
  db.sql.prepare('UPDATE assessments SET revoked=? WHERE id=?').run(now() + 1, checkpoint)
  assert.deepEqual(inspectOrderMaterials(db, next, end, now() + 2).reasons, ['REVOKED_OR_MISSING'])
})

test('missing pieces and bad provider bindings stay blocked without disclosing raw inputs', (t) => {
  const { db, m, counts } = example(t)
  const inspect = (changes: Partial<OrderMaterials>) =>
    inspectOrderMaterials(db, { ...m, ...changes }, begin, before)
  const report = inspect({
    pages: { ...m.pages, ASC: [] },
    logPages: [],
    decimals: {},
    receipts: [{ ...m.receipts[0], index: '' }],
  })
  assert.deepEqual(report.reasons, ['ACTIVITY_PAGES', 'DECIMALS', 'LOG_PAGES', 'INDEPENDENT_INDEX'])
  assert.equal(report.newOrders, null)
  assert.deepEqual(inspect({ receipts: [{ ...m.receipts[0], index: m.opening.block }] }).reasons, [
    'INDEX_DIFFERENCE',
  ])
  assert.deepEqual(inspect({ receipts: [...m.receipts, ...m.receipts] }).reasons, ['DUPLICATE_RECEIPT'])
  assert.deepEqual(inspect({ pages: { ...m.pages, ASC: m.pages.DESC } }).reasons, ['PAGE_REQUEST'])
  assert.deepEqual(inspect({ closing: { ...m.closing, balances: m.opening.balances } }).reasons, [
    'RPC_ORIGIN',
  ])
  assert.deepEqual(inspect({ opening: { ...m.opening, balances: m.closing.balances } }).reasons, [
    'OPENING_COST_REQUIRED',
  ])
  assert.equal(inspect({ valuations: [] }).reasons.includes('UNRESOLVED_NAV'), true)
  const output = JSON.stringify([report, inspect({})])
  for (const value of [m.wallet, m.opening.block, m.receipts[0].proof]) assert.ok(!output.includes(value))
  assert.deepEqual(counts(), [0, 0, 0])
})

test('both activity directions must preserve multiplicity, exact per-order gross and time', (t) => {
  const { db, m, ingest } = example(t)
  function alter(patch: Record<string, unknown>, repeat = false) {
    const replace = (ref: string) => {
      const body = JSON.parse(db.body(ref))
      if (repeat) body.data.push({ ...body.data[0] })
      Object.assign(body.data[0], patch)
      return ingest('A', db.get(ref).request, body)
    }
    const pages = { ...m.pages, ASC: m.pages.ASC.map(replace), DESC: m.pages.DESC.map(replace) }
    return inspectOrderMaterials(db, { ...m, pages }, begin, before).reasons
  }
  assert.deepEqual(alter({ usdc_size: null }), ['MISSING_REPORTED_AMOUNT'])
  assert.deepEqual(alter({ usdc_size: 100.000001 }), ['UNMATCHED_ORDER'])
  assert.deepEqual(alter({ timestamp: begin + 2 }), ['UNMATCHED_ORDER'])
  assert.deepEqual(alter({}, true), ['UNMATCHED_ACTIVITY'])
  assert.deepEqual(alter({ price: 0.500001 }, true), ['AMBIGUOUS_FILL'])
})

test('reappraisal checks exact digest, exclusive deadline and continuous consumer checkpoint', async (t) => {
  const { db, m, review, counts } = example(t)
  const digest = review()
  assert.equal(prepareOrderBundle(db, m, begin, end + 119).summary.stageable, true)
  const expired = prepareOrderBundle(db, m, begin, end + 120).summary
  assert.equal(expired.amountEligible, true)
  assert.equal(expired.remainingSeconds, 0)
  assert.equal(expired.newOrders, null)
  assert.deepEqual(expired.reasons, ['EXPIRED'])
  for (const cursor of [begin - 1, end + 1]) {
    assert.deepEqual(prepareOrderBundle(db, m, cursor, after).summary.reasons, ['CHECKPOINT_NOT_COVERED'])
    await assert.rejects(
      stageReviewedOrders(db, m, digest, cursor, () => after),
      /ORDERS_NOT_READY/,
    )
  }
  await assert.rejects(
    stageReviewedOrders(db, m, digest, begin, () => end + 120),
    /ORDERS_NOT_READY/,
  )
  m.valuations[0].method = 'bid'
  assert.ok(prepareOrderBundle(db, m, begin, after).summary.pending.valuation)
  await assert.rejects(
    stageReviewedOrders(db, m, digest, begin, () => after),
    /REVIEW_INPUT_CHANGED/,
  )
  assert.deepEqual(counts().slice(1), [0, 0])
})

test('missing log ranges are reported separately from the approval queue', async (t) => {
  const { db, m, review, counts } = example(t)
  m.logPages.pop()
  assert.ok('logPages' in m.prehistory)
  m.prehistory.logPages.shift()
  const summary = prepareOrderBundle(db, m, begin, before).summary
  assert.deepEqual(summary.incomplete, { window: 1, inventory: 1 })
  assert.ok(summary.reasons.includes('LOG_COVERAGE'))
  assert.ok(summary.reasons.includes('PREHISTORY_COVERAGE'))
  const digest = review()
  const blocked = prepareOrderBundle(db, m, begin, after).summary
  assert.deepEqual(blocked.pending, {})
  assert.equal(blocked.ledger, 'INCOMPLETE')
  await assert.rejects(
    stageReviewedOrders(db, m, digest, begin, () => after),
    /ORDERS_NOT_READY/,
  )
  assert.deepEqual(counts().slice(1), [0, 0])
})

test('a revoked assessment and conflicting replacement cannot be republished by changing the clock', async (t) => {
  const { db, m, review, counts } = example(t)
  const digest = review()
  await stageReviewedOrders(db, m, digest, begin, () => after)
  const changed = structuredClone(m)
  changed.valuations[0].method = 'bid'
  assert.deepEqual(inspectOrderMaterials(db, changed, begin, after + 1).reasons, ['CUTOFF_CONFLICT'])
  db.sql.prepare('UPDATE assessments SET revoked=?').run(after + 2)
  assert.equal(latestStaged(db, ticket(m.wallet), after + 3).status, 'INVALID')
  await assert.rejects(
    stageReviewedOrders(db, m, digest, begin, () => after + 4),
    /REVOKED_INPUT/,
  )
  assert.deepEqual(counts().slice(1), [1, 1])
})

test('an appraisal that runs beyond its deadline never gets a fresh generation', async (t) => {
  const { db, m, review, counts } = example(t)
  const digest = review()
  let time = end + 119
  await assert.rejects(
    stageReviewedOrders(db, m, digest, begin, () => time++),
    /EXPIRED/,
  )
  assert.deepEqual(counts().slice(1), [1, 0])
})

function jobs(t: TestContext) {
  const env = example(t)
  const { db, m, audit } = env
  const scope = {
    wallet: m.wallet,
    start: begin,
    end,
    period: 'day',
    budget: 100,
    rpc: 'polygon.drpc.org',
  } as const
  let n = 0
  function done(command: Record<string, unknown>, output: unknown) {
    const plan = { ...scope, ...command, run: 'synthetic-' + n++ } as Plan
    const job = planId(db, plan)
    const payload = canonical(output)
    db.sql
      .prepare("INSERT INTO jobs VALUES(?,?,'done',1,?,NULL,NULL,0,?,NULL)")
      .run(job, 'public/' + m.wallet, before, digest(payload))
    db.sql.prepare('INSERT INTO work_items VALUES(?,?,?,?)').run(job, canonical(plan), payload, before)
    return job
  }
  function state(side: 'opening' | 'closing') {
    const block = audit[side].block
    const b = m[side]
    return {
      state: done(
        { task: 'state', anchor: block, registry: m.registry, tokens: ['9'] },
        { block, proofs: b.balances },
      ),
      inventoryEvidence: b.inventoryEvidence,
      otherAssets: b.otherAssets,
      liabilities: b.liabilities,
    }
  }
  function discover(first: number, last: number, proofs: string[], transactions: string[]) {
    return done({ task: 'discover', first, last, span: 2000, cap: 1000 }, { proofs, transactions })
  }
  assert.ok('logPages' in m.prehistory)
  const pins: OrderJobs = {
    wallet: m.wallet,
    end,
    checked: begin,
    activity: done({ task: 'activity', maxPages: 5, limit: m.pages.limit }, { pages: m.pages }),
    anchors: done(
      { task: 'anchors' },
      {
        network: Object.values(m.networks)[0],
        opening: { anchor: audit.opening.block, next: m.opening.next, finality: m.opening.finality },
        closing: { anchor: audit.closing.block, next: m.closing.next, finality: m.closing.finality },
      },
    ),
    opening: state('opening'),
    closing: state('closing'),
    deployments: m.registry.map(({ kind, address, start, through, evidence }) => ({
      code: done(
        { task: 'code', kind, height: start },
        {
          kind,
          account: address,
          height: start,
          ref: evidence,
          decimals: m.decimals[evidence] ? { value: '6', ref: m.decimals[evidence] } : null,
        },
      ),
      start,
      through,
    })),
    discover: [
      discover(
        2,
        86401,
        m.logPages,
        audit.receipts.map((r) => r.tx),
      ),
    ],
    prehistory: { discover: [discover(0, 1, m.prehistory.logPages, [])] },
    receipts: audit.receipts.map((r, i) =>
      done(
        { task: 'receipt', tx: r.tx, registry: m.registry },
        {
          receipt: r,
          index: m.receipts[i].index,
          indexDifference: [],
          proposals: [],
          reviewRequired: false,
        },
      ),
    ),
    valuations: m.valuations.map(({ token, proof, method }) => ({
      book: done({ task: 'book', token }, { asset: token, book: proof }),
      method,
    })),
  }
  return { ...env, pins }
}

test('completed captures are discovery pointers only, fenced by scope, checkpoint and job state', (t) => {
  const { db, pins, propose } = jobs(t)
  const read = (input: OrderJobs) => completedOrderMaterials(db, input, before)
  const first = prepareOrderBundle(db, read(pins), pins.checked, before)
  assert.equal(first.digest, propose().digest)
  assert.equal(first.summary.stageable, false)
  assert.throws(() => read({ ...pins, end: end + 1 }), /JOB_SCOPE/)
  assert.throws(() => read({ ...pins, receipts: [] }), /MISSING_RECEIPT_JOB/)
  assert.throws(() => read({ ...pins, anchors: pins.activity }), /JOB_SCOPE/)
  assert.throws(() => completedOrderMaterials(db, pins, before - 1), /JOB_NOT_DONE/)
  db.sql.prepare("UPDATE jobs SET state='busy' WHERE id=?").run(pins.activity)
  assert.throws(() => read(pins), /JOB_NOT_DONE/)
  db.sql.prepare("UPDATE jobs SET state='done' WHERE id=?").run(pins.activity)
  db.sql.prepare("UPDATE work_items SET result='{}' WHERE job=?").run(pins.activity)
  assert.throws(() => read(pins), /JOB_RESULT_CHANGED/)
})

test('quiescent private self-check reads a zero-byte WAL without changing files and rejects live or replaced sidecars', (t) => {
  const { db, pins, review } = jobs(t)
  review()
  const root = mkdtempSync(join(tmpdir(), 'order-readiness-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const path = join(root, 'public.sqlite')
  db.sql.prepare('VACUUM INTO ?').run(path)
  mkdirSync(join(root, 'inbox'))
  writeFileSync(join(root, 'inbox', 'jobs.json'), canonical(pins), { mode: 0o600 })
  const status = () => orderReadiness(root, ['status'], () => after)
  assert.equal(status().stageable, false)
  assert.deepEqual(readdirSync(root).sort(), ['inbox', 'public.sqlite'])
  writeFileSync(path + '-wal', '')
  writeFileSync(path + '-shm', Buffer.alloc(32768))
  const stamps = () => ['', '-wal', '-shm'].map((s) => digest(readFileSync(path + s)))
  const before = stamps()
  const report = status()
  assert.ok('completedDayJobs' in report)
  assert.equal(report.completedDayJobs.receipt, 1)
  assert.equal(report.completedDayJobs.code, 3)
  const checked = orderReadiness(root, ['check', 'jobs.json'], () => after)
  assert.equal(checked.stageable, true)
  assert.equal(checked.newOrders, 1)
  assert.ok(!JSON.stringify([checked, report]).includes(pins.wallet))
  assert.deepEqual(stamps(), before)
  assert.throws(() => orderReadiness(root, ['check', '../path.json']), /UNSAFE_MANIFEST/)
  assert.throws(
    () =>
      orderReadiness(root, ['status'], () => {
        writeFileSync(path + '-shm', Buffer.alloc(32768, 1))
        return after
      }),
    /ARCHIVE_CHANGED/,
  )
  writeFileSync(path + '-wal', 'uncommitted')
  assert.throws(status, /ACTIVE_ARCHIVE/)
})
