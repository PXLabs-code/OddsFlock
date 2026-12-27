import { test, expect, type Page } from '@playwright/test'
import { keccak256, zeroHash } from 'viem'
import { mcpVersion, version } from '../src/agents/protocol'
import { identity } from '../src/v3/config'
import { observedAt } from '../src/v3/oracle'
import { marketQuestion } from '../src/v3/intent'
import { seriesBySlug, seriesDirectory, seriesPath } from '../src/v31/series/registry'
import { curveQuote, afterTradeBps } from '../src/eth/pricing'
import { loopback } from './wallet-fixture'

// Fixed historical test clock, synthetic reserves and blocks, actual pinned
// market terms. No server-side RPC, wallet, SDK downloads or third-party host.
const directory = seriesDirectory()
const now = Math.min(...directory.map((s) => s.firstCutoff)) - 600
const pool = { yesReserve: 10_000_000_000n, noReserve: 10_000_000_000n }
const cost = curveQuote(pool, true, true, 1n, 1_000_000n)!
const order = { marketId: 2, action: 'buy', side: 'YES', shares: 1 }
const listing = {
  version,
  testnet: true,
  series: directory,
  marketCount: directory.reduce((n, s) => n + s.count, 0),
}

test.use({ serviceWorkers: 'block', reducedMotion: 'reduce' })
test.beforeEach(({ baseURL }) => {
  test.skip(!baseURL || !loopback(baseURL), 'Only run against a local app')
})

async function fixture(page: Page, base: string) {
  const origin = new URL(base).origin
  const calls: string[] = []
  const issues: string[] = []
  const state = { slug: 'daily', mode: 'ok' }
  await page.clock.install({ time: now * 1000 })
  page.on('pageerror', (e) => issues.push(e.name))
  await page.context().route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    const path = url.pathname
    const deny = () => {
      issues.push(req.method() + ' ' + url.origin + path)
      return route.abort()
    }
    if (url.origin !== origin || path.startsWith('/sdk/')) return deny()
    if (!path.startsWith('/api/')) return route.continue()
    const headers = await req.allHeaders()
    if (headers.cookie || headers.authorization) return deny()
    // The wallet provider checks the anonymous session once before discovery.
    // A public read-only response must keep the guide usable without a wallet.
    if (path === '/api/wallet/') {
      if (
        req.method() !== 'POST' ||
        url.search ||
        req.postData() !== JSON.stringify({ action: 'session' })
      )
        return deny()
      return route.fulfill({ json: { session: null, logoutSession: null, readOnly: true } })
    }
    const slug = state.slug
    const { net, catalogue } = seriesBySlug(slug)!
    const root = seriesPath(slug)
    const head = {
      ...identity(net),
      block: { height: String(net.block + 15n), time: now, hash: keccak256('0xf00d') },
    }
    const reserves = { yesReserveMicro: String(pool.yesReserve), noReserveMicro: String(pool.noReserve) }
    const terms = catalogue[1]
    const row = {
      ...terms,
      ...reserves,
      marketId: 2,
      question: marketQuestion(terms),
      yesBps: 5000,
      noBps: 5000,
      collateralMicro: reserves.yesReserveMicro,
      volumeMicro: '0',
      proofHash: zeroHash,
      candleEndsAt: observedAt(terms.closesAt),
      observedAt: 0,
      sourceMarketId: 0,
      submitBefore: terms.closesAt + 86400,
      result: null,
      priceE8: '0',
      status: 'open',
    }
    const mcp = path === '/api/mcp/' && req.method() === 'POST'
    if (!mcp && req.method() !== 'GET') return deny()
    const body = mcp ? req.postDataJSON() : null
    const name = mcp
      ? body?.params?.name
      : path === '/api/v31/series/'
        ? 'v31_list_series'
        : path === root + 'markets/'
          ? 'v3_list_markets'
          : path === root + 'quote/'
            ? 'v3_get_quote'
            : null
    const args = mcp ? body.params.arguments : Object.fromEntries(url.searchParams)
    if (
      mcp &&
      (headers['mcp-method'] !== 'tools/call' ||
        headers['mcp-name'] !== name ||
        headers['mcp-protocol-version'] !== mcpVersion ||
        body.method !== 'tools/call' ||
        body.params._meta?.['io.modelcontextprotocol/protocolVersion'] !== mcpVersion)
    )
      return deny()
    calls.push((mcp ? 'mcp:' : 'rest:') + name)
    let data
    if (name === 'v31_list_series') {
      expect(args).toEqual({})
      data = state.mode === 'registry' ? { ...listing, series: directory.slice(1) } : listing
    } else if (name === 'v3_list_markets') {
      expect(args).toEqual(mcp ? { series: slug, status: 'open' } : { status: 'open' })
      data = {
        ...head,
        count: catalogue.length,
        markets: state.mode === 'empty' ? [] : [row],
        totalCollateralMicro: String(pool.yesReserve * BigInt(catalogue.length)),
      }
    } else if (name === 'v3_get_quote') {
      expect(args).toEqual(mcp ? { series: slug, ...order } : { ...order, marketId: '2', shares: '1' })
      // A different valid AMM state must still fail when the same block
      // number and hash were already reported for the market read.
      const source =
        state.mode === 'reserves' ? { yesReserve: 12_000_000_000n, noReserve: 12_000_000_000n } : pool
      const price = curveQuote(source, true, true, 1n, 1_000_000n)!
      data = {
        ...head,
        ...order,
        yesReserveMicro: String(source.yesReserve),
        noReserveMicro: String(source.noReserve),
        amountMicro: String(price + (state.mode === 'price' ? 1n : 0n)),
        winningMicro: '1000000',
        beforeYesBps: 5000,
        afterYesBps: Number(afterTradeBps(source, true, true, 1n, price, 1_000_000n)),
        deadline: now + 90,
        closesAt: terms.closesAt,
      }
    } else return deny()
    return route.fulfill({
      json: mcp
        ? {
            jsonrpc: '2.0',
            id: body.id,
            result: {
              isError: state.mode === 'tool',
              content: [{ type: 'text', text: JSON.stringify(data) }],
              structuredContent: data,
            },
          }
        : data,
    })
  })
  return { calls, state, issues }
}

