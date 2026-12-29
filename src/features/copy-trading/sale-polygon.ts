// Server-only, finite, anonymous reads. No RPC URL, method, contract, height
// or calldata is accepted from a client. Only normalized public trades enter.
import type { Database } from '@/database/store'
import { canonical, hash } from '@/features/reconciliation/amount'
import { candidates, hexInt, topics, word } from '@/features/reconciliation/polygon'
import { seconds, SnapshotStore } from '@/services/cache/store'
import { json } from '@/services/polymarket/source'
import type { ScanBatch } from './scan-batch'
import { fingerprint, loadSales, saleKey, saleLifetime, saveSale, type SavedSale } from './sale-cache'
import {
  bindReceipt,
  block,
  check,
  missing,
  reconstruct,
  record,
  text,
  uint,
  validateSale,
  type InventoryProof,
  type Sale,
  type SaleTimeout,
} from './sale-evidence'

const hosts = ['https://polygon.drpc.org/', 'https://polygon-bor-rpc.publicnode.com/'] as const
const scope = 'polygon:sale'
const slot = '0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc'
// Polygon 137, finalized block 99904745. Both hosts returned identical
// bytecode and EIP-1967 implementation words. Check the actual sale block,
// not just deployment addresses. A changed implementation needs review.
const proxy = 'c5731b62fc7c36236463af8d362688e37c08823abcda35d71ad7d1220eebf578'
const runtime = {
  ctf: '984de1496ba73cea948f777d72201b9418041dce65551bff0b4d62101d2acd62',
  v2: '3e2ba43e59d19191f0d208e39b1ec16f920bdda30ebfa062330ea9fe8d8363f5',
  negV2: '49d7bc11d8ff890bb850d358f6dc36dd3ca63eac5f0cd6811b6033a2938f1646',
  manager: proxy,
  v3: proxy,
} as const
const implementations = {
  manager: {
    slot: '1f6469156e2f6a23f00655219ced89850d5b5654d7c586295519834557f6fa71',
    code: 'ed5b9bf407676271dab6750e1451078151c7247d3557bf0f7084c7d77fe04160',
  },
  v3: {
    slot: '9a9eb3e1f4c6a0e6d0f68dd6f8acb17bd9a2c1e296b56aa3a28d9fad1e76ccd9',
    code: '3d938dfc6904173eabf328a79443bb1a7dc16d1ec749509c49a18814678cee42',
  },
} as const
const proxies = ['manager', 'v3'] as const
const version = [137, hosts, runtime, implementations, slot, candidates]
const hex = (value: number) => '0x' + value.toString(16)
async function verifyCode(raw: unknown, expected: string) {
  const code = text(raw)
  check(code.length <= 65538 && /^0x(?:[0-9a-f]{2})+$/.test(code))
  const bytes = Uint8Array.from(code.slice(2).match(/../g)!, (byte) => parseInt(byte, 16))
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes))
  check(Array.from(digest, (b) => b.toString(16).padStart(2, '0')).join('') === expected)
}
type Call = [string, unknown[]]
type Observation = { proof: InventoryProof; expires?: number }
type Budget = {
  deadline: number
  retry: number
  remaining: number
  active: Set<Promise<void>>
  jobs: Map<string, Promise<Observation>>
}
class PairTimeout extends Error {
  constructor(readonly details: SaleTimeout) {
    super('TIMEOUT')
  }
}
function deliver({ proof, expires }: Observation) {
  if (proof.kind !== 'POLYGON') return proof
  const now = seconds()
  // A second plan may join after the recheck. Do not let it renew the
  // original checkpoint or borrow a result that expired while waiting.
  if (now < proof.observedAt || now >= (expires ?? proof.observedAt + saleLifetime))
    return missing('INVALID')
  return { ...proof }
}
function failure(error: unknown, budget: Budget): InventoryProof {
  if (budget.retry > seconds()) return missing('COOLDOWN')
  if (error instanceof PairTimeout)
    return { kind: 'UNOBSERVED', reason: 'TIMEOUT', timeout: error.details }
  if (error instanceof Error) {
    if (error.name === 'TimeoutError') return missing('TIMEOUT')
    if (error instanceof TypeError || error.message === 'POLYMARKET_UNAVAILABLE')
      return missing('UNAVAILABLE')
    const reason = error.message
    if (
      reason === 'UNFINALIZED' ||
      reason === 'UNAVAILABLE' ||
      reason === 'BUDGET' ||
      reason === 'COOLDOWN'
    )
      return missing(reason)
  }
  return missing('INVALID')
}
const byBatch = new WeakMap<ScanBatch, Budget>()
const timedOut = Symbol('RPC_TIMEOUT')

