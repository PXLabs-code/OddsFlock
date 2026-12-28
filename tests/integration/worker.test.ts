import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'

const { origin } = JSON.parse(readFileSync('dist/release.json', 'utf8'))
async function call(path: string, init?: RequestInit, site = origin): Promise<Response> {
  const { default: worker } = await import(pathToFileURL('dist/server/index.js').href)
  return worker.fetch(new Request(site + path, init), {})
}

test('the dashboard and local assets are served with CSP, validators and a safe legacy bookmark', async () => {
  const response = await call('/')
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('x-frame-options'), 'DENY')
  assert.match(response.headers.get('content-security-policy')!, /connect-src 'self';/)
  assert.match(response.headers.get('content-security-policy')!, /script-src 'self' 'sha256-/)
  const html = await response.text()
  assert.match(html, /OddsFlock/)
  assert.doesNotMatch(html, /\/api\/wallet\/|\/sdk\/|\/markets\/|\/web3\//)
  const scripts = [...html.matchAll(/<script[^>]+src="([^"]+)"/g)]
  assert(scripts.length)
  for (const [, url] of scripts) {
    assert(url.startsWith('/_next/static/'))
    const js = await call(url)
    assert.equal(js.status, 200)
    assert.match(js.headers.get('cache-control')!, /immutable/)
    assert.doesNotMatch(await js.text(), /eth_requestAccounts|personal_sign|\/api\/wallet\//)
  }
  const tag = response.headers.get('etag')
  assert(tag)
  assert.equal((await call('/', { headers: { 'If-None-Match': tag } })).status, 304)
  assert.equal(await (await call('/', { method: 'HEAD' })).text(), '')
  assert.equal((await call('/mark.svg')).status, 200)
  const bookmark = await call('/v4/?tab=wallet')
  assert.equal(bookmark.status, 308)
  assert.equal(bookmark.headers.get('location'), '/?tab=wallet')
})

test('retired pages, wallet sign-in, SDK and agent endpoints stay unavailable', async () => {
  for (const path of [
    '/api/wallet/',
    '/api/v4/',
    '/mcp',
    '/openapi.json',
    '/sdk/v3.mjs',
    '/markets/',
    '/agents/',
    '/web3/',
    '/.env',
    '/drizzle/0004_paper_accounts.sql',
  ]) {
    const res = await call(path)
    assert.equal(res.status, 404, path)
    assert.match(res.headers.get('cache-control')!, /no-store/)
    assert(!res.headers.has('Set-Cookie'))
  }
  assert.equal((await call('/api/wallet/', { method: 'POST' })).status, 404)
  assert.equal((await call('/api%2Fwallet/')).status, 400)
  assert.equal((await call('/', { method: 'POST' })).status, 405)
})

test('public plans need the application header, stay same-origin and never trigger an upstream read', async () => {
  const path = '/api/v4/discover/?source=wallet&action=plans'
  const headers = { 'X-OddsFlock': 'discover' }
  const data = await call(path, { headers })
  assert.equal(data.status, 200)
  assert.deepEqual(await data.json(), { alerts: false })
  assert.match(data.headers.get('cache-control')!, /no-store/)
  assert(!data.headers.has('access-control-allow-origin'))
  assert(!data.headers.has('Set-Cookie'))
  assert.equal((await call(path, { method: 'POST' })).status, 405)
  assert(!(await call(path)).ok)
  assert(!(await call(path, { headers: { ...headers, Origin: 'https://other.invalid' } })).ok)
  for (const p of ['/api/paper/', '/api/paper-clock/']) {
    assert.equal((await call(p, {}, 'https://other.invalid')).status, 404)
    assert.equal((await call(p + '?debug=1')).status, 404)
  }
})
