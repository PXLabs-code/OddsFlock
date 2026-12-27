import { test, type TestContext } from 'node:test'
import assert from 'node:assert/strict'
import { join } from 'node:path'
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { createRegistry, parseRegistryCommand, RegistryError } from '../../src/v4/registry'
import type { RegistryCommand, Viewer } from '../../src/v4/types'
import { questions, reviewState } from '../../src/v5/reputation/model'
import { validPublicText } from '../../src/v4/public-text'

const a = 'demo-a',
  b = 'demo-b',
  start = 1_790_000_000
const address = '0x' + 'a'.repeat(40)
const register = {
  kind: 'register',
  name: 'Alpha',
  description: 'Original',
  polymarketAddress: address,
} as const
const publish = (agentId: string, expected = 1) =>
  ({
    kind: 'publish',
    agentId,
    expected,
    category: 'crypto',
    method: 'assisted',
    description: 'Updated',
    changes: 'Lower exposure',
  }) as const
const question = (agentId: string, version = 1) =>
  ({ kind: 'question', agentId, version, topic: 'attribution', reason: 'prior_history' }) as const
const fail = (code: string, work: () => unknown) =>
  assert.throws(work, (e) => e instanceof RegistryError && e.code === code)
function isolated(t: TestContext) {
  const dir = join(process.cwd(), '.px-lab')
  mkdirSync(dir, { recursive: true })
  const temp = mkdtempSync(join(dir, 'reputation-'))
  t.after(() => rmSync(temp, { force: true, recursive: true }))
  return join(temp, 'local.sqlite')
}
function setup(t: TestContext, persisted = false) {
  const path = persisted ? isolated(t) : ':memory:'
  let time = start,
    counter = 0
  const open = () => createRegistry({ clock: () => time, path })
  const db = open()
  t.after(() => db.close())
  const send = (command: RegistryCommand, viewer: Viewer = a, id = 'command-' + ++counter) =>
    db.execute(viewer, id, command)
  const agentId = send(register).agents[0].id
  return {
    path,
    db,
    send,
    open,
    agentId,
    tick: (offset: number) => {
      time += offset
    },
    history: (viewer: Viewer = a) => db.reputation(viewer, agentId),
  }
}

test('declarations are versioned, scoped to the original address and can never backdate or undo archival', (t) => {
  const { send, db, history, agentId, tick, open } = setup(t, true)
  const first = history().releases[0]
  assert.deepEqual(first, {
    version: 1,
    publishedAt: start,
    description: 'Original',
    category: 'unspecified',
    method: 'undeclared',
    changes: '',
  })
  const second = publish(agentId)
  fail('FORBIDDEN', () => send(second, b))
  tick(91)
  const snapshot = send(second, a, 'release-two')
  assert.equal(snapshot.agents[0].description, 'Updated')
  assert.equal(snapshot.agents[0].createdAt, start)
  assert.equal(snapshot.agents[0].polymarketAddress, address)
  assert.deepEqual(snapshot.agents[0].disclosure, {
    version: 2,
    publishedAt: start + 91,
    category: 'crypto',
    method: 'assisted',
    events: 0,
    outstanding: 0,
  })
  assert.deepEqual(send({ ...second, description: ' Updated ' }, a, 'release-two'), snapshot)
  fail('IDEMPOTENCY_CONFLICT', () => send({ ...second, method: 'manual' }, a, 'release-two'))
  const other = open()
  try {
    assert.deepEqual(other.reputation(b, agentId).releases, history().releases)
    fail('RELEASE_CHANGED', () => other.execute(a, 'stale-writer', second))
  } finally {
    other.close()
  }
  fail('NO_CHANGES', () => send(publish(agentId, 2)))
  const third = { ...publish(agentId, 2), changes: 'Narrow market list' }
  tick(-2)
  fail('CLOCK_CHANGED', () => send(third))
  tick(2)
  send(third)
  assert.deepEqual(
    history().releases.map((x) => x.version),
    [3, 2, 1],
  )
  assert.deepEqual(history().releases[2], first)
  tick(-80)
  send({ kind: 'archive', agentId })
  assert.equal(history().archivedAt, start + 91)
  fail('AGENT_CLOSED', () => send({ ...publish(agentId, 3), description: 'Reopened' }))
  assert.equal(history().releases.length, 3)
  fail('FORBIDDEN', () => db.reputation('other' as Viewer, agentId))
  fail('AGENT_NOT_FOUND', () => db.reputation(a, 'unknown'))
})

