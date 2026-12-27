import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { getAddress } from 'viem/utils'
import { parseSiweMessage, validateSiweMessage } from 'viem/siwe'
import { POST } from '../src/app/api/wallet/route'
import { localDatabase } from '../src/web3/auth/local'
import { serveWallet } from '../src/web3/auth/server'
import { handleWallet } from '../src/web3/auth/worker'

const signer = privateKeyToAccount(generatePrivateKey())
const other = privateKeyToAccount(generatePrivateKey())
const site = 'https://oddsflock.example'
const address = signer.address
const chainId = 84538453
const login = { action: 'challenge', address, chainId }
const session = { action: 'session' }
const logout = { action: 'logout' }
const start = Date.UTC(2026, 11, 26)
const fiveMinutes = 300000
const eightHours = 28800000

function request(payload: unknown, cookie = '', origin = site, headers: Record<string, string> = {}) {
  return new Request(origin + '/api/wallet/', {
    method: 'POST',
    headers: {
      'content-type': 'application/json; charset=utf-8',
      origin,
      host: new URL(origin).host,
      cookie,
      ...headers,
    },
    body: typeof payload === 'string' ? payload : JSON.stringify(payload),
  })
}

function cookieOf(resp: Response) {
  const raw = resp.headers.get('set-cookie')
  assert.ok(raw)
  return raw.split(';', 1)[0]
}

async function verify(message: string, who = signer) {
  const signature = await who.signMessage({ message })
  return { action: 'verify', message, signature }
}

function fixture() {
  const db = localDatabase()
  let now = start
  const call = (
    body: unknown,
    cookie = '',
    peer = 'local',
    origin = site,
    headers: Record<string, string> = {},
  ) => serveWallet(request(body, cookie, origin, headers), new URL(origin), db, peer, () => now)
  async function challenge(cookie = '', id = chainId) {
    const response = await call({ ...login, chainId: id }, cookie)
    assert.equal(response.status, 200)
    const { message } = await response.json()
    return { message: message as string, cookie: cookieOf(response), response }
  }
  return {
    call,
    challenge,
    db,
    time: (t: number) => {
      now = t
    },
  }
}

test('EOA login issues canonical SIWE, rotates opaque HTTP-only credentials and revokes sessions', async () => {
  const { call, challenge, db } = fixture()
  const issued = await challenge()
  const fields = parseSiweMessage(issued.message)
  assert.equal(fields.uri, site + '/')
  assert.equal(fields.version, '1')
  assert.equal(fields.issuedAt?.getTime(), start)
  assert.equal(fields.expirationTime?.getTime(), start + fiveMinutes)
  assert.match(fields.nonce!, /^[a-zA-Z0-9]{32,}$/)
  assert.ok(
    validateSiweMessage({
      message: fields,
      domain: new URL(site).host,
      scheme: 'https',
      address,
      chainId,
      time: new Date(start),
    }),
  )
  assert.deepEqual(await (await call(session, issued.cookie)).json(), { session: null })
  const signed = await verify(issued.message)
  const result = await call(signed, issued.cookie)
  assert.equal(result.status, 200)
  const authenticated = cookieOf(result)
  assert.notEqual(authenticated, issued.cookie)
  for (const resp of [issued.response, result]) {
    const cookie = resp.headers.get('set-cookie')!
    assert.match(cookie, /^__Host-px-wallet=[a-f0-9]{64};/)
    assert.match(cookie, /; Path=\/;/)
    assert.match(cookie, /; Secure/)
    assert.match(cookie, /; HttpOnly;/)
    assert.match(cookie, /SameSite=Strict/)
    assert.doesNotMatch(cookie, /Domain=/i)
    assert.match(resp.headers.get('cache-control')!, /no-store/)
  }
  const expected = { session: { address, chainId, expiresAt: start + eightHours } }
  assert.deepEqual(await result.json(), expected)
  const stored = JSON.stringify(await db.prepare('SELECT * FROM wallet_logins').first())
  for (const value of [
    authenticated.split('=')[1],
    issued.cookie.split('=')[1],
    signed.message,
    signed.signature,
  ])
    assert.ok(!stored.includes(value))
  assert.deepEqual(await (await call(session, issued.cookie)).json(), { session: null })
  assert.deepEqual(await (await call(session, authenticated)).json(), expected)
  const exit = await call(logout, authenticated)
  assert.match(exit.headers.get('set-cookie')!, /Max-Age=0/)
  assert.deepEqual(await exit.json(), { session: null })
  assert.deepEqual(await (await call(session, authenticated)).json(), { session: null })
  assert.equal((await call(signed, issued.cookie)).status, 401)
})

