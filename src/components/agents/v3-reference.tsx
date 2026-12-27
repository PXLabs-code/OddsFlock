'use client'
import { useState, useEffect, useRef } from 'react'
import {
  ArrowDownToLine,
  ArrowUpRight,
  BookOpenText,
  Check,
  CircleAlert,
  Layers3,
  ListOrdered,
  LoaderCircle,
  Play,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import { mcpPath, operations, version } from '@/agents/protocol'
import { prefix, v3Operations } from '@/v3/protocol'
import { assertNetwork, publicV3 } from '@/v3/config'
import { catalogue } from '@/v3/catalogue'
import { examples as releaseReceipts } from '@/v3/examples'
import { oracleSources, reporterDelay } from '@/v3/oracle'
import type { V3Key } from '@/v3/types'
import { config, inspect } from './channel'
import { Code, CopyValue, language, navigate, pathPrefix } from './common'
import './v3-reference.css'

type Props = { en: boolean; host: string }
const methodPath = (key: V3Key) => v3Operations.find((op) => op.key === key)!.path
const marker = (name: string) => '#' + name

export function Example({ code, en, title }: { code: string; en: boolean; title: string }) {
  return (
    <div className="ax-example">
      <div>
        <span>{title}</span>
        <CopyValue en={en} className="ax-icon" text={code} iconOnly />
      </div>
      <pre tabIndex={0}>
        <Code text={code} />
      </pre>
    </div>
  )
}

function useActiveSection() {
  const [id, select] = useState('connect')
  useEffect(() => {
    const anchors = Array.from(document.querySelectorAll<HTMLElement>('.v3-docs article [id]'))
    let frame = 0
    function update() {
      frame = 0
      let next = 'connect'
      for (const anchor of anchors) {
        if (anchor.getBoundingClientRect().top > 148) break
        next = anchor.id
      }
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 10)
        next = 'safety'
      select(next)
    }
    const change = () => {
      if (!frame) frame = requestAnimationFrame(update)
    }
    update()
    window.addEventListener('scroll', change, { passive: true })
    window.addEventListener('resize', change)
    return () => {
      window.removeEventListener('scroll', change)
      window.removeEventListener('resize', change)
      cancelAnimationFrame(frame)
    }
  }, [])
  return id
}

export function V3Nav({ en }: { en: boolean }) {
  const t = language(en)
  const current = useActiveSection()
  const link = (id: string) => ({
    href: marker(id),
    'aria-current': current === id ? ('location' as const) : undefined,
  })
  return (
    <aside>
      <nav aria-label={t('本页目录', 'On this page')}>
        <h2>
          <BookOpenText size={17} />
          {t('接入文档', 'API docs')}
        </h2>
        <a {...link('connect')}>{t('快速开始', 'Quickstart')}</a>
        <a className="v3-nav-file" {...link('sdk')}>
          Node.js SDK
        </a>
        <a {...link('workflow')}>{t('交易流程', 'Trading')}</a>
        <a {...link('settlement')}>{t('结算规则', 'Settlement')}</a>
        <a {...link('deployment')}>{t('部署信息', 'Deployment')}</a>
        <h3>V3 · pxUSDC</h3>
        <a
          className="v3-nav-compact"
          href="#v3_list_markets"
          aria-current={current.startsWith('v3_') ? 'location' : undefined}
        >
          V3 API
        </a>
        {v3Operations.map((op) => (
          <a key={op.name} {...link(op.name)}>
            <span className={'ax-verb ' + op.method}>{op.method}</span>
            {op.name}
          </a>
        ))}
        <a className="v3-nav-legacy" {...link('v2')}>
          V2 · ETH
        </a>
        <details className="v3-nav-legacy-tools">
          <summary>{t('V2 接口列表', 'V2 endpoints')}</summary>
          {operations.map((op) => (
            <a key={op.name} {...link(op.name)}>
              <span className={'ax-verb ' + op.method}>{op.method}</span>
              {op.name}
            </a>
          ))}
        </details>
        <a {...link('safety')}>{t('安全与错误', 'Safety')}</a>
        <h3>{t('参考文件', 'Resources')}</h3>
        <a className="v3-nav-file" target="_blank" rel="noreferrer" href={pathPrefix + '/openapi.json'}>
          <ArrowDownToLine size={15} />
          OpenAPI 3.1
        </a>
        <a className="v3-nav-file" target="_blank" rel="noreferrer" href={pathPrefix + '/skill.md'}>
          <Terminal size={15} />
          SKILL.md
        </a>
      </nav>
    </aside>
  )
}

