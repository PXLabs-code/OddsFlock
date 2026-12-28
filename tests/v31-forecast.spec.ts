import { expect, test, type Page } from '@playwright/test'
import { hashTypedData, keccak256, numberToHex, stringToHex, zeroHash } from 'viem'
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts'
import { handleAgentRequest } from '../src/agents/server'
import { localDatabase } from '../src/web3/auth/local'
import { short } from '../src/web3/client'
import { identity } from '../src/v3/config'
import { marketQuestion } from '../src/v3/intent'
import { observedAt } from '../src/v3/oracle'
import type { V3Book } from '../src/v3/types'
import { replayAgents, replayMarkets } from '../src/v31/replay/board'
import { getReplayAgent } from '../src/v31/replay/details'
import {
  createForecast,
  forecastData,
  forecastPath,
  walletForecastJson,
  type SignedForecast,
} from '../src/v31/directory/sign'
import { seriesBook, seriesPath, type MarketSeries } from '../src/v31/series/registry'
import { loopback, signInWallet } from './wallet-fixture'

// SIWE cookies and signatures are ephemeral and never belong in test reports.
test.use({ trace: 'off', video: 'off', serviceWorkers: 'block', reducedMotion: 'reduce' })
test.beforeEach(({ baseURL }) => {
  test.skip(
    !baseURL || !loopback(baseURL) || !baseURL.startsWith('http://'),
    'Loopback publication fixture only',
  )
})
async function fits(page: Page) {
  const overflow = await page.evaluate(async () => {
    await document.fonts.ready
    return document.documentElement.scrollWidth - document.documentElement.clientWidth
  })
  expect(overflow).toBeLessThanOrEqual(0)
}
function openEdition() {
  const viable = seriesBook
    .flatMap((series) => series.catalogue.map((m, i) => ({ series, id: i + 1, close: m.closesAt })))
    .filter((m) => m.close > Date.now() / 1000 + 300)
  return (
    viable.find((m) => m.series.slug === 'btc-hour-a' && m.id === 3) ??
    viable.find((m) => m.series.slug === 'btc-hour-a') ??
    viable.find((m) => m.series.slug !== 'v3') ??
    viable[0]
  )
}
function openBook(series: MarketSeries, id: number, corrupt: boolean): V3Book {
  const m = series.catalogue[id - 1]
  const units = 10_000_000_000n
  return {
    ...identity(series.net),
    block: {
      height: String(series.net.block + 42n),
      hash: keccak256('0x42'),
      time: Math.floor(Date.now() / 1000),
    },
    count: series.catalogue.length,
    totalCollateralMicro: String(units * BigInt(series.catalogue.length)),
    markets: [
      {
        ...m,
        marketId: id,
        status: 'open',
        question: marketQuestion(m),
        yesBps: 5000,
        noBps: 5000,
        yesReserveMicro: String(units),
        noReserveMicro: String(units),
        volumeMicro: '0',
        collateralMicro: String(units),
        result: null,
        sourceMarketId: 0,
        priceE8: '0',
        proofHash: zeroHash,
        candleEndsAt: observedAt(m.closesAt),
        submitBefore: m.closesAt + 86400,
        observedAt: 0,
        ...(corrupt ? { targetE8: String(BigInt(m.targetE8) + 1n) } : {}),
      },
    ],
  }
}

