import AxeBuilder from '@axe-core/playwright'
import { expect, test as base, type Page } from '@playwright/test'
import { mcpVersion, names, tools } from '../src/agents/protocol'
import { hubTools } from '../src/v31/protocol'
import { v3Names, v3Tools } from '../src/v3/protocol'
import { vibenet } from '../src/eth/deployment'

// Exercise the real UI, MCP discovery and simulation handlers. Never contact a wallet or external RPC.
const test = base.extend({
  page: async ({ page, baseURL }, run) => {
    const origin = new URL(baseURL!)
    base.skip(!['127.0.0.1', 'localhost', '[::1]'].includes(origin.hostname), 'Requires a local app')
    const unexpected: string[] = []
    page.on('pageerror', (error) => unexpected.push(error.message))
    await page.context().route('**/*', async (route) => {
      const request = route.request()
      const { pathname, origin: host } = new URL(request.url())
      if (host === origin.origin) {
        if (['/api/v1/markets/', '/api/v3/markets/'].includes(pathname) && request.method() === 'GET')
          return route.fulfill({ status: 503, json: { error: { code: 'RPC_UNAVAILABLE' } } })
        if (!pathname.startsWith('/api/') || pathname === '/api/v3/' || pathname === '/api/v3/contract/')
          return route.continue()
        if (pathname === '/api/v1/simulate/' || pathname === '/api/v1/contract/') return route.continue()
        if (
          pathname === '/api/mcp/' &&
          ['server/discover', 'tools/list'].includes(request.postDataJSON()?.method)
        )
          return route.continue()
      }
      unexpected.push(request.method() + ' ' + host + pathname)
      await route.abort()
    })
    await run(page)
    expect(unexpected, 'Unexpected network requests or runtime errors').toEqual([])
  },
})
test.use({ serviceWorkers: 'block' })

async function fits(page: Page) {
  // With scripting disabled, Firefox can report loaded fonts but never resolve
  // the in-page Promise. Poll from the runner, then measure the same layout.
  await expect.poll(() => page.evaluate(() => document.fonts.status)).toBe('loaded')
  const outside = await page.evaluate(() => {
    const right = document.documentElement.clientWidth
    const overflow = Array.from(
      document.querySelectorAll('header nav a, header button, main section, main button, footer a'),
    )
      .filter((el) => {
        const box = el.getBoundingClientRect()
        return box.width && (box.left < -1 || box.right > right + 1)
      })
      .map((el) => el.outerHTML.slice(0, 90))
    return { overflow, scroll: document.documentElement.scrollWidth - right }
  })
  expect(outside).toEqual({ overflow: [], scroll: 0 })
}

async function accessible(page: Page) {
  const { violations } = await new AxeBuilder({ page })
    .include('.ax')
    .withTags(['wcag2a', 'wcag2aa', 'wcag21a', 'wcag21aa'])
    .analyze()
  expect
    .soft(violations.flatMap((v) => v.nodes.map((n) => [v.id, n.target.join(' '), n.failureSummary])))
    .toEqual([])
}

