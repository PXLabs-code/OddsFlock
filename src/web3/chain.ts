import {
  createPublicClient,
  http,
  encodeFunctionData,
  isAddressEqual,
  keccak256,
  numberToHex,
  getAddress,
  isAddress,
  isHash,
  parseEventLogs,
  type Address,
  type Hex,
  type Hash,
  type ContractFunctionReturnType,
} from 'viem'
import { abi, bytecode, runtimeHash } from './contract'
import { allowedChain, networks, type NetworkId } from './networks'
import { assertSigner, type Provider, type Session } from './client'

type Read<Name extends 'market' | 'position' | 'account'> = ContractFunctionReturnType<
  typeof abi,
  'view',
  Name
>
export type Position = Read<'position'>
export type Account = Read<'account'>
export type Market = Read<'market'> & { id: bigint; position?: Position }
export type Snapshot = {
  height: bigint
  time: bigint
  owner: Address
  address: Address
  total: bigint
  markets: Market[]
  account?: Account
  available: bigint[]
}
export const pageSize = 9n

function makeClient(id: NetworkId) {
  return createPublicClient({
    transport: http(networks[id].rpc, {
      batch: { wait: 12, batchSize: 16 },
      timeout: 12500,
      retryCount: 1,
      retryDelay: 500,
      fetchOptions: {
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
      },
    }),
    cacheTime: 0,
  })
}
const clients = new Map<NetworkId, ReturnType<typeof makeClient>>()
export function chain(id: NetworkId) {
  if (!allowedChain(id, typeof location === 'undefined' ? 'http://localhost' : location.origin))
    throw Error('chain')
  if (!clients.has(id)) clients.set(id, makeClient(id))
  return clients.get(id)!
}
export async function verifyContract(net: NetworkId, address: Address, blockNumber?: bigint) {
  const c = chain(net)
  const [id, code] = await Promise.all([c.getChainId(), c.getCode({ address, blockNumber })])
  if (id !== net) throw Error('chain')
  if (!code || keccak256(code) !== runtimeHash) throw Error('code')
  return getAddress(address)
}
export async function loadSnapshot(
  net: NetworkId,
  address: Address,
  user?: Address,
  page = 0,
): Promise<Snapshot> {
  const c = chain(net)
  const block = await c.getBlock({ blockTag: 'latest', includeTransactions: false })
  const options = { abi, address, blockNumber: block.number } as const
  const verified = await verifyContract(net, address, block.number)
  const [owner, total, account, ...active] = await Promise.all([
    c.readContract({ ...options, functionName: 'owner' }),
    c.readContract({ ...options, functionName: 'marketCount' }),
    user ? c.readContract({ ...options, functionName: 'account', args: [user] }) : undefined,
    ...[1n, 2n, 3n].map((kind) =>
      c.readContract({ ...options, functionName: 'activeRound', args: [kind] }),
    ),
  ])
  const ids: bigint[] = []
  for (let i = total - BigInt(page) * pageSize; i > 0n && BigInt(ids.length) < pageSize; i--) ids.push(i)
  const fetchIds = new Set([...ids, ...active.filter((v) => v > 0n)])
  const marketData = new Map(
    await Promise.all(
      [...fetchIds].map(async (id) => {
        const [m, position] = await Promise.all([
          c.readContract({ ...options, functionName: 'market', args: [id] }),
          user && ids.includes(id)
            ? c.readContract({ ...options, functionName: 'position', args: [id, user] })
            : undefined,
        ])
        return [id, { ...m, id, position }] as const
      }),
    ),
  )
  const markets = ids
    .map((id) => marketData.get(id)!)
    .sort((a, b) => {
      if (Boolean(a.result) !== Boolean(b.result)) return a.result ? 1 : -1
      return Number(a.closesAt - b.closesAt)
    })
  const available = [1n, 2n, 3n].filter((_, i) => !active[i] || marketData.get(active[i])!.result !== 0n)
  return {
    height: block.number,
    time: block.timestamp,
    owner: getAddress(owner),
    total,
    account,
    markets,
    address: verified,
    available,
  }
}
export type Order = {
  type: 'buy' | 'sell'
  market: bigint
  yes: boolean
  shares: bigint
  expected: bigint
  slippage: bigint
  nonce: bigint
  deadline: bigint
}
export type Request =
  | Order
  | { type: 'deploy' | 'faucet' }
  | { type: 'claim' | 'voidMarket' | 'settleRound'; market: bigint }
  | { type: 'openRound'; kind: bigint }
  | { type: 'resolve' | 'setPaused'; market: bigint; flag: boolean }
  | { type: 'createMarket'; title: string; rules: string; end: bigint; bps: bigint }
