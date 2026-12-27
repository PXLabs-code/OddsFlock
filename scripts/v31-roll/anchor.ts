import assert from 'node:assert/strict'
import { join } from 'node:path'
import {
  getContractAddress,
  isAddressEqual,
  isHash,
  keccak256,
  stringToHex,
  zeroAddress,
  type Address,
  type Hash,
} from 'viem'
import { createV3Client } from '../../packages/agent-client/v3'
import { oracleAbi } from '../../src/v3/contract'
import { verifyProof } from '../../src/v3/oracle'
import { V3Reader } from '../../src/v3/reader'
import { receiptV3 } from '../../src/v3/receipt'
import { factoryAbi } from '../../src/v31/contracts'
import { listingKey } from '../v31-contracts/deploy'
import { verifyFactory } from '../v31-contracts/verify'
import { checkBootMarket, checkPublisher } from '../v31-launch/check'
import { check, unix, type Target } from '../v31-keeper/policy'
import { verifyReport } from '../v31-keeper/report'
import {
  calldata,
  checkContext,
  listing,
  phase,
  plans,
  publication,
  type Anchor,
  type Context,
  type Source,
  type Spec,
  type Evidence,
  type Round,
} from './plan'

export async function tip(ctx: Context) {
  checkContext(ctx)
  const [id, head] = await Promise.all([
    ctx.client.getChainId(),
    ctx.client.getBlock({ blockTag: 'latest' }),
  ])
  const seconds = Number(head.timestamp)
  check(
    id === ctx.chainId &&
      head.number > 0n &&
      head.hash &&
      (id === 31337 || Math.abs(seconds - unix()) < 45),
    'WRONG_CHAIN',
  )
  return { head, seconds, wall: id === 31337 ? seconds : unix() }
}

export async function trustRoot(ctx: Context, rounds: Round[]) {
  await tip(ctx)
  if (ctx.chainId === 84538453) {
    await checkPublisher(publication)
    const sources = new Set(
      rounds
        .flatMap((r) => plans(ctx, r))
        .flatMap((spec) => [spec.source.slug, ...(spec.daily ? [spec.daily.slug] : [])]),
    )
    for (const slug of sources) {
      const i = publication.published.findIndex((p) => p.slug === slug)
      check(i >= 0, 'SOURCE_NOT_PINNED')
      await checkBootMarket(publication, i)
    }
  }
  const root = await verifyFactory(ctx.client, ctx.factory, ctx)
  check(root.batchCount >= BigInt(ctx.published.length), 'FACTORY_MISMATCH')
  const args = { address: ctx.factory, abi: factoryAbi, blockNumber: root.blockNumber }
  const [delay, min, max] = await Promise.all([
    ctx.client.readContract({ ...args, functionName: 'REPORTER_DELAY' }),
    ctx.client.readContract({ ...args, functionName: 'MIN_LEAD' }),
    ctx.client.readContract({ ...args, functionName: 'MAX_LEAD' }),
  ])
  check(delay === 600n && min === 900n && max === 2419200n, 'FACTORY_MISMATCH')
}

