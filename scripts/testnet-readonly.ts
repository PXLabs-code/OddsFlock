// Public nodes execute a temporary markets over five simulated blocks. No signing or writes.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import {
  type Abi,
  type AbiStateMutability,
  type Address,
  type ContractFunctionArgs,
  type ContractFunctionName,
  type ContractFunctionReturnType,
  type Hex,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  getContractAddress,
  keccak256,
  sliceHex,
  stringToHex,
  toHex,
} from 'viem'
import { abi, bytecode, runtimeHash } from '../src/web3/contract.ts'
import { networks } from '../src/web3/networks.ts'

const chainIds = { 'base-sepolia': 84532, sepolia: 11155111 } as const
type Network = keyof typeof chainIds
type Method =
  | 'eth_chainId'
  | 'eth_getBlockByNumber'
  | 'eth_call'
  | 'eth_estimateGas'
  | 'eth_simulateV1'
  | 'eth_getCode'
type CallResult = {
  status: Hex
  returnData: Hex
  gasUsed: Hex
  error?: { code: number; message: string; data?: Hex }
}
type Block = { hash: Hex; parentHash: Hex; number: Hex; timestamp: Hex }
type SimBlock = Block & { calls: CallResult[] }
type Name = ContractFunctionName<typeof abi>
type Order = {
  [N in Name]: [
    N,
    ...Extract<ContractFunctionArgs<typeof abi, AbiStateMutability, N>, readonly unknown[]>,
  ]
}[Name]
type SimulationCall = { from: Address; to?: Address; data: Hex }

export function parseTarget(args: string[]) {
  const [name = 'base-sepolia', block] = args
  if (
    !Object.hasOwn(chainIds, name) ||
    args.length > 2 ||
    (block !== undefined && !/^[1-9]\d{0,15}$/.test(block))
  ) {
    throw new Error('Usage: testnet-readonly.ts [base-sepolia|sepolia] [positive decimal block]')
  }
  const chainId = chainIds[name as Network]
  return { chainId, endpoint: networks[chainId].rpc, blockTag: block ? toHex(BigInt(block)) : 'latest' }
}

function requestFor(endpoint: string) {
  let counter = 0
  return async function request<T>(method: Method, params: unknown[] = []): Promise<T> {
    const id = ++counter
    const res = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30_000),
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
    })
    if (!res.ok) throw new Error(method + ' HTTP ' + res.status)
    const parsed = await res.json()
    if (parsed.error)
      throw new Error(
        method + ' RPC ' + parsed.error.code + ' ' + String(parsed.error.message).slice(0, 100),
      )
    assert(
      parsed.id === id && parsed.jsonrpc === '2.0' && parsed.result != null,
      'Bad RPC response for ' + method,
    )
    return parsed.result as T
  }
}

