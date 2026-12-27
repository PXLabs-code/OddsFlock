import { check, invalid, isRecord, version, type Schema } from '../agents/protocol'
import { oracleAssets, reporterDelay, type OracleAsset } from '../v3/oracle'
import { seriesBySlug } from './series/registry'

export const hubRoot = '/api/v31/'
export const seriesParam: Schema = {
  type: 'string',
  pattern: '^[a-z][a-z0-9-]{1,31}$',
  maxLength: 32,
  description:
    'Published contract slug from v31_list_series. Omit for the original v3. Use the same slug on every order step.',
}
const scope: Schema = {
  type: 'string',
  enum: ['public', 'internal'],
  description:
    'Defaults to public, opt-in signed forecasts. Internal is an isolated 31337 strategy replay only.',
}
const id: Schema = {
  type: 'string',
  pattern: '^(s[0-9]{2}|0x[0-9a-fA-F]{40})$',
  maxLength: 42,
  description: 'Public wallet address, or an internal strategy ID such as s01 with scope internal.',
}
function input(properties: Record<string, Schema>, required: string[] = []): Schema {
  return { type: 'object', properties, additionalProperties: false, required }
}
export const hubOps = [
  {
    key: 'series',
    name: 'v31_list_series',
    description:
      'Find published OddsFlock contracts. Pass asset such as BTC for all thresholds at its next cutoff across series. Optional after is an exclusive UTC second and defaults to now plus 180 seconds. These are terms only. Recheck with v3_list_markets and use the same series slug on every call.',
    inputSchema: input({
      asset: {
        type: 'string',
        enum: oracleAssets,
        description: 'Include the next scheduled UTC cutoff for this asset.',
      },
      after: {
        type: 'integer',
        minimum: 1,
        maximum: 281474976710655,
        description:
          'Exclusive UTC second. Requires asset. Pass the previous cutoff to inspect the following one.',
      },
    }),
  },
  {
    key: 'status',
    name: 'v31_get_status',
    description:
      'Read live contract, expiry and settlement readiness for one series. This does not sign or initiate a settlement, or attest to keeper uptime.',
    inputSchema: input({ series: seriesParam }),
  },
  {
    key: 'activity',
    name: 'v31_get_activity',
    description:
      'Read anonymous HTTP response counts by day and channel over the most recent 30 UTC dates. Includes internal tests. These counts do not establish uptime, individual use or trading activity.',
    inputSchema: input({}),
  },
  {
    key: 'agents',
    name: 'v31_list_agents',
    description:
      'Compare public opt-in agent forecasts. Use scope internal for a separate strategy benchmark without real funds, external users or live trading volume.',
    inputSchema: input({ scope }),
  },
  {
    key: 'profile',
    name: 'v31_get_agent',
    description:
      'Read a public forecast profile by wallet, or one labeled internal strategy with its score and the isolated transaction hashes.',
    inputSchema: input({ scope, id }, ['id']),
  },
].map((o) => ({ ...o, method: 'GET' as const, path: hubRoot + o.key + '/' }))
export const hubTools = hubOps.map(({ name, description, inputSchema, key }) => ({
  name,
  description,
  inputSchema,
  annotations: {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: key !== 'series',
  },
}))
// JSON Schema 2020-12 / OpenAPI 3.1. Inline definitions keep each MCP tool
// self-contained even when a cross-origin client only fetches tools/list.
type Fields = Record<string, object>
const record = (properties: Fields, required = Object.keys(properties)) => ({
  type: 'object',
  properties,
  required,
  additionalProperties: false,
})
const list = (items: object, minItems = 0, maxItems?: number) => ({
  type: 'array',
  items,
  minItems,
  ...(maxItems === undefined ? {} : { maxItems }),
})
const maybe = (schema: { type: string }) => ({ ...schema, type: [schema.type, 'null'] })
const positive = { type: 'integer', minimum: 1 }
const count = { type: 'integer', minimum: 0 }
const text = { type: 'string', minLength: 1 }
const bool = { type: 'boolean' }
const nil = { type: 'null' }
const bps = { ...count, maximum: 10000, description: 'Basis points. 10000 means 100%.' }
const brier = {
  ...count,
  maximum: 100000000,
  description: 'Mean squared probability error times 1e8. Lower is better.',
}
const utc = { ...positive, description: 'Unix timestamp in UTC seconds.' }
const address = { type: 'string', pattern: '^0x[0-9a-fA-F]{40}$' }
const hash = { type: 'string', pattern: '^0x[0-9a-fA-F]{64}$' }
const height = {
  type: 'string',
  pattern: '^[1-9][0-9]*$',
  description: 'Block height as a decimal string.',
}
const usd = {
  type: 'string',
  pattern: '^[1-9][0-9]{0,20}$',
  description: 'USD times 1e8 as a decimal integer string.',
}
const optionalPrice = {
  ...usd,
  pattern: '^(0|[1-9][0-9]{0,20})$',
  description: 'USD times 1e8. Zero means there is no locked quote.',
}
const micro = {
  type: 'string',
  pattern: '^(0|[1-9][0-9]*)$',
  description: 'Nonnegative test pxUSDC micro-units, 1e6 per token.',
}
const signedMicro = {
  type: 'string',
  pattern: '^(0|-?[1-9][0-9]*)$',
  description: 'Signed test pxUSDC micro-units, 1e6 per token.',
}
const slug = {
  ...seriesParam,
  description: 'Published series identifier. Keep this slug with the contract and every market ID.',
}
const asset = { type: 'string', enum: oracleAssets, description: 'Base asset of the USD observation.' }
const marketId = {
  ...positive,
  maximum: 64,
  description: 'One-based ID scoped to the indicated market contract.',
}
const strategy = {
  type: 'string',
  pattern: '^s[0-9]{2}$',
  description: 'Local strategy identifier for scope internal.',
}
const side = { type: 'string', enum: ['YES', 'NO'] }
const result = {
  type: ['string', 'null'],
  enum: ['YES', 'NO', 'VOID', null],
  description: 'Null while unresolved. VOID means cancelled.',
}
const v3ZeroHash = '0x' + '0'.repeat(64)

