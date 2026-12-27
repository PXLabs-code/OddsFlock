import {
  decodeFunctionData,
  encodeFunctionData,
  getAddress,
  isAddress,
  isAddressEqual,
  isHash,
  keccak256,
  parseEventLogs,
  zeroAddress,
  zeroHash,
  TransactionReceiptNotFoundError,
  TransactionNotFoundError,
  type Hash,
} from 'viem'
import { ServiceError } from '../agents/protocol'
import { readSnapshot } from '../eth/retry'
import { abi } from './contract'
import { publicV3, requireV3 as check, type V3Network } from './config'
import { actions, dollar, faucetAmount, parseV3 } from './protocol'
import { isOracleAsset, observedAt, oracleFinalityDelay, verifyProof } from './oracle'
import { stamp, type V3Reader } from './reader'
import { amount, terms, testHeader, verifyV3Intent } from './intent'
import type { V3Receipt, V3Intent, V3Plan } from './types'

/** Structural checks shared by remote SDK responses and local RPC results.
 * They do not establish inclusion. Use inspectV3Receipt for a direct RPC check. */
export function checkReceipt(r: V3Receipt, hash: string, net: V3Network) {
  const block = amount(r.block.height),
    included = amount(r.inclusion.height)
  check(
    isHash(hash) &&
      r.hash === hash.toLowerCase() &&
      r.hash !== zeroHash &&
      isHash(r.inputHash) &&
      r.inputHash !== zeroHash,
  )
  check(
    isAddress(r.from) &&
      r.from !== zeroAddress &&
      !isAddressEqual(r.from, net.address) &&
      actions.includes(r.action),
  )
  check(
    isHash(r.inclusion.hash) &&
      r.inclusion.hash !== zeroHash &&
      included >= net.block &&
      included <= block &&
      Number.isSafeInteger(r.inclusion.time) &&
      r.inclusion.time > 0 &&
      r.inclusion.time <= r.block.time &&
      amount(r.confirmations) === block - included + 1n,
  )
  if (included === block) check(r.inclusion.hash === r.block.hash && r.inclusion.time === r.block.time)
  amount(r.gasPaidWei)
  check(r.status === 'confirmed' || r.status === 'failed')
  const traded = r.action === 'buy' || r.action === 'sell'
  const resolved = r.action === 'settle' || r.action === 'voidMarket'
  if (r.action === 'faucet') check(r.marketId === undefined)
  if (!traded) check(r.side === undefined && r.shares === undefined && r.nonce === undefined)
  if (!resolved || r.status === 'failed')
    check(
      r.result === undefined &&
        r.priceE8 === undefined &&
        r.observedAt === undefined &&
        r.sourceMarketId === undefined &&
        r.burnedMicro === undefined &&
        r.proofHash === undefined &&
        r.proof === undefined,
    )
  if (r.status === 'failed') {
    check(r.amountMicro === undefined)
    if (r.marketId !== undefined) check(Number.isSafeInteger(r.marketId) && r.marketId >= 0)
    if (traded) {
      check(r.side === 'YES' || r.side === 'NO')
      amount(r.shares)
      amount(r.nonce)
    }
    return
  }
  if (r.action === 'faucet') {
    check(amount(r.amountMicro) === faucetAmount)
    return
  }
  check(r.marketId !== undefined)
  const row = terms(net, r.marketId)
  if (traded) {
    const shares = amount(r.shares),
      paid = amount(r.amountMicro)
    amount(r.nonce)
    check(
      (r.side === 'YES' || r.side === 'NO') &&
        shares >= 1n &&
        shares <= 10000n &&
        paid > 0n &&
        paid <= shares * dollar &&
        (r.action === 'buy' || paid < shares * dollar),
    )
    if (row) check(r.inclusion.time < row.closesAt)
  } else if (r.action === 'claim') {
    check(amount(r.amountMicro) % (dollar / 2n) === 0n)
    if (row) check(r.inclusion.time >= observedAt(row.closesAt) + oracleFinalityDelay)
  } else {
    check(r.amountMicro === undefined && amount(r.burnedMicro) > 0n)
    if (r.action === 'voidMarket') {
      check(
        r.result === 'VOID' &&
          r.priceE8 === '0' &&
          r.observedAt === 0 &&
          r.sourceMarketId === 0 &&
          r.proofHash === zeroHash &&
          r.proof === undefined,
      )
      if (row) check(r.inclusion.time >= row.closesAt + 86400)
      return
    }
    const price = amount(r.priceE8)
    check(
      (r.result === 'YES' || r.result === 'NO') &&
        price > 0n &&
        price <= 10n ** 20n &&
        r.proofHash &&
        isHash(r.proofHash) &&
        r.proofHash !== zeroHash,
    )
    check(
      r.sourceMarketId !== undefined &&
        r.observedAt !== undefined &&
        Number.isSafeInteger(r.observedAt) &&
        r.observedAt > 0 &&
        r.observedAt + oracleFinalityDelay <= r.inclusion.time,
    )
    const source = terms(net, r.sourceMarketId)
    if (row)
      check(
        source &&
          source.asset === row.asset &&
          source.closesAt === row.closesAt &&
          r.observedAt === observedAt(row.closesAt) &&
          r.result === (price >= BigInt(row.targetE8) ? 'YES' : 'NO'),
      )
    if (r.sourceMarketId === r.marketId) {
      check(r.proof && /^0x[0-9a-fA-F]{384}$/.test(r.proof) && keccak256(r.proof) === r.proofHash)
      if (row) check(r.inclusion.time < row.closesAt + 86400)
    } else check(r.proof === undefined)
  }
}

