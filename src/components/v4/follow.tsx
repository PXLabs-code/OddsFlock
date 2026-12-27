import { useState } from 'react'
import { Bookmark, BookmarkCheck, PencilLine, TriangleAlert } from 'lucide-react'
import type { RegistryAgent } from '@/v4/types'
import { Modal, Row } from './bits'
import { exact, money, scaledInput } from './format'
import { Link, useDesk } from './navigation'

export function Watch({ agent: a }: { agent: RegistryAgent }) {
  const {
    data: { viewer },
    t,
    submit,
    busy,
    blocked,
  } = useDesk()
  if (viewer.id === a.creatorId || (a.archivedAt !== null && !a.watching)) return null
  const label = a.watching ? t('取消关注', 'Remove bookmark') : t('关注', 'Bookmark')
  return (
    <button
      data-testid="watch"
      className="of-icon of-save"
      aria-pressed={a.watching}
      title={label}
      aria-label={label + ' · ' + a.name}
      disabled={busy || blocked}
      onClick={() =>
        void submit(
          { kind: 'watch', agentId: a.id, watching: !a.watching },
          a.watching ? t('已取消关注', 'Bookmark removed') : t('已添加至我的关注', 'Saved to bookmarks'),
        )
      }
    >
      {a.watching ? <BookmarkCheck size={18} /> : <Bookmark size={18} />}
    </button>
  )
}

function Interest({ agent: a, close }: { agent: RegistryAgent; close: () => void }) {
  const { t, busy, blocked, submit } = useDesk()
  const [value, amount] = useState(a.myIntentMicro ? exact(a.myIntentMicro) : '')
  const [accepted, accept] = useState(false)
  const n = scaledInput(value)
  const valid = n !== null && n > 0 && n !== a.myIntentMicro
  async function confirm() {
    if (!accepted || !valid) return
    if (
      await submit(
        { kind: 'intent', agentId: a.id, amountMicro: n, riskAccepted: true },
        t('已记录意向，没有下单或转账', 'Interest saved. No order or transfer.'),
      )
    )
      close()
  }
  return (
    <Modal
      close={close}
      title={
        (a.myIntentMicro ? t('修改跟投意向', 'Edit interest') : t('登记跟投意向', 'Register interest')) +
        ' · ' +
        a.name
      }
      description={t(
        '只记录预期金额，方便创建者了解需求。不会划转资金、执行订单或建立自动跟投。',
        'Share a potential allocation so creators can gauge demand. No funds move, no orders are sent, and copying stays inactive.',
      )}
    >
      <form
        className="of-stack"
        onSubmit={(e) => {
          e.preventDefault()
          void confirm()
        }}
      >
        <div>
          <label className="of-label" htmlFor="of-follow">
            {t('意向金额', 'Intended amount')} · USD
          </label>
          <div className="of-money-input">
            <input
              id="of-follow"
              data-testid="follow-amount"
              inputMode="decimal"
              value={value}
              placeholder="0.00"
              maxLength={17}
              autoComplete="off"
              aria-invalid={!!value && (!n || n <= 0)}
              onChange={(e) => amount(e.target.value)}
            />
          </div>
          {value && !n && (
            <small className="of-down">
              {t('请输入有效的正数，最多 6 位小数。', 'Enter a valid positive amount, up to 6 decimals.')}
            </small>
          )}
        </div>
        {!!a.myIntentMicro && (
          <Row label={t('原意向金额', 'Current amount')}>{exact(a.myIntentMicro)} USD</Row>
        )}
        <p className="of-help">
          {t(
            '合计金额已隐藏。本机可切换身份查看个人金额，请勿填写真实偏好。可随时修改或撤回。',
            'Totals are hidden. Anyone here can switch demo profiles and see individual amounts. Use fictional amounts only. Edit or withdraw anytime.',
          )}
        </p>
        <label className="of-risk">
          <input
            type="checkbox"
            data-testid="accept-risk"
            checked={accepted}
            onChange={(e) => accept(e.target.checked)}
          />
          <span>
            <TriangleAlert size={14} />
            {t(
              '我理解这只是意向。地址归属及 Agent 身份未经核实，历史表现不保证未来收益，单个事件可能导致全部亏损。',
              'I understand this only records interest. Ownership and automation are unverified. Past results do not guarantee future returns. One event can cause a total loss.',
            )}
          </span>
        </label>
        <button
          className="of-button"
          data-testid="confirm-follow"
          disabled={!accepted || !valid || busy || blocked}
        >
          {t('确认记录意向', 'Save interest')}
        </button>
      </form>
    </Modal>
  )
}
export function Intent({ agent: a, short = false }: { agent: RegistryAgent; short?: boolean }) {
  const {
    data: { viewer },
    t,
    submit,
    busy,
    blocked,
  } = useDesk()
  const [dialog, open] = useState<'edit' | 'cancel'>()
  const close = () => open(undefined)
  const mine = viewer.id === a.creatorId
  if (mine || a.archivedAt !== null)
    return (
      <Link
        to={mine ? { tab: 'studio' } : { agent: a.id }}
        className={short ? 'of-mine' : 'of-button of-ghost'}
      >
        {mine ? t('管理', 'Manage') : t('已归档', 'Archived')}
      </Link>
    )
  async function cancel() {
    if (
      await submit(
        { kind: 'intent', agentId: a.id, amountMicro: 0 },
        t('意向已撤回', 'Interest withdrawn'),
      )
    )
      close()
  }
  const editing = !!a.myIntentMicro
  return (
    <>
      <button
        data-testid="follow"
        className={short ? 'of-small' : 'of-button'}
        disabled={busy || blocked}
        onClick={() => open('edit')}
      >
        {editing ? (
          short ? (
            t('已登记', 'Saved')
          ) : (
            <>
              <PencilLine size={15} />
              {t('修改意向', 'Edit interest')}
            </>
          )
        ) : short ? (
          t('跟投意向', 'Interested')
        ) : (
          t('登记跟投意向', 'Register interest')
        )}
      </button>
      {editing && !short && (
        <button
          className="of-text"
          data-testid="cancel-follow"
          disabled={busy || blocked}
          onClick={() => open('cancel')}
        >
          {t('撤回意向', 'Withdraw interest')}
        </button>
      )}
      {dialog === 'edit' && <Interest agent={a} close={close} />}
      {dialog === 'cancel' && (
        <Modal
          close={close}
          title={t('撤回跟投意向', 'Withdraw interest') + ' · ' + a.name}
          description={t(
            '撤回后，此条意向将从合计中移除，不影响关注状态。',
            'This removes your amount from the total and keeps your bookmark unchanged.',
          )}
        >
          <Row label={t('已登记金额', 'Recorded amount')}>{exact(a.myIntentMicro)} USD</Row>
          <button
            className="of-button"
            onClick={cancel}
            data-testid="confirm-cancel-follow"
            disabled={busy || blocked}
          >
            {t('确认撤回', 'Confirm withdrawal')}
          </button>
        </Modal>
      )}
    </>
  )
}

