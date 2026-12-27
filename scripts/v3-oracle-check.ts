// Independent read-only audit. No wallet, signing key, API session or broadcast.
// Uses the fixed three public venues and, for a settlement, the pinned testnet RPC.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import {
  decodeFunctionData,
  encodeFunctionData,
  isAddressEqual,
  isHash,
  formatUnits,
  zeroAddress,
  keccak256,
  parseEventLogs,
  stringToHex,
  type Hash,
} from 'viem'
import { V3Reader } from '../src/v3/reader'
import { abi, oracleAbi } from '../src/v3/contract'
import { assertNetwork, publicV3 } from '../src/v3/config'
import {
  fetchObservation,
  parseObservation,
  isOracleAsset,
  oracleAssets,
  oracleSources,
  oracleFinalityDelay,
  sourceUrls,
  verifyProof,
  type Observation,
} from '../src/v3/oracle'
import { oracleClose, oracleOpen } from '../tests/v3-oracle-fixture'

function details(observation: Observation) {
  const urls = sourceUrls(observation.asset, observation.closesAt)
  return {
    ...observation,
    startsUTC: new Date((observation.observedAt - 60) * 1000).toISOString(),
    endsUTC: new Date(observation.observedAt * 1000).toISOString(),
    sources: oracleSources.map((name, i) => ({
      name,
      url: urls[i],
      closeUsdE8: observation.pricesE8[i],
    })),
  }
}
async function recheck(observation: Observation) {
  const live = await fetchObservation(observation.asset, observation.closesAt)
  assert.deepEqual(
    live,
    observation,
    'Historical prices differ from the signed or archived candle. Investigate before relying on the result.',
  )
  return live
}

type Decision = 'YES' | 'NO'
type Target = { marketId: number; targetE8: string; result: Decision | null }

function delta(originalE8: string, currentE8: string) {
  const deltaE8 = String(BigInt(currentE8) - BigInt(originalE8))
  return {
    originalE8,
    currentE8,
    deltaE8,
    originalUSD: formatUnits(BigInt(originalE8), 8),
    currentUSD: formatUnits(BigInt(currentE8), 8),
    deltaUSD: formatUnits(BigInt(deltaE8), 8),
  }
}

// The auditor may report a revised close but cannot treat a missing, invalid,
// or differently timed candle as a revision. The same spread cap applies to both.
export function compareHistory(baseline: Observation, current: Observation, targets: Target[] = []) {
  const original = parseObservation(baseline)
  const live = parseObservation(current)
  assert.equal(live.asset, original.asset)
  assert.equal(live.closesAt, original.closesAt)
  assert.equal(live.observedAt, original.observedAt)
  const urls = sourceUrls(original.asset, original.closesAt)
  const sources = oracleSources.map((name, i) => ({
    name,
    url: urls[i],
    ...delta(original.pricesE8[i], live.pricesE8[i]),
  }))
  const markets = targets.map(({ marketId, targetE8, result }) => {
    assert(Number.isSafeInteger(marketId) && marketId > 0 && /^[1-9]\d*$/.test(targetE8))
    const outcome = (price: string): Decision => (BigInt(price) >= BigInt(targetE8) ? 'YES' : 'NO')
    const signedDecision = outcome(original.priceE8)
    const currentDecision = outcome(live.priceE8)
    assert(result === null || result === signedDecision, 'Chain result contradicts the signed price.')
    return {
      marketId,
      targetE8,
      onChainResult: result,
      signedDecision,
      currentDecision,
      changed: signedDecision !== currentDecision,
    }
  })
  return {
    checkedAtUTC: new Date().toISOString(),
    asset: original.asset,
    closesAt: original.closesAt,
    observedAt: original.observedAt,
    baseline: targets.length ? 'signed settlement' : 'archived reference',
    sources,
    median: delta(original.priceE8, live.priceE8),
    markets,
    revised: sources.some((s) => s.deltaE8 !== '0'),
    outcomeChanged: markets.some((m) => m.changed),
  }
}

