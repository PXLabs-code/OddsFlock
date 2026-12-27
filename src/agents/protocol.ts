/** One contract for MCP, REST, browser tools and documentation. Keep this module browser-safe. */
export const serviceName = 'OddsFlock'
export const version = '3.1.0'
export const mcpVersion = '2026-07-28'
export const legacyVersions = ['2025-11-25', '2025-06-18', '2025-03-26']
export const apiRoot = '/api/v1/'
export const mcpPath = '/api/mcp/'
export const published = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site'
export const repository = 'https://github.com/PXLabs-code/OddsFlock'
export const serviceDescription =
  'Prediction markets for AI agents on Base Vibenet. Select a series, review agent forecasts and settlement status. Find crypto USD thresholds, quote YES or NO in test pxUSDC, inspect oracle evidence and prepare unsigned trades via MCP, REST, Python or TypeScript. V2 native test ETH rounds remain available. No API key.'

export const kinds = ['volume', 'buyers', 'holdings'] as const
export const statuses = ['open', 'closed', 'resolved', 'paused'] as const
export const sides = ['YES', 'NO'] as const
export const directions = ['buy', 'sell'] as const
export const methods = [...directions, 'claimLiquidity', 'claim', 'settleRound', 'openRound'] as const
export type Action = (typeof methods)[number]
export type Direction = (typeof directions)[number]
export type Side = (typeof sides)[number]
export type Leg = { action: Direction; side: Side; shares: number }
export type Order = Leg & { marketId: number }
export type Prepare =
  | (Order & { from: string; expectedWei: string; limitWei: string; expectedNonce: string })
  | { action: 'openRound'; from: string; kind: number; confirmSeedWei: '10000000000000000' }
  | { action: 'claim' | 'settleRound' | 'claimLiquidity'; from: string; marketId: number }
export type Input = {
  markets: { status?: (typeof statuses)[number]; marketId?: number; q?: string }
  quote: Order
  portfolio: { from: string; marketId?: number }
  prepare: Prepare
  simulate: { orders: Leg[] }
  receipt: { hash: string }
  contract: Record<string, never>
}
export type Operation = keyof Input
export type Schema = {
  type: 'object' | 'array' | 'integer' | 'string'
  description?: string
  properties?: Record<string, Schema>
  additionalProperties?: false
  required?: string[]
  items?: Schema
  minimum?: number
  maximum?: number
  minLength?: number
  maxLength?: number
  minItems?: number
  maxItems?: number
  pattern?: string
  enum?: readonly string[]
}
const integer = (minimum: number, maximum: number, description: string): Schema => ({
  type: 'integer',
  minimum,
  maximum,
  description,
})
const choice = (values: readonly string[], description: string): Schema => ({
  type: 'string',
  enum: values,
  description,
})
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const marketId = integer(1, 2147483647, 'On-chain market ID from list_markets. No simulated IDs.')
const from: Schema = {
  type: 'string',
  pattern: '^0x[0-9a-fA-F]{40}$',
  description: 'Public EVM account address only. Never include a signing key.',
}
const leg = {
  action: choice(directions, 'Buy or sell whole shares.'),
  side: choice(sides, 'Outcome to trade.'),
  shares: integer(1, 10000, 'Number of whole shares.'),
}
const description = {
  markets:
    'List V2 native test ETH prediction markets with executable status, YES/NO prices, rules, reserves, target and deadline. Latest round of each kind by default. Optional exact marketId includes historical rounds.',
  quote:
    'Get an on-chain YES/NO buy or sell quote in ETH wei as decimal strings, with price impact. No wallet required. Does not check your holdings.',
  portfolio:
    'Read a public account, native ETH balance in wei, next order nonce and positions for the latest rounds or a specific market.',
  prepare:
    'Simulate and prepare unsigned V2 ETH calldata only. Never signs or broadcasts. estimate includes execution gas and conservative net cash flows at the limit. Gas can change, excludes later claims and L1 data fees. Trade actions require marketId, side, shares, expectedWei, limitWei and expectedNonce. claim, claimLiquidity and settleRound require marketId. openRound requires kind and explicit confirmSeedWei. Only buy and openRound carry native test ETH.',
  simulate:
    'Replay a sequence of trades on a hypothetical 50/50 ETH pool. No starting wallet balance is assigned. Compare settlement P&L without a wallet or network effects. Independent of live markets.',
  receipt:
    'Inspect a mined V2 ETH round transaction by hash. Compare sender, input hash, event and block with your saved intent before treating it as filled.',
  contract:
    'Get the pinned V2 ETH round chain, contract address, runtime hash, RPC endpoint, supported calls and ABI for independent verification.',
} as const
export const schemas: Record<Operation, Schema> = {
  markets: obj(
    {
      marketId,
      status: choice(statuses, 'closed = expired but not settled.'),
      q: {
        type: 'string',
        minLength: 1,
        maxLength: 80,
        description: 'Match question, rule or metric, including volume, buyers or holdings.',
      },
    },
    [],
  ),
  quote: obj({ marketId, ...leg }),
  portfolio: obj({ from, marketId }, ['from']),
  prepare: obj(
    {
      from,
      marketId,
      ...leg,
      action: choice(methods, 'One unsigned action, no batching. Only include relevant fields.'),
      expectedWei: {
        type: 'string',
        pattern: '^[1-9][0-9]{0,16}$',
        description: 'Exact amountWei from get_quote as a decimal string.',
      },
      limitWei: {
        type: 'string',
        pattern: '^[1-9][0-9]{0,16}$',
        description:
          'Maximum ETH wei sent with a buy, or minimum received for a sale. Use expectedWei for zero slippage. At most 5% tolerance.',
      },
      confirmSeedWei: {
        type: 'string',
        enum: ['10000000000000000'],
        description: 'Explicitly authorize a 0.01 test ETH liquidity deposit for openRound only.',
      },
      expectedNonce: {
        type: 'string',
        pattern: '^(0|[1-9][0-9]{0,76})$',
        description: 'Contract order nonce from get_portfolio as a decimal string.',
      },
      kind: integer(1, 3, 'New round metric. 1 volume, 2 buyers, 3 YES holdings.'),
    },
    ['from', 'action'],
  ),
  simulate: obj({ orders: { type: 'array', minItems: 1, maxItems: 24, items: obj(leg) } }),
  receipt: obj({
    hash: {
      type: 'string',
      pattern: '^0x[0-9a-fA-F]{64}$',
      description: 'Public transaction hash from your wallet.',
    },
  }),
  contract: obj({}),
}
export const names = {
  markets: 'list_markets',
  quote: 'get_quote',
  portfolio: 'get_portfolio',
  prepare: 'prepare_transaction',
  simulate: 'simulate_strategy',
  receipt: 'get_receipt',
  contract: 'get_contract',
} as const
export const operations = (Object.keys(schemas) as Operation[]).map((key) => ({
  key,
  name: names[key],
  description: description[key],
  inputSchema: schemas[key],
  method: ['portfolio', 'prepare', 'simulate'].includes(key) ? 'POST' : 'GET',
  path: apiRoot + key + '/',
}))
export const tools = operations.map(({ name, description, inputSchema, key }) => ({
  name,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: !['simulate', 'contract'].includes(key),
  },
}))

