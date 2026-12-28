// Exercise the documented transfer with the live-in-test workerd fixture only.
// No production export, email, bind or network. The destination is a new QA SQLite file.
import assert from 'node:assert/strict'
import { createHash, randomBytes } from 'node:crypto'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createApp, openStore } from '../../scripts/vps.mjs'
import { key } from '../../src/types/model.ts'
import { depth, target } from './fixtures.mjs'

const origin = 'https://oddsflock.invalid'
const tables = [
  ['paper_accounts', 'owner'],
  ['paper_favorites', 'owner,target'],
  ['paper_history', 'id'],
  ['paper_sessions', 'digest'],
  ['paper_verification', 'owner'],
  ['paper_mail_limits', 'bucket'],
]
const select = ([name, order]) => 'SELECT * FROM ' + name + ' ORDER BY ' + order
function check(db) {
  assert.equal(db.prepare('PRAGMA integrity_check').get().integrity_check, 'ok')
  assert.equal(db.prepare('PRAGMA foreign_key_check').all().length, 0)
}

async function reenter(filename, accounts, mailbox) {
  const config = {
    origin,
    filename,
    mailUrl: 'https://script.google.com/macros/s/test/exec',
    mailSecret: randomBytes(32).toString('hex'),
  }
  let app = await createApp(config)
  const api = async (body, cookie = '') => {
    const res = await app.dispatch(
      new Request(origin + '/api/paper/', {
        headers: { 'X-OddsFlock': 'account', 'Content-Type': 'application/json', origin, cookie },
        method: body ? 'POST' : 'GET',
        body: body ? JSON.stringify(body) : undefined,
      }),
    )
    assert.equal(res.status, 200)
    return { data: await res.json(), cookie: res.headers.get('set-cookie')?.split(';')[0] }
  }
  const cookies = []
  try {
    for (const [i, old] of accounts.entries()) {
      assert.equal((await api(undefined, old.cookie)).data.status, 'anonymous')
      const email = '  ' + old.email.toUpperCase() + '  '
      assert.equal((await api({ action: 'send', email })).data.sent, true)
      const code = mailbox.get(old.email)
      assert.ok(code)
      const auth = await api({ action: 'verify', email, code })
      assert.ok(auth.data.authenticated && auth.cookie && auth.cookie !== old.cookie)
      cookies.push(auth.cookie)
      const after = (await api(undefined, auth.cookie)).data
      const before = await old.read()
      assert.equal(after.status, 'active')
      assert.ok(after.sessionId && after.sessionId !== before.sessionId)
      assert.equal(after.revision, before.revision)
      assert.deepEqual(after.account, before.account)
      assert.deepEqual(after.stars, before.stars)
      assert.deepEqual(after.history, before.history)
      assert.deepEqual(after.stars, [target(i + 1)])
    }
    const who = (await api(undefined, cookies[0])).data
    const closed = await api(
      {
        action: 'close',
        id: key(target(1)),
        asset: '1',
        maxShares: 20e6,
        revision: who.revision,
        sessionId: who.sessionId,
      },
      cookies[0],
    )
    assert.equal(closed.data.account.realized, -2e6)
    assert.equal(closed.data.account.cash, 998e6)
    assert.equal(closed.data.history.length, 2)
    app.server.close()
    app = await createApp(config)
    const [first, second] = await Promise.all(cookies.map(async (c) => (await api(undefined, c)).data))
    assert.deepEqual(first, closed.data)
    assert.equal(second.account.lots[0].shares, 40e6)
    assert.equal(second.account.cash, 980e6)
    assert.equal(second.history.length, 1)
    assert.deepEqual(second.stars, [target(2)])
    assert.equal((await accounts[0].read()).account.lots[0].shares, 20e6)
  } finally {
    app.server.close()
  }
}

