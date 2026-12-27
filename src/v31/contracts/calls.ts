/** Browser-safe, offline encoders. No key, RPC, signer or creation bytecode. */
import {
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  parseAbiParameters,
  stringToHex,
  type Address,
  type ContractFunctionArgs,
  type Hex,
} from 'viem'
import { factoryAbi, walletAbi } from './index'

export type Period = 3600 | 86400 | 604800
export type Definition = ContractFunctionArgs<typeof factoryAbi, 'nonpayable', 'createBatch'>[1][number]
export type Policy = ContractFunctionArgs<typeof walletAbi, 'nonpayable', 'configure'>[0]
export type DelegatedTrade = {
  id: bigint
  yes: boolean
  buy: boolean
  shares: bigint
  limitMicro: bigint
  deadline: bigint
  nonce: bigint
}

export function marketMask(ids: readonly number[]): bigint {
  return ids.reduce((mask, id) => {
    if (!Number.isInteger(id) || id < 1 || id > 64) throw Error('Invalid market id')
    return mask | (1n << BigInt(id - 1))
  }, 0n)
}

export function definition(asset: 'BTC' | 'ETH', targetE8: bigint, closesAt: bigint): Definition {
  if ((asset !== 'BTC' && asset !== 'ETH') || targetE8 < 1n || targetE8 > 10n ** 20n || closesAt < 1n)
    throw Error('Invalid market terms')
  return { asset: stringToHex(asset, { size: 32 }), target: targetE8, closesAt }
}

export const termsHash = (rows: readonly Definition[]) =>
  keccak256(
    encodeAbiParameters(parseAbiParameters('(bytes32 asset, uint256 target, uint256 closesAt)[]'), [
      rows,
    ]),
  )
export const listingKey = (d: Definition) =>
  keccak256(
    encodeAbiParameters(parseAbiParameters('bytes32, uint256, uint256'), [d.asset, d.target, d.closesAt]),
  )

export function nextTerms(asset: 'BTC' | 'ETH', anchorE8: bigint, priorClose: bigint, period: Period) {
  const step = { 3600: 50n, 86400: 200n, 604800: 500n }[period]
  if (!step || priorClose % BigInt(period) !== (period === 604800 ? 345600n : 0n))
    throw Error('Invalid period or UTC boundary')
  return [-2n, -1n, 0n, 1n, 2n].map((n) =>
    definition(asset, (anchorE8 * (10000n + n * step)) / 10000n, priorClose + BigInt(period)),
  )
}

export const createBatchData = (period: Period, definitions: readonly Definition[]) =>
  encodeFunctionData({ abi: factoryAbi, functionName: 'createBatch', args: [period, definitions] })
export const rollData = (source: Address, id: bigint, period: Period, proof: Hex) =>
  encodeFunctionData({ abi: factoryAbi, functionName: 'roll', args: [source, id, period, proof] })
export const configureData = (policy: Policy) =>
  encodeFunctionData({ abi: walletAbi, functionName: 'configure', args: [policy] })
export const rotateData = (agent: Address) =>
  encodeFunctionData({ abi: walletAbi, functionName: 'rotate', args: [agent] })
export const revokeData = () => encodeFunctionData({ abi: walletAbi, functionName: 'revoke' })
export const faucetData = () => encodeFunctionData({ abi: walletAbi, functionName: 'faucet' })
export const withdrawData = (amountMicro: bigint) =>
  encodeFunctionData({ abi: walletAbi, functionName: 'withdraw', args: [amountMicro] })
export const tradeData = (p: DelegatedTrade) =>
  encodeFunctionData({
    abi: walletAbi,
    functionName: 'trade',
    args: [p.id, p.yes, p.buy, p.shares, p.limitMicro, p.deadline, p.nonce],
  })
export const claimData = (id: bigint, nonce: bigint) =>
  encodeFunctionData({ abi: walletAbi, functionName: 'claim', args: [id, nonce] })
