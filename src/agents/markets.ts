import { readClient as client } from '../eth/rpc'
import {
  BaseError,
  HttpRequestError,
  RpcRequestError,
  TimeoutError,
  BlockNotFoundError,
  decodeFunctionData,
  decodeFunctionResult,
  encodeFunctionData,
  getAddress,
  isAddress,
  isAddressEqual,
  isHash,
  keccak256,
  numberToHex,
  zeroAddress,
  zeroHash,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  type Address,
  type Hash,
  type Hex,
  type Transport,
  type ContractFunctionReturnType,
} from 'viem'
import { abi, runtimeHash } from '../eth/contract'
import { vibenet } from '../eth/deployment'
import { networks } from '../web3/networks'
import { executionEstimate } from '../eth/fees'
import { afterTradeBps, curveQuote, SEED, UNIT } from '../eth/pricing'
import { checkReceipt, type Pending } from '../eth/check-receipt'
import { invalid, kinds, methods, ServiceError, type Input, type Order, type Prepare } from './protocol'

const { chain: chainId, address } = vibenet
const network = networks[chainId]
export const deployment = {
  chainId,
  network: network.name,
  testnet: true,
  contract: address,
  runtimeHash,
  currency: 'ETH',
  weiPerShare: String(UNIT),
  seedWei: String(SEED),
} as const
export const contractInfo = () => ({
  ...deployment,
  rpc: network.rpc,
  explorer: network.explorer,
  actions: methods,
  abi,
})
type Round = ContractFunctionReturnType<typeof abi, 'view', 'market'>
type Account = { balance: bigint; nonce: bigint }
type Position = ContractFunctionReturnType<typeof abi, 'view', 'position'>
type Header = { number: bigint; timestamp: bigint; hash: Hash }
const iso = (time: bigint) => new Date(Number(time) * 1000).toISOString()
const now = () => BigInt(Math.floor(Date.now() / 1000))
const issues = {
  UNVERIFIED: 'Could not verify the network, bytecode, block or contract response. Do not sign.',
  MARKET_NOT_FOUND: 'Unknown market. List the active rounds first.',
  UNSUPPORTED_MARKET: 'Only the verifiable metric rounds are listed.',
  QUOTE_CHANGED: 'Request a fresh quote and review it again.',
  NONCE_CHANGED: 'Reconcile previous transactions before preparing a new one.',
  MARKET_CLOSED: 'The market is paused, resolved, closed or too near its deadline.',
  NO_QUOTE: 'No executable quote for that share quantity.',
  BAD_LIMIT: 'Check the limit against the quoted amount. Maximum tolerance is 5%.',
  INSUFFICIENT_BALANCE: 'Insufficient native test ETH. Allow an additional gas budget.',
  INSUFFICIENT_SHARES: 'Not enough unredeemed shares to sell.',
  NOT_CLAIMABLE: 'No unclaimed position in a resolved market.',
  NOT_SETTLEABLE: 'Only expired, unsettled metric rounds may be settled.',
  ROUND_ACTIVE: 'The previous round must be settled first.',
  UNVERIFIED_RECEIPT: 'Could not verify the transaction, block or event. Do not resubmit automatically.',
  UNKNOWN_RECEIPT: 'No mined OddsFlock receipt found. Check the transaction hash and retry later.',
} as const
function fail(code: keyof typeof issues, status = 409): never {
  throw new ServiceError(code, issues[code], status)
}
function ensure(ok: unknown): asserts ok {
  if (!ok) fail('UNVERIFIED', 503)
}
export function accountAddress(value: string) {
  if (!isAddress(value) || value === zeroAddress || isAddressEqual(value, address)) invalid('from')
  return getAddress(value)
}
function checkHead(head: Header) {
  const time = now()
  ensure(
    head.number >= vibenet.block &&
      isHash(head.hash) &&
      head.hash !== zeroHash &&
      head.timestamp >= time - 45n &&
      head.timestamp <= time + 15n,
  )
}
function describe(id: number, m: Round, head: Header) {
  const status =
    m.result !== 0n
      ? ('resolved' as const)
      : m.closesAt <= head.timestamp
        ? ('closed' as const)
        : ('open' as const)
  const metric = kinds[Number(m.kind) - 1]
  const total = m.yesReserve + m.noReserve
  ensure(
    total > 0n &&
      m.yesReserve > 0n &&
      m.noReserve > 0n &&
      m.result <= 2n &&
      m.closesAt > 0n &&
      m.closesAt <= 8_640_000_000_000n,
  )
  const raw = (m.noReserve * 10000n + total / 2n) / total
  ensure(m.yesBps === (raw === 0n ? 1n : raw === 10000n ? 9999n : raw))
  return {
    marketId: id,
    kind: Number(m.kind),
    metric,
    question: m.question,
    rules: m.rules,
    status,
    closesAt: iso(m.closesAt),
    result: m.result === 0n ? null : m.result === 1n ? ('YES' as const) : ('NO' as const),
    yesBps: Number(m.yesBps),
    noBps: 10000 - Number(m.yesBps),
    volumeWei: String(m.volume),
    provider: getAddress(m.liquidityProvider),
    liquidityClaimed: m.liquidityClaimed,
    liquidityPayoutWei: String(m.liquidityPayout),
    collateralWei: String(m.collateral),
    reserves: { yesWei: String(m.yesReserve), noWei: String(m.noReserve) },
    progress: {
      value: String(m.progress),
      target: String(m.target),
      unit: ['wei', 'addresses', 'YES shares'][Number(m.kind) - 1],
    },
  }
}
export type MarketView = ReturnType<typeof describe>
export type MarketFeed = Awaited<ReturnType<AgentReader['markets']>>

