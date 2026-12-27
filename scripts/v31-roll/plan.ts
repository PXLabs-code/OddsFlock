import assert from 'node:assert/strict'
import { createPublicClient, http, isAddressEqual, type Address, type Hash, type Hex } from 'viem'
import edition from '../../docs/evidence/v31-publication.json'
import { assertNetwork, isLocal, publicV3, type V3Network } from '../../src/v3/config'
import { observedAt, reporterDelay, type Observation } from '../../src/v3/oracle'
import { pins, type Pin } from '../../src/v31/series/pins'
import { seriesBySlug } from '../../src/v31/series/registry'
import { nextTerms, rollData } from '../v31-contracts/deploy'
import { client } from '../v31-launch/network'
import {
  assets,
  firstHourly,
  firstMidnight,
  type Edition,
  type Listing,
  type RecordTx,
} from '../v31-launch/plan'
import { check, unix } from '../v31-keeper/policy'

export type Round = 'hourly' | 'weekly'
type Asset = (typeof assets)[number]
export type Source = { slug: string; id: number; pin: Pin; net: V3Network; origin?: string }
export type Spec = {
  round: Round
  slug: string
  asset: Asset
  period: 3600 | 604800
  priorClose: number
  nextClose: number
  opensAt: number
  expiresAt: number
  source: Source
  daily?: Source
}
export type Anchor = {
  series: string
  contract: Address
  marketId: number
  result: 'YES' | 'NO'
  transaction: Hash
  block: string
  blockHash: Hash
  proof: Hex
  proofHash: Hash
  observation: Observation
}
export type Evidence = { source: Anchor; daily?: Anchor }
export type RecordRoll = Evidence & { receipt: RecordTx; pin: Pin }
export type Certificate = {
  format: 'predictx-roll/1'
  chainId: 31337 | 84538453
  factory: Address
  oracle: Address
  round: Round
  records: RecordRoll[]
}
type Base = {
  client: typeof client
  factory: Address
  publisher: Address
  oracle: Address
  signer: Address
  published: readonly Pin[]
}
type Local = Base & {
  chainId: 31337
  rpc: string
  origins: Record<string, string>
  fund: (address: Address) => Promise<void>
  mine: () => Promise<void>
}
export const publication = edition as unknown as Edition
export const official = Object.freeze({
  chainId: 84538453 as const,
  client,
  factory: publication.factory,
  publisher: publication.publisher,
  oracle: publicV3.oracle,
  signer: publicV3.signer,
  published: pins.filter((p) => !p.automatic),
})
export type Context = typeof official | Local

export function isolated(options: Omit<Local, 'client'>): Context {
  check(
    options.chainId === 31337 && isLocal(options.rpc) && Object.values(options.origins).every(isLocal),
    'LOOPBACK_REQUIRED',
  )
  return Object.freeze({
    ...options,
    client: createPublicClient({
      ccipRead: false,
      cacheTime: 0,
      transport: http(options.rpc, {
        timeout: 6000,
        retryCount: 0,
        fetchOptions: { credentials: 'omit', redirect: 'error' },
      }),
    }),
  })
}

export function checkContext(ctx: Context) {
  if (ctx.chainId === 31337) {
    check(isLocal(ctx.rpc) && ctx.client.transport.url === ctx.rpc, 'LOOPBACK_REQUIRED')
    return
  }
  check(
    ctx === official &&
      ctx.factory === '0x0F8C557F20F5c4A3931C52FE59CD0aBCEcD9E292' &&
      ctx.client.transport.url === publicV3.rpc &&
      publication.chainId === ctx.chainId &&
      publication.oracle === ctx.oracle &&
      publication.signer === ctx.signer,
    'UNSUPPORTED_FACTORY',
  )
  assert.deepEqual(ctx.published, publication.published)
}

function sourceOf(ctx: Context, slug: string, id: number, asset: Asset, closesAt: number): Source {
  const pin = ctx.published.find((p) => p.slug === slug)
  check(
    pin &&
      !pin.automatic &&
      isAddressEqual(pin.factory, ctx.factory) &&
      pin.catalogue[id - 1]?.asset === asset &&
      pin.catalogue[id - 1]?.closesAt === closesAt,
    'SOURCE_NOT_PINNED',
  )
  if (ctx.chainId === 31337) {
    const origin = ctx.origins[slug]
    check(origin && isLocal(origin), 'LOOPBACK_REQUIRED')
    const net = Object.freeze({
      ...publicV3,
      chainId: 31337 as const,
      address: pin.address,
      block: BigInt(pin.block),
      rpc: ctx.rpc,
      oracle: ctx.oracle,
      signer: ctx.signer,
    })
    assertNetwork(net, origin)
    return { slug, id, pin, net, origin }
  }
  const entry = seriesBySlug(slug)
  check(
    entry && entry.net.address === pin.address && entry.net.block === BigInt(pin.block),
    'SOURCE_NOT_PINNED',
  )
  assertNetwork(entry.net)
  return { slug, id, pin, net: entry.net }
}