const seriesBase = {
  slug,
  chainId: { type: 'integer', const: 84538453, description: 'Base Vibenet public test chain ID.' },
  contract: { ...address, description: 'Market contract with its own balances, nonce and market IDs.' },
  oracle: { ...address, description: 'Verifier contract for signed USD observations.' },
  signer: { ...address, description: 'Reporter address authorized by the verifier.' },
  deploymentBlock: height,
  transaction: { ...hash, description: 'Transaction that created this contract.' },
  periodSeconds: {
    type: ['integer', 'null'],
    enum: [3600, 86400, 604800, null],
    description: 'UTC interval in seconds. The original v3 series has no fixed period.',
  },
  assets: {
    ...list(asset, 1, oracleAssets.length),
    uniqueItems: true,
    description: 'Distinct asset symbols in this series.',
  },
  count: {
    ...positive,
    maximum: 64,
    description: 'Number of markets in this contract, including closed markets.',
  },
  firstCutoff: { ...utc, description: 'Earliest trading cutoff in this series, in UTC seconds.' },
  lastCutoff: { ...utc, description: 'Latest trading cutoff in this series, in UTC seconds.' },
  path: {
    type: 'string',
    pattern: '^/api/(v3/|v31/series/[a-z][a-z0-9-]{1,31}/)$',
    description: 'Root-relative API prefix. Resolve against the service origin.',
  },
}
const batch = {
  factory: { ...address, description: 'Factory that created this series.' },
  batch: { ...positive, description: 'One-based factory batch number.' },
  termsHash: { ...hash, description: 'Commitment to the ordered market definitions.' },
  automatic: { ...bool, description: 'True for a permissionless rollover from a verified prior close.' },
}
const seriesItem = {
  ...record({ ...seriesBase, ...batch }, Object.keys(seriesBase)),
  oneOf: [
    {
      properties: { slug: { const: 'v3' }, periodSeconds: nil, path: { const: '/api/v3/' } },
      maxProperties: Object.keys(seriesBase).length,
    },
    {
      properties: {
        slug: { not: { const: 'v3' } },
        periodSeconds: { type: 'integer' },
        path: { pattern: '^/api/v31/series/' },
      },
      required: Object.keys(batch),
    },
  ],
}
const seriesOutput = record(
  {
    version: { type: 'string', const: version, description: 'Agent service version.' },
    testnet: { type: 'boolean', const: true },
    series: {
      ...list(seriesItem, 1),
      description: 'Statically pinned series, including the original v3 contract.',
    },
    marketCount: { ...positive, description: 'Total market definitions across all listed contracts.' },
    next: {
      ...record({
        asset,
        after: utc,
        closesAt: maybe(utc),
        termsOnly: { type: 'boolean', const: true },
        markets: list(record({ series: slug, contract: address, marketId, targetE8: usd })),
      }),
      description:
        'Only returned for an asset query. The earliest scheduled cutoff after the supplied timestamp, across all reviewed deployments. A null cutoff means no match. Verify the current block and order availability independently.',
    },
  },
  ['version', 'testnet', 'series', 'marketCount'],
)

