import { expect, type Page } from '@playwright/test'
import { loopback, setupWallet } from './wallet-fixture'
import type { LoginCode, LoginStage } from '../src/web3/login-diagnostics'

// Only the synthetic provider from wallet-fixture is ever instrumented. The
// counters deliberately exclude params, responses, account IDs and errors.
type Fault =
  | 'control'
  | 'connect-risk'
  | 'connect-cancel'
  | 'lost-challenge'
  | 'chunk'
  | 'account-internal'
  | 'chain-internal'
  | 'chain-disconnected'
  | 'unauthorized'
  | 'disconnected'
  | 'locked'
  | 'wrong-chain'
  | 'internal'
  | 'pending'
  | 'cancel'
  | 'risk'
  | 'timeout'
  | 'lost-verify'
  | 'lost-cookie'
  | 'inactive'
  | 'tamper'
  | 'rate'

type Probe = {
  connections: number
  signs: number
  settled: number
  checkedAccounts: number
  checkedChains: number
  unexpected: number
}
type ProbeWindow = Window & { __pxProbe?: Probe }
const sentinel = 'PRIVATE_PROVIDER_TEXT'

export function localOrigin(baseURL: string | undefined) {
  if (!baseURL || !URL.canParse(baseURL) || !loopback(baseURL))
    throw Error('Wallet probes require a loopback app')
  const url = new URL(baseURL)
  if (url.pathname !== '/' || url.username || url.password || url.search || url.hash)
    throw Error('Use a loopback origin without credentials, path, query or fragment')
  return url.origin
}