test('one challenge creates exactly one successful session across racing requests', async () => {
  const { call, challenge } = fixture()
  const { message, cookie } = await challenge()
  const signed = await verify(message)
  const responses = await Promise.all(Array.from({ length: 10 }, () => call(signed, cookie)))
  assert.equal(responses.filter((r) => r.status === 200).length, 1)
  for (const response of responses.filter((r) => r.status !== 200)) {
    assert.equal(response.status, 401)
    assert.deepEqual(await response.json(), { error: 'expired' })
    assert.ok(!response.headers.has('set-cookie'))
  }
  const authenticated = cookieOf(responses.find((r) => r.status === 200)!)
  assert.equal((await call(signed, authenticated)).status, 401)
  assert.equal((await (await call(session, authenticated)).json()).session.address, address)
})

test('missing, duplicated, cross-domain or other-browser cookies cannot authenticate', async () => {
  const { call, challenge } = fixture()
  const { message, cookie } = await challenge()
  const another = await challenge()
  assert.notEqual(parseSiweMessage(message).nonce, parseSiweMessage(another.message).nonce)
  const signed = await verify(message)
  for (const absent of ['', cookie + '; ' + cookie, '__Host-px-wallet=malformed']) {
    const rejected = await call(signed, absent)
    assert.equal(rejected.status, 401)
    assert.deepEqual(await rejected.json(), { error: 'cookie' })
    assert.ok(!rejected.headers.has('set-cookie'))
  }
  assert.equal((await call(signed, cookie, 'local', 'https://another.example')).status, 401)
  assert.equal((await call(signed, another.cookie)).status, 400)
  const authenticated = cookieOf(await call(signed, cookie))
  assert.deepEqual(
    await (await call(session, authenticated, 'local', 'https://another.example')).json(),
    { session: null },
  )
})

test('local authentication rejects opaque or malformed origins as origin errors', async () => {
  const local = 'http://127.0.0.1:3221'
  for (const origin of ['null', 'invalid', local + '/', local + '/path', 'https://example.org']) {
    const rejected = await POST(request(login, '', local, { origin }))
    assert.equal(rejected.status, 403)
    assert.deepEqual(await rejected.json(), { error: 'origin' })
    assert.ok(!rejected.headers.has('set-cookie'))
  }
})

test('neither wallet adapter accepts query parameters or issues a cookie for them', async () => {
  const env = { DB: localDatabase(), WALLET_ORIGIN: site }
  for (const origin of ['http://127.0.0.1:3222', site]) {
    const original = request(login, '', origin)
    const query = new Request(original.url + '?action=challenge', original)
    const rejected = origin === site ? await handleWallet(query, env) : await POST(query)
    assert.equal(rejected.status, 400)
    assert.deepEqual(await rejected.json(), { error: 'invalid' })
    assert.ok(!rejected.headers.has('set-cookie'))
    assert.match(rejected.headers.get('cache-control') ?? '', /no-store/)
  }
})

test('local read-only switch stops previously issued proofs without rotating credentials', async () => {
  const local = 'http://127.0.0.1:3223'
  const post = (payload: object, cookie = '') => POST(request(payload, cookie, local))
  const previous = process.env.WALLET_READ_ONLY
  try {
    delete process.env.WALLET_READ_ONLY
    const challenge = await post({ ...login, expected: null })
    assert.equal(challenge.status, 200)
    const pending = cookieOf(challenge)
    const proof = await verify((await challenge.json()).message)
    process.env.WALLET_READ_ONLY = '1'
    for (const action of [login, proof]) {
      const result = await post(action, pending)
      assert.equal(result.status, 403)
      assert.deepEqual(await result.json(), { error: 'readOnly' })
      assert.ok(!result.headers.has('set-cookie'))
    }
    process.env.WALLET_READ_ONLY = 'invalid'
    assert.deepEqual(await (await post(session, pending)).json(), {
      session: null,
      readOnly: true,
      logoutSession: null,
    })
    assert.equal((await post(logout, pending)).status, 200)
    delete process.env.WALLET_READ_ONLY
    assert.equal((await post(proof, pending)).status, 401)
  } finally {
    if (previous === undefined) delete process.env.WALLET_READ_ONLY
    else process.env.WALLET_READ_ONLY = previous
  }
})