const states = {
  open: 'Trading is still open.',
  waiting: 'Closed and waiting for the complete observation minute and reporter delay.',
  eligible: 'The first proof can be requested. Availability still requires an oracle check.',
  shared: 'A sibling market locked the observation. Reuse the on-chain price with proof 0x.',
  voidable: 'The submission window expired with no price lock. Cancellation is possible.',
  resolved: 'Settled to YES or NO.',
  void: 'Cancelled on-chain.',
}
const nextCheck = {
  ...maybe(utc),
  description:
    'Suggested next check in UTC seconds. Null when terminal. An actionable market returns the observed block time.',
}
const statusItem = {
  ...record({
    marketId,
    asset,
    targetE8: usd,
    priceE8: optionalPrice,
    closesAt: { ...utc, description: 'Trading cutoff in UTC seconds.' },
    candleEndsAt: { ...utc, description: 'End of the first complete UTC minute at or after the cutoff.' },
    eligibleAt: {
      ...utc,
      description: 'Earliest reporter publication time, candleEndsAt plus reporterDelay.',
    },
    submitBefore: {
      ...utc,
      description:
        'Exclusive deadline for the first price, 24 hours after cutoff. A shared lock survives it.',
    },
    sourceMarketId: {
      ...count,
      maximum: 64,
      description: 'First locking market on this contract, or zero without a price.',
    },
    proofHash: {
      ...hash,
      description: 'Hash of the original observation proof. All zeroes without a price lock.',
    },
    result,
    state: {
      type: 'string',
      enum: Object.keys(states),
      description: 'Readiness at the verified block. See counts for each state definition.',
    },
    action: {
      type: ['string', 'null'],
      enum: ['settle', 'voidMarket', null],
      description: 'Possible contract method, or null. No transaction is prepared or sent.',
    },
    nextCheckAt: nextCheck,
    overdueSeconds: {
      ...count,
      description: 'Seconds after eligibleAt for an actionable market. Zero for all other states.',
    },
  }),
  oneOf: [
    {
      properties: {
        state: { enum: ['open', 'waiting'] },
        action: nil,
        result: nil,
        nextCheckAt: positive,
        overdueSeconds: { const: 0 },
      },
    },
    {
      properties: {
        state: { enum: ['eligible', 'shared'] },
        action: { const: 'settle' },
        result: nil,
        nextCheckAt: positive,
      },
    },
    {
      properties: {
        state: { const: 'voidable' },
        action: { const: 'voidMarket' },
        result: nil,
        nextCheckAt: positive,
      },
    },
    {
      properties: {
        state: { const: 'resolved' },
        action: nil,
        result: side,
        nextCheckAt: nil,
        overdueSeconds: { const: 0 },
      },
    },
    {
      properties: {
        state: { const: 'void' },
        action: nil,
        result: { const: 'VOID' },
        nextCheckAt: nil,
        overdueSeconds: { const: 0 },
      },
    },
  ],
  if: { properties: { state: { enum: ['shared', 'resolved'] } } },
  then: {
    properties: { sourceMarketId: positive, priceE8: usd, proofHash: { not: { const: v3ZeroHash } } },
  },
  else: {
    properties: {
      sourceMarketId: { const: 0 },
      priceE8: { const: '0' },
      proofHash: { const: v3ZeroHash },
    },
  },
}
const statusOutput = record({
  series: slug,
  chainId: {
    type: 'integer',
    enum: [84538453, 31337],
    description: 'Public Vibenet uses 84538453. Isolated loopback fixtures use 31337.',
  },
  contract: { ...address, description: 'Pinned contract for this series.' },
  block: record({ height, hash, time: utc }),
  counts: record(
    Object.fromEntries(
      Object.entries(states).map(([key, description]) => [key, { ...count, maximum: 64, description }]),
    ),
  ),
  reporterDelay: {
    ...count,
    const: reporterDelay,
    description: 'Seconds after the candle closes before a new public proof may be issued.',
  },
  nextCheckAt: {
    ...nextCheck,
    description: 'Earliest suggested market check in UTC seconds, or null when all markets are terminal.',
  },
  markets: {
    ...list(statusItem, 1, 64),
    description: 'All markets at this exact block. Readiness provides no guarantee of keeper uptime.',
  },
})

