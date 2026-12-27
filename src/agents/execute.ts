import { readSnapshot } from '../eth/retry'
import { accountAddress, AgentReader, contractInfo } from './markets'
import { parseInput, ServiceError, type Operation } from './protocol'
import { simulate } from './simulate'

export function safeError(error: unknown) {
  if (error instanceof ServiceError) return error
  return new ServiceError(
    'RPC_UNAVAILABLE',
    'Testnet state unavailable. Retry after 10 seconds. Do not sign or retry a broadcast based on this error.',
    503,
  )
}
// JSON-RPC tool failures travel on HTTP 200, so an HTTP header by itself
// cannot tell a model when it can make another read. Use the same bounded
// values as REST. A delay never grants consent to sign or repeat a write.
export function readDelay(status: number) {
  return status === 503 ? 10 : status === 429 ? 600 : undefined
}

export function errorPayload(err: ServiceError) {
  const retryAfterSeconds = readDelay(err.status)
  return {
    error: {
      code: err.code,
      message: err.message,
      ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
    },
  }
}

export async function execute(key: Operation, raw: unknown, open = () => AgentReader.open()) {
  return readSnapshot(() => executeSnapshot(key, raw, open))
}
async function executeSnapshot(key: Operation, raw: unknown, open: () => Promise<AgentReader>) {
  // Reject malformed inputs before any remote I/O. Keep caller data out of logs and exception text.
  switch (key) {
    case 'contract':
      parseInput('contract', raw)
      return contractInfo()
    case 'simulate': {
      const { orders } = parseInput('simulate', raw)
      try {
        return simulate(orders)
      } catch (e) {
        if (
          e instanceof Error &&
          ['INVALID_ORDER', 'INSUFFICIENT_SHARES', 'NO_QUOTE'].includes(e.message)
        )
          throw new ServiceError(
            e.message,
            'Invalid strategy. Check order size and available shares.',
            422,
          )
        throw e
      }
    }
    case 'markets': {
      const input = parseInput('markets', raw)
      return (await open()).markets(input)
    }
    case 'quote': {
      const input = parseInput('quote', raw)
      return (await open()).quote(input)
    }
    case 'portfolio': {
      const input = parseInput('portfolio', raw)
      accountAddress(input.from)
      return (await open()).portfolio(input)
    }
    case 'prepare': {
      const input = parseInput('prepare', raw)
      accountAddress(input.from)
      return (await open()).prepare(input)
    }
    case 'receipt': {
      const input = parseInput('receipt', raw)
      return (await open()).receipt(input)
    }
  }
}