test('database failure after consumption returns a redacted error and prevents proof replay', async () => {
  const { call, challenge, db } = fixture()
  const { message, cookie } = await challenge()
  const signed = await verify(message)
  const broken = {
    ...db,
    prepare(sql: string) {
      if (sql.includes('SET session_digest=')) throw Error('sensitive database details')
      return db.prepare(sql)
    },
  }
  const rejected = await serveWallet(request(signed, cookie), new URL(site), broken, 'local', () => start)
  assert.equal(rejected.status, 503)
  assert.deepEqual(await rejected.json(), { error: 'unavailable' })
  assert.match(rejected.headers.get('cache-control') ?? '', /no-store/)
  assert.ok(!rejected.headers.has('set-cookie'))
  assert.deepEqual(await (await call(session, cookie)).json(), { session: null })
  assert.equal((await call(signed, cookie)).status, 401)
  const fresh = await challenge(cookie)
  assert.equal((await call(await verify(fresh.message), fresh.cookie)).status, 200)
})

test('even re-signed messages must match all server-generated fields exactly', async () => {
  const { call, challenge } = fixture()
  const mutations = [
    (v: string) => v.replace('oddsflock.example', 'another.example'),
    (v: string) => v.replace('URI: ' + site + '/', 'URI: ' + site + '/other'),
    (v: string) => v.replace(address, other.address),
    (v: string) => v.replace('Chain ID: ' + chainId, 'Chain ID: 11155111'),
    (v: string) => v.replace(/Nonce: \w+/, 'Nonce: 0123456789abcdef'),
    (v: string) => v.replace('Sign in to OddsFlock', 'Agree to other terms'),
    (v: string) => v.replace('Version: 1', 'Version: 2'),
    (v: string) => v.replace(/Issued At: .+/, 'Issued At: ' + new Date(start - 1).toISOString()),
    (v: string) =>
      v.replace(/Expiration Time: .+/, 'Expiration Time: ' + new Date(start + eightHours).toISOString()),
    (v: string) => v + '\nResources:\n- https://another.example/',
  ]
  for (const mutate of mutations) {
    const { message, cookie } = await challenge()
    const changed = mutate(message)
    assert.notEqual(changed, message)
    assert.equal((await call(await verify(changed), cookie)).status, 400)
    assert.equal((await call(await verify(message), cookie)).status, 401)
  }
})

test('wrong key and malformed signature fail closed; a failed verification burns its challenge', async () => {
  const { call, challenge } = fixture()
  for (const correctFormat of [true, false]) {
    const { message, cookie } = await challenge()
    const signed = await verify(message, other)
    if (!correctFormat) signed.signature = ('0x' + '0'.repeat(130)) as `0x${string}`
    const resp = await call(signed, cookie)
    assert.equal(resp.status, 401)
    assert.deepEqual(await resp.json(), { error: 'signature' })
    assert.equal((await call(await verify(message), cookie)).status, 401)
    assert.deepEqual(await (await call(session, cookie)).json(), { session: null })
  }
})

test('server time gates the challenge and session independently at exact boundaries', async () => {
  const { call, challenge, time } = fixture()
  const { message, cookie } = await challenge()
  const signed = await verify(message)
  time(start - 1)
  assert.equal((await call(signed, cookie)).status, 401)
  time(start + fiveMinutes)
  assert.equal((await call(signed, cookie)).status, 401)
  const second = await challenge()
  const verifiedAt = start + fiveMinutes * 2 - 1
  time(verifiedAt)
  const logged = cookieOf(await call(await verify(second.message), second.cookie))
  time(verifiedAt + eightHours - 1)
  assert.equal((await (await call(session, logged)).json()).session.address, address)
  time(verifiedAt + eightHours)
  assert.deepEqual(await (await call(session, logged)).json(), { session: null })
})

test('replacement challenges, in-flight logout and old cookie revocation invalidate server state', async () => {
  const { call, challenge, db } = fixture()
  const first = await challenge()
  const second = await challenge(first.cookie)
  assert.equal((await call(await verify(first.message), first.cookie)).status, 401)
  const active = cookieOf(await call(await verify(second.message), second.cookie))
  const replacing = await challenge(active)
  assert.deepEqual(await (await call(session, active)).json(), { session: null })
  // Expiration during signature verification must prevent final activation.
  let clocks = 0
  const paused = await verify(replacing.message)
  const response = await serveWallet(
    request(paused, replacing.cookie),
    new URL(site),
    db,
    'local',
    () => {
      clocks++
      return clocks === 3 ? start + fiveMinutes : start
    },
  )
  assert.equal(response.status, 401)
  const pending = await challenge()
  const signed = await verify(pending.message)
  const [loginResponse] = await Promise.all([call(signed, pending.cookie), call(logout, pending.cookie)])
  if (loginResponse.status === 200) {
    assert.deepEqual(await (await call(session, cookieOf(loginResponse))).json(), { session: null })
  } else assert.equal(loginResponse.status, 401)
})

