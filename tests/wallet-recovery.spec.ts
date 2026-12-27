import { test, expect } from '@playwright/test'
import { probeWallet } from './wallet-failure-fixture'

test.use({ trace: 'off', screenshot: 'off', video: 'off', serviceWorkers: 'block' })

for (const [fault, stage, code, signs] of [
  ['chain-disconnected', 'signer_recheck', 'PROVIDER_DISCONNECTED', 0],
  ['unauthorized', 'signature_requested', 'PROVIDER_UNAUTHORIZED', 1],
  ['disconnected', 'signature_requested', 'PROVIDER_DISCONNECTED', 1],
] as const) {
  test(fault + ' reports the exact stage without verifying', async ({ page, baseURL }) => {
    const p = await probeWallet(page, baseURL, fault)
    await p.start()
    await p.failure(stage, code)
    await p.check(signs)
  })
}

test('a device clock 370 seconds ahead fails SIWE validation before requesting a signature', async ({
  baseURL,
  page,
}) => {
  await page.clock.setFixedTime(new Date(Date.now() + 370000))
  const p = await probeWallet(page, baseURL, 'control')
  await p.start()
  await p.failure('siwe_validation', 'SIWE_INVALID', '设备时间')
  await expect(p.dialog.getByRole('alert')).not.toContainText('签名未通过验证')
  await p.check(0)
})

test('Escape dismisses a pending signature and discards the late response', async ({ baseURL, page }) => {
  const gate = Promise.withResolvers<void>()
  const p = await probeWallet(page, baseURL, 'control', gate.promise)
  try {
    await p.start()
    await expect.poll(async () => (await p.counts()).signs).toBe(1)
    await page.keyboard.press('Escape')
    await expect(p.dialog).toBeHidden()
    await expect(p.trigger).not.toHaveAttribute('aria-busy', 'true')
  } finally {
    gate.resolve()
  }
  await expect.poll(async () => (await p.counts()).settled).toBe(1)
  await p.check(1)
  await expect(p.trigger).not.toHaveAttribute('data-verified', 'true')
})

test('three failed reads after successful verification need only a deliberate read-only match', async ({
  baseURL,
  page,
}) => {
  const p = await probeWallet(page, baseURL, 'control')
  let dropped = 0
  await page.route('**/api/wallet/', (r) => {
    if (p.api.verifies && dropped < 3 && r.request().postDataJSON()?.action === 'session') {
      dropped++
      return r.abort()
    }
    return r.fallback()
  })
  await p.start()
  await p.failure('session_confirmed', 'API_NETWORK')
  expect(dropped).toBe(3)
  await expect(p.trigger).toHaveAttribute('data-verified', 'true')
  await expect(p.trigger).toHaveAttribute('data-wallet-state', 'unmatched')
  await p.dialog.locator('.wallet-recheck').click()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  await expect(p.formReady).toBeVisible()
  await p.check(1, 1)
  expect(p.api.logouts).toBe(0)
})

test('losing the local provider hint lets the user select and check the same wallet without re-signing', async ({
  page,
  baseURL,
}) => {
  const p = await probeWallet(page, baseURL, 'control')
  await p.start()
  await expect(p.formReady).toBeVisible()
  await page.evaluate(() => localStorage.removeItem('predictx.wallet.provider.v1'))
  await page.reload()
  await expect(p.trigger).toHaveAttribute('data-wallet-state', 'unmatched')
  await expect(p.trigger).toHaveAttribute('data-verified', 'true')
  await expect(p.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  await expect(p.formLogin).toHaveCount(0)
  await page.getByRole('button', { name: '核对已登录钱包', exact: true }).click()
  await expect(p.dialog.locator('.wallet-match-provider')).toHaveCount(1)
  await p.wallet.setAccount(1)
  await p.dialog.locator('.wallet-match-provider').click()
  await expect(p.dialog.locator('.wallet-error[data-code="ACCOUNT_CHANGED"]')).toBeVisible()
  await expect(p.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  await p.wallet.setAccount(0)
  await p.wallet.setChain(1)
  await p.dialog.locator('.wallet-match-provider').click()
  await expect(p.dialog.locator('.wallet-error[data-code="CHAIN_CHANGED"]')).toBeVisible()
  await expect(p.trigger).not.toHaveAttribute('data-wallet-ready', 'true')
  await p.wallet.setChain(84538453)
  await p.dialog.locator('.wallet-match-provider').click()
  await expect(p.formReady).toBeVisible()
  await expect(p.trigger).toHaveAttribute('data-wallet-ready', 'true')
  await page.reload()
  await expect(p.formReady).toBeVisible()
  expect(p.wallet.calls.filter((m) => m === 'eth_requestAccounts')).toHaveLength(1)
  expect(p.wallet.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
  expect(p.api).toMatchObject({ challenges: 1, verifies: 1, logouts: 0, unexpected: 0 })
})

test('copied diagnostics contain only a short local attempt, stage results and timing buckets', async ({
  baseURL,
  page,
}) => {
  // Write into this page in memory only. Never read or change the system clipboard.
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'clipboard', {
      value: {
        async writeText(value: string) {
          const lines = value.split('\n')
          const ok =
            /^PX-[0-9a-f]{8}$/.test(lines[0]) &&
            lines
              .slice(1)
              .every((line) =>
                /^[a-z_]+ (ok|start|error)( [A-Z_]+)? (lt1s|1-5s|5-15s|15-60s|60s\+)$/.test(line),
              ) &&
            lines.some((line) => line.includes('signature_requested error PROVIDER_UNAUTHORIZED')) &&
            !/0x[0-9a-f]{8,}|PRIVATE_PROVIDER_TEXT|nonce|cookie|wants you to sign|https?:/i.test(value)
          document.documentElement.dataset.diagnosticOk = String(ok)
        },
      },
    })
  })
  const p = await probeWallet(page, baseURL, 'unauthorized')
  await p.start()
  await p.failure('signature_requested', 'PROVIDER_UNAUTHORIZED')
  const entry = p.dialog.locator('.wallet-diagnostics')
  await entry.locator('summary').click()
  await entry.getByRole('button', { name: '复制脱敏诊断' }).click({ timeout: 5000 })
  await expect(page.locator('html')).toHaveAttribute('data-diagnostic-ok', 'true')
  await p.check(1)
})
