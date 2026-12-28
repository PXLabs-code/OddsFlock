// Bind public tools to the same explicit origin as the deployed Worker.
export function taskOrigin(value = process.env.WALLET_ORIGIN) {
  const url = new URL(value || 'about:blank')
  if (url.protocol !== 'https:' || url.username || url.password || url.origin !== value)
    throw Error('Set WALLET_ORIGIN to the exact HTTPS site origin, without path or trailing slash')
  return url.origin
}