test('Base Vibenet only on public origins, loopback-only Anvil and strict payload boundaries', async () => {
  const { call, challenge } = fixture()
  for (const id of [84538453]) {
    const { message } = await challenge('', id)
    assert.equal(parseSiweMessage(message).chainId, id)
  }
  for (const id of [31337, 1, 8453, 84532, 11155111, 42431, 0, '84538453', null, -1, 84538453.2]) {
    const response = await call({ ...login, chainId: id })
    assert.deepEqual(await response.json(), { error: 'chain' })
  }
  const local = 'http://127.0.0.1:3100'
  const opened = await POST(request({ ...login, chainId: 31337 }, '', local))
  assert.equal(opened.status, 200)
  const { message } = await opened.json()
  assert.equal(parseSiweMessage(message).scheme, 'http')
  assert.equal((await POST(request(await verify(message), cookieOf(opened), local))).status, 200)
  assert.equal((await POST(request(login))).status, 403)
  for (const payload of [
    null,
    [],
    {},
    '{',
    { ...login, address: 'invalid' },
    { ...login, address: '0x' + '0'.repeat(40) },
    { ...login, site },
    { action: 'verify' },
    { action: 'session', address },
  ])
    assert.equal((await call(payload)).status, 400)
  assert.equal((await call('x'.repeat(4097))).status, 413)
  assert.equal((await call(session, '', 'local', site, { 'content-length': '8000' })).status, 413)
  assert.equal((await call(session, '', 'local', site, { 'content-type': 'text/plain' })).status, 415)
})

test('Worker pins an HTTPS origin, rejects cross-site requests, never falls back to memory', async () => {
  const env = { DB: localDatabase(), WALLET_ORIGIN: site, WALLET_READ_ONLY: false }
  const rejected: Record<string, string>[] = [
    { origin: 'null' },
    { origin: '' },
    { origin: site + '.example' },
    { host: 'other.example' },
    { 'sec-fetch-site': 'same-site' },
    { 'sec-fetch-site': 'cross-site' },
  ]
  for (const headers of rejected) {
    const response = await handleWallet(request(login, '', site, headers), env)
    assert.equal(response.status, 403)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  }
  assert.equal((await handleWallet(request(login, '', 'https://another.example'), env)).status, 403)
  assert.equal((await handleWallet(new Request(site), env)).status, 405)
  for (const WALLET_ORIGIN of ['bad', 'http://example.com', site + '/', site + '/path'])
    assert.equal((await handleWallet(request(login), { ...env, WALLET_ORIGIN })).status, 503)
  const failing = {
    ...env,
    DB: {
      ...env.DB,
      prepare: () => {
        throw Error('database details')
      },
    },
  }
  const error = await handleWallet(request(login), failing)
  assert.equal(error.status, 503)
  assert.deepEqual(await error.json(), { error: 'unavailable' })
  const result = await handleWallet(request(login), env)
  const signed = await verify((await result.json()).message)
  assert.equal((await handleWallet(request(signed, cookieOf(result)), env)).status, 200)
})