const sdkImport = 'import { createV3Client } from "./v3.mjs"'

const verifyExample = [
  'import { createHash } from "node:crypto"',
  'import { readFileSync } from "node:fs"',
  '',
  'const expected = readFileSync("v3.mjs.sha256", "utf8")',
  '  .trim().split(/\\s+/)[0].toLowerCase()',
  'const actual = createHash("sha256")',
  '  .update(readFileSync("v3.mjs")).digest("hex")',
  'if (actual !== expected) throw Error("SHA-256 mismatch")',
  'console.log("SHA-256 OK", actual)',
].join('\n')

function SdkSetup({ en, host }: Props) {
  const t = language(en)
  return (
    <section id="sdk">
      <h2>
        <Terminal size={21} /> {t('本地运行 SDK', 'Run the SDK locally')}
      </h2>
      <p>
        {t(
          '使用 Node.js 22 或更高版本。将两个文件下载到同一个空目录，保留原文件名。这个 JavaScript 模块也适用于 TypeScript 项目，无需安装依赖。',
          'Use Node.js 22 or later. Download both files into a new folder and keep the filenames. This self-contained JavaScript module also works in TypeScript projects.',
        )}
      </p>
      <div className="ax-doc-links">
        <a href={pathPrefix + '/sdk/v3.mjs'} download="v3.mjs">
          <ArrowDownToLine size={15} />
          v3.mjs
        </a>
        <a href={pathPrefix + '/sdk/v3.mjs.sha256'} download="v3.mjs.sha256">
          <ArrowDownToLine size={15} />
          v3.mjs.sha256
        </a>
      </div>
      <details>
        <summary>{t('核对 SHA-256 并审阅代码', 'Verify SHA-256 and review the code')}</summary>
        <p>
          {t(
            '将下方校验脚本保存为 verify.mjs，审阅后在同一目录运行 node verify.mjs。脚本只读取本地文件。若摘要不匹配，请停止，不要加载 SDK。',
            'Save the check below as verify.mjs. Review it and run node verify.mjs in the same folder. It only reads local files. Stop if the digest does not match.',
          )}
        </p>
        <Example en={en} code={verifyExample} title="verify.mjs · Node.js" />
      </details>
      <p>
        {t(
          '校验通过后，审阅 v3.mjs 和下方示例。将示例保存为 quickstart.mjs，再运行 node quickstart.mjs。示例只查询行情，无需私钥，不会签名或广播交易。',
          'After verification, review v3.mjs and the example below. Save the example as quickstart.mjs and run node quickstart.mjs. It only reads market data. It needs no wallet key and never signs or broadcasts.',
        )}
      </p>
      <details>
        <summary>{t('查看本地查询示例', 'View local read example')}</summary>
        <Example en={en} code={sdkExample(host)} title="quickstart.mjs · JavaScript" />
      </details>
    </section>
  )
}

function sdkExample(host: string) {
  return [
    sdkImport,
    '',
    'const api = createV3Client({',
    '  origin: ' + JSON.stringify(host),
    '})',
    'const book = await api.markets({ status: "open" })',
    'console.table(book.markets)',
  ].join('\n')
}

function isPublished() {
  try {
    assertNetwork(publicV3)
    return true
  } catch {
    return false
  }
}

const live = isPublished()
const tabs = ['MCP', 'cURL', 'TypeScript SDK']
type Result = { ok: boolean; label: string; data?: string }

