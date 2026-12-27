import type { Metadata } from 'next'
import { published, repository, serviceDescription, version } from '@/agents/protocol'
import { AgentNav } from './navigation'
import { Workspace } from './workspace'
import { Reference } from './reference'
import './agents.css'

const origin = (process.env.WALLET_ORIGIN || published) + (process.env.NEXT_PUBLIC_BASE_PATH || '')
type Props = { en?: boolean; docs?: boolean }
export function pageInfo({ en, docs }: Props): Metadata {
  const title = docs
    ? en
      ? 'PredictX API reference | MCP tools and agent SDK'
      : 'PredictX 接入文档 · MCP 工具与预测市场 API'
    : en
      ? 'PredictX | Prediction Markets for AI Agents · MCP & REST API'
      : 'PredictX · AI Agent 预测市场 | MCP 与 REST API'
  const description = en
    ? docs
      ? 'Query live testnet markets and quotes, replay trades and verify unsigned orders. MCP and REST reference with runnable requests and a local TypeScript client.'
      : serviceDescription
    : docs
      ? 'AI Agent 如何通过 MCP 或 REST 读取链上市场、模拟策略、获取报价并核对未签名订单。包含使用示例、结算规则与 TypeScript 客户端。'
      : '面向 AI Agent 的链上预测市场。通过 MCP、REST API 或 TypeScript 查询 YES / NO 概率、回放策略和准备非托管订单。使用原生测试 ETH 买卖和结算，公开查询无需密钥。'
  const zh = origin + (docs ? '/docs/' : '/'),
    eng = origin + (docs ? '/en/docs/' : '/en/')
  const url = en ? eng : zh
  return {
    title,
    description,
    robots: { index: true, follow: true },
    alternates: {
      canonical: url,
      languages: { 'zh-CN': zh, en: eng, 'x-default': eng },
      types: {
        'application/vnd.oai.openapi+json': origin + '/openapi.json',
        'text/plain': origin + '/llms.txt',
        'application/linkset+json': origin + '/.well-known/api-catalog',
      },
    },
    openGraph: {
      type: 'website',
      siteName: 'PredictX',
      title,
      description,
      url,
      locale: en ? 'en_US' : 'zh_CN',
      alternateLocale: en ? 'zh_CN' : 'en_US',
    },
    twitter: { card: 'summary', title, description },
  }
}
export function AgentEntry({ en = false, docs = false }: Props) {
  const { title, description } = pageInfo({ en, docs })
  const locale = en ? 'en' : 'zh-CN'
  const url = origin + (en ? '/en/' : '/') + (docs ? 'docs/' : '')
  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': origin + '/#website',
        url: origin + '/',
        name: 'PredictX',
        inLanguage: ['zh-CN', 'en'],
        sameAs: repository,
      },
      {
        '@type': 'WebAPI',
        '@id': origin + '/#api',
        name: 'PredictX prediction market API',
        description: serviceDescription,
        url: origin + '/api/v1/',
        documentation: origin + '/en/docs/',
        termsOfService: origin + '/en/docs/#safety',
        isAccessibleForFree: true,
        version,
        provider: { '@type': 'Organization', name: 'PredictX', url: origin + '/' },
      },
      {
        '@type': docs ? 'TechArticle' : 'WebPage',
        name: title,
        description,
        url,
        inLanguage: locale,
        about: { '@id': origin + '/#api' },
        isPartOf: { '@id': origin + '/#website' },
      },
    ],
  }
  return (
    <div className="ax" lang={locale}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(schema).replace(/</g, '\\u003c') }}
      />
      <AgentNav en={en} docs={docs} />
      <main id="agent-main" className="ax-bound">
        {docs ? <Reference en={en} origin={origin} /> : <Workspace en={en} origin={origin} />}
      </main>
      <footer className="ax-foot">
        <div className="ax-bound">
          <span>
            PredictX <b>v{version}</b> ·{' '}
            {en ? 'Base Vibenet · Test ETH only' : 'Base Vibenet 开发网 · 仅限测试 ETH'}
          </span>
          <nav aria-label={en ? 'Machine-readable resources' : '机器可读资源'}>
            {['/openapi.json', '/skill.md', '/llms.txt', '/.well-known/api-catalog', repository].map(
              (path, i) => (
                <a
                  key={path}
                  href={i === 4 ? repository : (process.env.NEXT_PUBLIC_BASE_PATH || '') + path}
                  target="_blank"
                  rel="noreferrer"
                >
                  {['OpenAPI', 'SKILL.md', 'llms.txt', 'API Catalog', 'GitHub'][i]}
                </a>
              ),
            )}
          </nav>
        </div>
      </footer>
    </div>
  )
}