test('Worker defaults to read-only, rejects writes before consumption and permits guarded logout', async () => {
  const db = localDatabase()
  const env = { DB: db, WALLET_ORIGIN: site }
  const normal = { ...env, WALLET_READ_ONLY: false }
  const post = (body: object, cookie = '', config = env) => handleWallet(request(body, cookie), config)
  const challenge = await post({ ...login, expected: null }, '', normal)
  assert.equal(challenge.status, 200)
  const pending = cookieOf(challenge)
  const proof = await verify((await challenge.json()).message)
  const blocked = async (body: object, cookie = '') => {
    const result = await post(body, cookie)
    assert.equal(result.status, 403)
    assert.deepEqual(await result.json(), { error: 'readOnly' })
    assert.ok(!result.headers.has('set-cookie'))
    assert.ok(!result.headers.has('access-control-allow-origin'))
    assert.match(result.headers.get('cache-control') ?? '', /no-store/)
  }
  await blocked(login)
  await blocked(proof, pending)
  assert.deepEqual(await (await post(session, pending)).json(), {
    session: null,
    readOnly: true,
    logoutSession: null,
  })
  const verified = await post(proof, pending, normal)
  assert.equal(verified.status, 200)
  const active = cookieOf(verified)
  const expected = (await verified.json()).session
  const frozen = { ...env, WALLET_READ_ONLY: true }
  const status = await post(session, active, frozen)
  assert.equal(status.status, 200)
  const body = await status.json()
  assert.equal(body.readOnly, true)
  assert.ok(body.session === null)
  assert.ok(body.logoutSession?.address === expected.address)
  assert.equal(body.logoutSession?.chainId, expected.chainId)
  assert.equal(body.logoutSession?.expiresAt, expected.expiresAt)
  for (const action of [login, saved, save(addresses[0]), remove(addresses[0])])
    await blocked({ ...action, expected }, active)
  assert.deepEqual(await (await post(saved, active, normal)).json(), { contracts: [] })
  const revoked = await post({ ...logout, expected: body.logoutSession }, active, frozen)
  assert.equal(revoked.status, 200)
  assert.ok(!revoked.headers.has('set-cookie'))
  await changed(await post({ ...logout, expected }, active, frozen))
  assert.deepEqual(await (await post(session, active, normal)).json(), { session: null })
})

test('rate limits are atomic and scoped, with bounded expiry independent of login state', async () => {
  const { call, time, db } = fixture()
  const attempts = await Promise.all(Array.from({ length: 17 }, () => call(login, '', 'client-one')))
  assert.equal(attempts.filter((r) => r.status === 200).length, 12)
  assert.equal(attempts.filter((r) => r.status === 429).length, 5)
  assert.equal((await call(login, '', 'client-two')).status, 200)
  assert.equal((await call(logout, '', 'client-one')).status, 200)
  const rows = await db.prepare('SELECT * FROM wallet_limits').first()
  assert.ok(!JSON.stringify(rows).includes('client-'))
  time(start + fiveMinutes + 1)
  assert.equal((await call(login, '', 'client-one')).status, 200)
  for (const table of ['wallet_logins', 'wallet_limits']) {
    const result = await db.prepare('SELECT count(*) AS n FROM ' + table).first<{ n: number }>()
    assert.equal(result?.n, 1)
  }
})

const saved = { action: 'saved' }
const save = (contract: string) => ({ action: 'save', contract })
const remove = (contract: string) => ({ action: 'remove', contract })
const addresses = Array.from({ length: 22 }, (_, i) =>
  getAddress('0x' + (0xabcdefa0 + i).toString(16).padStart(40, '0')),
)
async function signIn(
  call: ReturnType<typeof fixture>['call'],
  account = signer,
  id = chainId,
  origin = site,
) {
  const init = await call({ ...login, address: account.address, chainId: id }, '', 'client', origin)
  const { message } = await init.json()
  const response = await call(await verify(message, account), cookieOf(init), 'client', origin)
  assert.equal(response.status, 200)
  return cookieOf(response)
}

test('bookmark reads and writes require authenticated server state, exact fields and checksummed contracts', async () => {
  const { call, challenge } = fixture()
  const pending = await challenge()
  const active = await signIn(call)
  const revoked = await signIn(call)
  await call(logout, revoked)
  for (const action of [saved, save(addresses[0]), remove(addresses[0])]) {
    for (const cookie of ['', pending.cookie, revoked])
      assert.equal((await call(action, cookie)).status, 401)
    assert.equal(
      (await call(action, active, 'local', site, { origin: 'https://other.example' })).status,
      403,
    )
    for (const extra of [{ address: other.address }, { chainId: 11155111 }, { forUser: 'other' }])
      assert.equal((await call({ ...action, ...extra }, active)).status, 400)
  }
  for (const malformed of ['0x' + '0'.repeat(40), 'other', '0x123', addresses[0].toLowerCase()]) {
    assert.equal((await call(save(malformed), active)).status, 400)
    assert.equal((await call(remove(malformed), active)).status, 400)
  }
  assert.deepEqual(await (await call(saved, active)).json(), { contracts: [] })
})

