// Verify the actual compiled deployment module, with the same schema as the D1 binding.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { abi, runtimeHash } from '../src/eth/contract'
import { publicV3 } from '../src/v3/config'
import { catalogue } from '../src/v3/catalogue'
import { vibenet } from '../src/eth/deployment'
import { localDatabase } from '../src/web3/auth/local'
import type worker from '../worker/index'

const origin = process.env.WALLET_ORIGIN || 'https://predictx.invalid'
const bindings = { DB: localDatabase() }
const modulePath = pathToFileURL(resolve('dist/server/index.js')).href
const compiled = import(modulePath).then(
  ({ default: entry }) => (entry.default ?? entry) as typeof worker,
)
async function get(path: string, init?: RequestInit) {
  return (await compiled).fetch(new Request(origin + path, init), bindings)
}
test('Packaged migration matches the tested schema and static routes serve their own CSP hashes', async () => {
  assert.equal(
    await readFile('dist/drizzle/0000_wallet.sql', 'utf8'),
    await readFile('drizzle/0000_wallet.sql', 'utf8'),
  )
  assert.equal(
    await readFile('dist/drizzle/0001_observations.sql', 'utf8'),
    await readFile('drizzle/0001_observations.sql', 'utf8'),
  )
  assert.equal(
    await readFile('dist/drizzle/0002_agent_forecasts.sql', 'utf8'),
    await readFile('drizzle/0002_agent_forecasts.sql', 'utf8'),
  )
  for (const path of [
    '/agents/',
    '/en/agents/',
    '/delegate/',
    '/en/delegate/',
    '/status/',
    '/en/status/',
    '/positions/',
    '/en/positions/',
    '/verify/',
    '/en/verify/',
    '/eth/',
    '/en/eth/',
    '/',
    '/en/',
    '/docs/',
    '/en/docs/',
    '/web3/',
    '/web3/receipts/',
    '/web3/?view=holdings',
    '/portfolio/',
  ]) {
    const r = await get(path)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type')!, /text\/html/)
    assert.match(r.headers.get('cache-control')!, /no-cache/)
    assert.equal(r.headers.get('referrer-policy'), 'same-origin')
    assert.equal(r.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(r.headers.get('x-frame-options'), 'DENY')
    if (path === '/' || path === '/en/') {
      const links = r.headers.get('link')!
      assert.match(links, /<\/\.well-known\/api-catalog>; rel="api-catalog"/)
      assert.match(links, /<\/openapi\.json>; rel="service-desc"/)
      assert.match(links, /<\/llms\.txt>; rel="alternate"/)
    }
    const csp = r.headers.get('content-security-policy')!
    assert.match(csp, /frame-ancestors 'none'/)
    assert.match(csp, /worker-src 'none'/)
    assert.match(csp, /script-src-attr 'none'/)
    assert.equal(csp.match(/connect-src ([^;]+)/)?.[1], "'self' https://rpc.vibes.base.org")
    assert(!csp.includes('unsafe-eval'))
    assert(!csp.includes('127.0.0.1'))
    const html = await r.text()
    assert.match(html, /PredictX/)
    const scripts = new Set(["'self'"])
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (m[2]) scripts.add("'sha256-" + createHash('sha256').update(m[2]).digest('base64') + "'")
      const src = m[1].match(/src="([^"]+)"/)?.[1]
      if (src) {
        const asset = await get(src, { method: 'HEAD' })
        assert.equal(asset.status, 200)
        assert.match(asset.headers.get('content-type')!, /javascript/)
        assert.equal(await asset.text(), '')
        assert.match(asset.headers.get('cache-control')!, /immutable/)
      }
    }
    assert.deepEqual(csp.match(/script-src ([^;]+)/)?.[1].split(' '), [...scripts])
    const cached = await get(path, { headers: { 'If-None-Match': r.headers.get('etag')! } })
    assert.equal(cached.status, 304)
    assert.equal(cached.headers.get('content-security-policy'), csp)
    assert.equal(cached.headers.get('link'), r.headers.get('link'))
    assert.equal(await cached.text(), '')
  }
  assert.equal((await get('/web3?view=activity')).headers.get('location'), '/web3/?view=activity')
  for (const path of [
    '/missing/',
    '/.env',
    '/drizzle/0000_wallet.sql',
    '/server/index.js',
    '/.openai/hosting.json',
    '/drizzle/meta/_journal.json',
    '/markets/ai.jpg',
    '/credits.txt',
    '/demo/index.txt',
  ])
    assert.equal((await get(path)).status, 404)
  assert.equal((await get('/web3/', { method: 'POST' })).status, 405)
})
test('Worker serves Next route data and redirects only to known local routes', async () => {
  for (const path of ['/demo', '/admin', '/market', '/rankings']) {
    for (const suffix of ['', '/', '/index.html']) {
      const result = await get(path + suffix + '?id=old&next=https://example.invalid')
      assert.equal(result.status, 308)
      assert.equal(result.headers.get('location'), '/')
      assert.match(result.headers.get('cache-control')!, /no-store/)
    }
    assert.equal((await get(path, { method: 'HEAD' })).headers.get('location'), '/')
    assert.equal((await get(path, { method: 'POST' })).status, 405)
  }
  for (const path of ['/index.txt', '/web3/index.txt', '/web3/__next._tree.txt']) {
    const response = await get(path)
    assert.equal(response.status, 200)
    assert.match(response.headers.get('cache-control')!, /no-cache/)
    assert.match(response.headers.get('content-type')!, /^text\/plain/)
  }
  const redirect = await get('/web3?view=holdings', { method: 'HEAD' })
  assert.equal(redirect.status, 308)
  assert.equal(redirect.headers.get('location'), '/web3/?view=holdings')
  assert.match(redirect.headers.get('cache-control')!, /no-store/)
  for (const path of ['/web3//', '/%2Fweb3', '/web3%5c', '/web3%0a', '/%']) {
    const response = await get(path)
    assert.equal(response.status, 400)
    assert(!response.headers.has('location'))
    assert.match(response.headers.get('cache-control')!, /no-store/)
    assert.equal(response.headers.get('x-content-type-options'), 'nosniff')
  }
  const missing = await get('/release.json')
  assert.equal(missing.status, 404)
  assert.match(missing.headers.get('cache-control')!, /no-store/)
  const icon = await get('/mark.svg')
  assert.match(icon.headers.get('content-security-policy')!, /sandbox/)
})
test('Public discovery and MCP are served without redirects or wallet credentials', async () => {
  const headers = { Origin: 'https://client.example', Cookie: 'session=unrelated' }
  for (const path of [
    '/evidence/v3.json',
    '/evidence/v31.json',
    '/api/v31/',
    '/llms.txt',
    '/forecast-guide.md',
    '/pilot.md',
    '/forecast.openapi.json',
    '/openapi.json',
    '/.well-known/api-catalog',
    '/api/v3/',
    '/api/v1/',
  ]) {
    const response = await get(path, { headers })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('access-control-allow-origin'), '*')
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'cross-origin')
    assert.equal(response.headers.get('referrer-policy'), 'no-referrer')
    assert(!response.headers.has('set-cookie'))
    assert((await response.text()).includes(origin))
  }
  for (const name of ['v3.mjs', 'v2.mjs', 'delegate.mjs', 'predictx.py']) {
    const file = await get('/sdk/' + name)
    assert.equal(file.status, 200)
    assert.match(
      file.headers.get('content-type')!,
      name.endsWith('.py') ? /^text\/plain/ : /^text\/javascript/,
    )
    assert.match(file.headers.get('content-disposition')!, /^attachment/)
    const hash = createHash('sha256')
      .update(await file.text())
      .digest('hex')
    assert.equal(await (await get('/sdk/' + name + '.sha256')).text(), hash + '  ' + name + '\n')
  }
  const v3 = await (await get('/api/v3/contract/')).json()
  assert.equal(v3.contract, publicV3.address)
  assert.equal(v3.oracle, publicV3.oracle)
  assert.equal(v3.currency, 'pxUSDC')
  assert(catalogue.length >= 20)
  assert.equal((await get('/api/v3/history/?asset=UNSUPPORTED&range=1D')).status, 400)
  assert.equal((await get('/api/v3/prepare/')).status, 405)
  const contract = await (await get('/api/v1/contract/')).json()
  assert.equal(contract.currency, 'ETH')
  assert.equal(contract.chainId, 84538453)
  assert.equal(contract.contract, vibenet.address)
  assert.equal(contract.runtimeHash, runtimeHash)
  assert.deepEqual(contract.abi, abi)
  assert.equal(contract.rpc, 'https://rpc.vibes.base.org')
  assert(!contract.actions.includes('faucet'))
  const ping = {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'ping' }),
  }
  for (const path of ['/mcp', '/api/mcp/']) {
    const response = await get(path, ping)
    assert.equal(response.status, 200)
    assert.deepEqual(await response.json(), { jsonrpc: '2.0', id: 1, result: {} })
    assert.equal(response.headers.get('access-control-allow-origin'), origin)
    assert.equal((await get(path, { ...ping, headers: { ...ping.headers, ...headers } })).status, 403)
  }
})
test('Wallet routes never share public agent CORS, redirects, or caches', async () => {
  const post = {
    method: 'POST',
    headers: { Origin: origin, 'Content-Type': 'application/json' },
    body: JSON.stringify({ action: 'session' }),
  }
  const other = 'https://unrelated.invalid'
  const check = (response: Response, status: number) => {
    assert.equal(response.status, status)
    assert.match(response.headers.get('cache-control')!, /no-store/)
    assert.equal(response.headers.get('cross-origin-resource-policy'), 'same-origin')
    assert.equal(response.headers.get('x-frame-options'), 'DENY')
    for (const key of [
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'location',
      'set-cookie',
    ])
      assert(!response.headers.has(key))
  }
  for (const path of ['/api/wallet/', '/api/wallet']) {
    check(await get(path, post), 200)
    check(await get(path + '?action=session', post), 400)
    check(await get(path, { ...post, headers: { ...post.headers, Origin: other } }), 403)
    check(await get(path, { ...post, headers: { ...post.headers, 'Sec-Fetch-Site': 'cross-site' } }), 403)
    check(await get(path, { method: 'OPTIONS', headers: { Origin: other } }), 405)
    const head = await get(path, { method: 'HEAD' })
    check(head, 405)
    assert.equal(head.headers.get('allow'), 'POST')
    assert.equal(await head.text(), '')
    check(await (await compiled).fetch(new Request(other + path, post), bindings), 403)
  }
  check(await get('/api/w%61llet/', post), 404)
  check(await get('/api/wallet/index.html'), 404)
})
test('Wallet API keeps a secure cookie through a real test signature and revokes it on logout', async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  let cookie = ''
  const post = async (data: object, status = 200) => {
    const response = await get('/api/wallet/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify(data),
    })
    const issued = response.headers.get('set-cookie')
    if (status !== 200) assert(!issued)
    if (issued) {
      assert.match(issued, /^__Host-px-wallet=/)
      assert.match(issued, /Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure/)
      cookie = issued.split(';')[0]
    }
    assert.match(response.headers.get('cache-control')!, /no-store/)
    assert.equal(response.status, status)
    return response.json()
  }
  assert.equal((await get('/api/wallet/')).status, 405)
  const challenge = { action: 'challenge', chainId: 84538453, address: account.address, expected: null }
  const retired = [1, 8453, 42431, 84532, 11155111]
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(origin).hostname)) retired.push(31337)
  for (const chainId of retired) {
    const error = await post({ ...challenge, chainId }, 400)
    assert.equal(error.error, 'chain')
  }
  const { message } = await post(challenge)
  assert.match(message, /^Chain ID: 84538453$/m)
  const signature = await account.signMessage({ message })
  const { session } = await post({ action: 'verify', message, signature })
  assert.equal(session.address, account.address)
  assert.equal(session.chainId, challenge.chainId)
  assert.deepEqual((await post({ action: 'session' })).session, session)
  const contract = '0x1111111111111111111111111111111111111111'
  assert.deepEqual((await post({ action: 'save', contract, expected: session })).contracts, [contract])
  assert.deepEqual((await post({ action: 'remove', contract, expected: session })).contracts, [])
  await post({ action: 'logout', expected: session })
  assert.equal((await post({ action: 'session' })).session, null)
})
