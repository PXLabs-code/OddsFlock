import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test, type TestContext } from 'node:test'
import { numberToHex, zeroHash } from 'viem'
import { identity, publicV3 } from '../../src/v3/config'
import type { V3Market } from '../../src/v3/types'
import { keeperMarket, keeperSnapshot } from '../../src/v31/keeper/status'
import {
  checkSender,
  checkTargets,
  estimateSweep,
  gasPolicy,
  jobKey,
  jobsFor,
  maxGas,
  maxFee,
  parseKeeperArgs,
  unix,
  type Job,
} from '../../scripts/v31-keeper/policy'
import { Journal, review, type RecordTx } from '../../scripts/v31-keeper/journal'
import { Control, errorCode } from '../../scripts/v31-keeper/control'

const scope =
  'v3:3-10,btc-hour-a:1-25,eth-hour-a:1-25,btc-hour-b:1-25,eth-hour-b:1-25,daily:1-2,weekly:1-2'
const flags = ['--execute-vibenet', '--ephemeral-faucet', '--once']
const known = parseKeeperArgs(['--scope', scope])
const target = known.targets[0]
const job = (id: number) => ({ target, id })
const hash = (n: number) => numberToHex(n, { size: 32 })
const start = 1798341900
const m: V3Market = {
  marketId: 3,
  asset: 'BTC',
  targetE8: '1000',
  closesAt: start,
  yesBps: 5000,
  noBps: 5000,
  yesReserveMicro: '1000',
  noReserveMicro: '1000',
  volumeMicro: '0',
  collateralMicro: '0',
  result: null,
  status: 'open',
  priceE8: '0',
  observedAt: 0,
  proofHash: zeroHash,
  sourceMarketId: 0,
  candleEndsAt: start + 60,
  submitBefore: start + 86400,
  question: 'BTC/USD',
}
const block = { height: '21', hash: hash(123), time: start + 660 }
function state(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'keeper-test-'))
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  return dir
}

test('public status uses the full minute plus 600 seconds and preserves a shared lock after expiry', () => {
  assert.throws(() => keeperMarket(m, NaN))
  assert.equal(keeperMarket(m, start - 1).state, 'open')
  assert.equal(keeperMarket(m, start).state, 'waiting')
  assert.equal(keeperMarket(m, start + 659).action, null)
  assert.equal(keeperMarket(m, start + 660).state, 'eligible')
  assert.equal(keeperMarket(m, m.submitBefore - 1).action, 'settle')
  assert.equal(keeperMarket(m, m.submitBefore).action, 'voidMarket')
  const shared = { ...m, sourceMarketId: 2, proofHash: hash(1), priceE8: '1000' }
  assert.equal(keeperMarket(shared, m.submitBefore + 1).state, 'shared')
  assert.equal(keeperMarket({ ...shared, result: 'YES' }, m.submitBefore).action, null)
  assert.equal(keeperMarket({ ...m, result: 'VOID' }, m.submitBefore).nextCheckAt, null)
  const snapshot = keeperSnapshot({
    ...identity(publicV3),
    block,
    count: 2,
    totalCollateralMicro: '0',
    markets: [m, { ...m, marketId: 4, closesAt: start + 1000, candleEndsAt: start + 1060 }],
  })
  assert.equal(snapshot.nextCheckAt, block.time)
  assert.equal(snapshot.counts.eligible, 1)
  assert.equal(snapshot.counts.open, 1)
})

