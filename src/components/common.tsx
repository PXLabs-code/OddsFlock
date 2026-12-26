'use client'
import { type ReactNode } from 'react'
import { Bookmark, Inbox, ArrowDownWideNarrow, Check, ChevronDown, X, FlaskConical } from 'lucide-react'
import { useX } from './exchange'
import { Dialog, DialogContent, DialogTitle, DialogDescription } from './ui/dialog'
import * as Menu from '@radix-ui/react-dropdown-menu'
import { type Market, type Pair, type Side, status, seedFor, categories } from '@domain/model'
import { picture, marketPath, cn } from '@/lib/utils'
import Link from 'next/link'
export function Avatar({ name, size = 34, own = false }: { name: string; size?: number; own?: boolean }) {
  const hue = seedFor(name) % 360
  return (
    <span
      aria-hidden
      className="avatar"
      style={{
        width: size,
        height: size,
        fontSize: size * 0.42,
        backgroundColor: own ? '#ccdcff' : 'hsl(' + hue + ' 63% 90%)',
        color: 'hsl(' + hue + ' 54% 25%)',
      }}
    >
      {own ? (
        <svg viewBox="0 0 40 40" width="100%" height="100%">
          <circle cx="25" cy="13" r="8" fill="#ffb770" />
          <path d="M-4 32 10 9 26 29 41 20V42H0Z" fill="#5a8bff" />
          <path d="M0 41 32 14 48 28V41" fill="#223996" />
          <path d="M-4 26 36 42H-4" fill="#0a65e9" />
        </svg>
      ) : (
        name.slice(0, 1).toUpperCase()
      )}
    </span>
  )
}
export function Thumb({ m, size = 48 }: { m: Market; size?: number }) {
  return (
    <span
      className={
        'thumb ' +
        m.image
          .split('.')[0]
          .slice(0, 18)
          .replace(/[^a-z0-9-]/g, '')
      }
      style={{ width: size, height: size }}
    >
      <img
        alt=""
        src={picture(m.image)}
        onError={(e) => {
          e.currentTarget.src = picture('markets.jpg')
        }}
      />
    </span>
  )
}
export function Save({ m }: { m: Market }) {
  const { data, execute, busy, t } = useX(),
    on = data.me.favorites.includes(m.id)
  const name = on ? t('取消收藏', 'Remove bookmark') : t('收藏市场', 'Bookmark market')
  return (
    <button
      type="button"
      disabled={busy}
      className={cn('save icon-btn', on && 'saved')}
      title={name}
      aria-label={name}
      aria-pressed={on}
      onClick={(e) => {
        e.stopPropagation()
        void execute({ type: 'favorite', market: m.id })
      }}
    >
      <Bookmark size={19} fill={on ? 'currentColor' : 'none'} />
    </button>
  )
}
export function Demo({ onClick }: { onClick: () => void }) {
  const { t } = useX()
  return (
    <button type="button" className="demo" onClick={onClick}>
      <FlaskConical size={15} />
      {t('模拟交易', 'Demo trading')}
    </button>
  )
}
export function Modal({
  open,
  close,
  title,
  desc,
  children,
  wide = false,
}: {
  open: boolean
  close: () => void
  title: string
  desc?: string
  children: ReactNode
  wide?: boolean
}) {
  const { t } = useX()
  return (
    <Dialog
      open={open}
      onOpenChange={(v) => {
        if (!v) close()
      }}
    >
      <DialogContent showCloseButton={false} className={cn('modal', wide && 'modal-wide')}>
        <div className="row">
          <DialogTitle className="text-xl leading-7 font-bold">{title}</DialogTitle>
          <button className="icon-btn" onClick={close} aria-label={t('关闭', 'Close')}>
            <X size={19} />
          </button>
        </div>
        <DialogDescription className={desc ? 'muted text-sm' : 'sr-only'}>
          {desc || title}
        </DialogDescription>
        {children}
      </DialogContent>
    </Dialog>
  )
}
export function Empty({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <div className="empty">
      <Inbox size={34} strokeWidth={1.4} />
      <p>{title}</p>
      {children}
    </div>
  )
}
export const statusText: Record<string, Pair> = {
  open: ['交易中', 'Open'],
  closed: ['待结算', 'Closed'],
  paused: ['已暂停', 'Paused'],
  settled: ['已结算', 'Resolved'],
}
export function StateBadge({ m }: { m: Market }) {
  const { label, now } = useX(),
    s = status(m, now)
  return <span className={'state ' + s}>{label(statusText[s])}</span>
}
export function MarketLink({
  m,
  option,
  side,
  sell = false,
}: {
  m: Market
  option?: number
  side?: Side
  sell?: boolean
}) {
  const { label } = useX()
  return (
    <Link className="market-link" href={marketPath(m, option, side, sell)}>
      <Thumb m={m} size={36} />
      <span>
        {label(m.title)}
        {option !== undefined && m.outcomes.length > 1 && <small>{label(m.outcomes[option].name)}</small>}
      </span>
    </Link>
  )
}
export function Picker({
  value,
  items,
  select,
  icon = false,
}: {
  value: string
  items: Record<string, string>
  select: (k: string) => void
  icon?: boolean
}) {
  return (
    <Menu.Root modal={false}>
      <Menu.Trigger className="control">
        {icon && <ArrowDownWideNarrow size={16} />} {items[value]} <ChevronDown size={15} />
      </Menu.Trigger>
      <Menu.Portal>
        <Menu.Content className="dropdown" align="end" sideOffset={7}>
          {Object.entries(items).map(([k, v]) => (
            <Menu.Item key={k} className="menuitem" onSelect={() => select(k)}>
              {v}
              {k === value && <Check size={16} className="blue ml-auto" />}
            </Menu.Item>
          ))}
        </Menu.Content>
      </Menu.Portal>
    </Menu.Root>
  )
}
export function Tabs({
  items,
  active,
  onChange,
  pills = false,
}: {
  items: Record<string, string>
  active: string
  onChange: (key: string) => void
  pills?: boolean
}) {
  return (
    <div className={pills ? 'pills' : 'tabs noscroll'}>
      {Object.entries(items).map(([k, v]) => (
        <button
          key={k}
          className={k === active ? 'active' : ''}
          aria-pressed={k === active}
          onClick={() => onChange(k)}
        >
          {v}
        </button>
      ))}
    </div>
  )
}
export const searchFor = (markets: Market[], q: string) =>
  markets.filter((m) =>
    [...m.title, ...categories[m.category], m.id, ...m.outcomes.flatMap((o) => o.name)]
      .join(' ')
      .toLowerCase()
      .includes(q.trim().toLowerCase()),
  )

// Allow Chinese headlines to break at word boundaries without splitting units like 万美元.
const phrases =
  /(比特币|本季度|突破|美联储|下次|会议|降息|发布|支持率|特朗普|达到|本赛季|欧冠|冠军|市值|万亿美元|万美元|美元|下一次|星舰|试飞|入轨|以太坊|月底前|总冠军|属于|球队|苹果|首款|折叠屏|黄金|每盎司|首位|富豪|国际|交易|季度|太阳能|半程|马拉松|人工智能|联邦|政府|下一届|微软|英伟达|票房|世界|公司|真人|参与|上市|半决赛|澳网|全国|新一代|上下文|窗口|大模型)/
export function Headline({ text }: { text: string }) {
  return (
    <>
      {text.split(phrases).map((part, i) =>
        i % 2 ? (
          <em className="phrase" key={i}>
            {part}
          </em>
        ) : (
          part
        ),
      )}
    </>
  )
}
