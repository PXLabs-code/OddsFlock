import assert from 'node:assert/strict'
import test from 'node:test'
import { keccak256, toHex, zeroAddress, zeroHash } from 'viem'
import { parseLab, parseLive } from '../../src/v32/validate'
import type { FastReport, LiveCheck } from '../../src/v32/model'
import pinned from '../../docs/evidence/v32-local.json'
import { audit } from '../../scripts/v32-run/verify'
import { bankroll, ownerMint } from '../../scripts/v32-run/plan'
import { createLabFixture } from './fixture'

const hash = (token: string) => keccak256(toHex('unit-test/' + token))
const lab = (fast: FastReport | null, local: unknown = null) => ({
  format: 'predictx-lab/1',
  fast,
  local,
})
const invalid = (v: unknown) => assert.throws(() => parseLab(v), { message: 'INVALID_LAB_REPORT' })

test('exact bundled local summary, empty report, local-only report and rejection of extra fields', () => {
  for (const local of [null, pinned]) assert.deepEqual(parseLab(lab(null, local)), lab(null, local))
  for (const changed of [
    { ...pinned, trades: pinned.trades + 1 },
    { ...pinned, duplicateClaims: 1 },
    { ...pinned, proof: { ...pinned.proof, url: 'hidden' } },
    { ...pinned, volumeMicro: '0001' },
    { ...pinned, rejected: [...pinned.rejected, 'extra'] },
    { ...pinned, chainId: 84538453 },
    { ...pinned, elapsedMs: -1 },
  ])
    invalid(lab(null, changed))
  invalid({ format: 'predictx-lab/1', local: null })
  invalid({ ...lab(null), extra: true })
  invalid(Object.create(lab(null)))
  let invoked = false
  const accessor = Object.defineProperty(lab(null), 'fast', {
    enumerable: true,
    get() {
      invoked = true
      return null
    },
  })
  invalid(accessor)
  assert.equal(invoked, false)
})

test('all in-flight snapshots, saved proofs, stale-before-readback ledger and completed offline verification', async () => {
  const { data, frames } = await createLabFixture()
  for (const row of frames) {
    parseLab(lab(row))
    parseLab(lab({ ...row, status: 'stopped' }))
    if (row.receipts.length < 21 || !row.ledger?.revoked) invalid(lab({ ...row, status: 'passed' }))
  }
  assert.deepEqual(parseLab(lab(data, pinned)).fast, data)
  const result = await audit(data, false)
  assert.deepEqual(result, data)
  assert.notEqual(result.ledger, data.ledger)
})

