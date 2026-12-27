import { useState } from 'react'
import { MessageCircleQuestion } from 'lucide-react'
import {
  questions,
  replies,
  reviewState,
  type Topic,
  type Ground,
  type Answer,
  type Review,
  type ReviewEvent,
  type UpdateReview,
} from '@/v5/reputation/model'
import { Modal } from '../v4/bits'
import { useDesk } from '../v4/navigation'
import { utc, type Translate } from '../v4/format'

function reasons(t: Translate) {
  return {
    controller_conflict: t('出现多个地址控制声明', 'Competing control claims'),
    profile_mismatch: t('公开资料与声明不一致', 'Profile and declaration differ'),
    manual_overlap: t('人工操作区间不明', 'Unclear manual activity'),
    missing_run_log: t('缺少独立运行证据', 'Missing independent run evidence'),
    prior_history: t('包含登记前的业绩', 'History predates listing'),
    mixed_versions: t('包含不同版本的交易', 'Mixed strategy versions'),
    missing_disclosure: t('关联关系披露不足', 'Incomplete relationship disclosures'),
    shared_operator: t('运营主体可能重合', 'Potentially shared operator'),
    contested: t('对该问题有异议', 'Disputes the concern'),
    needs_context: t('需要补充说明', 'More context needed'),
    updated_statement: t('已补充声明', 'Reports updating the statement'),
  } satisfies Record<Ground | Answer, string>
}
function topicLabel(topic: Topic, t: Translate) {
  return {
    control: t('地址归属', 'Address control'),
    operation: t('执行方式', 'Operation'),
    attribution: t('业绩归因', 'Performance attribution'),
    affiliation: t('关联主体', 'Affiliations'),
  }[topic]
}

const topics = Object.keys(questions) as Topic[]
type Scope = { agentId: string; version: number }
function Ask({ agentId, version, available, close }: Scope & { available: Topic[]; close: () => void }) {
  const { submit, busy, blocked, t } = useDesk()
  const [topic, pick] = useState(available[0])
  const [reason, select] = useState<Ground>(questions[topic][0])
  const labels = reasons(t)
  async function save() {
    if (busy || blocked) return
    const result = await submit(
      { kind: 'question', agentId, version, topic, reason },
      t('问题已记入本机档案。', 'Question recorded in this local lab.'),
    )
    if (result) close()
  }
  return (
    <Modal
      title={t('记录问题', 'Record question') + ' · v' + version}
      close={close}
      description={t(
        '每个版本、每类问题只能记录一次。双方都能看到记录。交易方向相同本身不能证明作弊。',
        'One question per topic and version. Both parties can see the record. Trading in the same direction alone cannot prove misconduct.',
      )}
    >
      <form
        className="of-stack"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <label className="of-field">
          <span>{t('关注点', 'Topic')}</span>
          <select
            data-testid="question-topic"
            value={topic}
            onChange={(e) => {
              const next = e.target.value as Topic
              pick(next)
              select(questions[next][0])
            }}
          >
            {available.map((x) => (
              <option value={x} key={x}>
                {topicLabel(x, t)}
              </option>
            ))}
          </select>
        </label>
        <label className="of-field">
          <span>{t('需要核对的内容', 'What needs review')}</span>
          <select
            data-testid="question-ground"
            value={reason}
            onChange={(e) => select(e.target.value as Ground)}
          >
            {questions[topic].map((r) => (
              <option key={r} value={r}>
                {labels[r]}
              </option>
            ))}
          </select>
        </label>
        <p className="of-help">
          {t(
            '仅作本机记录，撤回后时间线仍会保留。不向任何人发送通知。',
            'Stored only on this computer. The history remains after withdrawal. No notifications are sent.',
          )}
        </p>
        <button className="of-button" disabled={busy || blocked} data-testid="submit-question">
          {t('保存问题', 'Save question')}
        </button>
      </form>
    </Modal>
  )
}

function actionLabel(action: ReviewEvent['action'], t: Translate) {
  return {
    open: t('提出问题', 'Question recorded'),
    answer: t('已回应', 'Reply recorded'),
    withdraw: t('已撤回', 'Question withdrawn'),
    refer: t('待独立复核', 'Independent review pending'),
  }[action]
}

type Update = UpdateReview['kind']
function nextLabel(action: Update, t: Translate) {
  return {
    answer: t('回应', 'Reply'),
    withdraw: t('撤回问题', 'Withdraw question'),
    refer: t('标为待独立复核', 'Request independent review'),
  }[action]
}

