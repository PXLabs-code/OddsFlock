import { isAddressEqual, type Address } from 'viem'
import { assertNetwork, type V3Network } from '../../src/v3/config'
import { seriesBySlug } from '../../src/v31/series/registry'
import type { KeeperMarket } from '../../src/v31/keeper/status'

export class KeeperError extends Error {
  constructor(readonly code: string) {
    super(code)
  }
}
export function check(ok: unknown, code: string): asserts ok {
  if (!ok) throw new KeeperError(code)
}
export type Target = Readonly<{
  slug: string
  net: V3Network
  ids: readonly number[]
  origin?: string // Loopback fixtures only
}>
export type Job = Readonly<{ target: Target; id: number }>
export const unix = () => Math.floor(Date.now() / 1000)
export const jobKey = ({ target, id }: Job) =>
  [target.net.chainId, target.net.address.toLowerCase(), id].join(':')
export const jobsFor = (targets: readonly Target[]) =>
  targets.flatMap((target) => target.ids.map((id) => ({ target, id })))
export const maxTotal = 40_000_000_000_000_000n
export const maxFee = 4_000_000_000n
export const maxGas = 300_000n

export function gasPolicy(gas: bigint, price: bigint) {
  const limit = (gas * 120n + 99n) / 100n + 5000n
  const maxPriorityFeePerGas = 1_000_000n
  const maxFeePerGas = price * 2n + maxPriorityFeePerGas
  check(gas > 0n && price > 0n && limit <= maxGas && maxFeePerGas <= maxFee, 'FEE_CAP')
  return { gas: limit, maxFeePerGas, maxPriorityFeePerGas, reserved: maxFeePerGas * limit }
}

// Rough budget using first and shared V3 test receipts. Every write still
// requires a new gas estimate, current charge ledger and live balance check.
export function estimateSweep(rows: readonly KeeperMarket[], price: bigint) {
  const left = rows.filter((m) => !m.result && m.state !== 'voidable')
  const first = new Set(left.filter((m) => !m.sourceMarketId).map((m) => m.asset + ':' + m.closesAt)).size
  const shared = left.length - first
  const gas = 185917n * BigInt(first) + 78093n * BigInt(shared)
  return {
    first,
    shared,
    excludedVoidable: rows.filter((m) => m.state === 'voidable').length,
    gas: String(gas),
    gasPriceWei: String(price),
    estimateWei: String(gas * price),
    projectedReserveWei: String(
      (BigInt(first) * 228101n + BigInt(shared) * 98712n) * (price * 2n + 1000000n),
    ),
    feeCapExceeded: price <= 0n || price * 2n + 1000000n > maxFee,
  }
}

export function checkTargets(targets: readonly Target[]) {
  const seen = new Set<string>()
  check(targets.length > 0 && targets.length <= 12 && jobsFor(targets).length <= 256, 'SCOPE_LIMIT')
  for (const { slug, net, origin, ids } of targets) {
    assertNetwork(net, origin)
    check(
      net.chainId === targets[0].net.chainId &&
        net.rpc === targets[0].net.rpc &&
        (net.chainId === 31337 ? !!origin : origin === undefined),
      'UNSUPPORTED_ENDPOINT',
    )
    check(
      ids.length > 0 &&
        new Set(ids).size === ids.length &&
        ids.every((id) => Number.isSafeInteger(id) && id >= 1 && id <= 64),
      'INVALID_MARKETS',
    )
    check(!seen.has(net.address.toLowerCase()), 'DUPLICATE_SERIES')
    seen.add(net.address.toLowerCase())
    if (net.chainId !== 31337) {
      const entry = seriesBySlug(slug)
      check(
        entry &&
          isAddressEqual(entry.net.address, net.address) &&
          ids.every((id) => id <= entry.catalogue.length),
        'INVALID_SERIES',
      )
    }
  }
}
export function checkSender(targets: readonly Target[], address: Address) {
  check(
    !targets.some(({ net }) =>
      [net.address, net.oracle, net.signer].some((a) => isAddressEqual(a, address)),
    ),
    'UNSAFE_SIGNER',
  )
}

function targetFor(spec: string, explicit: boolean): Target {
  const found = /^([a-z][a-z0-9-]{0,47})(?::([1-9][0-9]?)(?:-([1-9][0-9]?))?)?$/.exec(spec)
  check(found && (!explicit || found[2]), 'EXPLICIT_MARKETS_REQUIRED')
  const series = seriesBySlug(found[1])
  check(series && series.net.chainId === 84538453, 'INVALID_SERIES')
  const from = Number(found[2] ?? 1)
  const end = Number(found[3] ?? found[2] ?? series.catalogue.length)
  check(from <= end && end <= series.catalogue.length, 'INVALID_MARKETS')
  const ids = Object.freeze(Array.from({ length: end - from + 1 }, (_, i) => from + i))
  return Object.freeze({ slug: series.slug, net: series.net, ids })
}

export function parseKeeperArgs(args: readonly string[], now = unix()) {
  const values = new Map<string, string>()
  const flags = new Set<string>()
  for (let i = 0; i < args.length; i++) {
    const arg = args[i]
    check(!values.has(arg) && !flags.has(arg), 'DUPLICATE_ARGUMENT')
    if (['--series', '--markets', '--scope', '--until'].includes(arg)) {
      const value = args[++i]
      check(value && !value.startsWith('-') && value.length <= 1024, 'INVALID_ARGUMENT')
      values.set(arg, value)
    } else {
      check(
        [
          '--execute-vibenet',
          '--ephemeral-faucet',
          '--key-fd3',
          '--allow-void',
          '--once',
          '--reconcile',
          '--review',
        ].includes(arg),
        'UNKNOWN_ARGUMENT',
      )
      flags.add(arg)
    }
  }
  const execute = flags.has('--execute-vibenet')
  const reconcile = flags.has('--reconcile')
  const review = flags.has('--review')
  check(!review || (!execute && !reconcile), 'READ_ONLY_FLAGS')
  const ephemeral = flags.has('--ephemeral-faucet')
  const key = flags.has('--key-fd3')
  const allowVoid = flags.has('--allow-void')
  const once = flags.has('--once')
  const until = values.get('--until')
  const scope = values.get('--scope')
  const series = values.get('--series')
  const markets = values.get('--markets')
  check(!scope || (!series && !markets), 'AMBIGUOUS_SCOPE')
  if (series) check(/^[a-z][a-z0-9-]{0,47}$/.test(series), 'INVALID_SERIES')
  if (markets) check(/^[1-9]\d?(?:-[1-9]\d?)?$/.test(markets), 'INVALID_MARKETS')
  check(!execute || (!reconcile && ephemeral !== key && once !== !!until), 'EXECUTION_FLAGS')
  check(execute || (!ephemeral && !key && !allowVoid && !once && !until), 'READ_ONLY_FLAGS')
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
  const specs = scope ? scope.split(',') : [(series || 'v3') + (markets ? ':' + markets : '')]
  const targets = Object.freeze(specs.map((spec) => targetFor(spec, execute || !!scope)))
  checkTargets(targets)
  return Object.freeze({ targets, execute, ephemeral, reconcile, review, once, allowVoid, deadline })
}
