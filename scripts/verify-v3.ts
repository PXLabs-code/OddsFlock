/**
 * Replay a pinned Base Vibenet launch using read-only RPC and public candle data.
 * No publishing module, signing account, endpoint override or transaction sender.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import {
  decodeFunctionData,
  encodeDeployData,
  getContractAddress,
  isAddress,
  isAddressEqual,
  isHash,
  keccak256,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  type Address,
  type Hash,
  type Hex,
} from 'viem'
import { publicV3 as net } from '../src/v3/config'
import type { V3Receipt } from '../src/v3/types'
import { curveQuote } from '../src/eth/pricing'
import { catalogue } from '../src/v3/catalogue'
import { abi, oracleAbi, oracleRuntimeHash, runtimeHash } from '../src/v3/contract'
import { parseObservation, type Observation } from '../src/v3/oracle'
import { dollar, faucetAmount } from '../src/v3/protocol'
import { V3Reader } from '../src/v3/reader'
import { receiptV3 } from '../src/v3/receipt'
import { release } from '../src/v3/release'
import { bytecode, oracleBytecode } from './v3-bytecode'
import {
  applyAuditPolicy,
  auditError,
  historicalReplay,
  inspectSettlement,
  parseAuditFlag,
  printAudit,
} from './v3-oracle-check'
import { deploymentArgs, terms, type Listing } from './v3-series'

const actions = [
  'deployOracle',
  'deployMarkets',
  'faucet',
  'buy',
  'sell',
  'settle',
  'settleShared',
  'claim',
] as const
type Entry = { action: string; hash: Hash; block: string; gasUsed: string }
type Manifest = {
  chainId: number
  address: Address
  oracle: Address
  signer: Address
  deployer: Address
  oracleRuntimeHash: Hash
  runtimeHash: Hash
  opening: number
  priceReferences: Observation[]
  catalogue: Listing[]
  transactions: Entry[]
}

export function verificationMode(args: string[]) {
  assert(
    args.length === 0 || (args.length === 1 && args[0] === '--pending'),
    'Use no arguments for a completed launch or --pending for the five-transaction precheck.',
  )
  return args.length === 1
}

async function manifest(pending: boolean) {
  const raw = await readFile(new URL('../docs/v3-deployment.json', import.meta.url), 'utf8')
  assert(raw.length < 65536, 'Manifest too large')
  const data = JSON.parse(raw) as Manifest
  assert.equal(net.chainId, 84538453)
  assert.equal(net.rpc, 'https://rpc.vibes.base.org')
  assert.equal(data.chainId, net.chainId)
  assert.equal(data.address, net.address)
  assert.equal(data.oracle, net.oracle)
  assert.equal(data.signer, net.signer)
  assert.equal(data.oracleRuntimeHash, oracleRuntimeHash)
  assert.equal(data.runtimeHash, runtimeHash)
  const from = data.deployer
  assert(isAddress(from) && from !== zeroAddress)
  assert.equal(new Set([from, net.address, net.oracle, net.signer].map((v) => v.toLowerCase())).size, 4)
  assert(isAddressEqual(getContractAddress({ from, nonce: 0n }), net.oracle))
  assert(isAddressEqual(getContractAddress({ from, nonce: 1n }), net.address))
  assert.equal(
    data.transactions.length,
    pending ? 5 : 8,
    'Expected exactly five preliminary or eight complete receipts',
  )
  const hashes = new Set<string>()
  let previous = 0n
  for (const [index, entry] of data.transactions.entries()) {
    assert.equal(entry.action, actions[index])
    assert(isHash(entry.hash) && entry.hash !== zeroHash && !hashes.has(entry.hash))
    hashes.add(entry.hash)
    assert(/^[1-9]\d{0,19}$/.test(entry.block) && BigInt(entry.block) > previous)
    previous = BigInt(entry.block)
    assert(/^[1-9]\d{0,7}$/.test(entry.gasUsed) && BigInt(entry.gasUsed) <= 6000000n)
  }
  assert.equal(data.transactions[0].hash, release.oracleTransaction)
  assert.equal(data.transactions[1].hash, release.transaction)
  assert.equal(data.transactions[1].block, String(net.block))
  assert.equal(release.count, 34)
  const expected = terms(data.priceReferences, data.opening)
  assert.equal(expected.length, 34)
  assert.deepEqual(expected, catalogue)
  assert.deepEqual(data.catalogue, expected)
  for (const reference of data.priceReferences) {
    assert.deepEqual(reference, parseObservation(reference))
    assert.equal(reference.closesAt, data.priceReferences[0].closesAt)
    assert.equal(reference.closesAt % 60, 0)
  }
  return data
}

/** Prove the exact call, inclusion, sender, receiver, gas record and native value for each entry. */
async function inclusion(reader: V3Reader, data: Manifest, index: number) {
  const entry = data.transactions[index]
  const blockNumber = BigInt(entry.block)
  const { client } = reader
  assert(blockNumber < reader.head.number, 'Wait for two confirmations')
  const hash = entry.hash
  const [tx, receipt, block] = await Promise.all([
    client.getTransaction({ hash }),
    client.getTransactionReceipt({ hash }),
    client.getBlock({ blockNumber }),
  ])
  assert.equal(tx.chainId, net.chainId)
  assert.equal(tx.nonce, index)
  assert(!tx.authorizationList?.length && tx.type === 'eip1559' && tx.value === 0n)
  assert(tx.hash === hash && receipt.transactionHash === hash && receipt.status === 'success')
  assert(isAddressEqual(tx.from, data.deployer) && isAddressEqual(receipt.from, data.deployer))
  assert(
    tx.blockNumber === blockNumber && receipt.blockNumber === blockNumber && block.number === blockNumber,
  )
  assert(block.hash === receipt.blockHash && tx.blockHash === block.hash && block.hash !== zeroHash)
  assert(
    tx.transactionIndex === receipt.transactionIndex &&
      block.transactions[receipt.transactionIndex] === hash,
  )
  assert(receipt.gasUsed === BigInt(entry.gasUsed) && receipt.gasUsed <= tx.gas && tx.gas <= 6000000n)
  assert(receipt.effectiveGasPrice <= tx.maxFeePerGas && tx.maxFeePerGas <= 4000000000n)
  assert(
    receipt.logs.every(
      (log) =>
        !log.removed &&
        log.blockHash === block.hash &&
        log.transactionHash === hash &&
        log.blockNumber === blockNumber &&
        log.transactionIndex === receipt.transactionIndex,
    ),
  )
  if (index < 2) {
    const oracle = index === 0
    const address = oracle ? net.oracle : net.address
    assert(
      !tx.to &&
        !receipt.to &&
        receipt.contractAddress &&
        isAddressEqual(receipt.contractAddress, address),
    )
    const definitions = deploymentArgs(data.catalogue)
    const init = oracle
      ? encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [net.signer] })
      : encodeDeployData({ abi, bytecode, args: [net.oracle, oracleRuntimeHash, definitions] })
    assert(tx.input === init, 'Constructor or bytecode mismatch')
    const code = await client.getCode({ address, blockNumber })
    assert(code && keccak256(code) === (oracle ? oracleRuntimeHash : runtimeHash))
    assert(
      block.timestamp >= BigInt(data.opening) && block.timestamp < BigInt(data.catalogue[0].closesAt),
    )
    if (oracle) assert.equal(receipt.logs.length, 0)
    else {
      assert.equal(receipt.logs.length, definitions.length + 1)
      assert(receipt.logs.every((log) => isAddressEqual(log.address, address)))
      const events = parseEventLogs({ abi, logs: receipt.logs, strict: true })
      assert.equal(events.length, receipt.logs.length)
      for (const [i, d] of definitions.entries()) {
        const created = events[i]
        assert(created.eventName === 'MarketCreated')
        assert.deepEqual(created.args, { id: BigInt(i + 1), ...d })
      }
      const mint = events.at(-1)
      assert(mint?.eventName === 'Transfer')
      assert(mint.args.from === zeroAddress && isAddressEqual(mint.args.to, address))
      assert.equal(mint.args.value, BigInt(definitions.length) * faucetAmount)
    }
  } else
    assert(
      tx.to &&
        receipt.to &&
        !receipt.contractAddress &&
        isAddressEqual(tx.to, net.address) &&
        isAddressEqual(receipt.to, net.address),
    )
  return { input: tx.input, gasWei: receipt.gasUsed * receipt.effectiveGasPrice, blockHash: block.hash }
}

