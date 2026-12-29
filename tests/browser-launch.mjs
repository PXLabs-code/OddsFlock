// Optional Linux package binaries for an offline runner. Bundled Playwright
// browsers remain the default when no system paths were explicitly supplied.
export function browserLaunch(name) {
  if (name === 'chromium' && process.env.CHROMIUM_PATH)
    return { executablePath: process.env.CHROMIUM_PATH }
  if (name === 'firefox' && process.env.FIREFOX_PATH)
    return { executablePath: process.env.FIREFOX_PATH, channel: 'moz-firefox' }
  return {}
}
