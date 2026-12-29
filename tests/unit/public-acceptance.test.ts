import assert from 'node:assert/strict'
import { test } from 'node:test'
import { spawnSync } from 'node:child_process'
import { closingTime, fingerprint, ranked } from '@/features/leaderboard/integrity'
import { type Verification } from '@/features/reconciliation/public-view'
import { periods } from '@/features/reconciliation/ranking'
import type { Period } from '@/features/reconciliation/model'
import { windows, type Board, type Row, type Source } from '@/types/model'
import { origin, profile, sha256 } from '../../scripts/public-acceptance/baseline'
import { references, verification } from '../../scripts/public-acceptance/boards'
import { audit, statusCode } from '../../scripts/public-acceptance/http'
import { sites42 } from '../../scripts/public-acceptance/sites42'
import { recover, archiveReceipt, incident } from '../../scripts/public-acceptance/recovery'
import { loadObservations } from '../../scripts/public-acceptance/observations'
import { wallet } from '../../scripts/public-acceptance/preview'
import { syntheticFrame } from './reconciliation-boards'
import { addr } from './reconciliation-fixture'

const now = 1798511450
const js = '/_next/static/chunks/app/page-12345678.js'
const css = '/_next/static/css/12345678.css'
const home =
  '<link rel="stylesheet" href="' + css + '"><script src="' + js + '"></script><script>0</script>'
const assets = {
  '/index.html': { data: home },
  [js]: { data: 'void 0' },
  [css]: { data: '.test{}' },
}
function worker(body = home) {
  const all = { ...assets, '/index.html': { data: body } }
  // Executing this material as a module would throw.
  return Buffer.from(
    'const ASSETS=' +
      JSON.stringify(all) +
      ';\nthrow Error("never execute");\n({WALLET_ORIGIN:"' +
      origin +
      '"})',
  )
}
const bytes = worker()
const base = profile(bytes, sha256(bytes))
const policy =
  "default-src 'none'; script-src 'self' " +
  base.inline[0] +
  "; script-src-attr 'none'; base-uri 'none'; connect-src 'self'; frame-ancestors 'none'; object-src 'none'; form-action 'self'; worker-src 'none'" +
  "; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; manifest-src 'self'"
const pageHeaders = {
  'Content-Type': 'text/html',
  'Content-Security-Policy': policy,
  'Cross-Origin-Resource-Policy': 'same-origin',
  'Cross-Origin-Opener-Policy': 'same-origin-allow-popups',
  'X-Frame-Options': 'DENY',
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'same-origin',
}
const pending = periods.map(() => ({ status: 'PENDING' as const }))
async function envelope(b: Board) {
  return { ...b, snapshot: await fingerprint(b), stale: false }
}
async function board(source: Source, window: string) {
  const w = window as Period
  const cutoff = source === 'wallet' ? closingTime(w, now) : now
  // Two opposite orderings, so copying one set of ranks into both fields fails.
  const rows: Row[] = [1, 2].map((i) => {
    const cost = i === 1 ? 100 : 2
    const pnl = i === 1 ? 35 : 12
    const buyMicro = cost * 1e6
    return {
      source,
      name: 'hidden-label',
      address: addr(i),
      rank: i,
      accuracy: null,
      count: null,
      pnl,
      cost,
      roi: pnl / cost,
      trend: [pnl],
      ...(source === 'wallet' && {
        proof: {
          cutoff,
          start: w === 'all' ? 0 : cutoff - 86400 * { day: 1, week: 7, month: 30 }[w],
          openingMicro: 0,
          closingMicro: pnl * 1e6,
          buyMicro,
          buyCount: 1,
          verifiedPages: 1,
          pages: [{ digest: '9'.repeat(64), count: 1, amount: buyMicro }],
        },
      }),
    }
  })
  return envelope(
    ranked({
      source,
      window,
      cutoff,
      formula: source === 'wallet' ? 'buys-v1' : 'olas-v1',
      total: 2,
      at: now,
      rows,
      ...(source === 'wallet' && {
        profitRows: rows.map((r) => ({
          ...r,
          proof: undefined,
          roi: null,
          cost: null,
          trend: [],
        })),
      }),
    }),
  )
}
const allBoards = () =>
  Promise.all(
    (Object.keys(windows) as Source[]).flatMap((s) => Object.keys(windows[s]).map((w) => board(s, w))),
  )
