import { operations, serviceDescription, version, type Operation } from './protocol'
const text = { type: 'string' }
const timestamp = { type: 'string', format: 'date-time' }
const bool = { type: 'boolean' }
const int = { type: 'integer', minimum: 0 }
const numeric = { type: 'string', pattern: '^[0-9]+$' }
const address = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }
const hash = { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' }
const bps = { type: 'integer', minimum: 1, maximum: 9999 }
const outcome = { type: 'string', enum: ['YES', 'NO'] }
const object = (properties: Record<string, unknown>, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
})
const arr = (items: unknown) => ({ type: 'array', items })
const deployment = {
  chainId: { const: 84538453 },
  network: text,
  testnet: { const: true },
  contract: address,
  runtimeHash: hash,
  currency: { const: 'ETH' },
  weiPerShare: { const: '1000000000000' },
  seedWei: { const: '10000000000000000' },
}
const block = { height: numeric, hash, time: timestamp }
const snapshot = { ...deployment, block: object(block) }
const reserves = object({ yesWei: numeric, noWei: numeric })
const market = object({
  marketId: int,
  kind: int,
  metric: { type: 'string', enum: ['volume', 'buyers', 'holdings'] },
  status: { type: 'string', enum: ['open', 'paused', 'closed', 'resolved'] },
  question: text,
  rules: text,
  yesBps: bps,
  noBps: bps,
  volumeWei: numeric,
  provider: address,
  liquidityClaimed: bool,
  liquidityPayoutWei: numeric,
  collateralWei: numeric,
  closesAt: timestamp,
  reserves,
  result: { enum: ['YES', 'NO', null] },
  progress: object({ value: numeric, target: numeric, unit: text }),
})
const leg = { side: outcome, action: { type: 'string', enum: ['buy', 'sell'] }, shares: int }
const quote = {
  ...leg,
  marketId: int,
  amountWei: numeric,
  beforeYesBps: bps,
  afterYesBps: bps,
  winningPayoutWei: numeric,
  deadline: { ...int, description: 'Unix seconds' },
  expiresAt: timestamp,
  reserves,
  closesAt: timestamp,
}
const ledger = { netCostWei: numeric, yesShares: int, noShares: int, yesBps: bps }
const pnl = object({ payoutWei: numeric, pnlWei: { type: 'string', pattern: '^-?[0-9]+$' } })
const signedWeiOrNull = { type: ['string', 'null'], pattern: '^-?[0-9]+$' }
const estimate = object({
  gasUnits: numeric,
  gasPriceWei: numeric,
  executionFeeWei: numeric,
  valuePlusFeeWei: numeric,
  winNetBeforeClaimWei: signedWeiOrNull,
  lossNetWei: signedWeiOrNull,
  proceedsAfterFeeWei: signedWeiOrNull,
})
const prepareFields = {
  ...snapshot,
  mode: { const: 'unsigned' },
  broadcast: { const: false },
  request: { type: 'object' },
  quote: object(quote),
  simulationResult: numeric,
  estimate,
  inputHash: hash,
  transaction: object({
    chainId: { const: 84538453 },
    from: address,
    to: address,
    value: { type: 'string', pattern: '^0x(0|[1-9a-f][0-9a-f]*)$' },
    data: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
  }),
}
const receiptFields = {
  ...snapshot,
  hash,
  action: text,
  from: address,
  inputHash: hash,
  status: { type: 'string', enum: ['confirmed', 'failed'] },
  marketId: int,
  side: outcome,
  shares: numeric,
  amountWei: numeric,
  nonce: numeric,
  valueWei: numeric,
  outcome: numeric,
  inclusion: object({ ...block, confirmations: numeric }),
}
export const outputs: Record<Operation, object> = {
  markets: object({ ...snapshot, markets: arr(market) }),
  quote: object({ ...snapshot, ...quote, checksAccount: { const: false } }),
  portfolio: object({
    ...snapshot,
    from: address,
    balanceWei: numeric,
    nonce: numeric,
    positions: arr(
      object({
        marketId: int,
        yesShares: numeric,
        noShares: numeric,
        claimed: bool,
        payoutWei: numeric,
        claimable: bool,
      }),
    ),
  }),
  prepare: object(
    prepareFields,
    Object.keys(prepareFields).filter((k) => k !== 'quote'),
  ),
  simulate: object({
    mode: { const: 'simulation' },
    currency: { const: 'ETH' },
    ...ledger,
    ifYes: pnl,
    ifNo: pnl,
    trades: arr(object({ ...leg, ...ledger, amountWei: numeric })),
  }),
  receipt: object(receiptFields, [
    ...Object.keys(snapshot),
    'hash',
    'action',
    'from',
    'inputHash',
    'inclusion',
    'status',
  ]),
  contract: object({
    ...deployment,
    rpc: text,
    explorer: text,
    actions: arr(text),
    abi: arr({ type: 'object' }),
  }),
}
const content = (schema: object) => ({ 'application/json': { schema } })
export function openapi(origin: string) {
  const paths: Record<string, unknown> = {}
  for (const { key, path, name, method, inputSchema, description } of operations) {
    const input =
      method === 'POST'
        ? { requestBody: { required: true, content: content(inputSchema) } }
        : {
            parameters: Object.entries(inputSchema.properties!).map(([name, schema]) => ({
              name,
              in: 'query',
              required: inputSchema.required!.includes(name),
              schema,
            })),
          }
    paths[path] = {
      [method.toLowerCase()]: {
        operationId: name,
        summary: description.split('. ')[0],
        description,
        ...input,
        security: [],
        responses: {
          '200': {
            description:
              'Success. ETH amounts are decimal strings in wei. Transaction value is hexadecimal. Prices are basis points.',
            content: content(outputs[key]),
          },
          default: {
            description: 'Invalid input, state conflict or unavailable chain. No transaction was sent.',
            content: content(object({ error: object({ code: text, message: text }) })),
          },
        },
      },
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'PredictX · Prediction markets for AI agents',
      description: serviceDescription,
      version,
    },
    servers: [{ url: origin }],
    externalDocs: { url: origin + '/en/docs/' },
    paths,
  }
}
