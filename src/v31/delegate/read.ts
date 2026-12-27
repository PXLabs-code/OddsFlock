import { isAddressEqual, keccak256, type Address } from 'viem'
import { requireV3 as check } from '../../v3/config'
import type { V3Reader } from '../../v3/reader'
import { walletAbi, walletRuntimeHash } from '../contracts'
import { address, checkState, decodePolicy } from './guards'
import type { DelegateState } from './types'

export async function walletOwner(reader: V3Reader, wallet: Address, blockNumber = reader.head.number) {
  const { client, net } = reader
  const code = await client.getCode({ address: wallet, blockNumber })
  check(
    code && keccak256(code) === walletRuntimeHash,
    'UNVERIFIED_WALLET',
    'The address is not a pinned OddsFlock Agent Wallet.',
  )
  const target = { abi: walletAbi, address: wallet, blockNumber }
  const [network, owner, markets, oracle, signer] = await Promise.all([
    client.readContract({ ...target, functionName: 'network' }),
    client.readContract({ ...target, functionName: 'owner' }),
    client.readContract({ ...target, functionName: 'markets' }),
    client.readContract({ ...target, functionName: 'oracle' }),
    client.readContract({ ...target, functionName: 'signer' }),
  ])
  check(
    network === BigInt(net.chainId) &&
      isAddressEqual(markets, net.address) &&
      isAddressEqual(oracle, net.oracle) &&
      isAddressEqual(signer, net.signer),
    'WRONG_SERIES',
    'Wallet binding does not match the selected market and oracle.',
  )
  return address(owner)
}
export async function readState(reader: V3Reader, slug: string, wallet: Address): Promise<DelegateState> {
  const { client, net, head } = reader
  const owner = await walletOwner(reader, wallet)
  const target = { abi: walletAbi, address: wallet, blockNumber: head.number }
  const [p, nonce, spent, daily, risk, loss, openCost, portfolio] = await Promise.all([
    client.readContract({ ...target, functionName: 'policy' }),
    client.readContract({ ...target, functionName: 'nonce' }),
    client.readContract({ ...target, functionName: 'spentMicro' }),
    client.readContract({ ...target, functionName: 'dailySpentMicro' }),
    client.readContract({ ...target, functionName: 'riskMicro' }),
    client.readContract({ ...target, functionName: 'lossMicro' }),
    client.readContract({ ...target, functionName: 'openCostMicro' }),
    reader.portfolio({ from: wallet }),
  ])
  const policy = decodePolicy(p, reader.count)
  const { block, positions, balanceMicro, faucetClaimed } = portfolio
  const state: DelegateState = {
    slug,
    chainId: net.chainId,
    markets: net.address,
    wallet,
    owner,
    block,
    policy,
    active: policy !== null && policy.expiresAt > block.time,
    nonce: String(nonce),
    marketNonce: portfolio.nonce,
    spentMicro: String(spent),
    dailySpentMicro: String(daily),
    riskMicro: String(risk),
    lossMicro: String(loss),
    openCostMicro: String(openCost),
    balanceMicro,
    faucetClaimed,
    positions,
  }
  checkState(net, slug, wallet, state, block)
  return state
}
