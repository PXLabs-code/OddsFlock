import { seriesParam } from '../v31/protocol'
import { isAddress, zeroAddress } from 'viem'
import { check, invalid, isRecord, type Schema } from '../agents/protocol'
import type { V3Inputs, V3Intent, V3Key } from './types'

export const marketVersion = '3.0.0'
export const prefix = '/api/v3/'
export const actions = ['faucet', 'buy', 'sell', 'settle', 'claim', 'voidMarket'] as const
export const assets = ['BTC', 'ETH', 'SOL', 'XRP', 'LINK', 'ADA', 'DOGE', 'LTC'] as const
export const dollar = 1_000_000n
export const faucetAmount = 10000n * dollar
export const marketStates = ['open', 'closed', 'resolved', 'void'] as const
const integer = (maximum: number, description: string): Schema => ({
  type: 'integer',
  minimum: 1,
  maximum,
  description,
})
const str = (description: string, pattern: string, maxLength = 78): Schema => ({
  type: 'string',
  description,
  pattern,
  maxLength,
})
const choose = (description: string, options: readonly string[]): Schema => ({
  type: 'string',
  description,
  enum: options,
})
const obj = (properties: Record<string, Schema>, required = Object.keys(properties)): Schema => ({
  type: 'object',
  additionalProperties: false,
  properties,
  required,
})
const from = str(
  'Public EOA address only. Never provide a private key or signature.',
  '^0x[0-9a-fA-F]{40}$',
)
const marketId = integer(64, 'V3 market ID. Separate from V2 ETH round IDs.')
const trade = {
  marketId,
  action: choose('Order direction.', ['buy', 'sell']),
  side: choose('Prediction side.', ['YES', 'NO']),
  shares: integer(10000, 'Whole shares worth 1 test pxUSDC on a correct prediction.'),
}
const decimal = '^(0|[1-9][0-9]*)$'
export const v3Schemas: Record<V3Key, Schema> = {
  markets: obj(
    {
      asset: choose('USD spot symbol.', assets),
      marketId,
      status: choose('Closed awaits settlement.', marketStates),
    },
    [],
  ),
  quote: obj(trade),
  portfolio: obj({ from, marketId }, ['from']),
  prepare: obj(
    {
      ...trade,
      from,
      action: choose(
        'faucet needs only from. Add marketId for claim, voidMarket or settle. Settle also needs proof from v3_get_oracle. Trades require all order fields, limit, expected amount and nonce.',
        actions,
      ),
      limitMicro: str(
        'Buy maximum or sell minimum total in micro-pxUSDC. Zero slippage is recommended.',
        decimal,
        11,
      ),
      expectedMicro: str('Exact amountMicro from v3_get_quote.', decimal, 11),
      expectedNonce: str('Contract order nonce from v3_get_portfolio.', decimal),
      proof: str(
        'Only for settle. Use the 192-byte price attestation or 0x for a locked shared observation.',
        '^0x([0-9a-fA-F]{384})?$',
        386,
      ),
    },
    ['from', 'action'],
  ),
  receipt: obj({
    hash: str('Transaction hash to cross-check with the local intent.', '^0x[0-9a-fA-F]{64}$'),
  }),
  contract: obj({}),
  oracle: obj({ marketId }),
  recheck: obj({ marketId }),
}
export const v3Names = {
  markets: 'v3_list_markets',
  quote: 'v3_get_quote',
  portfolio: 'v3_get_portfolio',
  prepare: 'v3_prepare_transaction',
  receipt: 'v3_get_receipt',
  contract: 'v3_get_contract',
  oracle: 'v3_get_oracle',
  recheck: 'v3_recheck_prices',
} as const
const descriptions: Record<V3Key, string> = {
  markets:
    'Discover V3 crypto price prediction markets on Base Vibenet. Read YES/NO odds, USD thresholds, reserves, expiry, rules and results. Test pxUSDC only.',
  quote:
    'Quote a whole-share YES or NO order in test pxUSDC. Monetary fields ending in Micro are decimal strings of millionths. No holdings check or execution.',
  portfolio:
    'Read a public wallet’s test pxUSDC, gas balance, position sizes, faucet status and trade nonce. No login required.',
  prepare:
    'Simulate one V3 action and return unsigned calldata. Nothing is broadcast. Verify against a locally approved intent, deployment, gas budget and RPC. Never send a key.',
  receipt:
    'Check V3 input, inclusion, event, token transfers and settlement details on Base Vibenet. Compare to the original approved intent.',
  contract:
    'Get pinned V3 test pxUSDC market and oracle addresses, runtime hashes, signing authority, RPC and ABIs.',
  recheck:
    'Compare signed prices of a resolved V3 market with fresh exchange history. Report source revisions and any hypothetical change in outcome. The on-chain result never changes. Base Vibenet only.',
  oracle:
    'Inspect the three fixed USD candle sources, observation time and settlement evidence. A testnet reporter attests the median. No order, signature request or broadcast.',
}
export const v3Operations = (Object.keys(v3Names) as V3Key[]).map((key) => ({
  key,
  name: v3Names[key],
  inputSchema: { ...v3Schemas[key], properties: { ...v3Schemas[key].properties, series: seriesParam } },
  description: descriptions[key],
  method: key === 'prepare' || key === 'portfolio' ? 'POST' : 'GET',
  path: prefix + key + '/',
}))
export const v3Tools = v3Operations.map(({ name, description, inputSchema, key }) => ({
  name,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: key !== 'contract',
  },
}))

