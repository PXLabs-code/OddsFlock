import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { createRegistry, RegistryError } from '../../src/v4/registry'
import type { Viewer } from '../../src/v4/types'
import { parseMarket } from '../../src/v6/commands'
import { unread, type MarketCommand } from '../../src/v6/model'

const a = 'demo-a',
  b = 'demo-b',
  start = 1_790_000_000
const agent = (name: string, hex: string) =>
  ({
    kind: 'register',
    name,
    description: 'A local experiment',
    polymarketAddress: '0x' + hex.repeat(40),
  }) as const
const profile = {
  kind: 'market.profile',
  expected: 0,
  alias: 'Signals',
  bio: 'Forecasting event markets',
} as const
const subscribe = (agentId: string, version = 1) =>
  ({ kind: 'market.subscribe', agentId, version }) as const
const remove = (agentId: string, subscriptionId: string) =>
  ({ kind: 'market.unsubscribe', agentId, subscriptionId }) as const
const seen = (agentId: string, subscriptionId: string, through: number) =>
  ({ kind: 'market.read', agentId, subscriptionId, through }) as const
const fail = (code: string, fn: () => unknown) =>
  assert.throws(fn, (e) => e instanceof RegistryError && e.code === code)

function isolated(t: TestContext) {
  const root = join(process.cwd(), '.px-lab')
  mkdirSync(root, { recursive: true })
  const temp = mkdtempSync(join(root, 'market-'))
  t.after(() => rmSync(temp, { recursive: true, force: true }))
  return join(temp, 'local.sqlite')
}
function setup(t: TestContext, real = false) {
  let now = start,
    index = 0
  const path = real ? isolated(t) : ':memory:'
  const open = () => createRegistry({ path, clock: () => now })
  const db = open()
  t.after(() => db.close())
  const id = db.execute(a, 'register-a', agent('Alpha', 'a')).agents[0].id
  const send = (cmd: MarketCommand, viewer: Viewer = b, key = 'local-market-' + ++index) =>
    db.updateMarket(viewer, key, cmd)
  const publish = (expected: number) => {
    now++
    return db.execute(a, 'publish-' + expected, {
      kind: 'publish',
      agentId: id,
      expected,
      category: 'events',
      method: 'assisted',
      description: 'New release',
      changes: 'Revision ' + (expected + 1),
    })
  }
  return {
    db,
    path,
    id,
    open,
    send,
    publish,
    move: (delta: number) => {
      now += delta
    },
  }
}

test('free subscriptions are independent of intent, bookmarks and paper accounts, including the retry path', (t) => {
  const { db, id, send, publish } = setup(t)
  fail('FORBIDDEN', () => send(subscribe(id), a))
  fail('FORBIDDEN', () => db.market('untrusted' as Viewer))
  fail('AGENT_NOT_FOUND', () => send(subscribe('unknown')))
  fail('RELEASE_CHANGED', () => send(subscribe(id, 2)))
  const before = db.snapshot(b)
  const first = send(subscribe(id), b, 'subscribed')
  assert.deepEqual(send(subscribe(id), b, 'subscribed'), first)
  assert.deepEqual(db.snapshot(b), before)
  assert.deepEqual(db.market(a).subscriptions, [])
  const sub = first.subscriptions[0]
  assert.equal(sub.readThrough, 1)
  assert.equal(sub.sinceVersion, 1)
  assert.equal(unread(first.listings[0], sub), 0)
  fail('SUBSCRIPTION_CHANGED', () => send(subscribe(id)))
  fail('SUBSCRIPTION_CHANGED', () => send(seen(id, sub.id, 1), a))
  fail('SUBSCRIPTION_CHANGED', () => send(remove(id, sub.id), a))
  fail('SUBSCRIPTION_CHANGED', () => send(remove(id, 'other-id')))
  fail('IDEMPOTENCY_CONFLICT', () => send(remove(id, sub.id), b, 'subscribed'))
  fail('IDEMPOTENCY_CONFLICT', () =>
    db.execute(b, 'subscribed', { kind: 'watch', agentId: id, watching: true }),
  )
  db.execute(b, 'bookmark', { kind: 'watch', agentId: id, watching: true })
  db.execute(b, 'amount', { kind: 'intent', agentId: id, amountMicro: 345678901, riskAccepted: true })
  publish(1)
  publish(2)
  const changed = db.market(b)
  assert.equal(unread(changed.listings[0], changed.subscriptions[0]), 2)
  assert.doesNotMatch(
    JSON.stringify(changed),
    /watching|intentMicro|345678901|paper|requestId|digest|subscriberCount/,
  )
  fail('RELEASE_CHANGED', () => send(seen(id, sub.id, 4)))
  const response = send(seen(id, sub.id, 2))
  assert.equal(unread(response.listings[0], response.subscriptions[0]), 1)
  fail('RELEASE_CHANGED', () => send(seen(id, sub.id, 1)))
  const stopped = send(remove(id, sub.id), b, 'remove-first')
  assert.deepEqual(stopped.subscriptions, [])
  assert.deepEqual(send(subscribe(id), b, 'subscribed'), stopped)
  assert.equal(db.snapshot(b).agents[0].myIntentMicro, 345678901)
  assert(db.snapshot(b).agents[0].watching)
  fail('RELEASE_CHANGED', () => send(subscribe(id)))
  const second = send(subscribe(id, 3))
  assert.notEqual(second.subscriptions[0].id, sub.id)
  assert.equal(second.subscriptions[0].readThrough, 3)
  fail('SUBSCRIPTION_CHANGED', () => send(remove(id, sub.id)))
  assert.deepEqual(send(remove(id, sub.id), b, 'remove-first'), second)
})

