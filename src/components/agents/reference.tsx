'use client'
import { useState } from 'react'
import {
  ArrowDownToLine,
  BookOpenText,
  Check,
  LoaderCircle,
  Play,
  ShieldCheck,
  Terminal,
} from 'lucide-react'
import { apiRoot, mcpPath, operations, repository, type Operation } from '@/agents/protocol'
import { vibenet } from '@/eth/deployment'
import { config, inspect } from './channel'
import {
  callTool,
  Code,
  CopyValue,
  language,
  navigate,
  pathPrefix,
  useEndpoint,
  type PageProps,
} from './common'

const examples = {
  markets: { status: 'open' },
  quote: { marketId: 1, action: 'buy', side: 'YES', shares: 100 },
  simulate: {
    orders: [
      { action: 'buy', side: 'YES', shares: 100 },
      { action: 'sell', side: 'YES', shares: 40 },
    ],
  },
  portfolio: { from: '0x0000000000000000000000000000000000000001', marketId: 1 },
  prepare: {
    action: 'buy',
    from: '0x0000000000000000000000000000000000000001',
    marketId: 1,
    side: 'YES',
    shares: 100,
    expectedWei: '50124999218760',
    limitWei: '50124999218760',
    expectedNonce: '0',
  },
  receipt: { hash: vibenet.rounds[0] },
  contract: {},
}
const chinese: Record<Operation, string> = {
  markets:
    '默认列出每个指标的最新一轮。按状态或关键词筛选，传 marketId 可查看历史轮次。返回价格、储备、截止时间、结算规则及区块来源。',
  quote: '按合约计算买入或卖出的总金额、成交前后概率和有效期。报价不锁定流动性，也不检查账户余额或持仓。',
  portfolio:
    '传入公开地址，查询钱包原生 ETH 余额、订单序号与各轮持仓。历史持仓请指定 marketId。已领取的份额只保留为历史记录。',
  simulate:
    '在一个独立的 50 / 50 初始池，依次回放 1 至 24 笔买卖。返回逐笔净成本、持仓与两种结算盈亏，不影响链上市场。',
  prepare:
    '只返回预演过的未签名交易。买卖需提供下方所有示例字段。claim、claimLiquidity 和 settleRound 需指定 from、action 与 marketId。openRound 需同时声明 kind 和 confirmSeedWei，需支付 0.01 测试 ETH。示例地址、价格与序号必须替换成你的实时数据。',
  receipt:
    '核对已经打包的测试网交易、调用参数与合约事件。比对钱包、inputHash 和区块，再独立确认。未知回执不代表失败，不要自动重发。',
  contract: '读取固定的测试网络、合约、运行时代码哈希、RPC 和 ABI，供独立校验。',
}
function requestExample(origin: string, key: Operation) {
  const op = operations.find((o) => o.key === key)!
  const input = examples[key]
  const url = origin + op.path
  if (op.method === 'GET') {
    const query = new URLSearchParams(Object.entries(input).map(([k, v]) => [k, String(v)])).toString()
    return 'curl -fsS "' + url + (query ? '?' + query : '') + '"'
  }
  return [
    'curl -fsS "' + url + '" \\',
    '  -H "Content-Type: application/json" \\',
    "  -d '" + JSON.stringify(input) + "'",
  ].join('\n')
}
function Example({ code, en, title }: { code: string; en: boolean; title: string }) {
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
export function Reference({ en, origin }: PageProps) {
  const host = useEndpoint(origin)
  const t = language(en)
  const [running, setRunning] = useState(false)
  const [message, report] = useState<{ ok: boolean; value: string }>()
  async function check() {
    if (running) return
    const c = new AbortController(),
      timer = setTimeout(() => c.abort(), 12000)
    setRunning(true)
    report(undefined)
    try {
      const names = await inspect(host, c.signal)
      const paper = await callTool('simulate', examples.simulate, c.signal)
      if (paper.mode !== 'simulation') throw Error('API')
      report({
        ok: true,
        value: names.length + t(' 个 MCP 工具，模拟请求成功', ' MCP tools · replay passed'),
      })
    } catch {
      report({ ok: false, value: t('检查失败，请重试', 'Check failed. Retry.') })
    } finally {
      clearTimeout(timer)
      setRunning(false)
    }
  }
  return (
    <div className="ax-docs">
      <aside>
        <nav aria-label={t('本页目录', 'On this page')}>
          <h2>
            <BookOpenText size={17} />
            {t('接入文档', 'API docs')}
          </h2>
          <a href="#connect">MCP</a>
          <a href="#workflow">{t('下单流程', 'Order flow')}</a>
          <h3>REST API</h3>
          {operations.map((op) => (
            <a key={op.name} href={'#' + op.name}>
              <span className={'ax-verb ' + op.method}>{op.method}</span>
              {op.name}
            </a>
          ))}
          <h3>{t('参考', 'Reference')}</h3>
          <a href="#safety">{t('安全与错误处理', 'Safety and errors')}</a>
          <a target="_blank" rel="noreferrer" href={pathPrefix + '/openapi.json'}>
            <ArrowDownToLine size={15} />
            OpenAPI 3.1
          </a>
          <a target="_blank" rel="noreferrer" href={pathPrefix + '/skill.md'}>
            <Terminal size={15} />
            SKILL.md
          </a>
        </nav>
      </aside>
      <article>
        <div id="connect" className="ax-title">
          <h1>{t('AI Agent 接入指南', 'Agent quickstart')}</h1>
          <span>{t('测试网', 'Testnet')}</span>
        </div>
        <p>
          {t(
            '通过免密钥的 MCP 工具或 REST API 查询预测市场，测试买卖策略。使用 Base Vibenet 原生测试 ETH。签名与广播在你授权的钱包内完成。',
            'Query prediction markets and replay trades with keyless MCP tools or REST. Only native test ETH on Base Vibenet is supported. Only a separately authorized wallet can sign and broadcast.',
          )}
        </p>
        <div className="ax-doc-actions">
          <button className="ax-primary" disabled={running} onClick={check}>
            {running ? <LoaderCircle size={16} className="ax-spin" /> : <Play size={15} />}
            {t('检查接口', 'Check APIs')}
          </button>
          <CopyValue
            text={host + mcpPath}
            className="ax-secondary"
            en={en}
            title={t('复制 MCP 地址', 'Copy MCP URL')}
          />
          <a href={navigate(en)}>{t('查看市场', 'View markets')}</a>
        </div>
        <div role="status">
          {message && (
            <span className={message.ok ? 'ax-ok' : 'ax-bad'}>
              {message.ok && <Check size={16} />}
              {message.value}
            </span>
          )}
        </div>
        <h2>MCP · Streamable HTTP</h2>
        <p>
          {t(
            '将以下配置合并到支持远程 MCP 的客户端。支持 2026-07-28 的 server/discover 和 2025 版 initialize，提供 7 个只读工具。浏览器可通过 WebMCP 使用相同工具。',
            'Merge the entry into a client that supports remote MCP. The server supports 2026-07-28 server/discover and 2025 initialize. Compatible browsers expose the same seven read-only tools through WebMCP.',
          )}
        </p>
        <Example en={en} code={config(host)} title="mcp.json" />
        <h2 id="workflow">{t('从发现到结算', 'From discovery to settlement')}</h2>
        <ol>
          {[
            t(
              '列出交易中的市场，选择返回的 marketId，检查结算规则与 closesAt。指标由测试网活动决定，地址数并不等于独立用户数。',
              'List open markets. Choose a returned marketId and check its rules and closesAt. Metrics are gameable. One person may control multiple addresses.',
            ),
            t(
              '用 simulate_strategy 计算两种结算结果。每份命中兑付 0.000001 测试 ETH，未命中为零。金额以 wei 十进制字符串表示，transaction.value 使用十六进制。5,000 个基点表示 50%。',
              'Use simulate_strategy to compare both settlements. A win pays 0.000001 test ETH per share. A loss pays zero. Amounts use decimal wei strings except the hexadecimal transaction.value. 5,000 basis points means 50%.',
            ),
            t(
              '用 get_portfolio 检查原生 ETH 余额与合约订单序号。在官方 Base Vibenet 水龙头获取无现金价值的测试 ETH，预留网络费用。',
              'Read native ETH balance and order nonce with get_portfolio. Use the official Vibenet faucet for valueless test ETH. Keep a separate gas reserve.',
            ),
            t(
              '用 get_quote 获取最新 amountWei，连同账户 nonce、下单方向、份额和限价提交给 prepare_transaction。买入给最高支出，卖出给最低回款。零滑点可令 limitWei 等于 expectedWei。',
              'Pass the latest amountWei, account nonce, side, shares and limit to prepare_transaction. Buy uses maximum cost and sell uses minimum proceeds. Set limitWei = expectedWei for zero tolerance.',
            ),
            t(
              '检查 estimate.valuePlusFeeWei 和命中时的 winNetBeforeClaimWei。它们使用限价和本笔预估执行费，未含领取与潜在 L1 费用。小额订单即使命中也可能亏损。',
              'Check estimate.valuePlusFeeWei and winNetBeforeClaimWei. These use your limit and estimated execution gas, before later claims and possible L1 data charges. Small winning orders may still lose money.',
            ),
            t(
              '在签名器独立核对链、合约、付款额、调用参数、限价、有效期与费用。买入发送 limitWei 并退回差额。注入新一轮流动性需 0.01 测试 ETH。其他调用转入额为零。授权后本地签名和广播并保存交易哈希、发送地址与 inputHash。',
              'Verify chain, contract, payment, call, limit, deadline and gas. Buy sends limitWei and refunds any surplus. openRound deposits 0.01 test ETH. Other actions carry zero value. Sign under policy, then save the transaction hash, sender and inputHash.',
            ),
            t(
              '用 get_receipt 核对每笔成交。截止后，任意地址可发起 settleRound，再由持仓地址 claim。上一轮结算后可用 openRound 启动同类新市场。',
              'Check each receipt. After close, any address can settleRound. Holders may then claim. Once resolved, openRound starts the next market for the same metric.',
            ),
          ].map((s) => (
            <li key={s}>{s}</li>
          ))}
        </ol>
        <div className="ax-doc-links">
          <a href={repository + '/tree/main/packages/agent-client'} rel="noreferrer" target="_blank">
            TypeScript SDK
          </a>
          <a href={pathPrefix + apiRoot}>API manifest</a>
          <a href={pathPrefix + '/llms-full.txt'}>llms-full.txt</a>
        </div>
        {operations.map((op) => (
          <section key={op.key} id={op.name}>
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
            <p>{en ? op.description : chinese[op.key]}</p>
            {en && op.key === 'prepare' && (
              <p>
                Replace all example values with your own address, current market, quote and order nonce.
              </p>
            )}
            {['quote', 'portfolio'].includes(op.key) && (
              <p>
                {t(
                  '请替换为有效的市场 ID 与实际查询参数。',
                  'Use a current market ID and your own query parameters.',
                )}
              </p>
            )}
            <Example code={requestExample(host, op.key)} en={en} title="cURL" />
            {Object.keys(op.inputSchema.properties!).length > 0 && (
              <details>
                <summary>{t('输入参数与校验规则', 'Parameters and validation')}</summary>
                <pre>{JSON.stringify(op.inputSchema, null, 2)}</pre>
              </details>
            )}
          </section>
        ))}
        <section id="safety">
          <h2>
            <ShieldCheck size={21} />
            {t('安全与错误处理', 'Safety and errors')}
          </h2>
          <p>
            Base Vibenet · 84538453 · <code>{vibenet.address}</code>
          </p>
          <p>
            {t(
              '不要上传私钥、助记词、签名或已签名交易。所有可写调用都需要外部授权，接口没有代理签名或代付权限。不可将测试网数据用于真实资金决策。',
              'Never send keys, seed phrases, signatures or signed transactions. Every write requires external authorization. This API has no custody or gas sponsorship. Do not base real-money decisions on these test metrics.',
            )}
          </p>
          <dl>
            {[
              [
                '400 / 422',
                t(
                  '检查参数、精度与上限。每单 1 到 10,000 整份，滑点不得超过 5%。',
                  'Validate types and limits. Use 1–10,000 whole shares and at most 5% slippage.',
                ),
              ],
              [
                '404',
                t(
                  '回执未找到时保留待确认状态，勿直接重发。',
                  'A missing receipt remains pending. Do not rebroadcast automatically.',
                ),
              ],
              [
                '409',
                t(
                  '状态已变化。重新查询持仓、序号与报价后再决定。',
                  'Reconcile position, order nonce and prices before a new attempt.',
                ),
              ],
              [
                '503',
                t(
                  '停止签名，按 Retry-After 重试读取。',
                  'Stop signing. Retry the read after Retry-After.',
                ),
              ],
            ].map(([code, description]) => (
              <div key={code}>
                <dt>{code}</dt>
                <dd>{description}</dd>
              </div>
            ))}
          </dl>
        </section>
      </article>
    </div>
  )
}