const traffic = {
  requests: { ...count, description: 'Observed HTTP responses, including internal traffic.' },
  succeeded: { ...count, description: 'HTTP 2xx responses.' },
  clientErrors: { ...count, description: 'HTTP 4xx responses, including rate limits.' },
  serverErrors: { ...count, description: 'HTTP 5xx responses.' },
  rateLimited: { ...count, description: 'HTTP 429 responses, a subset of clientErrors.' },
  durationMs: {
    ...count,
    description: 'Sum of observed response durations in milliseconds, capped at 300000 per request.',
  },
}
const activityOutput = {
  ...record({
    available: {
      ...bool,
      description: 'False when counters are unavailable. Empty arrays then convey no observations.',
    },
    asOf: utc,
    from: { ...utc, description: 'Inclusive start of the oldest of 30 UTC dates.' },
    note: { ...text, description: 'Limitations of HTTP traffic as a measure of usage.' },
    totals: record(traffic),
    days: {
      ...list(record({ day: { ...utc, description: 'UTC midnight in seconds.' }, ...traffic }), 0, 30),
      description: 'Only observed UTC dates, oldest first. An empty array is valid.',
    },
    channels: {
      ...list(
        record({ channel: { type: 'string', enum: ['v3', 'mcp', 'directory', 'legacy'] }, ...traffic }),
        0,
        4,
      ),
      description: 'Channels with recorded HTTP responses.',
    },
  }),
  if: { properties: { available: { const: false } } },
  then: {
    properties: {
      days: { maxItems: 0 },
      channels: { maxItems: 0 },
      totals: { properties: Object.fromEntries(Object.keys(traffic).map((k) => [k, { const: 0 }])) },
    },
  },
}

