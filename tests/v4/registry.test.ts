import assert from 'node:assert/strict'
import { once } from 'node:events'
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { test, type TestContext } from 'node:test'
import { Worker } from 'node:worker_threads'
import { createRegistry, RegistryError } from '../../src/v4/registry'
import type { RegistryCommand, Viewer } from '../../src/v4/types'

const A = 'demo-a'
const B = 'demo-b'
const start = 1_800_000_000
const week = 7 * 86400
const address = (digit: string) => '0x' + digit.repeat(40)
const register = (name = 'Alpha', digit = 'a') =>
  ({
    kind: 'register',
    name,
    description: 'Polymarket public profile',
    polymarketAddress: address(digit),
  }) as const
const watch = (agentId: string, watching = true) => ({ kind: 'watch', agentId, watching }) as const
const intent = (agentId: string, amountMicro: number) =>
  amountMicro > 0
    ? ({ kind: 'intent', agentId, amountMicro, riskAccepted: true } as const)
    : ({ kind: 'intent', agentId, amountMicro } as const)
const archive = (agentId: string) => ({ kind: 'archive', agentId }) as const
const fails = (code: string, work: () => unknown) =>
  assert.throws(work, (e) => e instanceof RegistryError && e.code === code)

function setup(t: TestContext, persisted = false) {
  const root = join(process.cwd(), '.px-lab')
  if (persisted) mkdirSync(root, { recursive: true })
  const dir = persisted ? mkdtempSync(join(root, 'registry-test-')) : null
  const path = dir ? join(dir, 'profiles.sqlite') : ':memory:'
  let now = start,
    counter = 0
  const open = () => createRegistry({ path, clock: () => now })
  let db = open()
  t.after(() => {
    db.close()
    if (dir) rmSync(dir, { recursive: true, force: true })
  })
  return {
    path,
    read: (viewer: Viewer = A) => db.snapshot(viewer),
    send: (cmd: RegistryCommand, viewer: Viewer = A, id = 'request-' + ++counter) =>
      db.execute(viewer, id, cmd),
    tick: (seconds: number) => {
      now += seconds
    },
    reopen: () => {
      db.close()
      db = open()
    },
  }
}

test('only declared public profile fields persist and case variants cannot claim the same address', (t) => {
  const { send, read } = setup(t)
  assert.deepEqual(read(), { asOf: start, viewer: { id: A, nextCreationAt: 0 }, agents: [] })
  const base = register()
  for (const invalid of [
    { ...base, polymarketAddress: '0x' + '0'.repeat(40) },
    { ...base, polymarketAddress: '0x' + 'a'.repeat(39) },
    { ...base, polymarketAddress: '0x' + 'a'.repeat(64) },
    { ...base, polymarketAddress: address('g') },
    { ...base, polymarketAddress: ' https://example.invalid/' },
    { ...base, name: ' X ' },
    { ...base, name: 'a'.repeat(33) },
    { ...base, name: 'left\u202Eright' },
    { ...base, description: '   ' },
    { ...base, description: '\nnewline' },
    { ...base, description: '文'.repeat(181) },
    { ...base, creatorId: B },
    { ...base, privateKey: 'not a valid field' },
    { ...base, pnlMicro: 300 },
    { kind: 'reset' },
    null,
  ])
    fails('INVALID_INPUT', () => send(invalid as RegistryCommand, A, 'same'))
  fails('FORBIDDEN', () => read('other' as Viewer))
  fails('FORBIDDEN', () => send(base, 'other' as Viewer))
  fails('INVALID_INPUT', () => send(base, A, ' '))
  assert.equal(read().agents.length, 0)
  const first = send(register('   Alpha   ', 'A'), A, 'same')
  const agent = first.agents[0]
  assert.equal(first.viewer.nextCreationAt, start + week)
  assert.deepEqual(agent, {
    id: agent.id,
    name: 'Alpha',
    description: base.description,
    creatorId: A,
    polymarketAddress: address('a'),
    createdAt: start,
    archivedAt: null,
    watchers: 0,
    intentCount: 0,
    intentMicro: 0,
    watching: false,
    myIntentMicro: 0,
    disclosure: {
      version: 1,
      publishedAt: start,
      method: 'undeclared',
      category: 'unspecified',
      outstanding: 0,
      events: 0,
    },
  })
  // Retrying a normalized body in a different property order reuses the original registration.
  assert.deepEqual(
    send(
      {
        name: 'Alpha',
        description: base.description,
        kind: 'register',
        polymarketAddress: base.polymarketAddress,
      },
      A,
      'same',
    ),
    first,
  )
  fails('IDEMPOTENCY_CONFLICT', () => send(register('Other', 'b'), A, 'same'))
  fails('ADDRESS_TAKEN', () => send(register('Other', 'a'), B))
  fails('NAME_TAKEN', () => send(register('ＡＬＰＨＡ', 'b'), B))
  const second = send(register('中文', 'b'), B, 'same')
  assert.equal(second.agents.length, 2)
})