function reportGroup(root: string, source: Source, spec: Spec) {
  const ids = source.pin.catalogue.flatMap((row, i) =>
    row.asset === spec.asset && row.closesAt === spec.priorClose ? [i + 1] : [],
  )
  check(
    ids[0] === source.id && ids.length === (spec.round === 'hourly' ? 5 : 1),
    'UNEXPECTED_SOURCE_GROUP',
  )
  const filename =
    [source.net.chainId, source.slug, spec.asset, spec.priorClose, ids[0], ids.at(-1)].join('-') + '.json'
  return { file: join(root, 'reports', filename), ids }
}
export function keeperFiles(root: string, spec: Spec) {
  return [spec.source, ...(spec.daily ? [spec.daily] : [])].map((s) => reportGroup(root, s, spec).file)
}
async function reportHash(root: string, source: Source, spec: Spec): Promise<Hash> {
  const { file, ids } = reportGroup(root, source, spec)
  const target: Target = { slug: source.slug, net: source.net, origin: source.origin, ids }
  const record = await verifyReport(file, source.net.chainId === 31337 ? target : undefined)
  check(
    record.series === source.slug &&
      record.contract === source.net.address &&
      record.asset === spec.asset &&
      record.closesAt === spec.priorClose &&
      record.verifiedReceipts === ids.length &&
      record.observedOnly === 0 &&
      record.markets.length === ids.length &&
      record.markets.every(
        (m, i) =>
          m.marketId === ids[i] &&
          m.sourceMarketId === source.id &&
          !!m.tx &&
          (m.result === 'YES' || m.result === 'NO'),
      ),
    'PARTIAL_SOURCE',
  )
  return record.markets[0].tx!.hash
}

// The source must be the first actual lock. Its transaction, signed proof,
// contract fields and USD median are checked independently of any local file.
async function anchor(
  ctx: Context,
  spec: Spec,
  source: Source,
  hash: Hash,
  requireArchive: boolean,
): Promise<Anchor> {
  check(isHash(hash), 'INVALID_ANCHOR')
  const { net, id, slug, pin } = source
  const reader = await V3Reader.open(net)
  const [m, r, batch] = await Promise.all([
    reader.market(id),
    receiptV3(reader, hash),
    ctx.client.readContract({
      address: ctx.factory,
      abi: factoryAbi,
      blockNumber: reader.head.number,
      functionName: 'batchId',
      args: [net.address],
    }),
  ])
  check(
    batch === BigInt(pin.batch) &&
      m.asset === spec.asset &&
      m.closesAt === spec.priorClose &&
      m.targetE8 === pin.catalogue[id - 1].targetE8 &&
      m.sourceMarketId === id &&
      (m.result === 'YES' || m.result === 'NO') &&
      r.status === 'confirmed' &&
      r.action === 'settle' &&
      r.marketId === id &&
      r.sourceMarketId === id &&
      r.proof &&
      r.proof !== '0x' &&
      r.proofHash === m.proofHash &&
      keccak256(r.proof) === m.proofHash &&
      r.inclusion.time >= spec.opensAt &&
      BigInt(r.confirmations) >= 2n &&
      r.result === m.result &&
      r.priceE8 === m.priceE8 &&
      r.observedAt === m.observedAt,
    'ANCHOR_MISMATCH',
  )
  const [observation, [amount, stamp]] = await Promise.all([
    verifyProof(net, spec.asset, spec.priorClose, r.proof),
    reader.client.readContract({
      address: ctx.oracle,
      abi: oracleAbi,
      blockNumber: reader.head.number,
      functionName: 'verify',
      args: [stringToHex(spec.asset, { size: 32 }), BigInt(spec.priorClose), r.proof],
    }),
  ])
  check(
    amount === BigInt(m.priceE8) &&
      stamp === BigInt(m.observedAt) &&
      observation.priceE8 === m.priceE8 &&
      observation.observedAt === m.observedAt,
    'ANCHOR_MISMATCH',
  )
  if (requireArchive) {
    // This endpoint is queried only after a resolved lock and receipt.
    const ev = await createV3Client({ network: net, origin: source.origin }).oracle({ marketId: id })
    check(ev.proof, 'ARCHIVE_UNAVAILABLE')
    const block = await reader.client.getBlock({ blockNumber: BigInt(ev.block.height) })
    check(
      ev.state === 'resolved' &&
        ev.sourceMarketId === id &&
        ev.proof === r.proof &&
        ev.proofHash === m.proofHash &&
        ev.priceE8 === m.priceE8 &&
        ev.asset === spec.asset &&
        ev.closesAt === m.closesAt &&
        ev.block.hash === block.hash &&
        BigInt(ev.block.time) === block.timestamp &&
        block.number >= BigInt(r.inclusion.height) &&
        observation.pricesE8.every((p, i) => ev.sources[i]?.priceE8 === p),
      'ARCHIVE_MISMATCH',
    )
  }
  await reader.confirm()
  return {
    series: slug,
    contract: net.address,
    marketId: id,
    result: m.result,
    transaction: r.hash,
    block: r.inclusion.height,
    blockHash: r.inclusion.hash,
    proof: r.proof,
    proofHash: r.proofHash,
    observation,
  }
}