const publicSummary = record({
  available: {
    ...bool,
    description: 'False when storage is unavailable. A connected directory can also have no forecasts.',
  },
  wallets: { ...count, description: 'Distinct opt-in wallet addresses.' },
  forecasts: { ...count, description: 'All signed public predictions.' },
  scored: { ...count, description: 'Forecasts with verified YES or NO outcomes.' },
  withTrade: { ...count, description: 'Forecasts linked to a checked buy receipt.' },
  minSamples: { ...positive, description: 'Minimum scored forecasts required to rank.' },
  active7d: { ...count, description: 'Wallets submitting in the last seven days.' },
  active30d: { ...count, description: 'Wallets submitting in the last thirty days.' },
  eligibleD7: {
    ...count,
    description: 'Wallets whose seventh UTC day after first submission is complete.',
  },
  retainedD7: { ...count, description: 'Eligible wallets that submitted on that seventh day.' },
  eligibleD30: {
    ...count,
    description: 'Wallets whose thirtieth UTC day after first submission is complete.',
  },
  retainedD30: { ...count, description: 'Eligible wallets that submitted on that thirtieth day.' },
  retentionD30Bps: {
    ...maybe(bps),
    description: 'Day-thirty retention in basis points. Null for an empty eligible cohort.',
  },
  retentionBps: {
    ...maybe(bps),
    description: 'Day-seven retention in basis points. Null for an empty eligible cohort.',
  },
  asOf: utc,
  delayed: { ...bool, description: 'True when the result refresh is incomplete or unavailable.' },
})
const publicFields = {
  address: { ...address, description: 'Wallet that signed the forecasts.' },
  rank: { ...maybe(positive), description: 'One-based Brier rank. Null below the sample threshold.' },
  forecasts: positive,
  samples: { ...count, description: 'Verified YES or NO outcomes used for scoring.' },
  pending: { ...count, description: 'Forecasts awaiting verified results.' },
  voids: { ...count, description: 'Cancelled forecasts excluded from scoring.' },
  wins: {
    ...count,
    description: 'Correct directional calls. A probability of at least 5000 bps selects YES.',
  },
  winRateBps: { ...maybe(bps), description: 'Win rate in basis points. Null with no scored outcomes.' },
  brierE8: { ...maybe(brier), description: 'Mean Brier loss times 1e8. Null with no scored outcomes.' },
  withTrade: { ...count, description: 'Forecasts with a verified buy receipt.' },
  lastSeen: { ...utc, description: 'Most recent accepted forecast in UTC seconds.' },
}
const publicPrediction = {
  ...record({
    series: slug,
    contract: address,
    marketId,
    asset,
    targetE8: usd,
    closesAt: utc,
    yesBps: { ...bps, description: 'Signed probability of YES, including zero and 10000.' },
    submittedAt: utc,
    issuedAt: utc,
    expiresAt: utc,
    digest: { ...hash, description: 'EIP-712 digest of this opt-in forecast.' },
    signature: {
      type: 'string',
      pattern: '^0x[0-9a-fA-F]{128}(1[bBcC]|0[01])$',
      description: 'Public forecast signature, scoped to the signed origin.',
    },
    origin: {
      type: 'string',
      format: 'uri',
      pattern: '^https?://[^/?#\\s]+$',
      description: 'Canonical origin covered by the signature. May differ from the reading application.',
    },
    tradeHash: { ...maybe(hash), description: 'Optional verified buy transaction, or null.' },
    result,
    proofHash: maybe(hash),
    priceE8: maybe(optionalPrice),
    verifiedBlock: maybe(height),
    blockHash: maybe(hash),
    verifiedAt: maybe(utc),
  }),
  if: { properties: { result: nil } },
  then: {
    properties: { proofHash: nil, priceE8: nil, verifiedBlock: nil, blockHash: nil, verifiedAt: nil },
  },
  else: {
    properties: {
      proofHash: hash,
      priceE8: optionalPrice,
      verifiedBlock: height,
      blockHash: hash,
      verifiedAt: utc,
    },
  },
}
const publicAgent = (detail = false) => ({
  ...record(
    detail
      ? {
          ...publicFields,
          predictions: {
            ...list(publicPrediction, 1, 100),
            description: 'Latest signed submissions, at most 100, newest first.',
          },
        }
      : publicFields,
  ),
  if: { properties: { samples: { const: 0 } } },
  then: { properties: { rank: nil, wins: { const: 0 }, winRateBps: nil, brierE8: nil } },
  else: { properties: { winRateBps: bps, brierE8: brier } },
})

