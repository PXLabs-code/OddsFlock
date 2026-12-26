// Verify the actual compiled deployment module, with the same schema as the D1 binding.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { pathToFileURL } from 'node:url'
import { resolve } from 'node:path'
import { privateKeyToAccount, generatePrivateKey } from 'viem/accounts'
import { localDatabase } from '../src/web3/auth/local'
import { moderato } from '../src/web3/deployment'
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
  for (const path of [
    '/',
    '/web3/',
    '/web3/receipts/',
    '/web3/?view=holdings',
    '/market/?id=bitcoin',
    '/rankings/',
    '/admin/',
    '/portfolio/',
  ]) {
    const r = await get(path)
    assert.equal(r.status, 200)
    assert.match(r.headers.get('content-type')!, /text\/html/)
    const csp = r.headers.get('content-security-policy')!
    assert.match(csp, /frame-ancestors 'none'/)
    assert(!csp.includes('unsafe-eval'))
    assert(!csp.includes('127.0.0.1'))
    const html = await r.text()
    assert.match(html, /PredictX/)
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
      if (m[2])
        assert(csp.includes("'sha256-" + createHash('sha256').update(m[2]).digest('base64') + "'"))
      const src = m[1].match(/src="([^"]+)"/)?.[1]
      if (src) {
        const asset = await get(src, { method: 'HEAD' })
        assert.equal(asset.status, 200)
        assert.match(asset.headers.get('content-type')!, /javascript/)
        assert.equal(await asset.text(), '')
        assert.match(asset.headers.get('cache-control')!, /immutable/)
      }
    }
    const cached = await get(path, { headers: { 'If-None-Match': r.headers.get('etag')! } })
    assert.equal(cached.status, 304)
  }
  assert.equal((await get('/web3?view=activity')).headers.get('location'), '/web3/?view=activity')
  for (const path of [
    '/missing/',
    '/.env',
    '/drizzle/0000_wallet.sql',
    '/server/index.js',
    '/.openai/hosting.json',
    '/drizzle/meta/_journal.json',
  ])
    assert.equal((await get(path)).status, 404)
  assert.equal((await get('/web3/', { method: 'POST' })).status, 405)
})
test('Wallet API keeps a secure cookie through a real test signature and revokes it on logout', async () => {
  const account = privateKeyToAccount(generatePrivateKey())
  let cookie = ''
  const post = async (data: object) => {
    const response = await get('/api/wallet/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: origin, Cookie: cookie },
      body: JSON.stringify(data),
    })
    const issued = response.headers.get('set-cookie')
    if (issued) {
      assert.match(issued, /^__Host-px-wallet=/)
      assert.match(issued, /Path=\/; Max-Age=\d+; HttpOnly; SameSite=Strict; Secure/)
      cookie = issued.split(';')[0]
    }
    assert.match(response.headers.get('cache-control')!, /no-store/)
    assert.equal(response.status, 200)
    return response.json()
  }
  assert.equal((await get('/api/wallet/')).status, 405)
  const { message } = await post({ action: 'challenge', chainId: 42431, address: account.address })
  const signature = await account.signMessage({ message })
  const { session } = await post({ action: 'verify', message, signature })
  assert.equal(session.address, account.address)
  assert.deepEqual((await post({ action: 'session' })).session, session)
  const contract = moderato.address
  assert.deepEqual((await post({ action: 'save', contract, expected: session })).contracts, [contract])
  assert.deepEqual((await post({ action: 'remove', contract, expected: session })).contracts, [])
  await post({ action: 'logout', expected: session })
  assert.equal((await post({ action: 'session' })).session, null)
})
