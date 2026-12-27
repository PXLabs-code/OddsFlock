import assert from 'node:assert/strict'

// Test the response without retaining any cookie values. The deployed edge
// adds bot management to anonymous reads. The Worker itself must set nothing.
export function checkAnonymousCookies(headers: Headers, live: boolean) {
  const cookies = headers.getSetCookie()
  if (!cookies.length) return 0
  assert(live && cookies.length === 1, 'Unexpected cookie on an anonymous response')
  const [pair, ...attrs] = cookies[0].split(';').map((part) => part.trim())
  assert(/^__cf_bm=[^;,\s]+$/.test(pair), 'Unexpected application cookie')
  const required = ['Secure', 'HttpOnly', 'Partitioned', 'SameSite=None', 'Path=/', 'Domain=chatgpt.site']
  const keys = attrs.map((v) => v.split('=')[0].toLowerCase())
  assert(new Set(keys).size === keys.length, 'Duplicate edge cookie attribute')
  for (const attribute of required) assert(attrs.includes(attribute), 'Unexpected edge cookie scope')
  return 1
}
