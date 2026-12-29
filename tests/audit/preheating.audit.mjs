import assert from 'node:assert/strict'
import { test } from 'node:test'
import timers from 'node:timers/promises'
import { hourlyBudget, retryMs, warmFeed, warmTrades } from '../../scripts/discovery-round.mjs'
import { fingerprint, ranked, closingTime } from '../../src/features/leaderboard/integrity.ts'
import { target } from './fixtures.mjs'

// Virtual time, no network or sleeping. Each result is tied to one window.
function clock(once = false, start = '2026-12-29T03:12:00Z') {
  let at = Date.parse(start)
  return {
    once,
    now: () => at,
    wait: async (ms) => {
      assert(ms >= 0 && ms < 48 * 60000)
      at += ms
    },
  }
}

function scheduled(start = '2026-12-29T07:06:00Z') {
  const time = clock(false, start)
  return { ...time, hourly: hourlyBudget(time.now()) }
}

test('an early hourly launch waits out the wallet grace period while the other source can run', async () => {
  const options = scheduled('2026-12-29T07:01:35Z')
  const seen = []
  const read = async ({ source }) => {
    seen.push([source, new Date(options.now()).toISOString()])
    return { status: 'READY' }
  }
  await warmFeed('agent', read, options)
  await warmFeed('wallet', read, options)
  assert.equal(seen.length, 8)
  assert.deepEqual(seen[0], ['agent', '2026-12-29T07:01:35.000Z'])
  assert.deepEqual(seen[4], ['wallet', '2026-12-29T07:04:05.000Z'])
  // Neither guest acceptance nor a single-pass probe inherits the long wait.
  for (const once of [false, true]) {
    const fast = clock(once, '2026-12-29T07:01:35Z')
    const start = fast.now()
    await warmFeed('wallet', async () => ({ status: 'READY' }), fast)
    assert.equal(fast.now(), start)
  }
})

test('an early timer wakeup cannot skip a service deadline or strand a recoverable board', async () => {
  const options = scheduled()
  const calls = []
  const report = await warmFeed(
    'wallet',
    async () => {
      calls.push(options.now() - options.hourly.start)
      return calls.length === 1 ? { status: 'THROTTLED', retry: 28500 } : { status: 'READY' }
    },
    { ...options, wait: (ms) => options.wait(ms - 1) },
  )
  assert.deepEqual(calls, [0, 28500, 28500, 28500, 28500])
  assert(report.every((r) => r.status === 'READY'))
})

test('four cold wallet boards can finish in one budget with repeated source limits and old payloads', async () => {
  // Each launch starts one draft. Subsequent polls allow batches of six
  // candidates. These are workload sizes, not production responses.
  const left = { day: 138, week: 180, month: 240, all: 402 }
  const starts = new Set()
  const limits = new Set([4, 5, 6, 35, 77, 103, 129, 165])
  const options = scheduled('2026-12-29T07:01:35Z')
  let earliest = 0
  const calls = []
  const report = await warmFeed(
    'wallet',
    async ({ window }, timeout) => {
      assert(timeout > 0 && timeout <= 15000)
      assert(options.now() >= earliest)
      calls.push(window)
      await options.wait(900)
      if (limits.has(calls.length)) {
        earliest = options.now() + 21000
        return { status: 'THROTTLED', retry: 21000 }
      }
      if (calls.length === 16) return { status: 'STALE' }
      if (!starts.has(window)) starts.add(window)
      else if (left[window]) left[window] -= 6
      else return { status: 'READY', board: window }
      earliest = options.now() + 8000
      return { status: 'PENDING' }
    },
    options,
  )
  assert.deepEqual(calls.slice(0, 4), ['month', 'day', 'week', 'all'])
  assert.deepEqual(Object.values(left), [0, 0, 0, 0])
  assert.equal(calls.length, 160 + 8 + 1 + limits.size)
  assert.equal(
    report.reduce((n, r) => n + r.throttles, 0),
    limits.size,
  )
  assert(report.every((r) => r.status === 'READY' && r.board === r.window))
  const elapsed = options.now() - options.hourly.start
  assert(elapsed > 660000 && elapsed < 40 * 60000, String(elapsed))
})

