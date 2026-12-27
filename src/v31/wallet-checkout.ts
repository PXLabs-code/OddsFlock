// Browser-only signing boundary. The independent delegate SDK has no wallet access.
import {
  getAddress,
  isAddressEqual,
  isHash,
  keccak256,
  numberToHex,
  stringToHex,
  zeroHash,
  type Hash,
} from 'viem'
import { ServiceError, isRecord } from '../agents/protocol'
import { assertSigner, type Provider, type Session } from '../web3/client'
import { requestWalletAction } from '../web3/wallet-action'
import { walletBlocked } from '../web3/wallet-policy'
import { requireV3 as check, type V3Network } from '../v3/config'
import { amount } from '../v3/intent'
import { address, fields, resolve } from './delegate/guards'
import { verifyPlan } from './delegate/intent'
import { createDelegateClient } from './delegate/client'
import type { DelegateIntent, DelegatePlan, DelegateReceipt } from './delegate/types'

export type DelegateEntry = {
  id: string
  time: number
  intent: DelegateIntent
  plan: DelegatePlan
  status: 'unknown' | 'pending' | 'confirmed' | 'failed' | 'dismissed'
  hash?: Hash
  receipt?: DelegateReceipt
}
export const delegateUnresolved = (row: DelegateEntry) =>
  row.status === 'pending' || row.status === 'unknown'
const activity = 'px:v31:delegate:activity'
const maxRows = 64
const minConfirmations = 2n
const fail = (code: string): never => {
  throw new ServiceError(code, 'Check the wallet and delegate activity log before continuing.', 409)
}
function scope(slug: string, from: string) {
  const net = resolve(slug)
  const account = address(from)
  const key = ['px', 'v31', 'delegate', net.chainId, slug, net.address, account].join(':')
  return { net, slug, account, key }
}
type Scope = ReturnType<typeof scope>
function canonicalHash(h: unknown): h is Hash {
  return typeof h === 'string' && isHash(h) && h !== zeroHash && h === h.toLowerCase()
}
function checkReceipt(net: V3Network, row: DelegateEntry) {
  const { receipt: r, plan, intent } = row
  check(
    r &&
      r.status === row.status &&
      r.hash === row.hash &&
      r.slug === plan.slug &&
      r.chainId === net.chainId &&
      r.markets === net.address &&
      r.action === intent.action &&
      r.inputHash === plan.inputHash &&
      r.from === plan.transaction.from,
  )
  check(
    amount(r.confirmations) >= minConfirmations &&
      amount(r.inclusion.height) > amount(plan.block.height) &&
      canonicalHash(r.inclusion.hash) &&
      Number.isSafeInteger(r.inclusion.time) &&
      r.inclusion.time >= plan.block.time &&
      r.inclusion.time <= Date.now() / 1000 + 10,
  )
  amount(r.gasPaidWei)
  if (intent.action === 'deploy') {
    if (r.status === 'confirmed') {
      const wallet = address(r.wallet)
      check(wallet === r.wallet && wallet !== r.from && wallet !== net.address && wallet !== net.oracle)
    } else check(!r.wallet)
  } else check(r.wallet === address(intent.wallet))
  if (r.status === 'failed') check(r.amountMicro === undefined)
  else if ('side' in intent) {
    const total = amount(r.amountMicro)
    check(
      total > 0n &&
        r.inclusion.time <= plan.deadline &&
        (intent.action === 'buy'
          ? total <= amount(intent.limitMicro)
          : total >= amount(intent.limitMicro)),
    )
  } else check(r.amountMicro === plan.amountMicro)
}

function validateRows(s: Scope, rows: DelegateEntry[]) {
  check(Array.isArray(rows) && rows.length <= maxRows)
  const ids = new Set<string>(),
    hashes = new Set<Hash>()
  let unsettled = 0,
    created = 0
  for (const row of rows) {
    const { id, time, intent, plan, status, hash, receipt } = row
    const settled = status === 'confirmed' || status === 'failed'
    const hashed = settled || status === 'pending'
    fields(row, [
      'id',
      'time',
      'intent',
      'plan',
      'status',
      ...(hashed ? ['hash'] : []),
      ...(settled ? ['receipt'] : []),
    ])
    check(
      typeof id === 'string' &&
        /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(id) &&
        !ids.has(id),
    )
    ids.add(id)
    check(
      Number.isSafeInteger(time) && time >= (plan.block.time - 5) * 1000 && time < plan.expiresAt * 1000,
    )
    check(settled || delegateUnresolved(row) || status === 'dismissed')
    const tx = verifyPlan(s.net, s.slug, intent, plan, true)
    check(tx.from === s.account)
    if (hashed) {
      check(canonicalHash(hash) && !hashes.has(hash))
      hashes.add(hash)
    }
    if (settled) checkReceipt(s.net, row)
    else check(!receipt)
    if (delegateUnresolved(row)) ++unsettled
    if (status === 'confirmed' && intent.action === 'deploy') ++created
  }
  check(unsettled <= 1 && created <= 1)
}