// A node can stall after headers. Keep both the fetch signal and a bounded
// wait for body decoding, even if cancellation rejects with AbortError.
async function bounded<T>(signal: AbortSignal, end: number, read: () => Promise<T>) {
  let abort!: () => void
  const timeout = new Promise<never>((_, reject) => {
    abort = () => reject(timedOut)
  })
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw timedOut
    const result = await Promise.race([read(), timeout])
    if (signal.aborted || Date.now() >= end) throw timedOut
    return result
  } catch (error) {
    if (signal.aborted || (error instanceof Error && error.name === 'TimeoutError')) throw timedOut
    throw error
  } finally {
    signal.removeEventListener('abort', abort)
  }
}

// The Worker also needs connections for other sources and D1. Do not let
// six distinct rechecks open twelve concurrent requests in the same group.
// Waiting consumes the same original deadline and never restarts it.
async function pair(budget: Budget, stage: SaleTimeout['stage'], calls: Call[]) {
  while (budget.active.size >= 2) await Promise.race(budget.active)
  let release!: () => void
  const slot = new Promise<void>((resolve) => {
    release = resolve
  })
  budget.active.add(slot)
  try {
    return await requestPair(budget, stage, calls)
  } finally {
    budget.active.delete(slot)
    release()
  }
}
async function requestPair(budget: Budget, stage: SaleTimeout['stage'], calls: Call[]) {
  const start = Date.now()
  const limitMs = Math.min(2700, budget.deadline - start)
  check(calls.length <= 10 && limitMs > 0, 'BUDGET')
  check(budget.retry <= seconds(), 'COOLDOWN')
  const body = JSON.stringify(
    calls.map(([method, params], id) => ({ jsonrpc: '2.0', id, method, params })),
  )
  const signal = AbortSignal.timeout(limitMs)
  const replies = await Promise.allSettled(
    hosts.map((url) =>
      bounded(signal, start + limitMs, async () => {
        const response = await fetch(url, {
          method: 'POST',
          body,
          headers: { 'content-type': 'application/json', 'accept-encoding': 'identity' },
          credentials: 'omit',
          cache: 'no-store',
          // Older Workers reject "error". The bounded reader rejects every 3xx.
          redirect: 'manual',
          signal,
        })
        if (response.status === 429 || response.status === 503) {
          const retry = response.headers.get('retry-after') ?? ''
          const at = /^\d+$/.test(retry)
            ? Math.ceil(Date.now() / 1000) + Number(retry)
            : Math.ceil(Date.parse(retry) / 1000)
          budget.retry = Math.max(
            budget.retry,
            Number.isSafeInteger(at) && at > seconds() ? at : seconds() + 60,
          )
        }
        const { payload } = await json(response, 1_048_576)
        check(Array.isArray(payload) && payload.length === calls.length)
        const seen = new Set<number>(),
          result: unknown[] = []
        for (const raw of payload) {
          const r = record(raw)
          const id = r.id
          check(
            typeof id === 'number' &&
              Number.isInteger(id) &&
              id >= 0 &&
              id < calls.length &&
              !seen.has(id) &&
              r.jsonrpc === '2.0',
          )
          seen.add(id)
          if (r.error) {
            const code = record(r.error).code
            if (code === 429 || code === -32005) budget.retry = Math.max(budget.retry, seconds() + 60)
            throw Error('UNAVAILABLE')
          }
          check(!('error' in r) && r.result != null, 'UNAVAILABLE')
          result[id] = r.result
        }
        return result
      }),
    ),
  )
  check(budget.retry <= seconds(), 'COOLDOWN')
  const [drpc, publicNode] = replies.map((r) => r.status === 'rejected' && r.reason === timedOut)
  if (drpc || publicNode)
    throw new PairTimeout({
      stage,
      node: drpc ? (publicNode ? 'BOTH' : 'DRPC') : 'PUBLICNODE',
      elapsedMs: Math.max(0, Date.now() - start),
      limitMs,
    })
  return replies.map((r) => {
    if (r.status === 'rejected') throw r.reason
    return r.value
  })
}

