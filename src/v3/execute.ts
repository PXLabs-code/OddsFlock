import { readSnapshot } from '../eth/retry'
import { recheckMarket } from './recheck'
import { publicV3, assertNetwork, identity, requireV3, type V3Network } from './config'
import { abi, oracleAbi } from './contract'
import { oracleSources } from './oracle'
import { V3Reader } from './reader'
import { parseV3, marketVersion } from './protocol'
import { receiptV3 } from './receipt'
import { evidence, type V3ServerOptions } from './evidence'
import type { V3Key, V3Info } from './types'

export const contractV3 = (net = publicV3): V3Info => ({
  ...identity(net),
  version: marketVersion,
  rpc: net.rpc,
  blockNumber: String(net.block),
  abi,
  oracleAbi,
  sources: oracleSources,
})
export async function executeV3(
  key: V3Key,
  raw: unknown,
  network: V3Network = publicV3,
  options: V3ServerOptions = {},
) {
  parseV3(key, raw)
  assertNetwork(network)
  if (key === 'contract') return contractV3(network)
  if (key === 'recheck') {
    requireV3(
      network.chainId === publicV3.chainId,
      'UNSUPPORTED_NETWORK',
      'Rechecks require Base Vibenet.',
      409,
    )
    return recheckMarket(parseV3('recheck', raw).marketId, options.db, network)
  }
  return readSnapshot(() => snapshot(key, raw, network, options))
}
async function snapshot(
  key: Exclude<V3Key, 'contract' | 'recheck'>,
  raw: unknown,
  network: V3Network,
  options: V3ServerOptions,
) {
  const reader = await V3Reader.open(network)
  const data = await (async () => {
    switch (key) {
      case 'markets':
        return reader.markets(parseV3('markets', raw))
      case 'quote':
        return reader.quote(parseV3('quote', raw))
      case 'portfolio':
        return reader.portfolio(parseV3('portfolio', raw))
      case 'prepare':
        return reader.prepare(parseV3('prepare', raw))
      case 'receipt':
        return receiptV3(reader, parseV3('receipt', raw).hash)
      case 'oracle':
        return evidence(reader, parseV3('oracle', raw).marketId, options)
    }
  })()
  await reader.confirm()
  return data
}
