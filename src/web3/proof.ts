// Public evidence for a single isolated browser run. No wallet or user-provided RPC.
import {
  createClient,
  encodeFunctionData,
  getContractAddress,
  http,
  isAddressEqual,
  keccak256,
  parseEventLogs,
  type Hash,
} from 'viem'
import {
  getBlock,
  getBlockNumber,
  getChainId,
  getCode,
  getTransaction,
  getTransactionReceipt,
  readContract,
} from 'viem/actions'
import { abi, bytecode, runtimeHash } from './contract'
import { moderato } from './deployment'
import { networks } from './networks'

export const experiment = {
  contract: '0x531f04EFe2A44971C73B41875CBc456d4C9Cb1e4',
  user: '0xca62953886C416821Bc1295eA3af96C428180F5a',
  steps: [
    { step: 'deploy', hash: '0xcf5a47c242c3976654bd68bc1dab6fe417851898419168be25dd2f39d5c7baf1' },
    { step: 'faucet', hash: '0x62013106bed352328f38e731dc1795f0efe3b41695aa63781615fb616691b1ce' },
    { step: 'createMarket', hash: '0xb21447cbdca704701e444367eeb35e20907aec2bdd56143829798aead3bc7c7d' },
    { step: 'buy', hash: '0xdded33c515eabf3934c919c2704db50f721ee123749f8b939f42bb4056ab2bbb' },
    { step: 'sell', hash: '0x0c0d89fef64836ed1c82e2b0e45d457027418130667d0f5c982cf3e007aa9159' },
    { step: 'resolve', hash: '0x76cff0522c75a810da1af562a694414660c76ec9014961f1d7ddac6c200d56fa' },
    { step: 'claim', hash: '0x2948e8fc4c4497cbd66d288371ad290bfbcf9b86c4d93591e1633a199b0553bd' },
  ],
} as const

export type ProofStep = {
  step: (typeof experiment.steps)[number]['step']
  hash: Hash
  block: bigint
  at: number
  cashCents: bigint
  yes: bigint
  gas: bigint
  delta: bigint
}

const { contract, user } = experiment
const chainId = moderato.chain
const question = 'PredictX QA · Will the deployer hold 65 YES shares at close?'
const rules =
  'Test only. YES if the deployer holds exactly 65 YES shares at the deadline, as recorded by position(1, owner()).'
const close = 1798319820n

// Compare the complete calldata, including the actual price limits, deadlines and order nonces.
function input(step: ProofStep['step']) {
  switch (step) {
    case 'deploy':
      return bytecode
    case 'faucet':
      return encodeFunctionData({ abi, functionName: step })
    case 'createMarket':
      return encodeFunctionData({ abi, functionName: step, args: [question, rules, close, 6200n] })
    case 'buy':
      return encodeFunctionData({
        abi,
        functionName: step,
        args: [1n, true, 100n, 6243n, 1798319754n, 0n],
      })
    case 'sell':
      return encodeFunctionData({
        abi,
        functionName: step,
        args: [1n, true, 35n, 2166n, 1798319759n, 1n],
      })
    case 'resolve':
      return encodeFunctionData({ abi, functionName: step, args: [1n, true] })
    case 'claim':
      return encodeFunctionData({ abi, functionName: step, args: [1n] })
  }
}

class ProofMismatch extends Error {}
export class ProofUnavailable extends Error {}
function check(condition: unknown, part: string): asserts condition {
  if (!condition) throw new ProofMismatch('Proof mismatch: ' + part)
}