async function prove(budget: Budget, wallet: string, sale: Sale): Promise<SavedSale> {
  const first = await pair(budget, 'RECEIPT', [
    ['eth_chainId', []],
    ['eth_getBlockByNumber', ['finalized', false]],
    ['eth_getTransactionReceipt', [sale.hash]],
  ])
  const heads = first.map(([chain, final, receipt]) => {
    check(hexInt(text(chain)) === 137)
    const head = block(final),
      bound = bindReceipt(wallet, sale, receipt)
    check(bound.height < head.number && sale.at < head.at, 'UNFINALIZED')
    check(
      head.at <= seconds() + 15 &&
        head.id !== bound.id &&
        (bound.height + 1 !== head.number || head.parent === bound.id),
    )
    return { head, bound }
  })
  const { bound } = heads[0]
  check(canonical(bound) === canonical(heads[1].bound))
  if (heads[0].head.number === heads[1].head.number)
    check(canonical(heads[0].head) === canonical(heads[1].head))
  const tag = hex(bound.height),
    previous = hex(bound.height - 1)
  const who = wallet.slice(2).padStart(64, '0')
  const data = '0x00fdd58e' + who + word(BigInt(sale.token))
  const ids = [topics.single, topics.batch]
  const logs = (filter: unknown[]): Call => [
    'eth_getLogs',
    [{ fromBlock: tag, toBlock: tag, topics: [ids, null, ...filter] }],
  ]
  const managed = bound.issuer === 'manager'
  const issuers = [candidates[bound.issuer], managed ? candidates.ctf : candidates.manager]
  const second = await pair(budget, 'BALANCES', [
    ['eth_getBlockByNumber', [tag, false]],
    ['eth_getBlockByNumber', [previous, false]],
    logs(['0x' + who]),
    logs([null, '0x' + who]),
    ...issuers.flatMap((to) => [previous, tag].map((at): Call => ['eth_call', [{ to, data }, at]])),
    ...(managed ? proxies.map((k): Call => ['eth_getStorageAt', [candidates[k], slot, tag]]) : []),
  ])
  const [a, b] = second.map((rows) => reconstruct(wallet, sale, bound, rows))
  check(canonical(a) === canonical(b))
  const calls: Call[] = [
    ['eth_getBlockByNumber', [tag, false]],
    ['eth_call', [{ to: candidates.pUSD, data: '0x313ce567' }, tag]],
  ]
  const pins: string[] = []
  for (const k of [bound.issuer, bound.venue])
    for (const at of [previous, tag]) {
      calls.push(['eth_getCode', [candidates[k], at]])
      pins.push(runtime[k])
    }
  if (managed) {
    for (const [i, k] of proxies.entries()) {
      const value = text(second[0][8 + i])
      check(value === second[1][8 + i] && /^0x0{24}[0-9a-f]{40}$/.test(value))
      await verifyCode(value, implementations[k].slot)
      calls.push(['eth_getCode', ['0x' + value.slice(-40), tag]])
      pins.push(implementations[k].code)
    }
    for (const k of proxies) calls.push(['eth_getStorageAt', [candidates[k], slot, previous]])
  }
  const third = await pair(budget, 'CODE', calls)
  for (const rows of third) {
    check(canonical(block(rows[0])) === canonical(block(second[0][0])) && uint(rows[1]) === 6n)
    if (managed) check(rows[8] === second[0][8] && rows[9] === second[0][9])
    for (const [i, pin] of pins.entries()) await verifyCode(rows[i + 2], pin)
  }
  const observedAt = seconds()
  check(sale.at <= observedAt)
  const proof: SavedSale['proof'] = {
    kind: 'POLYGON',
    issuer: bound.issuer,
    block: bound.height,
    blockAt: sale.at,
    txIndex: bound.txIndex,
    orderIndex: bound.orderIndex,
    finalized: Math.min(...heads.map((h) => h.head.number)),
    observedAt,
    witnesses: 2,
    sourceBefore: a.sourceBefore,
    sourceShares: sale.size,
    blockAfter: a.blockAfter,
    digest: await fingerprint([
      version,
      wallet,
      sale,
      bound,
      a,
      pins,
      heads.map((h) => h.head),
      observedAt,
    ]),
  }
  return { proof, anchor: await fingerprint([block(second[0][0]), bound]) }
}

