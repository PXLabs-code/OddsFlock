import {
  decodeFunctionData,
  encodeFunctionData,
  type Address,
  type Hash,
  isAddressEqual,
  isHash,
  keccak256,
  parseEventLogs,
  zeroHash,
  type Block,
  type Transaction,
  type TransactionReceipt,
} from 'viem'
import { abi } from './contract'
import { SEED, UNIT } from './pricing'
import type { Action } from '../agents/protocol'

export type Pending = {
  network: number
  signer: Address
  contract: Address
  hash: Hash
  inputHash: Hash
  type: Action
  created: number
  status: 'pending' | 'confirmed' | 'failed'
  block?: string
  afterBlock?: string
  outcome?: string
  market?: string
  kind?: string
  yes?: boolean
  shares?: string
  nonce?: string
  deadline?: string
  amount?: string
}

function check(condition: unknown): asserts condition {
  if (!condition) throw Error('changedReceipt')
}

// Validate transaction inclusion even for a revert. A missing or inconsistent receipt
// is indeterminate and must leave the original submission pending.
export function checkReceipt(p: Pending, tx: Transaction, r: TransactionReceipt, block: Block): Pending {
  check(!tx.authorizationList?.length && tx.type !== 'eip7702' && !('calls' in tx && tx.calls))
  check(
    tx.chainId === p.network &&
      tx.hash === p.hash &&
      r.transactionHash === p.hash &&
      isAddressEqual(tx.from, p.signer) &&
      isAddressEqual(r.from, p.signer) &&
      keccak256(tx.input) === p.inputHash &&
      r.gasUsed > 0n &&
      r.gasUsed <= tx.gas &&
      (r.status === 'success' || r.status === 'reverted') &&
      tx.blockNumber === r.blockNumber &&
      block.number === r.blockNumber &&
      (p.afterBlock === undefined || r.blockNumber > BigInt(p.afterBlock)) &&
      isHash(r.blockHash) &&
      r.blockHash !== zeroHash &&
      tx.blockHash === r.blockHash &&
      block.hash === r.blockHash &&
      Number.isSafeInteger(r.transactionIndex) &&
      r.transactionIndex >= 0 &&
      tx.transactionIndex === r.transactionIndex &&
      block.transactions[r.transactionIndex] === p.hash &&
      block.timestamp > 0n &&
      block.timestamp <= 8_640_000_000_000n,
  )
  const done: Pending = {
    ...p,
    status: r.status === 'success' ? 'confirmed' : 'failed',
    block: String(r.blockNumber),
  }
  const target = p.contract
  check(
    target &&
      tx.to &&
      r.to &&
      !r.contractAddress &&
      isAddressEqual(target, tx.to) &&
      isAddressEqual(target, r.to),
  )
  const call = decodeFunctionData({ abi, data: tx.input })
  check(call.functionName === p.type && encodeFunctionData({ abi, ...call }) === tx.input)
  const approved =
    call.functionName === 'buy' ? call.args[3] : call.functionName === 'openRound' ? SEED : 0n
  check(tx.value === approved)
  if (p.market !== undefined)
    check(String(call.args?.[0]) === p.market && BigInt(p.market) <= BigInt(Number.MAX_SAFE_INTEGER))
  if (call.functionName === 'openRound') check(String(call.args[0]) === p.kind)
  if (call.functionName === 'buy' || call.functionName === 'sell') {
    const [, yes, shares, , deadline, nonce] = call.args
    check(
      (p.yes === undefined || yes === p.yes) &&
        (p.shares === undefined || String(shares) === p.shares) &&
        String(deadline) === p.deadline &&
        String(nonce) === p.nonce,
    )
    done.yes = yes
    done.shares = String(shares)
  }

  // Ignore only other emitters. The published ABI
  // emits exactly one event except for openRound, which emits a pair in order.
  const emitted = r.logs.filter((l) => isAddressEqual(l.address, target))
  if (r.status === 'reverted') {
    check(!emitted.length)
    return done
  }
  check(emitted.length === (p.type === 'openRound' ? 2 : 1))
  const events = parseEventLogs({ abi, logs: emitted, strict: true })
  check(events.length === emitted.length)
  emitted.forEach((log, i) => {
    const name = events[i].eventName
    const words = name === 'Traded' ? 5 : name === 'MarketCreated' ? 2 : 1
    check(
      log.removed === false &&
        log.transactionHash === p.hash &&
        log.transactionIndex === r.transactionIndex &&
        log.blockHash === r.blockHash &&
        log.blockNumber === r.blockNumber &&
        Number.isSafeInteger(log.logIndex) &&
        log.logIndex >= 0 &&
        log.data.length === 2 + words * 64 &&
        log.topics.length ===
          (['Traded', 'Claimed', 'LiquidityClaimed', 'RoundOpened'].includes(name) ? 3 : 2) &&
        log.topics.every(isHash),
    )
  })
  const [event, opened] = events
  if ('user' in event.args) check(isAddressEqual(event.args.user, p.signer))
  if ('id' in event.args) {
    check(
      event.args.id > 0n &&
        event.args.id <= BigInt(Number.MAX_SAFE_INTEGER) &&
        (!p.market || String(event.args.id) === p.market),
    )
    done.market = String(event.args.id)
  }
  switch (call.functionName) {
    case 'buy':
    case 'sell': {
      check(event.eventName === 'Traded')
      const { isBuy, yes, shares, amount, nonce } = event.args
      const limit = call.args[3]
      check(
        isBuy === (p.type === 'buy') &&
          yes === done.yes &&
          String(shares) === done.shares &&
          shares > 0n &&
          shares <= 10000n &&
          String(nonce) === p.nonce &&
          block.timestamp <= call.args[4] &&
          call.args[4] <= block.timestamp + 120n &&
          limit > 0n &&
          limit <= shares * UNIT &&
          amount > 0n &&
          (isBuy
            ? amount <= shares * UNIT && amount <= limit
            : amount < shares * UNIT && amount >= limit),
      )
      return { ...done, amount: String(amount) }
    }
    case 'claim':
      check(
        event.eventName === 'Claimed' &&
          event.args.payout % UNIT === 0n &&
          (p.outcome === undefined || p.outcome === String(event.args.payout)),
      )
      return { ...done, amount: String(event.args.payout) }
    case 'claimLiquidity':
      check(
        event.eventName === 'LiquidityClaimed' &&
          event.args.payout > 0n &&
          isAddressEqual(event.args.provider, p.signer) &&
          (p.outcome === undefined || p.outcome === String(event.args.payout)),
      )
      return { ...done, amount: String(event.args.payout) }
    case 'openRound': {
      const kind = call.args[0]
      const days = kind === 1n ? 1n : kind === 2n ? 3n : 7n
      check(
        event.eventName === 'MarketCreated' &&
          opened.eventName === 'RoundOpened' &&
          emitted[1].logIndex > emitted[0].logIndex &&
          opened.args.id === event.args.id &&
          opened.args.kind === kind &&
          opened.args.target === (kind === 1n ? 1_000_000_000_000_000n : kind === 2n ? 5n : 500n) &&
          event.args.yesBps === 5000n &&
          event.args.closesAt === block.timestamp + days * 86400n,
      )
      return done
    }
    case 'settleRound':
      check(
        event.eventName === 'Resolved' &&
          [1n, 2n].includes(event.args.result) &&
          (p.outcome === undefined || p.outcome === String(event.args.result)),
      )
      return { ...done, outcome: String(event.args.result) }
    default:
      throw Error('changedReceipt')
  }
}
