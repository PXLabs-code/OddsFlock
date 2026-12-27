/** Historical reproduction only. Start a clean, isolated 707e215 production
 * build on loopback and run npm run test:wallet:baseline from the fix branch.
 * 13 contexts, 11 real local challenges; use a fresh server or allow a full
 * minute between runs. No rate-limit retries and no access to a real wallet. */
import { expect, test } from '@playwright/test'
import { probeWallet } from '../tests/wallet-failure-fixture'

const generic = '网络或钱包未响应'
const risk = '安全风险'
const rejected = '已取消钱包请求'
for (const [fault, signs, verifies, message] of [
  ['control', 1, 1, ''],
  ['connect-risk', 0, 0, risk],
  ['connect-cancel', 0, 0, rejected],
  ['lost-challenge', 0, 0, generic],
  ['chunk', 0, 0, generic],
  ['account-internal', 0, 0, generic],
  ['chain-internal', 0, 0, generic],
  ['internal', 1, 0, generic],
  ['pending', 1, 0, '钱包有待处理'],
  ['cancel', 1, 0, rejected],
  ['risk', 1, 0, risk],
  ['timeout', 1, 0, '等待钱包超时'],
  ['lost-verify', 1, 1, generic],
] as const) {
  test('707e215 · ' + fault, async ({ page, baseURL }) => {
    if (fault === 'timeout') await page.clock.install()
    const gate = Promise.withResolvers<void>()
    const p = await probeWallet(page, baseURL, fault, fault === 'timeout' ? gate.promise : undefined)
    let step = 'open'
    try {
      const second = fault === 'risk' ? await page.context().newPage() : undefined
      if (second) await (await probeWallet(second, baseURL, 'control')).open()
      step = 'start'
      await p.start()
      if (fault === 'timeout') {
        await expect.poll(async () => (await p.counts()).signs).toBe(1)
        await page.clock.fastForward(301000)
      }
      step = 'classification'
      if (message) {
        await expect(p.dialog.locator('.wallet-error')).toContainText(message)
        await expect(p.trigger).not.toHaveAttribute('aria-busy', 'true')
      } else await expect(p.dialog).toBeHidden()
      gate.resolve()
      if (fault === 'timeout') await expect.poll(async () => (await p.counts()).settled).toBe(1)
      step = 'request counts'
      const rpc = await p.check(signs, verifies, fault.startsWith('connect-') ? 0 : 1)
      expect(p.api.blockedScripts).toBe(fault === 'chunk' ? 1 : 0)
      if (fault === 'chunk' || fault === 'lost-challenge')
        expect(rpc.checkedAccounts + rpc.checkedChains).toBe(0)
      if (fault === 'account-internal' || fault === 'chain-internal') {
        expect(rpc.checkedAccounts).toBe(1)
        expect(rpc.checkedChains).toBe(1)
      }
      step = 'session'
      if (verifies) await expect(p.trigger).toHaveAttribute('data-verified', 'true')
      else await expect(p.trigger).not.toHaveAttribute('data-verified', 'true')
      if (fault === 'control' || fault === 'lost-verify') {
        // An open modal makes the rest of the document inaccessible to role
        // selectors. Dismiss it without restarting the interrupted attempt.
        if (fault === 'lost-verify') await page.keyboard.press('Escape')
        const action = fault === 'control' ? p.formReady : p.formLogin
        await expect(action).toBeVisible()
        await page.reload()
        await expect(p.trigger).toHaveAttribute('data-verified', 'true')
        await expect(action).toBeVisible()
      }
      if (message === risk) {
        await expect(p.dialog.locator('.wallet-risk')).toContainText('已停止钱包操作')
        await expect(p.dialog.locator('.wallet-choice')).toHaveCount(0)
      }
      if (second) {
        step = 'risk persistence'
        // Observe the old exposure only. Never click any wallet after a risk.
        await expect(second.locator('.wallet-choice')).toBeEnabled()
        await page.reload()
        await expect(p.trigger).toBeEnabled()
        await p.trigger.click()
        await expect(p.dialog.locator('.wallet-choice')).toBeEnabled()
      }
      console.log(
        JSON.stringify({
          fault,
          challenge: p.api.challengeStatus,
          personalSign: rpc.signs,
          verify: p.api.verifyStatus,
          result: message || 'session_and_form_ready',
          blockedScripts: p.api.blockedScripts,
          postChallengeChecks: rpc.checkedAccounts + rpc.checkedChains,
        }),
      )
    } catch {
      // Playwright errors can otherwise include DOM contents, request data or
      // signed-in addresses. Keep only the fixed fault, phase and counters.
      throw Error(JSON.stringify({ fault, step, ...p.api }))
    } finally {
      gate.resolve()
    }
  })
}