/** A reader is scoped to a single request. There is no client-supplied URL, ABI or contract.
 * The optional Transport is a test seam. Production handlers always use the pinned public RPC.
 * No signing, client accounts or transaction submission live in this module. */
export class AgentReader {
  private constructor(
    private readonly c: ReturnType<typeof client>,
    private readonly head: Header,
    private readonly total: bigint,
  ) {}
  static async open(transport?: Transport) {
    const c = client(transport)
    const [id, head] = await Promise.all([c.getChainId(), c.getBlock({ blockTag: 'latest' })])
    ensure(id === chainId)
    checkHead(head)
    const [code, total] = await Promise.all([
      c.getCode({ address, blockNumber: head.number }),
      c.readContract({ abi, address, blockNumber: head.number, functionName: 'marketCount' }),
    ])
    ensure(code && keccak256(code) === runtimeHash && total >= 3n && total <= 2147483647n)
    return new AgentReader(c, head, total)
  }
  private get options() {
    return { abi, address, blockNumber: this.head.number } as const
  }
  private async stamp() {
    const canonical = await this.c.getBlock({ blockNumber: this.head.number })
    checkHead(this.head)
    ensure(
      canonical.hash === this.head.hash &&
        canonical.timestamp === this.head.timestamp &&
        canonical.number === this.head.number,
    )
    return {
      ...deployment,
      block: { height: String(this.head.number), hash: this.head.hash, time: iso(this.head.timestamp) },
    }
  }
  private async round(id: number) {
    if (BigInt(id) > this.total) fail('MARKET_NOT_FOUND', 404)
    const m = await this.c.readContract({ ...this.options, functionName: 'market', args: [BigInt(id)] })
    if (!m.kind) fail('UNSUPPORTED_MARKET', 404)
    ensure(m.kind >= 1n && m.kind <= 3n)
    return m
  }
  private async latest(kind: number) {
    const active = await this.c.readContract({
      ...this.options,
      functionName: 'activeRound',
      args: [BigInt(kind)],
    })
    ensure(active > 0n && active <= this.total)
    const m = await this.round(Number(active))
    ensure(BigInt(kind) === m.kind)
    return { id: Number(active), m }
  }
  private async selected(marketId?: number) {
    if (marketId) return [{ id: marketId, m: await this.round(marketId) }]
    return Promise.all([1, 2, 3].map((k) => this.latest(k)))
  }
  private async account(from: Address): Promise<Account> {
    const [balance, nonce] = await Promise.all([
      this.c.getBalance({ address: from, blockNumber: this.head.number }),
      this.c.readContract({ ...this.options, functionName: 'nonces', args: [from] }),
    ])
    return { balance, nonce }
  }
  private position(from: Address, marketId: number): Promise<Position> {
    return this.c.readContract({
      ...this.options,
      functionName: 'position',
      args: [BigInt(marketId), from],
    })
  }
  async markets({ marketId, q, status }: Input['markets']) {
    const rounds = await this.selected(marketId)
    const markets = rounds
      .map(({ id, m }) => describe(id, m, this.head))
      .filter(
        (m) =>
          (!q ||
            [m.question, m.rules, m.metric].join(' ').toLowerCase().includes(q.trim().toLowerCase())) &&
          (!status || m.status === status),
      )
      .sort(
        (a, b) =>
          Number(b.status === 'open') - Number(a.status === 'open') ||
          a.closesAt.localeCompare(b.closesAt),
      )
    return { ...(await this.stamp()), markets }
  }
  async portfolio({ from: raw, marketId }: Input['portfolio']) {
    const from = accountAddress(raw)
    const [account, rounds] = await Promise.all([this.account(from), this.selected(marketId)])
    const positions = await Promise.all(
      rounds.map(async ({ id, m }) => {
        const p = await this.position(from, id)
        return {
          marketId: id,
          yesShares: String(p.yes),
          noShares: String(p.no),
          claimed: p.claimed,
          payoutWei: String(p.payout),
          claimable: m.result > 0n && !p.claimed && !!(p.yes + p.no),
        }
      }),
    )
    return {
      ...(await this.stamp()),
      from,
      balanceWei: String(account.balance),
      nonce: String(account.nonce),
      positions,
    }
  }
  private async executable(order: Order) {
    const { marketId, side, shares, action } = order
    const m = await this.round(marketId)
    const market = describe(marketId, m, this.head)
    const time = now()
    if (market.status !== 'open' || m.closesAt <= time + 5n || m.closesAt <= this.head.timestamp + 5n)
      fail('MARKET_CLOSED')
    const yes = side === 'YES',
      buy = action === 'buy',
      quantity = BigInt(shares)
    const amount = curveQuote(m, yes, buy, quantity)
    if (!amount) fail('NO_QUOTE')
    const verified = await this.c.readContract({
      ...this.options,
      functionName: 'quote',
      args: [BigInt(marketId), yes, buy, quantity],
    })
    ensure(verified === amount)
    const end = this.head.timestamp + 90n
    const deadline = m.closesAt <= end ? m.closesAt - 1n : end
    return {
      marketId,
      side,
      shares,
      action,
      reserves: market.reserves,
      closesAt: market.closesAt,
      amountWei: String(amount),
      beforeYesBps: market.yesBps,
      afterYesBps: Number(afterTradeBps(m, yes, buy, quantity, amount)),
      winningPayoutWei: String(quantity * UNIT),
      deadline: Number(deadline),
      expiresAt: iso(deadline),
    }
  }
  async quote(input: Order) {
    const quote = await this.executable(input)
    const stamp = await this.stamp()
    if (BigInt(quote.deadline) <= now() + 3n) fail('MARKET_CLOSED')
    return { ...stamp, ...quote, checksAccount: false }
  }
  async prepare(input: Prepare) {
    const from = accountAddress(input.from)
    const { action } = input
    let data: Hex
    let expected: bigint
    let value = 0n
    let quote: Awaited<ReturnType<AgentReader['executable']>> | undefined
    if (action === 'buy' || action === 'sell') {
      const { marketId, side, shares, expectedWei, limitWei, expectedNonce } = input
      const buy = action === 'buy'
      const limit = BigInt(limitWei),
        wanted = BigInt(expectedWei)
      const tolerance = buy ? limit - wanted : wanted - limit
      if (
        tolerance < 0n ||
        tolerance * 100n > wanted * 5n ||
        limit > BigInt(shares) * UNIT ||
        limit === 0n
      )
        fail('BAD_LIMIT', 422)
      const [price, account, position] = await Promise.all([
        this.executable(input),
        this.account(from),
        buy ? undefined : this.position(from, marketId),
      ])
      if (account.nonce.toString() !== expectedNonce) fail('NONCE_CHANGED')
      if (expectedWei !== price.amountWei) fail('QUOTE_CHANGED')
      if (buy && account.balance < BigInt(limitWei)) fail('INSUFFICIENT_BALANCE')
      if (
        position &&
        (position.claimed || (side === 'YES' ? position.yes : position.no) < BigInt(shares))
      )
        fail('INSUFFICIENT_SHARES')
      if (buy) value = limit
      expected = wanted
      quote = price
      data = encodeFunctionData({
        abi,
        functionName: action,
        args: [
          BigInt(marketId),
          side === 'YES',
          BigInt(shares),
          BigInt(limitWei),
          BigInt(price.deadline),
          account.nonce,
        ],
      })
    } else if (action === 'openRound') {
      if (input.confirmSeedWei !== String(SEED)) invalid('confirmSeedWei')
      const [{ m }, account] = await Promise.all([this.latest(input.kind), this.account(from)])
      if (account.balance < SEED) fail('INSUFFICIENT_BALANCE')
      value = SEED
      if (m.result === 0n) fail('ROUND_ACTIVE')
      expected = this.total + 1n
      data = encodeFunctionData({ abi, functionName: action, args: [BigInt(input.kind)] })
    } else {
      const m = await this.round(input.marketId)
      if (action === 'claim') {
        const p = await this.position(from, input.marketId)
        if (!m.result || p.claimed || !(p.yes + p.no)) fail('NOT_CLAIMABLE')
        expected = (m.result === 1n ? p.yes : p.no) * UNIT
      } else if (action === 'claimLiquidity') {
        if (!m.result || m.liquidityClaimed || !isAddressEqual(m.liquidityProvider, from))
          fail('NOT_CLAIMABLE')
        expected = m.liquidityPayout
      } else {
        if (m.result || m.closesAt > this.head.timestamp) fail('NOT_SETTLEABLE')
        expected = m.progress >= m.target ? 1n : 2n
      }
      data = encodeFunctionData({ abi, functionName: action, args: [BigInt(input.marketId)] })
    }
    const call = { account: from, to: address, value, data }
    const [simulated, gasUnits, gasPrice] = await Promise.all([
      this.c.call({ ...call, blockNumber: this.head.number }),
      this.c.estimateGas({ ...call, blockNumber: this.head.number }),
      this.c.getGasPrice(),
    ])
    ensure(gasUnits > 0n && gasUnits <= 2_000_000n && gasPrice <= 500_000_000_000n)
    const estimate = executionEstimate(input, expected, gasUnits, gasPrice)
    {
      ensure(simulated.data)
      const decoded: unknown = decodeFunctionResult({ abi, functionName: action, data: simulated.data })
      ensure(typeof decoded === 'bigint' && decoded === expected)
    }
    const stamp = await this.stamp()
    if (quote && BigInt(quote.deadline) <= now() + 3n) fail('MARKET_CLOSED')
    return {
      ...stamp,
      mode: 'unsigned' as const,
      broadcast: false,
      request: { ...input, from },
      quote,
      simulationResult: expected.toString(),
      estimate,
      inputHash: keccak256(data),
      transaction: { chainId, from, to: address, value: numberToHex(value), data },
    }
  }
  async receipt({ hash: raw }: Input['receipt']) {
    const hash = raw.toLowerCase() as Hash
    try {
      const [tx, r] = await Promise.all([
        this.c.getTransaction({ hash }),
        this.c.getTransactionReceipt({ hash }),
      ])
      if (!tx.to || !isAddressEqual(tx.to, address) || r.blockNumber < vibenet.block)
        fail('UNKNOWN_RECEIPT', 404)
      const [block, code] = await Promise.all([
        this.c.getBlock({ blockNumber: r.blockNumber }),
        this.c.getCode({ address, blockNumber: r.blockNumber }),
      ])
      ensure(code && keccak256(code) === runtimeHash && block.number <= this.head.number)
      const call = decodeFunctionData({ abi, data: tx.input })
      if (!methods.some((n) => n === call.functionName)) fail('UNKNOWN_RECEIPT', 404)
      const p: Pending = {
        network: chainId,
        signer: getAddress(tx.from),
        contract: address,
        type: call.functionName as Pending['type'],
        hash,
        inputHash: keccak256(tx.input),
        created: Number(block.timestamp) * 1000,
        status: 'pending',
      }
      if (call.functionName === 'buy' || call.functionName === 'sell') {
        const [marketId, yes, shares, , deadline, nonce] = call.args
        Object.assign(p, {
          market: String(marketId),
          yes,
          shares: String(shares),
          deadline: String(deadline),
          nonce: String(nonce),
        })
      } else if (call.functionName === 'openRound') p.kind = String(call.args[0])
      else if (
        call.functionName === 'claim' ||
        call.functionName === 'claimLiquidity' ||
        call.functionName === 'settleRound'
      )
        p.market = String(call.args[0])
      const checked = checkReceipt(p, tx, r, block)
      return {
        ...(await this.stamp()),
        hash,
        action: p.type,
        from: p.signer,
        inputHash: p.inputHash,
        status: checked.status,
        marketId: checked.market ? Number(checked.market) : undefined,
        side: p.yes === undefined ? undefined : p.yes ? 'YES' : 'NO',
        shares: p.shares,
        amountWei: checked.amount,
        valueWei: String(tx.value),
        outcome: checked.outcome,
        nonce: p.nonce,
        inclusion: {
          height: String(block.number),
          hash: block.hash,
          time: iso(block.timestamp),
          confirmations: String(this.head.number - block.number + 1n),
        },
      }
    } catch (e) {
      if (e instanceof ServiceError) throw e
      if (e instanceof TransactionReceiptNotFoundError || e instanceof TransactionNotFoundError)
        fail('UNKNOWN_RECEIPT', 404)
      // Surface transient transport failures to the read-only snapshot retry.
      // A bad payment, wrong receipt or event mismatch still fails immediately.
      if (
        e instanceof BaseError &&
        e.walk(
          (cause) =>
            cause instanceof HttpRequestError ||
            cause instanceof RpcRequestError ||
            cause instanceof TimeoutError ||
            cause instanceof BlockNotFoundError,
        )
      )
        throw e
      fail('UNVERIFIED_RECEIPT', 503)
    }
  }
}