export function plans(ctx: Context, round: Round) {
  checkContext(ctx)
  check(round === 'hourly' || round === 'weekly', 'INVALID_ROUND')
  const hourly = round === 'hourly'
  const period = hourly ? 3600 : 604800
  const priorClose = hourly ? firstHourly + 9 * 3600 : firstMidnight
  const nextClose = priorClose + period
  // The factory permits exactly MIN_LEAD seconds; reserve 30 seconds for
  // the next block. No amount, strike, source or timestamp comes from argv.
  return assets.map((asset, i): Spec => {
    const lower = asset.toLowerCase()
    const slug = lower + (hourly ? '-hour-20261227-20' : '-week-20270104')
    const source = sourceOf(
      ctx,
      hourly ? lower + '-hour-b' : 'weekly',
      hourly ? 21 : i + 1,
      asset,
      priorClose,
    )
    check(source.pin.period === period, 'SOURCE_PERIOD')
    return {
      round,
      slug,
      asset,
      period,
      priorClose,
      nextClose,
      opensAt: observedAt(priorClose) + reporterDelay,
      expiresAt: Math.min(nextClose - 900, priorClose + 86400) - 30,
      source,
      ...(hourly ? {} : { daily: sourceOf(ctx, 'daily', i + 1, asset, priorClose) }),
    }
  })
}
export function listing(spec: Spec, source: Anchor): Listing {
  check(
    source.series === spec.source.slug &&
      source.contract === spec.source.net.address &&
      source.marketId === spec.source.id &&
      source.observation.asset === spec.asset &&
      source.observation.closesAt === spec.priorClose,
    'ANCHOR_MISMATCH',
  )
  const rows = nextTerms(
    spec.asset,
    BigInt(source.observation.priceE8),
    BigInt(spec.priorClose),
    spec.period,
  )
  check(
    rows.length === 5 &&
      new Set(rows.map((row) => row.target)).size === 5 &&
      rows.every((row) => row.closesAt === BigInt(spec.nextClose)),
    'INVALID_LADDER',
  )
  return { slug: spec.slug, period: spec.period, rows }
}
export function calldata(spec: Spec, e: Evidence) {
  listing(spec, e.source)
  return rollData(spec.source.net.address, BigInt(spec.source.id), spec.period, e.source.proof)
}

export function phase(spec: Spec, chainTime: number, wallTime: number) {
  check(Number.isSafeInteger(chainTime) && Number.isSafeInteger(wallTime), 'INVALID_CLOCK')
  if (Math.max(chainTime, wallTime) >= spec.expiresAt) return 'expired'
  return Math.min(chainTime, wallTime) < spec.opensAt ? 'waiting' : 'ready'
}

export function argumentsFor(argv: string[], now = unix()) {
  const options = new Map<string, string>()
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i]
    check(!options.has(k), 'DUPLICATE_ARGUMENT')
    if (['--round', '--verify', '--until'].includes(k)) {
      const v = argv[++i]
      check(v && !v.startsWith('-') && v.length <= 1024, 'INVALID_ARGUMENT')
      options.set(k, v)
    } else {
      check(
        ['--execute-vibenet', '--ephemeral-faucet', '--append-pins', '--reconcile'].includes(k),
        'UNKNOWN_ARGUMENT',
      )
      options.set(k, 'yes')
    }
  }
  const execute = options.has('--execute-vibenet')
  const append = options.has('--append-pins')
  const verify = options.get('--verify')
  const reconcile = options.has('--reconcile')
  check(!reconcile || (!execute && !verify && !append), 'RECONCILE_ONLY')
  const selected = options.get('--round') ?? 'both'
  const until = options.get('--until')
  check(!verify || (!execute && !options.has('--round') && !until), 'VERIFY_ONLY')
  check(selected === 'hourly' || selected === 'weekly' || selected === 'both', 'INVALID_ROUND')
  check(execute === options.has('--ephemeral-faucet') && execute === !!until, 'EXECUTION_FLAGS')
  check(!append || verify || execute, 'APPEND_REQUIRES_PROOF')
  const deadline = until ? Date.parse(until) / 1000 : now + 1800
  if (until)
    check(
      /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(until) &&
        Number.isFinite(deadline) &&
        new Date(deadline * 1000).toISOString() === until.replace('Z', '.000Z') &&
        deadline > now &&
        deadline <= now + 86400,
      'INVALID_DEADLINE',
    )
  const rounds: Round[] = selected === 'both' ? ['hourly', 'weekly'] : [selected]
  if (execute)
    for (const round of rounds) {
      const spec = plans(official, round)[0]
      check(spec.expiresAt > now && deadline > spec.opensAt, 'OUTSIDE_WINDOW')
    }
  return { rounds, execute, append, verify, deadline, reconcile }
}