type Review = ReturnType<typeof compareHistory>
export async function historicalReplay(original: Observation, targets: Target[] = []) {
  const current = await fetchObservation(original.asset, original.closesAt).catch(() => {
    throw Error(
      'HISTORY_UNAVAILABLE ' +
        original.asset +
        ' ' +
        original.closesAt +
        ' requires all three valid prices for the fixed minute.',
    )
  })
  return compareHistory(original, current, targets)
}

export class AuditFailure extends Error {
  constructor(
    message: string,
    readonly report: object,
  ) {
    super(message)
  }
}

export function applyAuditPolicy<T extends object>(
  report: T,
  auditRevisions: boolean,
  settlement?: Review,
  references: Review[] = [],
) {
  const changedReferences = references.filter((row) => row.revised)
  const changedOutcomes = settlement?.markets.filter((m) => m.changed).map((m) => m.marketId) ?? []
  const warnings: string[] = []
  if (changedOutcomes.length)
    warnings.push(
      '[CRITICAL] Replaying corrected historical prices would change the decision for market(s) ' +
        changedOutcomes.join(', ') +
        '.',
    )
  if (changedReferences.length)
    warnings.push(
      '[CRITICAL] Listing reference prices changed for ' +
        changedReferences.map((r) => r.asset).join(', ') +
        '. The original instrument definitions remain pinned.',
    )
  if (settlement?.revised) {
    const sources = settlement.sources
      .filter((s) => s.deltaE8 !== '0')
      .map((s) => s.name + ' ' + s.originalUSD + ' -> ' + s.currentUSD + ' USD')
    warnings.push(
      '[WARNING] Historical price revision. ' +
        sources.join(', ') +
        '. Median ' +
        settlement.median.originalUSD +
        ' -> ' +
        settlement.median.currentUSD +
        ' USD. The on-chain price has not been rewritten.',
    )
  }
  const failed =
    changedOutcomes.length > 0 || changedReferences.length > 0 || (!auditRevisions && warnings.length > 0)
  const output = {
    ...report,
    audit: {
      policy: auditRevisions ? 'audit-revisions' : 'strict',
      status: failed ? 'FAILED' : warnings.length ? 'REVISION_OBSERVED' : 'EXACT_MATCH',
      exactMatch: warnings.length === 0,
      changedOutcomes,
      changedReferences,
      warnings,
    },
  }
  if (failed) throw new AuditFailure(warnings.join(' '), output)
  return output
}

export function parseAuditFlag(args: string[]) {
  const filtered = args.filter((a) => a !== '--audit-revisions')
  assert(args.length - filtered.length <= 1, 'Duplicate audit option.')
  return { auditRevisions: filtered.length !== args.length, args: filtered }
}

export function printAudit(report: unknown) {
  if (report && typeof report === 'object' && 'audit' in report) {
    const audit = report.audit as { warnings: string[] }
    for (const warning of audit.warnings) console.error(warning)
  }
  console.log(JSON.stringify(report, null, 2))
}

export function auditError(error: unknown) {
  if (error instanceof AuditFailure) printAudit(error.report)
  else
    console.error(
      '[FAILED] Incomplete verification.',
      error instanceof Error ? error.message.slice(0, 260) : 'Could not read verified evidence.',
    )
  process.exitCode = 1
}

