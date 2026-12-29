// An explicit, finite client of the public API. It never writes a database,
// injects upstream signals or prices, sets server time or selects jobs to run.
// Each invocation performs ONE named phase. See docs/live-follow.md.
import { createHash, createHmac, randomBytes } from 'node:crypto'
import { appendFileSync, lstatSync, readFileSync, realpathSync, renameSync, writeFileSync } from 'node:fs'
import { resolve, join } from 'node:path'
import { setTimeout as wait } from 'node:timers/promises'
import { taskOrigin } from './task-origin.mjs'

const phase = process.argv[2]
const phases = ['init', 'enroll', 'login', 'follow', 'read', 'visit', 'stop', 'logout', 'expire', 'pulse']
const secure = (ok, code) => {
  if (!ok) throw Object.assign(Error(), { code: 'RUN_' + code })
}
const epoch = () => Math.floor(Date.now() / 1000)
const hash = (value) => 'sha256:' + createHash('sha256').update(value).digest('base64')
const size = 100
const pad = (n) => String(n).padStart(3, '0')
const authFile = (n) => 'slot-' + pad(n) + '.json'
const trial = 'cohort.json'
const routes = ['orders-v1', 'public-activity-v1']
const rules = {
  capital: 1000,
  mode: 'fixed',
  value: 25,
  cap: 50,
  sync: true,
  stop: 0,
  take: 0,
  limit: 250,
}
const redact = (e) => (/^RUN_[A-Z0-9_]+$/.test(e?.code) ? e.code : 'RUN_INTERNAL')