const allVerified = () =>
  Promise.all(
    periods.map(async (period) => {
      const frame = syntheticFrame(period, now - 10, 3)
      return { status: 'VERIFIED' as const, frame, digest: await fingerprint(frame) }
    }),
  )

const noStore = { 'Cache-Control': 'private, no-store' }
const preload = '/api/v4/discover/?action=preload'
const projection = '/api/v4/discover/?action=verification'

function fixtures(refs: Board[], projections: unknown = pending): Record<string, () => Response> {
  return {
    '/': () => new Response(home, { headers: pageHeaders }),
    [js]: () => new Response(assets[js].data, { headers: { 'Content-Type': 'text/javascript' } }),
    [css]: () => new Response(assets[css].data, { headers: { 'Content-Type': 'text/css' } }),
    '/v4/?tab=wallet': () =>
      new Response(null, { status: 308, headers: { ...noStore, location: '/?tab=wallet' } }),
    ...Object.fromEntries(
      ['/api/wallet/', '/agents/?publish=1', '/sdk/v3.mjs', '/mcp'].map((p) => [
        p,
        () => new Response(null, { status: 404, headers: noStore }),
      ]),
    ),
    [preload]: () => Response.json(refs, { headers: noStore }),
    [projection]: () => Response.json(projections, { headers: noStore }),
  }
}
async function run(projections: unknown = pending, override: Record<string, () => Response> = {}) {
  const results = { ...fixtures(await allBoards(), projections), ...override }
  const seen: Request[] = []
  const report = await audit(
    base,
    async (req) => {
      seen.push(req)
      const u = new URL(req.url)
      return results[u.pathname + u.search]()
    },
    () => now,
  )
  for (const req of seen) {
    const u = new URL(req.url)
    assert.equal(u.origin, origin)
    assert.equal(req.method, 'GET')
    assert.equal(req.credentials, 'omit')
    assert.equal(req.redirect, 'manual')
    assert.equal(req.referrerPolicy, 'no-referrer')
    assert.equal(req.body, null)
    assert.deepEqual(
      [...req.headers],
      u.pathname === '/api/v4/discover/' ? [['x-oddsflock', 'discover']] : [],
    )
    assert(Object.hasOwn(results, u.pathname + u.search))
  }
  assert.equal(seen.length, new Set(seen.map((req) => req.url)).size)
  assert.doesNotMatch(JSON.stringify(report), /hidden-label|private-example|0x[a-f0-9]{40}|Fixture /)
  return report
}

test('public probe pins a reviewed local release without executing it or accepting a remote override', () => {
  assert.equal(sites42.worker, '7af00f1376d831f7c4730364690d85aca1babdd1bb1483c1b5579f38c2dda4ca')
  assert.equal(Object.keys(sites42.staticFiles).length, 9)
  assert.throws(() => profile(bytes, '0'.repeat(64)), /WORKER_DIGEST/)
  const localOrigin = 'https://oddsflock.invalid'
  const local = Buffer.from(bytes.toString().replace(origin, localOrigin))
  assert.throws(() => profile(local, sha256(local)), /WORKER_FORMAT/)
  assert.equal(profile(local, sha256(local), localOrigin).home, base.home)
  for (const path of ['//other.invalid/x.js', '/api/paper-clock/', '/_next/static/chunks/../../x.js']) {
    const untrusted = worker(home.replace(js, path))
    assert.throws(() => profile(untrusted, sha256(untrusted)))
  }
  const r = spawnSync(
    process.execPath,
    ['--import', 'tsx', 'scripts/audit-public-release.ts', 'https://private-example.invalid'],
    { encoding: 'utf8' },
  )
  assert.equal(r.status, 1)
  assert.deepEqual(JSON.parse(r.stdout).calls, [])
  assert.doesNotMatch(r.stdout, /private-example/)
})

