import assert from 'node:assert/strict'
import { test } from 'node:test'
import { retryMs, warmFeed } from '../../scripts/discovery-round.mjs'
import { fingerprint, ranked, closingTime } from '../../src/features/leaderboard/integrity.ts'
import { target } from './fixtures.mjs'

// Virtual time, no network or sleeping. Each result is tied to one window.
function clock(once = false) {
  const start = Date.parse('2026-12-29T03:12:00Z')
  let at = start
  return {
    once,
    now: () => at,
    wait: async (ms) => {
      assert(ms >= 0 && ms < 660000)
      at += ms
    },
  }
}

test('a pending month yields to all other wallets and respects its own delay', async () => {
  const options = clock(),
    start = options.now(),
    seen = []
  const report = await warmFeed(
    'wallet',
    async ({ window }, timeout) => {
      assert(timeout > 0 && timeout <= 15000)
      seen.push([window, options.now() - start])
      return seen.length === 1 ? { status: 'PENDING', retry: 60000 } : { status: 'READY', board: window }
    },
    options,
  )
  assert.deepEqual(seen, [
    ['month', 0],
    ['day', 1500],
    ['week', 1500],
    ['all', 1500],
    ['month', 60000],
  ])
  assert.deepEqual(
    report.map((x) => x.board),
    ['month', 'day', 'week', 'all'],
  )
  assert.deepEqual(
    report.map((x) => x.attempts),
    [2, 1, 1, 1],
  )
})

test('rate limits cover the source, include HTTP date, preserve other feeds and disallow outsize timers', async () => {
  const options = clock(),
    start = options.now(),
    seen = []
  const date = new Date(start + 25000).toUTCString()
  assert.equal(retryMs(date, start), 25000)
  assert.equal(retryMs('25', start), 25000)
  assert.equal(retryMs('bogus', start), 0)
  const sample = await warmFeed(
    'agent',
    async ({ window }) => {
      seen.push([window, options.now() - start])
      return seen.length === 1
        ? { status: 'THROTTLED', retry: retryMs(date, start) }
        : { status: 'READY', board: window }
    },
    options,
  )
  assert.deepEqual(seen.slice(0, 2), [
    ['30d', 0],
    ['7d', 25000],
  ])
  assert(sample.every((s) => s.status === 'READY'))
  for (const once of [true, false]) {
    const status = await warmFeed(
      'wallet',
      async () => ({ status: 'THROTTLED', retry: retryMs('9'.repeat(360), start) }),
      clock(once),
    )
    assert.deepEqual(
      status.map((s) => s.attempts),
      [1, 0, 0, 0],
    )
    assert(status.every((s) => s.status === 'THROTTLED' && !s.board))
  }
})

test('single pass and time budget bound work under continuous pending and network failure', async () => {
  for (const source of ['agent', 'wallet']) {
    const single = await warmFeed(source, async () => ({ status: 'PENDING' }), clock(true))
    assert.deepEqual(
      single.map((x) => x.attempts),
      [1, 1, 1, 1],
    )
    const offline = await warmFeed(source, async () => ({ status: 'NETWORK' }), clock())
    assert.deepEqual(
      offline.map((x) => x.attempts),
      [3, 3, 3, 3],
    )
    const slow = await warmFeed(source, async () => ({ status: 'PENDING' }), clock())
    const attempts = slow.map((s) => s.attempts)
    assert(Math.max(...attempts) - Math.min(...attempts) <= 1)
    assert.equal(
      attempts.reduce((a, b) => a + b),
      source === 'wallet' ? 440 : 70,
    )
    assert(slow.every((s) => !s.board))
    const mixed = await warmFeed(
      source,
      async ({ window }) => ({
        status: window === 'all' || window === '1y' ? 'PENDING' : 'NETWORK',
      }),
      clock(),
    )
    assert.equal(
      mixed.reduce((n, x) => n + x.attempts, 0),
      source === 'wallet' ? 440 : 70,
    )
    assert(mixed.every((s) => !s.board))
  }
  await assert.rejects(
    warmFeed('other', async () => {}, clock()),
    /BAD_SOURCE/,
  )
})

