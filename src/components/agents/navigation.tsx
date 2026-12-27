'use client'
import { useWallet, WalletButton } from '../wallet'
import { useContext, useEffect, useState } from 'react'
import { LanguagePreview } from './quote-language'
import {
  Activity,
  Radar,
  BookOpen,
  CandlestickChart,
  Files,
  WalletCards,
  Globe,
  Moon,
  Sun,
  Workflow,
} from 'lucide-react'
import { v3Operations, v3Tools, parseV3 } from '@/v3/protocol'
import { apiV3 } from '@/v3/checkout'
import { createHubClient, type DirectoryKey } from '../../../packages/agent-client/v3'
import { hubOps, hubTools, splitSeries } from '@/v31/protocol'
import { seriesBySlug } from '@/v31/series/registry'
import { operations, tools } from '@/agents/protocol'
import { callTool, language, navigate, pathPrefix } from './common'

type Registry = {
  registerTool(
    tool: {
      name: string
      description: string
      inputSchema: object
      execute: (args: unknown) => Promise<unknown>
    },
    options: { signal: AbortSignal },
  ): void | Promise<void>
}
function usePageTools() {
  useEffect(() => {
    const context = (document as Document & { modelContext?: Registry }).modelContext
    if (typeof context?.registerTool !== 'function') return
    const controller = new AbortController()
    for (const [i, tool] of [...v3Tools, ...hubTools, ...tools].entries()) {
      // Browser agents and the interface use the exact same public, credential-free operations.
      const execute = async (args: unknown) => {
        if (i >= v3Tools.length + hubTools.length)
          return callTool(operations[i - v3Tools.length - hubTools.length].key, args, controller.signal)
        if (i >= v3Tools.length) {
          return createHubClient({ origin: window.location.origin }).call(
            hubOps[i - v3Tools.length].key as DirectoryKey,
            args,
            controller.signal,
          )
        }
        const { key } = v3Operations[i]
        const selected = splitSeries(args)
        const input = parseV3(key, selected.args)
        const client = apiV3(selected.series?.net)
        return (client[key] as (input: unknown) => Promise<unknown>)(input)
      }
      try {
        void Promise.resolve(
          context.registerTool({ ...tool, execute }, { signal: controller.signal }),
        ).catch(() => {})
      } catch {}
    }
    return () => controller.abort()
  }, [])
}
export function AgentNav({
  en,
  docs,
  view,
  page = 'markets',
}: {
  en: boolean
  docs: boolean
  page?: 'markets' | 'verify' | 'positions' | 'eth' | 'agents' | 'delegate' | 'status'
  view?: 'trade' | 'receipts' | 'portfolio'
}) {
  const t = language(en)
  const { blocked } = useWallet()
  const preview = useContext(LanguagePreview)
  const [dark, theme] = useState(false)
  usePageTools()
  useEffect(() => {
    document.documentElement.lang = en ? 'en' : 'zh-CN'
    let active = true
    const sync = () => {
      if (!active) return
      try {
        const next = localStorage.getItem('px-theme') === 'dark'
        document.documentElement.classList.toggle('dark', next)
        theme(next)
      } catch {}
    }
    queueMicrotask(sync)
    window.addEventListener('storage', sync)
    return () => {
      active = false
      window.removeEventListener('storage', sync)
    }
  }, [en])
  const remember = (key: string, value: string) => {
    try {
      localStorage.setItem(key, value)
    } catch {}
  }
  const menu =
    view || page === 'eth'
      ? [
          {
            url: navigate(en),
            title: t('预测市场', 'Markets'),
            Icon: CandlestickChart,
            current: false,
          },
          {
            url: navigate(en) + 'eth/',
            title: t('ETH 市场', 'ETH markets'),
            Icon: BookOpen,
            current: page === 'eth',
          },
          {
            url: pathPrefix + '/web3/?lang=' + (en ? 'en' : 'zh'),
            title: blocked ? t('滑点试算', 'Slippage') : t('链上交易', 'Trading'),
            Icon: Workflow,
            current: view === 'trade',
          },
          {
            url: pathPrefix + '/web3/receipts/?lang=' + (en ? 'en' : 'zh'),
            title: t('交易核验', 'Receipts'),
            Icon: Files,
            current: view === 'receipts',
          },
          blocked
            ? {
                url: navigate(en, true),
                title: t('接入文档', 'API docs'),
                Icon: BookOpen,
                current: false,
              }
            : {
                url: pathPrefix + '/portfolio/?lang=' + (en ? 'en' : 'zh'),
                title: t('持仓', 'Portfolio'),
                Icon: WalletCards,
                current: view === 'portfolio',
              },
        ]
      : [
          {
            url: navigate(en),
            title: t('预测市场', 'Markets'),
            Icon: CandlestickChart,
            current: !docs && page === 'markets',
          },
          {
            url: navigate(en) + 'agents/',
            title: t('Agent 榜', 'Agents'),
            Icon: Radar,
            current: page === 'agents' || page === 'delegate' || (!blocked && page === 'status'),
          },
          blocked
            ? {
                url: navigate(en) + 'status/',
                title: t('结算状态', 'Status'),
                Icon: Activity,
                current: page === 'status',
              }
            : {
                url: navigate(en) + 'positions/',
                title: t('我的持仓', 'Portfolio'),
                Icon: WalletCards,
                current: page === 'positions',
              },
          {
            url: navigate(en) + 'verify/',
            title: t('交易核验', 'Verify'),
            Icon: Files,
            current: page === 'verify',
          },
          { url: navigate(en, true), title: t('接入文档', 'API docs'), Icon: BookOpen, current: docs },
        ]
  return (
    <header className="ax-head">
      <a className="ax-skip" href="#agent-main">
        {t('跳到主要内容', 'Skip to content')}
      </a>
      <div className="ax-bound ax-navrow">
        <a className="wordmark" href={navigate(en)} aria-label="OddsFlock">
          <img src={pathPrefix + '/mark.svg'} width="34" height="34" alt="" />
          Odds<span>Flock</span>
        </a>
        <nav aria-label={t('主菜单', 'Main')} className="ax-menu">
          {menu.map(({ url, title, Icon, current }) => (
            <a
              key={url}
              aria-current={current ? 'page' : undefined}
              href={url}
              onClick={(event) => {
                remember('px-lang', en ? 'en' : 'zh')
                const toDocs = url === navigate(en, true)
                if (!view && page !== 'eth' && (blocked || !toDocs)) {
                  const params = new URLSearchParams(window.location.search)
                  const selected = params.getAll('series')
                  const slug =
                    selected.length === 1
                      ? seriesBySlug(selected[0])?.slug
                      : !selected.length && toDocs && !docs && page === 'markets'
                        ? 'v3'
                        : undefined
                  event.currentTarget.search = slug ? '?series=' + slug : ''
                }
              }}
            >
              <Icon size={19} />
              {title}
            </a>
          ))}
        </nav>
        <div className="ax-prefs">
          <a
            className="ax-language"
            href={
              view
                ? '?lang=' + (en ? 'zh' : 'en')
                : navigate(!en, docs) + (page === 'markets' ? '' : page + '/')
            }
            hrefLang={en ? 'zh-CN' : 'en'}
            aria-label={en ? '中文 · 切换成中文' : 'EN · Switch to English'}
            onClick={(event) => {
              remember('px-lang', en ? 'zh' : 'en')
              if (!view) {
                event.currentTarget.search = window.location.search
                const section = docs && document.getElementById(window.location.hash.slice(1))
                event.currentTarget.hash =
                  section && section.closest('.v3-docs article')
                    ? window.location.hash
                    : blocked
                      ? (preview?.current ?? '')
                      : ''
              } else if (
                blocked &&
                !event.ctrlKey &&
                !event.metaKey &&
                !event.shiftKey &&
                !event.altKey
              ) {
                // Legacy pages use one route for both languages. Keep the
                // visible quote, slippage or receipt in the current tab.
                event.preventDefault()
                const url = new URL(window.location.href)
                url.searchParams.set('lang', en ? 'zh' : 'en')
                window.history.replaceState(null, '', url)
                window.dispatchEvent(new Event('px:language'))
              }
            }}
          >
            <Globe size={17} />
            {en ? '中文' : 'EN'}
          </a>
          <button
            type="button"
            className="ax-icon"
            aria-label={
              dark
                ? t('切换浅色模式', 'Switch to light theme')
                : t('切换深色模式', 'Switch to dark theme')
            }
            onClick={() => {
              remember('px-theme', dark ? 'light' : 'dark')
              document.documentElement.classList.toggle('dark', !dark)
              theme(!dark)
            }}
          >
            {dark ? <Sun size={18} /> : <Moon size={18} />}
          </button>
          <WalletButton />
        </div>
      </div>
    </header>
  )
}
