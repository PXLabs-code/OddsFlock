import { test } from 'node:test'
import assert from 'node:assert/strict'
import { account, addr, begin, end, id, micro, str } from './reconciliation-fixture'
import {
  candidates,
  decodeReceipt,
  managerPayout,
  positionParts,
  proposeTrades,
  topics,
  word,
  type Contract,
  type RpcReceipt,
} from '@/features/reconciliation/polygon'
import {
  balances,
  discoverAssets,
  indexDifference,
  PolygonReader,
} from '../../scripts/reconciliation/chain'
import { Reader } from '../../scripts/reconciliation/public-read'
import { Archive } from '../../scripts/reconciliation/archive'

const block = { number: 2, hash: id(2), at: begin + 1 },
  tx = id(100001)
const contracts = (['ctf', 'pUSD', 'v2', 'v1', 'adapter'] as const).map((kind): Contract => ({
  kind,
  address: candidates[kind],
  decimals: 6,
  start: 1,
  through: 86401,
  evidence: 'fixture-contracts',
}))
function rpc() {
  const meta = { blockHash: block.hash, blockNumber: '0x2', transactionHash: tx, transactionIndex: '0x0' }
  const raw: RpcReceipt = { ...meta, logs: [], status: '0x1' }
  function emit(contract: keyof typeof candidates, topic: string, keys: string[], data: bigint[]) {
    raw.logs.push({
      ...meta,
      address: candidates[contract],
      topics: [topic, ...keys],
      data: '0x' + data.map(word).join(''),
      logIndex: '0x' + raw.logs.length.toString(16),
    })
  }
  const decode = () => decodeReceipt(raw, block, contracts, 'fixture-raw')
  return { raw, emit, decode }
}
test('ABI receipt to PnL: identical v2 fills, batch sub-indices and fee logs are counted once', () => {
  const { emit, decode, raw } = rpc()
  emit('pUSD', topics.transfer, [id(1), id(2)], [micro(201)])
  emit('ctf', topics.batch, [id(2), id(2), id(1)], [64n, 160n, 2n, 9n, 9n, 2n, micro(200), micro(200)])
  for (let i = 0; i < 2; i++)
    emit(
      'v2',
      topics.orderV2,
      [id(77), id(1), id(2)],
      [0n, 9n, micro(100), micro(200), micro('0.5'), 0n, 0n],
    )
  emit('v2', topics.feeCharged, [id(8)], [micro(1)])
  emit('v2', topics.matchedV2, [id(77), id(1)], [0n, 9n, micro(100), micro(200)])
  const { receipt, unsupported, actions } = decode()
  assert.deepEqual(unsupported, [])
  assert.deepEqual(
    actions.map((x) => x.event),
    ['feeCharged', 'matchedV2'],
  )
  assert.deepEqual(
    receipt.transfers.map((m) => [m.logIndex, m.subIndex]),
    [
      [0, 0],
      [1, 0],
      [1, 1],
    ],
  )
  const x = account({ pUSD: 500 })
  receipt.entries = proposeTrades(receipt, x.a.wallet)
  x.a.receipts = [receipt]
  x.a.activity = receipt.orders.map(() => ({
    tx,
    token: '9',
    condition: id(99),
    at: begin + 1,
    price: str('0.5'),
    quantity: str(200),
    amount: str(100),
    side: 'BUY',
  }))
  x.a.closing.balances = [
    { asset: 'pUSD', quantity: str(299) },
    { asset: '9', quantity: str(400) },
  ]
  x.mark('9', '0.75')
  const r = x.amount(99)
  assert.equal(r.ledger.fees, micro(1))
  assert.equal(r.coverage.uniqueOrders, 2)
  assert.equal(r.metrics.roi.denominator, micro(200))
  const items = receipt.transfers.map((m) => ({
    transaction_hash: tx,
    token: { type: m.asset === 'pUSD' ? 'ERC-20' : 'ERC-1155', address_hash: m.contract },
    from: { hash: m.from },
    to: { hash: m.to },
    total: { token_id: m.asset, value: m.quantity },
  }))
  assert.deepEqual(
    indexDifference(x.a.wallet, receipt, JSON.stringify({ items, next_page_params: null })),
    [],
  )
  assert.equal(
    indexDifference(
      x.a.wallet,
      receipt,
      JSON.stringify({ items: items.slice(1), next_page_params: null }),
    ).length,
    1,
  )
  assert.throws(
    () => indexDifference(x.a.wallet, receipt, JSON.stringify({ items, next_page_params: { index: 1 } })),
    /TRUNCATED/,
  )
  raw.logs[1].data = raw.logs[1].data.slice(0, -64)
  assert.throws(decode, /BATCH_LENGTH/)
})
test('decodes fractional settlement, conversions and v1 fee assets; enrollment needs actual chain evidence', () => {
  const { emit, raw, decode } = rpc()
  emit('ctf', topics.single, [id(7), id(2), id(1)], [9n, 200n])
  emit('ctf', topics.resolution, [id(8), id(1), id(9)], [2n, 64n, 2n, 1n, 2n])
  emit('ctf', topics.split, [id(1), id(0), id(8)], [2n, 96n, 10n, 2n, 1n, 2n])
  emit('ctf', topics.merge, [id(1), id(0), id(8)], [2n, 96n, 10n, 2n, 1n, 2n])
  emit('ctf', topics.redeem, [id(1), id(2), id(0)], [8n, 96n, 10n, 2n, 1n, 2n])
  emit('adapter', topics.converted, [id(1), id(13), id(4)], [100n])
  emit('v1', topics.orderV1, [id(27), id(1), id(2)], [0n, 9n, 100n, 201n, 1n])
  emit('v3', topics.orderV2, [], [])
  const r = decode()
  assert.equal(r.resolutions[0].denominator, 3n)
  assert.equal(r.receipt.orders[0].feeAsset, '9')
  assert.equal(r.receipt.transfers[0].quantity, '200')
  assert.deepEqual(
    r.actions.map((a) => a.event),
    ['split', 'merge', 'redeem', 'converted'],
  )
  assert.deepEqual(r.unsupported, [7])
  assert.throws(() => proposeTrades(r.receipt, addr(1)), /TOKEN_FEE/)
  assert.equal(decodeReceipt(raw, block, [], 'fixture-unknown').unsupported.length, 8)
  raw.logs[0].removed = true
  assert.throws(decode, /REORG/)
  raw.logs[0].removed = false
  raw.status = '0x0'
  assert.throws(decode, /ANCHOR/)
})
test('archive state is requested by block, includes dormant tokens and rejects fake boundaries or wrong chain', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const seen: string[] = []
  let chain = '0x89',
    available = true
  const reader = new Reader(db, {
    budget: 50,
    minDelayMs: 0,
    fetcher: async (_, init) => {
      const { method, params } = JSON.parse(String(init?.body))
      let result: unknown = chain
      if (method === 'eth_getBlockByNumber') {
        const number = params[0] === 'finalized' ? 10 : Number(params[0])
        result = {
          number: '0x' + number.toString(16),
          timestamp: '0x' + (begin + number - 1).toString(16),
          hash: id(number),
          parentHash: id(number - 1),
        }
      } else if (method === 'eth_call') {
        seen.push(params[1])
        result = available ? '0x' + word(123n) : '0x'
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result })
    },
  })
  const chainReader = new PolygonReader(reader)
  const { anchor } = await chainReader.anchor(begin + 1, 2)
  assert.equal(anchor.number, 2)
  await assert.rejects(chainReader.anchor(begin + 4, 3), /BOUNDARY/)
  await assert.rejects(chainReader.anchor(end, 8), /UNFINALIZED/)
  const x = account({ 1: 20 }, { 1: 10 })
  x.entry('POSITION_IN', { 9: 10 })
  const tokens = discoverAssets(x.a.opening.balances, x.a.receipts, x.a.wallet)
  assert.deepEqual(tokens, ['1', '9'])
  const state = await chainReader.state(addr(1), anchor, contracts, tokens)
  assert.deepEqual(seen, ['0x2', '0x2', '0x2'])
  assert.equal(state.balances.find((b) => b.asset === '1')?.quantity, '123')
  assert.throws(() => balances(addr(1), [], 2, tokens), /MISSING/)
  available = false
  await assert.rejects(chainReader.state(addr(1), anchor, contracts, tokens), /UNAVAILABLE/)
  chain = '0x1'
  await assert.rejects(chainReader.network(), /CHAIN_ID/)
})
test('large RPC ranges subdivide, resume deterministically and cannot silently accept a single capped block', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  let calls = 0,
    attempts = 0
  const client = new PolygonReader(
    new Reader(db, {
      budget: 100,
      minDelayMs: 0,
      fetcher: async (_, init) => {
        const { method, params } = JSON.parse(String(init!.body))
        if (method === 'eth_chainId') return Response.json({ jsonrpc: '2.0', id: 1, result: '0x89' })
        const [{ fromBlock, toBlock }] = params
        attempts++
        if (fromBlock !== toBlock)
          return Response.json({ jsonrpc: '2.0', id: 1, error: { code: -32005 } })
        calls++
        return Response.json({ jsonrpc: '2.0', id: 1, result: fromBlock === '0x5' ? [{}] : [] })
      },
    }),
  )
  const first = await client.discover(addr(1), 1, 4, 'run')
  assert.equal(first.proofs.length, 24)
  assert.equal(calls, 24)
  const before = attempts
  const second = await client.discover(addr(1), 1, 4, 'run')
  assert.deepEqual(first, second)
  assert.equal(calls, 24)
  assert.equal(attempts, before, 'the range-limit responses must also survive a retry')
  const ref = first.proofs[0]
  db.recordBlock(block, id(1), ref)
  assert.equal(db.recordBlock({ ...block, hash: id(202) }, id(1), ref), true)
  await client.discover(addr(1), 1, 4, 'run')
  assert.equal(calls, 48, 'a fork invalidates both leaves and split decisions')
  await assert.rejects(client.discover(addr(1), 5, 5, 'run', 1, 1), /BLOCK_LOG_LIMIT/)
})