test('each creator waits seven real days, can have three active entries and keeps archived history', (t) => {
  const { send, tick, read } = setup(t)
  const id = send(register()).agents[0].id
  tick(week - 1)
  fails('CREATION_COOLDOWN', () => send(register('Beta', 'b')))
  tick(1)
  send(register('Beta', 'b'))
  tick(week)
  send(register('Gamma', 'c'))
  fails('CREATOR_LIMIT', () => send(register('Delta', 'd')))
  fails('FORBIDDEN', () => send(archive(id), B))
  const after = send(archive(id))
  assert.equal(after.agents.find((a) => a.id === id)!.archivedAt, start + 2 * week)
  fails('AGENT_CLOSED', () => send(archive(id)))
  fails('CREATION_COOLDOWN', () => send(register('Delta', 'd')))
  fails('ADDRESS_TAKEN', () => send(register('Other', 'A'), B))
  fails('NAME_TAKEN', () => send(register('alpha', 'f'), B))
  tick(week)
  send(register('Delta', 'd'))
  assert.equal(read().agents.length, 4)
  assert.equal(read().agents.filter((a) => a.archivedAt === null).length, 3)
})

test('follows and nonbinding USD intentions are independent and only the current viewer sees personal fields', (t) => {
  const { send, read } = setup(t)
  const id = send(register()).agents[0].id
  fails('FORBIDDEN', () => send(watch(id)))
  fails('FORBIDDEN', () => send(intent(id, 100)))
  fails('AGENT_NOT_FOUND', () => send(watch('missing'), B))
  fails('AGENT_NOT_FOUND', () => send(intent('missing', 1), B))
  fails('INVALID_INPUT', () => send({ ...watch(id), watching: 1 } as unknown as RegistryCommand, B))
  for (const amountMicro of [-1, 1.5, Infinity, NaN, 2 ** 53])
    fails('INVALID_INPUT', () => send(intent(id, amountMicro), B))
  for (const riskAccepted of [undefined, false, 'yes'])
    fails('RISK_REQUIRED', () =>
      send({ kind: 'intent', agentId: id, amountMicro: 1, riskAccepted } as RegistryCommand, B),
    )
  const following = send(watch(id), B).agents[0]
  assert(following.watching)
  assert.equal(following.watchers, 1)
  assert.equal(following.intentCount, 0)
  assert.equal(send(watch(id), B).agents[0].watchers, 1)
  const original = send(intent(id, 123_456_789), B, 'offer').agents[0]
  assert.equal(original.myIntentMicro, 123_456_789)
  assert.equal(original.intentCount, 1)
  assert.equal(original.intentMicro, null)
  assert.deepEqual(read(A).agents[0], { ...original, watching: false, myIntentMicro: 0 })
  fails('RISK_REQUIRED', () => send({ kind: 'intent', agentId: id, amountMicro: 2 }, B))
  assert.equal(read(B).agents[0].myIntentMicro, 123_456_789)
  const replaced = send(intent(id, 2), B).agents[0]
  assert.equal(replaced.intentMicro, null)
  assert.equal(replaced.intentCount, 1)
  assert.equal(send(watch(id, false), B).agents[0].myIntentMicro, 2)
  assert.equal(read(A).agents[0].watchers, 0)
  send(watch(id), B)
  const withdrawn = send(intent(id, 0), B)
  assert.equal(withdrawn.agents[0].intentMicro, 0)
  assert.equal(withdrawn.agents[0].intentCount, 0)
  assert.equal(withdrawn.agents[0].watchers, 1)
  // A delayed retry after withdrawal must not revive the old interest.
  assert.deepEqual(send(intent(id, 123_456_789), B, 'offer'), withdrawn)
  fails('IDEMPOTENCY_CONFLICT', () => send(intent(id, 1), B, 'offer'))
})

