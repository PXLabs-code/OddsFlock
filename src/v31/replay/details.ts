// Import this module from the server. The browser needs one strategy at a time.
import details from '../../../docs/evidence/v31-details.json'
import { replayAgents } from './board'
import type { ReplayAgentDetail, ReplayDetails } from './types'

export function getReplayAgent(id: string): ReplayAgentDetail | undefined {
  const row = replayAgents.find((s) => s.id === id)
  if (!row || !Object.hasOwn(details, id)) return undefined
  return { ...row, ...(details as ReplayDetails)[id] }
}