function simulation(t: bigint) {
  // Synthetic callers have no keys and no real transactions. All state is discarded by the RPC.
  const owner = sliceHex(keccak256(stringToHex('PredictX:simulation:owner:v1')), 12)
  const trader = sliceHex(keccak256(stringToHex('PredictX:simulation:trader:v1')), 12)
  const participant = sliceHex(keccak256(stringToHex('PredictX:simulation:rounds:v1')), 12)
  const to = getContractAddress({ from: owner, nonce: 0n })
  const deploy = { from: owner, data: bytecode }
  const from =
    (sender: Address) =>
    (...[functionName, ...args]: Order): SimulationCall => ({
      from: sender,
      to,
      data: encodeFunctionData({ abi: abi as Abi, functionName: String(functionName), args }),
    })
  const manage = from(owner)
  const trade = from(trader)
  const round = from(participant)
  const block = (after: bigint, calls: SimulationCall[]) => ({
    blockOverrides: { time: toHex(t + after) },
    calls,
  })
  const deadline = t + 250n
  const blockStateCalls = [
    block(30n, [
      deploy,
      manage('createMarket', 'PX / deterministic test', 'Resolve YES after close', t + 300n, 5000n),
      manage('createMarket', 'PX / timeout test', 'Leave unresolved', t + 360n, 5000n),
      trade('faucet'),
      trade('quote', 1n, true, true, 10n),
      trade('buy', 1n, true, 10n, 1000n, deadline, 0n),
      trade('quote', 1n, true, false, 3n),
      trade('sell', 1n, true, 3n, 1n, deadline, 1n),
      trade('buy', 2n, false, 6n, 600n, deadline, 2n),
      trade('account', trader),
      trade('position', 1n, trader),
      round('faucet'),
      round('openRound', 1n),
      round('openRound', 2n),
      round('openRound', 3n),
      round('buy', 3n, true, 2000n, 200000n, deadline, 0n),
      round('buy', 4n, false, 5n, 500n, deadline, 1n),
      round('buy', 5n, true, 510n, 51000n, deadline, 2n),
      round('sell', 5n, true, 10n, 1n, deadline, 3n),
      round('market', 3n),
      round('market', 4n),
      round('market', 5n),
    ]),
    block(600n, [
      manage('resolve', 1n, true),
      trade('claim', 1n),
      trade('position', 1n, trader),
      trade('claim', 1n),
    ]),
    block(90_000n, [
      trade('voidMarket', 2n),
      trade('claim', 2n),
      trade('account', trader),
      trade('settleRound', 3n),
      round('claim', 3n),
    ]),
    block(300_000n, [trade('settleRound', 4n), round('claim', 4n)]),
    block(610_000n, [trade('settleRound', 5n), round('claim', 5n), round('account', participant)]),
  ]
  return { deploy, to, blockStateCalls }
}

function verify(blocks: SimBlock[], parent: Block, plan: ReturnType<typeof simulation>) {
  assert.equal(blocks.length, plan.blockStateCalls.length)
  for (const [i, b] of blocks.entries()) {
    assert.equal(b.parentHash, i === 0 ? parent.hash : blocks[i - 1].hash, 'Unexpected simulated parent')
    assert.equal(BigInt(b.number), BigInt(parent.number) + BigInt(i + 1))
    assert.equal(BigInt(b.timestamp), BigInt(plan.blockStateCalls[i].blockOverrides.time))
    assert.equal(b.calls.length, plan.blockStateCalls[i].calls.length)
    for (const [j, c] of b.calls.entries()) {
      if (i === 1 && j === 3) {
        assert.equal(c.status, '0x0', 'Repeated claim did not revert')
        const data = c.error?.data || c.returnData
        assert.equal(decodeErrorResult({ abi, data }).errorName, 'AlreadyClaimed')
      } else {
        assert.equal(
          c.status,
          '0x1',
          'Simulated call ' + i + '/' + j + ' failed: ' + (c.error?.message ?? 'no details'),
        )
      }
    }
  }
  const [trades, resolved, expired, day3, day7] = blocks.map((block) => block.calls)
  const decode = <F extends Name>(functionName: F, r: CallResult) =>
    decodeFunctionResult({
      abi: abi as Abi,
      functionName: String(functionName),
      data: r.returnData,
    }) as ContractFunctionReturnType<typeof abi, AbiStateMutability, F>
  assert.equal(decode('createMarket', trades[1]), 1n)
  assert.equal(decode('createMarket', trades[2]), 2n)
  const cost = decode('buy', trades[5])
  const proceeds = decode('sell', trades[7])
  const noCost = decode('buy', trades[8])
  assert.equal(decode('quote', trades[4]), cost)
  assert.equal(decode('quote', trades[6]), proceeds)
  assert(cost > 0n && cost <= 1000n && proceeds > 0n && proceeds <= 300n && noCost > 0n && noCost <= 600n)
  const remaining = 1_000_000n - cost + proceeds - noCost
  assert.deepEqual(decode('account', trades[9]), { balance: remaining, nonce: 3n, funded: true })
  assert.deepEqual(decode('position', trades[10]), { yes: 7n, no: 0n, claimed: false, payout: 0n })
  const yesPayout = decode('claim', resolved[1])
  assert.equal(yesPayout, 700n)
  assert.deepEqual(decode('position', resolved[2]), { yes: 7n, no: 0n, claimed: true, payout: 700n })
  const voidPayout = decode('claim', expired[1])
  assert.equal(voidPayout, 300n)
  const balance = remaining + yesPayout + voidPayout
  assert.deepEqual(decode('account', expired[2]), { balance, nonce: 3n, funded: true })
  // A different participant trades the three public rounds. Any caller can settle them.
  const volume = decode('buy', trades[15])
  const roundBalance =
    1_000_000n -
    volume -
    decode('buy', trades[16]) -
    decode('buy', trades[17]) +
    decode('sell', trades[18])
  const rounds = [
    { kind: 1n, progress: volume, target: 100000n, result: 1n, claim: 200000n, calls: expired.slice(3) },
    { kind: 2n, progress: 1n, target: 5n, result: 2n, claim: 500n, calls: day3 },
    { kind: 3n, progress: 500n, target: 500n, result: 1n, claim: 50000n, calls: day7 },
  ]
  for (const [i, r] of rounds.entries()) {
    assert.equal(decode('openRound', trades[12 + i]), BigInt(3 + i))
    const m = decode('market', trades[19 + i])
    assert.equal(m.kind, r.kind)
    assert.equal(m.progress, r.progress)
    assert.equal(m.target, r.target)
    assert.equal(decode('settleRound', r.calls[0]), r.result)
    assert.equal(decode('claim', r.calls[1]), r.claim)
  }
  const paid = rounds.reduce((v, r) => v + r.claim, roundBalance)
  assert.deepEqual(decode('account', day7[2]), { balance: paid, nonce: 4n, funded: true })
  return {
    calls: blocks.flatMap((b) => b.calls).length,
    expectedRevert: 'AlreadyClaimed',
    publicRounds: rounds.map(({ kind, progress, target, result, claim }) => ({
      kind,
      progress,
      target,
      result,
      claim,
    })),
    publicBalanceCents: paid,
    cents: { cost, proceeds, noCost, yesPayout, voidPayout, balance },
  }
}

