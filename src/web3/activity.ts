import {
  decodeEventLog,
  getAbiItem,
  isAddress,
  isAddressEqual,
  isHash,
  keccak256,
  padHex,
  toEventSelector,
  toHex,
  zeroAddress,
  type Address,
  type Hash,
  type Hex,
  type RpcLog,
} from 'viem'
import { chain, verifyContract } from './chain'
import { abi, runtimeHash } from './contract'
import { moderato } from './deployment'
import type { NetworkId } from './networks'

// Read-only activity is deliberately separate from signed requests and local Pending records.
export type Activity = {
  type: 'faucet' | 'buy' | 'sell' | 'claim'
  hash: Hash
  block: bigint
  logIndex: number
  at: number // block time, milliseconds since epoch
  amount: bigint // positive PX cents, or zero for a losing claim
  market?: bigint
  yes?: boolean
  shares?: bigint
  nonce?: bigint
}
export type ActivityPage = {
  fromBlock: bigint
  toBlock: bigint
  next?: bigint
  items: Activity[]
}

export function activityWindow(net: NetworkId): bigint {
  return net === moderato.chain ? 10_000n : 1_000n
}

const funded = toEventSelector(getAbiItem({ abi, name: 'Funded' }))
const traded = toEventSelector(getAbiItem({ abi, name: 'Traded' }))
const claimed = toEventSelector(getAbiItem({ abi, name: 'Claimed' }))
const pageLimit = 16

function check(condition: unknown): asserts condition {
  if (!condition) throw Error('activity')
}

function quantity(value: Hex | null) {
  check(typeof value === 'string' && /^0x(0|[1-9a-fA-F][0-9a-fA-F]{0,15})$/.test(value))
  return BigInt(value)
}

type Row = { item: Omit<Activity, 'at'>; log: RpcLog; index: number }

function decode(
  log: RpcLog,
  funding: boolean,
  address: Address,
  user: Hex,
  fromBlock: bigint,
  toBlock: bigint,
): Row {
  const { topics, data, transactionHash: hash } = log
  check(log.removed === false && isAddressEqual(log.address, address))
  check(log.blockHash && isHash(log.blockHash) && hash && isHash(hash))
  const block = quantity(log.blockNumber)
  const logIndex = Number(quantity(log.logIndex))
  const index = Number(quantity(log.transactionIndex))
  check(
    block >= fromBlock &&
      block <= toBlock &&
      Number.isSafeInteger(index) &&
      Number.isSafeInteger(logIndex),
  )
  check(Array.isArray(topics) && topics.length === (funding ? 2 : 3) && topics.every((t) => isHash(t)))
  check(topics.at(-1)?.toLowerCase() === user.toLowerCase())
  check(funding ? topics[0] === funded : topics[0] === traded || topics[0] === claimed)
  check(
    typeof data === 'string' &&
      data.length === (topics[0] === traded ? 322 : 66) &&
      /^0x[0-9a-fA-F]+$/.test(data),
  )
  const event = decodeEventLog({ abi, topics, data, strict: true })
  const base = { hash, block, logIndex }
  if (event.eventName === 'Funded') {
    check(event.args.amount === 1_000_000n)
    return { log, index, item: { ...base, type: 'faucet', amount: event.args.amount } }
  }
  if (event.eventName === 'Claimed') {
    const { id: market, payout: amount } = event.args
    check(market > 0n && amount % 50n === 0n)
    return { log, index, item: { ...base, type: 'claim', market, amount } }
  }
  check(event.eventName === 'Traded')
  const { id: market, yes, isBuy, shares, amount, nonce } = event.args
  check(market > 0n && shares > 0n && shares <= 10_000n && amount > 0n)
  check(isBuy ? amount <= shares * 100n : amount < shares * 100n)
  return {
    log,
    index,
    item: { ...base, type: isBuy ? 'buy' : 'sell', market, yes, amount, shares, nonce },
  }
}

function sameData(a: { data: Hex; topics: readonly Hex[] }, b: RpcLog) {
  return (
    a.data === b.data &&
    a.topics.length === b.topics.length &&
    a.topics.every((t, i) => t === b.topics[i])
  )
}

