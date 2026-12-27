import { expect, test, type Page, type Locator } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { keccak256, stringToHex, zeroAddress } from 'viem'
import { seriesBySlug } from '../src/v31/series/registry'
import { attachDelegateEvm, slug, type Bridge } from './v31-browser-harness/evm'
import { loopback, signInWallet } from './wallet-fixture'

// All RPC is intercepted before navigating. Never retain login traces.
test.use({ trace: 'off', serviceWorkers: 'block', reducedMotion: 'reduce' })
test.beforeEach(async ({ baseURL }) => {
  test.skip(!baseURL || !loopback(baseURL), 'Local SIWE and an isolated browser EVM only')
})

const button = (scope: Page | Locator, name: string | RegExp) =>
  scope.getByRole('button', { name, exact: typeof name === 'string' })
const deploy = (page: Page) => button(page, 'Deploy agent wallet')
const faucet = (page: Page) => button(page, 'Claim test pxUSDC')
const history = (page: Page) => page.locator('#wallet-history')
const dialog = (page: Page) => page.locator('.hx-modal')
const confirm = (page: Page) => button(dialog(page), /^Confirm in wallet/)
const close = (page: Page) => button(dialog(page), 'Done').click()
type Guard = NonNullable<Bridge['controls']['expected']>

async function fit(page: Page) {
  const width = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth)
  expect(width, 'Delegate page fits the viewport').toBeLessThanOrEqual(0)
}