export function priceLimit(order: Pick<Order, 'type' | 'slippage' | 'expected'>) {
  if (order.expected <= 0n || order.slippage < 0n || order.slippage > 500n) throw Error('changed')
  const delta = (order.expected * order.slippage) / 10000n
  return order.type === 'buy' ? order.expected + delta : order.expected - delta
}
export function callData(action: Request): Hex {
  const functionName = action.type
  switch (action.type) {
    case 'deploy':
      return bytecode
    case 'faucet':
      return encodeFunctionData({ abi, functionName: 'faucet' })
    case 'claim':
    case 'voidMarket':
    case 'settleRound':
      return encodeFunctionData({ abi, functionName: action.type, args: [action.market] })
    case 'resolve':
    case 'setPaused':
      return encodeFunctionData({ abi, functionName: action.type, args: [action.market, action.flag] })
    case 'createMarket':
      return encodeFunctionData({
        abi,
        functionName: action.type,
        args: [action.title, action.rules, action.end, action.bps],
      })
    case 'openRound':
      return encodeFunctionData({ abi, functionName: action.type, args: [action.kind] })
    case 'buy':
    case 'sell':
      return encodeFunctionData({
        abi,
        functionName: action.type,
        args: [
          action.market,
          action.yes,
          action.shares,
          priceLimit(action),
          action.deadline,
          action.nonce,
        ],
      })
    default:
      throw Error('unknown action: ' + functionName)
  }
}

export type Pending = {
  network: NetworkId
  signer: Address
  contract?: Address
  type: Request['type']
  market?: string
  hash: Hash
  inputHash: Hash
  created: number
  status: 'pending' | 'confirmed' | 'failed'
  deployed?: Address
  block?: string
  nonce?: string
  deadline?: string
  kind?: string
  shares?: string
  amount?: string
  yes?: boolean
}
export async function preflight(session: Session, contract: Address | undefined, action: Request) {
  const id = session.chainId,
    c = chain(id)
  if (action.type !== 'deploy') {
    if (!contract) throw Error('code')
    await verifyContract(id, contract)
  } else if ((await c.getChainId()) !== id) throw Error('chain')
  const to = action.type === 'deploy' ? undefined : contract
  const data = callData(action)
  const tx = { account: session.address, data, ...(to ? { to } : {}) }
  const [result, gas] = await Promise.all([c.call(tx), c.estimateGas(tx)])
  if (action.type === 'deploy' && (!result.data || keccak256(result.data) !== runtimeHash))
    throw Error('code')
  return { data, to, gas }
}

