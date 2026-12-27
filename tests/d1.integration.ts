/**
 * Optional, local-only release check. Use Node >=22.19 with an existing
 * `npm run build:worker` output. Install the emulator outside the project:
 *
 *   PX_D1_TOOLS="$(mktemp -d)"
 *   npm install --prefix "$PX_D1_TOOLS" --no-save --ignore-scripts --no-audit --no-fund miniflare@5.20261217.1
 *   PX_D1_TOOLS="$PX_D1_TOOLS" node --import tsx tests/d1.integration.ts
 *
 * The test itself needs no network, deployment credentials or persistent D1.
 * Only the compiled origin literal changes in memory for the loopback Host.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { parseSiweMessage } from 'viem/siwe'
import { getAddress } from 'viem/utils'
import type { WalletDatabase, WalletSession } from '../src/web3/auth/store'

const host = '127.0.0.1'
const port = 3528
const origin = `https://${host}:${port}`

// Keep the optional emulator out of the application's dependency graph.
type Runtime = {
  dispatchFetch(url: string, init?: RequestInit): Promise<Response>
  getD1Database(name: string): Promise<WalletDatabase>
  dispose(): Promise<void>
}
async function startWorker() {
  const dir = process.env.PX_D1_TOOLS
  assert(dir, 'Set PX_D1_TOOLS to the temporary directory documented above')
  const load = createRequire(resolve(dir, 'package.json'))
  const pkg = resolve(dir, 'node_modules/miniflare')
  assert.equal(load(pkg + '/package.json').version, '5.20261217.1')
  const { Miniflare, convertV4MiniflareOptions } = load(pkg) as {
    Miniflare: new (options: unknown) => Runtime
    convertV4MiniflareOptions(options: object): object
  }
  const source = await readFile('dist/server/index.js', 'utf8')
  const pins = source.match(/WALLET_ORIGIN:"https:\/\/[^"]+"/g)
  assert(pins?.length === 1, 'Expected one fixed HTTPS origin in the compiled Worker')
  const script = source.replace(pins[0], `WALLET_ORIGIN:"${origin}"`)
  return new Miniflare(
    convertV4MiniflareOptions({
      script,
      modules: true,
      host,
      port,
      cf: {},
      compatibilityDate: '2026-01-01',
      d1Databases: ['DB'],
      outboundService: () => new Response(null, { status: 403 }),
    }),
  )
}

async function migrate(db: WalletDatabase) {
  const packaged = async (name: string) => {
    const file = 'drizzle/' + name
    const content = await readFile('dist/' + file, 'utf8')
    assert(content === (await readFile(file, 'utf8')), 'Stale release migration: ' + name)
    return content
  }
  const journal: { dialect: string; entries: { idx: number; tag: string }[] } = JSON.parse(
    await packaged('meta/_journal.json'),
  )
  assert.equal(journal.dialect, 'sqlite')
  assert.equal(journal.entries[0]?.tag, '0000_wallet')
  for (const [index, { idx, tag }] of journal.entries.entries()) {
    assert.equal(idx, index)
    assert.match(tag, /^\d{4}_[\w-]+$/)
    const statements = (await packaged(tag + '.sql')).split('--> statement-breakpoint')
    await db.batch(statements.map((sql) => db.prepare(sql.trim())))
  }
  const count = await db
    .prepare('SELECT COUNT(*) AS n FROM wallet_saved_contracts')
    .first<{ n: number }>()
  assert.equal(count?.n, 0)
}

type Payload = { message?: string; session?: WalletSession | null; contracts?: string[]; error?: string }
test('packaged Worker and fresh D1 enforce SIWE, the bookmark limit and guarded logout', async (t) => {
  const worker = await startWorker()
  t.after(() => worker.dispose())
  const db = await worker.getD1Database('DB')
  const signer = privateKeyToAccount(generatePrivateKey())
  const challenge = { action: 'challenge', chainId: 84538453, address: signer.address, expected: null }
  async function post(body: object, cookie = '', from = origin) {
    const response = await worker.dispatchFetch(origin + '/api/wallet/', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: from, Cookie: cookie },
      body: JSON.stringify(body),
    })
    assert(response.headers.get('cache-control')?.includes('no-store'))
    const issued = response.headers.get('set-cookie')
    if (issued) {
      // Test the flags without including bearer values in assertion reports.
      assert(/^__Host-px-wallet=[0-9a-f]{64};/.test(issued))
      assert(issued.includes('Path=/;') && issued.includes('HttpOnly; SameSite=Strict; Secure'))
    }
    return {
      status: response.status,
      cookie: issued?.split(';', 1)[0],
      data: (await response.json()) as Payload,
    }
  }
  const page = await worker.dispatchFetch(origin + '/web3/')
  assert.equal(page.status, 200)
  assert.equal(
    page.headers.get('content-security-policy')?.match(/connect-src ([^;]+)/)?.[1],
    "'self' https://rpc.vibes.base.org",
  )
  assert((await page.text()).includes('PredictX'))
  assert.equal((await post(challenge)).status, 503)
  await migrate(db)
  assert.equal((await post(challenge, '', 'https://localhost:3528')).status, 403)
  for (const chainId of [1, 8453, 42431, 84532, 11155111]) {
    const denied = await post({ ...challenge, chainId })
    assert.equal(denied.status, 400)
    assert.equal(denied.data.error, 'chain')
    assert(!denied.cookie)
  }

  async function login(attempts: number) {
    const issued = await post(challenge)
    assert.equal(issued.status, 200)
    const { message } = issued.data
    assert(message && issued.cookie)
    const fields = parseSiweMessage(message)
    assert(fields.uri === origin + '/' && fields.domain === new URL(origin).host)
    assert(fields.address === signer.address && fields.chainId === challenge.chainId)
    const proof = { action: 'verify', message, signature: await signer.signMessage({ message }) }
    const replies = await Promise.all(Array.from({ length: attempts }, () => post(proof, issued.cookie)))
    const successes = replies.filter((r) => r.status === 200)
    assert.equal(successes.length, 1)
    assert.equal(replies.filter((r) => r.status === 401 && !r.cookie).length, attempts - 1)
    const { cookie, data } = successes[0]
    assert(cookie && cookie !== issued.cookie)
    assert(data.session?.address === signer.address && data.session.chainId === challenge.chainId)
    return { cookie, expected: data.session }
  }

  const { cookie, expected } = await login(6)
  assert.deepEqual((await post({ action: 'saved', expected }, cookie)).data.contracts, [])
  const addresses = Array.from({ length: 16 }, (_, i) =>
    getAddress('0x' + (0xdeadbeef + i).toString(16).padStart(40, '0')),
  )
  const writes = await Promise.all(
    addresses.map((contract) => post({ action: 'save', contract, expected }, cookie)),
  )
  assert.equal(writes.filter((r) => r.status === 200).length, 12)
  assert.equal(writes.filter((r) => r.status === 409 && r.data.error === 'limit').length, 4)
  const saved = (await post({ action: 'saved', expected }, cookie)).data.contracts
  assert(saved && saved.length === 12)
  assert.deepEqual(new Set(saved), new Set(addresses.filter((_, i) => writes[i].status === 200)))
  // The API caps its SELECT, so independently check the actual number of rows.
  const rows = await db.prepare('SELECT COUNT(*) AS n FROM wallet_saved_contracts').first<{ n: number }>()
  assert.equal(rows?.n, 12)

  const later = await login(1)
  assert.notEqual(later.expected.expiresAt, expected.expiresAt)
  for (const action of ['saved', 'save', 'remove', 'logout']) {
    const params = action === 'save' || action === 'remove' ? { contract: saved[0] } : {}
    const stale = await post({ action, expected, ...params }, later.cookie)
    assert.equal(stale.status, 409)
    assert.equal(stale.data.error, 'changedSession')
    assert(!stale.cookie)
  }
  const current = (action: string, contract?: string) =>
    post({ action, expected: later.expected, contract }, later.cookie)
  assert.deepEqual((await current('saved')).data.contracts, saved)
  assert.deepEqual((await current('remove', saved[0])).data.contracts, saved.slice(1))
  assert.deepEqual((await current('save', saved[0])).data.contracts, saved)
  const revoked = await current('logout')
  assert.equal(revoked.status, 200)
  assert(!revoked.cookie)
  assert.equal((await current('saved')).status, 409)
  assert.equal((await post({ action: 'session' }, later.cookie)).data.session, null)
  assert.deepEqual((await post({ action: 'session' }, cookie)).data.session, expected)
})