async function scenario(page: Page, run: (fx: Bridge) => Promise<void>, agentPage?: Page) {
  const fx = await attachDelegateEvm(page, agentPage)
  try {
    await page.bringToFront()
    await page.goto('./en/delegate/?series=' + slug)
    await expect(page.getByLabel('Choose market series')).toHaveValue(slug)
    await fit(page)
    expect(fx.login.calls).not.toContain('eth_sendTransaction')
    await signInWallet(page)
    await expect(page.locator('.ax-head .top-wallet')).toHaveAttribute('data-verified', 'true')
    await expect(deploy(page)).toBeEnabled()
    expect(fx.login.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
    expect(fx.controls.calls).toBe(0)
    await run(fx)
    await fit(page)
    expect(fx.login.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
    expect(
      [...fx.login.calls, ...(fx.second?.calls ?? [])].filter((m) => m === 'eth_sendTransaction'),
    ).toHaveLength(fx.controls.calls)
    expect(fx.failures).toEqual([])
  } finally {
    await fx.stop()
  }
}

async function review(page: Page, fx: Bridge, select: Locator, expected: Guard) {
  const before = fx.controls.calls
  fx.controls.expected = expected
  await expect(select).toBeEnabled()
  await select.click()
  const panel = dialog(page)
  await expect(panel).toContainText('Review action', { timeout: 20000 })
  await expect(panel).toContainText('Base Vibenet · 84538453')
  await expect(panel).toContainText('0 ETH')
  await expect(panel).toContainText(fx.net.address)
  await expect(panel).toContainText(
    'signer' in expected && expected.signer === 'agent' ? fx.agent : fx.owner,
  )
  if (expected.action !== 'deploy') await expect(panel).toContainText(fx.bound())
  if ('agent' in expected) await expect(panel).toContainText(expected.agent)
  if (expected.action === 'configure') {
    await expect(panel).toContainText('Risk ceiling')
    await expect(panel).toContainText('Max slippage')
    await expect(panel).toContainText('Signing out does not revoke access')
  }
  if (
    ['configure', 'rotate', 'revoke'].includes(expected.action) ||
    ('shares' in expected && expected.signer === 'agent')
  ) {
    await expect(panel.getByRole('columnheader')).toHaveText(['Scope', 'Used', 'Limit', 'Remaining'])
    await expect(panel).toContainText(/\d{4}-\d\d-\d\d \d\d:\d\d:\d\d UTC/)
    await expect(panel.getByRole('rowheader')).toHaveText(['Total buys', 'Day · UTC', 'Risk ceiling'])
  }
  if (expected.action === 'rotate') {
    await expect(panel).toContainText(fx.agent)
    await expect(panel).toContainText('Previous agent')
    await expect(panel).toContainText('New agent')
    await expect(panel).toContainText('inherits the same scope')
  }
  if (expected.action === 'revoke') {
    await expect(panel).toContainText((await fx.policy()).agent)
    await expect(panel).toContainText('Positions and balances stay in the wallet')
  }
  if (expected.action === 'withdraw') {
    await expect(panel).toContainText('Owner receives')
    await expect(panel).toContainText('Existing permissions and positions remain unchanged')
  }
  if ('shares' in expected) {
    const market = seriesBySlug(slug)!.catalogue[expected.id - 1]
    const cutoff = new Date(market.closesAt * 1000).toISOString().slice(0, 16).replace('T', ' ')
    await expect(panel).toContainText('Trading closes')
    await expect(panel).toContainText(cutoff + ' UTC')
  }
  expect(await panel.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  const summary = await panel
    .locator('dt', { hasText: 'Input hash' })
    .locator('..')
    .locator('dd')
    .innerText()
  expect(summary).toMatch(/^0x[0-9a-f]{64}$/)
  await expect(confirm(page)).toBeDisabled()
  const consent = panel.getByRole('checkbox')
  await expect(consent).not.toBeChecked()
  await consent.check()
  await expect(confirm(page)).toBeEnabled()
  expect(fx.controls.calls).toBe(before)
  return summary
}

async function submit(page: Page, fx: Bridge, trigger: Locator, expected: Guard) {
  const before = fx.sent.length
  const digest = await review(page, fx, trigger, expected)
  await confirm(page).click()
  await expect(dialog(page)).toContainText('Transaction confirmed', { timeout: 18000 })
  expect(fx.sent).toHaveLength(before + 1)
  expect(fx.sent.at(-1)).toMatchObject({ action: expected.action, inputHash: digest })
  await close(page)
  await expect(dialog(page)).toBeHidden()
  await expect(history(page).locator('.hx-log').first()).toContainText('Confirmed')
  await fit(page)
}

test('agent wallet verifies deployment, limits, key rotation, revocation and return to its owner', async ({
  page,
}) => {
  test.setTimeout(105000)
  const terms = seriesBySlug(slug)!.catalogue
  const open = terms
    .map((m, i) => ({ id: i + 1, at: m.closesAt }))
    .filter((m) => m.at > Date.now() / 1000 + 240)
  const id = open.find((m) => m.id === 3)?.id ?? open[0]?.id
  test.skip(!id, 'The fixed historical release has no remaining markets to grant')
  await scenario(page, async (fx) => {
    await submit(page, fx, deploy(page), { action: 'deploy' })
    expect(await fx.balance()).toBe(0n)
    await submit(page, fx, faucet(page), { action: 'faucet' })
    expect(await fx.balance()).toBe(10000000000n)
    const editor = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Set trading policy' }) })
      .last()
    const agent = editor.getByLabel('Agent address')
    const grant = button(editor, 'Review policy')
    const pasted = fx.agent + 'abcd'
    await agent.fill(pasted)
    await expect(agent).toHaveValue(pasted)
    await expect(agent).toHaveAttribute('aria-invalid', 'true')
    await grant.click()
    await expect(editor.getByRole('alert')).toContainText('separate agent address')
    await agent.fill(fx.owner)
    await grant.click()
    await expect(editor.getByRole('alert')).toContainText('separate agent address')
    await agent.fill(fx.agent)
    await grant.click()
    await expect(editor.getByRole('alert')).toContainText('Choose at least one market side')
    await editor.getByRole('checkbox', { name: '#' + id + ' YES', exact: true }).check()
    await editor.getByLabel('Per-trade cap', { exact: true }).fill('1e2')
    await grant.click()
    await expect(editor.getByRole('alert')).toContainText('up to six decimals')
    expect(fx.controls.calls).toBe(2)
    await editor.getByLabel('Total buy cap', { exact: true }).fill('100')
    await editor.getByLabel('Daily buy cap · UTC', { exact: true }).fill('25')
    await editor.getByLabel('Max buy price', { exact: true }).fill('65')
    await editor.getByLabel('Min sell price', { exact: true }).fill('30')
    await editor.getByLabel('Max slippage', { exact: true }).fill('1')
    await editor.getByLabel('Per-trade cap', { exact: true }).fill('5')
    await editor.getByLabel('Risk ceiling', { exact: true }).fill('15')
    const expected = {
      action: 'configure',
      agent: fx.agent,
      yesMask: 1n << BigInt(id - 1),
      noMask: 0n,
    } as const
    await submit(page, fx, grant, expected)
    const policy = await fx.policy()
    expect(policy).toMatchObject({
      agent: fx.agent,
      yesMask: expected.yesMask,
      noMask: 0n,
      perTradeMicro: 5000000n,
      maxRiskMicro: 15000000n,
      maxSlippageBps: 100,
    })
    expect(await fx.nonce()).toBe(1n)
    await fx.authority(id, 'agent')
    await page.reload()
    const active = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'On-chain policy' }) })
      .last()
    await expect(active).toContainText(fx.agent)
    await fit(page)
    if (process.env.PX_V31_SCREENSHOTS === '1') {
      await page.evaluate(() => window.scrollTo({ top: 0, behavior: 'instant' }))
      await expect.poll(() => page.evaluate(() => window.scrollY)).toBe(0)
      const mobile = (page.viewportSize()?.width ?? 1200) < 700
      await page.screenshot({
        path: test.info().outputPath('delegate-policy.png'),
        fullPage: !mobile,
        animations: 'disabled',
      })
      if (mobile) {
        await active.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
        await page.screenshot({
          path: test.info().outputPath('delegate-limits.png'),
          animations: 'disabled',
        })
      }
    }
    const replacement = active.getByLabel('Replacement agent')
    for (const bad of [fx.agent, fx.next + 'ff', fx.net.oracle]) {
      await replacement.fill(bad)
      await expect(replacement).toHaveValue(bad)
      await expect(button(active, 'Review rotation')).toBeDisabled()
    }
    await replacement.fill(fx.next)
    await submit(page, fx, button(active, 'Review rotation'), { action: 'rotate', agent: fx.next })
    expect(await fx.policy()).toEqual({ ...policy, agent: fx.next })
    await fx.authority(id, 'next')
    expect(await fx.nonce()).toBe(2n)
    await expect(active).toContainText(fx.next)
    await submit(page, fx, button(active, 'Revoke agent'), { action: 'revoke' })
    await expect(active).toHaveCount(0)
    expect((await fx.policy()).agent).toBe(zeroAddress)
    await fx.authority(id, 'revoked')
    expect(await fx.nonce()).toBe(3n)
    const payout = page
      .locator('section')
      .filter({ has: page.getByRole('heading', { name: 'Return to owner' }) })
      .last()
    const amount = payout.getByPlaceholder('0.00')
    const withdraw = button(payout, 'Review return')
    for (const bad of ['0', '10000.000001', '1e2', '0.0000001']) {
      await amount.fill(bad)
      await expect(withdraw).toBeDisabled()
    }
    await button(payout, 'Max').click()
    await submit(page, fx, withdraw, { action: 'withdraw', amount: 10000000000n })
    expect(await fx.balance()).toBe(0n)
    expect(await fx.balance(fx.owner)).toBe(10000000000n)
    expect(await fx.nonce()).toBe(3n)
    await page.reload()
    await expect(history(page).locator('.hx-log')).toHaveCount(6)
    const log = history(page)
    const held = fx.controls.calls
    await expect(log).toContainText('independently saved intent')
    const last = log.locator('.hx-log').first()
    await last.locator(':scope > summary').click()
    await expect(last).toContainText(fx.sent.at(-1)!.hash)
    await expect(last).toContainText('Returned to owner')
    await expect(last).toContainText('10,000 pxUSDC')
    await expect(last).toContainText('Gas paid')
    await expect(last.getByRole('textbox')).toHaveCount(0)
    await button(last, 'Recheck saved hash').click()
    await expect(last.getByRole('status')).toContainText('Receipt matches the saved record')
    expect(fx.controls.calls).toBe(held)
    await fit(page)
    expect(fx.sent.map((e) => e.action)).toEqual([
      'deploy',
      'faucet',
      'configure',
      'rotate',
      'revoke',
      'withdraw',
    ])
  })
})

