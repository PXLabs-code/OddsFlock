import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import { blankAccount, quoteLifetime, type Strategy } from '@/features/copy-trading/engine'
import { defaults, key, unit } from '@/types/model'
import { present, type Day, type PlanStats, type Report } from '../../scripts/mac/present'
import { returns } from '../../scripts/mac/returns'

const at = 1_800_000_000
const feedA = 'public-activity-v1'
const feedB = 'orders-v1'
const first = '0x' + 'a'.repeat(40)
const second = '0x' + 'b'.repeat(40)

function fixture(gain = 1_000_001, stale = false): Report {
  const plan = (address: string): Strategy => ({
    target: { source: 'wallet', name: 'Fixture', address },
    rules: defaults('wallet'),
    since: at - 300,
    checked: at,
    seen: [],
    bursts: {},
    paused: false,
  })
  const account = { ...blankAccount(), capital: 1000 * unit, cash: 1000 * unit + gain, realized: gain }
  account.plans.push(
    { ...plan(first), activityVersion: feedA },
    { ...plan(second), signalVersion: feedB },
  )
  const target = key(account.plans[0].target)
  if (stale) {
    account.lots.push({
      target,
      asset: '1',
      market: 'm',
      title: 'Example',
      outcome: 'Yes',
      shares: 2 * unit,
      cost: unit,
      bid: 500000,
      marked: at - quoteLifetime - 1,
      liquid: { shares: 2 * unit, amount: unit },
    })
    account.cash -= unit
  }
  const balances = returns([{ slot: 1, account, gains: { [target]: gain } }], at)
  const stats: PlanStats = {
    slot: 1,
    wallet: first,
    feed: feedA,
    scans: 9,
    advanced: 8,
    empty: 4,
    blocked: 1,
    backlog: 0,
    truncated: 0,
    buys: 2,
    sells: 1,
    timely: 2,
    skips: 2,
    checked: at,
    reasons: { NO_ASK: 2, UPSTREAM_COOLDOWN: 1 },
  }
  const { capital, realized, equity, profit, roi } = balances.total
  const day: Day = {
    day: 3,
    at,
    wallet: 'ALL',
    capital,
    realized,
    equity,
    profit,
    roi,
    fills: 3,
    timely: 2,
  }
  return {
    state: 'RUNNING',
    started: at - 172800,
    ends: at + 28 * 86400,
    asOf: at,
    generated: at,
    lastPulse: at - 1,
    pulses: 42,
    interrupted: 0,
    missed: 0,
    maxGap: 5,
    pending: 0,
    due: 0,
    claims: 9,
    scanned: 9,
    failed: 0,
    lost: 0,
    archived: 2,
    bytes: 19230,
    balances,
    plans: [
      {
        ...stats,
        wallet: second,
        feed: feedB,
        advanced: 0,
        empty: 0,
        blocked: 9,
        buys: 0,
        sells: 0,
        timely: 0,
        skips: 0,
        reasons: { ORDERS_PENDING: 9 },
      },
      stats,
    ],
    daily: [day, { ...day, wallet: first }],
    latencies: [{ wallet: 'ALL', feed: feedA, n: 3, unique: 2, p50: 35, p95: 91, max: 91, timely: 2 }],
  }
}

test('offline files preserve the report, join reversed feeds and export exact decimal money and UTC', () => {
  const r = fixture()
  const before = structuredClone(r)
  const files = present(r)
  assert.deepEqual(r, before)
  assert.deepEqual(present(r), files)
  assert.deepEqual(Object.keys(files).sort(), [
    'accounts.csv',
    'daily.csv',
    'groups.csv',
    'index.html',
    'plans.csv',
    'summary.json',
  ])
  assert.deepEqual(JSON.parse(files['summary.json']), before)
  const html = files['index.html']
  assert(html.includes(first) && html.includes(second))
  assert(html.includes('+1.000001') && html.includes('+0.10%'))
  assert(html.includes('独立来源成交 2 笔') && html.includes('P95 91 秒') && html.includes('2 / 3'))
  assert(html.includes('超过 60 秒的有 1 笔'))
  assert(
    html.includes('等待独立核验订单') && html.includes('上游限流') && html.includes('没有可成交卖盘'),
  )
  assert(!html.includes('验收通过'))
  assert(files['groups.csv'].includes(first + ',1,1000.000000,1001.000001,1001.000001,0.001000001,'))
  assert(files['accounts.csv'].includes('1,' + first + ',1,1000.000000,'))
  assert(files['daily.csv'].includes('3,1800000000,2027-01-15T08:00:00Z,ALL,'))
  const [, a, b] = files['plans.csv'].split('\r\n')
  assert(a.startsWith('1,' + feedA + ',' + first + ','))
  assert(a.includes(',9,8,4,1,0,0,2,1,2,2,') && a.includes('"{""NO_ASK"":2,""UPSTREAM_COOLDOWN"":1}"'))
  assert(b.startsWith('1,' + feedB + ',' + second + ','))
  assert(b.includes(',9,0,0,9,0,0,0,0,0,0,') && b.includes('ORDERS_PENDING'))
})

