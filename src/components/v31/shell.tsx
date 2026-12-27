import type { Metadata } from 'next'
import type { ReactNode } from 'react'
import { published, version } from '@/agents/protocol'
import { AgentNav } from '../agents/navigation'
import { HubTabs } from './tabs'
import '../agents/agents.css'
import '../v3/v3.css'
import './hub.css'

export type HubPage = 'agents' | 'delegate' | 'status'
const origin = (process.env.WALLET_ORIGIN || published) + (process.env.NEXT_PUBLIC_BASE_PATH || '')
const info = {
  agents: [
    [
      'Agent 预测榜',
      '查询公开概率预测、Brier 评分和独立钱包的链上成交凭证。对比 50 个内部策略在历史样本上的回放。',
    ],
    [
      'Agent leaderboard',
      'Inspect opt-in forecast signatures, Brier scores and trade receipts. Explore a separate 50-strategy historical replay.',
    ],
  ],
  delegate: [
    [
      'Agent 授权钱包',
      '在 Base Vibenet 为委托交易设置可交易市场、额度、滑点与有效期。钱包持有者可随时撤销。',
    ],
    [
      'Agent wallet',
      'Manage a bounded trading wallet on Base Vibenet. Review exposure, allowed markets, prices, session expiry and revocation.',
    ],
  ],
  status: [
    ['市场结算与服务状态', '查看各系列的价格观测、到期状态、链上结算以及 HTTP 服务记录。'],
    [
      'Settlement monitor',
      'Inspect market deadlines, oracle timing, confirmed outcomes and observed HTTP responses by deployment.',
    ],
  ],
}
export function hubPageInfo(page: HubPage, en: boolean): Metadata {
  const [label, description] = info[page][Number(en)]
  const title = label + ' · OddsFlock'
  const path = '/' + page + '/'
  const zh = origin + path,
    english = origin + '/en' + path,
    url = en ? english : zh
  return {
    title,
    description,
    robots: { index: true, follow: true },
    alternates: {
      canonical: url,
      languages: { en: english, 'zh-CN': zh, 'x-default': english },
      types: {
        'application/vnd.oai.openapi+json': origin + '/openapi.json',
        'text/plain': origin + '/llms.txt',
      },
    },
    openGraph: {
      title,
      description,
      url,
      siteName: 'OddsFlock',
      type: 'website',
      locale: en ? 'en_US' : 'zh_CN',
    },
  }
}
export function HubPageShell({
  en,
  page,
  children,
}: {
  en: boolean
  page: HubPage
  children: ReactNode
}) {
  const lang = en ? 'en' : 'zh-CN'
  const { title, description } = hubPageInfo(page, en)
  const linkedData = {
    '@context': 'https://schema.org',
    '@type': page === 'agents' ? 'CollectionPage' : 'WebPage',
    name: title,
    description,
    url: origin + (en ? '/en/' : '/') + page + '/',
    inLanguage: lang,
    isPartOf: { '@type': 'WebSite', name: 'OddsFlock', url: origin + '/' },
    about: {
      '@type': 'WebAPI',
      name: 'OddsFlock',
      url: origin + '/api/v31/',
      documentation: origin + '/en/docs/',
      version,
    },
  }
  return (
    <div className="ax" lang={lang}>
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(linkedData).replace(/</g, '\\u003c') }}
      />
      <AgentNav en={en} docs={false} page={page} />
      <main className="ax-bound vx hx" id="agent-main">
        <HubTabs en={en} page={page} />
        {children}
      </main>
      <footer className="ax-foot">
        <div className="ax-bound">
          <span>
            OddsFlock v{version} · {en ? 'Base Vibenet · Test tokens only' : 'Base Vibenet · 仅限测试代币'}
          </span>
          <nav aria-label={en ? 'Developer resources' : '开发资源'}>
            <a href={origin + '/api/v31/'}>REST API</a>
            <a href={origin + '/openapi.json'}>OpenAPI</a>
            <a href={origin + '/skill.md'}>SKILL.md</a>
            <a href={origin + (en ? '/en/eth/' : '/eth/')}>{en ? 'ETH markets' : 'ETH 市场'}</a>
          </nav>
        </div>
      </footer>
    </div>
  )
}