test('agent wallet declines a request and recovers a missing deployment response without retry', async ({
  page,
}) => {
  await page.clock.install()
  await scenario(page, async (fx) => {
    fx.controls.fault = 'reject'
    await review(page, fx, deploy(page), { action: 'deploy' })
    await confirm(page).click()
    await expect(dialog(page).getByRole('alert')).toContainText('declined in your wallet')
    await close(page)
    expect(fx.sent).toHaveLength(0)
    await expect(history(page).locator('.hx-log')).toHaveCount(0)
    fx.controls.fault = 'lost'
    const digest = await review(page, fx, deploy(page), { action: 'deploy' })
    await confirm(page).click()
    await expect(dialog(page).getByRole('alert')).toContainText('Outcome unknown')
    expect(fx.sent).toHaveLength(1)
    expect(fx.sent[0].inputHash).toBe(digest)
    await close(page)
    await page.reload()
    const log = history(page)
    await expect(log).toContainText('Verify the original transaction')
    await expect(log.locator('.hx-log')).toContainText('Unknown')
    const badHash = fx.sent[0].hash + '01'
    await log.getByLabel('Transaction hash').fill(badHash)
    await expect(log.getByLabel('Transaction hash')).toHaveValue(badHash)
    await expect(log.getByLabel('Transaction hash')).toHaveAttribute('aria-invalid', 'true')
    await button(log, 'Check receipt').click()
    await expect(log.locator('.hx-log')).toContainText('Unknown')
    // A second tab saw the original request resolve and another identical
    // review start. Only its journal ID changes. Never reuse an acknowledgement.
    await page.clock.setSystemTime(new Date(Date.now() + 125000))
    const checked = log.getByRole('checkbox')
    await checked.check()
    const peer = await page.context().newPage()
    try {
      await peer.route('**/*', (route) =>
        route.fulfill({ contentType: 'text/html', body: '<title>Peer</title>' }),
      )
      await peer.goto(page.url())
      const [key, envelope] = await peer.evaluate(() => {
        const key = Object.keys(localStorage).find(
          (k) => k.startsWith('px:v31:delegate:') && !k.endsWith(':created'),
        )!
        return [key, localStorage.getItem(key)!]
      })
      const { rows } = JSON.parse(envelope)
      expect(rows).toHaveLength(1)
      rows[0].id = randomUUID()
      const checksum = keccak256(stringToHex(JSON.stringify([key, rows])))
      await peer.evaluate(
        ([k, v]) => localStorage.setItem(k, v),
        [key, JSON.stringify({ rows, checksum })],
      )
      await page.bringToFront()
      await expect(checked).toBeVisible()
      await expect(checked).not.toBeChecked()
      await expect(log.getByLabel('Transaction hash')).toHaveValue('')
      await expect(button(log, 'Dismiss local hold')).toBeDisabled()
      await peer.evaluate(([k, v]) => localStorage.setItem(k, v), [key, envelope])
    } finally {
      await peer.close()
    }
    await page.clock.setSystemTime(new Date())
    await expect(checked).toHaveCount(0)
    await log.getByLabel('Transaction hash').fill(fx.sent[0].hash)
    await button(log, 'Check receipt').click()
    await expect(log.locator('.hx-log')).toContainText('Confirmed')
    await expect(log.locator('.hx-check')).toHaveCount(0)
    await expect(faucet(page)).toBeEnabled()
    expect(fx.controls.calls).toBe(2)
    expect(await fx.balance()).toBe(0n)
    // Another genuine receipt from the same owner cannot confirm this new request.
    await review(page, fx, faucet(page), { action: 'faucet' })
    await confirm(page).click()
    await expect(dialog(page).getByRole('alert')).toContainText('Outcome unknown')
    await close(page)
    await log.getByLabel('Transaction hash').fill(fx.sent[0].hash)
    await button(log, 'Check receipt').click()
    await expect(log.getByRole('alert')).toContainText('could not be matched')
    await expect(log.locator('.hx-log').first()).toContainText('Unknown')
    await log.getByLabel('Transaction hash').fill(fx.sent[1].hash)
    await button(log, 'Check receipt').click()
    await expect(log.locator('.hx-log').first()).toContainText('Confirmed')
    expect(fx.controls.calls).toBe(3)
    expect(fx.sent).toHaveLength(2)
  })
})

