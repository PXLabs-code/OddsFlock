import assert from 'node:assert/strict'
import { test } from 'node:test'
import { keccak256, zeroHash } from 'viem'
import { identity, publicV3 } from '../src/v3/config'
import { settlementReady, checkReview, freezeSettlement } from '../src/v3/settlement'
import type { V3Evidence, V3Intent, V3Market } from '../src/v3/types'

const proof = '0xab' as const
const proofHash = keccak256(proof)
const terms = { marketId: 2, asset: 'BTC', closesAt: 3600, candleEndsAt: 3660, submitBefore: 90000 }
const from = '0x1111111111111111111111111111111111111111'
const shared: V3Intent = { from, marketId: 2, action: 'settle', proof: '0x' }
const market: V3Market = {
  ...terms,
  targetE8: '5009000000000',
  question: 'BTC',
  yesBps: 5000,
  noBps: 5000,
  yesReserveMicro: '10000000000',
  noReserveMicro: '10000000000',
  collateralMicro: '0',
  volumeMicro: '0',
  status: 'closed',
  result: null,
  priceE8: '4920000000000',
  observedAt: 3660,
  proofHash,
  sourceMarketId: 1,
}
const waiting: V3Market = {
  ...market,
  priceE8: '0',
  observedAt: 0,
  proofHash: zeroHash,
  sourceMarketId: 0,
}
const observation: V3Evidence = {
  ...identity(publicV3),
  ...terms,
  block: { time: 6810, hash: proofHash, height: '1' },
  sources: [],
  state: 'shared',
  sourceMarketId: 1,
  priceE8: market.priceE8,
  proof: '0x',
  proofHash,
}
test('shared-price settlement requires agreement across book, evidence, simulation and signer preflight', () => {
  assert.equal(settlementReady(waiting, observation), false)
  assert.throws(() => freezeSettlement(shared, waiting, observation))
  const displayed = freezeSettlement(shared, market, observation)
  assert(displayed && Object.isFrozen(displayed))
  checkReview(shared, market, displayed, '2')
  assert.throws(() => checkReview(shared, market, displayed, '1'))
  for (const patch of [
    { sourceMarketId: 0 },
    { priceE8: '4919999999999' },
    { proofHash: keccak256('0xbb') },
    { marketId: 1 },
    { status: 'resolved' as const },
  ]) {
    const stale = { ...market, ...patch }
    assert(!settlementReady(stale, observation))
    assert.throws(() => checkReview(shared, stale, displayed, '2'))
  }
  assert(!settlementReady(market, { ...observation, sourceMarketId: 0 }))
  assert(!settlementReady(market, { ...observation, priceE8: '0' }))
  assert(!settlementReady(market, { ...observation, asset: 'ETH' }))
})
test('a displayed original proof is frozen and cannot silently change to a shared observation', () => {
  const e: V3Evidence = { ...observation, state: 'ready', proof, sourceMarketId: undefined }
  const intent = { ...shared, proof } as const
  const displayed = freezeSettlement(intent, waiting, e)
  e.priceE8 = '5300000000000'
  assert.equal(displayed?.priceE8, market.priceE8)
  checkReview(intent, waiting, displayed, '2')
  assert.throws(() => checkReview(intent, market, displayed, '2'))
  assert.throws(() => freezeSettlement(shared, waiting, e))
  assert(!settlementReady(waiting, { ...e, proof: '0xbb' }))
  assert(!settlementReady(waiting, { ...e, state: 'voidable' }))
  assert(
    !settlementReady(market, {
      ...observation,
      state: 'voidable',
      block: { ...observation.block, time: 90100 },
    }),
  )
})