test('bookmarks synchronize across sessions without crossing addresses, chains or origins', async () => {
  const { call, time } = fixture()
  const first = await signIn(call)
  const second = await signIn(call)
  const differentAccount = await signIn(call, other)
  const local = 'http://localhost:3100'
  const publicAtLocal = await signIn(call, signer, chainId, local)
  const anvil = await signIn(call, signer, 31337, local)
  const differentOrigin = 'https://other.example'
  const elsewhere = await signIn(call, signer, chainId, differentOrigin)
  const [a, b] = addresses
  assert.deepEqual(await (await call(save(a), first)).json(), { contracts: [a] })
  assert.deepEqual(await (await call(save(b), first)).json(), { contracts: [b, a] })
  assert.deepEqual(await (await call(save(a), second)).json(), { contracts: [b, a] })
  assert.deepEqual(await (await call(saved, elsewhere, 'client', differentOrigin)).json(), {
    contracts: [],
  })
  assert.deepEqual(await (await call(remove(b), differentAccount)).json(), { contracts: [] })
  assert.deepEqual(await (await call(save(a), differentAccount)).json(), { contracts: [a] })
  assert.deepEqual(await (await call(save(b), publicAtLocal, 'local', local)).json(), { contracts: [b] })
  assert.deepEqual(await (await call(saved, anvil, 'local', local)).json(), { contracts: [] })
  assert.deepEqual(await (await call(save(a), anvil, 'local', local)).json(), { contracts: [a] })
  assert.deepEqual(await (await call(saved, publicAtLocal, 'local', local)).json(), { contracts: [b] })
  assert.deepEqual(await (await call(saved, first)).json(), { contracts: [b, a] })
  assert.deepEqual(await (await call(remove(b), second)).json(), { contracts: [a] })
  assert.deepEqual(await (await call(remove(b), second)).json(), { contracts: [a] })
  await call(logout, first)
  time(start + eightHours)
  assert.equal((await call(saved, second)).status, 401)
  assert.deepEqual(await (await call(saved, await signIn(call))).json(), { contracts: [a] })
})

test('two concurrent devices share an atomic 12-contract cap with idempotent updates', async () => {
  const { call } = fixture()
  const tokens = [await signIn(call), await signIn(call)]
  const attempts = await Promise.all(addresses.map((contract, i) => call(save(contract), tokens[i % 2])))
  assert.equal(attempts.filter((res) => res.status === 200).length, 12)
  assert.equal(attempts.filter((res) => res.status === 409).length, 10)
  const { contracts } = await (await call(saved, tokens[0])).json()
  assert.equal(new Set(contracts).size, 12)
  assert.deepEqual(await (await call(save(contracts[5]), tokens[1])).json(), { contracts })
  const missing = addresses.find((c) => !contracts.includes(c))!
  assert.deepEqual(await (await call(save(missing), tokens[0])).json(), { error: 'limit' })
  await call(remove(contracts[0]), tokens[0])
  assert.deepEqual(await (await call(save(missing), tokens[1])).json(), {
    contracts: [missing, ...contracts.slice(1)],
  })
})

async function changed(response: Response) {
  assert.equal(response.status, 409)
  assert.deepEqual(await response.json(), { error: 'changedSession' })
  assert.ok(!response.headers.has('set-cookie'))
}

test('a pending wallet prompt cannot replace a session established in another tab', async () => {
  const { call } = fixture()
  const first = await call({ ...login, expected: null })
  assert.equal(first.status, 200)
  const active = await call(await verify((await first.json()).message), cookieOf(first))
  const cookie = cookieOf(active)
  const current = (await active.json()).session
  for (const expected of [
    null,
    { ...current, address: other.address },
    { ...current, chainId: 42431 },
    { ...current, expiresAt: current.expiresAt - 1 },
    { ...current, extra: true },
  ]) {
    await changed(await call({ ...login, expected }, cookie))
    assert.deepEqual(await (await call(session, cookie)).json(), { session: current })
  }
  await changed(await call({ ...login, expected: current }))
  const replacement = await call({ ...login, address: other.address, expected: current }, cookie)
  assert.equal(replacement.status, 200)
  assert.deepEqual(await (await call(session, cookie)).json(), { session: null })
  const proof = await verify((await replacement.json()).message, other)
  const result = await call(proof, cookieOf(replacement))
  assert.equal((await result.json()).session.address, other.address)
})