test('navigating to another wallet in the same series drops checked consent', async ({ page }) => {
  await scenario(page, async (fx) => {
    await submit(page, fx, deploy(page), { action: 'deploy' })
    await expect(faucet(page)).toBeEnabled()
    await page.getByLabel('Agent wallet contract').fill(fx.agent)
    await button(page, 'Load wallet').click()
    await expect(page).toHaveURL(new RegExp('wallet=' + fx.agent))
    await page.goBack()
    await review(page, fx, faucet(page), { action: 'faucet' })
    await page.goForward()
    await expect(page).toHaveURL(new RegExp('wallet=' + fx.agent))
    await expect(dialog(page)).toBeHidden()
    await expect(confirm(page)).toHaveCount(0)
    await page.goBack()
    await expect(faucet(page)).toBeEnabled()
    expect(fx.controls.calls).toBe(1)
    expect(await fx.balance()).toBe(0n)
  })
})

test('changing the signing account invalidates a checked review before any transaction', async ({
  page,
}) => {
  await scenario(page, async (fx) => {
    const address = page.getByLabel('Agent wallet contract')
    await address.fill(fx.agent + 'ee')
    await expect(address).toHaveValue(fx.agent + 'ee')
    await expect(button(page, 'Load wallet')).toBeDisabled()
    await address.clear()
    await review(page, fx, deploy(page), { action: 'deploy' })
    await fx.login.setAccount(1)
    await expect(dialog(page)).toBeHidden()
    await expect(confirm(page)).toHaveCount(0)
    expect(fx.controls.calls).toBe(0)
    expect(fx.sent).toHaveLength(0)
  })
})