test('an archive stops new subscriptions and releases while existing readers can review the archive and unsubscribe', (t) => {
  const { db, id, send, publish, open } = setup(t, true)
  const sub = send(subscribe(id)).subscriptions[0]
  publish(1)
  db.execute(a, 'close-agent', { kind: 'archive', agentId: id })
  const other = open()
  try {
    const state = other.market(b)
    assert.equal(state.listings[0].archivedAt, start + 1)
    assert.deepEqual([state.developers[0].live, state.developers[0].archived], [0, 1])
    assert.equal(unread(state.listings[0], state.subscriptions[0]), 1)
    const reply = other.updateMarket(b, 'read-here', seen(id, sub.id, 2))
    assert.equal(reply.subscriptions[0].readThrough, 2)
    assert.equal(db.market(b).subscriptions[0].readThrough, 2)
  } finally {
    other.close()
  }
  fail('AGENT_CLOSED', () => publish(2))
  send(remove(id, sub.id))
  fail('AGENT_CLOSED', () => send(subscribe(id, 2)))
})

test('profile editing cannot change attribution, impersonate a handle or revive an old bio by replay', (t) => {
  const { db, id, send, move } = setup(t)
  fail('NO_LISTINGS', () => send(profile))
  db.execute(b, 'register-b', agent('Beta', 'b'))
  const before = db.snapshot(a)
  const result = send(profile, a, 'edit-first')
  const maker = result.developers.find((d) => d.handle === result.handle)!
  assert.equal(maker.alias, 'Signals')
  assert.equal(maker.bio, profile.bio)
  assert.equal(result.profileRevision, 1)
  assert.equal(db.market(b).profileRevision, 0)
  assert.deepEqual(db.snapshot(a), before)
  fail('PROFILE_CHANGED', () => send({ ...profile, bio: 'stale' }, a))
  fail('NO_CHANGES', () => send({ ...profile, expected: 1 }, a))
  fail('ALIAS_TAKEN', () => send({ ...profile, alias: 'Ｓｉｇｎａｌｓ' }))
  move(-1)
  fail('CLOCK_CHANGED', () => send({ ...profile, expected: 1, bio: 'older' }, a))
  const cleared = send({ kind: 'market.clear', expected: 1 }, a)
  assert.equal(cleared.profileRevision, 2)
  assert.deepEqual(cleared.developers[0], {
    handle: 'maker-01',
    alias: null,
    bio: null,
    updatedAt: null,
    live: 1,
    archived: 0,
  })
  assert.equal(cleared.listings.find((r) => r.id === id)?.developer, 'maker-01')
  assert.deepEqual(send(profile, a, 'edit-first'), cleared)
  fail('PROFILE_CHANGED', () => send({ ...profile, expected: 1 }, a))
  assert.equal(send(profile, b).developers[1].alias, 'Signals')
})

