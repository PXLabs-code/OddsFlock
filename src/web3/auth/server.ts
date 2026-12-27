import { bytesToHex, getAddress, isAddress, verifyMessage } from 'viem/utils'
import { createSiweMessage, generateSiweNonce } from 'viem/siwe'
import type { Hex } from 'viem'
import { allowedChain } from '../networks'
import { WalletStore, type Challenge, type WalletDatabase, type WalletSession } from './store'

const CHALLENGE_SECONDS = 5 * 60
const SESSION_SECONDS = 8 * 60 * 60
const BODY_LIMIT = 4096

function respond(body: object, status = 200, cookie?: string) {
  const headers = new Headers({
    'Cache-Control': 'private, no-store, max-age=0',
    'X-Content-Type-Options': 'nosniff',
    'Content-Security-Policy': "default-src 'none'; frame-ancestors 'none'",
    Vary: 'Origin, Cookie',
  })
  if (status === 405) headers.set('Allow', 'POST')
  if (status === 429) headers.set('Retry-After', '60')
  if (cookie) headers.set('Set-Cookie', cookie)
  return Response.json(body, { status, headers })
}

export const unavailable = () => respond({ error: 'unavailable' }, 503)
export const forbidden = () => respond({ error: 'origin' }, 403)
const invalid = (status = 400) => respond({ error: 'invalid' }, status)
const expired = () => respond({ error: 'expired' }, 401)
const changedSession = () => respond({ error: 'changedSession' }, 409)
const rateLimited = () => respond({ error: 'rate' }, 429)

async function digest(value: string) {
  return bytesToHex(
    new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value))),
  )
}

function token() {
  return bytesToHex(crypto.getRandomValues(new Uint8Array(32))).slice(2)
}

function cookieName(url: URL) {
  return url.protocol === 'https:' ? '__Host-px-wallet' : 'px-wallet-local-' + (url.port || '80')
}

function cookie(url: URL, value: string, seconds: number) {
  const secure = url.protocol === 'https:' ? '; Secure' : ''
  return `${cookieName(url)}=${value}; Path=/; Max-Age=${seconds}; HttpOnly; SameSite=Strict${secure}`
}

async function cookieDigest(headers: Headers, url: URL) {
  const prefix = cookieName(url) + '='
  const found = (headers.get('cookie') || '')
    .split(';')
    .map((v) => v.trim())
    .filter((v) => v.startsWith(prefix))
  if (found.length !== 1) return null
  const candidate = found[0].slice(prefix.length)
  return /^[0-9a-f]{64}$/.test(candidate) ? digest(candidate) : null
}

async function readBody(request: Request): Promise<Record<string, unknown> | Response> {
  if (!/^application\/json(?:\s*;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? ''))
    return invalid(415)
  if (!request.body) return invalid()
  if (Number(request.headers.get('content-length')) > BODY_LIMIT) return invalid(413)
  const reader = request.body.getReader()
  try {
    const bytes = new Uint8Array(BODY_LIMIT)
    let n = 0
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      if (n + value.length > BODY_LIMIT) {
        void reader.cancel().catch(() => {})
        return invalid(413)
      }
      bytes.set(value, n)
      n += value.length
    }
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, n)))
    return body && typeof body === 'object' && !Array.isArray(body) ? body : invalid()
  } catch {
    return invalid()
  } finally {
    reader.releaseLock()
  }
}

// Reconstruct byte-for-byte from server data. Never trust a domain, chain ID,
// address, statement, nonce or timestamp supplied in the signed text.
function siwe(url: URL, challenge: Challenge) {
  const { address, chainId, nonce, issuedAt, expiresAt } = challenge
  return createSiweMessage({
    address,
    chainId,
    domain: url.host,
    scheme: url.protocol === 'https:' ? undefined : 'http',
    uri: url.origin + '/',
    version: '1',
    nonce,
    issuedAt: new Date(issuedAt),
    expirationTime: new Date(expiresAt),
    statement: 'Sign in to OddsFlock for testnet use only. No transaction or token approval.',
  })
}

// The browser can replace a shared cookie while another tab still renders
// the previous account. These public fields are a precondition, never credentials.
function matches(session: WalletSession, expected: unknown) {
  if (!expected || typeof expected !== 'object' || Array.isArray(expected)) return false
  const value = expected as Record<string, unknown>
  return (
    Object.keys(value).length === 3 &&
    value.address === session.address &&
    value.chainId === session.chainId &&
    value.expiresAt === session.expiresAt
  )
}