test('Language, theme, keyboard navigation and responsive layouts', async ({ page }) => {
  await page.goto('/eth/')
  await expect(page.getByRole('status').filter({ hasText: '暂时无法验证测试网' })).toBeVisible()
  await fits(page)
  await accessible(page)
  await page.keyboard.press('Tab')
  await expect(page.getByRole('link', { name: '跳到主要内容' })).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(page).toHaveURL(/#agent-main$/)
  await page.getByRole('button', { name: '切换深色模式' }).click()
  await expect(page.locator('html')).toHaveClass(/dark/)
  await page.getByRole('link', { name: 'Switch to English' }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await expect(page.getByRole('button', { name: 'Switch to light theme' })).toBeVisible()
  await page.getByRole('button', { name: 'Replay', exact: true }).click()
  await expect(page.getByRole('slider')).toBeVisible()
  await accessible(page)
  for (const width of [320, 390, 834, 1440]) {
    await page.setViewportSize({ width, height: 840 })
    await fits(page)
  }
  await page.getByRole('button', { name: 'Switch to light theme' }).click()
  await expect(page.locator('html')).not.toHaveClass(/dark/)
  await page.getByRole('link', { name: '切换成中文' }).click()
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await expect(page.getByRole('button', { name: '切换深色模式' })).toBeVisible()
})

test.describe('Static agent discovery', () => {
  test.use({ javaScriptEnabled: false })
  test('Receipt samples can be opened before the client loads', async ({ page }) => {
    await page.goto('/web3/receipts/')
    const links = page.locator('.et-examples a')
    await expect(links).toHaveCount(vibenet.rounds.length)
    await expect(page.locator('#et-hash-input')).toBeDisabled()
    for (const [index, hash] of vibenet.rounds.entries()) {
      const uri = new URL((await links.nth(index).getAttribute('href'))!, page.url())
      expect(uri.origin).toBe(new URL(page.url()).origin)
      expect(uri.pathname).toBe('/web3/receipts/')
      expect(uri.searchParams.get('hash')).toBe(hash)
    }
    await links.first().click()
    await expect(page).toHaveURL(new RegExp('hash=' + vibenet.rounds[0] + '$'))
  })

  for (const en of [false, true]) {
    const path = en ? '/en/' : '/'
    const lang = en ? 'en' : 'zh-CN'
    test(lang + ' home and guide expose APIs and JSON-LD before hydration', async ({ page }) => {
      for (const docs of [false, true]) {
        const url = path + (docs ? 'docs/' : '')
        expect((await page.goto(url))?.status()).toBe(200)
        const main = page.getByRole('main')
        const heading = main.getByRole('heading', { level: 1 })
        await expect(heading).toHaveText(
          docs
            ? en
              ? 'Agent quickstart'
              : 'AI Agent 接入指南'
            : en
              ? 'Crypto price markets'
              : '加密资产价格预测',
        )
        expect(await heading.evaluate((el) => el.closest('[lang]')?.getAttribute('lang'))).toBe(lang)
        const canonical = new URL((await page.locator('link[rel="canonical"]').getAttribute('href'))!)
        expect(canonical.pathname).toBe(url)
        const host = canonical.origin
        await expect(page.locator('meta[name="robots"]')).toHaveAttribute('content', /^index, follow$/)
        for (const [language, prefix] of [
          ['en', '/en/'],
          ['zh-CN', '/'],
          ['x-default', '/en/'],
        ])
          await expect(page.locator('link[hreflang="' + language + '"]')).toHaveAttribute(
            'href',
            host + prefix + (docs ? 'docs/' : ''),
          )
        const data = JSON.parse(await page.locator('script[type="application/ld+json"]').innerText())
        expect(data['@context']).toBe('https://schema.org')
        expect(data['@graph']).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ '@type': 'WebSite', name: 'OddsFlock', url: host + '/' }),
            expect.objectContaining({
              '@type': 'WebAPI',
              url: host + '/api/v3/',
              documentation: host + '/en/docs/',
              isAccessibleForFree: true,
            }),
            expect.objectContaining({
              '@type': docs ? 'TechArticle' : 'WebPage',
              url: canonical.href,
              name: await page.title(),
              inLanguage: lang,
            }),
          ]),
        )
        for (const resource of ['/openapi.json', '/llms.txt', '/.well-known/api-catalog', '/skill.md']) {
          await expect(page.locator('footer a[href="' + resource + '"]')).toBeVisible()
          if (resource !== '/skill.md') {
            const target = host + resource
            const links = page.locator('link[rel=alternate][type]')
            const urls = await links.evaluateAll((items) =>
              items.map((i) => (i as HTMLLinkElement).href.replace(/\/$/, '')),
            )
            expect(urls).toContain(target)
          }
        }
        await expect(main.locator('a[href="/api/v3/"]').first()).toBeVisible()
        if (docs) {
          await expect(main.locator('a[href="/api/v1/"]').first()).toBeVisible()
          await expect(main.locator('a[href*="github.com/"]')).toHaveCount(0)
          for (const file of [
            'v3.mjs',
            'v3.mjs.sha256',
            'v2.mjs',
            'oddsflock.py',
            'oddsflock.py.sha256',
            'delegate.mjs',
            'delegate.mjs.sha256',
          ]) {
            const link = main.locator('a[href="/sdk/' + file + '"]')
            await expect(link).toBeVisible()
            await expect(link).toHaveAttribute('download', file)
          }
          const sdk = main.locator('#sdk')
          await expect(sdk).toContainText('node verify.mjs')
          await expect(sdk).toContainText('node quickstart.mjs')
          await expect(sdk.locator('pre').first()).toContainText('createHash("sha256")')
          for (const example of [sdk.locator('pre').last(), main.locator('#workflow pre').first()]) {
            await expect(example).toContainText('import { createV3Client } from "./v3.mjs"')
            await expect(example).not.toContainText('packages/agent-client')
          }
          for (const name of Object.values(names))
            await expect(main.getByRole('heading', { name, exact: true })).toBeVisible()
        }
        for (const name of Object.values(v3Names)) {
          if (docs) await expect(main.getByRole('heading', { name, exact: true })).toBeVisible()
          else
            await expect(main.getByRole('link', { name, exact: true })).toHaveAttribute(
              'href',
              path + 'docs/#' + name,
            )
        }
        await fits(page)
      }
    })
  }
})

