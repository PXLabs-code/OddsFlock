import assert from 'node:assert/strict'
import { type Address, encodeDeployData, getContractAddress, stringToHex } from 'viem'
import { abi, oracleAbi, oracleRuntimeHash, runtimeHash } from '../../src/v3/contract'
import type { V3Network } from '../../src/v3/config'
import { parseObservation } from '../../src/v3/oracle'
import { oracleOpen } from '../../tests/v3-oracle-fixture'
import { localChainId, localOnly } from '../../tests/v3-harness/anvil'
import { bytecode, oracleBytecode } from '../v3-bytecode'
import { walletCount } from './policy'

export const unit = 1_000_000n
export const seed = 10_000n * unit
export const genesis = oracleOpen[0].observedAt + 60
export const closesAt = oracleOpen[0].closesAt + 3 * 60 * 60
export const settleTime = closesAt + 720
export const deploymentGas = 25_000_000n
export const groupCount = 2
const steps = [-300, -200, -125, -75, -40, -20, 0, 20, 40, 75, 125, 200, 300]
export type Mode = 'full' | 'smoke'
export function plan(mode: Mode) {
  assert(mode === 'full' || mode === 'smoke')
  const size = mode === 'full' ? walletCount : 5
  const strikes = mode === 'full' ? steps : [-40, 0, 40]
  const opens = oracleOpen.map(parseObservation).slice(0, mode === 'full' ? 8 : 2)
  const perGroup = (opens.length * strikes.length) / groupCount
  assert(perGroup <= 64)
  const markets = opens.flatMap((open, i) => {
    assert(open.observedAt < genesis)
    return strikes.map((bps, k) => {
      const index = i * strikes.length + k
      const group = Math.floor(index / perGroup)
      const marketId = (index % perGroup) + 1
      const definition = {
        asset: stringToHex(open.asset, { size: 32 }),
        target: (BigInt(open.priceE8) * BigInt(10000 + bps)) / 10000n,
        closesAt: BigInt(closesAt),
      }
      return { index, group, marketId, sourceMarketId: marketId - k, open, definition }
    })
  })
  assert.equal(new Set(markets.map((m) => m.open.asset + '-' + m.definition.target)).size, markets.length)
  const trades = markets.length * size * 2
  const beforeClose = groupCount + 1 + size * groupCount + trades
  assert(genesis + beforeClose + 90 < closesAt)
  const total = beforeClose + markets.length * (size + 1)
  return { size, markets, perGroup, observations: opens.length, trades, beforeClose, total }
}
export type Batch = ReturnType<typeof plan>
export type Listing = Batch['markets'][number]

export function deployment(p: Batch, deployer: Address, signer: Address, rpc: string) {
  localOnly(rpc)
  const oracle = getContractAddress({ from: deployer, nonce: 0n })
  const networks: V3Network[] = Array.from({ length: groupCount }, (_, i) => ({
    chainId: localChainId,
    address: getContractAddress({ from: deployer, nonce: BigInt(i + 1) }),
    oracle,
    signer,
    rpc,
    block: BigInt(i + 2),
    runtimeHash,
    oracleHash: oracleRuntimeHash,
  }))
  const creation = [
    encodeDeployData({ abi: oracleAbi, bytecode: oracleBytecode, args: [signer] }),
    ...networks.map((_, i) =>
      encodeDeployData({
        abi,
        bytecode,
        args: [
          oracle,
          oracleRuntimeHash,
          p.markets.filter((m) => m.group === i).map((m) => m.definition),
        ],
      }),
    ),
  ]
  return { oracle, networks, creation }
}
