import assert from 'node:assert/strict'
import { getContractAddress, isAddressEqual, parseEventLogs, type Address } from 'viem'
import { publicV3 as net } from '../../src/v3/config'
import { factoryAbi } from '../../src/v31/contracts'
import { verifyBatch, verifyFactory } from '../v31-contracts/verify'
import { client, confirmed } from './network'
import { createBatchData, deployFactoryData, termsHash } from '../v31-contracts/deploy'
import { launchPlan, toPin, type Listing, type RecordTx, type Edition } from './plan'

export async function checkedBatch(
  factory: Address,
  id: number,
  listing: Listing,
  receipt: RecordTx,
  automatic = false,
) {
  const r = await client.getTransactionReceipt({ hash: receipt.hash })
  assert(
    r.to && isAddressEqual(r.to, factory) && r.status === 'success' && r.blockHash === receipt.blockHash,
  )
  const created = parseEventLogs({
    abi: factoryAbi,
    eventName: 'BatchCreated',
    logs: r.logs.filter((l) => isAddressEqual(l.address, factory)),
  })
  assert.equal(created.length, 1)
  const { markets, period, count, termsHash: digest, id: batch, automatic: generated } = created[0].args
  assert(
    batch === BigInt(id) &&
      period === listing.period &&
      count === BigInt(listing.rows.length) &&
      generated === automatic,
  )
  assert.equal(digest, termsHash(listing.rows))
  const verified = await verifyBatch(client, factory, batch, {
    oracle: net.oracle,
    signer: net.signer,
    period: listing.period,
    definitions: listing.rows,
    markets,
    automatic,
  })
  assert.equal(Number(verified.createdAt), receipt.time)
  return toPin(factory, id, listing, markets, receipt, automatic)
}

export async function checkPublisher(e: Edition) {
  assert(e.chainId === 84538453 && e.oracle === net.oracle && e.signer === net.signer)
  const { factory, publisher } = e
  assert.equal(factory, getContractAddress({ from: publisher, nonce: 0n }))
  const plan = launchPlan(e.anchors)
  assert(e.transactions.length === 1 + plan.length && e.published.length === plan.length)
  assert.deepEqual(
    e.transactions[0],
    await confirmed(
      'factory',
      e.transactions[0].hash,
      publisher,
      0,
      undefined,
      deployFactoryData(net.oracle, publisher),
    ),
  )
  const f = await verifyFactory(client, factory, { oracle: net.oracle, signer: net.signer, publisher })
  assert(
    f.batchCount >= BigInt(plan.length) && f.publisherUntil === BigInt(e.transactions[0].time) + 86400n,
  )
}
export async function checkBootMarket(e: Edition, i: number) {
  const listing = launchPlan(e.anchors)[i]
  const tx = e.transactions[i + 1]
  assert.deepEqual(
    tx,
    await confirmed(
      listing.slug,
      tx.hash,
      e.publisher,
      i + 1,
      e.factory,
      createBatchData(listing.period, listing.rows),
    ),
  )
  assert.deepEqual(e.published[i], await checkedBatch(e.factory, i + 1, listing, tx))
  return e.published[i]
}