async function fits(page: Page) {
  expect(
    await page.evaluate(async () => {
      await document.fonts.ready
      const max = document.documentElement.clientWidth
      return (
        document.documentElement.scrollWidth <= max &&
        Array.from(document.querySelectorAll('main button, main select')).every((node) => {
          const box = node.getBoundingClientRect()
          return !box.width || (box.left >= -1 && box.right <= max + 1)
        })
      )
    }),
  ).toBe(true)
}
const flow = ['v31_list_series', 'v3_list_markets', 'v3_get_quote']

test('read-only documentation carries a reviewed series and section across languages', async ({
  page,
  baseURL,
}) => {
  const fx = await fixture(page, baseURL!)
  const pick = page.locator('.v3-pick select')
  await page.goto('./en/docs/?series=weekly#v3_get_quote')
  await expect(page.locator('[data-wallet-paused]')).toBeVisible()
  await expect(page.locator('#workflow .v3-steps li')).toHaveCount(4)
  await expect(pick).toHaveValue('weekly')
  const section = page.locator('#v3_get_quote')
  await section.locator('summary').click()
  await expect(section.locator('.ax-example pre')).toContainText('/api/v31/series/weekly/quote/')
  await expect(section.locator('details > pre')).not.toContainText('"series"')
  await expect(section).toContainText('Quotes need no wallet address or nonce')
  await expect(
    page.locator(
      'a[href$="forecast-guide.md"], #v3_prepare_transaction .ax-example, #prepare_transaction .ax-example',
    ),
  ).toHaveCount(0)
  await page.locator('.ax-language').click()
  await expect(page).toHaveURL(/\/docs\/\?series=weekly#v3_get_quote$/)
  await expect(page.locator('html')).toHaveAttribute('lang', 'zh-CN')
  await expect(pick).toHaveValue('weekly')
  await expect(section.locator('h2')).toBeInViewport()
  await fits(page)
  for (const query of ['unknown', 'weekly&series=v3']) {
    await page.goto('./docs/?series=' + query)
    await expect(page.locator('[data-wallet-paused]')).toBeVisible()
    await expect(pick).toHaveValue('daily')
    await expect(section.locator('.ax-doc-path code')).toHaveText('/api/v31/series/daily/quote/')
  }
  expect(fx.calls).toEqual([])
  expect(fx.issues).toEqual([])
})

test('the public pilot includes readable examples and does not run them in the browser', async ({
  page,
  baseURL,
}) => {
  const fx = await fixture(page, baseURL!)
  await page.goto('./en/docs/#wallet-sdk')
  const panel = page.locator('#wallet-sdk')
  await expect(panel).toBeVisible()
  await expect(panel.locator('pre').first()).toHaveText('python3 -I -B oddsflock.py check BTC')
  await expect(panel.locator('a[href="/pilot.md"]')).toHaveText('Full instructions')
  await panel.locator('summary').first().click()
  await expect(panel.locator('pre').nth(1)).toContainText('createDelegateClient')
  await panel.locator('summary').last().click()
  await expect(panel.locator('pre').last()).toContainText('inspectSettlement')
  await fits(page)
  expect(fx.calls).toEqual([])
  expect(fx.issues).toEqual([])
})

test('Anonymous MCP and SDK examples use one reviewed series, cost and expiry', async ({
  page,
  baseURL,
}) => {
  const fx = await fixture(page, baseURL!)
  await page.goto('./en/docs/')
  const guide = page.locator('#series')
  for (const file of ['oddsflock.py', 'oddsflock.py.sha256', 'delegate.mjs', 'delegate.mjs.sha256']) {
    const link = guide.locator('a[href="/sdk/' + file + '"]')
    await expect(link).toHaveAttribute('download', file)
    await expect(link).toBeVisible()
  }
  const pick = page.getByRole('combobox', { name: 'Market series' })
  await expect(pick).toHaveValue('daily')
  const run = page.getByRole('button', { name: 'Get quote', exact: true })
  const status = page.locator('article [role=status]')
  const code = page.locator('.v3-sample pre')
  const panel = page.locator('.v3-preview')
  await expect(run).toBeInViewport({ ratio: 1 })
  expect(fx.calls).toEqual([])
  await run.click()
  await expect(panel).toContainText('1 YES · ' + Number(cost) / 1e6 + ' pxUSDC')
  await expect(panel).toContainText(/Quote expires [0-9:]+ UTC/)
  await expect(status).toContainText('daily #2')
  expect(fx.calls).toEqual(flow.map((n) => 'mcp:' + n))
  await guide.locator('summary').first().click()
  const mcp = guide.locator('pre').first()
  await expect(mcp).toContainText('Mcp-Name: v3_get_quote')
  await expect(mcp).toContainText('"marketId": 2')
  await expect(mcp).toContainText('"series": "daily"')
  await fits(page)
  await guide.locator('summary').first().click()
  for (const tab of ['Python', 'TypeScript SDK', 'cURL']) {
    await page.getByRole('button', { name: tab, exact: true }).click()
    await expect(panel).toHaveCount(0)
    if (tab === 'Python') {
      fx.state.slug = 'weekly'
      await pick.selectOption('weekly')
      await expect(page.locator('#sdk pre').last()).toContainText('series: "weekly"')
      await expect(page.locator('#workflow pre').first()).toContainText('series: "weekly"')
      await expect(code).toContainText('series = "weekly"')
      await expect(code).toContainText('api.quote(m["marketId"], "YES", "buy", 1, series=series)')
      await expect(page.getByRole('link', { name: 'Download & verify' })).toHaveAttribute(
        'href',
        '#series',
      )
    } else if (tab === 'TypeScript SDK') {
      await expect(code).toContainText('createV3Client({ origin, series: "weekly" })')
      await expect(code).toContainText('await api.quote(')
    } else await expect(code).toContainText('/api/v31/series/weekly/')
    fx.calls.length = 0
    await run.click()
    await expect(status).toContainText('weekly #2')
    await expect(panel).toBeVisible()
    expect(fx.calls).toEqual(flow.map((n) => 'rest:' + n))
    await fits(page)
  }
  await page.clock.fastForward(91000)
  await expect(status).toContainText('Quote expired')
  await expect(panel).toHaveCount(0)
  expect(fx.issues).toEqual([])
})

test('Directory drift, failed MCP calls, empty books and one micro-unit price edits stop the preview', async ({
  page,
  baseURL,
}) => {
  const fx = await fixture(page, baseURL!)
  await page.goto('./docs/')
  const run = page.getByRole('button', { name: '获取报价', exact: true })
  for (const [mode, message, count] of [
    ['tool', '无法核验返回数据', 1],
    ['registry', '系列清单已变化', 1],
    ['empty', '请更换系列', 2],
    ['price', '无法核验返回数据', 3],
    ['reserves', '无法核验返回数据', 3],
  ] as const) {
    fx.calls.length = 0
    fx.state.mode = mode
    await run.click()
    await expect(page.locator('article [role=status]')).toContainText(message)
    await expect(page.locator('.v3-preview')).toHaveCount(0)
    expect(fx.calls).toHaveLength(count)
  }
  expect(fx.issues).toEqual([])
})
