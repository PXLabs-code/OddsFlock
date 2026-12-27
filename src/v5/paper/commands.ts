import { RegistryError, requireRegistry as accept } from '../../v4/registry'
import { validBookId, type BookCommand } from './books'
import { validRules } from './model'

export function parseBookCommand(raw: unknown): BookCommand {
  accept(raw && typeof raw === 'object' && !Array.isArray(raw))
  const cmd = raw as Record<string, unknown>
  const fields = (...keys: string[]) =>
    accept(Object.keys(cmd).length === keys.length && keys.every((k) => Object.hasOwn(cmd, k)))
  const { kind } = cmd
  if (kind === 'paper.create') {
    fields(
      'kind',
      'mode',
      'source',
      'capitalMicro',
      'copyBps',
      'marketCapBps',
      'delaySeconds',
      'slippageBps',
      'feeBps',
      'riskAccepted',
    )
    const {
      mode,
      source,
      capitalMicro,
      copyBps,
      marketCapBps,
      delaySeconds,
      slippageBps,
      feeBps,
      riskAccepted,
    } = cmd
    accept(mode === 'forward' || mode === 'replay')
    accept(typeof source === 'string' && /^0x[0-9a-f]{40}$/.test(source) && !/^0x0{40}$/.test(source))
    accept(
      typeof capitalMicro === 'number' &&
        typeof copyBps === 'number' &&
        typeof marketCapBps === 'number' &&
        typeof delaySeconds === 'number' &&
        typeof slippageBps === 'number' &&
        typeof feeBps === 'number',
    )
    const rules = { capitalMicro, copyBps, marketCapBps, delaySeconds, slippageBps, feeBps }
    accept(validRules(rules))
    accept(riskAccepted === true, 'RISK_REQUIRED')
    return { kind, mode, source, ...rules, riskAccepted: true }
  }
  const { id, revision } = cmd
  accept(
    validBookId(id) && typeof revision === 'number' && Number.isSafeInteger(revision) && revision >= 0,
  )
  if (kind === 'paper.advance' || kind === 'paper.stop') {
    fields('kind', 'id', 'revision')
    return { kind, id, revision }
  }
  if (kind === 'paper.remove') {
    fields('kind', 'id', 'revision', 'confirmed')
    accept(cmd.confirmed === true)
    return { kind, id, revision, confirmed: true }
  }
  throw new RegistryError('INVALID_INPUT', 400)
}