function matching(source: Anchor, daily?: Anchor): Evidence {
  if (daily) {
    check(
      source.contract !== daily.contract &&
        source.transaction !== daily.transaction &&
        source.proof === daily.proof &&
        source.proofHash === daily.proofHash,
      'CROSS_SERIES_CONFLICT',
    )
    assert.deepEqual(source.observation, daily.observation)
  }
  return { source, ...(daily ? { daily } : {}) }
}

export async function fromKeeper(ctx: Context, spec: Spec, path: string): Promise<Evidence> {
  const get = async (source: Source) =>
    anchor(ctx, spec, source, await reportHash(path, source, spec), true)
  return matching(await get(spec.source), spec.daily ? await get(spec.daily) : undefined)
}
export async function fromChain(ctx: Context, spec: Spec, prior: Evidence) {
  const source = await anchor(ctx, spec, spec.source, prior.source.transaction, false)
  const daily = spec.daily
    ? await anchor(ctx, spec, spec.daily, prior.daily!.transaction, false)
    : undefined
  const actual = matching(source, daily)
  assert.deepEqual(prior, actual)
  return actual
}

export async function occupied(ctx: Context, spec: Spec, blockNumber: bigint) {
  return ctx.client.readContract({
    address: ctx.factory,
    abi: factoryAbi,
    blockNumber,
    functionName: 'series',
    args: [stringToHex(spec.asset, { size: 32 }), spec.period, BigInt(spec.nextClose)],
  })
}

export async function prepare(ctx: Context, spec: Spec, evidence: Evidence, from: Address) {
  const expected = plans(ctx, spec.round).find((p) => p.slug === spec.slug)
  assert.deepEqual(spec, expected)
  await verifyFactory(ctx.client, ctx.factory, ctx)
  const e = await fromChain(ctx, spec, evidence)
  const rows = listing(spec, e.source).rows
  const { head, seconds, wall } = await tip(ctx)
  check(phase(spec, seconds, wall) === 'ready', 'OUTSIDE_WINDOW')
  const base = { address: ctx.factory, abi: factoryAbi, blockNumber: head.number }
  const [series, batches, ...listed] = await Promise.all([
    occupied(ctx, spec, head.number),
    ctx.client.readContract({ ...base, functionName: 'batchCount' }),
    ...rows.map((d) =>
      ctx.client.readContract({ ...base, functionName: 'listed', args: [listingKey(d)] }),
    ),
  ])
  check(series === zeroAddress && listed.every((v) => v === zeroAddress), 'ALREADY_LISTED')
  const data = calldata(spec, e)
  const [call, gas, gasPriceWei] = await Promise.all([
    ctx.client.simulateContract({
      ...base,
      account: from,
      functionName: 'roll',
      args: [spec.source.net.address, BigInt(spec.source.id), spec.period, e.source.proof],
    }),
    ctx.client.estimateGas({ account: from, to: ctx.factory, data, value: 0n }),
    ctx.client.getGasPrice(),
  ])
  const expectedAddress = getContractAddress({ from: ctx.factory, nonce: batches + 1n })
  check(isAddressEqual(call.result, expectedAddress), 'SIMULATION_MISMATCH')
  check((await ctx.client.getBlock({ blockNumber: head.number })).hash === head.hash, 'REORG')
  return { data, gas, gasPriceWei, gasLimit: head.gasLimit }
}