// The checksum catches edits and truncated writes, not a compromised origin.
// Always verify an independent RPC receipt before accepting a new confirmation.
const checksum = (s: Scope, rows: DelegateEntry[]) =>
  keccak256(stringToHex(JSON.stringify([s.key, rows])))
function read(s: Scope): DelegateEntry[] {
  try {
    const raw = localStorage.getItem(s.key)
    const marker = localStorage.getItem(s.key + ':created')
    if (raw === null && marker === null) return []
    check(raw !== null && marker === '1' && raw.length <= 2_000_000)
    const data = JSON.parse(raw)
    fields(data, ['rows', 'checksum'])
    check(data.checksum === checksum(s, data.rows))
    validateRows(s, data.rows)
    return data.rows
  } catch {
    return fail('STORAGE')
  }
}
export function delegateEntries(slug: string, from: string): DelegateEntry[] {
  return read(scope(slug, from))
}

async function locked<T>(s: Scope, task: () => Promise<T>): Promise<T> {
  if (!navigator.locks) return fail('LOCK_UNAVAILABLE')
  return navigator.locks.request(s.key, { ifAvailable: true }, (lock) =>
    lock ? task() : fail('PENDING'),
  )
}
function same(a: unknown, b: unknown) {
  return JSON.stringify(a) === JSON.stringify(b)
}
function requireStored(s: Scope, row: DelegateEntry) {
  const saved = read(s).find((item) => item.id === row.id)
  if (!saved || !same(row, saved)) return fail('PENDING')
  return saved
}
function replace(s: Scope, row: DelegateEntry | null, prior?: DelegateEntry) {
  const current = read(s)
  if (prior && !current.some((item) => same(item, prior))) fail('PENDING')
  if (row?.hash && current.some((item) => item.id !== row.id && item.hash === row.hash))
    fail('RECEIPT_MISMATCH')
  const rows = current.filter((item) => item.id !== prior?.id)
  if (row) rows.unshift(row)
  // Never age out a confirmed deployment. A failed creation permits a fresh review.
  if (rows.length > maxRows) {
    const index = rows.findLastIndex(
      (item) =>
        !delegateUnresolved(item) && !(item.status === 'confirmed' && item.intent.action === 'deploy'),
    )
    if (index < 1) fail('STORAGE')
    rows.splice(index, 1)
  }
  validateRows(s, rows)
  const body = JSON.stringify({ rows, checksum: checksum(s, rows) })
  if (body.length > 2_000_000) fail('STORAGE')
  try {
    // Write the large value first. A quota failure must leave the old entry intact.
    const first = localStorage.getItem(s.key + ':created') === null
    localStorage.setItem(s.key, body)
    if (first) {
      try {
        localStorage.setItem(s.key + ':created', '1')
      } catch {
        if (localStorage.getItem(s.key) === body) localStorage.removeItem(s.key)
        throw Error()
      }
    }
    if (localStorage.getItem(s.key) !== body || localStorage.getItem(s.key + ':created') !== '1')
      throw Error()
  } catch {
    fail('STORAGE')
  }
  window.dispatchEvent(new Event(activity))
}

function allow(s: Scope, intent: DelegateIntent, plan: DelegatePlan) {
  for (const row of read(s)) {
    if (delegateUnresolved(row)) fail('PENDING')
    if (intent.action === 'deploy' && row.intent.action === 'deploy' && row.status === 'confirmed')
      fail('ALREADY_DEPLOYED')
    if (row.receipt && amount(row.receipt.inclusion.height) > amount(plan.block.height))
      fail('STALE_QUOTE')
    if (row.status === 'failed') continue
    if (
      row.plan.inputHash === plan.inputHash &&
      row.plan.block.hash === plan.block.hash &&
      row.plan.transaction.to === plan.transaction.to
    )
      fail('ALREADY_SUBMITTED')
  }
}

