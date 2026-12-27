import {
  decodeFunctionResult,
  isAddressEqual,
  isHash,
  keccak256,
  numberToHex,
  zeroHash,
  type Address,
  type Hash,
} from 'viem'
import { type Order, type Prepare, type Action, methods } from '../agents/protocol'
import { browserClient } from '../agents/browser'
import { verifyIntent } from '../../packages/agent-client'
import { abi, runtimeHash } from './contract'
import { vibenet } from './deployment'
import { UNIT } from './pricing'
import { readClient as rpc } from './rpc'
import { readSnapshot } from './retry'
import { assertSigner, type Provider, type Session } from '../web3/client'
import { requestWalletAction } from '../web3/wallet-action'
import { walletBlocked } from '../web3/wallet-policy'

const { chain, address } = vibenet
const api = browserClient
type Client = ReturnType<typeof api>
type Plan = Awaited<ReturnType<Client['prepare']>>
export type Receipt = Awaited<ReturnType<Client['receipt']>>
export type RequestOrder =
  | (Order & { expectedWei: string; slippage: 0 | 50 | 100 })
  | { action: 'claim' | 'settleRound' | 'claimLiquidity'; marketId: number }
  | { action: 'openRound'; kind: number; confirmSeedWei: '10000000000000000' }
export type Review = {
  intent: Prepare
  plan: Plan
  expires: number
  gasWei: bigint
  kind: number
  signer: Session
}
export type RecordItem = {
  hash?: Hash
  inputHash: Hash
  action: Action
  marketId?: number
  created: number
  afterBlock: string
  valueWei: string
  status: 'unknown' | 'pending' | 'confirmed' | 'failed' | 'dismissed'
}
const fault = (reason: string): never => {
  throw new Error(reason)
}
function requireThat(ok: unknown, reason = 'UNVERIFIED'): asserts ok {
  if (!ok) fault(reason)
}
export function limitFor(order: Order & { expectedWei: string; slippage: 0 | 50 | 100 }) {
  const exact = BigInt(order.expectedWei)
  requireThat(exact > 0n && [0, 50, 100].includes(order.slippage), 'BAD_LIMIT')
  const delta = (exact * BigInt(order.slippage)) / 10000n
  if (order.action === 'sell') return exact - delta
  const ceiling = BigInt(order.shares) * UNIT
  return exact + delta > ceiling ? ceiling : exact + delta
}

// A separate request directly to the pinned RPC. No URL, claim amount, signing field or
// contract binding is taken on faith from the API. Never follow RPC redirects or CCIP reads.
async function inspect(intent: Prepare, plan: Plan) {
  const tx = verifyIntent(intent, plan)
  const publicClient = rpc()
  const [network, head, quoted] = await Promise.all([
    publicClient.getChainId(),
    publicClient.getBlock({ blockTag: 'latest' }),
    publicClient.getBlock({ blockNumber: BigInt(plan.block.height) }),
  ])
  requireThat(
    network === chain &&
      quoted.hash === plan.block.hash &&
      quoted.timestamp * 1000n === BigInt(Date.parse(plan.block.time)) &&
      quoted.number >= vibenet.block &&
      head.number >= quoted.number &&
      Math.abs(Date.now() - Number(head.timestamp) * 1000) < 45000,
  )
  const blockNumber = head.number
  const value = BigInt(tx.value)
  const call = { account: tx.from, to: address, value, data: tx.data }
  const [code, delegated, balance, sample, gas, gasPrice, kind] = await Promise.all([
    publicClient.getCode({ address, blockNumber }),
    publicClient.getCode({ address: tx.from, blockNumber }),
    publicClient.getBalance({ address: tx.from, blockNumber }),
    publicClient.call({ ...call, blockNumber }),
    publicClient.estimateGas(call),
    publicClient.getGasPrice(),
    intent.action === 'openRound'
      ? intent.kind
      : publicClient
          .readContract({
            address,
            abi,
            blockNumber,
            functionName: 'market',
            args: [BigInt(intent.marketId)],
          })
          .then((m) => {
            if (plan.quote)
              requireThat(
                m.closesAt * 1000n === BigInt(Date.parse(plan.quote.closesAt)) &&
                  BigInt(plan.quote.deadline) < m.closesAt,
              )
            return Number(m.kind)
          }),
  ])
  requireThat(
    code && keccak256(code) === runtimeHash && (!delegated || delegated === '0x') && sample.data,
  )
  const output: unknown = decodeFunctionResult({ abi, functionName: intent.action, data: sample.data })
  requireThat(typeof output === 'bigint' && output.toString() === plan.simulationResult, 'QUOTE_CHANGED')
  requireThat(gas > 0n && gas <= 2_000_000n && gasPrice <= 500_000_000_000n)
  const gasWei = gas * gasPrice
  requireThat(balance >= value + gasWei, 'INSUFFICIENT_BALANCE')
  requireThat([1, 2, 3].includes(kind))
  const canonical = await publicClient.getBlock({ blockNumber })
  requireThat(canonical.hash === head.hash && canonical.number === blockNumber)
  return { gasWei, kind, blockNumber }
}

