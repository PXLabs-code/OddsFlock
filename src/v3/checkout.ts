// Browser only. Every signing boundary is an explicit click after a simulation.
import { isAddressEqual, isHash, zeroHash, numberToHex, type Address, type Hash } from 'viem'
import { assertSigner, type Provider, type Session } from '../web3/client'
import { publicV3, requireV3 } from './config'
import { verifyV3Intent } from './intent'
import { preflightV3 } from './reader'
import { inspectV3Receipt, verifyV3Receipt } from './receipt'
import { ServiceError, isRecord } from '../agents/protocol'
import type { V3Intent, V3Plan, V3Receipt, V3Market, V3Evidence } from './types'
import { freezeSettlement, checkReview } from './settlement'
import { createV3Client } from '../../packages/agent-client/v3'

export const apiV3 = () => createV3Client({ origin: window.location.origin })
export type Ticket = {
  intent: V3Intent
  plan: V3Plan
  session: Session
  expires: number
  market: Readonly<V3Market>
  settlement: ReturnType<typeof freezeSettlement>
}
export type Entry = {
  id: string
  time: number
  intent: V3Intent
  plan: V3Plan
  hash?: Hash
  status: 'unknown' | 'pending' | 'confirmed' | 'failed' | 'dismissed'
}
export const unresolved = (e: Entry) => e.status === 'unknown' || e.status === 'pending'
const storageKey = (from: string) =>
  'px:v3:' + publicV3.chainId + ':' + publicV3.address + ':' + from.toLowerCase()