test('public probe checks eight reference boards and both independent rankings, never promoting missing evidence', async () => {
  const result = await run()
  assert.equal(result.guest, 'PASS')
  assert.equal(statusCode(result), 2)
  assert.equal(result.walletLogin, 'BLOCKED')
  assert.equal(result.boards.length, 8)
  assert(result.boards.every((x) => x.status === 'CURRENT' && x.amount === 2 && x.rate === 2))
  assert.equal(result.projections.length, 4)
  assert(
    result.projections.every((x) => x.status === 'PENDING' && x.expectedDisplay === 'OFFICIAL_REFERENCE'),
  )
  const independent = await allVerified()
  const verified = await run(independent)
  assert.equal(statusCode(verified), 0)
  assert(
    verified.projections.every(
      (x) =>
        x.status === 'VERIFIED' &&
        x.amount === 3 &&
        x.rate === 3 &&
        !x.goalReached &&
        x.expectedDisplay === 'INDEPENDENT',
    ),
  )
  const [day, week] = independent
  const mismatch = await run([week, day, ...independent.slice(2)])
  assert.equal(statusCode(mismatch), 1)
  assert.deepEqual(
    mismatch.projections.map((x) => x.status),
    ['REJECTED', 'REJECTED', 'VERIFIED', 'VERIFIED'],
  )
  assert.equal((await verification(independent, now + 3900))[0].status, 'REJECTED')
  day.frame.body.rate[0].rank = 9
  day.digest = await fingerprint(day.frame)
  assert.equal((await verification(independent, now))[0].status, 'REJECTED')
})

test('invalid status envelopes, duplicate scopes, partial references and bad ranks cannot pass', async () => {
  const wire: Verification[] = [
    { status: 'INCOMPLETE' },
    { status: 'INVALID' },
    { status: 'STALE', cutoff: now - 90000 },
    { status: 'PENDING' },
  ]
  const clean = await run(wire)
  assert.equal(statusCode(clean), 2)
  assert(clean.projections.every((x) => x.expectedDisplay === 'OFFICIAL_REFERENCE'))
  const bad = [...wire.slice(0, 3), { status: 'PENDING', frame: { secret: 'private-example' } }]
  assert.equal(statusCode(await run(bad)), 1)
  assert.equal(statusCode(await run([])), 1)
  const refs = await allBoards()
  const duplicate = await run(pending, {
    [preload]: () => Response.json([refs[0], refs[0]], { headers: noStore }),
  })
  assert.equal(statusCode(duplicate), 1)
  const { stale, snapshot, ...changed } = refs[0]
  assert(!stale && snapshot)
  changed.rows[0].roiRank = 1
  refs[0] = await envelope(changed)
  refs[1].rows[0].pnl = 90
  refs[2].stale = true
  refs.pop()
  const filtered = await references(
    [...refs.slice(0, 3), { ...refs[3], partial: true }, ...refs.slice(4)],
    now,
  )
  assert.deepEqual(
    filtered.map((s) => s.status),
    ['REJECTED', 'REJECTED', 'STALE', 'REJECTED', 'CURRENT', 'CURRENT', 'CURRENT', 'MISSING'],
  )
})

