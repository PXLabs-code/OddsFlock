import type { AccountEnv } from './email-auth'
import { blankAccount } from '@/features/copy-trading/engine'
import { seconds } from '@/services/cache/store'
import { error, limit, normalize, lifetime, result, tag, withCookie } from './session'
import {
  hashPassword,
  matchesPassword,
  passwordEnabled,
  passwordText,
  invitation,
  randomSecret,
  testSuffix,
} from './password'

type Input = Record<string, unknown>
const notReady = () => error('密码登录暂不可用，请使用邮箱验证码。', 503)
const rejected = () => error('邮箱或密码不正确，或密码登录不可用。', 403)
const choose = () => error('密码应含 15 至 128 个字符，不支持控制字符或全空格。')
const slow = () => error('操作过于频繁，请稍后重试。', 429)
const testTag = async (email: string) => 'test:' + (await tag(email))

export async function enrollTestAccount(env: AccountEnv, input: Input, site: string) {
  const db = env.DB
  const invitationData = await invitation(env, site, input.slot, input.invitation, seconds())
  if (!invitationData || !passwordEnabled(env)) return error('操作不可用。', 403)
  const { run, slot, expires, email } = invitationData
  const emailTag = await testTag(email)
  const password = passwordText(input.password)
  if (!password) return choose()
  if (
    await db.prepare('SELECT 1 FROM paper_test_accounts WHERE run=? AND slot=?').bind(run, slot).first()
  )
    return error('该名额已使用。', 409)
  const owner = 'test:' + crypto.randomUUID()
  const { salt, digest, iterations } = await hashPassword(env, emailTag, password)
  const now = seconds()
  if (expires <= now) return error('名额已到期。', 403)
  const [created] = (await db.batch([
    db
      .prepare(
        'INSERT INTO paper_accounts(owner,created,portfolio,email_tag) VALUES(?,?,?,?) ON CONFLICT(email_tag) DO NOTHING RETURNING owner',
      )
      .bind(owner, now, JSON.stringify(blankAccount()), emailTag),
    db
      .prepare(
        'INSERT INTO paper_test_accounts(owner,run,slot,created,expires) SELECT owner,?,?,?,? FROM paper_accounts WHERE owner=? AND email_tag=?',
      )
      .bind(run, slot, now, expires, owner, emailTag),
    db
      .prepare(
        'INSERT INTO paper_passwords(owner,salt,digest,iterations,changed) SELECT owner,?,?,?,? FROM paper_test_accounts WHERE owner=?',
      )
      .bind(salt, digest, iterations, now, owner),
    db
      .prepare(
        "INSERT INTO paper_test_events(owner,recorded,kind,payload) SELECT owner,?,'ENROLLED','{}' FROM paper_test_accounts WHERE owner=?",
      )
      .bind(now, owner),
  ])) as { results: unknown[] }[]
  return created.results.length
    ? result({ enrolled: true, slot, expires }, 201)
    : error('该名额已使用。', 409)
}

type Credential = {
  owner: string
  salt: string
  digest: string
  iterations: number
  slot: number | null
  expires: number | null
}
export async function passwordLogin(env: AccountEnv, input: Input, site: string, peer: string) {
  if (!passwordEnabled(env)) return notReady()
  const db = env.DB
  const email = normalize(input.email)
  const password = passwordText(input.password)
  if (!(await limit(db, 'pw-peer:' + (await tag(peer)), 30, 60))) return slow()
  if (!email || !password) return rejected()
  const dedicated = email.endsWith(testSuffix)
  const id = dedicated ? await testTag(email) : await tag(email)
  if (!(await limit(db, 'pw-user:' + id, 8, 600))) return slow()
  const row = await db
    .prepare(
      `SELECT a.owner,p.salt,p.digest,p.iterations,t.slot,t.expires
    FROM paper_accounts a JOIN paper_passwords p ON p.owner=a.owner
    LEFT JOIN paper_test_accounts t ON t.owner=a.owner WHERE a.email_tag=?`,
    )
    .bind(id)
    .first<Credential>()
  const valid = await matchesPassword(env, id, password, row)
  if (!valid || !row || dedicated !== (row.slot !== null)) return rejected()
  const now = seconds()
  const expiry = Math.min(now + lifetime, row.expires ?? now + lifetime)
  if (expiry <= now) return rejected()
  const token = randomSecret(),
    session = await tag(token)
  const label = dedicated
    ? '测试账户 ' + String(row.slot).padStart(3, '0')
    : email.slice(0, 1) + '***@' + email.split('@')[1]
  // Recheck the exact verifier and expiry after the expensive KDF. A password
  // rotation that races this request cannot leave an old-password session.
  const actions = [
    db
      .prepare(
        `INSERT INTO paper_sessions(digest,owner,origin,label,expires)
   SELECT ?,p.owner,?,?,? FROM paper_passwords p JOIN paper_accounts a ON a.owner=p.owner
   WHERE p.owner=? AND p.digest=? AND p.salt=? AND p.iterations=? AND a.email_tag=?
   AND NOT EXISTS(SELECT 1 FROM paper_test_accounts t WHERE t.owner=p.owner AND t.expires<=?)
   RETURNING owner`,
      )
      .bind(session, site, label, expiry, row.owner, row.digest, row.salt, row.iterations, id, now),
  ]
  if (dedicated)
    actions.push(
      db
        .prepare(
          `INSERT INTO paper_test_events(owner,recorded,kind,payload)
    SELECT owner,?,'PASSWORD_LOGIN','{}' FROM paper_sessions WHERE digest=?`,
        )
        .bind(now, session),
    )
  actions.push(
    db
      .prepare(
        'DELETE FROM paper_mail_limits WHERE bucket=? AND EXISTS(SELECT 1 FROM paper_sessions WHERE digest=?)',
      )
      .bind('pw-user:' + id, session),
  )
  actions.push(
    db.prepare('DELETE FROM paper_sessions WHERE expires<=?').bind(now),
    db.prepare('DELETE FROM paper_mail_limits WHERE expires<=?').bind(now),
  )
  const [login] = (await db.batch(actions)) as { results: unknown[] }[]
  return login.results.length
    ? withCookie(result({ authenticated: true }), token, expiry - now)
    : rejected()
}

