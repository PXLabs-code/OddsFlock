// Offline construction only. There is deliberately no key handling or RPC here.
import { encodeDeployData, type Address } from 'viem'
import { factoryAbi, walletAbi } from '../../src/v31/contracts'
import { walletBytecode, factoryBytecode } from './bytecode'

export * from '../../src/v31/contracts/calls'
export const deployFactoryData = (oracle: Address, publisher: Address) =>
  encodeDeployData({ abi: factoryAbi, bytecode: factoryBytecode, args: [oracle, publisher] })
export const deployWalletData = (markets: Address) =>
  encodeDeployData({ abi: walletAbi, bytecode: walletBytecode, args: [markets] })