// A verified receipt and state belong to an immutable block, not its height.
// Re-read both canonical headers, finality and complete receipts on every
// reuse. Any reorg, removal, changed log or failed read keeps the sale blocked.
type Recheck = { key: string; sale: Sale; saved: SavedSale }
async function confirm(budget: Budget, wallet: string, items: Recheck[]) {
  const rows = await pair(budget, 'RECHECK', [
    ['eth_chainId', []],
    ['eth_getBlockByNumber', ['finalized', false]],
    ...items.flatMap(({ sale, saved }): Call[] => [
      ['eth_getBlockByNumber', [hex(saved.proof.block), false]],
      ['eth_getTransactionReceipt', [sale.hash]],
    ]),
  ])
  const heads = rows.map(([chain, final]) => {
    check(hexInt(text(chain)) === 137)
    const head = block(final)
    check(head.at <= seconds() + 15)
    return head
  })
  if (heads[0].number === heads[1].number) check(canonical(heads[0]) === canonical(heads[1]))
  const finalized = Math.min(...heads.map((h) => h.number))
  return Promise.all(
    items.map(async ({ sale, saved }, i) => {
      const previous = saved.proof
      check(finalized >= previous.finalized, 'UNFINALIZED')
      for (const [index, reply] of rows.entries()) {
        const raw = reply[2 + i * 2],
          current = block(raw),
          head = heads[index]
        const bound = bindReceipt(wallet, sale, reply[3 + i * 2])
        const txs = record(raw).transactions
        check(
          current.number === previous.block &&
            current.id === bound.id &&
            current.at === sale.at &&
            head.at > current.at &&
            head.id !== current.id &&
            (head.number !== current.number + 1 || head.parent === current.id) &&
            bound.height === current.number &&
            bound.txIndex === previous.txIndex &&
            bound.orderIndex === previous.orderIndex &&
            bound.issuer === previous.issuer &&
            Array.isArray(txs) &&
            txs.length <= 4096 &&
            txs[bound.txIndex] === sale.hash &&
            new Set(txs.map(hash)).size === txs.length &&
            (await fingerprint([current, bound])) === saved.anchor,
        )
      }
      const observedAt = seconds(),
        expires = previous.observedAt + saleLifetime
      check(observedAt >= previous.observedAt && observedAt < expires)
      return {
        expires,
        proof: {
          ...previous,
          finalized,
          observedAt,
          digest: await fingerprint([previous.digest, saved.anchor, heads, observedAt]),
        },
      }
    }),
  )
}
function projection(fill: Sale): Sale {
  const { hash, at, side, size, price, token, condition } = fill
  return { hash, at, side, size, price, token, condition }
}
export const checkpointKey = (wallet: string, fill: Sale) => saleKey(version, wallet, projection(fill))

// Six pairs of HTTP requests per scheduler batch. A full proof costs three;
// up to four cached anchors can be rechecked together in one pair.
export function saleReader(batch?: ScanBatch, db?: Database) {
  const budget = (batch && byBatch.get(batch)) ?? {
    deadline: 0,
    retry: 0,
    remaining: 6,
    active: new Set<Promise<void>>(),
    jobs: new Map<string, Promise<Observation>>(),
  }
  if (batch) byBatch.set(batch, budget)
  const quota = new SnapshotStore(db)
  return async (wallet: string, fill: Sale, following: Sale[] = []): Promise<InventoryProof> => {
    const sale = projection(fill)
    try {
      validateSale(wallet, sale)
      const key = await checkpointKey(wallet, sale)
      const cached = budget.jobs.get(key)
      if (cached) return deliver(await cached)
      if (!budget.remaining) return missing('BUDGET')
      if (budget.retry > seconds() || (await quota.pausedUntil(scope)) > seconds())
        return missing('COOLDOWN')
      const keys = new Map([[key, sale]])
      if (db)
        for (const next of following.slice(0, 3)) {
          const item = projection(next)
          keys.set(await checkpointKey(wallet, item), item)
        }
      const prior = db ? await loadSales(db, keys) : undefined
      const joined = budget.jobs.get(key)
      if (joined) return deliver(await joined)
      budget.deadline ||= Date.now() + 6500
      if (prior?.has(key) && budget.remaining >= 1) {
        const items: Recheck[] = []
        for (const [id, entry] of keys) {
          const saved = prior.get(id)
          if (saved && !budget.jobs.has(id)) items.push({ key: id, sale: entry, saved })
        }
        budget.remaining--
        const task = confirm(budget, wallet, items)
        for (const [index, item] of items.entries())
          budget.jobs.set(
            item.key,
            task.then(
              (list) => list[index],
              (error: unknown) => ({ proof: failure(error, budget) }),
            ),
          )
        return deliver((await task)[0])
      }
      if (budget.remaining < 3) return missing('BUDGET')
      budget.remaining -= 3
      const task = prove(budget, wallet, sale)
      budget.jobs.set(key, task)
      const result = await task
      if (db) await saveSale(db, key, result)
      return deliver(result)
    } catch (error) {
      if (budget.retry > seconds()) await quota.pauseSource(scope, budget.retry)
      return failure(error, budget)
    }
  }
}
