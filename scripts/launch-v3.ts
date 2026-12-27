/**
 * One-time, valueless Base Vibenet deployment. Simulation is the default.
 * No signer, private key, chain, RPC, arbitrary call, amount or recipient can be supplied.
 * The optional address is the public identity of an independent test price reporter only.
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { createInterface } from 'node:readline'
import { writeFile, access, rename } from 'node:fs/promises'
import { setTimeout as delay } from 'node:timers/promises'
import { fileURLToPath, pathToFileURL } from 'node:url'
import {
  createPublicClient,
  defineChain,
  encodeDeployData,
  encodeFunctionData,
  getContractAddress,
  http,
  isAddressEqual,
  isAddress,
  getAddress,
  keccak256,
  isHash,
  zeroHash,
  zeroAddress,
  isHex,
  type Address,
  type Hex,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { format, resolveConfig } from 'prettier'
import { abi, oracleAbi, oracleRuntimeHash, runtimeHash } from '../src/v3/contract'
import { bytecode, oracleBytecode } from './v3-bytecode'
import { fetchObservation, observedAt, reporterDelay, verifyProof } from '../src/v3/oracle'
import { published } from '../src/agents/protocol'
import { references, terms, deploymentArgs } from './v3-series'
import { networks } from '../src/web3/networks'
import { release } from '../src/v3/release'
const rpc = networks[84538453].rpc
const chain = defineChain({
  id: 84538453,
  name: 'Base Vibenet',
  nativeCurrency: { name: 'Test ETH', symbol: 'ETH', decimals: 18 },
  rpcUrls: { default: { http: [rpc] } },
  testnet: true,
})
const c = createPublicClient({
  chain,
  cacheTime: 0,
  ccipRead: false,
  pollingInterval: 1200,
  transport: http(rpc, { retryCount: 0, timeout: 15000, fetchOptions: { redirect: 'error' } }),
})
const json = (v: unknown, spaces?: number) =>
  JSON.stringify(v, (_, x) => (typeof x === 'bigint' ? String(x) : x), spaces)
const log = (v: object) => console.log(json(v))
let stage = 'arguments'

const sequence = [
  'deployOracle',
  'deployMarkets',
  'faucet',
  'buy',
  'sell',
  'settle',
  'settleShared',
  'claim',
] as const
type Action = (typeof sequence)[number]
export type LaunchReceipt = { action: Action; hash: Hex; block: string; gasUsed: string }
const commands = {
  check: 'Check the existing request again. This only reads public state.',
  save: 'Retry writing the same confirmed evidence to disk.',
  retry: 'Rebuild the unsent step with a fresh preflight. It may be sent once.',
  resume: 'Continue to the next authorized step of this test rehearsal.',
  settle: 'Verify the official close and proceed through settlement and claim.',
}
export type RecoveryNotice = { command: keyof typeof commands; stage: string; expected?: Hex }
type Pause = (notice: RecoveryNotice) => Promise<void>

// Read one prompt at a time. Do not queue commands while a transaction is in flight.
async function promptOperator(notice: RecoveryNotice) {
  const { command } = notice
  const show = () =>
    log({
      ...notice,
      instruction: commands[command],
      prompt:
        'Type ' +
        command +
        ' or exit. Exiting permanently discards this disposable account. Never resend an uncertain transaction.',
    })
  const input = createInterface({ input: process.stdin, terminal: false })
  try {
    show()
    for await (const line of input) {
      if (line.trim() === command) return
      if (line.trim() === 'exit') break
      show()
    }
  } finally {
    input.close()
  }
  throw Error('Operator stopped the rehearsal')
}

// Only retry work that cannot broadcast. Never put a network submission in this loop.
async function recover<T>(
  operation: () => Promise<T>,
  notice: RecoveryNotice,
  pause: Pause = promptOperator,
): Promise<T> {
  for (;;) {
    try {
      return await operation()
    } catch {
      await pause(notice)
    }
  }
}

/** Keep the public hash before sending. Even a lost or inconsistent transport
 * reply can only lead to a lookup of that exact hash, never another send. */
