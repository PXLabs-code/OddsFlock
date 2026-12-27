import { useState, type FormEvent } from 'react'
import { AlarmClock, History, LoaderCircle } from 'lucide-react'
import { Modal } from '../v4/bits'
import { useDesk } from '../v4/navigation'
import { percent, scaledInput, shortAddress } from '../v4/format'
import { defaults, validRules } from '@/v5/paper/model'
import type { BookCommand, BookMode, BookView } from '@/v5/paper/books'

export type PaperTask = (
  request:
    | { command: BookCommand; success: string }
    | { id: string; before?: number }
    | { exportId: string; revision: number },
) => Promise<boolean>

type Props = { task: PaperTask; close: () => void }

export function NewBook({
  task,
  close,
  source: initial,
  previous,
}: { source: string; previous?: BookView } & Props) {
  const { t, busy, blocked } = useDesk()
  const [mode, change] = useState<BookMode>(previous?.mode ?? 'replay')
  const [source, edit] = useState(initial)
  const [accepted, ack] = useState(false)
  const rules = previous?.rules ?? defaults
  const [amount, setAmount] = useState(String(rules.capitalMicro / 1e6))
  const [values, set] = useState(rules)
  const address = source.trim().toLowerCase()
  const validAddress = /^0x[0-9a-f]{40}$/.test(address) && !/^0x0{40}$/.test(address)
  const terms = { ...values, capitalMicro: scaledInput(amount) ?? 0 }
  const validAmount = validRules(terms)
  const ready = validAddress && validAmount && accepted && !busy && !blocked
  async function submit(event: FormEvent) {
    event.preventDefault()
    if (!ready) return
    const ok = await task({
      command: { kind: 'paper.create', source: address, mode, riskAccepted: true, ...terms },
      success:
        mode === 'replay'
          ? t('已记录历史回放。', 'Historical replay recorded.')
          : t(
              '已记录起点。后续请手动更新。',
              'Tracking start recorded. Update manually to see new signals.',
            ),
    })
    if (ok) close()
  }
  const inputs = [
    ['copyBps', t('复制目标份数', 'Share of signal'), [10, 100, 500, 1000, 2500, 5000, 10000]],
    ['marketCapBps', t('每市场成本上限', 'Market cost cap'), [100, 500, 1000, 2000, 5000, 10000]],
    ['delaySeconds', t('信号延迟', 'Signal delay'), [15, 30, 60, 120, 300, 600]],
    ['slippageBps', t('单边滑点', 'Slippage per side'), [0, 10, 25, 50, 100, 200, 500, 1000]],
    ['feeBps', t('单边费用假设', 'Fee per side'), [0, 10, 25, 50, 100, 200, 500, 1000]],
  ] as const
  return (
    <Modal
      title={t('新建模拟', 'New simulation')}
      description={t(
        '使用虚拟美元，按公开地址试算。没有真实订单、支付或策略授权。',
        'Virtual dollars only. No real orders, payments, or permissions.',
      )}
      close={close}
    >
      <form className="of-stack of-paper-form" onSubmit={submit}>
        <div className="of-toggle" role="group" aria-label={t('模式', 'Mode')}>
          <button
            type="button"
            data-testid="mode-replay"
            aria-pressed={mode === 'replay'}
            disabled={busy}
            onClick={() => change('replay')}
          >
            <History size={16} />
            {t('最近一小时', 'Last hour')}
          </button>
          <button
            type="button"
            data-testid="mode-forward"
            aria-pressed={mode === 'forward'}
            disabled={busy}
            onClick={() => change('forward')}
          >
            <AlarmClock size={16} />
            {t('从现在起', 'From now')}
          </button>
        </div>
        <div className="of-muted">
          {mode === 'replay'
            ? t(
                '回放过去一小时，截止于约 90 秒前。事后挑选地址可能高估表现。',
                'Replay an hour ending about 90 seconds ago. Choosing a trader in hindsight can skew the result.',
              )
            : t(
                '从零持仓开始。每次手动推进最多一小时，预留 90 秒数据延迟。',
                'Start with no positions. Each manual update covers up to one hour with a 90-second data lag.',
              )}
        </div>
        <label className="of-field">
          <span>{t('Polymarket 公开交易地址', 'Public Polymarket address')}</span>
          <input
            data-testid="paper-source"
            autoComplete="off"
            autoCapitalize="off"
            spellCheck={false}
            value={source}
            disabled={busy}
            placeholder="0x…"
            maxLength={64}
            onChange={(e) => edit(e.target.value)}
            aria-invalid={!!source && !validAddress}
          />
          {source && !validAddress && (
            <small>
              {t(
                '请填写非零的 0x 地址，共 42 个字符。',
                'Enter a nonzero 42-character address starting with 0x.',
              )}
            </small>
          )}
        </label>
        <div className="of-paper-fields">
          <label className="of-field">
            <span>{t('虚拟本金 · USD', 'Virtual USD')}</span>
            <input
              data-testid="paper-capital"
              inputMode="decimal"
              autoComplete="off"
              maxLength={16}
              disabled={busy}
              value={amount}
              onChange={(e) => setAmount(e.target.value)}
              aria-invalid={!validAmount}
            />
          </label>
          {inputs.map(([key, label, options]) => (
            <label key={key} className="of-field">
              <span>{label}</span>
              <select
                data-testid={'paper-' + key}
                value={values[key]}
                disabled={busy}
                onChange={(e) => set({ ...values, [key]: Number(e.target.value) })}
              >
                {[...new Set([...options, values[key]])]
                  .sort((a, b) => a - b)
                  .map((n) => (
                    <option key={n} value={n}>
                      {key === 'delaySeconds' ? n + t(' 秒', ' sec') : percent(n)}
                    </option>
                  ))}
              </select>
            </label>
          ))}
        </div>
        {!validAmount && (
          <p className="of-warning" role="alert">
            {t(
              '本金限 10 至 100,000 虚拟美元，最多六位小数。',
              'Use 10 to 100,000 virtual USD with at most six decimals.',
            )}
          </p>
        )}
        <label className="of-risk">
          <input
            type="checkbox"
            data-testid="paper-risk"
            checked={accepted}
            disabled={busy}
            onChange={(e) => ack(e.target.checked)}
          />
          <span>
            {t(
              '我了解查询会向 Polymarket 发送公开地址。模拟可能漏单、缺价或出现亏损，不代表真实可成交价格或未来收益。',
              'I understand this sends the public address to Polymarket. Simulations may miss trades, lack prices, or lose money. Fills and returns are hypothetical.',
            )}
          </span>
        </label>
        <button type="submit" className="of-button" data-testid="confirm-paper" disabled={!ready}>
          {busy ? (
            <>
              <LoaderCircle className="of-spin" size={16} />
              {t('核对中…', 'Checking…')}
            </>
          ) : mode === 'replay' ? (
            t('运行历史回放', 'Run replay')
          ) : (
            t('记录观察起点', 'Start tracking')
          )}
        </button>
      </form>
    </Modal>
  )
}