function UpdateDialog({
  item,
  agentId,
  action,
  close,
}: {
  item: Review
  agentId: string
  action: Update
  close: () => void
}) {
  const { submit, t, busy, blocked } = useDesk()
  const [answer, select] = useState<Answer>('needs_context')
  const labels = reasons(t)
  const [expected] = useState(item.events.length)
  async function save() {
    if (busy || blocked) return
    const target = { agentId, caseId: item.id, expected }
    const cmd: UpdateReview =
      action === 'answer' ? { kind: 'answer', ...target, reason: answer } : { kind: action, ...target }
    if (await submit(cmd, actionLabel(action, t))) close()
  }
  const description = {
    answer: t(
      '回应将永久保留，无法自动解决争议。',
      'Your response remains visible. It cannot resolve the question automatically.',
    ),
    refer: t(
      '只在本机标为待独立复核。尚未接入审查机构，不会提交资料。',
      'Marks this item pending locally. No independent reviewer is connected and nothing will be sent.',
    ),
    withdraw: t(
      '撤回后不能再就该版本提出同类问题。历史保留，已有的独立复核请求仍有效。',
      'You cannot reopen the same topic on this version. History and any existing independent review request remain.',
    ),
  }[action]
  return (
    <Modal title={nextLabel(action, t) + ' · v' + item.version} description={description} close={close}>
      <form
        className="of-stack"
        onSubmit={(e) => {
          e.preventDefault()
          void save()
        }}
      >
        <strong>
          {topicLabel(item.topic, t)} · {labels[item.events[0].reason!]}
        </strong>
        {action === 'answer' && (
          <label className="of-field">
            <span>{t('声明方回应', 'Publisher response')}</span>
            <select
              data-testid="answer-reason"
              value={answer}
              onChange={(e) => select(e.target.value as Answer)}
            >
              {replies.map((x) => (
                <option key={x} value={x}>
                  {labels[x]}
                </option>
              ))}
            </select>
          </label>
        )}
        <button className="of-button" disabled={busy || blocked} data-testid={'confirm-' + action}>
          {nextLabel(action, t)}
        </button>
      </form>
    </Modal>
  )
}

function Case({ item, agentId, owner }: { item: Review; agentId: string; owner: boolean }) {
  const { t, busy, blocked } = useDesk()
  const [action, act] = useState<Update>()
  const { referred, withdrawn, answered } = reviewState(item.events)
  const labels = reasons(t)
  const button = (name: Update) => (
    <button
      className="of-text"
      disabled={busy || blocked}
      data-testid={'question-' + name}
      onClick={() => act(name)}
    >
      {nextLabel(name, t)}
    </button>
  )
  return (
    <article className="of-case" data-testid="review-case">
      <div className="of-split">
        <strong>
          v{item.version} · {topicLabel(item.topic, t)}
        </strong>
        <small className="of-muted" data-testid="case-status">
          {referred
            ? actionLabel('refer', t)
            : withdrawn
              ? actionLabel('withdraw', t)
              : answered
                ? actionLabel('answer', t)
                : t('待回应', 'Awaiting reply')}
        </small>
      </div>
      <ol>
        {item.events.map((e) => (
          <li key={e.action}>
            <span>
              {e.actor === 'reporter' ? t('提问方', 'Reporter') : t('声明方', 'Publisher')} ·{' '}
              {e.reason ? labels[e.reason] : actionLabel(e.action, t)}
            </span>
            <time dateTime={new Date(e.at * 1000).toISOString()}>{utc(e.at, true)}</time>
          </li>
        ))}
      </ol>
      <small className="of-muted">
        {t('本机记录编号', 'Local case ID')} · {item.id}
      </small>
      {!withdrawn && (
        <div className="of-case-actions">
          {owner && !answered && button('answer')}
          {(owner || item.mine) && !referred && button('refer')}
          {item.mine && button('withdraw')}
        </div>
      )}
      {action && (
        <UpdateDialog item={item} agentId={agentId} action={action} close={() => act(undefined)} />
      )}
    </article>
  )
}

export function Questions({
  agentId,
  owner,
  version,
  items,
}: Scope & { owner: boolean; items: Review[] }) {
  const { t, blocked, busy } = useDesk()
  const [asking, ask] = useState(false)
  const available = topics.filter((topic) => !items.some((x) => x.mine && x.topic === topic))
  return (
    <div className="of-stack">
      <div className="of-split">
        <strong>
          {t('问题与申诉', 'Questions and appeals')} · {items.length}
        </strong>
        {!owner && available.length > 0 && (
          <button
            disabled={blocked || busy}
            onClick={() => ask(true)}
            className="of-text"
            data-testid="new-question"
          >
            <MessageCircleQuestion size={16} />
            {t('记录问题', 'Record question')}
          </button>
        )}
      </div>
      <small className="of-muted">
        {t(
          '本机记录不代表违规或认证结论。提请独立复核仅作标记。',
          'A local record does not establish wrongdoing or verification. Independent review requests are local markers only.',
        )}
      </small>
      {items.map((item) => (
        <Case key={item.id} agentId={agentId} owner={owner} item={item} />
      ))}
      {asking && (
        <Ask agentId={agentId} version={version} close={() => ask(false)} available={available} />
      )}
    </div>
  )
}