export function Follow({ agent: a }: { agent: RegistryAgent }) {
  const {
    t,
    data: { viewer },
  } = useDesk()
  return (
    <div className="of-stack">
      <div className="of-split">
        <h2>{t('跟投意向', 'Follower interest')}</h2>
        <Watch agent={a} />
      </div>
      <div className="of-box">
        <Row label={t('关注人数', 'Bookmarks')}>{a.watchers}</Row>
        <Row label={t('意向人数', 'Interested profiles')}>{a.intentCount}</Row>
        <Row label={t('意向合计', 'Potential allocation')}>
          {a.intentMicro === null ? t('已隐藏', 'Hidden') : money(a.intentMicro) + ' USD'}
        </Row>
        {!!a.myIntentMicro && (
          <Row label={t('我的意向', 'My interest')}>{exact(a.myIntentMicro)} USD</Row>
        )}
      </div>
      <p className="of-help">
        {t(
          '意向仅表达关注程度，不锁定资金、不自动跟单。金额可以修改或撤回。',
          'Interest is nonbinding. No funds are held and no trades are copied. You can edit or withdraw at any time.',
        )}
      </p>
      {a.archivedAt === null || a.creatorId === viewer.id ? (
        <Intent agent={a} />
      ) : (
        <span className="of-tag">{t('已归档，停止收集意向', 'Archived, no new interest')}</span>
      )}
      <p className="of-warning">
        <TriangleAlert size={16} />
        {t(
          '地址归属与自动化策略均未验证。历史收益不保证未来表现，全仓可能导致全部亏损。',
          'Address ownership and automation are unverified. Past returns do not predict future performance. An all-in trade can lose everything.',
        )}
      </p>
    </div>
  )
}