/** Compare each exact fill with the AMM on either side of its inclusion block. */
async function verifyTrade(reader: V3Reader, r: V3Receipt, input: Hex, buy: boolean) {
  const call = decodeFunctionData({ abi, data: input })
  assert(call.functionName === 'buy' || call.functionName === 'sell')
  const shares = buy ? 50n : 10n
  assert.equal(call.functionName, buy ? 'buy' : 'sell')
  assert.equal(r.marketId, 1)
  assert.equal(r.side, 'YES')
  assert.equal(r.shares, String(shares))
  assert.equal(r.nonce, buy ? '0' : '1')
  const amount = BigInt(r.amountMicro!)
  assert.equal(call.args[3], amount)
  const height = BigInt(r.inclusion.height)
  const marketAt = (blockNumber: bigint) =>
    reader.client.readContract({
      ...reader.at,
      blockNumber,
      functionName: 'market',
      args: [1n],
    })
  const [before, after] = await Promise.all([marketAt(height - 1n), marketAt(height)])
  assert.equal(curveQuote(before, true, buy, shares, dollar), amount)
  const delta = buy ? amount : -amount
  assert.equal(after.yesReserve, before.yesReserve + delta + (buy ? -shares : shares) * dollar)
  assert.equal(after.noReserve, before.noReserve + delta)
  assert.equal(after.collateral, before.collateral + delta)
  assert.equal(after.volume, before.volume + amount)
}

