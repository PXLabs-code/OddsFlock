// Worker and local HTTPS server only. Never send this key to the client or the mail relay.
export type PasswordEnv = {
  ODDSFLOCK_PASSWORD_PEPPER?: string
  ODDSFLOCK_TEST_ENROLLMENT?: string
}
const encoder = new TextEncoder()
const rounds = 100_000 // Workerd Web Crypto PBKDF2 upper bound.
const hex = (data: Uint8Array) => Array.from(data, (n) => n.toString(16).padStart(2, '0')).join('')
const fromHex = (text: string) => Uint8Array.from(text.match(/../g)!, (b) => parseInt(b, 16))
const keyPattern = /^[a-f0-9]{64}$/
export const passwordEnabled = (env: PasswordEnv) => keyPattern.test(env.ODDSFLOCK_PASSWORD_PEPPER ?? '')
export const randomSecret = () => hex(crypto.getRandomValues(new Uint8Array(32)))
export const testSuffix = '@test.oddsflock.invalid'

export function passwordText(value: unknown) {
  if (typeof value !== 'string' || value.length > 256 || !value.trim()) return ''
  const text = value.normalize('NFC')
  const length = Array.from(text).length
  return length >= 15 && length <= 128 && !/[\p{Cc}\p{Cs}]/u.test(text) ? text : ''
}

const hmac = (secret: Uint8Array<ArrayBuffer>, usage: 'sign' | 'verify') =>
  crypto.subtle.importKey('raw', secret, { name: 'HMAC', hash: 'SHA-256' }, false, [usage])

type RecordData = { salt: string; digest: string; iterations: number }
// Bind the verifier to this identity with a deployment secret distinct from the OTP key.
// Web Crypto checks the final MAC, keeping the comparison out of JavaScript.
async function derive(env: PasswordEnv, tag: string, password: string, salt: string) {
  if (!passwordEnabled(env)) throw Error('PASSWORD_CONFIG')
  const pepper = await hmac(fromHex(env.ODDSFLOCK_PASSWORD_PEPPER!), 'sign')
  const secret = await crypto.subtle.sign(
    'HMAC',
    pepper,
    encoder.encode('oddsflock-password-v1\0' + tag + '\0' + password),
  )
  const base = await crypto.subtle.importKey('raw', secret, 'PBKDF2', false, ['deriveKey'])
  return crypto.subtle.deriveKey(
    { name: 'PBKDF2', hash: 'SHA-256', salt: fromHex(salt), iterations: rounds },
    base,
    { name: 'HMAC', hash: 'SHA-256', length: 256 },
    false,
    ['sign', 'verify'],
  )
}
const purpose = encoder.encode('oddsflock-password-check-v1')
export async function hashPassword(env: PasswordEnv, tag: string, password: string): Promise<RecordData> {
  const salt = randomSecret()
  const key = await derive(env, tag, password, salt)
  return {
    salt,
    iterations: rounds,
    digest: hex(new Uint8Array(await crypto.subtle.sign('HMAC', key, purpose))),
  }
}

export async function matchesPassword(
  env: PasswordEnv,
  tag: string,
  password: string,
  row: RecordData | null,
) {
  const valid =
    row && row.iterations === rounds && keyPattern.test(row.salt) && keyPattern.test(row.digest)
  const key = await derive(env, tag, password, valid ? row.salt : randomSecret())
  const matches = await crypto.subtle.verify(
    'HMAC',
    key,
    fromHex(valid ? row.digest : randomSecret()),
    purpose,
  )
  return !!valid && matches
}

// The one-use invitation identifies one fixed non-deliverable slot. It cannot
// target an arbitrary address, edit a prior account, give a session or place a trade.
export async function invitation(
  env: PasswordEnv,
  site: string,
  slot: unknown,
  proof: unknown,
  at: number,
) {
  const cfg = /^v1:([a-f0-9]{16}):(\d{10}):([a-f0-9]{64})$/.exec(env.ODDSFLOCK_TEST_ENROLLMENT ?? '')
  if (
    !cfg ||
    typeof slot !== 'number' ||
    !Number.isInteger(slot) ||
    slot < 1 ||
    slot > 100 ||
    typeof proof !== 'string' ||
    !keyPattern.test(proof)
  )
    return null
  const [, run, end, key] = cfg
  const expires = Number(end)
  if (expires <= at || expires > at + 86400) return null
  const message = ['oddsflock-test-v1', site, run, end, slot].join('|')
  const ok = await crypto.subtle.verify(
    'HMAC',
    await hmac(fromHex(key), 'verify'),
    fromHex(proof),
    encoder.encode(message),
  )
  if (!ok) return null
  return { run, slot, expires, email: run + '-' + String(slot).padStart(3, '0') + testSuffix }
}
