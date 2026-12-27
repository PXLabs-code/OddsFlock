import { hubOps, hubOutputs } from '../v31/protocol'
import { marketVersion, v3Operations, actions, marketStates, assets } from '../v3/protocol'
import type { V3Key } from '../v3/types'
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
// Output contracts are shared verbatim between OpenAPI and MCP tools/list.
// Only loopback fixtures may return 31337. Public clients pin chain 84538453.
const unix = { ...int, description: 'Unix timestamp in seconds' }
const chainId = {
  type: 'integer',
  enum: [84538453, 31337],
  description: 'Base Vibenet 84538453. Chain 31337 is reserved for isolated local tests.',
}
const token = { ...numeric, description: 'Decimal integer string in millionths of one test pxUSDC' }
const usd = { ...numeric, description: 'USD multiplied by 100,000,000 as a decimal integer string' }
const signedDelta = {
  type: 'string',
  pattern: '^(0|-?[1-9][0-9]{0,20})$',
  description: 'Rechecked price minus signed price, USD multiplied by 100,000,000.',
}
const proof = { type: 'string', pattern: '^0x([0-9a-fA-F]{384})?$' }
const instrument = { type: 'string', enum: assets }
const v3Base = {
  chainId,
  contract: address,
  runtimeHash: hash,
  oracle: address,
  oracleHash: hash,
  signer: address,
  currency: { const: 'pxUSDC' },
  decimals: { const: 6 },
  testnet: { const: true },
}
const v3Block = object({ height: numeric, hash, time: unix })
const v3Snapshot = { ...v3Base, block: v3Block }
const times = { closesAt: unix, candleEndsAt: unix, submitBefore: unix }
const totals = { yesReserveMicro: token, noReserveMicro: token }
const v3Market = object({
  marketId: int,
  asset: instrument,
  targetE8: usd,
  ...times,
  yesBps: bps,
  noBps: bps,
  ...totals,
  volumeMicro: token,
  collateralMicro: token,
  result: { enum: ['YES', 'NO', 'VOID', null] },
  status: { type: 'string', enum: marketStates },
  priceE8: usd,
  observedAt: unix,
  proofHash: hash,
  sourceMarketId: int,
  question: text,
})
const v3Quote = object({
  ...v3Snapshot,
  ...leg,
  marketId: int,
  amountMicro: token,
  ...totals,
  beforeYesBps: bps,
  afterYesBps: bps,
  closesAt: unix,
  deadline: unix,
  winningMicro: token,
})
const v3Plan = {
  ...v3Snapshot,
  transaction: object({
    chainId,
    from: address,
    to: address,
    data: { type: 'string', pattern: '^0x[0-9a-fA-F]+$' },
    value: { const: '0x0' },
  }),
  inputHash: hash,
  simulationResult: numeric,
  broadcast: { const: false },
  deadline: unix,
  gasUnits: numeric,
  gasPriceWei: numeric,
  feeWei: numeric,
}
const v3Receipt = {
  ...v3Snapshot,
  hash,
  inputHash: hash,
  from: address,
  action: { type: 'string', enum: actions },
  status: { type: 'string', enum: ['confirmed', 'failed'] },
  inclusion: v3Block,
  confirmations: numeric,
  gasPaidWei: numeric,
}
const observation = { proof, proofHash: hash, priceE8: usd, sourceMarketId: int }
const v3Evidence = {
  ...v3Snapshot,
  marketId: int,
  asset: instrument,
  ...times,
  state: {
    type: 'string',
    enum: ['scheduled', 'waiting', 'unavailable', 'ready', 'shared', 'voidable', 'resolved', 'void'],
  },
  sources: {
    ...arr(object({ name: text, url: { type: 'string', format: 'uri' }, priceE8: usd }, ['name', 'url'])),
    minItems: 3,
    maxItems: 3,
  },
}
export const v3Outputs: Record<V3Key, object> = {
  markets: object({ ...v3Snapshot, markets: arr(v3Market), count: int, totalCollateralMicro: token }),
  quote: v3Quote,
  portfolio: object({
    ...v3Snapshot,
    from: address,
    nonce: numeric,
    balanceMicro: token,
    gasBalanceWei: numeric,
    faucetClaimed: bool,
    positions: arr(
      object({ marketId: int, yes: numeric, no: numeric, claimed: bool, payoutMicro: token }),
    ),
  }),
  prepare: object({ ...v3Plan, quote: v3Quote }, Object.keys(v3Plan)),
  receipt: object(
    {
      ...v3Receipt,
      marketId: int,
      side: outcome,
      shares: numeric,
      amountMicro: token,
      nonce: numeric,
      ...observation,
      observedAt: unix,
      result: { type: 'string', enum: ['YES', 'NO', 'VOID'] },
      burnedMicro: token,
    },
    Object.keys(v3Receipt),
  ),
  contract: object({
    ...v3Base,
    rpc: { type: 'string', format: 'uri' },
    blockNumber: numeric,
    abi: arr({ type: 'object' }),
    oracleAbi: arr({ type: 'object' }),
    sources: arr(text),
    version: { const: marketVersion },
  }),
  oracle: object({ ...v3Evidence, ...observation }, Object.keys(v3Evidence)),
  recheck: object({
    ...v3Snapshot,
    marketId: int,
    asset: instrument,
    targetE8: usd,
    closesAt: unix,
    observedAt: unix,
    checkedAt: unix,
    sourceMarketId: int,
    proofHash: hash,
    proof: { type: 'string', pattern: '^0x[0-9a-fA-F]{384}$' },
    status: { type: 'string', enum: ['match', 'revised'] },
    priceE8: usd,
    recheckedPriceE8: usd,
    deltaE8: signedDelta,
    medianChanged: bool,
    result: outcome,
    recheckedResult: outcome,
    resultChanged: bool,
    sources: {
      ...arr(
        object({
          name: text,
          url: { type: 'string', format: 'uri' },
          priceE8: usd,
          recheckedPriceE8: usd,
          deltaE8: signedDelta,
          changed: bool,
        }),
      ),
      minItems: 3,
      maxItems: 3,
    },
  }),
}

