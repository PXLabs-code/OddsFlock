'use client'
import { useState } from 'react'
import Link from 'next/link'
import { toast } from 'sonner'
import {
  Plus,
  Search,
  Upload,
  Pause,
  Play,
  Pencil,
  Gavel,
  UserRoundX,
  UserRoundCheck,
  Trash2,
  ShieldCheck,
  ChartColumn,
  Users,
  Layers,
  ReceiptText,
} from 'lucide-react'
import { useX } from '@/components/exchange'
import { Button } from '@/components/ui/button'
import {
  Avatar,
  Empty,
  MarketLink,
  Modal,
  Picker,
  StateBadge,
  Tabs,
  searchFor,
  statusText,
} from '@/components/common'
import {
  type Market,
  type User,
  type Category,
  type Outcome,
  DAY,
  status,
  quote,
  categories,
} from '@domain/model'
import { asLocal, cash, date, number, picture, volume } from '@/lib/utils'

async function thumbnail(file: File) {
  if (file.size > 8 * 1024 * 1024 || !['image/jpeg', 'image/png', 'image/webp'].includes(file.type))
    throw Error('invalid')
  const bitmap = await createImageBitmap(file)
  const canvas = document.createElement('canvas')
  canvas.width = canvas.height = 240
  const width = Math.min(bitmap.width, bitmap.height),
    ctx = canvas.getContext('2d')!
  ctx.fillStyle = '#fff'
  ctx.fillRect(0, 0, 240, 240)
  ctx.drawImage(
    bitmap,
    (bitmap.width - width) / 2,
    (bitmap.height - width) / 2,
    width,
    width,
    0,
    0,
    240,
    240,
  )
  bitmap.close()
  return canvas.toDataURL('image/jpeg', 0.88)
}
function Editor({ m, close }: { m?: Market; close: (success?: boolean) => void }) {
  const { t, label, execute, busy, now } = useX()
  const [image, setImage] = useState(m?.image || 'markets.jpg'),
    [upload, setUpload] = useState(false)
  const [options, setOptions] = useState<Outcome[]>(
    m?.outcomes || [{ name: ['会发生', 'Yes'], price: 50 }],
  )
  const multi = options.length > 1,
    locked = !!m?.traded
  const [kind, setKind] = useState<Category>(m?.category || 'crypto')
  const sum = options.reduce((tot, o) => tot + o.price, 0)
  const update = (i: number, o: Outcome) => setOptions(options.map((x, j) => (j === i ? o : x)))
  const submit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault()
    if (upload) return
    const fields = new FormData(e.currentTarget)
    const str = (name: string) => String(fields.get(name) || '').trim()
    const title = str('title'),
      rule = str('rule'),
      deadline = str('deadline')
    const data = {
      image,
      category: kind,
      ends: m && deadline === asLocal(m.ends) ? m.ends : new Date(deadline).getTime(),
      title: [title, str('titleEn') || title] as [string, string],
      rules: locked ? m.rules : ([rule, str('ruleEn') || rule] as [string, string]),
      outcomes: locked
        ? m.outcomes
        : options.map((o) => ({
            price: o.price,
            name: [o.name[0].trim(), o.name[1].trim() || o.name[0].trim()] as [string, string],
          })),
    }
    if (await execute(m ? { type: 'edit', market: m.id, data } : { type: 'create', data })) {
      toast.success(m ? t('已保存修改', 'Changes saved') : t('市场已创建', 'Market created'))
      close(true)
    }
  }
  const editorName = m ? t('编辑市场', 'Edit market') : t('创建市场', 'Create market')
  return (
    <Modal wide open close={() => close()} title={editorName}>
      <form className="stack market-form" onSubmit={submit}>
        <div className="upload-section">
          <img src={picture(image)} width={54} height={54} alt="" />
          <label className="upload-label">
            <Upload size={16} />
            {upload ? t('处理中…', 'Processing…') : t('上传图片', 'Upload image')}
            <input
              className="sr-only"
              type="file"
              accept="image/webp,image/jpeg,image/png"
              disabled={upload}
              onChange={async (e) => {
                const file = e.target.files?.[0]
                if (!file) return
                setUpload(true)
                try {
                  setImage(await thumbnail(file))
                } catch {
                  toast.error(
                    t('请选择 8MB 以内的 JPG、PNG 或 WebP 图片', 'Select a JPG, PNG or WebP up to 8 MB'),
                  )
                } finally {
                  setUpload(false)
                }
              }}
            />
          </label>
          <span className="helper">JPG / PNG / WebP · 8 MB</span>
        </div>
        <label>
          {t('事件标题', 'Event title')}
          <input
            name="title"
            required
            maxLength={140}
            className="field"
            defaultValue={m?.title[0]}
            placeholder={t('例如，比特币本周会突破 12 万美元吗？', 'Will BTC hit $120K this week?')}
          />
        </label>
        <label>
          {t('英文标题（可选）', 'English title (optional)')}
          <input className="field" name="titleEn" maxLength={140} defaultValue={m?.title[1]} />
        </label>
        <div className="form-cols">
          <label>
            {t('分类', 'Category')}
            <select className="field" value={kind} onChange={(e) => setKind(e.target.value as Category)}>
              {Object.entries(categories).map(([k, v]) => (
                <option key={k} value={k}>
                  {label(v)}
                </option>
              ))}
            </select>
          </label>
          <label>
            {t('截止时间（本地时间）', 'Deadline (local)')}
            <input
              name="deadline"
              className="field"
              type="datetime-local"
              required
              defaultValue={asLocal(m?.ends ?? now + 7 * DAY)}
            />
          </label>
        </div>
        <div className="form-cols">
          <label>
            {t('市场类型', 'Type')}
            <select
              className="field"
              disabled={locked}
              value={multi ? 'multi' : 'binary'}
              onChange={() =>
                setOptions(
                  multi
                    ? [{ name: ['会发生', 'Yes'], price: 50 }]
                    : [
                        { name: ['', ''], price: 50 },
                        { name: ['', ''], price: 50 },
                      ],
                )
              }
            >
              <option value="binary">{t('二元预测', 'Binary')}</option>
              <option value="multi">{t('多选项', 'Multiple outcomes')}</option>
            </select>
          </label>
          {multi ? (
            <div className="self-end p-3">
              {t('初始概率合计', 'Probability total')}{' '}
              <b className={sum === 100 ? 'up' : 'down'}>{sum}%</b>
            </div>
          ) : (
            <label>
              {t('初始 YES 概率 (%)', 'Initial YES (%)')}
              <input
                className="field"
                type="number"
                disabled={locked}
                min="1"
                max="99"
                required
                value={options[0].price || ''}
                onChange={(e) => update(0, { ...options[0], price: Number(e.target.value) })}
              />
            </label>
          )}
        </div>
        {multi && (
          <div className="option-edit">
            {options.map((o, i) => (
              <div className="row" key={i}>
                <input
                  required
                  maxLength={52}
                  className="field"
                  disabled={locked}
                  value={o.name[0]}
                  placeholder={t('选项 ', 'Option ') + (i + 1)}
                  onChange={(e) => update(i, { ...o, name: [e.target.value, o.name[1]] })}
                />
                <input
                  maxLength={52}
                  className="field"
                  disabled={locked}
                  value={o.name[1]}
                  placeholder={t('英文名', 'English')}
                  onChange={(e) => update(i, { ...o, name: [o.name[0], e.target.value] })}
                />
                <input
                  required
                  type="number"
                  className="field"
                  disabled={locked}
                  min="1"
                  max="99"
                  aria-label={t('概率', 'Probability')}
                  value={o.price || ''}
                  onChange={(e) => update(i, { ...o, price: Number(e.target.value) })}
                />
                <span>%</span>
                <button
                  type="button"
                  className="icon-btn"
                  disabled={options.length === 2 || locked}
                  aria-label={t('删除选项', 'Remove option')}
                  onClick={() => setOptions(options.filter((_, j) => j !== i))}
                >
                  <Trash2 size={16} />
                </button>
              </div>
            ))}
            <Button
              size="sm"
              disabled={options.length >= 8 || locked}
              variant="outline"
              type="button"
              onClick={() => setOptions([...options, { name: ['', ''], price: 10 }])}
            >
              <Plus />
              {t('添加选项', 'Add outcome')}
            </Button>
          </div>
        )}
        {locked && (
          <p className="helper">
            {t(
              '已有成交，初始报价、选项和判定规则已锁定。',
              'Trading has started. Quotes, outcomes and rules are locked.',
            )}
          </p>
        )}
        <label>
          {t('结算规则', 'Resolution rules')}
          <textarea
            required
            disabled={locked}
            className="field"
            name="rule"
            maxLength={1200}
            defaultValue={m?.rules[0]}
          />
        </label>
        <label>
          {t('英文规则（可选）', 'English rules (optional)')}
          <textarea
            className="field"
            disabled={locked}
            name="ruleEn"
            maxLength={1200}
            defaultValue={m?.rules[1]}
          />
        </label>
        <Button size="lg" disabled={busy || upload || (multi && sum !== 100)}>
          {m ? t('保存修改', 'Save changes') : editorName}
        </Button>
      </form>
    </Modal>
  )
}
function Resolve({ m, close }: { m: Market; close: () => void }) {
  const { t, label, execute, busy, data } = useX()
  const [answer, choose] = useState('')
  const options = m.outcomes.length === 1 ? ['YES', 'NO'] : m.outcomes.map((o) => label(o.name))
  const positions = data.positions.filter((p) => p.market === m.id)
  const amount = positions.reduce(
    (s, p) => s + ((p.option === Number(answer)) === (p.side === 'YES') ? p.lots * 100 : 0),
    0,
  )
  return (
    <Modal open close={close} title={t('公布结算结果', 'Resolve market')} desc={label(m.title)}>
      <p className="prose">{label(m.rules)}</p>
      <select
        className="field"
        value={answer}
        aria-label={t('获胜结果', 'Winning outcome')}
        onChange={(e) => choose(e.target.value)}
      >
        <option value="" disabled>
          {t('选择获胜结果', 'Choose winner')}
        </option>
        {options.map((o, i) => (
          <option value={i} key={i}>
            {o}
          </option>
        ))}
      </select>
      {answer !== '' && (
        <div className="info-strip">
          {t('模拟赔付', 'Simulated payouts')} · {cash(amount)} · {positions.length}{' '}
          {t('笔持仓', 'positions')}
        </div>
      )}
      <p className="down text-sm">
        {t(
          '此操作将停止交易并立即结算所有持仓，无法撤销。',
          'This immediately closes trading and pays all positions. It cannot be undone.',
        )}
      </p>
      <Button
        variant="destructive"
        disabled={busy || answer === ''}
        onClick={async () => {
          if (await execute({ type: 'settle', market: m.id, result: Number(answer) })) {
            toast.success(t('市场已结算', 'Market settled'))
            close()
          }
        }}
      >
        {t('确认结算', 'Confirm resolution')}
      </Button>
    </Modal>
  )
}
export default function Admin() {
  const { t, label, lang, data, now, busy, execute } = useX()
  const [tab, setTab] = useState('markets'),
    [find, set] = useState(''),
    [filter, select] = useState('all')
  const [edit, editor] = useState<Market | 'new' | null>(null),
    [settle, resolve] = useState<Market | null>(null),
    [account, manage] = useState<User | null>(null)
  if (!data.admin)
    return (
      <Empty title={t('需要管理员权限', 'Admin access required')}>
        <Link className="blue" href="/">
          {t('返回市场', 'Markets')}
        </Link>
      </Empty>
    )
  const markets = searchFor(data.markets, find)
    .filter((m) => filter === 'all' || status(m, now) === filter)
    .sort(
      (a, b) =>
        Number(!!b.custom) - Number(!!a.custom) ||
        (a.custom && b.custom ? b.created - a.created : b.heat - a.heat),
    )
  const ledger = data.entries.slice().reverse()
  const stats = [
    {
      icon: Layers,
      title: t('交易中市场', 'Open markets'),
      value: data.markets.filter((m) => status(m, now) === 'open').length,
    },
    { icon: Users, title: t('账户总数', 'Accounts'), value: data.users.length },
    {
      icon: ReceiptText,
      title: t('成交笔数', 'Fills'),
      value: ledger.filter((e) => e.type !== 'settle').length,
    },
    {
      icon: ChartColumn,
      title: t('用户交易额', 'User volume'),
      value: cash(ledger.reduce((v, e) => v + (e.type === 'settle' ? 0 : e.amount), 0)),
    },
  ]
  const renderActions = (m: Market) => {
    const paused = !!m.pausedAt
    return (
      <div className="actions">
        <Button size="sm" variant="outline" onClick={() => editor(m)}>
          <Pencil />
          {t('编辑', 'Edit')}
        </Button>
        <Button
          size="sm"
          variant="outline"
          disabled={busy || now >= m.ends}
          onClick={async () => {
            if (await execute({ type: 'pause', market: m.id, pause: !paused }))
              toast.success(
                paused ? t('交易已恢复', 'Trading resumed') : t('交易已暂停', 'Trading paused'),
              )
          }}
        >
          {paused ? <Play /> : <Pause />}
          {paused ? t('恢复', 'Resume') : t('暂停', 'Pause')}
        </Button>
        <Button size="sm" variant="secondary" onClick={() => resolve(m)}>
          <Gavel />
          {t('结算', 'Resolve')}
        </Button>
      </div>
    )
  }
  return (
    <>
      <div className="page-heading">
        <h1>{t('管理后台', 'Admin console')}</h1>
        <Button onClick={() => editor('new')}>
          <Plus />
          {t('创建市场', 'Create market')}
        </Button>
      </div>
      <div className="admin-stats">
        {stats.map((x) => (
          <div className="panel" key={x.title}>
            <span>
              <x.icon size={16} />
              {x.title}
            </span>
            <b>{x.value}</b>
          </div>
        ))}
      </div>
      <section className="panel admin-table">
        <Tabs
          items={{
            markets: t('市场管理', 'Markets'),
            users: t('用户管理', 'Users'),
            ledger: t('平台交易', 'Ledger'),
          }}
          active={tab}
          onChange={setTab}
        />
        {tab === 'markets' && (
          <>
            <div className="row admin-tools">
              <div className="search-input">
                <Search size={16} />
                <input
                  value={find}
                  placeholder={t('搜索事件', 'Search events')}
                  onChange={(e) => set(e.target.value)}
                />
              </div>
              <Picker
                value={filter}
                items={{
                  all: t('全部状态', 'All states'),
                  ...Object.fromEntries(Object.entries(statusText).map(([k, v]) => [k, label(v)])),
                }}
                select={select}
              />
            </div>
            {!markets.length ? (
              <Empty title={t('无匹配市场', 'No matching markets')} />
            ) : (
              <div className="table-wrap">
                <table className="manage-markets">
                  <thead>
                    <tr>
                      {[
                        t('市场', 'Market'),
                        t('状态', 'State'),
                        t('当前概率', 'Probability'),
                        t('截止时间', 'Deadline'),
                        t('成交量', 'Volume'),
                        t('操作', 'Actions'),
                      ].map((a) => (
                        <th key={a}>{a}</th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {markets.map((m) => (
                      <tr key={m.id}>
                        <td>
                          <MarketLink m={m} />
                        </td>
                        <td>
                          <StateBadge m={m} />
                        </td>
                        <td>
                          {m.outcomes.length === 1
                            ? quote(m, 0, now) + '%'
                            : m.outcomes.length + t(' 个选项', ' options')}
                        </td>
                        <td>{date(m.ends, lang, true, true)}</td>
                        <td>{volume(m.volume, lang)}</td>
                        <td>
                          {m.result === undefined ? (
                            renderActions(m)
                          ) : (
                            <span className="blue">
                              {t('结果', 'Result')} ·{' '}
                              {m.outcomes.length === 1
                                ? m.result
                                  ? 'NO'
                                  : 'YES'
                                : label(m.outcomes[m.result].name)}
                            </span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </>
        )}
        {tab === 'users' && (
          <div className="table-wrap">
            <table>
              <thead>
                <tr>
                  <th>{t('用户', 'User')}</th>
                  <th>{t('余额', 'Balance')}</th>
                  <th>{t('交易状态', 'Access')}</th>
                  <th>{t('操作', 'Actions')}</th>
                </tr>
              </thead>
              <tbody>
                {data.users.map((u) => (
                  <tr key={u.id}>
                    <td>
                      <div className="you">
                        <Avatar name={u.name} />
                        {u.name}
                      </div>
                    </td>
                    <td>{cash(u.balance)}</td>
                    <td>{u.blocked ? t('暂停', 'Frozen') : t('正常', 'Active')}</td>
                    <td>
                      {u.id === data.me.id ? (
                        <span className="inline-flex gap-1 blue items-center">
                          <ShieldCheck size={15} />
                          {t('本人', 'Me')}
                        </span>
                      ) : (
                        <Button size="sm" variant="outline" onClick={() => manage(u)}>
                          {u.blocked ? <UserRoundCheck /> : <UserRoundX />}
                          {u.blocked ? t('恢复', 'Enable') : t('暂停', 'Suspend')}
                        </Button>
                      )}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
        {tab === 'ledger' &&
          (!ledger.length ? (
            <Empty title={t('还没有用户成交', 'No user fills yet')} />
          ) : (
            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>{t('市场', 'Market')}</th>
                    <th>{t('账户', 'Account')}</th>
                    <th>{t('操作', 'Action')}</th>
                    <th>{t('积分', 'Credits')}</th>
                    <th>{t('时间', 'Time')}</th>
                  </tr>
                </thead>
                <tbody>
                  {ledger.map((e) => (
                    <tr key={e.id}>
                      <td>
                        <MarketLink m={data.markets.find((x) => x.id === e.market)!} option={e.option} />
                      </td>
                      <td>{data.users.find((u) => u.id === e.user)?.name}</td>
                      <td>
                        {e.type === 'buy'
                          ? t('买入', 'Buy')
                          : e.type === 'sell'
                            ? t('卖出', 'Sell')
                            : t('结算', 'Settlement')}{' '}
                        {e.side}
                      </td>
                      <td>{number(e.amount / 1000000, 6)}</td>
                      <td>{date(e.time, lang, true)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          ))}
      </section>
      <div className="site-end">
        <span>
          {t(
            '模拟交易 · 仅统计用户操作，排除预置演示成交量。',
            'Simulated user fills exclude preloaded volumes.',
          )}
        </span>
        <Link href="/">
          {t('返回市场', 'Markets')}
        </Link>
      </div>
      {edit && (
        <Editor
          m={edit === 'new' ? undefined : edit}
          close={(ok) => {
            editor(null)
            if (ok) {
              set('')
              select('all')
              setTab('markets')
            }
          }}
        />
      )}
      {settle && <Resolve m={settle} close={() => resolve(null)} />}
      {account && (
        <Modal
          open
          close={() => manage(null)}
          title={account.blocked ? t('恢复账户', 'Enable account') : t('暂停账户', 'Suspend account')}
          desc={account.name}
        >
          <p>
            {t(
              '此操作将更改该用户的交易和互动权限，已有持仓仍会正常结算。',
              'Trading and posting permissions will change. Existing positions will still settle.',
            )}
          </p>
          <Button
            disabled={busy}
            onClick={async () => {
              if (await execute({ type: 'block', user: account.id, blocked: !account.blocked }))
                manage(null)
            }}
          >
            {t('确认', 'Confirm')}
          </Button>
        </Modal>
      )}
    </>
  )
}
