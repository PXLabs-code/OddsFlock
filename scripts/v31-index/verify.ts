import assert from 'node:assert/strict'
import { isHash, type Hash } from 'viem'
import { V3Reader } from '../../src/v3/reader'
import { receiptV3 } from '../../src/v3/receipt'
import { pins } from '../../src/v31/series/pins'
import { seriesBySlug } from '../../src/v31/series/registry'
import type { VerifiedRoll } from '../../src/v31/verified'
import { check, checkTargets, jobKey, type Target } from '../v31-keeper/policy'
import { verifyReportBlock } from '../v31-keeper/report'
import { official, type Anchor, type Certificate } from '../v31-roll/plan'
import { verifyCertificate } from '../v31-roll/verify'
import type { Receipt } from './project'

function targetOf(slug: string, ids: number[], loopback?: Target): Target {
  if (loopback) {
    check(loopback.net.chainId === 31337 && loopback.slug === slug, 'INDEX_UNSUPPORTED_DEPLOYMENT')
    checkTargets([loopback])
    return loopback
  }
  const item = seriesBySlug(slug)
  check(item, 'INDEX_UNKNOWN_SERIES')
  const target = { slug, ids, net: item.net }
  checkTargets([target])
  return target
}

// The keeper report verifier already checks the exact transaction, market,
// event and on-chain proof. Re-read the actual inclusion block to derive the
// UTC latency independently of the reporter and the operator's wall clock.
export async function keeperReceipts(
  file: string,
  loopback?: Target,
  signal?: AbortSignal,
): Promise<Receipt[]> {
  const { summary: report, reader } = await verifyReportBlock(file, loopback, signal)
  const target = targetOf(
    report.series,
    report.markets.map((m) => m.marketId),
    loopback,
  )
  const rows: Receipt[] = []
  // A terminal state alone does not attribute a receipt. For every actual
  // receipt perform a second block read, independent of the receipt decoder.
  const recorded = report.markets.flatMap((row) => (row.tx ? [{ row, tx: row.tx }] : []))
  for (let start = 0; start < recorded.length; start += 5) {
    signal?.throwIfAborted()
    const batch = recorded.slice(start, start + 5)
    const blocks = await Promise.all(
      batch.map(({ tx }) => reader.client.getBlock({ blockNumber: BigInt(tx.block) })),
    )
    for (const [offset, { row, tx }] of batch.entries()) {
      const { hash, block, blockHash } = tx
      const included = blocks[offset]
      check(
        included.number === BigInt(block) &&
          included.hash === blockHash &&
          included.transactions.includes(hash) &&
          reader.head.number > included.number,
        'INDEX_BLOCK_MISMATCH',
      )
      rows.push({
        series: target.slug,
        contract: target.net.address,
        marketId: row.marketId,
        hash,
        block,
        time: Number(included.timestamp),
        result: row.result,
        sourceMarketId: row.sourceMarketId,
        priceE8: row.priceE8,
        proofHash: row.proofHash,
      })
    }
  }
  signal?.throwIfAborted()
  await reader.confirm()
  return rows
}

type History = {
  event: 'history'
  series: string
  job: string
  hash?: Hash
  receipt: null | { status: 'confirmed' | 'failed'; block: string; blockHash: Hash; paid: string }
}
// Optional keeper --review history. This closes gaps between group reports
// and can attest an actual reverted transaction. Never infer an outcome from
// local error strings, local approval or a missing receipt.
export async function reviewedReceipt(item: History, loopback?: Target): Promise<Receipt | undefined> {
  check(
    item?.event === 'history' && typeof item.job === 'string' && typeof item.series === 'string',
    'INDEX_INVALID_HISTORY',
  )
  const id = Number(item.job.split(':').at(-1))
  const target = targetOf(item.series, [id], loopback)
  check(target.ids.includes(id) && item.job === jobKey({ target, id }), 'INDEX_INVALID_HISTORY')
  if (item.receipt === null) return
  check(item.hash && isHash(item.hash) && item.receipt, 'INDEX_INVALID_HISTORY')
  const reader = await V3Reader.open(target.net)
  const r = await receiptV3(reader, item.hash)
  check(
    r.status === item.receipt.status &&
      r.marketId === id &&
      ['settle', 'voidMarket'].includes(r.action) &&
      r.inclusion.height === item.receipt.block &&
      r.inclusion.hash === item.receipt.blockHash &&
      r.gasPaidWei === item.receipt.paid &&
      BigInt(r.confirmations) >= 2n &&
      (r.status === 'failed' || !!r.result),
    'INDEX_HISTORY_MISMATCH',
  )
  await reader.confirm()
  return {
    series: item.series,
    marketId: id,
    contract: target.net.address,
    hash: r.hash,
    block: r.inclusion.height,
    time: r.inclusion.time,
    result: r.result ?? null,
    sourceMarketId: r.sourceMarketId ?? null,
    priceE8: r.priceE8 ?? null,
    proofHash: r.proofHash ?? null,
  }
}

function linkSource(anchor: Anchor, receipts: readonly Receipt[]) {
  const accepted = receipts.find((r) => r.hash === anchor.transaction)
  check(
    accepted &&
      accepted.series === anchor.series &&
      accepted.marketId === anchor.marketId &&
      accepted.contract === anchor.contract &&
      accepted.result === anchor.result &&
      accepted.proofHash === anchor.proofHash &&
      accepted.block === anchor.block &&
      accepted.sourceMarketId === anchor.marketId &&
      accepted.priceE8 === anchor.observation.priceE8,
    'INDEX_MISSING_ANCHOR',
  )
}
export async function rollReceipts(
  certificate: Certificate,
  receipts: readonly Receipt[],
): Promise<VerifiedRoll[]> {
  const signed = await verifyCertificate(official, certificate)
  return signed.records.map(({ source, daily, pin, receipt }) => {
    const published = pins.find((p) => p.slug === pin.slug)
    check(published && published.automatic, 'INDEX_ROLL_NOT_PUBLISHED')
    assert.deepEqual(published, pin)
    linkSource(source, receipts)
    if (daily) linkSource(daily, receipts)
    return {
      slug: pin.slug,
      contract: pin.address,
      hash: receipt.hash,
      block: receipt.block,
      confirmedAt: receipt.time,
      sourceSeries: source.series,
      sourceMarketId: source.marketId,
      proofHash: source.proofHash,
      marketCount: pin.catalogue.length,
    }
  })
}