export async function prepareOrder(signer: Session, order: RequestOrder): Promise<Review> {
  requireThat(signer.chainId === chain, 'WRONG_NETWORK')
  const from = signer.address
  let intent: Prepare
  if ('side' in order) {
    const { action, marketId, side, shares, expectedWei } = order
    const local = { action, marketId, side, shares }
    const [quote, funds] = await Promise.all([api().quote(local), api().portfolio({ from, marketId })])
    requireThat(quote.amountWei === expectedWei, 'QUOTE_CHANGED')
    intent = {
      ...local,
      from,
      expectedWei,
      limitWei: String(limitFor(order)),
      expectedNonce: funds.nonce,
    }
  } else intent = { ...order, from }
  const plan = await api().prepare(intent)
  const { gasWei, kind } = await inspect(intent, plan)
  const expires = Math.min(
    Date.parse(plan.block.time) + 43000,
    signer.expiresAt,
    plan.quote ? (plan.quote.deadline - 4) * 1000 : Infinity,
  )
  requireThat(expires > Date.now() + 1500, 'EXPIRED')
  return { intent, plan, expires, gasWei, kind, signer }
}

function storageKey(from: Address) {
  return ['predictx', 'eth', 'v2', chain, address, from.toLowerCase()].join(':')
}
const validHash = (value: unknown): value is Hash =>
  typeof value === 'string' && isHash(value) && value !== zeroHash
function validEntry(r: RecordItem) {
  return (
    r &&
    typeof r === 'object' &&
    methods.includes(r.action) &&
    Number.isSafeInteger(r.created) &&
    r.created > 0 &&
    r.created <= 8_640_000_000_000_000 &&
    (!r.marketId || (Number.isSafeInteger(r.marketId) && r.marketId > 0)) &&
    validHash(r.inputHash) &&
    typeof r.afterBlock === 'string' &&
    /^[1-9][0-9]{0,19}$/.test(r.afterBlock) &&
    BigInt(r.afterBlock) >= vibenet.block &&
    typeof r.valueWei === 'string' &&
    /^(0|[1-9][0-9]{0,16})$/.test(r.valueWei) &&
    ['unknown', 'pending', 'confirmed', 'failed', 'dismissed'].includes(r.status) &&
    (r.status === 'unknown'
      ? r.hash === undefined
      : (r.status === 'dismissed' && r.hash === undefined) || validHash(r.hash))
  )
}
// Public intent fingerprints and transaction hashes only. No signature, bearer token, private key,
// or remembered transaction parameters may be reconstructed from this display journal.
export function journal(from: Address): RecordItem[] {
  try {
    const raw = localStorage.getItem(storageKey(from))
    const items: RecordItem[] = raw ? JSON.parse(raw) : []
    if (!Array.isArray(items) || items.length > 100 || !items.every(validEntry)) return fault('STORAGE')
    return items
  } catch {
    return fault('STORAGE')
  }
}
const same = (a: RecordItem, b: RecordItem) => a.created === b.created && a.inputHash === b.inputHash
function write(from: Address, entry: RecordItem, prior?: RecordItem, remove = false) {
  const items = journal(from)
  if (
    entry.hash &&
    items.some((e) => !same(e, entry) && e.hash?.toLowerCase() === entry.hash?.toLowerCase())
  )
    fault('DUPLICATE_HASH')
  if (prior && !items.some((e) => same(e, prior) && prior.status === e.status && prior.hash === e.hash))
    fault('STALE_RECORD')
  const next = items.filter((e) => !same(e, prior || entry))
  if (!remove) next.unshift(entry)
  try {
    const contents = JSON.stringify(next.slice(0, 100))
    localStorage.setItem(storageKey(from), contents)
    requireThat(localStorage.getItem(storageKey(from)) === contents)
  } catch {
    fault('STORAGE')
  }
  window.dispatchEvent(new Event('px-eth-journal'))
}
const unresolved = (r: RecordItem) => r.status === 'pending' || r.status === 'unknown'
async function lock<T>(from: Address, run: () => Promise<T>) {
  if (!navigator.locks) return fault('LOCK_UNAVAILABLE')
  return navigator.locks.request(storageKey(from), { ifAvailable: true }, async (held) => {
    if (!held) return fault('IN_PROGRESS')
    return run()
  })
}