test('unknown scripts, weaker CSP, credentials, changed assets and retired routes stop at the mismatch', async () => {
  const injected = await run(pending, {
    '/': () =>
      new Response(home + '<script src="//private-example.invalid/code"></script><script>1</script>', {
        headers: pageHeaders,
      }),
  })
  assert.equal(injected.checks.unexpectedScriptSources, 1)
  assert.equal(injected.checks.unexpectedInlineScripts, 1)
  assert.equal(injected.calls.length, 1)
  assert.equal(statusCode(injected), 1)
  for (const [path, response, code] of [
    [
      '/',
      new Response(home, {
        headers: { ...pageHeaders, 'Content-Security-Policy': policy + '; Script-Src-Elem *' },
      }),
      'CSP',
    ],
    [
      '/',
      new Response(home, { headers: { ...pageHeaders, 'Set-Cookie': 'test=private-example' } }),
      'UNEXPECTED_COOKIE',
    ],
    [
      js,
      new Response('personal_sign', { headers: { 'Content-Type': 'text/javascript' } }),
      'WALLET_CODE',
    ],
    [css, new Response('modified', { headers: { 'Content-Type': 'text/css' } }), 'ASSET_DIGEST'],
    ['/api/wallet/', new Response('unexpected'), 'HTTP_STATUS'],
    [
      projection,
      new Response('[{"status":"PENDING","status":"VERIFIED"}]', {
        headers: { ...noStore, 'content-type': 'application/json' },
      }),
      'INVALID_JSON',
    ],
  ] as const) {
    const result = await run(pending, { [path]: () => response })
    assert.equal(statusCode(result), 1)
    assert.deepEqual(result.fail, [code])
  }
})

test('network or proxy failures remain incomplete and do not expose the response body or error', async () => {
  const offline = await audit(base, async () => {
    throw Error('private-example')
  })
  assert.equal(statusCode(offline), 2)
  assert.equal(offline.calls.length, 1)
  assert.doesNotMatch(JSON.stringify(offline), /private-example/)
  for (const status of [403, 429, 503]) {
    const blocked = await run(pending, { '/': () => new Response('private-example', { status }) })
    assert.equal(statusCode(blocked), 2)
    assert.equal(blocked.calls.length, 1)
  }
  const unavailable = await run(pending, { [projection]: () => new Response(null, { status: 503 }) })
  assert.equal(statusCode(unavailable), 2)
  assert.equal(unavailable.boards.length, 8)
  assert.equal(unavailable.projections.length, 0)
  let cancelled = false
  const stream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(512001))
    },
    cancel() {
      cancelled = true
    },
  })
  const oversized = await run(pending, { '/': () => new Response(stream) })
  assert.deepEqual(oversized.fail, ['BODY_LIMIT'])
  assert.equal(cancelled, true)
})

function testClock(start = now) {
  let time = start * 1000
  return {
    now: () => time,
    wait: async (ms: number) => {
      time += ms
    },
  }
}
const fresh = { ...noStore, 'x-cache-status': 'fresh' }
const boardReply = (b: Board) => Response.json({ ...b, refreshing: false }, { headers: fresh })

async function rehearsal(
  initial: Board[],
  direct: Board[],
  final: Board[],
  change?: (window: string, turn: number, b: Board) => Response | undefined,
) {
  const clock = testClock()
  const seen: Request[] = []
  const counts = new Map<string, number>()
  const routes = fixtures(initial)
  let preloads = 0
  routes[preload] = () => Response.json(preloads++ ? final : initial, { headers: noStore })
  const r = await recover(
    base,
    async (req) => {
      seen.push(req)
      const u = new URL(req.url)
      if (u.searchParams.get('action') !== 'board') return routes[u.pathname + u.search]()
      const match = direct.find(
        (b) => b.source === u.searchParams.get('source') && b.window === u.searchParams.get('window'),
      )!
      const w = match.window!
      counts.set(w, (counts.get(w) ?? 0) + 1)
      return change?.(w, counts.get(w)!, match) ?? boardReply(match)
    },
    'refresh',
    clock,
  )
  assert('boards' in r && r.boards)
  assert.equal(r.boards.length, 8)
  assert.equal(
    r.boards.reduce((n, b) => n + b.attempts, 0),
    [...counts.values()].reduce((n, c) => n + c, 0),
  )
  assert.equal(r.eligibleToRelease, false)
  for (const req of seen) {
    const u = new URL(req.url)
    assert.equal(u.origin, origin)
    assert.equal(req.method, 'GET')
    assert.equal(req.credentials, 'omit')
    assert.equal(req.redirect, 'manual')
    if (u.searchParams.get('action') === 'board') {
      assert.equal(u.pathname, '/api/v4/discover/')
      assert.equal(u.searchParams.size, 3)
      assert.deepEqual([...req.headers], [['x-oddsflock', 'discover']])
    } else assert(Object.hasOwn(routes, u.pathname + u.search))
  }
  assert.doesNotMatch(JSON.stringify(r), /hidden-label|private-example|0x[a-f0-9]{40}/)
  return r
}

