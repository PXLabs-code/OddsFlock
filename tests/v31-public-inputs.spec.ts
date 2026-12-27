import { expect, test } from '@playwright/test'
import { loopback } from './wallet-fixture'

// Hold the script requests open until the prerendered controls have been checked.
// Never depend on a slow network, a working RPC endpoint or a wallet extension.
test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' })

const screens = [
  ['delegate/', '.hx-address input', 'address'],
  ['en/delegate/?series=weekly', '.hx-picker select', 'weekly'],
  ['status/?series=weekly', '.hx-picker select', 'weekly'],
  ['verify/?series=weekly', '.vx-series-select select', 'weekly'],
  ['?series=weekly', '.vx-series-select select', 'weekly'],
  ['docs/?series=weekly', '.v3-pick select', 'weekly'],
  ['en/docs/?series=daily', '.v3-pick select', 'daily'],
  ['eth/', '#ax-qty', 'quantity'],
  ['web3/', '#ax-qty', 'quantity'],
] as const

for (const [path, selector, kind] of screens) {
  test('Anonymous controls wait for their handlers on /' + path, async ({ page, baseURL }) => {
    test.skip(!baseURL || !loopback(baseURL), 'Only run against the isolated local app')
    const origin = new URL(baseURL!).origin
    const scripts = Promise.withResolvers<void>()
    const session = Promise.withResolvers<void>()
    const unexpected: string[] = []
    page.on('pageerror', (e) => unexpected.push(e.name))
    await page.context().route('**/*', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin === origin) {
        if (url.pathname === '/api/wallet/') {
          if (req.method() === 'POST' && req.postData() === JSON.stringify({ action: 'session' })) {
            await session.promise
            return route.fulfill({ json: { session: null, logoutSession: null, readOnly: true } })
          }
        } else if (req.method() === 'GET') {
          if (url.pathname.startsWith('/api/')) {
            return route.fulfill({ status: 503, json: { error: { code: 'UNAVAILABLE' } } })
          }
          if (req.resourceType() === 'script') await scripts.promise
          return route.continue()
        }
      }
      unexpected.push(req.method() + ' ' + url.pathname)
      return route.abort()
    })
    try {
      await page.goto('./' + path, { waitUntil: 'commit' })
      const field = page.locator(selector)
      const guide = selector === '.v3-pick select'
      await expect(field).toBeVisible()
      await expect(field).toBeDisabled()
      if (guide) await expect(page.locator('.v3-pick .ax-primary')).toBeDisabled()
      scripts.resolve()
      // A delayed anonymous session must not keep public controls disabled.
      await expect(field).toBeEnabled()
      if (kind === 'address') {
        await field.fill('invalid')
        await expect(field).toHaveAttribute('aria-invalid', 'true')
        await expect(page.locator('#wallet-address-error')).toBeVisible()
        await expect(page.locator('.hx-address button')).toBeDisabled()
      } else if (kind === 'quantity') {
        await field.fill('787')
        await expect(field).toHaveValue('787')
      } else {
        await expect(field).toHaveValue(kind)
        if (guide) {
          await expect(page.locator('.v3-pick .ax-primary')).toBeEnabled()
          const other = kind === 'daily' ? 'weekly' : 'daily'
          await field.selectOption(other)
          await expect(page.locator('#v3_get_quote .ax-doc-path code')).toHaveText(
            '/api/v31/series/' + other + '/quote/',
          )
        }
      }
      session.resolve()
      await expect(page.locator('.top-wallet')).toHaveAttribute('data-blocked', 'true')
      if (kind === 'address') await expect(field).toHaveValue('invalid')
      if (kind === 'quantity') await expect(field).toHaveValue('787')
      expect(unexpected).toEqual([])
    } finally {
      scripts.resolve()
      session.resolve()
    }
  })
}
