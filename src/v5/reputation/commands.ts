import {
  fieldsOf,
  isId,
  oneOf,
  registryText,
  requireRegistry,
  revision,
  RegistryError,
} from '../../v4/registry/guards'
import { categories, methods, questions, replies, type ReputationCommand, type Topic } from './model'

export function parseReputation(cmd: Record<string, unknown>): ReputationCommand {
  const { kind, agentId } = cmd
  requireRegistry(isId(agentId))
  if (kind === 'publish') {
    fieldsOf(cmd, 'kind', 'agentId', 'expected', 'category', 'method', 'description', 'changes')
    return {
      kind,
      agentId,
      expected: revision(cmd.expected),
      category: oneOf(cmd.category, categories),
      method: oneOf(cmd.method, methods),
      description: registryText(cmd.description, 1, 180),
      changes: registryText(cmd.changes, 1, 120),
    }
  }
  if (kind === 'question') {
    fieldsOf(cmd, 'kind', 'agentId', 'version', 'topic', 'reason')
    requireRegistry(typeof cmd.topic === 'string' && Object.hasOwn(questions, cmd.topic))
    const topic = cmd.topic as Topic
    return {
      kind,
      agentId,
      version: revision(cmd.version),
      topic,
      reason: oneOf(cmd.reason, questions[topic]),
    }
  }
  if (kind === 'answer' || kind === 'refer' || kind === 'withdraw') {
    fieldsOf(cmd, 'kind', 'agentId', 'caseId', 'expected', ...(kind === 'answer' ? ['reason'] : []))
    requireRegistry(isId(cmd.caseId))
    const update = { agentId, caseId: cmd.caseId, expected: revision(cmd.expected) }
    return kind === 'answer'
      ? { kind, ...update, reason: oneOf(cmd.reason, replies) }
      : { kind, ...update }
  }
  throw new RegistryError('INVALID_INPUT', 400)
}
