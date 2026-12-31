import { createHmac, randomBytes } from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import type { Database } from '@/database/store'
import { randomSecret, testSuffix } from '@/features/auth/password'
import { cookie, tag } from '@/features/auth/session'
import type { Account } from '@/features/copy-trading/engine'
import { accountApi } from '@/features/portfolio/account-api'
import { seconds } from '@/services/cache/store'
import { unit, type Rules } from '@/types/model'

// In-process requests only. The local operator supplies the ten public addresses.
const origin = 'https://mac.oddsflock.invalid'
const feeds = ['public-activity-v1', 'orders-v1'] as const
const rules = {
  mode: 'fixed',
  capital: 1000,
  value: 25,
  cap: 50,
  limit: 250,
  sync: true,
  take: 0,
  stop: 0,
} satisfies Rules
type Session = { slot: number; token: string; sessionId: string }
type Action = { action: string; [key: string]: unknown }
class EnrollmentError extends Error {}
function check(value: unknown, code: string): asserts value {
  if (!value) throw new EnrollmentError('MAC_ENROLL_' + code)
}

// Only the existing account API may create users, change plans or end sessions.
// Never resume a partial run with new secrets or add users to an existing site.
export async function enroll(db: Database, targets: string[], progress?: (slot: number) => void) {
  const wallets = [...targets]
  check(
    wallets.length === 10 &&
      new Set(wallets).size === 10 &&
      wallets.every((w) => typeof w === 'string' && /^0x[a-f0-9]{40}$/.test(w) && !/^0x0{40}$/.test(w)),
    'TARGETS',
  )
  check(
    (await db
      .prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='mac_migrations'")
      .first()) && !(await db.prepare('SELECT 1 FROM paper_accounts LIMIT 1').first()),
    'DATABASE',
  )
  const run = randomBytes(8).toString('hex')
  const secret = randomBytes(32)
  const expires = seconds() + 3600
  const env = {
    DB: db,
    ODDSFLOCK_PASSWORD_PEPPER: randomSecret(),
    ODDSFLOCK_TEST_ENROLLMENT: ['v1', run, expires, secret.toString('hex')].join(':'),
  }
  const sessions: Session[] = []
  async function request(input?: Action, session?: Session) {
    const send = () =>
      accountApi(
        new Request(origin + '/api/paper/', {
          method: input ? 'POST' : 'GET',
          headers: {
            origin,
            'X-OddsFlock': 'account',
            'Content-Type': 'application/json',
            ...(session && { cookie: cookie + '=' + session.token }),
          },
          body: input && JSON.stringify({ ...input, sessionId: session?.sessionId }),
        }),
        env,
        origin,
      )
    let response = await send()
    if (input?.action === 'password-login' && response.status === 429) {
      // All 100 logins use the same peer. Respect its 30-per-minute window.
      await response.body?.cancel()
      await new Promise<void>((resolve) => setTimeout(resolve, 60_000))
      response = await send()
    }
    check(
      response.status === (input?.action === 'test-enroll' ? 201 : 200),
      (input?.action ?? 'GET') + '_' + response.status,
    )
    check(response.headers.get('cache-control')?.includes('no-store'), 'CACHE')
    return { data: await response.json(), header: response.headers.get('set-cookie') ?? '' }
  }

  async function login(slot: number) {
    const password = randomSecret()
    const invitation = createHmac('sha256', secret)
      .update(['oddsflock-test-v1', origin, run, expires, slot].join('|'))
      .digest('hex')
    const created = await request({ action: 'test-enroll', slot, invitation, password })
    check(
      created.data.enrolled &&
        created.data.slot === slot &&
        created.data.expires === expires &&
        !created.header,
      'CREATED',
    )
    const index = String(slot).padStart(3, '0')
    const email = run + '-' + index + testSuffix
    const { data, header } = await request({ action: 'password-login', email, password })
    const token = /^__Host-oddsflock=([a-f0-9]{64});/.exec(header)?.[1]
    check(token, 'COOKIE')
    const session = { slot, token, sessionId: (await tag(token)).slice(0, 24) }
    sessions.push(session)
    const { data: profile } = await request(undefined, session)
    check(
      data.authenticated === true &&
        profile.status === 'active' &&
        profile.passwordEnabled &&
        profile.hasPassword &&
        profile.managedTest &&
        profile.email === '测试账户 ' + index &&
        profile.expires === expires &&
        profile.sessionId === session.sessionId &&
        profile.revision === 0 &&
        profile.account.plans.length === 0,
      'IDENTITY',
    )
  }

  const target = (slot: number, revision: number) => {
    const i = (slot - 1 + revision) % wallets.length
    return { source: 'wallet', name: 'Wallet ' + (i + 1), address: wallets[i] }
  }
  async function verify(session: Session) {
    const { data } = await request(undefined, session)
    const a: Account = data.account
    check(
      data.sessionId === session.sessionId &&
        data.revision === 2 &&
        !data.failed &&
        a.capital === rules.capital * unit &&
        a.limit === rules.limit * unit &&
        a.cash === a.capital &&
        a.realized === 0 &&
        !a.lots.length &&
        !data.history.length &&
        a.plans.length === 2 &&
        a.plans.every(
          (p, i) =>
            !p.paused &&
            p.version === i + 1 &&
            p.since === p.checked &&
            p.activityVersion === (i === 0 ? feeds[0] : undefined) &&
            p.signalVersion === (i === 1 ? feeds[1] : undefined) &&
            isDeepStrictEqual(p.target, target(session.slot, i)) &&
            isDeepStrictEqual(p.rules, rules),
        ),
      'PLANS',
    )
    const { data: log } = await request({ action: 'test-log' }, session)
    const final = log.events.at(-1)
    check(
      log.progress.run === run &&
        log.progress.slot === session.slot &&
        log.progress.revision === 2 &&
        !log.progress.stopped &&
        log.progress.lease === 0 &&
        final?.kind === 'FOLLOW' &&
        final.recorded >= a.plans[1].since &&
        final.recorded <= seconds() &&
        final.payload.due === final.recorded + 20 &&
        log.progress.due === final.payload.due &&
        !log.more &&
        !log.history.length &&
        log.events.map((e: { kind: string }) => e.kind).join(' ') ===
          'ENROLLED PASSWORD_LOGIN FOLLOW FOLLOW',
      'RECEIPTS',
    )
  }

  let failure: Error | undefined
  try {
    for (let slot = 1; slot <= 100; slot++) {
      await login(slot)
      progress?.(slot)
    }
    // Do not let login throttling stagger the start of live observation.
    for (const s of sessions) {
      for (const [revision, feed] of feeds.entries()) {
        const { data } = await request(
          { action: 'follow', target: target(s.slot, revision), rules, feed, revision },
          s,
        )
        check(data.sessionId === s.sessionId && data.revision === revision + 1, 'FOLLOW')
      }
    }
    for (const session of sessions) await verify(session)
  } catch (e) {
    failure = e instanceof EnrollmentError ? e : Error('MAC_ENROLL_FAILED')
  }
  // A failed operation must not prevent logout of the other owners. Replay
  // the old cookie once to confirm that it no longer authenticates.
  for (const session of sessions) {
    try {
      const { data, header } = await request({ action: 'logout' }, session)
      const { data: guest } = await request(undefined, session)
      check(
        data.status === 'anonymous' &&
          header.startsWith(cookie + '=;') &&
          header.includes('Max-Age=0') &&
          guest.status === 'anonymous' &&
          !guest.sessionId,
        'LOGOUT',
      )
    } catch {
      failure = Error('MAC_ENROLL_LOGOUT')
    }
  }
  if (failure) throw failure
}
