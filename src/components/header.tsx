'use client'
import { useEffect, useRef, useState } from 'react'
import Link from 'next/link'
import { usePathname, useRouter } from 'next/navigation'
import { toast } from 'sonner'
import * as Menu from '@radix-ui/react-dropdown-menu'
import {
  Bell,
  ChevronDown,
  Wallet,
  Search,
  X,
  Globe,
  Moon,
  Sun,
  BriefcaseBusiness,
  ChartNoAxesCombined,
  Trophy,
  UserRoundPlus,
  LogIn,
  LogOut,
  Settings2,
  FlaskConical,
  CircleHelp,
  CheckCheck,
  Coins,
  Hexagon,
  WalletCards,
  ReceiptText,
  ChevronRight,
} from 'lucide-react'
import { useX } from './exchange'
import { Avatar, Empty, Modal, Thumb, searchFor } from './common'
import { Button } from './ui/button'
import { base, cash, cn, date, marketPath } from '@/lib/utils'
import { quote } from '@domain/model'
import { remote } from '@/lib/gateway'
import { useWallet, WalletButton } from './wallet'
import { short } from '@/web3/client'
type Popup = 'login' | 'register' | 'notice' | 'demo' | 'language' | null
function GlobalSearch() {
  const [text, set] = useState(''),
    [open, show] = useState(false),
    [active, focus] = useState(-1)
  const input = useRef<HTMLInputElement>(null)
  const box = useRef<HTMLDivElement>(null)
  const { data, t, label, now } = useX(),
    router = useRouter()
  const results = searchFor(data.markets, text)
    .sort((a, b) => b.heat - a.heat)
    .slice(0, 6)
  const close = () => {
    show(false)
    focus(-1)
    input.current?.blur()
  }
  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      if (
        e.key === '/' &&
        !(e.target as Element).closest('input,textarea,[contenteditable],[role=dialog]')
      ) {
        e.preventDefault()
        show(true)
        requestAnimationFrame(() => input.current?.focus())
      } else if (e.key === 'Escape') close()
    }
    const out = (e: PointerEvent) => {
      if (!box.current?.contains(e.target as Node)) close()
    }
    document.addEventListener('keydown', key)
    document.addEventListener('pointerdown', out)
    return () => {
      document.removeEventListener('keydown', key)
      document.removeEventListener('pointerdown', out)
    }
  }, [])
  function go(path: string) {
    close()
    set('')
    router.push(path)
  }
  return (
    <div ref={box} className={cn('global-search', open && 'searching')}>
      <button
        className="mobile-search icon-btn"
        aria-label={t('搜索', 'Search')}
        onClick={() => {
          show(true)
          requestAnimationFrame(() => input.current?.focus())
        }}
      >
        <Search />
      </button>
      <div className="search-input">
        <Search size={19} />
        <input
          ref={input}
          value={text}
          aria-label={t('搜索市场', 'Search markets')}
          placeholder={t('搜索市场或事件', 'Search markets or events')}
          onFocus={() => show(true)}
          onChange={(e) => {
            set(e.target.value)
            focus(-1)
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
              e.preventDefault()
              focus(Math.max(-1, Math.min(active + (e.key === 'ArrowDown' ? 1 : -1), results.length - 1)))
            }
            if (e.key === 'Enter')
              go(
                active >= 0 && results[active]
                  ? marketPath(results[active])
                  : '/?q=' + encodeURIComponent(text.trim()),
              )
          }}
        />
        {open ? (
          <button
            className="icon-btn"
            aria-label={t('关闭', 'Close')}
            onClick={() => {
              set('')
              close()
            }}
          >
            <X size={17} />
          </button>
        ) : (
          <kbd>/</kbd>
        )}
      </div>
      {open && (
        <div className="search-results dropdown">
          <div className="menu-label">
            {text ? t('搜索结果', 'Results') : t('热门搜索', 'Trending searches')}
          </div>
          {results.length === 0 ? (
            <Empty title={t('没有找到相关市场', 'No matching markets')} />
          ) : (
            results.map((m, i) => (
              <button
                key={m.id}
                className={cn('menuitem', active === i && 'marked')}
                onClick={() => go(marketPath(m))}
              >
                <Thumb m={m} size={33} />
                <span>{label(m.title)}</span>
                <b className="ml-auto">{quote(m, 0, now)}%</b>
              </button>
            ))
          )}
          {text && (
            <button
              className="menuitem blue"
              onClick={() => go('/?q=' + encodeURIComponent(text.trim()))}
            >
              {t('查看全部结果', 'See all results')}
            </button>
          )}
        </div>
      )}
    </div>
  )
}
export function Header() {
  const { unavailable } = useX()
  // Keep the chain view independent from the demo ledger and its permissions.
  return unavailable ? <Web3Header /> : <DemoHeader />
}

