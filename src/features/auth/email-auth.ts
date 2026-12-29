import { dailyLimit, mailReady, mac, sendRegistrationCode, type MailEnv } from '@/services/email/mail'
import type { Database } from '@/database/store'
import { blankAccount } from '@/features/copy-trading/engine'
import { seconds } from '@/services/cache/store'

import { tag, limit, error, result, normalize, withCookie, cookie, lifetime } from './session'
import { passwordEnabled, testSuffix, type PasswordEnv } from './password'
import { enrollTestAccount, passwordLogin, setPassword } from './password-api'

export { error, result } from './session'
export type AccountEnv = MailEnv & PasswordEnv & { DB: Database }

function otp(key: string, challenge: string, code: string) {
  return mac(key, 'oddsflock-otp-v1:' + challenge + ':' + code)
}
async function send(env: AccountEnv, email: string, emailTag: string) {
  const db = env.DB
  const at = seconds(),
    day = Math.floor(at / 86400)
  const owner = 'email:' + emailTag
  const challenge = crypto.randomUUID()
  let n = crypto.getRandomValues(new Uint32Array(1))[0]
  while (n >= 4294000000) n = crypto.getRandomValues(new Uint32Array(1))[0]
  const code = String(n % 1000000).padStart(6, '0')
  const digest = await otp(env.ODDSFLOCK_MAIL_SECRET!, challenge, code)
  // Reserve the per-email slot and the deployment allowance atomically.
  // A request rejected at the quota boundary must not revoke an earlier code.
  const maximum = dailyLimit(env)
  const [reserved, total, quota] = (await db.batch([
    db
      .prepare(
        `INSERT INTO paper_verification(owner,email_tag,challenge,digest,sent,expires,day,sends)
 SELECT ?,?,?,?,?,?,?,1 WHERE NOT EXISTS (
   SELECT 1 FROM paper_mail_limits WHERE bucket='mail-total' AND expires>? AND hits>=?
 ) ON CONFLICT(owner) DO UPDATE SET email_tag=excluded.email_tag,challenge=excluded.challenge,
 digest=excluded.digest,sent=excluded.sent,expires=excluded.expires,attempts=0,day=excluded.day,
 sends=CASE WHEN day=excluded.day THEN sends+1 ELSE 1 END
 WHERE sent<=? AND (day!=excluded.day OR sends<10) RETURNING owner`,
      )
      .bind(owner, emailTag, challenge, digest, at, 0, day, at, maximum, at - 60),
    db
      .prepare(
        `INSERT INTO paper_mail_limits(bucket,hits,expires)
      SELECT 'mail-total',1,? WHERE EXISTS (SELECT 1 FROM paper_verification WHERE owner=? AND challenge=?)
      ON CONFLICT(bucket) DO UPDATE SET hits=CASE WHEN expires<=? THEN 1 ELSE hits+1 END,
      expires=CASE WHEN expires<=? THEN excluded.expires ELSE expires END RETURNING hits`,
      )
      .bind(at + 86400, owner, challenge, at, at),
    db.prepare("SELECT hits,expires FROM paper_mail_limits WHERE bucket='mail-total'"),
  ])) as { results: { hits: number; expires: number }[] }[]
  if (!reserved.results.length) {
    const current = quota.results[0]
    if (current?.hits >= maximum && current.expires > at) {
      const response = error('今日邮件额度已用完，请稍后重试。', 429)
      response.headers.set('Retry-After', String(current.expires - at))
      return response
    }
    return error('请间隔 60 秒再发送，每天最多 10 次。', 429)
  }
  if (total.results.length !== 1) throw Error('MAIL_QUOTA')
  const sent = await sendRegistrationCode(env, email, code, challenge, at).catch(() => false)
  if (!sent) {
    await db
      .prepare("UPDATE paper_verification SET expires=0,digest='' WHERE owner=? AND challenge=?")
      .bind(owner, challenge)
      .all()
    return error('暂时无法确认邮件投递，请稍后重新获取验证码。', 502)
  }
  // A password change can clear this digest while the relay is delivering the code.
  const available = await db
    .prepare(
      'UPDATE paper_verification SET expires=? WHERE owner=? AND challenge=? AND digest=? RETURNING owner',
    )
    .bind(at + 600, owner, challenge, digest)
    .first()
  if (!available) return error('请重新获取验证码。', 409)
  return result({ sent: true })
}

