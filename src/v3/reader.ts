import {
  decodeFunctionResult,
  getAddress,
  hexToString,
  isAddressEqual,
  keccak256,
  zeroAddress,
  zeroHash,
  type ContractFunctionReturnType,
  type Hash,
  type Hex,
} from 'viem'
import { readClient } from '../eth/rpc'
import { curveQuote, afterTradeBps } from '../eth/pricing'
import { abi, oracleAbi } from './contract'
import { publicV3, assertNetwork, identity, requireV3 as check, type V3Network } from './config'
import { ServiceError } from '../agents/protocol'
import {
  checkMarket,
  checkMarketCount,
  checkPosition,
  checkSource,
  encodeV3,
  marketQuestion,
  payout,
  testHeader,
  verifyV3Intent,
} from './intent'
import { dollar, parseV3 } from './protocol'
import { isOracleAsset, observedAt, oracleFinalityDelay, verifyProof } from './oracle'
import type {
  Header,
  V3Block,
  V3Book,
  V3Intent,
  V3Market,
  V3Inputs,
  V3Plan,
  V3Portfolio,
  V3Quote,
  V3Order,
} from './types'

type Market = ContractFunctionReturnType<typeof abi, 'view', 'market'>
type Client = ReturnType<typeof readClient>
type Head = { number: bigint; timestamp: bigint; hash: Hash }
export const stamp = (h: Head): V3Block => ({
  height: String(h.number),
  time: Number(h.timestamp),
  hash: h.hash,
})
const problem = (code: string, description: string, status = 409): never => {
  throw new ServiceError(code, description, status)
}
const assetName = (asset: Hex) => hexToString(asset, { size: 32 })
export function viewMarket(
  m: Market,
  id: number,
  time: number,
  net: V3Network = publicV3,
  count = 64,
): V3Market {
  const asset = assetName(m.asset)
  const result = ([null, 'YES', 'NO', 'VOID'] as const)[Number(m.result)]
  const closesAt = Number(m.closesAt)
  check(Number.isSafeInteger(closesAt) && result !== undefined)
  const yesBps = Number(m.yesBps)
  const targetE8 = String(m.target)
  const row: V3Market = {
    marketId: id,
    asset,
    targetE8,
    closesAt,
    question: marketQuestion({ asset, targetE8, closesAt }),
    yesBps,
    noBps: 10000 - yesBps,
    yesReserveMicro: String(m.yesReserve),
    noReserveMicro: String(m.noReserve),
    volumeMicro: String(m.volume),
    collateralMicro: String(m.collateral),
    result,
    status: result === 'VOID' ? 'void' : result ? 'resolved' : time >= closesAt ? 'closed' : 'open',
    priceE8: String(m.price),
    observedAt: Number(m.observedAt),
    proofHash: m.proofHash,
    sourceMarketId: Number(m.sourceMarketId),
    candleEndsAt: observedAt(closesAt),
    submitBefore: closesAt + 86400,
  }
  checkMarket(net, row, count, time)
  return row
}

