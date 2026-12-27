import type { Metadata } from 'next'
import { published } from '@/agents/protocol'
import { evidencePath, labPath } from '@/v32/model'
import { AgentNav } from '../agents/navigation'
import { LabConsole } from './console'
import '../agents/agents.css'
import '../v3/v3.css'
import './console.css'

const base = process.env.NEXT_PUBLIC_BASE_PATH || ''
const origin = (process.env.WALLET_ORIGIN || published) + base

export function labMetadata(en: boolean): Metadata {
  const title = (en ? 'Five-minute test console' : '5 分钟测试控制台') + ' · PredictX'
  const description = en
    ? 'Review test trades, BTC and ETH settlements, rollover receipts and collateral on Base Vibenet. Inspect the independent local load test separately.'
    : '逐轮核对 Base Vibenet 上的 BTC、ETH 测试成交、结算、续期和资金差额，并查看独立的本地压力测试结果。'
  const zh = origin + '/testing/'
  const english = origin + '/en/testing/'
  const url = en ? english : zh
  return {
    title,
    description,
    robots: { index: true, follow: true },
    alternates: {
      canonical: url,
      languages: { en: english, 'zh-CN': zh, 'x-default': english },
      types: { 'application/json': origin + labPath },
    },
    openGraph: {
      title,
      description,
      url,
      siteName: 'PredictX',
      type: 'website',
      locale: en ? 'en_US' : 'zh_CN',
    },
  }
}

export function LabPage({ en }: { en: boolean }) {
  return (
    <div className="ax" lang={en ? 'en' : 'zh-CN'}>
      <AgentNav en={en} docs={false} page="testing" />
      <main className="ax-bound vx lab" id="agent-main">
        <LabConsole en={en} />
      </main>
      <footer className="ax-foot">
        <div className="ax-bound">
          <span>PredictX v3.2 · {en ? 'Test environment only' : '仅限测试环境'}</span>
          <nav aria-label={en ? 'Developer resources' : '开发资源'}>
            <a href={base + labPath}>{en ? 'Status API' : '状态 API'}</a>
            <a href={base + evidencePath}>{en ? 'Release archive' : '已发布的归档'} · JSON</a>
            <a href={base + (en ? '/en/docs/' : '/docs/')}>{en ? 'API docs' : '接入文档'}</a>
          </nav>
        </div>
      </footer>
    </div>
  )
}
