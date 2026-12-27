import { test } from 'node:test'
import assert from 'node:assert/strict'
import { checkAnonymousCookies } from '../scripts/public-edge'

const edge = '__cf_bm=example; Path=/; Domain=chatgpt.site; Secure; HttpOnly; SameSite=None; Partitioned'

function response(...values: string[]) {
  const headers = new Headers()
  for (const value of values) headers.append('set-cookie', value)
  return headers
}

test('the Worker stays cookie-free while the public edge may add one protected bot cookie', () => {
  assert.equal(checkAnonymousCookies(response(), false), 0)
  assert.equal(checkAnonymousCookies(response(), true), 0)
  assert.equal(checkAnonymousCookies(response(edge), true), 1)
  assert.throws(() => checkAnonymousCookies(response(edge), false), /Unexpected cookie/)
})

test('anonymous probes reject application cookies and mis-scoped edge cookies', () => {
  for (const headers of [
    response(edge, 'px-wallet=sample'),
    response(edge.replace('__cf_bm', 'px-wallet')),
    response(edge.replace('Domain=chatgpt.site', 'Domain=other.invalid')),
    response(edge.replace('Secure; ', '')),
    response(edge.replace('HttpOnly; ', '')),
    response(edge.replace('; Partitioned', '')),
    response(edge.replace('SameSite=None', 'SameSite=Lax')),
    response(edge.replace('Path=/', 'Path=/api/')),
    response(edge + '; domain=other.invalid'),
  ]) {
    assert.throws(() => checkAnonymousCookies(headers, true), /cookie/)
  }
})