const pmRegistry = (
  ['manager', 'v3', 'binaryModule', 'negRiskModule', 'autoRedeemer', 'feeModule', 'negFeeModule'] as const
)
  .map((kind): Contract => ({
    kind,
    address: candidates[kind],
    start: 1,
    through: 86401,
    decimals: 6,
    evidence: 'fixture-pm',
  }))
  .concat(contracts)
test('ledger identity binds Exchange V3, structured migration/neg-risk events and refunds without duplicating transfers', () => {
  const { raw, emit } = rpc()
  const token = (2n << 248n) + (10n << 104n) + 513n,
    part = positionParts(String(token))
  assert.equal(part.arity, 10)
  assert.equal(part.conditionIndex, 2)
  assert.equal(part.module, 2)
  assert.equal(part.outcome, 1)
  emit('manager', topics.single, [id(7), id(2), id(1)], [token, 2000000n])
  emit('v3', topics.orderV2, [id(9), id(1), id(2)], [0n, token, 1000000n, 2000000n, 123n, 0n, 0n])
  emit('negRiskModule', topics.registered, [part.condition, id(88)], [])
  emit('negRiskModule', topics.migrated, [id(1), part.condition, id(token)], [1n, 2000000n])
  emit('negRiskModule', topics.resolvedV3, [part.condition], [32n, 2n, 250000n, 750000n])
  emit('negRiskModule', topics.horizontalSplit, [id(1), part.event, id(2)], [1000000n])
  emit('negRiskModule', topics.horizontalMerge, [id(1), part.event, id(2)], [1000000n])
  emit('negRiskModule', topics.positionConverted, [id(1), part.event, id(2)], [2n, 1000000n])
  emit('negRiskModule', topics.redeemV3, [id(1), id(token), id(2)], [2000000n, 1500000n])
  emit('autoRedeemer', topics.redemption, [id(1), id(token)], [1500000n])
  emit('feeModule', topics.feeRefunded, [id(9), id(1), id(123)], [0n, 29n])
  emit('negFeeModule', topics.legacyRefund, [], [5n, 1n, 0n, 21n])
  const result = decodeReceipt(raw, block, pmRegistry, 'fixture-raw')
  assert.equal(result.receipt.orders[0].fee, '123')
  assert.equal(result.receipt.orders[0].token, String(token))
  assert.equal(result.receipt.transfers.length, 1)
  assert.equal(result.unsupported.length, 0)
  assert.equal(result.actions.length, 10)
  assert.equal(result.actions[0].event, 'registered')
  assert.equal(result.actions.at(-1)?.details.amount, '21')
  const other = structuredClone(raw)
  other.logs[0].address = candidates.ctf
  assert.throws(() => decodeReceipt(other, block, pmRegistry, 'fixture-raw'), /WRONG_POSITION_CONTRACT/)
  emit('ctf', topics.single, [id(7), id(2), id(1)], [token, 2000000n])
  assert.throws(() => decodeReceipt(raw, block, pmRegistry, 'fixture-raw'), /AMBIGUOUS_POSITION_CONTRACT/)
  assert.throws(() => managerPayout('0x' + [32n, 2n, 999999n, 2n].map(word).join('')), /MODULE_PAYOUT/)
  assert.deepEqual(managerPayout('0x' + word(32n) + word(0n)), [])
})
test('both ERC-1155 ledgers are queried at the same height, resolution uses bytes31 and collisions are quarantined', async (t) => {
  const db = new Archive(':memory:')
  t.after(() => db.close())
  const token = String((1n << 248n) + 1n)
  const hits: string[] = []
  let conflict = false
  const source = new Reader(db, {
    budget: 40,
    minDelayMs: 0,
    fetcher: async (_, init) => {
      const { method, params } = JSON.parse(String(init?.body))
      let result: unknown = '0x89'
      if (method === 'eth_getBlockByNumber')
        result = {
          number: '0x2',
          timestamp: '0x' + block.at.toString(16),
          hash: id(2),
          parentHash: id(1),
        }
      if (method === 'eth_call') {
        const { to, data } = params[0]
        assert.equal(params[1], '0x2')
        hits.push(to)
        if (to === candidates.binaryModule) {
          assert.equal(data, '0xe4939c77' + positionParts(token).condition.slice(2))
          result = '0x' + [32n, 2n, 200000n, 800000n].map(word).join('')
        } else
          result =
            '0x' + word(to === candidates.manager ? 100n : conflict && to === candidates.ctf ? 123n : 0n)
      }
      return Response.json({ jsonrpc: '2.0', id: 1, result })
    },
  })
  const reader = new PolygonReader(source)
  const anchor = { ...block, evidence: 'fixture-block', nextAt: block.at + 1 }
  const state = await reader.state(addr(1), anchor, pmRegistry, [token])
  assert.ok(hits.includes(candidates.ctf) && hits.includes(candidates.manager))
  assert.equal(state.issuers[token], candidates.manager)
  assert.equal(state.balances.find((b) => b.asset === token)?.quantity, '100')
  assert.ok(state.proofs[candidates.manager + '/' + token])
  assert.ok(state.proofs[candidates.ctf + '/' + token])
  assert.equal((await reader.moduleResult(candidates.binaryModule, token, block)).numerator, '800000')
  conflict = true
  await assert.rejects(reader.state(addr(1), anchor, pmRegistry, [token]), /AMBIGUOUS_POSITION_CONTRACT/)
  assert.deepEqual(balances(addr(1), pmRegistry, 0, [token]), [])
  const x = account({ pUSD: 25 })
  x.entry('BUY', { 4: 5, pUSD: -2 })
  const split = x.entry('SELL', { 4: -5, pUSD: 3 })
  split.transfers.find((m) => m.asset === '4')!.contract = addr(46)
  assert.deepEqual(x.result().reasons, ['AMBIGUOUS_POSITION_CONTRACT'])
})