export async function send(
  provider: Provider,
  session: Session,
  contract: Address | undefined,
  action: Request,
): Promise<Pending> {
  const net = session.chainId
  const { data, to } = await preflight(session, contract, action)
  // The last step before involving a signer validates the server session and the selected account.
  await assertSigner(provider, session)
  const hash = await provider.request({
    method: 'eth_sendTransaction',
    params: [
      {
        from: session.address,
        chainId: numberToHex(net),
        data,
        ...(to ? { to } : {}),
        value: '0x0',
      },
    ],
  })
  if (typeof hash !== 'string' || !isHash(hash)) throw Error('invalid-hash')
  return {
    hash,
    network: net,
    signer: session.address,
    contract: to,
    type: action.type,
    inputHash: keccak256(data),
    market: 'market' in action ? String(action.market) : undefined,
    created: Date.now(),
    status: 'pending',
    ...('kind' in action ? { kind: String(action.kind) } : {}),
    ...('nonce' in action
      ? {
          nonce: String(action.nonce),
          deadline: String(action.deadline),
          shares: String(action.shares),
          yes: action.yes,
        }
      : {}),
  }
}

export async function confirm(p: Pending, timeout = 80000): Promise<Pending> {
  const c = chain(p.network)
  // A timeout is not a rejection. Never automatically resend or switch to a replacement transaction.
  const receipt = await c.waitForTransactionReceipt({
    hash: p.hash,
    pollingInterval: 1500,
    timeout,
    checkReplacement: false,
  })
  const [tx, id] = await Promise.all([c.getTransaction({ hash: p.hash }), c.getChainId()])
  if (
    id !== p.network ||
    (tx.chainId !== undefined && tx.chainId !== p.network) ||
    tx.hash !== p.hash ||
    receipt.transactionHash !== p.hash ||
    tx.blockHash !== receipt.blockHash ||
    !isAddressEqual(receipt.from, p.signer) ||
    !isAddressEqual(tx.from, p.signer) ||
    tx.value !== 0n ||
    keccak256(tx.input) !== p.inputHash ||
    (p.contract
      ? !tx.to ||
        !receipt.to ||
        !isAddressEqual(p.contract, tx.to) ||
        !isAddressEqual(p.contract, receipt.to)
      : !!tx.to || !!receipt.to)
  )
    throw Error('changed')
  const done: Pending = {
    ...p,
    deployed: undefined,
    status: receipt.status === 'success' ? 'confirmed' : 'failed',
    block: String(receipt.blockNumber),
  }
  if (done.status !== 'confirmed') return done
  if (p.type === 'deploy') {
    if (!receipt.contractAddress || tx.input !== bytecode || p.contract) throw Error('code')
    done.deployed = await verifyContract(p.network, receipt.contractAddress, receipt.blockNumber)
    return done
  }
  const contract = p.contract
  if (!contract) throw Error('changed')
  // Filter by emitting contract first. A chain may emit additional gas-payment logs.
  const logs = parseEventLogs({
    abi,
    logs: receipt.logs.filter((l) => isAddressEqual(l.address, contract)),
    strict: true,
  })
  for (const log of logs) {
    const event = log.eventName
    if ('id' in log.args && p.market && String(log.args.id) !== p.market) continue
    if ('user' in log.args && !isAddressEqual(log.args.user, p.signer)) continue
    if (event === 'Traded' && (p.type === 'buy' || p.type === 'sell')) {
      const a = log.args
      if (
        a.isBuy !== (p.type === 'buy') ||
        String(a.nonce) !== p.nonce ||
        String(a.shares) !== p.shares ||
        a.yes !== p.yes
      )
        throw Error('changed')
      return {
        ...done,
        market: String(a.id),
        amount: String(a.amount),
        shares: String(a.shares),
        yes: a.yes,
      }
    }
    if (event === 'Claimed' && p.type === 'claim') return { ...done, amount: String(log.args.payout) }
    if (event === 'Funded' && p.type === 'faucet') return { ...done, amount: String(log.args.amount) }
    if (event === 'MarketCreated' && p.type === 'createMarket')
      return { ...done, market: String(log.args.id) }
    if (event === 'RoundOpened' && p.type === 'openRound' && p.kind === String(log.args.kind))
      return { ...done, market: String(log.args.id) }
    if (event === 'PauseChanged' && p.type === 'setPaused') return done
    if (event === 'Resolved' && ['resolve', 'voidMarket', 'settleRound'].includes(p.type)) return done
  }
  throw Error('changed')
}