async function main() {
  process.umask(0o077)
  secure(phases.includes(phase), 'PHASE')
  secure(process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0', 'TLS')
  secure(process.env.ODDSFLOCK_COHORT_DIR, 'PRIVATE_DIR')
  const site = taskOrigin(),
    root = resolve(process.env.ODDSFLOCK_COHORT_DIR || '.')
  const directory = lstatSync(root)
  secure(
    realpathSync(root) === root &&
      directory.isDirectory() &&
      directory.uid === process.getuid() &&
      !(directory.mode & 0o077),
    'PRIVATE_DIR',
  )
  function save(name, value, replace = false) {
    const path = join(root, name),
      file = replace ? path + '.' + randomBytes(8).toString('hex') : path
    writeFileSync(file, JSON.stringify(value) + '\n', { mode: 0o600, flag: 'wx' })
    if (replace) renameSync(file, path)
  }
  function read(name) {
    const path = join(root, name)
    const s = lstatSync(path)
    secure(s.isFile() && s.uid === directory.uid && !(s.mode & 0o077), 'PRIVATE_FILE')
    return JSON.parse(readFileSync(path, 'utf8'))
  }
  function emit(action, event) {
    const file = join(root, 'client.ndjson')
    appendFileSync(file, JSON.stringify({ action, phase, at: Date.now(), ...event }) + '\n', {
      mode: 0o600,
    })
  }
  if (phase === 'init') {
    // A signed one-use invitation is retained only until the slot is enrolled.
    // The signing key arrives on a private pipe. Never accept it on argv.
    secure(!process.stdin.isTTY, 'REQUIRE_PIPE')
    const parts = []
    for await (const c of process.stdin) parts.push(c)
    const cfg = Buffer.concat(parts).toString('utf8').trim()
    const m = /^v1:([a-f0-9]{16}):(\d{10}):([a-f0-9]{64})$/.exec(cfg)
    secure(m && Number(m[2]) > epoch() && Number(m[2]) <= epoch() + 86400, 'RUN_CONFIG')
    const [, run, expires, key] = m
    const targets = process.argv.slice(3)
    secure(
      targets.length >= 2 &&
        targets.length <= size &&
        new Set(targets).size === targets.length &&
        targets.every((a) => /^0x[a-f0-9]{40}$/.test(a) && !/^0x0{40}$/.test(a)),
      'TARGETS',
    )
    save(trial, { site, run, expires: Number(expires), targets, rules, size, issued: epoch() })
    for (let slot = 1; slot <= size; slot++) {
      const invite = createHmac('sha256', Buffer.from(key, 'hex'))
        .update(['oddsflock-test-v1', site, run, expires, slot].join('|'))
        .digest('hex')
      save(authFile(slot), {
        slot,
        run,
        password: randomBytes(32).toString('base64url'),
        invitation: invite,
      })
    }
    emit('INITIALIZED', { size, targets: targets.length })
    return console.log(JSON.stringify({ initialized: size, targets: targets.length }))
  }
  const manifest = read(trial)
  secure(
    manifest.site === site &&
      (phase === 'expire' ? manifest.expires <= epoch() : manifest.expires > epoch()) &&
      manifest.size === size &&
      JSON.stringify(manifest.rules) === JSON.stringify(rules),
    'RUN_MISMATCH',
  )
  const first = Number(process.argv[3] ?? 1),
    last = Number(process.argv[4] ?? size)
  const selected =
    [first, last].every((n) => Number.isSafeInteger(n) && n >= 1 && n <= size) && last >= first
  secure(selected && process.argv.length <= 5, 'RANGE')
  const targets = manifest.targets
  let completed = 0,
    failed = 0,
    halt = false
  async function api(slot, action, auth, body) {
    secure(!halt, 'HALTED')
    secure(epoch() < manifest.expires, 'EXPIRED')
    const clock = action === 'pulse'
    const at = Date.now()
    emit('REQUEST', { slot, operation: action })
    const signal = AbortSignal.timeout(clock ? 40000 : 30000)
    let response,
      data = null
    try {
      response = await fetch(site + (clock ? '/api/paper-clock/' : '/api/paper/'), {
        redirect: 'error',
        cache: 'no-store',
        credentials: 'omit',
        method: body ? 'POST' : 'GET',
        headers: clock
          ? {}
          : {
              'X-OddsFlock': 'account',
              accept: 'application/json',
              ...(auth?.cookie ? { cookie: '__Host-oddsflock=' + auth.cookie } : {}),
              ...(body ? { origin: site, 'content-type': 'application/json' } : {}),
            },
        ...(body ? { body: JSON.stringify(body) } : {}),
        signal,
      })
      if (response.status === 429) halt = true
      if (!clock) data = await response.json()
    } catch (e) {
      const reason = signal.aborted ? 'TIMEOUT' : e instanceof SyntaxError ? 'INVALID_JSON' : 'NETWORK'
      emit('RESPONSE', {
        slot,
        operation: action,
        ms: Date.now() - at,
        status: response?.status,
        reason,
      })
      throw Object.assign(Error(), { code: 'RUN_' + reason })
    }
    const { status } = response
    const noStore = /\bno-store\b/i.test(response.headers.get('cache-control') || '')
    const cookie = response.headers.getSetCookie().find((s) => s.startsWith('__Host-oddsflock='))
    emit('RESPONSE', {
      slot,
      operation: action,
      ms: Date.now() - at,
      status,
      noStore,
      hasAppCookie: !!cookie,
      json: data !== null,
      ...(status === 429 ? { retryAfter: Number(response.headers.get('retry-after')) || null } : {}),
    })
    secure(noStore, 'CACHE')
    if (clock) {
      secure(status === 204, 'CLOCK')
      return
    }
    secure(data && typeof data === 'object', 'EXPECTED_JSON')
    if (!response.ok && !(action === 'test-enroll' && status === 409)) secure(false, 'HTTP_' + status)
    if (action === 'password-login') {
      const token = /^__Host-oddsflock=([a-f0-9]{64});/.exec(cookie ?? '')?.[1]
      secure(
        data.authenticated === true &&
          token &&
          /;\s*secure\b/i.test(cookie) &&
          /;\s*httponly\b/i.test(cookie) &&
          /;\s*path=\/(?:;|$)/i.test(cookie) &&
          /;\s*samesite=lax\b/i.test(cookie) &&
          !/;\s*domain=/i.test(cookie),
        'LOGIN_COOKIE',
      )
      return token
    }
    if (action === 'test-enroll') {
      secure(
        status === 409 ||
          (status === 201 &&
            data.enrolled &&
            data.slot === slot &&
            data.expires === manifest.expires &&
            !cookie),
        'ENROLL',
      )
      return status
    }
    return data
  }
  if (phase === 'pulse') {
    secure(process.argv.length === 3, 'CLOCK_NO_TARGETS')
    await api(0, 'pulse')
    return console.log('Clock HTTP 204')
  }
  const assigned = (slot) => [
    targets[(slot - 1) % targets.length],
    targets[(slot + (Math.floor((slot - 1) / targets.length) % (targets.length - 1))) % targets.length],
  ]
  function verifyPlans(slot, plans) {
    const addresses = assigned(slot)
    secure(
      plans.length <= 2 &&
        plans.every(
          (p, i) =>
            p.address === addresses[i] &&
            p.feed === routes[i] &&
            !p.paused &&
            p.since >= manifest.issued - 15,
        ),
      'PLANS',
    )
  }
  async function execute(slot) {
    const file = authFile(slot),
      auth = read(file)
    secure(auth.slot === slot && auth.run === manifest.run, 'SLOT')
    if (auth.loggedOut && ['logout', 'expire'].includes(phase)) return
    secure(!auth.loggedOut, 'ARCHIVED')
    if (phase === 'expire') {
      emit('EXPIRED', { slot, finalRead: !!auth.finalRead })
      save(
        file,
        { slot, run: auth.run, expired: true, after: auth.after, historyAfter: auth.historyAfter },
        true,
      )
      return
    }
    const persist = () => save(file, auth, true)
    if (phase === 'enroll') {
      if (auth.enrolled) return
      const status = await api(slot, 'test-enroll', null, {
        action: 'test-enroll',
        slot,
        invitation: auth.invitation,
        password: auth.password,
      })
      auth.enrolled = status === 201 ? 'CREATED' : 'EXISTS_UNCONFIRMED'
      delete auth.invitation
      persist()
      return
    }
    secure(auth.enrolled, 'NEEDS_ENROLL')
    if (phase === 'login') {
      if (auth.sessionId && auth.cookie) return
      if (!auth.cookie) {
        const email = manifest.run + '-' + pad(slot) + '@test.oddsflock.invalid'
        auth.cookie = await api(slot, 'password-login', null, {
          action: 'password-login',
          email,
          password: auth.password,
        })
        persist()
      }
      const data = await api(slot, 'confirm-session', auth)
      secure(
        data.status === 'active' &&
          data.passwordEnabled &&
          data.managedTest &&
          data.hasPassword &&
          data.email === '测试账户 ' + pad(slot) &&
          data.expires <= manifest.expires &&
          data.sessionId === createHash('sha256').update(auth.cookie).digest('hex').slice(0, 24),
        'SESSION',
      )
      auth.sessionId = data.sessionId
      auth.enrolled = 'CONFIRMED'
      persist()
      return
    }
    secure(/^[a-f0-9]{24}$/.test(auth.sessionId) && /^[a-f0-9]{64}$/.test(auth.cookie), 'NEEDS_LOGIN')
    if (phase === 'visit') {
      // This is the same account GET as an open page. No event, price,
      // queue id or target is supplied. The global clock chooses any work.
      const data = await api(slot, 'account-get', auth)
      secure(
        data.status === 'active' &&
          data.sessionId === auth.sessionId &&
          data.managedTest &&
          data.account.plans.length === routes.length,
        'VISIT',
      )
      verifyPlans(
        slot,
        data.account.plans.map((t) => ({
          address: t.target.address,
          feed: t.signalVersion ?? t.activityVersion,
          since: t.since,
          paused: t.paused,
        })),
      )
      const { capital, realized, cash, lots } = data.account
      secure(cash + lots.reduce((sum, p) => sum + p.cost, 0) === capital + realized, 'BALANCE')
      emit('VISITED', {
        slot,
        serverAt: data.asOf,
        revision: data.revision,
        history: data.history.length,
        warning: data.failed,
      })
      return
    }
    const post = (action, req = {}) =>
      api(slot, action, auth, { action, sessionId: auth.sessionId, ...req })
    async function snapshot() {
      let progress
      for (let page = 0; page < 100; page++) {
        const data = await post('test-log', {
          after: auth.after ?? 0,
          historyAfter: auth.historyAfter ?? 0,
        })
        progress = data.progress
        secure(
          progress.slot === slot && progress.run === manifest.run && Number.isInteger(data.at),
          'LOG_IDENTITY',
        )
        verifyPlans(slot, progress.plans)
        const entries = data.history.map((h) => ({
          id: h.id,
          recorded: h.recorded,
          entries: h.entries.map(({ sourceId, asset, market, ...rest }) => ({
            ...rest,
            sourceRef: sourceId ? hash(sourceId) : null,
            assetRef: asset ? hash(asset) : null,
            marketRef: market ? hash(market) : null,
          })),
        }))
        secure(typeof data.more === 'boolean', 'LOG_PAGING')
        emit('SNAPSHOT', {
          slot,
          serverAt: data.at,
          progress,
          events: data.events,
          history: entries,
          more: data.more,
        })
        const event = data.events.at(-1)?.id,
          entry = entries.at(-1)?.id
        secure(!data.more || event || entry, 'LOG_CURSOR')
        if (event) auth.after = event
        if (entry) auth.historyAfter = entry
        persist()
        if (!data.more) return progress
      }
      secure(false, 'LOG_PAGING')
    }
    if (phase === 'read' || phase === 'stop' || phase === 'logout') {
      if (phase === 'stop') secure((await post('test-stop')).stopped === true, 'STOP')
      if (phase !== 'logout' || !auth.finalRead) {
        const state = await snapshot()
        if (phase === 'read') secure(state.plans.length === routes.length, 'PARTIAL_PLANS')
        if (phase !== 'read') secure(state.stopped && !state.due && !state.lease, 'NOT_STOPPED')
        if (phase === 'logout') {
          auth.finalRead = true
          persist()
        }
      }
      if (phase === 'logout') {
        const r = await post('logout')
        secure(r.status === 'anonymous', 'LOGOUT')
        save(
          file,
          {
            slot,
            run: manifest.run,
            loggedOut: true,
            after: auth.after,
            historyAfter: auth.historyAfter,
          },
          true,
        )
      }
      return
    }
    const p = await snapshot()
    secure(!p.stopped, 'STOPPED')
    let revision = p.revision
    for (let index = p.plans.length; index < routes.length; index++) {
      const address = assigned(slot)[index]
      const r = await post('follow', {
        target: { source: 'wallet', address, name: '公开钱包 ' + address.slice(-6) },
        rules,
        revision,
        feed: routes[index],
      })
      secure(
        r.status === 'active' && r.sessionId === auth.sessionId && r.managedTest && r.revision > revision,
        'FOLLOW_SESSION',
      )
      const plans = r.account.plans.map((t) => ({
        address: t.target.address,
        feed: t.signalVersion ?? t.activityVersion,
        since: t.since,
        paused: t.paused,
      }))
      verifyPlans(slot, plans)
      secure(plans.length === index + 1, 'FOLLOW_COUNT')
      emit('ACCEPTED', { slot, serverAt: r.asOf, revision: r.revision, ...plans[index] })
      revision = r.revision
    }
    secure((await snapshot()).plans.length === 2, 'FOLLOW_READBACK')
  }
  let next = first
  async function worker() {
    while (!halt && next <= last) {
      const slot = next++
      const started = Date.now()
      try {
        await execute(slot)
        completed++
        emit('DONE', { slot })
      } catch (e) {
        failed++
        emit('FAILED', { slot, reason: redact(e) })
        if (failed >= 3 || (failed >= 1 && completed === 0) || redact(e) === 'RUN_HTTP_403') halt = true
      }
      if (['login', 'visit'].includes(phase) && next <= last && !halt)
        await wait(Math.max(0, (phase === 'visit' ? 4500 : 2450) - (Date.now() - started)))
    }
  }
  await Promise.all(Array.from({ length: ['login', 'visit'].includes(phase) ? 1 : 3 }, worker))
  const summary = {
    phase,
    first,
    last,
    completed,
    failed,
    notAttempted: last - first + 1 - completed - failed,
  }
  emit('PHASE', summary)
  console.log(JSON.stringify(summary))
  if (failed || summary.notAttempted) process.exitCode = 2
}
await main().catch((error) => {
  console.error(redact(error))
  process.exitCode = 1
})
