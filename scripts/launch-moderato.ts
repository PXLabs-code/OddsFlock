// Explicitly opt in. No existing wallet, mnemonic, RPC argument or secret is used.
// The deployer is intentionally lost on exit. Objective rounds need no administrator.
import { strict as assert } from 'node:assert'
import {
  createPublicClient,
  createWalletClient,
  http,
  isHash,
  keccak256,
  type Hash,
  type Address,
} from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { tempoModerato } from 'viem/chains'
import { abi, bytecode, runtimeHash } from '../src/web3/contract.ts'

const rpc = 'https://rpc.moderato.tempo.xyz'
async function main() {
  if (process.argv.length !== 3 || process.argv[2] !== '--deploy-test-rounds') {
    console.log(
      'No changes. Pass --deploy-test-rounds to deploy using a disposable test-only account on Tempo Moderato.',
    )
    return
  }
  const transport = http(rpc, { retryCount: 0, timeout: 25000 })
  const chain = tempoModerato
  const reader = createPublicClient({ chain, transport, cacheTime: 0 })
  assert.equal(chain.id, 42431)
  assert.equal(chain.testnet, true)
  assert.equal(chain.rpcUrls.default.http[0], rpc)
  assert.equal(await reader.getChainId(), 42431)
  const dry = await reader.call({ data: bytecode })
  assert.equal(dry.data && keccak256(dry.data), runtimeHash, 'Unexpected simulated bytecode')
  const account = privateKeyToAccount(generatePrivateKey())
  const signer = createWalletClient({ account, chain, transport })
  // Public experiment log includes only addresses, tx hashes and receipts.
  console.log(JSON.stringify({ chainId: chain.id, account: account.address, runtimeHash }))
  const hashes = await reader.request<{
    Method: 'tempo_fundAddress'
    Parameters: [Address]
    ReturnType: Hash[]
  }>({ method: 'tempo_fundAddress', params: [account.address] }, { retryCount: 0 })
  assert.ok(hashes.length > 0 && hashes.every(isHash))
  async function verify(hash: Hash, operation: string) {
    console.log(JSON.stringify({ operation, hash }))
    const r = await reader.waitForTransactionReceipt({
      hash,
      timeout: 60000,
      checkReplacement: false,
      pollingInterval: 1300,
    })
    assert.equal(r.status, 'success')
    console.log(
      JSON.stringify({
        operation,
        hash,
        block: r.blockNumber.toString(),
        gas: r.gasUsed.toString(),
        address: r.contractAddress,
      }),
    )
    return r
  }
  await verify(hashes[hashes.length - 1], 'test gas')
  assert.equal(await reader.getChainId(), 42431)
  const estimate = await reader.estimateGas({ account: account.address, data: bytecode })
  assert.ok(estimate > 0n && estimate < 45000000n)
  const deployment = await verify(
    await signer.deployContract({ abi, bytecode, gas: (estimate * 12n) / 10n }),
    'deploy',
  )
  const address = deployment.contractAddress
  assert.ok(address)
  const code = await reader.getCode({ address })
  assert.equal(code && keccak256(code), runtimeHash)
  for (const kind of [1n, 2n, 3n]) {
    assert.equal(await reader.getChainId(), 42431)
    const call = {
      address,
      abi,
      functionName: 'openRound',
      args: [kind],
      account: account.address,
    } as const
    await reader.simulateContract(call)
    const hash = await signer.writeContract({ address, abi, functionName: 'openRound', args: [kind] })
    await verify(hash, 'open ' + kind)
    const id = await reader.readContract({ address, abi, functionName: 'activeRound', args: [kind] })
    const m: { kind: bigint; question: string; closesAt: bigint } = await reader.readContract({
      address,
      abi,
      functionName: 'market',
      args: [id],
    })
    assert.equal(m.kind, kind)
    console.log(JSON.stringify({ id: Number(id), title: m.question, ends: Number(m.closesAt) }))
  }
}

main().catch((e) => {
  // viem errors sometimes contain full request objects. Don't log request bodies.
  console.error(
    'Moderato run failed',
    String(e.name),
    String(e.shortMessage || e.message)
      .split('\n')[0]
      .slice(0, 250),
  )
  process.exitCode = 1
})