test('refresh checks all eight cold boards independently and rechecks preload after a retry', async () => {
  const data = await allBoards()
  const r = await rehearsal([], data, data, (w, i) => {
    if (w === 'month' && i === 1)
      return Response.json(
        { error: 'PENDING' },
        {
          status: 202,
          headers: { ...noStore, 'x-cache-status': 'refreshing', 'retry-after': '2' },
        },
      )
    if (w === 'week' && i === 1) throw Error('private-example')
  })
  assert.equal(statusCode(r), 0)
  assert.equal(r.ready, 8)
  assert.equal(r.newer, 0)
  assert(r.boards.every((x) => x.change === 'FIRST_OBSERVED'))
  assert.equal(r.boards.find((b) => b.window === 'month')!.attempts, 2)
  assert.equal(r.boards.find((b) => b.window === 'week')!.attempts, 2)
  assert.deepEqual(r.after?.gaps, ['VERIFIED_COVERAGE'])
})

async function edited(input: Board, delta: Partial<Board>) {
  const b = { ...input, ...delta }
  delete b.stale
  delete b.snapshot
  return envelope(b)
}

test('an unchanged board, a new time and a same-time checkpoint are distinct observations', async () => {
  const data = await allBoards()
  const [day, week] = data
  const checkpoint = await edited(week, { excluded: { 尚未核验: 1 }, total: 3, sample: 3 })
  const refs = await references([checkpoint], now)
  assert.equal(refs.find((x) => x.window === 'week')?.status, 'STALE')
  const initial = [await edited(day, { at: now - 10 }), checkpoint, ...data.slice(2)]
  const r = await rehearsal(initial, data, data)
  assert.equal(statusCode(r), 0)
  assert.equal(r.newer, 1)
  assert.equal(r.boards.filter((x) => x.change === 'UNCHANGED').length, 6)
  assert.equal(r.boards.find((x) => x.window === 'week')?.change, 'SAME_TIME_NEW_DIGEST')
  const regression = await rehearsal(data, [initial[0], ...data.slice(1)], [initial[0], ...data.slice(1)])
  assert.equal(statusCode(regression), 1)
  assert.equal(regression.ready, 7)
  assert(regression.boards.some((x) => x.change === 'REGRESSED'))
  const previousDay = [initial[0], ...data.slice(1)]
  for (const r of [
    await rehearsal(initial, data, previousDay),
    await rehearsal(data, previousDay, data),
  ]) {
    assert.equal(statusCode(r), 1)
    assert(r.boards.some((x) => x.change === 'REGRESSED'))
  }
  const mismatch = await rehearsal(initial, previousDay, data)
  assert.equal(statusCode(mismatch), 2)
  assert.equal(mismatch.ready, 7)
  assert(mismatch.boards.some((x) => x.change === 'MISMATCH'))
})