export async function verifyV3(pending = false, auditRevisions = false) {
  const data = await manifest(pending)
  const reader = await V3Reader.open(net)
  const { markets, count, totalCollateralMicro } = await reader.markets({})
  assert.equal(count, 34)
  assert.equal(markets.length, 34)
  for (const [i, market] of markets.entries()) {
    const { asset, targetE8, closesAt } = market
    assert.equal(market.marketId, i + 1)
    assert.deepEqual({ asset, targetE8, closesAt }, data.catalogue[i])
  }
  let gasWei = 0n
  const results: V3Receipt[] = []
  for (const [index, entry] of data.transactions.entries()) {
    const { input, gasWei: fee, blockHash } = await inclusion(reader, data, index)
    gasWei += fee
    if (index < 2) continue
    // Same inclusion, event, transfer and signature checks as inspectV3Receipt,
    // using one common pinned block for all six application transactions.
    const result = await receiptV3(reader, entry.hash)
    assert.equal(result.status, 'confirmed')
    assert.equal(result.action, entry.action === 'settleShared' ? 'settle' : entry.action)
    assert.equal(result.inputHash, keccak256(input))
    assert.equal(result.inclusion.height, entry.block)
    assert.equal(result.inclusion.hash, blockHash)
    assert.equal(result.gasPaidWei, String(fee))
    assert(isAddressEqual(result.from, data.deployer))
    if (index === 3 || index === 4) await verifyTrade(reader, result, input, index === 3)
    results.push(result)
  }
  const [faucet, buy, sell, settle, shared, claim] = results
  assert.equal(faucet.amountMicro, String(faucetAmount))
  let verifiedSettlement
  let paid = 0n
  if (!pending) {
    assert(settle.marketId === 1 && settle.sourceMarketId === 1 && settle.proof)
    assert(shared.marketId === 2 && shared.sourceMarketId === 1 && shared.proof === undefined)
    assert.equal(shared.proofHash, settle.proofHash)
    assert.equal(shared.priceE8, settle.priceE8)
    assert.equal(shared.observedAt, settle.observedAt)
    assert.equal(claim.marketId, 1)
    paid = settle.result === 'YES' ? 40n * dollar : 0n
    assert.equal(claim.amountMicro, String(paid))
    verifiedSettlement = await inspectSettlement(settle.hash)
    assert.equal(verifiedSettlement.proofHash, settle.proofHash)
    assert.equal(verifiedSettlement.priceE8, settle.priceE8)
    assert.equal(verifiedSettlement.result, settle.result)
    const decisions = verifiedSettlement.comparison.markets
    assert.equal(decisions.length, 2)
    for (const r of [settle, shared]) {
      const decision = decisions.find((m) => m.marketId === r.marketId)
      assert(decision && decision.onChainResult === r.result && decision.signedDecision === r.result)
    }
  }
  const wallet = await reader.portfolio({ from: data.deployer })
  const position = wallet.positions[0]
  assert(wallet.faucetClaimed && wallet.nonce === '2')
  assert(
    position.marketId === 1 &&
      position.yes === '40' &&
      position.no === '0' &&
      position.claimed === !pending,
  )
  assert.equal(position.payoutMicro, String(paid))
  assert(wallet.positions.slice(1).every((p) => p.yes === '0' && p.no === '0' && !p.claimed))
  const expected = faucetAmount - BigInt(buy.amountMicro!) + BigInt(sell.amountMicro!) + paid
  // Compare the actual balance at the evidence cutoff. Later unsolicited token
  // transfers into a publicly visible address cannot change this historic result.
  const lastBlock = BigInt(data.transactions.at(-1)!.block)
  const balance = await reader.client.readContract({
    ...reader.at,
    blockNumber: lastBlock,
    functionName: 'balanceOf',
    args: [data.deployer],
  })
  assert.equal(balance, expected)
  const references = []
  for (const reference of data.priceReferences) {
    references.push(await historicalReplay(reference))
  }
  await reader.confirm()
  const report = {
    mode: pending ? 'five-receipt precheck, settlement pending' : 'complete settlement replay',
    chainId: net.chainId,
    contract: net.address,
    oracle: net.oracle,
    signer: net.signer,
    checkedBlock: reader.header.block,
    marketCount: count,
    totalCollateralMicro,
    referenceCandles: data.priceReferences.length * 3,
    referenceChecks: references.map((r) => ({
      asset: r.asset,
      closesAt: r.closesAt,
      exactMatch: !r.revised,
    })),
    receipts: data.transactions.map(({ action, hash, block }) => ({ action, hash, block })),
    gasPaidWei: String(gasWei),
    buyMicro: buy.amountMicro,
    sellMicro: sell.amountMicro,
    claimMicro: pending ? undefined : String(paid),
    balanceMicro: String(balance),
    position,
    firstSettlement: verifiedSettlement,
    sharedResult: shared?.result,
  }
  return applyAuditPolicy(report, auditRevisions, verifiedSettlement?.comparison, references)
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  Promise.resolve()
    .then(() => {
      const { args, auditRevisions } = parseAuditFlag(process.argv.slice(2))
      return verifyV3(verificationMode(args), auditRevisions)
    })
    .then(printAudit)
    .catch(auditError)
}