test('the challenger and author have separate actions and a referral can never become self-approval', (t) => {
  const { send, history, agentId, tick, db } = setup(t)
  const ask = question(agentId)
  fail('FORBIDDEN', () => send(ask))
  fail('RELEASE_NOT_FOUND', () => send(question(agentId, 2), b))
  const one = send(ask, b, 'first-question')
  assert.deepEqual(send(ask, b, 'first-question'), one)
  fail('QUESTION_EXISTS', () => send({ ...ask, reason: 'mixed_versions' }, b))
  const row = history(b).reviews[0]
  assert(row.mine)
  assert(!history().reviews[0].mine)
  assert.deepEqual(row.events, [
    { actor: 'reporter', at: start, action: 'open', reason: 'prior_history' },
  ])
  const caseId = row.id
  const answer = { kind: 'answer', agentId, caseId, expected: 1, reason: 'contested' } as const
  const refer = { kind: 'refer', agentId, caseId, expected: 1 } as const
  const withdraw = { kind: 'withdraw', agentId, caseId, expected: 1 } as const
  fail('FORBIDDEN', () => send(answer, b))
  fail('FORBIDDEN', () => send(withdraw))
  fail('QUESTION_NOT_FOUND', () => send({ ...answer, caseId: 'other' }))
  tick(1)
  send(answer)
  fail('QUESTION_CHANGED', () => send(refer, b))
  fail('QUESTION_CLOSED', () => send({ ...answer, expected: 2 }))
  send(publish(agentId))
  send({ kind: 'archive', agentId })
  tick(3)
  send({ ...refer, expected: 2 })
  fail('QUESTION_CLOSED', () => send({ ...refer, expected: 3 }, b))
  send({ ...withdraw, expected: 3 }, b)
  const archived = history()
  assert.equal(archived.reviews[0].version, 1)
  assert.deepEqual(
    archived.reviews[0].events.map((x) => x.action),
    ['open', 'answer', 'refer', 'withdraw'],
  )
  assert.deepEqual(reviewState(archived.reviews[0].events), {
    withdrawn: true,
    referred: true,
    answered: true,
    outstanding: true,
  })
  const summary = db.snapshot(a).agents[0].disclosure!
  assert.equal(summary.outstanding, 1)
  assert.equal(summary.events, 4)
  assert.equal(summary.version, 2)
  assert.doesNotMatch(
    JSON.stringify(archived),
    /demo-a|demo-b|myIntent|watching|verified|wallet|privateKey/,
  )
  fail('QUESTION_CLOSED', () => send({ ...refer, expected: 4 }))
})

test('a withdrawal is terminal, preserves the history, and leaves unrelated preferences and cases alone', (t) => {
  const { send, agentId, history, db } = setup(t)
  send({ kind: 'watch', agentId, watching: true }, b)
  send({ kind: 'intent', agentId, amountMicro: 1000000, riskAccepted: true }, b)
  for (const topic of Object.keys(questions) as (keyof typeof questions)[])
    send({ kind: 'question', agentId, version: 1, topic, reason: questions[topic][0] }, b)
  const q = history(b).reviews
  assert.equal(q.length, 4)
  const update = { agentId, caseId: q[1].id, expected: 1 }
  send({ kind: 'withdraw', ...update }, b)
  fail('QUESTION_CLOSED', () => send({ kind: 'answer', ...update, expected: 2, reason: 'contested' }))
  const summary = db.snapshot(a).agents[0]
  assert.equal(summary.disclosure?.outstanding, 3)
  assert.equal(summary.disclosure?.events, 5)
  assert.equal(summary.intentCount, 1)
  assert.equal(summary.myIntentMicro, 0)
  assert.equal(summary.intentMicro, null)
  assert.equal(summary.watchers, 1)
  assert.equal(db.snapshot(b).agents[0].myIntentMicro, 1000000)
  const second = { ...update, caseId: q[2].id }
  send({ kind: 'refer', ...second }, b)
  send({ kind: 'answer', ...second, expected: 2, reason: 'needs_context' })
  assert.equal(history().reviews.find((r) => r.id === q[2].id)?.events[2].actor, 'publisher')
})

