import type { Translate } from './format'

export function message(code: string, t: Translate) {
  const errors: Record<string, string> = {
    LAB_DISABLED: t(
      '请在已启用登记服务的本机地址打开。',
      'Open this on a local server with the registry enabled.',
    ),
    INVALID_INPUT: t(
      '请核对填写内容、格式及小数位数。',
      'Check the entries, format, and decimal precision.',
    ),
    PRIVATE_INPUT: t(
      '请移除疑似密钥、凭据或长密文，只填公开说明。',
      'Remove potential secrets, credentials or long codes. Public information only.',
    ),
    CLOCK_CHANGED: t(
      '本机时钟早于已有记录，请检查系统时间。',
      'Local time predates a saved record. Check the system clock.',
    ),
    RELEASE_CHANGED: t(
      '策略版本有更新，请刷新后核对。',
      'The strategy changed. Refresh before continuing.',
    ),
    RELEASE_NOT_FOUND: t('找不到这个版本。', 'Declaration not found.'),
    NO_CHANGES: t('没有可保存的新内容。', 'No changes to save.'),
    QUESTION_EXISTS: t(
      '已记录同一版本的同类问题。',
      'Question already recorded for this topic and version.',
    ),
    QUESTION_NOT_FOUND: t('找不到这条问题记录。', 'Question not found.'),
    QUESTION_CHANGED: t(
      '问题记录有变化，请刷新后核对。',
      'This question has changed. Refresh before continuing.',
    ),
    QUESTION_CLOSED: t('该操作已完成或问题已撤回。', 'Already recorded or withdrawn.'),
    FORBIDDEN: t('当前身份无权执行该操作。', 'This profile cannot perform that action.'),
    AGENT_NOT_FOUND: t('找不到此 Agent。', 'Agent not found.'),
    IDEMPOTENCY_CONFLICT: t(
      '请求编号已被使用。请刷新后核对记录。',
      'Request ID reused. Refresh and review history.',
    ),
    BOOK_NOT_FOUND: t('本机没有这份模拟记录，请刷新。', 'Paper record not found. Please refresh.'),
    BOOK_CHANGED: t('模拟记录已变化，请刷新后再操作。', 'This book changed. Refresh before continuing.'),
    STOP_FIRST: t('删除前请先停止模拟。', 'Stop the simulation before deleting.'),
    BOOK_CLOSED: t('这份模拟已经停止。', 'This simulation is closed.'),
    BOOK_LIMIT: t(
      '本机已保存 32 份记录。可先导出并删除旧记录。',
      'This profile has 32 books. Export and remove old records first.',
    ),
    ACTIVE_LIMIT: t(
      '最多同时运行 8 份模拟，请先停止一份。',
      'Up to eight active books. Stop one before continuing.',
    ),
    NOT_READY: t(
      '尚未到达下一个可读取时点，请稍后再试。',
      'No new interval is ready. Try again shortly.',
    ),
    SIGNAL_LIMIT: t(
      '成交过密，无法完整读取。本轮未写入。',
      'Trade volume exceeds the read budget. No changes saved.',
    ),
    SIGNAL_UNAVAILABLE: t(
      '公开成交暂时不可用或无法核对。本轮未写入。',
      'Could not verify public trades. No changes saved.',
    ),
    PAPER_CALCULATION: t(
      '模拟对账未通过，本轮未写入。',
      'Paper reconciliation failed. No changes saved.',
    ),
    NAME_TAKEN: t('这个名称已被登记。', 'Name already taken.'),
    ADDRESS_TAKEN: t('这个 Polymarket 地址已登记。', 'Polymarket address already registered.'),
    CREATOR_LIMIT: t('当前身份已用完登记名额。', 'Registration limit reached.'),
    CREATION_COOLDOWN: t('请等候下次开放登记。', 'Registration cooldown still active.'),
    AGENT_CLOSED: t('该 Agent 已归档，请刷新核对。', 'This agent is archived. Refresh the page.'),
    RISK_REQUIRED: t('需先确认风险。', 'Review and accept the risk first.'),
    LAB_BUSY: t('登记服务正忙，请稍后重试。', 'Registry busy. Try again shortly.'),
    READ_FAILED: t(
      '无法读取本地登记数据，请稍后刷新。',
      'Unable to load the registry. Refresh to retry.',
    ),
    RESULT_UNKNOWN: t(
      '操作结果未知，请刷新核对记录后再操作。',
      'Outcome unknown. Refresh and check your records before continuing.',
    ),
  }
  return Object.hasOwn(errors, code)
    ? errors[code]
    : t('请求未完成，请刷新后核对。', 'Request incomplete. Refresh and check the result.')
}