export async function runLaunchStep(
  action: Action,
  transactions: LaunchReceipt[],
  operations: {
    prepare: (nonce: number) => Promise<{ expected: Hex; data: Hex; send: () => Promise<Hex> }>
    confirm: (expected: Hex, data: Hex, nonce: number) => Promise<LaunchReceipt>
    persist: (receipts: readonly LaunchReceipt[]) => Promise<void>
    pause: Pause
  },
) {
  const nonce = transactions.length
  assert(action === sequence[nonce] && transactions.every((row, index) => row.action === sequence[index]))
  const { expected, data, send } = await recover(
    () => operations.prepare(nonce),
    { stage: 'preflight ' + action, command: 'retry' },
    operations.pause,
  )
  assert(isHash(expected) && expected !== zeroHash && !transactions.some((row) => row.hash === expected))
  let interrupted = false
  const pause: Pause = async (notice) => {
    interrupted = true
    await operations.pause(notice)
  }
  try {
    assert.equal(await send(), expected)
  } catch {
    await pause({ stage: 'broadcast uncertain ' + action, command: 'check', expected })
  }
  const receipt = await recover(
    async () => {
      const row = await operations.confirm(expected, data, nonce)
      assert(row.action === action && row.hash === expected)
      assert(/^[1-9]\d*$/.test(row.block) && /^[1-9]\d*$/.test(row.gasUsed))
      assert(!nonce || BigInt(row.block) > BigInt(transactions[nonce - 1].block))
      return row
    },
    { stage: 'verify receipt ' + action, command: 'check', expected },
    pause,
  )
  const snapshot = [...transactions, receipt]
  await recover(
    () => operations.persist(snapshot),
    { stage: 'record ' + action, command: 'save', expected },
    pause,
  )
  transactions.push(receipt)
  // A "check" or "save" command must never implicitly send the *next* transaction.
  if (interrupted && nonce + 1 < sequence.length && sequence[nonce + 1] !== 'settle')
    await operations.pause({ stage: 'confirmed ' + action, command: 'resume', expected })
  return receipt
}