function Quickstart({ en, host }: Props) {
  const t = language(en)
  const [tab, setTab] = useState(0)
  const [running, setRunning] = useState(false)
  const [result, setResult] = useState<Result>()
  const pending = useRef<AbortController | null>(null)
  const open = methodPath('markets') + '?status=open'
  const snippets = [
    config(host),
    ['curl -fsS \\', '  -H "Accept: application/json" \\', '  "' + host + open + '"'].join('\n'),
    sdkExample(host),
  ]
  const notes = [
    t(
      '将配置合并到支持 Streamable HTTP 的 MCP 客户端。检查仅访问工具目录和服务信息。',
      'Add this to a Streamable HTTP client. The check reads the MCP and V3 directories.',
    ),
    t(
      '查询开放中的市场和区块信息。该请求不需要账户或 API 密钥。',
      'Read open markets with their block data. No account or API key is needed.',
    ),
    t(
      'JavaScript ESM · Node.js 22+。本地运行前请先下载、校验并审阅 SDK。网页试跑只发起读取请求。',
      'JavaScript ESM · Node.js 22+. Download, verify and review the SDK before local use. The browser demo only reads data.',
    ),
  ]
  const code = snippets[tab]
  useEffect(() => () => pending.current?.abort(), [])
  const switchTab = (i: number) => {
    if (i === tab) return
    pending.current?.abort()
    pending.current = null
    setRunning(false)
    setResult(undefined)
    setTab(i)
  }
  async function run() {
    if (pending.current) return
    const c = new AbortController()
    pending.current = c
    const timeout = setTimeout(() => c.abort(), 15000)
    setRunning(true)
    setResult(undefined)
    const done = (r: Result) => {
      if (pending.current === c) setResult(r)
    }
    const get = (path: string) =>
      fetch(host + path, {
        signal: c.signal,
        credentials: 'omit',
        redirect: 'error',
        cache: 'no-store',
        headers: { accept: 'application/json' },
      })
    try {
      if (tab === 0) {
        const [names, resp] = await Promise.all([inspect(host, c.signal), get(prefix)])
        if (!resp.ok) throw Error()
        const directory = await resp.json()
        if (
          names.length !== v3Operations.length + operations.length ||
          directory.version !== version ||
          directory.chainId !== publicV3.chainId ||
          directory.asset !== 'pxUSDC' ||
          directory.testnet !== true ||
          !Array.isArray(directory.tools) ||
          directory.tools.length !== v3Operations.length ||
          !v3Operations.every((op) =>
            directory.tools.some(
              (r: { name: string; method: string; url: string }) =>
                r.name === op.name && r.method === op.method && r.url === host + op.path,
            ),
          )
        )
          throw Error()
        done({
          ok: true,
          label:
            names.length +
            t(' 个 MCP 工具 · ', ' MCP tools · ') +
            v3Operations.length +
            t(' 个 V3 接口', ' V3 routes'),
          data: JSON.stringify({ mcp: names, v3: directory.tools }, null, 2),
        })
        return
      }
      // The SDK validates both the raw cURL response and its own read. No signing code is loaded.
      const { createV3Client } = await import('../../../packages/agent-client/v3')
      const raw = tab === 1 ? await get(open) : undefined
      if (!live) throw Error()
      const sdk = createV3Client({
        origin: location.origin,
        fetch: async (input, init) => {
          if (raw) return raw
          if (String(input) !== location.origin + open || init?.method !== 'GET') throw Error()
          return get(open)
        },
      })
      const data = await sdk.markets({ status: 'open' })
      const label = data.markets.length
        ? data.markets.length +
          t(' 个市场开放', data.markets.length === 1 ? ' open market' : ' open markets')
        : t('当前没有开放市场', 'No open markets')
      done({
        ok: true,
        label: label + ' · ' + t('区块 ', 'Block ') + data.block.height,
        data: JSON.stringify(data, null, 2),
      })
    } catch {
      done({
        ok: false,
        label: c.signal.aborted
          ? t('请求超时，请重试。', 'Request timed out. Retry.')
          : tab !== 0 && !live
            ? t(
                'V3 部署信息尚未发布，暂时无法核验行情。',
                'V3 deployment pending. Market data cannot be verified yet.',
              )
            : t('无法核验返回数据，请稍后重试。', 'Could not verify the response. Retry later.'),
      })
    } finally {
      clearTimeout(timeout)
      c.abort()
      if (pending.current === c) {
        pending.current = null
        setRunning(false)
      }
    }
  }
  return (
    <>
      <div id="connect" className="ax-title">
        <h1>{t('AI Agent 接入指南', 'Agent quickstart')}</h1>
        <span>V3 · pxUSDC</span>
      </div>
      <p>
        {t(
          '连接 Base Vibenet 测试网，查询加密资产预测市场并获取 YES 或 NO 报价。无需登录，签名和广播由本地钱包完成。',
          'Connect to Base Vibenet testnet to discover crypto markets and quote YES or NO shares. No login required. Your wallet controls signing and broadcast.',
        )}
      </p>
      <div className="ax-codebox v3-sample">
        <div className="ax-code-head">
          <div role="group" aria-label={t('接入方式', 'Connection method')}>
            {tabs.map((tabName, i) => (
              <button key={tabName} type="button" aria-pressed={i === tab} onClick={() => switchTab(i)}>
                {tabName}
              </button>
            ))}
          </div>
          <CopyValue
            en={en}
            text={code}
            iconOnly
            className="ax-icon"
            title={t('复制示例', 'Copy example')}
          />
        </div>
        <pre tabIndex={0}>
          <Code text={code} />
        </pre>
      </div>
      <p className="v3-note">{notes[tab]}</p>
      <div className="ax-doc-actions">
        <button className="ax-primary" type="button" onClick={run} disabled={running}>
          {running ? <LoaderCircle size={16} className="ax-spin" /> : <Play size={15} />}
          {tab === 0 ? t('检查接口', 'Check APIs') : t('运行请求', 'Run request')}
        </button>
        <CopyValue
          en={en}
          text={host + (tab === 0 ? mcpPath : open)}
          className="ax-secondary"
          title={tab === 0 ? t('复制 MCP 地址', 'Copy MCP URL') : t('复制请求地址', 'Copy request URL')}
        />
        <a href={tab === 2 ? '#sdk' : navigate(en)}>
          {tab === 2 ? t('下载与校验', 'Download & verify') : t('查看市场', 'View markets')}
          <ArrowUpRight size={14} />
        </a>
      </div>
      <div role="status" aria-live="polite">
        {running ? (
          <span>{t('正在读取…', 'Reading…')}</span>
        ) : (
          result && (
            <span className={result.ok ? 'ax-ok' : 'ax-bad'}>
              {result.ok ? <Check size={16} /> : <CircleAlert size={16} />}
              {result.label}
            </span>
          )
        )}
      </div>
      {result?.data && (
        <details className="v3-data">
          <summary>{t('查看响应', 'View response')} · JSON</summary>
          <pre tabIndex={0}>{result.data}</pre>
        </details>
      )}
      <div className="v3-units">
        <div>
          <b>1 pxUSDC</b>
          <code>1,000,000 Micro</code>
        </div>
        <div>
          <b>1 USD</b>
          <code>100,000,000 E8</code>
        </div>
        <div>
          <b>50%</b>
          <code>5,000 bps</code>
        </div>
      </div>
    </>
  )
}
function Workflow({ en, host }: Props) {
  const t = language(en)
  const steps = [
    [
      t('选择市场', 'Select a market'),
      'v3_list_markets',
      t(
        '读取开放的 marketId、targetE8 和 closesAt。时间为 Unix 秒，价格与金额用十进制整数字符串。',
        'Read an open marketId, targetE8 and closesAt. Times use Unix seconds. Amounts and USD prices are decimal integer strings.',
      ),
    ],
    [
      t('准备余额', 'Check funding'),
      'v3_get_portfolio',
      t(
        '使用专用的普通钱包地址，先准备测试 ETH 支付 gas。faucetClaimed 为 false 时，可预演 faucet 并在本地授权，一次领取 10,000 测试 pxUSDC。',
        'Use a dedicated EOA with test ETH for gas. If faucetClaimed is false, prepare and authorize faucet locally to receive 10,000 test pxUSDC once.',
      ),
    ],
    [
      t('报价与限价', 'Price the order'),
      'v3_get_quote',
      t(
        '每笔可买卖 1 至 10,000 整份。把 amountMicro 写入 expectedMicro 和 limitMicro 可设置零滑点，买入限制最高支出，卖出限制最低回款。',
        'Request 1 to 10,000 whole shares. Copy amountMicro to expectedMicro and limitMicro for zero slippage. A limit caps buy cost or sets minimum sale proceeds.',
      ),
    ],
    [
      t('确认与签名', 'Review and sign'),
      'v3_prepare_transaction',
      t(
        '将持仓 nonce 填入 expectedNonce。服务只返回未签名调用。用 verifyV3Intent 和 preflightV3 独立核对链、目标合约、费用、限价、参数和期限。所有 V3 调用的 value 必须为 0x0。',
        'Use portfolio nonce as expectedNonce. The API returns unsigned data. Independently verify chain, target, fees, limits, arguments and deadline using verifyV3Intent and preflightV3. All V3 calls require value 0x0.',
      ),
    ],
    [
      t('核对交易', 'Reconcile the receipt'),
      'v3_get_receipt',
      t(
        '仅通过获授权的本地签名器广播。保留哈希、发送人和 inputHash，用 inspectV3Receipt 复核区块与事件。结果未知时不要自动重发。',
        'Only an authorized local signer may broadcast. Save hash, sender and inputHash. Recheck inclusion and events with inspectV3Receipt. Never resubmit an uncertain transaction automatically.',
      ),
    ],
  ]
  return (
    <>
      <section id="workflow">
        <h2>
          <ListOrdered size={21} />
          {t('从发现到成交', 'From discovery to trade')}
        </h2>
        <ol className="v3-steps">
          {steps.map(([title, tool, detail]) => (
            <li key={tool}>
              <div>
                <strong>{title}</strong>
                <a href={marker(tool)}>{tool}</a>
              </div>
              <p>{detail}</p>
            </li>
          ))}
        </ol>
        <details>
          <summary>{t('查看 JavaScript 报价示例', 'View JavaScript quote example')}</summary>
          <p>
            {t(
              '先按上方步骤校验并审阅 v3.mjs。将此示例存为 quote.mjs，用 node quote.mjs 获取报价。示例不会下单。',
              'Verify and review v3.mjs using the steps above. Save this example as quote.mjs. Run node quote.mjs to read a quote without placing an order.',
            )}
          </p>
          <Example
            en={en}
            title="quote.mjs · Node.js"
            code={[
              sdkImport,
              'const api = createV3Client({ origin: ' + JSON.stringify(host) + ' })',
              'const { markets } = await api.markets({ status: "open" })',
              'if (markets.length) {',
              '  const quote = await api.quote({',
              '    marketId: markets[0].marketId, action: "buy",',
              '    side: "YES", shares: 10',
              '  })',
              '  console.log(quote.amountMicro, quote.deadline)',
              '} else {',
              '  console.log("No open markets")',
              '}',
            ].join('\n')}
          />
        </details>
      </section>
      <section id="settlement">
        <h2>
          <Layers3 size={21} />
          {t('结算依据与领取', 'Settlement and claims')}
        </h2>
        <p>
          {t(
            '截止之后，选取从该时刻或之后开始的首根完整一分钟美元 K 线。以下三个交易所的收盘价中位数达到或高于目标价时，YES 胜出，否则 NO 胜出。',
            'Use the first full one-minute USD candle starting at or after the cutoff. YES wins when the median of the three closing prices meets or exceeds the threshold. Otherwise NO wins.',
          )}
        </p>
        <div className="v3-sources">
          {oracleSources.map((name) => (
            <span key={name}>{name}</span>
          ))}
        </div>
        <p>
          {t(
            '依赖单一测试报告者签名。各源最大价差不能超过最低价的 1%。通过 v3_get_oracle 核对来源、时间、签名与中位数。每份命中兑付 1 测试 pxUSDC，未命中兑付 0。',
            'One test reporter signs the prices. The spread cannot exceed 1% of the lowest price. Check sources, time, signature and median with v3_get_oracle. A winning share pays 1 test pxUSDC. A loss pays zero.',
          )}
        </p>
        <p>
          {t(
            '已发现 BTC #1 和 #2 的 Coinbase 历史价格与签发值不同。两项胜负均未改变。',
            'The historical Coinbase close differs from the signed value for BTC #1 and #2. Both outcomes are unchanged.',
          )}{' '}
          <a href={pathPrefix + '/api/v3/recheck/?marketId=1'} target="_blank" rel="noreferrer">
            {t('重查三源', 'Recheck all venues')} ↗
          </a>
        </p>
        <dl>
          {[
            [
              'ready',
              t(
                '收盘 ' +
                  reporterDelay +
                  ' 秒后可提交验证过的 proof，须在截止后 24 小时内完成首笔 settle。',
                'Submit settle with verified proof at least ' +
                  reporterDelay +
                  ' seconds after the candle closes, within 24 hours of the cutoff.',
              ),
            ],
            [
              'shared',
              t(
                '同一资产和截止时间已有锁定价格。传入 proof 为 0x 的 settle。',
                'Use settle with proof 0x to reuse the price already locked for this asset and cutoff.',
              ),
            ],
            [
              'voidable',
              t(
                '24 小时内未锁价，可发起 voidMarket，按每份 0.5 测试 pxUSDC 退还。',
                'After 24 hours with no locked price, voidMarket returns 0.5 test pxUSDC per share at claim.',
              ),
            ],
            [
              'claim',
              t(
                '在 resolved 或 void 后，持仓地址可领取一次。每步都需单独核对与授权。',
                'Once resolved or void, each holder can claim once. Verify and authorize each action separately.',
              ),
            ],
          ].map(([state, label]) => (
            <div key={state}>
              <dt>{state}</dt>
              <dd>{label}</dd>
            </div>
          ))}
        </dl>
      </section>
    </>
  )
}
function Deployment({ en }: Pick<Props, 'en'>) {
  const t = language(en)
  return (
    <section id="deployment">
      <h2>
        <ShieldCheck size={21} />
        {t('核验测试网部署', 'Verify the test deployment')}
      </h2>
      <p>
        Base Vibenet · {publicV3.chainId} ·{' '}
        {t(
          '仅供测试，网络可能重置。请通过可信 RPC 对照发布记录核实地址、报告者和运行时代码哈希。',
          'Test only. The network may reset. Check addresses, reporter and runtime hashes against the release using a trusted RPC.',
        )}
      </p>
      {live ? (
        <dl className="v3-pins">
          {[
            [t('市场合约', 'Market'), publicV3.address],
            [t('代码哈希', 'Market hash'), publicV3.runtimeHash],
            [t('预言机', 'Oracle'), publicV3.oracle],
            [t('预言机哈希', 'Oracle hash'), publicV3.oracleHash],
            [t('报告者', 'Reporter'), publicV3.signer],
            [t('部署区块', 'Block'), String(publicV3.block)],
          ].map(([label, value]) => (
            <div key={label}>
              <dt>{label}</dt>
              <dd>
                <code>{value}</code>
                <CopyValue
                  iconOnly
                  className="ax-icon"
                  text={value}
                  en={en}
                  title={t('复制', 'Copy ') + label}
                />
              </dd>
            </div>
          ))}
        </dl>
      ) : (
        <p className="v3-pending">
          {t(
            'V3 地址尚未发布。请等待部署通过核验后再准备交易。',
            'V3 addresses are pending. Wait for a verified deployment before preparing any transaction.',
          )}
        </p>
      )}
      <div className="ax-doc-links">
        <a href={pathPrefix + prefix}>{t('V3 目录', 'V3 directory')}</a>
        <a href={pathPrefix + '/openapi.json'}>OpenAPI 3.1</a>
        <a href={pathPrefix + '/skill.md'}>SKILL.md</a>
        <a href="#sdk">
          Node.js SDK <ArrowUpRight size={14} />
        </a>
      </div>
    </section>
  )
}
const labels: Record<V3Key, string> = {
  markets:
    '按资产、状态或市场编号发现加密资产预测市场，读取美元门槛、截止时间、YES 与 NO 概率、储备和结果。',
  quote:
    '获取买卖整份合约的测试 pxUSDC 总金额、成交前后概率和报价截止时间。报价不检查持仓，也不会锁定流动性。',
  portfolio: '通过公开地址查询余额、手续费余额、领币状态、持仓和下一个交易序号。无需登录。',
  prepare:
    '预演一次调用，返回未签名交易和 gas 估算。买卖需要方向、市场、份额、金额、限价和序号。faucet 仅需 from 与 action。settle 另需市场编号和预言机证明，claim 与 voidMarket 需市场编号。',
  receipt: '用交易哈希核对发送地址、调用摘要、区块、合约事件、代币流转和结算数据。',
  contract: '读取已发布的 V3 市场合约、预言机、报告者、代码哈希、公共 RPC 和 ABI。',
  recheck:
    '重新读取已结算市场的历史行情，逐源比较签名价格与回查价格，判断按回查值重算是否会改变胜负。链上结果保持不变。',
  oracle: '查询三家交易所的固定行情来源、观测时间与证明状态。来源异常时停止结算，稍后重新读取。',
}
function example(host: string, key: V3Key) {
  const url = host + methodPath(key)
  const sampleHash = live ? releaseReceipts.find((r) => r.action === 'buy')?.hash : undefined
  // The first two markets are short integration rounds. Use an immutable,
  // longer-lived ID in trade examples. The oracle example keeps its first result.
  const marketId = catalogue.reduce(
    (best, row, i) => (row.closesAt > catalogue[best - 1].closesAt ? i + 1 : best),
    1,
  )
  const args = {
    markets: '?status=open',
    quote: '?marketId=' + marketId + '&action=buy&side=YES&shares=10',
    contract: '',
    oracle: '?marketId=1',
    recheck: '?marketId=1',
    receipt: '?hash=' + (sampleHash ?? '${TX_HASH}'),
    portfolio: { from: '${PUBLIC_ADDRESS}', marketId },
    prepare: {
      from: '${PUBLIC_ADDRESS}',
      action: 'buy',
      marketId,
      side: 'YES',
      shares: 10,
      expectedMicro: '${AMOUNT_MICRO}',
      limitMicro: '${AMOUNT_MICRO}',
      expectedNonce: '${NONCE}',
    },
  }[key]
  if (typeof args === 'string') return 'curl -fsS "' + url + args + '"'
  return [
    'curl -fsS "' + url + '" \\',
    '  -H "Content-Type: application/json" \\',
    '  --data-binary @- <<JSON',
    JSON.stringify(args, null, 2),
    'JSON',
  ].join('\n')
}
export function V3Reference({ en, host }: Props) {
  const t = language(en)
  return (
    <>
      <Quickstart en={en} host={host} />
      <SdkSetup en={en} host={host} />
      <Workflow en={en} host={host} />
      <Deployment en={en} />
      {v3Operations.map((op) => (
        <section key={op.key} id={op.name} className="v3-route">
          <h2>{op.name}</h2>
          <div className="ax-doc-path">
            <span className={'ax-verb ' + op.method}>{op.method}</span>
            <code>{op.path}</code>
            <CopyValue
              text={host + op.path}
              en={en}
              iconOnly
              className="ax-icon"
              title={t('复制接口地址', 'Copy API URL')}
            />
          </div>
          <p>{en ? op.description : labels[op.key]}</p>
          <details>
            <summary>{t('查看 cURL 和参数', 'View cURL and parameters')}</summary>
            {op.key !== 'markets' && op.key !== 'contract' && (
              <p>
                {t(
                  '按需替换示例市场编号和环境变量，金额与序号必须取自最新报价和账户。仅传公开地址和交易哈希，切勿上传私钥。',
                  'Replace example IDs and environment variables with current values. Use a fresh quote and nonce. Supply public addresses and hashes only. Never provide wallet secrets.',
                )}
              </p>
            )}
            <Example en={en} title="cURL" code={example(host, op.key)} />
            {Object.keys(op.inputSchema.properties!).length > 0 && (
              <pre tabIndex={0}>{JSON.stringify(op.inputSchema, null, 2)}</pre>
            )}
          </details>
        </section>
      ))}
    </>
  )
}
