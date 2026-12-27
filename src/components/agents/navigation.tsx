'use client'
import { WalletButton } from '../wallet'
import { useEffect, useState } from 'react'
import { BookOpen, CandlestickChart, Files, WalletCards, Globe, Moon, Sun, Workflow } from 'lucide-react'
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
    for (const [i, tool] of tools.entries()) {
      // Browser agents and the interface use the exact same public, credential-free operations.
      const execute = async (args: unknown) => callTool(operations[i].key, args, controller.signal)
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
}: {
  en: boolean
  docs: boolean
  view?: 'trade' | 'receipts' | 'portfolio'
}) {
  const t = language(en)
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
  const menu = [
    {
      url: navigate(en),
      title: t('预测市场', 'Markets'),
      Icon: CandlestickChart,
      current: !docs && !view,
    },
    { url: navigate(en, true), title: t('API 文档', 'API docs'), Icon: BookOpen, current: docs },
    {
      url: pathPrefix + '/web3/?lang=' + (en ? 'en' : 'zh'),
      title: t('链上交易', 'Trading'),
      Icon: Workflow,
      current: view === 'trade',
    },
    {
      url: pathPrefix + '/web3/receipts/?lang=' + (en ? 'en' : 'zh'),
      title: t('交易核验', 'Receipts'),
      Icon: Files,
      current: view === 'receipts',
    },
    {
      url: pathPrefix + '/portfolio/?lang=' + (en ? 'en' : 'zh'),
      title: t('持仓', 'Portfolio'),
      Icon: WalletCards,
      current: view === 'portfolio',
    },
  ]
  return (
    <header className="ax-head">
      <a className="ax-skip" href="#agent-main">
        {t('跳到主要内容', 'Skip to content')}
      </a>
      <div className="ax-bound ax-navrow">
        <a className="wordmark" href={navigate(en)} aria-label="PredictX">
          <img src={pathPrefix + '/mark.svg'} width="34" height="34" alt="" />
          Predict<span>X</span>
        </a>
        <nav aria-label={t('主菜单', 'Main')} className="ax-menu">
          {menu.map(({ url, title, Icon, current }) => (
            <a
              key={url}
              aria-current={current ? 'page' : undefined}
              href={url}
              onClick={() => remember('px-lang', en ? 'en' : 'zh')}
            >
              <Icon size={19} />
              {title}
            </a>
          ))}
        </nav>
        <div className="ax-prefs">
          <a
            className="ax-language"
            href={view ? '?lang=' + (en ? 'zh' : 'en') : navigate(!en, docs)}
            hrefLang={en ? 'zh-CN' : 'en'}
            aria-label={en ? '中文 · 切换成中文' : 'EN · Switch to English'}
            onClick={() => remember('px-lang', en ? 'zh' : 'en')}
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