test('altering a nested field, receipt order, metadata, nonce, market or payout fails closed', async () => {
  const { data } = await createLabFixture()
  const cases: Array<(d: FastReport) => void> = [
    (d) => Object.assign(d, { chainId: 31337 }),
    (d) => Object.assign(d, { format: 'predictx-fast/2' }),
    (d) => Object.assign(d.receipts[7], { url: 'unexpected' }),
    (d) => Object.assign(d.bootstrap[0], { key: 'extra' }),
    (d) => Object.assign(d.rounds[0], { wallet: 'extra' }),
    (d) => Object.assign(d.rounds[0].proof![0], { amount: 'extra' }),
    (d) => Object.assign(d.receipts[1], { gasPrice: 1000 }),
    (d) => Object.assign(d.checks, { extra: 0 }),
    (d) => Object.assign(d.ledger!, { token: 'extra' }),
    (d) => {
      d.chainId = 1 as 84538453
    },
    (d) => {
      d.receipts.splice(11, 1)
    },
    (d) => {
      d.receipts[15] = d.receipts[4]
    },
    (d) => {
      d.receipts[10].nonce++
    },
    (d) => {
      d.receipts[7].hash = d.receipts[6].hash
    },
    (d) => {
      d.receipts[2].blockHash = d.receipts[1].blockHash
    },
    (d) => {
      d.receipts[15].block = d.receipts[14].block
    },
    (d) => {
      d.receipts[6].inputHash = hash('wrong')
    },
    (d) => {
      d.receipts[2].to = d.oracle
    },
    (d) => {
      d.receipts[4].from = d.operator
    },
    (d) => {
      d.receipts[1].created = d.oracle
    },
    (d) => {
      d.receipts[4].gasUsed = '2e2'
    },
    (d) => {
      d.receipts[4].gasPrice = '4000000001'
    },
    (d) => {
      d.receipts[4].time = d.firstClose
    },
    (d) => {
      d.receipts[1].time = d.startedAt - 10
    },
    (d) => {
      d.firstClose++
    },
    (d) => {
      d.oracle = d.market
    },
    (d) => {
      d.agent = zeroAddress
    },
    (d) => {
      d.oracleCodeHash = zeroHash
    },
    (d) => {
      d.marketCodeHash = hash('other code')
    },
    (d) => {
      d.rounds[0].proof = null
    },
    (d) => {
      d.rounds[0].proof![0].pricesE8[1] = '01'
    },
    (d) => {
      d.rounds[1].proof![0].fetchedAt++
    },
    (d) => {
      d.rounds[0].proof![0].digest = hash('wrong digest')
    },
    (d) => {
      d.rounds[1].proof![0].proof = d.rounds[1].proof![1].proof
    },
    (d) => {
      d.rounds[2].resultYesMask = 1023
    },
    (d) => {
      d.rounds[2].agentYesMask = 1023
    },
    (d) => {
      d.rounds[1].payoutMicro = '01'
    },
    (d) => {
      d.rounds[1].btcAnchorE8 = '30000'
    },
    (d) => {
      d.rounds[2].settledAt = d.rounds[2].closesAt
    },
    (d) => {
      d.rounds[0].proof![0].priceE8 = '999999999999999999999'
    },
    (d) => {
      d.updatedAt++
    },
    (d) => {
      d.checks.failed = 1
    },
    (d) => {
      d.checks.blockedUnauthorized = 5
    },
    (d) => {
      d.ledger!.nonce++
    },
    (d) => {
      d.ledger!.blockHash = hash('reorg')
    },
    (d) => {
      d.ledger!.collateralMicro = '1'
    },
    (d) => {
      d.ledger!.deltaMicro = '-1'
    },
    (d) => {
      d.ledger!.ownerMicro = '0'
    },
    (d) => {
      d.ledger!.ownerMicro = d.ledger!.balancesMicro = '1'
      d.ledger!.liquidityMicro = String(bankroll + ownerMint - 1n)
    },
    (d) => {
      d.ledger!.revoked = false
    },
  ]
  for (const change of cases) {
    const item = structuredClone(data)
    change(item)
    invalid(lab(item))
    await assert.rejects(audit(item, false))
  }
})
test('browser consistency is separate from signature identity and deployment bytes checked by the offline verifier', async () => {
  const { data } = await createLabFixture()
  const altered = structuredClone(data)
  altered.signer = '0x3333333333333333333333333333333333333333'
  parseLab(lab(altered))
  await assert.rejects(audit(altered, false))
  const deploy = structuredClone(data)
  deploy.receipts[1].inputHash = hash('unrecognized deployment')
  await assert.rejects(audit(deploy, false))
})
test('live checks require a matching completed report, market and reconciled post-release block', async () => {
  const { data, frames } = await createLabFixture()
  const end = data.receipts.at(-1)!
  const live: LiveCheck = {
    format: 'predictx-fast-check/1',
    market: data.market,
    verified: true,
    block: end.block,
    time: end.time,
    settled: 30,
    deltaMicro: '0',
  }
  const later = { ...live, block: String(BigInt(end.block) + 2n), time: end.time + 1 }
  assert.deepEqual(parseLive(live, data), live)
  assert.deepEqual(parseLive(later, data), later)
  const bad = (v: unknown, r = data) =>
    assert.throws(() => parseLive(v, r), { message: 'INVALID_LIVE_CHECK' })
  bad(live, frames.at(-1)!)
  const old = structuredClone(data)
  old.ledger!.balancesMicro = '0'
  bad(live, old)
  for (const changes of [
    { block: '01' },
    { time: end.time - 1 },
    { time: end.time + 1 },
    { market: data.oracle },
    { verified: false },
    { settled: 3 },
    { deltaMicro: '-1' },
    { message: 'extra' },
  ]) {
    bad({ ...live, ...changes })
  }
})