/** Bind a receipt obtained through inspectV3Receipt to the exact locally
 * approved calldata and wallet-returned transaction hash, even after expiry. */
export function verifyV3Receipt(
  intent: V3Intent,
  plan: V3Plan,
  r: V3Receipt,
  hash: Hash,
  net: V3Network = publicV3,
) {
  const tx = verifyV3Intent(intent, plan, net, plan.block.time)
  testHeader(net, r, r.block.time)
  checkReceipt(r, hash, net)
  check(
    r.status === 'confirmed' &&
      r.inputHash === keccak256(tx.data) &&
      r.action === intent.action &&
      isAddressEqual(r.from, tx.from) &&
      amount(r.inclusion.height) > amount(plan.block.height) &&
      r.inclusion.time >= plan.block.time,
    'RECEIPT_MISMATCH',
    'No successful inclusion matching this order.',
  )
  if ('marketId' in intent) check(r.marketId === intent.marketId)
  if ('side' in intent) {
    const paid = amount(r.amountMicro),
      limit = amount(intent.limitMicro)
    check(
      r.side === intent.side &&
        r.shares === String(intent.shares) &&
        r.nonce === intent.expectedNonce &&
        r.inclusion.time <= plan.deadline &&
        (intent.action === 'buy' ? paid <= limit : paid >= limit),
    )
  } else if (intent.action === 'settle') {
    check(
      r.result === (plan.simulationResult === '1' ? 'YES' : 'NO') &&
        (intent.proof === '0x'
          ? r.sourceMarketId !== intent.marketId
          : r.proofHash === keccak256(intent.proof)),
    )
  } else if (intent.action === 'voidMarket') check(r.result === 'VOID')
  else check(r.amountMicro === plan.simulationResult)
  return r
}