test('strict inputs reject credentials, manipulated history, accusations based on trade direction and approvals', () => {
  const s = publish('x')
  const q = question('x')
  for (const invalid of [
    { ...s, verified: true },
    { ...s, publishedAt: start },
    { ...s, expected: 0 },
    { ...s, expected: 1.5 },
    { ...s, expected: '1' },
    { ...s, description: ' ' },
    { ...s, changes: 'a'.repeat(121) },
    { ...s, changes: '\n' },
    { ...s, category: 'other value' },
    { ...s, method: 'verified' },
    { ...q, reason: 'same_direction' },
    { ...q, reason: 'manual_overlap' },
    { ...q, reporter: b },
    { ...q, topic: '__proto__' },
    { ...q, topic: 'toString' },
    { ...q, reason: null },
    { ...q, kind: 'approve' },
    { ...q, attachment: 'document' },
    { kind: 'refer', caseId: 'case', agentId: 'id', expected: 1, actor: 'publisher' },
    { kind: 'answer', caseId: 'case', agentId: 'id', expected: 1, reason: 'verified' },
    { kind: 'withdraw', caseId: '../case', agentId: 'id', expected: 1 },
  ])
    fail('INVALID_INPUT', () => parseRegistryCommand(invalid))
  for (const text of [
    '0x' + 'd'.repeat(64),
    '助记词：示例',
    'API_KEY=sample',
    'Private Key: sample',
    'Bearer ' + 'm'.repeat(15),
  ]) {
    fail('PRIVATE_INPUT', () => parseRegistryCommand({ ...s, changes: text }))
    fail('PRIVATE_INPUT', () => parseRegistryCommand({ ...register, description: text }))
    assert.equal(validPublicText(text, 1, 180), false)
  }
  assert.equal(validPublicText('仅用公开 API 研究，不接受私钥', 1, 180), true)
})