async function handle(
  request: Request,
  url: URL,
  store: WalletStore,
  peer: string,
  clock: () => number,
  readOnly: boolean,
) {
  if (request.method !== 'POST') return invalid(405)
  const headers = request.headers
  const site = headers.get('sec-fetch-site')
  const host = headers.get('host')
  if (
    headers.get('origin') !== url.origin ||
    (site && site !== 'same-origin') ||
    (host && host !== url.host)
  )
    return forbidden()
  // Never accept login material or action names in URLs, including on Next.
  if (new URL(request.url).search) return invalid()
  const body = await readBody(request)
  if (body instanceof Response) return body
  // Old pages may continue to send requests after a safety stop. Fail closed
  // before taking a rate slot, consuming a challenge or rotating any cookie.
  if (readOnly && body.action !== 'session' && body.action !== 'logout')
    return respond({ error: 'readOnly' }, 403)
  const keys = Object.keys(body).length
  const current = await cookieDigest(headers, url)
  const now = clock()

  const guarded = Object.hasOwn(body, 'expected')
  if (body.action === 'logout' && !guarded) {
    if (keys !== 1) return invalid()
    if (current) await store.logout(current)
    return respond({ session: null }, 200, cookie(url, '', 0))
  }
  if (body.action === 'session' && keys === 1) {
    const session = current ? await store.read(current, now) : null
    const active = session && allowedChain(session.chainId, url.origin) ? session : null
    // Old clients check only "session" before signing. Keep it null during
    // a safety stop; a new client can still revoke the exact prior session.
    return readOnly
      ? respond({ session: null, readOnly: true, logoutSession: active })
      : respond({ session: active })
  }

  const quota = async (kind: 'challenge' | 'verify' | 'bookmarks') => {
    const minute = Math.floor(now / 60000)
    const bucket = await digest([url.origin, kind, minute, peer].join('|'))
    return store.allow(bucket, (minute + 1) * 60000, { challenge: 12, verify: 20, bookmarks: 60 }[kind])
  }
  if (
    body.action === 'logout' ||
    body.action === 'saved' ||
    body.action === 'save' ||
    body.action === 'remove'
  ) {
    const missing = guarded ? changedSession : expired
    if (!current) return missing()
    const session = await store.read(current, now)
    if (!session || !allowedChain(session.chainId, url.origin)) return missing()
    if (guarded && !matches(session, body.expected)) return changedSession()
    const fields = body.action === 'save' || body.action === 'remove' ? 2 : 1
    if (keys !== fields + Number(guarded)) return invalid()
    if (body.action === 'logout') {
      // Do not expire the browser cookie. A delayed response could otherwise
      // erase another tab's newly issued session. A revoked token is inert.
      const revoked = await store.logoutIfCurrent(current, clock(), session)
      return revoked ? respond({ session: null }) : changedSession()
    }
    let checkCap = false
    const contract = body.contract
    if (body.action !== 'saved') {
      if (
        typeof contract !== 'string' ||
        !isAddress(contract) ||
        /^0x0{40}$/i.test(contract) ||
        getAddress(contract) !== contract
      )
        return invalid()
      if (!(await quota('bookmarks'))) return rateLimited()
      if (body.action === 'save') checkCap = !(await store.save(current, clock(), contract))
      else await store.remove(current, clock(), contract)
    }
    const contracts = await store.saved(current, clock())
    if (!contracts) return missing()
    if (checkCap && !contracts.some((item) => item === contract)) return respond({ error: 'limit' }, 409)
    return respond({ contracts })
  }
  if (body.action === 'challenge' && keys === 3 + Number(guarded)) {
    const { address, chainId } = body
    if (typeof address !== 'string' || !isAddress(address) || /^0x0{40}$/i.test(address)) return invalid()
    if (typeof chainId !== 'number' || !allowedChain(chainId, url.origin))
      return respond({ error: 'chain' }, 400)
    if (!(await quota('challenge'))) return rateLimited()
    // A connection prompt may stay open while another tab signs in. Issuing
    // this challenge revokes the old cookie, so check its owner first.
    let previous: WalletSession | null | undefined
    if (guarded) {
      previous = current ? await store.read(current, clock()) : null
      // Retired networks are invisible to session reads. Replace a stale
      // credential atomically instead of making the user wait for expiry.
      const active = previous && allowedChain(previous.chainId, url.origin) ? previous : null
      if (active ? !matches(active, body.expected) : body.expected !== null) return changedSession()
    }
    const bearer = token()
    const hash = await digest(bearer)
    const issuedAt = clock()
    const challenge: Challenge = {
      address: getAddress(address),
      chainId,
      nonce: generateSiweNonce(),
      issuedAt,
      expiresAt: issuedAt + CHALLENGE_SECONDS * 1000,
    }
    const message = siwe(url, challenge)
    if (!(await store.issue(hash, current, challenge, previous))) return changedSession()
    return respond({ message }, 200, cookie(url, bearer, CHALLENGE_SECONDS))
  }
  if (body.action === 'verify' && keys === 3) {
    if (!current) return respond({ error: 'cookie' }, 401)
    const { message, signature } = body
    if (
      typeof message !== 'string' ||
      message.length > 1024 ||
      typeof signature !== 'string' ||
      !/^0x[0-9a-f]{130}$/i.test(signature)
    )
      return invalid()
    if (!(await quota('verify'))) return rateLimited()
    const challenge = await store.consume(current, clock())
    if (!challenge) return expired()
    if (!allowedChain(challenge.chainId, url.origin) || message !== siwe(url, challenge)) return invalid()
    const valid = await verifyMessage({
      address: challenge.address,
      message,
      signature: signature as Hex,
    }).catch(() => false)
    if (!valid) return respond({ error: 'signature' }, 401)
    const bearer = token()
    const hash = await digest(bearer)
    const verifiedAt = clock()
    if (verifiedAt < challenge.issuedAt || verifiedAt >= challenge.expiresAt) return expired()
    const expiresAt = await store.reserveExpiry(verifiedAt + SESSION_SECONDS * 1000)
    if (!expiresAt) return unavailable()
    const session = await store.activate(current, hash, clock(), expiresAt)
    if (!session) return expired()
    return respond({ session }, 200, cookie(url, bearer, SESSION_SECONDS))
  }
  return invalid()
}

/** Only call from a trusted adapter that pins the origin and client source. */
export async function serveWallet(
  request: Request,
  origin: URL,
  db: WalletDatabase,
  peer: string,
  clock: () => number = Date.now,
  readOnly = false,
) {
  try {
    return await handle(request, origin, new WalletStore(db, origin.origin), peer, clock, readOnly)
  } catch {
    // Do not expose signed messages, schema details, database errors or tokens.
    return unavailable()
  }
}