test('refresh aborts on unsafe data, does not claim unmade requests and honors a shared retry', async () => {
  const data = await allBoards()
  for (const invalid of [
    () => Response.json({ name: 'private-example' }, { headers: fresh }),
    () => Response.json({}, { status: 202, headers: fresh }),
    () => Response.json({}, { status: 202, headers: noStore }),
    () =>
      new Response('private-example', {
        status: 302,
        headers: { location: 'https://private-example.invalid/' },
      }),
    () => Response.json(data[0], { headers: { ...fresh, 'Set-Cookie': 'private-example' } }),
    () => boardReply(data[0]), // day returned for month
  ]) {
    const r = await rehearsal(data, data, data, (w) => (w === 'month' ? invalid() : undefined))
    assert.equal(statusCode(r), 1)
    assert.equal(r.after, undefined)
    assert(r.boards.some((x) => x.status === 'STOPPED' && !x.attempts))
  }
  const blocked = await rehearsal([], data, data, (w) =>
    w === '30d' ? new Response(null, { status: 429, headers: { 'retry-after': '180' } }) : undefined,
  )
  assert.equal(blocked.ready, 4)
  assert.equal(statusCode(blocked), 2)
  const delayed = await rehearsal(data, data, data, (w) =>
    w === 'month' ? new Response(null, { status: 403 }) : undefined,
  )
  assert.equal(statusCode(delayed), 2)
  assert.equal(delayed.ready, 0)
})

test('audit must pass its security and availability checks before any board or archive read', async () => {
  const routes = fixtures(await allBoards())
  for (const mode of ['check', 'refresh', 'archive', 'preview'] as const) {
    const calls: string[] = []
    const result = await recover(
      base,
      async (req) => {
        const u = new URL(req.url)
        calls.push(u.pathname + u.search)
        if (u.pathname + u.search === projection) return new Response(null, { status: 503 })
        return routes[u.pathname + u.search]()
      },
      mode,
      testClock(),
    )
    assert.equal(statusCode(result), 2)
    assert.equal(calls.at(-1), projection)
    assert(!calls.some((x) => x.includes('action=board')))
  }
  for (const arg of ['--unknown', 'https://private-example.invalid']) {
    const r = spawnSync(process.execPath, ['--import', 'tsx', 'scripts/restore-public-boards.ts', arg], {
      encoding: 'utf8',
    })
    assert.equal(r.status, 1)
    assert.deepEqual(JSON.parse(r.stdout).calls, [])
    assert(!r.stdout.includes('private-example'))
  }
})

test('incident archive is digest-pinned, never falls back to a current board or exports rows', async () => {
  // Expired active keys are omitted from the real preload response.
  const routes = fixtures([])
  const ref = await board('wallet', 'month')
  const row = {
    ...ref.profitRows![0],
    name: 'xtxpleasecallme',
    address: '0xad5353afe30c2da57709e2704ef3ccdcf67eef24',
    pnl: 4119329.100436,
  }
  const data = {
    ...(await edited(ref, {
      at: incident.written,
      cutoff: closingTime('month', incident.written),
      rows: [],
      profitRows: [row],
      excluded: { 尚未核验: 2 },
    })),
    stale: true,
    refreshing: false,
  }
  assert.equal((await archiveReceipt(data, data.snapshot)).status, 'MATCH')
  assert.equal((await archiveReceipt(data, incident.snapshot)).status, 'REJECTED')
  assert.equal((await archiveReceipt({ ...data, stale: false }, data.snapshot)).status, 'REJECTED')
  for (const expired of [false, true]) {
    const seen: string[] = []
    const r = await recover(
      base,
      async (req) => {
        const u = new URL(req.url)
        if (u.searchParams.get('action') !== 'board') return routes[u.pathname + u.search]()
        seen.push(u.search)
        return Response.json(data, { headers: { ...noStore, 'x-cache-status': 'archived' } })
      },
      'archive',
      testClock(expired ? incident.expires : now),
    )
    assert.deepEqual(
      seen,
      expired ? [] : ['?action=board&source=wallet&window=month&snapshot=' + incident.snapshot],
    )
    assert.equal(statusCode(r), expired ? 2 : 1)
    assert.doesNotMatch(JSON.stringify(r), /hidden-label|xtxpleasecallme|0x[a-f0-9]{40}/)
  }
})