test('295 dual-issuer balances resume after the 500th request, bind the fork and keep unrelated wallets isolated', async (t) => {
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')
  const { schedule, workOnce, inspectJob } = await import('../../scripts/reconciliation/jobs')
  const directory = mkdtempSync(join(tmpdir(), 'of-state-'))
  const filename = join(directory, 'state.sqlite')
  let db = new Archive(filename)
  t.after(() => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const tokens = Array.from({ length: 295 }, (_, i) => String(i + 1))
  const registry = [
    ...pmRegistry,
    ...(['USDC', 'USDC.e'] as const).map((kind) => ({
      ...contracts[1],
      kind,
      address: candidates[kind],
    })),
  ]
  const plan = {
    task: 'state',
    period: 'day',
    wallet: addr(1),
    start: begin,
    end,
    run: 'restart',
    budget: 500,
    registry,
    tokens,
    anchor: { ...block, nextAt: block.at + 1, evidence: 'fixture' },
  } as const
  let reads = 0,
    time = begin,
    headerReads = 0
  const calls = new Set<string>()
  const run = () =>
    workOnce(
      db,
      {
        minDelayMs: 0,
        fetcher: async (_, init) => {
          const { method, params } = JSON.parse(String(init?.body))
          let result: unknown = '0x89'
          if (method === 'eth_getBlockByNumber') {
            headerReads++
            result = {
              number: '0x2',
              hash: block.hash,
              parentHash: id(1),
              timestamp: '0x' + block.at.toString(16),
            }
          }
          if (method === 'eth_call') {
            reads++
            calls.add(JSON.stringify(params))
            result = '0x' + word(params[0].to === candidates.manager ? 123n : 0n)
          }
          return Response.json({ jsonrpc: '2.0', id: 1, result })
        },
      },
      () => time,
    )
  assert.throws(() => schedule(db, { ...plan, budget: 2 }), /INVALID_PLAN/)
  const job = schedule(db, plan, time)
  assert.equal((await run()).state, 'ready')
  assert.equal(reads, 498)
  assert.equal(inspectJob(db, job).result, null)
  db.close()
  db = new Archive(filename)
  time += 10
  assert.equal((await run()).state, 'done')
  const saved = inspectJob(db, job)
  assert.equal(Object.keys(saved.result.proofs).length, 593)
  assert.equal(saved.result.balances.find((v: { asset: string }) => v.asset === '295').quantity, '123')
  assert.equal(calls.size, 593)
  assert.equal(reads, 593)
  assert.equal(headerReads, 3)
  const previous = schedule(db, { ...plan, tokens: ['295'] }, time)
  assert.equal((await run()).state, 'done')
  assert.equal(reads, 593)
  schedule(db, { ...plan, wallet: addr(2), tokens: ['295'] }, time)
  assert.equal((await run()).state, 'done')
  assert.equal(reads, 598)
  const bad = saved.result.proofs['pUSD']
  const original = saved.result.proofs['USDC']
  db.sql.prepare('UPDATE page_receipts SET artifact=? WHERE artifact=?').run(bad, original)
  const substituted = schedule(db, { ...plan, tokens: ['1', '2'] }, time)
  assert.equal((await run()).state, 'review')
  assert.equal(inspectJob(db, substituted).failure, 'RPC_CHECKPOINT')
  assert.equal(reads, 598)
  // An observed switch away and back to the same hash still starts a new generation.
  db.recordBlock({ ...block, hash: id(999) }, id(1), bad)
  db.recordBlock(block, id(1), bad)
  const fresh = schedule(db, { ...plan, tokens: ['295'] }, time)
  assert.notEqual(fresh, previous)
  for (let i = 0; i < 2; i++) {
    const orphan = await run()
    assert.equal(orphan.state, 'review')
    assert.ok('reason' in orphan && orphan.reason === 'COMMON_PARENT_REVIEW')
  }
  assert.equal((await run()).state, 'done')
  assert.equal(inspectJob(db, fresh).state, 'done')
  assert.equal(reads, 603)
})