async function verify(env: AccountEnv, email: string, emailTag: string, code: unknown, site: string) {
  const invalid = () => error('验证码无效或已过期，请重新确认。', 403)
  if (typeof code !== 'string' || !/^\d{6}$/.test(code)) return invalid()
  const db = env.DB
  const id = 'email:' + emailTag
  const row = await db
    .prepare(
      `UPDATE paper_verification SET attempts=attempts+1
 WHERE owner=? AND email_tag=? AND expires>? AND attempts<5 RETURNING challenge`,
    )
    .bind(id, emailTag, seconds())
    .first<{ challenge: string }>()
  if (!row) return invalid()
  const now = seconds()
  const digest = await otp(env.ODDSFLOCK_MAIL_SECRET!, row.challenge, code)
  const token = Array.from(crypto.getRandomValues(new Uint8Array(32)), (n) =>
    n.toString(16).padStart(2, '0'),
  ).join('')
  const session = await tag(token)
  const label = email.slice(0, 1) + '***@' + email.split('@')[1]
  // The same conditional proof gates both account creation and the new session.
  // Consume the OTP in the batch but keep the cooldown and daily counter.
  const proof =
    'SELECT email_tag FROM paper_verification WHERE owner=? AND challenge=? AND digest=? AND expires>? AND attempts<=5'
  const args = [id, row.challenge, digest, now]
  const [, login] = (await db.batch([
    db
      .prepare(
        `INSERT INTO paper_accounts(owner,created,portfolio,email_tag)
 SELECT ?,?,?,email_tag FROM (${proof}) WHERE true ON CONFLICT(email_tag) DO NOTHING`,
      )
      .bind(crypto.randomUUID(), now, JSON.stringify(blankAccount()), ...args),
    db
      .prepare(
        `INSERT INTO paper_sessions(owner,digest,origin,label,expires)
 SELECT owner,?,?,?,? FROM paper_accounts WHERE email_tag IN (${proof}) RETURNING owner`,
      )
      .bind(session, site, label, now + lifetime, ...args),
    ...(passwordEnabled(env)
      ? [
          db
            .prepare(
              `INSERT INTO paper_password_grants(session_digest,owner,expires)
     SELECT digest,owner,? FROM paper_sessions WHERE digest=? AND origin=?`,
            )
            .bind(now + 300, session, site),
        ]
      : []),
    db
      .prepare(
        "UPDATE paper_verification SET expires=0,digest='' WHERE owner=? AND challenge=? AND digest=? AND expires>?",
      )
      .bind(...args),
  ])) as { results: unknown[] }[]
  if (!login.results.length) return invalid()
  return withCookie(result({ authenticated: true }), token)
}

export async function identify(
  request: Request,
  env: AccountEnv,
  site: string,
  peer: string,
  input?: Record<string, unknown>,
) {
  const db = env.DB
  const configured = mailReady(env)
  const raw = request.headers
    .get('cookie')
    ?.split(';')
    .map((c) => c.trim())
    .find((c) => c.startsWith(cookie + '='))
    ?.slice(cookie.length + 1)
  const digest = raw && /^[a-f0-9]{64}$/.test(raw) ? await tag(raw) : ''
  const enabled = passwordEnabled(env)
  const guest = () =>
    result({ status: 'anonymous', configured, ...(enabled && { passwordEnabled: true }) })
  if (input?.action === 'logout') {
    if (digest && input.sessionId !== digest.slice(0, 24))
      return error('登录状态已变更，请刷新后重试。', 409)
    if (digest)
      await db.prepare('DELETE FROM paper_sessions WHERE digest=? AND origin=?').bind(digest, site).all()
    return withCookie(guest(), '')
  }
  const session = digest
    ? await db
        .prepare(
          enabled
            ? `SELECT s.owner,s.label,s.expires,
          EXISTS(SELECT 1 FROM paper_passwords p WHERE p.owner=s.owner) AS has_password,
          COALESCE((SELECT g.expires FROM paper_password_grants g WHERE g.owner=s.owner AND g.session_digest=s.digest AND g.expires>?3),0) AS setup_until,
          EXISTS(SELECT 1 FROM paper_test_accounts t WHERE t.owner=s.owner) AS managed
          FROM paper_sessions s WHERE s.digest=?1 AND s.origin=?2 AND s.expires>?3
          AND NOT EXISTS(SELECT 1 FROM paper_test_accounts t WHERE t.owner=s.owner AND t.expires<=?3)`
            : "SELECT owner,label,expires FROM paper_sessions WHERE digest=? AND origin=? AND expires>? AND owner NOT LIKE 'test:%'",
        )
        .bind(digest, site, seconds())
        .first<{
          owner: string
          label: string
          expires: number
          has_password?: number
          setup_until?: number
          managed?: number
        }>()
    : null
  if (input?.action === 'test-enroll' || input?.action === 'password-login') {
    if (session) return error('你已登录，请先退出当前账户。', 409)
    return input.action === 'test-enroll'
      ? enrollTestAccount(env, input, site)
      : passwordLogin(env, input, site, peer)
  }
  if (input?.action === 'send' || input?.action === 'verify') {
    if (session) return error('你已登录，请先退出当前账户。', 409)
    if (!configured) return error('邮件服务尚未配置。', 503)
    const email = normalize(input.email)
    if (!email || email.endsWith(testSuffix)) return error('请输入有效的邮箱地址。')
    const emailTag = await tag(email)
    const sendCode = input.action === 'send'
    if (!(await limit(db, input.action + ':' + (await tag(peer)), sendCode ? 12 : 40, 600)))
      return error('操作过于频繁，请稍后重试。', 429)
    if (!sendCode) return verify(env, email, emailTag, input.code, site)
    const now = seconds()
    await db.batch([
      db.prepare('DELETE FROM paper_sessions WHERE expires<=?').bind(now),
      db.prepare('DELETE FROM paper_mail_limits WHERE expires<=?').bind(now),
      db.prepare('DELETE FROM paper_verification WHERE sent<?').bind(now - 86400),
    ])
    return send(env, email, emailTag)
  }
  if (!session) return input ? error('请先登录', 401) : guest()
  const sessionId = digest.slice(0, 24)
  if (input && input.sessionId !== sessionId) return error('登录状态已变更，请刷新后重试。', 409)
  if (input?.action === 'password-set') return setPassword(env, input, site, session.owner, digest)
  return {
    owner: session.owner,
    digest,
    profile: {
      email: session.label,
      sessionId,
      expires: session.expires,
      configured,
      ...(enabled && {
        passwordEnabled: true,
        hasPassword: !!session.has_password,
        passwordSetupUntil: session.setup_until ?? 0,
        managedTest: !!session.managed,
      }),
    },
  }
}