test('the final SQL update rechecks the complete challenge time window', async () => {
  for (const boundary of [start - 1, start + fiveMinutes]) {
    const { db, challenge } = fixture()
    const issued = await challenge()
    let clocks = 0
    const result = await serveWallet(
      request(await verify(issued.message), issued.cookie),
      new URL(site),
      db,
      'local',
      () => (++clocks < 4 ? start : boundary),
    )
    assert.equal(result.status, 401)
    assert.equal(result.headers.has('set-cookie'), false)
  }
})

test('concurrent wallet replacements allow exactly one challenge and preserve the winner', async () => {
  const { call } = fixture()
  const cookie = await signIn(call)
  const expected = (await (await call(session, cookie)).json()).session
  const replies = await Promise.all(
    Array.from({ length: 6 }, () => call({ ...login, address: other.address, expected }, cookie)),
  )
  const winners = replies.filter((r) => r.status === 200)
  assert.equal(winners.length, 1)
  for (const rejected of replies.filter((r) => r.status !== 200)) await changed(rejected)
  const [winner] = winners
  const pending = cookieOf(winner)
  const proof = await verify((await winner.json()).message, other)
  const active = cookieOf(await call(proof, pending))
  const stale = await call({ ...login, expected: null }, pending)
  // A tab can send the old challenge cookie before the winning verify's
  // Set-Cookie arrives. A delayed challenge response must not replace it.
  await changed(stale)
  assert.equal((await (await call(session, active)).json()).session.address, other.address)
})

test('explicit retry after a lost challenge response, expiry or guarded logout can still log in', async () => {
  const { call, time } = fixture()
  const startLogin = async (cookie = '') => {
    const issued = await call({ ...login, expected: null }, cookie)
    assert.equal(issued.status, 200)
    return { cookie: cookieOf(issued), proof: await verify((await issued.json()).message) }
  }
  const abandoned = await startLogin()
  const retry = await startLogin(abandoned.cookie)
  assert.equal((await call(abandoned.proof, abandoned.cookie)).status, 401)
  const verified = await call(retry.proof, retry.cookie)
  assert.equal(verified.status, 200)
  const active = cookieOf(verified)
  const expected = (await verified.json()).session
  assert.equal((await call({ ...logout, expected }, active)).status, 200)
  const next = await startLogin(active)
  time(start + fiveMinutes)
  const expired = await call(next.proof, next.cookie)
  assert.equal(expired.status, 401)
  assert.deepEqual(await expired.json(), { error: 'expired' })
  const fresh = await startLogin(next.cookie)
  const result = await call(fresh.proof, fresh.cookie)
  assert.equal(result.status, 200)
  assert.ok((await (await call(session, cookieOf(result))).json()).session?.address === address)
})

test('only one tab can replace the same abandoned challenge, even if a reply is lost', async () => {
  const { call, challenge, db, time } = fixture()
  const original = await challenge()
  const replace = () => call({ ...login, expected: null }, original.cookie)
  const results = await Promise.all(Array.from({ length: 3 }, replace))
  assert.equal(results.filter((r) => r.status === 200).length, 1)
  for (const loser of results.filter((r) => r.status !== 200)) await changed(loser)
  const rows = await db
    .prepare('SELECT COUNT(*) AS n FROM wallet_logins WHERE consumed=0')
    .first<{ n: number }>()
  assert.equal(rows?.n, 1)
  assert.equal((await call(await verify(original.message), original.cookie)).status, 401)
  // A browser that never received the winning replacement cookie is not
  // permanently locked out. A new explicit request can start after the hold.
  time(start + 15000)
  const fresh = await replace()
  assert.equal(fresh.status, 200)
  const signed = await verify((await fresh.json()).message)
  assert.equal((await call(signed, cookieOf(fresh))).status, 200)
})

test('a retired testnet cookie cannot read bookmarks or block a fresh Vibenet login', async () => {
  const { call, db } = fixture()
  const previous = await signIn(call)
  await db.prepare('UPDATE wallet_logins SET chain_id=84532 WHERE session_digest IS NOT NULL').first()
  assert.deepEqual(await (await call(session, previous)).json(), { session: null })
  assert.equal((await call(saved, previous)).status, 401)
  const issued = await call({ ...login, expected: null }, previous)
  assert.equal(issued.status, 200)
  const proof = await verify((await issued.json()).message)
  const replacement = await call(proof, cookieOf(issued))
  assert.equal((await replacement.json()).session.chainId, 84538453)
  const old = await db.prepare('SELECT count(*) AS n FROM wallet_logins WHERE chain_id=84532').first()
  assert.equal((old as { n: number }).n, 0)
})