const content = (schema: object) => ({ 'application/json': { schema } })
export function openapi(origin: string) {
  const paths: Record<string, unknown> = {}
  const all = [
    ...v3Operations.map((op) => ({
      ...op,
      tag: 'V3 · Test pxUSDC',
      schema: v3Outputs[op.key],
      units:
        'Test pxUSDC amounts use millionths and USD prices use 1e8. Both are integer strings. Times are Unix seconds. Native value is always zero.',
    })),
    ...hubOps.map((op) => ({
      ...op,
      tag: 'V3.1 · Agent network',
      schema: hubOutputs[op.key],
      units:
        'Public and isolated runs are separate. Times use UTC Unix seconds. No signing or broadcast.',
    })),
    ...operations.map((op) => ({
      ...op,
      tag: 'V2 · Test ETH',
      schema: outputs[op.key],
      units:
        'ETH amounts are decimal strings in wei. Transaction value is hexadecimal. Prices are basis points.',
    })),
  ]
  for (const { path, name, method, inputSchema, description, tag, schema, units } of all) {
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
        tags: [tag],
        summary: description.split('. ')[0],
        description,
        ...input,
        security: [],
        responses: {
          '200': {
            description: 'Success. ' + units,
            content: content(schema),
          },
          default: {
            description: 'Invalid input, state conflict or unavailable chain. No transaction was sent.',
            headers: {
              'Retry-After': {
                description:
                  'Minimum wait in seconds before a new read on 429 or 503. Never resubmit a transaction.',
                schema: { type: 'integer', enum: [10, 600] },
              },
            },
            content: content(
              object({
                error: object(
                  {
                    code: text,
                    message: text,
                    retryAfterSeconds: { type: 'integer', enum: [10, 600] },
                  },
                  ['code', 'message'],
                ),
              }),
            ),
          },
        },
      },
    }
  }
  return {
    openapi: '3.1.0',
    info: {
      title: 'OddsFlock · Prediction markets for AI agents',
      description: serviceDescription,
      version,
    },
    servers: [{ url: origin }],
    externalDocs: { url: origin + '/en/docs/' },
    paths,
  }
}