// Check the first settlement for an asset and deadline. Subsequent calls sharing
// the observation supply an empty proof; they are intentionally not substitutes.
export async function inspectSettlement(hash: Hash) {
  const net = publicV3
  assertNetwork(net)
  assert.equal(net.chainId, 84538453)
  assert(isHash(hash))
  const reader = await V3Reader.open(net)
  const { client } = reader
  const [chainId, tx, receipt] = await Promise.all([
    client.getChainId(),
    client.getTransaction({ hash }),
    client.getTransactionReceipt({ hash }),
  ])
  assert.equal(chainId, net.chainId)
  assert.equal(tx.chainId, net.chainId)
  assert(tx.hash === hash && tx.to && isAddressEqual(tx.to, net.address) && tx.value === 0n)
  assert(receipt.transactionHash === hash && receipt.to && isAddressEqual(receipt.to, net.address))
  assert.equal(receipt.status, 'success')
  assert(!tx.authorizationList?.length && tx.type !== 'eip7702')
  assert(receipt.blockNumber < reader.head.number && receipt.gasUsed > 0n && receipt.gasUsed <= tx.gas)
  assert(
    receipt.logs.length === 2 &&
      receipt.logs.every(
        (log) =>
          !log.removed &&
          isAddressEqual(log.address, net.address) &&
          log.transactionHash === hash &&
          log.blockHash === receipt.blockHash &&
          log.blockNumber === receipt.blockNumber &&
          log.transactionIndex === receipt.transactionIndex,
      ),
  )
  const blockNumber = receipt.blockNumber
  assert(blockNumber >= net.block && tx.blockNumber === blockNumber && tx.blockHash === receipt.blockHash)
  assert(tx.transactionIndex === receipt.transactionIndex && isAddressEqual(tx.from, receipt.from))
  const call = decodeFunctionData({ abi, data: tx.input })
  assert(call.functionName === 'settle', 'Expected a V3 settle transaction')
  const [marketId, proof] = call.args
  assert.equal(proof.length, 386, 'Use the first settlement that supplied the 192-byte attestation.')
  assert.equal(encodeFunctionData({ abi, functionName: 'settle', args: [marketId, proof] }), tx.input)
  const marketContract = { address: net.address, abi, blockNumber }
  const [block, code, verifier, linked, linkedHash, signer, market] = await Promise.all([
    client.getBlock({ blockNumber }),
    client.getCode({ address: net.address, blockNumber }),
    client.getCode({ address: net.oracle, blockNumber }),
    client.readContract({ ...marketContract, functionName: 'oracle' }),
    client.readContract({ ...marketContract, functionName: 'oracleCodeHash' }),
    client.readContract({ address: net.oracle, abi: oracleAbi, blockNumber, functionName: 'signer' }),
    client.readContract({ ...marketContract, functionName: 'market', args: [marketId] }),
  ])
  assert(block.hash === receipt.blockHash && block.transactions[receipt.transactionIndex] === hash)
  assert(code && keccak256(code) === net.runtimeHash)
  assert(verifier && keccak256(verifier) === net.oracleHash && linkedHash === net.oracleHash)
  assert(isAddressEqual(linked, net.oracle) && isAddressEqual(signer, net.signer))
  assert.equal(market.sourceMarketId, marketId)
  assert.equal(market.proofHash, keccak256(proof))
  const asset = oracleAssets.find((symbol) => stringToHex(symbol, { size: 32 }) === market.asset)
  assert(asset, 'Unexpected asset')
  const record = await verifyProof(net, asset, Number(market.closesAt), proof)
  assert.equal(market.price, BigInt(record.priceE8))
  assert.equal(market.observedAt, BigInt(record.observedAt))
  assert(
    block.timestamp >= market.observedAt + BigInt(oracleFinalityDelay) &&
      block.timestamp < market.closesAt + 86400n,
  )
  assert.equal(market.result, market.price >= market.target ? 1n : 2n)
  const events = parseEventLogs({
    abi,
    eventName: 'Resolved',
    strict: true,
    logs: receipt.logs.filter((entry) => isAddressEqual(entry.address, net.address)),
  })
  assert.equal(events.length, 1)
  assert(!events[0].removed && events[0].transactionHash === hash && events[0].blockHash === block.hash)
  const event = events[0].args
  assert.equal(event.id, marketId)
  for (const field of ['price', 'observedAt', 'result', 'proofHash', 'sourceMarketId'] as const) {
    assert.equal(event[field], market[field])
  }
  const burned = market.result === 1n ? market.yesReserve : market.noReserve
  assert.equal(event.burned, burned)
  const transfers = parseEventLogs({ abi, eventName: 'Transfer', strict: true, logs: receipt.logs })
  assert.equal(transfers.length, 1)
  assert(
    isAddressEqual(transfers[0].args.from, net.address) &&
      transfers[0].args.to === zeroAddress &&
      transfers[0].args.value === burned,
  )
  const [book, contractResult] = await Promise.all([
    reader.markets({}),
    client.readContract({
      address: net.oracle,
      abi: oracleAbi,
      blockNumber,
      functionName: 'verify',
      args: [market.asset, market.closesAt, proof],
    }),
  ])
  assert.equal(contractResult[0], market.price)
  assert.equal(contractResult[1], market.observedAt)
  const group = book.markets.filter((m) => m.asset === asset && m.closesAt === record.closesAt)
  assert(group.some((m) => m.marketId === Number(marketId) && m.result !== null))
  const targets = group.map((m) => {
    assert(
      m.sourceMarketId === Number(marketId) &&
        m.priceE8 === record.priceE8 &&
        m.proofHash === market.proofHash &&
        m.observedAt === record.observedAt,
    )
    assert(m.result !== 'VOID')
    return { marketId: m.marketId, targetE8: m.targetE8, result: m.result }
  })
  const comparison = await historicalReplay(record, targets)
  assert.equal((await client.getBlock({ blockNumber })).hash, block.hash)
  await reader.confirm()
  return {
    mode: 'settlement and independent historical replay',
    chainId,
    hash,
    block: String(blockNumber),
    blockHash: block.hash,
    contract: net.address,
    oracle: net.oracle,
    signer: net.signer,
    proofHash: market.proofHash,
    marketId: Number(marketId),
    result: market.result === 1n ? 'YES' : 'NO',
    targetE8: String(market.target),
    ...details(record),
    checks: {
      signatureVerified: true,
      oracleCallVerified: true,
      canonicalReceiptVerified: true,
      burnVerified: true,
      groupBlock: reader.header.block,
    },
    comparison,
  }
}