function Web3Header() {
  const { t, lang, dark, toggleLang, toggleTheme } = useX()
  const proof = usePathname().startsWith('/web3/receipts')
  const links = [
    ['/', t('模拟市场', 'Markets'), ChartNoAxesCombined, false],
    ['/rankings/', t('排行榜', 'Ranks'), Trophy, false],
    ['/portfolio/', t('投资组合', 'Portfolio'), BriefcaseBusiness, false],
    ['/web3/', 'Web3', Hexagon, !proof],
    ['/web3/receipts/', t('测试回执', 'Receipts'), ReceiptText, proof],
  ] as const
  return (
    <header className="topbar chain-header">
      <div className="wrap head">
        <Link href="/" className="wordmark" aria-label="PredictX">
          <img src={base + '/mark.svg'} width={36} height={36} alt="" />
          Predict<span>X</span>
        </Link>
        <nav className="nav">
          {links.map(([href, title, Icon, selected]) => (
            <Link
              href={href}
              key={href}
              prefetch={false}
              className={selected ? 'selected' : ''}
              aria-current={selected ? 'page' : undefined}
            >
              <Icon size={20} />
              {title}
            </Link>
          ))}
        </nav>
        <div className="account">
          <WalletButton className="top-wallet" />
          <button
            className="icon-btn"
            aria-label={t('Switch to English', '切换成中文')}
            onClick={toggleLang}
            title={lang === 'zh' ? 'English' : '简体中文'}
          >
            <Globe size={18} />
          </button>
          <button
            className="icon-btn"
            aria-label={dark ? t('切换浅色模式', 'Light mode') : t('切换深色模式', 'Dark mode')}
            onClick={toggleTheme}
          >
            {dark ? <Sun size={19} /> : <Moon size={18} />}
          </button>
        </div>
      </div>
    </header>
  )
}

