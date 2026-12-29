import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addr, begin, end, id, micro, str } from './reconciliation-fixture'
import { Archive } from '../../scripts/reconciliation/archive'
import { activityParams } from '../../scripts/reconciliation/markets'
import { type Bundle, recordReview, verifyArchive } from '../../scripts/reconciliation/review'
import { balances, walletFilters, matchesFilter } from '../../scripts/reconciliation/chain'
import {
  assess,
  restore,
  stageTape,
  latestStaged,
  frozenRoster,
} from '../../scripts/reconciliation/staging'
import { bookQuote } from '../../scripts/reconciliation/quotes'
import { canonical } from '@/features/reconciliation/amount'
import { candidates, topics, word } from '@/features/reconciliation/polygon'
import { fixture } from './reconciliation-bundle'

test('raw artifacts, reviewed attribution, exact scope and version must all agree before verification', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings } = fixture(db)
  assert.equal(verifyArchive(db, bundle, end + 5).result.status, 'INCOMPLETE')
  const rationale = 'Synthetic test only. Independent fixtures for every mandatory source.'
  assert.throws(
    () =>
      recordReview(
        db,
        bundle,
        [{ proof: bundle.audit.evidence.history!, purpose: 'independent' }],
        rationale,
        end + 4,
      ),
    /UNSUPPORTED_PROOF/,
  )
  recordReview(db, bundle, findings, rationale, end + 4)
  const { id, result } = verifyArchive(db, bundle, end + 5)
  assert.equal(result.status, 'VERIFIED', result.reasons.join(','))
  assert.ok('ledger' in result)
  assert.equal(result.metrics.economic.value, micro(50))
  assert.equal(verifyArchive(db, bundle, end + 5).id, id)
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM raw_chain_events').get()?.n, 3)
  assert.equal(
    db.sql.prepare('SELECT COUNT(*) AS n FROM ledger_entries WHERE assessment=?').get(id)?.n,
    1,
  )
  assert.equal(db.sql.prepare('SELECT COUNT(*) AS n FROM assessments').get()?.n, 2)
  const edited = structuredClone(bundle)
  edited.audit.marks[0].quotes![0].last = '900000'
  assert.equal(verifyArchive(db, edited, end + 5).result.status, 'INCOMPLETE')
  const forged = structuredClone(bundle)
  forged.audit.receipts[0].orders[0].orderHash = '0x' + 'f'.repeat(64)
  assert.throws(() => verifyArchive(db, forged, end + 5), /RECEIPT_CHANGED/)
  const shifted = structuredClone(bundle)
  shifted.audit.activity[0].amount = str(99)
  assert.throws(() => verifyArchive(db, shifted, end + 5), /PUBLIC_RECORD_CONFLICT/)
  const patched = structuredClone(bundle)
  patched.audit.closing.balances[1].quantity = '0'
  assert.throws(() => verifyArchive(db, patched, end + 5), /SNAPSHOT_DIFFERENCE/)
  assert.throws(() => db.sql.exec('DELETE FROM artifacts'), /immutable/)
})

test('sparse, missing and swapped proof sets stay quarantined even after operator review', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings } = fixture(db)
  const checked = (b: Bundle) => {
    recordReview(db, b, findings, 'Synthetic adversarial review of malformed source manifests.', end + 4)
    return verifyArchive(db, b, end + 5).result
  }
  for (const variant of [
    { ...bundle, logPages: bundle.logPages!.slice(1) },
    { ...bundle, prehistory: undefined },
    { ...bundle, prehistory: { logPages: [] } },
    { ...bundle, networks: {} },
    { ...bundle, decimals: {} },
    { ...bundle, independent: {} },
  ]) {
    const r = checked(variant)
    assert.equal(r.status, 'INCOMPLETE')
    assert.equal(r.eligible.amount, false)
  }
  assert.throws(
    () => checked({ ...bundle, logPages: [...bundle.logPages!, bundle.logPages![0]] }),
    /LOG_FORK_OR_DUPLICATE/,
  )
  assert.throws(() => checked({ ...bundle, audit: { ...bundle.audit, receipts: [] } }), /MISSING_RECEIPT/)
  assert.throws(
    () => checked({ ...bundle, prehistory: { checkpoint: '0'.repeat(64) } }),
    /OPENING_CHECKPOINT/,
  )
  const bad = structuredClone(bundle)
  bad.audit.opening.balances[0].quantity = '0'
  assert.throws(() => checked(bad), /PREHISTORY_BALANCE/)
  const network = Object.values(bundle.networks!)[0]
  assert.throws(
    () => checked({ ...bundle, networks: { 'polygon-bor-rpc.publicnode.com': network } }),
    /CHAIN_ID/,
  )
  assert.throws(
    () => checked({ ...bundle, registry: [...bundle.registry, bundle.registry[0]] }),
    /CONTRACT_OVERLAP/,
  )
})
test('replay, local staging and tombstones fence out orphaned generations after a parent mismatch', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings } = fixture(db)
  recordReview(
    db,
    bundle,
    findings,
    'Local replay fixture with one transaction and one tape only.',
    end + 4,
  )
  const result = assess(db, bundle, end + 5)
  assert.equal(result.result.status, 'VERIFIED')
  assert.deepEqual(restore(db, result.id).report, result.result)
  const frame = await stageTape(db, result.id, end + 7)
  assert.ok(frame.stagingOnly)
  assert.equal(latestStaged(db, frame.stream, end + 7).status, 'VERIFIED')
  assert.equal(latestStaged(db, frame.stream, end + 121).status, 'STALE')
  assert.deepEqual(await stageTape(db, result.id, end + 7), frame)
  await assert.rejects(stageTape(db, result.id, end + 6), /STALE_GENERATION/)
  const old = bundle.audit.closing.block
  assert.ok(
    db.recordBlock(
      { number: old.number + 1, at: old.at + 1, hash: id(818181) },
      id(898989),
      old.evidence,
      end + 10,
    ),
  )
  assert.equal(latestStaged(db, frame.stream, end + 11).status, 'INVALID')
  assert.throws(() => restore(db, result.id), /REVOKED/)
  assert.equal(db.latest(bundle.audit.wallet, old.number), undefined)
})