/** Only audited application actions are recognized. Transfers and approvals are never orders. */
export async function receiptV3(reader: V3Reader, requestHash: string): Promise<V3Receipt> {
  parseV3('receipt', { hash: requestHash })
  const { client, net, head } = reader
  const hash = requestHash.toLowerCase() as Hash
  const [tx, r] = await Promise.all([
    client.getTransaction({ hash }),
    client.getTransactionReceipt({ hash }),
  ]).catch((e: unknown) => {
    if (e instanceof TransactionNotFoundError || e instanceof TransactionReceiptNotFoundError)
      throw new ServiceError(
        'RECEIPT_PENDING',
        'Wait for a block and check the transaction hash. Do not rebroadcast.',
        404,
      )
    throw e
  })
  if (r.blockNumber > head.number)
    throw new ServiceError('RECEIPT_PENDING', 'Refresh the chain snapshot. Do not rebroadcast.', 404)
  check(
    tx.chainId === net.chainId &&
      tx.to &&
      isAddressEqual(tx.to, net.address) &&
      tx.value === 0n &&
      !tx.authorizationList?.length &&
      tx.type !== 'eip7702' &&
      tx.hash === hash &&
      r.transactionHash === hash &&
      r.to &&
      isAddressEqual(r.to, net.address) &&
      isAddressEqual(r.from, tx.from) &&
      !r.contractAddress &&
      tx.blockNumber === r.blockNumber &&
      r.blockNumber >= net.block &&
      r.blockNumber <= head.number &&
      tx.blockHash === r.blockHash &&
      r.blockHash !== zeroHash &&
      tx.transactionIndex === r.transactionIndex &&
      r.gasUsed > 0n &&
      r.gasUsed <= tx.gas &&
      r.effectiveGasPrice >= 0n &&
      ['success', 'reverted'].includes(r.status),
    'RECEIPT_MISMATCH',
    'This transaction does not belong to the V3 deployment or is not yet verifiable.',
  )
  const included = await client.getBlock({ blockNumber: r.blockNumber })
  check(
    included.number === r.blockNumber &&
      included.hash === r.blockHash &&
      included.transactions[r.transactionIndex] === hash &&
      included.timestamp <= head.timestamp,
  )
  let call
  try {
    call = decodeFunctionData({ abi, data: tx.input })
  } catch {
    throw new ServiceError('INVALID_CALL', 'Unsupported calldata.', 422)
  }
  const action = call.functionName
  check(
    action === 'buy' ||
      action === 'sell' ||
      action === 'faucet' ||
      action === 'settle' ||
      action === 'voidMarket' ||
      action === 'claim',
    'INVALID_CALL',
    'Only V3 market actions are supported.',
  )
  check(encodeFunctionData({ abi, ...call }) === tx.input)
  const from = getAddress(tx.from)
  const result: V3Receipt = {
    ...reader.header,
    from,
    action,
    hash,
    inputHash: keccak256(tx.input),
    inclusion: stamp(included),
    confirmations: String(head.number - included.number + 1n),
    gasPaidWei: String(r.gasUsed * r.effectiveGasPrice),
    status: r.status === 'success' ? 'confirmed' : 'failed',
  }
  if (
    call.functionName !== 'faucet' &&
    call.args?.length &&
    call.args[0] <= BigInt(Number.MAX_SAFE_INTEGER)
  )
    result.marketId = Number(call.args[0])
  if (call.functionName === 'buy' || call.functionName === 'sell') {
    result.side = call.args[1] ? 'YES' : 'NO'
    result.shares = String(call.args[2])
    result.nonce = String(call.args[5])
  }
  if (r.status === 'reverted') {
    check(r.logs.length === 0)
    checkReceipt(result, hash, net)
    return result
  }
  if (action !== 'faucet') {
    check(result.marketId !== undefined)
    reader.ensureId(result.marketId)
  }
  check(
    r.logs.length === 2 &&
      r.logs[1].logIndex > r.logs[0].logIndex &&
      r.logs.every(
        (log) =>
          isAddressEqual(log.address, net.address) &&
          !log.removed &&
          log.transactionHash === hash &&
          log.blockHash === r.blockHash &&
          log.blockNumber === r.blockNumber &&
          log.transactionIndex === r.transactionIndex,
      ),
  )
  const events = parseEventLogs({ abi, logs: r.logs, strict: true })
  check(events.length === 2)
  const transfer = events.find((e) => e.eventName === 'Transfer')
  check(transfer?.eventName === 'Transfer')
  const { from: src, to: dest, value } = transfer.args
  const moved = (sender: string, receiver: string, n: bigint) =>
    check(
      sender.toLowerCase() === src.toLowerCase() &&
        receiver.toLowerCase() === dest.toLowerCase() &&
        n === value,
    )
  switch (call.functionName) {
    case 'buy':
    case 'sell': {
      const [id, yes, shares, limit, deadline, nonce] = call.args
      const event = events[0]
      check(
        event.eventName === 'Traded' &&
          deadline >= included.timestamp &&
          deadline <= included.timestamp + 120n &&
          shares > 0n &&
          shares <= 10000n &&
          limit > 0n &&
          limit <= shares * dollar,
      )
      const e = event.args
      const buy = call.functionName === 'buy'
      const market = await reader.market(Number(id))
      check(included.timestamp < BigInt(market.closesAt))
      check(
        e.id === id &&
          isAddressEqual(e.user, from) &&
          e.yes === yes &&
          e.isBuy === buy &&
          e.shares === shares &&
          e.nonce === nonce &&
          e.amount > 0n &&
          e.amount <= shares * dollar &&
          (buy ? e.amount <= limit : e.amount >= limit && e.amount < shares * dollar),
      )
      moved(buy ? from : net.address, buy ? net.address : from, e.amount)
      result.amountMicro = String(e.amount)
      break
    }
    case 'faucet': {
      const event = events[1]
      check(
        event.eventName === 'Faucet' &&
          event.args.amount === faucetAmount &&
          isAddressEqual(event.args.user, from),
      )
      moved(zeroAddress, from, faucetAmount)
      result.amountMicro = String(faucetAmount)
      break
    }
    case 'claim': {
      const event = events[0]
      check(
        event.eventName === 'Claimed' &&
          event.args.id === call.args[0] &&
          isAddressEqual(event.args.user, from),
      )
      const [market, position] = await Promise.all([
        reader.market(Number(event.args.id)),
        client.readContract({ ...reader.at, functionName: 'position', args: [event.args.id, from] }),
      ])
      check(
        market.result &&
          position.claimed &&
          position.yes + position.no > 0n &&
          position.payout === event.args.payout,
      )
      check(
        Number(included.timestamp) >=
          (market.result === 'VOID' ? market.submitBefore : market.candleEndsAt + oracleFinalityDelay),
      )
      const expected =
        market.result === 'VOID'
          ? ((position.yes + position.no) * dollar) / 2n
          : (market.result === 'YES' ? position.yes : position.no) * dollar
      check(expected === position.payout)
      moved(net.address, from, expected)
      result.amountMicro = String(expected)
      break
    }
    case 'settle':
    case 'voidMarket': {
      const event = events[1]
      check(event.eventName === 'Resolved' && event.args.id === call.args[0])
      const e = event.args
      const market = await reader.market(Number(e.id))
      const observation = market.result
      check(
        observation &&
          e.result === (observation === 'YES' ? 1n : observation === 'NO' ? 2n : 3n) &&
          BigInt(market.priceE8) === e.price &&
          market.observedAt === Number(e.observedAt) &&
          market.proofHash === e.proofHash &&
          market.sourceMarketId === Number(e.sourceMarketId),
      )
      const yes = BigInt(market.yesReserveMicro),
        no = BigInt(market.noReserveMicro)
      const burn = observation === 'YES' ? yes : observation === 'NO' ? no : (yes + no) / 2n
      check(burn === e.burned)
      moved(net.address, zeroAddress, burn)
      if (call.functionName === 'settle') {
        check(
          observation !== 'VOID' &&
            market.candleEndsAt + oracleFinalityDelay <= Number(included.timestamp) &&
            isOracleAsset(market.asset),
        )
        const proof = call.args[1]
        if (e.id === e.sourceMarketId) {
          check(keccak256(proof) === e.proofHash && Number(included.timestamp) < market.submitBefore)
          const verified = await verifyProof(net, market.asset, market.closesAt, proof)
          check(verified.priceE8 === market.priceE8)
          result.proof = proof
        } else check(proof === '0x') // reader.market verified the source at the same block.
      } else check(observation === 'VOID' && Number(included.timestamp) >= market.submitBefore)
      Object.assign(result, {
        result: observation,
        priceE8: market.priceE8,
        observedAt: market.observedAt,
        proofHash: e.proofHash,
        sourceMarketId: market.sourceMarketId,
        burnedMicro: String(burn),
      })
      break
    }
    default:
      throw new ServiceError('INVALID_CALL', 'Unsupported receipt.', 422)
  }
  checkReceipt(result, hash, net)
  return result
}

export async function inspectV3Receipt(hash: Hash, network?: V3Network) {
  parseV3('receipt', { hash })
  const { V3Reader } = await import('./reader')
  return readSnapshot(async () => {
    const reader = await V3Reader.open(network)
    const receipt = await receiptV3(reader, hash)
    await reader.confirm()
    return receipt
  })
}