function DemoHeader() {
  const { data, t, lang, label, toggleLang, toggleTheme, dark, hidden, auth, execute, busy } = useX(),
    path = usePathname(),
    router = useRouter()
  const [modal, open] = useState<Popup>(null)
  const { session, show: openWallet } = useWallet()
  const { me, guest, admin } = data
  const notices = data.entries
    .filter((e) => e.user === me.id)
    .reverse()
    .slice(0, 25)
  const unread = me.seen === 0 || notices.some((e) => e.time > me.seen)
  const nav = [
    { url: '/', name: t('市场', 'Markets'), icon: ChartNoAxesCombined },
    { url: '/rankings/', name: t('排行榜', 'Leaderboard'), icon: Trophy },
    { url: '/portfolio/', name: t('投资组合', 'Portfolio'), icon: BriefcaseBusiness },
    { url: '/web3/', name: 'Web3', icon: Hexagon },
  ]
  const reg = modal === 'register'
  const dismiss = () => open(null)
  const toAuth = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    const f = new FormData(e.currentTarget)
    if (
      await auth(
        String(f.get('email')),
        String(f.get('password')),
        reg ? String(f.get('name')) : undefined,
      )
    ) {
      dismiss()
      toast.success(
        reg
          ? t('账户已创建，10,000 积分已到账', 'Account created with 10,000 credits')
          : t('登录成功', 'Signed in'),
      )
      if (path.startsWith('/admin')) router.push('/')
    }
  }
  return (
    <>
      <header className="topbar">
        <div className="wrap head">
          <Link href="/" className="wordmark" aria-label="PredictX">
            <img src={base + '/mark.svg'} width={36} height={36} alt="" />
            Predict<span>X</span>
          </Link>
          <button onClick={() => open('demo')} className="demo-mobile">
            {t('模拟', 'Demo')}
          </button>
          <GlobalSearch />
          <nav className="nav">
            {nav.map((n) => (
              <Link
                href={n.url}
                key={n.url}
                className={
                  (
                    n.url === '/'
                      ? path === '/' || path.startsWith('/market')
                      : path.startsWith(n.url.slice(0, -1))
                  )
                    ? 'selected'
                    : ''
                }
              >
                <n.icon size={20} />
                {n.name}
              </Link>
            ))}
          </nav>
          <div className="account">
            <Link
              href="/portfolio/"
              className="balance"
              title={
                hidden
                  ? t('在投资组合中显示金额', 'Show figures in Portfolio')
                  : t('可用模拟积分', 'Available demo credits')
              }
            >
              <Wallet size={18} />
              {hidden ? '••••••' : cash(me.balance)}
            </Link>
            {guest && !session && (
              <div className="sign-in-links">
                <button onClick={() => open('login')}>{t('登录', 'Log in')}</button>
                <span>/</span>
                <button onClick={() => open('register')}>{t('注册', 'Sign up')}</button>
              </div>
            )}
            <WalletButton className="top-wallet" />
            <button
              className="icon-btn lang-btn"
              aria-label={t('Switch to English', '切换成中文')}
              title={t('English', '中文')}
              onClick={toggleLang}
            >
              <Globe size={19} />
            </button>
            <button
              className="icon-btn bell"
              aria-label={t('消息通知', 'Notifications')}
              onClick={() => open('notice')}
            >
              <Bell size={20} />
              {unread && <i />}
            </button>
            <Menu.Root modal={false}>
              <Menu.Trigger className="account-btn" aria-label={t('账户菜单', 'Account menu')}>
                <Avatar name={me.name} own />
                <ChevronDown size={15} />
              </Menu.Trigger>
              <Menu.Portal>
                <Menu.Content align="end" sideOffset={12} className="dropdown profile">
                  <div className="profile-head">
                    <Avatar name={me.name} size={42} own />
                    <div>
                      <b>{me.name}</b>
                      <p>
                        {guest ? t('演示账户', 'Demo account') : t('个人账户', 'Personal account')} ·{' '}
                        {hidden ? '••••••' : cash(me.balance)}
                      </p>
                    </div>
                  </div>
                  {guest ? (
                    <>
                      <Menu.Item className="menuitem" onSelect={() => open('login')}>
                        <LogIn />
                        {t('登录', 'Sign in')}
                      </Menu.Item>
                      <Menu.Item className="menuitem blue" onSelect={() => open('register')}>
                        <UserRoundPlus />
                        {t('注册', 'Create account')}
                      </Menu.Item>
                    </>
                  ) : (
                    <Menu.Item
                      className="menuitem"
                      onSelect={async () => {
                        if (await auth()) {
                          toast.success(t('已退出登录', 'Signed out'))
                          router.push('/')
                        }
                      }}
                    >
                      <LogOut />
                      {t('退出登录', 'Sign out')}
                    </Menu.Item>
                  )}
                  <Menu.Separator />
                  <Menu.Item className="menuitem blue" onSelect={() => openWallet(undefined, !!session)}>
                    <WalletCards />
                    {session ? short(session.address) : t('钱包登录', 'Connect wallet')}
                  </Menu.Item>
                  <Menu.Item className="menuitem" onSelect={() => router.push('/web3/')}>
                    <Hexagon />
                    {t('链上测试市场', 'On-chain markets')}
                  </Menu.Item>
                  <Menu.Item className="menuitem" onSelect={toggleLang}>
                    <Globe />
                    {lang === 'zh' ? 'English' : '简体中文'}
                  </Menu.Item>
                  <Menu.Item className="menuitem" onSelect={toggleTheme}>
                    {dark ? <Sun /> : <Moon />}
                    {dark ? t('切换浅色模式', 'Light mode') : t('切换深色模式', 'Dark mode')}
                  </Menu.Item>
                  <Menu.Item className="menuitem" onSelect={() => open('demo')}>
                    <CircleHelp />
                    {t('模拟交易说明', 'How it works')}
                  </Menu.Item>
                  {admin && (
                    <>
                      <Menu.Separator />
                      <Menu.Item className="menuitem" onSelect={() => router.push('/admin/')}>
                        <Settings2 />
                        {t('管理后台', 'Admin console')}
                        <ChevronRight className="ml-auto" />
                      </Menu.Item>
                    </>
                  )}
                </Menu.Content>
              </Menu.Portal>
            </Menu.Root>
          </div>
        </div>
      </header>
      <Modal
        open={modal === 'login' || reg}
        title={reg ? t('创建账户', 'Create account') : t('登录 PredictX', 'Sign in to PredictX')}
        close={dismiss}
        desc={
          remote
            ? t('使用 Supabase 账户，交易仅使用虚拟积分。', 'Supabase account · Simulation only.')
            : t(
                '本地演示账户只保存在此浏览器，请使用测试邮箱和独立密码。',
                'Local accounts stay in this browser. Use a test email and a unique password.',
              )
        }
      >
        <form className="stack" onSubmit={toAuth}>
          <button
            type="button"
            className="wallet-choice"
            onClick={() => {
              dismiss()
              openWallet(undefined, !!session)
            }}
          >
            <WalletCards size={20} />
            {t('使用 Web3 钱包登录', 'Sign in with a Web3 wallet')} <ChevronRight size={17} />
          </button>
          {reg && (
            <label>
              {t('昵称', 'Nickname')}
              <input className="field" name="name" maxLength={24} required autoComplete="nickname" />
            </label>
          )}
          <label>
            {t('邮箱', 'Email')}
            <input type="email" className="field" name="email" required autoComplete="email" />
          </label>
          <label>
            {t('密码', 'Password')}
            <input
              type="password"
              className="field"
              minLength={8}
              maxLength={128}
              name="password"
              required
              autoComplete={reg ? 'new-password' : 'current-password'}
              placeholder={t('至少 8 位', 'At least 8 characters')}
            />
          </label>
          {reg && (
            <p className="helper">
              {t(
                '新账户获得 10,000 积分。演示持仓不会转入新账户。',
                'Start with 10,000 credits. Demo holdings do not transfer.',
              )}
            </p>
          )}
          <Button disabled={busy} size="lg">
            {reg ? t('注册', 'Sign up') : t('登录', 'Sign in')}
          </Button>
          <button type="button" className="blue text-sm" onClick={() => open(reg ? 'login' : 'register')}>
            {reg
              ? t('已有账户？登录', 'Already registered? Sign in')
              : t('没有账户？注册', 'New here? Sign up')}
          </button>
        </form>
      </Modal>
      <Modal open={modal === 'notice'} title={t('消息通知', 'Notifications')} close={dismiss}>
        {unread && (
          <button
            className="blue flex items-center gap-2 text-sm"
            disabled={busy}
            onClick={() => execute({ type: 'seen' })}
          >
            <CheckCheck size={17} />
            {t('全部已读', 'Mark all as read')}
          </button>
        )}
        <div className="notifications">
          {notices.map((e) => {
            const m = data.markets.find((x) => x.id === e.market)!
            return (
              <Link
                key={e.id}
                className="notice"
                href={marketPath(m, e.option, e.side)}
                onClick={dismiss}
              >
                <Thumb m={m} size={38} />
                <div>
                  <b>
                    {e.type === 'settle'
                      ? t('已结算', 'Settled')
                      : e.type === 'buy'
                        ? t('已买入', 'Bought')
                        : t('已卖出', 'Sold')}{' '}
                    {e.side} · {hidden ? '••••' : cash(e.amount)}
                  </b>
                  <p>{label(m.title)}</p>
                  <small>{date(e.time, lang, true)}</small>
                </div>
              </Link>
            )
          })}
          <div className="notice">
            <Coins className="blue shrink-0" />
            <div>
              <b>{t('初始积分已到账', 'Starting balance credited')}</b>
              <p>
                {t(
                  '你已获得 10,000 虚拟积分，可用于模拟交易。',
                  'You received 10,000 credits for simulated trading.',
                )}
              </p>
            </div>
          </div>
        </div>
      </Modal>
      <Info open={modal === 'demo'} close={dismiss} />
    </>
  )
}
export function Info({ open, close }: { open: boolean; close: () => void }) {
  const { t } = useX()
  return (
    <Modal open={open} close={close} title={t('模拟交易说明', 'Demo trading')}>
      <div className="info-strip">
        <FlaskConical size={19} />
        {t('演示数据 · 无真实资金', 'Demo data · No real funds')}
      </div>
      <div className="prose">
        <p>
          {t(
            '所有事件、行情、订单簿和示例交易均为模拟。每个账户从 10,000 积分开始，积分不能充值、转账或提现。',
            'All events, quotes, books and example trades are simulated. Each account starts with 10,000 nonredeemable credits.',
          )}
        </p>
        <p>
          {t(
            '100¢ 等于 1 积分。以 60¢ 买入 10 份 YES 需 6 积分。事件发生可获 10 积分，净赚 4 积分；否则结算为 0。',
            '100¢ equals one credit. Ten YES shares at 60¢ cost 6 credits. A correct prediction pays 10 credits, a gain of 4. Otherwise it pays zero.',
          )}
        </p>
        <p>
          {t(
            '买卖均按当前模拟报价立即成交，不收手续费。多选市场只会产生一个获胜选项。结算由管理员确认。',
            'Trades fill at the displayed simulated quote without fees. Only one option wins a multiple-outcome market. An administrator confirms the result.',
          )}
        </p>
        <p>
          {remote
            ? t('数据保存在 Supabase。', 'Data is stored in Supabase.')
            : t(
                '本地模式下，数据保存在此浏览器。演示账户可通过头像菜单进入管理后台，注册用户退出后可回到演示账户。',
                'In local mode, data stays in this browser. Open Admin from the demo avatar. Sign out of registered accounts to return to the demo.',
              )}
        </p>
      </div>
      <Button onClick={close}>{t('知道了', 'Got it')}</Button>
    </Modal>
  )
}