export function CloseBook({ item, task, close }: { item: BookView } & Props) {
  const { t, busy, blocked } = useDesk()
  const remove = item.status !== 'active'
  async function submit() {
    const { id, revision } = item
    const ok = await task({
      command: remove
        ? { kind: 'paper.remove', id, revision, confirmed: true }
        : { kind: 'paper.stop', id, revision },
      success: remove
        ? t('已移除本机模拟记录。', 'Paper record removed.')
        : t('模拟已停止，账本已保留。', 'Simulation stopped. Book retained.'),
    })
    if (ok) close()
  }
  return (
    <Modal
      title={
        remove ? t('删除本机记录？', 'Delete local history?') : t('停止模拟？', 'Stop this simulation?')
      }
      description={shortAddress(item.source) + ' · ' + item.id.slice(0, 8)}
      close={close}
    >
      <p>
        {remove
          ? t(
              '这将删除此模拟的参数、持仓和全部流水，无法恢复。已下载的文件不会被删除。',
              'This permanently removes the local settings, holdings and journal of this book. Downloads are unaffected.',
            )
          : t(
              '将冻结本机账本并取消仍在等待的信号。保留已有的模拟头寸，不假设发生了卖出或结算。停止后可新建另一组模拟。',
              'Freeze the book and cancel pending signals. Keep existing positions without assuming a sale or settlement. To try again, start a new simulation.',
            )}
      </p>
      <button
        className="of-button"
        disabled={busy || blocked}
        onClick={submit}
        data-testid="confirm-close-paper"
      >
        {remove ? t('确认删除', 'Delete record') : t('确认停止', 'Stop simulation')}
      </button>
      <button disabled={busy} className="of-text" onClick={close}>
        {t('取消', 'Cancel')}
      </button>
    </Modal>
  )
}
