'use client'
import { useEffect, useRef, useState } from 'react'
import {
  ArrowRight,
  Bookmark,
  ChartNoAxesCombined,
  Check,
  ChevronDown,
  CircleAlert,
  FileText,
  FlaskConical,
  Globe,
  LoaderCircle,
  Moon,
  Radio,
  RefreshCw,
  ShieldCheck,
  Sun,
  X,
} from 'lucide-react'
import { LabClientError, readLab, requestId, sendLab } from '@/v4/client'
import type { Command, Snapshot, Viewer } from '@/v4/types'
import { PaperDesk } from '../v5/paper'
import type { BookCommand, Bookshelf } from '@/v5/paper/books'
import { readBooks, sendBook, exportBook } from '@/v5/paper/client'
import { downloadJson } from './export'
import { Mark } from './art'
import { Modal } from './bits'
import { message } from './feedback'
import { language, periodName, utc, type Translate } from './format'
import { DeskContext, go, Link, useDesk, useRoute } from './navigation'
import { Board } from './board'
import { Detail, Creator } from './detail'
import { Portfolio } from './portfolio'
import { Studio } from './studio'
import './desk.css'

const profileKey = 'oddsflock:v4:viewer'
function initialProfile(): Viewer {
  try {
    if (sessionStorage.getItem(profileKey) === 'demo-b') return 'demo-b'
  } catch {}
  return 'demo-a'
}

function Navigation({ switchTo, reload }: { switchTo: (v: Viewer) => void; reload: () => void }) {
  const {
    data: { viewer, asOf },
    route,
    t,
    busy,
  } = useDesk()
  const [profiles, show] = useState(false)
  const [dark, setDark] = useState(() => document.documentElement.classList.contains('dark'))
  const nav = [
    ['board', t('排行榜', 'Leaderboard'), ChartNoAxesCombined],
    ['portfolio', t('我的关注', 'Saved agents'), Bookmark],
    ['paper', t('模拟跟投', 'Paper trading'), FlaskConical],
    ['studio', t('登记管理', 'Registry'), FileText],
  ] as const
  function toggle() {
    document.documentElement.classList.toggle('dark', !dark)
    setDark(!dark)
    try {
      localStorage.setItem('px-theme', dark ? 'light' : 'dark')
    } catch {}
  }
  return (
    <>
      <header className="of-header">
        <div className="of-bound of-bar">
          <Link className="of-logo" to={{ scope: '' }} aria-label="OddsFlock">
            <Mark />
            OddsFlock
          </Link>
          <nav aria-label={t('主导航', 'Main navigation')}>
            {nav.map(([tab, label, Icon]) => (
              <Link
                key={tab}
                data-testid={'nav-' + tab}
                to={{ tab, scope: tab === 'board' ? route.scope : '' }}
                aria-current={route.tab === tab ? 'page' : undefined}
              >
                <Icon size={18} />
                {label}
              </Link>
            ))}
          </nav>
          <div className="of-actions">
            <button
              aria-label={route.en ? '切换到中文' : 'Switch to English'}
              className="of-icon of-language"
              onClick={() => go(route, { en: !route.en }, true)}
            >
              <Globe size={17} />
              {t('EN', '中')}
            </button>
            <button
              aria-label={dark ? t('浅色模式', 'Light theme') : t('深色模式', 'Dark theme')}
              className="of-icon"
              onClick={toggle}
            >
              {dark ? <Sun size={18} /> : <Moon size={18} />}
            </button>
            <button
              className="of-identity"
              data-testid="viewer"
              onClick={() => show(true)}
              disabled={busy}
              aria-label={t('切换本地身份', 'Switch profile') + ' · ' + viewer.id}
            >
              <span className="of-badge">{viewer.id === 'demo-a' ? 'A' : 'B'}</span>
              <span className="of-viewer">
                {t('本地身份', 'Local')} · {viewer.id}
              </span>
              <ChevronDown size={15} />
            </button>
          </div>
        </div>
      </header>
      <div className="of-bound of-clock">
        <div>
          <span className="of-source">
            <Radio size={15} />
            {route.tab === 'paper'
              ? t('本机模拟 · 虚拟美元', 'Local simulation · Virtual USD')
              : 'Polymarket Data API v2'}
          </span>
          <span className="of-clock-date">{utc(asOf, true)}</span>
          <span className="of-clock-info">
            {route.tab === 'paper'
              ? t('按需更新', 'On demand')
              : t('公开数据 · 只读', 'Public data · Read only')}
          </span>
        </div>
        <button className="of-text" disabled={busy} onClick={reload} data-testid="refresh">
          <RefreshCw size={14} />
          {t('刷新', 'Refresh')}
        </button>
      </div>
      {profiles && (
        <Modal
          title={t('切换本地身份', 'Switch local profile')}
          description={t(
            '演示身份可自由切换，共享本机登记。各自保留关注、意向和模拟账本。任何人都可以切换，请勿填入私密信息。',
            'Demo profiles share one local registry with separate bookmarks, interest and paper books. Anyone here can switch profiles.',
          )}
          close={() => show(false)}
        >
          {(['demo-a', 'demo-b'] as const).map((v) => (
            <button
              className="of-button of-ghost"
              data-testid={v}
              key={v}
              aria-pressed={viewer.id === v}
              onClick={() => {
                show(false)
                if (v !== viewer.id) switchTo(v)
              }}
            >
              {v}
              {viewer.id === v ? <Check size={17} /> : <ArrowRight size={17} />}
            </button>
          ))}
        </Modal>
      )}
    </>
  )
}

