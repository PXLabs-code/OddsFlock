import { useEffect, useState } from 'react'
import {
  ArrowRight,
  Download,
  FlaskConical,
  FileSearch,
  HelpCircle,
  History,
  LoaderCircle,
  Plus,
  RefreshCw,
  Square,
  Trash2,
} from 'lucide-react'
import {
  bookLimits,
  type BookStatus,
  type BookMode,
  type BookView,
  type Bookshelf,
} from '@/v5/paper/books'
import { paperLimits } from '@/v5/paper/model'
import { go, Link, useDesk } from '../v4/navigation'
import { Avatar, Flight } from '../v4/art'
import { Modal } from '../v4/bits'
import { money, percent, shortAddress, utc, type Translate } from '../v4/format'
import { ReviewFile } from './review'
import { CloseBook, NewBook, type PaperTask } from './paper-form'
import { PaperJournal, PaperReport } from './paper-report'
import './paper.css'

function status(value: BookStatus, t: Translate) {
  return {
    active: t('可推进', 'Active'),
    complete: t('已完成', 'Complete'),
    stopped: t('已停止', 'Stopped'),
    limited: t('已达上限', 'At limit'),
  }[value]
}
function mode(value: BookMode, t: Translate) {
  return value === 'replay' ? t('历史回放', 'Replay') : t('前向观察', 'Forward')
}
function Guide({ close }: { close: () => void }) {
  const { t } = useDesk()
  return (
    <Modal
      title={t('模拟规则与限制', 'How paper trading works')}
      description={t(
        '仅使用 Polymarket 公开数据，按公开地址分别试算。',
        'Separate simulations using public Polymarket address data.',
      )}
      close={close}
    >
      <div className="of-guide">
        <p>
          <b>{t('一次模拟，一个起点', 'One book, one start')}</b>
          {t(
            '虚拟本金和参数创建后固定。回放与前向观察都从零持仓开始，无法卖出开始前的持仓。跟投意向、模拟业绩与官方榜单独立。',
            'Terms are fixed at creation. Both modes start without holdings, so earlier inventory cannot be sold. Interest, paper results and official rankings stay separate.',
          )}
        </p>
        <p>
          <b>{t('信号与价格', 'Signals and prices')}</b>
          {t(
            '每个 token 在同一秒的成交合并，双向冲突则跳过。延迟结束后 5 分钟内，取第一个同方向、同一 token 的其他公开成交秒。排除目标地址及同笔交易。最多使用参考成交份数的 10%。',
            'Group trades by token and second. Skip mixed sides. Within five minutes after the delay, take the first same-side second for that token, excluding the source and its transactions. Use up to 10% of the observed size.',
          )}
        </p>
        <p>
          <b>{t('现金和成本', 'Cash and costs')}</b>
          {t(
            '买卖均按不利方向施加滑点并计费。同一市场所有结果合计受成本限制，最多持有 12 种 token。没有借款、做空或自动结算。',
            'Apply unfavorable slippage and fees on both sides. All outcomes in a market share one cost limit. Hold at most 12 tokens. No borrowing, shorting or automatic settlement.',
          )}
        </p>
        <p>
          <b>{t('数据和风险', 'Data and risk')}</b>
          {t(
            '公开成交无法证明订单深度或实际可成交价。持仓缺价时不报回报率。每步最多查 120 个市场，过密时缩小窗口。每本达到 1,000 次推进或 20,000 条信号后冻结。',
            'A print cannot prove depth or execution. Missing marks suppress returns. Each step checks up to 120 markets and can shorten a busy window. A book freezes after reaching 1,000 steps or 20,000 signals.',
          )}
        </p>
        <p>
          <b>{t('仅限本机', 'Local only')}</b>
          {t(
            '演示身份可自由切换。两个身份各自最多保存 32 份记录，其中 8 份可推进。导出文件含公开地址与模拟参数，请自行保管。',
            'Anyone can switch demo profiles. Keep up to 32 books per profile, eight active. Exports include the address and paper settings. Keep them private.',
          )}
        </p>
      </div>
    </Modal>
  )
}