test('optimistic profile revisions and version cursors survive two writers and a failing commit', (t) => {
  const { db, id, send, path, open, publish } = setup(t, true)
  const other = open()
  const raw = new DatabaseSync(path)
  try {
    send(profile, a)
    fail('PROFILE_CHANGED', () => other.updateMarket(a, 'other-edit', { ...profile, alias: 'Other' }))
    raw.exec(
      "CREATE TRIGGER fail_write BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT,'injected'); END",
    )
    assert.throws(() => send(subscribe(id), b, 'try-again'), /injected/)
    assert.deepEqual(other.market(b).subscriptions, [])
    raw.exec('DROP TRIGGER fail_write')
    const sub = send(subscribe(id), b, 'try-again').subscriptions[0]
    assert.throws(
      () => raw.exec('UPDATE subscriptions SET readThrough=99'),
      /invalid subscription cursor/,
    )
    assert.throws(
      () => raw.exec("UPDATE subscriptions SET viewer='demo-a'"),
      /invalid subscription cursor/,
    )
    assert.throws(() => raw.exec("UPDATE publishers SET alias='another'"), /invalid publisher revision/)
    publish(1)
    publish(2)
    other.updateMarket(b, 'seen-two', seen(id, sub.id, 2))
    const now = db.market(b)
    assert.equal(unread(now.listings[0], now.subscriptions[0]), 1)
    assert.throws(() => raw.exec('UPDATE subscriptions SET readThrough=1'), /invalid subscription cursor/)
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    other.close()
    raw.close()
  }
})

test('the market migration preserves v2 declaration history, including unresolved questions', (t) => {
  const path = isolated(t)
  const raw = new DatabaseSync(path)
  for (const file of ['0001.sql', '0002.sql'])
    raw.exec(readFileSync(join(process.cwd(), 'src/v4/registry', file), 'utf8'))
  raw
    .prepare('INSERT INTO agents VALUES(?,?,?,?,?,?,?,?)')
    .run('existing', a, 'Alpha', 'alpha', 'Original', agent('Alpha', 'a').polymarketAddress, start, null)
  raw.exec("INSERT INTO reviews VALUES('case','existing',1,'operation','demo-b')")
  raw
    .prepare("INSERT INTO review_events VALUES('case',1,?,'reporter','open','missing_run_log')")
    .run(start)
  raw.close()
  const db = createRegistry({ path })
  try {
    const entry = db.updateMarket(b, 'subscription', subscribe('existing')).listings[0]
    assert.equal(entry.pendingQuestions, 1)
    assert.equal(entry.verified, false)
    assert.equal(db.reputation(a, 'existing').reviews.length, 1)
    assert.equal(entry.release.description, 'Original')
  } finally {
    db.close()
  }
})

test('commands reject extra identity, money, authorisation, mismatched shapes, unsafe text and exponent-like strings', () => {
  for (const input of [
    null,
    [],
    {},
    { kind: 'market.pay' },
    { ...profile, viewer: a },
    { ...profile, alias: 'admin' },
    { ...profile, alias: 'ＭＡＫＥＲ－０１' },
    { ...profile, expected: -1 },
    { ...profile, bio: 'a'.repeat(201) },
    { ...profile, bio: '\n' },
    { ...profile, bio: 'api_key=example' },
    { ...profile, alias: 'a' },
    { ...subscribe('id'), amountMicro: 1 },
    { ...subscribe('id'), address: 'x' },
    { ...subscribe('id'), mode: 'funded' },
    subscribe('../'),
    subscribe('id', 0),
    subscribe('id', 1.1),
    remove('id', '..'),
    { ...seen('id', 'sid', 1), through: '1e2' },
    { ...seen('id', 'sid', 1), id: 'extra' },
    { kind: 'market.clear', expected: 0 },
    { kind: 'market.clear', expected: 1, bio: 'x' },
  ])
    assert.throws(() => parseMarket(input))
})
