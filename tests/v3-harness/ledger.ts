import assert from 'node:assert/strict'
import { type Address, getContractAddress, keccak256, encodeDeployData, stringToHex } from 'viem'
import { abi, oracleAbi, runtimeHash, oracleRuntimeHash } from '../../src/v3/contract'
import { bytecode, oracleBytecode } from '../../scripts/v3-bytecode'
import { oracleClose, oracleOpen } from '../v3-oracle-fixture'
import type { V3Network } from '../../src/v3/config'
import { localChainId, type LocalClient } from './anvil'

export const assets = ['BTC', 'ETH', 'SOL', 'XRP'] as const
export const closesAt = oracleClose[0].closesAt
export const genesis = closesAt - 3600
export const settlementTime = closesAt + 180
export const deploymentGas = 25_000_000n

// Both historical observations are public test data. Only the earlier one
// is used for strikes. Strategies get the settlement proof after the close.
export const definitions = assets.flatMap((asset) => {
  const opening = oracleOpen.find((d) => d.asset === asset)
  assert(opening && opening.observedAt + 30 < genesis)
  return [9700, 9900, 10000, 10100, 10300].map((bps) => ({
    asset: stringToHex(asset, { size: 32 }),
    target: (BigInt(opening.priceE8) * BigInt(bps)) / 10_000n,
    closesAt: BigInt(closesAt),
  }))
})
export function networkFor(deployer: Address, signer: Address, rpc: string): V3Network {
  return {
    chainId: localChainId,
    address: getContractAddress({ from: deployer, nonce: 1n }),
    oracle: getContractAddress({ from: deployer, nonce: 0n }),
    signer,
    rpc,
    block: 2n,
    runtimeHash,
    oracleHash: oracleRuntimeHash,
  }
}
export function creation(network: V3Network) {
  return [
    encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [network.signer] }),
    encodeDeployData({ abi, bytecode, args: [network.oracle, network.oracleHash, definitions] }),
  ]
}

export async function assertDeployment(client: LocalClient, network: V3Network) {
  for (const [address, hash] of [
    [network.address, network.runtimeHash],
    [network.oracle, network.oracleHash],
  ] as const) {
    const code = await client.getCode({ address })
    assert(code && keccak256(code) === hash)
  }
  assert.equal(
    await client.readContract({ address: network.address, abi, functionName: 'oracle' }),
    network.oracle,
  )
  assert.equal(
    await client.readContract({ address: network.oracle, abi: oracleAbi, functionName: 'signer' }),
    network.signer,
  )
}
