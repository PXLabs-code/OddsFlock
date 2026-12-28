// Only mutate disposable copies of this build, never the actual release directory.
import assert from 'node:assert/strict'
import test from 'node:test'
import {
  appendFileSync,
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { taskOrigin } from '../../scripts/task-origin.mjs'

const origin = 'https://oddsflock.invalid'
test('P1: public jobs require a single explicit HTTPS origin without credentials or a path', () => {
  assert.equal(taskOrigin(origin), origin)
  for (const value of [
    '',
    null,
    'http://localhost',
    'https://test.invalid/',
    'https://user@test.invalid',
    'https://user:pass@test.invalid',
    'https://test.invalid#other',
    'https://test.invalid?private',
    'https://test.invalid/path',
    'https://test.invalid:443',
    'https://test.invalid\n',
  ])
    assert.throws(() => taskOrigin(value))
})
test('P2: reject a mismatched origin, Worker, launcher, migration or journal before starting service', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'oddsflock-release-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const relative = (path) => join(root, path)
  writeFileSync(relative('package.json'), JSON.stringify({ type: 'module' }))
  mkdirSync(relative('scripts'))
  for (const src of ['scripts/vps.mjs', 'dist/drizzle', 'dist/server', 'dist/release.json'])
    cpSync(src, relative(src), { recursive: true })
  const entry = pathToFileURL(relative('scripts/vps.mjs')).href
  const { createApp, openStore } = await import(entry)
  const cfg = { origin, filename: ':memory:' }
  await assert.rejects(() => createApp({ ...cfg, origin: 'https://other.invalid' }), /WALLET_ORIGIN/)
  const control = await createApp(cfg)
  t.after(() => control.server.close())
  const basic = await control.dispatch(new Request(origin + '/'))
  assert.equal(basic.status, 200)
  await basic.body?.cancel()
  for (const file of [
    'dist/server/index.js',
    'dist/drizzle/meta/_journal.json',
    'dist/drizzle/0005_email_login.sql',
    'scripts/vps.mjs',
  ]) {
    const path = relative(file)
    const previous = readFileSync(path)
    appendFileSync(path, '\n')
    if (file.startsWith('scripts/'))
      await assert.rejects(() => import(entry + '?changed'), /Release digest mismatch/)
    else await assert.rejects(() => createApp(cfg), /Release digest mismatch/)
    writeFileSync(path, previous)
  }
  const dbfile = relative('newer.sqlite')
  const db = openStore(dbfile)
  await db.prepare("INSERT INTO odds_migrations VALUES('9999_extra','not-in-this-version')").all()
  db.close()
  assert.throws(() => openStore(dbfile), /migrations exceed/)
})

test('P3: jobs without an origin stop before making a request', async (t) => {
  const attempts = []
  t.mock.method(globalThis, 'fetch', async (url) => {
    attempts.push(url)
    throw Error('unexpected fetch')
  })
  const old = process.env.WALLET_ORIGIN
  delete process.env.WALLET_ORIGIN
  t.after(() => {
    if (old !== undefined) process.env.WALLET_ORIGIN = old
  })
  for (const job of ['paper-clock', 'refresh-discovery'])
    await assert.rejects(() => import('../../scripts/' + job + '.mjs?missing-origin'), /WALLET_ORIGIN/)
  assert.equal(attempts.length, 0)
})