const fail = (code: string): never => {
  throw new ServiceError(code, 'Check the local activity log and your wallet before continuing.', 409)
}
function requireLive(ticket: Pick<Ticket, 'intent' | 'session' | 'expires'>) {
  if (ticket.expires <= Date.now()) fail('STALE_QUOTE')
  const { session, intent } = ticket
  if (session.chainId !== publicV3.chainId || !isAddressEqual(intent.from as Address, session.address))
    fail('WRONG_NETWORK')
}
export async function previewV3(
  intent: V3Intent,
  session: Session,
  current: V3Market,
  evidence?: V3Evidence,
): Promise<Ticket> {
  const input = Object.freeze({ ...intent })
  const market = Object.freeze({ ...current })
  requireV3(!('marketId' in input) || input.marketId === market.marketId, 'UNVERIFIED_MARKET')
  const settlement = freezeSettlement(input, market, evidence)
  const start = Date.now()
  requireLive({ intent: input, session, expires: session.expiresAt })
  const plan = await apiV3().prepare(input)
  verifyV3Intent(input, plan)
  const expires = Math.min(
    start + 40_000,
    (plan.deadline - 4) * 1000,
    (plan.block.time + 43) * 1000,
    session.expiresAt,
  )
  checkReview(input, market, settlement, plan.simulationResult)
  const ticket = { intent: input, plan, session: { ...session }, expires, market, settlement }
  requireLive(ticket)
  return ticket
}
export function entries(from: Address): Entry[] {
  try {
    const data = localStorage.getItem(storageKey(from))
    const rows: unknown = data === null ? [] : JSON.parse(data)
    if (!Array.isArray(rows) || rows.length > 120) throw Error()
    const seen = new Set<string>()
    for (const row of rows) {
      if (
        !isRecord(row) ||
        typeof row.id !== 'string' ||
        seen.has(row.id) ||
        !Number.isSafeInteger(row.time) ||
        typeof row.status !== 'string' ||
        !['unknown', 'pending', 'confirmed', 'failed', 'dismissed'].includes(row.status) ||
        (row.hash !== undefined && (typeof row.hash !== 'string' || !isHash(row.hash))) ||
        (['pending', 'confirmed', 'failed'].includes(String(row.status)) && !row.hash)
      )
        throw Error()
      const { intent, plan } = row as Entry
      const tx = verifyV3Intent(intent, plan, publicV3, plan.block.time)
      if (!isAddressEqual(from, tx.from)) throw Error()
      seen.add(row.id)
    }
    return rows as Entry[]
  } catch {
    return fail('STORAGE')
  }
}
async function locked<T>(from: Address, task: () => Promise<T>) {
  if (!navigator.locks) fail('LOCK_UNAVAILABLE')
  return navigator.locks.request(storageKey(from), { ifAvailable: true }, (held) =>
    held ? task() : fail('PENDING'),
  )
}
function replace(from: Address, item: Entry | null, old?: Entry) {
  const rows = entries(from)
  if (old && !rows.some((e) => e.id === old.id && JSON.stringify(e) === JSON.stringify(old)))
    fail('PENDING')
  if (item?.hash && rows.some((e) => e.id !== item.id && e.hash === item.hash)) fail('RECEIPT_MISMATCH')
  const result = rows.filter((r) => r.id !== old?.id)
  if (item) result.unshift(item)
  const saved = JSON.stringify(result.slice(0, 120))
  try {
    localStorage.setItem(storageKey(from), saved)
    if (localStorage.getItem(storageKey(from)) !== saved) throw Error()
  } catch {
    fail('STORAGE')
  }
  window.dispatchEvent(new Event('px:v3:activity'))
}
export async function requestV3(
  provider: Provider,
  ticket: Ticket,
  valid: () => boolean,
  prompted: () => void,
) {
  const { intent, plan, session } = ticket,
    from = session.address
  const { reply, entry } = await locked(from, async () => {
    requireLive(ticket)
    if (entries(from).some(unresolved)) fail('PENDING')
    const { transaction, gasWei, market } = await preflightV3(intent, plan)
    checkReview(intent, market, ticket.settlement, plan.simulationResult)
    requireV3(gasWei <= 5_000_000_000_000_000n, 'GAS_CHANGED')
    await assertSigner(provider, session)
    requireLive(ticket)
    const tx = verifyV3Intent(intent, plan)
    requireV3(transaction.data === tx.data && tx.value === '0x0')
    if (!valid()) fail('SESSION_CHANGED')
    const entry: Entry = { id: crypto.randomUUID(), time: Date.now(), status: 'unknown', intent, plan }
    replace(from, entry)
    if (!valid()) {
      replace(from, null, entry)
      fail('SESSION_CHANGED')
    }
    const reply = (async () => {
      try {
        return {
          value: await provider.request({
            method: 'eth_sendTransaction',
            params: [
              {
                from: tx.from,
                to: publicV3.address,
                chainId: numberToHex(publicV3.chainId),
                data: tx.data,
                value: '0x0',
              },
            ],
          }),
        }
      } catch (error) {
        return { rejected: isRecord(error) && error.code === 4001 }
      }
    })()
    prompted()
    return { reply, entry }
  })
  const response = await reply
  if ('rejected' in response && response.rejected) {
    await locked(from, async () => replace(from, null, entry))
    return fail('REJECTED')
  }
  const hash = 'value' in response ? response.value : null
  if (typeof hash !== 'string' || !isHash(hash) || hash === zeroHash) return fail('PENDING')
  const record: Entry = { ...entry, hash: hash.toLowerCase() as Hash, status: 'pending' }
  try {
    await locked(from, async () => replace(from, record, entry))
    return { record, saved: true }
  } catch {
    return { record, saved: false }
  }
}
/** Direct RPC verification, independent of the service that prepared this action. */
export async function reconcileV3(row: Entry, hash: Hash): Promise<V3Receipt> {
  if (!unresolved(row) || !isHash(hash) || hash === zeroHash) return fail('RECEIPT_MISMATCH')
  const from = row.plan.transaction.from
  const found = await inspectV3Receipt(hash)
  if (
    (row.hash && row.hash !== hash && found.status !== 'confirmed') ||
    BigInt(found.inclusion.height) <= BigInt(row.plan.block.height) ||
    found.inclusion.time < row.plan.block.time ||
    found.inputHash !== row.plan.inputHash ||
    !isAddressEqual(found.from, from) ||
    found.action !== row.intent.action
  )
    return fail('RECEIPT_MISMATCH')
  if (found.status === 'confirmed') verifyV3Receipt(row.intent, row.plan, found, hash)
  if (BigInt(found.confirmations) < 2n) return fail('RECEIPT_PENDING')
  await locked(from, async () => replace(from, { ...row, status: found.status, hash }, row))
  return found
}
export async function dismissV3(row: Entry) {
  // Only an explicit user override can clear an ambiguous operation. It never resubmits.
  if (!unresolved(row) || Date.now() < row.time + 120000) return fail('PENDING')
  const from = row.plan.transaction.from
  await locked(from, async () => replace(from, { ...row, status: 'dismissed' }, row))
}
