import { useState } from 'react'
import { CheckCircle2, FileSearch, TriangleAlert } from 'lucide-react'
import { reviewFile } from '@/v5/paper/verify'
import { Modal } from '../v4/bits'
import { useDesk } from '../v4/navigation'

const browserLimit = 8 * 1024 * 1024

export function ReviewFile({ close }: { close: () => void }) {
  const { t } = useDesk()
  const [result, show] = useState<ReturnType<typeof reviewFile> | 'busy' | 'large'>()
  async function check(file?: File) {
    if (!file) return
    if (file.size > browserLimit) {
      show('large')
      return
    }
    show('busy')
    try {
      show(reviewFile(new Uint8Array(await file.arrayBuffer())))
    } catch {
      show({ ok: false, code: 'FORMAT' })
    }
  }
  const faults = {
    FORMAT: t('格式或版本不支持。', 'Unsupported format or version.'),
    WINDOW: t('时间窗口或流水顺序异常。', 'Invalid window or decision order.'),
    SIGNAL: t('信号字段、时间或去重异常。', 'Check signal fields, times or repeated signals.'),
    QUOTE: t('参考价格、延迟或成交量异常。', 'Check print price, delay or volume.'),
    EXECUTION: t('模拟成交数量、价格或费用不一致。', 'Inconsistent execution size, price or fee.'),
    CASH: t('现金无法对账。', 'Cash does not reconcile.'),
    POSITION: t('持仓或成本不一致。', 'Holdings or cost basis disagree.'),
    MARK: t('持仓估值不一致。', 'Inconsistent marks.'),
    CHECKPOINT: t('历史观测点无法对账。', 'Checkpoint totals disagree.'),
    TOTALS: t('汇总与流水不一致。', 'Totals disagree with the journal.'),
  }
  return (
    <Modal
      title={t('复核模拟账本', 'Check a paper export')}
      close={close}
      description={t(
        '选择本机导出的模拟 JSON。文件只在此浏览器内读取，不上传、不保存，也不会更改任何账本。',
        'Choose an exported paper JSON file. It stays in this browser, without uploading, saving or changing any book.',
      )}
    >
      <label className="of-field">
        <span>
          <FileSearch size={16} />
          {t('模拟记录 · 上限 8 MiB', 'Paper JSON · Up to 8 MiB')}
        </span>
        <input
          type="file"
          data-testid="paper-file"
          disabled={result === 'busy'}
          accept=".json,application/json"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ''
            void check(file)
          }}
        />
      </label>
      {result === 'busy' ? (
        <p role="status">{t('核对中…', 'Checking…')}</p>
      ) : result === 'large' ? (
        <p className="of-warning" role="alert">
          {t(
            '大文件请在项目目录离线复核。',
            'For larger files, run the local command in the project directory.',
          )}{' '}
          <code>npm run review:v5 -- file.json</code>
        </p>
      ) : (
        result && (
          <div role="status" className="of-box" data-testid="review-result">
            {result.ok ? (
              <>
                <b className="of-inline of-up">
                  <CheckCircle2 size={16} />
                  {t('账目计算一致', 'Accounting checks passed')}
                </b>
                <p>
                  {t('流水', 'Entries')} {result.entries} · {t('观测点', 'Checkpoints')}{' '}
                  {result.checkpoints} · {t('缺价持仓', 'Unpriced holdings')} {result.unpriced}
                </p>
              </>
            ) : (
              <>
                <b className="of-inline of-down">
                  <TriangleAlert size={16} />
                  {t('复核未通过', 'Review failed')}
                </b>
                <p>
                  {faults[result.code]} {result.line && t('流水 #', 'Entry #')}
                  {result.line}
                </p>
              </>
            )}
          </div>
        )
      )}
      <p className="of-help">
        {t(
          '独立复算模拟成交、份数上限、费用、余额、成本和最终估值。只能核对文件内部的一致性，无法证明原始行情、信号归属或真实成交。',
          'Recomputes paper fills, limits, fees, cash, cost and final valuation. This checks internal consistency only. It cannot verify the source, strategy attribution or real execution.',
        )}
      </p>
    </Modal>
  )
}