export function conflicting(
  history: Pending[],
  request: Request,
  address: Address | undefined,
  now: bigint,
  ms = Date.now(),
) {
  return history.find((p) => {
    if (p.status !== 'pending' || p.contract !== (request.type === 'deploy' ? undefined : address))
      return false
    if ('nonce' in request) {
      if (p.type !== 'buy' && p.type !== 'sell') return false
      if (p.nonce !== undefined && p.nonce !== String(request.nonce)) return false
      return p.deadline ? BigInt(p.deadline) >= now : ms - p.created < 120000
    }
    if (p.type !== request.type || ms - p.created >= 120000) return false
    if ('market' in request) return p.market === String(request.market)
    if ('kind' in request) return p.kind === String(request.kind)
    return true
  })
}

function journalId(id: NetworkId, address: Address) {
  return 'predictx.tx.' + id + '.' + address.toLowerCase()
}
export function journal(id: NetworkId, signer: Address): Pending[] {
  try {
    const raw: Pending[] = JSON.parse(localStorage.getItem(journalId(id, signer)) || '[]')
    return raw
      .filter(
        (r) =>
          r.network === id &&
          r.signer === signer &&
          isHash(r.hash) &&
          isHash(r.inputHash) &&
          (!r.contract || isAddress(r.contract)) &&
          (!r.deployed || isAddress(r.deployed)) &&
          ['pending', 'confirmed', 'failed'].includes(r.status) &&
          Number.isSafeInteger(r.created) &&
          r.created > 0 &&
          r.created < 8640000000000000 &&
          [
            'deploy',
            'buy',
            'sell',
            'claim',
            'openRound',
            'setPaused',
            'resolve',
            'voidMarket',
            'settleRound',
            'createMarket',
            'faucet',
          ].includes(r.type) &&
          [r.block, r.market, r.amount, r.shares, r.deadline, r.kind, r.nonce].every(
            (n) => n === undefined || (typeof n === 'string' && /^\d{1,78}$/.test(n)),
          ) &&
          (r.yes === undefined || typeof r.yes === 'boolean'),
      )
      .slice(0, 60)
  } catch {
    return []
  }
}
export function record(item: Pending) {
  const list = [item, ...journal(item.network, item.signer).filter((p) => p.hash !== item.hash)].slice(
    0,
    60,
  )
  try {
    localStorage.setItem(journalId(item.network, item.signer), JSON.stringify(list))
  } catch {}
  return list
}
export async function gasFaucet(session: Session, provider: Provider) {
  if (session.chainId !== 42431) throw Error('chain')
  const c = chain(42431)
  if ((await c.getChainId()) !== 42431) throw Error('chain')
  await assertSigner(provider, session)
  const result = await c.request<{
    Method: 'tempo_fundAddress'
    Parameters: [Address]
    ReturnType: Hash[]
  }>(
    {
      method: 'tempo_fundAddress',
      params: [session.address],
    },
    { retryCount: 0 },
  )
  if (!Array.isArray(result) || !result.length || result.length > 12 || !result.every(isHash))
    throw Error('rate')
  const receipts = await Promise.all(
    result.map((hash) => c.waitForTransactionReceipt({ hash, checkReplacement: false, timeout: 50000 })),
  )
  if ((await c.getChainId()) !== 42431) throw Error('chain')
  if (receipts.some((r, i) => r.status !== 'success' || r.transactionHash !== result[i]))
    throw Error('receipt')
  return result
}
export function quote(
  net: NetworkId,
  address: Address,
  id: bigint,
  yes: boolean,
  buy: boolean,
  shares: bigint,
  blockNumber: bigint,
) {
  return chain(net).readContract({
    address,
    abi,
    functionName: 'quote',
    args: [id, yes, buy, shares],
    blockNumber,
  })
}
