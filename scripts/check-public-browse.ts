/**
 * Anonymous, opt-in test of public wallet and legacy ETH screens. The address
 * and transaction are the project's own examples. Only session reads and a
 * small set of read-only RPC methods are permitted. No injected providers.
 */
import assert from 'node:assert/strict'
import { chromium, firefox, webkit, expect } from '@playwright/test'
import { formatEther, parseEther } from 'viem'
import { published } from '../src/agents/protocol'
import { vibenet } from '../src/eth/deployment'
import { UNIT } from '../src/eth/pricing'
import { networks } from '../src/web3/networks'

const demo = '0xC977CEfeE019D52f67f64E8875b40EDa71deD058'
const reads = new Set([
  'eth_chainId',
  'eth_blockNumber',
  'eth_getBlockByNumber',
  'eth_getCode',
  'eth_call',
  'eth_getBalance',
  'eth_getTransactionByHash',
  'eth_getTransactionReceipt',
])
async function main() {
  assert.deepEqual(process.argv.slice(2), ['--live'], 'Pass --live to check public examples')
  const engine =
    process.env.PX_BROWSER === 'webkit'
      ? webkit
      : process.env.PX_BROWSER === 'firefox'
        ? firefox
        : chromium
  const browser = await engine.launch({
    executablePath: engine === chromium ? process.env.CHROMIUM_PATH : undefined,
  })
  try {
    for (const width of [320, 390, 1440]) {
      const mobile = width < 600
      const en = width === 390
      const home = en ? '/en/' : '/'
      const lang = en ? 'en' : 'zh'
      const context = await browser.newContext({
        serviceWorkers: 'block',
        acceptDownloads: false,
        viewport: { width, height: mobile ? 844 : 960 },
        hasTouch: mobile,
        isMobile: mobile && engine !== firefox,
        locale: en ? 'en-US' : 'zh-CN',
        reducedMotion: 'reduce',
      })
      try {
        const errors: string[] = []
        let rpc: 'off' | 'interrupt' | 'read' = 'off'
        let interrupted = 0
        const seen = new Set<string>()
        await context.route('**/*', async (route) => {
          const req = route.request(),
            url = new URL(req.url())
          if (url.origin === published) {
            const session =
              url.pathname === '/api/wallet/' &&
              !url.search &&
              req.method() === 'POST' &&
              req.postData() === JSON.stringify({ action: 'session' })
            if (
              session ||
              (req.method() === 'GET' &&
                !url.pathname.startsWith('/api/wallet') &&
                !url.pathname.startsWith('/api/v4'))
            )
              return route.continue()
          }
          if (
            url.href === new URL(networks[vibenet.chain].rpc).href &&
            req.method() === 'POST' &&
            rpc !== 'off'
          ) {
            const body = [req.postDataJSON()].flat()
            if (body.length && body.every((call) => call?.jsonrpc === '2.0' && reads.has(call.method))) {
              if (rpc === 'interrupt') {
                interrupted++
                return route.abort()
              }
              for (const call of body) seen.add(call.method)
              return route.continue()
            }
          }
          errors.push('Unexpected request blocked')
          return route.abort()
        })
        await context.addInitScript(() => {
          window.addEventListener('eip6963:requestProvider', () =>
            sessionStorage.setItem('discovery', '1'),
          )
          window.addEventListener('securitypolicyviolation', () =>
            sessionStorage.setItem('unexpected-csp', '1'),
          )
        })
        const page = await context.newPage()
        page.setDefaultTimeout(20000)
        page.on('pageerror', () => errors.push('Uncaught page error'))
        const go = async (path: string) => {
          const r = await page.goto(published + path, { waitUntil: 'domcontentloaded' })
          assert.equal(r?.status(), 200)
          assert.equal(page.url(), published + path)
          await expect(page.locator('.top-wallet')).toHaveAttribute('data-blocked', 'true')
        }
        const verify = async (stage: string) => {
          await expect(page.locator('.top-wallet')).toHaveAttribute('data-blocked', 'true')
          await expect(page.locator('main')).not.toContainText(
            /获取测试 ETH|用钱包交易|由你的钱包签名|部署授权钱包|Get test ETH|Trade with wallet|Signed by your wallet|Deploy agent wallet/i,
          )
          await expect(page.locator('.ax-menu a[href*="/portfolio/"]')).toHaveCount(0)
          const result = await page.evaluate(async () => {
            await document.fonts.ready
            const root = document.documentElement
            return [
              root.scrollWidth - root.clientWidth,
              sessionStorage.getItem('discovery'),
              sessionStorage.getItem('unexpected-csp'),
            ]
          })
          assert.deepEqual(result, [0, null, null], stage)
          assert.deepEqual(errors, [])
          console.log(engine.name(), width, stage, 'OK')
        }

        await go(home + 'verify/?series=weekly')
        await expect(page.locator('.vx-series-select select')).toHaveValue('weekly')
        await expect(page.locator('a[href*="#wallet-history"]')).toHaveCount(0)
        const lookup = page.locator('main a[href*="/delegate/?series="]')
        await expect(lookup).toHaveAttribute('href', home + 'delegate/?series=weekly')
        await lookup.click()
        await expect(page).toHaveURL(published + home + 'delegate/?series=weekly')
        await expect(page.locator('.hx-picker select')).toHaveValue('weekly')
        await expect(page.locator('.hx-address input')).toBeEditable()
        await expect(page.locator('.hx-heading h1')).toHaveText(en ? 'Wallet lookup' : '钱包查询')
        await verify('verification links to the selected public wallet series')
        await go(home + 'delegate/')
        const field = page.locator('.hx-address input')
        await expect(field).toBeEditable()
        await field.fill('invalid')
        await expect(field).toHaveAttribute('aria-invalid', 'true')
        await expect(field).toHaveAccessibleName(en ? 'Agent wallet contract' : '授权钱包合约地址')
        await expect(field).toHaveAccessibleDescription(/0x.*40/)
        await expect(page.locator('#wallet-address-error')).toBeVisible()
        await expect(page.locator('.hx-address button')).toBeDisabled()
        if (!mobile) {
          const input = await field.boundingBox()
          const submit = await page.locator('.hx-address button').boundingBox()
          assert(input && submit && Math.abs(input.y - submit.y) <= 1)
        }
        assert.equal(new URL(page.url()).search, '')
        await verify('invalid address stays local')
        rpc = 'interrupt'
        await page.getByRole('button', { name: /查看示例钱包|View example wallet/ }).click()
        await expect(page.locator('.hx-alert')).toBeVisible({ timeout: 20000 })
        assert(interrupted > 0)
        assert.equal(new URL(page.url()).searchParams.get('wallet'), demo)
        await expect(page.locator('[data-wallet-paused]')).toBeVisible()
        const retry = await page.locator('.hx-alert button').boundingBox()
        assert(retry && retry.width >= 44 && retry.height >= 44)
        await verify('read-only during an interrupted lookup')
        rpc = 'read'
        await page.locator('.hx-alert button').click()
        await expect(page.locator('.hx-wallet .hx-facts').first()).toContainText(/只读|Read only/, {
          timeout: 20000,
        })
        await expect(page.locator('.hx-stats')).toBeVisible()
        assert(seen.has('eth_call') && seen.has('eth_getCode'))
        await verify('public example after retry')
        await page.getByRole('button', { name: /清除查看地址|Clear address/ }).click()
        await expect(field).toHaveValue('')
        assert(!new URL(page.url()).searchParams.has('wallet'))
        await verify('clear lookup')
        rpc = 'off'

        await go(home + 'eth/')
        await expect(page.locator('.ax-height')).toContainText('#', { timeout: 20000 })
        await verify('test ETH market')
        const open = page.locator('.ax-fine .ax-go-trade')
        const quoting = await page.locator('.ax-ticket .ax-actions .ax-primary').isEnabled()
        const qty = page.locator('#ax-qty')
        const shares = '1000'
        if (quoting) {
          await qty.fill(shares)
          await page.locator('.ax-selector .ax-no').click()
          const original = new URL(page.url())
          await page.locator('.ax-language').click()
          await expect(page.locator('.ax-height')).toContainText('#', { timeout: 20000 })
          await expect(qty).toHaveValue(shares)
          if (mobile) await expect(qty).toBeInViewport()
          await expect(page.locator('.ax-selector .ax-no')).toHaveAttribute('aria-pressed', 'true')
          assert.equal(new URL(page.url()).search, original.search)
          assert.equal(new URL(page.url()).pathname, en ? '/eth/' : '/en/eth/')
          await expect(open).toHaveText(/查看滑点试算|Preview slippage/)
          await open.click()
        } else {
          // Current rounds eventually expire. The direct link still stays safe.
          await go('/web3/?lang=' + lang)
        }
        await expect(page.locator('.et-order-title')).toContainText(/仅供浏览|Read only/)
        await expect(page.locator('.et-actions [data-wallet-paused]')).toBeVisible()
        await expect(page.locator('.ax-height')).toContainText('#', { timeout: 20000 })
        const limit = page.locator('.et-limit b')
        if (quoting) {
          await expect(qty).toHaveValue(shares)
          const market = new URL(page.url()).searchParams.get('market')
          assert(market && /^\d+$/.test(market))
          await expect(page.locator('label[for=ax-qty] span')).toHaveText('#' + market + ' · AMM')
          await expect(limit).toHaveText(/^[0-9.]+ ETH$/)
          const exact = parseEther((await limit.innerText()).split(' ')[0])
          const cap = BigInt(shares) * UNIT
          assert(exact > 0n && exact <= cap)
          for (const bps of [50, 100]) {
            const option = page.getByRole('button', { name: bps / 100 + '%', exact: true })
            await option.click()
            await expect(option).toHaveAttribute('aria-pressed', 'true')
            const adjusted = exact + (exact * BigInt(bps)) / 10000n
            await expect(limit).toHaveText(formatEther(adjusted > cap ? cap : adjusted) + ' ETH')
          }
          await qty.fill('0')
          await expect(qty).toHaveAttribute('aria-invalid', 'true')
          await expect(limit).toHaveText('—')
          await qty.fill(shares)
          await expect(limit).toHaveText(/ ETH$/)
          const before = await limit.innerText()
          await page.locator('.ax-language').click()
          await expect(page.locator('html')).toHaveAttribute('lang', en ? 'en' : 'zh-CN')
          await expect(qty).toHaveValue(shares)
          await expect(page.locator('.ax-selector .ax-no')).toHaveAttribute('aria-pressed', 'true')
          await expect(page.getByRole('button', { name: '1%', exact: true })).toHaveAttribute(
            'aria-pressed',
            'true',
          )
          await expect(limit).toHaveText(before)
          assert.equal(new URL(page.url()).searchParams.get('market'), market)
          assert.equal(new URL(page.url()).searchParams.get('lang'), lang)
        } else {
          await expect(page.locator('.ax-ticket .ax-warn')).toContainText(/已截止|round is closed/i)
          await expect(limit).toHaveText('—')
        }
        await verify('slippage preview')

        await go('/portfolio/?lang=' + lang)
        await expect(page.locator('.et-join [data-wallet-paused]')).toBeVisible()
        await expect(page.locator('.et-join-links a')).toHaveCount(2)
        await verify('legacy portfolio')
        await page.locator('.et-join-links a[href*="/web3/receipts/"]').click()
        const example = page.locator('.et-examples a').first()
        await expect(example).toBeVisible()
        const link = new URL(await example.evaluate((a) => (a as HTMLAnchorElement).href))
        assert.equal(link.origin, published)
        assert.equal(link.searchParams.get('hash'), vibenet.rounds[0])
        rpc = 'read'
        await example.click()
        await expect(page.locator('.et-found')).toBeVisible({ timeout: 25000 })
        assert(seen.has('eth_getTransactionReceipt'))
        await verify('public receipt')
        rpc = 'off'
        await page.locator('.ax-language').click()
        await expect(page.locator('html')).toHaveAttribute('lang', en ? 'zh-CN' : 'en')
        await expect(page.locator('.et-found')).toBeVisible({ timeout: 25000 })
        assert.equal(new URL(page.url()).searchParams.get('hash'), vibenet.rounds[0])
        await verify('same receipt in the other language')
        const invalid = page.locator('#et-hash-input')
        await invalid.fill('invalid')
        await page.locator('.et-receipts form button').click()
        await expect(page.locator('.et-receipts [role=alert]')).toContainText('64')
        await page.locator('.ax-language').click()
        await expect(page.locator('html')).toHaveAttribute('lang', en ? 'en' : 'zh-CN')
        await expect(invalid).toHaveValue('invalid')
        await expect(page.locator('.et-receipts [role=alert]')).toContainText(en ? '64-digit' : '64 位')
        await verify('invalid receipt stays local')
      } finally {
        await context.close()
      }
    }
  } finally {
    await browser.close()
  }
}

main().catch((e) => {
  console.error(e instanceof Error ? e.message.slice(0, 280) : 'Public lookup check failed')
  process.exitCode = 1
})