function Update({ item, task, at }: { item: BookView; task: PaperTask; at: number }) {
  const { busy, blocked, t } = useDesk()
  const [base] = useState(() => Date.now())
  const [elapsed, change] = useState(0)
  const delay =
    item.mode === 'forward' ? Math.max(0, item.ledger.cursor + paperLimits.lagSeconds + 1 - at) : 0
  const wait = Math.max(0, delay - elapsed)
  useEffect(() => {
    if (!delay) return
    const timer = setInterval(() => {
      const n = Math.max(0, Math.floor((Date.now() - base) / 1000))
      change(n)
      if (n >= delay) clearInterval(timer)
    }, 1000)
    return () => clearInterval(timer)
  }, [delay, base])
  async function update() {
    await task({
      command: { kind: 'paper.advance', id: item.id, revision: item.revision },
      success: t('已核对下一段公开成交。', 'Checked the next trade interval.'),
    })
  }
  return (
    <button
      className="of-small"
      data-testid="advance-paper"
      disabled={busy || blocked || wait > 0}
      onClick={update}
    >
      {busy ? <LoaderCircle size={16} className="of-spin" /> : <RefreshCw size={15} />}
      {wait > 0 ? t(wait + ' 秒后可推进', 'Ready in ' + wait + 's') : t('推进模拟', 'Update book')}
    </button>
  )
}

function PaperTerms({ item }: { item: BookView }) {
  const { t } = useDesk()
  const r = item.rules
  return (
    <details className="of-paper-terms">
      <summary>
        {t('固定参数', 'Fixed terms')} · {money(r.capitalMicro)} USD · {r.delaySeconds}s <span>+</span>
      </summary>
      <div className="of-paper-grid">
        <span>
          {t('复制份数比例', 'Signal size')} <b>{percent(r.copyBps)}</b>
        </span>
        <span>
          {t('每市场成本上限', 'Market cost cap')} <b>{percent(r.marketCapBps)}</b>
        </span>
        <span>
          {t('单边滑点', 'Slippage')} <b>{percent(r.slippageBps)}</b>
        </span>
        <span>
          {t('单边费用', 'Fee per side')} <b>{percent(r.feeBps)}</b>
        </span>
      </div>
      <small>
        {t('记录编号', 'Book ID')} · {item.id} · {item.version}
      </small>
    </details>
  )
}

function Overview({
  item,
  task,
  at,
  manage,
}: {
  item: BookView
  task: PaperTask
  at: number
  manage: (action: 'close' | 'again') => void
}) {
  const { t, busy, blocked } = useDesk()
  const active = item.status === 'active'
  const { ledger: l } = item
  const last = item.history.at(-1)
  return (
    <section className="of-panel of-stack of-paper-info">
      <div className="of-split">
        <div className="of-inline">
          <Avatar id={item.source} size={40} />
          <div>
            <h2>
              {mode(item.mode, t)} · {status(item.status, t)}
            </h2>
            <Link className="of-text" to={{ agent: 'poly-' + item.source, scope: 'traders' }}>
              {shortAddress(item.source)} <ArrowRight size={14} />
            </Link>
          </div>
        </div>
        <div className="of-inline">
          {active && (
            <Update key={item.id + '-' + item.revision + '-' + at} item={item} task={task} at={at} />
          )}
          <button
            className="of-text"
            data-testid="paper-export"
            disabled={busy}
            onClick={() => task({ exportId: item.id, revision: item.revision })}
          >
            <Download size={15} />
            {t('导出 JSON', 'Export JSON')}
          </button>
        </div>
      </div>
      <div className="of-help">
        <code>{item.source}</code>
        <div>
          {t('起点', 'Start')} {utc(item.start, true)} · {t('处理至', 'Through')} {utc(l.cursor, true)}
        </div>
        {active && (
          <p>
            {item.mode === 'replay'
              ? t(
                  '本段成交密集，继续推进到原定截止时刻。',
                  'Busy window. Continue to the original replay cutoff.',
                )
              : t(
                  '仅手动推进，每次处理最多一小时的公开成交，留出 90 秒数据延迟。',
                  'Manual updates only. Process up to one hour of trades with a 90-second lag.',
                )}
          </p>
        )}
      </div>
      <PaperTerms item={item} />
      {!!last?.marketGaps && (
        <div role="status" className="of-warning">
          {t('本步未能完整读取的市场数', 'Markets not fully read in this step')} · {last.marketGaps}
        </div>
      )}
      <div className="of-split">
        <button
          className="of-text"
          data-testid="paper-again"
          disabled={busy || blocked}
          onClick={() => manage('again')}
        >
          <History size={15} />
          {t('调整参数另建模拟', 'Try different terms')}
        </button>
        <button
          data-testid="end-paper"
          className="of-text of-danger"
          disabled={busy || blocked}
          onClick={() => manage('close')}
        >
          {active ? (
            <>
              <Square size={14} />
              {t('停止模拟', 'Stop simulation')}
            </>
          ) : (
            <>
              <Trash2 size={15} />
              {t('删除记录', 'Delete record')}
            </>
          )}
        </button>
      </div>
    </section>
  )
}

