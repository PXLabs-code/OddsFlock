import { expect, test } from '@playwright/test'
import { probeWallet } from './wallet-failure-fixture'

// One isolated server per project/file. This file spends 11 real challenges.
process.env.PLAYWRIGHT_NO_COPY_PROMPT = '1'
test.use({ trace: 'off', screenshot: 'off', video: 'off', serviceWorkers: 'block' })

for (const [fault, stage, code, text, signatures] of [
  ['connect-cancel', 'account_request', 'USER_REJECTED', '已取消钱包请求', 0],
  ['lost-challenge', 'challenge_request', 'API_NETWORK', '未收到登录挑战', 0],
  ['account-internal', 'signer_recheck', 'ACCOUNT_READ_FAILED', '无法读取钱包账户', 0],
  ['chain-internal', 'signer_recheck', 'CHAIN_READ_FAILED', '无法读取钱包网络', 0],
  ['locked', 'signer_recheck', 'ACCOUNT_CHANGED', '锁定', 0],
  ['wrong-chain', 'signer_recheck', 'CHAIN_CHANGED', '网络不匹配', 0],
  ['internal', 'signature_requested', 'PROVIDER_INTERNAL', '钱包内部错误', 1],
  ['pending', 'signature_requested', 'REQUEST_PENDING', '待处理的请求', 1],
  ['cancel', 'signature_requested', 'USER_REJECTED', '已取消钱包请求', 1],
] as const) {
  test(fault + ' isolates ' + stage + ' / ' + code + ' without a retry', async ({ page, baseURL }) => {
    const p = await probeWallet(page, baseURL, fault)
    await p.start()
    await p.failure(stage, code, text)
    await expect(p.trigger).not.toHaveAttribute('data-verified', 'true')
    await expect(p.trigger).not.toHaveAttribute('data-blocked', 'true')
    const rpc = await p.check(signatures, 0, fault === 'connect-cancel' ? 0 : 1)
    const rechecked = stage === 'signer_recheck' || stage === 'signature_requested'
    expect(rpc.checkedAccounts > 0).toBe(rechecked)
    expect(rpc.checkedChains > 0).toBe(rechecked)
  })
}

test('a nested risk outranks 4001 and stops wallet access across open tabs and reload', async ({
  page,
  context,
  baseURL,
}) => {
  const other = await probeWallet(await context.newPage(), baseURL, 'control')
  await other.open()
  await page.bringToFront()
  const p = await probeWallet(page, baseURL, 'risk')
  await p.start()
  await p.failure('signature_requested', 'SECURITY_RISK', '安全风险')
  await p.check(1)
  for (const current of [p, other]) {
    await expect(current.trigger).toHaveAttribute('data-blocked', 'true')
    await expect(current.dialog.locator('.wallet-choice,.wallet-resume,.wallet-continue')).toHaveCount(0)
  }
  expect(await other.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
  await page.reload()
  await expect(p.trigger).toHaveAttribute('data-blocked', 'true')
  await expect(p.formLogin).toHaveCount(0)
  expect(await p.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
  expect(p.api).toMatchObject({ challenges: 1, verifies: 0, unexpected: 0 })
})

test('a lost verify body with a retained cookie needs explicit read-only reconciliation', async ({
  page,
  baseURL,
}) => {
  const p = await probeWallet(page, baseURL, 'lost-verify')
  await p.start()
  await p.failure('signature_verified', 'API_NETWORK')
  await expect(p.trigger).toHaveAttribute('data-verified', 'true')
  await p.check(1, 1)
  await p.dialog.locator('.wallet-recheck').click()
  await expect(p.dialog).toBeHidden()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  await expect(p.formReady).toBeVisible()
  await p.check(1, 1)
  expect(p.api.logouts).toBe(0)
  await page.reload()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  await expect(p.formReady).toBeVisible()
  expect(await p.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
})

test('a verified signature without cookie storage cannot enable a signer', async ({ page, baseURL }) => {
  const p = await probeWallet(page, baseURL, 'lost-cookie')
  await p.start()
  await p.failure('session_confirmed', 'COOKIE_MISSING', 'Cookie')
  await expect(p.trigger).not.toHaveAttribute('data-verified', 'true')
  await expect(p.dialog.locator('.wallet-recheck')).toHaveCount(0)
  await p.check(1, 1)
  expect(p.api.logouts).toBe(0)
  await page.reload()
  await expect(p.formLogin).toBeVisible()
  await expect(p.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  expect(await p.counts()).toMatchObject({ connections: 0, signs: 0, unexpected: 0 })
})

test('429 holds new prompts for Retry-After and never automatically reopens them', async ({
  page,
  baseURL,
}) => {
  await page.clock.install()
  const p = await probeWallet(page, baseURL, 'rate')
  await p.start()
  await p.failure('challenge_request', 'RATE_LIMITED', '过于频繁')
  const choice = p.dialog.locator('.wallet-choice')
  await expect(choice).toBeDisabled()
  await page.clock.fastForward(15000)
  await expect(choice).toBeDisabled()
  await page.clock.fastForward(16000)
  await expect(choice).toBeEnabled()
  await p.check(0)
})