test('only published scopes, explicit dedicated credentials, finite UTC deadlines and bounded IDs are accepted', () => {
  assert.equal(parseKeeperArgs([]).targets[0].ids.length, 34)
  assert.equal(known.execute, false)
  assert.equal(known.allowVoid, false)
  assert.equal(jobsFor(known.targets).length, 112)
  assert.equal(new Set(jobsFor(known.targets).map(jobKey)).size, 112)
  assert.equal(parseKeeperArgs(['--scope', scope, ...flags]).execute, true)
  assert.equal(
    parseKeeperArgs(
      ['--markets', '3-10', '--execute-vibenet', '--key-fd3', '--until', '2026-12-28T05:40:00Z'],
      Date.parse('2026-12-27T06:00:00Z') / 1000,
    ).allowVoid,
    false,
  )
  for (const args of [
    ['--scope', 'v3:1,v3:2'],
    ['--scope', 'v3:3-4', '--series', 'v3'],
    ['--scope', 'v3:1,not-a-series:1'],
    ['--markets', '0'],
    ['--markets', '1-35'],
    ['--markets', '3-1'],
    ['--markets', '-1'],
    ['--series', 'v3', '--series', 'v3'],
    ['--scope', 'v3:1,'],
    ['--series', 'v3:1'],
    ['--until', '2026-12-28T05:40:00Z'],
    ['--once'],
    ['--key-fd3'],
    ['--allow-void'],
    ['--ephemeral-faucet'],
    ['--rpc', 'https://example.invalid'],
    ['--private-key', 'redacted'],
    [...flags],
    [...flags, '--key-fd3', '--markets', '1'],
    [...flags, '--until', '2026-12-01T00:00:00Z', '--markets', '1'],
    ['--review', '--reconcile'],
    ['--review', ...flags, '--markets', '1'],
    ['--reconcile', ...flags, '--markets', '1'],
    ['--execute-vibenet', '--once', '--markets', '1'],
    ['--execute-vibenet', '--ephemeral-faucet', '--markets', '1'],
  ])
    assert.throws(() => parseKeeperArgs(args))
  for (const d of [
    '2026-12-27',
    '2026-12-27T05:00:00Z',
    '2026-12-28T06:00:01Z',
    '2026-02-30T10:00:00Z',
  ]) {
    assert.throws(() =>
      parseKeeperArgs(
        ['--markets', '1', '--execute-vibenet', '--key-fd3', '--until', d],
        Date.parse('2026-12-27T06:00:00Z') / 1000,
      ),
    )
  }
  for (const bad of [
    { ...target, origin: 'https://example.invalid' },
    { ...target, net: { ...target.net, rpc: 'https://example.invalid' } },
    { ...target, net: { ...target.net, chainId: 31337 as const } },
    { ...target, ids: [1, 1] },
    { ...target, slug: 'daily' },
  ])
    assert.throws(() => checkTargets([bad]))
  for (const address of [publicV3.address, publicV3.oracle, publicV3.signer])
    assert.throws(() => checkSender([target], address), /UNSAFE_SIGNER/)
})

test('per-transaction caps and gas projection distinguish shared and first calls', () => {
  const price = 1001000000n
  const quotes = estimateSweep(
    [
      keeperMarket(m, start),
      keeperMarket({ ...m, marketId: 4 }, start),
      keeperMarket({ ...m, marketId: 6, result: 'VOID' }, m.submitBefore),
    ],
    price,
  )
  assert.equal(quotes.first, 1)
  assert.equal(quotes.shared, 1)
  assert.equal(BigInt(quotes.estimateWei), (185917n + 78093n) * price)
  assert.equal(
    BigInt(quotes.projectedReserveWei),
    gasPolicy(185917n, price).reserved + gasPolicy(78093n, price).reserved,
  )
  assert.throws(() => gasPolicy(500000n, price), /FEE_CAP/)
  assert.throws(() => gasPolicy(78093n, 2_000_000_000n), /FEE_CAP/)
  assert.throws(() => gasPolicy(0n, price), /FEE_CAP/)
})

test('lease replacement fences the prior owner and a conflicting faucet reservation rolls back completely', (t) => {
  let clock = 100
  const dir = state(t)
  const db = new Journal(dir, () => clock)
  try {
    assert.throws(() => new Journal(dir, () => clock), /KEEPER_ACTIVE/)
    clock = 281
    const second = new Journal(dir, () => clock)
    try {
      assert.throws(() => db.guard(), /LEASE_LOST/)
      db.close()
      second.guard()
      second.markFaucet([job(3)], publicV3.address)
      assert.throws(() => second.markFaucet([job(4), job(3)], publicV3.oracle), /FAUCET_ALREADY_RESERVED/)
      second.markFaucet([job(4)], publicV3.oracle)
      assert.throws(() => second.markFaucet([job(4)], publicV3.address), /FAUCET_ALREADY_RESERVED/)
    } finally {
      second.close()
    }
  } finally {
    db.close()
  }
})