type BrowserTool = (typeof tools)[number] & { execute: (input: unknown) => Promise<unknown> }
type AgentDocument = Document & { modelContext: { active: Map<string, BrowserTool> } }

test('Browser agents register twenty unprivileged tools and respect the input schemas', async ({
  page,
}) => {
  await page.addInitScript(() => {
    const active = new Map<string, BrowserTool>()
    const registerTool = (tool: BrowserTool, { signal }: { signal: AbortSignal }) => {
      if (signal.aborted || active.has(tool.name)) throw Error('Duplicate or inactive registration')
      active.set(tool.name, tool)
      signal.addEventListener('abort', () => active.delete(tool.name), { once: true })
    }
    Object.defineProperty(document, 'modelContext', {
      value: { active, registerTool },
      configurable: true,
    })
  })
  await page.goto('/en/')
  await expect
    .poll(() => page.evaluate(() => (document as AgentDocument).modelContext.active.size))
    .toBe(20)
  const registered = await page.evaluate(() =>
    Array.from(
      (document as AgentDocument).modelContext.active.values(),
      ({ name, description, inputSchema, annotations }) => ({
        name,
        description,
        inputSchema,
        annotations,
      }),
    ),
  )
  expect(registered).toEqual([...v3Tools, ...hubTools, ...tools])
  await expect(
    page.evaluate(() =>
      (document as AgentDocument).modelContext.active
        .get('v3_prepare_transaction')!
        .execute({ action: 'approve', value: '0x1' }),
    ),
  ).rejects.toThrow()
  const v3Contract = await page.evaluate(() =>
    (document as AgentDocument).modelContext.active.get('v3_get_contract')!.execute({}),
  )
  expect(v3Contract).toMatchObject({ chainId: 84538453, testnet: true, currency: 'pxUSDC', decimals: 6 })
  const simulation = await page.evaluate(() =>
    (document as AgentDocument).modelContext.active
      .get('simulate_strategy')!
      .execute({ orders: [{ action: 'buy', side: 'NO', shares: 100 }] }),
  )
  expect(simulation).toMatchObject({
    mode: 'simulation',
    currency: 'ETH',
    noShares: 100,
    yesShares: 0,
    ifNo: { payoutWei: '100000000000000' },
  })
  const contract = await page.evaluate(() =>
    (document as AgentDocument).modelContext.active.get('get_contract')!.execute({}),
  )
  expect(contract).toMatchObject({ chainId: 84538453, testnet: true, currency: 'ETH' })
  await expect(
    page.evaluate(() =>
      (document as AgentDocument).modelContext.active
        .get('get_quote')!
        .execute({ marketId: 1, action: 'buy', side: 'YES', shares: 0 }),
    ),
  ).rejects.toThrow(/Invalid shares/)
})

