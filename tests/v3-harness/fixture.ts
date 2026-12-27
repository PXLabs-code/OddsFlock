import assert from 'node:assert/strict'
import { type Address, type Hex } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { abi } from '../../src/v3/contract'
import { signObservation } from '../../src/v3/oracle-sign'
import { oracleClose } from '../v3-oracle-fixture'
import { spawnChain, localChainId } from './anvil'
import {
  assertDeployment,
  creation,
  networkFor,
  assets,
  genesis,
  closesAt,
  settlementTime,
  deploymentGas,
} from './ledger'
import { post, validateEnvelope, maxGasPrice, type Entry } from './envelope'
import { serve } from './service'

/** A fresh isolated chain and the actual OddsFlock HTTP handlers. This never
 * accepts RPC or signing key arguments. Only signed local transactions leave
 * this closure. The fixture reporter can attest its bundled observations only.
 */
export async function startFixture() {
  const chain = await spawnChain(genesis)
  const { client } = chain
  try {
    const deployer = privateKeyToAccount(generatePrivateKey())
    const key = generatePrivateKey()
    const signer = privateKeyToAccount(key).address
    const network = Object.freeze(networkFor(deployer.address, signer, chain.rpc))
    await chain.fund(deployer.address)
    const deployments: Entry[] = []
    for (const [nonce, data] of creation(network).entries()) {
      const raw = await deployer.signTransaction({
        type: 'eip1559',
        chainId: localChainId,
        nonce,
        data,
        value: 0n,
        gas: deploymentGas,
        maxFeePerGas: maxGasPrice,
        maxPriorityFeePerGas: 1n,
      })
      validateEnvelope(raw, undefined, deploymentGas)
      const { entry, receipt } = await post(client, raw, deployer.address)
      assert.equal(
        receipt.contractAddress?.toLowerCase(),
        (nonce === 0 ? network.oracle : network.address).toLowerCase(),
      )
      deployments.push(entry)
    }
    await assertDeployment(client, network)
    async function proof(marketId: number): Promise<Hex> {
      assert(Number.isInteger(marketId) && marketId >= 1 && marketId <= assets.length * 5)
      const market = await client.readContract({
        address: network.address,
        abi,
        functionName: 'market',
        args: [BigInt(marketId)],
      })
      if (market.sourceMarketId > 0n) return '0x'
      assert((await client.getBlock()).timestamp >= BigInt(settlementTime))
      const asset = assets[Math.floor((marketId - 1) / 5)]
      const observation = oracleClose.find((m) => m.asset === asset && m.closesAt === closesAt)
      assert(observation)
      return signObservation({ chainId: localChainId, oracle: network.oracle, signer }, observation, key)
    }
    const web = await serve(network, proof)
    const registered = new Set<Address>()
    return {
      network,
      origin: web.origin,
      requests: web.requests,
      client,
      deployments,
      proof,
      async fund(address: Address) {
        assert(!registered.has(address) && address !== deployer.address && address !== network.signer)
        registered.add(address)
        await chain.fund(address)
      },
      closeTrading: () => chain.advance(settlementTime),
      async stop() {
        try {
          await web.stop()
        } finally {
          await chain.stop()
        }
      },
    }
  } catch (e) {
    await chain.stop()
    throw e
  }
}