type Prompt = { method: string; params?: unknown[] }
type Decision = 'approve' | 'reject' | 'different-probability'
// A dedicated signer is needed because the ordinary login-only test wallet
// deliberately rejects every typed message. Grant one exact local opinion per click.
async function fixture(page: Page, baseURL: string, edition?: ReturnType<typeof openEdition>) {
  const host = new URL(baseURL)
  if (!loopback(host.href) || host.protocol !== 'http:') throw Error('Local origin required')
  const db = localDatabase()
  const account = privateKeyToAccount(generatePrivateKey())
  const issues: string[] = []
  const calls: string[] = []
  const statuses: number[] = []
  let challenge: Promise<`0x${string}` | undefined> | undefined
  let connected = false
  let approved: { bps: number; decision: Decision } | undefined
  let gate: Promise<void> | undefined
  let saved: SignedForecast | undefined
  const flags = { corruptTerms: false, corruptProfile: false }
  const directory = (req: Request) => handleAgentRequest(req, host.origin, undefined, { db })
  const invoke = (body: SignedForecast) =>
    directory(
      new Request(host.origin + forecastPath, {
        method: 'POST',
        headers: { origin: host.origin, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
  page.on('pageerror', (e) => issues.push(e.name))
  await page.context().route('**/*', async (route) => {
    const r = route.request()
    const url = new URL(r.url())
    const path = url.pathname
    if (url.origin !== host.origin) {
      issues.push('External request')
      return route.abort()
    }
    if (!path.startsWith('/api/')) return route.continue()
    const req = new Request(url, {
      method: r.method(),
      headers: await r.allHeaders(),
      body: r.postData() ?? undefined,
    })
    let response: Response
    if (path === '/api/wallet/') {
      // Use the actual loopback SIWE route. WebKit does not consistently
      // store Set-Cookie from synthetic route.fulfill responses.
      if (r.postDataJSON()?.action === 'challenge') {
        challenge = r
          .response()
          .then(async (response) => {
            if (!response?.ok() || response.url() !== host.origin + path) return
            const { message } = await response.json()
            if (
              typeof message === 'string' &&
              message.startsWith(
                host.origin +
                  ' wants you to sign in with your Ethereum account:\n' +
                  account.address +
                  '\n',
              )
            )
              return stringToHex(message)
          })
          .catch(() => undefined)
      }
      return route.continue()
    }
    if (
      edition &&
      path === seriesPath(edition.series.slug) + 'markets/' &&
      r.method() === 'GET' &&
      url.searchParams.get('marketId') === String(edition.id)
    ) {
      response = Response.json(openBook(edition.series, edition.id, flags.corruptTerms))
    } else if (path === forecastPath && r.method() === 'POST') {
      const signed = r.postDataJSON() as SignedForecast
      // A linked receipt would require an RPC read. This fixture never makes one.
      if (
        !edition ||
        req.headers.has('cookie') ||
        signed.agent !== account.address ||
        signed.tradeHash !== zeroHash ||
        signed.marketId !== edition.id ||
        signed.series !== edition.series.slug
      ) {
        issues.push('Unexpected publication body or login cookie')
        return route.abort()
      }
      response = await directory(req)
      statuses.push(response.status)
      if (response.ok && !saved) saved = signed
    } else if (r.method() === 'GET' && ['/api/v31/agents/', '/api/v31/profile/'].includes(path)) {
      response = await directory(req)
      if (flags.corruptProfile && path.endsWith('/profile/') && response.ok) {
        const value = await response.json()
        value.agent.predictions[0].yesBps += 1
        response = Response.json(value)
      }
    } else {
      issues.push('Unexpected API request ' + path)
      return route.abort()
    }
    return route.fulfill({
      status: response.status,
      headers: Object.fromEntries(response.headers),
      body: await response.text(),
    })
  })
  if (edition) {
    await page.exposeBinding(
      '__localForecastRequest',
      async ({ frame }, { method, params = [] }: Prompt) => {
        if (frame !== page.mainFrame() || new URL(frame.url()).origin !== host.origin)
          throw Error('Invalid frame')
        calls.push(method)
        if (method === 'eth_chainId') return numberToHex(84538453)
        if (method === 'eth_requestAccounts') connected = true
        if (method === 'eth_accounts' || method === 'eth_requestAccounts')
          return connected ? [account.address] : []
        if (
          connected &&
          method === 'personal_sign' &&
          challenge &&
          params[0] === (await challenge) &&
          params[1] === account.address
        ) {
          const hex = await challenge
          challenge = undefined
          if (!hex) throw Error('Missing SIWE challenge')
          return account.signMessage({ message: { raw: hex } })
        }
        if (
          connected &&
          method === 'eth_signTypedData_v4' &&
          approved &&
          params.length === 2 &&
          params[0] === account.address &&
          typeof params[1] === 'string'
        ) {
          const { bps, decision } = approved
          approved = undefined
          const issued = JSON.parse(params[1]).message.issuedAt
          const input = createForecast(
            { series: edition.series.slug, marketId: edition.id, agent: account.address, yesBps: bps },
            issued,
          )
          if (
            Math.abs(issued - Date.now() / 1000) < 120 &&
            params[1] === walletForecastJson(input, host.origin)
          ) {
            const hold = gate
            gate = undefined
            if (hold) await hold
            if (decision === 'reject') return null
            if (decision === 'different-probability') input.yesBps++
            return account.signTypedData(forecastData(input, host.origin))
          }
        }
        issues.push('Rejected method or payload ' + method)
        throw Error('Wallet policy denied request')
      },
    )
    await page.addInitScript((expected) => {
      if (location.origin !== expected || window.top !== window) return
      const provider = {
        async request(prompt: Prompt) {
          const wallet = window as Window & {
            __localForecastRequest?: (input: Prompt) => Promise<unknown>
          }
          if (!wallet.__localForecastRequest) throw Error('Missing local wallet bridge')
          const value = await wallet.__localForecastRequest(prompt)
          if (prompt.method === 'eth_signTypedData_v4')
            window.dispatchEvent(new Event('oddsflock:test-signature-returned'))
          if (value === null) throw Object.assign(Error('Cancelled'), { code: 4001 })
          return value
        },
      }
      const info = {
        uuid: crypto.randomUUID(),
        name: 'Local forecast tester',
        rdns: 'test.oddsflock.forecast',
        icon: 'data:,',
      }
      const announce = () =>
        window.dispatchEvent(new CustomEvent('eip6963:announceProvider', { detail: { info, provider } }))
      window.addEventListener('eip6963:requestProvider', announce)
      announce()
    }, host.origin)
  }
  return {
    issues,
    calls,
    statuses,
    flags,
    address: account.address,
    pauseSignature() {
      let resume!: () => void
      gate = new Promise<void>((resolve) => {
        resume = resolve
      })
      return resume
    },
    approve(bps: number, decision: Decision = 'approve') {
      approved = { bps, decision }
    },
    async checkRecord(bps: number) {
      if (!saved || saved.yesBps !== bps) throw Error('The reviewed opinion was not saved')
      const identical = await invoke(saved)
      expect(identical.status).toBe(200)
      const info = await identical.json()
      expect(info.duplicate).toBe(true)
      expect(info.digest).toBe(hashTypedData(forecastData(saved, host.origin)))
      const mutated = await invoke({ ...saved, yesBps: bps + 1 })
      expect(mutated.status).toBe(403)
      expect((await mutated.json()).error.code).toBe('INVALID_FORECAST_SIGNATURE')
      const rows = await db
        .prepare('SELECT yes_bps AS probability FROM v31_forecasts')
        .all<{ probability: number }>()
      expect(rows.results.map((r) => r.probability)).toEqual([bps])
    },
  }
}

test('Public and internal rankings are separate. Strategy filters, evidence and chart work without a wallet', async ({
  page,
  baseURL,
}) => {
  const fx = await fixture(page, baseURL!)
  await page.goto('./en/agents/')
  await expect(page.getByRole('heading', { name: 'Agent leaderboard' })).toBeVisible()
  const pub = page.getByRole('button', { name: 'Public forecasts' })
  await expect(pub).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('heading', { name: 'No public forecasts yet' })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Internal strategy replay' })).toBeVisible()
  await expect(page.locator('a.hx-row-link')).toHaveCount(5)
  await fits(page)
  await page.getByRole('button', { name: 'Internal replay' }).click()
  await expect(page).toHaveURL(/\/en\/agents\/\?scope=internal$/)
  await expect(page.locator('.hx-stats')).toContainText('10,400')
  await expect(page.locator('.hx-stats')).toContainText('8 shared prices')
  await expect(page.getByText(/One program controlled all 50/)).toBeVisible()
  const rows = page.locator('a.hx-row-link')
  await expect(rows).toHaveCount(12)
  await page.getByRole('button', { name: /Show more/ }).click()
  await expect(rows).toHaveCount(24)
  const sort = page.getByRole('combobox', { name: 'Sort agents by' })
  await sort.selectOption('returns')
  const top = [...replayAgents].sort((a, b) => b.returnBps - a.returnBps)[0]
  await expect(rows.first()).toContainText(top.name)
  const search = page.getByRole('searchbox', { name: 'Find strategy or address' })
  await search.fill('definitely-missing')
  await expect(page.getByText('No matching wallet or strategy.')).toBeVisible()
  const agent = getReplayAgent('s01')!
  await search.fill(agent.id)
  await expect(rows).toHaveCount(1)
  await expect(rows).toContainText(agent.name)
  await expect(rows).toContainText((agent.brierE8 / 1e8).toFixed(4))
  await rows.click()
  await expect(page).toHaveURL(/\/en\/agents\/\?scope=internal&id=s01&match=id&sort=returns$/)
  await expect(page.getByRole('heading', { level: 1 })).toContainText(agent.name)
  const chart = page.getByRole('slider', { name: 'Use arrow keys to inspect P&L' })
  await expect(chart).toHaveAttribute('aria-valuemax', String(agent.samples))
  await expect(chart.locator('svg path[vector-effect]').first()).toHaveAttribute(
    'd',
    /^M[0-9. ]+(?:L[0-9. ]+){104}$/,
  )
  await chart.press('Home')
  await expect(chart).toHaveAttribute('aria-valuenow', '0')
  await expect(chart).toHaveAttribute('aria-valuetext', '0.00 pxUSDC')
  await chart.press('ArrowRight')
  await expect(chart).toHaveAttribute('aria-valuenow', '1')
  await chart.press('End')
  await expect(chart).toHaveAttribute('aria-valuenow', String(agent.samples))
  await expect(page.locator('.hx-curve strong')).toContainText(
    (Number(agent.profitMicro) / 1e6).toLocaleString('en-US', {
      minimumFractionDigits: 2,
      maximumFractionDigits: 2,
    }),
  )
  if (test.info().project.use.hasTouch) {
    await chart.tap()
    await expect(chart).toHaveAttribute('aria-valuenow', String(Math.round(agent.samples / 2)))
  }
  const filter = page.getByRole('combobox', { name: 'Filter by asset' })
  const details = page.locator('.hx-disclose')
  await expect(details).toHaveCount(10)
  await filter.selectOption('ETH')
  const subset = agent.predictions.filter((p) => replayMarkets[p.index].asset === 'ETH')
  await expect(page.getByRole('heading', { name: 'Predictions · ' + subset.length })).toBeVisible()
  await page.getByRole('button', { name: /Show more/ }).click()
  await expect(details).toHaveCount(subset.length)
  await expect(page.locator('.hx-disclose summary b:first-child')).toHaveText(subset.map(() => /^ETH ≥/))
  const p = subset[0]
  await details.first().locator('summary').click()
  for (const hash of [p.buyHash, p.sellHash, replayMarkets[p.index].settleHash, p.claimHash]) {
    await expect(details.first()).toContainText(short(hash))
  }
  await fits(page)
  await filter.selectOption('')
  await expect(details).toHaveCount(10)
  await page.getByRole('link', { name: 'Leaderboard', exact: true }).click()
  await expect(page.getByRole('heading', { name: 'Historical replay' })).toBeVisible()
  await pub.click()
  await expect(page.getByRole('heading', { name: 'No public forecasts yet' })).toBeVisible()
  await expect(page.locator('.hx-stats')).not.toContainText('10,400')
  expect(fx.issues).toEqual([])
})

test('A local wallet must approve one specific forecast. Publication is immutable and profile verification catches edits', async ({
  page,
  baseURL,
}) => {
  const edition = openEdition()
  test.skip(!edition, 'No pinned edition has an open five-minute test window')
  const fx = await fixture(page, baseURL!, edition)
  const slug = edition.series.slug
  const path = './en/agents/?publish=1&series=' + slug + '&market=' + edition.id
  await page.goto(path)
  await expect(page.getByRole('heading', { name: 'Publish a probability' })).toBeVisible()
  await expect(page.getByRole('combobox', { name: 'Choose market series' })).toHaveValue(slug)
  const market = page.getByRole('combobox', { name: 'Market & cutoff' })
  await expect(market).toHaveValue(String(edition.id))
  const cutoff = new Date(edition.close * 1000).toISOString()
  const utc = cutoff.slice(0, 16).replace('T', ' ') + ' UTC'
  await expect(market.locator('option:checked')).not.toContainText('UTC')
  await expect(market).toHaveAccessibleDescription('Cutoff · ' + utc)
  await expect(page.locator('#forecast-cutoff time')).toHaveText(utc)
  await expect(page.locator('#forecast-cutoff time')).toHaveAttribute('datetime', cutoff)
  await expect(page.locator('#forecast-cutoff time')).toBeVisible()
  expect(fx.calls).toEqual([])
  await signInWallet(page)
  const review = page.getByRole('button', { name: 'Review forecast' })
  const publish = page.getByRole('button', { name: 'Sign and publish' })
  const yes = page.getByLabel('Your YES probability')
  const consent = page.getByRole('checkbox', { name: /I agree to permanently publish/ })
  const link = page.getByPlaceholder('0x…')
  const typed = () => fx.calls.filter((method) => method === 'eth_signTypedData_v4').length
  const authorize = async (bps: number, decision: Decision = 'approve') => {
    await expect(publish).toBeDisabled()
    await expect(yes).toBeDisabled()
    await expect(page.locator('.hx-check')).toContainText('EIP-712 PublicForecast')
    await expect(page.locator('.hx-check')).toContainText('YES ' + bps / 100 + '%')
    await consent.check()
    fx.approve(bps, decision)
    await publish.click()
  }
  await expect(review).toBeEnabled()
  await yes.fill('100.01')
  await expect(review).toBeDisabled()
  await expect(page.getByText(/Enter 0 to 100/)).toBeVisible()
  // Simulate pastes whose truncated prefixes would both have been valid.
  await yes.selectText()
  await page.keyboard.insertText('100.009')
  await expect(yes).toHaveValue('100.009')
  await expect(yes).toHaveAttribute('aria-invalid', 'true')
  await expect(review).toBeDisabled()
  await yes.fill('62.35')
  await expect(yes).toHaveAttribute('aria-invalid', 'false')
  await link.fill('0x123')
  await expect(review).toBeDisabled()
  const malformed = '0x' + 'a'.repeat(65)
  await link.selectText()
  await page.keyboard.insertText(malformed)
  await expect(link).toHaveValue(malformed)
  await expect(link).toHaveAccessibleDescription('Invalid transaction hash.')
  await expect(review).toBeDisabled()
  await link.clear()
  await expect(page.getByText('NO 37.65%')).toBeVisible()
  fx.flags.corruptTerms = true
  await review.click()
  await expect(page.locator('.hx-alert')).toContainText('market terms differ')
  await expect(publish).toHaveCount(0)
  fx.flags.corruptTerms = false
  await review.click()
  await expect(publish).toBeDisabled()
  await consent.check()
  await page.getByRole('button', { name: 'Edit', exact: true }).click()
  await expect(yes).toBeEnabled()
  expect(typed()).toBe(0)
  await review.click()
  await authorize(6235, 'reject')
  await expect(page.locator('.hx-alert')).toContainText('Signature cancelled')
  await review.click()
  await authorize(6235, 'different-probability')
  await expect(page.locator('.hx-alert')).toContainText('Signature mismatch')
  expect(fx.statuses).toEqual([])
  await review.click()
  await fits(page)
  await authorize(6235)
  await expect(page.getByRole('heading', { name: 'Forecast published' })).toBeVisible()
  await fx.checkRecord(6235)
  expect(fx.statuses).toEqual([200])
  await page.getByRole('link', { name: 'View public profile' }).click()
  await expect(page.getByRole('heading', { level: 1 })).toContainText(short(fx.address))
  await expect(page.locator('.hx-public-row')).toContainText('YES 62.35%')
  await expect(page.locator('.hx-public-row')).toContainText(slug + ' #' + edition.id)
  const verify = page.getByRole('button', { name: 'Verify signature locally' })
  await verify.click()
  await expect(page.getByRole('button', { name: 'Signature verified' })).toBeDisabled()
  await fits(page)
  // Same digest on the wire, different contents. A live refresh must discard
  // the old verified indicator before the substituted fields can be trusted.
  fx.flags.corruptProfile = true
  await page.evaluate(() => {
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page.locator('.hx-public-row')).toContainText('YES 62.36%')
  await expect(page.getByRole('button', { name: 'Signature verified' })).toHaveCount(0)
  await verify.click()
  await expect(page.getByRole('button', { name: 'Verification failed. Retry' })).toBeEnabled()
  fx.flags.corruptProfile = false
  await page.goto(path)
  await expect(review).toBeEnabled()
  await yes.fill('33.75')
  await review.click()
  await authorize(3375)
  await expect(page.locator('.hx-alert')).toContainText('You already published')
  expect(fx.statuses).toEqual([200, 409])
  await fx.checkRecord(6235)
  await page.getByRole('link', { name: 'View profile', exact: true }).click()
  await expect(page.locator('.hx-public-row')).toHaveCount(1)
  await expect(page.locator('.hx-public-row')).toContainText('YES 62.35%')
  await verify.click()
  await expect(page.getByRole('button', { name: 'Signature verified' })).toBeVisible()
  await page.getByRole('link', { name: 'Leaderboard', exact: true }).click()
  await expect(page.locator('a.hx-row-link')).toHaveCount(1)
  await expect(page.locator('a.hx-row-link')).toContainText(short(fx.address))
  await fits(page)
  expect(fx.calls.filter((v) => v === 'personal_sign')).toHaveLength(1)
  expect(typed()).toBe(4)
  expect(fx.calls.some((m) => /send|approve/i.test(m))).toBe(false)
  expect(fx.issues).toEqual([])
})

test('Conflicting scope and market IDs cannot select a different prediction target', async ({
  page,
  baseURL,
}) => {
  const fx = await fixture(page, baseURL!)
  for (const query of [
    'scope=public&scope=internal',
    'scope=public&id=s01',
    'publish=1&publish=1&market=1',
    'publish=1&series=daily&market=1&market=2',
  ]) {
    await page.goto('./en/agents/?' + query)
    await expect(page.getByRole('main').getByRole('alert')).toContainText('Invalid link parameters.')
    await expect(page.locator('#forecast-yes')).toHaveCount(0)
    await expect(page.locator('a.hx-row-link')).toHaveCount(0)
  }
  expect(fx.issues).toEqual([])
})

test('Navigation to a different strike invalidates a pending wallet signature and consent', async ({
  page,
  baseURL,
}) => {
  const edition = openEdition()
  test.skip(!edition, 'No open edition')
  const { series, id } = edition
  const other = series.catalogue.findIndex((m, i) => i !== id - 1 && m.closesAt === edition.close) + 1
  test.skip(!other, 'No two markets with the same expiry remain')
  const fx = await fixture(page, baseURL!, edition)
  await page.goto('./en/agents/?publish=1&series=' + series.slug + '&market=' + id)
  const market = page.getByRole('combobox', { name: 'Market & cutoff' })
  await expect(market).toHaveValue(String(id))
  await signInWallet(page)
  const review = page.getByRole('button', { name: 'Review forecast' })
  const send = page.getByRole('button', { name: 'Sign and publish' })
  const consent = page.getByRole('checkbox', { name: /I agree to permanently publish/ })
  await review.click()
  await consent.check()
  fx.approve(6000)
  const resume = fx.pauseSignature()
  try {
    await send.click()
    await expect.poll(() => fx.calls.includes('eth_signTypedData_v4')).toBe(true)
    await page.evaluate((id) => {
      const url = new URL(window.location.href)
      url.searchParams.set('market', String(id))
      window.history.pushState({}, '', url)
      window.dispatchEvent(new PopStateEvent('popstate'))
      window.addEventListener(
        'oddsflock:test-signature-returned',
        () => {
          document.body.dataset.returned = 'true'
        },
        { once: true },
      )
    }, other)
    await expect(market).toHaveValue(String(other))
    await expect(review).toBeEnabled()
    await expect(send).toHaveCount(0)
  } finally {
    resume()
  }
  await expect(page.locator('body')).toHaveAttribute('data-returned', 'true')
  await page.goBack()
  await expect(market).toHaveValue(String(id))
  await expect(review).toBeEnabled()
  await review.click()
  await expect(send).toBeDisabled()
  await expect(consent).not.toBeChecked()
  expect(fx.statuses).toEqual([])
  expect(fx.issues).toEqual([])
})