test('separate agent buys and partially sells, owner revokes an open review and exits', async ({
  page,
  browser,
}, info) => {
  const mobile =
    info.project.name === 'mobile' || info.project.name === 'iPhone' || info.project.name === 'iPad'
  test.setTimeout(100000)
  const open = seriesBySlug(slug)!
    .catalogue.map((m, i) => ({ id: i + 1, at: m.closesAt }))
    .filter((m) => m.at > Date.now() / 1000 + 240)
  const id = open.find((m) => m.id === 3)?.id ?? open[0]?.id
  test.skip(!id, 'The pinned release has no open market left')
  const first = open.find((m) => m.id === id)!
  const later = open.find((m) => m.at > first.at)
  const context = await browser.newContext({
    serviceWorkers: 'block',
    reducedMotion: 'reduce',
    locale: 'en-US',
    viewport: page.viewportSize(),
    isMobile: mobile,
    hasTouch: mobile,
  })
  const second = await context.newPage()
  await second.clock.install()
  try {
    await scenario(
      page,
      async (fx) => {
        await submit(page, fx, deploy(page), { action: 'deploy' })
        await submit(page, fx, faucet(page), { action: 'faucet' })
        await page.getByLabel('Agent address', { exact: true }).fill(fx.agent)
        await page.getByRole('checkbox', { name: '#' + id + ' YES', exact: true }).check()
        if (later)
          await page.getByRole('checkbox', { name: '#' + later.id + ' YES', exact: true }).check()
        await page.getByRole('combobox', { name: 'Duration', exact: true }).selectOption('6')
        await page.getByLabel('Per-trade cap', { exact: true }).fill('5')
        await page.getByLabel('Risk ceiling', { exact: true }).fill('15')
        await submit(page, fx, button(page, 'Review policy'), {
          action: 'configure',
          agent: fx.agent,
          yesMask: (1n << BigInt(id - 1)) | (later ? 1n << BigInt(later.id - 1) : 0n),
          noMask: 0n,
          hours: 6,
        })
        const invite = new URL(page.url())
        invite.searchParams.set('wallet', fx.bound())
        await second.bringToFront()
        await second.goto(invite.href)
        await expect(second.locator('.hx-facts')).not.toHaveCount(0)
        await expect(button(second, 'Revoke agent')).toHaveCount(0)
        await signInWallet(second)
        await expect(second.locator('.ax-head .top-wallet')).toHaveAttribute('data-verified', 'true')
        await expect(second.getByText('Authorized agent', { exact: true })).toBeVisible()
        await expect(button(second, 'Review return')).toHaveCount(0)
        await expect(button(second, 'Review policy')).toHaveCount(0)
        const form = second
          .locator('section')
          .filter({ has: second.getByRole('heading', { name: 'Agent trade' }) })
          .last()
        const qty = form.getByLabel(/Whole shares/)
        const reviewTrade = button(form, 'Review trade')
        await expect(form.getByLabel('Side').locator('option')).toHaveCount(1)
        // Advance only the browser clock. No requests are sent with a changed clock.
        const expires = Number((await fx.policy()).expiresAt)
        if (later && first.at + 15 < expires) {
          const market = form.getByRole('combobox', { name: 'Market', exact: true })
          await qty.fill('8')
          await second.clock.setSystemTime(new Date((first.at + 1) * 1000))
          await expect(form.getByRole('status')).toContainText('Selected market closed')
          await expect(market).toHaveValue('')
          await expect(qty).toHaveValue('')
          await expect(reviewTrade).toBeDisabled()
          await market.selectOption(String(later.id))
          await expect(qty).toHaveValue('')
          await expect(reviewTrade).toBeDisabled()
        }
        await second.clock.setSystemTime(new Date((expires + 1) * 1000))
        await expect(second.getByText(/Delegation expired\. Ask the owner/)).toBeVisible()
        await expect(reviewTrade).toHaveCount(0)
        expect(fx.second!.calls).not.toContain('eth_sendTransaction')
        await second.clock.setSystemTime(new Date())
        await expect(form.getByRole('combobox', { name: 'Market', exact: true })).toHaveValue(String(id))
        for (const bad of ['-1', '1.5', '01', '10001', '03e1', '100000']) {
          await qty.fill(bad)
          await expect(qty).toHaveValue(bad)
          await expect(qty).toHaveAttribute('aria-invalid', 'true')
          await expect(reviewTrade).toBeDisabled()
        }
        await qty.fill('64')
        await reviewTrade.click()
        await expect(dialog(second).getByRole('alert')).toContainText('Risk or spending limit exceeded')
        await expect(confirm(second)).toHaveCount(0)
        await close(second)
        expect(fx.second!.calls).not.toContain('eth_sendTransaction')
        await qty.fill('8')
        await submit(second, fx, reviewTrade, { action: 'buy', id, shares: 8, signer: 'agent' })
        expect((await fx.position(id)).yes).toBe(8n)
        await form.getByLabel('Action').selectOption('sell')
        if (process.env.PX_V31_SCREENSHOTS === '1') {
          await form.evaluate((el) => el.scrollIntoView({ block: 'center', behavior: 'instant' }))
          await second.screenshot({
            path: test.info().outputPath('delegate-agent.png'),
            animations: 'disabled',
          })
        }
        await qty.fill('9')
        await expect(reviewTrade).toBeDisabled()
        await qty.fill('3')
        await submit(second, fx, reviewTrade, { action: 'sell', id, shares: 3, signer: 'agent' })
        expect((await fx.position(id)).yes).toBe(5n)
        const sale = history(second).locator('.hx-log').first()
        await expect(sale).toContainText('Sell · #' + id + ' YES × 3')
        await sale.locator(':scope > summary').click()
        await expect(sale).toContainText('Received')
        await expect(sale).toContainText('Minimum proceeds')
        await expect(sale).toContainText(fx.bound())
        await expect(sale).toContainText(fx.agent)
        await fit(second)
        await sale.locator(':scope > summary').click()
        await form.getByLabel('Action').selectOption('buy')
        await qty.fill('1')
        await review(second, fx, reviewTrade, { action: 'buy', id, shares: 1, signer: 'agent' })
        await page.bringToFront()
        await button(page, 'Refresh').first().click()
        await expect(page.locator('.hx-holding')).toContainText('YES 5')
        await submit(page, fx, button(page, 'Revoke agent'), { action: 'revoke' })
        await second.bringToFront()
        if (await confirm(second).isVisible()) {
          await confirm(second).click()
          await expect(dialog(second).getByRole('alert')).toContainText(
            /nonce changed|No active permission|action already submitted/,
          )
          await close(second)
        }
        expect(fx.second!.calls.filter((m) => m === 'eth_sendTransaction')).toHaveLength(2)
        expect(fx.second!.calls.filter((m) => m === 'personal_sign')).toHaveLength(1)
        await expect(button(second, 'Review return')).toHaveCount(0)
        expect((await fx.position(id)).yes).toBe(5n)
        await page.bringToFront()
        await page.getByLabel(/Whole shares/).fill('5')
        await submit(page, fx, button(page, 'Review trade'), {
          action: 'sell',
          id,
          shares: 5,
          signer: 'owner',
        })
        expect((await fx.position(id)).yes).toBe(0n)
        expect(await fx.balance(fx.agent)).toBe(0n)
        expect(await fx.nonce()).toBe(5n)
        expect(fx.sent.map((t) => t.action)).toEqual([
          'deploy',
          'faucet',
          'configure',
          'buy',
          'sell',
          'revoke',
          'sell',
        ])
      },
      second,
    )
  } finally {
    await context.close()
  }
})
