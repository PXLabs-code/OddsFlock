import { createHash } from 'node:crypto'
import type { returns } from './returns'

export type PlanStats = {
  slot: number
  wallet: string
  feed: string
  scans: number
  advanced: number
  empty: number
  blocked: number
  backlog: number
  truncated: number
  buys: number
  sells: number
  timely: number
  skips: number
  checked: number
  reasons: Record<string, number>
}
export type Latency = {
  wallet: string
  feed: string
  n: number
  unique: number
  p50: number | null
  p95: number | null
  max: number | null
  timely: number
}
export type Day = {
  day: number
  at: number
  wallet: string
  capital: number
  realized: number
  equity: number | null
  profit: number | null
  roi: number | null
  fills: number
  timely: number
}
export type Report = {
  state: 'RUNNING' | 'PAUSED' | 'STOPPED' | 'EXPIRED'
  started: number
  ends: number
  asOf: number
  generated: number
  lastPulse: number | null
  pulses: number
  interrupted: number
  missed: number
  maxGap: number
  pending: number
  due: number
  claims: number
  scanned: number
  failed: number
  lost: number
  archived: number
  bytes: number
  balances: ReturnType<typeof returns>
  plans: PlanStats[]
  daily: Day[]
  latencies: Latency[]
}

type Plan = Report['balances']['plans'][number]
type Group = Report['balances']['groups'][number]
type Joined = Plan & { stats?: PlanStats }
type Amount = number | null
type Cell = number | string | null
const activity = 'public-activity-v1'
const orders = 'orders-v1'
const channel = (feed: string) =>
  feed === activity ? '公开成交' : feed === orders ? '独立核验订单' : '未知渠道'