test('review cannot fabricate a settlement with a future call, a fake outcome or a wrong denominator', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings } = fixture(db)
  const b = bundle.audit.closing.block
  const condition = id(49),
    contract = candidates.ctf
  function read(data: string, n: bigint) {
    const request = canonical({
      jsonrpc: '2.0',
      id: 1,
      method: 'eth_call',
      params: [{ to: contract, data }, '0x' + b.number.toString(16)],
    })
    return db.put({
      source: 'C',
      request,
      upstream: 'polygon.drpc.org',
      status: 200,
      captured: end + 2,
      bytes: Buffer.from(canonical({ jsonrpc: '2.0', id: 1, result: '0x' + word(n) })),
    })
  }
  const evidence = read('0x0504c814' + condition.slice(2) + word(0n), 3n)
  const denominator = read('0xdd34de67' + condition.slice(2), 4n)
  const resolution = { block: b, numerator: '3', denominator: '4', evidence }
  bundle.audit.marks = [{ token: '9', resolutions: [resolution] }]
  findings.push({ proof: evidence, purpose: 'payout' }, { proof: evidence, purpose: 'valuation' })
  const validate = () => {
    recordReview(
      db,
      bundle,
      findings,
      'Synthetic CTF mock with a reviewed payout identity mapping.',
      end + 4,
    )
    return verifyArchive(db, bundle, end + 5).result
  }
  assert.equal(validate().status, 'INCOMPLETE')
  const mapping = db.put({
    source: 'A',
    request: '/v2/tokens?token_id=9',
    upstream: 'data-api.polymarket.com',
    captured: end + 1,
    status: 200,
    bytes: Buffer.from(
      canonical({
        data: [{ token_id: '9', module: 'v1_ctf', condition_id: condition, outcome_index: 0 }],
      }),
    ),
  })
  const binding = { kind: 'ctf' as const, condition, contract, outcome: 0, denominator, mapping }
  bundle.payouts = { [evidence + '/9']: binding }
  assert.equal(validate().status, 'INCOMPLETE')
  findings.push({ proof: mapping, purpose: 'mapping' })
  assert.equal(validate().status, 'VERIFIED')
  binding.outcome = 1
  assert.throws(validate, /PAYOUT_MAPPING/)
  binding.outcome = 0
  resolution.denominator = '5'
  assert.throws(validate, /PAYOUT_STATE/)
  resolution.denominator = '4'
  resolution.block = bundle.audit.opening.block
  assert.throws(validate, /RPC_ORIGIN/)
})

test('a reviewed official amount must still exactly match the originally captured response', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings } = fixture(db)
  const { wallet } = bundle.audit
  const evidence = db.put({
    source: 'A',
    request: '/v2/leaderboard?time_period=day&user=' + wallet,
    upstream: 'data-api.polymarket.com',
    captured: end + 2,
    status: 200,
    bytes: Buffer.from(JSON.stringify({ data: { user_id: wallet, pnl: -380 } })),
  })
  bundle.audit.official = [
    {
      wallet,
      evidence,
      start: begin,
      end,
      openingBlock: 1,
      closingBlock: 86401,
      value: str(-380),
      field: 'leaderboard',
      fees: null,
      rewards: null,
      unrealized: true,
      externalIn: null,
      externalOut: null,
      scope: 'unknown',
    },
  ]
  findings.push({ proof: evidence, purpose: 'official' })
  function run() {
    recordReview(
      db,
      bundle,
      findings,
      'Synthetic official data with deliberately unknown accounting conventions.',
      end + 3,
    )
    return verifyArchive(db, bundle, end + 5).result
  }
  const report = run()
  assert.ok('ledger' in report)
  assert.equal(report.status, 'INCOMPLETE')
  assert.equal(report.comparisons[0].difference, null)
  bundle.audit.official[0].value = str(50)
  assert.throws(run, /OFFICIAL_AMOUNT/)
})

