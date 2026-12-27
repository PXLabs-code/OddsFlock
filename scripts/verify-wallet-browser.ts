/** Release smoke test. No wallet extension, user account or transaction RPC.
 * A new, unfunded, in-memory test identity accepts at most one validated SIWE.
 * This checks the browser and API. It cannot decide a wallet's safety verdict. */
import assert from 'node:assert/strict'
import { chromium, webkit, expect } from '@playwright/test'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { stringToHex, numberToHex, isAddressEqual } from 'viem'
import { parseSiweMessage, createSiweMessage } from 'viem/siwe'
import { published } from '../src/agents/protocol'
import { defaultChain } from '../src/web3/networks'
import { walletReadOnly } from '../src/web3/wallet-policy'

async function main() {
  if (walletReadOnly(published)) {
    console.error('AUTH-01 BLOCKED: public wallet browser test disabled. No browser opened.')
    process.exitCode = 1
    return
  }
  const [platform, ...extra] = process.argv.slice(2)
  assert((platform === 'chrome' || platform === 'ios') && !extra.length)
  const target = new URL(published)
  assert.equal(target.origin, 'https://predictx-sim-26381.bubblymyrtle512.chatgpt.site')
  const user = privateKeyToAccount(generatePrivateKey())
  const browser =
    platform === 'chrome'
      ? await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/chromium' })
      : await webkit.launch()
  const ios = platform === 'ios'
  const ctx = await browser.newContext({
    viewport: ios ? { width: 390, height: 844 } : { width: 1440, height: 960 },
    hasTouch: ios,
    isMobile: ios,
    locale: 'zh-CN',
    serviceWorkers: 'block',
    acceptDownloads: false,
  })
  const page = await ctx.newPage()
  page.setDefaultTimeout(16000)
  const actions: string[] = []
  let challenge = '',
    active = false,
    signed = false,
    connected = false
  const calls: string[] = []
  try {
    await page.route('**/*', async (route) => {
      const req = route.request()
      const url = new URL(req.url())
      if (url.origin !== target.origin || (req.method() !== 'GET' && url.pathname !== '/api/wallet/'))
        return route.abort()
      return route.continue()
    })
    page.on('response', async (r) => {
      if (r.url() !== target.origin + '/api/wallet/') return
      const body = r.request().postDataJSON()
      if (!['challenge', 'session', 'verify', 'logout'].includes(body.action)) return
      actions.push(body.action + ' ' + r.status())
      if (body.action === 'challenge' && r.ok())
        challenge = (await r.json().catch(() => null))?.message ?? ''
    })
    await page.exposeBinding('pxReleaseIdentity', async ({ frame }, method: unknown, params: unknown) => {
      assert(frame === page.mainFrame() && new URL(frame.url()).origin === target.origin && active)
      assert(
        typeof method === 'string' &&
          ['eth_accounts', 'eth_requestAccounts', 'eth_chainId', 'personal_sign'].includes(method),
      )
      calls.push(method)
      if (method === 'eth_chainId') return numberToHex(defaultChain)
      if (method === 'eth_requestAccounts') connected = true
      if (method !== 'personal_sign') return connected ? [user.address.toLowerCase()] : []
      assert(connected && !signed && Array.isArray(params) && params.length === 2)
      const [hex, address] = params
      assert(isAddressEqual(address, user.address))
      if (!challenge) await expect.poll(() => !!challenge, { timeout: 3000 }).toBe(true)
      const fields = parseSiweMessage(challenge)
      assert(
        fields.issuedAt &&
          fields.expirationTime &&
          fields.nonce &&
          /^[a-zA-Z0-9]{8,120}$/.test(fields.nonce),
      )
      assert(
        Math.abs(+fields.issuedAt - Date.now()) < 60000 &&
          +fields.expirationTime - +fields.issuedAt === 300000,
      )
      const canonical = createSiweMessage({
        address: user.address,
        chainId: defaultChain,
        domain: target.host,
        uri: target.origin + '/',
        version: '1',
        nonce: fields.nonce,
        statement: 'Sign in to OddsFlock for testnet use only. No transaction or token approval.',
        issuedAt: fields.issuedAt,
        expirationTime: fields.expirationTime,
      })
      assert.equal(challenge, canonical)
      assert.equal(hex, stringToHex(canonical))
      signed = true
      return user.signMessage({ message: canonical })
    })
    page.on('pageerror', () => console.log('browser-error'))
    await page.addInitScript({
      content: `
      (function(){
        if(window!==window.top||location.origin!==${JSON.stringify(target.origin)})return
        const provider={request:p=>window.pxReleaseIdentity(p.method,p.params)}
        const info={uuid:crypto.randomUUID(),rdns:'test.oddsflock.siwe',name:'SIWE Test Identity',icon:'data:,'}
        const announce=()=>window.dispatchEvent(new CustomEvent('eip6963:announceProvider',{detail:{info,provider}}))
        window.addEventListener('eip6963:requestProvider',announce)
        announce()
      })()
    `,
    })
    await page.goto(target.origin + '/agents/?publish=1', { waitUntil: 'domcontentloaded' })
    await expect(page.locator('.hx-form')).toBeVisible()
    const trigger = page.locator('.ax-head .top-wallet')
    await expect(trigger).toBeEnabled()
    const button = page.getByRole('button', { name: '使用钱包登录', exact: true })
    await button.click()
    active = true
    await expect(page.getByRole('dialog')).toBeVisible()
    console.log('test wallets', await page.locator('.wallet-choice').count())
    await page.locator('.wallet-choice', { hasText: 'SIWE Test Identity' }).click()
    const review = page.locator('.wallet-continue')
    await expect(review).toBeVisible()
    await expect(page.getByRole('dialog')).toContainText(target.host)
    assert(!signed && !challenge && !calls.includes('personal_sign'))
    await review.click()
    await expect(trigger).toHaveAttribute('data-verified', 'true')
    await expect(trigger).toHaveAttribute('data-wallet-ready', 'true')
    await expect(page.getByRole('button', { name: '复核预测', exact: true })).toBeVisible()
    await expect(button).toHaveCount(0)
    await page.reload({ waitUntil: 'domcontentloaded' })
    await expect(trigger).toHaveAttribute('data-verified', 'true')
    await expect(trigger).toHaveAttribute('data-wallet-ready', 'true')
    await expect(page.getByRole('button', { name: '复核预测', exact: true })).toBeVisible()
    await trigger.click()
    await page.getByRole('button', { name: '退出钱包登录', exact: true }).click()
    await expect(page.getByRole('dialog')).toBeHidden()
    await expect(trigger).toBeEnabled()
    await expect(trigger).not.toHaveAttribute('data-verified', 'true')
    await expect.poll(() => actions.includes('logout 200')).toBe(true)
    assert(signed && actions.includes('verify 200') && actions.includes('logout 200'))
    console.log('browser_siwe_passed', platform)
  } finally {
    active = false
    console.log(JSON.stringify({ platform, calls, actions }))
    await ctx.close()
    await browser.close()
  }
}
main().catch(() => {
  console.error('Browser test stopped. Check the isolated test stages.')
  process.exitCode = 1
})