export async function checkSettlement(hash: Hash, auditRevisions = false) {
  const report = await inspectSettlement(hash)
  return applyAuditPolicy(report, auditRevisions, report.comparison)
}

export async function checkOracle(input: string[]) {
  const { auditRevisions, args } = parseAuditFlag(input)
  if (auditRevisions && args[0] !== '--transaction')
    throw Error('Use --audit-revisions with --transaction and the first settlement hash.')
  if (!args.length) return { mode: 'BTC sample', ...details(await recheck(oracleClose[0])) }
  if (args.length === 1 && args[0] === '--fixtures') {
    const rows = []
    for (const r of [...oracleOpen, ...oracleClose]) {
      const checked = await recheck(r)
      rows.push({ asset: checked.asset, closesAt: checked.closesAt, priceE8: checked.priceE8 })
    }
    return { mode: 'historical replay', candlesChecked: rows.length * oracleSources.length, rows }
  }
  if (
    args.length === 3 &&
    args[0] === '--asset' &&
    isOracleAsset(args[1]) &&
    /^[1-9]\d{8,11}$/.test(args[2])
  ) {
    return { mode: 'public markets only', ...details(await fetchObservation(args[1], Number(args[2]))) }
  }
  if (args.length === 2 && args[0] === '--transaction' && isHash(args[1])) {
    const hash = args[1].toLowerCase() as Hash
    return checkSettlement(hash, auditRevisions)
  }
  throw Error(
    'Use --fixtures, --asset BTC 1798341900 or --transaction <first settlement hash> [--audit-revisions].',
  )
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  checkOracle(process.argv.slice(2)).then(printAudit).catch(auditError)
}
