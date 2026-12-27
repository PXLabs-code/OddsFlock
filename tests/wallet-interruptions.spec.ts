import { expect, test } from '@playwright/test'
import { probeWallet } from './wallet-failure-fixture'

// Separate from wallet-failures to stay within 12 challenges per minute.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
test.use({ trace: 'off', screenshot: 'off', video: 'off', serviceWorkers: 'block' })

for (const home of [true, false]) {
  test(
    (home ? 'home' : 'forecast') + ' signs once without a late SIWE chunk and restores both entry points',
    async ({ page, baseURL }) => {
      const p = await probeWallet(page, baseURL, 'chunk')
      await p.start(home)
      await expect(p.dialog).toBeHidden()
      await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
      await p.check(1, 1)
      expect(p.api.blockedScripts).toBe(0)
      await p.trigger.click()
      const diagnostics = p.dialog.locator('.wallet-diagnostics')
      await diagnostics.locator('summary').click()
      const sequence = [
        'wallet_discovery',
        'account_request',
        'chain_check',
        'challenge_request',
        'challenge_received',
        'siwe_validation',
        'signer_recheck',
        'signature_requested',
        'signature_received',
        'signature_verified',
        'session_confirmed',
        'application_ready',
      ]
      const stages = await diagnostics.locator('li[data-result=ok] span code').allTextContents()
      expect(stages.filter((s) => sequence.includes(s))).toEqual(sequence)
      await expect(diagnostics.locator('li[data-result=error]')).toHaveCount(0)
      await p.dialog.getByRole('button', { name: '关闭', exact: true }).click()
      await expect(p.dialog).toBeHidden()
      if (home) await page.goto('./agents/?publish=1')
      await expect(p.trigger).toHaveAttribute('data-verified', 'true')
      await expect(p.formReady).toBeVisible()
      await page.reload()
      await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
      await expect(p.formReady).toBeVisible()
      await page.evaluate(() => window.dispatchEvent(new Event('focus')))
      await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
      await expect(p.formReady).toBeVisible()
      await p.trigger.click()
      await p.dialog.getByRole('button', { name: '退出钱包登录', exact: true }).click()
      await expect(p.dialog).toBeHidden()
      await expect(p.formLogin).toBeVisible()
      await page.reload()
      await expect(p.trigger).toBeEnabled()
      await expect(p.trigger).not.toHaveAttribute('data-verified', 'true')
      await expect(p.formLogin).toBeVisible()
      expect(p.api).toMatchObject({ challenges: 1, verifies: 1, logouts: 1, unexpected: 0 })
      expect(p.wallet.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
      expect(p.wallet.calls.filter((m) => m === 'eth_requestAccounts')).toHaveLength(1)
      expect(await p.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
    },
  )
}

test('a wrong SIWE host after issuance never reaches personal_sign', async ({ page, baseURL }) => {
  const p = await probeWallet(page, baseURL, 'tamper')
  await p.start()
  await p.failure('siwe_validation', 'SIWE_INVALID')
  const rpc = await p.check(0)
  expect(rpc.checkedAccounts + rpc.checkedChains).toBe(0)
})

for (const expired of [false, true]) {
  test(
    'backgrounded challenge ' + (expired ? 'expires in place' : 'requires one new foreground gesture'),
    async ({ page, baseURL }) => {
      if (expired) await page.clock.install()
      const p = await probeWallet(page, baseURL, 'inactive')
      await p.start()
      const resume = p.dialog.locator('.wallet-resume')
      await expect(resume).toBeVisible()
      await expect(p.dialog.locator('[role=status]')).toHaveAttribute('data-stage', 'signature_gesture')
      await p.check(0)
      if (expired) {
        await page.clock.fastForward(301000)
        await p.failure('signature_gesture', 'EXPIRED')
        await expect(resume).toHaveCount(0)
        await p.check(0)
        return
      }
      await page.evaluate(() => {
        Reflect.deleteProperty(document, 'hidden')
        document.dispatchEvent(new Event('visibilitychange'))
      })
      await expect(resume).toBeVisible()
      await p.check(0)
      await resume.click()
      await expect(p.dialog).toBeHidden()
      await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
      await expect(p.formReady).toBeVisible()
      await p.check(1, 1)
    },
  )
}

for (const [event, code] of [
  ['stop', 'LOGIN_CANCELLED'],
  ['close', 'LOGIN_CANCELLED'],
  ['timeout', 'WALLET_TIMEOUT'],
  ['account', 'ACCOUNT_CHANGED'],
  ['chain', 'CHAIN_CHANGED'],
  ['disconnect', 'PROVIDER_DISCONNECTED'],
] as const) {
  test(
    'while personal_sign is pending, ' + event + ' invalidates late results before verification',
    async ({ page, baseURL }) => {
      if (event === 'timeout') await page.clock.install()
      const gate = Promise.withResolvers<void>()
      const p = await probeWallet(page, baseURL, 'control', gate.promise)
      try {
        await p.start()
        await expect.poll(async () => (await p.counts()).signs).toBe(1)
        await expect(p.dialog.locator('[role=status]')).toHaveAttribute(
          'data-stage',
          'signature_requested',
        )
        await expect(p.dialog.locator('.wallet-continue,.wallet-resume')).toHaveCount(0)
        if (event === 'timeout') await page.clock.fastForward(301000)
        if (event === 'stop')
          await p.dialog.getByRole('button', { name: '停止本次登录', exact: true }).click()
        if (event === 'close') await p.dialog.getByRole('button', { name: '关闭', exact: true }).click()
        if (event === 'account') await p.wallet.setAccount(1)
        if (event === 'chain') await p.wallet.setChain(1)
        if (event === 'disconnect') await p.wallet.disconnect()
        if (event === 'close') {
          await expect(p.dialog).toBeHidden()
          await expect(p.trigger).not.toHaveAttribute('aria-busy', 'true')
        } else await p.failure('signature_requested', code)
        const pending = await p.check(1)
        expect(pending.settled).toBe(0)
        if (event === 'stop') {
          // The UI has stopped waiting, but EIP-1193 cannot withdraw the
          // outstanding prompt. No second permission request may reach it.
          await p.dialog.locator('.wallet-choice').click()
          await p.failure('account_request', 'REQUEST_PENDING')
          await p.check(1)
        }
      } finally {
        gate.resolve()
      }
      // Wait for the real provider promise to settle before checking absence
      // of side effects. The page must not silently sign in on a late reply.
      await expect.poll(async () => (await p.counts()).settled).toBe(1)
      await expect(p.trigger).not.toHaveAttribute('data-verified', 'true')
      await expect(p.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
      await p.check(1)
      expect(p.api.logouts).toBe(0)
    },
  )
}