async function verify(signal: AbortSignal) {
  const endpoint = networks[chainId].rpc
  check(
    chainId === 42431 &&
      endpoint === 'https://rpc.moderato.tempo.xyz' &&
      !isAddressEqual(contract, moderato.address),
    'network',
  )
  const c = createClient({
    transport: http(endpoint, {
      batch: { batchSize: 16, wait: 5 },
      timeout: 12000,
      retryCount: 0,
      methods: {
        include: [
          'eth_chainId',
          'eth_blockNumber',
          'eth_getCode',
          'eth_call',
          'eth_getBlockByNumber',
          'eth_getTransactionByHash',
          'eth_getTransactionReceipt',
        ],
      },
      fetchOptions: {
        credentials: 'omit',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        cache: 'no-store',
        signal,
      },
    }),
    cacheTime: 0,
  })
  const [id, height] = await Promise.all([getChainId(c), getBlockNumber(c)])
  check(id === chainId && height > 0n, 'chain ID')
  const shared = { address: contract, abi } as const
  const opts = { ...shared, blockNumber: height } as const
  const [code, owner, market, account, position, entries] = await Promise.all([
    getCode(c, { address: contract, blockNumber: height }),
    readContract(c, { ...opts, functionName: 'owner' }),
    readContract(c, { ...opts, functionName: 'market', args: [1n] }),
    readContract(c, { ...opts, functionName: 'account', args: [user] }),
    readContract(c, { ...opts, functionName: 'position', args: [1n, user] }),
    Promise.all(
      experiment.steps.map(async ({ step, hash }, index) => {
        const [tx, r] = await Promise.all([
          getTransaction(c, { hash }),
          getTransactionReceipt(c, { hash }),
        ])
        check(
          tx.hash === hash &&
            r.transactionHash === hash &&
            tx.chainId === chainId &&
            tx.value === 0n &&
            tx.nonce === index &&
            tx.input === input(step) &&
            isAddressEqual(tx.from, user) &&
            isAddressEqual(r.from, user),
          step + ' transaction',
        )
        check(
          r.status === 'success' &&
            r.gasUsed > 0n &&
            r.gasUsed <= tx.gas &&
            tx.blockNumber === r.blockNumber &&
            tx.transactionIndex === r.transactionIndex &&
            tx.blockHash === r.blockHash &&
            r.blockNumber <= height,
          step + ' receipt',
        )
        if (step === 'deploy') {
          check(
            !tx.to &&
              !r.to &&
              r.contractAddress &&
              isAddressEqual(r.contractAddress, contract) &&
              isAddressEqual(getContractAddress({ from: user, nonce: BigInt(tx.nonce) }), contract),
            'deployment',
          )
        } else {
          check(
            tx.to &&
              r.to &&
              !r.contractAddress &&
              isAddressEqual(tx.to, contract) &&
              isAddressEqual(r.to, contract),
            step + ' destination',
          )
        }
        return { step, hash, r }
      }),
    ),
  ])
  check(code && keccak256(code) === runtimeHash && isAddressEqual(owner, user), 'runtime or owner')
  check(
    market.kind === 0n &&
      market.result === 1n &&
      market.question === question &&
      market.rules === rules &&
      market.closesAt === close &&
      market.volume === 8388n,
    'settled market',
  )

  // Read each account and position at its receipt's block, not just the latest balance.
  const history = await Promise.all(
    entries.map(async ({ step, hash, r }) => {
      const blockNumber = r.blockNumber
      const [block, balance, holding] = await Promise.all([
        getBlock(c, { blockNumber }),
        readContract(c, { ...shared, blockNumber, functionName: 'account', args: [user] }),
        step === 'deploy' || step === 'faucet'
          ? undefined
          : readContract(c, { ...shared, blockNumber, functionName: 'position', args: [1n, user] }),
      ])
      check(
        block.number === blockNumber &&
          block.hash === r.blockHash &&
          block.transactions[r.transactionIndex] === hash,
        step + ' block',
      )
      return { step, hash, r, block, balance, holding }
    }),
  )

  let cashCents = 0n,
    yes = 0n,
    nonce = 0n,
    previous = 0n,
    timestamp = 0n
  const steps: ProofStep[] = []
  for (const { step, hash, r, block, balance, holding } of history) {
    check(block.number > previous && block.timestamp > timestamp, step + ' order')
    previous = block.number
    timestamp = block.timestamp
    const before = cashCents
    // Ignore the separate TIP-20 fee logs. Accept exactly one canonical market event per call.
    const logs = r.logs.filter((l) => isAddressEqual(l.address, contract))
    if (step === 'deploy') {
      check(logs.length === 0, 'constructor logs')
    } else {
      check(
        logs.length === 1 &&
          !logs[0].removed &&
          logs[0].transactionHash === hash &&
          logs[0].transactionIndex === r.transactionIndex &&
          logs[0].blockHash === block.hash &&
          logs[0].blockNumber === block.number,
        step + ' log',
      )
      const [event] = parseEventLogs({ abi, logs, strict: true })
      check(
        event &&
          (!('user' in event.args) || isAddressEqual(event.args.user, user)) &&
          (!('id' in event.args) || event.args.id === 1n),
        step + ' event',
      )
      switch (step) {
        case 'faucet':
          check(event.eventName === 'Funded' && event.args.amount === 1000000n, 'funding')
          cashCents += event.args.amount
          break
        case 'createMarket':
          check(
            event.eventName === 'MarketCreated' &&
              event.args.yesBps === 6200n &&
              event.args.closesAt === close &&
              timestamp < close,
            'creation',
          )
          break
        case 'buy':
        case 'sell': {
          const buy = step === 'buy'
          check(
            event.eventName === 'Traded' &&
              event.args.yes &&
              event.args.isBuy === buy &&
              event.args.nonce === nonce &&
              event.args.shares === (buy ? 100n : 35n) &&
              event.args.amount === (buy ? 6212n : 2176n) &&
              timestamp < close,
            step,
          )
          yes += buy ? event.args.shares : -event.args.shares
          cashCents += buy ? -event.args.amount : event.args.amount
          nonce++
          break
        }
        case 'resolve':
          check(
            event.eventName === 'Resolved' &&
              event.args.result === 1n &&
              yes === 65n &&
              timestamp >= close &&
              timestamp < close + 86400n,
            'resolution',
          )
          break
        case 'claim':
          check(event.eventName === 'Claimed' && event.args.payout === yes * 100n, 'payout')
          cashCents += event.args.payout
      }
    }
    check(
      balance.balance === cashCents && balance.nonce === nonce && balance.funded === (step !== 'deploy'),
      step + ' account',
    )
    if (holding)
      check(
        holding.yes === yes &&
          holding.no === 0n &&
          holding.claimed === (step === 'claim') &&
          holding.payout === (step === 'claim' ? 6500n : 0n),
        step + ' position',
      )
    steps.push({
      step,
      hash,
      block: block.number,
      at: Number(timestamp) * 1000,
      cashCents,
      yes,
      gas: r.gasUsed,
      delta: cashCents - before,
    })
  }
  // Redeemed shares are retained for historical reporting by PredictXTestnet.
  check(
    cashCents === 1002464n &&
      account.balance === cashCents &&
      account.nonce === 2n &&
      account.funded &&
      position.claimed &&
      position.payout === 6500n &&
      position.yes === 65n &&
      position.no === 0n,
    'final state',
  )
  return { height, steps }
}

export async function readProof(): Promise<{ height: bigint; steps: ProofStep[] }> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 25000)
  try {
    return await verify(controller.signal)
  } catch (error) {
    // Never forward raw RPC errors, request bodies or server responses to the page or CLI.
    if (error instanceof ProofMismatch) throw error
    throw new ProofUnavailable('Could not read Tempo proof')
  } finally {
    clearTimeout(timeout)
    controller.abort()
  }
}
