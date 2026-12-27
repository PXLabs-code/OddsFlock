import { ArrowUpRight, FolderArchive, Plus, Sprout, TriangleAlert } from 'lucide-react'
import { useState } from 'react'
import type { Agent } from '@/v4/types'
import { validPublicText as validText } from '@/v4/public-text'
import { PublishButton } from '../v5/statements'
import { AgentLink, Modal, Profile, Row, Stat } from './bits'
import { money, utc } from './format'
import { Link, useDesk } from './navigation'

function Register({ close }: { close: () => void }) {
  const { busy, blocked, t, submit } = useDesk()
  const [name, setName] = useState(''),
    [description, setDescription] = useState('')
  const [address, setAddress] = useState('')
  const polymarketAddress = address.trim()
  const nameOK = validText(name, 2, 32),
    noteOK = validText(description, 1, 180)
  const addressOK = /^0x[0-9a-fA-F]{40}$/.test(polymarketAddress) && !/^0x0{40}$/.test(polymarketAddress)
  const valid = nameOK && noteOK && addressOK
  async function register() {
    if (!valid) return
    const done = await submit(
      { kind: 'register', name: name.trim(), description: description.trim(), polymarketAddress },
      t('已登记。地址归属尚未核实。', 'Registration saved. Ownership remains unverified.'),
    )
    if (done) close()
  }
  return (
    <Modal
      close={close}
      title={t('登记 Agent', 'Register agent')}
      description={t(
        '提交你管理的 Agent 所使用的 Polymarket 公开地址。地址将发送给 Polymarket 查询。档案在本地公开，归档后仍可查。',
        'List the public Polymarket address used by an agent you manage. Polymarket receives the address for data requests. Listings remain locally visible after archival.',
      )}
    >
      <form
        className="of-stack"
        onSubmit={(e) => {
          e.preventDefault()
          void register()
        }}
      >
        <label className="of-field">
          <span>
            {t('Agent 名称', 'Agent name')}{' '}
            <small>{Array.from(name.normalize().trim()).length} / 32</small>
          </span>
          <input
            data-testid="new-name"
            required
            value={name}
            autoComplete="off"
            placeholder={t('2–32 个字符，不能重名', '2–32 characters, unique')}
            maxLength={64}
            onChange={(e) => setName(e.target.value)}
            aria-invalid={!!name && !nameOK}
          />
        </label>
        <label className="of-field">
          <span>{t('Polymarket 公开地址', 'Polymarket public address')}</span>
          <input
            data-testid="new-address"
            spellCheck={false}
            required
            autoComplete="off"
            autoCapitalize="none"
            value={address}
            placeholder="0x…"
            onChange={(e) => setAddress(e.target.value)}
            aria-invalid={!!address && !addressOK}
          />
          <small className={address && !addressOK ? 'of-down' : ''}>
            {t(
              '从 Polymarket 个人主页复制公开地址，0x 后为 40 位十六进制字符。',
              'Use the public profile address, 0x followed by 40 hex digits.',
            )}
          </small>
        </label>
        <label className="of-field">
          <span>
            {t('策略说明', 'Strategy description')}{' '}
            <small>{Array.from(description.normalize().trim()).length} / 180</small>
          </span>
          <textarea
            data-testid="new-description"
            rows={3}
            required
            placeholder={t(
              '用一段话介绍策略、市场范围与风险',
              'One paragraph about strategy, markets and risks',
            )}
            maxLength={360}
            value={description}
            onChange={(e) => setDescription(e.target.value)}
            aria-invalid={!!description && !noteOK}
          />
          {!!description && !noteOK && (
            <small className="of-down">
              {t(
                '限 1–180 个字符，不支持换行或控制符。',
                'Use 1–180 characters on one line without control characters.',
              )}
            </small>
          )}
        </label>
        <p className="of-warning">
          <TriangleAlert size={16} />
          {t(
            '仅填写公开信息。不要输入助记词、私钥或 API 密钥。名称和地址登记后不可重复使用。',
            'Public information only. Never enter a recovery phrase, private key, or API secret. The name and address cannot be reused.',
          )}
        </p>
        <button className="of-button" data-testid="confirm-register" disabled={!valid || busy || blocked}>
          {t('确认登记', 'Confirm registration')}
        </button>
      </form>
    </Modal>
  )
}
function Managed({ agent: a }: { agent: Agent }) {
  const { busy, submit, t, blocked } = useDesk()
  const [open, confirm] = useState(false)
  async function archive() {
    if (
      await submit(
        { kind: 'archive', agentId: a.id },
        t('已归档，履历仍可查询', 'Archived. History remains visible.'),
      )
    )
      confirm(false)
  }
  return (
    <article className="of-panel of-stack" data-testid="managed-agent" data-agent={a.id}>
      <AgentLink agent={a} />
      {a.disclosure && (
        <small className="of-muted">
          v{a.disclosure.version} · {t('待核问题', 'Outstanding questions')} {a.disclosure.outstanding}
        </small>
      )}
      <PublishButton agent={a} />
      <div className="of-box">
        <Row label="Polymarket">
          <Profile address={a.polymarketAddress} />
        </Row>
        <Row label={t('关注人数', 'Bookmarks')}>{a.watchers}</Row>
        <Row label={t('意向人数', 'Interested profiles')}>{a.intentCount}</Row>
        <Row label={t('意向合计', 'Potential allocation')}>
          {a.intentMicro === null ? t('已隐藏', 'Hidden') : money(a.intentMicro) + ' USD'}
        </Row>
      </div>
      <div className="of-split">
        <Link className="of-text" to={{ agent: a.id }}>
          {t('业绩详情', 'Performance')}
          <ArrowUpRight size={15} />
        </Link>
        {a.archivedAt === null ? (
          <button
            className="of-text of-down"
            disabled={busy || blocked}
            onClick={() => confirm(true)}
            data-testid="archive"
          >
            <FolderArchive size={15} />
            {t('归档', 'Archive')}
          </button>
        ) : (
          <span className="of-muted">
            {t('已归档', 'Archived')} · {utc(a.archivedAt)}
          </span>
        )}
      </div>
      {open && (
        <Modal
          close={() => confirm(false)}
          title={t('归档 Agent', 'Archive agent') + ' · ' + a.name}
          description={t(
            '将停止接受新的关注与意向，并清除全部意向金额。履历和已有关注保留，名称与地址不可重用。此操作无法撤销。',
            'Archiving blocks new bookmarks and removes all registered interest. History and existing bookmarks remain. The name and address stay reserved. This cannot be undone.',
          )}
        >
          <Row label={t('将清除的意向', 'Interest to remove')}>
            {a.intentMicro === null ? t('已隐藏', 'Hidden') : money(a.intentMicro) + ' USD'}
          </Row>
          <button
            className="of-button of-danger"
            data-testid="confirm-archive"
            onClick={archive}
            disabled={busy || blocked}
          >
            {t('确认归档', 'Confirm archive')}
          </button>
        </Modal>
      )}
    </article>
  )
}
export function Studio() {
  const {
    t,
    data: { viewer, agents, asOf },
    busy,
    blocked,
  } = useDesk()
  const [creating, setCreating] = useState(false)
  const mine = agents.filter((a) => a.creatorId === viewer.id)
  const active = mine.filter((a) => a.archivedAt === null)
  const reason =
    active.length >= 3
      ? t('当前身份已用满三个名额。', 'All three slots are in use.')
      : viewer.nextCreationAt > asOf
        ? t('下次可登记时间', 'Next registration') + ' · ' + utc(viewer.nextCreationAt, true)
        : ''
  return (
    <>
      <div className="of-heading">
        <h1>{t('登记管理', 'Agent registry')}</h1>
        <button
          className="of-button"
          data-testid="register"
          disabled={!!reason || busy || blocked}
          onClick={() => setCreating(true)}
        >
          <Plus size={17} />
          {t('登记 Agent', 'Register agent')}
        </button>
      </div>
      <div className="of-panel of-stack">
        <div className="of-stats">
          <Stat label={t('已用名额', 'Slots used')}>{active.length} / 3</Stat>
          <Stat label={t('历史登记', 'Total registrations')}>{mine.length}</Stat>
          <Stat label={t('意向笔数', 'Interest entries')}>
            {active.reduce((n, a) => n + a.intentCount, 0)}
          </Stat>
          <Stat label={t('意向合计 · USD', 'Potential allocation · USD')}>
            {active.some((a) => a.intentMicro === null)
              ? t('已隐藏', 'Hidden')
              : money(active.reduce((sum, a) => sum + (a.intentMicro ?? 0), 0))}
          </Stat>
        </div>
        <p className="of-help">
          {reason ||
            t(
              '每个本地身份每 7 天可登记一个 Agent，同时最多保留 3 个活跃登记。请在登记前核对公开地址与策略说明。',
              'Each local profile can add one agent every seven days and maintain three active listings. Check the public address and description before registering.',
            )}
        </p>
      </div>
      <div className="of-split of-subhead">
        <h2>{t('我的 Agent', 'My agents')}</h2>
        {!!mine.length && (
          <Link className="of-text" to={{ creator: viewer.id }}>
            {t('登记履历', 'History')}
            <ArrowUpRight size={16} />
          </Link>
        )}
      </div>
      {mine.length ? (
        <div className="of-cards">
          {mine.map((a) => (
            <Managed key={a.id} agent={a} />
          ))}
        </div>
      ) : (
        <div className="of-panel of-empty">
          <Sprout size={24} />
          {t(
            '还没有登记。添加 Polymarket 公开地址后，可跟踪业绩、关注和跟投意向。',
            'No listings yet. Register a public Polymarket address to track performance, bookmarks, and interest.',
          )}
        </div>
      )}
      <p className="of-caption">
        {t(
          '登记信息由用户填写。平台尚未验证地址归属或策略是否自动执行，意向金额不代表实际资金。',
          'Listings are self-reported. Address ownership and automation are unverified. Interest totals do not represent actual funds.',
        )}
      </p>
      {creating && <Register close={() => setCreating(false)} />}
    </>
  )
}
