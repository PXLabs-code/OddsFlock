import { useState } from 'react'
import { FilePlus2, TriangleAlert } from 'lucide-react'
import { validPublicText } from '@/v4/public-text'
import type { Agent } from '@/v4/types'
import { categories, methods, type Category, type Method, type Disclosure } from '@/v5/reputation/model'
import { Modal } from '../v4/bits'
import type { Translate } from '../v4/format'
import { useDesk } from '../v4/navigation'

export function categoryLabel(c: Category, t: Translate) {
  return {
    unspecified: t('未分类', 'Unspecified'),
    sports: t('体育', 'Sports'),
    politics: t('政治', 'Politics'),
    crypto: t('数字资产', 'Crypto'),
    events: t('时事', 'Current events'),
    other: t('其他', 'Other'),
  }[c]
}
export function methodLabel(m: Method, t: Translate) {
  return {
    undeclared: t('未说明', 'Undeclared'),
    manual: t('人工操作', 'Manual'),
    assisted: t('人机协作', 'Assisted'),
    automated: t('自动执行', 'Automated'),
  }[m]
}

function Editor({ agent, statement, close }: { agent: Agent; statement: Disclosure; close: () => void }) {
  const { t, busy, blocked, submit } = useDesk()
  // Keep the optimistic lock tied to the version seen when editing began.
  const [expected] = useState(statement.version)
  const [method, setMethod] = useState(statement.method)
  const [category, setCategory] = useState(statement.category)
  const [description, describe] = useState(agent.description)
  const [changes, explain] = useState('')
  const valid = validPublicText(description, 1, 180) && validPublicText(changes, 1, 120)
  const stale = statement.version !== expected || agent.archivedAt !== null
  async function submitRelease() {
    if (!valid || stale || busy || blocked) return
    const saved = await submit(
      { kind: 'publish', agentId: agent.id, expected, category, method, description, changes },
      t(
        '新版本已记入本机档案，旧版本仍可查看。',
        'New version saved locally. Earlier versions remain visible.',
      ),
    )
    if (saved) close()
  }
  return (
    <Modal
      title={t('新增策略版本', 'Add strategy version') + ' · v' + (expected + 1)}
      close={close}
      description={t(
        '仅本机可见。旧版本永久保留，历史表现不会转入新版本。',
        'Local only. Earlier declarations are permanent. Past results are never carried into a new version.',
      )}
    >
      <form
        className="of-stack"
        onSubmit={(e) => {
          e.preventDefault()
          void submitRelease()
        }}
      >
        <strong>{agent.name}</strong>
        <div className="of-release-fields">
          <label className="of-field">
            <span>{t('主要市场', 'Main market')}</span>
            <select
              data-testid="release-category"
              value={category}
              onChange={(e) => setCategory(e.target.value as Category)}
            >
              {categories.map((c) => (
                <option key={c} value={c}>
                  {categoryLabel(c, t)}
                </option>
              ))}
            </select>
          </label>
          <label className="of-field">
            <span>{t('自述执行方式', 'Declared operation')}</span>
            <select
              data-testid="release-method"
              value={method}
              onChange={(e) => setMethod(e.target.value as Method)}
            >
              {methods.map((m) => (
                <option key={m} value={m}>
                  {methodLabel(m, t)}
                </option>
              ))}
            </select>
          </label>
        </div>
        <label className="of-field">
          <span>
            {t('完整策略说明', 'Full strategy description')}{' '}
            <small>{Array.from(description.normalize().trim()).length} / 180</small>
          </span>
          <textarea
            data-testid="release-description"
            rows={3}
            maxLength={360}
            value={description}
            onChange={(e) => describe(e.target.value)}
            required
            autoComplete="off"
            aria-invalid={!validPublicText(description, 1, 180)}
          />
        </label>
        <label className="of-field">
          <span>
            {t('本次变更', 'What changed')}{' '}
            <small>{Array.from(changes.normalize().trim()).length} / 120</small>
          </span>
          <input
            data-testid="release-changes"
            required
            autoComplete="off"
            maxLength={240}
            value={changes}
            onChange={(e) => explain(e.target.value)}
            placeholder={t('例如，降低单个市场的风险上限', 'e.g. Lower exposure per market')}
            aria-invalid={!!changes && !validPublicText(changes, 1, 120)}
          />
        </label>
        <p className="of-warning">
          <TriangleAlert size={16} />
          {t(
            '每项限一行。只填公开信息，不要提供密钥、助记词或个人资料。执行方式未经独立核验。',
            'One line per field. Use public information only. Exclude secrets and personal information. Operation remains unverified.',
          )}
        </p>
        {stale && (
          <p role="alert">
            {t('档案已变化，请关闭并重新查看。', 'The listing changed. Close and review again.')}
          </p>
        )}
        <button
          data-testid="release-save"
          className="of-button"
          disabled={busy || blocked || !valid || stale}
        >
          {t('保存新版本', 'Save new version')}
        </button>
      </form>
    </Modal>
  )
}
export function PublishButton({ agent }: { agent: Agent }) {
  const {
    t,
    busy,
    blocked,
    data: { viewer },
  } = useDesk()
  const [editing, edit] = useState(false)
  if (!agent.disclosure || agent.creatorId !== viewer.id || agent.archivedAt !== null) return null
  return (
    <>
      <button
        className="of-button of-ghost"
        data-testid="add-release"
        disabled={busy || blocked}
        onClick={() => edit(true)}
      >
        <FilePlus2 size={16} />
        {t('新增策略版本', 'Add strategy version')}
      </button>
      {editing && <Editor agent={agent} statement={agent.disclosure} close={() => edit(false)} />}
    </>
  )
}
