// Optional post-release smoke test. Signs only an in-memory SIWE challenge
// for the pinned origin with a newly generated, unfunded account. No RPC.
import assert from 'node:assert/strict'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { parseSiweMessage, validateSiweMessage, createSiweMessage } from 'viem/siwe'
import { published } from '../src/agents/protocol'
import { vibenet } from '../src/eth/deployment'
import { walletReadOnly } from '../src/web3/wallet-policy'

async function main() {
  if (walletReadOnly(published)) {
    console.error('AUTH-01 BLOCKED: public wallet smoke test disabled. No network request made.')
    process.exitCode = 1
    return
  }
  assert.deepEqual(process.argv.slice(2), ['--verify-production-login'])
  const test = privateKeyToAccount(generatePrivateKey())
  const domain = new URL(published).host
  const chainId = vibenet.chain
  let cookie = ''
  async function request(body: object) {
    const response = await fetch(published + '/api/wallet/', {
      method: 'POST',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(15000),
      headers: {
        origin: published,
        'content-type': 'application/json',
        'sec-fetch-site': 'same-origin',
        ...(cookie ? { cookie } : {}),
      },
      body: JSON.stringify(body),
    })
    assert.equal(response.status, 200)
    assert(response.headers.get('cache-control')?.includes('no-store'))
    assert(!response.headers.has('access-control-allow-origin'))
    const auth = response.headers.getSetCookie().find((s) => s.startsWith('__Host-px-wallet='))
    if (auth) {
      assert(
        /; HttpOnly/i.test(auth) &&
          /; Secure/i.test(auth) &&
          /; SameSite=Strict/i.test(auth) &&
          /; Path=\//i.test(auth),
      )
      cookie = auth.split(';')[0]
    }
    return response.json()
  }
  const { message } = await request({
    action: 'challenge',
    address: test.address,
    chainId,
    expected: null,
  })
  const previous = cookie
  assert(previous && typeof message === 'string' && message.length < 1025)
  const fields = parseSiweMessage(message)
  assert(
    fields.issuedAt && fields.expirationTime && fields.nonce && /^[a-zA-Z0-9]{8,120}$/.test(fields.nonce),
  )
  assert(validateSiweMessage({ message: fields, address: test.address, domain, chainId }))
  assert(
    Math.abs(+fields.issuedAt - Date.now()) < 60000 &&
      +fields.expirationTime - +fields.issuedAt === 300000,
  )
  const canonical = createSiweMessage({
    address: test.address,
    chainId,
    domain,
    uri: published + '/',
    version: '1',
    nonce: fields.nonce,
    statement: 'Sign in to OddsFlock for testnet use only. No transaction or token approval.',
    issuedAt: fields.issuedAt,
    expirationTime: fields.expirationTime,
  })
  assert(canonical === message)
  const signature = await test.signMessage({ message })
  const { session } = await request({ action: 'verify', message, signature })
  try {
    assert(session.address === test.address && session.chainId === chainId && cookie !== previous)
    assert.deepEqual((await request({ action: 'session' })).session, session)
  } finally {
    await request({ action: 'logout', expected: session })
  }
  assert.equal((await request({ action: 'session' })).session, null)
  console.log(
    'Public wallet-only SIWE challenge, session rotation, authenticated read and guarded logout verified. No chain calls.',
  )
}
main().catch(() => {
  console.error('Wallet verification did not complete. Check the isolated test stages.')
  process.exitCode = 1
})
