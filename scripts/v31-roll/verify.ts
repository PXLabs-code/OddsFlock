import assert from 'node:assert/strict'
import {
  getAddress,
  getContractAddress,
  isAddressEqual,
  isHash,
  keccak256,
  parseEventLogs,
  type Address,
  type Hash,
} from 'viem'
import { factoryAbi } from '../../src/v31/contracts'
import { listingKey, termsHash } from '../v31-contracts/deploy'
import { verifyBatch } from '../v31-contracts/verify'
import { toPin, type RecordTx } from '../v31-launch/plan'
import { check } from '../v31-keeper/policy'
import { fromChain, occupied, tip, trustRoot } from './anchor'
import {
  calldata,
  listing,
  plans,
  type Certificate,
  type Context,
  type Evidence,
  type RecordRoll,
  type Spec,
} from './plan'

export type Pending = {
  slug: string
  hash: Hash
  from: Address
  nonce: number
  inputHash: Hash
  evidence: Evidence
}
export const priceCap = 4_000_000_000n
export const priority = 1_000_000n
export const perCall = 5_500_000n
export const accountLimit = 40_000_000_000_000_000n

export async function readRoll(ctx: Context, spec: Spec, pending: Pending): Promise<RecordRoll> {
  const { hash, from, nonce, slug, inputHash } = pending
  check(
    isHash(hash) && spec.slug === slug && Number.isInteger(nonce) && nonce >= 0 && nonce <= 3,
    'INVALID_PENDING',
  )
  const evidence = await fromChain(ctx, spec, pending.evidence)
  const data = calldata(spec, evidence)
  check(keccak256(data) === inputHash, 'ROLL_INPUT_MISMATCH')
  const [r, tx, { head }] = await Promise.all([
    ctx.client.getTransactionReceipt({ hash }),
    ctx.client.getTransaction({ hash }),
    tip(ctx),
  ])
  const block = await ctx.client.getBlock({ blockNumber: r.blockNumber })
  check(
    head.number >= block.number + 2n &&
      block.hash === r.blockHash &&
      r.blockHash === tx.blockHash &&
      block.number === r.blockNumber &&
      tx.blockNumber === r.blockNumber &&
      block.transactions[r.transactionIndex] === hash &&
      tx.transactionIndex === r.transactionIndex,
    'UNCONFIRMED_ROLL',
  )
  check(
    r.status === 'success' &&
      !r.contractAddress &&
      r.to &&
      tx.to &&
      isAddressEqual(tx.to, ctx.factory) &&
      isAddressEqual(r.to, ctx.factory) &&
      isAddressEqual(r.from, from) &&
      isAddressEqual(tx.from, from) &&
      tx.hash === hash &&
      r.transactionHash === hash &&
      tx.chainId === ctx.chainId &&
      !tx.authorizationList?.length &&
      tx.type === 'eip1559' &&
      tx.nonce === nonce &&
      tx.value === 0n &&
      tx.input === data &&
      !tx.accessList?.length &&
      tx.gas <= perCall &&
      tx.maxFeePerGas <= priceCap &&
      tx.maxPriorityFeePerGas === priority &&
      r.gasUsed > 0n &&
      r.gasUsed <= tx.gas &&
      r.effectiveGasPrice > 0n &&
      r.effectiveGasPrice <= tx.maxFeePerGas,
    'ROLL_TRANSACTION_MISMATCH',
  )
  const time = Number(block.timestamp)
  check(
    time >= spec.opensAt &&
      time < spec.priorClose + 86400 &&
      time + 900 <= spec.nextClose &&
      BigInt(evidence.source.block) < r.blockNumber &&
      (!evidence.daily || BigInt(evidence.daily.block) < r.blockNumber),
    'OUTSIDE_WINDOW',
  )
  const logs = r.logs.filter((l) => isAddressEqual(l.address, ctx.factory))
  check(
    logs.length === 2 &&
      logs.every((l) => l.blockHash === block.hash && l.transactionHash === hash && !l.removed) &&
      logs[0].logIndex < logs[1].logIndex,
    'ROLL_LOG_MISMATCH',
  )
  const made = parseEventLogs({
    abi: factoryAbi,
    eventName: 'BatchCreated',
    logs: [logs[0]],
    strict: true,
  })
  const rolled = parseEventLogs({ abi: factoryAbi, eventName: 'Rolled', logs: [logs[1]], strict: true })
  check(made.length === 1 && rolled.length === 1, 'ROLL_LOG_MISMATCH')
  const created = made[0].args
  const observed = rolled[0].args
  const { markets, id } = created
  const expected = listing(spec, evidence.source)
  check(
    id > BigInt(ctx.published.length) &&
      id <= BigInt(Number.MAX_SAFE_INTEGER) &&
      created.automatic &&
      created.period === spec.period &&
      created.count === 5n &&
      created.termsHash === termsHash(expected.rows) &&
      isAddressEqual(markets, getContractAddress({ from: ctx.factory, nonce: id })) &&
      isAddressEqual(observed.source, spec.source.net.address) &&
      observed.sourceId === BigInt(spec.source.id) &&
      isAddressEqual(observed.markets, markets) &&
      observed.proofHash === evidence.source.proofHash &&
      observed.anchorE8 === BigInt(evidence.source.observation.priceE8) &&
      observed.closesAt === BigInt(spec.nextClose),
    'ROLL_LOG_MISMATCH',
  )
  const b = await verifyBatch(ctx.client, ctx.factory, id, {
    oracle: ctx.oracle,
    signer: ctx.signer,
    markets,
    period: spec.period,
    definitions: expected.rows,
    automatic: true,
  })
  const [series, ...listed] = await Promise.all([
    occupied(ctx, spec, b.blockNumber),
    ...expected.rows.map((row) =>
      ctx.client.readContract({
        address: ctx.factory,
        abi: factoryAbi,
        blockNumber: b.blockNumber,
        functionName: 'listed',
        args: [listingKey(row)],
      }),
    ),
  ])
  check(
    b.createdAt === block.timestamp &&
      isAddressEqual(series, markets) &&
      listed.every((a) => isAddressEqual(a, markets)),
    'FACTORY_INDEX_MISMATCH',
  )
  check((await ctx.client.getBlock({ blockNumber: r.blockNumber })).hash === block.hash, 'REORG')
  const receipt: RecordTx = {
    kind: slug,
    hash,
    from: getAddress(from),
    to: ctx.factory,
    created: null,
    block: String(block.number),
    blockHash: block.hash,
    nonce,
    gasUsed: String(r.gasUsed),
    gasPrice: String(r.effectiveGasPrice),
    inputHash,
    time,
  }
  return {
    ...evidence,
    receipt,
    pin: toPin(ctx.factory, Number(id), expected, getAddress(markets), receipt, true),
  }
}