export async function probeWallet(
  page: Page,
  baseURL: string | undefined,
  fault: Fault,
  signatureGate?: Promise<void>,
) {
  const origin = localOrigin(baseURL)
  const wallet = await setupWallet(page, { signatureGate })
  const endpoint = origin + '/api/wallet/'
  const api = {
    challenges: 0,
    verifies: 0,
    logouts: 0,
    challengeStatus: 0,
    verifyStatus: 0,
    blockedScripts: 0,
    unexpected: 0,
    leaked: false,
  }
  page.on('console', (msg) => {
    if (msg.text().includes(sentinel)) api.leaked = true
  })
  page.on('response', (response) => {
    if (response.url() !== endpoint || response.request().method() !== 'POST') return
    const action = response.request().postDataJSON()?.action
    if (action === 'challenge') api.challengeStatus = response.status()
    if (action === 'verify') api.verifyStatus = response.status()
  })
  // Keep the browser isolated, and do not proxy unrelated market reads to RPC.
  await page.route('**/*', async (route) => {
    const req = route.request()
    const url = new URL(req.url())
    if (url.origin !== origin) return route.abort()
    if (req.url() === endpoint && req.method() === 'POST') {
      const action = req.postDataJSON()?.action
      if (action === 'challenge') {
        api.challenges++
        if (fault === 'lost-challenge') {
          const issued = await route.fetch({ maxRedirects: 0 })
          api.challengeStatus = issued.status()
          return route.abort('failed')
        }
        if (fault === 'rate')
          return route.fulfill({ status: 429, headers: { 'Retry-After': '30' }, json: { error: 'rate' } })
        if (fault === 'tamper') {
          const response = await route.fetch({ maxRedirects: 0 })
          const body = await response.json()
          return route.fulfill({
            response,
            json: { message: body.message?.replace(new URL(origin).host, 'wrong-origin.invalid') },
          })
        }
      } else if (action === 'verify') {
        api.verifies++
        if (fault === 'lost-cookie') {
          const verified = await route.fetch({ maxRedirects: 0 })
          // route.fetch shares the context's cookie jar. Remove the cookie it
          // stored and send only the body/status to simulate blocked storage.
          await page.context().clearCookies()
          return route.fulfill({ status: verified.status(), json: await verified.json() })
        }
      } else if (action === 'logout') api.logouts++
      else if (action !== 'session') {
        api.unexpected++
        return route.abort()
      }
      return route.fallback()
    }
    // The home page reads the authenticated account's public balance by
    // POST. Block that read here as well, without treating it as a write.
    if (req.method() === 'POST' && /^\/api\/(?:v3|v31\/series\/[\w-]+)\/portfolio\/$/.test(url.pathname))
      return route.abort()
    if (req.method() !== 'GET') {
      api.unexpected++
      return route.abort()
    }
    if (url.pathname.startsWith('/api/')) return route.abort()
    if (
      fault === 'chunk' &&
      api.challenges > 0 &&
      api.verifies === 0 &&
      req.resourceType() === 'script' &&
      url.pathname.includes('/_next/static/chunks/')
    ) {
      // Match SIWE code, not a build-specific chunk number or hash.
      const response = await route.fetch({ maxRedirects: 0 })
      const source = await response.text()
      if (
        source.includes('Issued At:') &&
        source.includes('Expiration Time:') &&
        source.includes('Nonce:')
      ) {
        api.blockedScripts++
        return route.abort('failed')
      }
      return route.fulfill({ response })
    }
    return route.fallback()
  })
  await page.addInitScript(
    ({ fault, origin, endpoint, sentinel }) => {
      if (window !== window.top || location.origin !== origin) return
      const probe: Probe = {
        connections: 0,
        signs: 0,
        settled: 0,
        checkedAccounts: 0,
        checkedChains: 0,
        unexpected: 0,
      }
      ;(window as ProbeWindow).__pxProbe = probe
      let issued = false
      const originalFetch = window.fetch
      window.fetch = async (...args) => {
        const response = await originalFetch(...args)
        const body = args[1]?.body
        if (response.ok && response.url === endpoint && typeof body === 'string') {
          const action = JSON.parse(body).action
          if (action === 'challenge') {
            issued = true
            // Simulate a tab going into the background during challenge I/O.
            if (fault === 'inactive')
              Object.defineProperty(document, 'hidden', { value: true, configurable: true })
          }
          // Headers (including Set-Cookie) have arrived, but the caller never
          // sees the successful response. The server really consumed the nonce.
          if (action === 'verify' && fault === 'lost-verify') throw new TypeError(sentinel)
        }
        return response
      }
      const seen = new Set()
      window.addEventListener(
        'eip6963:announceProvider',
        (event) => {
          const { provider, info } = (event as CustomEvent).detail
          if (info?.rdns !== 'test.oddsflock.wallet' || seen.has(provider)) return
          seen.add(provider)
          const original = provider.request
          provider.request = async (input: { method: string }) => {
            const { method } = input
            const reject = (code?: number, risk = false) => {
              throw Object.assign(new Error(sentinel), {
                code,
                data: risk ? { originalError: { message: '悪質 — 危険フラグ付き' } } : undefined,
              })
            }
            if (method === 'eth_requestAccounts') {
              probe.connections++
              if (fault === 'connect-risk' || fault === 'connect-cancel')
                reject(4001, fault === 'connect-risk')
            } else if (method === 'eth_accounts') {
              if (issued) {
                probe.checkedAccounts++
                if (fault === 'account-internal') reject(-32603)
                if (fault === 'locked') return []
              }
            } else if (method === 'eth_chainId') {
              if (issued) {
                probe.checkedChains++
                if (fault === 'chain-internal') reject(-32603)
                if (fault === 'chain-disconnected') reject(4900)
                if (fault === 'wrong-chain') return '0x1'
              }
            } else if (method === 'personal_sign') {
              probe.signs++
              if (fault === 'internal') reject(-32603)
              if (fault === 'unauthorized') reject(4100)
              if (fault === 'disconnected') reject(4900)
              if (fault === 'pending') reject(-32002)
              if (fault === 'cancel' || fault === 'risk') reject(4001, fault === 'risk')
              try {
                return await original.call(provider, input)
              } finally {
                probe.settled++
              }
            } else {
              probe.unexpected++
              reject(4100)
            }
            return original.call(provider, input)
          }
        },
        { capture: true },
      )
    },
    { fault, origin, endpoint, sentinel },
  )

  const counts = () =>
    page.evaluate(() => {
      const probe = (window as ProbeWindow).__pxProbe
      if (!probe) throw Error('Missing local probe')
      return probe
    })
  const dialog = page.getByRole('dialog')
  const trigger = page.locator('.ax-head .top-wallet')
  const formLogin = page.getByRole('button', { name: '使用钱包登录', exact: true })
  const formReady = page.getByRole('button', { name: '复核预测', exact: true })
  async function open(home = false) {
    await page.goto(home ? './markets/' : './agents/?publish=1')
    await expect(trigger).toBeEnabled()
    await (home ? trigger : formLogin).click()
    await expect(dialog.locator('.wallet-choice')).toHaveCount(1)
  }
  async function start(home = false) {
    await open(home)
    await dialog.locator('.wallet-choice').click()
    if (fault === 'connect-risk' || fault === 'connect-cancel') return
    const review = dialog.locator('.wallet-continue')
    await expect(review).toBeVisible()
    expect(api.challenges).toBe(0)
    expect((await counts()).signs).toBe(0)
    await review.click()
  }
  async function check(signs: number, verifies = 0, challenges = 1) {
    const rpc = await counts()
    expect(rpc).toMatchObject({ connections: 1, signs, unexpected: 0 })
    expect(api).toMatchObject({ challenges, verifies, unexpected: 0, leaked: false })
    if (challenges) expect(api.challengeStatus).toBe(fault === 'rate' ? 429 : 200)
    if (verifies) expect(api.verifyStatus).toBe(200)
    expect(await page.evaluate((token) => document.body.textContent?.includes(token), sentinel)).toBe(
      false,
    )
    return rpc
  }
  async function failure(stage: LoginStage, code: LoginCode, message?: string) {
    const alert = dialog.locator('.wallet-error[role=alert][data-code]')
    await expect(alert).toHaveAttribute('data-stage', stage)
    await expect(alert).toHaveAttribute('data-code', code)
    await expect(trigger).not.toHaveAttribute('aria-busy', 'true')
    await expect(trigger).not.toHaveAttribute('data-wallet-ready', 'true')
    if (message) await expect(alert).toContainText(message)
    await expect(alert).not.toContainText('网络或钱包未响应')
    const records = dialog.locator('.wallet-diagnostics')
    await expect(records.locator('li[data-result=error]')).toContainText([stage])
    // Evaluate in the page and return a boolean: no offending values in
    // diffs, snapshots or error reports on a failed privacy assertion.
    expect(
      await records.evaluate((el, token) => {
        const text = el.textContent ?? ''
        return (
          text.includes(token) ||
          /0x[0-9a-f]{40,}|px-wallet|Nonce:|Issued At:|wants you to sign in|Set-Cookie:/i.test(text)
        )
      }, sentinel),
    ).toBe(false)
  }
  return { api, wallet, counts, dialog, trigger, formLogin, formReady, open, start, check, failure }
}