// Match every selected log to both its successful receipt and a canonical block by number.
// Fetch headers with transaction hashes only, never full transactions for unrelated users.
async function corroborate(c: ReturnType<typeof chain>, rows: Row[]): Promise<Activity[]> {
  const heights = new Set(rows.map((row) => row.item.block))
  const hashes = new Set(rows.map((row) => row.item.hash))
  const blocks = new Map(
    [...heights].map((blockNumber) => [
      blockNumber,
      c.getBlock({ blockNumber, includeTransactions: false }),
    ]),
  )
  const receipts = new Map([...hashes].map((hash) => [hash, c.getTransactionReceipt({ hash })]))
  return Promise.all(
    rows.map(async ({ item, log, index }) => {
      const [block, receipt] = await Promise.all([blocks.get(item.block), receipts.get(item.hash)])
      check(
        block &&
          block.number === item.block &&
          block.hash === log.blockHash &&
          block.transactions[index] === item.hash,
      )
      check(block.timestamp > 0n && block.timestamp <= 8_640_000_000_000n)
      check(
        receipt &&
          receipt.status === 'success' &&
          receipt.transactionHash === item.hash &&
          receipt.blockNumber === item.block &&
          receipt.blockHash === block.hash &&
          receipt.transactionIndex === index,
      )
      const matches = receipt.logs.filter((l) => l.logIndex === item.logIndex)
      const match = matches[0]
      check(
        matches.length === 1 &&
          match.removed === false &&
          isAddressEqual(match.address, log.address) &&
          match.blockHash === block.hash &&
          match.blockNumber === item.block &&
          match.transactionHash === item.hash &&
          match.transactionIndex === index &&
          sameData(match, log),
      )
      return { ...item, at: Number(block.timestamp) * 1000 }
    }),
  )
}

/** Inclusive end height. Pass page.next to move back, or a known height to resume directly. */
export async function loadActivity(
  net: NetworkId,
  contract: Address,
  signer: Address,
  end?: bigint,
): Promise<ActivityPage> {
  check(isAddress(contract) && isAddress(signer) && contract !== zeroAddress && signer !== zeroAddress)
  const c = chain(net)
  const preset = net === moderato.chain && isAddressEqual(contract, moderato.address)
  const floor = preset ? moderato.block : 0n
  const head = await c.getBlockNumber()
  const toBlock = end ?? head
  check(typeof toBlock === 'bigint' && toBlock >= floor && toBlock <= head)
  const start = toBlock - activityWindow(net) + 1n
  let fromBlock = start < floor ? floor : start
  const address = await verifyContract(net, contract, toBlock)

  // The two event families index the signer in different positions. A bare multi-event
  // viem filter would silently omit the indexed user and fetch every wallet's history.
  const user = padHex(signer)
  const range = { address, fromBlock: toHex(fromBlock), toBlock: toHex(toBlock) }
  const [funds, actions] = await Promise.all([
    c.request({ method: 'eth_getLogs', params: [{ ...range, topics: [funded, user] }] }),
    c.request({ method: 'eth_getLogs', params: [{ ...range, topics: [[traded, claimed], null, user] }] }),
  ])
  check(Array.isArray(funds) && Array.isArray(actions) && funds.length + actions.length <= 4096)
  const unique = new Map<string, Row>()
  for (const [logs, funding] of [
    [funds, true],
    [actions, false],
  ] as const) {
    for (const log of logs) {
      const row = decode(log, funding, address, user, fromBlock, toBlock)
      const key = row.item.block + ':' + row.item.logIndex
      const other = unique.get(key)
      if (other) {
        check(
          other.item.hash === row.item.hash &&
            other.log.blockHash === log.blockHash &&
            other.index === row.index &&
            sameData(other.log, log),
        )
      } else unique.set(key, row)
    }
  }
  const rows = [...unique.values()].sort(
    (a, b) => Number(b.item.block - a.item.block) || b.item.logIndex - a.item.logIndex,
  )
  // Never split a block across pages. In a dense window defer whole older blocks to the next cursor.
  if (rows.length > pageLimit) {
    const boundary = rows[pageLimit].item.block
    fromBlock = rows[0].item.block === boundary ? boundary : boundary + 1n
  }
  const visible = rows.filter((r) => r.item.block >= fromBlock)
  check(visible.length <= 64)
  let next = fromBlock > floor ? fromBlock - 1n : undefined
  if (next !== undefined && !preset) {
    // A custom deployment may start inside this window. Don't walk back to genesis.
    const code = await c.getCode({ address, blockNumber: next })
    if (!code || code === '0x') next = undefined
    else if (keccak256(code) !== runtimeHash) throw Error('code')
  }
  return { fromBlock, toBlock, next, items: await corroborate(c, visible) }
}