export async function requestDelegate(
  slug: string,
  provider: Provider,
  session: Session,
  intent: DelegateIntent,
  plan: DelegatePlan,
  valid: () => boolean,
  prompted: () => void,
): Promise<{ record: DelegateEntry; saved: boolean }> {
  const signer = structuredClone(session),
    p = structuredClone(intent),
    review = structuredClone(plan)
  const s = scope(slug, signer.address)
  const verify = () => verifyPlan(s.net, slug, p, review)
  function live() {
    if (signer.chainId !== s.net.chainId || !isAddressEqual(p.from, signer.address)) fail('WRONG_NETWORK')
    if (walletBlocked() || valid() !== true || signer.expiresAt <= Date.now()) fail('SESSION_CHANGED')
    if (review.expiresAt * 1000 <= Date.now()) fail('STALE_QUOTE')
  }
  verify()
  const { reply, entry } = await locked(s, async () => {
    live()
    allow(s, p, review)
    // Sender, login and market state may change independently while a tab is open.
    await assertSigner(provider, signer)
    live()
    const checked = await createDelegateClient(slug).preflight(p, review)
    await assertSigner(provider, signer)
    live()
    const tx = verify()
    check(
      same(tx, checked) &&
        tx.from === s.account &&
        tx.chainId === 84538453 &&
        tx.value === '0x0' &&
        tx.to === (p.action === 'deploy' ? undefined : getAddress(p.wallet)),
      'TRANSACTION_MISMATCH',
    )
    allow(s, p, review)
    const entry: DelegateEntry = {
      id: crypto.randomUUID(),
      time: Date.now(),
      intent: p,
      plan: review,
      status: 'unknown',
    }
    replace(s, entry)
    try {
      // Storage listeners can invalidate a review synchronously.
      live()
      requireStored(s, entry)
    } catch (e) {
      replace(s, null, entry)
      throw e
    }
    const reply = (async () => {
      try {
        return {
          value: await requestWalletAction(provider, {
            method: 'eth_sendTransaction',
            params: [
              {
                chainId: numberToHex(tx.chainId),
                from: tx.from,
                ...(tx.to ? { to: tx.to } : {}),
                data: tx.data,
                value: '0x0',
              },
            ],
          }),
        }
      } catch (e) {
        return { rejected: isRecord(e) && e.code === 4001 }
      }
    })()
    // A failing UI callback must never discard an in-flight wallet response.
    try {
      prompted()
    } catch {}
    return { reply, entry }
  })
  // A stalled wallet must not hold a cross-tab lock. The unknown record is
  // written before prompting and only a matching entry can be changed.
  const response = await reply
  if ('rejected' in response && response.rejected) {
    await locked(s, async () => replace(s, null, entry))
    return fail('REJECTED')
  }
  const hash =
    'value' in response && typeof response.value === 'string' ? response.value.toLowerCase() : null
  if (!canonicalHash(hash)) return fail('PENDING')
  const record: DelegateEntry = { ...entry, status: 'pending', hash }
  try {
    await locked(s, async () => replace(s, record, entry))
    return { record, saved: true }
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'RECEIPT_MISMATCH') throw error
    return { record, saved: false }
  }
}

export async function reconcileDelegate(
  slug: string,
  record: DelegateEntry,
  hash: Hash,
): Promise<DelegateReceipt> {
  const row = structuredClone(record)
  const s = scope(slug, row.intent.from)
  const given = typeof hash === 'string' ? hash.toLowerCase() : ''
  if (!delegateUnresolved(row) || !canonicalHash(given)) return fail('RECEIPT_MISMATCH')
  const stored = read(s).find((item) => item.id === row.id)
  if (!stored || !delegateUnresolved(stored)) return fail('PENDING')
  // A quota failure after the prompt can leave only the original unknown row.
  if (
    !same(row, stored) &&
    !(
      stored.status === 'unknown' &&
      row.hash === given &&
      same(row, { ...stored, status: 'pending', hash: given })
    )
  )
    return fail('PENDING')
  const receipt = await createDelegateClient(slug).receipt(stored.intent, stored.plan, given)
  // A wallet speed-up may change the hash. A different failed transaction
  // cannot clear the original pending request. Successful replacements also
  // have to match the original sender, target, input, amount and complete logs.
  if (stored.hash && stored.hash !== given && receipt.status !== 'confirmed')
    return fail('RECEIPT_MISMATCH')
  if (amount(receipt.confirmations) < minConfirmations) return fail('RECEIPT_PENDING')
  const next: DelegateEntry = { ...stored, hash: given, status: receipt.status, receipt }
  checkReceipt(s.net, next)
  await locked(s, async () => replace(s, next, stored))
  return receipt
}

export async function dismissDelegate(slug: string, record: DelegateEntry): Promise<void> {
  const row = structuredClone(record)
  const s = scope(slug, row.intent.from)
  if (row.status !== 'unknown' || Date.now() < row.time + 120000) return fail('PENDING')
  await locked(s, async () => replace(s, { ...row, status: 'dismissed' }, row))
}