export function launchMode(args: string[]) {
  if (!args.length) return undefined
  assert(
    args.length === 2 &&
      args[0] === '--publish-vibenet-test-pxusdc' &&
      isAddress(args[1]) &&
      args[1] !== zeroAddress,
    'Only a public Vibenet test reporter address is supported.',
  )
  return getAddress(args[1])
}
async function network() {
  assert.equal(rpc, 'https://rpc.vibes.base.org')
  assert.equal(await c.getChainId(), 84538453)
  const b = await c.getBlock()
  assert(b.gasLimit >= 5_700_000n && Math.abs(Number(b.timestamp) - Date.now() / 1000) < 45)
  return b
}
async function getTestETH(address: Address) {
  stage = 'disposable test faucet'
  try {
    const r = await fetch('https://api.vibes.base.org/api/vibenet/faucet/drip', {
      method: 'POST',
      body: JSON.stringify({ address }),
      headers: { 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    })
    await r.body?.cancel()
    assert(r.ok)
  } catch {
    log({
      stage,
      notice: 'Faucet response uncertain. Checking the balance only, without another request.',
    })
  }
  let paused = false
  await recover(
    async () => {
      for (const wait of [1, 2, 4, 8, 15]) {
        await delay(wait * 1000)
        const wei = await c.getBalance({ address })
        if (wei >= 40_000_000_000_000_000n) {
          log({ stage, wei })
          return
        }
      }
      throw Error('Test faucet not funded.')
    },
    { stage: 'disposable account balance', command: 'check' },
    async (notice) => {
      paused = true
      await promptOperator(notice)
    },
  )
  if (paused) await promptOperator({ stage: 'test faucet funded', command: 'resume' })
}
const localFile = (path: string) => fileURLToPath(new URL('../' + path, import.meta.url))
async function source(path: string, body: string) {
  const file = localFile('src/v3/' + path + '.ts')
  await writeFile(file, await format(body, { ...(await resolveConfig(file)), parser: 'typescript' }))
}
async function launch() {
  const reporter = launchMode(process.argv.slice(2))
  stage = 'compiler parity'
  execFileSync(process.execPath, [localFile('scripts/build-v3.mjs'), '--check'], { stdio: 'pipe' })
  if (reporter) {
    assert(process.stdin.isTTY && isAddressEqual(release.address, zeroAddress))
    assert(
      !(await access(localFile('docs/v3-deployment.json')).then(
        () => true,
        () => false,
      )),
    )
  }
  stage = 'read-only network and price checks'
  await network()
  const account = privateKeyToAccount(generatePrivateKey()),
    from = account.address
  const oracle = getContractAddress({ from, nonce: 0n }),
    address = getContractAddress({ from, nonce: 1n })
  const signer = reporter ?? privateKeyToAccount(generatePrivateKey()).address
  assert.equal(new Set([from, oracle, address, signer]).size, 4)
  assert.equal(await c.getTransactionCount({ address: from }), 0)
  assert.equal(await c.getBalance({ address: from }), 0n)
  assert.equal(await c.getCode({ address: oracle }), undefined)
  assert.equal(await c.getCode({ address }), undefined)
  const priceReferences = await references()
  const opening = Number((await network()).timestamp)
  const catalogue = terms(priceReferences, opening)
  const oracleData = encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] })
  const marketData = encodeDeployData({
    abi,
    bytecode,
    args: [oracle, oracleRuntimeHash, deploymentArgs(catalogue)],
  })
  const runtime = await c.call({ account: from, data: oracleData })
  assert(runtime.data && keccak256(runtime.data) === oracleRuntimeHash)
  log({
    chain: chain.id,
    mode: reporter ? 'public Vibenet only' : 'read-only',
    from,
    signer,
    oracle,
    address,
    count: catalogue.length,
    smokeClose: catalogue[0].closesAt,
    oracleRuntimeHash,
    runtimeHash,
  })
  if (!reporter) return
  await getTestETH(from)
  const transactions: LaunchReceipt[] = []
  const save = async (transactions: readonly LaunchReceipt[]) => {
    const path = localFile('docs/v3-deployment.json')
    const temporary = path + '.' + process.pid + '.tmp'
    await writeFile(
      temporary,
      json(
        {
          chainId: chain.id,
          address,
          oracle,
          signer,
          oracleRuntimeHash,
          runtimeHash,
          opening,
          priceReferences,
          catalogue,
          deployer: from,
          transactions,
        },
        2,
      ) + '\n',
    )
    await rename(temporary, path)
  }
  let budget = 0n
  async function submit(action: Action, input: Hex | (() => Promise<Hex>)) {
    const entry = await runLaunchStep(action, transactions, {
      pause: promptOperator,
      persist: save,
      prepare: async (nonce) => {
        const to = nonce < 2 ? undefined : address
        stage = 'preflight ' + action
        const data = typeof input === 'function' ? await input() : input
        const tip = await network()
        assert.equal(await c.getTransactionCount({ address: from, blockTag: 'pending' }), nonce)
        if (nonce === 0) assert.equal(data, oracleData)
        if (nonce > 0) {
          const proof = await c.getCode({ address: oracle })
          assert(proof && keccak256(proof) === oracleRuntimeHash)
          assert(
            isAddressEqual(
              await c.readContract({ address: oracle, abi: oracleAbi, functionName: 'signer' }),
              signer,
            ),
          )
        }
        if (nonce === 1) {
          assert.equal(data, marketData)
          const code = (await c.call({ account: from, data })).data
          assert(code && keccak256(code) === runtimeHash)
          assert(catalogue[0].closesAt - Number(tip.timestamp) > 600)
        } else if (nonce >= 2) {
          const code = await c.getCode({ address })
          assert(code && keccak256(code) === runtimeHash)
        }
        const tx = { to, data, value: 0n }
        const estimate = await c.estimateGas({ ...tx, account: from })
        const gas = (estimate * 108n) / 100n + 4000n
        const maxPriorityFeePerGas = 1_000_000n
        const maxFeePerGas = 2n * (await c.getGasPrice()) + maxPriorityFeePerGas
        const nextBudget = budget + gas * maxFeePerGas
        log({ action, estimate, gas, maxFeePerGas })
        assert(
          gas < tip.gasLimit &&
            gas <= 6_000_000n &&
            maxFeePerGas <= 4_000_000_000n &&
            nextBudget <= 40_000_000_000_000_000n,
        )
        assert((await c.getBalance({ address: from })) > gas * maxFeePerGas)
        const signed = await account.signTransaction({
          ...tx,
          type: 'eip1559',
          chainId: chain.id,
          nonce,
          gas,
          maxPriorityFeePerGas,
          maxFeePerGas,
        })
        const expected = keccak256(signed)
        budget = nextBudget
        log({ action, nonce, expected })
        return {
          expected,
          data,
          send: () => {
            stage = 'broadcast ' + action
            return c.request({ method: 'eth_sendRawTransaction', params: [signed] }, { retryCount: 0 })
          },
        }
      },
      confirm: async (hash, data, nonce) => {
        stage = 'receipt ' + action
        const r = await c.waitForTransactionReceipt({
          hash,
          confirmations: 2,
          checkReplacement: false,
          timeout: 60000,
        })
        assert.equal(r.status, 'success')
        assert(r.transactionHash === hash && isAddressEqual(r.from, from))
        const dest = nonce < 2 ? r.contractAddress : r.to
        assert(dest && isAddressEqual(dest, nonce === 0 ? oracle : address))
        const [mined, block, latest] = await Promise.all([
          c.getTransaction({ hash }),
          c.getBlock({ blockNumber: r.blockNumber }),
          network(),
        ])
        assert(
          latest.number > r.blockNumber &&
            block.hash === r.blockHash &&
            block.transactions[r.transactionIndex] === hash,
        )
        assert(
          mined.hash === hash &&
            mined.nonce === nonce &&
            isAddressEqual(mined.from, from) &&
            mined.blockNumber === r.blockNumber &&
            mined.transactionIndex === r.transactionIndex &&
            (nonce < 2 ? !mined.to : !!mined.to && isAddressEqual(mined.to, address)) &&
            mined.input === data &&
            mined.value === 0n &&
            mined.chainId === chain.id &&
            mined.blockHash === r.blockHash,
        )
        return { action, hash, block: String(r.blockNumber), gasUsed: String(r.gasUsed) }
      },
    })
    log(entry)
    return entry
  }
  const oracleTx = await submit('deployOracle', oracleData)
  const marketsTx = await submit('deployMarkets', marketData)
  await recover(
    async () => {
      const deployed = await c.readContract({
        abi,
        address,
        functionName: 'marketsPage',
        args: [0n, BigInt(catalogue.length)],
      })
      assert.equal(deployed.length, catalogue.length)
      for (const [i, d] of deploymentArgs(catalogue).entries()) {
        assert(
          deployed[i].asset === d.asset &&
            deployed[i].target === d.target &&
            deployed[i].closesAt === d.closesAt,
        )
      }
      await source(
        'catalogue',
        '// Immutable Base Vibenet terms, indexed by market ID minus one.\nexport const catalogue:readonly {asset:string,targetE8:string,closesAt:number}[]=' +
          json(catalogue),
      )
      await source(
        'release',
        '// Public test deployment. Reproduce with npm run testnet:v3:verify.\nexport const release={address:"' +
          address +
          '",oracle:"' +
          oracle +
          '",signer:"' +
          signer +
          '",block:' +
          marketsTx.block +
          'n,transaction:"' +
          marketsTx.hash +
          '",oracleTransaction:"' +
          oracleTx.hash +
          '",count:' +
          catalogue.length +
          '} as const',
      )
    },
    { stage: 'verify deployed terms and write immutable references', command: 'retry' },
  )
  await submit('faucet', encodeFunctionData({ abi, functionName: 'faucet' }))
  for (const buy of [true, false]) {
    const action = buy ? 'buy' : 'sell'
    await submit(action, async () => {
      const shares = buy ? 50n : 10n
      const cost = await c.readContract({
        address,
        abi,
        functionName: 'quote',
        args: [1n, true, buy, shares],
      })
      assert(buy ? cost >= 25_000_000n && cost < 26_000_000n : cost >= 5_000_000n && cost < 6_000_000n)
      const deadline = (await network()).timestamp + 115n
      return encodeFunctionData({
        abi,
        functionName: action,
        args: [1n, true, shares, cost, deadline, buy ? 0n : 1n],
      })
    })
  }
  async function updateExamples() {
    await source(
      'examples',
      "import type {Hash} from 'viem'\nexport const examples:readonly {action:string,hash:Hash}[]=" +
        json(transactions.slice(2).map(({ action, hash }) => ({ action, hash }))),
    )
  }
  await recover(updateExamples, { stage: 'save trade examples', command: 'save' })
  // Only this disposable process can claim its 40 test shares. No key is written.
  const close = catalogue[0].closesAt
  const notBefore = observedAt(close) + reporterDelay
  log({ evidenceReadyAfter: new Date(notBefore * 1000).toISOString() })
  await promptOperator({ stage: 'public evidence', command: 'settle' })
  await submit('settle', async () => {
    const head = await network()
    if (head.timestamp < BigInt(notBefore) || head.timestamp >= BigInt(close + 86400)) {
      log({ firstSettlementWindow: [notBefore, close + 86400], chainTime: head.timestamp })
      throw Error('Outside settlement window')
    }
    const markets = await c.readContract({
      abi,
      address,
      functionName: 'marketsPage',
      args: [0n, 2n],
      blockNumber: head.number,
    })
    if (markets.some((m) => m.sourceMarketId || m.result)) {
      log({
        notice:
          'A price or outcome is already on chain. Check the original transactions. Another submitter cannot be recorded as this launch account.',
      })
      throw Error('Existing market outcome')
    }
    const response = await fetch(published + '/api/v3/oracle/?marketId=1', {
      redirect: 'error',
      signal: AbortSignal.timeout(25000),
    })
    assert(response.ok)
    const evidence = (await response.json()) as { state: string; proof: Hex }
    assert(evidence.state === 'ready' && isHex(evidence.proof) && evidence.proof.length === 386)
    const proof = evidence.proof
    const attested = await verifyProof({ chainId: chain.id, oracle, signer }, 'BTC', close, proof)
    const observed = await fetchObservation('BTC', close)
    assert.deepEqual(attested.pricesE8, observed.pricesE8)
    assert.equal(attested.priceE8, observed.priceE8)
    log({ attested })
    return encodeFunctionData({ abi, functionName: 'settle', args: [1n, proof] })
  })
  await submit('settleShared', async () => {
    const second = await c.readContract({ abi, address, functionName: 'market', args: [2n] })
    assert(
      second.sourceMarketId === 1n && second.result === 0n,
      'Expected an unresolved market sharing the first observation',
    )
    return encodeFunctionData({ abi, functionName: 'settle', args: [2n, '0x'] })
  })
  await submit('claim', encodeFunctionData({ abi, functionName: 'claim', args: [1n] }))
  await recover(updateExamples, { stage: 'save settlement examples', command: 'save' })
  const testBalance = await recover(
    () => c.readContract({ abi, address, functionName: 'balanceOf', args: [from] }),
    { stage: 'final balance', command: 'check' },
  )
  log({ verifiedAll: true, testBalance })
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  launch().catch(() => {
    console.error('Stopped at ' + stage + '. Reconcile any transaction hashes before another attempt.')
    process.exitCode = 1
  })