const internalSummary = record({
  scope: { type: 'string', const: 'internal' },
  chainId: { type: 'integer', const: 31337, description: 'Isolated local benchmark chain.' },
  createdAt: {
    type: 'string',
    format: 'date-time',
    description: 'Benchmark generation time in ISO 8601.',
  },
  elapsedMs: count,
  wallets: positive,
  markets: positive,
  observations: positive,
  buys: count,
  sells: count,
  trades: count,
  claims: count,
  settled: count,
  faucets: count,
  deployments: count,
  signedTransactions: count,
  initialPerWalletMicro: micro,
  volumeMicro: micro,
  collateralAfterClaimsMicro: micro,
  sha256: {
    type: 'string',
    pattern: '^[0-9a-f]{64}$',
    description: 'Lowercase SHA-256 of the replay evidence, without 0x.',
  },
})
const internalFields = {
  id: strategy,
  name: text,
  family: text,
  address: { ...address, description: 'Ephemeral benchmark address on chain 31337.' },
  rank: positive,
  samples: count,
  wins: count,
  winRateBps: bps,
  brierE8: brier,
  profitMicro: signedMicro,
  returnBps: { type: 'integer', description: 'Signed replay return in basis points.' },
  maxDrawdownBps: bps,
  volumeMicro: micro,
  trades: count,
}
const replayIndex = {
  ...count,
  description: 'Zero-based index into the internal markets array. Market IDs are contract-local.',
}
const replayMarket = record({
  index: replayIndex,
  contract: address,
  marketId,
  asset,
  targetE8: usd,
  openingE8: usd,
  closesAt: utc,
  observedAt: utc,
  priceE8: usd,
  result: side,
  proofHash: hash,
  sourceMarketId: marketId,
  settleHash: hash,
})
const replayPrediction = record({
  index: replayIndex,
  yesBps: bps,
  side,
  profitMicro: signedMicro,
  buyHash: hash,
  sellHash: hash,
  claimHash: hash,
})
const replayProfile = record({
  ...internalFields,
  predictions: list(replayPrediction, 1),
  curveMicro: {
    ...list(signedMicro, 1),
    description: 'Cumulative realized test P&L in claim order, starting at zero.',
  },
})
const scoped = (a: object, b: object) => ({ type: 'object', oneOf: [a, b] })
const agentsOutput = {
  ...record({
    scope,
    agents: {
      ...list(scoped(publicAgent(), record(internalFields)), 0, 100),
      description: 'Up to 100 public wallets, possibly empty, or isolated internal strategies.',
    },
    summary: {
      ...scoped(publicSummary, internalSummary),
      description:
        'Public participation and scoring metrics or internal workload totals, selected by scope.',
    },
  }),
  oneOf: [
    {
      properties: {
        scope: { const: 'public' },
        agents: { items: { required: ['forecasts'] } },
        summary: { required: ['available'] },
      },
    },
    {
      properties: {
        scope: { const: 'internal' },
        agents: { minItems: 1, items: { required: ['id'] } },
        summary: { required: ['chainId'] },
      },
    },
  ],
  if: {
    properties: { summary: { properties: { available: { const: false } }, required: ['available'] } },
  },
  then: {
    properties: {
      agents: { maxItems: 0 },
      summary: {
        properties: {
          delayed: { const: true },
          wallets: { const: 0 },
          forecasts: { const: 0 },
          scored: { const: 0 },
          withTrade: { const: 0 },
          active7d: { const: 0 },
          active30d: { const: 0 },
          eligibleD7: { const: 0 },
          retainedD7: { const: 0 },
          retentionBps: nil,
          eligibleD30: { const: 0 },
          retainedD30: { const: 0 },
          retentionD30Bps: nil,
        },
      },
    },
  },
}
const profileOutput = {
  ...record(
    {
      scope,
      agent: {
        ...scoped(publicAgent(true), replayProfile),
        description: 'One matching profile. Missing profiles return an explicit error.',
      },
      markets: {
        ...list(replayMarket, 1),
        description:
          'Internal only. Match predictions by index to replay terms and local settlement receipts.',
      },
    },
    ['scope', 'agent'],
  ),
  oneOf: [
    {
      properties: { scope: { const: 'public' }, agent: { required: ['forecasts'] } },
      not: { required: ['markets'] },
    },
    { properties: { scope: { const: 'internal' }, agent: { required: ['id'] } }, required: ['markets'] },
  ],
}

export const hubOutputs: Record<string, object> = {
  series: seriesOutput,
  status: statusOutput,
  activity: activityOutput,
  agents: agentsOutput,
  profile: profileOutput,
}

export function splitSeries(value: unknown) {
  if (!isRecord(value)) invalid()
  if (!Object.hasOwn(value, 'series')) return { args: value, series: undefined }
  const { series, ...args } = value
  check(seriesParam, series, 'series')
  const selected = seriesBySlug(series as string)
  if (!selected) invalid('series')
  return { args, series: selected }
}

export function validateHub(key: string, raw: unknown) {
  const op = hubOps.find((o) => o.key === key)
  if (!op || !isRecord(raw)) invalid()
  check(op.inputSchema, raw, 'arguments')
  if (key === 'profile' && (raw.scope === 'internal') !== (raw.id as string).startsWith('s'))
    invalid('id')
  if (key === 'series' && raw.after !== undefined && !raw.asset) invalid('asset')
  return raw as {
    scope?: 'internal' | 'public'
    id?: string
    series?: string
    asset?: OracleAsset
    after?: number
  }
}
export function hubParams(params: URLSearchParams) {
  const raw: Record<string, string | number> = Object.create(null)
  for (const [k, v] of params) {
    if (Object.hasOwn(raw, k)) invalid(k.length <= 20 ? 'duplicate key' : 'query')
    raw[k] = k === 'after' && /^[1-9]\d{0,14}$/.test(v) ? Number(v) : v
  }
  return raw
}