test('MCP connection checks the modern discovery and tool list, and reports unavailable APIs', async ({
  page,
}) => {
  const calls: string[] = []
  page.on('request', (request) => {
    if (!request.url().endsWith('/api/mcp/')) return
    const { method, params } = request.postDataJSON()
    calls.push(
      [
        method,
        request.headers()['mcp-method'],
        request.headers()['mcp-protocol-version'],
        params._meta?.['io.modelcontextprotocol/protocolVersion'],
      ].join('|'),
    )
  })
  await page.goto('/en/')
  const channel = page.getByRole('region', { name: 'Connect agent' })
  await expect(channel.locator('pre')).toContainText(new URL('/api/mcp/', page.url()).href)
  const check = channel.getByRole('button', { name: 'Test connection' })
  await check.click()
  await expect(channel.getByText(/20 tools available/)).toBeVisible({ timeout: 15000 })
  expect(calls).toEqual(
    ['server/discover', 'tools/list'].map((method) => [method, method, mcpVersion, mcpVersion].join('|')),
  )
  await channel.getByRole('button', { name: 'REST API' }).click()
  await expect(channel.locator('pre')).toContainText('/api/v3/markets/?status=open')
  await check.click()
  await expect(channel.getByText('Connection failed. Retry.')).toBeVisible()
  await channel.getByRole('button', { name: 'TypeScript' }).click()
  await expect(channel.locator('pre')).toContainText('await fetch(url)')
  await expect(channel.getByText('Connection failed. Retry.')).toBeHidden()
  await channel.getByRole('link', { name: 'Quickstart' }).click()
  await expect(page).toHaveURL(/\/en\/docs\/$/)
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
  await page.getByRole('button', { name: 'Check APIs' }).click()
  await expect(page.getByText('20 MCP tools · 8 V3 routes')).toBeVisible()
  const downloads: string[] = []
  page.on('request', (request) => {
    const { pathname } = new URL(request.url())
    if (pathname.startsWith('/sdk/') || pathname.startsWith('/api/v3/')) downloads.push(pathname)
  })
  await page.getByRole('button', { name: 'TypeScript SDK' }).click()
  const sample = page.locator('.v3-sample pre')
  await expect(sample).toContainText('import { createV3Client } from "./v3.mjs"')
  await page.getByRole('link', { name: 'Download & verify' }).click()
  await expect(page).toHaveURL(/\/en\/docs\/#sdk$/)
  await page.locator('#sdk summary').first().click()
  await expect(page.locator('#sdk pre').first()).toBeVisible()
  expect(downloads).toEqual([])
  await fits(page)
  await accessible(page)
})

test('An offline market has no live prices while replay supports keyboard sizing, undo and reset', async ({
  page,
}) => {
  await page.goto('/en/eth/')
  await expect(page.getByRole('status').filter({ hasText: 'Cannot verify the testnet' })).toBeVisible()
  const book = page.getByRole('region', { name: 'On-chain markets' })
  await expect(book).not.toContainText('%')
  const prices = book.getByRole('button', { name: / (YES|NO)$/ })
  await expect(prices).toHaveCount(6)
  for (const price of await prices.all()) {
    await expect(price).toBeDisabled()
    await expect(price).toContainText('—')
  }
  const ticket = page.locator('#agent-order')
  const button = (name: string) => ticket.getByRole('button', { name, exact: true })
  const live = button('Get on-chain quote')
  await expect(live).toBeDisabled()
  await expect(ticket.locator('dd')).toHaveText(['—', '—'])
  await expect(page.getByRole('slider')).toHaveCount(0)
  await expect(page.getByText('Live curve unavailable')).toBeVisible()
  const retry = page.waitForResponse((r) => r.url().endsWith('/api/v1/markets/'))
  await page.getByRole('button', { name: 'Refresh block' }).click()
  expect((await retry).status()).toBe(503)
  await page.getByRole('button', { name: 'Try replay' }).click()
  await expect(button('Replay')).toHaveAttribute('aria-pressed', 'true')
  const qty = ticket.getByRole('textbox', { name: /Shares/ })
  const slider = page.getByRole('slider')
  await slider.press('Home')
  await expect(qty).toHaveValue('1')
  await slider.press('End')
  await expect(qty).toHaveValue('10000')
  await slider.press('ArrowLeft')
  await expect(slider).toHaveAttribute('aria-valuetext', '9,900 shares YES')
  const add = button('Run & append')
  await qty.fill('0')
  await expect(qty).toHaveAttribute('aria-invalid', 'true')
  await expect(add).toBeDisabled()
  await button('100').click()
  await button('Sell').click()
  await expect(ticket.getByRole('alert')).toContainText('Buy this side first')
  await expect(add).toBeDisabled()
  await button('Buy').click()
  const orders = [
    { action: 'buy', side: 'YES', shares: 100 },
    { action: 'sell', side: 'YES', shares: 40 },
  ]
  for (const [i, order] of orders.entries()) {
    if (i === 1) {
      await button('Sell').click()
      await qty.fill(String(order.shares))
    }
    const response = page.waitForResponse((r) => r.url().endsWith('/api/v1/simulate/'))
    await add.click()
    const result = await response
    expect(result.status()).toBe(200)
    expect(result.request().postDataJSON()).toEqual({ orders: orders.slice(0, i + 1) })
    await expect(ticket.locator('summary')).toContainText(i === 0 ? '100 YES / 0 NO' : '60 YES / 0 NO')
  }
  await ticket.locator('summary').click()
  await expect(ticket.getByRole('listitem')).toHaveCount(2)
  await expect(ticket.getByRole('listitem').last()).toContainText('sell 40 YES')
  await fits(page)
  await button('Undo last order').click()
  await expect(ticket.locator('summary')).toContainText('100 YES / 0 NO')
  await button('Reset').click()
  await expect(ticket.locator('summary')).toHaveCount(0)
  await expect(add).toBeDisabled()
  await button('Live quote').click()
  await expect(live).toBeDisabled()
  await expect(page.getByRole('slider')).toHaveCount(0)
  await expect(book).not.toContainText('%')
})