test('expiration after checking the prior account blocks challenge replacement', async () => {
  const { call, db } = fixture()
  const cookie = await signIn(call)
  const expected = (await (await call(session, cookie)).json()).session
  let reads = 0
  const result = await serveWallet(
    request({ ...login, expected }, cookie),
    new URL(site),
    db,
    'local',
    () => (++reads <= 2 ? start : expected.expiresAt),
  )
  await changed(result)
})

test('an old tab cannot read, mutate or log out a replacement wallet session', async () => {
  const { call } = fixture()
  const original = await signIn(call)
  const first = (await (await call(session, original)).json()).session
  const replacement = await call({ ...login, address: other.address }, original)
  const message = (await replacement.json()).message
  const pending = cookieOf(replacement)
  await changed(await call({ ...logout, expected: first }, pending))
  const active = await call(await verify(message, other), pending)
  const cookie = cookieOf(active)
  const expected = (await active.json()).session
  const [a, b] = addresses
  assert.deepEqual(await (await call({ ...save(a), expected }, cookie)).json(), { contracts: [a] })
  for (const oldAction of [saved, save(b), remove(a), logout]) {
    await changed(await call({ ...oldAction, expected: first }, cookie))
    assert.deepEqual(await (await call({ ...saved, expected }, cookie)).json(), { contracts: [a] })
    assert.deepEqual(await (await call(session, cookie)).json(), { session: expected })
  }
  assert.deepEqual(await (await call({ ...remove(a), expected }, cookie)).json(), { contracts: [] })
  const exit = await call({ ...logout, expected }, cookie)
  assert.deepEqual(await exit.json(), { session: null })
  assert.ok(!exit.headers.has('set-cookie'))
  await changed(await call({ ...saved, expected }, cookie))
  await changed(await call({ ...logout, expected }, cookie))
  assert.deepEqual(await (await call(session, cookie)).json(), { session: null })
})

test('exact expected fields are preconditions, never an alternative way to authenticate', async () => {
  const { call, time } = fixture()
  const cookie = await signIn(call)
  const current = (await (await call(session, cookie)).json()).session
  for (const payload of [logout, saved, save(addresses[0]), remove(addresses[0])]) {
    await changed(await call({ ...payload, expected: current }))
    for (const expected of [
      null,
      [],
      {},
      { ...current, address: other.address },
      { ...current, chainId: 42431 },
      { ...current, expiresAt: current.expiresAt - 1 },
      { ...current, expiresAt: String(current.expiresAt) },
      { ...current, extra: true },
    ])
      await changed(await call({ ...payload, expected }, cookie))
    assert.equal((await call({ ...payload, expected: current, unknown: true }, cookie)).status, 400)
  }
  assert.deepEqual(await (await call({ ...saved, expected: current }, cookie)).json(), { contracts: [] })
  time(start + eightHours)
  await changed(await call({ ...logout, expected: current }, cookie))
})

test('same-wallet ABA with a frozen clock cannot revive stale logout or bookmark requests', async () => {
  const { call } = fixture()
  const previous = await signIn(call)
  const old = (await (await call(session, previous)).json()).session
  const delayed = await call({ ...logout, expected: old }, previous)
  const next = await signIn(call)
  const current = (await (await call(session, next)).json()).session
  assert.equal(old.address, current.address)
  assert.equal(old.chainId, current.chainId)
  assert.notEqual(old.expiresAt, current.expiresAt)
  assert.ok(current.expiresAt <= start + eightHours)
  // A delayed response must not clear the new browser token.
  assert.ok(!delayed.headers.has('set-cookie'))
  await changed(await call({ ...logout, expected: old }, next))
  await changed(await call({ ...save(addresses[0]), expected: old }, next))
  assert.deepEqual(await (await call({ ...saved, expected: current }, next)).json(), { contracts: [] })
})

test('expiration between precondition and SQL write blocks changes', async () => {
  const { call, db } = fixture()
  const cookie = await signIn(call)
  const expected = (await (await call(session, cookie)).json()).session
  for (const payload of [save(addresses[0]), logout]) {
    let firstRead = true
    const result = await serveWallet(
      request({ ...payload, expected }, cookie),
      new URL(site),
      db,
      'client',
      () => {
        if (!firstRead) return expected.expiresAt
        firstRead = false
        return start
      },
    )
    await changed(result)
  }
  assert.deepEqual(await (await call({ ...saved, expected }, cookie)).json(), { contracts: [] })
})
