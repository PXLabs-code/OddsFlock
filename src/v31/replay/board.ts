import data from '../../../docs/evidence/v31-board.json'
import type { ReplayBoard } from './types'

const board = data as ReplayBoard
export const replaySummary = board.summary
export const replayMarkets = board.markets
export const replayAgents = board.agents
