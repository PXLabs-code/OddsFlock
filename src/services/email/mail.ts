// Server only. No browser or Apps Script caller can choose message content.
export type MailEnv = {
  ODDSFLOCK_MAIL_SECRET?: string
  ODDSFLOCK_MAIL_URL?: string
  ODDSFLOCK_MAIL_DAILY_LIMIT?: string
}

export function dailyLimit(env: MailEnv) {
  const value = env.ODDSFLOCK_MAIL_DAILY_LIMIT || '95'
  return /^[1-9]\d{0,3}$/.test(value) && Number(value) <= 1500 ? Number(value) : 0
}
export function mailReady(env: MailEnv) {
  return !!(
    dailyLimit(env) &&
    env.ODDSFLOCK_MAIL_SECRET &&
    /^[a-f0-9]{64}$/.test(env.ODDSFLOCK_MAIL_SECRET) &&
    env.ODDSFLOCK_MAIL_URL &&
    /^https:\/\/script\.google\.com\/macros\/s\/[a-zA-Z0-9_-]+\/exec$/.test(env.ODDSFLOCK_MAIL_URL)
  )
}

export async function mac(secret: string, message: string) {
  const encoder = new TextEncoder()
  const key = await crypto.subtle.importKey(
    'raw',
    encoder.encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const signature = await crypto.subtle.sign('HMAC', key, encoder.encode(message))
  return btoa(String.fromCharCode(...new Uint8Array(signature)))
}

export async function sendRegistrationCode(
  env: MailEnv,
  email: string,
  code: string,
  id: string,
  at: number,
) {
  if (!mailReady(env) || email.length > 254 || !/^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/.test(email))
    return false
  const message = JSON.stringify({ purpose: 'oddsflock-register-v1', id, at, email, code })
  const signature = await mac(env.ODDSFLOCK_MAIL_SECRET!, message)
  const options = {
    credentials: 'omit',
    redirect: 'manual',
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  } as const
  let response = await fetch(env.ODDSFLOCK_MAIL_URL!, {
    ...options,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ message, signature }),
  })
  // ContentService returns a one-time URL. Never replay the POST or forward secrets.
  if (response.status === 302 || response.status === 303) {
    await response.body?.cancel()
    const url = new URL(response.headers.get('location') || '')
    if (
      url.origin !== 'https://script.googleusercontent.com' ||
      url.username ||
      url.password ||
      url.pathname !== '/macros/echo'
    )
      return false
    response = await fetch(url.href, { ...options, method: 'GET' })
  }
  if (
    !response.ok ||
    !response.headers.get('content-type')?.toLowerCase().startsWith('application/json')
  ) {
    await response.body?.cancel()
    return false
  }
  const receipt = (await response.json()) as { ok?: boolean; id?: string }
  return receipt?.ok === true && receipt.id === id
}