export async function setPassword(
  env: AccountEnv,
  input: Input,
  site: string,
  owner: string,
  session: string,
) {
  if (!passwordEnabled(env)) return notReady()
  const db = env.DB
  const password = passwordText(input.password)
  if (!password) return choose()
  const expired = () => error('请先用邮箱验证码重新登录，在 5 分钟内设置密码。', 403)
  const current = await db
    .prepare(
      `SELECT a.email_tag FROM paper_accounts a JOIN paper_password_grants g ON a.owner=g.owner
   WHERE g.owner=? AND g.session_digest=? AND g.expires>?
   AND NOT EXISTS(SELECT 1 FROM paper_test_accounts t WHERE t.owner=a.owner)`,
    )
    .bind(owner, session, seconds())
    .first<{ email_tag: string }>()
  if (!current) return expired()
  if (!(await limit(db, 'pw-change:' + current.email_tag, 5, 600))) return slow()
  const pwd = await hashPassword(env, current.email_tag, password)
  const token = randomSecret(),
    next = await tag(token),
    now = seconds()
  // Issue the replacement session only from a fresh, unused OTP grant. Every
  // following statement requires that exact random session in this transaction.
  const [rotated] = (await db.batch([
    db
      .prepare(
        `INSERT INTO paper_sessions(owner,digest,origin,label,expires)
      SELECT s.owner,?,s.origin,s.label,? FROM paper_sessions s
      JOIN paper_password_grants g ON g.session_digest=s.digest AND g.owner=s.owner
      JOIN paper_accounts a ON a.owner=s.owner
      WHERE s.owner=? AND s.origin=? AND s.digest=? AND a.email_tag=? AND s.expires>? AND g.expires>?
      AND NOT EXISTS(SELECT 1 FROM paper_test_accounts t WHERE t.owner=s.owner) RETURNING owner`,
      )
      .bind(next, now + lifetime, owner, site, session, current.email_tag, now, now),
    db
      .prepare(
        `INSERT INTO paper_passwords(owner,salt,digest,iterations,changed)
      SELECT owner,?,?,?,? FROM paper_sessions WHERE digest=? AND owner=?
      ON CONFLICT(owner) DO UPDATE SET salt=excluded.salt,digest=excluded.digest,iterations=excluded.iterations,changed=excluded.changed`,
      )
      .bind(pwd.salt, pwd.digest, pwd.iterations, now, next, owner),
    db
      .prepare(
        'DELETE FROM paper_password_grants WHERE owner=? AND EXISTS(SELECT 1 FROM paper_sessions WHERE digest=? AND owner=?)',
      )
      .bind(owner, next, owner),
    db
      .prepare(
        'DELETE FROM paper_sessions WHERE owner=? AND digest<>? AND EXISTS(SELECT 1 FROM paper_sessions WHERE digest=? AND owner=?)',
      )
      .bind(owner, next, next, owner),
    db
      .prepare(
        "UPDATE paper_verification SET expires=0,digest='' WHERE email_tag=? AND EXISTS(SELECT 1 FROM paper_sessions WHERE digest=? AND owner=?)",
      )
      .bind(current.email_tag, next, owner),
    db
      .prepare(
        'DELETE FROM paper_mail_limits WHERE bucket=? AND EXISTS(SELECT 1 FROM paper_sessions WHERE digest=? AND owner=?)',
      )
      .bind('pw-user:' + current.email_tag, next, owner),
  ])) as { results: unknown[] }[]
  return rotated.results.length ? withCookie(result({ authenticated: true }), token) : expired()
}
