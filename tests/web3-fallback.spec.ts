import { expect, test, type Page } from '@playwright/test'

// No injected wallet, stored user profile, RPC or signing credentials. Exercise
// the same constraints a storage-restricted embedded browser can impose.
test.beforeEach(async ({ page, baseURL }) => {
  const app = baseURL && new URL(baseURL)
  if (!app || !['127.0.0.1', 'localhost', '[::1]'].includes(app.hostname)) {
    test.skip(true, 'Run only against a loopback test instance')
    return
  }
  await page.route(/^https?:\/\//, (route) => {
    const target = new URL(route.request().url())
    if (target.origin !== app.origin || target.pathname.endsWith('/api/wallet/')) return route.abort()
    return route.continue()
  })
  await page.addInitScript(() => {
    const denied = () => new DOMException('Storage unavailable', 'SecurityError')
    const counter = { attempts: 0 }
    Object.defineProperty(window, '__pxDemoAccess', { value: counter })
    const open = IDBFactory.prototype.open
    IDBFactory.prototype.open = function (name, ...options) {
      if (name === 'predictx-v1') {
        counter.attempts++
        throw denied()
      }
      return open.call(this, name, ...options)
    }
    const Channel = window.BroadcastChannel
    if (Channel) {
      window.BroadcastChannel = class extends Channel {
        constructor(name: string) {
          if (name === 'px-sync') throw denied()
          super(name)
        }
      }
    }
    const setItem = Storage.prototype.setItem
    Storage.prototype.setItem = function (key, value) {
      if (key.startsWith('px-')) throw denied()
      setItem.call(this, key, value)
    }
  })
})

async function walletHeader(page: Page) {
  await expect(page.locator('.chain-header .top-wallet')).toBeEnabled()
  await expect(
    page.locator('.center-box, .error-bar, .avatar, .balance, .sign-in-links, .bell'),
  ).toHaveCount(0)
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth - innerWidth),
  ).toBeLessThanOrEqual(0)
}

async function demoAttempts(page: Page) {
  return page.evaluate(
    () => (window as Window & { __pxDemoAccess?: { attempts: number } }).__pxDemoAccess?.attempts,
  )
}

test('Web3 and receipts work without the demo ledger or wallet authorization', async ({ page }) => {
  const errors: string[] = []
  let walletRequests = 0
  page.on('pageerror', (e) => errors.push(e.name))
  page.on('request', (r) => {
    if (r.url().endsWith('/api/wallet/')) walletRequests++
  })
  await page.goto('./web3/')
  await expect(page.locator('.chain-heading h1')).toContainText('链上市场')
  await walletHeader(page)
  await page.locator('.chain-heading .net-picker').selectOption('11155111')
  await expect(page.locator('.chain-credits strong').first()).toContainText('—')
  await page.getByRole('button', { name: '切换余额可见性' }).click()
  await expect(page.locator('.chain-credits strong').first()).toContainText('••••')
  await page.getByRole('button', { name: '交易记录', exact: true }).click()
  await expect(page.locator('.chain-journal')).toContainText('登录查看此钱包的交易记录')
  await page.getByRole('button', { name: 'Switch to English' }).click()
  await expect(page.locator('.chain-heading h1')).toContainText('On-chain markets')
  await page.getByRole('button', { name: 'Dark mode' }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  expect(await demoAttempts(page)).toBe(0)

  // Cold load the nested route as if a link were opened from a wallet browser.
  await page.goto('./web3/receipts/')
  await expect(page.locator('.chain-heading h1')).toContainText('测试网交易回执')
  await walletHeader(page)
  await page.locator('button.proof-row').first().click()
  await expect(page.locator('#receipt-details h2').first()).toHaveText('部署合约')
  await page.locator('.proof-path a').click()
  await expect(page.locator('.chain-heading h1')).toContainText('链上市场')
  expect(await demoAttempts(page)).toBe(0)
  expect(walletRequests).toBe(0)
  expect(errors).toEqual([])
})

test('a demo loading failure keeps retry and a working route to Web3', async ({ page }) => {
  await page.goto('./')
  const message = page.locator('.center-box [role=alert]')
  await expect(message).toContainText(/无法加载演示账户|无法连接 Supabase/)
  const retry = page.getByRole('button', { name: '重试', exact: true })
  await expect(retry).toBeEnabled()
  await retry.click()
  await expect(message).toBeVisible()
  await page.getByRole('link', { name: '进入 Web3 链上市场' }).click()
  await expect(page.locator('.chain-heading h1')).toContainText('链上市场')
  await walletHeader(page)
  await page.locator('.chain-header .wordmark').click()
  await expect(message).toBeVisible()
  await expect(retry).toBeEnabled()
})

test('a blocked public node shows an archived ledger without any live verification badge', async ({
  page,
}) => {
  await page.goto('./web3/receipts/')
  await expect(page.locator('.proof-archive')).toContainText('未实时核验')
  await expect(page.locator('.proof-stats')).toContainText('10,024.64')
  await expect(page.locator('.proof-ok')).toHaveCount(0)
  await expect(page.getByRole('button', { name: '导出 JSON' })).toBeDisabled()
  await page.locator('button.proof-row').nth(3).click()
  await expect(page.locator('#receipt-details')).toContainText('#50934427')
  await walletHeader(page)
})

test('a chain mismatch must not be masked by archived numbers', async ({ page }) => {
  await page.route('https://rpc.moderato.tempo.xyz/**', async (route) => {
    const body = route.request().postDataJSON()
    const wrongNetwork = (req: { id: number; method: string }) => ({
      jsonrpc: '2.0',
      id: req.id,
      result: req.method === 'eth_chainId' ? '0x1' : '0x4000000',
    })
    await route.fulfill({ json: Array.isArray(body) ? body.map(wrongNetwork) : wrongNetwork(body) })
  })
  await page.goto('./web3/receipts/')
  await expect(page.locator('.proof .chain-warning')).toContainText('链上数据与记录不一致')
  await expect(page.locator('.proof-archive,.proof-ok')).toHaveCount(0)
  await expect(page.locator('.proof-stats')).not.toContainText('10,024.64')
  await expect(page.getByRole('button', { name: '导出 JSON' })).toBeDisabled()
})