test('fixed incident preview compares the historical prefix, never follows cursors or imputes the third cash flow', async () => {
  const routes = fixtures([])
  const sample = loadObservations().incident.activity[0]
  const [hash, token, side, at, size, price] = sample.incompleteRowId.split('/')
  // The cached third observation was truncated. This continuation is a fixture only.
  const third = {
    id: sample.incompleteRowId,
    condition: sample.incompleteCondition,
    hash,
    token,
    side,
    at: Number(at),
    size: Number(size),
    price: Number(price),
    amount: 359100,
    estimatedAmount: true,
  }
  const raw = {
    stale: false,
    at: now,
    missing: false,
    next: 'private-example',
    rows: [...sample.completeRows, third],
  }
  async function probe(data: unknown, time = now) {
    const urls: URL[] = []
    const r = await recover(
      base,
      async (req) => {
        const u = new URL(req.url)
        if (u.searchParams.get('action') !== 'trades') return routes[u.pathname + u.search]()
        urls.push(u)
        assert.equal(req.method, 'GET')
        assert.equal(req.credentials, 'omit')
        assert.deepEqual([...req.headers], [['x-oddsflock', 'discover']])
        return Response.json(data, { headers: fresh })
      },
      'preview',
      testClock(time),
    )
    assert.equal(urls.length, time > incident.written + 172800 ? 0 : 1)
    for (const u of urls) {
      assert.equal(u.origin, origin)
      assert.equal(u.pathname, '/api/v4/discover/')
      assert.deepEqual(Object.fromEntries(u.searchParams), {
        action: 'trades',
        source: 'wallet',
        address: wallet,
        window: 'month',
        end: String(incident.written),
        preview: '1',
      })
    }
    assert('preview' in r && r.preview)
    assert.equal(r.preview.eligible, false)
    assert.doesNotMatch(JSON.stringify(r), /0x[0-9a-f]{40}|private-example|xtxpleasecallme/)
    return r
  }
  const match = await probe(raw)
  assert.equal(statusCode(match), 2)
  assert.equal(match.preview.status, 'MATCH')
  assert('newThirdReportedMicro' in match.preview && match.preview.newThirdReportedMicro === null)
  assert('thirdLabelPresent' in match.preview && !match.preview.thirdLabelPresent)
  for (const rows of [
    [{ ...sample.completeRows[0], outcome: 'Yes' }, sample.completeRows[1], third],
    [...sample.completeRows, { ...third, outcome: 'Yes' }],
    [sample.completeRows[0], { ...sample.completeRows[1], marketSlug: 'private-example' }, third],
  ]) {
    const inconsistent = await probe({ ...raw, rows })
    assert.equal(inconsistent.preview.status, 'LABEL_CONFLICT')
    assert(!('newThirdReportedMicro' in inconsistent.preview))
  }
  const newData = { ...third, estimatedAmount: undefined, reportedAmount: 358000 }
  const again = await probe({ ...raw, rows: [...sample.completeRows, { ...newData, outcome: 'No' }] })
  assert('thirdLabelPresent' in again.preview && again.preview.thirdLabelPresent)
  assert('newThirdReportedMicro' in again.preview && again.preview.newThirdReportedMicro === 358000)
  assert.equal((await probe({ ...raw, rows: [...raw.rows, third] })).preview.status, 'AMBIGUOUS')
  assert.equal((await probe({ ...raw, rows: sample.completeRows })).preview.status, 'DIFFERENT')
  assert.equal(
    (await probe({ ...raw, rows: [third, ...sample.completeRows] })).preview.status,
    'REJECTED',
  )
  assert.equal((await probe(raw, incident.written + 172801)).preview.status, 'EXPIRED')
  assert.equal(statusCode(await probe({ ...raw, stale: true })), 1)
})