const utc = (at: Amount) => (at === null ? '' : new Date(at * 1000).toISOString().replace('.000Z', 'Z'))
const stamp = (at: Amount) => (at === null ? '暂无' : utc(at).slice(0, 19).replace('T', ' '))
const escape = (value: string | number) =>
  String(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
const integer = (n: number) => {
  if (!Number.isSafeInteger(n)) throw Error('MAC_REPORT_INTEGER')
  return n
}
const num = (n: number) => integer(n).toLocaleString('en-US')

// Keep all six places in CSV, including negative and near-limit integer amounts.
function dollars(n: Amount) {
  if (n === null) return null
  if (!Number.isSafeInteger(n)) throw Error('MAC_REPORT_AMOUNT')
  const digits = String(Math.abs(n)).padStart(7, '0')
  return (n < 0 ? '-' : '') + digits.slice(0, -6) + '.' + digits.slice(-6)
}
function amount(n: Amount, signed = false) {
  if (n === null) return '待估值'
  const [integer, fraction] = dollars(Math.abs(n))!.split('.')
  return (
    (n < 0 ? '−' : signed && n > 0 ? '+' : '') +
    num(Number(integer)) +
    '.' +
    fraction.slice(0, 2) +
    fraction.slice(2).replace(/0+$/, '')
  )
}
function percent(roi: Amount) {
  if (roi === null) return '—'
  if (!Number.isFinite(roi)) throw Error('MAC_REPORT_ROI')
  const value = Math.abs(roi * 100)
  const digits =
    value > 0 && value < 0.01
      ? value.toLocaleString('en-US', { maximumFractionDigits: 14 })
      : value.toFixed(2)
  return (roi < 0 ? '−' : roi > 0 ? '+' : '') + digits + '%'
}
const color = (v: Amount) => (v === null ? 'na' : v < 0 ? 'negative' : v > 0 ? 'positive' : '')
const gain = (v: Amount) => `<b class="${color(v)}">${amount(v, true)}</b>`
const roiText = (v: Amount) => `<b class="${color(v)}">${percent(v)}</b>`
const wallet = (value: string) => `<code>${escape(value)}</code>`
const secs = (n: Amount) => (n === null ? '—' : escape(n) + ' 秒')
const slot = (n: number) => escape(String(n).padStart(3, '0'))
const sum = (rows: PlanStats[], key: Exclude<keyof PlanStats, 'wallet' | 'feed' | 'reasons'>) =>
  rows.reduce((s, r) => s + r[key], 0)
const fills = (rows: PlanStats[]) => sum(rows, 'buys') + sum(rows, 'sells')
const timed = (n: number, timely: number) => (n ? `${num(timely)} / ${num(n)}` : '暂无样本')

// A missing scan report is not evidence of zero trades. Never borrow statistics
// from another channel or another wallet, even when the arrays arrive reordered.
function associate(r: Report) {
  const stats = new Map<string, PlanStats>()
  const id = (p: PlanStats | Plan) => p.slot + '/' + p.feed
  for (const row of r.plans) {
    if (stats.has(id(row))) throw Error('MAC_REPORT_DUPLICATE')
    stats.set(id(row), row)
  }
  const plans: Joined[] = r.balances.plans.map((p) => {
    const s = stats.get(id(p))
    if (s && s.wallet !== p.wallet) throw Error('MAC_REPORT_WALLET')
    stats.delete(id(p))
    return { ...p, stats: s }
  })
  if (stats.size) throw Error('MAC_REPORT_PLAN')
  return plans
}

function csv(headers: string, rows: Cell[][]) {
  const cell = (v: Cell) => {
    if (v === null) return ''
    if (typeof v === 'number') {
      if (!Number.isFinite(v)) throw Error('MAC_REPORT_NUMBER')
      return String(v)
    }
    // Escape formula-like text when opened directly in a spreadsheet. Preserve
    // signed decimal money as numeric data. Quotes alone do not disable formulas.
    const text = /^[\s\u0000-\u001f]*[=+\-@]/u.test(v) && !/^-\d+\.\d{6}$/.test(v) ? "'" + v : v
    return /[",\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text
  }
  return [headers, ...rows.map((row) => row.map(cell).join(',')), ''].join('\r\n')
}
function exportsFor(r: Report, plans: Joined[]) {
  const exposureHeader =
    'positions,cost_usd,liquid_usd,realized_usd,unrealized_usd,profit_usd,partial,stale,missing'
  const exposure = (p: Plan | Group) => [
    p.positions,
    dollars(p.cost),
    dollars(p.liquid),
    dollars(p.realized),
    dollars(p.unrealized),
    dollars(p.profit),
    p.partial,
    p.stale,
    p.missing,
  ]
  const groupHeader = 'public_wallet,count,capital_usd,cash_usd,equity_usd,roi,' + exposureHeader
  const group = (g: Group) => [
    g.wallet,
    g.count,
    dollars(g.capital),
    dollars(g.cash),
    dollars(g.equity),
    g.roi,
    ...exposure(g),
  ]
  return {
    'groups.csv': csv(groupHeader, r.balances.groups.map(group)),
    'accounts.csv': csv(
      'slot,' + groupHeader,
      r.balances.accounts.map((a) => [a.slot, ...group(a)]),
    ),
    'plans.csv': csv(
      'slot,feed,wallet,' +
        exposureHeader +
        ',scans,advanced,empty,blocked,backlog,truncated,buys,sells,timely_60s,skips,checked,checked_utc,reasons_json',
      plans.map((p) => {
        const s = p.stats
        return [
          p.slot,
          p.feed,
          p.wallet,
          ...exposure(p),
          s?.scans ?? null,
          s?.advanced ?? null,
          s?.empty ?? null,
          s?.blocked ?? null,
          s?.backlog ?? null,
          s?.truncated ?? null,
          s?.buys ?? null,
          s?.sells ?? null,
          s?.timely ?? null,
          s?.skips ?? null,
          s?.checked ?? null,
          s ? utc(s.checked) : null,
          s ? JSON.stringify(s.reasons) : null,
        ]
      }),
    ),
    'daily.csv': csv(
      'day,at,at_utc,public_wallet,capital_usd,realized_usd,equity_usd,profit_usd,roi,fills,timely_60s',
      r.daily.map((d) => [
        d.day,
        d.at,
        utc(d.at),
        d.wallet,
        dollars(d.capital),
        dollars(d.realized),
        dollars(d.equity),
        dollars(d.profit),
        d.roi,
        d.fills,
        d.timely,
      ]),
    ),
    'summary.json': JSON.stringify(r, null, 2) + '\n',
  }
}

const labels: Record<string, string> = {
  ORDERS_PENDING: '等待独立核验订单',
  ORDERS_STALE: '核验订单已过期',
  ORDERS_INVALID: '核验订单无效',
  ORDERS_INCOMPLETE: '核验订单不完整',
  ORDERS_BEHIND: '核验进度落后',
  ORDERS_GAP: '核验订单存在时间缺口',
  SIGNALS_PENDING: '等待信号发布',
  UPSTREAM_COOLDOWN: '上游限流，等待重试',
  LOCAL_RATE_LIMIT: '本地限流',
  READ_TIMEOUT: '读取超时',
  READ_QUEUE_FULL: '读取队列已满',
  BACKLOG: '历史成交仍在补读',
  LEASE_LOST: '认领失效',
  SCAN_DEADLINE: '扫描超时',
  SIGNAL_OR_ACCOUNT_CHANGED: '提交前信号或账户发生变化',
  SETTLED: '对应市场已结算',
  MISSING_BOOK: '缺少盘口',
  POLYMARKET_UNAVAILABLE: '成交数据暂不可用',
  UNVERIFIED_INVENTORY: '无法核实原持仓',
  INVENTORY_UNOBSERVED: '缺少卖出前持仓证据',
  INCOMPLETE_INVENTORY: '持仓证据不全',
  NO_ASK: '没有可成交卖盘',
  NO_BID: '没有可成交买盘',
  INSUFFICIENT_CASH: '余额不足',
  MARKET_LIMIT: '达到市场投入上限',
  SALE_WITHOUT_HOLDING: '跟单账户没有持仓',
  NO_ELIGIBLE_SHARES: '卖出时没有可跟随份额',
  FIXED_GROUP: '固定金额合并处理',
  BEFORE_PLAN: '发生在计划启动前',
  PLAN_PAUSED: '计划暂停',
  LATER_SALE: '已观察到后续卖出',
}
function reasons(rows: PlanStats[]) {
  const totals = new Map<string, number>()
  for (const s of rows)
    for (const [code, n] of Object.entries(s.reasons)) {
      if (n) totals.set(code, (totals.get(code) ?? 0) + n)
    }
  return [...totals]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 3)
    .map(
      ([code, n]) =>
        `<li><span>${escape(Object.hasOwn(labels, code) ? labels[code] : code)}</span><b>${num(n)} 次</b></li>`,
    )
    .join('')
}
const metric = (key: string, value: string) => `<div><dt>${key}</dt><dd>${value}</dd></div>`
const tile = (title: string, headline: string, detail: string) =>
  `<article class="tile"><span>${title}</span><strong>${headline}</strong><small>${detail}</small></article>`
function feedPanel(r: Report, feed: string, plans: Joined[]) {
  const group = plans.filter((p) => p.feed === feed)
  const stats = r.plans.filter((p) => p.feed === feed)
  const latency = r.latencies.find((l) => l.feed === feed && l.wallet === 'ALL')
  const lines = fills(stats)
  const timely = sum(stats, 'timely')
  const blocked = sum(stats, 'blocked')
  const advanced = sum(stats, 'advanced')
  const issues = reasons(stats)
  const profit = group.some((p) => p.profit === null)
    ? null
    : Number(group.reduce((n, p) => n + BigInt(p.profit!), 0n))
  if (!stats.length)
    return `<article class="feed"><div class="row"><h3>${channel(feed)}</h3><span class="pill notice">统计不全</span></div>
  <p>缺少计划执行记录，无法判断是否已跟单。</p></article>`
  const status =
    group.length !== stats.length
      ? '统计不全'
      : !sum(stats, 'scans')
        ? '尚未扫描'
        : !advanced && blocked
          ? '扫描受阻'
          : lines
            ? '已有入账'
            : '尚无跟随入账'
  return `<article class="feed">
  <div class="row"><h3>${channel(feed)}</h3><span class="pill ${status === '已有入账' ? '' : 'notice'}">${status}</span></div>
  <div class="row focus"><strong>${num(lines)} <small>笔跟随</small></strong>${gain(profit)}</div>
  <div class="row sub"><span>买入 ${num(sum(stats, 'buys'))} · 卖出 ${num(sum(stats, 'sells'))}</span><span>盈亏贡献（美元）</span></div>
  <dl class="grid">
  ${metric('扫描次数', num(sum(stats, 'scans')))}${metric('推进次数', num(advanced))}${metric('无新信号', num(sum(stats, 'empty')))}
  ${metric('阻断次数', num(blocked))}${metric('积压次数', num(sum(stats, 'backlog')))}${metric('跳过次数', num(sum(stats, 'skips')))}
  </dl>
  <div class="row"><b>60 秒内入账</b><b>${timed(lines, timely)}</b></div>
  ${lines ? `<progress aria-label="${channel(feed)}一分钟内入账" value="${integer(timely)}" max="${integer(lines)}"></progress>` : ''}
  <p class="sub">${latency && latency.n ? `独立来源成交 ${num(latency.unique)} 笔 · 计时 ${num(latency.n)} 笔<br>中位 ${secs(latency.p50)} · P95 ${secs(latency.p95)} · 最慢 ${secs(latency.max)}` : '暂无跟随入账时延样本'}</p>
  ${issues ? `<ul aria-label="主要阻断和跳过原因">${issues}</ul>` : ''}
  </article>`
}

function table(label: string, headings: string[], rows: string[][]) {
  if (!rows.length) return '<p class="sub">尚无记录</p>'
  return `<div class="scroll" role="region" aria-label="${label}" tabindex="0">
  <table><thead><tr>${headings.map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead>
  <tbody>${rows.map((row) => `<tr>${row.map((v, i) => (i === 0 ? `<th scope="row">${v}</th>` : `<td>${v}</td>`)).join('')}</tr>`).join('')}</tbody></table></div>`
}
const details = (label: string, body: string) => `<details><summary>${label}</summary>${body}</details>`
function breakdown(r: Report, plans: Joined[], daily: Day[]) {
  const fields = ['本金', '净值', '已实现', '浮动', '净盈亏', '收益率']
  const money = (g: Group) => [
    amount(g.capital),
    amount(g.equity),
    gain(g.realized),
    gain(g.unrealized),
    gain(g.profit),
    roiText(g.roi),
  ]
  const groups = table(
    '各组累计收益',
    ['公开目标钱包', '账户', ...fields],
    r.balances.groups.map((g) => [wallet(g.wallet), num(g.count), ...money(g)]),
  )
  const accounts = table(
    '账户收益',
    ['编号', '公开目标钱包', ...fields],
    r.balances.accounts.map((a) => [slot(a.slot), wallet(a.wallet), ...money(a)]),
  )
  const plansTable = table(
    '计划收益与扫描',
    [
      '编号',
      '渠道',
      '目标钱包',
      '买入',
      '卖出',
      '60 秒内',
      '阻断',
      '跳过',
      '已实现',
      '浮动',
      '净贡献',
      '已检查至 UTC',
    ],
    plans.map((p) => {
      const s = p.stats
      return [
        slot(p.slot),
        channel(p.feed),
        wallet(p.wallet),
        ...[s?.buys, s?.sells, s?.timely, s?.blocked, s?.skips].map((v) =>
          v === undefined ? '缺统计' : num(v),
        ),
        gain(p.realized),
        gain(p.unrealized),
        gain(p.profit),
        s ? stamp(s.checked) : '—',
      ]
    }),
  )
  const latency = table(
    '分钱包时延',
    ['目标钱包', '渠道', '独立来源成交', '跟随笔数', '60 秒内', '中位', 'P95', '最长'],
    r.latencies
      .filter((l) => l.wallet !== 'ALL')
      .map((l) => [
        wallet(l.wallet),
        channel(l.feed),
        num(l.unique),
        num(l.n),
        num(l.timely),
        secs(l.p50),
        secs(l.p95),
        secs(l.max),
      ]),
  )
  const days = table(
    '每日累计快照',
    ['观察日', '估值时刻 UTC', '累计跟随', '60 秒内', '净值', '已实现', '净盈亏', '收益率'],
    daily.map((d) => [
      num(d.day),
      stamp(d.at),
      num(d.fills),
      num(d.timely),
      amount(d.equity),
      gain(d.realized),
      gain(d.profit),
      roiText(d.roi),
    ]),
  )
  return `<section id="balances"><h2>钱包组收益</h2>
  <p>按公开成交计划的目标钱包分组。每户两条计划共用本金，组收益包含两条计划的贡献。</p>
  ${groups}
  ${details('逐户收益 · ' + num(r.balances.accounts.length) + ' 户', accounts)}
  ${details('逐计划贡献 · ' + num(plans.length) + ' 条', plansTable)}
  ${details('按钱包查看入账时延', latency)}
  ${details('每日累计快照', days)}</section>`
}

// Draw only observed days. A missing day or unpriced snapshot breaks the line.
function trend(days: Day[]) {
  const points = days.filter((d) => d.profit !== null)
  if (!points.length) return '<p class="placeholder">暂无可估值的每日快照</p>'
  const profits = points.map((d) => d.profit!)
  const floor = Math.min(0, ...profits),
    ceil = Math.max(0, ...profits)
  const first = days[0].day,
    last = days.at(-1)!.day
  const x = (day: number) => (first === last ? 240 : 8 + (464 * (day - first)) / (last - first))
  const y = (v: number) => (floor === ceil ? 66 : 120 - 108 * ((v - floor) / (ceil - floor)))
  const marks = points
    .map((d, i) => {
      const px = x(d.day),
        py = y(d.profit!)
      const prev = points[i - 1]
      const segment =
        prev && prev.day === d.day - 1
          ? `<line x1="${x(prev.day)}" y1="${y(prev.profit!)}" x2="${px}" y2="${py}"/>`
          : ''
      return (
        segment +
        `<circle cx="${px}" cy="${py}" r="3"><title>第 ${num(d.day)} 天 · ${amount(d.profit, true)} 美元</title></circle>`
      )
    })
    .join('')
  return `<div class="row"><b>累计净盈亏</b><small>单位为模拟美元</small></div>
  <svg class="chart" viewBox="0 0 480 136" role="img" aria-label="每日最新累计净盈亏，缺少估值时断开">
  <line class="zero" x1="0" x2="480" y1="${y(0)}" y2="${y(0)}"/>${marks}</svg>
  <div class="row"><small>第 ${num(first)}${first === last ? '' : ' 至 ' + num(last)} 天</small>
  <small>低 ${amount(Math.min(...profits), true)} · 高 ${amount(Math.max(...profits), true)}</small></div>`
}

// The only executable styling is this fixed block, pinned by hash in the CSP.
// No remote fonts, runtime scripts or dynamically injected style attributes.
const css = `
*{box-sizing:border-box}
:root{--ink:#13283e;--muted:#53667a;--line:#dae2eb;--blue:#164fc6;--pine:#00725d;--clay:#b13242}
body{margin:0;background:#f3f6fa;color:var(--ink);font:15px/1.65 -apple-system,BlinkMacSystemFont,"PingFang SC","Microsoft YaHei",sans-serif;font-variant-numeric:tabular-nums}
main,header>div,footer{width:min(1180px,92%);margin:auto}
main{margin-top:32px}
section{margin:36px 0;scroll-margin:20px}
header,article,details,.scroll,.box{background:white}
header{border-bottom:1px solid var(--line)}
header>div{min-height:74px}
.row,li,nav,.brand,footer{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
nav,.brand{gap:22px}
.brand{font-size:21px;font-weight:750;gap:10px;letter-spacing:-.6px}
a{color:var(--blue);text-decoration:none;font-weight:600}
a:hover{text-decoration:underline}
a:focus-visible,summary:focus-visible,.scroll:focus-visible{outline:3px solid #3671f3;outline-offset:2px}
h1,h2,h3,p,dl,dd{margin:0}
h1{font-size:clamp(26px,3vw,34px);line-height:1.35}
h2{font-size:22px}h3{font-size:18px}
p,.sub,small,dt,.tile>span,footer{color:var(--muted);font-size:14px}
p{margin:5px 0 16px}small{display:block}
b,dd,strong{font-weight:650}
.grid,.pair,.tiles,.hero{display:grid;gap:16px;grid-template-columns:repeat(3,minmax(0,1fr))}
.pair,.hero{grid-template-columns:repeat(2,minmax(0,1fr))}
.hero{margin:12px 0 16px;background:#10283d;color:white;border-radius:20px;padding:32px;gap:36px;align-items:center}
.hero small,.hero dt,.hero .sub,.hero .na{color:#bdcfdc}
.hero .positive{color:#62edd1}.hero .negative{color:#ff9caa}
.hero strong{font-size:clamp(32px,4vw,46px);letter-spacing:-1px;line-height:1.6;overflow-wrap:anywhere}
.hero .result{display:flex;align-items:baseline;flex-wrap:wrap;gap:4px 16px}
.result>b{font-size:22px}
.hero dl{margin-top:20px}
.hero dd{font-size:17px}
.chart{display:block;width:100%;height:auto;margin:8px 0}
.chart line{stroke:#65e1d1;stroke-width:2.5}
.chart circle{fill:#abf9ef}
.chart .zero{stroke:#728b9e;stroke-width:1;stroke-dasharray:5 6}
.placeholder{margin:0;padding:40px 12px;border:1px dashed #587084;border-radius:12px;color:#c6dbe7;text-align:center}
.pill{display:inline-block;border-radius:100px;background:#e1f5ef;color:#075e4f;font-size:13px;font-weight:600;padding:4px 12px}
.notice{background:#fff1d9;color:#854300}
.note{padding:12px 18px;border-radius:10px;font-size:14px;margin:16px 0}
article,.box,.scroll,details{border:1px solid var(--line);border-radius:15px}
article,.box{padding:22px}
.tile strong,.focus strong{display:block;font-size:28px;line-height:1.45;overflow-wrap:anywhere}
.tile small{margin-top:4px}
.focus{margin-top:20px;align-items:baseline}
.focus small{display:inline;font-weight:500}
.focus>b{font-size:21px}
.feed{min-width:0;border-top:3px solid #1d62cb}.feed+.feed{border-top-color:#8170ce}
.feed dl{margin:18px 0;padding:14px 0;border-block:1px solid var(--line)}
dd{font-size:18px;overflow-wrap:anywhere}
.feed>p{margin:10px 0 0}
progress{display:block;border:0;height:7px;width:100%;margin:8px 0;background:#e2eaf3;border-radius:6px;overflow:hidden;accent-color:var(--blue)}
progress::-webkit-progress-bar{background:#e2eaf3}
progress::-webkit-progress-value{background:var(--blue)}
ul{list-style:none;padding:10px 0 0;margin:18px 0 0;border-top:1px solid var(--line)}
li{font-size:14px;gap:4px 12px;margin:6px 0;overflow-wrap:anywhere}
li b{color:#854300}
.positive{color:var(--pine)}.negative{color:var(--clay)}.na{color:#82510b;font-size:.9em}
.scroll{overflow:auto;max-height:65vh}
table{width:100%;border-spacing:0;text-align:right;white-space:nowrap;font-size:14px}
thead{position:sticky;top:0;background:#eaf0f7;color:#334e66}
td,th{padding:12px 14px;border-bottom:1px solid var(--line)}
th{font-weight:600}tr>:first-child{text-align:left}
tbody tr:last-child>*{border-bottom:0}
tbody tr:hover{background:#f6f9ff}
code{display:block;font:12.5px/1.55 ui-monospace,Menlo,monospace;width:min(320px,58vw);text-align:left;word-break:break-all;white-space:normal;user-select:all}
details{margin-top:10px}
summary{cursor:pointer;font-weight:600;padding:14px 20px;color:var(--blue)}
details .scroll{border:0;border-radius:0 0 15px 15px}
details p{padding-inline:20px}
.ops{grid-template-columns:repeat(5,minmax(0,1fr));gap:16px 26px}
.ops dd{font-size:17px}
.files{justify-content:flex-start;gap:10px}
.files a{padding:8px 15px;border:1px solid #cad8ed;background:white;border-radius:9px}
footer{margin:30px auto;padding-top:18px;border-top:1px solid var(--line)}
@media(max-width:900px){
.hero,.pair{grid-template-columns:1fr}
.hero{gap:24px;padding:24px}
.chart{max-height:170px}
.ops{grid-template-columns:repeat(3,minmax(0,1fr))}
.tiles{gap:8px}
.tile{padding:14px}
.tile strong{font-size:22px}
}
@media(max-width:640px){
header>div{padding:14px 0;gap:8px}
header nav{width:100%;gap:6px;font-size:14px}
main{margin-top:22px}
section{margin:26px 0}
.hero,article,.box{padding:16px;border-radius:14px}
.hero .grid,.grid{gap:12px}
.hero .grid,.ops{grid-template-columns:repeat(2,minmax(0,1fr))}
.hero dd{font-size:16px}
.tiles{grid-template-columns:1fr}
.tile{display:grid;grid-template-columns:auto 1fr;align-items:baseline;gap:0 12px;padding:12px 16px}
.tile strong{text-align:right}
.tile small{grid-column:1/-1}
.focus{margin-top:14px}
p,.sub,dt,small,.tile>span{font-size:13px}
td,th{padding:9px}
}
@media print{
body{background:white;font-size:10pt}
nav,.files,footer{display:none}
.hero,thead{-webkit-print-color-adjust:exact;print-color-adjust:exact}
.scroll{max-height:none;overflow:visible}
table{font-size:8pt;white-space:normal}
td,th{padding:4px}code{width:120px;font-size:8pt}
article,tr,.hero{break-inside:avoid}
}
`
const hash = createHash('sha256').update(css).digest('base64')
const policy = `default-src 'none'; script-src 'none'; style-src 'sha256-${hash}'; base-uri 'none'; form-action 'none'`
const status = { RUNNING: '观察中', PAUSED: '已暂停', STOPPED: '已停止', EXPIRED: '已到期' }
const downloads = `<section id="exports"><h2>导出数据</h2>
<p>CSV 金额为模拟美元，JSON 金额为百万分之一美元。收益率为小数，空金额表示无法估值。所有时间均为 UTC。</p>
<nav aria-label="导出文件" class="files">
<a href="groups.csv" download>钱包组 CSV</a><a href="accounts.csv" download>账户 CSV</a>
<a href="plans.csv" download>计划与原因 CSV</a><a href="daily.csv" download>每日快照 CSV</a>
<a href="summary.json" download>完整报告 JSON</a></nav></section>`

function operations(r: Report) {
  const items: [string, string][] = [
    ['调度次数', num(r.pulses)],
    ['中断次数', num(r.interrupted)],
    ['跳过的 5 秒时点', num(r.missed)],
    ['最长间隔', secs(r.maxGap)],
    ['待扫描账户', num(r.due)],
    ['已认领', num(r.claims)],
    ['已完成扫描', num(r.scanned)],
    ['失败', num(r.failed)],
    ['认领失效', num(r.lost)],
    ['尚无处理结果', num(r.pending)],
  ]
  return `<section id="audit"><h2>后台调度</h2><p>最近调度 ${stamp(r.lastPulse)} · 归档 ${num(r.archived)} 片，共 ${num(r.bytes)} 字节</p>
  <dl class="grid ops box">${items.map(([key, value]) => metric(key, value)).join('')}</dl></section>`
}

export function present(r: Report): Record<string, string> {
  const plans = associate(r)
  const daily = r.daily.filter((d) => d.wallet === 'ALL').sort((a, b) => a.day - b.day)
  const total = r.balances.total
  const count = fills(r.plans)
  const active = new Set(r.plans.filter((p) => p.buys + p.sells > 0).map((p) => p.slot)).size
  const timely = sum(r.plans, 'timely')
  const gap = plans.length - r.plans.length
  const blocked = sum(r.plans, 'blocked')
  const expired = r.state === 'EXPIRED' || r.generated >= r.ends
  const running = r.state === 'RUNNING' && !expired
  const notices = [
    expired && '观察期已结束',
    gap && `${num(gap)} 条计划缺少统计`,
    blocked && `扫描累计受阻 ${num(blocked)} 次`,
    sum(r.plans, 'truncated') && `诊断记录截断 ${num(sum(r.plans, 'truncated'))} 次`,
    r.pending && `${num(r.pending)} 次认领尚无处理结果`,
    r.failed + r.lost > 0 && `处理失败或认领失效 ${num(r.failed + r.lost)} 次`,
    (r.interrupted || r.missed) && '调度存在间断',
  ].filter(Boolean)
  const headline = count ? num(count) + ' 笔' : gap ? '数据不全' : '暂无跟随入账'
  const coverage = count
    ? num(active) + ' / ' + num(total.count) + ' 户已入账'
    : '买入和卖出均计入跟随流水'
  const html = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${policy}">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>跟单收益与执行记录 · OddsFlock</title><style>${css}</style></head>
<body id="top"><header><div class="row"><div class="brand">
<svg width="34" height="34" viewBox="0 0 40 40" aria-hidden="true"><path fill="#1764f6" d="M2 34V19L16 5h15L2 34Z"/><path fill="#1752dd" d="M12 36 38 10v14L26 36H12Z"/><path fill="#549bff" d="M2 12V5h7L2 12Z"/></svg>
OddsFlock</div>
<nav aria-label="页面导航"><a href="#channels">执行记录</a><a href="#balances">钱包收益</a><a href="#audit">后台调度</a><a href="#exports">导出</a></nav>
</div></header><main>
<div class="row"><h1>跟单收益与执行记录</h1>
<span class="pill ${running ? '' : 'notice'}">${escape(r.state === 'RUNNING' && expired ? status.EXPIRED : status[r.state])}</span></div>
<p>估值时刻 ${stamp(r.asOf)} UTC · ${num(total.count)} 个账户 · ${num(r.balances.groups.length)} 个钱包组 · 仅使用站内虚拟资金</p>
<div class="hero">
<div><b>累计净盈亏（模拟美元）</b>
<div class="result"><strong>${gain(total.profit)}</strong>${roiText(total.roi)}</div>
<div class="sub">本金 ${amount(total.capital)} · 估计净值 ${amount(total.equity)}</div>
<dl class="grid">${metric('已实现盈亏', gain(total.realized))}${metric('浮动盈亏', gain(total.unrealized))}${metric('可用余额', amount(total.cash))}</dl>
</div><div>${trend(daily)}</div></div>
${total.profit === null ? `<div class="note notice">${num(total.positions)} 笔持仓中，买盘不足 ${num(total.partial)} 笔、报价过期 ${num(total.stale)} 笔、缺少报价 ${num(total.missing)} 笔。净值与总收益暂不估算。</div>` : ''}
<div class="tiles">
${tile('已记录跟随入账', headline, coverage)}
${tile('60 秒内入账', timed(count, timely), count ? `超过 60 秒的有 ${num(count - timely)} 笔 · 从来源成交起算` : '出现跟随买卖后统计时延')}
${tile('扫描阻断', r.plans.length ? num(blocked) + ' 次' : '缺统计', `完成 ${num(r.scanned)} 次账户扫描 · ${num(r.due)} 户待扫`)}
</div>
${notices.length ? `<div class="note notice"><b>需复核</b>　${notices.join(' · ')}</div>` : ''}
<section id="channels"><h2>两个渠道的跟单进度</h2>
<p>同一笔来源成交可能触发多户跟随。时延只统计已入账的跟随买卖，无法据此判断有无漏单。</p>
<div class="pair">${feedPanel(r, activity, plans)}${feedPanel(r, orders, plans)}</div></section>
${breakdown(r, plans, daily)}
<p>浮动盈亏按持仓可用买盘深度估算。缺少完整报价时，相关计划、账户和钱包组保留已实现盈亏。</p>
${operations(r)}
${downloads}
</main>
<footer><span>观察期 ${stamp(r.started)} 至 ${stamp(r.ends)} UTC<br>离线快照生成于 ${stamp(r.generated)} UTC</span><a href="#top">返回顶部 ↑</a></footer>
</body></html>`
  return { 'index.html': html, ...exportsFor(r, plans) }
}