export async function verifyTransfer(db, accounts) {
  assert.equal(JSON.parse(readFileSync('dist/release.json', 'utf8')).origin, origin)
  assert.ok(accounts.every((x) => x.email.endsWith('@example.invalid')))
  const guide = readFileSync('docs/vps.md', 'utf8').replaceAll('\r', '')
  const sql = guide.split('BEGIN IMMEDIATE;')[1].split('COMMIT;')[0]
  // Pin only the three insert statements. Never execute an arbitrary document or its paths.
  const digest = createHash('sha256').update(sql).digest('hex')
  assert.equal(digest, '9dc7ca7268cf58e1e64fcc6126388bcf4565e91a6928be8d868e47d09496e63b')
  const snapshot = await db.batch(tables.map((table) => db.prepare(select(table))))
  const rows = snapshot.map((r) => r.results)
  assert.deepEqual(
    rows.slice(0, 3).map((list) => list.length),
    [2, 2, 2],
  )
  assert.ok(rows.slice(3).every((list) => list.length > 0))
  const dir = mkdtempSync(join(tmpdir(), 'oddsflock-transfer-'))
  const source = join(dir, 'frozen.sqlite')
  const destination = join(dir, 'new.sqlite')
  const savedFetch = globalThis.fetch
  const mailbox = new Map()
  try {
    openStore(source).close()
    openStore(destination).close()
    const frozen = new DatabaseSync(source)
    try {
      for (const [i, [name]] of tables.entries()) {
        const keys = Object.keys(rows[i][0])
        assert.ok(keys.every((k) => /^[a-z_]+$/.test(k)))
        const put = frozen.prepare(
          'INSERT INTO ' +
            name +
            '(' +
            keys.join(',') +
            ') VALUES(' +
            keys.map(() => '?').join(',') +
            ')',
        )
        for (const row of rows[i]) put.run(...keys.map((k) => row[k]))
      }
      // Inject a lease in the disposable staging copy to prove it is cleared on import.
      frozen.exec('UPDATE paper_accounts SET lease=2000000000')
      check(frozen)
    } finally {
      frozen.close()
    }
    const dest = new DatabaseSync(destination)
    try {
      dest.exec('PRAGMA foreign_keys=ON')
      dest.prepare('ATTACH DATABASE ? AS src').run(source)
      dest.exec('BEGIN IMMEDIATE;' + sql + 'COMMIT;')
      dest.exec('DETACH DATABASE src')
      for (const [i, table] of tables.entries()) {
        const copied = dest
          .prepare(select(table))
          .all()
          .map((r) => ({ ...r }))
        assert.ok(JSON.stringify(copied) === JSON.stringify(i < 3 ? rows[i] : []), table[0])
      }
      check(dest)
    } finally {
      dest.close()
    }
    globalThis.fetch = async (input, init) => {
      const url = new URL(input)
      if (url.hostname === 'clob.polymarket.com') return Response.json([depth()])
      assert.equal(url.hostname, 'script.google.com')
      const { email, code, id } = JSON.parse(JSON.parse(init.body).message)
      assert.ok(email.endsWith('@example.invalid'))
      mailbox.set(email, code)
      return Response.json({ id, ok: true })
    }
    await reenter(destination, accounts, mailbox)
    const after = new DatabaseSync(destination, { readOnly: true })
    try {
      check(after)
      const ids = after
        .prepare('SELECT id FROM paper_history ORDER BY id')
        .all()
        .map((r) => r.id)
      assert.deepEqual(ids, [1, 2, 3])
      assert.equal(after.prepare('SELECT COUNT(*) AS n FROM paper_accounts').get().n, 2)
      console.log(
        'TRANSFER ' +
          JSON.stringify({
            copied: rows.slice(0, 3).map((list) => list.length),
            excludedTables: 3,
            oldCookiesRejected: 2,
            recovered: mailbox.size,
            historyAfter: ids.length,
            integrity: 'ok',
          }),
      )
    } finally {
      after.close()
    }
  } finally {
    globalThis.fetch = savedFetch
    rmSync(dir, { recursive: true, force: true })
  }
}