test('assessments include the complete source manifest and a replay cannot write new assessments', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings } = fixture(db)
  const rationale = 'Two independent evidence bundles supporting an identical observed order.'
  recordReview(db, bundle, findings, rationale, end + 4)
  const prior = assess(db, bundle, end + 5)
  const revised = structuredClone(bundle)
  revised.logPages!.reverse()
  recordReview(db, revised, findings, rationale, end + 4)
  const current = assess(db, revised, end + 5)
  assert.deepEqual(prior.result, current.result)
  assert.notEqual(prior.id, current.id)
  assert.deepEqual(restore(db, current.id).report, current.result)
  assert.deepEqual(restore(db, prior.id).bundle, bundle)
  db.sql.prepare('UPDATE inputs SET bundle=? WHERE assessment=?').run(canonical(revised), prior.id)
  const before = db.sql.prepare('SELECT total_changes() AS n').get()?.n
  assert.throws(() => restore(db, prior.id), /BUNDLE_DIGEST/)
  assert.equal(db.sql.prepare('SELECT total_changes() AS n').get()?.n, before)
})
test('a reviewed top of book must match the exact archived size, token, timestamp and price', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings } = fixture(db)
  const q = bundle.audit.marks[0].quotes![0]
  assert.equal(q.liquidity, str(200))
  assert.throws(() => bookQuote(db, q.evidence, '10'), /BOOK_ORIGIN/)
  for (const edit of [
    { liquidity: str(201) },
    { bid: '730000' },
    { bucketEnd: end - 1 },
    { last: '400000' },
  ]) {
    const changed = structuredClone(bundle)
    Object.assign(changed.audit.marks[0].quotes![0], edit)
    recordReview(
      db,
      changed,
      findings,
      'Attest that an incorrect quote is deliberately under test.',
      end + 3,
    )
    assert.throws(() => verifyArchive(db, changed, end + 4), /QUOTE_MISMATCH/)
  }
  const ref = db.put({
    source: 'A',
    request: '/book?token_id=9',
    upstream: 'clob.polymarket.com',
    captured: end + 1,
    status: 200,
    bytes: Buffer.from(
      JSON.stringify({
        asset_id: '9',
        timestamp: end * 1000 + 1,
        bids: [{ price: '0.74', size: '500' }],
        asks: [{ price: '0.76', size: '500' }],
      }),
    ),
  })
  assert.equal(bookQuote(db, ref, '9').at, end + 1)
})
test('a pre-window dormant position cannot disappear from both snapshots', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings, rpc } = fixture(db)
  const bonus = {
    transactionHash: id(91919),
    blockNumber: '0x1',
    blockHash: id(1),
    transactionIndex: '0x1',
    logIndex: '0x1',
    address: candidates.ctf,
    topics: [topics.single, id(2), id(2), id(1)],
    data: '0x' + word(61n) + word(micro(10)),
  }
  const h = bundle.prehistory!
  assert.ok('logPages' in h)
  const filters = walletFilters(bundle.audit.wallet)
  h.logPages = h.logPages.map((ref, i) =>
    matchesFilter(bonus, filters[i])
      ? rpc('eth_getLogs', [{ fromBlock: '0x0', toBlock: '0x1', topics: filters[i] }], [bonus])
      : ref,
  )
  recordReview(
    db,
    bundle,
    findings,
    'Pre-period transfer only, with a positive balance omitted at each boundary.',
    end + 3,
  )
  assert.throws(() => verifyArchive(db, bundle, end + 4), /PREHISTORY_BALANCE/)
})
test('a verified checkpoint carries both cost methods into the following day without scanning genesis twice', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const { bundle, findings, rpc, block, ingest } = fixture(db)
  const memo = 'Two adjacent synthetic periods for exact checkpoint reuse and stale-fork rejection.'
  recordReview(db, bundle, findings, memo, end + 3)
  const first = assess(db, bundle, end + 5)
  const latest = db.latest(bundle.audit.wallet, 86401)!
  const next = structuredClone(bundle)
  const a = next.audit,
    stop = end + 86400
  a.opening = JSON.parse(String(latest.snapshot))
  a.start = end
  a.end = stop
  a.closing.block = block(172801)
  a.closing.inventoryEvidence = a.closing.block.evidence
  next.anchors.opening = bundle.anchors.closing
  const following = block(172802),
    finality = block(172803, true)
  next.registry.forEach((c) => (c.through = 172803))
  a.evidence.finality = finality.evidence
  next.anchors.closing = {
    next: following.evidence,
    finality: finality.evidence,
    balances: Object.fromEntries(
      balances(a.wallet, next.registry, 172801, ['9']).map(({ asset, key, to, data }) => {
        const n = a.closing.balances.find((b) => b.asset === asset)?.quantity ?? '0'
        return [
          key,
          rpc('eth_call', [{ to, data }, '0x' + (172801).toString(16)], '0x' + word(BigInt(n))),
        ]
      }),
    ),
  }
  next.prehistory = { checkpoint: first.id }
  a.receipts = []
  a.activity = []
  next.independent = {}
  next.logPages = walletFilters(a.wallet).map((topics) =>
    rpc('eth_getLogs', [{ fromBlock: '0x15182', toBlock: '0x' + (172801).toString(16), topics }], []),
  )
  const page = (dir: 'ASC' | 'DESC') =>
    ingest(
      'A',
      '/v2/activity?' + new URLSearchParams(activityParams(a, dir, 500)),
      { data: [], pagination: { has_more: false, next_cursor: null } },
      'pagination',
      'activity',
    )
  next.pages = { limit: 500, ASC: [page('ASC')], DESC: [page('DESC')] }
  a.evidence.pagination = next.pages.ASC[0]
  a.evidence.activity = next.pages.DESC[0]
  const ref = db.put({
    source: 'A',
    request: '/book?token_id=9',
    upstream: 'clob.polymarket.com',
    captured: stop + 1,
    status: 200,
    bytes: Buffer.from(
      JSON.stringify({
        asset_id: '9',
        timestamp: stop * 1000,
        bids: [{ price: '0.79', size: '500' }],
        asks: [{ price: '0.81', size: '500' }],
      }),
    ),
  })
  a.marks[0].quotes!.push(bookQuote(db, ref, '9'))
  findings.push(
    { proof: ref, purpose: 'valuation' },
    { proof: bundle.audit.receipts[0].evidence, purpose: 'cost' },
  )
  recordReview(db, next, findings, memo, stop + 2)
  const { result } = assess(db, next, stop + 3)
  assert.ok('ledger' in result)
  assert.equal(result.status, 'VERIFIED', result.reasons.join(','))
  assert.equal(result.metrics.economic.value, micro(10))
  assert.equal(result.ledger.fifo.unrealizedStart.low, micro(50))
  a.opening.balances.find((b) => b.asset === '9')!.averageCost = '1'
  assert.throws(() => assess(db, next, stop + 5), /OPENING_CHECKPOINT/)
})
test('candidate roster matches a complete ordered prefix, source period, cursor lineage and capture time', (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const roster = Array.from({ length: 1100 }, (_, i) => addr(i + 1)),
    ids = roster.map((_, i) => id(1000 + i).slice(2))
  function capture(list: string[], suffix: string, next: string | null) {
    return db.put({
      source: 'A',
      upstream: 'data-api.polymarket.com',
      request: '/v2/leaderboard?time_period=day&' + suffix,
      status: 200,
      captured: end + 1,
      bytes: Buffer.from(
        JSON.stringify({
          data: list.map((user_id) => ({ user_id, pnl: 0 })),
          pagination: { has_more: !!next, next_cursor: next },
        }),
      ),
    })
  }
  const first = capture(roster.slice(0, 1000), 'limit=1000', 'next')
  const last = capture(roster.slice(1000), 'cursor=next', null)
  const manifest = {
    period: 'day' as const,
    start: begin,
    cutoff: end,
    roster,
    ids,
    sources: [first, last],
  }
  const sources = frozenRoster(db, manifest, end + 3)
  assert.equal(sources.get(roster[999]), first)
  assert.equal(sources.get(roster[1000]), last)
  assert.throws(() => frozenRoster(db, { ...manifest, period: 'week' }, end + 3), /ROSTER_ORIGIN/)
  assert.throws(
    () => frozenRoster(db, { ...manifest, roster: [...roster].reverse() }, end + 3),
    /ROSTER_CHANGED/,
  )
  assert.throws(() => frozenRoster(db, { ...manifest, cutoff: end + 2 }, end + 3), /ROSTER_ORIGIN/)
  assert.throws(() => frozenRoster(db, { ...manifest, sources: [first] }, end + 3), /PARTIAL_ROSTER/)
  assert.throws(
    () => frozenRoster(db, { ...manifest, sources: [first, first] }, end + 3),
    /ROSTER_ORIGIN/,
  )
})