function original(path: string) {
  const db = new DatabaseSync(path)
  db.exec(readFileSync(join(process.cwd(), 'src/v4/registry/0001.sql'), 'utf8'))
  db.prepare('INSERT INTO agents VALUES (?,?,?,?,?,?,?,?)').run(
    'original',
    a,
    register.name,
    'alpha',
    register.description,
    address,
    start,
    null,
  )
  db.prepare('INSERT INTO agents VALUES (?,?,?,?,?,?,?,?)').run(
    'retired',
    b,
    'Archived',
    'archived',
    'Terminated',
    '0x' + 'b'.repeat(40),
    start,
    start + 1,
  )
  db.prepare('INSERT INTO preferences VALUES (?,?,?,?,?)').run('original', b, 1, 2000000, start + 1)
  const digest = createHash('sha256').update(JSON.stringify(register)).digest('hex')
  db.prepare('INSERT INTO requests VALUES(?,?,?)').run(a, 'previous', digest)
  return db
}
test('atomic v1 upgrade preserves owner, name, original dates, old request IDs and private amounts without inferring automation', (t) => {
  const path = isolated(t)
  original(path).close()
  for (let i = 0; i < 2; i++) {
    const db = createRegistry({ path, clock: () => start + 100 })
    try {
      const current = db.execute(a, 'previous', register)
      assert.equal(current.agents.length, 2)
      const agent = current.agents.find((r) => r.id === 'original')!
      assert.equal(agent.createdAt, start)
      assert.equal(agent.myIntentMicro, 0)
      assert.equal(agent.intentMicro, null)
      assert.equal(agent.intentCount, 1)
      assert.equal(agent.watchers, 1)
      assert.equal(agent.disclosure?.method, 'undeclared')
      const other = db.snapshot(b).agents.find((r) => r.id === 'original')!
      assert.equal(other.myIntentMicro, 2000000)
      assert(other.watching)
      const history = db.reputation(a, 'retired')
      assert.equal(history.archivedAt, start + 1)
      assert.deepEqual(history.releases, [
        {
          version: 1,
          publishedAt: start,
          category: 'unspecified',
          method: 'undeclared',
          description: 'Terminated',
          changes: '',
        },
      ])
      fail('AGENT_CLOSED', () => db.execute(b, 'retry', publish('retired')))
    } finally {
      db.close()
    }
  }
  const raw = new DatabaseSync(path)
  try {
    assert.deepEqual(raw.prepare('PRAGMA foreign_key_check').all(), [])
    assert.equal(raw.prepare('SELECT count(*) n FROM releases').get()!.n, 2)
  } finally {
    raw.close()
  }
})
test('a failed migration rolls back new tables and triggers and rejects later unknown schemas', (t) => {
  const path = isolated(t)
  const db = original(path)
  try {
    db.exec('CREATE TABLE reviews(placeholder INTEGER)')
    const before = db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all()
    assert.throws(() => createRegistry({ path }), /already exists/)
    assert.equal(db.prepare('PRAGMA user_version').get()!.user_version, 1)
    assert.deepEqual(db.prepare('SELECT name,sql FROM sqlite_schema ORDER BY name').all(), before)
    db.exec('PRAGMA user_version=99')
    assert.throws(() => createRegistry({ path }), /UNSUPPORTED_REGISTRY_SCHEMA/)
    assert.equal(db.prepare('SELECT count(*) n FROM preferences').get()!.n, 1)
  } finally {
    db.close()
  }
})
test('writer rollback and SQLite triggers protect underlying release and case history', (t) => {
  const { agentId, history, path, send } = setup(t, true)
  const db = new DatabaseSync(path)
  try {
    db.exec("CREATE TRIGGER reject BEFORE INSERT ON requests BEGIN SELECT RAISE(ABORT,'injected'); END")
    assert.throws(() => send(question(agentId), b, 'open-case'), /injected/)
    assert.throws(() => send(publish(agentId)), /injected/)
    assert.deepEqual(history().reviews, [])
    assert.equal(history().releases.length, 1)
    db.exec('DROP TRIGGER reject')
    send(question(agentId), b, 'open-case')
    const id = history().reviews[0].id
    assert.throws(() => db.exec("UPDATE releases SET description='replaced'"), /permanent release/)
    assert.throws(() => db.exec('DELETE FROM releases'), /permanent release/)
    assert.throws(() => db.exec("UPDATE reviews SET reporter='demo-a'"), /fixed question/)
    assert.throws(() => db.exec('DELETE FROM reviews'), /fixed question/)
    assert.throws(() => db.exec('UPDATE review_events SET at=1'), /permanent review event/)
    assert.throws(() => db.exec('DELETE FROM review_events'), /permanent review event/)
    assert.throws(
      () =>
        db.prepare("INSERT INTO review_events VALUES (?,3,?,'publisher','refer',NULL)").run(id, start),
      /invalid review sequence/,
    )
    assert.throws(
      () =>
        db.prepare("INSERT INTO releases VALUES(?,4,?,'crypto','manual','x','y')").run(agentId, start),
      /invalid release sequence/,
    )
    assert.deepEqual(db.prepare('PRAGMA foreign_key_check').all(), [])
  } finally {
    db.close()
  }
})