function isolate(t, args) {
  const original = { args: process.argv, origin: process.env.WALLET_ORIGIN, code: process.exitCode }
  const origin = 'https://boards.invalid'
  const logs = []
  process.env.WALLET_ORIGIN = origin
  process.exitCode = 0
  process.argv = [process.execPath, 'scripts/refresh-discovery.mjs', ...args]
  t.mock.method(console, 'log', (x) => logs.push(x))
  t.after(() => {
    process.argv = original.args
    process.exitCode = original.code
    if (original.origin) process.env.WALLET_ORIGIN = original.origin
    else delete process.env.WALLET_ORIGIN
  })
  return { origin, logs }
}
test('one pass reports every window and never requests history, a private resource, a redirect or a second rate-limited sibling', async (t) => {
  const { origin, logs } = isolate(t, ['--once'])
  const calls = []
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input)
    calls.push([
      url.origin,
      url.pathname,
      url.searchParams.get('action'),
      init.credentials,
      init.redirect,
      Object.keys(init.headers),
    ])
    if (url.searchParams.get('source') === 'wallet')
      return new Response(null, { status: 429, headers: { 'retry-after': '120' } })
    return new Response('private-test-marker', { status: 403 })
  })
  await import('../../scripts/refresh-discovery.mjs?once')
  assert.equal(calls.length, 5)
  for (const call of calls)
    assert.deepEqual(call, [origin, '/api/v4/discover/', 'board', 'omit', 'error', ['X-OddsFlock']])
  const report = JSON.parse(logs[0])
  assert.equal(logs.length, 1)
  assert.equal(report.boards.length, 8)
  assert(report.boards.every((s) => s.status === (s.source === 'wallet' ? 'THROTTLED' : 'DENIED')))
  assert(!logs[0].includes('private-test-marker'))
  assert.equal(process.exitCode, 1)
})
test('shared quota cooldowns returned as 503 and stale 200 defer sibling periods', async (t) => {
  const { logs } = isolate(t, ['--once'])
  let count = 0
  t.mock.method(globalThis, 'fetch', async (input) => {
    count++
    return new Response(null, {
      status: new URL(input).searchParams.get('source') === 'wallet' ? 503 : 200,
      headers: { 'x-cache-status': 'stale', 'retry-after': '120' },
    })
  })
  await import('../../scripts/refresh-discovery.mjs?cooldown')
  assert.equal(count, 2)
  const { boards } = JSON.parse(logs[0])
  assert(boards.every((b) => b.status === 'THROTTLED'))
  assert.deepEqual(
    boards.map((b) => b.attempts),
    [1, 0, 0, 0, 1, 0, 0, 0],
  )
  assert.equal(process.exitCode, 1)
})

function syntheticBoard(input, now) {
  const q = new URL(input).searchParams,
    source = q.get('source'),
    window = q.get('window')
  const wallet = source === 'wallet',
    cutoff = wallet ? closingTime(window, now) : now
  const sample = {
    ...target(1),
    source,
    pnl: 1,
    roi: 0.1,
    cost: 10,
    accuracy: null,
    count: null,
    trend: [1],
  }
  if (wallet)
    sample.proof = {
      cutoff,
      start: window === 'all' ? 0 : cutoff - 86400 * { day: 1, week: 7, month: 30 }[window],
      buyMicro: 10e6,
      buyCount: 1,
      verifiedPages: 1,
      pages: [{ amount: 10e6, count: 1, digest: 'f'.repeat(64) }],
      openingMicro: 0,
      closingMicro: 1e6,
    }
  const board = ranked({
    rows: [sample],
    total: 1,
    source,
    window,
    at: now,
    cutoff,
    formula: wallet ? 'buys-v1' : 'olas-v1',
  })
  if (wallet)
    board.profitRows = [
      {
        ...target(1),
        source,
        pnl: 1,
        rank: 1,
        roi: null,
        cost: null,
        accuracy: null,
        count: null,
        trend: [],
      },
    ]
  return board
}

test('the monitor rejects malformed pages and false fresh statuses independently and redacts payloads', async (t) => {
  const { logs } = isolate(t, ['--boards-only'])
  const now = Math.floor(Date.now() / 1000)
  let n = 0
  t.mock.method(globalThis, 'fetch', async (input) => {
    n++
    const board = syntheticBoard(input, now)
    const { window } = board
    if (window === 'week') board.profitRows[0].address = 'untrusted'
    if (window === 'month') board.rows[0].proof.pages[0].amount--
    if (window === 'all') board.partial = true
    if (window === '30d') board.at = board.cutoff = now + 0.123
    if (window === '7d') board.profitRows = []
    if (window === '1y') board.rows[0].roiRank = 88
    const snapshot = await fingerprint(board)
    return Response.json(
      { ...board, snapshot, stale: window === '90d', refreshing: false },
      { headers: { 'x-cache-status': 'fresh' } },
    )
  })
  await import('../../scripts/refresh-discovery.mjs?boards')
  assert.equal(n, 8)
  const { boards } = JSON.parse(logs[0])
  assert.equal(boards.length, 8)
  assert.deepEqual(
    boards.filter((b) => b.status === 'READY').map((b) => b.window),
    ['day', '30d'],
  )
  assert(!logs[0].includes('Sample') && !logs[0].includes('0x'))
  assert.equal(process.exitCode, 1)
})

