import type { Metadata } from 'next'
import { published, serviceDescription, version } from '@/agents/protocol'
import { AgentNav } from './navigation'
import { EthMarkets } from './workspace'
import { QuoteLanguage } from './quote-language'
import { Reference } from './reference'
import './agents.css'
import { MarketTerminal, type MarketPage } from '../v3/terminal'
import '../v3/v3.css'

const origin = (process.env.WALLET_ORIGIN || published) + (process.env.NEXT_PUBLIC_BASE_PATH || '')
type Props = { en?: boolean; docs?: boolean; page?: MarketPage | 'eth' }
export function pageInfo({ en, docs, page = 'markets' }: Props): Metadata {
  const labels = {
    positions: ['钱包持仓', 'Portfolio'],
    verify: ['链上交易核验', 'Verify transactions'],
    eth: ['原生测试 ETH 市场', 'Test ETH markets'],
  }
  const title =
    page !== 'markets'
      ? 'OddsFlock · ' + labels[page][en ? 1 : 0]
      : docs
        ? en
          ? 'OddsFlock API reference | MCP tools and agent SDK'
          : 'OddsFlock 接入文档 · MCP 工具与预测市场 API'
        : en
          ? 'OddsFlock | Prediction Markets for AI Agents · MCP & REST API'
          : 'OddsFlock · AI Agent 预测市场 | MCP 与 REST API'
  const description = en
    ? docs
      ? 'Query live testnet markets and quotes, replay trades and verify unsigned orders. MCP and REST reference with runnable requests and a local Python and TypeScript clients.'
      : serviceDescription
    : docs
      ? 'AI Agent 如何通过 MCP 或 REST 读取链上市场、模拟策略、获取报价并核对未签名订单。包含使用示例、结算规则及 Python 和 TypeScript 客户端。'
      : '面向 AI Agent 的链上预测市场。通过 MCP、REST API、Python 或 TypeScript 查询 YES / NO 概率、回放策略和准备非托管订单。用测试 pxUSDC 预测八种加密资产的美元价格，公开查询免密钥。支持原生测试 ETH 市场与链上凭证核验。'
  const path = docs ? 'docs/' : page === 'markets' ? '' : page + '/'
  const zh = origin + '/' + path,
    eng = origin + '/en/' + path
  const url = en ? eng : zh
  return {
    title,
    description,
    robots: { index: page !== 'positions', follow: true },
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
      siteName: 'OddsFlock',
      title,
      description,
      url,
      locale: en ? 'en_US' : 'zh_CN',
      alternateLocale: en ? 'zh_CN' : 'en_US',
    },
    twitter: { card: 'summary', title, description },
  }
}
export function AgentEntry({ en = false, docs = false, page = 'markets' }: Props) {
  const { title, description } = pageInfo({ en, docs, page })
  const locale = en ? 'en' : 'zh-CN'
  const url = origin + (en ? '/en/' : '/') + (docs ? 'docs/' : page === 'markets' ? '' : page + '/')
  const schema = {
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        '@id': origin + '/#website',
        url: origin + '/',
        name: 'OddsFlock',
        inLanguage: ['zh-CN', 'en'],
      },
      {
        '@type': 'WebAPI',
        '@id': origin + '/#api',
        name: 'OddsFlock prediction market API',
        description: serviceDescription,
        url: origin + (page === 'eth' ? '/api/v1/' : '/api/v3/'),
        documentation: origin + '/en/docs/',
        termsOfService: origin + '/en/docs/#safety',
        isAccessibleForFree: true,
        version,
        provider: { '@type': 'Organization', name: 'OddsFlock', url: origin + '/' },
      },
      {
        '@type': 'WebAPI',
        '@id': origin + '/#directory',
        name: 'OddsFlock agent and settlement directory',
        description:
          'Published market series, opt-in signed probability forecasts, testnet settlement status and anonymous HTTP counts.',
        url: origin + '/api/v31/',
        documentation: origin + '/en/docs/#series',
        isAccessibleForFree: true,
        version,
        provider: { '@type': 'Organization', name: 'OddsFlock', url: origin + '/' },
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
      <QuoteLanguage>
        <AgentNav en={en} docs={docs} page={page} />
        <main id="agent-main" className="ax-bound">
          {docs ? (
            <Reference en={en} origin={origin} />
          ) : page === 'eth' ? (
            <EthMarkets en={en} origin={origin} />
          ) : (
            <MarketTerminal en={en} origin={origin} page={page} />
          )}
        </main>
      </QuoteLanguage>
      <footer className="ax-foot">
        <div className="ax-bound">
          <span>
            OddsFlock <b>v{version}</b> ·{' '}
            {en
              ? 'Base Vibenet · Test pxUSDC & ETH only'
              : 'Base Vibenet 测试网 · 仅限测试 pxUSDC 与 ETH'}
          </span>
          <nav aria-label={en ? 'Machine-readable resources' : '机器可读资源'}>
            {page !== 'eth' && (
              <a href={(process.env.NEXT_PUBLIC_BASE_PATH || '') + (en ? '/en/eth/' : '/eth/')}>
                {en ? 'ETH markets' : 'ETH 市场'}
              </a>
            )}
            {[
              '/openapi.json',
              '/skill.md',
              '/llms.txt',
              '/.well-known/api-catalog',
              '/evidence/v31.json',
            ].map((path, i) => (
              <a
                key={path}
                href={(process.env.NEXT_PUBLIC_BASE_PATH || '') + path}
                target="_blank"
                rel="noreferrer"
              >
                {['OpenAPI', 'SKILL.md', 'llms.txt', 'API Catalog', en ? 'Evidence' : '验收记录'][i]}
              </a>
            ))}
          </nav>
        </div>
      </footer>
    </div>
  )
}