export async function runSimulation(args: string[]) {
  const { endpoint, chainId, blockTag } = parseTarget(args)
  const rpc = requestFor(endpoint)
  assert.equal(Number(await rpc<Hex>('eth_chainId')), chainId, 'Unexpected chain ID')
  const parent = await rpc<Block>('eth_getBlockByNumber', [blockTag, false])
  if (blockTag !== 'latest') assert.equal(parent.number, blockTag)
  const plan = simulation(BigInt(parent.timestamp))
  const gas = await rpc<Hex>('eth_estimateGas', [plan.deploy, parent.number])
  const runtime = await rpc<Hex>('eth_call', [plan.deploy, parent.number])
  assert.equal(keccak256(runtime), runtimeHash, 'Runtime hash mismatch')
  const blocks = await rpc<SimBlock[]>('eth_simulateV1', [
    { blockStateCalls: plan.blockStateCalls },
    parent.number,
  ])
  const checks = verify(blocks, parent, plan)
  assert.equal(await rpc<Hex>('eth_getCode', [plan.to, 'latest']), '0x', 'Address unexpectedly has code')
  return {
    mode: 'read-only',
    broadcast: false,
    chainId,
    endpoint,
    block: Number(parent.number),
    blockHash: parent.hash,
    blockTime: new Date(Number(parent.timestamp) * 1000).toISOString(),
    runtimeHash,
    creationGasEstimate: Number(gas),
    ...checks,
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  runSimulation(process.argv.slice(2))
    .then((data) =>
      console.log(JSON.stringify(data, (_, v) => (typeof v === 'bigint' ? v.toString() : v), 2)),
    )
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : 'Simulation failed')
      process.exitCode = 1
    })
}
