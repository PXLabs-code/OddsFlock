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
    FORBIDDEN: t('当前身份无权执行该操作。', 'This profile cannot perform that action.'),
    AGENT_NOT_FOUND: t('找不到此 Agent。', 'Agent not found.'),
    IDEMPOTENCY_CONFLICT: t(
      '请求编号已被使用。请刷新后核对记录。',
      'Request ID reused. Refresh and review history.',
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