export class V3Reader {
  readonly header: Header
  readonly at: { address: V3Network['address']; abi: typeof abi; blockNumber: bigint }
  private constructor(
    readonly net: V3Network,
    readonly client: Client,
    readonly head: Head,
    readonly count: number,
  ) {
    this.header = { ...identity(net), block: stamp(head) }
    this.at = { address: net.address, abi, blockNumber: head.number }
  }
  static async open(net: V3Network = publicV3) {
    assertNetwork(net)
    const client = readClient(undefined, net.rpc)
    const [chainId, head] = await Promise.all([
      client.getChainId(),
      client.getBlock({ blockTag: 'latest' }),
    ])
    check(
      chainId === net.chainId && head.number >= net.block && head.hash !== zeroHash,
      'WRONG_CHAIN',
      'The configured chain or deployment is unavailable.',
      503,
    )
    testHeader(net, { ...identity(net), block: stamp(head) })
    const blockNumber = head.number
    const market = { address: net.address, abi, blockNumber }
    const [code, oracle, linked, linkedHash, signer, count] = await Promise.all([
      client.getCode({ address: net.address, blockNumber }),
      client.getCode({ address: net.oracle, blockNumber }),
      client.readContract({ ...market, functionName: 'oracle' }),
      client.readContract({ ...market, functionName: 'oracleCodeHash' }),
      client.readContract({ address: net.oracle, abi: oracleAbi, blockNumber, functionName: 'signer' }),
      client.readContract({ ...market, functionName: 'marketCount' }),
    ])
    check(
      code &&
        oracle &&
        keccak256(code) === net.runtimeHash &&
        keccak256(oracle) === net.oracleHash &&
        isAddressEqual(linked, net.oracle) &&
        linkedHash === net.oracleHash &&
        isAddressEqual(signer, net.signer),
      'UNVERIFIED_DEPLOYMENT',
      'Market or oracle identity changed. Operations disabled.',
      503,
    )
    checkMarketCount(net, Number(count))
    return new V3Reader(net, client, head, Number(count))
  }
  async confirm() {
    const observed = await this.client.getBlock({ blockNumber: this.head.number })
    check(
      observed.hash === this.head.hash &&
        observed.number === this.head.number &&
        observed.timestamp === this.head.timestamp,
      'REORG',
      'Block changed. Request a fresh snapshot.',
      409,
    )
    testHeader(this.net, this.header)
  }
  ensureId(id: number) {
    if (!Number.isSafeInteger(id) || id < 1 || id > this.count)
      problem('MARKET_NOT_FOUND', 'Select a V3 market from v3_list_markets.', 404)
  }
  private async readMarket(marketId: number) {
    this.ensureId(marketId)
    return viewMarket(
      await this.client.readContract({ ...this.at, functionName: 'market', args: [BigInt(marketId)] }),
      marketId,
      this.header.block.time,
      this.net,
      this.count,
    )
  }
  async market(marketId: number) {
    const m = await this.readMarket(marketId)
    if (m.sourceMarketId && m.sourceMarketId !== marketId)
      checkSource(m, await this.readMarket(m.sourceMarketId))
    return m
  }
  async markets(filter: V3Inputs['markets']): Promise<V3Book> {
    const { asset, marketId, status } = filter
    if (marketId) this.ensureId(marketId)
    const start = marketId || 1
    const [entries, total, reserves] = await Promise.all([
      this.client.readContract({
        ...this.at,
        functionName: 'marketsPage',
        args: [BigInt(start - 1), marketId ? 1n : BigInt(this.count)],
      }),
      this.client.readContract({ ...this.at, functionName: 'totalCollateral' }),
      this.client.readContract({ ...this.at, functionName: 'balanceOf', args: [this.net.address] }),
    ])
    check(
      entries.length === (marketId ? 1 : this.count) &&
        total === reserves &&
        (marketId || entries.reduce((s, m) => s + m.collateral, 0n) === total),
    )
    const rows = entries.map((m, i) =>
      viewMarket(m, start + i, this.header.block.time, this.net, this.count),
    )
    for (const row of rows)
      if (row.sourceMarketId)
        checkSource(row, rows[row.sourceMarketId - start] ?? (await this.readMarket(row.sourceMarketId)))
    const markets = rows.filter((m) => (!asset || asset === m.asset) && (!status || status === m.status))
    return { ...this.header, markets, count: this.count, totalCollateralMicro: String(total) }
  }
  async portfolio({ from, marketId }: V3Inputs['portfolio']): Promise<V3Portfolio> {
    if (marketId) this.ensureId(marketId)
    const owner = getAddress(from)
    check(
      owner !== zeroAddress && !isAddressEqual(owner, this.net.address),
      'INVALID_ACCOUNT',
      'Provide your wallet address.',
    )
    const start = marketId || 1
    const [balance, gas, nonce, faucetClaimed, positions] = await Promise.all([
      this.client.readContract({ ...this.at, functionName: 'balanceOf', args: [owner] }),
      this.client.getBalance({ address: owner, blockNumber: this.head.number }),
      this.client.readContract({ ...this.at, functionName: 'nonces', args: [owner] }),
      this.client.readContract({ ...this.at, functionName: 'faucetClaimed', args: [owner] }),
      this.client.readContract({
        ...this.at,
        functionName: 'positionsPage',
        args: [owner, BigInt(start - 1), marketId ? 1n : BigInt(this.count)],
      }),
    ])
    check(positions.length === (marketId ? 1 : this.count))
    const rows = positions.map((p, i) => ({
      marketId: start + i,
      yes: String(p.yes),
      no: String(p.no),
      claimed: p.claimed,
      payoutMicro: String(p.payout),
    }))
    rows.forEach((row, i) => checkPosition(row, start + i))
    return {
      ...this.header,
      from: owner,
      nonce: String(nonce),
      balanceMicro: String(balance),
      gasBalanceWei: String(gas),
      faucetClaimed,
      positions: rows,
    }
  }
  async quote(input: V3Order): Promise<V3Quote> {
    const { action, marketId, shares, side } = input
    const m = await this.market(marketId)
    if (m.status !== 'open' || m.closesAt <= this.header.block.time + 5)
      problem('MARKET_CLOSED', 'The selected market has closed or is about to close.')
    const deadline = Math.min(this.header.block.time + 90, m.closesAt - 1)
    const reserves = { yesReserve: BigInt(m.yesReserveMicro), noReserve: BigInt(m.noReserveMicro) }
    const yes = side === 'YES',
      buy = action === 'buy',
      qty = BigInt(shares)
    const expected = curveQuote(reserves, yes, buy, qty, dollar)
    check(expected !== undefined, 'NO_QUOTE', 'Reduce the order size.')
    const amount = await this.client.readContract({
      ...this.at,
      functionName: 'quote',
      args: [BigInt(marketId), yes, buy, qty],
    })
    check(amount === expected)
    const after = afterTradeBps(reserves, yes, buy, qty, amount, dollar)
    return {
      ...this.header,
      marketId,
      side,
      shares,
      action,
      amountMicro: String(amount),
      yesReserveMicro: m.yesReserveMicro,
      noReserveMicro: m.noReserveMicro,
      beforeYesBps: m.yesBps,
      afterYesBps: Number(after),
      closesAt: m.closesAt,
      deadline,
      winningMicro: String(dollar * qty),
    }
  }
  async prepare(p: V3Intent): Promise<V3Plan> {
    parseV3('prepare', p)
    const from = getAddress(p.from),
      marketId = 'marketId' in p ? p.marketId : undefined
    const [code, balance, quote, market] = await Promise.all([
      this.client.getCode({ address: from, blockNumber: this.head.number }),
      this.portfolio({ from, marketId: marketId ?? 1 }),
      'side' in p ? this.quote(p) : undefined,
      !('side' in p) && marketId ? this.market(marketId) : undefined,
    ])
    check(!code || code === '0x', 'UNSUPPORTED_ACCOUNT', 'Use a dedicated, undelegated EOA test wallet.')
    let expected: bigint | undefined
    if (quote && 'side' in p) {
      if (quote.amountMicro !== p.expectedMicro)
        problem('QUOTE_CHANGED', 'Refresh the price and review the new limit.')
      if (balance.nonce !== p.expectedNonce)
        problem('NONCE_CHANGED', 'Reconcile your earlier trades before preparing another one.')
      if (p.action === 'buy' && BigInt(balance.balanceMicro) < BigInt(p.limitMicro))
        problem('INSUFFICIENT_BALANCE', 'Insufficient test pxUSDC for the approved limit.')
      if (
        p.action === 'sell' &&
        BigInt(p.side === 'YES' ? balance.positions[0].yes : balance.positions[0].no) < BigInt(p.shares)
      )
        problem('INSUFFICIENT_SHARES', 'Insufficient shares.')
    } else if (p.action === 'faucet') {
      if (balance.faucetClaimed)
        problem('ALREADY_FUNDED', 'This account has already used the test faucet.')
    } else if (market) {
      const pos = balance.positions[0]
      if (p.action === 'claim') {
        check(
          market.result && !pos.claimed && (BigInt(pos.yes) || BigInt(pos.no)),
          'NOT_CLAIMABLE',
          'No unclaimed position in this market.',
          409,
        )
        expected = payout(market.result, pos)
        check(expected <= BigInt(market.collateralMicro))
      } else {
        if (market.status !== 'closed')
          problem('NOT_CLOSED', 'Only closed, unresolved markets can be settled.')
        const t = this.header.block.time,
          locked = market.sourceMarketId > 0
        if (p.action === 'settle') {
          if (locked && p.proof !== '0x')
            problem('PRICE_LOCKED', 'Use 0x to reuse the locked observation.')
          let price = market.priceE8
          if (!locked) {
            if (
              t < market.candleEndsAt + oracleFinalityDelay ||
              t >= market.submitBefore ||
              !isOracleAsset(market.asset)
            )
              return problem('NOT_READY', 'No price can be submitted at this time.')
            try {
              price = (await verifyProof(this.net, market.asset, market.closesAt, p.proof)).priceE8
            } catch {
              problem('INVALID_PROOF', 'A verified price attestation is required.', 422)
            }
          }
          expected = BigInt(price) >= BigInt(market.targetE8) ? 1n : 2n
        } else if (t < market.submitBefore || locked)
          problem('NOT_VOIDABLE', 'The 24h window is still open or a price was already recorded.')
      }
    }
    const deadline =
      quote?.deadline ??
      (p.action === 'settle' && market && !market.sourceMarketId
        ? Math.min(this.header.block.time + 90, market.submitBefore - 1)
        : this.header.block.time + 90)
    if (deadline <= this.header.block.time + 3)
      problem('STALE_QUOTE', 'The confirmation window is ending. Check the market again.')
    const gasRequired = () =>
      problem('GAS_REQUIRED', 'Fund the dedicated test wallet with development network ETH for gas.')
    if (balance.gasBalanceWei === '0') gasRequired()
    const transaction = encodeV3(p, deadline, this.net)
    const call = { account: from, to: this.net.address, value: 0n, data: transaction.data }
    const [sample, gasUnits, gasPrice] = await Promise.all([
      this.client.call({ ...call, blockNumber: this.head.number }),
      this.client.estimateGas(call),
      this.client.getGasPrice(),
    ])
    check(sample.data, 'SIMULATION_FAILED', 'The testnet call could not be simulated.')
    const result = decodeFunctionResult({ abi, functionName: p.action, data: sample.data })
    check(
      typeof result === 'bigint' && (expected === undefined || expected === result),
      'SIMULATION_MISMATCH',
      'The simulated outcome differs from the verified market.',
    )
    const fee = gasUnits * gasPrice
    if (fee > BigInt(balance.gasBalanceWei)) gasRequired()
    const plan: V3Plan = {
      ...this.header,
      transaction,
      deadline,
      inputHash: keccak256(transaction.data),
      broadcast: false,
      simulationResult: String(result),
      gasUnits: String(gasUnits),
      gasPriceWei: String(gasPrice),
      feeWei: String(fee),
      ...(quote ? { quote } : {}),
    }
    verifyV3Intent(p, plan, this.net)
    return plan
  }
}