export async function verifyCertificate(ctx: Context, candidate: Certificate) {
  const { round, records } = candidate
  check(
    candidate.format === 'predictx-roll/1' &&
      ctx.chainId === candidate.chainId &&
      candidate.factory === ctx.factory &&
      candidate.oracle === ctx.oracle &&
      Array.isArray(records) &&
      records.length === 2,
    'INVALID_CERTIFICATE',
  )
  const specs = plans(ctx, round)
  await trustRoot(ctx, [round])
  const verified: RecordRoll[] = []
  let fee = 0n
  for (const [i, spec] of specs.entries()) {
    const { source, daily, receipt } = records[i]
    const { hash, from, nonce, inputHash } = receipt
    check(
      ![ctx.publisher, ctx.oracle, ctx.signer, ctx.factory].some((a) => isAddressEqual(a, from)),
      'UNSAFE_SENDER',
    )
    check(
      i === 0
        ? nonce === 0 || (round === 'weekly' && nonce === 2)
        : nonce === records[0].receipt.nonce + 1 && from === records[0].receipt.from,
      'INVALID_SEQUENCE',
    )
    const row = await readRoll(ctx, spec, {
      slug: spec.slug,
      hash,
      from,
      nonce,
      inputHash,
      evidence: { source, ...(daily ? { daily } : {}) },
    })
    fee += BigInt(row.receipt.gasUsed) * BigInt(row.receipt.gasPrice)
    verified.push(row)
  }
  check(fee <= accountLimit, 'FEE_CAP')
  const result: Certificate = {
    format: 'predictx-roll/1',
    chainId: ctx.chainId,
    factory: ctx.factory,
    oracle: ctx.oracle,
    round,
    records: verified,
  }
  assert.deepEqual(candidate, result)
  return result
}