test('latency and intermittent limits can take over 40 minutes without consuming the trade budget', async () => {
  const limits = new Set([
    12, 42, 47, 56, 64, 75, 80, 87, 89, 95, 99, 102, 110, 121, 137, 142, 162, 174, 191,
  ])
  for (const latency of [2200, 2700, 3200]) {
    const time = scheduled()
    const remaining = { day: 31, week: 39, month: 45, all: 75 }
    let calls = 0,
      earliest = 0
    const results = await warmFeed(
      'wallet',
      async ({ window }, timeout) => {
        assert(time.now() >= earliest && timeout >= latency)
        await time.wait(latency)
        if (limits.has(++calls)) {
          earliest = time.now() + 16000
          return { status: 'THROTTLED', retry: 16000 }
        }
        return { status: --remaining[window] === 0 ? 'READY' : 'PENDING' }
      },
      time,
    )
    assert.equal(calls, 209)
    assert(results.every((s) => s.status === 'READY'))
    const elapsed = time.now() - time.hourly.start
    assert(elapsed > 40 * 60000 && elapsed < 45 * 60000)
    assert(time.hourly.deadline - time.now() >= 8 * 60000)
    assert.equal(time.hourly.deadline - time.hourly.start, 53 * 60000)
  }
})

test('an hourly source is bounded under constant waiting, rate limits, and a late launch', async () => {
  for (const source of ['wallet', 'agent']) {
    const options = scheduled()
    const delayed = await warmFeed(source, async () => ({ status: 'PENDING' }), options)
    const attempts = delayed.map((r) => r.attempts)
    assert(Math.max(...attempts) - Math.min(...attempts) <= 1)
    assert.equal(
      attempts.reduce((a, b) => a + b),
      source === 'wallet' ? 300 : 70,
    )
    assert(options.now() - options.hourly.start < (source === 'wallet' ? 40 : 5) * 60000)
  }
  const blocked = scheduled()
  const limited = await warmFeed('wallet', async () => ({ status: 'THROTTLED' }), blocked)
  assert(limited.every((r) => r.status === 'THROTTLED' && r.attempts === 2))
  assert(blocked.now() - blocked.hourly.start < 10 * 60000)
  const late = scheduled('2026-12-29T07:59:55Z')
  const result = await warmFeed(
    'wallet',
    async (_p, timeout) => {
      assert.equal(timeout, 5000)
      await late.wait(timeout)
      return { status: 'READY', board: 'late' }
    },
    late,
  )
  assert(result.every((r) => r.status === 'TIME_LIMIT' && !r.board))
  assert.equal(
    result.reduce((n, r) => n + r.attempts, 0),
    1,
  )
})

function roster(now, source = 'wallet') {
  return Array.from({ length: 4 }, (_, i) => {
    const candidates = Array.from({ length: 24 }, (_, j) => target(100 * i + j + 1))
    const board = { at: now / 1000, rows: source === 'agent' ? candidates : [target(999)] }
    if (source === 'wallet') board.profitRows = candidates
    return { source, board, status: 'READY' }
  })
}

test('trade pages resume after a late board cooldown and repeated limits, with no identity in diagnostics', async () => {
  const options = scheduled()
  const { hourly, now } = options
  const data = roster(now())
  let reads = 0
  const result = await warmFeed(
    'wallet',
    async () => {
      reads++
      if (reads <= 3) return data[reads - 1]
      if (reads === 4) return { status: 'PENDING', retry: 45 * 60000 - 10000 }
      return { status: 'THROTTLED', retry: 30000 }
    },
    options,
  )
  assert.equal(reads, 5)
  let earliest = hourly.start + 45 * 60000 + 20000
  const seen = new Map()
  let calls = 0
  const pages = await warmTrades(
    'wallet',
    [...result, result[0], ...roster(now(), 'agent')],
    async ({ address, source, action }) => {
      assert.equal(action, 'trades')
      assert.equal(source, 'wallet')
      assert(now() >= earliest)
      assert.notEqual(address, target(999).address)
      calls++
      if (calls <= 2) {
        earliest = now() + 24000
        return { status: 'THROTTLED', retry: 24000 }
      }
      if (seen.has(address)) {
        assert(now() - seen.get(address) < 120000)
        return { status: 'READY' }
      }
      seen.set(address, now())
      return { status: 'PENDING' }
    },
    options,
  )
  assert.equal(seen.size, 63)
  assert.deepEqual(pages, {
    source: 'wallet',
    planned: 63,
    completed: 63,
    throttled: false,
    throttles: 2,
    attempts: 128,
  })
  assert(now() < hourly.deadline)
})