test('missing liquidity keeps realized losses, blanks unpriced money and breaks the daily series', () => {
  const r = fixture(-1, true)
  r.state = 'EXPIRED'
  const [day] = r.daily
  assert.equal(day.profit, null)
  const priced = { ...day, equity: day.capital - 1, profit: -1, roi: -1 / day.capital }
  r.daily = [{ ...priced, day: 4 }, day, { ...priced, day: 1 }, { ...priced, day: 2 }]
  const files = present(r)
  const html = files['index.html']
  assert(html.includes('已到期') && html.includes('报价过期 1 笔') && html.includes('待估值'))
  assert(!html.includes('验收通过') && !html.includes('NaN') && !html.includes('Infinity'))
  const chart = html.match(/<svg class="chart"[^>]*>([\s\S]*?)<\/svg>/)![1]
  assert.equal(chart.match(/<circle /g)?.length, 3)
  assert.equal(chart.match(/<line x1=/g)?.length, 1)
  assert(files['groups.csv'].includes('998.999999,,,1,1.000000,,-0.000001,,,0,1,0'))
  assert(files['daily.csv'].includes('ALL,1000.000000,-0.000001,,,,3,2'))
})

test('no evidence is not a zero-second fill, and ambiguous plan assignments fail closed', () => {
  const r = fixture(0)
  r.lastPulse = null
  r.plans = []
  r.latencies = []
  r.daily = []
  const files = present(r)
  const html = files['index.html']
  assert(html.includes('缺少统计') && html.includes('暂无样本') && html.includes('暂无可估值'))
  assert(!html.includes('100.0%') && !html.includes('已有入账'))
  assert(!html.includes('0 <small>笔跟随</small>'))
  for (const row of files['plans.csv'].trim().split('\r\n').slice(1))
    assert(
      row
        .split(',')
        .slice(12)
        .every((v) => v === ''),
    )
  const full = fixture()
  const [s] = full.plans
  assert.throws(() => present({ ...full, plans: [s, s] }), /MAC_REPORT_DUPLICATE/)
  assert.throws(() => present({ ...full, plans: [{ ...s, wallet: first }] }), /MAC_REPORT_WALLET/)
  assert.throws(() => present({ ...full, plans: [{ ...s, slot: 100 }] }), /MAC_REPORT_PLAN/)
})

test('self-contained HTML pins only its own style, quotes unexpected text and neutralizes CSV formulas', () => {
  const r = fixture()
  const attack = '</li><script>alert("test")</script>&'
  r.plans[0].reasons[attack] = 42
  r.balances.groups[0].wallet = ' =HYPERLINK("x","x")'
  r.latencies.push({ ...r.latencies[0], wallet: attack })
  const files = present(r)
  const html = files['index.html']
  assert(!html.includes(attack))
  assert(html.includes('&lt;/li&gt;&lt;script&gt;alert(&quot;test&quot;)&lt;/script&gt;&amp;'))
  assert.doesNotMatch(html, /<script| on\w+=| src=|https?:\/\/|unsafe-inline| style=/i)
  const css = html.match(/<style>([\s\S]*?)<\/style>/)![1]
  const digest = createHash('sha256').update(css).digest('base64')
  assert(html.includes("default-src 'none'; script-src 'none'; style-src 'sha256-" + digest + "'"))
  for (const [, href] of html.matchAll(/href="([^"]+)"/g))
    assert(
      href.startsWith('#') ? html.includes('id="' + href.slice(1) + '"') : Object.hasOwn(files, href),
    )
  assert(files['groups.csv'].includes('"\' =HYPERLINK(""x"",""x"")"'))
})