export function PaperDesk({ shelf, task }: { shelf: Bookshelf; task: PaperTask }) {
  const { route, busy, blocked, t } = useDesk()
  const [action, manage] = useState<'new' | 'close' | 'guide' | 'again' | 'review'>()
  const starter = /^poly-0x[0-9a-f]{40}$/.test(route.agent) ? route.agent.slice(5) : ''
  const item = shelf.selected
  function close() {
    manage(undefined)
    if (starter) go(route, { agent: '' }, true)
  }
  return (
    <>
      <div className="of-heading of-paper-heading">
        <div>
          <h1>{t('模拟跟投', 'Paper trading')}</h1>
          <button className="of-text" data-testid="review-paper" onClick={() => manage('review')}>
            <FileSearch size={16} />
            {t('复核 JSON', 'Check JSON')}
          </button>
          <button className="of-text" onClick={() => manage('guide')}>
            <HelpCircle size={16} />
            {t('规则', 'Rules')}
          </button>
        </div>
        <button
          className="of-button"
          disabled={busy || blocked}
          onClick={() => manage('new')}
          data-testid="paper-new"
        >
          <Plus size={16} />
          {t('新建模拟', 'New simulation')}
        </button>
      </div>
      {!item ? (
        <section className="of-spot of-first" data-testid="paper-empty">
          <div className="of-stack">
            <FlaskConical size={26} />
            <h2>{t('延迟一分钟，还能跟上多少笔？', 'What can you follow after a minute?')}</h2>
            <p>
              {t(
                '选一个 Polymarket 公开交易地址，回放刚过去的一小时，或从现在开始观察。用虚拟余额检验价格延迟、费用和仓位限制。',
                'Choose a public Polymarket address. Replay the last hour or observe from now. Test delay, fees and position limits with a virtual balance.',
              )}
            </p>
            <Link to={{ scope: 'traders' }} className="of-button">
              {t('从公开榜选择', 'Choose from the leaderboard')}
              <ArrowRight size={16} />
            </Link>
          </div>
          <Flight />
        </section>
      ) : (
        <div className="of-paper-layout">
          {shelf.books.length > 1 && (
            <label className="of-book-choice">
              <span>
                {t('本机账本', 'Books')} · {shelf.books.length}
              </span>
              <select
                data-testid="paper-choice"
                disabled={busy}
                value={item.id}
                onChange={(e) => task({ id: e.currentTarget.value })}
              >
                {shelf.books.map((b) => (
                  <option key={b.id} value={b.id}>
                    {shortAddress(b.source)} · {b.id.slice(0, 5)} · {mode(b.mode, t)} ·{' '}
                    {status(b.status, t)} · {utc(b.createdAt, true)}
                  </option>
                ))}
              </select>
            </label>
          )}
          <aside className="of-panel of-stack of-books">
            <div className="of-split">
              <h2>{t('本机账本', 'Local books')}</h2>
              <span className="of-muted">
                {shelf.books.length} / {bookLimits.books}
              </span>
            </div>
            <div className="of-book-list">
              {shelf.books.map((b) => (
                <button
                  key={b.id}
                  data-testid="paper-card"
                  disabled={busy}
                  onClick={() => task({ id: b.id })}
                  aria-pressed={b.id === item.id}
                >
                  <b>
                    {shortAddress(b.source)} · {b.id.slice(0, 5)}
                  </b>
                  <small>
                    {mode(b.mode, t)} · {status(b.status, t)}
                  </small>
                  <small>{utc(b.createdAt, true)}</small>
                </button>
              ))}
            </div>
            <p className="of-muted">
              {t(
                '每份账本独立试算。模拟结果不进入排行榜。',
                'Each book is independent. Simulations never enter rankings.',
              )}
            </p>
          </aside>
          <div className="of-stack" key={item.id}>
            <Overview item={item} at={shelf.at} task={task} manage={manage} />
            <PaperReport item={item} />
            <PaperJournal item={item} task={task} />
          </div>
        </div>
      )}
      {(action === 'new' || action === 'again' || starter) && (
        <NewBook
          close={close}
          task={task}
          source={starter || (action === 'again' ? (item?.source ?? '') : '')}
          previous={action === 'again' && item ? item : undefined}
        />
      )}
      {action === 'review' && <ReviewFile close={close} />}
      {action === 'guide' && <Guide close={close} />}
      {action === 'close' && item && <CloseBook close={close} task={task} item={item} />}
    </>
  )
}