export async function sendReviewed(
  provider: Provider,
  review: Review,
  permitted: () => boolean,
  prompted: () => void,
) {
  const { intent, plan, expires, signer } = review
  const from = signer.address
  const { reply, pending } = await lock(from, async () => {
    requireThat(!journal(from).some(unresolved), 'PENDING')
    requireThat(Date.now() < expires, 'EXPIRED')
    requireThat(signer.chainId === chain && isAddressEqual(from, intent.from as Address), 'WRONG_NETWORK')
    const cost = await inspect(intent, plan)
    requireThat(
      cost.gasWei * 100n <= review.gasWei * 115n + 100n && cost.kind === review.kind,
      'GAS_CHANGED',
    )
    await assertSigner(provider, signer)
    requireThat(Date.now() < expires, 'EXPIRED')
    const tx = verifyIntent(intent, plan)
    requireThat(permitted(), 'changedSession')
    const pending: RecordItem = {
      inputHash: keccak256(tx.data),
      action: intent.action,
      marketId: 'marketId' in intent ? intent.marketId : undefined,
      created: Date.now(),
      afterBlock: String(cost.blockNumber),
      valueWei: String(BigInt(tx.value)),
      status: 'unknown',
    }
    // Persist before crossing the wallet boundary. A lost provider response must never trigger a retry.
    write(from, pending)
    if (!permitted() || walletBlocked()) {
      write(from, pending, pending, true)
      return fault('changedSession')
    }
    // Do not hold the cross-tab lock while a wallet is out of focus or unresponsive.
    // The persisted unknown entry is the interlock. Late responses compare-and-set it.
    const reply = (async () => {
      try {
        return {
          value: await requestWalletAction(provider, {
            method: 'eth_sendTransaction',
            params: [
              {
                chainId: numberToHex(chain),
                from: tx.from,
                to: address,
                data: tx.data,
                value: tx.value,
              },
            ],
          }),
        }
      } catch (e) {
        return { rejected: typeof e === 'object' && e && 'code' in e && e.code === 4001 }
      }
    })()
    prompted()
    return { pending, reply }
  })
  const response = await reply
  if ('rejected' in response && response.rejected) {
    await lock(from, async () => write(from, pending, pending, true))
    return fault('REJECTED')
  }
  const hash = response.value
  if (!validHash(hash)) return fault('UNKNOWN_SEND')
  const record: RecordItem = { ...pending, hash: hash.toLowerCase() as Hash, status: 'pending' }
  try {
    await lock(from, async () => write(from, record, pending))
  } catch (e) {
    if (e instanceof Error && e.message === 'DUPLICATE_HASH') return fault('INTENT_MISMATCH')
    // Always surface a valid hash to the user even if browser storage becomes unavailable.
    return { record, saved: false }
  }
  return { record, saved: true }
}

export async function inspectReceipt(hash: string): Promise<Receipt> {
  requireThat(validHash(hash), 'INVALID_HASH')
  const r = await api().receipt({ hash })
  const { AgentReader } = await import('../agents/markets')
  // Keep the independent RPC check even when the API succeeded. A transient
  // read failure may restart that check once. No wallet action is repeated.
  const direct = await readSnapshot(async () => {
    const reader = await AgentReader.open()
    return reader.receipt({ hash })
  })
  for (const key of [
    'hash',
    'inputHash',
    'action',
    'from',
    'valueWei',
    'status',
    'marketId',
    'side',
    'shares',
    'nonce',
    'amountWei',
    'outcome',
  ] as const)
    requireThat(r[key] === direct[key])
  requireThat(
    r.inclusion.hash === direct.inclusion.hash && r.inclusion.height === direct.inclusion.height,
  )
  return direct
}
export async function reconcile(from: Address, prior: RecordItem, hash = prior.hash) {
  requireThat(hash && validHash(hash), 'INVALID_HASH')
  requireThat(!prior.hash || hash.toLowerCase() === prior.hash.toLowerCase(), 'INTENT_MISMATCH')
  const receipt = await inspectReceipt(hash)
  requireThat(BigInt(receipt.inclusion.height) > BigInt(prior.afterBlock), 'INTENT_MISMATCH')
  requireThat(
    isAddressEqual(receipt.from, from) &&
      receipt.inputHash === prior.inputHash &&
      receipt.valueWei === prior.valueWei &&
      receipt.action === prior.action &&
      (!prior.marketId || receipt.status === 'failed' || prior.marketId === receipt.marketId),
    'INTENT_MISMATCH',
  )
  await lock(from, async () =>
    write(
      from,
      { ...prior, hash, status: receipt.status, marketId: receipt.marketId || prior.marketId },
      prior,
    ),
  )
  window.dispatchEvent(new Event('px-eth-settled'))
  return receipt
}
export async function dismiss(from: Address, prior: RecordItem) {
  requireThat(unresolved(prior))
  return lock(from, async () => write(from, { ...prior, status: 'dismissed' }, prior))
}
