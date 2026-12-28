// Offline release rehearsal. The browser sees the exact exported Worker,
// including CSP and COOP. No socket, DNS resolution, extension or key is used
// to serve the site. Every intercepted request is fulfilled or aborted here.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { resolve } from 'node:path'
import { test } from 'node:test'
import { pathToFileURL } from 'node:url'
import { chromium, webkit, expect } from '@playwright/test'
import { localDatabase } from '../src/web3/auth/local'
import type worker from '../worker/index'

const origin = 'https://oddsflock.invalid'
const routes = [
  '/',
  '/markets/',
  '/agents/?publish=1',
  '/en/agents/?publish=1',
  '/positions/',
  '/delegate/',
]
for (const engine of [chromium, webkit]) {
  test(
    engine.name() + ' keeps the unmodified non-loopback Worker read-only under its own CSP',
    async (t) => {
      const file = resolve('dist/server/index.js')
      const receipt = JSON.parse(await readFile('dist/release.json', 'utf8'))
      assert(receipt.origin === origin, 'Build the isolated .invalid Worker first')
      assert(
        receipt.sha256['server/index.js'] ===
          createHash('sha256')
            .update(await readFile(file))
            .digest('base64'),
      )
      const entry = (await import(pathToFileURL(file).href)).default
      const app = (entry.default ?? entry) as typeof worker
      const env = { DB: localDatabase(), WALLET_READ_ONLY: '0' }
      const browser = await engine.launch({ headless: true })
      t.after(() => browser.close())
      const context = await browser.newContext({
        serviceWorkers: 'block',
        acceptDownloads: false,
        locale: 'zh-CN',
        viewport: engine === webkit ? { width: 390, height: 844 } : { width: 1440, height: 960 },
      })
      const page = await context.newPage()
      let unsafe = 0
      let reads = 0
      let pageErrors = 0
      page.on('pageerror', () => {
        pageErrors++
      })
      await context.route('**/*', async (route) => {
        const req = route.request()
        const url = new URL(req.url())
        const wallet = url.pathname === '/api/wallet/'
        if (
          url.origin !== origin ||
          (url.pathname.startsWith('/api/') && !wallet && url.pathname !== '/api/paper/')
        )
          return route.abort()
        if (
          wallet
            ? req.method() !== 'POST' || req.postDataJSON()?.action !== 'session'
            : req.method() !== 'GET'
        ) {
          unsafe++
          return route.abort()
        }
        const response = await app.fetch(
          new Request(req.url(), {
            method: req.method(),
            headers: req.headers(),
            body: wallet ? req.postData() : null,
          }),
          env,
        )
        if (wallet) {
          const data = await response.clone().json()
          if (response.status === 200 && data.readOnly === true && data.session === null) reads++
          else unsafe++
        }
        return route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body: Buffer.from(await response.arrayBuffer()),
        })
      })
      await context.addInitScript(() => {
        window.addEventListener('eip6963:requestProvider', () =>
          sessionStorage.setItem('unexpected-wallet-call', '1'),
        )
        Object.defineProperty(window, 'ethereum', {
          value: {
            request() {
              sessionStorage.setItem('unexpected-wallet-call', '1')
            },
          },
        })
        sessionStorage.setItem('wallet-watch', 'running')
        window.addEventListener('securitypolicyviolation', (event) => {
          if (event.effectiveDirective.startsWith('script-src'))
            sessionStorage.setItem('script-blocked', '1')
        })
      })
      for (const path of routes) {
        const before = reads
        const response = await page.goto(origin + path)
        assert(response?.status() === 200)
        const headers = response.headers()
        assert(headers['content-security-policy']?.includes("frame-ancestors 'none'"))
        assert.equal(headers['cross-origin-opener-policy'], 'same-origin-allow-popups')
        if (path === '/') {
          await expect(page.getByRole('heading', { name: '钱包收益榜' })).toBeVisible()
          await expect(page.locator('main').getByRole('alert')).toContainText('公开数据暂时无法读取')
          await page.getByRole('button', { name: '登录 / 注册', exact: true }).first().click()
          await expect(page.getByLabel('邮箱地址')).toHaveValue('')
          await page.getByLabel('邮箱地址').fill('hello@example.invalid')
          await expect(page.getByLabel('邮箱地址')).toHaveValue('hello@example.invalid')
          await expect(page.getByRole('link', { name: /ChatGPT/ })).toHaveCount(0)
          await page.keyboard.press('Escape')
          assert.equal(reads, before)
          assert.equal(await page.locator('.top-wallet,.wallet-choice').count(), 0)
          assert.equal(
            await page.evaluate(
              () =>
                sessionStorage.getItem('unexpected-wallet-call') ||
                sessionStorage.getItem('script-blocked'),
            ),
            null,
          )
          assert.equal(pageErrors + unsafe, 0)
          continue
        }
        const trigger = page.locator('.ax-head .top-wallet')
        await expect(trigger).toHaveAttribute('data-blocked', 'true')
        await expect.poll(() => reads).toBeGreaterThan(before)
        if (path !== '/markets/') await expect(page.locator('[data-wallet-paused]').first()).toBeVisible()
        await trigger.click()
        await expect(page.getByRole('dialog').locator('[data-code="READ_ONLY"]')).toBeVisible()
        await expect(
          page.locator('.wallet-choice,.wallet-continue,.wallet-resume,.wallet-transfer'),
        ).toHaveCount(0)
        assert(
          await page.evaluate(
            () =>
              sessionStorage.getItem('wallet-watch') === 'running' &&
              !(
                sessionStorage.getItem('unexpected-wallet-call') ||
                sessionStorage.getItem('script-blocked')
              ),
          ),
        )
        assert.equal(pageErrors, 0)
        assert.equal(unsafe, 0)
      }
    },
  )
}