test('trade budgets do not multiply by roster length or override upstream deadlines and expired boards', async () => {
  const options = scheduled()
  const wait = await warmTrades(
    'wallet',
    roster(options.now()),
    async () => ({ status: 'PENDING' }),
    options,
  )
  assert.equal(wait.planned, 84)
  assert.equal(wait.completed, 0)
  assert.equal(wait.attempts, 320)
  assert(options.now() - options.hourly.start < 8 * 60000)
  const another = scheduled()
  const overflow = await warmTrades(
    'agent',
    roster(another.now(), 'agent'),
    async () => ({ status: 'THROTTLED', retry: Infinity }),
    another,
  )
  assert.equal(overflow.planned, 28)
  assert(overflow.throttled && overflow.completed === 0 && overflow.attempts === 1)
  assert.equal(another.now(), another.hourly.start)
  const short = scheduled()
  const expiring = await warmTrades(
    'agent',
    roster(short.now() - 5390000, 'agent'),
    async () => ({ status: 'THROTTLED', retry: 12000 }),
    short,
  )
  assert.equal(expiring.attempts, 1)
  assert.equal(expiring.completed, 0)
})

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
  const progress = []
  process.env.WALLET_ORIGIN = origin
  process.exitCode = 0
  process.argv = [process.execPath, 'scripts/refresh-discovery.mjs', ...args]
  t.mock.method(console, 'log', (x) => logs.push(x))
  t.mock.method(console, 'error', (x) => progress.push(JSON.parse(x)))
  t.after(() => {
    process.argv = original.args
    process.exitCode = original.code
    if (original.origin) process.env.WALLET_ORIGIN = original.origin
    else delete process.env.WALLET_ORIGIN
  })
  return { origin, logs, progress }
}
test('one pass reports every window and never requests history, a private resource, a redirect or a second rate-limited sibling', async (t) => {
  const { origin, logs, progress } = isolate(t, ['--once'])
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
  assert.deepEqual(progress, [])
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

test('the hourly CLI recovers stale, refreshing, 503 and repeated 429 responses before warming both feeds', async (t) => {
  const { origin, logs, progress } = isolate(t, [])
  const time = scheduled()
  t.mock.method(Date, 'now', time.now)
  let tick,
    cleared = false
  const timer = { unref: () => timer }
  t.mock.method(globalThis, 'setInterval', (emit, ms) => {
    assert.equal(ms, 45000)
    tick = emit
    return timer
  })
  t.mock.method(globalThis, 'clearInterval', (handle) => {
    assert.equal(handle, timer)
    cleared = true
  })
  t.mock.method(timers, 'setTimeout', async (ms) => {
    const n = requests.length
    await time.wait(ms)
    tick()
    assert.equal(requests.length, n)
  })
  const requests = []
  let wallet = 0,
    trades = 0,
    resume = 0
  t.mock.method(globalThis, 'fetch', async (input, init) => {
    const url = new URL(input)
    const source = url.searchParams.get('source')
    const action = url.searchParams.get('action')
    requests.push({ source, action, origin: url.origin, init, at: time.now(), resume })
    const delayed = (status, tag, seconds) => {
      resume = time.now() + seconds * 1000
      const headers = { 'x-cache-status': tag }
      // HTTP dates have whole-second precision. Round up the fake server's deadline.
      if (status === 429) resume = Math.ceil(resume / 1000) * 1000
      if (seconds)
        headers['retry-after'] = status === 429 ? new Date(resume).toUTCString() : String(seconds)
      return new Response('private-marker', { status, headers })
    }
    if (action === 'trades') {
      if (source === 'wallet' && !trades++) return delayed(429, 'stale', 42)
      return Response.json({ rows: [], stale: false, refreshing: false, at: time.now() / 1000 }, fresh)
    }
    if (source === 'wallet') {
      wallet++
      if (wallet === 1) return delayed(429, 'stale', 24)
      if (wallet === 2) return delayed(503, 'stale', 35)
      if (wallet === 3) return delayed(200, 'stale', 2)
      if (wallet === 4) return delayed(200, 'stale', 0)
      if (wallet === 5) return delayed(202, 'refreshing', 1)
      if (wallet === 6) return delayed(200, 'refreshing', 0)
    }
    const board = syntheticBoard(input, Math.floor(time.now() / 1000))
    return Response.json(
      { ...board, snapshot: await fingerprint(board), stale: false, refreshing: false },
      fresh,
    )
  })
  await import('../../scripts/refresh-discovery.mjs?hourly')
  assert.equal(cleared, true)
  assert.deepEqual(progress[0], {
    scope: 'PUBLIC_WARM_PROGRESS',
    phase: 'BOARDS',
    elapsedSeconds: 0,
    deadlineUTC: new Date(time.hourly.deadline).toISOString(),
    wallet: { requests: 0, boards: 0, trades: 0, throttles: 0 },
    agent: { requests: 0, boards: 0, trades: 0, throttles: 0 },
  })
  assert(progress.some((p) => p.phase === 'BOARDS' && p.elapsedSeconds > 0 && p.wallet.throttles > 0))
  const turn = progress.find((p) => p.phase === 'TRADES')
  assert.deepEqual(turn.wallet, { requests: 10, boards: 4, trades: 0, throttles: 3 })
  assert.deepEqual(turn.agent, { requests: 4, boards: 4, trades: 0, throttles: 0 })
  assert(progress.some((p) => p.phase === 'TRADES' && p.wallet.throttles === 4))
  assert.doesNotMatch(JSON.stringify(progress), /private-marker|Sample|0x|address|https:|snapshot/)
  assert.equal(process.exitCode, 0)
  assert.equal(logs.length, 2)
  assert.doesNotMatch(logs.join(''), /private-marker|Sample|0x/)
  for (const req of requests) {
    assert.equal(req.origin, origin)
    assert.equal(req.init.credentials, 'omit')
    assert.equal(req.init.redirect, 'error')
    assert.deepEqual(req.init.headers, { 'X-OddsFlock': 'discover' })
    if (req.source === 'wallet') assert(req.at >= req.resume, req.action + ' ' + (req.at - req.resume))
  }
  assert.equal(wallet, 10)
  const { boards } = JSON.parse(logs[0])
  assert.equal(boards.length, 8)
  assert(boards.every((b) => b.status === 'READY' && b.sample === 1 && /^[a-f0-9]{64}$/.test(b.snapshot)))
  assert.equal(
    boards.reduce((n, b) => n + b.throttles, 0),
    3,
  )
  const { pages } = JSON.parse(logs[1])
  assert.deepEqual(
    pages.map((p) => [p.source, p.planned, p.completed, p.throttles]),
    [
      ['wallet', 1, 1, 1],
      ['agent', 1, 1, 0],
    ],
  )
})

test('the heartbeat stays independent of a long backoff and is cleared when a round is interrupted', async (t) => {
  const { logs, progress } = isolate(t, [])
  const time = scheduled()
  t.mock.method(Date, 'now', time.now)
  const active = new Set()
  let walletRequests = 0
  t.mock.method(globalThis, 'setInterval', (tick, ms) => {
    const handle = { tick, ms, unref: () => handle }
    active.add(handle)
    return handle
  })
  t.mock.method(globalThis, 'clearInterval', (handle) => assert(active.delete(handle)))
  t.mock.method(globalThis, 'fetch', async (input) => {
    if (new URL(input).searchParams.get('source') === 'agent') return new Response(null, { status: 403 })
    walletRequests++
    return new Response('hidden upstream', { status: 429, headers: { 'retry-after': '240' } })
  })
  t.mock.method(timers, 'setTimeout', async (ms) => {
    assert(ms >= 240000)
    assert.equal(active.size, 1)
    const [handle] = active
    // Agent periods may still progress while the wallet feed is cooling down.
    const before = walletRequests
    for (let i = 0; i < 4; i++) {
      await time.wait(handle.ms)
      handle.tick()
    }
    assert.equal(walletRequests, before)
    await new Promise((resolve) => setImmediate(resolve))
    throw Error('INTERRUPTED')
  })
  await assert.rejects(import('../../scripts/refresh-discovery.mjs?abort'), /INTERRUPTED/)
  assert.equal(active.size, 0)
  assert.deepEqual(logs, [])
  assert.deepEqual(
    progress.map((x) => x.elapsedSeconds),
    [0, 45, 90, 135, 180],
  )
  assert(progress.slice(1).every((p) => p.wallet.requests === 1 && p.wallet.throttles === 1))
})

test('hourly mode never reports unresolved source limits, stale pages, or rejected data as successful', async (t) => {
  const { logs } = isolate(t, [])
  const time = scheduled()
  t.mock.method(Date, 'now', time.now)
  t.mock.method(timers, 'setTimeout', time.wait)
  let pagesRequested = 0
  t.mock.method(globalThis, 'fetch', async (input) => {
    const q = new URL(input).searchParams
    if (q.get('action') === 'trades') {
      pagesRequested++
      return Response.json({ rows: [], stale: true, at: time.now() / 1000 }, fresh)
    }
    if (q.get('source') === 'wallet' && q.get('window') !== 'month')
      return new Response(null, { status: 429, headers: { 'retry-after': '3600' } })
    const board = syntheticBoard(input, Math.floor(time.now() / 1000))
    const snapshot = q.get('window') === '1y' ? '0'.repeat(64) : await fingerprint(board)
    return Response.json({ ...board, snapshot, stale: false, refreshing: false }, fresh)
  })
  await import('../../scripts/refresh-discovery.mjs?unresolved')
  assert.equal(process.exitCode, 1)
  assert.equal(pagesRequested, 1)
  assert.equal(time.now(), time.hourly.start)
  const { boards } = JSON.parse(logs[0])
  assert.equal(boards.filter((b) => b.status === 'THROTTLED').length, 3)
  assert.equal(boards.filter((b) => b.status === 'REJECTED').length, 1)
  const { pages } = JSON.parse(logs[1])
  assert.deepEqual(
    pages.map((p) => [p.planned, p.completed, p.attempts, p.throttled]),
    [
      [1, 0, 0, true],
      [1, 0, 1, false],
    ],
  )
})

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