/** Independent public RPC preflight. Browser and SDK callers revalidate the immutable local intent. */
export async function preflightV3(intent: V3Intent, plan: V3Plan, net: V3Network = publicV3) {
  const order = Object.freeze({ ...intent })
  const network = Object.freeze({ ...net })
  const tx = verifyV3Intent(order, plan, network)
  // Retain immutable scalars across the RPC boundary, never a mutable remote plan.
  const { height, hash, time } = plan.block
  const { simulationResult, feeWei, deadline } = plan
  const closesAt = plan.quote?.closesAt
  const reader = await V3Reader.open(network)
  const [snap, recheck, market] = await Promise.all([
    reader.client.getBlock({ blockNumber: BigInt(height) }),
    reader.prepare(order),
    'marketId' in order ? reader.market(order.marketId) : undefined,
  ])
  check(
    snap.number === BigInt(height) &&
      snap.hash === hash &&
      Number(snap.timestamp) === time &&
      reader.head.number >= snap.number,
  )
  check(
    simulationResult === recheck.simulationResult && closesAt === recheck.quote?.closesAt,
    'QUOTE_CHANGED',
    'The expected execution changed. Review again.',
    409,
  )
  check(
    BigInt(recheck.feeWei) * 100n <= BigInt(feeWei) * 115n + 100n,
    'GAS_CHANGED',
    'Gas rose by more than 15%. Review again.',
    409,
  )
  check(deadline > reader.header.block.time + 3, 'STALE_QUOTE', 'The order is expiring.', 409)
  const actual = await reader.client.call({
    account: tx.from,
    to: tx.to,
    value: 0n,
    data: tx.data,
    blockNumber: reader.head.number,
  })
  check(
    actual.data &&
      String(decodeFunctionResult({ abi, functionName: order.action, data: actual.data })) ===
        simulationResult,
  )
  await reader.confirm()
  check(
    network.chainId === 31337 || deadline > Date.now() / 1000 + 3,
    'STALE_QUOTE',
    'The order is expiring.',
    409,
  )
  return {
    transaction: tx,
    gasWei: BigInt(recheck.feeWei),
    block: reader.head.number,
    market: market && Object.freeze(market),
  }
}