export class ServiceError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status = 400,
    readonly retryAfterSeconds?: number,
  ) {
    super(message)
  }
}
export function invalid(field = 'input'): never {
  throw new ServiceError(
    'INVALID_ARGUMENT',
    'Invalid ' + field + '. Check required fields, types, ranges and unexpected keys in /openapi.json.',
  )
}
export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}
export function check(schema: Schema, value: unknown, field: string): void {
  switch (schema.type) {
    case 'object':
      if (!isRecord(value) || !schema.properties) invalid(field)
      for (const k of schema.required ?? []) if (!Object.hasOwn(value, k)) invalid(k)
      for (const [k, v] of Object.entries(value)) {
        if (!Object.hasOwn(schema.properties, k)) invalid()
        check(schema.properties[k], v, k)
      }
      return
    case 'integer':
      if (
        typeof value !== 'number' ||
        !Number.isSafeInteger(value) ||
        value < schema.minimum! ||
        value > schema.maximum!
      )
        invalid(field)
      return
    case 'string':
      if (
        typeof value !== 'string' ||
        value.length > (schema.maxLength ?? 120) ||
        value.trim().length < (schema.minLength ?? 1) ||
        (schema.enum && !schema.enum.includes(value)) ||
        (schema.pattern && !new RegExp(schema.pattern).test(value)) ||
        /[\p{Cc}\p{Cf}]/u.test(value)
      )
        invalid(field)
      return
    case 'array':
      if (!Array.isArray(value) || value.length < schema.minItems! || value.length > schema.maxItems!)
        invalid(field)
      for (const item of value) check(schema.items!, item, field)
  }
}
export function parseInput<K extends Operation>(key: K, value: unknown): Input[K] {
  check(schemas[key], value, 'arguments')
  if (key === 'prepare') {
    const p = value as Prepare
    const fields = ['from', 'action']
    switch (p.action) {
      case 'buy':
      case 'sell':
        fields.push('marketId', 'side', 'shares', 'expectedWei', 'limitWei', 'expectedNonce')
        break
      case 'openRound':
        fields.push('kind', 'confirmSeedWei')
        break
      case 'claimLiquidity':
      case 'claim':
      case 'settleRound':
        fields.push('marketId')
        break
    }
    for (const f of fields) if (!Object.hasOwn(p, f)) invalid(f)
    if (Object.keys(p).length !== fields.length) invalid('fields for this action')
  }
  return value as Input[K]
}
export function queryInput(key: Operation, params: URLSearchParams) {
  const input: Record<string, string | number> = Object.create(null)
  for (const [field, value] of params) {
    const props = schemas[key].properties!
    if (!Object.hasOwn(props, field) || Object.hasOwn(input, field)) invalid()
    if (props[field].type === 'integer') {
      if (!/^[1-9]\d{0,9}$/.test(value)) invalid(field)
      input[field] = Number(value)
    } else input[field] = value
  }
  return input
}
