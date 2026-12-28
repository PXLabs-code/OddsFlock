import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readFileSync } from 'node:fs'
import { runInNewContext } from 'node:vm'
import { createHmac } from 'node:crypto'
import { mailReady, sendRegistrationCode } from '@/services/email/mail'

const env = {
  ODDSFLOCK_MAIL_URL: 'https://script.google.com/macros/s/test/exec',
  ODDSFLOCK_MAIL_SECRET: '7'.repeat(64),
}
const to = 'test@example.invalid'
const at = Math.floor(Date.now() / 1000)
const id = crypto.randomUUID()

test('only a deployed Apps Script endpoint is valid and invalid receipts or redirects fail closed', async (t) => {
  assert.equal(mailReady({}), false)
  assert.equal(mailReady({ ...env, ODDSFLOCK_MAIL_URL: env.ODDSFLOCK_MAIL_URL + '.invalid' }), false)
  const run = () => sendRegistrationCode(env, to, '012345', id, at)
  const mocked = t.mock.method(globalThis, 'fetch', async () =>
    Response.redirect('https://accounts.google.com/login', 302),
  )
  assert.equal(await run(), false)
  assert.equal(mocked.mock.callCount(), 1)
  mocked.mock.mockImplementation(async () => Response.json({ ok: true, id: 'different' }))
  assert.equal(await run(), false)
  mocked.mock.mockImplementation(async () => new Response('login'))
  assert.equal(await run(), false)
  mocked.mock.mockImplementation(async () =>
    Response.redirect('https://script.googleusercontent.com/macros/echo', 307),
  )
  assert.equal(await run(), false)
  assert.equal(mocked.mock.callCount(), 4)
})

test('actual Apps Script accepts only a single signed registration, with quota and optional tester restrictions', async (t) => {
  const storage = new Map<string, string>([['ODDSFLOCK_MAIL_SECRET', env.ODDSFLOCK_MAIL_SECRET]])
  let remaining = 1
  const messages: { to: string; body: string }[] = []
  const post = runInNewContext(readFileSync('scripts/google-mail/Code.gs', 'utf8') + '\ndoPost', {
    ContentService: {
      MimeType: { JSON: 'application/json' },
      createTextOutput: (s: string) => ({ setMimeType: () => s }),
    },
    Utilities: {
      base64Encode: (bytes: Buffer) => bytes.toString('base64'),
      Charset: { UTF_8: 'UTF-8' },
      computeHmacSha256Signature: (msg: string, key: string) =>
        createHmac('sha256', key).update(msg).digest(),
    },
    LockService: { getScriptLock: () => ({ tryLock: () => true, releaseLock: () => {} }) },
    PropertiesService: {
      getScriptProperties: () => ({
        getProperty: (k: string) => storage.get(k),
        setProperty: (k: string, v: string) => storage.set(k, v),
      }),
    },
    MailApp: {
      getRemainingDailyQuota: () => remaining,
      sendEmail: (msg: (typeof messages)[number]) => messages.push(msg),
    },
  }) as (e: { postData: { contents: string } }) => string
  t.mock.method(globalThis, 'fetch', async (_u: string, options: RequestInit) => {
    const contents = String(options.body)
    assert.equal(contents.includes(env.ODDSFLOCK_MAIL_SECRET), false)
    const fake = post({ postData: { contents: contents.replace('012345', '123456') } })
    assert.equal(JSON.parse(fake).ok, false)
    return new Response(post({ postData: { contents } }), {
      headers: { 'content-type': 'application/json; charset=utf-8' },
    })
  })
  const run = (time = at) => sendRegistrationCode(env, to, '012345', id, time)
  assert.equal(await run(at - 121), false)
  storage.set('ODDSFLOCK_TEST_EMAILS', 'no@example.invalid')
  assert.equal(await run(), false)
  storage.set('ODDSFLOCK_TEST_EMAILS', to)
  remaining = 0
  assert.equal(await run(), false)
  remaining = 1
  assert.equal(await run(), true)
  assert.equal(await run(), false)
  assert.equal(messages.length, 1)
  assert.equal(messages[0].to, to)
  assert.match(messages[0].body, /012345/)
  assert.ok(!storage.get('mail_recent')?.includes('012345'))
})