test('archiving clears all interest once, keeps optional watches, and never allows reopening or reassignment', (t) => {
  const { send, read, path, tick } = setup(t, true)
  const first = send(register()).agents[0].id
  tick(week)
  const second = send(register('Second', 'b')).agents[0].id
  send(watch(first), B)
  send(intent(first, 100), B)
  send(intent(second, 200), B)
  const result = send(archive(first), A, 'archive')
  assert.deepEqual(send(archive(first), A, 'archive'), result)
  const entry = read(B).agents.find((a) => a.id === first)!
  assert.equal(entry.myIntentMicro, 0)
  assert.equal(entry.intentCount, 0)
  assert.equal(entry.watchers, 1)
  assert.equal(read(B).agents.find((a) => a.id === second)!.myIntentMicro, 200)
  send(intent(first, 0), B)
  send(archive(second))
  assert(read(B).agents.every((a) => a.intentMicro === 0 && a.intentCount === 0))
  fails('AGENT_CLOSED', () => send(intent(first, 1), B))
  fails('AGENT_CLOSED', () => send(watch(second), B))
  const raw = new DatabaseSync(path)
  try {
    assert.throws(() => raw.prepare('DELETE FROM agents WHERE id=?').run(first), /permanent registration/)
    assert.throws(
      () => raw.prepare('UPDATE agents SET name=? WHERE id=?').run('Renamed', first),
      /permanent registration/,
    )
    assert.throws(
      () => raw.prepare('UPDATE agents SET archivedAt=NULL WHERE id=?').run(first),
      /permanent archive/,
    )
    assert.throws(
      () => raw.exec('UPDATE preferences SET intentMicro=1,acceptedAt=1'),
      /unavailable agent/,
    )
    send(watch(first, false), B)
    assert.equal(raw.prepare('SELECT count(*) n FROM preferences').get()!.n, 0)
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    raw.close()
  }
})

test('request markers and mutations commit together and survive close and reopen', (t) => {
  const { path, send, read, reopen } = setup(t, true)
  const raw = new DatabaseSync(path)
  try {
    assert.deepEqual(
      raw
        .prepare("SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name")
        .all()
        .map((r) => r.name),
      [
        'agents',
        'preferences',
        'publishers',
        'releases',
        'requests',
        'review_events',
        'reviews',
        'subscriptions',
      ],
    )
    raw.exec("CREATE TRIGGER inject BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT,'injected'); END")
    assert.throws(() => send(register(), A, 'first'), /injected/)
    assert.equal(read().agents.length, 0)
    raw.exec('DROP TRIGGER inject')
  } finally {
    raw.close()
  }
  const id = send(register(), A, 'first').agents[0].id
  send(watch(id), B)
  const expected = send(intent(id, 1), B, 'first')
  reopen()
  assert.deepEqual(read(B), expected)
  assert.deepEqual(send(intent(id, 1), B, 'first'), expected)
  assert.equal(send(register(), A, 'first').agents.length, 1)
  fails('IDEMPOTENCY_CONFLICT', () => send(intent(id, 2), B, 'first'))
  const unrelated = join(path + '-other')
  const other = new DatabaseSync(unrelated)
  try {
    other.exec('CREATE TABLE existing(data TEXT)')
    assert.throws(() => createRegistry({ path: unrelated }), /UNSUPPORTED_REGISTRY_SCHEMA/)
    assert.equal(other.prepare('SELECT count(*) n FROM sqlite_schema').get()!.n, 1)
  } finally {
    other.close()
  }
})

test('two concurrent writers cannot both claim a public address', async (t) => {
  const { path, read } = setup(t, true)
  const gate = new Int32Array(new SharedArrayBuffer(4))
  const workers = [A, B].map(
    (viewer) =>
      new Worker(
        `
    require('tsx/cjs')
    const {parentPort,workerData:{viewer,path,gate,cmd}}=require('node:worker_threads')
    const registry=require('./src/v4/registry').createRegistry({path})
    parentPort.postMessage('ready')
    Atomics.wait(gate,0,0,10000)
    try {
      registry.execute(viewer,'race',cmd)
      parentPort.postMessage('accepted')
    } catch (error) {
      parentPort.postMessage(error.code)
    } finally {
      registry.close()
    }
  `,
        {
          eval: true,
          workerData: { viewer, path, gate, cmd: register(viewer, viewer === A ? 'a' : 'A') },
        },
      ),
  )
  try {
    await Promise.all(workers.map((worker) => once(worker, 'message')))
    const done = Promise.all(workers.map((worker) => once(worker, 'message')))
    Atomics.store(gate, 0, 1)
    Atomics.notify(gate, 0)
    assert.deepEqual((await done).flat().sort(), ['ADDRESS_TAKEN', 'accepted'])
    assert.equal(read().agents.length, 1)
  } finally {
    await Promise.all(workers.map((worker) => worker.terminate()))
  }
})