export function parseV3<K extends V3Key>(key: K, value: unknown): V3Inputs[K] {
  check(v3Schemas[key], value, 'arguments')
  if (!isRecord(value)) invalid()
  if ('from' in value && (!isAddress(String(value.from)) || value.from === zeroAddress)) invalid('from')
  if (key === 'prepare') {
    const p = value as V3Intent
    const fields = ['action', 'from']
    if (p.action !== 'faucet') fields.push('marketId')
    if (p.action === 'settle') fields.push('proof')
    if (p.action === 'buy' || p.action === 'sell') {
      fields.push('shares', 'side', 'limitMicro', 'expectedMicro', 'expectedNonce')
      for (const k of ['expectedNonce', 'expectedMicro', 'limitMicro'] as const)
        if (!p[k] || BigInt(p[k]) >= 1n << 256n) invalid(k)
      const expected = BigInt(p.expectedMicro),
        limit = BigInt(p.limitMicro)
      const diff = p.action === 'buy' ? limit - expected : expected - limit
      if (
        expected <= 0n ||
        limit <= 0n ||
        diff < 0n ||
        diff * 100n > expected * 5n ||
        limit > BigInt(p.shares) * dollar
      )
        invalid('limitMicro')
    }
    if (fields.some((k) => !Object.hasOwn(value, k)) || Object.keys(value).length !== fields.length)
      invalid('fields for this action')
  }
  return value as V3Inputs[K]
}
export function v3Query(key: V3Key, params: URLSearchParams) {
  const raw: Record<string, number | string> = Object.create(null)
  for (const [k, v] of params) {
    const properties: Record<string, Schema> = { ...v3Schemas[key].properties, series: seriesParam }
    if (!Object.hasOwn(properties, k) || Object.hasOwn(raw, k)) invalid()
    if (properties[k].type === 'integer') {
      if (!/^[1-9][0-9]{0,5}$/.test(v)) invalid(k)
      raw[k] = Number(v)
    } else raw[k] = v
  }
  return raw
}
export function dollarsE8(value: string) {
  const n = BigInt(value),
    cents = (n % 100000000n).toString().padStart(8, '0').replace(/0+$/, '')
  return (n / 100000000n).toLocaleString('en-US') + (cents ? '.' + cents : '')
}
