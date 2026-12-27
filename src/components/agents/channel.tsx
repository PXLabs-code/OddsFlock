'use client'
import { useEffect, useRef, useState } from 'react'
import { CircleAlert, CircleCheck, FileJson2, LoaderCircle, Play, Terminal, Unplug } from 'lucide-react'
import { hubOps } from '@/v31/protocol'
import { v3Operations } from '@/v3/protocol'
import { seriesPath } from '@/v31/series/registry'
import { version, isRecord, mcpPath, mcpVersion, operations } from '@/agents/protocol'
import { Code, CopyValue, language, navigate, useEndpoint, type PageProps } from './common'

export function config(host: string) {
  return JSON.stringify({ mcpServers: { oddsflock: { type: 'http', url: host + mcpPath } } }, null, 2)
}
export async function inspect(host: string, signal: AbortSignal) {
  const call = async (method: string, id: number) => {
    const r = await fetch(host + mcpPath, {
      method: 'POST',
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal,
      headers: {
        'content-type': 'application/json',
        Accept: 'application/json, text/event-stream',
        'MCP-Protocol-Version': mcpVersion,
        'Mcp-Method': method,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: {
          _meta: {
            'io.modelcontextprotocol/protocolVersion': mcpVersion,
            'io.modelcontextprotocol/clientCapabilities': {},
            'io.modelcontextprotocol/clientInfo': { name: 'oddsflock-web', version },
          },
        },
      }),
    })
    const parsed = await r.json()
    if (!r.ok || parsed?.id !== id || parsed?.jsonrpc !== '2.0' || !isRecord(parsed.result))
      throw Error('MCP')
    return parsed.result
  }
  const server = await call('server/discover', 1)
  if (!Array.isArray(server.supportedVersions) || !server.supportedVersions.includes(mcpVersion))
    throw Error('Protocol')
  const { tools } = await call('tools/list', 2)
  if (
    !Array.isArray(tools) ||
    ![...v3Operations, ...hubOps, ...operations].every((op) => tools.some((t) => t.name === op.name))
  )
    throw Error('Tools')
  return tools.map((t) => String(t.name))
}
function requestTimer() {
  const start = performance.now()
  return () => Math.round(performance.now() - start)
}
export function pythonBook(slug = 'v3') {
  return [
    'from oddsflock import OddsFlock',
    '',
    'api = OddsFlock()',
    'series = ' + JSON.stringify(slug),
    'book = api.markets(series, status="open")',
    'for row in book["markets"]:',
    '    print(row["marketId"], row["question"])',
  ].join('\n')
}
export function Channel({ en, origin, slug }: PageProps & { slug?: string }) {
  const t = language(en)
  const host = useEndpoint(origin)
  const [tab, select] = useState(0)
  const [result, report] = useState<{ ok: boolean; text: string }>()
  const [loading, wait] = useState(false)
  const trigger = useRef<AbortController>(null)
  useEffect(() => () => trigger.current?.abort(), [])
  const guide = navigate(en, true) + (slug ? '?series=' + slug : '')
  const markets = host + seriesPath(slug ?? 'v3') + 'markets/'
  const urls = [host + mcpPath, markets, markets, markets]
  const snippets = [
    config(host),
    [
      'curl --fail --silent \\',
      '  --header "Accept: application/json" \\',
      '  "' + urls[1] + '?status=open"',
    ].join('\n'),
    [
      'const url = "' + urls[2] + '"',
      'const res = await fetch(url)',
      'if (!res.ok) throw Error("Unavailable")',
      'const { markets } = await res.json()',
      'console.table(markets)',
    ].join('\n'),
    pythonBook(slug),
  ]
  async function test() {
    if (trigger.current) return
    const controller = new AbortController()
    trigger.current = controller
    const timeout = setTimeout(() => controller.abort(), 12000)
    wait(true)
    report(undefined)
    const elapsed = requestTimer()
    try {
      let status = ''
      if (tab === 0) {
        const names = await inspect(host, controller.signal)
        status = names.length + t(' 个工具可用', ' tools available')
      } else {
        const response = await fetch(urls[tab] + (tab === 1 || tab === 3 ? '?status=open' : ''), {
          signal: controller.signal,
          credentials: 'omit',
          redirect: 'error',
        })
        const data = await response.json()
        if (!response.ok || !Array.isArray(data.markets)) throw Error('API')
        status = data.markets.length + t(' 个市场', ' markets')
      }
      report({ ok: true, text: status + ' · ' + elapsed() + ' ms' })
    } catch {
      report({ ok: false, text: t('连接失败，请重试', 'Connection failed. Retry.') })
    } finally {
      clearTimeout(timeout)
      trigger.current = null
      wait(false)
    }
  }
  return (
    <section className="ax-pane ax-channel" id="connect-agent" aria-labelledby="connect-label">
      <div className="ax-section-title">
        <h2 id="connect-label">
          <Terminal size={20} strokeWidth={2.4} />
          {t('接入 Agent', 'Connect agent')}
        </h2>
        <a href={guide}>{t('接入文档', 'Quickstart')}</a>
      </div>
      <div className="ax-codebox">
        <div className="ax-code-head">
          <div role="group" aria-label={t('连接方式', 'Integration method')}>
            {['MCP', 'REST API', 'TypeScript', 'Python'].map((label, i) => (
              <button
                key={label}
                onClick={() => {
                  if (!loading) {
                    select(i)
                    report(undefined)
                  }
                }}
                disabled={loading}
                aria-pressed={tab === i}
              >
                {label}
              </button>
            ))}
          </div>
          <CopyValue
            className="ax-icon"
            en={en}
            iconOnly
            title={t('复制代码', 'Copy code')}
            text={snippets[tab]}
          />
        </div>
        <pre tabIndex={0} aria-label={['MCP JSON', 'cURL', 'TypeScript', 'Python'][tab]}>
          <Code text={snippets[tab]} />
        </pre>
        <div className="ax-code-caption">
          <span>
            <FileJson2 size={14} />
            {['mcp.json', 'shell', 'example.ts', 'example.py'][tab]}
          </span>
          <span>
            {tab === 0 ? (
              'Streamable HTTP'
            ) : tab === 3 ? (
              <a className="vx-python" href={guide + '#series'}>
                {t('获取 Python SDK', 'Get Python SDK')}
              </a>
            ) : (
              'HTTPS · JSON'
            )}
          </span>
        </div>
      </div>
      <div className="ax-connection">
        <CopyValue
          className="ax-primary"
          title={tab === 0 ? t('复制 MCP 地址', 'Copy MCP URL') : t('复制接口地址', 'Copy API URL')}
          en={en}
          text={urls[tab] + (tab === 1 || tab === 3 ? '?status=open' : '')}
        />
        <button type="button" className="ax-secondary" disabled={loading} onClick={test}>
          {loading ? <LoaderCircle className="ax-spin" size={15} /> : <Play size={15} />}
          {t('测试连接', 'Test connection')}
        </button>
      </div>
      <div className="ax-channel-note" aria-live="polite">
        {result ? (
          <span className={result.ok ? 'ax-ok' : 'ax-bad'}>
            {result.ok ? <CircleCheck size={14} /> : <CircleAlert size={14} />}
            {result.text}
          </span>
        ) : (
          <span>
            <Unplug size={14} />
            {t('免 API 密钥 · 无需钱包即可读取', 'Keyless reads · No wallet required')}
          </span>
        )}
      </div>
    </section>
  )
}