// Each synthetic request advances the clock. Sibling periods cover both
// network backoffs (3s, 9s) without sleeping or replacing the scheduler.
function bodyTest(t, respond) {
  const { logs } = isolate(t, ['--boards-only'])
  t.mock.method(console, 'error', (...args) => logs.push(args.join(' ')))
  t.mock.method(console, 'warn', (...args) => logs.push(args.join(' ')))
  const counts = new Map()
  let time = Date.parse('2026-12-29T03:12:00Z')
  t.mock.method(Date, 'now', () => time)
  t.mock.method(globalThis, 'fetch', async (input) => {
    time += 5000
    const board = syntheticBoard(input, time / 1000)
    const n = (counts.get(board.window) ?? 0) + 1
    counts.set(board.window, n)
    return respond(board, n)
  })
  return () => {
    assert.equal(logs.length, 1)
    assert.doesNotMatch(logs[0], /private-marker|Sample|0x/)
    const { boards } = JSON.parse(logs[0])
    assert.equal(boards.length, 8)
    for (const b of boards) assert.equal(b.attempts, counts.get(b.window))
    return boards
  }
}
const fresh = { headers: { 'x-cache-status': 'fresh' } }
function brokenBody(timeout) {
  return new Response(
    new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"private-marker":'))
      },
      pull(controller) {
        controller.error(
          timeout ? new DOMException('private-marker', 'TimeoutError') : new TypeError('private-marker'),
        )
      },
    }),
    fresh,
  )
}

test('interrupted and timed out fresh bodies can recover within the ordinary retry budget', async (t) => {
  const report = bodyTest(t, async (board, attempt) => {
    if (attempt === 1) return brokenBody(board.source === 'wallet')
    const snapshot = await fingerprint(board)
    return Response.json({ ...board, snapshot, stale: false, refreshing: false }, fresh)
  })
  await import('../../scripts/refresh-discovery.mjs?body-recovery')
  assert(report().every((b) => b.status === 'READY' && b.attempts === 2))
  assert.equal(process.exitCode, 0)
})

test('repeated body errors stop at three attempts while bad JSON and digests stop at one', async (t) => {
  const report = bodyTest(t, (board, attempt) => {
    if (board.source === 'wallet') return brokenBody(attempt % 2 === 0)
    if (['7d', '30d'].includes(board.window)) return new Response('{"private-marker":', fresh)
    return Response.json({ ...board, snapshot: '0'.repeat(64), stale: false, refreshing: false }, fresh)
  })
  await import('../../scripts/refresh-discovery.mjs?body-budget')
  for (const b of report()) {
    const network = b.source === 'wallet'
    assert.equal(b.status, network ? 'NETWORK' : 'REJECTED')
    assert.equal(b.attempts, network ? 3 : 1)
  }
  assert.equal(process.exitCode, 1)
})

test('a 202 without the refreshing marker or a 200 without status stops that period', async (t) => {
  const report = bodyTest(t, (board) => {
    if (board.source === 'agent') return Response.json({})
    return Response.json({}, { ...fresh, status: 202 })
  })
  await import('../../scripts/refresh-discovery.mjs?missing-refresh-marker')
  assert(report().every((b) => b.status === 'REJECTED' && b.attempts === 1))
  assert.equal(process.exitCode, 1)
})

test('a partial checkpoint cannot count as fresh on older Workers', async (t) => {
  const { logs } = isolate(t, ['--once'])
  const now = Math.floor(Date.now() / 1000)
  t.mock.method(globalThis, 'fetch', async (input) => {
    const board = syntheticBoard(input, now)
    if (board.window === 'month') {
      board.sample = board.total = 1000
      board.excluded = { 尚未核验: 999 }
    }
    return Response.json(
      { ...board, snapshot: await fingerprint(board), stale: false, refreshing: false },
      { headers: { 'x-cache-status': 'fresh' } },
    )
  })
  await import('../../scripts/refresh-discovery.mjs?unfinished-roi')
  const { boards } = JSON.parse(logs[0])
  assert.equal(boards.find((x) => x.window === 'month').status, 'REJECTED')
  assert.equal(boards.filter((x) => x.status === 'READY').length, 7)
  assert.equal(process.exitCode, 1)
})
