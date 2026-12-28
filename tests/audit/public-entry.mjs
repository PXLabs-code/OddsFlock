// Only the public, anonymous entry path. Never execute scripts, follow redirects, or send cookies.
import { createHash } from 'node:crypto'
if (process.argv[2] !== '--live') throw Error('Use --live to check the public debug site')
const site = 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site'
const read = (path, headers = {}) =>
  fetch(site + path, {
    headers,
    redirect: 'manual',
    credentials: 'omit',
    signal: AbortSignal.timeout(15000),
  })
const hash = (v) => createHash('sha256').update(v).digest('base64')
const cookieFlags = (r) => ({
  setCookie: r.headers.has('set-cookie'),
  appSession: r.headers.getSetCookie().some((v) => v.startsWith('__Host-oddsflock=')),
  edgeCookie: r.headers.getSetCookie().some((v) => /^(__cf|cf_)/i.test(v)),
})
const check = async () => {
  const result = { at: new Date().toISOString() }
  const response = await read('/')
  const body = await response.text()
  const csp = response.headers.get('content-security-policy') || ''
  const inline = [],
    scripts = []
  for (const m of body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/gi)) {
    const path = m[1].match(/\bsrc\s*=\s*['"]([^'"]+)['"]/i)?.[1]
    if (path) scripts.push(path)
    else if (m[2]) inline.push(m[2].replaceAll('\r\n', '\n'))
  }
  const etag = response.headers.get('etag')
  result.home = {
    status: response.status,
    hasBrand: body.includes('OddsFlock'),
    ...cookieFlags(response),
    scriptFiles: scripts.length,
    outsideNext: scripts.filter((p) => !p.startsWith('/_next/static/')).length,
    inline: inline.length,
    inlineWithoutCspHash: inline.filter((s) => !csp.includes("'sha256-" + hash(s) + "'")).length,
    unmatchedWithEdgeMarker: inline.filter(
      (s) => !csp.includes("'sha256-" + hash(s) + "'") && /\/cdn-cgi\/|__CF\$/.test(s),
    ).length,
    hasSelfConnect: csp.includes("connect-src 'self'"),
    noFrames: csp.includes("frame-ancestors 'none'"),
    coop: response.headers.get('cross-origin-opener-policy'),
    etagMatchesBody: etag === null ? null : etag.replace(/^W\//, '') === '"' + hash(body) + '"',
  }
  const old = await read('/v4/')
  const redirect = old.headers.get('location')
  result.bookmark = {
    status: old.status,
    pointsHome: !!redirect && new URL(redirect, site).href === site + '/',
  }
  await old.body?.cancel()
  const profile = await read('/api/paper/', { 'X-OddsFlock': 'account' })
  const data = await profile.json().catch(() => ({}))
  result.guest = {
    status: profile.status,
    anonymous: data.status === 'anonymous',
    configured: data.configured === true,
    ...cookieFlags(profile),
    privateNoStore: /private.*no-store/.test(profile.headers.get('cache-control') || ''),
    returnedAccount: ['account', 'history', 'email', 'stars', 'sessionId'].some((k) =>
      Object.hasOwn(data, k),
    ),
  }
  console.log(JSON.stringify(result))
}
check().catch((e) => {
  console.log(JSON.stringify({ error: e.name, code: e.cause?.code }))
  process.exitCode = 1
})