function Screen() {
  const { route } = useDesk()
  if (route.tab === 'studio') return <Studio />
  if (route.tab === 'portfolio') return <Portfolio />
  if (route.agent) return <Detail key={route.agent} />
  if (route.creator) return <Creator />
  return <Board />
}
type Notice = { error?: string; success?: string; en?: boolean }
function Feedback({ notice, t, dismiss }: { notice: Notice; t: Translate; dismiss: () => void }) {
  const { error, success } = notice
  useEffect(() => {
    if (!success) return
    const timeout = setTimeout(dismiss, 4100)
    return () => clearTimeout(timeout)
  }, [success, dismiss])
  return (
    <div className={'of-notice ' + (error ? 'of-error' : '')} role={error ? 'alert' : 'status'}>
      {error ? <CircleAlert size={18} /> : <Check size={18} />}
      <span>{error ? message(error, t) : success}</span>
      <button className="of-icon" aria-label={t('关闭消息', 'Dismiss')} onClick={dismiss}>
        <X size={17} />
      </button>
    </div>
  )
}

type Load = { key: string; rev: number; data?: Snapshot; shelf?: Bookshelf; failure?: string }
function localBooks(shelf: Bookshelf, period: Snapshot['period']) {
  // A paper-only visit never requests the registry, leaderboard or public
  // profiles. Only the shared navigation reads this shell.
  const data: Snapshot = {
    asOf: shelf.at,
    period,
    viewer: { id: shelf.viewer, nextCreationAt: 0 },
    agents: [],
    references: [],
    referencesError: false,
  }
  return { shelf, data }
}
export function V4App() {
  const route = useRoute(),
    t = language(route.en)
  const { period } = route
  const [viewer, choose] = useState(initialProfile)
  const [state, setState] = useState<Load>()
  const [busy, setBusy] = useState(false)
  const [notice, notify] = useState<Notice>()
  const [unresolved, setUnresolved] = useState<string>()
  const [refresh, bump] = useState(0)
  const lock = useRef(false)
  const pin = route.tab === 'board' && /^poly-0x[a-f0-9]{40}$/.test(route.agent) ? route.agent : undefined
  const paper = route.tab === 'paper'
  const key = [viewer, paper ? 'paper' : 'directory', period, pin].join('/')
  const current = state?.key === key ? state : undefined
  const data = current?.data
  const reading = current?.rev !== refresh

  useEffect(() => {
    document.documentElement.lang = route.en ? 'en' : 'zh-CN'
    document.title =
      'OddsFlock · ' +
      (paper
        ? route.en
          ? 'Paper trading'
          : '模拟跟投'
        : route.en
          ? 'Polymarket performance'
          : 'Polymarket 业绩榜')
  }, [route.en, paper])
  useEffect(() => {
    try {
      document.documentElement.classList.toggle('dark', localStorage.getItem('px-theme') === 'dark')
    } catch {}
  }, [])
  useEffect(() => {
    if (!route.ready) return
    const controller = new AbortController()
    const signal = controller.signal
    const load = paper
      ? readBooks(viewer, undefined, undefined, signal).then((shelf) => localBooks(shelf, period))
      : readLab(viewer, period, signal, pin).then((data) => ({ data }))
    load
      .then((result) => {
        if (signal.aborted) return
        if (result.data.viewer.id !== viewer || result.data.period !== period)
          throw new LabClientError('READ_FAILED')
        setState({ key, rev: refresh, ...result })
        setUnresolved(undefined)
      })
      .catch((e) => {
        if (signal.aborted) return
        const failure = e instanceof LabClientError ? e.code : 'READ_FAILED'
        setState((old) => ({ ...(old?.key === key ? old : {}), key, rev: refresh, failure }))
      })
    return () => controller.abort()
  }, [key, period, pin, refresh, viewer, paper, route.ready])

  function reload() {
    if (lock.current || reading) return
    notify(undefined)
    bump((v) => v + 1)
  }
  async function submit(command: Command, success: string) {
    if (lock.current || reading || !data || unresolved) return
    lock.current = true
    setBusy(true)
    notify(undefined)
    let id = ''
    try {
      id = requestId()
      const result = await sendLab(viewer, command, id, period, pin)
      setState((old) => (old?.key === key ? { data: result.snapshot, key, rev: refresh } : old))
      notify({ success, en: route.en })
      return result
    } catch (e) {
      const error = e instanceof LabClientError ? e.code : id ? 'RESULT_UNKNOWN' : 'REQUEST_FAILED'
      if (error === 'RESULT_UNKNOWN') setUnresolved(id || '—')
      notify({ error })
    } finally {
      lock.current = false
      setBusy(false)
    }
  }
  async function paperTask(
    task:
      | { command: BookCommand; success: string }
      | { id: string; before?: number }
      | { exportId: string; revision: number },
  ) {
    const writing = 'command' in task
    if (lock.current || reading || !data || !paper || (writing && unresolved)) return false
    lock.current = true
    setBusy(true)
    notify(undefined)
    let id = ''
    try {
      if ('exportId' in task) {
        const payload = await exportBook(viewer, task.exportId, task.revision)
        downloadJson('oddsflock-paper-' + task.exportId.slice(0, 8) + '-r' + task.revision, payload)
        return true
      }
      if (writing) id = requestId()
      const shelf = writing
        ? await sendBook(viewer, task.command, id)
        : await readBooks(viewer, task.id, task.before)
      setState((old) => (old?.key === key ? { ...localBooks(shelf, period), key, rev: refresh } : old))
      if (writing) notify({ success: task.success, en: route.en })
      return true
    } catch (err) {
      const error = err instanceof LabClientError ? err.code : id ? 'RESULT_UNKNOWN' : 'READ_FAILED'
      if (error === 'RESULT_UNKNOWN') setUnresolved(id || '—')
      notify({ error })
      return false
    } finally {
      setBusy(false)
      lock.current = false
    }
  }
  if (!data)
    return (
      <div className="of-lab of-load">
        <span className="of-logo">
          <Mark />
          OddsFlock
        </span>
        {current?.failure && !reading ? (
          <>
            <p role="alert">
              {paper && current.failure === 'READ_FAILED'
                ? t('模拟账本读取失败，请检查本机文件。', 'Could not open the paper database.')
                : message(current.failure, t)}
            </p>
            {paper && (
              <a href={route.en ? '?lang=en' : '?'} className="of-text">
                {t('返回排行榜', 'Back to leaderboard')}
              </a>
            )}
            <button className="of-button" onClick={reload}>
              {t('重新加载', 'Reload')}
            </button>
          </>
        ) : (
          <span role="status">
            <LoaderCircle size={20} />
            {paper
              ? t('正在读取本机模拟记录', 'Opening paper books')
              : t('正在读取登记与公开数据', 'Loading the registry and public data') +
                ' · ' +
                periodName(period, t)}
          </span>
        )}
      </div>
    )
  return (
    <DeskContext.Provider
      value={{
        route,
        t,
        data,
        busy: busy || reading,
        blocked: !!unresolved,
        submit,
        refresh,
        feedback: notice,
      }}
    >
      <div className="of-lab">
        <Navigation
          switchTo={(v) => {
            notify(undefined)
            try {
              sessionStorage.setItem(profileKey, v)
            } catch {}
            choose(v)
          }}
          reload={reload}
        />
        <main className="of-bound" key={data.viewer.id} aria-busy={busy || reading}>
          {current.failure && !reading && (
            <div className="of-warning" role="alert">
              {message(current.failure, t)} {t('以下为上次读取结果。', 'Showing the previous result.')}{' '}
              <button className="of-text" disabled={busy} onClick={reload}>
                {t('重试', 'Retry')}
              </button>
            </div>
          )}
          {unresolved && (
            <div className="of-warning" role="alert">
              {message('RESULT_UNKNOWN', t)} <code>{unresolved}</code>{' '}
              <button className="of-text" disabled={busy || reading} onClick={reload}>
                {t('刷新', 'Refresh')}
              </button>
            </div>
          )}
          {data.cacheOnly && data.referencesError && (
            <p className="of-help" role="status">
              {t(
                '本机记录已保存。公开数据缓存不足，可刷新读取。',
                'Saved locally. Refresh to retrieve missing public data.',
              )}
            </p>
          )}
          {data.archiveUnavailable && (
            <p className="of-warning" role="alert">
              {t(
                '本次观察未保存，登记和个人操作不受影响。',
                'Observation unavailable. Registry and profile actions are unaffected.',
              )}
            </p>
          )}
          {paper && current.shelf ? <PaperDesk shelf={current.shelf} task={paperTask} /> : <Screen />}
        </main>
        <footer className="of-bound">
          <ShieldCheck size={15} />
          {t(
            'Polymarket 公开数据仅供参考。意向与模拟仅在本机记录，不支付、不下单。',
            'Public Polymarket data for reference only. Local interest and simulations never trigger payments or orders.',
          )}
        </footer>
        {notice && (!notice.success || notice.en === route.en) && (
          <Feedback notice={notice} t={t} dismiss={() => notify(undefined)} />
        )}
      </div>
    </DeskContext.Provider>
  )
}
