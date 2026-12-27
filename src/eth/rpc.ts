import { createPublicClient, http, type Transport } from 'viem'
import { networks } from '../web3/networks'
import { vibenet } from './deployment'

// viem batches per http() instance. Always instantiate inside the caller's request.
// A Worker must not reuse another invocation's in-flight fetch or share portfolio data.
export function readClient(transport?: Transport) {
  return createPublicClient({
    ccipRead: false,
    cacheTime: 0,
    transport:
      transport ??
      http(networks[vibenet.chain].rpc, {
        methods: {
          include: [
            'eth_chainId',
            'eth_getBlockByNumber',
            'eth_getCode',
            'eth_getBalance',
            'eth_call',
            'eth_estimateGas',
            'eth_gasPrice',
            'eth_getTransactionByHash',
            'eth_getTransactionReceipt',
          ],
        },
        batch: { batchSize: 5, wait: 0 },
        timeout: 4500,
        retryCount: 1,
        retryDelay: 250,
        maxResponseBodySize: 2 * 1024 * 1024,
        fetchOptions: {
          credentials: 'omit',
          cache: 'no-store',
          redirect: 'error',
          referrerPolicy: 'no-referrer',
        },
      }),
  })
}
