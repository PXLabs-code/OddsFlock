import { isAddress, zeroAddress, type Address, type Hash } from 'viem'
import { networks } from '../web3/networks'
import { runtimeHash, oracleRuntimeHash } from './contract'
import { release } from './release'
import { pins } from '../v31/series/pins'
import { ServiceError } from '../agents/protocol'

export type V3Network = Readonly<{
  chainId: 31337 | 84538453
  address: Address
  oracle: Address
  signer: Address
  block: bigint
  rpc: string
  runtimeHash: Hash
  oracleHash: Hash
}>
export const publicV3: V3Network = Object.freeze({
  chainId: 84538453,
  address: release.address,
  oracle: release.oracle,
  signer: release.signer,
  block: release.block,
  rpc: networks[84538453].rpc,
  runtimeHash,
  oracleHash: oracleRuntimeHash,
})
export const isLocal = (origin: string) =>
  /^http:\/\/(?:127\.0\.0\.1|localhost|\[::1\])(?::[1-9][0-9]{0,4})?\/?$/.test(origin)

export function requireV3(
  condition: unknown,
  code = 'UNVERIFIED_RESPONSE',
  what = 'The V3 data does not match the deployment or order. Do not sign.',
  status = 422,
): asserts condition {
  if (!condition) throw new ServiceError(code, what, status)
}
export function assertNetwork(net: V3Network, origin?: string) {
  const local = net.chainId === 31337 && isLocal(net.rpc) && (!origin || isLocal(origin))
  const extra = pins.find((p) => p.address === net.address)
  const expected = extra ? { ...publicV3, address: extra.address, block: BigInt(extra.block) } : publicV3
  requireV3(
    (local ||
      Object.keys(expected).every((k) => net[k as keyof V3Network] === expected[k as keyof V3Network])) &&
      net.runtimeHash === runtimeHash &&
      net.oracleHash === oracleRuntimeHash &&
      net.block > 0n &&
      [net.address, net.oracle, net.signer].every((a) => isAddress(a) && a !== zeroAddress) &&
      new Set([net.address, net.oracle, net.signer].map((a) => a.toLowerCase())).size === 3,
    'UNSUPPORTED_DEPLOYMENT',
    'Use the pinned V3 test deployment or an isolated loopback chain.',
    503,
  )
}
export function identity(net: V3Network) {
  return {
    chainId: net.chainId,
    contract: net.address,
    runtimeHash: net.runtimeHash,
    oracle: net.oracle,
    oracleHash: net.oracleHash,
    signer: net.signer,
    currency: 'pxUSDC',
    decimals: 6,
    testnet: true,
  } as const
}