test('cross-contract candles are pinned to one proof and concurrent review does not perturb the execution lease', (t) => {
  const dir = state(t)
  const db = new Journal(dir)
  try {
    const [daily, weekly] = known.targets.slice(-2)
    db.pin(daily, 'BTC', start, '1000', hash(1))
    db.pin(weekly, 'BTC', start, '1000', hash(1))
    assert.throws(() => db.pin(weekly, 'BTC', start, '1001', hash(1)), /ORACLE_FORK/)
    assert.throws(() => db.pin(weekly, 'BTC', start, '1000', hash(2)), /ORACLE_FORK/)
    db.pin(weekly, 'ETH', start, '1000', hash(2))
    const open = keeperMarket(m, start - 1)
    assert.equal(db.observe(target, { ...block, time: start - 1 }, [open]).length, 1)
    assert.equal(db.observe(target, { ...block, time: start - 1 }, [open]).length, 0)
    assert.throws(() => db.observe(target, block, [keeperMarket(m, block.time)]), /NONMONOTONIC_STATE/)
    assert.equal(db.observe(target, { ...block, height: '22' }, [keeperMarket(m, block.time)]).length, 1)
    const history = review(dir, [target])
    assert.equal(history[0].changes.length, 2)
    assert.equal(history[0].changes[1].before.state, 'open')
    assert.equal(history[0].changes[1].after.state, 'eligible')
    db.guard()
  } finally {
    db.close()
  }
})

const record = (j: Job, n: number): RecordTx => ({
  job: jobKey(j),
  sender: publicV3.address,
  nonce: n,
  hash: hash(100 + n),
  inputHash: hash(210 + n),
  action: 'settle',
  result: 'YES',
  sourceMarketId: j.id,
  proofHash: hash(1),
  priceE8: '1000',
  gas: String(maxGas),
  maxFeePerGas: String(maxFee),
  maxPriorityFeePerGas: '1000000',
  plannedBlock: '42',
})
const paid = {
  status: 'confirmed' as const,
  block: '43',
  blockHash: hash(9),
  paid: String(maxFee * maxGas),
}

test('pending reservation survives restart, nonce and job dedupe persist, aggregate fees stop at the account cap', (t) => {
  const dir = state(t)
  const selected = jobsFor(known.targets)
  const tx = record(selected[0], 0)
  let db = new Journal(dir)
  db.reserve(tx)
  db.close()
  db = new Journal(dir)
  try {
    assert.deepEqual(db.pending(), tx)
    assert.throws(() => db.reserve(record(selected[1], 1)), /PENDING_TRANSACTION/)
    assert.throws(
      () => db.finish(tx, { ...paid, paid: String(maxFee * maxGas + 1n) }),
      /INVALID_RECEIPT_COST/,
    )
    db.finish(tx, paid)
    assert.throws(() => db.reserve(record(selected[0], 2)), /DUPLICATE_ATTEMPT/)
    assert.throws(() => db.reserve({ ...record(selected[1], 1), nonce: 0 }), /DUPLICATE_ATTEMPT/)
    for (let i = 1; i < 33; i++) {
      const next = record(selected[i], i)
      db.reserve(next)
      db.finish(next, paid)
    }
    assert.equal(db.spent(publicV3.address), 39_600_000_000_000_000n)
    assert.throws(() => db.reserve(record(selected[33], 33)), /BUDGET_EXCEEDED/)
    assert.equal(db.pending(), undefined)
  } finally {
    db.close()
  }
})

test('deadline, STOP and signal prevent operations, raw exceptions are not exported, unsafe paths fail closed', (t) => {
  const dir = state(t)
  const db = new Journal(dir)
  const signal = new AbortController()
  try {
    const ctl = new Control(db, unix() + 60, signal.signal, () => {})
    ctl.guard()
    assert.throws(() => new Control(db, unix(), signal.signal, () => {}).guard(), /DEADLINE/)
    writeFileSync(join(dir, 'STOP'), '')
    assert.throws(() => ctl.guard(), /OPERATOR_STOP/)
    signal.abort()
    assert.throws(() => ctl.guard(), /OPERATOR_STOP/)
    assert.equal(errorCode(new Error('secret data not for output')), 'OPERATION_UNAVAILABLE')
  } finally {
    db.close()
  }
  const unsafe = state(t)
  chmodSync(unsafe, 0o755)
  assert.throws(() => new Journal(unsafe), /UNSAFE_STATE_PATH/)
  const outer = state(t)
  symlinkSync(dir, join(outer, 'linked'))
  assert.throws(() => new Journal(join(outer, 'linked')), /UNSAFE_STATE_PATH/)
})
