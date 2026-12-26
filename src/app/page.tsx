'use client'
import { useState, useEffect } from 'react'
import { useSearchParams, useRouter } from 'next/navigation'
import {
  Bookmark,
  Clock3,
  Flame,
  Landmark,
  Trophy,
  Bitcoin,
  Cpu,
  Bot,
  Clapperboard,
  ChartSpline,
  Globe2,
  LayoutGrid,
  List,
  X,
  ChevronsDown,
  Plus,
  ChevronUp,
} from 'lucide-react'
import { categories, type Category, status, type Market } from '@domain/model'
import { useX } from '@/components/exchange'
import { Demo, Empty, Picker, searchFor } from '@/components/common'
import { Info } from '@/components/header'
import { MarketCard } from '@/components/market-card'
import { Button } from '@/components/ui/button'
import { base, cn } from '@/lib/utils'
import Link from 'next/link'
const icons = {
  hot: Flame,
  new: Clock3,
  politics: Landmark,
  sports: Trophy,
  crypto: Bitcoin,
  tech: Cpu,
  ai: Bot,
  entertainment: Clapperboard,
  economy: ChartSpline,
  world: Globe2,
}
export default function Home() {
  const { data, now, t, label } = useX(),
    params = useSearchParams(),
    router = useRouter()
  const q = params.get('q') || '',
    requested = params.get('cat') || 'hot'
  const cat = Object.hasOwn(icons, requested) ? requested : 'hot'
  const sort = params.get('sort') || (cat === 'new' ? 'new' : 'hot')
  const saved = params.get('saved') === '1',
    isList = params.get('view') === 'list'
  const [info, setInfo] = useState(false),
    [limit, more] = useState(20),
    [top, showTop] = useState(false)
  const names: Record<string, string> = {
    hot: t('热门', 'Trending'),
    new: t('最新', 'New'),
    ...Object.fromEntries(Object.entries(categories).map(([key, p]) => [key, label(p)])),
  }
  const sorting: Record<string, string> = {
    hot: t('按热度', 'Trending'),
    volume: t('交易量', 'Volume'),
    new: t('最新发布', 'Newest'),
    ending: t('即将截止', 'Closing soon'),
  }
  const change = (obj: Record<string, string>) => {
    // Read the live URL so rapid filter and layout changes cannot overwrite one another.
    const next = new URLSearchParams(window.location.search)
    for (const [key, val] of Object.entries(obj)) {
      if (val) next.set(key, val)
      else next.delete(key)
    }
    more(20)
    window.history.replaceState(null, '', window.location.pathname + (next.size ? '?' + next : ''))
  }
  const weight = (m: Market) =>
    sort === 'volume'
      ? m.volume
      : sort === 'ending'
        ? -m.ends
        : sort === 'new'
          ? m.created
          : m.heat + Math.min(50, Math.log1p(m.volume) * 0.1)
  const items = searchFor(data.markets, q)
    .filter(
      (m) =>
        (['hot', 'new'].includes(cat) || m.category === (cat as Category)) &&
        (!saved || data.me.favorites.includes(m.id)),
    )
    .sort(
      (a, b) =>
        Number(status(b, now) === 'open') - Number(status(a, now) === 'open') || weight(b) - weight(a),
    )
  useEffect(() => {
    const onScroll = () => showTop(window.scrollY > 700)
    window.addEventListener('scroll', onScroll)
    return () => window.removeEventListener('scroll', onScroll)
  }, [])
  const title = q
    ? t('搜索结果', 'Search results')
    : saved
      ? t('我的收藏', 'Bookmarks')
      : cat === 'hot'
        ? t('热门市场', 'Trending markets')
        : cat === 'new'
          ? t('最新市场', 'New markets')
          : names[cat] + t('市场', ' markets')
  return (
    <>
      <div className="category-line">
        <nav className="categories noscroll" aria-label={t('市场分类', 'Categories')}>
          {Object.entries(icons).map(([key, Icon]) => (
            <button
              key={key}
              aria-pressed={cat === key}
              className={cat === key ? 'current' : ''}
              onClick={(e) => {
                change({ cat: key === 'hot' ? '' : key, q: '', sort: '', saved: '' })
                e.currentTarget.scrollIntoView({ block: 'nearest', inline: 'nearest' })
              }}
            >
              <Icon size={17} strokeWidth={1.9} />
              {names[key]}
            </button>
          ))}
        </nav>
        <Demo onClick={() => setInfo(true)} />
      </div>
      <div className="market-tools">
        <div className="headline">
          <h1>{title}</h1>
          <span className="count">{items.length}</span>
        </div>
        <div className="tool-group">
          <button
            className={cn('control bookmarks', saved && 'chosen')}
            aria-label={t('我的收藏', 'Bookmarks')}
            aria-pressed={saved}
            onClick={() => change({ saved: saved ? '' : '1' })}
          >
            <Bookmark size={16} fill={saved ? 'currentColor' : 'none'} />
            <span>{t('收藏', 'Saved')}</span>
          </button>
          <Picker
            icon
            value={Object.hasOwn(sorting, sort) ? sort : 'hot'}
            items={sorting}
            select={(sort) => change({ sort })}
          />
          <div className="switch-layout">
            <button
              className={!isList ? 'current' : ''}
              aria-pressed={!isList}
              aria-label={t('网格视图', 'Grid view')}
              onClick={() => change({ view: '' })}
            >
              <LayoutGrid size={17} />
            </button>
            <button
              aria-pressed={isList}
              className={isList ? 'current' : ''}
              aria-label={t('列表视图', 'List view')}
              onClick={() => change({ view: 'list' })}
            >
              <List size={19} />
            </button>
          </div>
        </div>
      </div>
      {q && (
        <button className="query" onClick={() => change({ q: '' })}>
          {q}
          <X size={15} />
        </button>
      )}
      {items.length ? (
        <section className={cn('market-grid', isList && 'as-list')}>
          {items.slice(0, limit).map((m) => (
            <MarketCard m={m} key={m.id} />
          ))}
        </section>
      ) : (
        <Empty
          title={
            saved
              ? t('当前分类还没有收藏', 'No saved markets here')
              : t('没有匹配的市场', 'No matching markets')
          }
        >
          <Button variant="outline" onClick={() => router.replace('/')}>
            {t('查看全部市场', 'Explore all markets')}
          </Button>
        </Empty>
      )}
      {items.length > limit && (
        <div className="mt-8 text-center">
          <Button variant="outline" onClick={() => more((v) => v + 20)}>
            <ChevronsDown />
            {t('加载更多', 'Load more')}
          </Button>
        </div>
      )}
      {top && (
        <button
          aria-label={t('返回顶部', 'Back to top')}
          className="back-top"
          onClick={() => window.scrollTo({ top: 0, behavior: 'smooth' })}
        >
          <ChevronUp size={20} />
        </button>
      )}
      <footer className="site-end">
        <span>
          PredictX ·{' '}
          {t(
            '虚拟积分模拟交易，所有数据均为演示',
            'Simulation with virtual credits · All data is illustrative',
          )}
        </span>
        <a href={base + '/credits.txt'} target="_blank" rel="noreferrer">
          {t('素材署名', 'Credits')}
        </a>
        {data.admin && (
          <Link href="/admin/">
            <Plus size={15} />
            {t('管理市场', 'Manage markets')}
          </Link>
        )}
      </footer>
      <Info open={info} close={() => setInfo(false)} />
    </>
  )
}
