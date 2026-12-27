import { createClient, http, type Transport, type PublicActions } from 'viem'
import {
  call,
  estimateGas,
  getBalance,
  getBlock,
  getChainId,
  getCode,
  getGasPrice,
  getTransaction,
  getTransactionReceipt,
  readContract,
} from 'viem/actions'
import { networks } from '../web3/networks'
import { vibenet } from './deployment'

// Keep the SDK and server RPC client limited to these specific read actions.
type Reads = Pick<
  PublicActions<Transport, undefined, undefined>,
  | 'call'
  | 'estimateGas'
  | 'getBalance'
  | 'getBlock'
  | 'getChainId'
  | 'getCode'
  | 'getGasPrice'
  | 'getTransaction'
  | 'getTransactionReceipt'
  | 'readContract'
>

// viem batches per http() instance. Always instantiate inside the caller's request.
// A Worker must not reuse another invocation's in-flight fetch or share portfolio data.
export function readClient(transport?: Transport, rpc: string = networks[vibenet.chain].rpc) {
  return createClient({
    ccipRead: false,
    cacheTime: 0,
    transport:
      transport ??
      http(rpc, {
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
        onFetchResponse: (r) => {
          if (r.redirected || (r.status >= 300 && r.status < 400)) throw Error('RPC_REDIRECT')
        },
        fetchOptions: {
          credentials: 'omit',
          cache: 'no-store',
          // Some workerd compatibility dates reject "error". Never follow 3xx.
          redirect: 'manual',
          referrerPolicy: 'no-referrer',
        },
      }),
  }).extend((client): Reads => ({
    call: (args) => call(client, args),
    estimateGas: (args) => estimateGas(client, args),
    getBalance: (args) => getBalance(client, args),
    getBlock: (args) => getBlock(client, args),
    getChainId: () => getChainId(client),
    getCode: (args) => getCode(client, args),
    getGasPrice: () => getGasPrice(client),
    getTransaction: (args) => getTransaction(client, args),
    getTransactionReceipt: (args) => getTransactionReceipt(client, args),
    readContract: (args) => readContract(client, args),
  }))
}
